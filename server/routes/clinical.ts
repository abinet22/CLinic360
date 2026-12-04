import { type Request, type Response } from 'express';
import { execute, nextSequence, nowSql, query, queryOne, withTransaction } from '../db.ts';
import {
  type AuthRequest,
  type AuthUser,
  assertPatientAccess,
  authorize,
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
  findAllergyConflicts,
  getClinicSettings,
  postJournalEntry,
  buildPerLineRevenueLines,
  hasInvoiceAccrualJE,
  postInvoiceAccrualJE,
  checkActiveClinicianLicence,
  recordPaymentGateBypass,
  closeVisit,
  specialtyToServiceCode,
  createNotification,
  createStructuredPrescription,
} from './shared.ts';

const router = createAsyncRouter();

async function assertVisitUnitScope(
  user: AuthUser,
  visitId: number,
  req?: Request
): Promise<{ allowed: boolean; error?: string }> {
  const unitIds = user.clinicUnitIds || [];
  if (unitIds.length === 0 || user.roles.includes('ADM') || user.roles.includes('MGR')) {
    return { allowed: true };
  }
  const visitRow = await queryOne<{ clinic_room_id: number | null }>(
    'SELECT clinic_room_id FROM visits WHERE id = ?',
    [visitId]
  );
  const assignRows = await query<{ clinic_room_id: number | null }>(
    "SELECT clinic_room_id FROM doctor_assignments WHERE visit_id = ? AND status = 'active' AND clinic_room_id IS NOT NULL",
    [visitId]
  );
  const assignedRooms = new Set<number>();
  if (visitRow?.clinic_room_id != null) assignedRooms.add(Number(visitRow.clinic_room_id));
  for (const r of assignRows) {
    if (r.clinic_room_id != null) assignedRooms.add(Number(r.clinic_room_id));
  }
  if (assignedRooms.size === 0) {
    return { allowed: true };
  }
  const hasMatchingUnit = Array.from(assignedRooms).some((rid) => unitIds.includes(rid));
  if (!hasMatchingUnit) {
    await writeAuditLog({
      user,
      action: 'security.unit_scope_denied',
      entityType: 'visit',
      entityId: visitId,
      after: { userClinicUnitIds: unitIds, visitRoomIds: Array.from(assignedRooms) },
      req,
    }).catch(() => {});
    return {
      allowed: false,
      error: 'Access denied: your assigned clinic room/unit scope does not cover this visit.',
    };
  }
  return { allowed: true };
}

