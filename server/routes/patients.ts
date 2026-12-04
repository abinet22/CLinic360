import { type Response } from 'express';
import { execute, nextSequence, nowSql, query, queryOne, withTransaction } from '../db.ts';
import {
  type AuthRequest,
  type AuthUser,
  assertPatientAccess,
  authorize,
  formatUtcSqlDatetime,
  hasPermission,
  isDoctorOnly,
  requireAuth,
  requirePermission,
  writeAuditLog,
} from '../auth.ts';
import { broadcastClinicEvent } from '../realtime.ts';
import { createAsyncRouter, postInvoiceAccrualJE, createNotification } from './shared.ts';

const router = createAsyncRouter();

function maskPatientRecord(p: Record<string, unknown>, user: AuthUser): Record<string, unknown> {
  const canSeeClinical = hasPermission(user, 'patient.clinical.read');
  const canSeeGovId =
    hasPermission(user, 'admin.user.manage') ||
    hasPermission(user, 'patient.update') ||
    hasPermission(user, 'audit.read');
  const canSeeInsurance =
    canSeeClinical || hasPermission(user, 'billing.invoice.read') || hasPermission(user, 'patient.update');
  return {
    ...p,
    blood_group: canSeeClinical ? p.blood_group : 'Restricted',
    allergies: canSeeClinical ? p.allergies : 'Restricted (Clinical Role Required)',
    national_id: canSeeGovId ? p.national_id : p.national_id ? '****' : null,
    insurance_number: canSeeInsurance ? p.insurance_number : p.insurance_number ? '****' : null,
  };
}

function normalizePatientType(raw: unknown): { ok: true; value: 'self-pay' | 'insurance' | 'credit' | 'exempt' } | { ok: false; error: string } {
  const cleaned = String(raw ?? 'self-pay').trim().toLowerCase().replace(/_/g, '-');
  if (cleaned === 'self-pay' || cleaned === 'insurance' || cleaned === 'credit' || cleaned === 'exempt') {
    return { ok: true, value: cleaned };
  }
  return {
    ok: false,
    error: "Invalid patient_type. Allowed values: 'self-pay', 'insurance', 'credit', 'exempt'.",
  };
}

function escapeSqlLike(input: string): string {
  return input.replace(/[!%_]/g, '!$&');
}

