import { type Response } from 'express';
import { execute, nextSequence, nowSql, query, queryOne, withTransaction } from '../db.ts';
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
  getClinicSettings,
  getClinicToday,
  postJournalEntry,
  postInvoiceAccrualJE,
  createNotification,
  createStructuredPrescription,
  cur,
} from './shared.ts';

const router = createAsyncRouter();

// Moves unused patient deposits onto one self-pay invoice (oldest deposit first).
// Runs inside the caller's transaction. Returns the amount applied.
async function applyDepositsToInvoice(invoiceId: number, userId: number): Promise<number> {
  const inv = await queryOne<{ id: number; invoice_number: string; patient_id: number | null; payer_type: string; total_amount: number; paid_amount: number; status: string }>(
    'SELECT id, invoice_number, patient_id, payer_type, total_amount, paid_amount, status FROM invoices WHERE id = ?',
    [invoiceId]
  );
  if (!inv || !inv.patient_id || inv.payer_type !== 'self-pay' || !['unpaid', 'partial'].includes(inv.status)) return 0;
  let remDue = Number((Number(inv.total_amount) - Number(inv.paid_amount)).toFixed(2));
  if (remDue <= 0) return 0;
  const activeDeps = await query<{ id: number; remaining_amount: number }>(
    "SELECT id, remaining_amount FROM patient_deposits WHERE patient_id = ? AND status = 'active' AND remaining_amount > 0 ORDER BY id ASC",
    [inv.patient_id]
  );
  let applied = 0;
  for (const dep of activeDeps) {
    if (remDue <= 0) break;
    const take = Number(Math.min(remDue, Number(dep.remaining_amount)).toFixed(2));
    const depLeft = Number((Number(dep.remaining_amount) - take).toFixed(2));
    await execute("UPDATE patient_deposits SET remaining_amount = ?, status = CASE WHEN ? <= 0 THEN 'applied' ELSE 'active' END WHERE id = ?", [
      depLeft,
      depLeft,
      dep.id,
    ]);
    applied = Number((applied + take).toFixed(2));
    remDue = Number((remDue - take).toFixed(2));
  }
  if (applied <= 0) return 0;
  const newPaid = Number((Number(inv.paid_amount) + applied).toFixed(2));
  await execute('UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?', [
    newPaid,
    newPaid >= Number(inv.total_amount) - 0.01 ? 'paid' : 'partial',
    inv.id,
  ]);
  await postJournalEntry({
    sourceType: 'deposit_apply',
    sourceId: inv.id,
    description: `Deposit applied to ${inv.invoice_number}`,
    postedBy: userId,
    lines: [
      { accountCode: '2010', debit: applied, memo: inv.invoice_number },
      { accountCode: '1150', credit: applied, memo: 'Receivable offset' },
    ],
  });
  return applied;
}

type BedAccrualResult =
  | { ok: true; invoiceNumber: string | null; daysToBill: number; total: number; depositApplied: number }
  | { ok: false; error: string; httpStatus: number };

// Runs inside the caller's transaction. Posts unbilled (or requested) bed days as one invoice.
async function accrueBedCharges(
  admId: number,
  requestedDays: number | null,
  req: AuthRequest,
  opts: { onlyUnbilled?: boolean } = {}
): Promise<BedAccrualResult> {
  const adm = await queryOne<{
    id: number;
    admission_number: string;
    patient_id: number;
    visit_id: number | null;
    status: string;
    bed_days_billed: number;
    admitted_at: string;
    daily_tariff: number;
    ward_name: string;
    patient_type: string;
    payer_name: string | null;
    bill_status: string;
  }>(
    `SELECT a.*, w.daily_tariff, w.name AS ward_name, p.patient_type, p.payer_name
     FROM admissions a
     INNER JOIN wards w ON w.id = a.ward_id
     INNER JOIN patients p ON p.id = a.patient_id
     WHERE a.id = ?`,
    [admId]
  );
  if (!adm) return { ok: false as const, error: 'Admission not found', httpStatus: 404 };
  if (adm.status === 'discharged' || (adm.bill_status || 'open') !== 'open') {
    return { ok: false as const, error: 'Cannot add bed charges after the ward has submitted the discharge bill.', httpStatus: 409 };
  }

  const daysStayed = Math.max(1, Math.ceil((Date.now() - new Date(adm.admitted_at).getTime()) / 86400000));
  const defaultUnbilled = Math.max(1, daysStayed - Number(adm.bed_days_billed || 0));
  const daysToBill = requestedDays && requestedDays > 0 ? requestedDays : defaultUnbilled;
  if (opts.onlyUnbilled && daysStayed - Number(adm.bed_days_billed || 0) <= 0) {
    return { ok: true as const, invoiceNumber: null, daysToBill: 0, total: 0, depositApplied: 0 };
  }

  const total = adm.patient_type === 'exempt' ? 0 : Number((daysToBill * Number(adm.daily_tariff)).toFixed(2));
  const invNum = await nextSequence('INV');
  const baseStatus =
    adm.patient_type === 'insurance' || adm.patient_type === 'credit'
      ? 'credit_billed'
      : adm.patient_type === 'exempt'
        ? 'paid'
        : 'unpaid';

  const invRes = await execute(
    `INSERT INTO invoices (invoice_number, patient_id, visit_id, admission_id, payer_type, payer_name, subtotal, discount_amount, total_amount, paid_amount, status, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    [
      invNum,
      adm.patient_id,
      adm.visit_id,
      adm.id,
      adm.patient_type,
      adm.payer_name,
      total,
      total,
      baseStatus === 'paid' ? total : 0,
      baseStatus,
      `Inpatient bed tariff (${adm.admission_number})`,
      req.user!.id,
    ]
  );
  await execute(
    "INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, 'IPD-BED', ?, 'bed', ?, ?, ?)",
    [invRes.insertId, `${adm.ward_name} Bed Stay (${daysToBill} day${daysToBill > 1 ? 's' : ''})`, daysToBill, adm.daily_tariff, total]
  );

  if (total > 0) {
    await postInvoiceAccrualJE({
      invoiceId: invRes.insertId,
      invoiceNumber: invNum,
      payerType: adm.patient_type,
      totalAmount: total,
      postedBy: req.user!.id,
      sourceType: 'ipd_bed',
      description: `Inpatient bed charge ${adm.admission_number} (${daysToBill}d)`,
    });
  }
  const depositApplied = baseStatus === 'unpaid' ? await applyDepositsToInvoice(invRes.insertId, req.user!.id) : 0;

  await execute('UPDATE admissions SET bed_days_billed = bed_days_billed + ?, last_bed_billed_at = ? WHERE id = ?', [
    daysToBill,
    nowSql(),
    admId,
  ]);

  await writeAuditLog({
    user: req.user,
    action: 'ipd.bed.bill',
    entityType: 'admission',
    entityId: admId,
    patientId: adm.patient_id,
    after: { invoiceNumber: invNum, daysToBill, total, depositApplied },
    req,
  });

  return { ok: true as const, invoiceNumber: invNum, daysToBill, total, depositApplied };
}

// ---------------------------------------------------------------------------
// Inpatient deposit billing
//   1. Estimate + deposit at admission (bed assignment waits for the deposit on self-pay).
//   2. Ward charges (bed days, ward-stock supplies and medicines) draw on the deposit.
//   3. At discharge the ward submits the bill list, the accountant reconciles it against
//      the deposit and finalizes it, and the cashier collects the shortfall or refunds the excess.
// ---------------------------------------------------------------------------
const WARD_STOCK_LOCATION = 'ward';

async function admissionDepositCover(admissionId: number, patientId: number): Promise<number> {
  const linked = await queryOne<{ total: number }>(
    'SELECT COALESCE(SUM(amount), 0) AS total FROM patient_deposits WHERE admission_id = ?',
    [admissionId]
  );
  const unlinked = await queryOne<{ total: number }>(
    "SELECT COALESCE(SUM(remaining_amount), 0) AS total FROM patient_deposits WHERE patient_id = ? AND admission_id IS NULL AND status = 'active'",
    [patientId]
  );
  return Number((Number(linked?.total || 0) + Number(unlinked?.total || 0)).toFixed(2));
}

async function buildAdmissionBill(admissionId: number) {
  const adm = await queryOne<Record<string, unknown>>(
    `SELECT a.*, p.mrn, p.first_name, p.last_name, p.patient_type, p.payer_name,
            w.name AS ward_name, w.daily_tariff, b.bed_number, b.room_number,
            us.full_name AS bill_submitted_by_name, uf.full_name AS bill_finalized_by_name, ur.full_name AS bill_refunded_by_name,
            dr.name AS deposit_rule_name
     FROM admissions a
     LEFT JOIN ipd_deposit_rules dr ON dr.id = a.deposit_rule_id
     INNER JOIN patients p ON p.id = a.patient_id
     INNER JOIN wards w ON w.id = a.ward_id
     LEFT JOIN beds b ON b.id = a.bed_id
     LEFT JOIN users us ON us.id = a.bill_submitted_by
     LEFT JOIN users uf ON uf.id = a.bill_finalized_by
     LEFT JOIN users ur ON ur.id = a.bill_refunded_by
     WHERE a.id = ?`,
    [admissionId]
  );
  if (!adm) return null;
  const patientId = Number(adm.patient_id);
  // The bill list is every invoice raised during the stay, plus any older bill still open.
  const invoices = await query<Record<string, unknown>>(
    `SELECT i.*, CASE WHEN i.admission_id = ? OR (i.admission_id IS NULL AND i.created_at >= ?) THEN 0 ELSE 1 END AS before_admission
     FROM invoices i
     WHERE i.patient_id = ? AND i.status <> 'voided'
       AND (i.admission_id = ? OR (i.admission_id IS NULL AND i.created_at >= ?) OR i.status IN ('unpaid','partial'))
     ORDER BY i.id ASC`,
    [admissionId, adm.admitted_at, patientId, admissionId, adm.admitted_at]
  );
  if (invoices.length > 0) {
    const ids = invoices.map((i) => i.id);
    const items = await query<Record<string, unknown>>(
      `SELECT * FROM invoice_items WHERE invoice_id IN (${ids.map(() => '?').join(',')}) ORDER BY id ASC`,
      ids
    );
    const byInv = new Map<number, Record<string, unknown>[]>();
    for (const it of items) {
      const k = Number(it.invoice_id);
      if (!byInv.has(k)) byInv.set(k, []);
      byInv.get(k)!.push(it);
    }
    for (const inv of invoices) inv.items = byInv.get(Number(inv.id)) || [];
  }
  const deposits = await query<Record<string, unknown>>(
    `SELECT pd.*, u.full_name AS collected_by_name
     FROM patient_deposits pd LEFT JOIN users u ON u.id = pd.collected_by
     WHERE pd.admission_id = ? OR (pd.patient_id = ? AND pd.status = 'active')
     ORDER BY pd.id ASC`,
    [admissionId, patientId]
  );

  const round = (n: number) => Number(n.toFixed(2));
  let billed = 0;
  let paid = 0;
  let selfPayOutstanding = 0;
  let payerBilled = 0;
  for (const inv of invoices) {
    const total = Number(inv.total_amount || 0);
    const paidAmt = Number(inv.paid_amount || 0);
    billed += total;
    paid += Math.min(paidAmt, total);
    if (inv.status === 'credit_billed') payerBilled += total;
    if ((inv.status === 'unpaid' || inv.status === 'partial') && inv.payer_type === 'self-pay') {
      selfPayOutstanding += Math.max(0, total - paidAmt);
    }
  }
  const depositCollected = deposits.filter((d) => Number(d.admission_id) === admissionId).reduce((s, d) => s + Number(d.amount || 0), 0);
  const depositAvailable = deposits.filter((d) => d.status === 'active').reduce((s, d) => s + Number(d.remaining_amount || 0), 0);

  const billFrozen = String(adm.bill_status || 'open') !== 'open';
  const endRef = billFrozen && adm.bill_submitted_at ? String(adm.bill_submitted_at) : adm.discharged_at ? String(adm.discharged_at) : null;
  const endMs = endRef ? new Date(endRef).getTime() : Date.now();
  const daysStayed = Math.max(1, Math.ceil((endMs - new Date(String(adm.admitted_at)).getTime()) / 86400000));
  const unbilledDays = billFrozen ? 0 : Math.max(0, daysStayed - Number(adm.bed_days_billed || 0));
  const unbilledBedEstimate = adm.patient_type === 'exempt' ? 0 : round(unbilledDays * Number(adm.daily_tariff || 0));

  const net = round(selfPayOutstanding + unbilledBedEstimate - depositAvailable);
  return {
    admission: adm,
    invoices,
    deposits,
    totals: {
      estimated_total: round(Number(adm.estimated_total || 0)),
      deposit_required: round(Number(adm.deposit_required || 0)),
      deposit_collected: round(depositCollected),
      deposit_available: round(depositAvailable),
      billed: round(billed),
      paid: round(paid),
      payer_billed: round(payerBilled),
      self_pay_outstanding: round(selfPayOutstanding),
      days_stayed: daysStayed,
      unbilled_days: unbilledDays,
      unbilled_bed_estimate: unbilledBedEstimate,
      balance_due: net > 0 ? net : 0,
      refund_due: net < 0 ? -net : 0,
      over_estimate: Number(adm.estimated_total || 0) > 0 && billed + unbilledBedEstimate > Number(adm.estimated_total || 0),
    },
  };
}

interface DepositRule {
  id: number;
  name: string;
  rule_type: 'percent' | 'fixed';
  value: number;
  description: string | null;
  active: number;
}

function depositFromRule(rule: DepositRule, estimate: number): number {
  const v = Number(rule.value || 0);
  const amt = rule.rule_type === 'percent' ? (estimate * v) / 100 : v;
  return Number(amt.toFixed(2));
}

function cleanDepositRule(body: Record<string, unknown>): { ok: true; name: string; ruleType: 'percent' | 'fixed'; value: number; description: string | null; active: number } | { ok: false; error: string } {
  const name = String(body.name || '').trim();
  const ruleType = String(body.rule_type || '');
  const value = Number(body.value);
  if (name.length < 2) return { ok: false, error: 'Give the procedure or admission type a name.' };
  if (ruleType !== 'percent' && ruleType !== 'fixed') return { ok: false, error: 'Rule type must be percent or fixed.' };
  if (!Number.isFinite(value) || value <= 0) return { ok: false, error: 'The rule value must be greater than zero.' };
  if (ruleType === 'percent' && value > 100) return { ok: false, error: 'A percentage cannot be more than 100.' };
  return {
    ok: true,
    name: name.slice(0, 140),
    ruleType,
    value: Number(value.toFixed(2)),
    description: body.description ? String(body.description).trim().slice(0, 250) : null,
    active: body.active === false || body.active === 0 ? 0 : 1,
  };
}

type WardChargeResult =
  | { ok: true; invoiceNumber: string; total: number; depositApplied: number; lines: Array<{ item: string; quantity: number; lineTotal: number }> }
  | { ok: false; error: string; httpStatus: number };

// Runs inside the caller's transaction. Takes items from ward stock (FEFO) and bills them to the admission.
async function postWardCharge(
  admId: number,
  rawItems: Array<{ item_id: unknown; quantity: unknown }>,
  note: string | null,
  req: AuthRequest,
  marId: number | null = null
): Promise<WardChargeResult> {
  const adm = await queryOne<{ id: number; admission_number: string; patient_id: number; visit_id: number | null; status: string; bill_status: string; patient_type: string; payer_name: string | null }>(
    `SELECT a.id, a.admission_number, a.patient_id, a.visit_id, a.status, a.bill_status, p.patient_type, p.payer_name
     FROM admissions a INNER JOIN patients p ON p.id = a.patient_id WHERE a.id = ?`,
    [admId]
  );
  if (!adm) return { ok: false, error: 'Admission not found.', httpStatus: 404 };
  if (!['admitted', 'discharge_ordered'].includes(adm.status)) {
    return { ok: false, error: `Ward charges need an admitted patient (current: ${adm.status}).`, httpStatus: 409 };
  }
  if ((adm.bill_status || 'open') !== 'open') {
    return { ok: false, error: 'The discharge bill has already been submitted; ask Finance to send it back to add charges.', httpStatus: 409 };
  }
  const items: Array<{ itemId: number; qty: number }> = [];
  for (const r of rawItems) {
    const itemId = Number(r?.item_id);
    const qty = Number(r?.quantity);
    if (!Number.isInteger(itemId) || !Number.isInteger(qty) || qty <= 0) {
      return { ok: false, error: 'Each charge line needs an item and a whole, positive quantity.', httpStatus: 400 };
    }
    items.push({ itemId, qty });
  }
  if (items.length === 0) return { ok: false, error: 'At least one item is required.', httpStatus: 400 };

  const today = await getClinicToday();
  const isExempt = adm.patient_type === 'exempt';
  const baseStatus = adm.patient_type === 'insurance' || adm.patient_type === 'credit' ? 'credit_billed' : isExempt ? 'paid' : 'unpaid';
  const invNum = await nextSequence('INV');
  const invRes = await execute(
    `INSERT INTO invoices (invoice_number, patient_id, visit_id, admission_id, payer_type, payer_name, subtotal, discount_amount, total_amount, paid_amount, status, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?)`,
    [invNum, adm.patient_id, adm.visit_id, adm.id, adm.patient_type, adm.payer_name, baseStatus, `Ward charges (${adm.admission_number})${note ? `: ${note.slice(0, 120)}` : ''}`, req.user!.id]
  );
  const invoiceId = invRes.insertId;
  let invoiceTotal = 0;
  let costTotal = 0;
  const lines: Array<{ item: string; quantity: number; lineTotal: number }> = [];

  for (const it of items) {
    const item = await queryOne<{ id: number; code: string; name: string; category: string | null; medicine_id: number | null; selling_price: number | null }>(
      'SELECT id, code, name, category, medicine_id, selling_price FROM store_items WHERE id = ?',
      [it.itemId]
    );
    if (!item) return { ok: false, error: `Store item #${it.itemId} not found.`, httpStatus: 404 };
    const batches = await query<{ id: number; batch_number: string; qty_on_hand: number; unit_cost: number; unit_selling_price: number | null }>(
      `SELECT id, batch_number, qty_on_hand, unit_cost, unit_selling_price FROM stock_batches
       WHERE item_id = ? AND location = ? AND status = 'active' AND qty_on_hand > 0 AND (expiry_date IS NULL OR expiry_date >= ?)
       ORDER BY COALESCE(expiry_date, '9999-12-31') ASC, id ASC`,
      [item.id, WARD_STOCK_LOCATION, today]
    );
    const avail = batches.reduce((s, b) => s + Number(b.qty_on_hand), 0);
    if (avail < it.qty) {
      return { ok: false, error: `Not enough ${item.name} in ward stock (available ${avail}, needed ${it.qty}). Requisition more from Main Store.`, httpStatus: 409 };
    }
    let need = it.qty;
    let lineTotal = 0;
    for (const b of batches) {
      if (need <= 0) break;
      const take = Math.min(need, Number(b.qty_on_hand));
      const upd = await execute(
        "UPDATE stock_batches SET qty_on_hand = qty_on_hand - ?, status = CASE WHEN qty_on_hand - ? <= 0 THEN 'depleted' ELSE 'active' END WHERE id = ? AND qty_on_hand >= ?",
        [take, take, b.id, take]
      );
      if (upd.affectedRows === 0) return { ok: false, error: `Ward stock changed for ${item.name}; try again.`, httpStatus: 409 };
      const unitCost = Number(b.unit_cost || 0);
      const unitPrice = Number(b.unit_selling_price || 0) > 0 ? Number(b.unit_selling_price) : Number(item.selling_price || 0);
      if (unitPrice <= 0) {
        return { ok: false, error: `${item.name} has no selling price. Ask the store to set one before charging it.`, httpStatus: 409 };
      }
      const cost = Number((take * unitCost).toFixed(2));
      costTotal = Number((costTotal + cost).toFixed(2));
      lineTotal = Number((lineTotal + take * unitPrice).toFixed(2));
      await execute(
        `INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, created_by)
         VALUES (?, ?, ?, 'ipd_charge', ?, ?, ?, 'invoice', ?, ?)`,
        [item.id, b.id, WARD_STOCK_LOCATION, -take, unitCost, cost, invoiceId, req.user!.id]
      );
      need -= take;
    }
    const billedLine = isExempt ? 0 : lineTotal;
    const category = item.medicine_id || (item.category || '').toLowerCase() === 'medicine' ? 'pharmacy' : 'nursing';
    await execute(
      'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [invoiceId, item.code, `${item.name}${marId ? ' (MAR dose)' : ''}`, category, it.qty, Number((billedLine / it.qty).toFixed(2)), billedLine]
    );
    invoiceTotal = Number((invoiceTotal + billedLine).toFixed(2));
    lines.push({ item: item.name, quantity: it.qty, lineTotal: billedLine });
  }

  await execute('UPDATE invoices SET subtotal = ?, total_amount = ?, paid_amount = ? WHERE id = ?', [
    invoiceTotal,
    invoiceTotal,
    baseStatus === 'paid' ? invoiceTotal : 0,
    invoiceId,
  ]);
  if (costTotal > 0) {
    await postJournalEntry({
      sourceType: 'ipd_charge_cogs',
      sourceId: invoiceId,
      description: `Ward stock used for ${adm.admission_number} (${invNum})`,
      postedBy: req.user!.id,
      lines: [
        { accountCode: '5010', debit: costTotal, memo: invNum },
        { accountCode: '1200', credit: costTotal, memo: 'Ward stock issued to patient' },
      ],
    });
  }
  if (invoiceTotal > 0) {
    await postInvoiceAccrualJE({
      invoiceId,
      invoiceNumber: invNum,
      payerType: adm.patient_type,
      totalAmount: invoiceTotal,
      postedBy: req.user!.id,
      sourceType: 'ipd_charge',
      description: `Ward charges ${adm.admission_number}`,
    });
  }
  const depositApplied = baseStatus === 'unpaid' ? await applyDepositsToInvoice(invoiceId, req.user!.id) : 0;
  await writeAuditLog({
    user: req.user,
    action: 'ipd.charge.post',
    entityType: 'admission',
    entityId: adm.id,
    patientId: adm.patient_id,
    after: { invoiceNumber: invNum, total: invoiceTotal, depositApplied, lines, marId },
    req,
  });
  return { ok: true, invoiceNumber: invNum, total: invoiceTotal, depositApplied, lines };
}

