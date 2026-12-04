import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { type Response } from 'express';
import { execute, getDialect, nowSql, query, queryOne, withTransaction } from '../db.ts';
import {
  type AuthRequest,
  clearSessionCookie,
  getLinkedHrEmployeeStatus,
  issueSessionToken,
  loadUserContext,
  requireAuth,
  revokeAllUserSessions,
  revokeToken,
  setSessionCookie,
  validatePasswordPolicy,
  writeAuditLog,
} from '../auth.ts';
import { disconnectUserStreams } from '../realtime.ts';
import {
  deliverAuthSecret,
  demoAccountsVisible,
  hasAuthDeliveryChannel,
  isDevAuthMode,
} from '../authDelivery.ts';
import { createAsyncRouter, getClinicSettings } from './shared.ts';

const router = createAsyncRouter();

const loginAttemptsByIp = new Map<string, { count: number; resetAt: number }>();

const twoFaAttemptsByIp = new Map<string, { count: number; resetAt: number }>();

const passwordResetAttemptsByIp = new Map<string, { count: number; resetAt: number }>();

function isRateLimited(
  bucket: Map<string, { count: number; resetAt: number }>,
  key: string,
  maxRequests: number,
  windowMs: number
): boolean {
  const now = Date.now();
  if (bucket.size > 2000) {
    for (const [k, v] of bucket.entries()) {
      if (v.resetAt <= now) bucket.delete(k);
    }
  }
  const entry = bucket.get(key);
  if (entry && entry.resetAt > now) {
    if (entry.count >= maxRequests) return true;
    entry.count += 1;
    return false;
  }
  bucket.set(key, { count: 1, resetAt: now + windowMs });
  return false;
}

// ---------------------------------------------------------------------------
// AUTHENTICATION & NOTIFICATIONS
// ---------------------------------------------------------------------------
router.get('/auth/demo-accounts', async (_req, res) => {
  if (!demoAccountsVisible()) {
    return res.json({ accounts: [] });
  }
  const rows = await query<{
    full_name: string;
    email: string;
    specialty: string | null;
    role_code: string;
    role_name: string;
  }>(
    `SELECT u.full_name, u.email, u.specialty, r.code AS role_code, r.name AS role_name
     FROM users u
     INNER JOIN user_roles ur ON ur.user_id = u.id
     INNER JOIN roles r ON r.id = ur.role_id
     WHERE u.active = 1
     ORDER BY u.id ASC`
  );
  res.json({ accounts: rows });
});

