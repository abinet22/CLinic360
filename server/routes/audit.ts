import { type Response } from 'express';
import { query } from '../db.ts';
import {
  type AuthRequest,
  auditAction,
  requireAuth,
  requirePermission,
  verifyAuditChain,
  writeAuditLog,
} from '../auth.ts';
import { createAsyncRouter } from './shared.ts';

const router = createAsyncRouter();

const lastAuditViewByUser = new Map<number, number>();

router.get('/audit-logs', requireAuth, requirePermission('audit.read'), async (req: AuthRequest, res: Response) => {
  const actionFilter = req.query.action ? String(req.query.action).trim() : '';
  const entityType = req.query.entity_type ? String(req.query.entity_type).trim() : '';
  const userId = req.query.user_id ? Number(req.query.user_id) : null;
  const fromDate = req.query.from ? String(req.query.from).slice(0, 10) : '';
  const toDate = req.query.to ? String(req.query.to).slice(0, 10) : '';
  const limit = Math.min(250, Math.max(10, Number(req.query.limit || 120)));
  const offset = Math.max(0, Number(req.query.offset || 0));

  let sql = 'SELECT * FROM audit_logs WHERE 1=1';
  const params: unknown[] = [];
  if (actionFilter) {
    sql += ' AND (action LIKE ? OR user_name LIKE ? OR entity_type LIKE ?)';
    const like = `%${actionFilter}%`;
    params.push(like, like, like);
  }
  if (entityType) {
    sql += ' AND entity_type = ?';
    params.push(entityType);
  }
  if (userId) {
    sql += ' AND user_id = ?';
    params.push(userId);
  }
  if (fromDate) {
    sql += ' AND occurred_at >= ?';
    params.push(`${fromDate} 00:00:00`);
  }
  if (toDate) {
    sql += ' AND occurred_at <= ?';
    params.push(`${toDate} 23:59:59`);
  }
  sql += ' ORDER BY id DESC LIMIT ? OFFSET ?';
  const logs = await query(sql, [...params, limit, offset]);

  const lastViewed = lastAuditViewByUser.get(req.user!.id) || 0;
  if (Date.now() - lastViewed > 60_000) {
    lastAuditViewByUser.set(req.user!.id, Date.now());
    await writeAuditLog({
      user: req.user,
      action: 'audit.log.viewed',
      entityType: 'audit_log',
      after: { filter: actionFilter || 'all', rowCount: logs.length },
      req,
    });
  }

  res.json({ logs });
});

router.get('/audit-logs/export', requireAuth, requirePermission('audit.read'), async (req: AuthRequest, res: Response) => {
  const fromDate = req.query.from ? String(req.query.from).slice(0, 10) : '2020-01-01';
  const toDate = req.query.to ? String(req.query.to).slice(0, 10) : '2099-12-31';
  const rows = await query<{
    id: number;
    occurred_at: string;
    user_name: string;
    role_at_time: string;
    action: string;
    entity_type: string;
    entity_id: string | null;
    patient_id: number | null;
    reason: string | null;
    ip_address: string | null;
    row_hash: string;
  }>(
    `SELECT id, occurred_at, user_name, role_at_time, action, entity_type, entity_id, patient_id, reason, ip_address, row_hash
     FROM audit_logs
     WHERE occurred_at BETWEEN ? AND ?
     ORDER BY id ASC LIMIT 5000`,
    [`${fromDate} 00:00:00`, `${toDate} 23:59:59`]
  );

  const csvCell = (val: unknown) => {
    const str = String(val ?? '');
    return `"${str.replace(/"/g, '""')}"`;
  };
  const header = ['id', 'occurred_at', 'user_name', 'role_at_time', 'action', 'entity_type', 'entity_id', 'patient_id', 'reason', 'ip_address', 'row_hash'].join(',');
  const lines = rows.map((r) =>
    [r.id, r.occurred_at, r.user_name, r.role_at_time, r.action, r.entity_type, r.entity_id, r.patient_id, r.reason, r.ip_address, r.row_hash]
      .map(csvCell)
      .join(',')
  );

  await writeAuditLog({
    user: req.user,
    action: 'audit.log.exported',
    entityType: 'audit_log',
    after: { fromDate, toDate, rowCount: rows.length },
    req,
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="clinic360-audit-${fromDate}-to-${toDate}.csv"`);
  res.send([header, ...lines].join('\n'));
});

router.get('/audit-logs/exceptions', requireAuth, auditAction({ action: 'audit.exceptions.viewed', entityType: 'audit_log', dedupeIfAudited: true }), requirePermission('audit.read'), async (req: AuthRequest, res: Response) => {
  const exceptions = await query(
    `SELECT * FROM audit_logs
     WHERE action IN (
       'auth.login.failed', 'auth.login.blocked_hr_offboarded', 'auth.2fa.failed', 'auth.password.changed', 'auth.password.reset_completed',
       'security.access_denied', 'security.department_scope_denied', 'security.doctor_assignment_denied',
       'security.segregation_violation_blocked', 'security.break_glass.access',
       'hr.employee.terminated', 'hr.employee.resigned', 'hr.employee.inactive', 'hr.employee.rehired_pending_admin_review',
       'payment.gate.bypass', 'lab.result.amend', 'visit.reopen', 'patient.merge',
       'receipt.reprint', 'billing.approval.approved', 'billing.shift.close'
     )
     ORDER BY id DESC LIMIT 80`
  );
  await writeAuditLog({
    user: req.user,
    action: 'audit.exceptions.viewed',
    entityType: 'audit_log',
    after: { count: exceptions.length },
    req,
  });
  res.json({ exceptions });
});

router.get('/audit-logs/trace', requireAuth, requirePermission('audit.read'), async (req: AuthRequest, res: Response) => {
  const patientId = req.query.patientId ? Number(req.query.patientId) : null;
  const userId = req.query.userId ? Number(req.query.userId) : null;
  if (!patientId && !userId) return res.json({ trace: [] });

  let sql = 'SELECT * FROM audit_logs WHERE 1=1';
  const params: unknown[] = [];
  if (patientId) {
    sql += ' AND patient_id = ?';
    params.push(patientId);
  }
  if (userId) {
    sql += ' AND user_id = ?';
    params.push(userId);
  }
  sql += ' ORDER BY id ASC LIMIT 150';
  const trace = await query(sql, params);
  await writeAuditLog({
    user: req.user,
    action: 'audit.trace.executed',
    entityType: 'audit_log',
    patientId: patientId || undefined,
    after: { targetUserId: userId, targetPatientId: patientId, count: trace.length },
    req,
  });
  res.json({ trace });
});

router.get('/audit-logs/verify', requireAuth, requirePermission('audit.read'), async (req: AuthRequest, res: Response) => {
  const verification = await verifyAuditChain();
  await writeAuditLog({
    user: req.user,
    action: 'audit.chain.verified',
    entityType: 'audit_log',
    after: verification,
    req,
  });
  res.json(verification);
});

export default router;