// ---------------------------------------------------------------------------
// INPATIENT (IPD) WARDS, BED BOARD, ADMISSIONS, MAR, BED BILLING & DEPOSITS
// ---------------------------------------------------------------------------
router.get('/ipd/overview', requireAuth, requirePermission('ipd.admission.read'), async (req: AuthRequest, res: Response) => {
  const doctorScoped = isDoctorOnly(req.user!);
  const wardFilter = req.query.ward_id ? Number(req.query.ward_id) : null;
  const statusFilter = req.query.status ? String(req.query.status).trim() : null;
  const bedStatusFilter = req.query.bed_status ? String(req.query.bed_status).trim() : null;
  const acuityFilter = req.query.acuity ? String(req.query.acuity).trim() : null;
  const search = req.query.q ? `%${String(req.query.q).trim().toLowerCase()}%` : null;

  const admConditions: string[] = [];
  const admParams: unknown[] = [];
  if (doctorScoped) {
    admConditions.push('(a.admitting_doctor_id = ? OR a.attending_doctor_id = ?)');
    admParams.push(req.user!.id, req.user!.id);
  } else if (req.query.mine === 'true') {
    admConditions.push('(a.admitting_doctor_id = ? OR a.attending_doctor_id = ?)');
    admParams.push(req.user!.id, req.user!.id);
  }
  if (wardFilter) {
    admConditions.push('a.ward_id = ?');
    admParams.push(wardFilter);
  }
  if (statusFilter && statusFilter !== 'all') {
    admConditions.push('a.status = ?');
    admParams.push(statusFilter);
  }
  if (bedStatusFilter && bedStatusFilter !== 'all') {
    admConditions.push('b.status = ?');
    admParams.push(bedStatusFilter);
  }
  if (acuityFilter && acuityFilter !== 'all') {
    admConditions.push("COALESCE(a.acuity_level, 'stable') = ?");
    admParams.push(acuityFilter);
  }
  if (search) {
    admConditions.push(
      "(LOWER(p.first_name || ' ' || p.last_name) LIKE ? OR LOWER(p.mrn) LIKE ? OR LOWER(a.admission_number) LIKE ? OR LOWER(COALESCE(b.bed_number, '')) LIKE ? OR LOWER(COALESCE(b.room_number, '')) LIKE ?)"
    );
    admParams.push(search, search, search, search, search);
  }
  const admWhere = admConditions.length > 0 ? `WHERE ${admConditions.join(' AND ')}` : '';

  const [wards, beds, admissions, mar, deposits, admInvoices, doctors] = await Promise.all([
    query('SELECT * FROM wards ORDER BY id ASC'),
    query(
      `SELECT b.*, w.code AS ward_code, w.name AS ward_name, w.daily_tariff,
              a.id AS admission_id, a.admission_number, a.acuity_level, p.mrn, p.first_name, p.last_name
       FROM beds b
       INNER JOIN wards w ON w.id = b.ward_id
       LEFT JOIN admissions a ON a.bed_id = b.id AND a.status IN ('admitted','discharge_ordered','cleared')
       LEFT JOIN patients p ON p.id = a.patient_id
       ORDER BY w.id ASC, b.bed_number ASC`
    ),
    query<Record<string, unknown>>(
      `SELECT a.*, p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.allergies, p.chronic_conditions, p.patient_type,
              w.name AS ward_name, w.daily_tariff, b.room_number, b.bed_number, b.status AS bed_status,
              u_adm.full_name AS doctor_name,
              COALESCE(u_att.full_name, u_adm.full_name) AS attending_doctor_name,
              (SELECT COUNT(*) FROM medication_orders mo WHERE mo.admission_id = a.id AND mo.status = 'active') AS active_med_count,
              (SELECT wr.created_at FROM ward_rounds wr WHERE wr.admission_id = a.id ORDER BY wr.id DESC LIMIT 1) AS last_round_at,
              (SELECT wr.condition_status FROM ward_rounds wr WHERE wr.admission_id = a.id ORDER BY wr.id DESC LIMIT 1) AS last_round_condition,
              (SELECT v.bp_systolic FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_bp_systolic,
              (SELECT v.bp_diastolic FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_bp_diastolic,
              (SELECT v.temperature FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_temperature,
              (SELECT v.spo2 FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_spo2,
              (SELECT v.pulse FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_pulse,
              (SELECT v.early_warning_flag FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_early_warning
       FROM admissions a
       INNER JOIN patients p ON p.id = a.patient_id
       INNER JOIN wards w ON w.id = a.ward_id
       LEFT JOIN beds b ON b.id = a.bed_id
       INNER JOIN users u_adm ON u_adm.id = a.admitting_doctor_id
       LEFT JOIN users u_att ON u_att.id = a.attending_doctor_id
       ${admWhere}
       ORDER BY CASE WHEN a.status IN ('admitted','discharge_ordered') THEN 0 WHEN a.status = 'ordered' THEN 1 ELSE 2 END, a.id DESC LIMIT 50`,
      admParams
    ),
    query(
      `SELECT ma.*, p.mrn, p.first_name, p.last_name, a.admission_number, b.room_number, b.bed_number
       FROM medication_administrations ma
       INNER JOIN admissions a ON a.id = ma.admission_id
       INNER JOIN patients p ON p.id = ma.patient_id
       LEFT JOIN beds b ON b.id = a.bed_id
       WHERE a.status IN ('admitted','discharge_ordered')${doctorScoped ? ' AND (a.admitting_doctor_id = ? OR a.attending_doctor_id = ?)' : ''}
       ORDER BY ma.id DESC LIMIT 60`,
      doctorScoped ? [req.user!.id, req.user!.id] : []
    ),
    query<{ patient_id: number; remaining_amount: number }>(
      "SELECT patient_id, remaining_amount FROM patient_deposits WHERE status = 'active' AND remaining_amount > 0"
    ),
    query<{ patient_id: number; total_amount: number; paid_amount: number; status: string }>(
      "SELECT patient_id, total_amount, paid_amount, status FROM invoices WHERE status IN ('unpaid','partial')"
    ),
    query(
      `SELECT DISTINCT u.id, u.full_name, u.specialty,
              COALESCE(he.department_name, d.name, u.specialty) AS department
       FROM users u
       INNER JOIN user_roles ur ON ur.user_id = u.id
       INNER JOIN roles r ON r.id = ur.role_id
       LEFT JOIN departments d ON d.id = u.department_id
       LEFT JOIN hr_employees he ON he.user_id = u.id
       WHERE r.code = 'DOC' AND u.active = 1
       ORDER BY u.full_name ASC`
    ),
  ]);

  const depByPatient = new Map<number, number>();
  for (const d of deposits) {
    depByPatient.set(d.patient_id, (depByPatient.get(d.patient_id) || 0) + Number(d.remaining_amount));
  }
  const unpaidByPatient = new Map<number, number>();
  for (const inv of admInvoices) {
    const bal = Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount));
    unpaidByPatient.set(inv.patient_id, (unpaidByPatient.get(inv.patient_id) || 0) + bal);
  }

  const nowMs = Date.now();
  for (const adm of admissions) {
    const startMs = new Date(String(adm.admitted_at)).getTime();
    const endMs = adm.discharged_at ? new Date(String(adm.discharged_at)).getTime() : nowMs;
    const daysStayed = Math.max(1, Math.ceil((endMs - startMs) / 86400000));
    const billedDays = Number(adm.bed_days_billed || 0);
    const unbilledDays = Math.max(0, daysStayed - billedDays);
    adm.days_stayed = daysStayed;
    adm.unbilled_days = unbilledDays;
    adm.unbilled_bed_estimate = Number((unbilledDays * Number(adm.daily_tariff || 0)).toFixed(2));
    adm.deposit_balance = Number((depByPatient.get(Number(adm.patient_id)) || 0).toFixed(2));
    adm.outstanding_invoices = Number((unpaidByPatient.get(Number(adm.patient_id)) || 0).toFixed(2));
  }

  res.json({ wards, beds, admissions, mar, doctors, isDoctorScoped: doctorScoped });
});

