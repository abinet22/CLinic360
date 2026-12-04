import { type Response } from 'express';
import { execute, nowSql, query, queryOne } from '../db.ts';
import {
  type AuthRequest,
  assertPatientAccess,
  hasPermission,
  isDoctorOnly,
  requireAuth,
  requirePermission,
  writeAuditLog,
} from '../auth.ts';
import { broadcastClinicEvent } from '../realtime.ts';
import {
  createAsyncRouter,
  canBypassPaymentGate,
  recordPaymentGateBypass,
  createNotification,
} from './shared.ts';

const router = createAsyncRouter();

function validateDataUrlSignature(mimeType: string, dataUrl: string): boolean {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
  if (!match) return false;
  const headerMime = match[1].toLowerCase();
  if (headerMime !== mimeType) return false;
  let buf: Buffer;
  try {
    buf = Buffer.from(match[2].slice(0, 64), 'base64');
  } catch {
    return false;
  }
  if (buf.length < 4) return false;
  if (mimeType === 'image/png') return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (mimeType === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mimeType === 'image/gif') return buf.slice(0, 3).toString('ascii') === 'GIF';
  if (mimeType === 'image/webp') return buf.slice(0, 4).toString('ascii') === 'RIFF';
  if (mimeType === 'application/pdf') return buf.slice(0, 4).toString('ascii') === '%PDF';
  return false;
}

// ---------------------------------------------------------------------------
// LABORATORY WORKLIST (Two-Step Verify, Multi-Analyte Panels, Reject, Amend)
// ---------------------------------------------------------------------------
router.get('/lab/orders', requireAuth, requirePermission('lab.order.read'), async (req: AuthRequest, res: Response) => {
  const doctorScoped = isDoctorOnly(req.user!);
  const orders = await query(
    `SELECT lo.*, lt.code AS test_code, lt.name AS test_name, lt.sample_type, lt.unit, lt.reference_range, lt.analyte_template_json,
            p.mrn, p.first_name, p.last_name, p.patient_type, v.triage_priority, v.visit_number, v.doctor_id,
            adm.admission_number, w.name AS ward_name, b.room_number, b.bed_number,
            i.invoice_number, i.status AS invoice_status,
            u_ent.full_name AS entered_by_name, u_ver.full_name AS verified_by_name
     FROM lab_orders lo
     INNER JOIN lab_tests lt ON lt.id = lo.test_id
     INNER JOIN patients p ON p.id = lo.patient_id
     LEFT JOIN visits v ON v.id = lo.visit_id
     LEFT JOIN admissions adm ON adm.id = lo.admission_id
     LEFT JOIN wards w ON w.id = adm.ward_id
     LEFT JOIN beds b ON b.id = adm.bed_id
     LEFT JOIN invoices i ON i.id = lo.invoice_id
     LEFT JOIN users u_ent ON u_ent.id = lo.entered_by
     LEFT JOIN users u_ver ON u_ver.id = lo.verified_by
     ${doctorScoped ? "WHERE (v.doctor_id = ? OR adm.admitting_doctor_id = ? OR adm.attending_doctor_id = ? OR EXISTS (SELECT 1 FROM doctor_assignments da WHERE da.visit_id = v.id AND da.doctor_id = ? AND da.status = 'active'))" : ''}
     ORDER BY CASE COALESCE(lo.urgency, 'routine') WHEN 'STAT' THEN 0 WHEN 'urgent' THEN 1 ELSE 2 END,
              CASE v.triage_priority WHEN 'emergency' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END, lo.id DESC LIMIT 80`,
    doctorScoped ? [req.user!.id, req.user!.id, req.user!.id, req.user!.id] : []
  );
  res.json({ orders, isDoctorScoped: doctorScoped });
});

