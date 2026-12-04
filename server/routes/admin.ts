import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type Response } from 'express';
import { execute, getDbConfigSummary, nowSql, query, queryOne, withTransaction } from '../db.ts';
import {
  type AuthRequest,
  authorize,
  getLinkedHrEmployeeStatus,
  requireAuth,
  requirePermission,
  revokeAllUserSessions,
  revokeToken,
  validatePasswordPolicy,
  verifyAuditChain,
  writeAuditLog,
} from '../auth.ts';
import { createAsyncRouter, getClinicSettings } from './shared.ts';

const router = createAsyncRouter();

// Role pairs that must not be held by the same person (segregation of duties).
const CONFLICTING_ROLE_PAIRS: Array<[string, string, string]> = [
  ['CSH', 'ACC', 'collecting cash and keeping the ledger'],
  ['STO', 'ACC', 'receiving goods and approving supplier payables'],
  ['HRO', 'ACC', 'setting salaries and posting/paying payroll'],
  ['ADM', 'ACC', 'managing user access and keeping the ledger'],
  ['ADM', 'CSH', 'managing user access and collecting cash'],
];

function findRoleConflict(roleCodes: string[]): string | null {
  const set = new Set(roleCodes);
  for (const [a, b, why] of CONFLICTING_ROLE_PAIRS) {
    if (set.has(a) && set.has(b)) return `Roles ${a} and ${b} cannot be combined (${why}).`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// ADMINISTRATION, HR EMPLOYEE INTEGRATION, CONFIG, AUDIT LOG & BACKUP
// ---------------------------------------------------------------------------
router.get('/admin/roles', requireAuth, requirePermission('admin.role.manage', 'admin.user.manage', 'audit.read'), async (_req, res) => {
  const roles = await query(
    `SELECT r.*, COUNT(rp.permission_id) AS permission_count
     FROM roles r
     LEFT JOIN role_permissions rp ON rp.role_id = r.id
     GROUP BY r.id
     ORDER BY r.id ASC`
  );
  const rolePerms = await query<{ role_id: number; code: string; module: string; scope: string }>(
    `SELECT rp.role_id, p.code, p.module, rp.scope
     FROM role_permissions rp
     INNER JOIN permissions p ON p.id = rp.permission_id`
  );
  const allPermissions = await query('SELECT id, code, module, description FROM permissions ORDER BY module ASC, code ASC');
  res.json({ roles, rolePerms, allPermissions });
});

router.post('/admin/roles', requireAuth, requirePermission('admin.role.manage'), async (req: AuthRequest, res: Response) => {
  const code = String(req.body?.code || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
  const name = String(req.body?.name || '').trim();
  const description = String(req.body?.description || '').trim();
  const permissionCodes: string[] = Array.isArray(req.body?.permission_codes) ? req.body.permission_codes : [];
  if (!code || code.length < 2 || code.length > 10 || !name) {
    return res.status(400).json({ error: 'Role code (2-10 alphanumeric characters) and role name are required.' });
  }
  const exists = await queryOne('SELECT id FROM roles WHERE code = ?', [code]);
  if (exists) {
    return res.status(409).json({ error: `Role code ${code} already exists.` });
  }
  const cleanCodes = [...new Set(permissionCodes.map((c) => String(c).trim()).filter(Boolean))];
  const permRows =
    cleanCodes.length > 0
      ? await query<{ id: number; code: string }>(`SELECT id, code FROM permissions WHERE code IN (${cleanCodes.map(() => '?').join(',')})`, cleanCodes)
      : [];

  const createdId = await withTransaction(async () => {
    const ins = await execute('INSERT INTO roles (code, name, description, system_role) VALUES (?, ?, ?, 0)', [
      code,
      name,
      description || null,
    ]);
    for (const p of permRows) {
      await execute('INSERT INTO role_permissions (role_id, permission_id, scope) VALUES (?, ?, ?)', [ins.insertId, p.id, 'all']);
    }
    await writeAuditLog({
      user: req.user,
      action: 'admin.role.create',
      entityType: 'role',
      entityId: ins.insertId,
      after: { code, name, permissionCodes: permRows.map((p) => p.code) },
      req,
    });
    return ins.insertId;
  });
  res.status(201).json({ id: createdId, code, name });
});

router.put('/admin/roles/:code', requireAuth, requirePermission('admin.role.manage'), async (req: AuthRequest, res: Response) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const name = String(req.body?.name || '').trim();
  const description = String(req.body?.description || '').trim();
  const role = await queryOne<{ id: number; name: string; description: string | null }>('SELECT id, name, description FROM roles WHERE code = ?', [code]);
  if (!role) return res.status(404).json({ error: 'Role not found' });
  if (!name) return res.status(400).json({ error: 'Role name is required.' });
  await execute('UPDATE roles SET name = ?, description = ? WHERE id = ?', [name, description || null, role.id]);
  await writeAuditLog({
    user: req.user,
    action: 'admin.role.update',
    entityType: 'role',
    entityId: role.id,
    before: { name: role.name, description: role.description },
    after: { name, description },
    req,
  });
  res.json({ ok: true });
});

router.put('/admin/roles/:code/permissions', requireAuth, requirePermission('admin.role.manage'), async (req: AuthRequest, res: Response) => {
  const roleCode = String(req.params.code || '').trim().toUpperCase();
  const permissionCodes: string[] = Array.isArray(req.body?.permission_codes) ? req.body.permission_codes : [];
  const role = await queryOne<{ id: number; code: string }>('SELECT id, code FROM roles WHERE code = ?', [roleCode]);
  if (!role) return res.status(404).json({ error: 'Role not found' });

  const cleanCodes = [...new Set(permissionCodes.map((c) => String(c).trim()).filter(Boolean))];
  const permRows =
    cleanCodes.length > 0
      ? await query<{ id: number; code: string }>(
          `SELECT id, code FROM permissions WHERE code IN (${cleanCodes.map(() => '?').join(',')})`,
          cleanCodes
        )
      : [];

  await withTransaction(async () => {
    await execute('DELETE FROM role_permissions WHERE role_id = ?', [role.id]);
    for (const p of permRows) {
      await execute('INSERT INTO role_permissions (role_id, permission_id, scope) VALUES (?, ?, ?)', [role.id, p.id, 'all']);
    }
    await writeAuditLog({
      user: req.user,
      action: 'admin.role.permissions.update',
      entityType: 'role',
      entityId: role.id,
      after: { roleCode, permissionCount: permRows.length, permissionCodes: permRows.map((p) => p.code) },
      req,
    });
  });

  res.json({ ok: true, roleCode, permissionCount: permRows.length });
});

// HR Employee Register Integration (Read-only lookup for System Admin user creation & access review)
router.get('/admin/hr-employees', requireAuth, requirePermission('admin.user.manage', 'audit.read'), async (req: AuthRequest, res: Response) => {
  const search = String(req.query.search || '').trim().toLowerCase();
  const dept = String(req.query.department || '').trim();
  const designation = String(req.query.designation || '').trim();
  const accountFilter = String(req.query.account_filter || 'all').trim();

  const clauses: string[] = ['1=1'];
  const params: unknown[] = [];
  if (search) {
    clauses.push('(LOWER(e.employee_number) LIKE ? OR LOWER(e.full_name) LIKE ? OR LOWER(e.department_name) LIKE ? OR LOWER(e.job_position) LIKE ? OR LOWER(COALESCE(e.email, \'\')) LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like, like, like);
  }
  if (dept) {
    clauses.push('e.department_name = ?');
    params.push(dept);
  }
  if (designation) {
    clauses.push('e.job_position = ?');
    params.push(designation);
  }
  if (accountFilter === 'review_required') {
    clauses.push('e.access_review_required = 1');
  }

  const rows = await query<{
    id: number;
    employee_number: string;
    user_id: number | null;
    full_name: string;
    gender: string;
    phone: string | null;
    email: string | null;
    department_name: string;
    job_position: string;
    employment_type: string;
    status: string;
    terminated_at: string | null;
    termination_reason: string | null;
    access_review_required: number;
    access_reviewed_at: string | null;
  }>(
    `SELECT e.id, e.employee_number, e.user_id, e.full_name, e.gender, e.phone, e.email,
            e.department_name, e.job_position, e.employment_type, e.status,
            e.terminated_at, e.termination_reason, e.access_review_required, e.access_reviewed_at
     FROM hr_employees e
     WHERE ${clauses.join(' AND ')}
     ORDER BY e.access_review_required DESC, e.employee_number ASC`,
    params
  );

  const linkedUsers = await query<{
    id: number;
    employee_id: number | null;
    username: string | null;
    email: string;
    active: number;
    status: string | null;
    role_code: string;
  }>(
    `SELECT u.id, u.employee_id, u.username, u.email, u.active, u.status,
            COALESCE((SELECT GROUP_CONCAT(r.code) FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id), '') AS role_code
     FROM users u`
  );

  const usersByEmpId = new Map<number, typeof linkedUsers>();
  const userById = new Map<number, (typeof linkedUsers)[0]>();
  for (const u of linkedUsers) {
    userById.set(u.id, u);
    if (u.employee_id) {
      const arr = usersByEmpId.get(u.employee_id) || [];
      arr.push(u);
      usersByEmpId.set(u.employee_id, arr);
    }
  }

  const enriched = rows
    .map((e) => {
      const matched = [...(usersByEmpId.get(e.id) || [])];
      if (e.user_id && userById.has(e.user_id) && !matched.some((m) => m.id === e.user_id)) {
        matched.push(userById.get(e.user_id)!);
      }
      const primary = matched[0] || null;
      return {
        ...e,
        has_system_account: matched.length > 0,
        account_count: matched.length,
        linked_user_id: primary?.id ?? null,
        linked_username: primary?.username ?? null,
        linked_email: primary?.email ?? null,
        linked_status: primary ? primary.status || (primary.active ? 'active' : 'inactive') : null,
        linked_roles: primary?.role_code || '',
      };
    })
    .filter((e) => {
      if (accountFilter === 'available') return !e.has_system_account && e.status === 'active';
      if (accountFilter === 'provisioned') return e.has_system_account;
      return true;
    });

  res.json({ employees: enriched });
});

router.post('/admin/hr-employees/:id/complete-access-review', requireAuth, requirePermission('admin.user.manage'), async (req: AuthRequest, res: Response) => {
  const empId = Number(req.params.id);
  const note = String(req.body?.note || '').trim();
  const emp = await queryOne<{ id: number; employee_number: string; full_name: string }>('SELECT id, employee_number, full_name FROM hr_employees WHERE id = ?', [empId]);
  if (!emp) return res.status(404).json({ error: 'HR employee not found' });

  await execute('UPDATE hr_employees SET access_review_required = 0, access_reviewed_at = ?, access_reviewed_by = ? WHERE id = ?', [
    nowSql(),
    req.user!.id,
    empId,
  ]);
  await writeAuditLog({
    user: req.user,
    action: 'admin.hr.access_review_completed',
    entityType: 'hr_employee',
    entityId: empId,
    after: { employee_number: emp.employee_number, full_name: emp.full_name, note: note || 'Access review completed' },
    req,
  });
  res.json({ ok: true });
});

router.get('/admin/users', requireAuth, requirePermission('admin.user.manage', 'audit.read', 'hr.manage'), async (_req, res) => {
  const users = await query<Record<string, unknown>>(
    `SELECT u.id, u.employee_id, u.username, u.full_name, u.email, u.specialty, u.active, u.status,
            u.exception_approved, u.must_change_password, u.two_fa_enabled,
            u.failed_attempts, u.locked_until, u.last_login_at, u.created_at,
            e.employee_number, e.department_name AS hr_department_name, e.job_position AS hr_job_position,
            e.status AS hr_status, e.access_review_required,
            COALESCE((SELECT GROUP_CONCAT(r.code) FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id), '') AS role_code,
            COALESCE((SELECT GROUP_CONCAT(r.name) FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id), '') AS role_name,
            COALESCE((SELECT GROUP_CONCAT(d.name) FROM user_departments ud INNER JOIN departments d ON d.id = ud.department_id WHERE ud.user_id = u.id), '') AS department_names,
            (SELECT COUNT(*) FROM user_sessions us WHERE us.user_id = u.id AND us.revoked_at IS NULL AND us.expires_at > ?) AS active_session_count
     FROM users u
     LEFT JOIN hr_employees e ON e.id = u.employee_id OR e.user_id = u.id
     ORDER BY u.id ASC`,
    [nowSql()]
  );

  const [deptMaps, unitMaps] = await Promise.all([
    query<{ user_id: number; department_id: number }>('SELECT user_id, department_id FROM user_departments').catch(() => []),
    query<{ user_id: number; clinic_room_id: number }>('SELECT user_id, clinic_room_id FROM user_clinic_units').catch(() => []),
  ]);
  const deptIdsByUser = new Map<number, number[]>();
  for (const d of deptMaps) {
    const arr = deptIdsByUser.get(d.user_id) || [];
    arr.push(d.department_id);
    deptIdsByUser.set(d.user_id, arr);
  }
  const unitIdsByUser = new Map<number, number[]>();
  for (const r of unitMaps) {
    const arr = unitIdsByUser.get(r.user_id) || [];
    arr.push(r.clinic_room_id);
    unitIdsByUser.set(r.user_id, arr);
  }

  const enriched = users.map((u) => {
    const uid = Number(u.id);
    const derivedStatus = u.status || (Number(u.active) ? (u.locked_until ? 'locked' : 'active') : 'inactive');
    return {
      ...u,
      status: derivedStatus,
      department_ids: deptIdsByUser.get(uid) || [],
      clinic_unit_ids: unitIdsByUser.get(uid) || [],
    };
  });
  res.json({ users: enriched });
});

router.get('/admin/deployment-status', requireAuth, requirePermission('admin.user.manage', 'admin.backup.manage', 'audit.read'), async (_req, res) => {
  const cfg = getDbConfigSummary();
  const [patientsCnt, visitsCnt, jeCnt, auditCnt] = await Promise.all([
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM patients'),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM visits'),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM journal_entries'),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM audit_logs'),
  ]);
  res.json({
    ...cfg,
    counts: {
      patients: Number(patientsCnt?.cnt || 0),
      visits: Number(visitsCnt?.cnt || 0),
      journalEntries: Number(jeCnt?.cnt || 0),
      auditLogs: Number(auditCnt?.cnt || 0),
    },
  });
});

router.post('/admin/users', requireAuth, requirePermission('admin.user.manage'), async (req: AuthRequest, res: Response) => {
  const {
    employee_id,
    full_name,
    username,
    email,
    password,
    generate_temp_password,
    role_code,
    role_codes,
    specialty,
    two_fa_enabled,
    department_ids,
    clinic_unit_ids,
    exception_approved = false,
  } = req.body || {};

  const requestedRoles: string[] = Array.isArray(role_codes) && role_codes.length > 0
    ? role_codes.map((c: unknown) => String(c).trim().toUpperCase()).filter(Boolean)
    : role_code
      ? [String(role_code).trim().toUpperCase()]
      : [];

  if (requestedRoles.length === 0) {
    return res.status(400).json({ error: 'At least one system role must be explicitly assigned.' });
  }
  const createRoleConflict = findRoleConflict(requestedRoles);
  if (createRoleConflict) return res.status(409).json({ error: createRoleConflict });

  let resolvedFullName = String(full_name || '').trim();
  let resolvedEmail = String(email || '').trim().toLowerCase();
  const empIdNum = employee_id ? Number(employee_id) : null;

  if (empIdNum) {
    const emp = await queryOne<{
      id: number;
      employee_number: string;
      user_id: number | null;
      full_name: string;
      email: string | null;
      department_name: string;
      job_position: string;
      status: string;
    }>('SELECT id, employee_number, user_id, full_name, email, department_name, job_position, status FROM hr_employees WHERE id = ?', [empIdNum]);

    if (!emp) {
      return res.status(404).json({ error: 'Selected HR employee record was not found.' });
    }
    if (emp.status !== 'active') {
      return res.status(409).json({ error: `Cannot provision access for HR employee ${emp.employee_number} (status: ${emp.status}).` });
    }
    const existingLinked = await query<{ id: number }>(
      'SELECT id FROM users WHERE employee_id = ? OR id = ?',
      [emp.id, emp.user_id || -1]
    );
    if (existingLinked.length > 0 && !exception_approved) {
      return res.status(409).json({
        error: `One-Account Rule: HR employee ${emp.employee_number} (${emp.full_name}) already has a linked system account. Enable explicit exception approval if a secondary account is justified.`,
        oneAccountViolation: true,
      });
    }
    resolvedFullName = emp.full_name;
    if (!resolvedEmail && emp.email) {
      resolvedEmail = emp.email.trim().toLowerCase();
    }
  } else if (!exception_approved) {
    return res.status(400).json({ error: 'Selecting an existing HR employee record (employee_id) is required unless explicit exception_approved is set.' });
  }

  if (!resolvedFullName || !resolvedEmail) {
    return res.status(400).json({ error: 'Employee full name and work email are required.' });
  }

  const resolvedUsername = (username ? String(username) : resolvedEmail.split('@')[0])
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
  if (!resolvedUsername || resolvedUsername.length < 3) {
    return res.status(400).json({ error: 'A valid username (min 3 characters) is required.' });
  }

  const settings = await getClinicSettings();
  const minPwdLen = Math.max(8, Number(settings.security?.passwordMinLength || 8));
  const rawPassword = generate_temp_password
    ? `C360-${crypto.randomBytes(Math.max(4, Math.ceil(minPwdLen / 2))).toString('hex')}Aa!`
    : String(password || '');
  const pwdPolicyErr = validatePasswordPolicy(rawPassword, settings.security);
  if (pwdPolicyErr) {
    return res.status(400).json({ error: pwdPolicyErr });
  }

  const roleRows = await query<{ id: number; code: string }>(
    `SELECT id, code FROM roles WHERE code IN (${requestedRoles.map(() => '?').join(',')})`,
    requestedRoles
  );
  if (roleRows.length !== new Set(requestedRoles).size) {
    return res.status(400).json({ error: 'One or more invalid role codes.' });
  }

  const [existingEmail, existingUsername] = await Promise.all([
    queryOne<{ id: number }>('SELECT id FROM users WHERE LOWER(email) = ?', [resolvedEmail]),
    queryOne<{ id: number }>('SELECT id FROM users WHERE LOWER(username) = ?', [resolvedUsername]),
  ]);
  if (existingEmail) return res.status(409).json({ error: 'A system user with this email already exists.' });
  if (existingUsername) return res.status(409).json({ error: `Username "${resolvedUsername}" is already in use.` });

  const hasPrivilegedRole = requestedRoles.some((c) => ['ADM', 'ACC', 'MGR'].includes(c));
  const enforce2fa = two_fa_enabled !== undefined ? (two_fa_enabled ? 1 : 0) : hasPrivilegedRole ? 1 : 0;
  const hash = await bcrypt.hash(rawPassword, 12);
  const deptIds = Array.isArray(department_ids) ? [...new Set(department_ids.map(Number).filter(Boolean))] : [];
  const unitIds = Array.isArray(clinic_unit_ids) ? [...new Set(clinic_unit_ids.map(Number).filter(Boolean))] : [];

  const insertedId = await withTransaction(async () => {
    const inserted = await execute(
      `INSERT INTO users (branch_id, department_id, employee_id, username, full_name, email, password_hash, specialty, active, status, exception_approved, must_change_password, two_fa_enabled)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, 1, ?)`,
      [deptIds[0] ?? null, empIdNum, resolvedUsername, resolvedFullName, resolvedEmail, hash, specialty || null, exception_approved ? 1 : 0, enforce2fa]
    );
    for (const r of roleRows) {
      await execute('INSERT INTO user_roles (user_id, role_id, branch_id) VALUES (?, ?, 1)', [inserted.insertId, r.id]);
    }
    for (let idx = 0; idx < deptIds.length; idx++) {
      await execute('INSERT INTO user_departments (user_id, department_id, is_primary) VALUES (?, ?, ?)', [
        inserted.insertId,
        deptIds[idx],
        idx === 0 ? 1 : 0,
      ]);
    }
    for (const unitId of unitIds) {
      await execute('INSERT INTO user_clinic_units (user_id, clinic_room_id) VALUES (?, ?)', [inserted.insertId, unitId]);
    }
    if (empIdNum) {
      await execute('UPDATE hr_employees SET user_id = COALESCE(user_id, ?), updated_at = ? WHERE id = ?', [
        inserted.insertId,
        nowSql(),
        empIdNum,
      ]);
    }
    await writeAuditLog({
      user: req.user,
      action: 'admin.user.create',
      entityType: 'user',
      entityId: inserted.insertId,
      after: {
        employee_id: empIdNum,
        username: resolvedUsername,
        email: resolvedEmail,
        roles: requestedRoles,
        department_ids: deptIds,
        clinic_unit_ids: unitIds,
        exception_approved: Boolean(exception_approved),
        two_fa_enabled: Boolean(enforce2fa),
      },
      req,
    });
    return inserted.insertId;
  });

  res.status(201).json({
    id: insertedId,
    username: resolvedUsername,
    email: resolvedEmail,
    tempPassword: generate_temp_password ? rawPassword : undefined,
  });
});

router.put('/admin/users/:id', requireAuth, requirePermission('admin.user.manage'), async (req: AuthRequest, res: Response) => {
  const targetId = Number(req.params.id);
  const target = await queryOne<{
    id: number;
    employee_id: number | null;
    username: string | null;
    email: string;
    specialty: string | null;
    two_fa_enabled: number;
  }>('SELECT id, employee_id, username, email, specialty, two_fa_enabled FROM users WHERE id = ?', [targetId]);
  if (!target) return res.status(404).json({ error: 'User not found' });

  const { username, email, specialty, two_fa_enabled, department_ids, clinic_unit_ids } = req.body || {};
  const nextEmail = email ? String(email).trim().toLowerCase() : target.email;
  const nextUsername = username ? String(username).trim().toLowerCase().replace(/[^a-z0-9._-]/g, '') : target.username;
  if (!nextEmail || !nextUsername) {
    return res.status(400).json({ error: 'Valid email and username are required.' });
  }
  const dupEmail = await queryOne('SELECT id FROM users WHERE LOWER(email) = ? AND id != ?', [nextEmail, targetId]);
  if (dupEmail) return res.status(409).json({ error: 'Email already assigned to another user.' });
  const dupUser = await queryOne('SELECT id FROM users WHERE LOWER(username) = ? AND id != ?', [nextUsername, targetId]);
  if (dupUser) return res.status(409).json({ error: 'Username already assigned to another user.' });

  const deptIds = Array.isArray(department_ids) ? [...new Set(department_ids.map(Number).filter(Boolean))] : null;
  const unitIds = Array.isArray(clinic_unit_ids) ? [...new Set(clinic_unit_ids.map(Number).filter(Boolean))] : null;

  await withTransaction(async () => {
    await execute(
      'UPDATE users SET username = ?, email = ?, specialty = ?, two_fa_enabled = ?, department_id = COALESCE(?, department_id), updated_at = ? WHERE id = ?',
      [
        nextUsername,
        nextEmail,
        specialty !== undefined ? specialty || null : target.specialty,
        two_fa_enabled !== undefined ? (two_fa_enabled ? 1 : 0) : target.two_fa_enabled,
        deptIds ? deptIds[0] ?? null : null,
        nowSql(),
        targetId,
      ]
    );
    if (deptIds) {
      await execute('DELETE FROM user_departments WHERE user_id = ?', [targetId]);
      for (let i = 0; i < deptIds.length; i++) {
        await execute('INSERT INTO user_departments (user_id, department_id, is_primary) VALUES (?, ?, ?)', [
          targetId,
          deptIds[i],
          i === 0 ? 1 : 0,
        ]);
      }
    }
    if (unitIds) {
      await execute('DELETE FROM user_clinic_units WHERE user_id = ?', [targetId]);
      for (const uid of unitIds) {
        await execute('INSERT INTO user_clinic_units (user_id, clinic_room_id) VALUES (?, ?)', [targetId, uid]);
      }
    }
    await writeAuditLog({
      user: req.user,
      action: 'admin.user.update',
      entityType: 'user',
      entityId: targetId,
      before: { username: target.username, email: target.email, specialty: target.specialty },
      after: { username: nextUsername, email: nextEmail, specialty, department_ids: deptIds, clinic_unit_ids: unitIds },
      req,
    });
  });

  res.json({ ok: true });
});

router.put('/admin/users/:id/roles', requireAuth, requirePermission('admin.user.manage'), async (req: AuthRequest, res: Response) => {
  const targetId = Number(req.params.id);
  const roleCodes: string[] = Array.isArray(req.body?.role_codes)
    ? [...new Set<string>((req.body.role_codes as unknown[]).map((c) => String(c).trim().toUpperCase()).filter(Boolean))]
    : [];
  if (roleCodes.length === 0) {
    return res.status(400).json({ error: 'At least one role_code must be assigned.' });
  }
  if (targetId === req.user!.id) {
    return res.status(403).json({ error: 'Segregation of duties: your own roles must be changed by another administrator.' });
  }
  const roleConflict = findRoleConflict(roleCodes);
  if (roleConflict) return res.status(409).json({ error: roleConflict });

  const target = await queryOne<{ id: number; email: string }>('SELECT id, email FROM users WHERE id = ?', [targetId]);
  if (!target) return res.status(404).json({ error: 'User not found' });

  const roleRows = await query<{ id: number; code: string }>(
    `SELECT id, code FROM roles WHERE code IN (${roleCodes.map(() => '?').join(',')})`,
    roleCodes
  );
  if (roleRows.length !== roleCodes.length) {
    return res.status(400).json({ error: 'One or more role codes do not exist.' });
  }

  await withTransaction(async () => {
    const prevRoles = await query<{ code: string }>(
      'SELECT r.code FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?',
      [targetId]
    );
    await execute('DELETE FROM user_roles WHERE user_id = ?', [targetId]);
    for (const r of roleRows) {
      await execute('INSERT INTO user_roles (user_id, role_id, branch_id) VALUES (?, ?, 1)', [targetId, r.id]);
    }
    await writeAuditLog({
      user: req.user,
      action: 'admin.user.roles.update',
      entityType: 'user',
      entityId: targetId,
      before: { roles: prevRoles.map((r) => r.code) },
      after: { roles: roleCodes },
      req,
    });
  });

  res.json({ ok: true, roles: roleCodes });
});

router.patch('/admin/users/:id/status', requireAuth, requirePermission('admin.user.manage'), async (req: AuthRequest, res: Response) => {
  const targetId = Number(req.params.id);
  const action = String(req.body?.action || '').trim();
  const reason = String(req.body?.reason || '').trim();
  const allowedActions = new Set(['activate', 'deactivate', 'lock', 'unlock', 'reset_password', 'revoke_sessions']);
  if (!allowedActions.has(action)) {
    return res.status(400).json({ error: 'Invalid status action.' });
  }
  if (targetId === req.user!.id && ['deactivate', 'lock'].includes(action)) {
    return res.status(409).json({ error: 'Administrators cannot lock or deactivate their own active session.' });
  }

  const target = await queryOne<{ id: number; employee_id: number | null; email: string; active: number; status: string | null }>(
    'SELECT id, employee_id, email, active, status FROM users WHERE id = ?',
    [targetId]
  );
  if (!target) return res.status(404).json({ error: 'User not found' });

  let tempPasswordOut: string | undefined;
  let revokedCount = 0;

  if (action === 'activate') {
    const hrEmp = await getLinkedHrEmployeeStatus(targetId, target.employee_id ?? null);
    if (hrEmp && hrEmp.status !== 'active') {
      return res.status(409).json({
        error: `Cannot activate user account: linked HR employee is '${hrEmp.status}'. Reactivate the HR employee record first.`,
      });
    }
    await execute("UPDATE users SET active = 1, status = 'active', failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?", [
      nowSql(),
      targetId,
    ]);
  } else if (action === 'deactivate') {
    await execute("UPDATE users SET active = 0, status = 'inactive', updated_at = ? WHERE id = ?", [nowSql(), targetId]);
    revokedCount = await revokeAllUserSessions(targetId, req.user!.id);
  } else if (action === 'lock') {
    await execute("UPDATE users SET status = 'locked', locked_until = '2099-12-31 23:59:59', updated_at = ? WHERE id = ?", [
      nowSql(),
      targetId,
    ]);
    revokedCount = await revokeAllUserSessions(targetId, req.user!.id);
  } else if (action === 'unlock') {
    const hrEmp = target.active ? await getLinkedHrEmployeeStatus(targetId, target.employee_id ?? null) : null;
    const nextStatus = target.active && (!hrEmp || hrEmp.status === 'active') ? 'active' : 'inactive';
    await execute('UPDATE users SET failed_attempts = 0, locked_until = NULL, status = ?, updated_at = ? WHERE id = ?', [
      nextStatus,
      nowSql(),
      targetId,
    ]);
  } else if (action === 'reset_password') {
    const settings = await getClinicSettings();
    const minPwdLen = Math.max(8, Number(settings.security?.passwordMinLength || 8));
    const requestedPwd = req.body?.new_password ? String(req.body.new_password) : '';
    const tempPwd = requestedPwd
      ? requestedPwd
      : `C360-${crypto.randomBytes(Math.max(4, Math.ceil(minPwdLen / 2))).toString('hex')}Aa!`;
    const pwdPolicyErr = validatePasswordPolicy(tempPwd, settings.security);
    if (pwdPolicyErr) {
      return res.status(400).json({ error: pwdPolicyErr });
    }
    const hash = await bcrypt.hash(tempPwd, 12);
    await execute('UPDATE users SET password_hash = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?', [
      hash,
      nowSql(),
      targetId,
    ]);
    revokedCount = await revokeAllUserSessions(targetId, req.user!.id);
    tempPasswordOut = tempPwd;
  } else if (action === 'revoke_sessions') {
    revokedCount = await revokeAllUserSessions(targetId, req.user!.id);
  }

  await writeAuditLog({
    user: req.user,
    action: `admin.user.${action}`,
    entityType: 'user',
    entityId: targetId,
    before: { active: Boolean(target.active), status: target.status },
    after: { action, revokedSessions: revokedCount },
    reason: reason || null,
    req,
  });

  res.json({ ok: true, action, revokedSessions: revokedCount, tempPassword: tempPasswordOut });
});

router.post('/admin/users/:id/unlock', requireAuth, requirePermission('admin.user.manage'), async (req: AuthRequest, res: Response) => {
  const targetId = Number(req.params.id);
  const target = await queryOne<{ id: number; email: string; active: number; failed_attempts: number; locked_until: string | null }>(
    'SELECT id, email, active, failed_attempts, locked_until FROM users WHERE id = ?',
    [targetId]
  );
  if (!target) return res.status(404).json({ error: 'User not found' });

  await execute('UPDATE users SET failed_attempts = 0, locked_until = NULL, status = ?, updated_at = ? WHERE id = ?', [
    target.active ? 'active' : 'inactive',
    nowSql(),
    targetId,
  ]);
  await writeAuditLog({
    user: req.user,
    action: 'admin.user.unlock',
    entityType: 'user',
    entityId: targetId,
    before: { failed_attempts: target.failed_attempts, locked_until: target.locked_until },
    after: { failed_attempts: 0, locked_until: null },
    req,
  });
  res.json({ ok: true });
});

router.patch('/admin/users/:id/toggle', requireAuth, requirePermission('admin.user.manage'), async (req: AuthRequest, res: Response) => {
  const targetId = Number(req.params.id);
  if (targetId === req.user!.id) {
    return res.status(409).json({ error: 'Administrators cannot deactivate their own account.' });
  }
  const target = await queryOne<{ id: number; employee_id: number | null; active: number; email: string }>(
    'SELECT id, employee_id, active, email FROM users WHERE id = ?',
    [targetId]
  );
  if (!target) return res.status(404).json({ error: 'User not found' });

  const nextActive = target.active ? 0 : 1;
  if (nextActive === 1) {
    const hrEmp = await getLinkedHrEmployeeStatus(targetId, target.employee_id ?? null);
    if (hrEmp && hrEmp.status !== 'active') {
      return res.status(409).json({
        error: `Cannot activate user account: linked HR employee is '${hrEmp.status}'. Reactivate the HR employee record first.`,
      });
    }
  }
  await execute('UPDATE users SET active = ?, status = ?, updated_at = ? WHERE id = ?', [
    nextActive,
    nextActive ? 'active' : 'inactive',
    nowSql(),
    targetId,
  ]);
  if (!nextActive) {
    await revokeAllUserSessions(targetId, req.user!.id);
  }

  await writeAuditLog({
    user: req.user,
    action: nextActive ? 'admin.user.activate' : 'admin.user.deactivate',
    entityType: 'user',
    entityId: targetId,
    before: { active: Boolean(target.active) },
    after: { active: Boolean(nextActive) },
    req,
  });

  res.json({ ok: true, active: Boolean(nextActive) });
});

router.get(
  '/admin/users/:id/sessions',
  requireAuth,
  authorize(['admin.user.manage', 'audit.read'], {
    audit: { action: 'admin.user.sessions.read', entityType: 'user', entityIdParam: 'id' },
  }),
  async (req: AuthRequest, res: Response) => {
  const targetId = Number(req.params.id);
  const sessions = await query(
    `SELECT jti, user_id, ip_address, user_agent, created_at, last_seen_at, expires_at, revoked_at, revoked_by
     FROM user_sessions
     WHERE user_id = ?
     ORDER BY created_at DESC
     LIMIT 30`,
    [targetId]
  );
  res.json({ sessions });
});

router.delete(
  '/admin/users/:id/sessions/:jti',
  requireAuth,
  authorize('admin.user.manage', {
    audit: { action: 'admin.user.session_revoked', entityType: 'user', entityIdParam: 'id', dedupeIfAudited: true },
  }),
  async (req: AuthRequest, res: Response) => {
  const targetId = Number(req.params.id);
  const jti = String(req.params.jti || '').trim();
  const sess = await queryOne<{ jti: string; expires_at: string }>(
    'SELECT jti, expires_at FROM user_sessions WHERE jti = ? AND user_id = ?',
    [jti, targetId]
  );
  if (!sess) return res.status(404).json({ error: 'Session not found for user' });
  const expSec = Math.floor(new Date(`${String(sess.expires_at).replace(' ', 'T')}Z`).getTime() / 1000);
  await revokeToken(jti, Number.isFinite(expSec) ? expSec : undefined, req.user!.id);
  await writeAuditLog({
    user: req.user,
    action: 'admin.user.session_revoked',
    entityType: 'user',
    entityId: targetId,
    after: { jti },
    req,
  });
  res.json({ ok: true });
});

router.delete(
  '/admin/users/:id/sessions',
  requireAuth,
  authorize('admin.user.manage', {
    audit: { action: 'admin.user.sessions_revoked_all', entityType: 'user', entityIdParam: 'id', dedupeIfAudited: true },
  }),
  async (req: AuthRequest, res: Response) => {
  const targetId = Number(req.params.id);
  const revokedCount = await revokeAllUserSessions(targetId, req.user!.id);
  await writeAuditLog({
    user: req.user,
    action: 'admin.user.sessions_revoked_all',
    entityType: 'user',
    entityId: targetId,
    after: { revokedCount },
    req,
  });
  res.json({ ok: true, revokedCount });
});

router.get(
  '/admin/users/:id/activity',
  requireAuth,
  authorize(['admin.user.manage', 'audit.read'], {
    audit: { action: 'admin.user.activity.read', entityType: 'user', entityIdParam: 'id' },
  }),
  async (req: AuthRequest, res: Response) => {
  const targetId = Number(req.params.id);
  const logs = await query(
    'SELECT * FROM audit_logs WHERE user_id = ? ORDER BY id DESC LIMIT 60',
    [targetId]
  );
  res.json({ logs });
});

// Department-scoped operational summary endpoint enforcing department isolation + audit hook
router.get(
  '/departments/:departmentId/overview',
  requireAuth,
  authorize(['visit.read', 'admin.config.manage', 'admin.user.manage', 'audit.read'], {
    checkDepartment: true,
    departmentParam: 'departmentId',
    audit: { action: 'department.overview.read', entityType: 'department', entityIdParam: 'departmentId' },
  }),
  async (req: AuthRequest, res: Response) => {
    const departmentId = Number(req.params.departmentId);
    const dept = await queryOne<Record<string, unknown>>('SELECT * FROM departments WHERE id = ?', [departmentId]);
    if (!dept) return res.status(404).json({ error: 'Department not found' });
    const [rooms, staff] = await Promise.all([
      query('SELECT id, room_code, name, room_type, capacity, active FROM clinic_rooms WHERE department_id = ? ORDER BY room_code ASC', [departmentId]),
      query(
        `SELECT u.id, u.username, u.full_name, u.specialty, u.status
         FROM user_departments ud
         INNER JOIN users u ON u.id = ud.user_id
         WHERE ud.department_id = ? AND u.active = 1
         ORDER BY u.full_name ASC`,
        [departmentId]
      ),
    ]);
    res.json({ department: dept, rooms, staff });
  }
);

// Clinic Configuration: Departments, Specialties, Clinic Rooms & Doctor Profiles
router.get('/admin/departments', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage', 'catalog.manage', 'audit.read', 'hr.manage'), async (_req, res) => {
  const departments = await query(
    `SELECT d.*,
            (SELECT COUNT(*) FROM user_departments ud WHERE ud.department_id = d.id) AS assigned_staff_count,
            (SELECT COUNT(*) FROM clinic_rooms cr WHERE cr.department_id = d.id AND cr.active = 1) AS active_room_count
     FROM departments d
     ORDER BY d.code ASC`
  );
  res.json({ departments });
});