router.get('/ipd/doctor-roster', requireAuth, requirePermission('ipd.admission.read'), async (req: AuthRequest, res: Response) => {
  const wardFilter = req.query.ward_id ? Number(req.query.ward_id) : null;
  const acuityFilter = req.query.acuity ? String(req.query.acuity).trim() : null;
  const statusFilter = req.query.status ? String(req.query.status).trim() : null;
  const search = req.query.q ? `%${String(req.query.q).trim().toLowerCase()}%` : null;

  const conds: string[] = ["a.status IN ('ordered','admitted','discharge_ordered','cleared')"];
  const params: unknown[] = [];
  if (isDoctorOnly(req.user!) || req.query.mine === 'true') {
    conds.push('(a.admitting_doctor_id = ? OR a.attending_doctor_id = ?)');
    params.push(req.user!.id, req.user!.id);
  }
  if (wardFilter) {
    conds.push('a.ward_id = ?');
    params.push(wardFilter);
  }
  if (acuityFilter && acuityFilter !== 'all') {
    conds.push("COALESCE(a.acuity_level, 'stable') = ?");
    params.push(acuityFilter);
  }
  if (statusFilter && statusFilter !== 'all') {
    conds.push('a.status = ?');
    params.push(statusFilter);
  }
  if (search) {
    conds.push(
      "(LOWER(p.first_name || ' ' || p.last_name) LIKE ? OR LOWER(p.mrn) LIKE ? OR LOWER(a.admission_number) LIKE ? OR LOWER(COALESCE(b.bed_number, '')) LIKE ?)"
    );
    params.push(search, search, search, search);
  }

  const roster = await query<Record<string, unknown>>(
    `SELECT a.*, p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.allergies, p.chronic_conditions,
            w.name AS ward_name, w.code AS ward_code, b.room_number, b.bed_number, b.status AS bed_status,
            u_adm.full_name AS admitting_doctor_name,
            COALESCE(u_att.full_name, u_adm.full_name) AS attending_doctor_name,
            (SELECT wr.created_at FROM ward_rounds wr WHERE wr.admission_id = a.id ORDER BY wr.id DESC LIMIT 1) AS last_round_at,
            (SELECT wr.condition_status FROM ward_rounds wr WHERE wr.admission_id = a.id ORDER BY wr.id DESC LIMIT 1) AS last_round_condition,
            (SELECT COUNT(*) FROM medication_orders mo WHERE mo.admission_id = a.id AND mo.status = 'active') AS active_med_count,
            (SELECT v.bp_systolic FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_bp_systolic,
            (SELECT v.bp_diastolic FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_bp_diastolic,
            (SELECT v.temperature FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_temperature,
            (SELECT v.spo2 FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_spo2,
            (SELECT v.pulse FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_pulse,
            (SELECT v.early_warning_flag FROM vitals v WHERE v.admission_id = a.id ORDER BY v.id DESC LIMIT 1) AS latest_early_warning
     FROM admissions a
     INNER JOIN patients p ON p.id = a.patient_id
     INNER JOIN wards w ON w.id = a.ward_id
     LEFT JOIN beds b ON b.id = a.bed_id
     INNER JOIN users u_adm ON u_adm.id = a.admitting_doctor_id
     LEFT JOIN users u_att ON u_att.id = a.attending_doctor_id
     WHERE ${conds.join(' AND ')}
     ORDER BY CASE COALESCE(a.acuity_level, 'stable') WHEN 'critical' THEN 0 WHEN 'guarded' THEN 1 ELSE 2 END, a.id DESC`,
    params
  );

  const nowMs = Date.now();
  for (const row of roster) {
    const startMs = new Date(String(row.admitted_at)).getTime();
    row.days_stayed = Math.max(1, Math.ceil((nowMs - startMs) / 86400000));
  }
  res.json({ roster });
});

router.get('/ipd/admissions/:id/statement', requireAuth, requirePermission('ipd.admission.read'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const admission = await queryOne<Record<string, unknown>>(
    `SELECT a.*, p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.phone, p.patient_type, p.payer_name,
            p.allergies, p.chronic_conditions,
            w.name AS ward_name, w.daily_tariff, b.room_number, b.bed_number,
            u.full_name AS doctor_name,
            COALESCE(he.licence_number, sc.licence_number) AS doctor_licence,
            COALESCE(u_att.full_name, u.full_name) AS attending_doctor_name,
            u_ds.full_name AS discharge_signed_by_name
     FROM admissions a
     INNER JOIN patients p ON p.id = a.patient_id
     INNER JOIN wards w ON w.id = a.ward_id
     LEFT JOIN beds b ON b.id = a.bed_id
     INNER JOIN users u ON u.id = a.admitting_doctor_id
     LEFT JOIN hr_employees he ON he.user_id = u.id
     LEFT JOIN staff_contracts sc ON sc.user_id = u.id
     LEFT JOIN users u_att ON u_att.id = a.attending_doctor_id
     LEFT JOIN users u_ds ON u_ds.id = a.discharge_signed_by
     WHERE a.id = ?`,
    [admId]
  );
  if (!admission) return res.status(404).json({ error: 'Admission not found' });
  if (
    isDoctorOnly(req.user!) &&
    Number(admission.admitting_doctor_id) !== req.user!.id &&
    Number(admission.attending_doctor_id || 0) !== req.user!.id
  ) {
    const access = await assertPatientAccess(req.user!, Number(admission.patient_id));
    if (!access.allowed) {
      return res.status(403).json({
        error: access.reason || 'Access denied: inpatient admission is assigned to another clinician.',
        breakGlassRequired: true,
        patientId: Number(admission.patient_id),
      });
    }
  }

  // Auto-flag overdue scheduled MAR doses created on an earlier date as missed
  const today = await getClinicToday();
  await execute(
    "UPDATE medication_administrations SET status = 'missed' WHERE admission_id = ? AND status = 'due' AND substr(created_at, 1, 10) < ?",
    [admId, today]
  ).catch(() => {});

  const [
    invoices,
    deposits,
    marHistory,
    medicationOrders,
    wardRounds,
    nursingNotes,
    vitals,
    labOrders,
    imagingOrders,
    prescriptions,
    diagnoses,
    addenda,
    referrals,
    clinic,
  ] = await Promise.all([
    query<Record<string, unknown>>('SELECT * FROM invoices WHERE patient_id = ? ORDER BY id DESC LIMIT 20', [admission.patient_id]),
    query<Record<string, unknown>>('SELECT * FROM patient_deposits WHERE patient_id = ? ORDER BY id DESC', [admission.patient_id]),
    query('SELECT * FROM medication_administrations WHERE admission_id = ? ORDER BY id ASC', [admId]),
    query(
      `SELECT mo.*, u.full_name AS ordered_by_name, u_disc.full_name AS discontinued_by_name
       FROM medication_orders mo
       LEFT JOIN users u ON u.id = mo.ordered_by
       LEFT JOIN users u_disc ON u_disc.id = mo.discontinued_by
       WHERE mo.admission_id = ?
       ORDER BY mo.id DESC`,
      [admId]
    ),
    query(
      `SELECT wr.*, wr.created_at AS recorded_at, u.full_name AS doctor_name, u_sig.full_name AS signed_by_name
       FROM ward_rounds wr
       LEFT JOIN users u ON u.id = wr.doctor_id
       LEFT JOIN users u_sig ON u_sig.id = wr.signed_by
       WHERE wr.admission_id = ?
       ORDER BY wr.id DESC`,
      [admId]
    ),
    query(
      `SELECT nn.*, nn.created_at AS recorded_at, u.full_name AS nurse_name
       FROM nursing_notes nn
       LEFT JOIN users u ON u.id = nn.nurse_id
       WHERE nn.admission_id = ?
       ORDER BY nn.id DESC`,
      [admId]
    ),
    query(
      `SELECT v.*, u.full_name AS recorded_by_name
       FROM vitals v
       LEFT JOIN users u ON u.id = v.recorded_by
       WHERE v.admission_id = ? OR (v.visit_id IS NOT NULL AND v.visit_id = ?)
       ORDER BY v.id DESC LIMIT 20`,
      [admId, admission.visit_id || -1]
    ),
    query(
      `SELECT lo.*, lt.code AS test_code, lt.name AS test_name, lt.unit, lt.reference_range, u.full_name AS ordered_by_name
       FROM lab_orders lo
       INNER JOIN lab_tests lt ON lt.id = lo.test_id
       LEFT JOIN users u ON u.id = lo.ordered_by
       WHERE lo.admission_id = ? OR (lo.visit_id IS NOT NULL AND lo.visit_id = ?)
       ORDER BY lo.id DESC`,
      [admId, admission.visit_id || -1]
    ),
    query(
      `SELECT io.*, ic.code AS exam_code, ic.name AS exam_name, ic.modality, u.full_name AS ordered_by_name
       FROM imaging_orders io
       INNER JOIN imaging_catalog ic ON ic.id = io.catalog_id
       LEFT JOIN users u ON u.id = io.ordered_by
       WHERE io.admission_id = ? OR (io.visit_id IS NOT NULL AND io.visit_id = ?)
       ORDER BY io.id DESC`,
      [admId, admission.visit_id || -1]
    ),
    query<Record<string, unknown>>(
      `SELECT pr.*, COALESCE(pr.prescription_type, 'OUTPATIENT') AS prescription_type,
              u.full_name AS doctor_name, COALESCE(he.licence_number, sc.licence_number) AS doctor_licence
       FROM prescriptions pr
       LEFT JOIN users u ON u.id = pr.doctor_id
       LEFT JOIN hr_employees he ON he.user_id = u.id
       LEFT JOIN staff_contracts sc ON sc.user_id = u.id
       WHERE pr.admission_id = ? OR (pr.visit_id IS NOT NULL AND pr.visit_id = ?)
       ORDER BY pr.id DESC`,
      [admId, admission.visit_id || -1]
    ),
    query(
      `SELECT cd.*, u.full_name AS recorded_by_name
       FROM clinical_diagnoses cd
       LEFT JOIN users u ON u.id = cd.recorded_by
       WHERE cd.admission_id = ? OR (cd.visit_id IS NOT NULL AND cd.visit_id = ?)
       ORDER BY CASE cd.diagnosis_type WHEN 'primary' THEN 0 ELSE 1 END, cd.id ASC`,
      [admId, admission.visit_id || -1]
    ),
    query(
      `SELECT ca.*, u.full_name AS author_name
       FROM clinical_note_addenda ca
       LEFT JOIN users u ON u.id = ca.author_id
       WHERE ca.admission_id = ? OR (ca.visit_id IS NOT NULL AND ca.visit_id = ?)
       ORDER BY ca.id ASC`,
      [admId, admission.visit_id || -1]
    ),
    query(
      `SELECT cr.*, u.full_name AS ordered_by_name, u_tgt.full_name AS target_doctor_name
       FROM clinical_referrals cr
       LEFT JOIN users u ON u.id = cr.ordered_by
       LEFT JOIN users u_tgt ON u_tgt.id = cr.target_doctor_id
       WHERE cr.admission_id = ? OR (cr.visit_id IS NOT NULL AND cr.visit_id = ?)
       ORDER BY cr.id DESC`,
      [admId, admission.visit_id || -1]
    ),
    getClinicSettings(),
  ]);

  if (prescriptions.length > 0) {
    const rxIds = prescriptions.map((r) => r.id);
    const ph = rxIds.map(() => '?').join(',');
    const rxItems = await query<Record<string, unknown>>(
      `SELECT pi.*, m.code AS medicine_code, m.medicine_name, m.generic_name, m.brand_name, m.strength, m.form
       FROM prescription_items pi
       INNER JOIN medicines m ON m.id = pi.medicine_id
       WHERE pi.prescription_id IN (${ph})`,
      rxIds
    );
    const itemsByRx = new Map<number, Record<string, unknown>[]>();
    for (const it of rxItems) {
      const k = Number(it.prescription_id);
      if (!itemsByRx.has(k)) itemsByRx.set(k, []);
      itemsByRx.get(k)!.push(it);
    }
    for (const rx of prescriptions) rx.items = itemsByRx.get(Number(rx.id)) || [];
  }

  if (invoices.length > 0) {
    const invIds = invoices.map((i) => i.id);
    const ph = invIds.map(() => '?').join(',');
    const items = await query<Record<string, unknown>>(`SELECT * FROM invoice_items WHERE invoice_id IN (${ph})`, invIds);
    const byInv = new Map<number, Record<string, unknown>[]>();
    for (const it of items) {
      const k = Number(it.invoice_id);
      if (!byInv.has(k)) byInv.set(k, []);
      byInv.get(k)!.push(it);
    }
    for (const inv of invoices) inv.items = byInv.get(Number(inv.id)) || [];
  }

  res.json({
    admission,
    clinic,
    invoices,
    deposits,
    marHistory,
    medicationOrders,
    wardRounds,
    nursingNotes,
    vitals,
    labOrders,
    imagingOrders,
    prescriptions,
    diagnoses,
    addenda,
    referrals,
  });
});