router.post('/auth/login', async (req, res) => {
  const ip = req.ip || '127.0.0.1';
  const now = Date.now();
  const ipRate = loginAttemptsByIp.get(ip);
  if (ipRate && ipRate.resetAt > now && ipRate.count > 25) {
    return res.status(429).json({ error: 'Too many login requests. Please wait a minute.' });
  }
  loginAttemptsByIp.set(ip, {
    count: (ipRate && ipRate.resetAt > now ? ipRate.count : 0) + 1,
    resetAt: ipRate && ipRate.resetAt > now ? ipRate.resetAt : now + 60_000,
  });

  const { email, username, password } = req.body || {};
  const identifier = String(email || username || '').trim().toLowerCase();
  if (!identifier || !password) {
    return res.status(400).json({ error: 'Email or username and password are required.' });
  }

  const user = await queryOne<{
    id: number;
    employee_id: number | null;
    full_name: string;
    email: string;
    username: string | null;
    password_hash: string;
    active: number;
    status: string | null;
    failed_attempts: number;
    locked_until: string | null;
    branch_id: number;
  }>('SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(username) = ? LIMIT 1', [identifier, identifier]);

  if (!user) {
    await writeAuditLog({
      action: 'auth.login.failed',
      entityType: 'user',
      entityId: identifier,
      after: { reason: 'unknown_identifier' },
      req,
    });
    return res.status(401).json({ error: 'Invalid credentials.' });
  }

  if (!user.active || user.status === 'inactive') {
    return res.status(403).json({ error: 'Account is deactivated. Contact your administrator.' });
  }
  if (user.status === 'locked') {
    return res.status(423).json({ error: 'Account is locked by administrator.' });
  }

  if (user.locked_until) {
    const lockIso = user.locked_until.includes('T') ? user.locked_until : `${user.locked_until.replace(' ', 'T')}Z`;
    if (new Date(lockIso).getTime() > now) {
      return res.status(423).json({ error: 'Account temporarily locked due to failed logins.' });
    }
  }

  const hrEmp = await getLinkedHrEmployeeStatus(user.id, user.employee_id ?? null);
  if (hrEmp && hrEmp.status !== 'active') {
    await writeAuditLog({
      user: { id: user.id, fullName: user.full_name, roles: [], branchId: user.branch_id },
      action: 'auth.login.blocked_hr_offboarded',
      entityType: 'user',
      entityId: user.id,
      after: { hrEmployeeId: hrEmp.id, hrStatus: hrEmp.status },
      req,
    });
    return res.status(403).json({ error: 'Account access suspended: linked HR employee record is inactive or offboarded.' });
  }

  const settings = await getClinicSettings();
  const maxFailed = Math.max(3, Number(settings.security?.maxFailedLoginAttempts || 5));
  const lockoutMinutes = Math.max(5, Number(settings.security?.lockoutDurationMinutes || 15));
  const sessionMinutes = Math.max(15, Number(settings.security?.sessionTimeoutMinutes || 720));

  const valid = await bcrypt.compare(String(password), user.password_hash);
  if (!valid) {
    const nextFails = user.failed_attempts + 1;
    const shouldLock = nextFails >= maxFailed;
    const lockUntil = shouldLock ? nowSql(new Date(now + lockoutMinutes * 60_000)) : null;
    // A failed-login lockout is temporary (locked_until). It must not set status = 'locked',
    // which means an administrator lock and would never expire on its own.
    await execute('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?', [
      shouldLock ? 0 : nextFails,
      lockUntil,
      user.id,
    ]);
    await writeAuditLog({
      user: { id: user.id, fullName: user.full_name, roles: [], branchId: user.branch_id },
      action: 'auth.login.failed',
      entityType: 'user',
      entityId: user.id,
      after: { failedAttempts: nextFails, locked: shouldLock },
      req,
    });
    return res.status(401).json({ error: 'Invalid credentials.' });
  }

  await execute("UPDATE users SET failed_attempts = 0, locked_until = NULL, status = 'active', last_login_at = ? WHERE id = ?", [
    nowSql(),
    user.id,
  ]);

  const ctx = await loadUserContext(user.id);
  if (!ctx) {
    return res.status(403).json({ error: 'Unable to load user permissions or account is inactive.' });
  }

  if (ctx.twoFaEnabled) {
    if (!hasAuthDeliveryChannel()) {
      console.error('[Clinic360] 2FA is enabled for a user but no code delivery channel is configured (set AUTH_CODE_DELIVERY=console).');
      return res.status(503).json({ error: 'Two-factor code delivery is not configured on this server. Contact your administrator.' });
    }
    const challengeId = crypto.randomBytes(12).toString('hex');
    const code = String(crypto.randomInt(100000, 999999));
    const expiresAt = nowSql(new Date(Date.now() + 10 * 60_000));
    await execute(
      'INSERT INTO auth_2fa_challenges (id, user_id, email, code, attempts, expires_at) VALUES (?, ?, ?, ?, 0, ?)',
      [challengeId, ctx.id, ctx.email, code, expiresAt]
    );
    const [localPart, domain] = ctx.email.split('@');
    const maskedEmail = `${localPart.slice(0, 2)}***@${domain || 'clinic360.local'}`;
    deliverAuthSecret({ email: ctx.email, purpose: '2fa', secret: code });
    await writeAuditLog({
      user: ctx,
      action: 'auth.2fa.challenged',
      entityType: 'user',
      entityId: ctx.id,
      after: { roles: ctx.roles },
      req,
    });
    return res.json({
      requires2fa: true,
      challengeId,
      maskedEmail,
      devVerificationCode: isDevAuthMode() ? code : undefined,
    });
  }

  if (settings.security?.allowMultipleActiveSessions === false) {
    await revokeAllUserSessions(ctx.id, ctx.id);
  }
  const { token } = await issueSessionToken(ctx, req, sessionMinutes);
  setSessionCookie(req, res, token, sessionMinutes);
  await writeAuditLog({
    user: ctx,
    action: 'auth.login.success',
    entityType: 'user',
    entityId: ctx.id,
    req,
  });

  res.json({
    token,
    user: ctx,
    roles: ctx.roles,
    permissions: ctx.permissions,
    departments: ctx.departments,
    clinic_units: ctx.clinicUnits,
    dashboard_type: ctx.defaultDashboard,
    defaultDashboard: ctx.defaultDashboard,
    authorizedDashboards: ctx.authorizedDashboards,
    dialect: getDialect(),
  });
});