router.post('/admin/departments', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage'), async (req: AuthRequest, res: Response) => {
  const code = String(req.body?.code || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
  const name = String(req.body?.name || '').trim();
  const category = String(req.body?.category || 'clinical').trim().toLowerCase();
  const headName = String(req.body?.head_name || '').trim();
  const description = String(req.body?.description || '').trim();
  if (!code || !name) return res.status(400).json({ error: 'Department code and name are required.' });
  const dup = await queryOne('SELECT id FROM departments WHERE code = ?', [code]);
  if (dup) return res.status(409).json({ error: `Department code ${code} already exists.` });
  const ins = await execute(
    'INSERT INTO departments (branch_id, code, name, category, head_name, description, active) VALUES (1, ?, ?, ?, ?, ?, 1)',
    [code, name, category || 'clinical', headName || null, description || null]
  );
  await writeAuditLog({
    user: req.user,
    action: 'admin.department.create',
    entityType: 'department',
    entityId: ins.insertId,
    after: { code, name, category, headName },
    req,
  });
  res.status(201).json({ id: ins.insertId });
});

router.put('/admin/departments/:id', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const existing = await queryOne('SELECT * FROM departments WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Department not found' });
  const { name, category, head_name, description, active } = req.body || {};
  await execute(
    'UPDATE departments SET name = ?, category = ?, head_name = ?, description = ?, active = ? WHERE id = ?',
    [
      String(name || existing.name).trim(),
      String(category || existing.category || 'clinical').trim(),
      head_name !== undefined ? String(head_name || '').trim() || null : existing.head_name,
      description !== undefined ? String(description || '').trim() || null : existing.description,
      active !== undefined ? (Number(active) ? 1 : 0) : existing.active,
      id,
    ]
  );
  await writeAuditLog({
    user: req.user,
    action: 'admin.department.update',
    entityType: 'department',
    entityId: id,
    after: { name, category, head_name, active },
    req,
  });
  res.json({ ok: true });
});