router.post('/ipd/admissions/:id/accrue-bed', requireAuth, requirePermission('ipd.bed.bill'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const requestedDays = req.body?.days ? Number(req.body.days) : null;
  const result = await withTransaction(() => accrueBedCharges(admId, requestedDays, req));
  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.status(201).json(result);
});

router.post('/ipd/admissions', requireAuth, requirePermission('ipd.admission.create'), async (req: AuthRequest, res: Response) => {
  const { patient_id, visit_id, ward_id, admission_diagnosis, initial_medication, initial_dose, acuity_level = 'stable', attending_doctor_id } = req.body || {};
  if (!patient_id || !ward_id || !admission_diagnosis?.trim()) {
    return res.status(400).json({ error: 'Patient, ward, and admission diagnosis are required.' });
  }
  const cleanAcuity = ['stable', 'guarded', 'critical'].includes(String(acuity_level)) ? String(acuity_level) : 'stable';
  const attendingId = attending_doctor_id ? Number(attending_doctor_id) : req.user!.id;
  const patientRow = await queryOne<{ id: number }>("SELECT id FROM patients WHERE id = ? AND status = 'active'", [Number(patient_id)]);
  if (!patientRow) return res.status(404).json({ error: 'Active patient record not found.' });
  const wardRow = await queryOne<{ id: number }>('SELECT id FROM wards WHERE id = ?', [Number(ward_id)]);
  if (!wardRow) return res.status(404).json({ error: 'Ward not found.' });
  if (attending_doctor_id) {
    const docRow = await queryOne<{ id: number }>(
      `SELECT u.id FROM users u INNER JOIN user_roles ur ON ur.user_id = u.id INNER JOIN roles r ON r.id = ur.role_id
       WHERE u.id = ? AND u.active = 1 AND r.code = 'DOC' LIMIT 1`,
      [attendingId]
    );
    if (!docRow) return res.status(400).json({ error: 'attending_doctor_id must reference an active doctor account.' });
  }
  const openAdmission = await queryOne<{ admission_number: string }>(
    "SELECT admission_number FROM admissions WHERE patient_id = ? AND status != 'discharged' LIMIT 1",
    [Number(patient_id)]
  );
  if (openAdmission) {
    return res.status(409).json({ error: `Patient already has an open admission (${openAdmission.admission_number}).` });
  }
  const admNum = await nextSequence('ADM');
  const resAdm = await execute(
    `INSERT INTO admissions (admission_number, patient_id, visit_id, admitting_doctor_id, attending_doctor_id, acuity_level, ward_id, admission_diagnosis, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ordered')`,
    [admNum, Number(patient_id), visit_id ? Number(visit_id) : null, req.user!.id, attendingId, cleanAcuity, Number(ward_id), admission_diagnosis.trim()]
  );

  if (initial_medication?.trim()) {
    const orderRes = await execute(
      "INSERT INTO medication_orders (admission_id, patient_id, medicine_name, dose, route, frequency, prn, ordered_by) VALUES (?, ?, ?, ?, 'Oral', 'OD', 0, ?)",
      [resAdm.insertId, Number(patient_id), initial_medication.trim(), initial_dose || 'Per order', req.user!.id]
    );
    await execute(
      "INSERT INTO medication_administrations (admission_id, patient_id, medication_order_id, medicine_name, dose, scheduled_time, status) VALUES (?, ?, ?, ?, ?, '08:00', 'due')",
      [resAdm.insertId, Number(patient_id), orderRes.insertId, initial_medication.trim(), initial_dose || 'Per order']
    );
  }

  await createNotification({
    targetRole: 'WRD',
    title: 'New Admission Order',
    message: `${admNum} ordered for ward bed allocation.`,
    severity: cleanAcuity === 'critical' ? 'warning' : 'info',
    entityType: 'admission',
    entityId: resAdm.insertId,
  });

  await writeAuditLog({
    user: req.user,
    action: 'ipd.admission.create',
    entityType: 'admission',
    entityId: resAdm.insertId,
    patientId: Number(patient_id),
    after: { admNum, ward_id, acuity_level: cleanAcuity, attending_doctor_id: attendingId },
    req,
  });

  res.status(201).json({ id: resAdm.insertId, admissionNumber: admNum });
});

router.patch('/ipd/admissions/:id/assign-doctor', requireAuth, requirePermission('ipd.admission.create', 'ipd.bed.assign'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const { attending_doctor_id, acuity_level } = req.body || {};
  const adm = await queryOne<{ id: number; patient_id: number; status: string; admitting_doctor_id: number; attending_doctor_id: number | null }>(
    'SELECT id, patient_id, status, admitting_doctor_id, attending_doctor_id FROM admissions WHERE id = ?',
    [admId]
  );
  if (!adm) return res.status(404).json({ error: 'Admission not found.' });
  if (adm.status === 'discharged') return res.status(409).json({ error: 'Cannot reassign a discharged admission.' });

  const updates: string[] = [];
  const params: unknown[] = [];
  if (attending_doctor_id) {
    const doc = await queryOne<{ id: number; full_name: string }>('SELECT id, full_name FROM users WHERE id = ? AND active = 1', [Number(attending_doctor_id)]);
    if (!doc) return res.status(404).json({ error: 'Attending clinician not found.' });
    updates.push('attending_doctor_id = ?');
    params.push(doc.id);
  }
  if (acuity_level && ['stable', 'guarded', 'critical'].includes(String(acuity_level))) {
    updates.push('acuity_level = ?');
    params.push(String(acuity_level));
  }
  if (updates.length === 0) return res.status(400).json({ error: 'No valid update fields supplied.' });

  params.push(admId);
  await execute(`UPDATE admissions SET ${updates.join(', ')} WHERE id = ?`, params);
  await writeAuditLog({
    user: req.user,
    action: 'ipd.admission.assign_doctor',
    entityType: 'admission',
    entityId: admId,
    patientId: adm.patient_id,
    after: { attending_doctor_id, acuity_level },
    req,
  });
  res.json({ ok: true });
});

router.post('/ipd/admissions/:id/prescriptions', requireAuth, requirePermission('prescription.create'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const out = await createStructuredPrescription({
    req,
    admissionId: admId,
    prescriptionType: req.body?.prescription_type || 'INPATIENT',
    body: req.body || {},
  });
  res.status(out.statusCode).json(out.payload);
});

router.post('/ipd/admissions/:id/orders/lab', requireAuth, requirePermission('order.lab.create'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const { test_id, clinical_notes, urgency = 'routine' } = req.body || {};
  if (!test_id) return res.status(400).json({ error: 'test_id is required.' });
  const cleanUrgency = ['routine', 'urgent', 'STAT'].includes(String(urgency)) ? String(urgency) : 'routine';

  const result = await withTransaction(async () => {
    const adm = await queryOne<{ id: number; patient_id: number; visit_id: number | null; admitting_doctor_id: number; attending_doctor_id: number | null; status: string }>(
      'SELECT id, patient_id, visit_id, admitting_doctor_id, attending_doctor_id, status FROM admissions WHERE id = ?',
      [admId]
    );
    if (!adm) return { ok: false as const, error: 'Admission not found.', httpStatus: 404 };
    if (adm.status === 'discharged') return { ok: false as const, error: 'Cannot place lab orders on a discharged admission.', httpStatus: 409 };
    if (isDoctorOnly(req.user!) && Number(adm.admitting_doctor_id) !== req.user!.id && Number(adm.attending_doctor_id || 0) !== req.user!.id) {
      const access = await assertPatientAccess(req.user!, adm.patient_id);
      if (!access.allowed) return { ok: false as const, error: 'Access denied: inpatient admission belongs to another clinician.', httpStatus: 403 };
    }

    const test = await queryOne<{ id: number; code: string; name: string; price: number }>('SELECT id, code, name, price FROM lab_tests WHERE id = ?', [Number(test_id)]);
    if (!test) return { ok: false as const, error: 'Lab test not found.', httpStatus: 404 };

    const patient = await queryOne<{ patient_type: string; payer_name: string | null }>('SELECT patient_type, payer_name FROM patients WHERE id = ?', [adm.patient_id]);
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
      [invNum, adm.patient_id, adm.visit_id, patient?.patient_type || 'self-pay', patient?.payer_name || null, total, total, invStatus === 'paid' ? total : 0, invStatus, `IPD Lab: ${test.name}`, req.user!.id]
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
      description: `IPD lab accrual ${invNum} (${test.name})`,
    });

    const ordRes = await execute(
      'INSERT INTO lab_orders (visit_id, admission_id, patient_id, test_id, invoice_id, ordered_by, urgency, clinical_notes, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [adm.visit_id, admId, adm.patient_id, test.id, invRes.insertId, req.user!.id, cleanUrgency, clinical_notes || null, 'ordered']
    );

    await createNotification({
      targetRole: invStatus === 'unpaid' ? 'CSH' : 'LAB',
      title: cleanUrgency === 'STAT' ? 'STAT Inpatient Lab Order' : 'New Inpatient Lab Order',
      message: `${test.name} [${cleanUrgency}] ordered for admission #${admId} (${invNum}).`,
      severity: cleanUrgency === 'STAT' ? 'warning' : 'info',
      entityType: 'lab_order',
      entityId: ordRes.insertId,
    });
    await writeAuditLog({
      user: req.user,
      action: 'lab.order.create',
      entityType: 'lab_order',
      entityId: ordRes.insertId,
      patientId: adm.patient_id,
      after: { admissionId: admId, test_code: test.code, urgency: cleanUrgency, invoice_number: invNum },
      req,
    });
    return { ok: true as const, id: ordRes.insertId, urgency: cleanUrgency, invoiceNumber: invNum };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('lab:updated', { admissionId: admId, orderId: result.id });
  res.status(201).json(result);
});

router.post('/ipd/admissions/:id/orders/imaging', requireAuth, requirePermission('order.imaging.create'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const { catalog_id, clinical_question, urgency = 'routine' } = req.body || {};
  if (!catalog_id) return res.status(400).json({ error: 'catalog_id is required.' });
  const cleanUrgency = ['routine', 'urgent', 'STAT'].includes(String(urgency)) ? String(urgency) : 'routine';

  const result = await withTransaction(async () => {
    const adm = await queryOne<{ id: number; patient_id: number; visit_id: number | null; admitting_doctor_id: number; attending_doctor_id: number | null; status: string }>(
      'SELECT id, patient_id, visit_id, admitting_doctor_id, attending_doctor_id, status FROM admissions WHERE id = ?',
      [admId]
    );
    if (!adm) return { ok: false as const, error: 'Admission not found.', httpStatus: 404 };
    if (adm.status === 'discharged') return { ok: false as const, error: 'Cannot place imaging orders on a discharged admission.', httpStatus: 409 };
    if (isDoctorOnly(req.user!) && Number(adm.admitting_doctor_id) !== req.user!.id && Number(adm.attending_doctor_id || 0) !== req.user!.id) {
      const access = await assertPatientAccess(req.user!, adm.patient_id);
      if (!access.allowed) return { ok: false as const, error: 'Access denied: inpatient admission belongs to another clinician.', httpStatus: 403 };
    }

    const exam = await queryOne<{ id: number; code: string; name: string; price: number }>('SELECT id, code, name, price FROM imaging_catalog WHERE id = ?', [Number(catalog_id)]);
    if (!exam) return { ok: false as const, error: 'Imaging exam not found.', httpStatus: 404 };

    const patient = await queryOne<{ patient_type: string; payer_name: string | null }>('SELECT patient_type, payer_name FROM patients WHERE id = ?', [adm.patient_id]);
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
      [invNum, adm.patient_id, adm.visit_id, patient?.patient_type || 'self-pay', patient?.payer_name || null, total, total, invStatus === 'paid' ? total : 0, invStatus, `IPD Imaging: ${exam.name}`, req.user!.id]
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
      description: `IPD imaging accrual ${invNum} (${exam.name})`,
    });

    const ordRes = await execute(
      'INSERT INTO imaging_orders (visit_id, admission_id, patient_id, catalog_id, invoice_id, ordered_by, urgency, clinical_question, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [adm.visit_id, admId, adm.patient_id, exam.id, invRes.insertId, req.user!.id, cleanUrgency, clinical_question || null, 'ordered']
    );

    await createNotification({
      targetRole: invStatus === 'unpaid' ? 'CSH' : 'IMG',
      title: cleanUrgency === 'STAT' ? 'STAT Inpatient Imaging Order' : 'New Inpatient Imaging Order',
      message: `${exam.name} [${cleanUrgency}] ordered for admission #${admId} (${invNum}).`,
      severity: cleanUrgency === 'STAT' ? 'warning' : 'info',
      entityType: 'imaging_order',
      entityId: ordRes.insertId,
    });
    await writeAuditLog({
      user: req.user,
      action: 'imaging.order.create',
      entityType: 'imaging_order',
      entityId: ordRes.insertId,
      patientId: adm.patient_id,
      after: { admissionId: admId, exam_code: exam.code, urgency: cleanUrgency, invoice_number: invNum },
      req,
    });
    return { ok: true as const, id: ordRes.insertId, urgency: cleanUrgency, invoiceNumber: invNum };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('imaging:updated', { admissionId: admId, orderId: result.id });
  res.status(201).json(result);
});

