import { type Response } from 'express';
import { execute, nextSequence, nowSql, query, queryOne, withTransaction } from '../db.ts';
import {
  type AuthRequest,
  hasPermission,
  isDoctorOnly,
  requireAuth,
  requirePermission,
  writeAuditLog,
} from '../auth.ts';
import { broadcastClinicEvent } from '../realtime.ts';
import {
  createAsyncRouter,
  getClinicToday,
  postInvoiceAccrualJE,
  specialtyToServiceCode,
  createNotification,
} from './shared.ts';

const router = createAsyncRouter();

// Queue Management
router.get('/queue', requireAuth, requirePermission('queue.manage', 'visit.read', 'patient.read'), async (req: AuthRequest, res: Response) => {
  const dept = req.query.department ? String(req.query.department) : null;
  const doctorScoped = isDoctorOnly(req.user!);
  let sql = `
    SELECT q.*, p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.patient_type,
           v.visit_number, v.specialty, v.workflow_stage, v.doctor_id,
           d.full_name AS doctor_name,
           ci.id AS consultation_invoice_id,
           ci.invoice_number AS consultation_invoice_number,
           ci.status AS consultation_invoice_status,
           ci.total_amount AS consultation_total_amount,
           ci.paid_amount AS consultation_paid_amount
    FROM queue_tickets q
    INNER JOIN patients p ON p.id = q.patient_id
    LEFT JOIN visits v ON v.id = q.visit_id
    LEFT JOIN users d ON d.id = v.doctor_id
    LEFT JOIN invoices ci ON ci.id = v.consultation_invoice_id
    WHERE q.status IN ('waiting','called','in_service')
  `;
  const params: unknown[] = [];
  if (doctorScoped) {
    sql += ' AND v.doctor_id = ?';
    params.push(req.user!.id);
  }
  if (dept && dept !== 'ALL') {
    sql += ' AND q.department = ?';
    params.push(dept);
  }
  sql += " ORDER BY CASE q.priority WHEN 'emergency' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END, q.id ASC";
  const tickets = await query(sql, params);
  res.json({ tickets });
});

router.post('/queue', requireAuth, requirePermission('queue.manage'), async (req: AuthRequest, res: Response) => {
  const { patient_id, department = 'OPD', priority = 'routine', notes } = req.body || {};
  if (!patient_id) return res.status(400).json({ error: 'patient_id is required' });
  if (priority === 'emergency' && !hasPermission(req.user!, 'triage.emergency.set')) {
    return res.status(403).json({ error: 'Setting emergency queue priority requires triage.emergency.set permission.' });
  }
  const ticketNumber = await nextSequence('TICKET');
  const inserted = await execute(
    'INSERT INTO queue_tickets (ticket_number, department, patient_id, priority, status, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [ticketNumber, department, patient_id, priority, 'waiting', notes || null, req.user!.id]
  );
  await writeAuditLog({
    user: req.user,
    action: 'queue.ticket.create',
    entityType: 'queue_ticket',
    entityId: inserted.insertId,
    patientId: Number(patient_id),
    after: { ticketNumber, department, priority },
    req,
  });
  broadcastClinicEvent('queue:updated', { department, patientId: Number(patient_id) });
  res.status(201).json({ id: inserted.insertId, ticketNumber });
});

router.post('/queue/:dept/call-next', requireAuth, requirePermission('queue.manage'), async (req: AuthRequest, res: Response) => {
  const dept = String(req.params.dept || 'OPD').trim().toUpperCase();
  const nextTicket = await queryOne<Record<string, unknown>>(
    `SELECT * FROM queue_tickets
     WHERE department = ? AND status = 'waiting'
     ORDER BY CASE priority WHEN 'emergency' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END, id ASC
     LIMIT 1`,
    [dept]
  );
  if (!nextTicket) return res.status(404).json({ error: `No waiting tickets in ${dept} queue.` });

  await execute("UPDATE queue_tickets SET status = 'called', called_at = ? WHERE id = ?", [nowSql(), nextTicket.id]);
  await writeAuditLog({
    user: req.user,
    action: 'queue.ticket.call_next',
    entityType: 'queue_ticket',
    entityId: Number(nextTicket.id),
    patientId: Number(nextTicket.patient_id),
    after: { department: dept, ticketNumber: nextTicket.ticket_number },
    req,
  });
  broadcastClinicEvent('queue:updated', { department: dept, ticketId: nextTicket.id, status: 'called' });
  res.json({ ticket: { ...nextTicket, status: 'called' } });
});