router.patch('/lab/orders/:id', requireAuth, requirePermission('lab.sample.collect', 'lab.result.enter', 'lab.result.verify', 'lab.sample.recollect', 'lab.critical.ack'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const order = await queryOne<{
    id: number;
    visit_id: number | null;
    admission_id: number | null;
    patient_id: number;
    status: string;
    invoice_id: number | null;
    result_value: string | null;
    entered_by: number | null;
    abnormal_flag: string | null;
  }>('SELECT * FROM lab_orders WHERE id = ?', [id]);
  if (!order) return res.status(404).json({ error: 'Lab order not found' });
  if (order.status === 'cancelled') {
    return res.status(409).json({ error: 'Cancelled lab order cannot be modified.' });
  }

  const visit = order.visit_id
    ? await queryOne<{ triage_priority: string; doctor_id: number | null }>('SELECT triage_priority, doctor_id FROM visits WHERE id = ?', [order.visit_id])
    : null;
  const admInfo = order.admission_id
    ? await queryOne<{ admitting_doctor_id: number; attending_doctor_id: number | null; acuity_level: string }>(
        'SELECT admitting_doctor_id, attending_doctor_id, acuity_level FROM admissions WHERE id = ?',
        [order.admission_id]
      )
    : null;
  const orderDoctorId = visit?.doctor_id ?? admInfo?.attending_doctor_id ?? admInfo?.admitting_doctor_id ?? null;
  const isEmergency = visit?.triage_priority === 'emergency' || admInfo?.acuity_level === 'critical';
  const { action, result_value, abnormal_flag, result_notes, rejection_reason, amend_reason, bypass_payment_gate, panel_results } = req.body || {};

  if (action === 'ack_critical') {
    if (!hasPermission(req.user!, 'lab.critical.ack')) {
      return res.status(403).json({ error: 'Missing lab.critical.ack permission' });
    }
    if (!['resulted', 'verified', 'amended'].includes(order.status)) {
      return res.status(409).json({ error: `Cannot acknowledge critical result while lab order is '${order.status}'.` });
    }
    if (isDoctorOnly(req.user!)) {
      const activeAssign = order.visit_id
        ? await queryOne<{ id: number }>(
            "SELECT id FROM doctor_assignments WHERE visit_id = ? AND doctor_id = ? AND status = 'active' LIMIT 1",
            [order.visit_id, req.user!.id]
          ).catch(() => null)
        : null;
      const isAdmOwner = admInfo && (Number(admInfo.admitting_doctor_id) === req.user!.id || Number(admInfo.attending_doctor_id || 0) === req.user!.id);
      if (Number(visit?.doctor_id) !== req.user!.id && !activeAssign && !isAdmOwner) {
        const access = await assertPatientAccess(req.user!, order.patient_id);
        if (!access.allowed) {
          return res.status(403).json({ error: 'Access denied: lab order belongs to another clinician.' });
        }
      }
    }
    await execute('UPDATE lab_orders SET critical_ack_by = ?, critical_ack_at = ? WHERE id = ?', [req.user!.id, nowSql(), id]);
    await writeAuditLog({
      user: req.user,
      action: 'lab.critical.ack',
      entityType: 'lab_order',
      entityId: id,
      patientId: order.patient_id,
      req,
    });
    broadcastClinicEvent('lab:updated', { visitId: order.visit_id, admissionId: order.admission_id, orderId: id });
    return res.json({ ok: true });
  }

  if (order.invoice_id) {
    const inv = await queryOne<{ status: string; payer_type: string }>('SELECT status, payer_type FROM invoices WHERE id = ?', [
      order.invoice_id,
    ]);
    const isUnpaidSelfPay = inv && inv.payer_type === 'self-pay' && inv.status !== 'paid';
    if (isUnpaidSelfPay) {
      const bypassCheck = canBypassPaymentGate(
        req.user!,
        isEmergency,
        bypass_payment_gate,
        req.body?.bypass_reason
      );
      if (bypassCheck.allowed) {
        await recordPaymentGateBypass({
          visitId: order.visit_id,
          patientId: order.patient_id,
          entityType: 'lab_order',
          entityId: id,
          user: req.user!,
          reason: bypassCheck.reasonText,
          req,
        });
      } else {
        return res.status(402).json({
          error: 'Payment Gate: Self-pay lab invoice must be paid at Cashier before processing (unless authorized emergency bypass with reason).',
        });
      }
    }
  }

  if (action === 'collect') {
    if (!hasPermission(req.user!, 'lab.sample.collect')) return res.status(403).json({ error: 'Missing lab.sample.collect permission' });
    if (!['ordered', 'rejected'].includes(order.status)) {
      return res.status(409).json({ error: `Cannot collect sample from current status '${order.status}'.` });
    }
    const barcode = `SMP-${String(id).padStart(6, '0')}`;
    await execute("UPDATE lab_orders SET status = 'collected', sample_barcode = ?, collected_by = ?, collected_at = ? WHERE id = ?", [
      barcode,
      req.user!.id,
      nowSql(),
      id,
    ]);
    await writeAuditLog({
      user: req.user,
      action: 'lab.sample.collect',
      entityType: 'lab_order',
      entityId: id,
      patientId: order.patient_id,
      after: { barcode },
      req,
    });
    broadcastClinicEvent('lab:updated', { visitId: order.visit_id, orderId: id });
    return res.json({ ok: true, barcode });
  }

  if (action === 'reject') {
    if (!hasPermission(req.user!, 'lab.sample.collect')) return res.status(403).json({ error: 'Missing lab permission' });
    if (!['ordered', 'collected'].includes(order.status)) {
      return res.status(409).json({ error: `Cannot reject sample from status '${order.status}'.` });
    }
    if (!rejection_reason?.trim()) return res.status(400).json({ error: 'Rejection reason is required.' });
    await execute("UPDATE lab_orders SET status = 'rejected', rejection_reason = ? WHERE id = ?", [rejection_reason.trim(), id]);
    await createNotification({
      targetRole: 'DOC',
      targetUserId: visit?.doctor_id ?? null,
      title: 'Lab Sample Rejected',
      message: `Lab order #${id} rejected: ${rejection_reason.trim()}`,
      severity: 'warning',
      entityType: 'lab_order',
      entityId: id,
    });
    await writeAuditLog({
      user: req.user,
      action: 'lab.sample.reject',
      entityType: 'lab_order',
      entityId: id,
      patientId: order.patient_id,
      reason: rejection_reason.trim(),
      req,
    });
    broadcastClinicEvent('lab:updated', { visitId: order.visit_id, orderId: id });
    return res.json({ ok: true });
  }

  if (action === 'recollect') {
    if (!hasPermission(req.user!, 'lab.sample.recollect', 'lab.sample.collect')) {
      return res.status(403).json({ error: 'Missing lab.sample.recollect permission' });
    }
    if (order.status !== 'rejected') {
      return res.status(409).json({ error: 'Only rejected samples can be reset for recollection.' });
    }
    await execute(
      "UPDATE lab_orders SET status = 'ordered', sample_barcode = NULL, rejection_reason = NULL, collected_by = NULL, collected_at = NULL WHERE id = ?",
      [id]
    );
    await writeAuditLog({
      user: req.user,
      action: 'lab.sample.recollect',
      entityType: 'lab_order',
      entityId: id,
      patientId: order.patient_id,
      req,
    });
    broadcastClinicEvent('lab:updated', { visitId: order.visit_id, orderId: id });
    return res.json({ ok: true });
  }

  if (action === 'enter_result') {
    if (!hasPermission(req.user!, 'lab.result.enter')) return res.status(403).json({ error: 'Missing lab.result.enter permission' });
    if (order.status !== 'collected') {
      return res.status(409).json({ error: 'Sample must be collected before entering lab results.' });
    }
    const validPanel = Array.isArray(panel_results)
      ? panel_results.filter((p: { analyte?: string; value?: string }) => p && p.analyte && String(p.value || '').trim() !== '')
      : [];
    const computedSummary =
      String(result_value || '').trim() ||
      validPanel.map((p: { analyte: string; value: string; unit?: string }) => `${p.analyte}: ${p.value}${p.unit ? ` ${p.unit}` : ''}`).join('; ');
    if (!computedSummary) return res.status(400).json({ error: 'Result value or panel analyte values are required.' });

    const flags = validPanel.map((p: { flag?: string }) => p.flag || 'normal');
    const derivedFlag =
      abnormal_flag ||
      (flags.includes('critical') ? 'critical' : flags.includes('high') ? 'high' : flags.includes('low') ? 'low' : 'normal');
    const panelJson = validPanel.length > 0 ? JSON.stringify(validPanel) : null;

    await execute(
      "UPDATE lab_orders SET result_value = ?, abnormal_flag = ?, result_notes = ?, panel_results_json = ?, status = 'resulted', entered_by = ? WHERE id = ?",
      [computedSummary, derivedFlag, result_notes || null, panelJson, req.user!.id, id]
    );
    if (derivedFlag === 'critical') {
      await createNotification({
        targetRole: 'DOC',
        targetUserId: visit?.doctor_id ?? null,
        title: 'CRITICAL Lab Finding Entered',
        message: `Lab order #${id} flagged CRITICAL (${computedSummary}). Pending senior verification.`,
        severity: 'critical',
        entityType: 'lab_order',
        entityId: id,
      });
    }
    await writeAuditLog({
      user: req.user,
      action: 'lab.result.enter',
      entityType: 'lab_order',
      entityId: id,
      patientId: order.patient_id,
      after: { result_value: computedSummary, abnormal_flag: derivedFlag, panel_count: validPanel.length },
      req,
    });
    broadcastClinicEvent('lab:updated', { visitId: order.visit_id, orderId: id });
    return res.json({ ok: true });
  }

  if (action === 'verify') {
    if (!hasPermission(req.user!, 'lab.result.verify')) return res.status(403).json({ error: 'Missing lab.result.verify permission' });
    if (order.status !== 'resulted') {
      return res.status(409).json({ error: `Cannot verify lab order in status '${order.status}'; result must be entered first.` });
    }
    if (!order.result_value) return res.status(400).json({ error: 'Cannot verify before result is entered.' });
    if (order.entered_by === req.user!.id) {
      return res.status(403).json({
        error: 'Two-Person Verification Rule: The verifier cannot be the same technician who entered the result. Sign in as Senior Lab Verifier (lab2@clinic360.local).',
      });
    }
    await execute("UPDATE lab_orders SET status = 'verified', verified_by = ?, verified_at = ? WHERE id = ?", [
      req.user!.id,
      nowSql(),
      id,
    ]);

    let allDiagDone = false;
    if (order.visit_id) {
      const remLab = await queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM lab_orders WHERE visit_id = ? AND status IN ('ordered','collected','resulted')",
        [order.visit_id]
      );
      const remImg = await queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM imaging_orders WHERE visit_id = ? AND status IN ('ordered','scheduled','performed','reported_draft')",
        [order.visit_id]
      );
      allDiagDone = Number(remLab?.cnt || 0) === 0 && Number(remImg?.cnt || 0) === 0;
      if (allDiagDone) {
        await execute(
          "UPDATE visits SET workflow_stage = 'results_ready', status = CASE WHEN status = 'closed' THEN status ELSE 'in_consultation' END WHERE id = ?",
          [order.visit_id]
        );
      }
    }

    await createNotification({
      targetRole: 'DOC',
      targetUserId: orderDoctorId,
      title: order.abnormal_flag === 'critical' ? 'CRITICAL Lab Result Released' : allDiagDone ? 'Results Ready — Lab Verified' : 'Lab Result Verified',
      message: `Lab order #${id} verified (${order.result_value}).${allDiagDone ? ' Patient ready for Doctor review.' : ''}`,
      severity: order.abnormal_flag === 'critical' ? 'critical' : 'info',
      entityType: 'lab_order',
      entityId: id,
    });
    await writeAuditLog({
      user: req.user,
      action: 'lab.result.verify',
      entityType: 'lab_order',
      entityId: id,
      patientId: order.patient_id,
      after: { resultsReady: allDiagDone },
      req,
    });
    broadcastClinicEvent('lab:updated', { visitId: order.visit_id, admissionId: order.admission_id, orderId: id });
    if (order.visit_id) broadcastClinicEvent('visit:updated', { visitId: order.visit_id, resultsReady: allDiagDone });
    return res.json({ ok: true, resultsReady: allDiagDone });
  }

  if (action === 'amend') {
    if (!hasPermission(req.user!, 'lab.result.verify')) return res.status(403).json({ error: 'Missing lab amendment permission' });
    if (order.entered_by === req.user!.id) {
      return res.status(403).json({ error: 'Segregation of duties: a verified result must be amended by someone other than the scientist who entered it.' });
    }
    if (!['verified', 'amended'].includes(order.status)) {
      return res.status(409).json({ error: 'Only verified or amended lab results can be amended.' });
    }
    const validPanel = Array.isArray(panel_results)
      ? panel_results.filter((p: { analyte?: string; value?: string }) => p && p.analyte && String(p.value || '').trim() !== '')
      : [];
    const computedSummary =
      String(result_value || '').trim() ||
      validPanel.map((p: { analyte: string; value: string; unit?: string }) => `${p.analyte}: ${p.value}${p.unit ? ` ${p.unit}` : ''}`).join('; ');
    if (!computedSummary || !amend_reason?.trim()) {
      return res.status(400).json({ error: 'New result value and formal amendment reason are required.' });
    }
    const panelJson = validPanel.length > 0 ? JSON.stringify(validPanel) : null;
    await execute(
      "UPDATE lab_orders SET previous_result_value = result_value, result_value = ?, abnormal_flag = ?, panel_results_json = COALESCE(?, panel_results_json), amend_reason = ?, status = 'amended' WHERE id = ?",
      [computedSummary, abnormal_flag || order.abnormal_flag || 'normal', panelJson, amend_reason.trim(), id]
    );
    await writeAuditLog({
      user: req.user,
      action: 'lab.result.amend',
      entityType: 'lab_order',
      entityId: id,
      patientId: order.patient_id,
      before: { result_value: order.result_value },
      after: { result_value: computedSummary, abnormal_flag },
      reason: amend_reason.trim(),
      req,
    });
    await createNotification({
      targetRole: 'DOC',
      targetUserId: orderDoctorId,
      title: 'Lab Result Amended',
      message: `Lab order #${id} result was amended after verification: ${amend_reason.trim()}`,
      severity: 'warning',
      entityType: 'lab_order',
      entityId: id,
    });
    broadcastClinicEvent('lab:updated', { visitId: order.visit_id, orderId: id });
    return res.json({ ok: true });
  }

  res.status(400).json({ error: 'Unsupported lab action' });
});