router.post('/ipd/admissions/:id/referrals', requireAuth, requirePermission('visit.update', 'ipd.admission.create'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const { referral_type = 'specialist', target_specialty, target_department, target_doctor_id, reason, urgency = 'routine' } = req.body || {};
  if (!String(reason || '').trim()) return res.status(400).json({ error: 'Referral clinical reason is required.' });
  const adm = await queryOne<{ id: number; patient_id: number; visit_id: number | null; admitting_doctor_id: number; attending_doctor_id: number | null; status: string }>(
    'SELECT id, patient_id, visit_id, admitting_doctor_id, attending_doctor_id, status FROM admissions WHERE id = ?',
    [admId]
  );
  if (!adm) return res.status(404).json({ error: 'Admission not found.' });
  if (isDoctorOnly(req.user!) && Number(adm.admitting_doctor_id) !== req.user!.id && Number(adm.attending_doctor_id || 0) !== req.user!.id) {
    const access = await assertPatientAccess(req.user!, adm.patient_id);
    if (!access.allowed) return res.status(403).json({ error: 'Access denied: inpatient admission belongs to another clinician.' });
  }
  const cleanUrgency = ['routine', 'urgent', 'STAT'].includes(String(urgency)) ? String(urgency) : 'routine';
  const cleanType = ['specialist', 'procedure', 'external', 'physiotherapy'].includes(String(referral_type)) ? String(referral_type) : 'specialist';
  const inserted = await execute(
    `INSERT INTO clinical_referrals (patient_id, visit_id, admission_id, ordered_by, referral_type, target_specialty, target_doctor_id, urgency, reason, clinical_summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      adm.patient_id,
      adm.visit_id,
      admId,
      req.user!.id,
      cleanType,
      String(target_specialty || target_department || 'General Medicine').trim(),
      target_doctor_id ? Number(target_doctor_id) : null,
      cleanUrgency,
      String(reason).trim(),
      req.body?.clinical_summary ? String(req.body.clinical_summary).trim() : target_department ? `Department: ${String(target_department).trim()}` : null,
    ]
  );
  await writeAuditLog({
    user: req.user,
    action: 'clinical.referral.create',
    entityType: 'clinical_referral',
    entityId: inserted.insertId,
    patientId: adm.patient_id,
    after: { admissionId: admId, referral_type: cleanType, target_specialty, urgency: cleanUrgency },
    req,
  });
  res.status(201).json({ id: inserted.insertId });
});

router.post('/ipd/admissions/:id/medication-orders', requireAuth, requirePermission('ipd.admission.create', 'prescription.create'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const { medicine_id, medicine_name, dose, route = 'Oral', frequency = 'BID', prn = false, prn_condition, stop_review_at } = req.body || {};
  if (!medicine_name?.trim() || !dose?.trim()) {
    return res.status(400).json({ error: 'Medication name and dose are required.' });
  }
  const adm = await queryOne<{ id: number; patient_id: number; admitting_doctor_id: number; attending_doctor_id: number | null; status: string }>(
    'SELECT id, patient_id, admitting_doctor_id, attending_doctor_id, status FROM admissions WHERE id = ?',
    [admId]
  );
  if (!adm || adm.status === 'discharged') return res.status(404).json({ error: 'Active admission not found.' });
  if (isDoctorOnly(req.user!) && Number(adm.admitting_doctor_id) !== req.user!.id && Number(adm.attending_doctor_id || 0) !== req.user!.id) {
    const access = await assertPatientAccess(req.user!, adm.patient_id);
    if (!access.allowed) {
      return res.status(403).json({ error: 'Access denied: inpatient admission belongs to another clinician.' });
    }
  }

  const scheduleByFreq: Record<string, string[]> = {
    OD: ['08:00'],
    BID: ['08:00', '20:00'],
    TID: ['08:00', '14:00', '20:00'],
    QID: ['06:00', '12:00', '18:00', '23:00'],
    STAT: [new Date().toISOString().slice(11, 16)],
    PRN: ['PRN'],
  };
  const slots = prn ? ['PRN'] : scheduleByFreq[String(frequency).toUpperCase()] || ['08:00'];

  const orderId = await withTransaction(async () => {
    const inserted = await execute(
      `INSERT INTO medication_orders (admission_id, patient_id, medicine_id, medicine_name, dose, route, frequency, prn, prn_condition, stop_review_at, ordered_by, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
      [admId, adm.patient_id, medicine_id ? Number(medicine_id) : null, medicine_name.trim(), dose.trim(), route, frequency, prn ? 1 : 0, prn_condition || null, stop_review_at || null, req.user!.id]
    );
    for (const slot of slots) {
      await execute(
        "INSERT INTO medication_administrations (admission_id, patient_id, medication_order_id, medicine_name, dose, scheduled_time, status) VALUES (?, ?, ?, ?, ?, ?, 'due')",
        [admId, adm.patient_id, inserted.insertId, medicine_name.trim(), `${dose.trim()} (${route})`, slot]
      );
    }
    await writeAuditLog({
      user: req.user,
      action: 'ipd.medication_order.create',
      entityType: 'medication_order',
      entityId: inserted.insertId,
      patientId: adm.patient_id,
      after: { medicine_name: medicine_name.trim(), dose: dose.trim(), frequency, slots },
      req,
    });
    return inserted.insertId;
  });

  res.status(201).json({ id: orderId, scheduledSlots: slots });
});

router.post('/ipd/medication-orders/:orderId/discontinue', requireAuth, requirePermission('ipd.admission.create', 'prescription.create'), async (req: AuthRequest, res: Response) => {
  const orderId = Number(req.params.orderId);
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 5) return res.status(400).json({ error: 'A clinical discontinuation reason (min 5 chars) is required.' });

  const mo = await queryOne<{ id: number; admission_id: number; patient_id: number; medicine_name: string; prescription_id: number | null; status: string }>(
    'SELECT id, admission_id, patient_id, medicine_name, prescription_id, status FROM medication_orders WHERE id = ?',
    [orderId]
  );
  if (!mo) return res.status(404).json({ error: 'Medication order not found.' });
  if (mo.status === 'stopped') return res.status(409).json({ error: 'Medication order is already stopped.' });

  const adm = await queryOne<{ admitting_doctor_id: number; attending_doctor_id: number | null }>(
    'SELECT admitting_doctor_id, attending_doctor_id FROM admissions WHERE id = ?',
    [mo.admission_id]
  );
  if (isDoctorOnly(req.user!) && adm && Number(adm.admitting_doctor_id) !== req.user!.id && Number(adm.attending_doctor_id || 0) !== req.user!.id) {
    const access = await assertPatientAccess(req.user!, mo.patient_id);
    if (!access.allowed) return res.status(403).json({ error: 'Access denied: inpatient order belongs to another clinician.' });
  }

  const ts = nowSql();
  await withTransaction(async () => {
    await execute(
      "UPDATE medication_orders SET status = 'stopped', stop_at = ?, discontinue_reason = ?, discontinued_by = ?, discontinued_at = ? WHERE id = ?",
      [ts, reason, req.user!.id, ts, orderId]
    );
    await execute(
      "UPDATE medication_administrations SET status = 'withheld', reason_not_given = ? WHERE medication_order_id = ? AND status = 'due'",
      [`Discontinued: ${reason}`, orderId]
    );
    if (mo.prescription_id) {
      await execute(
        "UPDATE prescriptions SET status = CASE WHEN status IN ('cancelled','discontinued') THEN status ELSE 'discontinued' END, discontinued_at = COALESCE(discontinued_at, ?), discontinued_by = COALESCE(discontinued_by, ?), discontinue_reason = COALESCE(discontinue_reason, ?), updated_at = ? WHERE id = ?",
        [ts, req.user!.id, reason, ts, mo.prescription_id]
      );
    }
    await writeAuditLog({
      user: req.user,
      action: 'ipd.medication_order.discontinue',
      entityType: 'medication_order',
      entityId: orderId,
      patientId: mo.patient_id,
      reason,
      after: { medicine_name: mo.medicine_name, prescription_id: mo.prescription_id },
      req,
    });
  });

  broadcastClinicEvent('pharmacy:updated', { admissionId: mo.admission_id, prescriptionId: mo.prescription_id });
  res.json({ ok: true });
});

router.post('/ipd/admissions/:id/rounds', requireAuth, requirePermission('ipd.admission.create', 'visit.update'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const {
    subjective,
    objective,
    assessment,
    plan,
    round_type = 'daily',
    condition_status = 'stable',
    clinical_goals,
    discharge_readiness = 'not_ready',
    transfer_recommendation,
    note_status = 'draft',
    diagnoses,
  } = req.body || {};
  if (!assessment?.trim() || !plan?.trim()) {
    return res.status(400).json({ error: 'Ward round assessment and plan are required.' });
  }
  const adm = await queryOne<{ id: number; patient_id: number; visit_id: number | null; bed_id: number | null; admitting_doctor_id: number; attending_doctor_id: number | null; status: string }>(
    'SELECT id, patient_id, visit_id, bed_id, admitting_doctor_id, attending_doctor_id, status FROM admissions WHERE id = ?',
    [admId]
  );
  if (!adm) return res.status(404).json({ error: 'Admission not found.' });
  if (adm.status === 'discharged') return res.status(409).json({ error: 'Cannot record ward rounds on a discharged admission.' });
  if (isDoctorOnly(req.user!) && Number(adm.admitting_doctor_id) !== req.user!.id && Number(adm.attending_doctor_id || 0) !== req.user!.id) {
    const access = await assertPatientAccess(req.user!, adm.patient_id);
    if (!access.allowed) {
      return res.status(403).json({ error: 'Access denied: inpatient admission belongs to another clinician.' });
    }
  }

  const cleanNoteStatus = String(note_status) === 'signed' ? 'signed' : 'draft';
  const ts = nowSql();

  const roundId = await withTransaction(async () => {
    const inserted = await execute(
      `INSERT INTO ward_rounds (
        admission_id, patient_id, bed_id, doctor_id, round_type, condition_status,
        subjective, objective, assessment, plan, clinical_goals, discharge_readiness,
        transfer_recommendation, note_status, signed_by, signed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        admId,
        adm.patient_id,
        adm.bed_id,
        req.user!.id,
        String(round_type || 'daily').trim(),
        String(condition_status || 'stable').trim(),
        subjective?.trim() || null,
        objective?.trim() || null,
        assessment.trim(),
        plan.trim(),
        clinical_goals?.trim() || null,
        String(discharge_readiness || 'not_ready').trim(),
        transfer_recommendation?.trim() || null,
        cleanNoteStatus,
        cleanNoteStatus === 'signed' ? req.user!.id : null,
        cleanNoteStatus === 'signed' ? ts : null,
      ]
    );

    if (Array.isArray(diagnoses) && diagnoses.length > 0) {
      for (let i = 0; i < diagnoses.length; i++) {
        const d = diagnoses[i];
        const desc = String(d?.description || d?.diagnosis_text || d?.icd_code || d?.diagnosis_code || '').trim();
        if (!desc) continue;
        const diagType = d.diagnosis_type === 'secondary' ? 'secondary' : d.diagnosis_type === 'primary' || d.is_primary || i === 0 ? 'primary' : 'secondary';
        await execute(
          `INSERT INTO clinical_diagnoses (patient_id, visit_id, admission_id, icd_code, description, diagnosis_type, clinical_status, recorded_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            adm.patient_id,
            adm.visit_id,
            admId,
            d.icd_code || d.diagnosis_code || null,
            desc,
            diagType,
            d.clinical_status || d.status || 'active',
            req.user!.id,
          ]
        );
      }
    }

    await writeAuditLog({
      user: req.user,
      action: cleanNoteStatus === 'signed' ? 'ipd.round.sign' : 'ipd.round.create',
      entityType: 'ward_round',
      entityId: inserted.insertId,
      patientId: adm.patient_id,
      after: { round_type, condition_status, discharge_readiness, note_status: cleanNoteStatus },
      req,
    });
    return inserted.insertId;
  });

  res.status(201).json({ id: roundId, note_status: cleanNoteStatus });
});

router.patch('/ipd/rounds/:roundId/sign', requireAuth, requirePermission('ipd.admission.create', 'visit.update'), async (req: AuthRequest, res: Response) => {
  const roundId = Number(req.params.roundId);
  const round = await queryOne<{ id: number; admission_id: number; patient_id: number; doctor_id: number; note_status: string }>(
    'SELECT id, admission_id, patient_id, doctor_id, note_status FROM ward_rounds WHERE id = ?',
    [roundId]
  );
  if (!round) return res.status(404).json({ error: 'Ward round not found.' });
  if (round.note_status === 'signed') return res.status(409).json({ error: 'Ward round is already signed and locked.' });
  if (isDoctorOnly(req.user!) && Number(round.doctor_id) !== req.user!.id) {
    const access = await assertPatientAccess(req.user!, round.patient_id);
    if (!access.allowed) return res.status(403).json({ error: 'Access denied.' });
  }
  const ts = nowSql();
  await execute("UPDATE ward_rounds SET note_status = 'signed', signed_by = ?, signed_at = ? WHERE id = ?", [req.user!.id, ts, roundId]);
  await writeAuditLog({
    user: req.user,
    action: 'ipd.round.sign',
    entityType: 'ward_round',
    entityId: roundId,
    patientId: round.patient_id,
    req,
  });
  res.json({ ok: true, signed_at: ts });
});