router.get('/admin/specialties', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage', 'catalog.manage', 'visit.read'), async (_req, res) => {
  const specialties = await query(
    `SELECT s.*, d.name AS department_name
     FROM specialties s
     LEFT JOIN departments d ON d.id = s.department_id
     ORDER BY s.name ASC`
  );
  res.json({ specialties });
});

router.post('/admin/specialties', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage'), async (req: AuthRequest, res: Response) => {
  const code = String(req.body?.code || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
  const name = String(req.body?.name || '').trim();
  const departmentId = req.body?.department_id ? Number(req.body.department_id) : null;
  const description = String(req.body?.description || '').trim();
  const fee = Math.max(0, Number(req.body?.consultation_fee ?? 45));
  if (!code || !name) return res.status(400).json({ error: 'Specialty code and name are required.' });
  const dup = await queryOne('SELECT id FROM specialties WHERE code = ?', [code]);
  if (dup) return res.status(409).json({ error: `Specialty code ${code} already exists.` });
  const ins = await execute(
    'INSERT INTO specialties (code, name, department_id, description, consultation_fee, active) VALUES (?, ?, ?, ?, ?, 1)',
    [code, name, departmentId, description || null, fee]
  );
  await writeAuditLog({
    user: req.user,
    action: 'admin.specialty.create',
    entityType: 'specialty',
    entityId: ins.insertId,
    after: { code, name, fee },
    req,
  });
  res.status(201).json({ id: ins.insertId });
});

