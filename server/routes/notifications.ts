import { type Response } from 'express';
import { execute, query } from '../db.ts';
import { type AuthRequest, isDoctorOnly, requireAuth } from '../auth.ts';
import { createAsyncRouter } from './shared.ts';

const router = createAsyncRouter();

router.get('/notifications', requireAuth, async (req: AuthRequest, res: Response) => {
  const roles = req.user!.roles;
  if (roles.length === 0) return res.json({ notifications: [], unreadCount: 0 });
  const doctorScoped = isDoctorOnly(req.user!);
  const placeholders = roles.map(() => '?').join(',');
  const notifications = doctorScoped
    ? await query(
        `SELECT * FROM notifications
         WHERE (target_user_id = ? OR (target_user_id IS NULL AND target_role = 'ALL'))
         ORDER BY id DESC LIMIT 25`,
        [req.user!.id]
      )
    : await query(
        `SELECT * FROM notifications
         WHERE (target_user_id = ? OR (target_user_id IS NULL AND (target_role IN (${placeholders}) OR target_role = 'ALL')))
         ORDER BY id DESC LIMIT 25`,
        [req.user!.id, ...roles]
      );
  const unreadCount = notifications.filter((n) => (n as { is_read: number }).is_read === 0).length;
  res.json({ notifications, unreadCount });
});

router.post('/notifications/:id/read', requireAuth, async (req: AuthRequest, res: Response) => {
  const roles = req.user!.roles;
  if (roles.length === 0) return res.json({ ok: true });
  const doctorScoped = isDoctorOnly(req.user!);
  const placeholders = roles.map(() => '?').join(',');
  if (doctorScoped) {
    await execute(
      `UPDATE notifications SET is_read = 1
       WHERE id = ? AND (target_user_id = ? OR (target_user_id IS NULL AND target_role = 'ALL'))`,
      [Number(req.params.id), req.user!.id]
    );
  } else {
    await execute(
      `UPDATE notifications SET is_read = 1
       WHERE id = ? AND (target_user_id = ? OR (target_user_id IS NULL AND (target_role IN (${placeholders}) OR target_role = 'ALL')))`,
      [Number(req.params.id), req.user!.id, ...roles]
    );
  }
  res.json({ ok: true });
});

router.post('/notifications/read-all', requireAuth, async (req: AuthRequest, res: Response) => {
  const roles = req.user!.roles;
  if (roles.length > 0) {
    const doctorScoped = isDoctorOnly(req.user!);
    const placeholders = roles.map(() => '?').join(',');
    if (doctorScoped) {
      await execute(
        `UPDATE notifications SET is_read = 1
         WHERE (target_user_id = ? OR (target_user_id IS NULL AND target_role = 'ALL'))`,
        [req.user!.id]
      );
    } else {
      await execute(
        `UPDATE notifications SET is_read = 1
         WHERE (target_user_id = ? OR (target_user_id IS NULL AND (target_role IN (${placeholders}) OR target_role = 'ALL')))`,
        [req.user!.id, ...roles]
      );
    }
  }
  res.json({ ok: true });
});

export default router;