// ---------------------------------------------------------------------------
// GLOBAL HEADER SEARCH (RBAC & DOCTOR-ASSIGNMENT SCOPED)
// ---------------------------------------------------------------------------
router.get('/search', requireAuth, async (req: AuthRequest, res: Response) => {
  const canReadPatients = hasPermission(req.user!, 'patient.read');
  const canReadAppointments = hasPermission(req.user!, 'appointment.read');
  const canReadInvoices = hasPermission(req.user!, 'billing.invoice.read');

  if (!canReadPatients && !canReadAppointments && !canReadInvoices) {
    return res.status(403).json({ error: 'Insufficient permissions to search clinic records.' });
  }

  const rawQuery = String(req.query.q ?? '').trim().slice(0, 80);
  const textQuery = rawQuery.startsWith('#') ? rawQuery.slice(1).trim() : rawQuery;
  const exactNumericId = /^\d{1,10}$/.test(textQuery) ? Number(textQuery) : null;
  const limitPerType = Math.min(10, Math.max(1, Number(req.query.limit || 6)));

  const permissions = {
    patients: canReadPatients,
    appointments: canReadAppointments,
    invoices: canReadInvoices,
  };

  if (!textQuery || (textQuery.length < 2 && exactNumericId === null)) {
    return res.json({
      query: rawQuery,
      permissions,
      patients: [],
      appointments: [],
      invoices: [],
    });
  }

  const tokens = textQuery.split(/\s+/).filter(Boolean).slice(0, 4);
  const doctorScoped = isDoctorOnly(req.user!);
  const nowStr = formatUtcSqlDatetime();

  const patientPromise = canReadPatients
    ? (async () => {
        let whereSql = " WHERE p.status = 'active'";
        const params: unknown[] = [];

        if (doctorScoped) {
          whereSql += ` AND (
            EXISTS (SELECT 1 FROM visits v WHERE v.patient_id = p.id AND v.doctor_id = ?)
            OR EXISTS (SELECT 1 FROM doctor_assignments da WHERE da.patient_id = p.id AND da.doctor_id = ? AND da.status = 'active')
            OR EXISTS (SELECT 1 FROM appointments a WHERE a.patient_id = p.id AND a.doctor_id = ? AND a.status != 'cancelled')
            OR EXISTS (SELECT 1 FROM admissions adm WHERE adm.patient_id = p.id AND (adm.admitting_doctor_id = ? OR adm.attending_doctor_id = ?) AND adm.status != 'discharged')
            OR EXISTS (SELECT 1 FROM break_glass_logs bg WHERE bg.patient_id = p.id AND bg.user_id = ? AND bg.expires_at > ?)
          )`;
          params.push(req.user!.id, req.user!.id, req.user!.id, req.user!.id, req.user!.id, req.user!.id, nowStr);
        }

        for (const tok of tokens) {
          const like = `%${escapeSqlLike(tok)}%`;
          const cleanPhone = tok.replace(/[\s\-+()]/g, '');
          const likePhone = `%${escapeSqlLike(cleanPhone || tok)}%`;
          const tokId = /^\d{1,10}$/.test(tok) ? Number(tok) : null;
          if (tokId !== null) {
            whereSql +=
              " AND (p.id = ? OR LOWER(p.mrn) LIKE LOWER(?) ESCAPE '!' OR LOWER(p.first_name) LIKE LOWER(?) ESCAPE '!' OR LOWER(p.last_name) LIKE LOWER(?) ESCAPE '!' OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(p.phone, ''), '-', ''), ' ', ''), '+', ''), '(', ''), ')', '') LIKE ? ESCAPE '!')";
            params.push(tokId, like, like, like, likePhone);
          } else {
            whereSql +=
              " AND (LOWER(p.mrn) LIKE LOWER(?) ESCAPE '!' OR LOWER(p.first_name) LIKE LOWER(?) ESCAPE '!' OR LOWER(p.last_name) LIKE LOWER(?) ESCAPE '!' OR COALESCE(p.phone, '') LIKE ? ESCAPE '!' OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(p.phone, ''), '-', ''), ' ', ''), '+', ''), '(', ''), ')', '') LIKE ? ESCAPE '!')";
            params.push(like, like, like, like, likePhone);
          }
        }

        const orderSql =
          exactNumericId !== null ? ' ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END, p.id DESC' : ' ORDER BY p.id DESC';
        if (exactNumericId !== null) params.push(exactNumericId);
        params.push(limitPerType);

        const rows = await query<{
          id: number;
          mrn: string;
          first_name: string;
          last_name: string;
          phone: string;
          sex: string;
          patient_type: string;
          status: string;
        }>(
          `SELECT p.id, p.mrn, p.first_name, p.last_name, p.phone, p.sex, p.patient_type, p.status
           FROM patients p${whereSql}${orderSql} LIMIT ?`,
          params
        );
        return rows.map((r) => ({
          id: r.id,
          mrn: r.mrn,
          full_name: `${r.first_name} ${r.last_name}`.trim(),
          phone: r.phone,
          sex: r.sex,
          patient_type: r.patient_type,
          status: r.status,
        }));
      })()
    : Promise.resolve([]);

  const appointmentPromise = canReadAppointments
    ? (async () => {
        let whereSql = ' WHERE 1=1';
        const params: unknown[] = [];

        if (doctorScoped) {
          whereSql += ' AND a.doctor_id = ?';
          params.push(req.user!.id);
        }

        for (const tok of tokens) {
          const like = `%${escapeSqlLike(tok)}%`;
          const cleanPhone = tok.replace(/[\s\-+()]/g, '');
          const likePhone = `%${escapeSqlLike(cleanPhone || tok)}%`;
          const tokId = /^\d{1,10}$/.test(tok) ? Number(tok) : null;
          if (tokId !== null) {
            whereSql +=
              " AND (a.id = ? OR p.id = ? OR LOWER(p.mrn) LIKE LOWER(?) ESCAPE '!' OR LOWER(p.first_name) LIKE LOWER(?) ESCAPE '!' OR LOWER(p.last_name) LIKE LOWER(?) ESCAPE '!' OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(p.phone, ''), '-', ''), ' ', ''), '+', ''), '(', ''), ')', '') LIKE ? ESCAPE '!')";
            params.push(tokId, tokId, like, like, like, likePhone);
          } else {
            whereSql +=
              " AND (LOWER(p.mrn) LIKE LOWER(?) ESCAPE '!' OR LOWER(p.first_name) LIKE LOWER(?) ESCAPE '!' OR LOWER(p.last_name) LIKE LOWER(?) ESCAPE '!' OR LOWER(u.full_name) LIKE LOWER(?) ESCAPE '!' OR COALESCE(p.phone, '') LIKE ? ESCAPE '!' OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(p.phone, ''), '-', ''), ' ', ''), '+', ''), '(', ''), ')', '') LIKE ? ESCAPE '!')";
            params.push(like, like, like, like, like, likePhone);
          }
        }

        const orderSql =
          exactNumericId !== null
            ? ' ORDER BY CASE WHEN a.id = ? THEN 0 ELSE 1 END, a.appointment_date DESC, a.start_time DESC'
            : ' ORDER BY a.appointment_date DESC, a.start_time DESC';
        if (exactNumericId !== null) params.push(exactNumericId);
        params.push(limitPerType);

        const rows = await query<{
          id: number;
          patient_id: number;
          mrn: string;
          first_name: string;
          last_name: string;
          phone: string;
          doctor_name: string;
          appointment_date: string;
          start_time: string;
          end_time: string;
          visit_type: string;
          status: string;
        }>(
          `SELECT a.id, a.patient_id, p.mrn, p.first_name, p.last_name, p.phone,
                  u.full_name AS doctor_name, a.appointment_date, a.start_time, a.end_time, a.visit_type, a.status
           FROM appointments a
           INNER JOIN patients p ON p.id = a.patient_id
           INNER JOIN users u ON u.id = a.doctor_id${whereSql}${orderSql} LIMIT ?`,
          params
        );
        return rows.map((r) => ({
          id: r.id,
          patient_id: r.patient_id,
          mrn: r.mrn,
          patient_name: `${r.first_name} ${r.last_name}`.trim(),
          phone: r.phone,
          doctor_name: r.doctor_name,
          appointment_date: r.appointment_date,
          start_time: r.start_time,
          end_time: r.end_time,
          visit_type: r.visit_type,
          status: r.status,
        }));
      })()
    : Promise.resolve([]);

  const invoicePromise = canReadInvoices
    ? (async () => {
        let whereSql = ' WHERE 1=1';
        const params: unknown[] = [];

        if (doctorScoped) {
          whereSql += ` AND (
            i.created_by = ?
            OR (
              i.patient_id IS NOT NULL AND (
                EXISTS (SELECT 1 FROM visits v WHERE v.patient_id = i.patient_id AND v.doctor_id = ?)
                OR EXISTS (SELECT 1 FROM doctor_assignments da WHERE da.patient_id = i.patient_id AND da.doctor_id = ? AND da.status = 'active')
                OR EXISTS (SELECT 1 FROM appointments a WHERE a.patient_id = i.patient_id AND a.doctor_id = ? AND a.status != 'cancelled')
                OR EXISTS (SELECT 1 FROM admissions adm WHERE adm.patient_id = i.patient_id AND (adm.admitting_doctor_id = ? OR adm.attending_doctor_id = ?) AND adm.status != 'discharged')
                OR EXISTS (SELECT 1 FROM break_glass_logs bg WHERE bg.patient_id = i.patient_id AND bg.user_id = ? AND bg.expires_at > ?)
              )
            )
          )`;
          params.push(
            req.user!.id,
            req.user!.id,
            req.user!.id,
            req.user!.id,
            req.user!.id,
            req.user!.id,
            req.user!.id,
            nowStr
          );
        }

        for (const tok of tokens) {
          const like = `%${escapeSqlLike(tok)}%`;
          const cleanPhone = tok.replace(/[\s\-+()]/g, '');
          const likePhone = `%${escapeSqlLike(cleanPhone || tok)}%`;
          const tokId = /^\d{1,10}$/.test(tok) ? Number(tok) : null;
          if (tokId !== null) {
            whereSql +=
              " AND (i.id = ? OR i.patient_id = ? OR LOWER(i.invoice_number) LIKE LOWER(?) ESCAPE '!' OR LOWER(COALESCE(p.mrn, '')) LIKE LOWER(?) ESCAPE '!' OR LOWER(COALESCE(i.customer_name, '')) LIKE LOWER(?) ESCAPE '!' OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(p.phone, i.customer_phone, ''), '-', ''), ' ', ''), '+', ''), '(', ''), ')', '') LIKE ? ESCAPE '!')";
            params.push(tokId, tokId, like, like, like, likePhone);
          } else {
            whereSql +=
              " AND (LOWER(i.invoice_number) LIKE LOWER(?) ESCAPE '!' OR LOWER(COALESCE(p.mrn, '')) LIKE LOWER(?) ESCAPE '!' OR LOWER(COALESCE(p.first_name, '')) LIKE LOWER(?) ESCAPE '!' OR LOWER(COALESCE(p.last_name, '')) LIKE LOWER(?) ESCAPE '!' OR LOWER(COALESCE(i.customer_name, '')) LIKE LOWER(?) ESCAPE '!' OR COALESCE(p.phone, i.customer_phone, '') LIKE ? ESCAPE '!' OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(p.phone, i.customer_phone, ''), '-', ''), ' ', ''), '+', ''), '(', ''), ')', '') LIKE ? ESCAPE '!')";
            params.push(like, like, like, like, like, like, likePhone);
          }
        }

        const orderSql =
          exactNumericId !== null ? ' ORDER BY CASE WHEN i.id = ? THEN 0 ELSE 1 END, i.id DESC' : ' ORDER BY i.id DESC';
        if (exactNumericId !== null) params.push(exactNumericId);
        params.push(limitPerType);

        const rows = await query<{
          id: number;
          invoice_number: string;
          patient_id: number | null;
          mrn: string | null;
          first_name: string | null;
          last_name: string | null;
          customer_name: string | null;
          phone: string | null;
          customer_phone: string | null;
          total_amount: number;
          paid_amount: number;
          status: string;
          payer_type: string;
          created_at: string;
        }>(
          `SELECT i.id, i.invoice_number, i.patient_id, p.mrn, p.first_name, p.last_name,
                  i.customer_name, p.phone, i.customer_phone, i.total_amount, i.paid_amount,
                  i.status, i.payer_type, i.created_at
           FROM invoices i
           LEFT JOIN patients p ON p.id = i.patient_id${whereSql}${orderSql} LIMIT ?`,
          params
        );
        return rows.map((r) => {
          const total = Number(r.total_amount || 0);
          const paid = Number(r.paid_amount || 0);
          return {
            id: r.id,
            invoice_number: r.invoice_number,
            patient_id: r.patient_id,
            mrn: r.mrn || 'WALK-IN',
            patient_name: r.first_name
              ? `${r.first_name} ${r.last_name || ''}`.trim()
              : r.customer_name || 'Walk-In Customer',
            phone: r.phone || r.customer_phone || null,
            total_amount: total,
            paid_amount: paid,
            balance_due: Math.max(0, Number((total - paid).toFixed(2))),
            status: r.status,
            payer_type: r.payer_type,
            created_at: r.created_at,
          };
        });
      })()
    : Promise.resolve([]);

  const [patients, appointments, invoices] = await Promise.all([patientPromise, appointmentPromise, invoicePromise]);

  res.json({
    query: rawQuery,
    permissions,
    isDoctorScoped: doctorScoped,
    patients,
    appointments,
    invoices,
  });
});