router.put('/admin/specialties/:id', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const existing = await queryOne('SELECT * FROM specialties WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Specialty not found' });
  const { name, department_id, description, consultation_fee, active } = req.body || {};
  await execute(
    'UPDATE specialties SET name = ?, department_id = ?, description = ?, consultation_fee = ?, active = ? WHERE id = ?',
    [
      String(name || existing.name).trim(),
      department_id !== undefined ? (department_id ? Number(department_id) : null) : existing.department_id,
      description !== undefined ? String(description || '').trim() || null : existing.description,
      consultation_fee !== undefined ? Math.max(0, Number(consultation_fee)) : existing.consultation_fee,
      active !== undefined ? (Number(active) ? 1 : 0) : existing.active,
      id,
    ]
  );
  await writeAuditLog({
    user: req.user,
    action: 'admin.specialty.update',
    entityType: 'specialty',
    entityId: id,
    after: { name, consultation_fee, active },
    req,
  });
  res.json({ ok: true });
});

router.get('/admin/clinic-rooms', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage', 'catalog.manage', 'visit.read'), async (_req, res) => {
  const rooms = await query(
    `SELECT cr.*, d.name AS department_name, sp.name AS specialty_name
     FROM clinic_rooms cr
     LEFT JOIN departments d ON d.id = cr.department_id
     LEFT JOIN specialties sp ON sp.id = cr.specialty_id
     ORDER BY cr.room_code ASC`
  );
  res.json({ rooms });
});

