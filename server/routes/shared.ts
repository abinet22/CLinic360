// Helpers shared by the API route modules in this folder.
import { Router, type NextFunction, type Request, type Response } from 'express';
import { execute, nextSequence, nowSql, query, queryOne, withTransaction } from '../db.ts';
import {
  type AuthRequest,
  type AuthUser,
  assertPatientAccess,
  formatClinicDate,
  hasPermission,
  isDoctorOnly,
  writeAuditLog,
} from '../auth.ts';
import { broadcastClinicEvent } from '../realtime.ts';
import { type PharmacyRouterDeps } from '../pharmacyRoutes.ts';

/** Express Router whose handlers have rejected promises forwarded to next(err). */
export function createAsyncRouter() {
  const router = Router();
  for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
    const orig = router[method].bind(router);
    (router as unknown as Record<string, (...args: unknown[]) => unknown>)[method] = (...args: unknown[]) => {
      const [pathArg, ...handlers] = args as [
        unknown,
        ...Array<(req: Request, res: Response, next: NextFunction) => unknown>,
      ];
      const wrapped = handlers.map((fn) => (req: Request, res: Response, next: NextFunction) => {
        try {
          return Promise.resolve(fn(req, res, next)).catch(next);
        } catch (err) {
          next(err);
        }
      });
      return (orig as (...a: unknown[]) => unknown)(pathArg, ...wrapped);
    };
  }
  return router;
}

export function canBypassPaymentGate(
  user: AuthUser,
  isEmergencyVisit: boolean,
  bypassFlag: unknown,
  bypassReason: unknown
): { allowed: boolean; reasonText: string } {
  if (isEmergencyVisit) {
    return { allowed: true, reasonText: 'Emergency triage visit automatic payment-gate override' };
  }
  if (Boolean(bypassFlag) && hasPermission(user, 'payment.gate.bypass')) {
    const cleaned = String(bypassReason || '').trim();
    if (cleaned.length >= 5) {
      return { allowed: true, reasonText: cleaned };
    }
  }
  return { allowed: false, reasonText: '' };
}

export const ALLERGY_CLASS_MAP: Array<{ triggers: string[]; meds: string[] }> = [
  {
    triggers: ['penicillin', 'beta-lactam', 'amoxicillin', 'ampicillin', 'pcn'],
    meds: ['amoxicillin', 'ampicillin', 'penicillin', 'piperacillin', 'cloxacillin', 'augmentin'],
  },
  {
    triggers: ['sulfa', 'sulfonamide', 'cotrimoxazole', 'bactrim'],
    meds: ['sulfamethoxazole', 'trimethoprim', 'cotrimoxazole', 'sulfasalazine', 'sulfa'],
  },
  {
    triggers: ['aspirin', 'nsaid', 'ibuprofen', 'salicylate'],
    meds: ['aspirin', 'ibuprofen', 'diclofenac', 'naproxen', 'ketorolac', 'indomethacin'],
  },
  {
    triggers: ['macrolide', 'azithromycin', 'erythromycin'],
    meds: ['azithromycin', 'erythromycin', 'clarithromycin'],
  },
  {
    triggers: ['fluoroquinolone', 'ciprofloxacin', 'levofloxacin'],
    meds: ['ciprofloxacin', 'levofloxacin', 'ofloxacin', 'moxifloxacin'],
  },
];

export function findAllergyConflicts(allergiesRaw: string | null | undefined, genericName: string): boolean {
  const allergyText = (allergiesRaw || '').toLowerCase().trim();
  if (!allergyText || allergyText === 'none' || allergyText === 'none known' || allergyText === 'nkda' || allergyText === 'unknown') {
    return false;
  }
  const medLower = genericName.toLowerCase();
  for (const group of ALLERGY_CLASS_MAP) {
    const patientHasTrigger = group.triggers.some((t) => allergyText.includes(t));
    const medInClass = group.meds.some((m) => medLower.includes(m));
    if (patientHasTrigger && medInClass) return true;
  }
  const stopWords = new Set(['none', 'known', 'rash', 'hives', 'anaphylaxis', 'bronchospasm', 'allergy', 'drugs', 'mild', 'severe']);
  const tokens = allergyText.split(/[^a-z0-9]+/).filter((t) => t.length >= 4 && !stopWords.has(t));
  return tokens.some((tok) => medLower.includes(tok));
}

export function parseJsonSetting<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return { ...fallback, ...(JSON.parse(raw) as Partial<T>) };
  } catch {
    return fallback;
  }
}

// Last known currency symbol, refreshed whenever settings are read; used in messages.
let cachedCurrencySymbol = 'Br';
export function cur(): string {
  return /[A-Za-z]$/.test(cachedCurrencySymbol) ? `${cachedCurrencySymbol} ` : cachedCurrencySymbol;
}

