import { type Response } from 'express';
import { execute, getDialect, nowSql, queryOne } from '../db.ts';
import { type AuthRequest, requireAuth, requirePermission, writeAuditLog } from '../auth.ts';
import { createRealtimeTicket, registerRealtimeClient } from '../realtime.ts';
import { createAsyncRouter, getClinicSettings } from './shared.ts';

const router = createAsyncRouter();

router.get('/health', async (_req, res) => {
  try {
    await queryOne('SELECT 1 AS ok');
    res.json({ ok: true, db: 'connected', dialect: getDialect(), service: 'Clinic360 API' });
  } catch {
    res.status(503).json({ ok: false, db: 'disconnected', dialect: getDialect(), service: 'Clinic360 API' });
  }
});

router.post('/events/ticket', requireAuth, (req: AuthRequest, res: Response) => {
  const ticket = createRealtimeTicket(req.user!.id);
  res.json({ ticket });
});

router.get('/events/stream', requireAuth, (req: AuthRequest, res: Response) => {
  registerRealtimeClient(req, res, { id: req.user!.id, roles: req.user!.roles });
});

router.get('/settings/public', async (_req, res) => {
  const s = await getClinicSettings();
  res.json({
    clinicName: s.clinicName,
    currencyCode: s.currencyCode,
    currencySymbol: s.currencySymbol,
    timezone: s.timezone,
  });
});

router.get('/admin/settings', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage', 'catalog.manage'), async (_req, res) => {
  const settings = await getClinicSettings();
  res.json({ settings });
});

router.put('/admin/settings', requireAuth, requirePermission('admin.user.manage', 'admin.config.manage'), async (req: AuthRequest, res: Response) => {
  const {
    clinicName,
    currencyCode,
    currencySymbol,
    timezone,
    expenseAutoPostLimit,
    profile,
    clinical,
    billing,
    notifications,
    documents,
    security,
  } = req.body || {};
  const updates: Array<[string, string]> = [];
  if (typeof clinicName === 'string' && clinicName.trim()) updates.push(['clinic_name', clinicName.trim()]);
  if (typeof currencyCode === 'string' && currencyCode.trim()) updates.push(['currency_code', currencyCode.trim().toUpperCase()]);
  if (typeof currencySymbol === 'string' && currencySymbol.trim()) updates.push(['currency_symbol', currencySymbol.trim()]);
  if (typeof timezone === 'string' && timezone.trim()) updates.push(['timezone', timezone.trim()]);
  if (expenseAutoPostLimit !== undefined && Number(expenseAutoPostLimit) >= 0) {
    updates.push(['expense_auto_post_limit', String(Number(expenseAutoPostLimit))]);
  }
  if (profile && typeof profile === 'object') updates.push(['clinic_profile_json', JSON.stringify(profile)]);
  if (clinical && typeof clinical === 'object') updates.push(['clinical_config_json', JSON.stringify(clinical)]);
  if (billing && typeof billing === 'object') updates.push(['billing_config_json', JSON.stringify(billing)]);
  if (notifications && typeof notifications === 'object') updates.push(['notifications_config_json', JSON.stringify(notifications)]);
  if (documents && typeof documents === 'object') updates.push(['documents_config_json', JSON.stringify(documents)]);
  if (security && typeof security === 'object') updates.push(['security_config_json', JSON.stringify(security)]);

  for (const [k, v] of updates) {
    const existing = await queryOne('SELECT setting_key FROM system_settings WHERE setting_key = ?', [k]);
    if (existing) {
      await execute('UPDATE system_settings SET setting_value = ?, updated_by = ?, updated_at = ? WHERE setting_key = ?', [
        v,
        req.user!.id,
        nowSql(),
        k,
      ]);
    } else {
      await execute('INSERT INTO system_settings (setting_key, setting_value, updated_by, updated_at) VALUES (?, ?, ?, ?)', [
        k,
        v,
        req.user!.id,
        nowSql(),
      ]);
    }
  }

  await writeAuditLog({
    user: req.user,
    action: 'admin.settings.update',
    entityType: 'system_settings',
    entityId: 'global',
    after: Object.fromEntries(updates.map(([k]) => [k, k.endsWith('_json') ? 'updated' : updates.find(([uk]) => uk === k)?.[1]])),
    req,
  });

  res.json({ settings: await getClinicSettings() });
});

export default router;