router.post('/admin/clinic-rooms', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage'), async (req: AuthRequest, res: Response) => {
  const roomCode = String(req.body?.room_code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const name = String(req.body?.name || '').trim();
  const departmentId = req.body?.department_id ? Number(req.body.department_id) : null;
  const specialtyId = req.body?.specialty_id ? Number(req.body.specialty_id) : null;
  const roomType = String(req.body?.room_type || 'consultation').trim().toLowerCase();
  const capacity = Math.max(1, Number(req.body?.capacity || 1));
  if (!roomCode || !name) return res.status(400).json({ error: 'Room code and name are required.' });
  const dup = await queryOne('SELECT id FROM clinic_rooms WHERE room_code = ?', [roomCode]);
  if (dup) return res.status(409).json({ error: `Room code ${roomCode} already exists.` });
  const ins = await execute(
    'INSERT INTO clinic_rooms (room_code, name, department_id, specialty_id, room_type, capacity, active) VALUES (?, ?, ?, ?, ?, ?, 1)',
    [roomCode, name, departmentId, specialtyId, roomType, capacity]
  );
  await writeAuditLog({
    user: req.user,
    action: 'admin.clinic_room.create',
    entityType: 'clinic_room',
    entityId: ins.insertId,
    after: { roomCode, name, roomType, capacity },
    req,
  });
  res.status(201).json({ id: ins.insertId });
});