router.post('/ipd/rounds/:roundId/addenda', requireAuth, requirePermission('ipd.admission.create', 'visit.update'), async (req: AuthRequest, res: Response) => {
  const roundId = Number(req.params.roundId);
  const note = String(req.body?.note || req.body?.addendum_text || '').trim();
  if (note.length < 5) return res.status(400).json({ error: 'Addendum note (min 5 characters) is required.' });
  const round = await queryOne<{ id: number; admission_id: number; patient_id: number }>(
    'SELECT id, admission_id, patient_id FROM ward_rounds WHERE id = ?',
    [roundId]
  );
  if (!round) return res.status(404).json({ error: 'Ward round not found.' });
  if (isDoctorOnly(req.user!)) {
    const access = await assertPatientAccess(req.user!, round.patient_id);
    if (!access.allowed) return res.status(403).json({ error: 'Access denied.' });
  }
  const reason = String(req.body?.reason || 'Post-round clinical addendum').trim();
  const inserted = await execute(
    `INSERT INTO clinical_note_addenda (entity_type, entity_id, admission_id, patient_id, addendum_text, reason, author_id)
     VALUES ('ward_round', ?, ?, ?, ?, ?, ?)`,
    [roundId, round.admission_id, round.patient_id, note, reason, req.user!.id]
  );
  await writeAuditLog({
    user: req.user,
    action: 'ipd.round.addendum',
    entityType: 'clinical_note_addendum',
    entityId: inserted.insertId,
    patientId: round.patient_id,
    after: { roundId },
    req,
  });
  res.status(201).json({ id: inserted.insertId });
});

router.post('/ipd/admissions/:id/nursing-notes', requireAuth, requirePermission('ipd.mar.give', 'ipd.bed.assign', 'nursing.procedure.perform'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const { note_type = 'Shift Note', note } = req.body || {};
  if (!note?.trim()) return res.status(400).json({ error: 'Nursing note content is required.' });
  const adm = await queryOne<{ id: number; patient_id: number; status: string }>(
    'SELECT id, patient_id, status FROM admissions WHERE id = ?',
    [admId]
  );
  if (!adm) return res.status(404).json({ error: 'Admission not found.' });
  if (adm.status === 'discharged') return res.status(409).json({ error: 'Cannot add nursing notes to a discharged admission.' });

  const inserted = await execute(
    'INSERT INTO nursing_notes (admission_id, patient_id, nurse_id, note_type, note) VALUES (?, ?, ?, ?, ?)',
    [admId, adm.patient_id, req.user!.id, String(note_type).trim(), note.trim()]
  );
  await writeAuditLog({
    user: req.user,
    action: 'ipd.nursing_note.create',
    entityType: 'nursing_note',
    entityId: inserted.insertId,
    patientId: adm.patient_id,
    req,
  });
  res.status(201).json({ id: inserted.insertId });
});

router.post('/ipd/admissions/:id/vitals', requireAuth, requirePermission('vitals.create', 'ipd.mar.give'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const {
    bp_systolic,
    bp_diastolic,
    heart_rate,
    pulse,
    respiratory_rate,
    temperature_c,
    temperature,
    spo2,
    weight_kg,
    height_cm,
    notes,
  } = req.body || {};
  const adm = await queryOne<{ id: number; patient_id: number; visit_id: number | null; status: string }>(
    'SELECT id, patient_id, visit_id, status FROM admissions WHERE id = ?',
    [admId]
  );
  if (!adm) return res.status(404).json({ error: 'Admission not found.' });
  if (adm.status === 'discharged') return res.status(409).json({ error: 'Cannot record vitals on a discharged admission.' });

  const sys = bp_systolic !== undefined && bp_systolic !== '' ? Number(bp_systolic) : null;
  const dia = bp_diastolic !== undefined && bp_diastolic !== '' ? Number(bp_diastolic) : null;
  const rawHr = pulse ?? heart_rate;
  const hr = rawHr !== undefined && rawHr !== '' ? Number(rawHr) : null;
  const rawTemp = temperature ?? temperature_c;
  const temp = rawTemp !== undefined && rawTemp !== '' ? Number(rawTemp) : null;
  const o2 = spo2 !== undefined && spo2 !== '' ? Number(spo2) : null;
  if (sys !== null && (sys < 40 || sys > 300)) return res.status(400).json({ error: 'Systolic BP out of physiological range (40-300).' });
  if (dia !== null && (dia < 20 || dia > 200)) return res.status(400).json({ error: 'Diastolic BP out of physiological range (20-200).' });
  if (sys !== null && dia !== null && sys <= dia) return res.status(400).json({ error: 'Systolic BP must exceed Diastolic BP.' });
  if (temp !== null && (temp < 25 || temp > 45)) return res.status(400).json({ error: 'Temperature out of range (25-45 °C).' });
  if (o2 !== null && (o2 < 40 || o2 > 100)) return res.status(400).json({ error: 'SpO2 out of range (40-100%).' });
  if (hr !== null && (hr < 20 || hr > 260)) return res.status(400).json({ error: 'Heart rate out of range (20-260 bpm).' });

  const w = weight_kg !== undefined && weight_kg !== '' ? Number(weight_kg) : null;
  const h = height_cm !== undefined && height_cm !== '' ? Number(height_cm) : null;
  const bmi = w && h && h > 0 ? Number((w / ((h / 100) * (h / 100))).toFixed(1)) : null;
  const earlyWarning =
    (o2 !== null && o2 < 92) ||
    (temp !== null && temp >= 38.5) ||
    (sys !== null && (sys >= 160 || sys < 90)) ||
    (hr !== null && (hr > 110 || hr < 50))
      ? 1
      : 0;

  const inserted = await execute(
    `INSERT INTO vitals (visit_id, patient_id, admission_id, bp_systolic, bp_diastolic, pulse, respiratory_rate, temperature, spo2, weight_kg, height_cm, bmi, early_warning_flag, notes, recorded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      adm.visit_id,
      adm.patient_id,
      admId,
      sys,
      dia,
      hr,
      respiratory_rate !== undefined && respiratory_rate !== '' ? Number(respiratory_rate) : null,
      temp,
      o2,
      w,
      h,
      bmi,
      earlyWarning,
      notes || null,
      req.user!.id,
    ]
  );

  await writeAuditLog({
    user: req.user,
    action: 'ipd.vitals.create',
    entityType: 'vitals',
    entityId: inserted.insertId,
    patientId: adm.patient_id,
    req,
  });
  res.status(201).json({ id: inserted.insertId, bmi, earlyWarningFlag: Boolean(earlyWarning) });
});

router.post('/ipd/admissions/:id/assign-bed', requireAuth, requirePermission('ipd.bed.assign'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const { bed_id, transfer_ward, deposit_waiver_reason } = req.body || {};
  if (!bed_id) return res.status(400).json({ error: 'bed_id is required' });
  const waiverReason = String(deposit_waiver_reason || '').trim();

  const result = await withTransaction(async () => {
    const adm = await queryOne<{ id: number; patient_id: number; ward_id: number; bed_id: number | null; status: string }>(
      'SELECT * FROM admissions WHERE id = ?',
      [admId]
    );
    const bed = await queryOne<{ id: number; ward_id: number; bed_number: string; status: string }>('SELECT * FROM beds WHERE id = ?', [bed_id]);
    if (!adm || !bed) return { ok: false as const, error: 'Admission or bed not found', httpStatus: 404 };
    if (adm.status === 'discharged') {
      return { ok: false as const, error: 'Cannot assign a bed to a discharged admission.', httpStatus: 409 };
    }
    if (bed.ward_id !== adm.ward_id && !transfer_ward) {
      return { ok: false as const, error: `Bed ${bed.bed_number} belongs to a different ward than the admission.`, httpStatus: 409 };
    }
    if (bed.status !== 'vacant' && bed.status !== 'reserved') {
      return { ok: false as const, error: `Bed ${bed.bed_number} is currently ${bed.status}.`, httpStatus: 409 };
    }

    // Self-pay patients pay the admission deposit before taking a bed. A ward nurse can
    // still bed an emergency case by recording why; that is audited and flagged to managers.
    let depositWaived = false;
    if (adm.status === 'ordered') {
      const payer = await queryOne<{ patient_type: string; deposit_required: number; admission_number: string }>(
        'SELECT p.patient_type, a.deposit_required, a.admission_number FROM admissions a INNER JOIN patients p ON p.id = a.patient_id WHERE a.id = ?',
        [admId]
      );
      if (payer?.patient_type === 'self-pay') {
        const required = Number(payer.deposit_required || 0);
        const covered = await admissionDepositCover(admId, adm.patient_id);
        const short = required <= 0 || covered < required - 0.01;
        if (short) {
          if (waiverReason.length < 5) {
            return {
              ok: false as const,
              error:
                required <= 0
                  ? 'Set the cost estimate and collect the admission deposit at the cashier before assigning a bed, or give an emergency reason.'
                  : `Admission deposit not paid: ${covered.toFixed(2)} of ${required.toFixed(2)} collected. Collect it at the cashier, or give an emergency reason.`,
              httpStatus: 402,
              depositRequired: true,
            };
          }
          depositWaived = true;
          await execute('UPDATE admissions SET deposit_waiver_reason = ? WHERE id = ?', [waiverReason.slice(0, 250), admId]);
          await createNotification({
            targetRole: 'MGR',
            title: 'Bed Assigned Without Deposit',
            message: `${payer.admission_number}: ${waiverReason.slice(0, 160)}`,
            severity: 'warning',
            entityType: 'admission',
            entityId: admId,
          });
        }
      }
    }

    if (adm.bed_id) {
      await execute("UPDATE beds SET status = 'cleaning' WHERE id = ?", [adm.bed_id]);
    }
    await execute("UPDATE beds SET status = 'occupied' WHERE id = ?", [bed.id]);
    await execute("UPDATE admissions SET bed_id = ?, ward_id = ?, status = 'admitted' WHERE id = ?", [bed.id, bed.ward_id, admId]);

    await writeAuditLog({
      user: req.user,
      action: 'ipd.bed.assign',
      entityType: 'admission',
      entityId: admId,
      patientId: adm.patient_id,
      after: { bed_number: bed.bed_number, ward_id: bed.ward_id, depositWaived },
      reason: depositWaived ? waiverReason : null,
      req,
    });
    return { ok: true as const, depositWaived };
  });

  if (!result.ok) {
    return res
      .status(result.httpStatus)
      .json({ error: result.error, depositRequired: 'depositRequired' in result ? result.depositRequired : undefined });
  }
  res.json(result);
});

router.post('/ipd/mar/:id/administer', requireAuth, requirePermission('ipd.mar.give'), async (req: AuthRequest, res: Response) => {
  const marId = Number(req.params.id);
  const { status, reason_not_given } = req.body || {};
  if (!['given', 'withheld'].includes(status)) {
    return res.status(400).json({ error: 'Status must be given or withheld' });
  }
  if (status === 'withheld' && !reason_not_given?.trim()) {
    return res.status(400).json({ error: 'A clinical reason is required when withholding medication.' });
  }

  const row = await queryOne<{ id: number; patient_id: number; medicine_name: string; status: string; adm_status: string }>(
    `SELECT ma.id, ma.patient_id, ma.medicine_name, ma.status, a.status AS adm_status
     FROM medication_administrations ma
     INNER JOIN admissions a ON a.id = ma.admission_id
     WHERE ma.id = ?`,
    [marId]
  );
  if (!row) return res.status(404).json({ error: 'MAR entry not found' });
  if (row.adm_status === 'discharged') {
    return res.status(409).json({ error: 'Cannot administer MAR medications for a discharged admission.' });
  }
  if (row.status === 'given' || row.status === 'withheld') {
    return res.status(409).json({ error: `MAR entry is already marked '${row.status}'.` });
  }

  const chargeItemId = req.body?.charge_item_id ? Number(req.body.charge_item_id) : null;
  const chargeQty = req.body?.charge_quantity ? Number(req.body.charge_quantity) : 1;
  const marResult = await withTransaction(async () => {
    await execute(
      'UPDATE medication_administrations SET status = ?, reason_not_given = ?, administered_by_name = ?, administered_at = ? WHERE id = ?',
      [status, reason_not_given || null, req.user!.fullName, nowSql(), marId]
    );
    if (status === 'given' && chargeItemId) {
      const admRow = await queryOne<{ admission_id: number }>('SELECT admission_id FROM medication_administrations WHERE id = ?', [marId]);
      const charge = await postWardCharge(admRow!.admission_id, [{ item_id: chargeItemId, quantity: chargeQty }], `MAR #${marId} ${row.medicine_name}`, req, marId);
      if (!charge.ok) return charge;
      return { ok: true as const, charge };
    }
    return { ok: true as const, charge: null };
  });
  if (!marResult.ok) return res.status(marResult.httpStatus).json({ error: marResult.error });

  await writeAuditLog({
    user: req.user,
    action: 'ipd.mar.give',
    entityType: 'medication_administration',
    entityId: marId,
    patientId: row.patient_id,
    after: { medicine_name: row.medicine_name, status, reason_not_given, charge: marResult.charge?.invoiceNumber || null },
    req,
  });
  res.json({ ok: true, charge: marResult.charge });
});