router.post('/auth/verify-2fa', async (req, res) => {
  const ip = req.ip || '127.0.0.1';
  if (isRateLimited(twoFaAttemptsByIp, ip, 15, 60_000)) {
    return res.status(429).json({ error: 'Too many 2FA verification requests. Please wait a minute.' });
  }
  const { challengeId, code } = req.body || {};
  if (!challengeId || !code) {
    return res.status(400).json({ error: 'Verification challenge and 6-digit code are required.' });
  }
  const challenge = await queryOne<{
    id: string;
    user_id: number;
    email: string;
    code: string;
    attempts: number;
    expires_at: string;
  }>('SELECT * FROM auth_2fa_challenges WHERE id = ?', [String(challengeId)]);

  if (!challenge) {
    return res.status(401).json({ error: '2FA challenge expired or invalid. Please sign in again.' });
  }
  const expMs = new Date(`${String(challenge.expires_at).replace(' ', 'T')}Z`).getTime();
  if (expMs < Date.now()) {
    await execute('DELETE FROM auth_2fa_challenges WHERE id = ?', [challenge.id]);
    return res.status(401).json({ error: '2FA challenge expired or invalid. Please sign in again.' });
  }
  if (Number(challenge.attempts) >= 5) {
    await execute('DELETE FROM auth_2fa_challenges WHERE id = ?', [challenge.id]);
    return res.status(429).json({ error: 'Too many invalid 2FA attempts. Sign in again to get a new code.' });
  }

  const ctx = await loadUserContext(challenge.user_id);
  if (!ctx) {
    return res.status(403).json({ error: 'Unable to load user permissions or account is inactive.' });
  }

  if (String(code).trim() !== challenge.code) {
    await execute('UPDATE auth_2fa_challenges SET attempts = attempts + 1 WHERE id = ?', [challenge.id]);
    await writeAuditLog({
      user: ctx,
      action: 'auth.2fa.failed',
      entityType: 'user',
      entityId: ctx.id,
      reason: 'Invalid 6-digit verification code',
      req,
    });
    return res.status(401).json({ error: 'Invalid 6-digit authenticator code.' });
  }

  await execute('DELETE FROM auth_2fa_challenges WHERE id = ?', [challenge.id]);
  const settings = await getClinicSettings();
  const sessionMinutes = Math.max(15, Number(settings.security?.sessionTimeoutMinutes || 720));
  if (settings.security?.allowMultipleActiveSessions === false) {
    await revokeAllUserSessions(ctx.id, ctx.id);
  }
  const { token } = await issueSessionToken(ctx, req, sessionMinutes);
  setSessionCookie(req, res, token, sessionMinutes);
  await writeAuditLog({
    user: ctx,
    action: 'auth.2fa.verified',
    entityType: 'user',
    entityId: ctx.id,
    req,
  });
  res.json({
    token,
    user: ctx,
    roles: ctx.roles,
    permissions: ctx.permissions,
    departments: ctx.departments,
    clinic_units: ctx.clinicUnits,
    dashboard_type: ctx.defaultDashboard,
    defaultDashboard: ctx.defaultDashboard,
    authorizedDashboards: ctx.authorizedDashboards,
    dialect: getDialect(),
  });
});