router.put('/admin/clinic-rooms/:id', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const existing = await queryOne('SELECT * FROM clinic_rooms WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Clinic room not found' });
  const { name, department_id, specialty_id, room_type, capacity, active } = req.body || {};
  await execute(
    'UPDATE clinic_rooms SET name = ?, department_id = ?, specialty_id = ?, room_type = ?, capacity = ?, active = ? WHERE id = ?',
    [
      String(name || existing.name).trim(),
      department_id !== undefined ? (department_id ? Number(department_id) : null) : existing.department_id,
      specialty_id !== undefined ? (specialty_id ? Number(specialty_id) : null) : existing.specialty_id,
      String(room_type || existing.room_type).trim().toLowerCase(),
      capacity !== undefined ? Math.max(1, Number(capacity)) : existing.capacity,
      active !== undefined ? (Number(active) ? 1 : 0) : existing.active,
      id,
    ]
  );
  await writeAuditLog({
    user: req.user,
    action: 'admin.clinic_room.update',
    entityType: 'clinic_room',
    entityId: id,
    after: { name, room_type, capacity, active },
    req,
  });
  res.json({ ok: true });
});

router.get('/admin/doctors', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage', 'visit.read'), async (_req, res) => {
  const doctors = await query(
    `SELECT u.id, u.username, u.full_name, u.email, u.specialty, u.active, u.status,
            e.employee_number, e.department_name AS hr_department_name, e.licence_number, e.licence_expiry,
            COALESCE((SELECT GROUP_CONCAT(cr.room_code || ' (' || cr.name || ')')
                      FROM user_clinic_units ucu
                      INNER JOIN clinic_rooms cr ON cr.id = ucu.clinic_room_id
                      WHERE ucu.user_id = u.id), '') AS assigned_rooms,
            (SELECT COUNT(*) FROM visits v WHERE v.doctor_id = u.id AND v.status != 'closed') AS active_visits_count
     FROM users u
     INNER JOIN user_roles ur ON ur.user_id = u.id
     INNER JOIN roles r ON r.id = ur.role_id AND r.code = 'DOC'
     LEFT JOIN hr_employees e ON e.id = u.employee_id OR e.user_id = u.id
     ORDER BY u.full_name ASC`
  );
  res.json({ doctors });
});