export async function getClinicSettings() {
  const rows = await query<{ setting_key: string; setting_value: string }>('SELECT setting_key, setting_value FROM system_settings');
  const map = new Map(rows.map((r) => [r.setting_key, r.setting_value]));
  cachedCurrencySymbol = map.get('currency_symbol') || 'Br';
  const parsedLimit = Number(map.get('expense_auto_post_limit') ?? 100);
  return {
    clinicName: map.get('clinic_name') || 'Clinic360 Central Medical Center',
    currencyCode: map.get('currency_code') || 'ETB',
    currencySymbol: map.get('currency_symbol') || 'Br',
    timezone: map.get('timezone') || 'Africa/Addis_Ababa',
    expenseAutoPostLimit: Number.isFinite(parsedLimit) && parsedLimit >= 0 ? parsedLimit : 100,
    profile: parseJsonSetting(map.get('clinic_profile_json'), {
      legalName: 'Clinic360 Central Medical Center Ltd.',
      facilityCode: 'C360-MAIN',
      address: '420 Bole Medhanialem Ave, Suite 100',
      phone: '+1 (555) 234-8900',
      email: 'info@clinic360.local',
      operatingHours: 'Mon-Sat 07:30 - 20:00, Emergency 24/7',
      taxId: 'TIN-004921882',
    }),
    clinical: parseJsonSetting(map.get('clinical_config_json'), {
      mrnPrefix: 'C360-',
      visitPrefix: 'VIS-26-',
      defaultSlotMinutes: 20,
      maxDailyPatientsPerDoctor: 35,
      allowWalkInRegistration: true,
      requireVitalsBeforeConsultation: true,
      requirePaymentBeforeConsultation: true,
      vitalReferenceRanges: {
        bpSystolicMin: 90,
        bpSystolicMax: 140,
        bpDiastolicMin: 60,
        bpDiastolicMax: 90,
        tempMinC: 36.1,
        tempMaxC: 37.8,
        pulseMin: 60,
        pulseMax: 100,
        spo2Min: 95,
      },
      autoAssignRoomBySpecialty: true,
    }),
    billing: parseJsonSetting(map.get('billing_config_json'), {
      defaultTaxRatePct: 0,
      cashierMaxDiscountPct: 10,
      requireShiftForCollection: true,
      allowPartialPayments: true,
      allowInsuranceCreditBilling: true,
      receiptFooterNote: 'Thank you for choosing Clinic360 Central Medical Center.',
    }),
    notifications: parseJsonSetting(map.get('notifications_config_json'), {
      enableInAppAlerts: true,
      enableSmsAlerts: false,
      enableEmailAlerts: true,
      notifyDoctorOnAssignment: true,
      notifyNurseOnPaymentClearance: true,
      notifyAdminOnAccessReview: true,
      criticalLabAlertImmediate: true,
    }),
    documents: parseJsonSetting(map.get('documents_config_json'), {
      prescriptionHeader: 'Clinic360 Outpatient Pharmacy & Medical Prescription',
      labReportHeader: 'Clinic360 Accredited Clinical Laboratory Report',
      radiologyHeader: 'Clinic360 Diagnostic Imaging & Radiology Report',
      invoiceHeader: 'Official Clinic360 Tax Invoice & Statement',
      showClinicStampOnPrint: true,
    }),
    security: parseJsonSetting(map.get('security_config_json'), {
      sessionTimeoutMinutes: 720,
      passwordMinLength: 8,
      requireMixedCasePassword: true,
      maxFailedLoginAttempts: 5,
      lockoutDurationMinutes: 15,
      enforce2faForPrivilegedRoles: true,
      allowMultipleActiveSessions: true,
    }),
    lastBackupVerifiedAt: map.get('last_backup_verified_at') || null,
    lastBackupVerifiedBy: map.get('last_backup_verified_by') || null,
  };
}

export async function getClinicToday(): Promise<string> {
  const settings = await getClinicSettings();
  return formatClinicDate(settings.timezone);
}

export async function assertOpenAccountingPeriod(dateStr: string) {
  const periodCode = String(dateStr || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(periodCode)) return;
  const closedPeriod = await queryOne<{ period_code: string }>(
    "SELECT period_code FROM accounting_periods WHERE period_code = ? AND status = 'closed' LIMIT 1",
    [periodCode]
  );
  if (closedPeriod) {
    const err = new Error(`Accounting period ${periodCode} is closed. Post to an open period instead.`) as Error & { status?: number };
    err.status = 409;
    throw err;
  }
}