router.post('/ipd/admissions/:id/discharge-order', requireAuth, requirePermission('ipd.discharge.create'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const {
    discharge_summary,
    discharge_condition = 'Improved',
    discharge_instructions,
    discharge_medications_note,
    follow_up_date,
  } = req.body || {};
  if (!discharge_summary?.trim()) return res.status(400).json({ error: 'Discharge summary is required.' });
  const adm = await queryOne<{ id: number; patient_id: number; admitting_doctor_id: number; attending_doctor_id: number | null; admission_number: string; status: string }>(
    'SELECT id, patient_id, admitting_doctor_id, attending_doctor_id, admission_number, status FROM admissions WHERE id = ?',
    [admId]
  );
  if (!adm) return res.status(404).json({ error: 'Admission not found' });
  if (isDoctorOnly(req.user!) && Number(adm.admitting_doctor_id) !== req.user!.id && Number(adm.attending_doctor_id || 0) !== req.user!.id) {
    const access = await assertPatientAccess(req.user!, adm.patient_id);
    if (!access.allowed) {
      return res.status(403).json({ error: 'Access denied: inpatient admission belongs to another clinician.' });
    }
  }
  if (adm.status !== 'admitted') {
    return res.status(409).json({ error: `Discharge order can only be created from 'admitted' status (current: ${adm.status}).` });
  }

  const ts = nowSql();
  await execute(
    `UPDATE admissions
     SET discharge_summary = ?, discharge_condition = ?, discharge_instructions = ?, discharge_medications_note = ?,
         follow_up_date = ?, discharge_signed_by = ?, discharge_signed_at = ?, status = 'discharge_ordered'
     WHERE id = ?`,
    [
      discharge_summary.trim(),
      String(discharge_condition || 'Improved').trim(),
      discharge_instructions?.trim() || null,
      discharge_medications_note?.trim() || null,
      follow_up_date?.trim() || null,
      req.user!.id,
      ts,
      admId,
    ]
  );

  // Auto-schedule follow-up appointment if follow_up_date provided
  let followUpAppointmentId: number | null = null;
  if (follow_up_date?.trim() && /^\d{4}-\d{2}-\d{2}$/.test(follow_up_date.trim())) {
    const fuDate = follow_up_date.trim();
    const assignedDoc = adm.attending_doctor_id || adm.admitting_doctor_id;
    const existingFu = await queryOne<{ id: number }>(
      "SELECT id FROM appointments WHERE patient_id = ? AND appointment_date = ? AND status != 'cancelled' LIMIT 1",
      [adm.patient_id, fuDate]
    );
    if (!existingFu) {
      const conflict = await queryOne<{ id: number }>(
        "SELECT id FROM appointments WHERE doctor_id = ? AND appointment_date = ? AND status NOT IN ('cancelled','no_show') AND start_time = '09:00' LIMIT 1",
        [assignedDoc, fuDate]
      );
      const startTime = conflict ? '14:00' : '09:00';
      const endTime = conflict ? '14:30' : '09:30';
      const fuRes = await execute(
        `INSERT INTO appointments (patient_id, doctor_id, appointment_date, start_time, end_time, visit_type, reason, status, created_by)
         VALUES (?, ?, ?, ?, ?, 'follow-up', ?, 'scheduled', ?)`,
        [adm.patient_id, assignedDoc, fuDate, startTime, endTime, `Post-discharge follow-up (${adm.admission_number})`, req.user!.id]
      );
      followUpAppointmentId = fuRes.insertId;
    }
  }

  await createNotification({
    targetRole: 'CSH',
    title: 'IPD Discharge Clearance Needed',
    message: `${adm.admission_number} has a discharge order awaiting financial clearance.`,
    severity: 'warning',
    entityType: 'admission',
    entityId: admId,
  });

  await writeAuditLog({
    user: req.user,
    action: 'ipd.discharge.create',
    entityType: 'admission',
    entityId: admId,
    patientId: adm.patient_id,
    after: { discharge_condition, follow_up_date },
    req,
  });
  res.json({ ok: true });
});

router.post('/ipd/admissions/:id/discharge-addendum', requireAuth, requirePermission('ipd.discharge.create', 'visit.update'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const note = String(req.body?.note || req.body?.addendum_text || '').trim();
  if (note.length < 5) return res.status(400).json({ error: 'Discharge addendum note (min 5 characters) is required.' });
  const adm = await queryOne<{ id: number; patient_id: number }>('SELECT id, patient_id FROM admissions WHERE id = ?', [admId]);
  if (!adm) return res.status(404).json({ error: 'Admission not found.' });
  if (isDoctorOnly(req.user!)) {
    const access = await assertPatientAccess(req.user!, adm.patient_id);
    if (!access.allowed) return res.status(403).json({ error: 'Access denied.' });
  }
  const reason = String(req.body?.reason || 'Post-discharge clinical addendum').trim();
  const inserted = await execute(
    `INSERT INTO clinical_note_addenda (entity_type, entity_id, admission_id, patient_id, addendum_text, reason, author_id)
     VALUES ('discharge_summary', ?, ?, ?, ?, ?, ?)`,
    [admId, admId, adm.patient_id, note, reason, req.user!.id]
  );
  await writeAuditLog({
    user: req.user,
    action: 'ipd.discharge.addendum',
    entityType: 'clinical_note_addendum',
    entityId: inserted.insertId,
    patientId: adm.patient_id,
    req,
  });
  res.status(201).json({ id: inserted.insertId });
});