router.get('/admin/backup-status', requireAuth, requirePermission('admin.user.manage', 'admin.backup.manage', 'audit.read'), async (_req, res) => {
  const cfg = getDbConfigSummary();
  const settings = await getClinicSettings();
  let sqliteFileBytes: number | null = null;
  let sqliteIntegrity = 'n/a';
  if (cfg.dialect === 'sqlite') {
    const dbPath = process.env.SQLITE_PATH ? path.resolve(process.env.SQLITE_PATH) : path.resolve(process.cwd(), 'clinic360.db');
    try {
      const stat = fs.statSync(dbPath);
      sqliteFileBytes = stat.size;
    } catch {
      sqliteFileBytes = null;
    }
    const check = await queryOne<{ integrity_check?: string }>('PRAGMA integrity_check').catch(() => null);
    sqliteIntegrity = check?.integrity_check || 'ok';
  }
  const [patientsCnt, visitsCnt, invoicesCnt, auditCnt, empCnt, userCnt, activeSessCnt] = await Promise.all([
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM patients'),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM visits'),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM invoices'),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM audit_logs'),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM hr_employees'),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users'),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM user_sessions WHERE revoked_at IS NULL AND expires_at > ?', [nowSql()]),
  ]);
  res.json({
    dialect: cfg.dialect,
    mysqlConfigured: cfg.mysqlConfigured,
    sqliteFileBytes,
    sqliteIntegrity,
    lastBackupVerifiedAt: settings.lastBackupVerifiedAt,
    lastBackupVerifiedBy: settings.lastBackupVerifiedBy,
    tableCounts: {
      patients: Number(patientsCnt?.cnt || 0),
      visits: Number(visitsCnt?.cnt || 0),
      invoices: Number(invoicesCnt?.cnt || 0),
      auditLogs: Number(auditCnt?.cnt || 0),
      hrEmployees: Number(empCnt?.cnt || 0),
      users: Number(userCnt?.cnt || 0),
      activeSessions: Number(activeSessCnt?.cnt || 0),
    },
  });
});