// ---------------------------------------------------------------------------
// IMAGING / RADIOLOGY WORKLIST & ATTACHMENTS
// ---------------------------------------------------------------------------
router.get('/imaging/orders', requireAuth, requirePermission('imaging.order.read'), async (req: AuthRequest, res: Response) => {
  const doctorScoped = isDoctorOnly(req.user!);
  const orders = await query(
    `SELECT io.*, ic.code AS exam_code, ic.name AS exam_name, ic.modality, ic.body_region,
            p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.patient_type,
            v.visit_number, v.doctor_id,
            adm.admission_number, w.name AS ward_name, b.room_number, b.bed_number,
            i.invoice_number, i.status AS invoice_status,
            (SELECT COUNT(*) FROM imaging_attachments ia WHERE ia.imaging_order_id = io.id) AS attachment_count
     FROM imaging_orders io
     INNER JOIN imaging_catalog ic ON ic.id = io.catalog_id
     INNER JOIN patients p ON p.id = io.patient_id
     LEFT JOIN visits v ON v.id = io.visit_id
     LEFT JOIN admissions adm ON adm.id = io.admission_id
     LEFT JOIN wards w ON w.id = adm.ward_id
     LEFT JOIN beds b ON b.id = adm.bed_id
     LEFT JOIN invoices i ON i.id = io.invoice_id
     ${doctorScoped ? "WHERE (v.doctor_id = ? OR adm.admitting_doctor_id = ? OR adm.attending_doctor_id = ? OR EXISTS (SELECT 1 FROM doctor_assignments da WHERE da.visit_id = v.id AND da.doctor_id = ? AND da.status = 'active'))" : ''}
     ORDER BY CASE COALESCE(io.urgency, 'routine') WHEN 'STAT' THEN 0 WHEN 'urgent' THEN 1 ELSE 2 END, io.id DESC LIMIT 80`,
    doctorScoped ? [req.user!.id, req.user!.id, req.user!.id, req.user!.id] : []
  );
  res.json({ orders, isDoctorScoped: doctorScoped });
});