function validateVitalsRanges(v: {
  bp_systolic?: unknown;
  bp_diastolic?: unknown;
  temperature?: unknown;
  pulse?: unknown;
  respiratory_rate?: unknown;
  spo2?: unknown;
  weight_kg?: unknown;
  height_cm?: unknown;
  blood_glucose?: unknown;
}): string | null {
  const checks: Array<[unknown, string, number, number]> = [
    [v.bp_systolic, 'Systolic BP', 40, 280],
    [v.bp_diastolic, 'Diastolic BP', 20, 180],
    [v.temperature, 'Temperature (°C)', 30, 45],
    [v.pulse, 'Pulse (bpm)', 20, 240],
    [v.respiratory_rate, 'Respiratory Rate', 4, 80],
    [v.spo2, 'SpO2 (%)', 40, 100],
    [v.weight_kg, 'Weight (kg)', 0.5, 400],
    [v.height_cm, 'Height (cm)', 30, 250],
    [v.blood_glucose, 'Blood Glucose', 10, 1500],
  ];
  for (const [val, label, min, max] of checks) {
    if (val != null && val !== '') {
      const n = Number(val);
      if (!Number.isFinite(n) || n < min || n > max) {
        return `${label} must be between ${min} and ${max}.`;
      }
    }
  }
  if (v.bp_systolic != null && v.bp_systolic !== '' && v.bp_diastolic != null && v.bp_diastolic !== '') {
    if (Number(v.bp_diastolic) >= Number(v.bp_systolic)) {
      return 'Diastolic BP must be lower than Systolic BP.';
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// TRIAGE, VITALS & OPD VISITS
// ---------------------------------------------------------------------------
router.get('/visits', requireAuth, requirePermission('visit.read', 'vitals.read'), async (req: AuthRequest, res: Response) => {
  const stageFilter = req.query.stage ? String(req.query.stage).trim() : '';
  const statusFilter = req.query.status ? String(req.query.status).trim() : '';
  const doctorIdFilter = req.query.doctor_id ? Number(req.query.doctor_id) : null;
  const dateFilter = req.query.date ? String(req.query.date).trim() : '';
  const limit = Math.min(200, Math.max(10, Number(req.query.limit || 60)));
  const page = Math.max(1, Number(req.query.page || 1));
  const offset = (page - 1) * limit;
  const doctorScoped = isDoctorOnly(req.user!);

  const stages = stageFilter ? stageFilter.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (doctorScoped) {
    clauses.push('v.doctor_id = ?');
    params.push(req.user!.id);
  } else if (doctorIdFilter) {
    clauses.push('v.doctor_id = ?');
    params.push(doctorIdFilter);
  }

  if (stages.length > 0) {
    const ph = stages.map(() => '?').join(',');
    clauses.push(`v.workflow_stage IN (${ph})`);
    params.push(...stages);
  }
  if (statusFilter === 'open') {
    clauses.push("v.status != 'closed'");
  } else if (statusFilter === 'closed') {
    clauses.push("v.status = 'closed'");
  }
  if (dateFilter) {
    clauses.push('substr(v.created_at, 1, 10) = ?');
    params.push(dateFilter);
  }
  const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';

  const countRow = await queryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM visits v${whereSql}`, params);
  const rows = await query<Record<string, unknown>>(
    `SELECT v.*, p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.allergies, p.blood_group, p.patient_type,
            u.full_name AS doctor_name,
            ci.invoice_number AS consultation_invoice_number,
            ci.status AS consultation_invoice_status,
            (SELECT COUNT(*) FROM vitals vt WHERE vt.visit_id = v.id) AS vitals_count,
            (SELECT COUNT(*) FROM lab_orders lo WHERE lo.visit_id = v.id AND lo.status IN ('ordered','collected','resulted')) AS pending_lab_count,
            (SELECT COUNT(*) FROM lab_orders lo WHERE lo.visit_id = v.id AND lo.status IN ('verified','amended')) AS verified_lab_count,
            (SELECT COUNT(*) FROM imaging_orders io WHERE io.visit_id = v.id AND io.status IN ('ordered','scheduled','performed','reported_draft')) AS pending_imaging_count,
            (SELECT COUNT(*) FROM imaging_orders io WHERE io.visit_id = v.id AND io.status = 'reported_final') AS final_imaging_count,
            (SELECT COUNT(*) FROM prescriptions pr WHERE pr.visit_id = v.id) AS rx_count
     FROM visits v
     INNER JOIN patients p ON p.id = v.patient_id
     LEFT JOIN users u ON u.id = v.doctor_id
     LEFT JOIN invoices ci ON ci.id = v.consultation_invoice_id${whereSql}
     ORDER BY CASE v.triage_priority WHEN 'emergency' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END, v.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const canSeeClinical = hasPermission(req.user!, 'patient.clinical.read');
  let activeBreakGlassPatients = new Set<number>();
  if (doctorScoped && rows.length > 0) {
    const bgRows = await query<{ patient_id: number }>(
      'SELECT DISTINCT patient_id FROM break_glass_logs WHERE user_id = ? AND expires_at > ?',
      [req.user!.id, nowSql()]
    ).catch(() => []);
    activeBreakGlassPatients = new Set(bgRows.map((b) => Number(b.patient_id)));
  }

  const visits = rows.map((v) => {
    const cleared =
      v.patient_type !== 'self-pay' ||
      !v.consultation_invoice_id ||
      v.consultation_invoice_status === 'paid' ||
      v.workflow_stage !== 'awaiting_payment';
    const pendingDiag = Number(v.pending_lab_count || 0) + Number(v.pending_imaging_count || 0);
    const completedDiag = Number(v.verified_lab_count || 0) + Number(v.final_imaging_count || 0);
    const resultsReady =
      v.workflow_stage === 'results_ready' || (completedDiag > 0 && pendingDiag === 0 && v.status !== 'closed');

    const docAuthorized =
      !doctorScoped ||
      Number(v.doctor_id) === req.user!.id ||
      activeBreakGlassPatients.has(Number(v.patient_id));

    if (!canSeeClinical || !docAuthorized) {
      return {
        ...v,
        allergies: 'Restricted',
        blood_group: 'Restricted',
        history_notes: null,
        exam_notes: null,
        diagnosis_code: null,
        diagnosis_text: null,
        treatment_plan: null,
        consultation_cleared: cleared,
        results_ready: resultsReady,
        clinical_locked: canSeeClinical && !docAuthorized,
      };
    }
    return {
      ...v,
      consultation_cleared: cleared,
      results_ready: resultsReady,
    };
  });
  res.json({
    visits,
    clinicalMasked: !canSeeClinical,
    isDoctorScoped: doctorScoped,
    total: Number(countRow?.cnt || 0),
    page,
    limit,
  });
});

router.get(
  '/visits/:id',
  requireAuth,
  authorize(['visit.read', 'vitals.read'], {
    checkDoctorAssignment: true,
    visitIdParam: 'id',
    audit: { action: 'visit.read', entityType: 'visit', entityIdParam: 'id' },
  }),
  async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const visitRow = await queryOne<Record<string, unknown>>(
    `SELECT v.*, p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.allergies, p.chronic_conditions, p.blood_group, p.patient_type,
            u.full_name AS doctor_name, u_sig.full_name AS signed_by_name,
            ci.invoice_number AS consultation_invoice_number,
            ci.status AS consultation_invoice_status
     FROM visits v
     INNER JOIN patients p ON p.id = v.patient_id
     LEFT JOIN users u ON u.id = v.doctor_id
     LEFT JOIN users u_sig ON u_sig.id = v.signed_by
     LEFT JOIN invoices ci ON ci.id = v.consultation_invoice_id
     WHERE v.id = ?`,
    [id]
  );
  if (!visitRow) return res.status(404).json({ error: 'Visit not found' });

  const access = await assertPatientAccess(req.user!, Number(visitRow.patient_id));
  if (!access.allowed) {
    return res.status(403).json({
      error: access.reason || 'Break-Glass authorization required to view unassigned clinical visit.',
      breakGlassRequired: true,
      patientId: Number(visitRow.patient_id),
    });
  }
  if (isDoctorOnly(req.user!) && Number(visitRow.doctor_id) !== req.user!.id && !access.breakGlassActive) {
    return res.status(403).json({
      error: 'Access denied: this visit is assigned to another clinician.',
      breakGlassRequired: true,
      patientId: Number(visitRow.patient_id),
    });
  }
  const canSeeClinical = access.clinicalAuthorized;
  const canSeeVitals = canSeeClinical || hasPermission(req.user!, 'vitals.read');

  const [vitals, labOrders, imagingOrders, prescriptions, nursingProcedures, diagnoses, addenda, referrals] = await Promise.all([
    canSeeVitals ? query('SELECT * FROM vitals WHERE visit_id = ? ORDER BY id DESC', [id]) : Promise.resolve([]),
    query<Record<string, unknown>>(
      `SELECT lo.*, lt.code AS test_code, lt.name AS test_name, lt.unit, lt.reference_range, lt.analyte_template_json,
              i.invoice_number, i.status AS invoice_status
       FROM lab_orders lo
       INNER JOIN lab_tests lt ON lt.id = lo.test_id
       LEFT JOIN invoices i ON i.id = lo.invoice_id
       WHERE lo.visit_id = ?`,
      [id]
    ),
    query<Record<string, unknown>>(
      `SELECT io.*, ic.code AS exam_code, ic.name AS exam_name, ic.modality,
              i.invoice_number, i.status AS invoice_status,
              (SELECT COUNT(*) FROM imaging_attachments ia WHERE ia.imaging_order_id = io.id) AS attachment_count
       FROM imaging_orders io
       INNER JOIN imaging_catalog ic ON ic.id = io.catalog_id
       LEFT JOIN invoices i ON i.id = io.invoice_id
       WHERE io.visit_id = ?`,
      [id]
    ),
    canSeeClinical
      ? query<Record<string, unknown>>(
          `SELECT pr.*, COALESCE(pr.prescription_type, 'OUTPATIENT') AS prescription_type,
                  i.invoice_number, i.status AS invoice_status,
                  u.full_name AS doctor_name
           FROM prescriptions pr
           LEFT JOIN invoices i ON i.id = pr.invoice_id
           LEFT JOIN users u ON u.id = pr.doctor_id
           WHERE pr.visit_id = ?
           ORDER BY pr.id DESC`,
          [id]
        )
      : Promise.resolve([]),
    canSeeClinical
      ? query(
          `SELECT np.*, s.unit_price, u1.full_name AS ordered_by_name, u2.full_name AS performed_by_name, i.invoice_number, i.status AS invoice_status
           FROM nursing_procedures np
           LEFT JOIN services s ON s.id = np.service_id
           LEFT JOIN users u1 ON u1.id = np.ordered_by
           LEFT JOIN users u2 ON u2.id = np.performed_by
           LEFT JOIN invoices i ON i.id = np.invoice_id
           WHERE np.visit_id = ?
           ORDER BY np.id DESC`,
          [id]
        )
      : Promise.resolve([]),
    canSeeClinical
      ? query(
          `SELECT cd.*, u.full_name AS recorded_by_name
           FROM clinical_diagnoses cd
           LEFT JOIN users u ON u.id = cd.recorded_by
           WHERE cd.visit_id = ?
           ORDER BY CASE cd.diagnosis_type WHEN 'primary' THEN 0 ELSE 1 END, cd.id ASC`,
          [id]
        )
      : Promise.resolve([]),
    canSeeClinical
      ? query(
          `SELECT cna.*, u.full_name AS author_name
           FROM clinical_note_addenda cna
           LEFT JOIN users u ON u.id = cna.author_id
           WHERE (cna.entity_type = 'visit' AND cna.entity_id = ?) OR cna.visit_id = ?
           ORDER BY cna.id ASC`,
          [id, id]
        )
      : Promise.resolve([]),
    canSeeClinical
      ? query(
          `SELECT cr.*, u.full_name AS ordered_by_name, u_tgt.full_name AS target_doctor_name
           FROM clinical_referrals cr
           LEFT JOIN users u ON u.id = cr.ordered_by
           LEFT JOIN users u_tgt ON u_tgt.id = cr.target_doctor_id
           WHERE cr.visit_id = ?
           ORDER BY cr.id DESC`,
          [id]
        )
      : Promise.resolve([]),
  ]);

  if (canSeeClinical && prescriptions.length > 0) {
    const rxIds = prescriptions.map((pr) => pr.id);
    const ph = rxIds.map(() => '?').join(',');
    const allItems = await query<Record<string, unknown>>(
      `SELECT pi.*, m.code, m.medicine_name, m.generic_name, m.brand_name, m.strength, m.form, m.stock_qty, m.unit_price AS catalog_unit_price
       FROM prescription_items pi
       INNER JOIN medicines m ON m.id = pi.medicine_id
       WHERE pi.prescription_id IN (${ph})`,
      rxIds
    );
    const itemsByRx = new Map<number, Record<string, unknown>[]>();
    for (const it of allItems) {
      const k = Number(it.prescription_id);
      if (!itemsByRx.has(k)) itemsByRx.set(k, []);
      itemsByRx.get(k)!.push(it);
    }
    for (const pr of prescriptions) {
      pr.items = itemsByRx.get(Number(pr.id)) || [];
    }
  }

  const cleared =
    visitRow.patient_type !== 'self-pay' ||
    !visitRow.consultation_invoice_id ||
    visitRow.consultation_invoice_status === 'paid' ||
    visitRow.workflow_stage !== 'awaiting_payment';
  const pendingDiag =
    labOrders.filter((l) => ['ordered', 'collected', 'resulted'].includes(String(l.status))).length +
    imagingOrders.filter((im) => ['ordered', 'scheduled', 'performed', 'reported_draft'].includes(String(im.status))).length;
  const completedDiag =
    labOrders.filter((l) => ['verified', 'amended'].includes(String(l.status))).length +
    imagingOrders.filter((im) => im.status === 'reported_final').length;
  const baseVisit = {
    ...visitRow,
    consultation_cleared: cleared,
    results_ready: visitRow.workflow_stage === 'results_ready' || (completedDiag > 0 && pendingDiag === 0 && visitRow.status !== 'closed'),
  };
  const visit = canSeeClinical
    ? baseVisit
    : {
        ...baseVisit,
        allergies: 'Restricted',
        blood_group: 'Restricted',
        chronic_conditions: null,
        history_notes: null,
        exam_notes: null,
        diagnosis_code: null,
        diagnosis_text: null,
        treatment_plan: null,
      };

  res.json({
    visit,
    clinicalMasked: !canSeeClinical,
    breakGlassActive: access.breakGlassActive,
    vitals,
    labOrders: canSeeClinical ? labOrders : labOrders.map((l) => ({ ...l, result_value: null, panel_results_json: null })),
    imagingOrders: canSeeClinical ? imagingOrders : imagingOrders.map((im) => ({ ...im, findings: null, impression: null })),
    prescriptions,
    nursingProcedures,
    diagnoses,
    addenda,
    referrals,
  });
});

router.patch('/visits/:id/assign-doctor', requireAuth, requirePermission('visit.assign_doctor', 'visit.create', 'vitals.create', 'queue.manage'), async (req: AuthRequest, res: Response) => {
  const visitId = Number(req.params.id);
  const { doctor_id, specialty, notes, clinic_room_id } = req.body || {};
  const doctorId = Number(doctor_id);
  if (!doctorId) {
    return res.status(400).json({ error: 'Valid doctor_id is required to assign an OPD doctor.' });
  }

  const visit = await queryOne<{
    id: number;
    visit_number: string;
    patient_id: number;
    doctor_id: number | null;
    specialty: string | null;
    clinic_room_id: number | null;
    status: string;
    workflow_stage: string | null;
  }>('SELECT id, visit_number, patient_id, doctor_id, specialty, clinic_room_id, status, workflow_stage FROM visits WHERE id = ?', [visitId]);
  if (!visit) return res.status(404).json({ error: 'Visit not found' });
  if (visit.status === 'closed') {
    return res.status(409).json({ error: 'Cannot reassign a closed visit.' });
  }

  let resolvedRoomId = visit.clinic_room_id;
  if (clinic_room_id !== undefined && clinic_room_id !== null && clinic_room_id !== '') {
    const room = await queryOne<{ id: number }>('SELECT id FROM clinic_rooms WHERE id = ? AND active = 1', [Number(clinic_room_id)]);
    if (!room) return res.status(404).json({ error: 'Selected active clinic room not found.' });
    resolvedRoomId = room.id;
  }

  const doc = await queryOne<{ id: number; full_name: string; specialty: string | null }>(
    `SELECT u.id, u.full_name, u.specialty
     FROM users u
     INNER JOIN user_roles ur ON ur.user_id = u.id
     INNER JOIN roles r ON r.id = ur.role_id
     WHERE u.id = ? AND r.code = 'DOC' AND u.active = 1`,
    [doctorId]
  );
  if (!doc) {
    return res.status(404).json({ error: 'Selected active OPD doctor not found.' });
  }

  const patient = await queryOne<{ mrn: string; first_name: string; last_name: string }>(
    'SELECT mrn, first_name, last_name FROM patients WHERE id = ?',
    [visit.patient_id]
  );
  const resolvedSpecialty = (specialty ? String(specialty).trim() : '') || doc.specialty || visit.specialty || 'General Medicine';

  await execute('UPDATE visits SET doctor_id = ?, specialty = ?, clinic_room_id = ? WHERE id = ?', [doc.id, resolvedSpecialty, resolvedRoomId, visitId]);
  await execute("UPDATE doctor_assignments SET status = 'reassigned' WHERE visit_id = ? AND status = 'active'", [visitId]);
  await execute(
    'INSERT INTO doctor_assignments (visit_id, patient_id, doctor_id, assigned_by, specialty, clinic_room_id, status, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [visitId, visit.patient_id, doc.id, req.user!.id, resolvedSpecialty, resolvedRoomId, 'active', notes ? String(notes).trim() : 'OPD doctor assignment']
  );

  const activeTicket = await queryOne<{ id: number; department: string }>(
    "SELECT id, department FROM queue_tickets WHERE visit_id = ? AND status IN ('waiting','called','in_service') ORDER BY id DESC LIMIT 1",
    [visitId]
  );
  if (activeTicket) {
    const noteText = notes ? `${notes} — Assigned to ${doc.full_name}` : `Assigned to ${doc.full_name}`;
    await execute('UPDATE queue_tickets SET notes = ? WHERE id = ?', [noteText, activeTicket.id]);
  }

  await createNotification({
    targetRole: 'DOC',
    targetUserId: doc.id,
    title: 'OPD Patient Assigned',
    message: `${patient ? `${patient.first_name} ${patient.last_name} (${patient.mrn})` : `Visit ${visit.visit_number}`} assigned to ${doc.full_name} (${visit.visit_number}).`,
    severity: 'info',
    entityType: 'visit',
    entityId: visitId,
  });

  await writeAuditLog({
    user: req.user,
    action: 'visit.assign_doctor',
    entityType: 'visit',
    entityId: visitId,
    patientId: visit.patient_id,
    before: { doctor_id: visit.doctor_id, specialty: visit.specialty },
    after: { doctor_id: doc.id, doctor_name: doc.full_name, specialty: resolvedSpecialty },
    req,
  });

  broadcastClinicEvent('visit:updated', { visitId });
  broadcastClinicEvent('queue:updated', { visitId });
  res.json({ ok: true, doctor_id: doc.id, doctor_name: doc.full_name, specialty: resolvedSpecialty });
});

router.post('/visits', requireAuth, requirePermission('visit.create'), async (req: AuthRequest, res: Response) => {
  const {
    patient_id,
    doctor_id,
    appointment_id,
    clinic_room_id,
    visit_type = 'walk_in',
    specialty,
    service_code,
    triage_priority = 'routine',
    chief_complaint,
    queue_department,
    generate_consultation_invoice = true,
    collect_payment = false,
    payment_method = 'cash',
    payment_reference,
    bypass_reason,
  } = req.body || {};
  if (!patient_id) return res.status(400).json({ error: 'patient_id is required' });
  if (triage_priority === 'emergency' && !hasPermission(req.user!, 'triage.emergency.set')) {
    return res.status(403).json({ error: 'Assigning emergency priority requires triage.emergency.set permission.' });
  }
  // Skipping the consultation invoice is a payment-gate bypass: it needs the bypass
  // permission and a reason, and is recorded like every other bypass.
  const skipConsultInvoice = generate_consultation_invoice === false || generate_consultation_invoice === 'false';
  const skipReason = String(bypass_reason || '').trim();
  if (doctor_id) {
    const docRole = await queryOne<{ id: number }>(
      `SELECT u.id FROM users u INNER JOIN user_roles ur ON ur.user_id = u.id INNER JOIN roles r ON r.id = ur.role_id
       WHERE u.id = ? AND u.active = 1 AND r.code = 'DOC' LIMIT 1`,
      [Number(doctor_id)]
    );
    if (!docRole) return res.status(400).json({ error: 'doctor_id must reference an active doctor account.' });
  }

  const result = await withTransaction(async () => {
    const patient = await queryOne<{ id: number; patient_type: string; payer_name: string | null }>(
      'SELECT id, patient_type, payer_name FROM patients WHERE id = ? AND status = ?',
      [Number(patient_id), 'active']
    );
    if (!patient) return { ok: false as const, error: 'Active patient record not found', httpStatus: 404 };
    if (
      skipConsultInvoice &&
      patient.patient_type === 'self-pay' &&
      (!hasPermission(req.user!, 'payment.gate.bypass') || skipReason.length < 5)
    ) {
      return {
        ok: false as const,
        error: 'Registering a self-pay visit without a consultation invoice requires payment.gate.bypass permission and a reason (min 5 characters).',
        httpStatus: 403,
      };
    }

    let resolvedRoomId: number | null = null;
    if (clinic_room_id !== undefined && clinic_room_id !== null && clinic_room_id !== '') {
      const room = await queryOne<{ id: number }>('SELECT id FROM clinic_rooms WHERE id = ? AND active = 1', [Number(clinic_room_id)]);
      if (!room) return { ok: false as const, error: 'Selected active clinic room not found.', httpStatus: 404 };
      resolvedRoomId = room.id;
    }

    let resolvedSpecialty = specialty ? String(specialty).trim() : 'General Medicine';
    let doctorName: string | null = null;
    if (doctor_id) {
      const doc = await queryOne<{ full_name: string; specialty: string | null }>(
        'SELECT full_name, specialty FROM users WHERE id = ?',
        [Number(doctor_id)]
      );
      if (doc) {
        doctorName = doc.full_name;
        if (doc.specialty && !specialty) {
          resolvedSpecialty = doc.specialty;
        }
      }
    }

    let consultInvId: number | null = null;
    let consultInvNum: string | null = null;
    let consultInvStatus: string | null = null;
    let consultationFee = 0;

    if (!skipConsultInvoice && patient.patient_type !== 'exempt') {
      const svcCode = service_code
        ? String(service_code).trim().toUpperCase()
        : visit_type === 'follow_up' || visit_type === 'follow-up'
          ? 'OPD-FU'
          : specialtyToServiceCode(resolvedSpecialty);
      const svc = await queryOne<{ code: string; name: string; unit_price: number }>(
        "SELECT code, name, unit_price FROM services WHERE code = ? AND active = 1 AND category = 'consultation'",
        [svcCode]
      );
      if (service_code && !svc) {
        return { ok: false as const, error: `Service ${svcCode} is not an active consultation service.`, httpStatus: 400 };
      }
      const fee = Number(svc?.unit_price || (svcCode === 'OPD-FU' ? 25.0 : 45.0));
      consultationFee = fee;
      consultInvNum = await nextSequence('INV');
      consultInvStatus = patient.patient_type === 'insurance' || patient.patient_type === 'credit' ? 'credit_billed' : 'unpaid';
      const invRes = await execute(
        `INSERT INTO invoices (invoice_number, patient_id, payer_type, payer_name, subtotal, discount_amount, total_amount, paid_amount, status, notes, created_by)
         VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?)`,
        [
          consultInvNum,
          patient.id,
          patient.patient_type,
          patient.payer_name,
          fee,
          fee,
          consultInvStatus,
          `${resolvedSpecialty} consultation (${visit_type})`,
          req.user!.id,
        ]
      );
      await execute(
        'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, 1, ?, ?)',
        [invRes.insertId, svc?.code || svcCode, svc?.name || `${resolvedSpecialty} Consultation`, 'consultation', fee, fee]
      );
      consultInvId = invRes.insertId;
      await postInvoiceAccrualJE({
        invoiceId: consultInvId,
        invoiceNumber: consultInvNum,
        payerType: patient.patient_type,
        totalAmount: fee,
        postedBy: req.user!.id,
        description: `Consultation invoice ${consultInvNum} (${resolvedSpecialty})`,
      });
    }

    let receiptNumber: string | null = null;
    let paidAtCheckIn = false;
    if (collect_payment && consultInvId && consultInvStatus === 'unpaid' && consultationFee > 0) {
      if (!hasPermission(req.user!, 'billing.payment.create')) {
        return { ok: false as const, error: 'Only Cashiers with payment permission can collect upfront consultation fees.', httpStatus: 403 };
      }
      const allowedMethods = new Set(['cash', 'card', 'mobile_money', 'bank_transfer']);
      const method = String(payment_method || 'cash').trim().toLowerCase();
      if (!allowedMethods.has(method)) {
        return { ok: false as const, error: 'Invalid payment method.', httpStatus: 400 };
      }
      const openShift = await queryOne<{ id: number }>(
        "SELECT id FROM cashier_shifts WHERE cashier_id = ? AND status = 'open'",
        [req.user!.id]
      );
      if (!openShift) {
        return { ok: false as const, error: 'You must open a Cashier Shift before collecting payments.', httpStatus: 409 };
      }
      const payRes = await execute(
        `INSERT INTO payments (invoice_id, patient_id, shift_id, amount, payment_method, reference_number, status, created_by)
         VALUES (?, ?, ?, ?, ?, ?, 'completed', ?)`,
        [consultInvId, patient.id, openShift.id, consultationFee, method, payment_reference || null, req.user!.id]
      );
      receiptNumber = await nextSequence('RCP');
      await execute(
        `INSERT INTO receipts (receipt_number, payment_id, invoice_id, patient_id, amount, payment_method, issued_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [receiptNumber, payRes.insertId, consultInvId, patient.id, consultationFee, method, req.user!.id]
      );
      await execute('UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?', [consultationFee, 'paid', consultInvId]);
      if (method === 'cash') {
        await execute('UPDATE cashier_shifts SET expected_cash = expected_cash + ? WHERE id = ?', [consultationFee, openShift.id]);
      }
      const cashOrBankAcct = method === 'cash' ? '1010' : '1020';
      await postJournalEntry({
        sourceType: 'payment',
        sourceId: payRes.insertId,
        description: `Walk-in check-in payment ${receiptNumber} for ${consultInvNum}`,
        postedBy: req.user!.id,
        lines: [
          { accountCode: cashOrBankAcct, debit: consultationFee, memo: `${method} receipt ${receiptNumber}` },
          { accountCode: '1150', credit: consultationFee, memo: `Clear AR ${consultInvNum}` },
        ],
      });
      await writeAuditLog({
        user: req.user,
        action: 'billing.payment.create',
        entityType: 'payment',
        entityId: payRes.insertId,
        patientId: patient.id,
        after: { invoiceId: consultInvId, amount: consultationFee, method, receiptNumber, walkInCheckIn: true },
        req,
      });
      consultInvStatus = 'paid';
      paidAtCheckIn = true;
    }

    const isSelfPay = patient.patient_type === 'self-pay';
    const workflowStage =
      triage_priority === 'emergency' || !isSelfPay || !consultInvId || paidAtCheckIn
        ? 'paid_awaiting_vitals'
        : 'awaiting_payment';

    const requestedDept = typeof queue_department === 'string' ? queue_department.trim().toUpperCase() : '';
    const allowedClearedDepts = new Set(['TRIAGE', 'OPD']);
    const assignedQueueDept =
      workflowStage === 'awaiting_payment'
        ? 'CSH'
        : allowedClearedDepts.has(requestedDept)
          ? requestedDept
          : 'TRIAGE';

    const visitNum = await nextSequence('VISIT');
    const inserted = await execute(
      `INSERT INTO visits (visit_number, patient_id, doctor_id, appointment_id, clinic_room_id, visit_type, specialty, consultation_invoice_id, workflow_stage, triage_priority, chief_complaint, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'triage', ?)`,
      [
        visitNum,
        patient.id,
        doctor_id ? Number(doctor_id) : null,
        appointment_id ? Number(appointment_id) : null,
        resolvedRoomId,
        visit_type,
        resolvedSpecialty,
        consultInvId,
        workflowStage,
        triage_priority,
        chief_complaint || null,
        req.user!.id,
      ]
    );

    if (consultInvId) {
      await execute('UPDATE invoices SET visit_id = ? WHERE id = ?', [inserted.insertId, consultInvId]);
    }
    if (doctor_id) {
      await execute(
        'INSERT INTO doctor_assignments (visit_id, patient_id, doctor_id, assigned_by, specialty, clinic_room_id, status, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [inserted.insertId, patient.id, Number(doctor_id), req.user!.id, resolvedSpecialty, resolvedRoomId, 'active', 'Assigned during visit registration']
      );
    }

    if (skipConsultInvoice && isSelfPay) {
      await recordPaymentGateBypass({
        visitId: inserted.insertId,
        patientId: patient.id,
        entityType: 'visit_consultation',
        entityId: inserted.insertId,
        user: req.user!,
        reason: `Consultation invoice skipped at registration: ${skipReason}`,
        req,
      });
    }

    if (triage_priority === 'emergency' && isSelfPay && consultInvId && !paidAtCheckIn) {
      await recordPaymentGateBypass({
        visitId: inserted.insertId,
        patientId: patient.id,
        entityType: 'visit_consultation',
        entityId: inserted.insertId,
        user: req.user!,
        reason: 'Emergency triage visit automatic consultation gate override',
        req,
      });
    }

    const ticketNum = await nextSequence('TICKET');
    const ticketNotes =
      workflowStage === 'awaiting_payment'
        ? 'Pending Consultation Payment'
        : assignedQueueDept === 'OPD'
          ? 'Cleared - Walk-In OPD Queue'
          : 'Paid - Awaiting Vitals';
    await execute(
      'INSERT INTO queue_tickets (ticket_number, department, patient_id, visit_id, priority, status, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        ticketNum,
        assignedQueueDept,
        patient.id,
        inserted.insertId,
        triage_priority,
        'waiting',
        ticketNotes,
        req.user!.id,
      ]
    );

    if (triage_priority === 'emergency') {
      await createNotification({
        targetRole: doctor_id ? 'DOC' : 'MGR',
        targetUserId: doctor_id ? Number(doctor_id) : null,
        title: 'Emergency Visit Started',
        message: doctor_id
          ? `Emergency visit ${visitNum} assigned to ${doctorName || 'doctor'} requires immediate assessment.`
          : `Emergency visit ${visitNum} requires immediate OPD doctor assignment.`,
        severity: 'critical',
        entityType: 'visit',
        entityId: inserted.insertId,
      });
    } else if (workflowStage === 'paid_awaiting_vitals') {
      await createNotification({
        targetRole: 'NUR',
        title: 'Paid - Awaiting Vitals',
        message: `Visit ${visitNum} (${ticketNum}) cleared for ${assignedQueueDept === 'OPD' ? 'OPD consultation' : 'Vital Room triage'}.`,
        severity: 'info',
        entityType: 'visit',
        entityId: inserted.insertId,
      });
      if (doctor_id) {
        await createNotification({
          targetRole: 'DOC',
          targetUserId: Number(doctor_id),
          title: 'OPD Visit Assigned',
          message: `Walk-in visit ${visitNum} assigned to ${doctorName || 'you'} (awaiting triage vitals).`,
          severity: 'info',
          entityType: 'visit',
          entityId: inserted.insertId,
        });
      }
    } else {
      await createNotification({
        targetRole: 'CSH',
        title: 'Consultation Payment Due',
        message: `Visit ${visitNum} awaiting consultation payment (${consultInvNum}).`,
        severity: 'info',
        entityType: 'visit',
        entityId: inserted.insertId,
      });
      if (doctor_id) {
        await createNotification({
          targetRole: 'DOC',
          targetUserId: Number(doctor_id),
          title: 'OPD Visit Assigned (Payment Pending)',
          message: `Walk-in visit ${visitNum} assigned to ${doctorName || 'you'} (awaiting consultation payment).`,
          severity: 'info',
          entityType: 'visit',
          entityId: inserted.insertId,
        });
      }
    }

    await writeAuditLog({
      user: req.user,
      action: 'visit.create',
      entityType: 'visit',
      entityId: inserted.insertId,
      patientId: patient.id,
      after: {
        visitNum,
        visit_type,
        specialty: resolvedSpecialty,
        workflowStage,
        queueDepartment: assignedQueueDept,
        consultationInvoiceNumber: consultInvNum,
        receiptNumber,
        triage_priority,
      },
      req,
    });

    return {
      ok: true as const,
      id: inserted.insertId,
      visitNumber: visitNum,
      visitType: visit_type,
      specialty: resolvedSpecialty,
      doctorName,
      workflowStage,
      queueDepartment: assignedQueueDept,
      consultationFee,
      consultationInvoiceId: consultInvId,
      consultationInvoiceNumber: consultInvNum,
      consultationInvoiceStatus: consultInvStatus,
      receiptNumber,
      ticketNumber: ticketNum,
    };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  if (result.receiptNumber && result.consultationInvoiceId) {
    broadcastClinicEvent('payment:confirmed', {
      invoiceId: result.consultationInvoiceId,
      invoiceStatus: result.consultationInvoiceStatus,
      receiptNumber: result.receiptNumber,
    });
  }
  broadcastClinicEvent('visit:updated', { visitId: result.id });
  broadcastClinicEvent('queue:updated', { visitId: result.id });
  res.status(201).json(result);
});

router.post('/visits/:id/vitals', requireAuth, requirePermission('vitals.create'), async (req: AuthRequest, res: Response) => {
  const visitId = Number(req.params.id);
  const visit = await queryOne<{
    id: number;
    patient_id: number;
    doctor_id: number | null;
    visit_number: string;
    status: string;
    workflow_stage: string | null;
    triage_priority: string;
    consultation_invoice_id: number | null;
    patient_type: string;
    consultation_invoice_status: string | null;
  }>(
    `SELECT v.id, v.patient_id, v.doctor_id, v.visit_number, v.status, v.workflow_stage, v.triage_priority, v.consultation_invoice_id,
            p.patient_type, ci.status AS consultation_invoice_status
     FROM visits v
     INNER JOIN patients p ON p.id = v.patient_id
     LEFT JOIN invoices ci ON ci.id = v.consultation_invoice_id
     WHERE v.id = ?`,
    [visitId]
  );
  if (!visit) return res.status(404).json({ error: 'Visit not found' });
  if (visit.status === 'closed') {
    return res.status(409).json({ error: 'Cannot record vitals on a closed visit.' });
  }
  const unitScope = await assertVisitUnitScope(req.user!, visitId, req);
  if (!unitScope.allowed) {
    return res.status(403).json({ error: unitScope.error });
  }

  const {
    bp_systolic,
    bp_diastolic,
    temperature,
    pulse,
    respiratory_rate,
    spo2,
    weight_kg,
    height_cm,
    blood_glucose,
    triage_priority,
    chief_complaint,
    notes,
    doctor_id,
    bypass_payment_gate,
    bypass_reason,
  } = req.body || {};

  if (triage_priority === 'emergency' && visit.triage_priority !== 'emergency' && !hasPermission(req.user!, 'triage.emergency.set')) {
    return res.status(403).json({ error: 'Elevating visit priority to emergency requires triage.emergency.set permission.' });
  }

  const rangeError = validateVitalsRanges({
    bp_systolic,
    bp_diastolic,
    temperature,
    pulse,
    respiratory_rate,
    spo2,
    weight_kg,
    height_cm,
    blood_glucose,
  });
  if (rangeError) return res.status(400).json({ error: rangeError });

  const hasCoreVital =
    bp_systolic != null || temperature != null || pulse != null || respiratory_rate != null || spo2 != null;
  if (!hasCoreVital) {
    return res.status(400).json({ error: 'At least one core clinical vital (BP, Temp, Pulse, RR, or SpO2) is required.' });
  }

  const consultCleared =
    visit.patient_type !== 'self-pay' ||
    !visit.consultation_invoice_id ||
    visit.consultation_invoice_status === 'paid' ||
    visit.workflow_stage !== 'awaiting_payment';

  if (!consultCleared) {
    const bypassCheck = canBypassPaymentGate(
      req.user!,
      visit.triage_priority === 'emergency' || triage_priority === 'emergency',
      bypass_payment_gate,
      bypass_reason
    );
    if (bypassCheck.allowed) {
      await recordPaymentGateBypass({
        visitId,
        patientId: visit.patient_id,
        entityType: 'visit_consultation',
        entityId: visitId,
        user: req.user!,
        reason: bypassCheck.reasonText,
        req,
      });
    } else {
      return res.status(402).json({
        error: 'Payment Gate: Self-pay consultation invoice must be paid at Cashier before Vital Room triage.',
      });
    }
  }

  const w = weight_kg ? Number(weight_kg) : null;
  const h = height_cm ? Number(height_cm) : null;
  const bmi = w && h && h > 0 ? Number((w / ((h / 100) * (h / 100))).toFixed(1)) : null;

  const earlyWarning =
    (spo2 && Number(spo2) < 92) ||
    (temperature && Number(temperature) >= 38.5) ||
    (bp_systolic && (Number(bp_systolic) >= 160 || Number(bp_systolic) < 90)) ||
    (pulse && (Number(pulse) > 110 || Number(pulse) < 50))
      ? 1
      : 0;

  const inserted = await execute(
    `INSERT INTO vitals (visit_id, patient_id, bp_systolic, bp_diastolic, temperature, pulse, respiratory_rate, spo2, weight_kg, height_cm, bmi, blood_glucose, early_warning_flag, notes, recorded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      visitId,
      visit.patient_id,
      bp_systolic || null,
      bp_diastolic || null,
      temperature || null,
      pulse || null,
      respiratory_rate || null,
      spo2 || null,
      w,
      h,
      bmi,
      blood_glucose || null,
      earlyWarning,
      notes || null,
      req.user!.id,
    ]
  );

  const assignedDoctorId = doctor_id ? Number(doctor_id) : visit.doctor_id;
  await execute(
    `UPDATE visits
     SET triage_priority = COALESCE(?, triage_priority),
         chief_complaint = COALESCE(?, chief_complaint),
         doctor_id = COALESCE(?, doctor_id),
         workflow_stage = CASE WHEN workflow_stage IN ('awaiting_payment','paid_awaiting_vitals') THEN 'ready_for_doctor' ELSE workflow_stage END
     WHERE id = ?`,
    [triage_priority || null, chief_complaint || null, doctor_id ? Number(doctor_id) : null, visitId]
  );

  let doctorLabel = 'Doctor';
  if (assignedDoctorId) {
    const docRow = await queryOne<{ full_name: string; specialty: string | null }>(
      'SELECT full_name, specialty FROM users WHERE id = ?',
      [assignedDoctorId]
    );
    if (docRow) doctorLabel = `${docRow.full_name}${docRow.specialty ? ` (${docRow.specialty})` : ''}`;
  }

  const existingTicket = await queryOne<{ id: number }>(
    "SELECT id FROM queue_tickets WHERE visit_id = ? AND status IN ('waiting','called','in_service') ORDER BY id DESC LIMIT 1",
    [visitId]
  );
  if (existingTicket) {
    await execute("UPDATE queue_tickets SET department = 'OPD', status = 'waiting', notes = ? WHERE id = ?", [
      `Ready for ${doctorLabel}`,
      existingTicket.id,
    ]);
  } else {
    const tNum = await nextSequence('TICKET');
    await execute(
      "INSERT INTO queue_tickets (ticket_number, department, patient_id, visit_id, priority, status, notes, created_by) VALUES (?, 'OPD', ?, ?, ?, 'waiting', ?, ?)",
      [tNum, visit.patient_id, visitId, triage_priority || visit.triage_priority || 'routine', `Ready for ${doctorLabel}`, req.user!.id]
    );
  }

  if (earlyWarning || triage_priority === 'emergency') {
    await createNotification({
      targetRole: assignedDoctorId ? 'DOC' : 'MGR',
      targetUserId: assignedDoctorId ? Number(assignedDoctorId) : null,
      title: 'Early-Warning Vitals Alert',
      message: `Visit ${visit.visit_number} flagged abnormal vitals (SpO2 ${spo2}%, Temp ${temperature}°C) — routed to ${doctorLabel}.`,
      severity: 'critical',
      entityType: 'visit',
      entityId: visitId,
    });
  } else if (assignedDoctorId) {
    await createNotification({
      targetRole: 'DOC',
      targetUserId: Number(assignedDoctorId),
      title: 'Ready for Doctor',
      message: `Vitals recorded for ${visit.visit_number}. Patient routed to ${doctorLabel}.`,
      severity: 'info',
      entityType: 'visit',
      entityId: visitId,
    });
  } else {
    await createNotification({
      targetRole: 'REC',
      title: 'Vitals Recorded — Assign OPD Doctor',
      message: `Vitals recorded for ${visit.visit_number}. Ready for OPD doctor assignment.`,
      severity: 'info',
      entityType: 'visit',
      entityId: visitId,
    });
  }

  await writeAuditLog({
    user: req.user,
    action: 'vitals.create',
    entityType: 'vitals',
    entityId: inserted.insertId,
    patientId: visit.patient_id,
    after: { bp_systolic, bp_diastolic, temperature, respiratory_rate, spo2, bmi, earlyWarning, workflowStage: 'ready_for_doctor' },
    req,
  });

  broadcastClinicEvent('vitals:recorded', { visitId });
  broadcastClinicEvent('visit:updated', { visitId });
  broadcastClinicEvent('queue:updated', { visitId });
  res.status(201).json({ id: inserted.insertId, bmi, earlyWarningFlag: Boolean(earlyWarning), workflowStage: 'ready_for_doctor' });
});

router.post('/vitals/:id/correct', requireAuth, requirePermission('vitals.create'), async (req: AuthRequest, res: Response) => {
  const vitalId = Number(req.params.id);
  const existing = await queryOne<{
    id: number;
    visit_id: number | null;
    admission_id: number | null;
    patient_id: number;
    bp_systolic: number | null;
    bp_diastolic: number | null;
    temperature: number | null;
    pulse: number | null;
    respiratory_rate: number | null;
    spo2: number | null;
    weight_kg: number | null;
    height_cm: number | null;
    blood_glucose: number | null;
    recorded_at: string;
  }>('SELECT * FROM vitals WHERE id = ?', [vitalId]);
  if (!existing) return res.status(404).json({ error: 'Vitals entry not found' });

  if (existing.visit_id) {
    const parentVisit = await queryOne<{ status: string }>('SELECT status FROM visits WHERE id = ?', [existing.visit_id]);
    if (parentVisit?.status === 'closed') {
      return res.status(409).json({ error: 'Cannot amend vitals on a closed visit.' });
    }
    const unitScope = await assertVisitUnitScope(req.user!, existing.visit_id, req);
    if (!unitScope.allowed) {
      return res.status(403).json({ error: unitScope.error });
    }
  }
  if (existing.admission_id) {
    const parentAdm = await queryOne<{ status: string }>('SELECT status FROM admissions WHERE id = ?', [existing.admission_id]);
    if (parentAdm?.status === 'discharged') {
      return res.status(409).json({ error: 'Cannot amend vitals on a discharged admission.' });
    }
  }
  if (isDoctorOnly(req.user!)) {
    const access = await assertPatientAccess(req.user!, existing.patient_id);
    if (!access.allowed) {
      return res.status(403).json({ error: access.reason || 'Access denied: patient vitals are not assigned to you.' });
    }
  }

  const recordedMs = new Date(`${String(existing.recorded_at).replace(' ', 'T')}Z`).getTime();
  if (Number.isFinite(recordedMs) && Date.now() - recordedMs > 24 * 3600 * 1000) {
    return res.status(409).json({ error: 'Vitals correction window (24 hours) has expired. Record a new observation row instead.' });
  }

  const {
    bp_systolic = existing.bp_systolic,
    bp_diastolic = existing.bp_diastolic,
    temperature = existing.temperature,
    pulse = existing.pulse,
    respiratory_rate = existing.respiratory_rate,
    spo2 = existing.spo2,
    weight_kg = existing.weight_kg,
    height_cm = existing.height_cm,
    blood_glucose = existing.blood_glucose,
    notes,
    correction_reason,
  } = req.body || {};
  if (!correction_reason || String(correction_reason).trim().length < 5) {
    return res.status(400).json({ error: 'Correction reason (min 5 characters) is required for vitals amendment.' });
  }

  const rangeError = validateVitalsRanges({
    bp_systolic,
    bp_diastolic,
    temperature,
    pulse,
    respiratory_rate,
    spo2,
    weight_kg,
    height_cm,
    blood_glucose,
  });
  if (rangeError) return res.status(400).json({ error: rangeError });

  const w = weight_kg ? Number(weight_kg) : null;
  const h = height_cm ? Number(height_cm) : null;
  const bmi = w && h && h > 0 ? Number((w / ((h / 100) * (h / 100))).toFixed(1)) : null;
  const earlyWarning =
    (spo2 && Number(spo2) < 92) ||
    (temperature && Number(temperature) >= 38.5) ||
    (bp_systolic && (Number(bp_systolic) >= 160 || Number(bp_systolic) < 90)) ||
    (pulse && (Number(pulse) > 110 || Number(pulse) < 50))
      ? 1
      : 0;

  const inserted = await execute(
    `INSERT INTO vitals (visit_id, admission_id, patient_id, bp_systolic, bp_diastolic, temperature, pulse, respiratory_rate, spo2, weight_kg, height_cm, bmi, blood_glucose, early_warning_flag, notes, corrected_of_id, correction_reason, recorded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      existing.visit_id,
      existing.admission_id,
      existing.patient_id,
      bp_systolic ?? null,
      bp_diastolic ?? null,
      temperature ?? null,
      pulse ?? null,
      respiratory_rate ?? null,
      spo2 ?? null,
      w,
      h,
      bmi,
      blood_glucose ?? null,
      earlyWarning,
      notes ?? null,
      vitalId,
      String(correction_reason).trim(),
      req.user!.id,
    ]
  );

  await writeAuditLog({
    user: req.user,
    action: 'vitals.correct',
    entityType: 'vitals',
    entityId: inserted.insertId,
    patientId: existing.patient_id,
    before: existing,
    after: { correctedOfId: vitalId, bp_systolic, bp_diastolic, temperature, pulse, respiratory_rate, spo2, bmi },
    reason: String(correction_reason).trim(),
    req,
  });

  if (existing.visit_id) broadcastClinicEvent('vitals:recorded', { visitId: existing.visit_id });
  res.status(201).json({ id: inserted.insertId, correctedOfId: vitalId, bmi, earlyWarningFlag: Boolean(earlyWarning) });
});

router.patch(
  '/visits/:id/consultation',
  requireAuth,
  authorize('visit.update', {
    checkDoctorAssignment: true,
    visitIdParam: 'id',
    audit: { action: 'visit.update', entityType: 'visit', entityIdParam: 'id', captureBody: true, dedupeIfAudited: true },
  }),
  async (req: AuthRequest, res: Response) => {
  const visitId = Number(req.params.id);
  const licenceCheck = await checkActiveClinicianLicence(req.user!.id);
  if (!licenceCheck.valid) {
    return res.status(403).json({ error: licenceCheck.error });
  }

  const visit = await queryOne<{
    id: number;
    patient_id: number;
    doctor_id: number | null;
    status: string;
    workflow_stage: string | null;
    triage_priority: string;
    consultation_invoice_id: number | null;
    patient_type: string;
    consultation_invoice_status: string | null;
    note_status: string | null;
    chief_complaint: string | null;
    diagnosis_text: string | null;
  }>(
    `SELECT v.id, v.patient_id, v.doctor_id, v.status, v.workflow_stage, v.triage_priority, v.consultation_invoice_id,
            p.patient_type, ci.status AS consultation_invoice_status,
            v.note_status, v.chief_complaint, v.diagnosis_text
     FROM visits v
     INNER JOIN patients p ON p.id = v.patient_id
     LEFT JOIN invoices ci ON ci.id = v.consultation_invoice_id
     WHERE v.id = ?`,
    [visitId]
  );
  if (!visit) return res.status(404).json({ error: 'Visit not found' });
  const unitScope = await assertVisitUnitScope(req.user!, visitId, req);
  if (!unitScope.allowed) {
    return res.status(403).json({ error: unitScope.error });
  }
  if (visit.status === 'closed') {
    return res.status(409).json({ error: 'Visit is closed and locked. Manager approval is required to reopen.' });
  }
  if (visit.note_status === 'signed') {
    return res.status(409).json({
      error: 'Signed Clinical Note Locked: Direct edits are blocked after signing. Submit a formal Post-Sign Addendum instead.',
    });
  }
  const consultCleared =
    visit.patient_type !== 'self-pay' ||
    !visit.consultation_invoice_id ||
    visit.consultation_invoice_status === 'paid' ||
    visit.workflow_stage !== 'awaiting_payment';
  if (!consultCleared) {
    const bypassCheck = canBypassPaymentGate(
      req.user!,
      visit.triage_priority === 'emergency',
      req.body?.bypass_payment_gate,
      req.body?.bypass_reason
    );
    if (bypassCheck.allowed) {
      await recordPaymentGateBypass({
        visitId,
        patientId: visit.patient_id,
        entityType: 'visit_consultation',
        entityId: visitId,
        user: req.user!,
        reason: bypassCheck.reasonText,
        req,
      });
    } else {
      return res.status(402).json({
        error: 'Payment Gate: Self-pay consultation invoice must be paid at Cashier before Doctor Consultation (or authorized emergency bypass).',
      });
    }
  }
  if (
    visit.doctor_id != null &&
    Number(visit.doctor_id) !== req.user!.id &&
    !hasPermission(req.user!, 'visit.reopen') &&
    !req.user!.roles.includes('MGR')
  ) {
    return res.status(403).json({
      error: 'This visit is assigned to another clinician. Reassignment or Manager override is required.',
    });
  }
  if (isDoctorOnly(req.user!) && visit.doctor_id == null) {
    const access = await assertPatientAccess(req.user!, Number(visit.patient_id));
    if (!access.allowed && !access.breakGlassActive) {
      return res.status(403).json({
        error: 'This visit has not been assigned to you yet. OPD Doctor Assignment or Break-Glass is required.',
      });
    }
  }

  const {
    action = 'save_draft',
    chief_complaint,
    history_notes,
    exam_notes,
    diagnosis_code,
    diagnosis_text,
    diagnoses,
    treatment_plan,
    clinical_goals,
    chronic_conditions,
    follow_up_date,
  } = req.body || {};

  if (!['save_draft', 'sign'].includes(String(action))) {
    return res.status(400).json({ error: "Invalid consultation action. Use 'save_draft' or 'sign'." });
  }

  const structuredDiagnoses: Array<{ icd_code: string | null; description: string; diagnosis_type: 'primary' | 'secondary' }> = [];
  if (Array.isArray(diagnoses)) {
    for (const d of diagnoses) {
      const desc = String(d?.description || '').trim();
      if (!desc) continue;
      structuredDiagnoses.push({
        icd_code: d?.icd_code ? String(d.icd_code).trim().toUpperCase() : null,
        description: desc,
        diagnosis_type: d?.diagnosis_type === 'secondary' ? 'secondary' : 'primary',
      });
    }
  }
  const primaryDiag = structuredDiagnoses.find((d) => d.diagnosis_type === 'primary') || structuredDiagnoses[0];
  const resolvedDiagCode = primaryDiag ? primaryDiag.icd_code : diagnosis_code ?? null;
  const resolvedDiagText = primaryDiag ? primaryDiag.description : diagnosis_text ?? null;

  if (action === 'sign') {
    const effectiveComplaint = String(chief_complaint ?? visit.chief_complaint ?? '').trim();
    const effectiveDiag = String(resolvedDiagText ?? visit.diagnosis_text ?? '').trim();
    if (!effectiveComplaint || !effectiveDiag) {
      return res.status(400).json({
        error: 'Chief Complaint and at least one Assessment/Diagnosis are required before signing and locking the clinical note.',
      });
    }
  }

  const signedNow = action === 'sign' ? nowSql() : null;

  await withTransaction(async () => {
    await execute(
      `UPDATE visits
       SET doctor_id = COALESCE(doctor_id, ?),
           chief_complaint = COALESCE(?, chief_complaint),
           history_notes = COALESCE(?, history_notes),
           exam_notes = COALESCE(?, exam_notes),
           diagnosis_code = COALESCE(?, diagnosis_code),
           diagnosis_text = COALESCE(?, diagnosis_text),
           treatment_plan = COALESCE(?, treatment_plan),
           clinical_goals = COALESCE(?, clinical_goals),
           follow_up_date = COALESCE(?, follow_up_date),
           note_status = CASE WHEN ? = 'sign' THEN 'signed' ELSE COALESCE(note_status, 'draft') END,
           signed_by = CASE WHEN ? = 'sign' THEN ? ELSE signed_by END,
           signed_at = CASE WHEN ? = 'sign' THEN ? ELSE signed_at END,
           status = CASE WHEN status = 'triage' THEN 'in_consultation' ELSE status END,
           workflow_stage = CASE WHEN workflow_stage IN ('awaiting_payment','paid_awaiting_vitals','ready_for_doctor','results_ready') THEN 'in_consultation' ELSE workflow_stage END,
           updated_at = ?
       WHERE id = ?`,
      [
        req.user!.id,
        chief_complaint ?? null,
        history_notes ?? null,
        exam_notes ?? null,
        resolvedDiagCode,
        resolvedDiagText,
        treatment_plan ?? null,
        clinical_goals ?? null,
        follow_up_date ?? null,
        action,
        action,
        req.user!.id,
        action,
        signedNow,
        nowSql(),
        visitId,
      ]
    );

    if (chronic_conditions !== undefined) {
      await execute('UPDATE patients SET chronic_conditions = ? WHERE id = ?', [
        chronic_conditions ? String(chronic_conditions).trim() : null,
        visit.patient_id,
      ]);
    }

    if (Array.isArray(diagnoses)) {
      await execute('DELETE FROM clinical_diagnoses WHERE visit_id = ?', [visitId]);
      for (const sd of structuredDiagnoses) {
        await execute(
          `INSERT INTO clinical_diagnoses (visit_id, patient_id, icd_code, description, diagnosis_type, clinical_status, recorded_by)
           VALUES (?, ?, ?, ?, ?, 'active', ?)`,
          [visitId, visit.patient_id, sd.icd_code, sd.description, sd.diagnosis_type, req.user!.id]
        );
      }
    } else if (resolvedDiagText) {
      const existingDiag = await queryOne<{ id: number }>("SELECT id FROM clinical_diagnoses WHERE visit_id = ? AND diagnosis_type = 'primary' LIMIT 1", [visitId]);
      if (existingDiag) {
        await execute('UPDATE clinical_diagnoses SET icd_code = ?, description = ?, recorded_by = ? WHERE id = ?', [
          resolvedDiagCode,
          String(resolvedDiagText).trim(),
          req.user!.id,
          existingDiag.id,
        ]);
      } else {
        await execute(
          `INSERT INTO clinical_diagnoses (visit_id, patient_id, icd_code, description, diagnosis_type, clinical_status, recorded_by)
           VALUES (?, ?, ?, ?, 'primary', 'active', ?)`,
          [visitId, visit.patient_id, resolvedDiagCode, String(resolvedDiagText).trim(), req.user!.id]
        );
      }
    }
  });

  let followUpAppointmentId: number | null = null;
  if (follow_up_date && /^\d{4}-\d{2}-\d{2}$/.test(String(follow_up_date))) {
    const assignedDoc = visit.doctor_id || req.user!.id;
    const existingFu = await queryOne<{ id: number }>(
      "SELECT id FROM appointments WHERE patient_id = ? AND appointment_date = ? AND status != 'cancelled' LIMIT 1",
      [visit.patient_id, String(follow_up_date)]
    );
    if (!existingFu) {
      const conflict = await queryOne<{ id: number }>(
        "SELECT id FROM appointments WHERE doctor_id = ? AND appointment_date = ? AND status NOT IN ('cancelled','no_show') AND start_time = '09:00' LIMIT 1",
        [assignedDoc, String(follow_up_date)]
      );
      const startTime = conflict ? '14:00' : '09:00';
      const endTime = conflict ? '14:30' : '09:30';
      const fuRes = await execute(
        `INSERT INTO appointments (patient_id, doctor_id, appointment_date, start_time, end_time, visit_type, reason, status, created_by)
         VALUES (?, ?, ?, ?, ?, 'follow-up', ?, 'scheduled', ?)`,
        [visit.patient_id, assignedDoc, String(follow_up_date), startTime, endTime, `Follow-up for ${resolvedDiagText || 'consultation'}`, req.user!.id]
      );
      followUpAppointmentId = fuRes.insertId;
    }
  }

  await writeAuditLog({
    user: req.user,
    action: action === 'sign' ? 'visit.note.sign' : 'visit.update',
    entityType: 'visit',
    entityId: visitId,
    patientId: visit.patient_id,
    after: {
      noteStatus: action === 'sign' ? 'signed' : 'draft',
      diagnosis_code: resolvedDiagCode,
      diagnosis_text: resolvedDiagText,
      diagnosisCount: structuredDiagnoses.length,
      follow_up_date,
      followUpAppointmentId,
    },
    req,
  });

  broadcastClinicEvent('visit:updated', { visitId });
  res.json({ ok: true, noteStatus: action === 'sign' ? 'signed' : 'draft', signedAt: signedNow, followUpAppointmentId });
});

router.post(
  '/visits/:id/addenda',
  requireAuth,
  authorize('visit.update', { checkDoctorAssignment: true, visitIdParam: 'id' }),
  async (req: AuthRequest, res: Response) => {
    const visitId = Number(req.params.id);
    const { addendum_text, reason } = req.body || {};
    if (!String(addendum_text || '').trim() || String(reason || '').trim().length < 5) {
      return res.status(400).json({ error: 'Addendum text and formal clinical amendment reason (min 5 chars) are required.' });
    }
    const visit = await queryOne<{ id: number; patient_id: number; doctor_id: number | null }>(
      'SELECT id, patient_id, doctor_id FROM visits WHERE id = ?',
      [visitId]
    );
    if (!visit) return res.status(404).json({ error: 'Visit not found' });

    const ins = await execute(
      `INSERT INTO clinical_note_addenda (entity_type, entity_id, visit_id, patient_id, addendum_text, reason, author_id)
       VALUES ('visit', ?, ?, ?, ?, ?, ?)`,
      [visitId, visitId, visit.patient_id, String(addendum_text).trim(), String(reason).trim(), req.user!.id]
    );
    await writeAuditLog({
      user: req.user,
      action: 'visit.note.addendum',
      entityType: 'clinical_note_addendum',
      entityId: ins.insertId,
      patientId: visit.patient_id,
      reason: String(reason).trim(),
      after: { visitId, addendum_text: String(addendum_text).trim() },
      req,
    });
    broadcastClinicEvent('visit:updated', { visitId });
    res.status(201).json({ id: ins.insertId });
  }
);

router.get(
  '/visits/:id/print',
  requireAuth,
  authorize(['visit.read', 'patient.clinical.read'], { checkDoctorAssignment: true, visitIdParam: 'id' }),
  async (req: AuthRequest, res: Response) => {
    const visitId = Number(req.params.id);
    const [visitRow, settings] = await Promise.all([
      queryOne<Record<string, unknown>>(
        `SELECT v.*, p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.phone, p.address, p.blood_group, p.allergies, p.chronic_conditions, p.patient_type,
                u.full_name AS doctor_name, u.specialty AS doctor_specialty,
                COALESCE(he.department_name, sc.department_name, u.specialty, 'Outpatient Department') AS doctor_department,
                COALESCE(he.licence_number, sc.licence_number) AS doctor_license,
                u_sig.full_name AS signed_by_name
         FROM visits v
         INNER JOIN patients p ON p.id = v.patient_id
         LEFT JOIN users u ON u.id = v.doctor_id
         LEFT JOIN hr_employees he ON he.user_id = u.id
         LEFT JOIN staff_contracts sc ON sc.user_id = u.id
         LEFT JOIN users u_sig ON u_sig.id = v.signed_by
         WHERE v.id = ?`,
        [visitId]
      ),
      getClinicSettings(),
    ]);
    if (!visitRow) return res.status(404).json({ error: 'Visit not found' });

    const [vitals, diagnoses, addenda, labOrders, imagingOrders, prescriptions, referrals] = await Promise.all([
      query('SELECT * FROM vitals WHERE visit_id = ? ORDER BY id DESC LIMIT 3', [visitId]),
      query('SELECT * FROM clinical_diagnoses WHERE visit_id = ? ORDER BY CASE diagnosis_type WHEN \'primary\' THEN 0 ELSE 1 END, id ASC', [visitId]),
      query(
        `SELECT cna.*, u.full_name AS author_name FROM clinical_note_addenda cna LEFT JOIN users u ON u.id = cna.author_id WHERE cna.visit_id = ? ORDER BY cna.id ASC`,
        [visitId]
      ),
      query(
        `SELECT lo.*, lt.code AS test_code, lt.name AS test_name, lt.unit, lt.reference_range
         FROM lab_orders lo INNER JOIN lab_tests lt ON lt.id = lo.test_id WHERE lo.visit_id = ?`,
        [visitId]
      ),
      query(
        `SELECT io.*, ic.code AS exam_code, ic.name AS exam_name, ic.modality
         FROM imaging_orders io INNER JOIN imaging_catalog ic ON ic.id = io.catalog_id WHERE io.visit_id = ?`,
        [visitId]
      ),
      query<Record<string, unknown>>(
        `SELECT pr.*, COALESCE(pr.prescription_type, 'OUTPATIENT') AS prescription_type
         FROM prescriptions pr WHERE pr.visit_id = ? ORDER BY pr.id DESC`,
        [visitId]
      ),
      query('SELECT * FROM clinical_referrals WHERE visit_id = ? ORDER BY id DESC', [visitId]),
    ]);

    if (prescriptions.length > 0) {
      const rxIds = prescriptions.map((pr) => Number(pr.id));
      const ph = rxIds.map(() => '?').join(',');
      const rxItems = await query<Record<string, unknown>>(
        `SELECT pi.*, m.code, m.medicine_name, m.generic_name, m.strength, m.form
         FROM prescription_items pi INNER JOIN medicines m ON m.id = pi.medicine_id WHERE pi.prescription_id IN (${ph})`,
        rxIds
      );
      const map = new Map<number, Record<string, unknown>[]>();
      for (const it of rxItems) {
        const k = Number(it.prescription_id);
        if (!map.has(k)) map.set(k, []);
        map.get(k)!.push(it);
      }
      for (const pr of prescriptions) pr.items = map.get(Number(pr.id)) || [];
    }

    res.json({
      clinic: {
        name: settings.clinicName,
        legalName: settings.profile?.legalName,
        address: settings.profile?.address,
        phone: settings.profile?.phone,
        email: settings.profile?.email,
        taxId: settings.profile?.taxId,
      },
      visit: visitRow,
      vitals,
      diagnoses,
      addenda,
      labOrders,
      imagingOrders,
      prescriptions,
      referrals,
    });
  }
);

router.post(
  '/visits/:id/referrals',
  requireAuth,
  authorize(['visit.update', 'order.lab.create'], { checkDoctorAssignment: true, visitIdParam: 'id' }),
  async (req: AuthRequest, res: Response) => {
    const visitId = Number(req.params.id);
    const { referral_type = 'specialist', target_specialty, target_doctor_id, urgency = 'routine', reason, clinical_summary } = req.body || {};
    if (!String(target_specialty || '').trim() || !String(reason || '').trim()) {
      return res.status(400).json({ error: 'Target specialty/procedure and clinical reason are required.' });
    }
    const validUrgency = ['routine', 'urgent', 'STAT'].includes(String(urgency)) ? String(urgency) : 'routine';
    const validType = referral_type === 'procedure' ? 'procedure' : 'specialist';

    const visit = await queryOne<{ id: number; patient_id: number; status: string }>('SELECT id, patient_id, status FROM visits WHERE id = ?', [visitId]);
    if (!visit) return res.status(404).json({ error: 'Visit not found' });
    if (visit.status === 'closed') return res.status(409).json({ error: 'Cannot create referrals on a closed visit.' });

    const ins = await execute(
      `INSERT INTO clinical_referrals (visit_id, patient_id, ordered_by, referral_type, target_specialty, target_doctor_id, urgency, reason, clinical_summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        visitId,
        visit.patient_id,
        req.user!.id,
        validType,
        String(target_specialty).trim(),
        target_doctor_id ? Number(target_doctor_id) : null,
        validUrgency,
        String(reason).trim(),
        clinical_summary ? String(clinical_summary).trim() : null,
      ]
    );
    await writeAuditLog({
      user: req.user,
      action: 'clinical.referral.create',
      entityType: 'clinical_referral',
      entityId: ins.insertId,
      patientId: visit.patient_id,
      after: { validType, target_specialty, urgency: validUrgency },
      req,
    });
    broadcastClinicEvent('visit:updated', { visitId });
    res.status(201).json({ id: ins.insertId });
  }
);

router.patch(
  '/referrals/:id',
  requireAuth,
  authorize(['visit.update', 'ipd.admission.create']),
  async (req: AuthRequest, res: Response) => {
    const refId = Number(req.params.id);
    const { status } = req.body || {};
    if (!['pending', 'accepted', 'completed', 'cancelled'].includes(String(status))) {
      return res.status(400).json({ error: 'Invalid referral status.' });
    }
    const refRow = await queryOne<{ id: number; patient_id: number; visit_id: number | null; admission_id: number | null }>(
      'SELECT id, patient_id, visit_id, admission_id FROM clinical_referrals WHERE id = ?',
      [refId]
    );
    if (!refRow) return res.status(404).json({ error: 'Referral not found' });
    if (isDoctorOnly(req.user!)) {
      const access = await assertPatientAccess(req.user!, refRow.patient_id);
      if (!access.allowed) return res.status(403).json({ error: 'Access denied to update referral for unassigned patient.' });
    }
    await execute('UPDATE clinical_referrals SET status = ? WHERE id = ?', [status, refId]);
    await writeAuditLog({
      user: req.user,
      action: 'clinical.referral.update',
      entityType: 'clinical_referral',
      entityId: refId,
      patientId: refRow.patient_id,
      after: { status },
      req,
    });
    res.json({ ok: true });
  }
);

router.post(
  '/visits/:id/close',
  requireAuth,
  authorize('visit.close', {
    checkDoctorAssignment: true,
    visitIdParam: 'id',
    audit: { action: 'visit.close', entityType: 'visit', entityIdParam: 'id', dedupeIfAudited: true },
  }),
  async (req: AuthRequest, res: Response) => {
  const visitId = Number(req.params.id);
  const { force_partial_close, reason } = req.body || {};
  const result = await closeVisit({
    visitId,
    user: req.user!,
    req,
    forcePartialClose: Boolean(force_partial_close),
    forceReason: reason ? String(reason).trim() : undefined,
  });
  if (!result.ok) {
    return res.status(result.httpStatus).json({ error: result.error });
  }
  res.json({ ok: true });
});

router.post(
  '/visits/:id/reopen',
  requireAuth,
  authorize('visit.reopen', {
    audit: { action: 'visit.reopen', entityType: 'visit', entityIdParam: 'id', dedupeIfAudited: true },
  }),
  async (req: AuthRequest, res: Response) => {
  const visitId = Number(req.params.id);
  const { reason } = req.body || {};
  if (!reason?.trim()) return res.status(400).json({ error: 'A formal reason is required to reopen a closed visit.' });

  const visit = await queryOne<{ id: number; patient_id: number }>('SELECT id, patient_id FROM visits WHERE id = ?', [visitId]);
  if (!visit) return res.status(404).json({ error: 'Visit not found' });

  await execute("UPDATE visits SET status = 'in_consultation', workflow_stage = 'in_consultation', reopen_reason = ? WHERE id = ?", [reason.trim(), visitId]);
  await writeAuditLog({
    user: req.user,
    action: 'visit.reopen',
    entityType: 'visit',
    entityId: visitId,
    patientId: visit.patient_id,
    reason: reason.trim(),
    req,
  });
  broadcastClinicEvent('visit:updated', { visitId });
  res.json({ ok: true });
});

router.post(
  '/visits/:id/orders/lab',
  requireAuth,
  authorize('order.lab.create', {
    checkDoctorAssignment: true,
    visitIdParam: 'id',
    audit: { action: 'lab.order.create', entityType: 'lab_order', dedupeIfAudited: true },
  }),
  async (req: AuthRequest, res: Response) => {
  const visitId = Number(req.params.id);
  const { test_id, urgency = 'routine' } = req.body || {};
  if (!test_id) return res.status(400).json({ error: 'test_id is required' });
  const cleanUrgency = ['routine', 'urgent', 'STAT'].includes(String(urgency)) ? String(urgency) : 'routine';

  const result = await withTransaction(async () => {
    const visit = await queryOne<{ id: number; patient_id: number; doctor_id: number | null; status: string }>(
      'SELECT id, patient_id, doctor_id, status FROM visits WHERE id = ?',
      [visitId]
    );
    if (!visit) return { ok: false as const, error: 'Visit not found', httpStatus: 404 };
    if (isDoctorOnly(req.user!) && Number(visit.doctor_id) !== req.user!.id) {
      const access = await assertPatientAccess(req.user!, visit.patient_id);
      if (!access.breakGlassActive) {
        return { ok: false as const, error: 'You may only order lab tests for your own assigned patients.', httpStatus: 403 };
      }
    }
    if (visit.status === 'closed') return { ok: false as const, error: 'Cannot order tests on a closed visit.', httpStatus: 409 };

    const test = await queryOne<{ id: number; code: string; name: string; price: number }>('SELECT * FROM lab_tests WHERE id = ?', [test_id]);
    if (!test) return { ok: false as const, error: 'Lab test not found', httpStatus: 404 };

    const patient = await queryOne<{ patient_type: string; payer_name: string | null }>(
      'SELECT patient_type, payer_name FROM patients WHERE id = ?',
      [visit.patient_id]
    );

    const invNum = await nextSequence('INV');
    const invStatus = patient?.patient_type === 'insurance' || patient?.patient_type === 'credit'
      ? 'credit_billed'
      : patient?.patient_type === 'exempt'
        ? 'paid'
        : 'unpaid';
    const total = patient?.patient_type === 'exempt' ? 0 : Number(test.price);
    const invRes = await execute(
      `INSERT INTO invoices (invoice_number, patient_id, visit_id, payer_type, payer_name, subtotal, discount_amount, total_amount, paid_amount, status, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      [invNum, visit.patient_id, visitId, patient?.patient_type || 'self-pay', patient?.payer_name || null, total, total, invStatus === 'paid' ? total : 0, invStatus, `Laboratory: ${test.name}`, req.user!.id]
    );
    await execute(
      'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, 1, ?, ?)',
      [invRes.insertId, test.code, test.name, 'lab', total, total]
    );
    await postInvoiceAccrualJE({
      invoiceId: invRes.insertId,
      invoiceNumber: invNum,
      payerType: patient?.patient_type || 'self-pay',
      totalAmount: total,
      postedBy: req.user!.id,
      description: `Lab order accrual ${invNum} (${test.name})`,
    });

    const orderRes = await execute(
      'INSERT INTO lab_orders (visit_id, patient_id, test_id, invoice_id, ordered_by, urgency, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [visitId, visit.patient_id, test.id, invRes.insertId, req.user!.id, cleanUrgency, 'ordered']
    );

    await execute("UPDATE visits SET status = 'awaiting_results', workflow_stage = 'awaiting_diagnostics' WHERE id = ?", [visitId]);

    if (invStatus === 'unpaid') {
      await createNotification({
        targetRole: 'CSH',
        title: 'Diagnostic Payment Due (Lab)',
        message: `${test.name} [${cleanUrgency}] ordered (${invNum}) — collect payment to unlock Lab.`,
        severity: cleanUrgency === 'STAT' ? 'warning' : 'info',
        entityType: 'invoice',
        entityId: invRes.insertId,
      });
    } else {
      await createNotification({
        targetRole: 'LAB',
        title: cleanUrgency === 'STAT' ? 'STAT Lab Order' : 'New Cleared Lab Order',
        message: `${test.name} [${cleanUrgency}] ordered (${invNum}) — ready for sample collection.`,
        severity: cleanUrgency === 'STAT' ? 'critical' : 'info',
        entityType: 'lab_order',
        entityId: orderRes.insertId,
      });
    }

    await writeAuditLog({
      user: req.user,
      action: 'order.lab.create',
      entityType: 'lab_order',
      entityId: orderRes.insertId,
      patientId: visit.patient_id,
      after: { test_code: test.code, urgency: cleanUrgency, invoice_number: invNum },
      req,
    });

    return { ok: true as const, id: orderRes.insertId, urgency: cleanUrgency, invoiceNumber: invNum, invoiceStatus: invStatus };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('lab:updated', { visitId, orderId: result.id });
  broadcastClinicEvent('visit:updated', { visitId });
  res.status(201).json(result);
});

router.post(
  '/visits/:id/orders/imaging',
  requireAuth,
  authorize('order.imaging.create', {
    checkDoctorAssignment: true,
    visitIdParam: 'id',
    audit: { action: 'imaging.order.create', entityType: 'imaging_order', dedupeIfAudited: true },
  }),
  async (req: AuthRequest, res: Response) => {
  const visitId = Number(req.params.id);
  const { catalog_id, clinical_question, urgency = 'routine' } = req.body || {};
  if (!catalog_id) return res.status(400).json({ error: 'catalog_id is required' });
  const cleanUrgency = ['routine', 'urgent', 'STAT'].includes(String(urgency)) ? String(urgency) : 'routine';

  const result = await withTransaction(async () => {
    const visit = await queryOne<{ id: number; patient_id: number; doctor_id: number | null; status: string }>(
      'SELECT id, patient_id, doctor_id, status FROM visits WHERE id = ?',
      [visitId]
    );
    if (!visit) return { ok: false as const, error: 'Visit not found', httpStatus: 404 };
    if (isDoctorOnly(req.user!) && Number(visit.doctor_id) !== req.user!.id) {
      const access = await assertPatientAccess(req.user!, visit.patient_id);
      if (!access.breakGlassActive) {
        return { ok: false as const, error: 'You may only order imaging for your own assigned patients.', httpStatus: 403 };
      }
    }
    if (visit.status === 'closed') return { ok: false as const, error: 'Cannot order imaging on a closed visit.', httpStatus: 409 };

    const exam = await queryOne<{ id: number; code: string; name: string; price: number }>('SELECT * FROM imaging_catalog WHERE id = ?', [catalog_id]);
    if (!exam) return { ok: false as const, error: 'Imaging exam not found', httpStatus: 404 };

    const patient = await queryOne<{ patient_type: string; payer_name: string | null }>(
      'SELECT patient_type, payer_name FROM patients WHERE id = ?',
      [visit.patient_id]
    );

    const invNum = await nextSequence('INV');
    const invStatus = patient?.patient_type === 'insurance' || patient?.patient_type === 'credit'
      ? 'credit_billed'
      : patient?.patient_type === 'exempt'
        ? 'paid'
        : 'unpaid';
    const total = patient?.patient_type === 'exempt' ? 0 : Number(exam.price);
    const invRes = await execute(
      `INSERT INTO invoices (invoice_number, patient_id, visit_id, payer_type, payer_name, subtotal, discount_amount, total_amount, paid_amount, status, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      [invNum, visit.patient_id, visitId, patient?.patient_type || 'self-pay', patient?.payer_name || null, total, total, invStatus === 'paid' ? total : 0, invStatus, `Imaging: ${exam.name}`, req.user!.id]
    );
    await execute(
      'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, 1, ?, ?)',
      [invRes.insertId, exam.code, exam.name, 'imaging', total, total]
    );
    await postInvoiceAccrualJE({
      invoiceId: invRes.insertId,
      invoiceNumber: invNum,
      payerType: patient?.patient_type || 'self-pay',
      totalAmount: total,
      postedBy: req.user!.id,
      description: `Imaging order accrual ${invNum} (${exam.name})`,
    });

    const ordRes = await execute(
      'INSERT INTO imaging_orders (visit_id, patient_id, catalog_id, invoice_id, ordered_by, urgency, clinical_question, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [visitId, visit.patient_id, exam.id, invRes.insertId, req.user!.id, cleanUrgency, clinical_question || null, 'ordered']
    );

    await execute("UPDATE visits SET status = 'awaiting_results', workflow_stage = 'awaiting_diagnostics' WHERE id = ?", [visitId]);

    await createNotification({
      targetRole: invStatus === 'unpaid' ? 'CSH' : 'IMG',
      title: invStatus === 'unpaid' ? 'Diagnostic Payment Due (Imaging)' : cleanUrgency === 'STAT' ? 'STAT Imaging Order' : 'New Imaging Order',
      message: `${exam.name} [${cleanUrgency}] ordered (${invNum}).`,
      severity: cleanUrgency === 'STAT' ? 'warning' : 'info',
      entityType: 'imaging_order',
      entityId: ordRes.insertId,
    });

    await writeAuditLog({
      user: req.user,
      action: 'imaging.order.create',
      entityType: 'imaging_order',
      entityId: ordRes.insertId,
      patientId: visit.patient_id,
      after: { exam_code: exam.code, urgency: cleanUrgency, invoice_number: invNum },
      req,
    });

    return { ok: true as const, id: ordRes.insertId, urgency: cleanUrgency, invoiceNumber: invNum, invoiceStatus: invStatus };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('imaging:updated', { visitId, orderId: result.id });
  broadcastClinicEvent('visit:updated', { visitId });
  res.status(201).json(result);
});

router.post(
  '/visits/:id/orders/prescription',
  requireAuth,
  authorize('prescription.create', {
    checkDoctorAssignment: true,
    visitIdParam: 'id',
    audit: { action: 'prescription.create', entityType: 'prescription', dedupeIfAudited: true },
  }),
  async (req: AuthRequest, res: Response) => {
    const out = await createStructuredPrescription({
      req,
      visitId: Number(req.params.id),
      prescriptionType: req.body?.prescription_type || 'OUTPATIENT',
      body: req.body || {},
    });
    res.status(out.statusCode).json(out.payload);
  }
);

router.post(
  '/prescriptions',
  requireAuth,
  authorize('prescription.create', {
    checkDoctorAssignment: true,
    audit: { action: 'prescription.create', entityType: 'prescription', dedupeIfAudited: true },
  }),
  async (req: AuthRequest, res: Response) => {
    const out = await createStructuredPrescription({
      req,
      visitId: req.body?.visit_id ? Number(req.body.visit_id) : null,
      admissionId: req.body?.admission_id ? Number(req.body.admission_id) : null,
      prescriptionType: req.body?.prescription_type,
      body: req.body || {},
    });
    res.status(out.statusCode).json(out.payload);
  }
);

router.put(
  '/prescriptions/:id',
  requireAuth,
  authorize('prescription.create'),
  async (req: AuthRequest, res: Response) => {
    const rxId = Number(req.params.id);
    const rx = await queryOne<{ id: number; patient_id: number; doctor_id: number; status: string }>(
      'SELECT id, patient_id, doctor_id, status FROM prescriptions WHERE id = ?',
      [rxId]
    );
    if (!rx) return res.status(404).json({ error: 'Prescription not found.' });
    if (isDoctorOnly(req.user!) && Number(rx.doctor_id) !== req.user!.id) {
      return res.status(403).json({ error: 'Access denied: only the prescribing doctor may edit this prescription.' });
    }
    if (rx.status !== 'awaiting_stock_check') {
      return res.status(409).json({
        error: `Unfulfilled prescriptions can only be edited while 'awaiting_stock_check' (current: ${rx.status}). Cancel or Discontinue instead.`,
      });
    }
    const existingSales = await queryOne<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM pharmacy_sales WHERE prescription_id = ? AND payment_status != 'cancelled'",
      [rxId]
    );
    if (Number(existingSales?.cnt || 0) > 0) {
      return res.status(409).json({ error: 'Prescription already has an active Pharmacy sale/invoice and cannot be edited directly.' });
    }

    const { items: rawItems, notes, overrideAllergyReason, allergy_override_reason } = req.body || {};
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return res.status(400).json({ error: 'At least one medication item is required.' });
    }
    for (const it of rawItems) {
      if (!it.medicine_id || !String(it.dosage || '').trim() || !String(it.frequency || '').trim() || Number(it.quantity) <= 0) {
        return res.status(400).json({ error: 'Every item requires medicine, dosage, frequency, and positive quantity.' });
      }
    }

    const medIds = [...new Set(rawItems.map((it) => Number(it.medicine_id)))];
    const ph = medIds.map(() => '?').join(',');
    const medRows = await query<{ id: number; generic_name: string; unit_price: number; active: number }>(
      `SELECT id, generic_name, unit_price, active FROM medicines WHERE id IN (${ph})`,
      medIds
    );
    const medMap = new Map(medRows.map((m) => [Number(m.id), m]));
    for (const mid of medIds) {
      const m = medMap.get(mid);
      if (!m || Number(m.active) === 0) return res.status(404).json({ error: `Active medicine #${mid} not found.` });
    }

    const patient = await queryOne<{ patient_type: string; allergies: string | null }>(
      'SELECT patient_type, allergies FROM patients WHERE id = ?',
      [rx.patient_id]
    );
    const allergyConflicts = rawItems
      .map((it) => medMap.get(Number(it.medicine_id))!.generic_name)
      .filter((name) => findAllergyConflicts(patient?.allergies, name));
    const cleanOverride = String(overrideAllergyReason || allergy_override_reason || '').trim();
    if (allergyConflicts.length > 0 && cleanOverride.length < 5) {
      return res.status(409).json({
        error: `Allergy Warning (${patient?.allergies}): Provide clinical override reason (min 5 chars).`,
        allergyConflicts,
      });
    }

    await withTransaction(async () => {
      await execute(
        'UPDATE prescriptions SET notes = ?, allergy_override_reason = ?, updated_at = ? WHERE id = ?',
        [notes || null, allergyConflicts.length > 0 ? cleanOverride : null, nowSql(), rxId]
      );
      await execute('DELETE FROM prescription_items WHERE prescription_id = ?', [rxId]);
      for (const it of rawItems) {
        const med = medMap.get(Number(it.medicine_id))!;
        const qty = Math.max(1, Math.floor(Number(it.quantity)));
        const unitPrice = patient?.patient_type === 'exempt' ? 0 : Number(med.unit_price || 0);
        const brandMaster = await queryOne<{ master_id: number }>(
          'SELECT master_id FROM inventory_brand_skus WHERE medicine_id = ? LIMIT 1',
          [med.id]
        );
        await execute(
          `INSERT INTO prescription_items (
            prescription_id, medicine_id, master_id, dosage, frequency, duration_days, quantity, selected_qty,
            external_qty, unit_price, route, instructions, start_at, prn_condition, stop_review_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
          [
            rxId,
            med.id,
            brandMaster?.master_id ?? null,
            String(it.dosage).trim(),
            String(it.frequency).trim(),
            Math.max(1, Math.floor(Number(it.duration_days || 5))),
            qty,
            qty,
            unitPrice,
            String(it.route || 'Oral').trim(),
            it.instructions ? String(it.instructions).trim() : null,
            it.start_at ? String(it.start_at).trim() : null,
            it.prn_condition ? String(it.prn_condition).trim() : null,
            it.stop_review_at ? String(it.stop_review_at).trim() : null,
          ]
        );
      }
      await writeAuditLog({
        user: req.user,
        action: 'prescription.update',
        entityType: 'prescription',
        entityId: rxId,
        patientId: rx.patient_id,
        after: { itemCount: rawItems.length },
        req,
      });
    });

    broadcastClinicEvent('pharmacy:updated', { prescriptionId: rxId });
    res.json({ ok: true });
  }
);

router.post(
  '/prescriptions/:id/cancel',
  requireAuth,
  authorize(['prescription.create', 'pharmacy.dispense']),
  async (req: AuthRequest, res: Response) => {
    const rxId = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 5) {
      return res.status(400).json({ error: 'A cancellation reason (min 5 characters) is required.' });
    }

    const result = await withTransaction(async () => {
      const rx = await queryOne<{ id: number; patient_id: number; doctor_id: number; visit_id: number | null; status: string }>(
        'SELECT id, patient_id, doctor_id, visit_id, status FROM prescriptions WHERE id = ?',
        [rxId]
      );
      if (!rx) return { ok: false as const, error: 'Prescription not found.', httpStatus: 404 };
      if (isDoctorOnly(req.user!) && Number(rx.doctor_id) !== req.user!.id) {
        return { ok: false as const, error: 'Access denied: cannot cancel another clinician prescription.', httpStatus: 403 };
      }
      if (['cancelled', 'discontinued', 'dispensed'].includes(rx.status)) {
        return { ok: false as const, error: `Prescription is already '${rx.status}'.`, httpStatus: 409 };
      }

      const dispCheck = await queryOne<{ tot: number }>('SELECT COALESCE(SUM(dispensed_qty), 0) AS tot FROM prescription_items WHERE prescription_id = ?', [rxId]);
      if (Number(dispCheck?.tot || 0) > 0) {
        return {
          ok: false as const,
          error: 'Items have already been partially dispensed. Use Discontinue to stop remaining therapy instead of cancelling.',
          httpStatus: 409,
        };
      }

      const paidSale = await queryOne<{ id: number }>(
        "SELECT id FROM pharmacy_sales WHERE prescription_id = ? AND payment_status = 'paid' LIMIT 1",
        [rxId]
      );
      if (paidSale) {
        return {
          ok: false as const,
          error: 'Prescription already has a paid Pharmacy invoice. Use Discontinue or Pharmacy Return instead.',
          httpStatus: 409,
        };
      }

      const pendingSales = await query<{ id: number; invoice_id: number | null }>(
        "SELECT id, invoice_id FROM pharmacy_sales WHERE prescription_id = ? AND payment_status != 'cancelled'",
        [rxId]
      );
      for (const ps of pendingSales) {
        await execute("UPDATE pharmacy_sales SET payment_status = 'cancelled', dispense_status = 'cancelled' WHERE id = ?", [ps.id]);
        if (ps.invoice_id) {
          await execute("UPDATE invoices SET status = 'voided' WHERE id = ? AND paid_amount <= 0", [ps.invoice_id]);
        }
      }
      await execute("UPDATE prescription_items SET pending_billed_qty = 0, item_status = 'cancelled' WHERE prescription_id = ?", [rxId]);
      await execute(
        "UPDATE prescriptions SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, updated_at = ? WHERE id = ?",
        [nowSql(), req.user!.id, reason, nowSql(), rxId]
      );

      // Stop linked MAR orders if any
      const linkedOrders = await query<{ id: number }>('SELECT id FROM medication_orders WHERE prescription_id = ? AND status = \'active\'', [rxId]);
      for (const lo of linkedOrders) {
        await execute(
          "UPDATE medication_orders SET status = 'stopped', stop_at = ?, discontinue_reason = ?, discontinued_by = ?, discontinued_at = ? WHERE id = ?",
          [nowSql(), reason, req.user!.id, nowSql(), lo.id]
        );
        await execute(
          "UPDATE medication_administrations SET status = 'withheld', reason_not_given = ? WHERE medication_order_id = ? AND status = 'due'",
          [`Rx Cancelled: ${reason}`, lo.id]
        );
      }

      await writeAuditLog({
        user: req.user,
        action: 'prescription.cancel',
        entityType: 'prescription',
        entityId: rxId,
        patientId: rx.patient_id,
        reason,
        after: { status: 'cancelled' },
        req,
      });

      return { ok: true as const, visitId: rx.visit_id };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('pharmacy:updated', { prescriptionId: rxId, visitId: result.visitId });
    res.json({ ok: true, status: 'cancelled' });
  }
);

router.post(
  '/prescriptions/:id/discontinue',
  requireAuth,
  authorize('prescription.create'),
  async (req: AuthRequest, res: Response) => {
    const rxId = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 5) {
      return res.status(400).json({ error: 'A clinical discontinuation reason (min 5 characters) is required.' });
    }

    const result = await withTransaction(async () => {
      const rx = await queryOne<{ id: number; patient_id: number; doctor_id: number; visit_id: number | null; admission_id: number | null; status: string }>(
        'SELECT id, patient_id, doctor_id, visit_id, admission_id, status FROM prescriptions WHERE id = ?',
        [rxId]
      );
      if (!rx) return { ok: false as const, error: 'Prescription not found.', httpStatus: 404 };
      if (isDoctorOnly(req.user!) && Number(rx.doctor_id) !== req.user!.id) {
        const access = await assertPatientAccess(req.user!, rx.patient_id);
        if (!access.allowed) return { ok: false as const, error: 'Access denied: cannot discontinue another clinician prescription.', httpStatus: 403 };
      }
      if (['cancelled', 'discontinued'].includes(rx.status)) {
        return { ok: false as const, error: `Prescription is already '${rx.status}'.`, httpStatus: 409 };
      }

      const ts = nowSql();
      await execute(
        "UPDATE prescriptions SET status = 'discontinued', discontinued_at = ?, discontinued_by = ?, discontinue_reason = ?, updated_at = ? WHERE id = ?",
        [ts, req.user!.id, reason, ts, rxId]
      );
      await execute(
        "UPDATE prescription_items SET discontinued_at = ?, discontinue_reason = ?, item_status = CASE WHEN dispensed_qty > 0 THEN item_status ELSE 'discontinued' END WHERE prescription_id = ?",
        [ts, reason, rxId]
      );

      // Cancel unpaid pending sales if any
      const unpaidSales = await query<{ id: number; invoice_id: number | null }>(
        "SELECT id, invoice_id FROM pharmacy_sales WHERE prescription_id = ? AND payment_status = 'pending_payment'",
        [rxId]
      );
      for (const ps of unpaidSales) {
        await execute("UPDATE pharmacy_sales SET payment_status = 'cancelled', dispense_status = 'cancelled' WHERE id = ?", [ps.id]);
        if (ps.invoice_id) await execute("UPDATE invoices SET status = 'voided' WHERE id = ? AND paid_amount <= 0", [ps.invoice_id]);
      }
      await execute('UPDATE prescription_items SET pending_billed_qty = 0 WHERE prescription_id = ?', [rxId]);

      // Stop linked IPD MAR orders & void future due doses
      const linkedOrders = await query<{ id: number }>("SELECT id FROM medication_orders WHERE prescription_id = ? AND status = 'active'", [rxId]);
      for (const lo of linkedOrders) {
        await execute(
          "UPDATE medication_orders SET status = 'stopped', stop_at = ?, discontinue_reason = ?, discontinued_by = ?, discontinued_at = ? WHERE id = ?",
          [ts, reason, req.user!.id, ts, lo.id]
        );
        await execute(
          "UPDATE medication_administrations SET status = 'withheld', reason_not_given = ? WHERE medication_order_id = ? AND status = 'due'",
          [`Discontinued: ${reason}`, lo.id]
        );
      }

      await writeAuditLog({
        user: req.user,
        action: 'prescription.discontinue',
        entityType: 'prescription',
        entityId: rxId,
        patientId: rx.patient_id,
        reason,
        after: { status: 'discontinued', admissionId: rx.admission_id },
        req,
      });

      return { ok: true as const, visitId: rx.visit_id, admissionId: rx.admission_id };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('pharmacy:updated', { prescriptionId: rxId, visitId: result.visitId, admissionId: result.admissionId });
    res.json({ ok: true, status: 'discontinued' });
  }
);

router.post(
  '/visits/:id/nursing-procedures',
  requireAuth,
  authorize(['nursing.procedure.perform', 'order.lab.create'], { checkDoctorAssignment: true, visitIdParam: 'id' }),
  async (req: AuthRequest, res: Response) => {
  const visitId = Number(req.params.id);
  const { service_code, quantity = 1, notes, clinical_notes, perform_now = true } = req.body || {};
  if (!service_code) return res.status(400).json({ error: 'service_code (e.g. NUR-INJ or NUR-NEB) is required.' });

  const result = await withTransaction(async () => {
    const visit = await queryOne<{ id: number; patient_id: number; status: string }>('SELECT id, patient_id, status FROM visits WHERE id = ?', [visitId]);
    if (!visit) return { ok: false as const, error: 'Visit not found', httpStatus: 404 };
    if (visit.status === 'closed') return { ok: false as const, error: 'Cannot bill procedures on a closed visit.', httpStatus: 409 };

    const svc = await queryOne<{ id: number; code: string; name: string; unit_price: number }>(
      'SELECT id, code, name, unit_price FROM services WHERE code = ? AND active = 1',
      [String(service_code).trim()]
    );
    if (!svc) return { ok: false as const, error: 'Nursing procedure service code not found.', httpStatus: 404 };

    const patient = await queryOne<{ patient_type: string; payer_name: string | null }>(
      'SELECT patient_type, payer_name FROM patients WHERE id = ?',
      [visit.patient_id]
    );
    const qty = Math.max(1, Number(quantity || 1));
    const unitPrice = patient?.patient_type === 'exempt' ? 0 : Number(svc.unit_price);
    const total = Number((qty * unitPrice).toFixed(2));
    const invNum = await nextSequence('INV');
    const invStatus =
      patient?.patient_type === 'insurance' || patient?.patient_type === 'credit'
        ? 'credit_billed'
        : patient?.patient_type === 'exempt'
          ? 'paid'
          : 'unpaid';

    const invRes = await execute(
      `INSERT INTO invoices (invoice_number, patient_id, visit_id, payer_type, payer_name, subtotal, discount_amount, total_amount, paid_amount, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      [invNum, visit.patient_id, visitId, patient?.patient_type || 'self-pay', patient?.payer_name || null, total, total, invStatus === 'paid' ? total : 0, invStatus, req.user!.id]
    );
    await execute(
      'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [invRes.insertId, svc.code, svc.name, 'nursing', qty, unitPrice, total]
    );
    await postInvoiceAccrualJE({
      invoiceId: invRes.insertId,
      invoiceNumber: invNum,
      payerType: patient?.patient_type || 'self-pay',
      totalAmount: total,
      postedBy: req.user!.id,
      description: `Nursing procedure accrual ${invNum} (${svc.name})`,
    });

    const procStatus = perform_now ? 'completed' : 'ordered';
    const rawNote = String(notes || clinical_notes || '').trim();
    const combinedNote = qty > 1 ? `Qty ${qty}${rawNote ? ` · ${rawNote}` : ''}` : rawNote || null;
    const procRes = await execute(
      `INSERT INTO nursing_procedures (visit_id, patient_id, service_id, service_code, service_name, invoice_id, ordered_by, performed_by, notes, status, performed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        visitId,
        visit.patient_id,
        svc.id,
        svc.code,
        svc.name,
        invRes.insertId,
        req.user!.id,
        perform_now ? req.user!.id : null,
        combinedNote,
        procStatus,
        perform_now ? nowSql() : null,
      ]
    );

    await writeAuditLog({
      user: req.user,
      action: 'nursing.procedure.perform',
      entityType: 'nursing_procedure',
      entityId: procRes.insertId,
      patientId: visit.patient_id,
      after: { service_code: svc.code, quantity: qty, total, invoiceNumber: invNum, status: procStatus },
      req,
    });

    return { ok: true as const, id: procRes.insertId, invoiceNumber: invNum };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.status(201).json(result);
});

router.patch('/nursing-procedures/:id/complete', requireAuth, requirePermission('nursing.procedure.perform'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const existing = await queryOne<{ id: number; visit_id: number; patient_id: number; invoice_id: number | null; status: string }>(
    'SELECT id, visit_id, patient_id, invoice_id, status FROM nursing_procedures WHERE id = ?',
    [id]
  );
  if (!existing) return res.status(404).json({ error: 'Nursing procedure not found' });
  if (existing.status === 'completed' || existing.status === 'cancelled') {
    return res.status(409).json({ error: `Nursing procedure is already ${existing.status}.` });
  }
  const visit = await queryOne<{ status: string; triage_priority: string }>(
    'SELECT status, triage_priority FROM visits WHERE id = ?',
    [existing.visit_id]
  );
  if (visit?.status === 'closed') {
    return res.status(409).json({ error: 'Cannot complete nursing procedures on a closed visit.' });
  }
  if (existing.invoice_id) {
    const inv = await queryOne<{ status: string; payer_type: string }>('SELECT status, payer_type FROM invoices WHERE id = ?', [
      existing.invoice_id,
    ]);
    if (inv && inv.payer_type === 'self-pay' && inv.status !== 'paid') {
      const bypassCheck = canBypassPaymentGate(
        req.user!,
        visit?.triage_priority === 'emergency',
        req.body?.bypass_payment_gate,
        req.body?.bypass_reason
      );
      if (bypassCheck.allowed) {
        await recordPaymentGateBypass({
          visitId: existing.visit_id,
          patientId: existing.patient_id,
          entityType: 'nursing_procedure',
          entityId: id,
          user: req.user!,
          reason: bypassCheck.reasonText,
          req,
        });
      } else {
        return res.status(402).json({
          error: 'Payment Gate: Self-pay nursing procedure invoice must be paid at Cashier before completion.',
        });
      }
    }
  }
  const { notes, clinical_notes } = req.body || {};
  const finalNote = (notes || clinical_notes || '').trim() || null;
  await execute(
    "UPDATE nursing_procedures SET status = 'completed', performed_by = ?, notes = COALESCE(?, notes), performed_at = ? WHERE id = ?",
    [req.user!.id, finalNote, nowSql(), id]
  );
  await writeAuditLog({
    user: req.user,
    action: 'nursing.procedure.complete',
    entityType: 'nursing_procedure',
    entityId: id,
    patientId: existing.patient_id,
    req,
  });
  res.json({ ok: true });
});

router.post('/orders/:type/:id/cancel', requireAuth, requirePermission('order.lab.create', 'order.imaging.create', 'nursing.procedure.perform', 'billing.approval.decide'), async (req: AuthRequest, res: Response) => {
  const orderType = String(req.params.type);
  const id = Number(req.params.id);
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 5) {
    return res.status(400).json({ error: 'Cancellation reason (min 5 characters) is required.' });
  }

  const tableMap: Record<string, { table: string; allowedStatuses: string[] }> = {
    lab: { table: 'lab_orders', allowedStatuses: ['ordered'] },
    imaging: { table: 'imaging_orders', allowedStatuses: ['ordered', 'scheduled'] },
    nursing: { table: 'nursing_procedures', allowedStatuses: ['ordered'] },
  };
  const cfg = tableMap[orderType];
  if (!cfg) return res.status(400).json({ error: 'Invalid order type (expected lab, imaging, or nursing).' });
  // Only the ordering discipline (or a billing approver) may cancel an order, since cancelling voids its invoice.
  const cancelPermsByType: Record<string, string[]> = {
    lab: ['order.lab.create', 'billing.approval.decide'],
    imaging: ['order.imaging.create', 'billing.approval.decide'],
    nursing: ['nursing.procedure.perform', 'billing.approval.decide'],
  };
  if (!hasPermission(req.user!, ...cancelPermsByType[orderType])) {
    return res.status(403).json({ error: `Cancelling a ${orderType} order requires one of [${cancelPermsByType[orderType].join(', ')}].` });
  }

  const result = await withTransaction(async () => {
    const row = await queryOne<{ id: number; visit_id: number; patient_id: number; invoice_id: number | null; status: string }>(
      `SELECT id, visit_id, patient_id, invoice_id, status FROM ${cfg.table} WHERE id = ?`,
      [id]
    );
    if (!row) return { ok: false as const, error: 'Order not found', httpStatus: 404 };
    const visit = await queryOne<{ status: string; doctor_id: number | null }>(
      'SELECT status, doctor_id FROM visits WHERE id = ?',
      [row.visit_id]
    );
    if (visit?.status === 'closed') {
      return { ok: false as const, error: 'Cannot cancel orders on a closed visit.', httpStatus: 409 };
    }
    if (isDoctorOnly(req.user!)) {
      const activeAssign = await queryOne<{ id: number }>(
        "SELECT id FROM doctor_assignments WHERE visit_id = ? AND doctor_id = ? AND status = 'active' LIMIT 1",
        [row.visit_id, req.user!.id]
      ).catch(() => null);
      if (Number(visit?.doctor_id) !== req.user!.id && !activeAssign) {
        const access = await assertPatientAccess(req.user!, row.patient_id);
        if (!access.allowed) {
          return { ok: false as const, error: 'Access denied: order belongs to another clinician.', httpStatus: 403 };
        }
      }
    }
    if (!cfg.allowedStatuses.includes(row.status)) {
      return { ok: false as const, error: `Order cannot be cancelled once in '${row.status}' state.`, httpStatus: 409 };
    }
    if (row.invoice_id) {
      const inv = await queryOne<{ id: number; invoice_number: string; status: string; paid_amount: number; total_amount: number; payer_type: string }>(
        'SELECT * FROM invoices WHERE id = ?',
        [row.invoice_id]
      );
      if (inv && Number(inv.paid_amount) > 0) {
        return { ok: false as const, error: 'Invoice already has payments. Submit a Refund/Void approval request at Cashier instead.', httpStatus: 409 };
      }
      if (inv && inv.status !== 'voided') {
        await execute("UPDATE invoices SET status = 'voided', notes = ? WHERE id = ?", [`Order cancelled: ${reason}`, inv.id]);
        if (await hasInvoiceAccrualJE(inv.id)) {
          const arAcct = inv.payer_type === 'insurance' || inv.payer_type === 'credit' ? '1100' : '1150';
          const revLines = await buildPerLineRevenueLines(inv.id, Number(inv.total_amount), 'debit', `Order cancel void ${inv.invoice_number}`);
          await postJournalEntry({
            sourceType: 'order_cancel_void',
            sourceId: inv.id,
            description: `Void invoice ${inv.invoice_number} on order cancellation (${reason})`,
            postedBy: req.user!.id,
            lines: [...revLines, { accountCode: arAcct, credit: Number(inv.total_amount), memo: `Reverse AR ${inv.invoice_number}` }],
          });
        }
      }
    }
    await execute(`UPDATE ${cfg.table} SET status = 'cancelled' WHERE id = ?`, [id]);
    await writeAuditLog({
      user: req.user,
      action: `order.${orderType}.cancel`,
      entityType: cfg.table,
      entityId: id,
      patientId: row.patient_id,
      reason,
      before: { status: row.status },
      after: { status: 'cancelled' },
      req,
    });
    return { ok: true as const, visitId: row.visit_id };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('visit:updated', { visitId: result.visitId });
  res.json({ ok: true });
});

export default router;