router.post('/ipd/admissions/:id/clear', requireAuth, requirePermission('ipd.discharge.clear', 'ipd.discharge.override'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const { force_clearance_reason } = req.body || {};

  const result = await withTransaction(async () => {
    const adm = await queryOne<{
      id: number;
      patient_id: number;
      bed_id: number | null;
      bed_days_billed: number;
      admitted_at: string;
      status: string;
      patient_type: string;
      bill_status: string;
    }>(
      `SELECT a.id, a.patient_id, a.bed_id, a.bed_days_billed, a.admitted_at, a.status, p.patient_type, a.bill_status
       FROM admissions a
       INNER JOIN patients p ON p.id = a.patient_id
       WHERE a.id = ?`,
      [admId]
    );
    if (!adm) return { ok: false as const, error: 'Admission not found', httpStatus: 404 };
    if (adm.status === 'discharged') {
      return { ok: false as const, error: 'Admission has already been cleared and discharged.', httpStatus: 409 };
    }
    if (adm.status !== 'discharge_ordered') {
      const canForce = hasPermission(req.user!, 'ipd.discharge.override') && String(force_clearance_reason || '').trim().length >= 5;
      if (!canForce) {
        return {
          ok: false as const,
          error: `A signed doctor's discharge order is required before clearance (current status: ${adm.status}).`,
          httpStatus: 409,
        };
      }
    }

    const overrideApproval = await queryOne<{ id: number }>(
      "SELECT id FROM approval_requests WHERE request_type = 'discharge_override' AND entity_type = 'admission' AND entity_id = ? AND status = 'approved' ORDER BY id DESC LIMIT 1",
      [admId]
    );
    const overrideAllowed =
      Boolean(overrideApproval) || (hasPermission(req.user!, 'ipd.discharge.override') && String(force_clearance_reason || '').trim().length >= 5);
    const billFinalized = adm.bill_status === 'finalized';
    if (!billFinalized && !overrideAllowed) {
      return {
        ok: false as const,
        error:
          (adm.bill_status || 'open') === 'open'
            ? 'The ward has not sent the discharge bill list yet. The ward submits it, Finance finalizes it, then the cashier settles it.'
            : 'Finance has not finalized the discharge bill yet.',
        httpStatus: 409,
      };
    }
    if (billFinalized && !overrideAllowed) {
      const unused = await queryOne<{ total: number }>(
        "SELECT COALESCE(SUM(remaining_amount), 0) AS total FROM patient_deposits WHERE patient_id = ? AND status = 'active'",
        [adm.patient_id]
      );
      if (Number(unused?.total || 0) > 0.01) {
        return {
          ok: false as const,
          error: `Refund the unused deposit of ${Number(unused!.total).toFixed(2)} to the patient before discharge.`,
          httpStatus: 409,
        };
      }
    }

    // A finalized bill is frozen at the time the ward sent it, so no more bed days accrue.
    const daysStayed = Math.max(1, Math.ceil((Date.now() - new Date(adm.admitted_at).getTime()) / 86400000));
    const unbilledDays = billFinalized ? 0 : Math.max(0, daysStayed - Number(adm.bed_days_billed || 0));
    const unpaid = await queryOne<{ bal: number }>(
      "SELECT COALESCE(SUM(total_amount - paid_amount), 0) AS bal FROM invoices WHERE patient_id = ? AND status IN ('unpaid','partial')",
      [adm.patient_id]
    );
    const unpaidBal = Number(unpaid?.bal || 0);

    const hasFinancialGap = (adm.patient_type === 'self-pay' || adm.patient_type === 'credit') && (unbilledDays > 0 || unpaidBal > 0.01);
    if (hasFinancialGap) {
      const approvedOverride = await queryOne<{ id: number }>(
        "SELECT id FROM approval_requests WHERE request_type = 'discharge_override' AND entity_type = 'admission' AND entity_id = ? AND status = 'approved' ORDER BY id DESC LIMIT 1",
        [admId]
      );
      const canSelfOverride = hasPermission(req.user!, 'ipd.discharge.override') && Boolean(force_clearance_reason?.trim());
      if (!approvedOverride && !canSelfOverride) {
        if (unbilledDays > 0) {
          return {
            ok: false as const,
            error: `Unbilled inpatient stay: ${unbilledDays} day(s) of bed tariff not posted yet. Post Bed Charge or obtain Manager/Finance Discharge Override approval.`,
            httpStatus: 409,
          };
        }
        return {
          ok: false as const,
          error: `Outstanding balance of ${cur()}${unpaidBal.toFixed(2)} remains unpaid. Collect payment, apply deposit, or obtain Discharge Override approval.`,
          httpStatus: 402,
        };
      }
    }

    await execute("UPDATE admissions SET discharge_cleared = 1, status = 'discharged', discharged_at = ?, bill_status = 'closed' WHERE id = ?", [
      nowSql(),
      admId,
    ]);

    if (adm.bed_id) {
      await execute("UPDATE beds SET status = 'cleaning' WHERE id = ?", [adm.bed_id]);
    }

    await writeAuditLog({
      user: req.user,
      action: 'ipd.discharge.clear',
      entityType: 'admission',
      entityId: admId,
      patientId: adm.patient_id,
      reason: force_clearance_reason?.trim() || null,
      req,
    });
    return { ok: true as const };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(result);
});

router.get(
  '/ipd/deposit-rules',
  requireAuth,
  requirePermission('ipd.admission.read', 'billing.deposit.create', 'admin.config.manage', 'admin.user.manage'),
  async (req: AuthRequest, res: Response) => {
    const all = req.query.all === '1';
    const rules = await query(`SELECT * FROM ipd_deposit_rules ${all ? '' : 'WHERE active = 1'} ORDER BY active DESC, name ASC`);
    res.json({ rules });
  }
);

router.post('/admin/deposit-rules', requireAuth, requirePermission('admin.config.manage', 'admin.user.manage'), async (req: AuthRequest, res: Response) => {
  const c = cleanDepositRule(req.body || {});
  if (!c.ok) return res.status(400).json({ error: c.error });
  const ins = await execute(
    'INSERT INTO ipd_deposit_rules (name, rule_type, value, description, active, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [c.name, c.ruleType, c.value, c.description, c.active, req.user!.id, req.user!.id]
  );
  await writeAuditLog({ user: req.user, action: 'admin.deposit_rule.create', entityType: 'ipd_deposit_rule', entityId: ins.insertId, after: c, req });
  res.status(201).json({ id: ins.insertId });
});

router.put('/admin/deposit-rules/:id', requireAuth, requirePermission('admin.config.manage', 'admin.user.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const before = await queryOne('SELECT * FROM ipd_deposit_rules WHERE id = ?', [id]);
  if (!before) return res.status(404).json({ error: 'Deposit rule not found.' });
  const c = cleanDepositRule(req.body || {});
  if (!c.ok) return res.status(400).json({ error: c.error });
  await execute('UPDATE ipd_deposit_rules SET name = ?, rule_type = ?, value = ?, description = ?, active = ?, updated_by = ?, updated_at = ? WHERE id = ?', [
    c.name,
    c.ruleType,
    c.value,
    c.description,
    c.active,
    req.user!.id,
    nowSql(),
    id,
  ]);
  await writeAuditLog({ user: req.user, action: 'admin.deposit_rule.update', entityType: 'ipd_deposit_rule', entityId: id, before, after: c, req });
  res.json({ ok: true });
});

router.get('/ipd/admissions/:id/bill', requireAuth, requirePermission('ipd.admission.read', 'billing.invoice.read'), async (req: AuthRequest, res: Response) => {
  const bill = await buildAdmissionBill(Number(req.params.id));
  if (!bill) return res.status(404).json({ error: 'Admission not found.' });
  res.json(bill);
});

router.patch(
  '/ipd/admissions/:id/estimate',
  requireAuth,
  requirePermission('ipd.admission.create', 'ipd.bed.assign', 'billing.deposit.create'),
  async (req: AuthRequest, res: Response) => {
    const admId = Number(req.params.id);
    const estimate = Number(req.body?.estimated_total);
    const required = req.body?.deposit_required === undefined || req.body?.deposit_required === '' || req.body?.deposit_required === null ? NaN : Number(req.body.deposit_required);
    const note = String(req.body?.note || '').trim();
    if (!Number.isFinite(estimate) || estimate <= 0) return res.status(400).json({ error: 'A positive estimated total is required.' });
    let ruleId: number | null = null;
    let ruleDeposit = NaN;
    if (req.body?.deposit_rule_id) {
      const rule = await queryOne<DepositRule>('SELECT * FROM ipd_deposit_rules WHERE id = ? AND active = 1', [Number(req.body.deposit_rule_id)]);
      if (!rule) return res.status(400).json({ error: 'That deposit rule does not exist or is inactive.' });
      ruleId = rule.id;
      ruleDeposit = depositFromRule(rule, estimate);
    }
    // Staff may edit the amount the rule suggests; without a rule they must type it.
    const deposit = Number.isFinite(required) ? required : ruleDeposit;
    if (!Number.isFinite(deposit)) return res.status(400).json({ error: 'Choose a deposit rule or enter the deposit amount the patient must pay.' });
    if (deposit < 0 || deposit > estimate) return res.status(400).json({ error: 'The deposit must be between 0 and the estimated total.' });
    const adm = await queryOne<{ id: number; patient_id: number; status: string; bill_status: string; estimated_total: number }>(
      'SELECT id, patient_id, status, bill_status, estimated_total FROM admissions WHERE id = ?',
      [admId]
    );
    if (!adm) return res.status(404).json({ error: 'Admission not found.' });
    if (adm.status === 'discharged' || (adm.bill_status || 'open') !== 'open') {
      return res.status(409).json({ error: 'The estimate cannot change after the discharge bill is submitted.' });
    }
    await execute('UPDATE admissions SET estimated_total = ?, deposit_required = ?, estimate_note = ?, estimate_set_by = ?, deposit_rule_id = ? WHERE id = ?', [
      Number(estimate.toFixed(2)),
      Number(deposit.toFixed(2)),
      note || null,
      req.user!.id,
      ruleId,
      admId,
    ]);
    await createNotification({
      targetRole: 'CSH',
      title: 'Inpatient Deposit Due',
      message: `Admission #${admId}: estimate ${estimate.toFixed(2)}, deposit due ${deposit.toFixed(2)}.`,
      severity: 'info',
      entityType: 'admission',
      entityId: admId,
    });
    await writeAuditLog({
      user: req.user,
      action: 'ipd.estimate.set',
      entityType: 'admission',
      entityId: admId,
      patientId: adm.patient_id,
      before: { estimated_total: adm.estimated_total },
      after: { estimated_total: estimate, deposit_required: deposit, note, deposit_rule_id: ruleId, rule_suggested: Number.isFinite(ruleDeposit) ? ruleDeposit : null },
      req,
    });
    res.json({ ok: true, estimated_total: Number(estimate.toFixed(2)), deposit_required: Number(deposit.toFixed(2)) });
  }
);

router.get('/ipd/ward-stock', requireAuth, requirePermission('ipd.charge.post', 'ipd.mar.give', 'store.count.submit'), async (_req, res) => {
  const today = await getClinicToday();
  const items = await query(
    `SELECT si.id AS item_id, si.code AS item_code, si.name AS item_name, si.unit, si.category,
            SUM(sb.qty_on_hand) AS qty_available,
            MAX(CASE WHEN COALESCE(sb.unit_selling_price, 0) > 0 THEN sb.unit_selling_price ELSE COALESCE(si.selling_price, 0) END) AS unit_price
     FROM stock_batches sb
     INNER JOIN store_items si ON si.id = sb.item_id
     WHERE sb.location = ? AND sb.status = 'active' AND sb.qty_on_hand > 0 AND (sb.expiry_date IS NULL OR sb.expiry_date >= ?)
     GROUP BY si.id, si.code, si.name, si.unit, si.category
     ORDER BY si.name ASC`,
    [WARD_STOCK_LOCATION, today]
  );
  res.json({ items });
});

router.post('/ipd/admissions/:id/charges', requireAuth, requirePermission('ipd.charge.post', 'ipd.mar.give'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const note = req.body?.note ? String(req.body.note).trim() : null;
  const result = await withTransaction(() => postWardCharge(admId, items, note, req));
  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('store:updated', { wardCharge: result.invoiceNumber });
  res.status(201).json(result);
});

router.post(
  '/ipd/admissions/:id/bill/submit',
  requireAuth,
  requirePermission('ipd.charge.post', 'ipd.bed.assign'),
  async (req: AuthRequest, res: Response) => {
    const admId = Number(req.params.id);
    const result = await withTransaction(async () => {
      const adm = await queryOne<{ id: number; admission_number: string; patient_id: number; status: string; bill_status: string }>(
        'SELECT id, admission_number, patient_id, status, bill_status FROM admissions WHERE id = ?',
        [admId]
      );
      if (!adm) return { ok: false as const, error: 'Admission not found.', httpStatus: 404 };
      if (adm.status !== 'discharge_ordered') {
        return { ok: false as const, error: 'The ward sends the bill list after the doctor signs the discharge order.', httpStatus: 409 };
      }
      if ((adm.bill_status || 'open') !== 'open') {
        return { ok: false as const, error: `The bill list was already sent (status: ${adm.bill_status}).`, httpStatus: 409 };
      }
      const bed = await accrueBedCharges(admId, null, req, { onlyUnbilled: true });
      if (!bed.ok) return bed;
      await execute("UPDATE admissions SET bill_status = 'submitted', bill_submitted_by = ?, bill_submitted_at = ? WHERE id = ?", [
        req.user!.id,
        nowSql(),
        admId,
      ]);
      const bill = await buildAdmissionBill(admId);
      await createNotification({
        targetRole: 'ACC',
        title: 'Inpatient Bill Ready for Reconciliation',
        message: `${adm.admission_number}: billed ${bill!.totals.billed.toFixed(2)}, deposit available ${bill!.totals.deposit_available.toFixed(2)}.`,
        severity: 'warning',
        entityType: 'admission',
        entityId: admId,
      });
      await writeAuditLog({
        user: req.user,
        action: 'ipd.bill.submit',
        entityType: 'admission',
        entityId: admId,
        patientId: adm.patient_id,
        after: { finalBedInvoice: bed.invoiceNumber, totals: bill!.totals },
        req,
      });
      return { ok: true as const, finalBedInvoice: bed.invoiceNumber, totals: bill!.totals };
    });
    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    res.json(result);
  }
);

router.post('/ipd/admissions/:id/bill/return', requireAuth, requirePermission('ipd.bill.finalize'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 5) return res.status(400).json({ error: 'Tell the ward what is missing (min 5 characters).' });
  const adm = await queryOne<{ id: number; admission_number: string; patient_id: number; bill_status: string }>(
    'SELECT id, admission_number, patient_id, bill_status FROM admissions WHERE id = ?',
    [admId]
  );
  if (!adm) return res.status(404).json({ error: 'Admission not found.' });
  if (adm.bill_status !== 'submitted') return res.status(409).json({ error: 'Only a submitted bill can be sent back to the ward.' });
  await execute("UPDATE admissions SET bill_status = 'open', bill_submitted_by = NULL, bill_submitted_at = NULL WHERE id = ?", [admId]);
  await createNotification({
    targetRole: 'WRD',
    title: 'Inpatient Bill Sent Back',
    message: `${adm.admission_number}: ${reason}`,
    severity: 'warning',
    entityType: 'admission',
    entityId: admId,
  });
  await writeAuditLog({ user: req.user, action: 'ipd.bill.return', entityType: 'admission', entityId: admId, patientId: adm.patient_id, reason, req });
  res.json({ ok: true });
});

router.post('/ipd/admissions/:id/bill/finalize', requireAuth, requirePermission('ipd.bill.finalize'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const result = await withTransaction(async () => {
    const adm = await queryOne<{ id: number; admission_number: string; patient_id: number; bill_status: string; bill_submitted_by: number | null }>(
      'SELECT id, admission_number, patient_id, bill_status, bill_submitted_by FROM admissions WHERE id = ?',
      [admId]
    );
    if (!adm) return { ok: false as const, error: 'Admission not found.', httpStatus: 404 };
    if (adm.bill_status !== 'submitted') {
      return { ok: false as const, error: 'The ward has not sent the bill list yet, or it is already finalized.', httpStatus: 409 };
    }
    if (Number(adm.bill_submitted_by) === req.user!.id) {
      return { ok: false as const, error: 'Segregation of duties: the person who sent the bill list cannot finalize it.', httpStatus: 403 };
    }
    // Use the deposit against every open self-pay bill for this patient, oldest first.
    const open = await query<{ id: number }>(
      "SELECT id FROM invoices WHERE patient_id = ? AND payer_type = 'self-pay' AND status IN ('unpaid','partial') ORDER BY id ASC",
      [adm.patient_id]
    );
    let depositApplied = 0;
    for (const inv of open) depositApplied = Number((depositApplied + (await applyDepositsToInvoice(inv.id, req.user!.id))).toFixed(2));
    const bill = await buildAdmissionBill(admId);
    const t = bill!.totals;
    await execute(
      "UPDATE admissions SET bill_status = 'finalized', bill_finalized_by = ?, bill_finalized_at = ?, bill_total = ?, bill_balance_due = ?, bill_refund_due = ? WHERE id = ?",
      [req.user!.id, nowSql(), t.billed, t.balance_due, t.refund_due, admId]
    );
    await createNotification({
      targetRole: 'CSH',
      title: t.balance_due > 0 ? 'Collect Inpatient Balance' : t.refund_due > 0 ? 'Refund Inpatient Deposit' : 'Inpatient Bill Settled',
      message:
        t.balance_due > 0
          ? `${adm.admission_number}: collect ${t.balance_due.toFixed(2)} before discharge.`
          : t.refund_due > 0
            ? `${adm.admission_number}: refund ${t.refund_due.toFixed(2)} unused deposit before discharge.`
            : `${adm.admission_number}: deposit covers the bill exactly. Ready for clearance.`,
      severity: 'warning',
      entityType: 'admission',
      entityId: admId,
    });
    await writeAuditLog({
      user: req.user,
      action: 'ipd.bill.finalize',
      entityType: 'admission',
      entityId: admId,
      patientId: adm.patient_id,
      after: { depositApplied, totals: t },
      req,
    });
    return { ok: true as const, depositApplied, totals: t };
  });
  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(result);
});

router.post('/ipd/admissions/:id/bill/refund', requireAuth, requirePermission('billing.deposit.refund'), async (req: AuthRequest, res: Response) => {
  const admId = Number(req.params.id);
  const method = String(req.body?.refund_method || 'cash');
  if (!['cash', 'bank_transfer', 'mobile_money'].includes(method)) return res.status(400).json({ error: 'Refund method must be cash, bank_transfer, or mobile_money.' });
  const reference = req.body?.reference_number ? String(req.body.reference_number).trim() : null;
  const result = await withTransaction(async () => {
    const adm = await queryOne<{ id: number; admission_number: string; patient_id: number; bill_status: string }>(
      'SELECT id, admission_number, patient_id, bill_status FROM admissions WHERE id = ?',
      [admId]
    );
    if (!adm) return { ok: false as const, error: 'Admission not found.', httpStatus: 404 };
    if (adm.bill_status !== 'finalized') {
      return { ok: false as const, error: 'Finance must finalize the inpatient bill before any deposit is refunded.', httpStatus: 409 };
    }
    const bill = await buildAdmissionBill(admId);
    if (bill!.totals.self_pay_outstanding > 0.01) {
      return { ok: false as const, error: `Bills of ${bill!.totals.self_pay_outstanding.toFixed(2)} are still unpaid; settle them before refunding.`, httpStatus: 409 };
    }
    const deps = await query<{ id: number; deposit_number: string; remaining_amount: number }>(
      "SELECT id, deposit_number, remaining_amount FROM patient_deposits WHERE patient_id = ? AND status = 'active' AND remaining_amount > 0",
      [adm.patient_id]
    );
    const amount = Number(deps.reduce((s, d) => s + Number(d.remaining_amount), 0).toFixed(2));
    if (amount <= 0) return { ok: false as const, error: 'There is no unused deposit to refund.', httpStatus: 409 };
    const shift = await queryOne<{ id: number; expected_cash: number }>("SELECT id, expected_cash FROM cashier_shifts WHERE cashier_id = ? AND status = 'open'", [req.user!.id]);
    if (!shift) return { ok: false as const, error: 'Open a cashier shift before refunding a deposit.', httpStatus: 409 };
    if (method === 'cash' && Number(shift.expected_cash) < amount - 0.01) {
      return { ok: false as const, error: `The drawer holds ${Number(shift.expected_cash).toFixed(2)}; refund by bank or mobile instead.`, httpStatus: 409 };
    }
    for (const d of deps) {
      await execute("UPDATE patient_deposits SET remaining_amount = 0, status = 'refunded' WHERE id = ?", [d.id]);
    }
    if (method === 'cash') await execute('UPDATE cashier_shifts SET expected_cash = expected_cash - ? WHERE id = ?', [amount, shift.id]);
    const je = await postJournalEntry({
      sourceType: 'deposit_refund',
      sourceId: admId,
      description: `Unused deposit refunded at discharge ${adm.admission_number}`,
      postedBy: req.user!.id,
      lines: [
        { accountCode: '2010', debit: amount, memo: deps.map((d) => d.deposit_number).join(', ').slice(0, 200) },
        { accountCode: method === 'cash' ? '1010' : '1020', credit: amount, memo: reference || `${method} refund` },
      ],
    });
    await execute('UPDATE admissions SET bill_refunded_amount = ?, bill_refunded_by = ?, bill_refunded_at = ? WHERE id = ?', [amount, req.user!.id, nowSql(), admId]);
    await writeAuditLog({
      user: req.user,
      action: 'billing.deposit.refund',
      entityType: 'admission',
      entityId: admId,
      patientId: adm.patient_id,
      after: { amount, method, reference, deposits: deps.map((d) => d.deposit_number), journalEntryId: je.entryId },
      req,
    });
    return { ok: true as const, amount, method };
  });
  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(result);
});

router.patch('/ipd/beds/:id/status', requireAuth, requirePermission('ipd.bed.assign'), async (req: AuthRequest, res: Response) => {
  const bedId = Number(req.params.id);
  const { status } = req.body || {};
  if (!['vacant', 'cleaning', 'out_of_service'].includes(status)) {
    return res.status(400).json({ error: 'Invalid bed status update.' });
  }
  const activeOccupant = await queryOne<{ admission_number: string }>(
    "SELECT admission_number FROM admissions WHERE bed_id = ? AND status IN ('admitted','discharge_ordered','cleared') LIMIT 1",
    [bedId]
  );
  if (activeOccupant) {
    return res.status(409).json({
      error: `Bed is currently occupied by active admission ${activeOccupant.admission_number}. Transfer or discharge patient first.`,
    });
  }
  await execute('UPDATE beds SET status = ? WHERE id = ?', [status, bedId]);
  res.json({ ok: true });
});

export default router;