router.get('/imaging/orders/:id/attachments', requireAuth, requirePermission('imaging.order.read', 'visit.read'), async (req: AuthRequest, res: Response) => {
  const orderId = Number(req.params.id);
  if (isDoctorOnly(req.user!)) {
    const ord = await queryOne<{
      visit_id: number | null;
      admission_id: number | null;
      patient_id: number;
      doctor_id: number | null;
      admitting_doctor_id: number | null;
      attending_doctor_id: number | null;
    }>(
      `SELECT io.visit_id, io.admission_id, io.patient_id, v.doctor_id, adm.admitting_doctor_id, adm.attending_doctor_id
       FROM imaging_orders io
       LEFT JOIN visits v ON v.id = io.visit_id
       LEFT JOIN admissions adm ON adm.id = io.admission_id
       WHERE io.id = ?`,
      [orderId]
    );
    if (!ord) return res.status(404).json({ error: 'Imaging order not found' });
    const activeAssign = ord.visit_id
      ? await queryOne<{ id: number }>(
          "SELECT id FROM doctor_assignments WHERE visit_id = ? AND doctor_id = ? AND status = 'active' LIMIT 1",
          [ord.visit_id, req.user!.id]
        ).catch(() => null)
      : null;
    const isAdmOwner = Number(ord.admitting_doctor_id || 0) === req.user!.id || Number(ord.attending_doctor_id || 0) === req.user!.id;
    if (Number(ord.doctor_id) !== req.user!.id && !activeAssign && !isAdmOwner) {
      const access = await assertPatientAccess(req.user!, ord.patient_id);
      if (!access.allowed) {
        return res.status(403).json({ error: 'Access denied: imaging order belongs to another clinician.' });
      }
    }
  }
  const attachments = await query(
    `SELECT ia.*, u.full_name AS uploaded_by_name
     FROM imaging_attachments ia
     LEFT JOIN users u ON u.id = ia.uploaded_by
     WHERE ia.imaging_order_id = ?
     ORDER BY ia.id DESC`,
    [orderId]
  );
  res.json({ attachments });
});