router.post('/admin/backup/verify', requireAuth, requirePermission('admin.user.manage', 'admin.backup.manage'), async (req: AuthRequest, res: Response) => {
  const cfg = getDbConfigSummary();
  const chain = await verifyAuditChain();
  let integrityOk = true;
  let integrityDetail = 'MySQL InnoDB engine active';
  if (cfg.dialect === 'sqlite') {
    const check = await queryOne<{ integrity_check?: string }>('PRAGMA integrity_check').catch(() => null);
    integrityOk = (check?.integrity_check || 'ok') === 'ok';
    integrityDetail = check?.integrity_check || 'ok';
  }
  const verifiedAt = nowSql();
  const entries: Array<[string, string]> = [
    ['last_backup_verified_at', verifiedAt],
    ['last_backup_verified_by', req.user!.fullName],
  ];
  for (const [k, v] of entries) {
    const existing = await queryOne('SELECT setting_key FROM system_settings WHERE setting_key = ?', [k]);
    if (existing) {
      await execute('UPDATE system_settings SET setting_value = ?, updated_by = ?, updated_at = ? WHERE setting_key = ?', [
        v,
        req.user!.id,
        verifiedAt,
        k,
      ]);
    } else {
      await execute('INSERT INTO system_settings (setting_key, setting_value, updated_by, updated_at) VALUES (?, ?, ?, ?)', [
        k,
        v,
        req.user!.id,
        verifiedAt,
      ]);
    }
  }
  await writeAuditLog({
    user: req.user,
    action: 'admin.backup.verify',
    entityType: 'system',
    entityId: cfg.dialect,
    after: { integrityOk, integrityDetail, auditChainValid: chain.valid, auditRows: chain.totalRows, verifiedAt },
    req,
  });
  res.json({ ok: true, verifiedAt, integrityOk, integrityDetail, auditChain: chain });
});

export default router;