// ---------------------------------------------------------------------------
// PATIENTS, DUPLICATE CHECK, MERGE & QUEUE
// ---------------------------------------------------------------------------
router.get('/patients', requireAuth, requirePermission('patient.read'), async (req: AuthRequest, res: Response) => {
  const search = String(req.query.search ?? req.query.q ?? '').trim();
  const field = String(req.query.field || 'all').toLowerCase();
  const limit = Math.min(200, Math.max(10, Number(req.query.limit || 100)));
  const page = Math.max(1, Number(req.query.page || 1));
  const offset = (page - 1) * limit;
  const canSeeClinical = hasPermission(req.user!, 'patient.clinical.read');
  const doctorScoped = isDoctorOnly(req.user!);

  let whereSql = " WHERE status = 'active'";
  const params: unknown[] = [];

  if (doctorScoped) {
    whereSql +=
      " AND (EXISTS (SELECT 1 FROM visits v WHERE v.patient_id = patients.id AND v.doctor_id = ?) OR EXISTS (SELECT 1 FROM appointments a WHERE a.patient_id = patients.id AND a.doctor_id = ? AND a.status != 'cancelled') OR EXISTS (SELECT 1 FROM admissions adm WHERE adm.patient_id = patients.id AND adm.admitting_doctor_id = ? AND adm.status = 'admitted'))";
    params.push(req.user!.id, req.user!.id, req.user!.id);
  }

  if (search) {
    const tokens = search.split(/\s+/).filter(Boolean).slice(0, 5);
    for (const tok of tokens) {
      const like = `%${tok}%`;
      const cleanPhone = tok.replace(/[\s\-+()]/g, '');
      const likePhone = cleanPhone ? `%${cleanPhone}%` : like;
      if (field === 'mrn') {
        whereSql += ' AND LOWER(mrn) LIKE LOWER(?)';
        params.push(like);
      } else if (field === 'name') {
        whereSql += ' AND (LOWER(first_name) LIKE LOWER(?) OR LOWER(last_name) LIKE LOWER(?))';
        params.push(like, like);
      } else if (field === 'phone') {
        whereSql +=
          " AND (phone LIKE ? OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone, '-', ''), ' ', ''), '+', ''), '(', ''), ')', '') LIKE ?)";
        params.push(like, likePhone);
      } else {
        whereSql +=
          " AND (LOWER(mrn) LIKE LOWER(?) OR LOWER(first_name) LIKE LOWER(?) OR LOWER(last_name) LIKE LOWER(?) OR phone LIKE ? OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone, '-', ''), ' ', ''), '+', ''), '(', ''), ')', '') LIKE ?)";
        params.push(like, like, like, like, likePhone);
      }
    }
  }

  const countRow = await queryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM patients${whereSql}`, params);

  let sql = `SELECT id, mrn, first_name, last_name, sex, date_of_birth, phone, email, address,
                    patient_type, payer_name, insurance_number, dob_estimated, status, created_at`;
  if (canSeeClinical) {
    sql += ', blood_group, allergies';
  }
  sql += ` FROM patients${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`;

  const patients = await query(sql, [...params, limit, offset]);
  res.json({
    patients,
    clinicalMasked: !canSeeClinical,
    isDoctorScoped: doctorScoped,
    total: Number(countRow?.cnt || 0),
    page,
    limit,
  });
});

router.get('/patients/check-duplicate', requireAuth, requirePermission('patient.read'), async (req: AuthRequest, res: Response) => {
  const firstName = String(req.query.first_name || '').trim().toLowerCase();
  const lastName = String(req.query.last_name || '').trim().toLowerCase();
  const dob = String(req.query.date_of_birth || '').trim();
  const phone = String(req.query.phone || '').trim();
  const cleanPhone = phone.replace(/[\s\-+()]/g, '');
  const nationalId = String(req.query.national_id || '').trim().toLowerCase();

  const clauses: string[] = [];
  const params: unknown[] = [];
  if (firstName && lastName && dob) {
    clauses.push('(LOWER(first_name) = ? AND LOWER(last_name) = ? AND date_of_birth = ?)');
    params.push(firstName, lastName, dob);
  }
  if (phone) {
    clauses.push("phone = ? OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone, '-', ''), ' ', ''), '+', ''), '(', ''), ')', '') = ?");
    params.push(phone, cleanPhone || phone);
  }
  if (nationalId) {
    clauses.push('(national_id IS NOT NULL AND LOWER(national_id) = ?)');
    params.push(nationalId);
  }
  if (clauses.length === 0) return res.json({ duplicates: [] });

  const candidates = await query<{
    id: number;
    mrn: string;
    first_name: string;
    last_name: string;
    date_of_birth: string;
    phone: string;
    national_id: string | null;
  }>(
    `SELECT id, mrn, first_name, last_name, date_of_birth, phone, national_id
     FROM patients
     WHERE status = 'active' AND (${clauses.join(' OR ')})
     LIMIT 10`,
    params
  );

  const scored = candidates
    .map((c) => {
      let score = 0;
      const cPhoneClean = String(c.phone || '').replace(/[\s\-+()]/g, '');
      if (nationalId && c.national_id && c.national_id.toLowerCase() === nationalId) score += 90;
      if (firstName && lastName && dob && c.first_name.toLowerCase() === firstName && c.last_name.toLowerCase() === lastName && c.date_of_birth === dob) score += 70;
      if (cleanPhone && cPhoneClean === cleanPhone) score += 50;
      return {
        id: c.id,
        mrn: c.mrn,
        first_name: c.first_name,
        last_name: c.last_name,
        date_of_birth: c.date_of_birth,
        phone: c.phone,
        match_score: score,
      };
    })
    .sort((a, b) => b.match_score - a.match_score)
    .slice(0, 5);

  res.json({ duplicates: scored });
});

router.post('/patients/merge', requireAuth, requirePermission('patient.merge'), async (req: AuthRequest, res: Response) => {
  const { source_patient_id, target_patient_id, reason } = req.body || {};
  const srcId = Number(source_patient_id);
  const tgtId = Number(target_patient_id);
  if (!srcId || !tgtId || srcId === tgtId || !reason?.trim()) {
    return res.status(400).json({ error: 'Distinct source_patient_id, target_patient_id, and formal reason are required.' });
  }

  const result = await withTransaction(async () => {
    const src = await queryOne<{ id: number; mrn: string; status: string }>('SELECT id, mrn, status FROM patients WHERE id = ?', [srcId]);
    const tgt = await queryOne<{ id: number; mrn: string; status: string }>('SELECT id, mrn, status FROM patients WHERE id = ?', [tgtId]);
    if (!src || !tgt || src.status !== 'active' || tgt.status !== 'active') {
      return { ok: false as const, error: 'Both source and target must be active patient records.', httpStatus: 404 };
    }

    const tables = [
      'appointments',
      'visits',
      'vitals',
      'invoices',
      'payments',
      'receipts',
      'lab_orders',
      'imaging_orders',
      'prescriptions',
      'queue_tickets',
      'admissions',
      'patient_deposits',
      'nursing_procedures',
      'medication_orders',
      'medication_administrations',
      'ward_rounds',
      'nursing_notes',
      'insurance_claims',
      'credit_notes',
      'payment_gate_bypasses',
      'patient_payer_history',
      'break_glass_logs',
    ];
    for (const tbl of tables) {
      await execute(`UPDATE ${tbl} SET patient_id = ? WHERE patient_id = ?`, [tgtId, srcId]).catch(() => {});
    }
    await execute("UPDATE patients SET status = 'merged', merged_into_id = ?, updated_by = ? WHERE id = ?", [tgtId, req.user!.id, srcId]);

    await writeAuditLog({
      user: req.user,
      action: 'patient.merge',
      entityType: 'patient',
      entityId: tgtId,
      patientId: tgtId,
      before: { sourceMrn: src.mrn, sourceId: srcId },
      after: { targetMrn: tgt.mrn, targetId: tgtId },
      reason: reason.trim(),
      req,
    });

    return { ok: true as const, mergedMrn: src.mrn, intoMrn: tgt.mrn };
  });

  if (!result.ok) {
    return res.status(result.httpStatus).json({ error: result.error });
  }
  res.json(result);
});

router.get(
  '/patients/:id',
  requireAuth,
  authorize('patient.read', {
    checkDoctorAssignment: true,
    patientIdParam: 'id',
    audit: { action: 'patient.read', entityType: 'patient', entityIdParam: 'id', patientIdParam: 'id', dedupeIfAudited: true },
  }),
  async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const patient = await queryOne<Record<string, unknown>>('SELECT * FROM patients WHERE id = ?', [id]);
  if (!patient) {
    return res.status(404).json({ error: 'Patient not found' });
  }

  const canUnrestrictedPatientLookup =
    hasPermission(
      req.user!,
      'patient.clinical.read',
      'visit.read',
      'appointment.read',
      'billing.invoice.read',
      'patient.create',
      'patient.update',
      'audit.read'
    );

  if (!canUnrestrictedPatientLookup) {
    let hasDeptLink = false;
    if (hasPermission(req.user!, 'lab.order.read')) {
      const labRow = await queryOne<{ id: number }>('SELECT id FROM lab_orders WHERE patient_id = ? LIMIT 1', [id]);
      if (labRow) hasDeptLink = true;
    }
    if (!hasDeptLink && hasPermission(req.user!, 'imaging.order.read')) {
      const imgRow = await queryOne<{ id: number }>('SELECT id FROM imaging_orders WHERE patient_id = ? LIMIT 1', [id]);
      if (imgRow) hasDeptLink = true;
    }
    if (!hasDeptLink && hasPermission(req.user!, 'pharmacy.prescription.read')) {
      const rxRow = await queryOne<{ id: number }>('SELECT id FROM prescriptions WHERE patient_id = ? LIMIT 1', [id]);
      const saleRow = !rxRow
        ? await queryOne<{ id: number }>('SELECT id FROM pharmacy_sales WHERE patient_id = ? LIMIT 1', [id])
        : null;
      if (rxRow || saleRow) hasDeptLink = true;
    }
    if (!hasDeptLink) {
      await writeAuditLog({
        user: req.user,
        action: 'patient.read.denied',
        entityType: 'patient',
        entityId: id,
        patientId: id,
        after: { reason: 'No active or historical department order linking patient to user department' },
        req,
      }).catch(() => {});
      return res.status(403).json({
        error: 'Access denied: no active lab, imaging, or pharmacy order links this patient to your department.',
      });
    }
  }

  const access = await assertPatientAccess(req.user!, id);
  if (!access.allowed) {
    return res.status(403).json({
      error: access.reason || 'Break-Glass authorization required to view unassigned patient chart.',
      breakGlassRequired: true,
      patientId: id,
    });
  }

  const canSeeClinical = access.clinicalAuthorized;
  const canSeeBilling = hasPermission(req.user!, 'billing.invoice.read');

  const safePatient = maskPatientRecord(patient, req.user!);

  const doctorScoped = isDoctorOnly(req.user!) && !access.breakGlassActive;

  const appointments = hasPermission(req.user!, 'appointment.read')
    ? await query(
        `SELECT a.*, u.full_name AS doctor_name
         FROM appointments a
         INNER JOIN users u ON u.id = a.doctor_id
         WHERE a.patient_id = ?${doctorScoped ? ' AND a.doctor_id = ?' : ''}
         ORDER BY a.appointment_date DESC, a.start_time DESC`,
        doctorScoped ? [id, req.user!.id] : [id]
      )
    : [];

  const visits = canSeeClinical
    ? await query(
        `SELECT v.*, u.full_name AS doctor_name
         FROM visits v
         LEFT JOIN users u ON u.id = v.doctor_id
         WHERE v.patient_id = ?${doctorScoped ? ' AND v.doctor_id = ?' : ''}
         ORDER BY v.id DESC`,
        doctorScoped ? [id, req.user!.id] : [id]
      )
    : [];

  const vitals = canSeeClinical
    ? doctorScoped
      ? await query(
          `SELECT vt.* FROM vitals vt
           INNER JOIN visits v ON v.id = vt.visit_id
           WHERE vt.patient_id = ? AND v.doctor_id = ?
           ORDER BY vt.id DESC LIMIT 10`,
          [id, req.user!.id]
        )
      : await query('SELECT * FROM vitals WHERE patient_id = ? ORDER BY id DESC LIMIT 10', [id])
    : [];

  const invoices = canSeeBilling
    ? await query('SELECT * FROM invoices WHERE patient_id = ? ORDER BY id DESC', [id])
    : [];

  const accessHistory = hasPermission(req.user!, 'audit.read') || canSeeClinical
    ? await query(
        'SELECT id, occurred_at, user_name, role_at_time, action FROM audit_logs WHERE patient_id = ? ORDER BY id DESC LIMIT 15',
        [id]
      )
    : [];

  await writeAuditLog({
    user: req.user,
    action: 'patient.read',
    entityType: 'patient',
    entityId: id,
    patientId: id,
    req,
  });

  const openVisitDocRows = await query<{ doctor_id: number }>(
    "SELECT DISTINCT doctor_id FROM visits WHERE patient_id = ? AND status != 'closed' AND doctor_id IS NOT NULL",
    [id]
  );
  const assignedDoctorIds = openVisitDocRows.map((r) => Number(r.doctor_id));

  res.json({
    patient: safePatient,
    clinicalMasked: !canSeeClinical,
    breakGlassActive: access.breakGlassActive,
    assignedDoctorIds,
    appointments,
    visits,
    vitals,
    invoices,
    accessHistory,
  });
});

router.get(
  '/patients/:id/clinical-snapshot',
  requireAuth,
  authorize(['patient.clinical.read', 'visit.read'], {
    checkDoctorAssignment: true,
    patientIdParam: 'id',
    audit: { action: 'patient.snapshot.read', entityType: 'patient', entityIdParam: 'id', patientIdParam: 'id', dedupeIfAudited: true },
  }),
  async (req: AuthRequest, res: Response) => {
    const patientId = Number(req.params.id);
    const patient = await queryOne<Record<string, unknown>>(
      'SELECT id, mrn, first_name, last_name, sex, date_of_birth, phone, blood_group, allergies, chronic_conditions, patient_type, payer_name, status FROM patients WHERE id = ?',
      [patientId]
    );
    if (!patient) return res.status(404).json({ error: 'Patient not found' });

    const access = await assertPatientAccess(req.user!, patientId);
    if (!access.allowed) {
      return res.status(403).json({
        error: access.reason || 'Break-Glass authorization required to view unassigned patient snapshot.',
        breakGlassRequired: true,
        patientId,
      });
    }

    const [
      vitalsHistory,
      recentVisits,
      admissions,
      activeMedOrders,
      prescriptions,
      labResults,
      imagingResults,
      diagnoses,
      referrals,
    ] = await Promise.all([
      query(
        `SELECT v.*, u.full_name AS recorded_by_name
         FROM vitals v
         LEFT JOIN users u ON u.id = v.recorded_by
         WHERE v.patient_id = ?
         ORDER BY v.id DESC LIMIT 12`,
        [patientId]
      ),
      query(
        `SELECT v.id, v.visit_number, v.visit_type, v.specialty, v.triage_priority, v.chief_complaint,
                v.diagnosis_code, v.diagnosis_text, v.treatment_plan, v.follow_up_date, v.status, v.note_status,
                v.signed_at, v.created_at, u.full_name AS doctor_name
         FROM visits v
         LEFT JOIN users u ON u.id = v.doctor_id
         WHERE v.patient_id = ?
         ORDER BY v.id DESC LIMIT 10`,
        [patientId]
      ),
      query(
        `SELECT a.id, a.admission_number, a.admission_diagnosis, a.acuity_level, a.status, a.admitted_at, a.discharged_at,
                a.discharge_summary, a.discharge_condition, w.name AS ward_name, b.room_number, b.bed_number,
                COALESCE(u_att.full_name, u_adm.full_name) AS doctor_name
         FROM admissions a
         INNER JOIN wards w ON w.id = a.ward_id
         LEFT JOIN beds b ON b.id = a.bed_id
         LEFT JOIN users u_adm ON u_adm.id = a.admitting_doctor_id
         LEFT JOIN users u_att ON u_att.id = a.attending_doctor_id
         WHERE a.patient_id = ?
         ORDER BY a.id DESC LIMIT 8`,
        [patientId]
      ),
      query(
        `SELECT mo.*, adm.admission_number, w.name AS ward_name, b.bed_number, u.full_name AS ordered_by_name
         FROM medication_orders mo
         INNER JOIN admissions adm ON adm.id = mo.admission_id
         INNER JOIN wards w ON w.id = adm.ward_id
         LEFT JOIN beds b ON b.id = adm.bed_id
         LEFT JOIN users u ON u.id = mo.ordered_by
         WHERE mo.patient_id = ? AND mo.status = 'active' AND adm.status IN ('ordered','admitted','discharge_ordered')
         ORDER BY mo.id DESC`,
        [patientId]
      ),
      query<Record<string, unknown>>(
        `SELECT pr.*, COALESCE(pr.prescription_type, 'OUTPATIENT') AS prescription_type,
                u.full_name AS doctor_name, adm.admission_number, w.name AS ward_name, b.bed_number
         FROM prescriptions pr
         LEFT JOIN users u ON u.id = pr.doctor_id
         LEFT JOIN admissions adm ON adm.id = pr.admission_id
         LEFT JOIN wards w ON w.id = adm.ward_id
         LEFT JOIN beds b ON b.id = COALESCE(pr.bed_id, adm.bed_id)
         WHERE pr.patient_id = ?
         ORDER BY pr.id DESC LIMIT 15`,
        [patientId]
      ),
      query(
        `SELECT lo.id, lo.visit_id, lo.admission_id, lo.urgency, lo.status, lo.result_value, lo.abnormal_flag,
                lo.result_notes, lo.verified_at, lo.critical_ack_at, lo.created_at,
                lt.code AS test_code, lt.name AS test_name, lt.unit, lt.reference_range
         FROM lab_orders lo
         INNER JOIN lab_tests lt ON lt.id = lo.test_id
         WHERE lo.patient_id = ?
         ORDER BY lo.id DESC LIMIT 15`,
        [patientId]
      ),
      query(
        `SELECT io.id, io.visit_id, io.admission_id, io.urgency, io.status, io.findings, io.impression, io.addendum,
                io.finalised_at, io.created_at, ic.code AS exam_code, ic.name AS exam_name, ic.modality
         FROM imaging_orders io
         INNER JOIN imaging_catalog ic ON ic.id = io.catalog_id
         WHERE io.patient_id = ?
         ORDER BY io.id DESC LIMIT 15`,
        [patientId]
      ),
      query(
        `SELECT cd.*, u.full_name AS recorded_by_name
         FROM clinical_diagnoses cd
         LEFT JOIN users u ON u.id = cd.recorded_by
         WHERE cd.patient_id = ?
         ORDER BY cd.id DESC LIMIT 20`,
        [patientId]
      ),
      query(
        `SELECT cr.*, u.full_name AS ordered_by_name
         FROM clinical_referrals cr
         LEFT JOIN users u ON u.id = cr.ordered_by
         WHERE cr.patient_id = ?
         ORDER BY cr.id DESC LIMIT 15`,
        [patientId]
      ),
    ]);

    if (prescriptions.length > 0) {
      const rxIds = prescriptions.map((pr) => Number(pr.id));
      const ph = rxIds.map(() => '?').join(',');
      const rxItems = await query<Record<string, unknown>>(
        `SELECT pi.*, m.code, m.medicine_name, m.generic_name, m.strength, m.form
         FROM prescription_items pi
         INNER JOIN medicines m ON m.id = pi.medicine_id
         WHERE pi.prescription_id IN (${ph})
         ORDER BY pi.id ASC`,
        rxIds
      );
      const byRx = new Map<number, Record<string, unknown>[]>();
      for (const it of rxItems) {
        const k = Number(it.prescription_id);
        if (!byRx.has(k)) byRx.set(k, []);
        byRx.get(k)!.push(it);
      }
      for (const pr of prescriptions) {
        pr.items = byRx.get(Number(pr.id)) || [];
      }
    }

    res.json({
      patient,
      breakGlassActive: access.breakGlassActive,
      vitalsHistory,
      recentVisits,
      admissions,
      activeMedOrders,
      prescriptions,
      labResults,
      imagingResults,
      diagnoses,
      referrals,
    });
  }
);

router.post('/patients/:id/break-glass', requireAuth, requirePermission('patient.read'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const { reason } = req.body || {};
  if (!reason || String(reason).trim().length < 8) {
    return res.status(400).json({ error: 'Emergency break-glass access requires a clinical justification (min 8 characters).' });
  }
  const patient = await queryOne<{ id: number; mrn: string; first_name: string; last_name: string }>(
    'SELECT id, mrn, first_name, last_name FROM patients WHERE id = ?',
    [id]
  );
  if (!patient) return res.status(404).json({ error: 'Patient not found' });

  const cleanReason = String(reason).trim();
  const expiresAt = nowSql(new Date(Date.now() + 4 * 3600 * 1000));
  await execute(
    'INSERT INTO break_glass_logs (user_id, patient_id, reason, expires_at) VALUES (?, ?, ?, ?)',
    [req.user!.id, id, cleanReason, expiresAt]
  );

  await createNotification({
    targetRole: 'AUD',
    title: 'Break-Glass Chart Access Logged',
    message: `${req.user!.fullName} invoked Break-Glass access for ${patient.first_name} ${patient.last_name} (${patient.mrn}): ${cleanReason}`,
    severity: 'critical',
    entityType: 'patient',
    entityId: id,
  });
  await createNotification({
    targetRole: 'MGR',
    title: 'Break-Glass Chart Access Alert',
    message: `${req.user!.fullName} opened ${patient.mrn} via Break-Glass override.`,
    severity: 'warning',
    entityType: 'patient',
    entityId: id,
  });

  await writeAuditLog({
    user: req.user,
    action: 'security.break_glass.access',
    entityType: 'patient',
    entityId: id,
    patientId: id,
    reason: cleanReason,
    after: { mrn: patient.mrn, expiresAt },
    req,
  });

  res.json({ ok: true, grantedAt: nowSql(), expiresAt });
});

// Break-glass access is self-granted in an emergency, so every use is reviewed afterwards
// by a manager or auditor who is not the user who invoked it.
router.get('/break-glass/reviews', requireAuth, requirePermission('audit.read', 'audit.trace'), async (req: AuthRequest, res: Response) => {
  const pendingOnly = String(req.query.status || 'pending') === 'pending';
  const rows = await query(
    `SELECT bg.id, bg.user_id, u.full_name AS user_name, bg.patient_id, p.mrn, p.first_name, p.last_name,
            bg.reason, bg.created_at, bg.expires_at, bg.reviewed_at, bg.review_outcome, bg.review_note, ru.full_name AS reviewed_by_name
     FROM break_glass_logs bg
     INNER JOIN users u ON u.id = bg.user_id
     INNER JOIN patients p ON p.id = bg.patient_id
     LEFT JOIN users ru ON ru.id = bg.reviewed_by
     ${pendingOnly ? 'WHERE bg.reviewed_at IS NULL' : ''}
     ORDER BY bg.id DESC LIMIT 300`
  );
  res.json({ reviews: rows });
});

router.post('/break-glass/:id/review', requireAuth, requirePermission('audit.read', 'audit.trace'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const outcome = String(req.body?.outcome || '');
  const note = String(req.body?.note || '').trim();
  if (!['justified', 'unjustified'].includes(outcome) || note.length < 5) {
    return res.status(400).json({ error: "Outcome ('justified' or 'unjustified') and a review note (min 5 characters) are required." });
  }
  const row = await queryOne<{ id: number; user_id: number; patient_id: number; reviewed_at: string | null }>(
    'SELECT id, user_id, patient_id, reviewed_at FROM break_glass_logs WHERE id = ?',
    [id]
  );
  if (!row) return res.status(404).json({ error: 'Break-glass record not found.' });
  if (row.reviewed_at) return res.status(409).json({ error: 'Break-glass record already reviewed.' });
  if (Number(row.user_id) === req.user!.id) {
    return res.status(403).json({ error: 'Segregation of duties: you cannot review your own break-glass access.' });
  }
  await execute('UPDATE break_glass_logs SET reviewed_by = ?, reviewed_at = ?, review_outcome = ?, review_note = ? WHERE id = ?', [
    req.user!.id,
    nowSql(),
    outcome,
    note,
    id,
  ]);
  if (outcome === 'unjustified') {
    // End any remaining access window immediately.
    await execute('UPDATE break_glass_logs SET expires_at = ? WHERE id = ? AND expires_at > ?', [nowSql(), id, nowSql()]);
  }
  await writeAuditLog({
    user: req.user,
    action: 'security.break_glass.review',
    entityType: 'break_glass',
    entityId: id,
    patientId: row.patient_id,
    after: { outcome, reviewedUserId: row.user_id },
    reason: note,
    req,
  });
  res.json({ ok: true, outcome });
});

router.post('/patients', requireAuth, requirePermission('patient.create'), async (req: AuthRequest, res: Response) => {
  const {
    first_name,
    last_name,
    sex,
    date_of_birth,
    phone,
    email,
    address,
    next_of_kin_name,
    next_of_kin_phone,
    blood_group,
    allergies,
    patient_type = 'self-pay',
    payer_name,
    insurance_number,
    national_id,
    dob_estimated = false,
    issue_queue_ticket = true,
    charge_registration_card = true,
  } = req.body || {};

  if (!first_name || !last_name || !sex || !date_of_birth || !phone) {
    return res.status(400).json({ error: 'First name, last name, sex, date of birth, and phone are required.' });
  }
  const normalizedPt = normalizePatientType(patient_type);
  if (!normalizedPt.ok) {
    return res.status(400).json({ error: normalizedPt.error });
  }
  const requestedPatientType = normalizedPt.value;
  const canApprovePayer = hasPermission(req.user!, 'billing.approval.decide');
  if (requestedPatientType === 'insurance' && (!String(payer_name || '').trim() || !String(insurance_number || '').trim())) {
    return res.status(400).json({ error: 'Insurance registration requires the insurer (payer_name) and insurance_number.' });
  }
  if (requestedPatientType === 'credit' && !String(payer_name || '').trim()) {
    return res.status(400).json({ error: 'Credit registration requires the credit company (payer_name).' });
  }
  // Exempt and credit status turn off pay-before-service gates, so outside approvers
  // the patient is registered as self-pay and an approval request is queued.
  const needsPayerApproval = (requestedPatientType === 'exempt' || requestedPatientType === 'credit') && !canApprovePayer;
  const resolvedPatientType = needsPayerApproval ? 'self-pay' : requestedPatientType;
  const payerApprovalReason = String(req.body?.payer_change_reason || req.body?.reason || '').trim();
  if (needsPayerApproval && payerApprovalReason.length < 5) {
    return res.status(400).json({
      error: `Registering a patient as ${requestedPatientType} needs a reason (payer_change_reason, min 5 characters); it will be sent for approval.`,
    });
  }

  const { patient, ticketNumber } = await withTransaction(async () => {
    const mrn = await nextSequence('MRN');
    const cleanAllergies = String(allergies || '').trim() || 'Unknown';
    const inserted = await execute(
      `INSERT INTO patients (mrn, first_name, last_name, sex, date_of_birth, phone, email, address, next_of_kin_name, next_of_kin_phone, blood_group, allergies, patient_type, payer_name, insurance_number, national_id, dob_estimated, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        mrn,
        first_name.trim(),
        last_name.trim(),
        sex,
        date_of_birth,
        phone.trim(),
        email || null,
        address || null,
        next_of_kin_name || null,
        next_of_kin_phone || null,
        blood_group || null,
        cleanAllergies,
        resolvedPatientType,
        needsPayerApproval ? null : payer_name || null,
        insurance_number || null,
        national_id || null,
        dob_estimated ? 1 : 0,
        req.user!.id,
      ]
    );

    const patientId = inserted.insertId;

    if (needsPayerApproval) {
      const requestType = requestedPatientType === 'exempt' ? 'payer_exempt' : 'payer_credit';
      const reasonText =
        requestType === 'payer_credit' ? `${payerApprovalReason} [payer: ${String(payer_name).trim()}]` : payerApprovalReason;
      const appRes = await execute(
        `INSERT INTO approval_requests (request_type, entity_type, entity_id, requested_amount, reason, status, requested_by)
         VALUES (?, 'patient', ?, 0, ?, 'pending', ?)`,
        [requestType, patientId, reasonText, req.user!.id]
      );
      await createNotification({
        targetRole: 'MGR',
        title: requestType === 'payer_exempt' ? 'Patient Fee Exemption Approval Required' : 'Patient Credit Billing Approval Required',
        message: `${req.user!.fullName} registered patient #${patientId} and requested ${requestedPatientType} status: ${payerApprovalReason}`,
        severity: 'warning',
        entityType: 'approval_request',
        entityId: appRes.insertId,
      });
    }

    let tNum: string | null = null;
    if (issue_queue_ticket) {
      tNum = await nextSequence('TICKET');
      await execute(
        "INSERT INTO queue_tickets (ticket_number, department, patient_id, priority, status, created_by) VALUES (?, 'OPD', ?, 'routine', 'waiting', ?)",
        [tNum, patientId, req.user!.id]
      );
    }

    if (charge_registration_card && resolvedPatientType !== 'exempt') {
      const invNum = await nextSequence('INV');
      const regSvc = await queryOne<{ unit_price: number }>("SELECT unit_price FROM services WHERE code = 'REG-CARD'");
      const cardFee = Number(regSvc?.unit_price || 15.0);
      const invStatus = resolvedPatientType === 'insurance' || resolvedPatientType === 'credit' ? 'credit_billed' : 'unpaid';
      const invRes = await execute(
        `INSERT INTO invoices (invoice_number, patient_id, payer_type, payer_name, subtotal, discount_amount, total_amount, paid_amount, status, notes, created_by)
         VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, 'Registration card fee', ?)`,
        [invNum, patientId, resolvedPatientType, payer_name || null, cardFee, cardFee, invStatus, req.user!.id]
      );
      await execute(
        "INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, 'REG-CARD', 'New Patient Registration Card', 'registration', 1, ?, ?)",
        [invRes.insertId, cardFee, cardFee]
      );
      await postInvoiceAccrualJE({
        invoiceId: invRes.insertId,
        invoiceNumber: invNum,
        payerType: resolvedPatientType,
        totalAmount: cardFee,
        postedBy: req.user!.id,
        description: `Registration card fee ${invNum}`,
      });
    }

    await writeAuditLog({
      user: req.user,
      action: 'patient.create',
      entityType: 'patient',
      entityId: patientId,
      patientId,
      after: { mrn, first_name, last_name, patient_type: resolvedPatientType, dob_estimated: Boolean(dob_estimated) },
      req,
    });

    const createdPatient = await queryOne<Record<string, unknown>>('SELECT * FROM patients WHERE id = ?', [patientId]);
    return { patient: createdPatient ? maskPatientRecord(createdPatient, req.user!) : null, ticketNumber: tNum };
  });

  if (ticketNumber) {
    broadcastClinicEvent('queue:updated', { patientId: (patient as { id?: number })?.id });
  }
  res.status(201).json({ patient, ticketNumber });
});