router.post('/imaging/orders/:id/attachments', requireAuth, requirePermission('imaging.exam.perform', 'imaging.report.finalise'), async (req: AuthRequest, res: Response) => {
  const orderId = Number(req.params.id);
  const { file_name, mime_type, data_url, caption } = req.body || {};
  if (!file_name || !mime_type || !data_url) {
    return res.status(400).json({ error: 'file_name, mime_type, and data_url are required.' });
  }
  const normMime = String(mime_type).trim().toLowerCase();
  const allowedMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf']);
  if (!allowedMimes.has(normMime) || !validateDataUrlSignature(normMime, String(data_url))) {
    return res.status(400).json({ error: 'Unsupported or corrupted file payload. Valid PNG, JPEG, WEBP, GIF, or PDF base64 required.' });
  }
  if (String(data_url).length > 4_200_000) {
    return res.status(400).json({ error: 'File exceeds maximum allowed 3 MB attachment limit.' });
  }
  const order = await queryOne<{ id: number; patient_id: number; status: string }>(
    'SELECT id, patient_id, status FROM imaging_orders WHERE id = ?',
    [orderId]
  );
  if (!order) return res.status(404).json({ error: 'Imaging order not found' });
  if (order.status === 'cancelled' || order.status === 'reported_final') {
    return res.status(409).json({ error: `Cannot attach files to an imaging order in '${order.status}' state.` });
  }

  const inserted = await execute(
    'INSERT INTO imaging_attachments (imaging_order_id, file_name, mime_type, data_url, caption, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)',
    [orderId, String(file_name).trim(), normMime, String(data_url), caption || null, req.user!.id]
  );
  await writeAuditLog({
    user: req.user,
    action: 'imaging.attachment.upload',
    entityType: 'imaging_order',
    entityId: orderId,
    patientId: order.patient_id,
    after: { attachmentId: inserted.insertId, file_name, mime_type: normMime },
    req,
  });
  res.status(201).json({ id: inserted.insertId });
});