router.patch('/queue/:id/status', requireAuth, requirePermission('queue.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const { status, priority } = req.body || {};
  const ticket = await queryOne<Record<string, unknown>>('SELECT * FROM queue_tickets WHERE id = ?', [id]);
  if (!ticket) return res.status(404).json({ error: 'Queue ticket not found' });

  if (priority === 'emergency' && ticket.priority !== 'emergency' && !hasPermission(req.user!, 'triage.emergency.set')) {
    return res.status(403).json({ error: 'Escalating queue ticket to emergency requires triage.emergency.set permission.' });
  }

  if (status) {
    await execute(
      "UPDATE queue_tickets SET status = ?, called_at = CASE WHEN ? = 'called' THEN ? ELSE called_at END WHERE id = ?",
      [status, status, nowSql(), id]
    );
  }
  if (priority) {
    await execute('UPDATE queue_tickets SET priority = ? WHERE id = ?', [priority, id]);
  }
  await writeAuditLog({
    user: req.user,
    action: 'queue.ticket.update',
    entityType: 'queue_ticket',
    entityId: id,
    patientId: Number(ticket.patient_id),
    before: { status: ticket.status, priority: ticket.priority },
    after: { status: status ?? ticket.status, priority: priority ?? ticket.priority },
    req,
  });
  broadcastClinicEvent('queue:updated', { ticketId: id, status });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// APPOINTMENTS & DOCTOR AVAILABILITY BLOCKS
// ---------------------------------------------------------------------------
router.get('/appointments/blocks', requireAuth, requirePermission('appointment.read'), async (req: AuthRequest, res: Response) => {
  const date = req.query.date ? String(req.query.date) : null;
  const doctorScoped = isDoctorOnly(req.user!);
  const doctorId = doctorScoped ? req.user!.id : req.query.doctorId ? Number(req.query.doctorId) : null;
  let sql = `
    SELECT db.*, u.full_name AS doctor_name, u.specialty
    FROM doctor_blocks db
    INNER JOIN users u ON u.id = db.doctor_id
    WHERE 1=1
  `;
  const params: unknown[] = [];
  if (date) {
    sql += ' AND db.block_date = ?';
    params.push(date);
  }
  if (doctorId) {
    sql += ' AND db.doctor_id = ?';
    params.push(doctorId);
  }
  sql += ' ORDER BY db.block_date ASC, db.start_time ASC';
  const blocks = await query(sql, params);
  res.json({ blocks });
});

router.post('/appointments/blocks', requireAuth, requirePermission('appointment.block.manage'), async (req: AuthRequest, res: Response) => {
  const { doctor_id, block_date, start_time = '08:00', end_time = '17:00', block_type = 'unavailable', reason, notes } = req.body || {};
  if (!doctor_id || !block_date || !start_time || !end_time || start_time >= end_time) {
    return res.status(400).json({ error: 'Doctor, date, and valid start/end times are required.' });
  }
  const blockReason = (reason || notes || '').trim() || null;
  const inserted = await execute(
    'INSERT INTO doctor_blocks (doctor_id, block_date, start_time, end_time, block_type, reason, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [Number(doctor_id), block_date, start_time, end_time, block_type, blockReason, req.user!.id]
  );
  await writeAuditLog({
    user: req.user,
    action: 'appointment.block.create',
    entityType: 'doctor_block',
    entityId: inserted.insertId,
    after: { doctor_id, block_date, start_time, end_time, block_type },
    req,
  });
  res.status(201).json({ id: inserted.insertId });
});

router.delete('/appointments/blocks/:id', requireAuth, requirePermission('appointment.block.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const existing = await queryOne('SELECT id FROM doctor_blocks WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Schedule block not found' });
  await execute('DELETE FROM doctor_blocks WHERE id = ?', [id]);
  await writeAuditLog({
    user: req.user,
    action: 'appointment.block.delete',
    entityType: 'doctor_block',
    entityId: id,
    req,
  });
  res.json({ ok: true });
});

router.get('/appointments', requireAuth, requirePermission('appointment.read'), async (req: AuthRequest, res: Response) => {
  const date = req.query.date ? String(req.query.date) : null;
  const doctorScoped = isDoctorOnly(req.user!);
  const doctorId = doctorScoped ? req.user!.id : req.query.doctorId ? Number(req.query.doctorId) : null;

  let sql = `
    SELECT a.*, p.mrn, p.first_name, p.last_name, p.phone, p.patient_type,
           u.full_name AS doctor_name, u.specialty
    FROM appointments a
    INNER JOIN patients p ON p.id = a.patient_id
    INNER JOIN users u ON u.id = a.doctor_id
    WHERE 1=1
  `;
  const params: unknown[] = [];
  if (date) {
    sql += ' AND a.appointment_date = ?';
    params.push(date);
  }
  if (doctorId) {
    sql += ' AND a.doctor_id = ?';
    params.push(doctorId);
  }
  sql += ' ORDER BY a.appointment_date ASC, a.start_time ASC';
  const appointments = await query(sql, params);
  res.json({ appointments, isDoctorScoped: doctorScoped });
});

router.post('/appointments', requireAuth, requirePermission('appointment.create'), async (req: AuthRequest, res: Response) => {
  const { patient_id, doctor_id, appointment_date, start_time, end_time, visit_type = 'consultation', reason } = req.body || {};
  if (!patient_id || !doctor_id || !appointment_date || !start_time || !end_time) {
    return res.status(400).json({ error: 'Patient, doctor, date, start time, and end time are required.' });
  }
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateRe.test(String(appointment_date)) || !timeRe.test(String(start_time)) || !timeRe.test(String(end_time))) {
    return res.status(400).json({ error: 'Use YYYY-MM-DD for the date and 24-hour HH:MM for times.' });
  }
  if (String(appointment_date) < (await getClinicToday())) {
    return res.status(400).json({ error: 'Appointments cannot be booked in the past.' });
  }
  const apptPatient = await queryOne<{ id: number }>("SELECT id FROM patients WHERE id = ? AND status = 'active'", [Number(patient_id)]);
  if (!apptPatient) return res.status(404).json({ error: 'Active patient record not found.' });
  const apptDoctor = await queryOne<{ id: number }>(
    `SELECT u.id FROM users u INNER JOIN user_roles ur ON ur.user_id = u.id INNER JOIN roles r ON r.id = ur.role_id
     WHERE u.id = ? AND u.active = 1 AND r.code = 'DOC' LIMIT 1`,
    [Number(doctor_id)]
  );
  if (!apptDoctor) return res.status(400).json({ error: 'doctor_id must reference an active doctor account.' });
  if (start_time >= end_time) {
    return res.status(400).json({ error: 'End time must be after start time.' });
  }

  const blockConflict = await queryOne<{ start_time: string; end_time: string; block_type: string; reason: string | null }>(
    `SELECT start_time, end_time, block_type, reason FROM doctor_blocks
     WHERE doctor_id = ? AND block_date = ? AND start_time < ? AND end_time > ?
     LIMIT 1`,
    [doctor_id, appointment_date, end_time, start_time]
  );
  if (blockConflict) {
    return res.status(409).json({
      error: `Clinician unavailable (${blockConflict.block_type.replace('_', ' ')}: ${blockConflict.start_time}–${blockConflict.end_time}${blockConflict.reason ? ` — ${blockConflict.reason}` : ''}).`,
    });
  }

  const overlap = await queryOne<{ id: number; start_time: string; end_time: string }>(
    `SELECT id, start_time, end_time FROM appointments
     WHERE doctor_id = ? AND appointment_date = ?
       AND status NOT IN ('cancelled','no_show')
       AND start_time < ? AND end_time > ?
     LIMIT 1`,
    [doctor_id, appointment_date, end_time, start_time]
  );

  if (overlap) {
    return res.status(409).json({
      error: `Doctor already has a booking from ${overlap.start_time} to ${overlap.end_time} on ${appointment_date}.`,
    });
  }

  const inserted = await execute(
    `INSERT INTO appointments (patient_id, doctor_id, appointment_date, start_time, end_time, visit_type, reason, status, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', ?)`,
    [patient_id, doctor_id, appointment_date, start_time, end_time, visit_type, reason || null, req.user!.id]
  );

  await writeAuditLog({
    user: req.user,
    action: 'appointment.create',
    entityType: 'appointment',
    entityId: inserted.insertId,
    patientId: Number(patient_id),
    after: { doctor_id, appointment_date, start_time, end_time, visit_type },
    req,
  });

  res.status(201).json({ id: inserted.insertId });
});

router.patch('/appointments/:id', requireAuth, requirePermission('appointment.update'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const existing = await queryOne<Record<string, unknown>>('SELECT * FROM appointments WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Appointment not found' });
  if (isDoctorOnly(req.user!) && Number(existing.doctor_id) !== req.user!.id) {
    return res.status(403).json({ error: 'You may only update your own assigned appointments.' });
  }
  if (existing.status === 'cancelled' || existing.status === 'completed') {
    return res.status(409).json({ error: `Appointment is already ${existing.status} and cannot be modified.` });
  }

  const { status, appointment_date, start_time, end_time, reason } = req.body || {};
  const allowedApptStatuses = ['scheduled', 'checked_in', 'no_show', 'cancelled'];
  if (status !== undefined && !allowedApptStatuses.includes(String(status))) {
    return res.status(400).json({ error: `Status must be one of ${allowedApptStatuses.join(', ')}. Appointments complete when their visit closes.` });
  }
  if (status === 'scheduled' && existing.status === 'checked_in') {
    return res.status(409).json({ error: 'A checked-in appointment cannot be moved back to scheduled.' });
  }
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if ((start_time && !timeRe.test(String(start_time))) || (end_time && !timeRe.test(String(end_time))) || (appointment_date && !dateRe.test(String(appointment_date)))) {
    return res.status(400).json({ error: 'Use YYYY-MM-DD for the date and 24-hour HH:MM for times.' });
  }
  if (start_time && end_time && start_time >= end_time) {
    return res.status(400).json({ error: 'End time must be after start time.' });
  }

  if (appointment_date && start_time && end_time) {
    const blockConflict = await queryOne<{ start_time: string; end_time: string; block_type: string }>(
      `SELECT start_time, end_time, block_type FROM doctor_blocks
       WHERE doctor_id = ? AND block_date = ? AND start_time < ? AND end_time > ?
       LIMIT 1`,
      [existing.doctor_id, appointment_date, end_time, start_time]
    );
    if (blockConflict) {
      return res.status(409).json({
        error: `Selected slot falls inside clinician ${blockConflict.block_type.replace('_', ' ')} block (${blockConflict.start_time}–${blockConflict.end_time}).`,
      });
    }
    const overlap = await queryOne<{ id: number }>(
      `SELECT id FROM appointments
       WHERE doctor_id = ? AND appointment_date = ? AND id != ?
         AND status NOT IN ('cancelled','no_show')
         AND start_time < ? AND end_time > ?
       LIMIT 1`,
      [existing.doctor_id, appointment_date, id, end_time, start_time]
    );
    if (overlap) {
      return res.status(409).json({ error: 'Selected slot conflicts with an existing appointment.' });
    }
    await execute(
      'UPDATE appointments SET appointment_date = ?, start_time = ?, end_time = ?, reason = COALESCE(?, reason) WHERE id = ?',
      [appointment_date, start_time, end_time, reason || null, id]
    );
  }

  const { createdVisitId, ticketNumber } = await withTransaction(async () => {
    let visitIdOut: number | null = null;
    let ticketOut: string | null = null;

    if (status) {
      await execute('UPDATE appointments SET status = ? WHERE id = ?', [status, id]);
      const existingVisit =
        status === 'checked_in'
          ? await queryOne<{ id: number }>('SELECT id FROM visits WHERE appointment_id = ? LIMIT 1', [id])
          : null;
      if (status === 'checked_in' && existing.status !== 'checked_in' && !existingVisit) {
        const patient = await queryOne<{ patient_type: string; payer_name: string | null }>(
          'SELECT patient_type, payer_name FROM patients WHERE id = ?',
          [existing.patient_id]
        );
        const doctor = await queryOne<{ full_name: string; specialty: string | null }>(
          'SELECT full_name, specialty FROM users WHERE id = ?',
          [existing.doctor_id]
        );
        const specialty = doctor?.specialty || 'General Medicine';
        const isSelfPay = (patient?.patient_type || 'self-pay') === 'self-pay';

        let consultInvId: number | null = null;
        if (patient && patient.patient_type !== 'exempt') {
          const svcCode = existing.visit_type === 'follow-up' ? 'OPD-FU' : specialtyToServiceCode(specialty);
          const svc = await queryOne<{ code: string; name: string; unit_price: number }>(
            'SELECT code, name, unit_price FROM services WHERE code = ?',
            [svcCode]
          );
          const fee = Number(svc?.unit_price || (existing.visit_type === 'follow-up' ? 25.0 : 45.0));
          const invNum = await nextSequence('INV');
          const invStatus = patient.patient_type === 'insurance' || patient.patient_type === 'credit' ? 'credit_billed' : 'unpaid';
          const invRes = await execute(
            `INSERT INTO invoices (invoice_number, patient_id, payer_type, payer_name, subtotal, discount_amount, total_amount, paid_amount, status, notes, created_by)
             VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, 'Consultation fee', ?)`,
            [invNum, existing.patient_id, patient.patient_type, patient.payer_name, fee, fee, invStatus, req.user!.id]
          );
          await execute(
            'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, 1, ?, ?)',
            [invRes.insertId, svc?.code || svcCode, svc?.name || `${specialty} Consultation`, 'consultation', fee, fee]
          );
          await postInvoiceAccrualJE({
            invoiceId: invRes.insertId,
            invoiceNumber: invNum,
            payerType: patient.patient_type,
            totalAmount: fee,
            postedBy: req.user!.id,
            description: `Checked-in appointment ${invNum} (${specialty})`,
          });
          consultInvId = invRes.insertId;
        }

        const workflowStage = isSelfPay && consultInvId ? 'awaiting_payment' : 'paid_awaiting_vitals';
        const visitNum = await nextSequence('VISIT');
        const vRes = await execute(
          `INSERT INTO visits (visit_number, patient_id, doctor_id, appointment_id, visit_type, specialty, consultation_invoice_id, workflow_stage, triage_priority, chief_complaint, status, created_by)
           VALUES (?, ?, ?, ?, 'scheduled', ?, ?, ?, 'routine', ?, 'triage', ?)`,
          [visitNum, existing.patient_id, existing.doctor_id, id, specialty, consultInvId, workflowStage, existing.reason || 'Scheduled appointment', req.user!.id]
        );
        visitIdOut = vRes.insertId;
        if (consultInvId) {
          await execute('UPDATE invoices SET visit_id = ? WHERE id = ?', [visitIdOut, consultInvId]);
        }

        ticketOut = await nextSequence('TICKET');
        await execute(
          'INSERT INTO queue_tickets (ticket_number, department, patient_id, visit_id, priority, status, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [
            ticketOut,
            workflowStage === 'awaiting_payment' ? 'CSH' : 'TRIAGE',
            existing.patient_id,
            visitIdOut,
            'routine',
            'waiting',
            workflowStage === 'awaiting_payment' ? 'Pending Consultation Payment' : 'Paid - Awaiting Vitals',
            req.user!.id,
          ]
        );

        if (workflowStage === 'paid_awaiting_vitals') {
          await createNotification({
            targetRole: 'NUR',
            title: 'Paid - Awaiting Vitals',
            message: `Scheduled appointment ${visitNum} (${ticketOut}) cleared for triage vitals.`,
            severity: 'info',
            entityType: 'visit',
            entityId: visitIdOut,
          });
        } else {
          await createNotification({
            targetRole: 'CSH',
            title: 'Consultation Payment Due',
            message: `Checked-in appointment ${visitNum} awaiting consultation fee payment.`,
            severity: 'info',
            entityType: 'visit',
            entityId: visitIdOut,
          });
        }
      }
    }

    await writeAuditLog({
      user: req.user,
      action: 'appointment.update',
      entityType: 'appointment',
      entityId: id,
      patientId: Number(existing.patient_id),
      before: { status: existing.status },
      after: { status: status ?? existing.status, createdVisitId: visitIdOut, ticketNumber: ticketOut },
      req,
    });

    return { createdVisitId: visitIdOut, ticketNumber: ticketOut };
  });

  if (createdVisitId) {
    broadcastClinicEvent('visit:updated', { visitId: createdVisitId });
    broadcastClinicEvent('queue:updated', { visitId: createdVisitId });
  }
  res.json({ ok: true, createdVisitId, ticketNumber });
});

export default router;