router.patch('/patients/:id', requireAuth, requirePermission('patient.update'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const existing = await queryOne<Record<string, unknown>>('SELECT * FROM patients WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Patient not found' });

  const canEditClinical = hasPermission(req.user!, 'patient.clinical.read');
  const canEditIdentity = hasPermission(req.user!, 'patient.identity.update');
  const canChangePayer = hasPermission(req.user!, 'patient.payer.change');

  const identityFields = ['first_name', 'last_name', 'sex', 'date_of_birth', 'national_id'];
  const payerFields = ['patient_type', 'payer_name', 'insurance_number'];
  const generalFields = canEditClinical
    ? ['phone', 'email', 'address', 'next_of_kin_name', 'next_of_kin_phone', 'blood_group', 'allergies']
    : ['phone', 'email', 'address', 'next_of_kin_name', 'next_of_kin_phone'];

  const requestedIdentityChanges = identityFields.filter((f) => req.body[f] !== undefined && req.body[f] !== existing[f]);
  if (requestedIdentityChanges.length > 0) {
    if (!canEditIdentity) {
      return res.status(403).json({ error: 'Changing patient identity fields requires patient.identity.update permission.' });
    }
    const idReason = String(req.body.identity_change_reason || req.body.reason || '').trim();
    if (idReason.length < 5) {
      return res.status(400).json({ error: 'Identity changes require a formal reason (min 5 characters).' });
    }
  }

  if (req.body.patient_type !== undefined) {
    const normalizedPt = normalizePatientType(req.body.patient_type);
    if (!normalizedPt.ok) {
      return res.status(400).json({ error: normalizedPt.error });
    }
    req.body.patient_type = normalizedPt.value;
  }

  const requestedPayerChanges = payerFields.filter((f) => req.body[f] !== undefined && req.body[f] !== existing[f]);
  let pendingExemptApprovalId: number | null = null;
  if (requestedPayerChanges.length > 0) {
    if (!canChangePayer) {
      return res.status(403).json({ error: 'Changing billing payer category requires patient.payer.change permission.' });
    }
    const payerReason = String(req.body.payer_change_reason || req.body.reason || '').trim();
    if (payerReason.length < 5) {
      return res.status(400).json({ error: 'Payer category changes require a documented reason (min 5 characters).' });
    }
  }

  const updates: string[] = [];
  const params: unknown[] = [];
  const beforeDiff: Record<string, unknown> = {};
  const afterDiff: Record<string, unknown> = {};

  for (const f of [...generalFields, ...requestedIdentityChanges]) {
    if (req.body[f] !== undefined && req.body[f] !== existing[f]) {
      updates.push(`${f} = ?`);
      params.push(req.body[f]);
      beforeDiff[f] = existing[f];
      afterDiff[f] = req.body[f];
    }
  }

  const nextPayerType = req.body.patient_type !== undefined ? String(req.body.patient_type) : String(existing.patient_type);
  const nextPayerName = String(req.body.payer_name ?? existing.payer_name ?? '').trim();
  if (requestedPayerChanges.includes('patient_type') && nextPayerType === 'credit' && !nextPayerName) {
    return res.status(400).json({ error: 'Credit billing requires the credit company (payer_name).' });
  }
  if (
    requestedPayerChanges.includes('patient_type') &&
    nextPayerType === 'insurance' &&
    (!nextPayerName || !String(req.body.insurance_number ?? existing.insurance_number ?? '').trim())
  ) {
    return res.status(400).json({ error: 'Insurance billing requires the insurer (payer_name) and insurance_number.' });
  }
  const exemptRequested =
    requestedPayerChanges.includes('patient_type') &&
    (nextPayerType === 'exempt' || nextPayerType === 'credit') &&
    existing.patient_type !== nextPayerType;
  if (exemptRequested && !hasPermission(req.user!, 'billing.approval.decide')) {
    const payerReason = String(req.body.payer_change_reason || req.body.reason || '').trim();
    const requestType = nextPayerType === 'exempt' ? 'payer_exempt' : 'payer_credit';
    const appRes = await execute(
      `INSERT INTO approval_requests (request_type, entity_type, entity_id, requested_amount, reason, status, requested_by)
       VALUES (?, 'patient', ?, 0, ?, 'pending', ?)`,
      [requestType, id, requestType === 'payer_credit' ? `${payerReason} [payer: ${nextPayerName}]` : payerReason, req.user!.id]
    );
    pendingExemptApprovalId = appRes.insertId;
    await createNotification({
      targetRole: 'MGR',
      title: requestType === 'payer_exempt' ? 'Patient Fee Exemption Approval Required' : 'Patient Credit Billing Approval Required',
      message: `${req.user!.fullName} requested ${nextPayerType} status for patient #${id}: ${payerReason}`,
      severity: 'warning',
      entityType: 'approval_request',
      entityId: pendingExemptApprovalId,
    });
  } else if (requestedPayerChanges.length > 0) {
    for (const f of requestedPayerChanges) {
      updates.push(`${f} = ?`);
      params.push(req.body[f]);
      beforeDiff[f] = existing[f];
      afterDiff[f] = req.body[f];
    }
    const payerReason = String(req.body.payer_change_reason || req.body.reason || 'Payer update').trim();
    await execute(
      `INSERT INTO patient_payer_history (patient_id, from_type, to_type, payer_name, reason, changed_by, approved_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        String(existing.patient_type),
        nextPayerType,
        req.body.payer_name ?? existing.payer_name ?? null,
        payerReason,
        req.user!.id,
        nextPayerType === 'exempt' ? req.user!.id : null,
      ]
    );
  }

  if (updates.length > 0) {
    updates.push('updated_by = ?');
    params.push(req.user!.id, id);
    await execute(`UPDATE patients SET ${updates.join(', ')} WHERE id = ?`, params);
    await writeAuditLog({
      user: req.user,
      action: requestedIdentityChanges.length > 0 ? 'patient.identity.update' : 'patient.update',
      entityType: 'patient',
      entityId: id,
      patientId: id,
      reason: String(req.body.identity_change_reason || req.body.payer_change_reason || req.body.reason || '') || null,
      before: beforeDiff,
      after: afterDiff,
      req,
    });
  }

  const updated = await queryOne<Record<string, unknown>>('SELECT * FROM patients WHERE id = ?', [id]);
  res.json({ patient: updated ? maskPatientRecord(updated, req.user!) : null, pendingExemptApprovalId });
});

export default router;