router.patch('/imaging/orders/:id', requireAuth, requirePermission('imaging.exam.perform', 'imaging.report.finalise'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const order = await queryOne<{ id: number; visit_id: number | null; admission_id: number | null; patient_id: number; catalog_id: number; invoice_id: number | null; status: string }>(
    'SELECT * FROM imaging_orders WHERE id = ?',
    [id]
  );
  if (!order) return res.status(404).json({ error: 'Imaging order not found' });

  const visit = order.visit_id
    ? await queryOne<{ triage_priority: string; doctor_id: number | null }>('SELECT triage_priority, doctor_id FROM visits WHERE id = ?', [order.visit_id])
    : null;
  const admInfo = order.admission_id
    ? await queryOne<{ admitting_doctor_id: number; attending_doctor_id: number | null; acuity_level: string }>(
        'SELECT admitting_doctor_id, attending_doctor_id, acuity_level FROM admissions WHERE id = ?',
        [order.admission_id]
      )
    : null;
  const isEmergency = visit?.triage_priority === 'emergency' || admInfo?.acuity_level === 'critical';
  const orderDoctorId = visit?.doctor_id ?? admInfo?.attending_doctor_id ?? admInfo?.admitting_doctor_id ?? null;
  const { action, pregnancy_checked, exam_notes, findings, impression, addendum, repeat_reason, bypass_payment_gate, bypass_reason } = req.body || {};

  if (order.invoice_id) {
    const inv = await queryOne<{ status: string; payer_type: string }>('SELECT status, payer_type FROM invoices WHERE id = ?', [
      order.invoice_id,
    ]);
    if (inv && inv.payer_type === 'self-pay' && inv.status !== 'paid') {
      const bypassCheck = canBypassPaymentGate(
        req.user!,
        isEmergency,
        bypass_payment_gate,
        bypass_reason
      );
      if (bypassCheck.allowed) {
        await recordPaymentGateBypass({
          visitId: order.visit_id,
          patientId: order.patient_id,
          entityType: 'imaging_order',
          entityId: id,
          user: req.user!,
          reason: bypassCheck.reasonText,
          req,
        });
      } else {
        return res.status(402).json({
          error: 'Payment Gate: Self-pay imaging invoice must be paid at Cashier before scanning (unless authorized emergency bypass with reason).',
        });
      }
    }
  }

  if (action === 'perform') {
    const isRepeat = order.status === 'performed';
    if (!['ordered', 'scheduled', 'performed'].includes(order.status)) {
      return res.status(409).json({ error: `Cannot perform exam from current status '${order.status}'.` });
    }
    if (isRepeat && !String(repeat_reason || '').trim()) {
      return res.status(400).json({ error: 'A repeat scan reason is required when repeating a performed scan.' });
    }
    const [cat, pat] = await Promise.all([
      queryOne<{ modality: string }>('SELECT modality FROM imaging_catalog WHERE id = ?', [order.catalog_id]),
      queryOne<{ sex: string; date_of_birth: string }>('SELECT sex, date_of_birth FROM patients WHERE id = ?', [order.patient_id]),
    ]);
    const modality = (cat?.modality || '').toLowerCase();
    const isRadiation = modality.includes('x-ray') || modality.includes('xray') || modality === 'ct';
    if (isRadiation && pat?.sex === 'Female') {
      const dobYear = Number(String(pat.date_of_birth).slice(0, 4));
      const age = dobYear ? new Date().getFullYear() - dobYear : 30;
      if (age >= 12 && age <= 55 && !pregnancy_checked) {
        return res.status(400).json({
          error: 'Radiation Safety Gate: Pregnancy screening check is required before performing X-Ray or CT on female patients aged 12–55.',
        });
      }
    }
    await execute(
      "UPDATE imaging_orders SET status = 'performed', pregnancy_checked = ?, exam_notes = ?, repeat_reason = COALESCE(?, repeat_reason), performed_by = ? WHERE id = ?",
      [pregnancy_checked ? 1 : 0, exam_notes || null, isRepeat ? String(repeat_reason).trim() : null, req.user!.id, id]
    );
    await writeAuditLog({
      user: req.user,
      action: 'imaging.exam.perform',
      entityType: 'imaging_order',
      entityId: id,
      patientId: order.patient_id,
      after: { pregnancy_checked: Boolean(pregnancy_checked), exam_notes, isRepeat },
      reason: isRepeat ? String(repeat_reason).trim() : null,
      req,
    });
    broadcastClinicEvent('imaging:updated', { visitId: order.visit_id, orderId: id });
    return res.json({ ok: true });
  }

  if (action === 'draft_report') {
    if (!hasPermission(req.user!, 'imaging.report.finalise')) {
      return res.status(403).json({ error: 'Missing imaging.report.finalise permission' });
    }
    if (!['performed', 'reported_draft'].includes(order.status)) {
      return res.status(409).json({ error: 'Exam scan must be performed before saving a draft report.' });
    }
    await execute(
      "UPDATE imaging_orders SET status = 'reported_draft', findings = ?, impression = ?, reported_by = ? WHERE id = ?",
      [findings?.trim() || null, impression?.trim() || null, req.user!.id, id]
    );
    await writeAuditLog({
      user: req.user,
      action: 'imaging.report.draft',
      entityType: 'imaging_order',
      entityId: id,
      patientId: order.patient_id,
      req,
    });
    broadcastClinicEvent('imaging:updated', { visitId: order.visit_id, orderId: id });
    return res.json({ ok: true });
  }

  if (action === 'finalise') {
    if (!hasPermission(req.user!, 'imaging.report.finalise')) {
      return res.status(403).json({ error: 'Missing imaging.report.finalise permission' });
    }
    if (!['performed', 'reported_draft'].includes(order.status)) {
      return res.status(409).json({ error: 'Exam scan must be performed before finalising the radiology report.' });
    }
    if (!findings?.trim() || !impression?.trim()) {
      return res.status(400).json({ error: 'Findings and impression are required to finalise report.' });
    }
    await execute(
      "UPDATE imaging_orders SET status = 'reported_final', findings = ?, impression = ?, reported_by = ?, finalised_at = ? WHERE id = ?",
      [findings.trim(), impression.trim(), req.user!.id, nowSql(), id]
    );

    let allDiagDone = false;
    if (order.visit_id) {
      const remLab = await queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM lab_orders WHERE visit_id = ? AND status IN ('ordered','collected','resulted')",
        [order.visit_id]
      );
      const remImg = await queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM imaging_orders WHERE visit_id = ? AND status IN ('ordered','scheduled','performed','reported_draft')",
        [order.visit_id]
      );
      allDiagDone = Number(remLab?.cnt || 0) === 0 && Number(remImg?.cnt || 0) === 0;
      if (allDiagDone) {
        await execute(
          "UPDATE visits SET workflow_stage = 'results_ready', status = CASE WHEN status = 'closed' THEN status ELSE 'in_consultation' END WHERE id = ?",
          [order.visit_id]
        );
      }
    }

    await createNotification({
      targetRole: 'DOC',
      targetUserId: orderDoctorId,
      title: allDiagDone ? 'Results Ready — Imaging Finalised' : 'Imaging Report Finalised',
      message: `Imaging order #${id} report is finalised and ready for review.`,
      severity: 'info',
      entityType: 'imaging_order',
      entityId: id,
    });
    await writeAuditLog({
      user: req.user,
      action: 'imaging.report.finalise',
      entityType: 'imaging_order',
      entityId: id,
      patientId: order.patient_id,
      after: { impression: impression.trim(), resultsReady: allDiagDone },
      req,
    });
    broadcastClinicEvent('imaging:updated', { visitId: order.visit_id, admissionId: order.admission_id, orderId: id });
    if (order.visit_id) broadcastClinicEvent('visit:updated', { visitId: order.visit_id, resultsReady: allDiagDone });
    return res.json({ ok: true, resultsReady: allDiagDone });
  }

  if (action === 'addendum') {
    if (order.status !== 'reported_final') {
      return res.status(409).json({ error: 'Addendums can only be added to finalised radiology reports.' });
    }
    if (!addendum?.trim()) return res.status(400).json({ error: 'Addendum text is required.' });
    await execute('UPDATE imaging_orders SET addendum = ? WHERE id = ?', [addendum.trim(), id]);
    await writeAuditLog({
      user: req.user,
      action: 'imaging.report.addendum',
      entityType: 'imaging_order',
      entityId: id,
      patientId: order.patient_id,
      after: { addendum: addendum.trim() },
      req,
    });
    broadcastClinicEvent('imaging:updated', { visitId: order.visit_id, orderId: id });
    return res.json({ ok: true });
  }

  res.status(400).json({ error: 'Unsupported imaging action' });
});