router.post('/auth/forgot-password', async (req, res) => {
  const ip = req.ip || '127.0.0.1';
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (isRateLimited(passwordResetAttemptsByIp, `fp:${ip}`, 10, 60_000) || (email && isRateLimited(passwordResetAttemptsByIp, `fp:${email}`, 5, 60_000))) {
    return res.status(429).json({ error: 'Too many password reset requests. Please wait a minute.' });
  }
  if (!email) return res.status(400).json({ error: 'Email is required.' });

  const user = await queryOne<{ id: number; employee_id: number | null; full_name: string; active: number; status: string | null }>(
    'SELECT id, employee_id, full_name, active, status FROM users WHERE LOWER(email) = ?',
    [email]
  );
  if (!user || !user.active || user.status === 'inactive') {
    return res.json({ ok: true, message: 'If an active account matches that email, a reset token has been generated.' });
  }
  const hrEmp = await getLinkedHrEmployeeStatus(user.id, user.employee_id ?? null);
  if (hrEmp && hrEmp.status !== 'active') {
    return res.json({ ok: true, message: 'If an active account matches that email, a reset token has been generated.' });
  }

  const rawToken = crypto.randomBytes(24).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const expiresAt = nowSql(new Date(Date.now() + 30 * 60_000));
  await execute('INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)', [
    user.id,
    tokenHash,
    expiresAt,
  ]);
  const delivered = deliverAuthSecret({ email, purpose: 'password_reset', secret: rawToken });
  if (!delivered) {
    console.warn('[Clinic360] Password reset requested but no delivery channel is configured (set AUTH_CODE_DELIVERY=console).');
  }
  await writeAuditLog({
    user: { id: user.id, fullName: user.full_name, roles: [] },
    action: 'auth.password.reset_requested',
    entityType: 'user',
    entityId: user.id,
    req,
  });

  res.json({
    ok: true,
    message: 'If an active account matches that email, a reset token has been generated.',
    devResetToken: isDevAuthMode() ? rawToken : undefined,
  });
});

router.post('/auth/reset-password', async (req, res) => {
  const ip = req.ip || '127.0.0.1';
  if (isRateLimited(passwordResetAttemptsByIp, `rp:${ip}`, 15, 60_000)) {
    return res.status(429).json({ error: 'Too many password reset attempts. Please wait a minute.' });
  }
  const { token, newPassword } = req.body || {};
  if (!token || !newPassword) {
    return res.status(400).json({ error: 'Reset token and newPassword are required.' });
  }
  const settings = await getClinicSettings();
  const policyErr = validatePasswordPolicy(String(newPassword), settings.security);
  if (policyErr) {
    return res.status(400).json({ error: policyErr });
  }
  const tokenHash = crypto.createHash('sha256').update(String(token).trim()).digest('hex');
  const rec = await queryOne<{ id: number; user_id: number; expires_at: string; used_at: string | null }>(
    'SELECT id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ? LIMIT 1',
    [tokenHash]
  );
  if (!rec || rec.used_at || rec.expires_at <= nowSql()) {
    return res.status(400).json({ error: 'Password reset token is invalid or has expired.' });
  }
  const userRow = await queryOne<{ id: number; employee_id: number | null; active: number; status: string | null }>(
    'SELECT id, employee_id, active, status FROM users WHERE id = ?',
    [rec.user_id]
  );
  if (!userRow || !userRow.active || userRow.status === 'inactive') {
    return res.status(403).json({ error: 'Account is deactivated and cannot complete password reset.' });
  }
  const hrEmp = await getLinkedHrEmployeeStatus(userRow.id, userRow.employee_id ?? null);
  if (hrEmp && hrEmp.status !== 'active') {
    return res.status(403).json({ error: 'Linked HR employee record is not active.' });
  }

  const nextHash = await bcrypt.hash(String(newPassword), 12);
  await withTransaction(async () => {
    await execute('UPDATE users SET password_hash = ?, must_change_password = 0, failed_attempts = 0, locked_until = NULL WHERE id = ?', [
      nextHash,
      rec.user_id,
    ]);
    await execute('UPDATE password_reset_tokens SET used_at = ? WHERE id = ?', [nowSql(), rec.id]);
  });
  await revokeAllUserSessions(rec.user_id, rec.user_id);

  await writeAuditLog({
    action: 'auth.password.reset_completed',
    entityType: 'user',
    entityId: rec.user_id,
    req,
  });
  res.json({ ok: true });
});