export async function postJournalEntry(opts: {
  entryDate?: string;
  sourceType: string;
  sourceId?: number | null;
  description: string;
  postedBy: number;
  reversalOfId?: number | null;
  lines: Array<{ accountCode: string; debit?: number; credit?: number; memo?: string }>;
}) {
  const normalizedLines = opts.lines
    .map((l) => ({
      accountCode: l.accountCode,
      debit: Number((l.debit || 0).toFixed(2)),
      credit: Number((l.credit || 0).toFixed(2)),
      memo: l.memo || null,
    }))
    .filter((l) => l.debit > 0 || l.credit > 0);

  if (normalizedLines.length < 2) {
    throw new Error('Journal entry requires at least two non-zero lines.');
  }

  const totalDebit = Number(normalizedLines.reduce((s, l) => s + l.debit, 0).toFixed(2));
  const totalCredit = Number(normalizedLines.reduce((s, l) => s + l.credit, 0).toFixed(2));
  if (Math.abs(totalDebit - totalCredit) > 0.01 || totalDebit <= 0) {
    throw new Error(`Unbalanced journal entry (Dr ${totalDebit} != Cr ${totalCredit}).`);
  }

  const entryDate = opts.entryDate || (await getClinicToday());
  await assertOpenAccountingPeriod(entryDate);

  const codes = [...new Set(normalizedLines.map((l) => l.accountCode))];
  const ph = codes.map(() => '?').join(',');
  const acctRows = await query<{ id: number; code: string }>(`SELECT id, code FROM chart_of_accounts WHERE code IN (${ph})`, codes);
  const acctMap = new Map(acctRows.map((a) => [a.code, a.id]));
  for (const c of codes) {
    if (!acctMap.has(c)) {
      throw new Error(`Chart of Accounts missing code ${c}.`);
    }
  }

  const entryNumber = await nextSequence('JE');
  const jeRes = await execute(
    `INSERT INTO journal_entries (entry_number, entry_date, source_type, source_id, description, total_debit, total_credit, reversal_of_id, posted_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [entryNumber, entryDate, opts.sourceType, opts.sourceId ?? null, opts.description, totalDebit, totalCredit, opts.reversalOfId ?? null, opts.postedBy]
  );

  for (const line of normalizedLines) {
    await execute(
      'INSERT INTO journal_lines (entry_id, account_id, debit, credit, memo) VALUES (?, ?, ?, ?, ?)',
      [jeRes.insertId, acctMap.get(line.accountCode)!, line.debit, line.credit, line.memo]
    );
  }

  return { entryId: jeRes.insertId, entryNumber, totalDebit, totalCredit };
}

export function revenueAccountForCategory(category: string): string {
  const c = (category || '').toLowerCase();
  if (c === 'lab' || c === 'imaging') return '4020';
  if (c === 'pharmacy') return '4030';
  if (c === 'bed' || c === 'nursing' || c === 'procedure') return '4040';
  return '4010';
}

export async function buildPerLineRevenueLines(
  invoiceId: number,
  targetAmount: number,
  side: 'debit' | 'credit',
  memo: string
): Promise<Array<{ accountCode: string; debit?: number; credit?: number; memo?: string }>> {
  const amt = Number(Number(targetAmount || 0).toFixed(2));
  if (amt <= 0) return [];
  const items = await query<{ category: string; total: number }>(
    'SELECT category, COALESCE(SUM(line_total), 0) AS total FROM invoice_items WHERE invoice_id = ? GROUP BY category',
    [invoiceId]
  );
  const byAcct = new Map<string, number>();
  for (const it of items) {
    const acct = revenueAccountForCategory(it.category);
    byAcct.set(acct, (byAcct.get(acct) || 0) + Number(it.total || 0));
  }
  const entries = [...byAcct.entries()].filter(([, v]) => v > 0);
  const sumRaw = entries.reduce((s, [, v]) => s + v, 0);
  if (entries.length === 0 || sumRaw <= 0) {
    return [{ accountCode: '4010', [side]: amt, memo }];
  }

  const out: Array<{ accountCode: string; debit?: number; credit?: number; memo?: string }> = [];
  let allocated = 0;
  for (let i = 0; i < entries.length; i++) {
    const [acct, val] = entries[i];
    const part = i === entries.length - 1 ? Number((amt - allocated).toFixed(2)) : Number(((amt * val) / sumRaw).toFixed(2));
    if (part > 0) {
      allocated = Number((allocated + part).toFixed(2));
      out.push({ accountCode: acct, [side]: part, memo });
    }
  }
  return out.length > 0 ? out : [{ accountCode: '4010', [side]: amt, memo }];
}

export async function hasInvoiceAccrualJE(invoiceId: number): Promise<boolean> {
  const row = await queryOne<{ id: number }>(
    `SELECT je.id
     FROM journal_entries je
     LEFT JOIN insurance_claims ic ON je.source_type = 'ar_claim' AND ic.id = je.source_id
     WHERE (je.source_type IN ('invoice', 'ipd_bed') AND je.source_id = ?) OR ic.invoice_id = ?
     LIMIT 1`,
    [invoiceId, invoiceId]
  );
  return Boolean(row);
}

export async function postInvoiceAccrualJE(opts: {
  invoiceId: number;
  invoiceNumber: string;
  payerType: string;
  totalAmount: number;
  postedBy: number;
  sourceType?: string;
  description?: string;
}) {
  const total = Number(Number(opts.totalAmount || 0).toFixed(2));
  if (total <= 0 || opts.payerType === 'exempt') return null;
  const arAcct = opts.payerType === 'insurance' || opts.payerType === 'credit' ? '1100' : '1150';
  const revLines = await buildPerLineRevenueLines(opts.invoiceId, total, 'credit', opts.invoiceNumber);
  return postJournalEntry({
    sourceType: opts.sourceType || 'invoice',
    sourceId: opts.invoiceId,
    description: opts.description || `Invoice accrual ${opts.invoiceNumber}`,
    postedBy: opts.postedBy,
    lines: [{ accountCode: arAcct, debit: total, memo: opts.invoiceNumber }, ...revLines],
  });
}

export async function checkActiveClinicianLicence(userId: number): Promise<{ valid: boolean; error?: string }> {
  const contract = await queryOne<{ licence_number: string | null; licence_expiry: string | null; status: string }>(
    'SELECT licence_number, licence_expiry, status FROM staff_contracts WHERE user_id = ? LIMIT 1',
    [userId]
  );
  if (!contract) return { valid: true };
  if (contract.status !== 'active') {
    return { valid: false, error: 'Your employment contract is not active. Contact HR.' };
  }
  if (contract.licence_expiry) {
    const today = await getClinicToday();
    if (contract.licence_expiry < today) {
      return {
        valid: false,
        error: `Practice licence (${contract.licence_number || 'on file'}) expired on ${contract.licence_expiry}. Renew with HR before consulting or prescribing.`,
      };
    }
  }
  return { valid: true };
}

export async function recordPaymentGateBypass(opts: {
  visitId: number | null;
  patientId: number;
  entityType: string;
  entityId: number;
  user: AuthUser;
  reason: string;
  req: Request;
}) {
  await execute(
    `INSERT INTO payment_gate_bypasses (visit_id, patient_id, entity_type, entity_id, set_by, reason, follow_up_status)
     VALUES (?, ?, ?, ?, ?, ?, 'pending_billing')`,
    [opts.visitId || 0, opts.patientId, opts.entityType, opts.entityId, opts.user.id, opts.reason]
  );
  await writeAuditLog({
    user: opts.user,
    action: 'payment.gate.bypass',
    entityType: opts.entityType,
    entityId: opts.entityId,
    patientId: opts.patientId,
    reason: opts.reason,
    after: { visitId: opts.visitId },
    req: opts.req,
  });
}

export async function closeVisit(opts: {
  visitId: number;
  user: AuthUser;
  req: Request;
  forcePartialClose?: boolean;
  forceReason?: string;
}): Promise<{ ok: true } | { ok: false; error: string; httpStatus: number }> {
  const visit = await queryOne<{
    id: number;
    patient_id: number;
    appointment_id: number | null;
    diagnosis_text: string | null;
    status: string;
  }>('SELECT id, patient_id, appointment_id, diagnosis_text, status FROM visits WHERE id = ?', [opts.visitId]);
  if (!visit) return { ok: false, error: 'Visit not found', httpStatus: 404 };
  if (visit.status === 'closed') return { ok: true };
  if (!visit.diagnosis_text?.trim()) {
    return { ok: false, error: 'Diagnosis is required before closing a visit.', httpStatus: 400 };
  }

  const [openLab, openImg, openRx] = await Promise.all([
    queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM lab_orders WHERE visit_id = ? AND status IN ('ordered','collected','resulted')", [opts.visitId]),
    queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM imaging_orders WHERE visit_id = ? AND status IN ('ordered','scheduled','performed','reported_draft')", [opts.visitId]),
    queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM prescriptions WHERE visit_id = ? AND status IN ('awaiting_stock_check','pending_payment','pending','paid_ready_to_dispense','partial','partially_dispensed')", [opts.visitId]),
  ]);

  const remaining = Number(openLab?.cnt || 0) + Number(openImg?.cnt || 0) + Number(openRx?.cnt || 0);
  if (remaining > 0) {
    if (!opts.forcePartialClose) {
      return {
        ok: false,
        error: `Visit has ${remaining} incomplete lab, imaging, or pharmacy order(s). Complete or cancel them first, or provide force_partial_close with reason.`,
        httpStatus: 409,
      };
    }
    if (!opts.forceReason || opts.forceReason.trim().length < 5) {
      return { ok: false, error: 'Partial visit closure requires a formal clinical reason (min 5 characters).', httpStatus: 400 };
    }
  }

  await execute("UPDATE visits SET status = 'closed', workflow_stage = 'completed', closed_at = ?, closed_by = ? WHERE id = ?", [
    nowSql(),
    opts.user.id,
    opts.visitId,
  ]);
  await execute("UPDATE queue_tickets SET status = 'completed' WHERE visit_id = ?", [opts.visitId]);
  if (visit.appointment_id) {
    await execute("UPDATE appointments SET status = 'completed' WHERE id = ? AND status != 'cancelled'", [visit.appointment_id]);
  }

  await writeAuditLog({
    user: opts.user,
    action: 'visit.close',
    entityType: 'visit',
    entityId: opts.visitId,
    patientId: visit.patient_id,
    reason: opts.forcePartialClose ? opts.forceReason || null : null,
    after: { forcedPartial: Boolean(opts.forcePartialClose && remaining > 0), remainingOrders: remaining },
    req: opts.req,
  });

  broadcastClinicEvent('visit:updated', { visitId: opts.visitId });
  broadcastClinicEvent('queue:updated', { visitId: opts.visitId });
  return { ok: true };
}

export async function syncMedicineFromBatches(medicineId: number) {
  const today = await getClinicToday();
  const batches = await query<{ qty_on_hand: number; batch_number: string; expiry_date: string | null }>(
    `SELECT sb.qty_on_hand, sb.batch_number, sb.expiry_date
     FROM stock_batches sb
     INNER JOIN store_items si ON si.id = sb.item_id
     WHERE si.medicine_id = ? AND sb.location = 'dispensary' AND sb.status = 'active' AND sb.qty_on_hand > 0
       AND (sb.expiry_date IS NULL OR sb.expiry_date >= ?)
     ORDER BY COALESCE(sb.expiry_date, '9999-12-31') ASC, sb.id ASC`,
    [medicineId, today]
  );
  const totalQty = batches.reduce((s, b) => s + Number(b.qty_on_hand || 0), 0);
  const earliest = batches[0];
  if (earliest) {
    await execute('UPDATE medicines SET stock_qty = ?, batch_number = ?, expiry_date = COALESCE(?, expiry_date) WHERE id = ?', [
      totalQty,
      earliest.batch_number,
      earliest.expiry_date,
      medicineId,
    ]);
  } else {
    await execute('UPDATE medicines SET stock_qty = ? WHERE id = ?', [totalQty, medicineId]);
  }
}

export function specialtyToServiceCode(specialty?: string | null): string {
  const s = (specialty || '').toLowerCase();
  if (s.includes('pediat')) return 'CON-PED';
  if (s.includes('gyn')) return 'CON-GYN';
  if (s.includes('derm')) return 'CON-DERM';
  return 'CON-GEN';
}

export async function createNotification(opts: {
  targetRole: string;
  targetUserId?: number | null;
  title: string;
  message: string;
  severity?: 'info' | 'warning' | 'critical';
  entityType?: string;
  entityId?: number;
}) {
  await execute(
    'INSERT INTO notifications (target_role, target_user_id, title, message, severity, entity_type, entity_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [
      opts.targetRole,
      opts.targetUserId ?? null,
      opts.title,
      opts.message,
      opts.severity || 'info',
      opts.entityType || null,
      opts.entityId ?? null,
    ]
  );
  broadcastClinicEvent('notification:created', {
    targetRole: opts.targetRole,
    targetUserId: opts.targetUserId ?? null,
    title: opts.title,
    severity: opts.severity || 'info',
  });
}

export const pharmacyDeps: PharmacyRouterDeps = {
  getClinicSettings,
  getClinicToday,
  syncMedicineFromBatches,
  findAllergyConflicts,
  canBypassPaymentGate,
  recordPaymentGateBypass,
  closeVisit,
  createNotification,
  postInvoiceAccrualJE,
  hasInvoiceAccrualJE,
  buildPerLineRevenueLines,
  postJournalEntry,
};

export async function createStructuredPrescription(params: {
  req: AuthRequest;
  visitId?: number | null;
  admissionId?: number | null;
  prescriptionType?: string;
  body: Record<string, unknown>;
}): Promise<{ ok: true; statusCode: number; payload: Record<string, unknown> } | { ok: false; statusCode: number; payload: Record<string, unknown> }> {
  const { req, body } = params;
  const licenceCheck = await checkActiveClinicianLicence(req.user!.id);
  if (!licenceCheck.valid) {
    return { ok: false, statusCode: 403, payload: { error: licenceCheck.error } };
  }

  const rawType = String(params.prescriptionType || body.prescription_type || (params.admissionId ? 'INPATIENT' : 'OUTPATIENT'))
    .trim()
    .toUpperCase();
  if (!['OUTPATIENT', 'INPATIENT', 'DISCHARGE'].includes(rawType)) {
    return { ok: false, statusCode: 400, payload: { error: "prescription_type must be 'OUTPATIENT', 'INPATIENT', or 'DISCHARGE'." } };
  }

  const rawItems = body.items;
  const normalizedItems: Array<Record<string, unknown>> =
    Array.isArray(rawItems) && rawItems.length > 0
      ? (rawItems as Array<Record<string, unknown>>)
      : body.medicine_id && body.dosage && body.frequency && body.quantity
        ? [body]
        : [];

  if (normalizedItems.length === 0) {
    return { ok: false, statusCode: 400, payload: { error: 'At least one prescription item with medicine, dosage, frequency, and positive quantity is required.' } };
  }

  for (const it of normalizedItems) {
    const qty = Number(it.quantity);
    const dur = Number(it.duration_days ?? 5);
    if (!it.medicine_id || !String(it.dosage || '').trim() || !String(it.frequency || '').trim() || !Number.isFinite(qty) || qty <= 0) {
      return { ok: false, statusCode: 400, payload: { error: 'Every prescription item requires an active medicine, dosage, frequency, and positive quantity (> 0).' } };
    }
    if (!Number.isFinite(dur) || dur <= 0) {
      return { ok: false, statusCode: 400, payload: { error: 'Duration (days) must be a positive number.' } };
    }
  }

  let visitId = params.visitId ?? (body.visit_id ? Number(body.visit_id) : null);
  let admissionId = params.admissionId ?? (body.admission_id ? Number(body.admission_id) : null);
  let patientId: number | null = null;
  let bedId: number | null = body.bed_id ? Number(body.bed_id) : null;
  let wardBedLabel = '';

  if (visitId) {
    const visit = await queryOne<{ id: number; patient_id: number; doctor_id: number | null; status: string }>(
      'SELECT id, patient_id, doctor_id, status FROM visits WHERE id = ?',
      [visitId]
    );
    if (!visit) return { ok: false, statusCode: 404, payload: { error: 'Visit not found' } };
    if (isDoctorOnly(req.user!) && Number(visit.doctor_id) !== req.user!.id) {
      const access = await assertPatientAccess(req.user!, visit.patient_id);
      if (!access.breakGlassActive) {
        return { ok: false, statusCode: 403, payload: { error: 'You may only prescribe for your own assigned patients.' } };
      }
    }
    if (visit.status === 'closed' && rawType === 'OUTPATIENT') {
      return { ok: false, statusCode: 409, payload: { error: 'Cannot prescribe on a closed visit.' } };
    }
    patientId = visit.patient_id;
  }

  if (admissionId) {
    const adm = await queryOne<{
      id: number;
      admission_number: string;
      patient_id: number;
      visit_id: number | null;
      admitting_doctor_id: number;
      attending_doctor_id: number | null;
      bed_id: number | null;
      status: string;
      ward_name: string;
      bed_number: string | null;
    }>(
      `SELECT a.id, a.admission_number, a.patient_id, a.visit_id, a.admitting_doctor_id, a.attending_doctor_id, a.bed_id, a.status,
              w.name AS ward_name, b.bed_number
       FROM admissions a
       INNER JOIN wards w ON w.id = a.ward_id
       LEFT JOIN beds b ON b.id = a.bed_id
       WHERE a.id = ?`,
      [admissionId]
    );
    if (!adm) return { ok: false, statusCode: 404, payload: { error: 'Inpatient admission not found' } };
    if (adm.status === 'discharged' && rawType !== 'DISCHARGE') {
      return { ok: false, statusCode: 409, payload: { error: 'Cannot issue inpatient prescription for a discharged admission.' } };
    }
    if (isDoctorOnly(req.user!) && Number(adm.admitting_doctor_id) !== req.user!.id && Number(adm.attending_doctor_id || 0) !== req.user!.id) {
      const access = await assertPatientAccess(req.user!, adm.patient_id);
      if (!access.allowed) {
        return { ok: false, statusCode: 403, payload: { error: 'Access denied: inpatient admission belongs to another clinician.' } };
      }
    }
    patientId = adm.patient_id;
    visitId = visitId || adm.visit_id;
    bedId = bedId || adm.bed_id;
    wardBedLabel = `${adm.ward_name}${adm.bed_number ? ` · ${adm.bed_number}` : ''}`;
  }

  if (!patientId) {
    return { ok: false, statusCode: 400, payload: { error: 'Either a valid visit_id or admission_id is required to prescribe.' } };
  }

  const medIds = [...new Set(normalizedItems.map((it) => Number(it.medicine_id)))];
  const ph = medIds.map(() => '?').join(',');
  const medRows = await query<{
    id: number;
    code: string;
    medicine_name: string | null;
    generic_name: string;
    strength: string;
    unit_price: number;
    active: number;
  }>(`SELECT id, code, medicine_name, generic_name, strength, unit_price, active FROM medicines WHERE id IN (${ph})`, medIds);
  const medMap = new Map(medRows.map((m) => [Number(m.id), m]));
  for (const idCheck of medIds) {
    const m = medMap.get(idCheck);
    if (!m) return { ok: false, statusCode: 404, payload: { error: `Medicine ID ${idCheck} not found` } };
    if (Number(m.active) === 0) return { ok: false, statusCode: 409, payload: { error: `Medicine ${m.generic_name} is inactive and cannot be prescribed.` } };
  }

  const patient = await queryOne<{ patient_type: string; payer_name: string | null; allergies: string | null }>(
    'SELECT patient_type, payer_name, allergies FROM patients WHERE id = ?',
    [patientId]
  );

  // Allergy check
  const allergyConflicts = normalizedItems
    .map((it) => medMap.get(Number(it.medicine_id))!.generic_name)
    .filter((name) => findAllergyConflicts(patient?.allergies, name));
  const cleanOverrideReason = String(body.overrideAllergyReason || body.allergy_override_reason || '').trim();
  if (allergyConflicts.length > 0 && cleanOverrideReason.length < 5) {
    return {
      ok: false,
      statusCode: 409,
      payload: {
        error: `Allergy Warning: Patient has documented allergies (${patient?.allergies}) conflicting with [${allergyConflicts.join(', ')}]. Provide clinical override reason (min 5 chars) to prescribe.`,
        allergyConflicts,
      },
    };
  }

  // Duplicate active ingredient / therapy detection (within prescription + active patient meds)
  const genericCounts = new Map<string, number>();
  const duplicateConflicts: string[] = [];
  for (const it of normalizedItems) {
    const gen = medMap.get(Number(it.medicine_id))!.generic_name.trim().toLowerCase();
    genericCounts.set(gen, (genericCounts.get(gen) || 0) + 1);
  }
  for (const [gen, count] of genericCounts.entries()) {
    if (count > 1) {
      duplicateConflicts.push(`Duplicate active ingredient within prescription: ${gen}`);
    }
  }
  const activeExistingMeds = await query<{ generic_name: string; rx_num: string | null }>(
    `SELECT DISTINCT LOWER(m.generic_name) AS generic_name, pr.prescription_number AS rx_num
     FROM prescription_items pi
     INNER JOIN prescriptions pr ON pr.id = pi.prescription_id
     INNER JOIN medicines m ON m.id = pi.medicine_id
     WHERE pr.patient_id = ?
       AND pr.status NOT IN ('cancelled','discontinued','expired')
       AND pr.created_at >= datetime('now', '-14 days')
       AND pi.discontinued_at IS NULL`,
    [patientId]
  ).catch(() => []);
  const activeExistingOrderMeds = await query<{ medicine_name: string }>(
    `SELECT medicine_name FROM medication_orders WHERE patient_id = ? AND status = 'active'`,
    [patientId]
  ).catch(() => []);

  for (const [gen] of genericCounts.entries()) {
    const matchRx = activeExistingMeds.find((e) => e.generic_name === gen);
    if (matchRx) {
      duplicateConflicts.push(`Active therapy overlap (${gen}) on existing ${matchRx.rx_num || 'prescription'}`);
    }
    const matchMar = activeExistingOrderMeds.find((mo) => mo.medicine_name.toLowerCase().includes(gen));
    if (matchMar) {
      duplicateConflicts.push(`Active IPD MAR overlap: ${matchMar.medicine_name}`);
    }
  }

  const cleanDupOverride = String(body.overrideDuplicateReason || body.duplicate_override_reason || '').trim();
  if (duplicateConflicts.length > 0 && cleanDupOverride.length < 5) {
    return {
      ok: false,
      statusCode: 409,
      payload: {
        error: `Duplicate Therapy Warning: ${duplicateConflicts.join('; ')}. Provide clinical duplicate-therapy justification (min 5 chars) to proceed.`,
        duplicateConflicts,
      },
    };
  }

  const rxNumber = await nextSequence('RX');
  const today = await getClinicToday();
  const phmCfgRow = await queryOne<{ setting_value: string }>(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'pharmacy_config_json'"
  );
  let validityDays = 30;
  if (phmCfgRow?.setting_value) {
    try {
      validityDays = Number(JSON.parse(phmCfgRow.setting_value).prescriptionValidityDays || 30);
    } catch {
      validityDays = 30;
    }
  }
  const expDt = new Date(`${today}T00:00:00Z`);
  expDt.setUTCDate(expDt.getUTCDate() + validityDays);
  const rxExpiry = expDt.toISOString().slice(0, 10);
  const syncToMar = Boolean(body.sync_to_mar ?? (rawType === 'INPATIENT' && admissionId));
  const combinedNotes = [
    body.notes ? String(body.notes).trim() : '',
    cleanDupOverride ? `[Dup-Therapy Override: ${cleanDupOverride}]` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const rxId = await withTransaction(async () => {
    const rxRes = await execute(
      `INSERT INTO prescriptions (
        prescription_number, prescription_type, visit_id, admission_id, bed_id, patient_id, doctor_id,
        invoice_id, status, expiry_date, allergy_override_reason, notes
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'awaiting_stock_check', ?, ?, ?)`,
      [
        rxNumber,
        rawType,
        visitId || null,
        admissionId || null,
        bedId || null,
        patientId,
        req.user!.id,
        rxExpiry,
        allergyConflicts.length > 0 ? cleanOverrideReason : null,
        combinedNotes || null,
      ]
    );

    const scheduleByFreq: Record<string, string[]> = {
      OD: ['08:00'],
      BID: ['08:00', '20:00'],
      TID: ['08:00', '14:00', '20:00'],
      QID: ['06:00', '12:00', '18:00', '23:00'],
      STAT: [new Date().toISOString().slice(11, 16)],
      PRN: ['PRN'],
    };

    for (const it of normalizedItems) {
      const med = medMap.get(Number(it.medicine_id))!;
      const qty = Math.max(1, Math.floor(Number(it.quantity)));
      const dur = Math.max(1, Math.floor(Number(it.duration_days || 5)));
      const route = String(it.route || 'Oral').trim();
      const freq = String(it.frequency).trim();
      const dose = String(it.dosage).trim();
      const startAt = it.start_at ? String(it.start_at).trim() : null;
      const prnCondition = it.prn_condition ? String(it.prn_condition).trim() : null;
      const stopReviewAt = it.stop_review_at ? String(it.stop_review_at).trim() : null;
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
          rxRes.insertId,
          med.id,
          brandMaster?.master_id ?? null,
          dose,
          freq,
          dur,
          qty,
          qty,
          unitPrice,
          route,
          it.instructions ? String(it.instructions).trim() : null,
          startAt,
          prnCondition,
          stopReviewAt,
        ]
      );

      if (syncToMar && admissionId && rawType === 'INPATIENT') {
        const medDisplayName = med.medicine_name || `${med.generic_name} ${med.strength}`;
        const isPrn = freq.toUpperCase() === 'PRN' || Boolean(prnCondition);
        const slots = isPrn ? ['PRN'] : scheduleByFreq[freq.toUpperCase()] || ['08:00'];
        const moRes = await execute(
          `INSERT INTO medication_orders (
            admission_id, patient_id, medicine_id, medicine_name, dose, route, frequency,
            prn, prn_condition, start_at, stop_review_at, prescription_id, ordered_by, status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?, ?, ?, 'active')`,
          [
            admissionId,
            patientId,
            med.id,
            medDisplayName,
            dose,
            route,
            freq,
            isPrn ? 1 : 0,
            prnCondition,
            startAt,
            stopReviewAt,
            rxRes.insertId,
            req.user!.id,
          ]
        );
        for (const slot of slots) {
          await execute(
            "INSERT INTO medication_administrations (admission_id, patient_id, medication_order_id, medicine_name, dose, scheduled_time, status) VALUES (?, ?, ?, ?, ?, ?, 'due')",
            [admissionId, patientId, moRes.insertId, medDisplayName, `${dose} (${route})`, slot]
          );
        }
      }
    }

    if (visitId && rawType === 'OUTPATIENT') {
      await execute(
        "UPDATE visits SET workflow_stage = CASE WHEN workflow_stage = 'awaiting_diagnostics' THEN workflow_stage ELSE 'awaiting_pharmacy' END WHERE id = ?",
        [visitId]
      );
    }

    await createNotification({
      targetRole: 'PHA',
      title: `${rawType} e-Prescription Stock Check Required`,
      message: `New ${rawType} Rx ${rxNumber}${wardBedLabel ? ` (${wardBedLabel})` : ''} · ${normalizedItems.length} item${normalizedItems.length > 1 ? 's' : ''} awaiting pharmacy stock check.`,
      severity: allergyConflicts.length > 0 || duplicateConflicts.length > 0 ? 'warning' : 'info',
      entityType: 'prescription',
      entityId: rxRes.insertId,
    });

    await writeAuditLog({
      user: req.user,
      action: 'prescription.create',
      entityType: 'prescription',
      entityId: rxRes.insertId,
      patientId,
      reason: cleanOverrideReason || cleanDupOverride || null,
      after: {
        prescriptionNumber: rxNumber,
        prescriptionType: rawType,
        admissionId,
        bedId,
        itemCount: normalizedItems.length,
        medicines: normalizedItems.map((it) => ({ name: medMap.get(Number(it.medicine_id))!.generic_name, quantity: Number(it.quantity) })),
        allergyConflicts,
        duplicateConflicts,
        syncToMar,
        status: 'awaiting_stock_check',
      },
      req,
    });

    return rxRes.insertId;
  });

  broadcastClinicEvent('pharmacy:updated', { visitId, admissionId, prescriptionId: rxId });
  if (visitId) broadcastClinicEvent('visit:updated', { visitId });
  return {
    ok: true,
    statusCode: 201,
    payload: {
      id: rxId,
      prescriptionNumber: rxNumber,
      prescriptionType: rawType,
      status: 'awaiting_stock_check',
      patientAllergies: patient?.allergies,
      duplicateWarningsAck: duplicateConflicts,
    },
  };
}