router.get('/lab/orders/:id/report', requireAuth, requirePermission('lab.order.read', 'visit.read'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const report = await queryOne<Record<string, unknown>>(
    `SELECT lo.*, lt.code AS test_code, lt.name AS test_name, lt.sample_type, lt.unit, lt.reference_range,
            p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.phone,
            v.visit_number, v.doctor_id,
            adm.admission_number, adm.admitting_doctor_id, adm.attending_doctor_id, w.name AS ward_name, b.room_number, b.bed_number,
            u_ord.full_name AS ordered_by_name, u_ent.full_name AS entered_by_name, u_ver.full_name AS verified_by_name
     FROM lab_orders lo
     INNER JOIN lab_tests lt ON lt.id = lo.test_id
     INNER JOIN patients p ON p.id = lo.patient_id
     LEFT JOIN visits v ON v.id = lo.visit_id
     LEFT JOIN admissions adm ON adm.id = lo.admission_id
     LEFT JOIN wards w ON w.id = adm.ward_id
     LEFT JOIN beds b ON b.id = adm.bed_id
     LEFT JOIN users u_ord ON u_ord.id = lo.ordered_by
     LEFT JOIN users u_ent ON u_ent.id = lo.entered_by
     LEFT JOIN users u_ver ON u_ver.id = lo.verified_by
     WHERE lo.id = ?`,
    [id]
  );
  if (!report) return res.status(404).json({ error: 'Lab order not found' });
  const isAdmOwner =
    Number(report.admitting_doctor_id || 0) === req.user!.id || Number(report.attending_doctor_id || 0) === req.user!.id;
  if (isDoctorOnly(req.user!) && Number(report.doctor_id) !== req.user!.id && !isAdmOwner) {
    const activeAssign = report.visit_id
      ? await queryOne<{ id: number }>(
          "SELECT id FROM doctor_assignments WHERE visit_id = ? AND doctor_id = ? AND status = 'active' LIMIT 1",
          [report.visit_id, req.user!.id]
        ).catch(() => null)
      : null;
    if (!activeAssign) {
      const access = await assertPatientAccess(req.user!, Number(report.patient_id));
      if (!access.allowed) {
        return res.status(403).json({ error: 'Access denied: lab report belongs to another clinician.' });
      }
    }
  }
  res.json({ report });
});