router.post('/auth/change-password', requireAuth, async (req: AuthRequest, res: Response) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Current password and new password are required.' });
  }
  const settings = await getClinicSettings();
  const policyErr = validatePasswordPolicy(String(newPassword), settings.security);
  if (policyErr) {
    return res.status(400).json({ error: policyErr });
  }
  const userRow = await queryOne<{ id: number; password_hash: string }>('SELECT id, password_hash FROM users WHERE id = ?', [
    req.user!.id,
  ]);
  if (!userRow) return res.status(404).json({ error: 'User not found' });

  const match = await bcrypt.compare(String(currentPassword), userRow.password_hash);
  if (!match) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  if (String(currentPassword) === String(newPassword)) {
    return res.status(400).json({ error: 'New password must be different from your current password.' });
  }

  const nextHash = await bcrypt.hash(String(newPassword), 12);
  await execute('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?', [nextHash, req.user!.id]);
  await revokeAllUserSessions(req.user!.id, req.user!.id, req.authJti ?? null);

  await writeAuditLog({
    user: req.user,
    action: 'auth.password.changed',
    entityType: 'user',
    entityId: req.user!.id,
    req,
  });

  const updatedCtx = await loadUserContext(req.user!.id);
  res.json({
    ok: true,
    user: updatedCtx,
    roles: updatedCtx?.roles ?? [],
    permissions: updatedCtx?.permissions ?? [],
    departments: updatedCtx?.departments ?? [],
    clinic_units: updatedCtx?.clinicUnits ?? [],
    dashboard_type: updatedCtx?.defaultDashboard ?? 'general',
    defaultDashboard: updatedCtx?.defaultDashboard ?? 'general',
    authorizedDashboards: updatedCtx?.authorizedDashboards ?? [],
  });
});

router.get('/auth/me', requireAuth, async (req: AuthRequest, res: Response) => {
  const ctx = req.user!;
  res.json({
    user: ctx,
    roles: ctx.roles,
    permissions: ctx.permissions,
    departments: ctx.departments,
    clinic_units: ctx.clinicUnits,
    dashboard_type: ctx.defaultDashboard,
    defaultDashboard: ctx.defaultDashboard,
    authorizedDashboards: ctx.authorizedDashboards,
    dialect: getDialect(),
  });
});

router.post('/auth/logout', requireAuth, async (req: AuthRequest, res: Response) => {
  await revokeToken(req.authJti, req.authExp, req.user?.id);
  if (req.user?.id) disconnectUserStreams(req.user.id);
  clearSessionCookie(req, res);
  await writeAuditLog({
    user: req.user,
    action: 'auth.logout',
    entityType: 'user',
    entityId: req.user?.id,
    req,
  });
  res.json({ ok: true });
});

export default router;