router.get('/imaging/orders/:id/report', requireAuth, requirePermission('imaging.order.read', 'visit.read'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const report = await queryOne<Record<string, unknown>>(
    `SELECT io.*, ic.code AS exam_code, ic.name AS exam_name, ic.modality, ic.body_region,
            p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth,
            v.visit_number, v.doctor_id,
            adm.admission_number, adm.admitting_doctor_id, adm.attending_doctor_id, w.name AS ward_name, b.room_number, b.bed_number,
            u_ord.full_name AS ordered_by_name, u_perf.full_name AS performed_by_name, u_rep.full_name AS reported_by_name
     FROM imaging_orders io
     INNER JOIN imaging_catalog ic ON ic.id = io.catalog_id
     INNER JOIN patients p ON p.id = io.patient_id
     LEFT JOIN visits v ON v.id = io.visit_id
     LEFT JOIN admissions adm ON adm.id = io.admission_id
     LEFT JOIN wards w ON w.id = adm.ward_id
     LEFT JOIN beds b ON b.id = adm.bed_id
     LEFT JOIN users u_ord ON u_ord.id = io.ordered_by
     LEFT JOIN users u_perf ON u_perf.id = io.performed_by
     LEFT JOIN users u_rep ON u_rep.id = io.reported_by
     WHERE io.id = ?`,
    [id]
  );
  if (!report) return res.status(404).json({ error: 'Imaging order not found' });
  const isAdmOwner =
    Number(report.admitting_doctor_id || 0) === req.user!.id || Number(report.attending_doctor_id || 0) === req.user!.id;
  if (isDoctorOnly(req.user!) && Number(report.doctor_id) !== req.user!.id && !isAdmOwner) {
    const activeAssign = report.visit_id
      ? await queryOne<{ id: number }>(
          "SELECT id FROM doctor_assignments WHERE visit_id = ? AND doctor_id = ? AND status = 'active' LIMIT 1",
          [report.visit_id, req.user!.id]
        ).catch(() => null)
      : null;
    if (!activeAssign) {
      const access = await assertPatientAccess(req.user!, Number(report.patient_id));
      if (!access.allowed) {
        return res.status(403).json({ error: 'Access denied: imaging report belongs to another clinician.' });
      }
    }
  }
  res.json({ report });
});

export default router;
