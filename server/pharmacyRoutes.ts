import { Router, type NextFunction, type Request, type Response } from 'express';
import { execute, nextSequence, nowSql, query, queryOne, withTransaction } from './db.ts';
import {
  type AuthRequest,
  type AuthUser,
  assertDifferentUser,
  hasPermission,
  isDoctorOnly,
  requireAuth,
  requirePermission,
  writeAuditLog,
} from './auth.ts';
import { broadcastClinicEvent } from './realtime.ts';

export interface PharmacyRouterDeps {
  getClinicSettings: () => Promise<any>;
  getClinicToday: () => Promise<string>;
  syncMedicineFromBatches: (medicineId: number) => Promise<void>;
  findAllergyConflicts: (allergiesRaw: string | null | undefined, genericName: string) => boolean;
  canBypassPaymentGate: (
    user: AuthUser,
    isEmergencyVisit: boolean,
    bypassFlag: unknown,
    bypassReason: unknown
  ) => { allowed: boolean; reasonText: string };
  recordPaymentGateBypass: (opts: {
    visitId: number;
    patientId: number;
    entityType: string;
    entityId: number;
    user: AuthUser;
    reason: string;
    req: Request;
  }) => Promise<void>;
  closeVisit: (opts: {
    visitId: number;
    user: AuthUser;
    req: Request;
    forcePartialClose?: boolean;
    forceReason?: string;
  }) => Promise<{ ok: true } | { ok: false; error: string; httpStatus: number }>;
  createNotification: (opts: {
    targetRole: string;
    targetUserId?: number | null;
    title: string;
    message: string;
    severity?: 'info' | 'warning' | 'critical';
    entityType?: string;
    entityId?: number;
  }) => Promise<void>;
  postInvoiceAccrualJE: (opts: {
    invoiceId: number;
    invoiceNumber: string;
    payerType: string;
    totalAmount: number;
    postedBy: number;
    sourceType?: string;
    description?: string;
  }) => Promise<unknown>;
  hasInvoiceAccrualJE: (invoiceId: number) => Promise<boolean>;
  buildPerLineRevenueLines: (
    invoiceId: number,
    targetAmount: number,
    side: 'debit' | 'credit',
    memo: string
  ) => Promise<Array<{ accountCode: string; debit?: number; credit?: number; memo?: string }>>;
  postJournalEntry: (opts: {
    entryDate?: string;
    sourceType: string;
    sourceId?: number | null;
    description: string;
    postedBy: number;
    reversalOfId?: number | null;
    lines: Array<{ accountCode: string; debit?: number; credit?: number; memo?: string }>;
  }) => Promise<{ entryId: number; entryNumber: string; totalDebit: number; totalCredit: number }>;
}

const DEFAULT_PHARMACY_SETTINGS = {
  taxRatePercent: 0,
  maxDiscountPercent: 15,
  allowWalkInOtcSales: true,
  requirePrescriptionForRxOnly: true,
  allowPartialDispensing: true,
  allowManualPriceOverride: false,
  allowReturnRestockOnlyIfGood: true,
  expiryAlertDays: 30,
  prescriptionValidityDays: 30,
  defaultPaperSize: 'A4' as 'A4' | 'A5',
  autoSendWalkInToCashier: true,
  clinicTagline: 'Licensed Outpatient & Retail Dispensary',
};

function addDaysIso(baseDate: string, days: number): string {
  const dt = new Date(`${baseDate}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) {
    return new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);
  }
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function resolveDateRange(
  presetRaw: string | undefined,
  fromRaw: string | undefined,
  toRaw: string | undefined,
  today: string
): { preset: string; from: string; to: string } {
  const preset = (presetRaw || 'this_month').toLowerCase();
  const yr = today.slice(0, 4);
  const mo = today.slice(5, 7);

  if (preset === 'custom' && fromRaw && toRaw) {
    const f = fromRaw.slice(0, 10);
    const t = toRaw.slice(0, 10);
    return { preset: 'custom', from: f <= t ? f : t, to: f <= t ? t : f };
  }
  if (preset === 'today') return { preset, from: today, to: today };
  if (preset === 'yesterday') {
    const y = addDaysIso(today, -1);
    return { preset, from: y, to: y };
  }
  if (preset === 'this_week') {
    const dt = new Date(`${today}T00:00:00Z`);
    const day = dt.getUTCDay(); // 0=Sun..6=Sat
    const diffToMon = day === 0 ? -6 : 1 - day;
    return { preset, from: addDaysIso(today, diffToMon), to: today };
  }
  if (preset === 'last_week') {
    const dt = new Date(`${today}T00:00:00Z`);
    const day = dt.getUTCDay();
    const diffToMon = day === 0 ? -6 : 1 - day;
    const thisMon = addDaysIso(today, diffToMon);
    return { preset, from: addDaysIso(thisMon, -7), to: addDaysIso(thisMon, -1) };
  }
  if (preset === 'last_month') {
    const dt = new Date(`${yr}-${mo}-01T00:00:00Z`);
    dt.setUTCMonth(dt.getUTCMonth() - 1);
    const lYr = dt.getUTCFullYear();
    const lMo = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const lastDayDt = new Date(Date.UTC(lYr, dt.getUTCMonth() + 1, 0));
    return {
      preset,
      from: `${lYr}-${lMo}-01`,
      to: lastDayDt.toISOString().slice(0, 10),
    };
  }
  if (preset === 'annual' || preset === 'this_year') {
    return { preset: 'annual', from: `${yr}-01-01`, to: today };
  }
  // default: this_month
  return { preset: 'this_month', from: `${yr}-${mo}-01`, to: today };
}

async function getPharmacySettings() {
  const row = await queryOne<{ setting_value: string }>(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'pharmacy_config_json'"
  );
  if (!row?.setting_value) return { ...DEFAULT_PHARMACY_SETTINGS };
  try {
    return { ...DEFAULT_PHARMACY_SETTINGS, ...(JSON.parse(row.setting_value) as Record<string, unknown>) };
  } catch {
    return { ...DEFAULT_PHARMACY_SETTINGS };
  }
}

async function ensureStoreItemForMedicine(medicineId: number): Promise<number> {
  const existing = await queryOne<{ id: number }>('SELECT id FROM store_items WHERE medicine_id = ?', [medicineId]);
  if (existing) return existing.id;
  const med = await queryOne<{
    id: number;
    code: string;
    generic_name: string;
    medicine_name: string | null;
    strength: string;
    form: string;
    unit_of_measure: string | null;
    reorder_level: number;
    purchase_price: number;
    unit_price: number;
  }>('SELECT * FROM medicines WHERE id = ?', [medicineId]);
  if (!med) throw new Error('Medicine not found');
  const displayName = med.medicine_name
    ? `${med.medicine_name} (${med.generic_name} ${med.strength})`.trim()
    : `${med.generic_name} ${med.strength}`.trim();
  const res = await execute(
    'INSERT INTO store_items (code, name, category, unit, medicine_id, reorder_level, unit_cost, selling_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      med.code,
      displayName,
      'medicine',
      med.unit_of_measure || med.form || 'Unit',
      med.id,
      Number(med.reorder_level || 20),
      Number(med.purchase_price || Number(med.unit_price || 0) * 0.55),
      Number(med.unit_price || 0),
    ]
  );
  return res.insertId;
}

async function getDoctorAttribution(doctorId: number | null | undefined) {
  if (!doctorId) {
    return {
      doctorName: 'Attending Clinician',
      doctorDepartment: 'Outpatient Department',
      doctorLicense: null as string | null,
    };
  }
  const row = await queryOne<{
    full_name: string;
    specialty: string | null;
    hr_dept: string | null;
    hr_lic: string | null;
    contract_dept: string | null;
    contract_lic: string | null;
    dept_name: string | null;
  }>(
    `SELECT u.full_name, u.specialty,
            he.department_name AS hr_dept, he.licence_number AS hr_lic,
            sc.department_name AS contract_dept, sc.licence_number AS contract_lic,
            (SELECT d.name FROM user_departments ud INNER JOIN departments d ON d.id = ud.department_id
             WHERE ud.user_id = u.id ORDER BY ud.is_primary DESC, ud.department_id ASC LIMIT 1) AS dept_name
     FROM users u
     LEFT JOIN hr_employees he ON he.user_id = u.id
     LEFT JOIN staff_contracts sc ON sc.user_id = u.id
     WHERE u.id = ?
     LIMIT 1`,
    [doctorId]
  );
  return {
    doctorName: row?.full_name || 'Attending Clinician',
    doctorDepartment: row?.hr_dept || row?.contract_dept || row?.dept_name || row?.specialty || 'Outpatient Department',
    doctorLicense: row?.hr_lic || row?.contract_lic || null,
  };
}

export async function computePharmacyAnalytics(
  deps: PharmacyRouterDeps,
  opts: { preset?: string; from?: string; to?: string } = {}
) {
  const today = await deps.getClinicToday();
  const phmSettings = await getPharmacySettings();
  const alertDays = Number(phmSettings.expiryAlertDays || 30);
  const alertCutoff = addDaysIso(today, alertDays);
  const range = resolveDateRange(opts.preset, opts.from, opts.to, today);

  const weekStart = addDaysIso(today, -6);
  const monthStart = `${today.slice(0, 7)}-01`;
  const twelveMonthsAgo = `${addDaysIso(monthStart, -335).slice(0, 7)}-01`;
  const fourteenDaysAgo = addDaysIso(today, -13);

  const [
    salesTodayRow,
    salesWeekRow,
    salesMonthRow,
    rangeSalesRow,
    rxSalesRangeRow,
    walkInSalesRangeRow,
    pendingRxRow,
    partialRxRow,
    completedRxRow,
    refundedSalesRow,
    unitsSoldTodayRow,
    lowStockRow,
    outOfStockRow,
    expiring30dRow,
    expiredBatchesRow,
    inventoryValRow,
    pendingPoRow,
    pendingReturnsRow,
    pendingCashierSalesRow,
    dispenseQueue,
    lowStockMedicines,
    expiringBatches,
    dailyTrendRows,
    monthlyRevRows,
    topMedicinesRows,
    topCategoriesRows,
    paymentMethodRows,
    rangeCogsRow,
    weeklyCompareRows,
  ] = await Promise.all([
    queryOne<{ cnt: number; revenue: number }>(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS revenue
       FROM pharmacy_sales
       WHERE payment_status IN ('paid','refunded') AND substr(COALESCE(paid_at, created_at), 1, 10) = ?`,
      [today]
    ),
    queryOne<{ cnt: number; revenue: number }>(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS revenue
       FROM pharmacy_sales
       WHERE payment_status IN ('paid','refunded') AND substr(COALESCE(paid_at, created_at), 1, 10) >= ?`,
      [weekStart]
    ),
    queryOne<{ cnt: number; revenue: number }>(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS revenue
       FROM pharmacy_sales
       WHERE payment_status IN ('paid','refunded') AND substr(COALESCE(paid_at, created_at), 1, 10) >= ?`,
      [monthStart]
    ),
    queryOne<{ cnt: number; revenue: number; tax_total: number; discount_total: number }>(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS revenue,
              COALESCE(SUM(tax_amount), 0) AS tax_total, COALESCE(SUM(discount_amount), 0) AS discount_total
       FROM pharmacy_sales
       WHERE payment_status IN ('paid','refunded')
         AND substr(COALESCE(paid_at, created_at), 1, 10) BETWEEN ? AND ?`,
      [range.from, range.to]
    ),
    queryOne<{ cnt: number; revenue: number }>(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS revenue
       FROM pharmacy_sales
       WHERE sale_type = 'prescription' AND payment_status IN ('paid','refunded')
         AND substr(COALESCE(paid_at, created_at), 1, 10) BETWEEN ? AND ?`,
      [range.from, range.to]
    ),
    queryOne<{ cnt: number; revenue: number }>(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS revenue
       FROM pharmacy_sales
       WHERE sale_type = 'walk_in' AND payment_status IN ('paid','refunded')
         AND substr(COALESCE(paid_at, created_at), 1, 10) BETWEEN ? AND ?`,
      [range.from, range.to]
    ),
    queryOne<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM prescriptions WHERE status IN ('awaiting_stock_check','pending_payment','pending','paid_ready_to_dispense')"
    ),
    queryOne<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM prescriptions WHERE status IN ('partial','partially_dispensed')"
    ),
    queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM prescriptions WHERE status = 'dispensed'"),
    queryOne<{ cnt: number; refund_total: number }>(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_refund_amount), 0) AS refund_total
       FROM pharmacy_returns
       WHERE status = 'approved'
         AND substr(COALESCE(refunded_at, decided_at, requested_at), 1, 10) BETWEEN ? AND ?`,
      [range.from, range.to]
    ),
    queryOne<{ units: number }>(
      `SELECT COALESCE(SUM(pdi.dispensed_now_qty), 0) AS units
       FROM pharmacy_dispense_items pdi
       INNER JOIN pharmacy_dispense_records pdr ON pdr.id = pdi.dispense_record_id
       WHERE substr(pdr.dispensed_at, 1, 10) = ?`,
      [today]
    ),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM medicines WHERE active = 1 AND stock_qty > 0 AND stock_qty <= reorder_level'),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM medicines WHERE active = 1 AND stock_qty <= 0'),
    queryOne<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM stock_batches WHERE qty_on_hand > 0 AND status = 'active' AND expiry_date IS NOT NULL AND expiry_date >= ? AND expiry_date <= ?",
      [today, alertCutoff]
    ),
    queryOne<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM stock_batches WHERE qty_on_hand > 0 AND status = 'active' AND expiry_date IS NOT NULL AND expiry_date < ?",
      [today]
    ),
    queryOne<{ total_value: number; total_units: number }>(
      "SELECT COALESCE(SUM(qty_on_hand * unit_cost), 0) AS total_value, COALESCE(SUM(qty_on_hand), 0) AS total_units FROM stock_batches WHERE qty_on_hand > 0 AND status = 'active'"
    ),
    queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM pharmacy_purchase_orders WHERE status IN ('ordered','partial')"),
    queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM pharmacy_returns WHERE status = 'pending_approval'"),
    queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM pharmacy_sales WHERE payment_status = 'pending_payment'"),
    query(
      `SELECT pr.id, pr.prescription_number, pr.visit_id, pr.patient_id, pr.status, pr.notes, pr.created_at,
              p.mrn, p.first_name, p.last_name,
              u.full_name AS doctor_name,
              i.invoice_number, i.status AS invoice_status,
              (SELECT COUNT(*) FROM prescription_items pi WHERE pi.prescription_id = pr.id) AS item_count
       FROM prescriptions pr
       INNER JOIN patients p ON p.id = pr.patient_id
       LEFT JOIN users u ON u.id = pr.doctor_id
       LEFT JOIN invoices i ON i.id = pr.invoice_id
       WHERE pr.status IN ('paid_ready_to_dispense','awaiting_stock_check','pending_payment','pending','partial','partially_dispensed')
       ORDER BY CASE WHEN pr.status = 'paid_ready_to_dispense' THEN 0 WHEN pr.status = 'partial' THEN 1 ELSE 2 END, pr.id DESC
       LIMIT 15`
    ),
    query(
      `SELECT id, code, medicine_name, generic_name, strength, form, stock_qty, reorder_level, expiry_date
       FROM medicines
       WHERE active = 1 AND stock_qty <= reorder_level
       ORDER BY stock_qty ASC, generic_name ASC
       LIMIT 12`
    ),
    query(
      `SELECT sb.id, sb.batch_number, sb.location, sb.expiry_date, sb.qty_on_hand,
              si.code AS item_code, si.name AS item_name, si.unit
       FROM stock_batches sb
       INNER JOIN store_items si ON si.id = sb.item_id
       WHERE sb.qty_on_hand > 0 AND sb.status = 'active' AND sb.expiry_date IS NOT NULL AND sb.expiry_date <= ?
       ORDER BY sb.expiry_date ASC
       LIMIT 12`,
      [alertCutoff]
    ),
    query<{
      day: string;
      sale_type: string;
      tx_count: number;
      revenue: number;
      cogs: number;
    }>(
      `SELECT substr(COALESCE(ps.paid_at, ps.created_at), 1, 10) AS day,
              ps.sale_type,
              COUNT(DISTINCT ps.id) AS tx_count,
              COALESCE(SUM(ps.total_amount), 0) AS revenue,
              COALESCE((SELECT SUM(psi.purchase_cost * psi.dispensed_qty) FROM pharmacy_sale_items psi WHERE psi.sale_id IN (
                SELECT ps2.id FROM pharmacy_sales ps2 WHERE ps2.payment_status IN ('paid','refunded')
                  AND ps2.sale_type = ps.sale_type
                  AND substr(COALESCE(ps2.paid_at, ps2.created_at), 1, 10) = substr(COALESCE(ps.paid_at, ps.created_at), 1, 10)
              )), 0) AS cogs
       FROM pharmacy_sales ps
       WHERE ps.payment_status IN ('paid','refunded')
         AND substr(COALESCE(ps.paid_at, ps.created_at), 1, 10) BETWEEN ? AND ?
       GROUP BY day, ps.sale_type
       ORDER BY day ASC`,
      [fourteenDaysAgo, today]
    ),
    query<{ month: string; revenue: number; tx_count: number; cogs: number }>(
      `SELECT substr(COALESCE(ps.paid_at, ps.created_at), 1, 7) AS month,
              COUNT(*) AS tx_count,
              COALESCE(SUM(ps.total_amount), 0) AS revenue,
              COALESCE((SELECT SUM(psi.purchase_cost * psi.quantity)
                        FROM pharmacy_sale_items psi
                        INNER JOIN pharmacy_sales ps2 ON ps2.id = psi.sale_id
                        WHERE ps2.payment_status IN ('paid','refunded')
                          AND substr(COALESCE(ps2.paid_at, ps2.created_at), 1, 7) = substr(COALESCE(ps.paid_at, ps.created_at), 1, 7)), 0) AS cogs
       FROM pharmacy_sales ps
       WHERE ps.payment_status IN ('paid','refunded')
         AND substr(COALESCE(ps.paid_at, ps.created_at), 1, 10) >= ?
       GROUP BY month
       ORDER BY month ASC`,
      [twelveMonthsAgo]
    ),
    query<{
      medicine_id: number;
      code: string;
      medicine_name: string;
      generic_name: string;
      units_sold: number;
      revenue: number;
      cogs: number;
    }>(
      `SELECT psi.medicine_id, psi.code, psi.medicine_name, psi.generic_name,
              COALESCE(SUM(psi.quantity - psi.returned_qty), 0) AS units_sold,
              COALESCE(SUM(psi.line_total), 0) AS revenue,
              COALESCE(SUM(psi.purchase_cost * (psi.quantity - psi.returned_qty)), 0) AS cogs
       FROM pharmacy_sale_items psi
       INNER JOIN pharmacy_sales ps ON ps.id = psi.sale_id
       WHERE ps.payment_status IN ('paid','refunded')
         AND substr(COALESCE(ps.paid_at, ps.created_at), 1, 10) BETWEEN ? AND ?
       GROUP BY psi.medicine_id, psi.code, psi.medicine_name, psi.generic_name
       ORDER BY revenue DESC, units_sold DESC
       LIMIT 10`,
      [range.from, range.to]
    ),
    query<{ category: string; units_sold: number; revenue: number }>(
      `SELECT COALESCE(NULLIF(m.category, ''), 'General') AS category,
              COALESCE(SUM(psi.quantity - psi.returned_qty), 0) AS units_sold,
              COALESCE(SUM(psi.line_total), 0) AS revenue
       FROM pharmacy_sale_items psi
       INNER JOIN pharmacy_sales ps ON ps.id = psi.sale_id
       INNER JOIN medicines m ON m.id = psi.medicine_id
       WHERE ps.payment_status IN ('paid','refunded')
         AND substr(COALESCE(ps.paid_at, ps.created_at), 1, 10) BETWEEN ? AND ?
       GROUP BY category
       ORDER BY revenue DESC`,
      [range.from, range.to]
    ),
    query<{ payment_method: string; tx_count: number; total_amount: number }>(
      `SELECT COALESCE(NULLIF(payment_method, ''), 'other') AS payment_method,
              COUNT(*) AS tx_count,
              COALESCE(SUM(total_amount), 0) AS total_amount
       FROM pharmacy_sales
       WHERE payment_status IN ('paid','refunded')
         AND substr(COALESCE(paid_at, created_at), 1, 10) BETWEEN ? AND ?
       GROUP BY payment_method
       ORDER BY total_amount DESC`,
      [range.from, range.to]
    ),
    queryOne<{ cogs: number }>(
      `SELECT COALESCE(SUM(psi.purchase_cost * (psi.quantity - psi.returned_qty)), 0) AS cogs
       FROM pharmacy_sale_items psi
       INNER JOIN pharmacy_sales ps ON ps.id = psi.sale_id
       WHERE ps.payment_status IN ('paid','refunded')
         AND substr(COALESCE(ps.paid_at, ps.created_at), 1, 10) BETWEEN ? AND ?`,
      [range.from, range.to]
    ),
    query<{ period_bucket: string; revenue: number; tx_count: number }>(
      `SELECT CASE WHEN substr(COALESCE(paid_at, created_at), 1, 10) >= ? THEN 'current_week' ELSE 'previous_week' END AS period_bucket,
              COUNT(*) AS tx_count,
              COALESCE(SUM(total_amount), 0) AS revenue
       FROM pharmacy_sales
       WHERE payment_status IN ('paid','refunded')
         AND substr(COALESCE(paid_at, created_at), 1, 10) BETWEEN ? AND ?
       GROUP BY period_bucket`,
      [addDaysIso(today, -6), addDaysIso(today, -13), today]
    ),
  ]);

  // Shape 14-day daily sales trend merging prescription + walk_in
  const dailyMap = new Map<string, { day: string; rxRevenue: number; walkInRevenue: number; totalRevenue: number; totalCogs: number; txCount: number }>();
  for (let i = 13; i >= 0; i--) {
    const d = addDaysIso(today, -i);
    dailyMap.set(d, { day: d, rxRevenue: 0, walkInRevenue: 0, totalRevenue: 0, totalCogs: 0, txCount: 0 });
  }
  for (const r of dailyTrendRows) {
    const slot = dailyMap.get(r.day) || { day: r.day, rxRevenue: 0, walkInRevenue: 0, totalRevenue: 0, totalCogs: 0, txCount: 0 };
    const rev = Number(r.revenue || 0);
    if (r.sale_type === 'walk_in') slot.walkInRevenue = Number((slot.walkInRevenue + rev).toFixed(2));
    else slot.rxRevenue = Number((slot.rxRevenue + rev).toFixed(2));
    slot.totalRevenue = Number((slot.totalRevenue + rev).toFixed(2));
    slot.totalCogs = Number((slot.totalCogs + Number(r.cogs || 0)).toFixed(2));
    slot.txCount += Number(r.tx_count || 0);
    dailyMap.set(r.day, slot);
  }

  const rangeRev = Number(Number(rangeSalesRow?.revenue || 0).toFixed(2));
  const rangeRefunds = Number(Number(refundedSalesRow?.refund_total || 0).toFixed(2));
  const rangeNetRev = Number((rangeRev - rangeRefunds).toFixed(2));
  const rangeCogs = Number(Number(rangeCogsRow?.cogs || 0).toFixed(2));
  const rangeProfit = Number((rangeNetRev - rangeCogs).toFixed(2));

  const readyToDispenseCnt = dispenseQueue.filter((q) => q.status === 'paid_ready_to_dispense').length;
  const alerts: Array<{ id: string; severity: 'critical' | 'warning' | 'info'; title: string; detail: string; actionTab: string }> = [];
  if (Number(outOfStockRow?.cnt || 0) > 0) {
    alerts.push({
      id: 'out_of_stock',
      severity: 'critical',
      title: `${outOfStockRow?.cnt} Out-of-Stock Medicines`,
      detail: 'Dispensary FEFO shelves have zero sellable units for one or more active catalog drugs.',
      actionTab: 'pharmacy_procurement',
    });
  }
  if (Number(expiredBatchesRow?.cnt || 0) > 0) {
    alerts.push({
      id: 'expired_batches',
      severity: 'critical',
      title: `${expiredBatchesRow?.cnt} Expired Batch(es) Active`,
      detail: 'Expired stock batches exist and are blocked from dispensing. Quarantine or write off immediately.',
      actionTab: 'pharmacy_catalog',
    });
  }
  if (Number(expiring30dRow?.cnt || 0) > 0) {
    alerts.push({
      id: 'expiring_soon',
      severity: 'warning',
      title: `${expiring30dRow?.cnt} Batch(es) Expiring Within ${alertDays} Days`,
      detail: 'FEFO prioritizes earliest expiry automatically; review slow-moving batches.',
      actionTab: 'pharmacy_reports',
    });
  }
  if (Number(lowStockRow?.cnt || 0) > 0) {
    alerts.push({
      id: 'low_stock',
      severity: 'warning',
      title: `${lowStockRow?.cnt} Low-Stock Reorder Alerts`,
      detail: 'Stock has dropped to or below minimum reorder threshold.',
      actionTab: 'pharmacy_procurement',
    });
  }
  if (Number(pendingCashierSalesRow?.cnt || 0) > 0) {
    alerts.push({
      id: 'pending_cashier',
      severity: 'info',
      title: `${pendingCashierSalesRow?.cnt} Pharmacy Bill(s) Awaiting Cashier`,
      detail: 'Payment confirmation is pending at Cashier before dispensing can proceed.',
      actionTab: 'pharmacy_sales',
    });
  }
  if (Number(pendingReturnsRow?.cnt || 0) > 0) {
    alerts.push({
      id: 'pending_returns',
      severity: 'warning',
      title: `${pendingReturnsRow?.cnt} Return Request(s) Pending Approval`,
      detail: 'A separate approver must review return condition and authorize refund.',
      actionTab: 'pharmacy_returns',
    });
  }

  const curWeek = weeklyCompareRows.find((w) => w.period_bucket === 'current_week') || { revenue: 0, tx_count: 0 };
  const prevWeek = weeklyCompareRows.find((w) => w.period_bucket === 'previous_week') || { revenue: 0, tx_count: 0 };

  return {
    range,
    today,
    metrics: {
      // Legacy keys preserved for existing views
      readyToDispense: readyToDispenseCnt,
      pendingPayment: Number(pendingCashierSalesRow?.cnt || 0),
      dispensedToday: Number(unitsSoldTodayRow?.units || 0),
      lowStockCount: Number(lowStockRow?.cnt || 0) + Number(outOfStockRow?.cnt || 0),
      expiringBatchesCount: Number(expiring30dRow?.cnt || 0),
      pendingRequisitions: Number(pendingPoRow?.cnt || 0),
      // Full 16+ Pharmacy KPIs
      salesTodayCount: Number(salesTodayRow?.cnt || 0),
      revenueToday: Number(Number(salesTodayRow?.revenue || 0).toFixed(2)),
      salesWeekCount: Number(salesWeekRow?.cnt || 0),
      revenueWeek: Number(Number(salesWeekRow?.revenue || 0).toFixed(2)),
      salesMonthCount: Number(salesMonthRow?.cnt || 0),
      revenueMonth: Number(Number(salesMonthRow?.revenue || 0).toFixed(2)),
      rangeSalesCount: Number(rangeSalesRow?.cnt || 0),
      rangeRevenue: rangeRev,
      rangeNetRevenue: rangeNetRev,
      rangeCogs,
      rangeGrossProfit: rangeProfit,
      rxSalesCount: Number(rxSalesRangeRow?.cnt || 0),
      rxSalesRevenue: Number(Number(rxSalesRangeRow?.revenue || 0).toFixed(2)),
      walkInSalesCount: Number(walkInSalesRangeRow?.cnt || 0),
      walkInSalesRevenue: Number(Number(walkInSalesRangeRow?.revenue || 0).toFixed(2)),
      pendingPrescriptions: Number(pendingRxRow?.cnt || 0),
      partiallyDispensedCount: Number(partialRxRow?.cnt || 0),
      completedPrescriptions: Number(completedRxRow?.cnt || 0),
      refundedSalesCount: Number(refundedSalesRow?.cnt || 0),
      refundedAmount: rangeRefunds,
      unitsDispensedToday: Number(unitsSoldTodayRow?.units || 0),
      outOfStockCount: Number(outOfStockRow?.cnt || 0),
      expiredBatchesCount: Number(expiredBatchesRow?.cnt || 0),
      inventoryValuation: Number(Number(inventoryValRow?.total_value || 0).toFixed(2)),
      inventoryUnits: Number(inventoryValRow?.total_units || 0),
      pendingPoCount: Number(pendingPoRow?.cnt || 0),
      pendingReturnsCount: Number(pendingReturnsRow?.cnt || 0),
    },
    charts: {
      dailySalesTrend: [...dailyMap.values()],
      weeklyComparison: [
        { label: 'Previous 7 Days', revenue: Number(Number(prevWeek.revenue || 0).toFixed(2)), txCount: Number(prevWeek.tx_count || 0) },
        { label: 'Current 7 Days', revenue: Number(Number(curWeek.revenue || 0).toFixed(2)), txCount: Number(curWeek.tx_count || 0) },
      ],
      monthlyRevenue: monthlyRevRows.map((m) => ({
        month: m.month,
        revenue: Number(Number(m.revenue || 0).toFixed(2)),
        cogs: Number(Number(m.cogs || 0).toFixed(2)),
        profit: Number((Number(m.revenue || 0) - Number(m.cogs || 0)).toFixed(2)),
        txCount: Number(m.tx_count || 0),
      })),
      rxVsWalkIn: [
        { type: 'Prescription', count: Number(rxSalesRangeRow?.cnt || 0), revenue: Number(Number(rxSalesRangeRow?.revenue || 0).toFixed(2)) },
        { type: 'Walk-In OTC', count: Number(walkInSalesRangeRow?.cnt || 0), revenue: Number(Number(walkInSalesRangeRow?.revenue || 0).toFixed(2)) },
      ],
      topSellingMedicines: topMedicinesRows.map((m) => ({
        ...m,
        units_sold: Number(m.units_sold || 0),
        revenue: Number(Number(m.revenue || 0).toFixed(2)),
        profit: Number((Number(m.revenue || 0) - Number(m.cogs || 0)).toFixed(2)),
      })),
      topCategories: topCategoriesRows.map((c) => ({
        category: c.category,
        unitsSold: Number(c.units_sold || 0),
        revenue: Number(Number(c.revenue || 0).toFixed(2)),
      })),
      paymentMethods: paymentMethodRows.map((p) => ({
        method: p.payment_method,
        txCount: Number(p.tx_count || 0),
        amount: Number(Number(p.total_amount || 0).toFixed(2)),
      })),
    },
    alerts,
    dispenseQueue,
    lowStockMedicines,
    expiringBatches,
  };
}

export function createPharmacyRouter(deps: PharmacyRouterDeps) {
  const r = Router();
  for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
    const orig = r[method].bind(r);
    (r as unknown as Record<string, (...args: unknown[]) => unknown>)[method] = (...args: unknown[]) => {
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

  // ---------------------------------------------------------------------------
  // 1. ANALYTICS & REAL-TIME DASHBOARD PAYLOAD
  // ---------------------------------------------------------------------------
  r.get(
    '/analytics',
    requireAuth,
    requirePermission('pharmacy.prescription.read', 'pharmacy.dispense', 'pharmacy.report.view'),
    async (req, res) => {
      const data = await computePharmacyAnalytics(deps, {
        preset: req.query.preset ? String(req.query.preset) : undefined,
        from: req.query.from ? String(req.query.from) : undefined,
        to: req.query.to ? String(req.query.to) : undefined,
      });
      res.json(data);
    }
  );

  // ---------------------------------------------------------------------------
  // 2. PRESCRIPTION QUEUE, MULTI-ROUND BILLING & ATOMIC FEFO DISPENSING
  // ---------------------------------------------------------------------------
  r.get(
    '/prescriptions',
    requireAuth,
    requirePermission('pharmacy.prescription.read'),
    async (req: AuthRequest, res: Response) => {
      const doctorScoped = isDoctorOnly(req.user!);
      const statusFilter = req.query.status ? String(req.query.status).trim() : '';
      const rxTypeFilter = req.query.prescription_type ? String(req.query.prescription_type).trim().toUpperCase() : '';
      const qSearch = req.query.q ? String(req.query.q).trim() : '';

      const clauses: string[] = [];
      const params: unknown[] = [];
      if (doctorScoped) {
        clauses.push('(v.doctor_id = ? OR pr.doctor_id = ? OR adm.attending_doctor_id = ? OR adm.admitting_doctor_id = ?)');
        params.push(req.user!.id, req.user!.id, req.user!.id, req.user!.id);
      }
      if (statusFilter && statusFilter !== 'all') {
        clauses.push('pr.status = ?');
        params.push(statusFilter);
      }
      if (rxTypeFilter && ['OUTPATIENT', 'INPATIENT', 'DISCHARGE'].includes(rxTypeFilter)) {
        clauses.push("COALESCE(pr.prescription_type, 'OUTPATIENT') = ?");
        params.push(rxTypeFilter);
      }
      if (qSearch) {
        const like = `%${qSearch}%`;
        clauses.push('(pr.prescription_number LIKE ? OR p.mrn LIKE ? OR p.first_name LIKE ? OR p.last_name LIKE ? OR u.full_name LIKE ? OR adm.admission_number LIKE ? OR b.bed_number LIKE ?)');
        params.push(like, like, like, like, like, like, like);
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const prescriptions = await query<Record<string, unknown>>(
        `SELECT pr.*,
                COALESCE(pr.prescription_type, 'OUTPATIENT') AS prescription_type,
                p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.phone, p.allergies, p.patient_type,
                u.full_name AS doctor_name, u.specialty AS doctor_specialty,
                COALESCE(he.department_name, sc.department_name, u.specialty, 'Outpatient Department') AS doctor_department,
                COALESCE(he.licence_number, sc.licence_number) AS doctor_license,
                i.invoice_number, i.status AS invoice_status, i.total_amount AS invoice_total, i.paid_amount AS invoice_paid,
                v.visit_number, v.workflow_stage, v.status AS visit_status, v.doctor_id AS visit_doctor_id,
                COALESCE(v.diagnosis_code, (SELECT cd.icd_code FROM clinical_diagnoses cd WHERE (cd.visit_id = v.id OR (pr.admission_id IS NOT NULL AND cd.admission_id = pr.admission_id)) AND cd.diagnosis_type = 'primary' ORDER BY cd.id ASC LIMIT 1)) AS diagnosis_code,
                COALESCE(v.diagnosis_text, adm.admission_diagnosis) AS diagnosis_text,
                adm.admission_number, adm.status AS admission_status,
                w.name AS ward_name,
                b.room_number, b.bed_number
         FROM prescriptions pr
         INNER JOIN patients p ON p.id = pr.patient_id
         INNER JOIN users u ON u.id = pr.doctor_id
         LEFT JOIN hr_employees he ON he.user_id = u.id
         LEFT JOIN staff_contracts sc ON sc.user_id = u.id
         LEFT JOIN visits v ON v.id = pr.visit_id
         LEFT JOIN admissions adm ON adm.id = pr.admission_id
         LEFT JOIN wards w ON w.id = adm.ward_id
         LEFT JOIN beds b ON b.id = COALESCE(pr.bed_id, adm.bed_id)
         LEFT JOIN invoices i ON i.id = pr.invoice_id
         ${whereSql}
         ORDER BY pr.id DESC LIMIT 80`,
        params
      );

      if (prescriptions.length > 0) {
        const rxIds = prescriptions.map((p) => Number(p.id));
        const ph = rxIds.map(() => '?').join(',');
        const [allItems, allSales, allDispenses] = await Promise.all([
          query<Record<string, unknown>>(
            `SELECT pi.*, m.code, m.medicine_name, m.generic_name, m.brand_name, m.strength, m.form, m.unit_of_measure,
                    m.stock_qty, m.unit_price AS catalog_unit_price, m.purchase_price, m.classification,
                    m.prescription_required, m.batch_number, m.expiry_date,
                    si.id AS store_item_id,
                    COALESCE(pi.master_id, ib.master_id) AS resolved_master_id
             FROM prescription_items pi
             INNER JOIN medicines m ON m.id = pi.medicine_id
             LEFT JOIN store_items si ON si.medicine_id = m.id
             LEFT JOIN inventory_brand_skus ib ON ib.medicine_id = m.id
             WHERE pi.prescription_id IN (${ph})
             ORDER BY pi.id ASC`,
            rxIds
          ),
          query<Record<string, unknown>>(
            `SELECT ps.*, i.invoice_number, i.status AS invoice_status
             FROM pharmacy_sales ps
             LEFT JOIN invoices i ON i.id = ps.invoice_id
             WHERE ps.prescription_id IN (${ph})
             ORDER BY ps.id DESC`,
            rxIds
          ),
          query<Record<string, unknown>>(
            `SELECT * FROM pharmacy_dispense_records WHERE prescription_id IN (${ph}) ORDER BY id DESC`,
            rxIds
          ),
        ]);

        const today = await deps.getClinicToday();
        const masterIds = [...new Set(allItems.map((i) => Number(i.resolved_master_id || 0)).filter((x) => x > 0))];
        const itemIds = [...new Set(allItems.map((i) => Number(i.store_item_id || 0)).filter((x) => x > 0))];

        type BatchOptionRow = {
          id: number;
          item_id: number;
          brand_sku_id: number | null;
          master_id: number | null;
          location: string;
          batch_number: string;
          expiry_date: string | null;
          qty_on_hand: number;
          unit_cost: number;
          unit_selling_price: number;
          brand_name: string | null;
          manufacturer: string | null;
          sku_code: string | null;
          medicine_id: number | null;
          effective_selling_price: number;
        };

        const batchesByMaster = new Map<number, BatchOptionRow[]>();
        const batchesByItem = new Map<number, BatchOptionRow[]>();
        const reserveByMaster = new Map<number, number>();
        const reserveByItem = new Map<number, number>();

        if (masterIds.length > 0 || itemIds.length > 0) {
          const conds: string[] = [];
          const bParams: unknown[] = [];
          if (masterIds.length > 0) {
            conds.push(`ib.master_id IN (${masterIds.map(() => '?').join(',')})`);
            bParams.push(...masterIds);
          }
          if (itemIds.length > 0) {
            conds.push(`sb.item_id IN (${itemIds.map(() => '?').join(',')})`);
            bParams.push(...itemIds);
          }

          const batches = await query<BatchOptionRow>(
            `SELECT sb.id, sb.item_id, COALESCE(sb.brand_sku_id, ib.id) AS brand_sku_id,
                    ib.master_id, sb.location, sb.batch_number, sb.expiry_date,
                    sb.qty_on_hand, sb.unit_cost, sb.unit_selling_price,
                    COALESCE(ib.brand_name, m.brand_name, si.name) AS brand_name,
                    COALESCE(ib.manufacturer, m.manufacturer) AS manufacturer,
                    COALESCE(ib.sku_code, si.code) AS sku_code,
                    COALESCE(ib.medicine_id, si.medicine_id) AS medicine_id,
                    CASE
                      WHEN COALESCE(sb.unit_selling_price, 0) > 0 THEN sb.unit_selling_price
                      WHEN COALESCE(ib.default_selling_price, 0) > 0 THEN ib.default_selling_price
                      ELSE COALESCE(m.unit_price, si.selling_price, 0)
                    END AS effective_selling_price
             FROM stock_batches sb
             INNER JOIN store_items si ON si.id = sb.item_id
             LEFT JOIN inventory_brand_skus ib ON ib.id = COALESCE(sb.brand_sku_id, (SELECT ib2.id FROM inventory_brand_skus ib2 WHERE ib2.store_item_id = sb.item_id LIMIT 1))
             LEFT JOIN medicines m ON m.id = COALESCE(ib.medicine_id, si.medicine_id)
             WHERE (${conds.join(' OR ')})
               AND sb.location IN ('dispensary', 'main_store')
               AND sb.status = 'active'
               AND sb.qty_on_hand > 0
               AND (sb.expiry_date IS NULL OR sb.expiry_date >= ?)
             ORDER BY COALESCE(sb.expiry_date, '9999-12-31') ASC, sb.id ASC`,
            [...bParams, today]
          );

          for (const b of batches) {
            const q = Number(b.qty_on_hand || 0);
            if (b.location === 'dispensary') {
              const norm: BatchOptionRow = {
                ...b,
                qty_on_hand: q,
                unit_cost: Number(b.unit_cost || 0),
                unit_selling_price: Number(b.effective_selling_price || 0),
                effective_selling_price: Number(b.effective_selling_price || 0),
              };
              if (b.master_id) {
                const mId = Number(b.master_id);
                if (!batchesByMaster.has(mId)) batchesByMaster.set(mId, []);
                batchesByMaster.get(mId)!.push(norm);
              }
              if (!batchesByItem.has(b.item_id)) batchesByItem.set(b.item_id, []);
              batchesByItem.get(b.item_id)!.push(norm);
            } else if (b.location === 'main_store') {
              if (b.master_id) {
                const mId = Number(b.master_id);
                reserveByMaster.set(mId, (reserveByMaster.get(mId) || 0) + q);
              }
              reserveByItem.set(b.item_id, (reserveByItem.get(b.item_id) || 0) + q);
            }
          }
        }

        // Collect sale items for pending_billed_qty & dispense counts accuracy
        const saleIds = allSales.map((s) => Number(s.id));
        const saleItemsBySale = new Map<number, Record<string, unknown>[]>();
        if (saleIds.length > 0) {
          const sPh = saleIds.map(() => '?').join(',');
          const sItems = await query<Record<string, unknown>>(`SELECT * FROM pharmacy_sale_items WHERE sale_id IN (${sPh})`, saleIds);
          for (const si of sItems) {
            const sid = Number(si.sale_id);
            if (!saleItemsBySale.has(sid)) saleItemsBySale.set(sid, []);
            saleItemsBySale.get(sid)!.push(si);
          }
        }
        for (const s of allSales) {
          s.items = saleItemsBySale.get(Number(s.id)) || [];
        }

        const dispenseIds = allDispenses.map((d) => Number(d.id));
        const dItemsByRecord = new Map<number, Record<string, unknown>[]>();
        if (dispenseIds.length > 0) {
          const dPh = dispenseIds.map(() => '?').join(',');
          const dItems = await query<Record<string, unknown>>(
            `SELECT * FROM pharmacy_dispense_items WHERE dispense_record_id IN (${dPh}) ORDER BY id ASC`,
            dispenseIds
          );
          for (const di of dItems) {
            const rid = Number(di.dispense_record_id);
            if (!dItemsByRecord.has(rid)) dItemsByRecord.set(rid, []);
            dItemsByRecord.get(rid)!.push(di);
          }
        }
        for (const d of allDispenses) {
          d.items = dItemsByRecord.get(Number(d.id)) || [];
        }

        const itemsByRx = new Map<number, Record<string, unknown>[]>();
        for (const it of allItems) {
          const storeItemId = Number(it.store_item_id || 0);
          const masterId = Number(it.resolved_master_id || 0);
          const batches = masterId && batchesByMaster.has(masterId)
            ? batchesByMaster.get(masterId)!
            : storeItemId
              ? batchesByItem.get(storeItemId) || []
              : [];
          it.master_id = masterId || null;
          it.fefo_batches = batches;
          it.main_store_reserve_qty = masterId
            ? reserveByMaster.get(masterId) || 0
            : storeItemId
              ? reserveByItem.get(storeItemId) || 0
              : 0;
          if (masterId || storeItemId) {
            it.stock_qty = batches.reduce((s, b) => s + Number(b.qty_on_hand), 0);
          }
          if (!it.unit_price && it.catalog_unit_price) {
            it.unit_price = Number(it.catalog_unit_price);
          }
          const qty = Number(it.quantity || 0);
          const disp = Number(it.dispensed_qty || 0);
          const pendBilled = Number(it.pending_billed_qty || 0);
          it.remaining_qty = Math.max(0, qty - disp);
          it.available_to_bill_qty = Math.max(0, qty - disp - pendBilled);
          const k = Number(it.prescription_id);
          if (!itemsByRx.has(k)) itemsByRx.set(k, []);
          itemsByRx.get(k)!.push(it);
        }

        const salesByRx = new Map<number, Record<string, unknown>[]>();
        for (const s of allSales) {
          const k = Number(s.prescription_id);
          if (!salesByRx.has(k)) salesByRx.set(k, []);
          salesByRx.get(k)!.push(s);
        }

        const dispByRx = new Map<number, Record<string, unknown>[]>();
        for (const d of allDispenses) {
          const k = Number(d.prescription_id);
          if (!dispByRx.has(k)) dispByRx.set(k, []);
          dispByRx.get(k)!.push(d);
        }

        for (const pr of prescriptions) {
          pr.items = itemsByRx.get(Number(pr.id)) || [];
          pr.sales = salesByRx.get(Number(pr.id)) || [];
          pr.dispense_history = dispByRx.get(Number(pr.id)) || [];
          pr.is_expired = Boolean(pr.expiry_date && String(pr.expiry_date) < today && !['dispensed', 'cancelled'].includes(String(pr.status)));
        }
      }

      res.json({ prescriptions });
    }
  );

  // Full Prescription / Dispense Record Print Payload (A4 & A5)
  r.get(
    '/prescriptions/:id/print',
    requireAuth,
    requirePermission('pharmacy.prescription.read', 'visit.read'),
    async (req: AuthRequest, res: Response) => {
      const id = Number(req.params.id);
      const [rx, settings] = await Promise.all([
        queryOne<Record<string, unknown>>(
          `SELECT pr.*,
                  COALESCE(pr.prescription_type, 'OUTPATIENT') AS prescription_type,
                  p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.phone, p.address, p.allergies, p.patient_type, p.payer_name,
                  v.visit_number,
                  COALESCE(v.diagnosis_code, (SELECT cd.icd_code FROM clinical_diagnoses cd WHERE (cd.visit_id = v.id OR (pr.admission_id IS NOT NULL AND cd.admission_id = pr.admission_id)) AND cd.diagnosis_type = 'primary' ORDER BY cd.id ASC LIMIT 1)) AS diagnosis_code,
                  COALESCE(v.diagnosis_text, adm.admission_diagnosis) AS diagnosis_text,
                  adm.admission_number,
                  w.name AS ward_name,
                  b.room_number,
                  b.bed_number,
                  i.invoice_number, i.status AS invoice_status, i.total_amount, i.paid_amount
           FROM prescriptions pr
           INNER JOIN patients p ON p.id = pr.patient_id
           LEFT JOIN visits v ON v.id = pr.visit_id
           LEFT JOIN admissions adm ON adm.id = pr.admission_id
           LEFT JOIN wards w ON w.id = adm.ward_id
           LEFT JOIN beds b ON b.id = COALESCE(pr.bed_id, adm.bed_id)
           LEFT JOIN invoices i ON i.id = pr.invoice_id
           WHERE pr.id = ?`,
          [id]
        ),
        deps.getClinicSettings(),
      ]);
      if (!rx) return res.status(404).json({ error: 'Prescription not found' });

      const doctorInfo = await getDoctorAttribution(Number(rx.doctor_id));
      const [items, dispenseRecords, sales] = await Promise.all([
        query<Record<string, unknown>>(
          `SELECT pi.*, m.code, m.medicine_name, m.generic_name, m.brand_name, m.strength, m.form, m.unit_of_measure
           FROM prescription_items pi
           INNER JOIN medicines m ON m.id = pi.medicine_id
           WHERE pi.prescription_id = ?
           ORDER BY pi.id ASC`,
          [id]
        ),
        query<Record<string, unknown>>(
          'SELECT * FROM pharmacy_dispense_records WHERE prescription_id = ? ORDER BY id ASC',
          [id]
        ),
        query<Record<string, unknown>>(
          `SELECT ps.*, i.invoice_number, i.status AS invoice_status
           FROM pharmacy_sales ps
           LEFT JOIN invoices i ON i.id = ps.invoice_id
           WHERE ps.prescription_id = ? ORDER BY ps.id ASC`,
          [id]
        ),
      ]);

      for (const dr of dispenseRecords) {
        dr.items = await query<Record<string, unknown>>(
          'SELECT * FROM pharmacy_dispense_items WHERE dispense_record_id = ? ORDER BY id ASC',
          [dr.id]
        );
      }

      const phmCfg = await getPharmacySettings();
      const enrichedItems = items.map((it) => {
        const prescribedQty = Number(it.quantity || 0);
        const dispensedQty = Number(it.dispensed_qty || 0);
        return {
          ...it,
          prescribed_qty: prescribedQty,
          dispensed_qty: dispensedQty,
          remaining_qty: Math.max(0, prescribedQty - dispensedQty),
        };
      });

      res.json({
        clinic: {
          name: settings.clinicName,
          legalName: settings.profile?.legalName,
          address: settings.profile?.address,
          phone: settings.profile?.phone,
          email: settings.profile?.email,
          taxId: settings.profile?.taxId,
          header: settings.documents?.prescriptionHeader,
          tagline: phmCfg.clinicTagline,
          defaultPaperSize: phmCfg.defaultPaperSize,
          currencySymbol: settings.currencySymbol,
        },
        prescription: {
          ...rx,
          prescription_number: rx.prescription_number || `RX-26-${String(id).padStart(6, '0')}`,
          prescribing_doctor_name: doctorInfo.doctorName,
          prescribing_doctor_department: doctorInfo.doctorDepartment,
          prescribing_doctor_license: doctorInfo.doctorLicense,
        },
        items: enrichedItems,
        dispenseRecords,
        sales,
      });
    }
  );

  // Send Selected Prescription Items & Partial Quantities to Cashier (NO STOCK DEDUCTION!)
  async function handleSendPrescriptionToCashier(req: AuthRequest, res: Response) {
    const id = Number(req.params.id);
    const { items: requestedItems, discount_amount, notes, allow_partial_later } = req.body || {};
    const settings = await deps.getClinicSettings();
    const phmCfg = await getPharmacySettings();
    const today = await deps.getClinicToday();

    const result = await withTransaction(async () => {
      const rx = await queryOne<{
        id: number;
        prescription_number: string | null;
        visit_id: number | null;
        patient_id: number;
        doctor_id: number;
        invoice_id: number | null;
        status: string;
        expiry_date: string | null;
      }>('SELECT * FROM prescriptions WHERE id = ?', [id]);
      if (!rx) return { ok: false as const, error: 'Prescription not found', httpStatus: 404 };
      if (['cancelled', 'discontinued', 'dispensed', 'expired'].includes(rx.status)) {
        return { ok: false as const, error: `Prescription cannot be billed in '${rx.status}' status.`, httpStatus: 409 };
      }
      if (rx.expiry_date && rx.expiry_date < today) {
        await execute("UPDATE prescriptions SET status = 'expired' WHERE id = ?", [id]);
        return { ok: false as const, error: `Prescription expired on ${rx.expiry_date} and cannot be billed.`, httpStatus: 409 };
      }

      const visit = rx.visit_id
        ? await queryOne<{ status: string }>('SELECT status FROM visits WHERE id = ?', [rx.visit_id])
        : null;
      if (visit?.status === 'closed' && !['partial', 'partially_dispensed', 'awaiting_stock_check', 'paid_ready_to_dispense'].includes(rx.status)) {
        return { ok: false as const, error: 'Cannot generate pharmacy bill for a closed visit.', httpStatus: 409 };
      }

      const patient = await queryOne<{ patient_type: string; payer_name: string | null }>(
        'SELECT patient_type, payer_name FROM patients WHERE id = ?',
        [rx.patient_id]
      );
      const items = await query<{
        id: number;
        medicine_id: number;
        master_id: number | null;
        code: string;
        medicine_name: string | null;
        generic_name: string;
        strength: string;
        quantity: number;
        selected_qty: number | null;
        dispensed_qty: number;
        pending_billed_qty: number;
        unit_price: number;
        med_unit_price: number;
        purchase_price: number;
        stock_qty: number;
        store_item_id: number | null;
      }>(
        `SELECT pi.id, pi.medicine_id, COALESCE(pi.master_id, ib.master_id) AS master_id,
                m.code, m.medicine_name, m.generic_name, m.strength,
                pi.quantity, pi.selected_qty, pi.dispensed_qty, COALESCE(pi.pending_billed_qty, 0) AS pending_billed_qty,
                pi.unit_price, m.unit_price AS med_unit_price, COALESCE(m.purchase_price, 0) AS purchase_price,
                m.stock_qty, si.id AS store_item_id
         FROM prescription_items pi
         INNER JOIN medicines m ON m.id = pi.medicine_id
         LEFT JOIN store_items si ON si.medicine_id = m.id
         LEFT JOIN inventory_brand_skus ib ON ib.medicine_id = m.id
         WHERE pi.prescription_id = ?
         ORDER BY pi.id ASC`,
        [id]
      );
      if (items.length === 0) return { ok: false as const, error: 'Prescription has no items.', httpStatus: 400 };

      // Check existing unpaid pharmacy_sales on this Rx to prevent accidental duplicate billing
      const selMap = new Map<number, { qty: number; markExternal: boolean; selectedBatchId?: number; selectedBrandSkuId?: number }>();
      if (Array.isArray(requestedItems)) {
        for (const r of requestedItems) {
          if (r?.item_id) {
            const rawQty = r.selected_qty !== undefined && r.selected_qty !== null ? Number(r.selected_qty) : 0;
            selMap.set(Number(r.item_id), {
              qty: Math.max(0, Math.floor(rawQty)),
              markExternal: Boolean(r.mark_external),
              selectedBatchId: r.selected_batch_id ? Number(r.selected_batch_id) : undefined,
              selectedBrandSkuId: r.selected_brand_sku_id ? Number(r.selected_brand_sku_id) : undefined,
            });
          }
        }
      }

      const billLines: Array<{
        rxItemId: number;
        medicineId: number;
        brandSkuId: number | null;
        stockBatchId: number | null;
        brandName: string | null;
        batchNumber: string | null;
        expiryDate: string | null;
        code: string;
        medName: string;
        genericName: string;
        desc: string;
        qty: number;
        unitPrice: number;
        purchaseCost: number;
        lineTotal: number;
      }> = [];
      let totalSelectedQty = 0;
      let anyExplicitExternal = false;

      for (const item of items) {
        const alreadyDispensed = Number(item.dispensed_qty || 0);
        const alreadyPendingBilled = Number(item.pending_billed_qty || 0);
        const maxRemainingNotDispensed = Math.max(0, Number(item.quantity) - alreadyDispensed);
        const maxAvailableToBill = Math.max(0, maxRemainingNotDispensed - alreadyPendingBilled);

        const reqSpec = selMap.get(item.id);
        const requestedSel = reqSpec ? reqSpec.qty : maxAvailableToBill;

        if (reqSpec && reqSpec.markExternal) {
          anyExplicitExternal = true;
        }

        if (requestedSel > maxAvailableToBill) {
          if (alreadyPendingBilled > 0 && requestedSel <= maxRemainingNotDispensed) {
            return {
              ok: false as const,
              error: `Duplicate bill blocked: ${item.generic_name} already has ${alreadyPendingBilled} unit(s) pending Cashier payment.`,
              httpStatus: 409,
            };
          }
          return {
            ok: false as const,
            error: `Requested quantity (${requestedSel}) exceeds remaining unbilled quantity (${maxAvailableToBill}) for ${item.generic_name}.`,
            httpStatus: 409,
          };
        }

        if (requestedSel > 0) {
          let avail = Number(item.stock_qty || 0);
          let estCost = Number(item.purchase_price || Number(item.med_unit_price || 0) * 0.55);
          let resolvedUnitPrice = Number(item.unit_price || item.med_unit_price || 0);
          let chosenMedicineId = item.medicine_id;
          let chosenCode = item.code;
          let chosenMedName = item.medicine_name || `${item.generic_name} ${item.strength}`;
          let chosenBrandSkuId: number | null = null;
          let chosenStockBatchId: number | null = null;
          let chosenBrandName: string | null = null;
          let chosenBatchNum: string | null = null;
          let chosenExpiry: string | null = null;

          if (item.master_id || item.store_item_id) {
            const batchRows = await query<{
              id: number;
              qty_on_hand: number;
              unit_cost: number;
              unit_selling_price: number;
              batch_number: string;
              expiry_date: string | null;
              brand_sku_id: number | null;
              brand_name: string | null;
              sku_code: string | null;
              medicine_id: number | null;
              effective_selling_price: number;
            }>(
              `SELECT sb.id, sb.qty_on_hand, sb.unit_cost, sb.unit_selling_price, sb.batch_number, sb.expiry_date,
                      COALESCE(sb.brand_sku_id, ib.id) AS brand_sku_id,
                      COALESCE(ib.brand_name, m.brand_name, si.name) AS brand_name,
                      COALESCE(ib.sku_code, si.code) AS sku_code,
                      COALESCE(ib.medicine_id, si.medicine_id) AS medicine_id,
                      CASE
                        WHEN COALESCE(sb.unit_selling_price, 0) > 0 THEN sb.unit_selling_price
                        WHEN COALESCE(ib.default_selling_price, 0) > 0 THEN ib.default_selling_price
                        ELSE COALESCE(m.unit_price, si.selling_price, 0)
                      END AS effective_selling_price
               FROM stock_batches sb
               INNER JOIN store_items si ON si.id = sb.item_id
               LEFT JOIN inventory_brand_skus ib ON ib.id = COALESCE(sb.brand_sku_id, (SELECT ib2.id FROM inventory_brand_skus ib2 WHERE ib2.store_item_id = sb.item_id LIMIT 1))
               LEFT JOIN medicines m ON m.id = COALESCE(ib.medicine_id, si.medicine_id)
               WHERE ${item.master_id ? 'ib.master_id = ?' : 'sb.item_id = ?'}
                 AND sb.location = 'dispensary' AND sb.status = 'active' AND sb.qty_on_hand > 0
                 AND (sb.expiry_date IS NULL OR sb.expiry_date >= ?)
               ORDER BY COALESCE(sb.expiry_date, '9999-12-31') ASC, sb.id ASC`,
              [item.master_id || item.store_item_id, today]
            );

            if (reqSpec?.selectedBatchId) {
              const picked = batchRows.find((b) => b.id === reqSpec.selectedBatchId);
              if (!picked) {
                return {
                  ok: false as const,
                  error: `Selected batch #${reqSpec.selectedBatchId} is unavailable, expired, or does not belong to ${item.generic_name}.`,
                  httpStatus: 409,
                };
              }
              avail = Number(picked.qty_on_hand || 0);
              if (requestedSel > avail) {
                return {
                  ok: false as const,
                  error: `Selected batch ${picked.batch_number} (${picked.brand_name || item.generic_name}) only has ${avail} unit(s) available; reduce quantity or split across batches.`,
                  httpStatus: 409,
                };
              }
              estCost = Number(picked.unit_cost || estCost);
              if (Number(picked.effective_selling_price || 0) > 0) resolvedUnitPrice = Number(picked.effective_selling_price);
              if (picked.medicine_id) chosenMedicineId = Number(picked.medicine_id);
              if (picked.sku_code) chosenCode = picked.sku_code;
              if (picked.brand_name) {
                chosenBrandName = picked.brand_name;
                chosenMedName = `${picked.brand_name} (${item.generic_name} ${item.strength})`.trim();
              }
              chosenBrandSkuId = picked.brand_sku_id;
              chosenStockBatchId = picked.id;
              chosenBatchNum = picked.batch_number;
              chosenExpiry = picked.expiry_date;
            } else {
              const brandFiltered = reqSpec?.selectedBrandSkuId
                ? batchRows.filter((b) => Number(b.brand_sku_id) === reqSpec.selectedBrandSkuId)
                : batchRows;
              avail = brandFiltered.reduce((s, b) => s + Number(b.qty_on_hand), 0);
              const firstBatch = brandFiltered[0];
              if (firstBatch) {
                estCost = Number(firstBatch.unit_cost || estCost);
                if (Number(firstBatch.effective_selling_price || 0) > 0) resolvedUnitPrice = Number(firstBatch.effective_selling_price);
                if (firstBatch.medicine_id) chosenMedicineId = Number(firstBatch.medicine_id);
                if (firstBatch.sku_code) chosenCode = firstBatch.sku_code;
                if (firstBatch.brand_name) {
                  chosenBrandName = firstBatch.brand_name;
                  chosenMedName = `${firstBatch.brand_name} (${item.generic_name} ${item.strength})`.trim();
                }
                chosenBrandSkuId = firstBatch.brand_sku_id;
                chosenStockBatchId = firstBatch.id;
                chosenBatchNum = firstBatch.batch_number;
                chosenExpiry = firstBatch.expiry_date;
              }
            }
          }

          if (requestedSel > avail) {
            return {
              ok: false as const,
              error: `Selected quantity (${requestedSel}) exceeds available non-expired dispensary FEFO stock (${avail}) for ${item.generic_name}.`,
              httpStatus: 409,
            };
          }

          const unitPrice = patient?.patient_type === 'exempt' ? 0 : resolvedUnitPrice;
          const lineTotal = Number((requestedSel * unitPrice).toFixed(2));
          billLines.push({
            rxItemId: item.id,
            medicineId: chosenMedicineId,
            brandSkuId: chosenBrandSkuId,
            stockBatchId: chosenStockBatchId,
            brandName: chosenBrandName,
            batchNumber: chosenBatchNum,
            expiryDate: chosenExpiry,
            code: chosenCode,
            medName: chosenMedName,
            genericName: `${item.generic_name} ${item.strength}`.trim(),
            desc: chosenBrandName
              ? `${chosenBrandName} (${item.generic_name} ${item.strength}${chosenBatchNum ? ` · ${chosenBatchNum}` : ''})`.trim()
              : `${item.generic_name} ${item.strength}`.trim(),
            qty: requestedSel,
            unitPrice,
            purchaseCost: Number(estCost.toFixed(2)),
            lineTotal,
          });
          totalSelectedQty += requestedSel;
        }

        // Update legacy selected_qty / external_qty fields safely
        if (reqSpec?.markExternal) {
          const extQty = Math.max(0, Number(item.quantity) - alreadyDispensed - requestedSel);
          await execute(
            'UPDATE prescription_items SET external_qty = ?, selected_qty = ? WHERE id = ?',
            [extQty, alreadyDispensed + requestedSel, item.id]
          );
        } else if (requestedSel > 0) {
          await execute(
            'UPDATE prescription_items SET pending_billed_qty = COALESCE(pending_billed_qty, 0) + ?, item_status = ? WHERE id = ?',
            [requestedSel, 'pending_payment', item.id]
          );
        }
      }

      if (totalSelectedQty === 0) {
        if (anyExplicitExternal && !allow_partial_later) {
          await execute("UPDATE prescriptions SET status = 'dispensed' WHERE id = ?", [id]);
          await writeAuditLog({
            user: req.user,
            action: 'pharmacy.bill.external_only',
            entityType: 'prescription',
            entityId: id,
            patientId: rx.patient_id,
            after: { status: 'dispensed', reason: 'All items marked for external purchase' },
            req,
          });
          return { ok: true as const, status: 'dispensed', allExternal: true, invoiceNumber: null, visitId: rx.visit_id };
        }
        return {
          ok: false as const,
          error: 'Select at least 1 medicine with quantity > 0 to send to Cashier.',
          httpStatus: 400,
        };
      }

      const subtotal = Number(billLines.reduce((s, l) => s + l.lineTotal, 0).toFixed(2));
      const discRaw = Math.max(0, Number(discount_amount || 0));
      const maxAllowedDisc = Number(((subtotal * Number(phmCfg.maxDiscountPercent || 15)) / 100).toFixed(2));
      if (discRaw > maxAllowedDisc + 0.01 && subtotal > 0) {
        return {
          ok: false as const,
          error: `Discount (${discRaw.toFixed(2)}) exceeds pharmacy limit (${phmCfg.maxDiscountPercent}% = ${maxAllowedDisc.toFixed(2)}).`,
          httpStatus: 400,
        };
      }
      const taxRate = Number(phmCfg.taxRatePercent || 0);
      const taxableBase = Math.max(0, subtotal - discRaw);
      const taxAmount = Number(((taxableBase * taxRate) / 100).toFixed(2));
      const finalTotal = Number((taxableBase + taxAmount).toFixed(2));

      const invNum = await nextSequence('INV');
      const saleNum = await nextSequence('PHM');
      const payerType = patient?.patient_type || 'self-pay';
      const invStatus = payerType === 'insurance' || payerType === 'credit' ? 'credit_billed' : payerType === 'exempt' ? 'paid' : 'unpaid';

      const invRes = await execute(
        `INSERT INTO invoices (invoice_number, patient_id, visit_id, payer_type, payer_name, source_type, subtotal, discount_amount, tax_amount, total_amount, paid_amount, status, notes, created_by)
         VALUES (?, ?, ?, ?, ?, 'pharmacy_rx', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          invNum,
          rx.patient_id,
          rx.visit_id,
          payerType,
          patient?.payer_name || null,
          subtotal,
          discRaw,
          taxAmount,
          finalTotal,
          invStatus === 'paid' ? finalTotal : 0,
          invStatus,
          `Pharmacy Rx ${rx.prescription_number || `#${id}`} / ${saleNum} (${billLines.length} item${billLines.length > 1 ? 's' : ''})`,
          req.user!.id,
        ]
      );

      for (const line of billLines) {
        await execute(
          'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [invRes.insertId, line.code, line.desc, 'pharmacy', line.qty, line.unitPrice, line.lineTotal]
        );
      }

      if (finalTotal > 0 && payerType !== 'exempt') {
        await deps.postInvoiceAccrualJE({
          invoiceId: invRes.insertId,
          invoiceNumber: invNum,
          payerType,
          totalAmount: finalTotal,
          postedBy: req.user!.id,
        });
      }

      const salePaymentStatus = invStatus === 'paid' || invStatus === 'credit_billed' ? 'paid' : 'pending_payment';
      const saleDispenseStatus = salePaymentStatus === 'paid' ? 'ready_to_dispense' : 'pending';

      const saleRes = await execute(
        `INSERT INTO pharmacy_sales (
          sale_number, sale_type, prescription_id, visit_id, patient_id, customer_type,
          invoice_id, payment_status, dispense_status, subtotal, discount_amount, tax_amount,
          total_amount, paid_amount, notes, created_by, paid_at
        ) VALUES (?, 'prescription', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          saleNum,
          id,
          rx.visit_id,
          rx.patient_id,
          payerType,
          invRes.insertId,
          salePaymentStatus,
          saleDispenseStatus,
          subtotal,
          discRaw,
          taxAmount,
          finalTotal,
          salePaymentStatus === 'paid' ? finalTotal : 0,
          notes || null,
          req.user!.id,
          salePaymentStatus === 'paid' ? nowSql() : null,
        ]
      );

      for (const line of billLines) {
        await execute(
          `INSERT INTO pharmacy_sale_items (
            sale_id, prescription_item_id, medicine_id, brand_sku_id, stock_batch_id, brand_name,
            medicine_name, generic_name, code, quantity, unit_price, purchase_cost, line_total,
            dispensed_qty, batch_number, expiry_date
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          [
            saleRes.insertId,
            line.rxItemId,
            line.medicineId,
            line.brandSkuId,
            line.stockBatchId,
            line.brandName,
            line.medName,
            line.genericName,
            line.code,
            line.qty,
            line.unitPrice,
            line.purchaseCost,
            line.lineTotal,
            line.batchNumber,
            line.expiryDate,
          ]
        );
      }

      const nextRxStatus = salePaymentStatus === 'paid' ? 'paid_ready_to_dispense' : 'pending_payment';
      await execute('UPDATE prescriptions SET invoice_id = ?, status = ? WHERE id = ?', [invRes.insertId, nextRxStatus, id]);

      await deps.createNotification({
        targetRole: salePaymentStatus === 'pending_payment' ? 'CSH' : 'PHA',
        title: salePaymentStatus === 'pending_payment' ? 'Pharmacy Bill Sent to Cashier' : 'Paid - Ready to Dispense',
        message:
          salePaymentStatus === 'pending_payment'
            ? `Pharmacy bill ${saleNum} (${invNum}, ${settings.currencySymbol}${finalTotal.toFixed(2)}) awaiting payment at Cashier.`
            : `Prescription ${rx.prescription_number || `#${id}`} (${saleNum}) cleared for dispensing.`,
        severity: 'info',
        entityType: 'pharmacy_sale',
        entityId: saleRes.insertId,
      });

      await writeAuditLog({
        user: req.user,
        action: 'pharmacy.bill.create',
        entityType: 'pharmacy_sale',
        entityId: saleRes.insertId,
        patientId: rx.patient_id,
        after: { saleNumber: saleNum, invoiceNumber: invNum, subtotal, taxAmount, finalTotal, rxStatus: nextRxStatus, itemCount: billLines.length },
        req,
      });

      return {
        ok: true as const,
        saleId: saleRes.insertId,
        saleNumber: saleNum,
        status: nextRxStatus,
        invoiceId: invRes.insertId,
        invoiceNumber: invNum,
        invoiceStatus: invStatus,
        totalAmount: finalTotal,
        visitId: rx.visit_id,
      };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('pharmacy:updated', { prescriptionId: id, visitId: result.visitId });
    broadcastClinicEvent('visit:updated', { visitId: result.visitId });
    res.status(201).json(result);
  }

  r.post('/prescriptions/:id/send-to-cashier', requireAuth, requirePermission('pharmacy.dispense'), handleSendPrescriptionToCashier);
  r.post('/prescriptions/:id/bill', requireAuth, requirePermission('pharmacy.dispense'), handleSendPrescriptionToCashier);

  // Cancel unpaid Pharmacy Sale / Bill (releases pending_billed_qty, zero stock impact)
  r.post('/sales/:saleId/cancel', requireAuth, requirePermission('pharmacy.dispense', 'billing.approval.decide'), async (req: AuthRequest, res: Response) => {
    const saleId = Number(req.params.saleId);
    const reason = String(req.body?.reason || 'Cancelled before payment/dispensing').trim();

    const result = await withTransaction(async () => {
      const sale = await queryOne<{
        id: number;
        sale_number: string;
        sale_type: string;
        prescription_id: number | null;
        patient_id: number | null;
        invoice_id: number | null;
        payment_status: string;
        dispense_status: string;
      }>('SELECT * FROM pharmacy_sales WHERE id = ?', [saleId]);
      if (!sale) return { ok: false as const, error: 'Pharmacy sale not found.', httpStatus: 404 };
      if (sale.payment_status === 'paid' || sale.dispense_status === 'dispensed' || sale.dispense_status === 'partial') {
        return {
          ok: false as const,
          error: 'Paid or dispensed sales cannot be cancelled directly. Submit a Return & Refund request instead.',
          httpStatus: 409,
        };
      }
      if (sale.payment_status === 'cancelled') {
        return { ok: false as const, error: 'Sale is already cancelled.', httpStatus: 409 };
      }
      if (sale.invoice_id) {
        const partPaid = await queryOne<{ paid_amount: number }>('SELECT paid_amount FROM invoices WHERE id = ?', [sale.invoice_id]);
        if (Number(partPaid?.paid_amount || 0) > 0) {
          return {
            ok: false as const,
            error: 'This sale has a partly paid invoice. Refund the payment through a Return & Refund request instead of cancelling.',
            httpStatus: 409,
          };
        }
      }

      const saleItems = await query<{ prescription_item_id: number | null; quantity: number }>(
        'SELECT prescription_item_id, quantity FROM pharmacy_sale_items WHERE sale_id = ?',
        [saleId]
      );
      for (const si of saleItems) {
        if (si.prescription_item_id) {
          await execute(
            'UPDATE prescription_items SET pending_billed_qty = CASE WHEN COALESCE(pending_billed_qty, 0) >= ? THEN pending_billed_qty - ? ELSE 0 END WHERE id = ?',
            [Number(si.quantity), Number(si.quantity), si.prescription_item_id]
          );
        }
      }

      await execute("UPDATE pharmacy_sales SET payment_status = 'cancelled', dispense_status = 'cancelled' WHERE id = ?", [saleId]);

      if (sale.invoice_id) {
        const inv = await queryOne<{ id: number; invoice_number: string; payer_type: string; total_amount: number; paid_amount: number; status: string }>(
          'SELECT id, invoice_number, payer_type, total_amount, paid_amount, status FROM invoices WHERE id = ?',
          [sale.invoice_id]
        );
        if (inv && Number(inv.paid_amount) <= 0 && inv.status !== 'voided') {
          await execute("UPDATE invoices SET status = 'voided' WHERE id = ?", [inv.id]);
          const hasAccrual = await deps.hasInvoiceAccrualJE(inv.id);
          if (hasAccrual && Number(inv.total_amount) > 0) {
            const amt = Number(inv.total_amount);
            const revDebits = await deps.buildPerLineRevenueLines(inv.id, amt, 'debit', `Void ${inv.invoice_number}`);
            const receivableAcct = inv.payer_type === 'insurance' || inv.payer_type === 'credit' ? '1100' : '1150';
            await deps.postJournalEntry({
              sourceType: 'void_invoice',
              sourceId: inv.id,
              description: `Cancel unpaid pharmacy invoice ${inv.invoice_number}`,
              postedBy: req.user!.id,
              lines: [...revDebits, { accountCode: receivableAcct, credit: amt, memo: inv.invoice_number }],
            });
          }
        }
      }

      if (sale.prescription_id) {
        const rxItems = await query<{ dispensed_qty: number }>('SELECT dispensed_qty FROM prescription_items WHERE prescription_id = ?', [
          sale.prescription_id,
        ]);
        const anyDispensed = rxItems.some((i) => Number(i.dispensed_qty || 0) > 0);
        const otherPaidReady = await queryOne<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM pharmacy_sales WHERE prescription_id = ? AND id != ? AND payment_status = 'paid' AND dispense_status IN ('ready_to_dispense','partial')",
          [sale.prescription_id, saleId]
        );
        const nextRxStatus = Number(otherPaidReady?.cnt || 0) > 0 ? 'paid_ready_to_dispense' : anyDispensed ? 'partial' : 'awaiting_stock_check';
        await execute('UPDATE prescriptions SET status = ? WHERE id = ?', [nextRxStatus, sale.prescription_id]);
      }

      await writeAuditLog({
        user: req.user,
        action: 'pharmacy.sale.cancel',
        entityType: 'pharmacy_sale',
        entityId: saleId,
        patientId: sale.patient_id,
        reason,
        after: { saleNumber: sale.sale_number, status: 'cancelled' },
        req,
      });

      return { ok: true as const, saleId, saleNumber: sale.sale_number };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('pharmacy:updated', { saleId });
    res.json(result);
  });

  // Core atomic FEFO dispense executor for BOTH Prescription Sales & Walk-In Sales & Legacy Rx
  async function executeAtomicDispense(opts: {
    saleId?: number | null;
    prescriptionId?: number | null;
    req: AuthRequest;
    overrideAllergyReason?: string;
    bypass_payment_gate?: boolean;
    bypass_reason?: string;
    complete_visit?: boolean;
    requestedItems?: Array<{ item_id?: number; sale_item_id?: number; dispense_qty?: number }>;
  }) {
    const today = await deps.getClinicToday();
    const user = opts.req.user!;

    return withTransaction(async () => {
      let sale: Record<string, unknown> | null = null;
      if (opts.saleId) {
        sale = await queryOne<Record<string, unknown>>('SELECT * FROM pharmacy_sales WHERE id = ?', [opts.saleId]);
        if (!sale) return { ok: false as const, error: 'Pharmacy sale not found.', httpStatus: 404 };
      } else if (opts.prescriptionId) {
        sale = await queryOne<Record<string, unknown>>(
          `SELECT * FROM pharmacy_sales
           WHERE prescription_id = ? AND payment_status != 'cancelled' AND dispense_status IN ('ready_to_dispense','partial','pending')
           ORDER BY CASE WHEN payment_status = 'paid' THEN 0 ELSE 1 END, id DESC
           LIMIT 1`,
          [opts.prescriptionId]
        );
      }

      const rxId = opts.prescriptionId || (sale?.prescription_id ? Number(sale.prescription_id) : null);
      const rx = rxId
        ? await queryOne<{
            id: number;
            prescription_number: string | null;
            visit_id: number | null;
            patient_id: number;
            doctor_id: number;
            invoice_id: number | null;
            status: string;
            expiry_date: string | null;
          }>('SELECT * FROM prescriptions WHERE id = ?', [rxId])
        : null;

      if (rxId && !rx) return { ok: false as const, error: 'Prescription not found', httpStatus: 404 };
      if (rx) {
        if (rx.status === 'cancelled') return { ok: false as const, error: 'Cancelled prescription cannot be dispensed.', httpStatus: 409 };
        if (rx.status === 'discontinued') return { ok: false as const, error: 'Discontinued prescription cannot be dispensed.', httpStatus: 409 };
        if (rx.status === 'dispensed' && (!sale || sale.dispense_status === 'dispensed')) {
          return { ok: false as const, error: 'Prescription already fully dispensed.', httpStatus: 409 };
        }
        if (rx.expiry_date && rx.expiry_date < today) {
          return { ok: false as const, error: `Prescription expired on ${rx.expiry_date}.`, httpStatus: 409 };
        }
        if (!sale && rx.status === 'awaiting_stock_check') {
          return {
            ok: false as const,
            error: 'Stock Check Required: Select items & quantities and click Send to Cashier before dispensing.',
            httpStatus: 409,
          };
        }
      }

      if (sale) {
        if (sale.payment_status === 'cancelled') {
          return { ok: false as const, error: 'Cancelled sale cannot be dispensed.', httpStatus: 409 };
        }
        if (sale.dispense_status === 'dispensed') {
          return { ok: false as const, error: 'This pharmacy sale has already been fully dispensed.', httpStatus: 409 };
        }
      }

      // Verify Cashier Payment Gate
      const checkInvoiceId = sale?.invoice_id ? Number(sale.invoice_id) : rx?.invoice_id ? Number(rx.invoice_id) : null;
      const visit = rx?.visit_id
        ? await queryOne<{ triage_priority: string; status: string }>('SELECT triage_priority, status FROM visits WHERE id = ?', [rx.visit_id])
        : null;

      if (checkInvoiceId) {
        const inv = await queryOne<{ id: number; status: string; payer_type: string }>(
          'SELECT id, status, payer_type FROM invoices WHERE id = ?',
          [checkInvoiceId]
        );
        if (inv && inv.payer_type === 'self-pay' && inv.status !== 'paid') {
          const bypassCheck = deps.canBypassPaymentGate(
            user,
            visit?.triage_priority === 'emergency',
            opts.bypass_payment_gate,
            opts.bypass_reason
          );
          if (bypassCheck.allowed && rx?.visit_id) {
            await deps.recordPaymentGateBypass({
              visitId: rx.visit_id,
              patientId: rx.patient_id,
              entityType: 'prescription',
              entityId: rx.id,
              user,
              reason: bypassCheck.reasonText,
              req: opts.req,
            });
          } else {
            return {
              ok: false as const,
              error: 'Payment Gate: Self-pay pharmacy invoice must be confirmed paid at Cashier before dispensing.',
              httpStatus: 402,
            };
          }
        }
      } else if (sale && sale.payment_status !== 'paid') {
        return {
          ok: false as const,
          error: 'Payment Gate: Sale must be confirmed paid at Cashier before dispensing.',
          httpStatus: 402,
        };
      }

      const patientId = sale?.patient_id ? Number(sale.patient_id) : rx?.patient_id ?? null;
      const patient = patientId
        ? await queryOne<{ allergies: string | null }>('SELECT allergies FROM patients WHERE id = ?', [patientId])
        : null;

      // Determine lines to dispense: prefer pharmacy_sale_items when `sale` exists; else fallback to prescription_items (legacy seeded Rx)
      const requestedMap = new Map<number, number>();
      if (Array.isArray(opts.requestedItems)) {
        for (const r of opts.requestedItems) {
          const key = Number(r.sale_item_id || r.item_id || 0);
          if (key && r.dispense_qty !== undefined && Number(r.dispense_qty) >= 0) {
            requestedMap.set(key, Math.floor(Number(r.dispense_qty)));
          }
        }
      }

      type DispenseCandidate = {
        saleItemId: number | null;
        rxItemId: number | null;
        medicineId: number;
        brandSkuId: number | null;
        stockBatchId: number | null;
        brandName: string | null;
        masterId: number | null;
        medName: string;
        genericName: string;
        prescribedQty: number;
        previouslyDispensedQty: number;
        remainingInBatch: number;
        unitPrice: number;
        storeItemId: number | null;
      };

      const candidates: DispenseCandidate[] = [];
      if (sale) {
        const sItems = await query<{
          id: number;
          prescription_item_id: number | null;
          medicine_id: number;
          brand_sku_id: number | null;
          stock_batch_id: number | null;
          brand_name: string | null;
          medicine_name: string;
          generic_name: string;
          quantity: number;
          dispensed_qty: number;
          unit_price: number;
          rx_qty: number | null;
          rx_dispensed: number | null;
          store_item_id: number | null;
          master_id: number | null;
        }>(
          `SELECT psi.*, pi.quantity AS rx_qty, pi.dispensed_qty AS rx_dispensed, si.id AS store_item_id,
                  COALESCE(ib.master_id, pi.master_id) AS master_id
           FROM pharmacy_sale_items psi
           LEFT JOIN prescription_items pi ON pi.id = psi.prescription_item_id
           LEFT JOIN store_items si ON si.medicine_id = psi.medicine_id
           LEFT JOIN inventory_brand_skus ib ON ib.id = COALESCE(psi.brand_sku_id, (SELECT ib2.id FROM inventory_brand_skus ib2 WHERE ib2.medicine_id = psi.medicine_id LIMIT 1))
           WHERE psi.sale_id = ?
           ORDER BY psi.id ASC`,
          [sale.id]
        );
        for (const si of sItems) {
          const rem = Math.max(0, Number(si.quantity) - Number(si.dispensed_qty || 0));
          candidates.push({
            saleItemId: si.id,
            rxItemId: si.prescription_item_id,
            medicineId: si.medicine_id,
            brandSkuId: si.brand_sku_id ?? null,
            stockBatchId: si.stock_batch_id ?? null,
            brandName: si.brand_name ?? null,
            masterId: si.master_id ?? null,
            medName: si.medicine_name,
            genericName: si.generic_name,
            prescribedQty: Number(si.rx_qty ?? si.quantity),
            previouslyDispensedQty: Number(si.rx_dispensed ?? si.dispensed_qty ?? 0),
            remainingInBatch: rem,
            unitPrice: Number(si.unit_price || 0),
            storeItemId: si.store_item_id,
          });
        }
      } else if (rx) {
        const pItems = await query<{
          id: number;
          medicine_id: number;
          master_id: number | null;
          medicine_name: string | null;
          generic_name: string;
          brand_name: string | null;
          strength: string;
          quantity: number;
          selected_qty: number | null;
          dispensed_qty: number;
          unit_price: number;
          store_item_id: number | null;
          brand_sku_id: number | null;
        }>(
          `SELECT pi.id, pi.medicine_id, COALESCE(pi.master_id, ib.master_id) AS master_id,
                  m.medicine_name, m.generic_name, m.brand_name, m.strength,
                  pi.quantity, pi.selected_qty, pi.dispensed_qty, pi.unit_price, si.id AS store_item_id, ib.id AS brand_sku_id
           FROM prescription_items pi
           INNER JOIN medicines m ON m.id = pi.medicine_id
           LEFT JOIN store_items si ON si.medicine_id = m.id
           LEFT JOIN inventory_brand_skus ib ON ib.medicine_id = m.id
           WHERE pi.prescription_id = ?
           ORDER BY pi.id ASC`,
          [rx.id]
        );
        for (const pi of pItems) {
          const target = pi.selected_qty !== null && pi.selected_qty !== undefined ? Number(pi.selected_qty) : Number(pi.quantity);
          const rem = Math.max(0, target - Number(pi.dispensed_qty || 0));
          candidates.push({
            saleItemId: null,
            rxItemId: pi.id,
            medicineId: pi.medicine_id,
            brandSkuId: pi.brand_sku_id ?? null,
            stockBatchId: null,
            brandName: pi.brand_name ?? null,
            masterId: pi.master_id ?? null,
            medName: pi.medicine_name || `${pi.generic_name} ${pi.strength}`,
            genericName: `${pi.generic_name} ${pi.strength}`.trim(),
            prescribedQty: Number(pi.quantity),
            previouslyDispensedQty: Number(pi.dispensed_qty || 0),
            remainingInBatch: rem,
            unitPrice: Number(pi.unit_price || 0),
            storeItemId: pi.store_item_id,
          });
        }
      }

      const batchAllocations: Array<{ medicine: string; qty: number; batches: Array<{ batch: string; expiry: string | null; taken: number; unitCost: number }> }> = [];
      const dispenseLinesToInsert: Array<{
        saleItemId: number | null;
        rxItemId: number | null;
        medicineId: number;
        brandSkuId: number | null;
        stockBatchId: number | null;
        brandName: string | null;
        medName: string;
        genericName: string;
        prescribedQty: number;
        previouslyDispensedQty: number;
        dispensedNowQty: number;
        remainingQty: number;
        batchNumber: string | null;
        expiryDate: string | null;
        unitPrice: number;
        unitCost: number;
      }> = [];
      let totalCogs = 0;

      for (const cand of candidates) {
        const mapVal = cand.saleItemId && requestedMap.has(cand.saleItemId)
          ? requestedMap.get(cand.saleItemId)!
          : cand.rxItemId && requestedMap.has(cand.rxItemId)
            ? requestedMap.get(cand.rxItemId)!
            : cand.remainingInBatch;
        const qtyNow = Math.min(cand.remainingInBatch, Math.max(0, mapVal));
        if (qtyNow <= 0) continue;

        if (patient) {
          const allergyConflict = deps.findAllergyConflicts(patient.allergies, cand.genericName);
          if (allergyConflict && String(opts.overrideAllergyReason || '').trim().length < 5) {
            return {
              ok: false as const,
              error: `Allergy Safety Block: Patient has recorded allergy (${patient.allergies}) conflicting with ${cand.genericName}. Provide a clinical override reason (min 5 chars) to dispense.`,
              httpStatus: 422,
            };
          }
        }

        const usedBatches: Array<{ id: number; itemId: number; medicineId: number | null; brandSkuId: number | null; brandName: string | null; batch: string; expiry: string | null; taken: number; unitCost: number }> = [];
        let lineAvgCost = 0;

        if (cand.storeItemId || cand.masterId || cand.stockBatchId) {
          const scopeClauses: string[] = [];
          const scopeParams: unknown[] = [];
          if (cand.stockBatchId) {
            scopeClauses.push('sb.id = ?');
            scopeParams.push(cand.stockBatchId);
          }
          if (cand.masterId) {
            scopeClauses.push('ib.master_id = ?');
            scopeParams.push(cand.masterId);
          }
          if (cand.storeItemId) {
            scopeClauses.push('sb.item_id = ?');
            scopeParams.push(cand.storeItemId);
          }
          const activeBatches = await query<{
            id: number;
            item_id: number;
            brand_sku_id: number | null;
            brand_name: string | null;
            medicine_id: number | null;
            batch_number: string;
            expiry_date: string | null;
            qty_on_hand: number;
            unit_cost: number;
          }>(
            `SELECT sb.id, sb.item_id, COALESCE(sb.brand_sku_id, ib.id) AS brand_sku_id,
                    COALESCE(ib.brand_name, m.brand_name) AS brand_name,
                    COALESCE(ib.medicine_id, si.medicine_id) AS medicine_id,
                    sb.batch_number, sb.expiry_date, sb.qty_on_hand, sb.unit_cost
             FROM stock_batches sb
             INNER JOIN store_items si ON si.id = sb.item_id
             LEFT JOIN inventory_brand_skus ib ON ib.id = COALESCE(sb.brand_sku_id, (SELECT ib2.id FROM inventory_brand_skus ib2 WHERE ib2.store_item_id = sb.item_id LIMIT 1))
             LEFT JOIN medicines m ON m.id = COALESCE(ib.medicine_id, si.medicine_id)
             WHERE (${scopeClauses.join(' OR ')})
               AND sb.location = 'dispensary'
               AND sb.status = 'active'
               AND sb.qty_on_hand > 0
               AND (sb.expiry_date IS NULL OR sb.expiry_date >= ?)
             ORDER BY
               CASE WHEN sb.id = ? THEN 0 WHEN COALESCE(sb.brand_sku_id, ib.id) = ? THEN 1 ELSE 2 END,
               COALESCE(sb.expiry_date, '9999-12-31') ASC,
               sb.id ASC`,
            [...scopeParams, today, cand.stockBatchId ?? -1, cand.brandSkuId ?? -1]
          );

          const totalAvail = activeBatches.reduce((s, b) => s + Number(b.qty_on_hand), 0);
          if (totalAvail < qtyNow) {
            return {
              ok: false as const,
              error: `Insufficient non-expired dispensary stock for ${cand.genericName} (available: ${totalAvail}, requested: ${qtyNow}).`,
              httpStatus: 409,
            };
          }

          let need = qtyNow;
          let lineCostSum = 0;
          const syncedMedIds = new Set<number>([cand.medicineId]);
          for (const b of activeBatches) {
            if (need <= 0) break;
            const take = Math.min(need, Number(b.qty_on_hand));
            const upd = await execute(
              "UPDATE stock_batches SET qty_on_hand = qty_on_hand - ?, status = CASE WHEN qty_on_hand - ? <= 0 THEN 'depleted' ELSE 'active' END WHERE id = ? AND qty_on_hand >= ?",
              [take, take, b.id, take]
            );
            if (upd.affectedRows === 0) {
              return { ok: false as const, error: `Concurrent stock update on batch ${b.batch_number}; please retry.`, httpStatus: 409 };
            }
            const unitCost = Number(b.unit_cost || 0);
            const batchCost = Number((take * unitCost).toFixed(2));
            lineCostSum += batchCost;
            totalCogs = Number((totalCogs + batchCost).toFixed(2));
            await execute(
              `INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, created_by)
               VALUES (?, ?, 'dispensary', 'dispense', ?, ?, ?, ?, ?, ?)`,
              [b.item_id, b.id, -take, unitCost, batchCost, sale ? 'pharmacy_sale' : 'prescription', sale ? Number(sale.id) : rx!.id, user.id]
            );
            if (b.medicine_id) syncedMedIds.add(Number(b.medicine_id));
            usedBatches.push({
              id: b.id,
              itemId: b.item_id,
              medicineId: b.medicine_id,
              brandSkuId: b.brand_sku_id,
              brandName: b.brand_name,
              batch: b.batch_number,
              expiry: b.expiry_date,
              taken: take,
              unitCost,
            });
            need -= take;
          }
          lineAvgCost = Number((lineCostSum / qtyNow).toFixed(2));
          for (const mId of syncedMedIds) {
            await deps.syncMedicineFromBatches(mId);
          }
        } else {
          const stockRes = await execute('UPDATE medicines SET stock_qty = stock_qty - ? WHERE id = ? AND stock_qty >= ?', [
            qtyNow,
            cand.medicineId,
            qtyNow,
          ]);
          if (stockRes.affectedRows === 0) {
            return {
              ok: false as const,
              error: `Insufficient dispensary stock for ${cand.genericName} (requested: ${qtyNow}).`,
              httpStatus: 409,
            };
          }
        }

        const primaryBatch = usedBatches[0] || null;
        if (cand.saleItemId) {
          await execute(
            `UPDATE pharmacy_sale_items
             SET dispensed_qty = dispensed_qty + ?,
                 batch_number = COALESCE(batch_number, ?),
                 expiry_date = COALESCE(expiry_date, ?),
                 brand_sku_id = COALESCE(brand_sku_id, ?),
                 stock_batch_id = COALESCE(stock_batch_id, ?),
                 brand_name = COALESCE(brand_name, ?),
                 purchase_cost = CASE WHEN ? > 0 THEN ? ELSE purchase_cost END
             WHERE id = ?`,
            [
              qtyNow,
              primaryBatch?.batch || null,
              primaryBatch?.expiry || null,
              primaryBatch?.brandSkuId ?? null,
              primaryBatch?.id ?? null,
              primaryBatch?.brandName ?? null,
              lineAvgCost,
              lineAvgCost,
              cand.saleItemId,
            ]
          );
        }
        if (cand.rxItemId) {
          await execute(
            `UPDATE prescription_items
             SET dispensed_qty = dispensed_qty + ?,
                 pending_billed_qty = CASE WHEN COALESCE(pending_billed_qty, 0) >= ? THEN pending_billed_qty - ? ELSE 0 END,
                 item_status = CASE WHEN dispensed_qty + ? >= quantity THEN 'dispensed' ELSE 'partial' END
             WHERE id = ?`,
            [qtyNow, qtyNow, qtyNow, qtyNow, cand.rxItemId]
          );
        }

        batchAllocations.push({
          medicine: cand.genericName,
          qty: qtyNow,
          batches: usedBatches.map((u) => ({ batch: u.batch, expiry: u.expiry, taken: u.taken, unitCost: u.unitCost })),
        });
        dispenseLinesToInsert.push({
          saleItemId: cand.saleItemId,
          rxItemId: cand.rxItemId,
          medicineId: primaryBatch?.medicineId || cand.medicineId,
          brandSkuId: cand.brandSkuId ?? primaryBatch?.brandSkuId ?? null,
          stockBatchId: cand.stockBatchId ?? primaryBatch?.id ?? null,
          brandName: cand.brandName ?? primaryBatch?.brandName ?? null,
          medName: cand.medName,
          genericName: cand.genericName,
          prescribedQty: cand.prescribedQty,
          previouslyDispensedQty: cand.previouslyDispensedQty,
          dispensedNowQty: qtyNow,
          remainingQty: Math.max(0, cand.prescribedQty - (cand.previouslyDispensedQty + qtyNow)),
          batchNumber: usedBatches.map((u) => `${u.batch}(${u.taken})`).join(', ') || null,
          expiryDate: primaryBatch?.expiry || null,
          unitPrice: cand.unitPrice,
          unitCost: lineAvgCost,
        });
      }

      if (dispenseLinesToInsert.length === 0) {
        return { ok: false as const, error: 'Specify at least 1 unit to dispense.', httpStatus: 400 };
      }

      if (totalCogs > 0) {
        await deps.postJournalEntry({
          sourceType: 'cogs',
          sourceId: sale ? Number(sale.id) : rx!.id,
          description: `Pharmacy Dispense COGS (${sale ? String(sale.sale_number) : `Rx #${rx!.id}`})`,
          postedBy: user.id,
          lines: [
            { accountCode: '5010', debit: totalCogs, memo: sale ? String(sale.sale_number) : `Rx #${rx!.id}` },
            { accountCode: '1200', credit: totalCogs, memo: 'Dispensary inventory consumed' },
          ],
        });
      }

      const doctorAttr = rx ? await getDoctorAttribution(rx.doctor_id) : { doctorName: null, doctorDepartment: null, doctorLicense: null };
      const dispNum = await nextSequence('DSP');
      const dispRecRes = await execute(
        `INSERT INTO pharmacy_dispense_records (
          dispense_number, sale_id, prescription_id, patient_id, customer_name,
          prescribing_doctor_id, prescribing_doctor_name, prescribing_doctor_department, prescribing_doctor_license,
          dispensed_by, dispensed_by_name, dispensed_at, total_cogs
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          dispNum,
          sale ? Number(sale.id) : null,
          rx ? rx.id : null,
          patientId,
          sale?.customer_name ? String(sale.customer_name) : null,
          rx?.doctor_id ?? null,
          doctorAttr.doctorName,
          doctorAttr.doctorDepartment,
          doctorAttr.doctorLicense,
          user.id,
          user.fullName,
          nowSql(),
          totalCogs,
        ]
      );

      for (const dl of dispenseLinesToInsert) {
        await execute(
          `INSERT INTO pharmacy_dispense_items (
            dispense_record_id, sale_item_id, prescription_item_id, medicine_id, brand_sku_id, stock_batch_id, brand_name,
            medicine_name, generic_name, prescribed_qty, previously_dispensed_qty,
            dispensed_now_qty, remaining_qty, batch_number, expiry_date, unit_price, unit_cost
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            dispRecRes.insertId,
            dl.saleItemId,
            dl.rxItemId,
            dl.medicineId,
            dl.brandSkuId,
            dl.stockBatchId,
            dl.brandName,
            dl.medName,
            dl.genericName,
            dl.prescribedQty,
            dl.previouslyDispensedQty,
            dl.dispensedNowQty,
            dl.remainingQty,
            dl.batchNumber,
            dl.expiryDate,
            dl.unitPrice,
            dl.unitCost,
          ]
        );
      }

      // Update sale status
      let saleDispenseStatus = 'dispensed';
      if (sale) {
        const sItemsAfter = await query<{ quantity: number; dispensed_qty: number }>(
          'SELECT quantity, dispensed_qty FROM pharmacy_sale_items WHERE sale_id = ?',
          [sale.id]
        );
        const saleDone = sItemsAfter.every((i) => Number(i.dispensed_qty) >= Number(i.quantity));
        saleDispenseStatus = saleDone ? 'dispensed' : 'partial';
        await execute(
          'UPDATE pharmacy_sales SET dispense_status = ?, dispensed_by = ?, dispensed_at = ? WHERE id = ?',
          [saleDispenseStatus, user.id, nowSql(), sale.id]
        );
      }

      // Update prescription status based on overall fulfillment across ALL items
      let nextRxStatus = 'dispensed';
      if (rx) {
        const rxItemsAfter = await query<{ quantity: number; external_qty: number; dispensed_qty: number }>(
          'SELECT quantity, COALESCE(external_qty, 0) AS external_qty, dispensed_qty FROM prescription_items WHERE prescription_id = ?',
          [rx.id]
        );
        const rxDone = rxItemsAfter.every((ui) => Number(ui.dispensed_qty) + Number(ui.external_qty) >= Number(ui.quantity));
        nextRxStatus = rxDone ? 'dispensed' : 'partial';
        await execute(
          'UPDATE prescriptions SET status = ?, dispensed_at = ?, dispensed_by = ?, allergy_override_reason = COALESCE(?, allergy_override_reason) WHERE id = ?',
          [nextRxStatus, nowSql(), user.id, opts.overrideAllergyReason?.trim() || null, rx.id]
        );
      }

      let visitCompleted = false;
      if (opts.complete_visit && rx && nextRxStatus === 'dispensed' && rx.visit_id && visit?.status !== 'closed') {
        const closed = await deps.closeVisit({ visitId: rx.visit_id, user, req: opts.req, forcePartialClose: false });
        visitCompleted = closed.ok;
      }

      await writeAuditLog({
        user,
        action: (rx ? nextRxStatus === 'dispensed' : saleDispenseStatus === 'dispensed') ? 'pharmacy.dispense' : 'pharmacy.dispense.partial',
        entityType: sale ? 'pharmacy_sale' : 'prescription',
        entityId: sale ? Number(sale.id) : rx!.id,
        patientId,
        after: {
          dispenseNumber: dispNum,
          status: rx ? nextRxStatus : saleDispenseStatus,
          visitCompleted,
          totalCogs,
          fefoAllocations: batchAllocations,
        },
        reason: opts.overrideAllergyReason || null,
        req: opts.req,
      });

      return {
        ok: true as const,
        dispenseId: dispRecRes.insertId,
        dispenseNumber: dispNum,
        status: rx ? nextRxStatus : saleDispenseStatus,
        saleDispenseStatus,
        visitCompleted,
        visitId: rx?.visit_id ?? null,
        totalCogs,
        fefoAllocations: batchAllocations,
      };
    });
  }

  r.post('/dispense/:id', requireAuth, requirePermission('pharmacy.dispense'), async (req: AuthRequest, res: Response) => {
    const id = Number(req.params.id);
    const { sale_id, overrideAllergyReason, bypass_payment_gate, bypass_reason, complete_visit, items } = req.body || {};
    const result = await executeAtomicDispense({
      saleId: sale_id ? Number(sale_id) : null,
      prescriptionId: id,
      req,
      overrideAllergyReason,
      bypass_payment_gate,
      bypass_reason,
      complete_visit,
      requestedItems: items,
    });
    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('pharmacy:updated', { prescriptionId: id, visitId: result.visitId });
    broadcastClinicEvent('visit:updated', { visitId: result.visitId });
    if (result.visitCompleted) broadcastClinicEvent('queue:updated', { visitId: result.visitId });
    res.json(result);
  });

  r.post('/sales/:saleId/dispense', requireAuth, requirePermission('pharmacy.dispense'), async (req: AuthRequest, res: Response) => {
    const saleId = Number(req.params.saleId);
    const { overrideAllergyReason, bypass_payment_gate, bypass_reason, complete_visit, items } = req.body || {};
    const result = await executeAtomicDispense({
      saleId,
      req,
      overrideAllergyReason,
      bypass_payment_gate,
      bypass_reason,
      complete_visit,
      requestedItems: items,
    });
    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('pharmacy:updated', { saleId, visitId: result.visitId });
    res.json(result);
  });

  // ---------------------------------------------------------------------------
  // 3. WALK-IN OTC COUNTER SALES (Strict Rx-Only Regulatory Block + Cashier Gate)
  // ---------------------------------------------------------------------------
  r.post(
    '/walkin-sales',
    requireAuth,
    requirePermission('pharmacy.sale.walkin', 'pharmacy.dispense'),
    async (req: AuthRequest, res: Response) => {
      const {
        patient_id,
        customer_name,
        customer_phone,
        customer_gender,
        customer_age,
        customer_type = 'walk_in',
        items,
        discount_amount = 0,
        notes,
        prescription_reference_id,
      } = req.body || {};

      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ error: 'Select at least one medicine to create a walk-in sale.' });
      }

      const phmCfg = await getPharmacySettings();
      if (!phmCfg.allowWalkInOtcSales) {
        return res.status(403).json({ error: 'Walk-in OTC sales are currently disabled in Pharmacy Settings.' });
      }
      const settings = await deps.getClinicSettings();
      const today = await deps.getClinicToday();

      const result = await withTransaction(async () => {
        let linkedPatient: { id: number; first_name: string; last_name: string; phone: string; patient_type: string; payer_name: string | null } | null = null;
        if (patient_id) {
          linkedPatient =
            (await queryOne<{ id: number; first_name: string; last_name: string; phone: string; patient_type: string; payer_name: string | null }>(
              'SELECT id, first_name, last_name, phone, patient_type, payer_name FROM patients WHERE id = ?',
              [Number(patient_id)]
            )) || null;
          if (!linkedPatient) return { ok: false as const, error: 'Linked patient record not found.', httpStatus: 404 };
        }

        const displayCustomer =
          String(customer_name || '').trim() ||
          (linkedPatient ? `${linkedPatient.first_name} ${linkedPatient.last_name}` : 'Walk-In Customer');
        const displayPhone = String(customer_phone || '').trim() || linkedPatient?.phone || null;

        const saleLines: Array<{
          medicineId: number;
          brandSkuId: number | null;
          stockBatchId: number | null;
          brandName: string | null;
          code: string;
          medName: string;
          genericName: string;
          qty: number;
          unitPrice: number;
          purchaseCost: number;
          lineTotal: number;
        }> = [];

        for (const reqLine of items) {
          const medId = Number(reqLine?.medicine_id || 0);
          const qty = Math.floor(Number(reqLine?.quantity || 0));
          if (!medId || !Number.isFinite(qty) || qty <= 0) {
            return { ok: false as const, error: 'Each walk-in line requires a valid medicine_id and positive quantity.', httpStatus: 400 };
          }

          const med = await queryOne<{
            id: number;
            code: string;
            medicine_name: string | null;
            generic_name: string;
            strength: string;
            unit_price: number;
            purchase_price: number;
            stock_qty: number;
            classification: string | null;
            prescription_required: number;
            active: number;
            store_item_id: number | null;
          }>(
            `SELECT m.*, si.id AS store_item_id
             FROM medicines m
             LEFT JOIN store_items si ON si.medicine_id = m.id
             WHERE m.id = ?`,
            [medId]
          );
          if (!med) return { ok: false as const, error: `Medicine #${medId} not found.`, httpStatus: 404 };
          if (!med.active) return { ok: false as const, error: `${med.generic_name} is inactive and cannot be sold.`, httpStatus: 409 };

          // Strict Regulatory Block on Prescription-Only / Controlled medicines without valid Rx
          const isRxOnly =
            Number(med.prescription_required || 0) === 1 ||
            med.classification === 'prescription_only' ||
            med.classification === 'controlled';
          if (isRxOnly && phmCfg.requirePrescriptionForRxOnly && !prescription_reference_id) {
            return {
              ok: false as const,
              error: `Prescription Required: ${med.medicine_name || med.generic_name} (${med.classification || 'prescription_only'}) cannot be sold over-the-counter without a valid doctor prescription.`,
              httpStatus: 422,
            };
          }

          let avail = Number(med.stock_qty || 0);
          let estCost = Number(med.purchase_price || Number(med.unit_price || 0) * 0.55);
          let unitPrice = Number(med.unit_price || 0);
          let chosenBatchId: number | null = null;
          let chosenBrandSkuId: number | null = null;
          let chosenBrandName: string | null = null;

          if (med.store_item_id) {
            const batches = await query<{
              id: number;
              qty_on_hand: number;
              unit_cost: number;
              unit_selling_price: number;
              brand_sku_id: number | null;
              brand_name: string | null;
            }>(
              `SELECT sb.id, sb.qty_on_hand, sb.unit_cost, sb.unit_selling_price, sb.brand_sku_id, ib.brand_name
               FROM stock_batches sb
               LEFT JOIN inventory_brand_skus ib ON ib.id = sb.brand_sku_id
               WHERE sb.item_id = ? AND sb.location = 'dispensary' AND sb.status = 'active' AND sb.qty_on_hand > 0
                 AND (sb.expiry_date IS NULL OR sb.expiry_date >= ?)
               ORDER BY CASE WHEN sb.id = ? THEN 0 ELSE 1 END, COALESCE(sb.expiry_date, '9999-12-31') ASC, sb.id ASC`,
              [med.store_item_id, today, reqLine?.stock_batch_id ? Number(reqLine.stock_batch_id) : -1]
            );
            avail = batches.reduce((s, b) => s + Number(b.qty_on_hand), 0);
            const first = reqLine?.stock_batch_id
              ? batches.find((b) => b.id === Number(reqLine.stock_batch_id)) || batches[0]
              : batches[0];
            if (first) {
              if (first.unit_cost) estCost = Number(first.unit_cost);
              if (Number(first.unit_selling_price || 0) > 0) unitPrice = Number(first.unit_selling_price);
              chosenBatchId = reqLine?.stock_batch_id ? first.id : null;
              chosenBrandSkuId = first.brand_sku_id ?? null;
              chosenBrandName = first.brand_name ?? null;
            }
          }

          if (qty > avail) {
            return {
              ok: false as const,
              error: `Insufficient non-expired dispensary stock for ${med.generic_name} (available: ${avail}, requested: ${qty}).`,
              httpStatus: 409,
            };
          }

          const lineTotal = Number((qty * unitPrice).toFixed(2));
          saleLines.push({
            medicineId: med.id,
            brandSkuId: chosenBrandSkuId,
            stockBatchId: chosenBatchId,
            brandName: chosenBrandName,
            code: med.code,
            medName: med.medicine_name || `${med.generic_name} ${med.strength}`.trim(),
            genericName: `${med.generic_name} ${med.strength}`.trim(),
            qty,
            unitPrice,
            purchaseCost: Number(estCost.toFixed(2)),
            lineTotal,
          });
        }

        const subtotal = Number(saleLines.reduce((s, l) => s + l.lineTotal, 0).toFixed(2));
        const discAmt = Math.max(0, Number(discount_amount || 0));
        const maxDisc = Number(((subtotal * Number(phmCfg.maxDiscountPercent || 15)) / 100).toFixed(2));
        if (discAmt > maxDisc + 0.01 && subtotal > 0) {
          return {
            ok: false as const,
            error: `Discount (${discAmt.toFixed(2)}) exceeds configured pharmacy limit (${phmCfg.maxDiscountPercent}%).`,
            httpStatus: 400,
          };
        }
        const taxableBase = Math.max(0, subtotal - discAmt);
        const taxAmount = Number(((taxableBase * Number(phmCfg.taxRatePercent || 0)) / 100).toFixed(2));
        const totalAmount = Number((taxableBase + taxAmount).toFixed(2));

        const invNum = await nextSequence('INV');
        const saleNum = await nextSequence('PHM');

        const invRes = await execute(
          `INSERT INTO invoices (
            invoice_number, patient_id, visit_id, customer_name, customer_phone, source_type,
            payer_type, payer_name, subtotal, discount_amount, tax_amount, total_amount, paid_amount, status, notes, created_by
          ) VALUES (?, ?, NULL, ?, ?, 'pharmacy_walkin', 'self-pay', NULL, ?, ?, ?, ?, 0, 'unpaid', ?, ?)`,
          [
            invNum,
            linkedPatient?.id ?? null,
            displayCustomer,
            displayPhone,
            subtotal,
            discAmt,
            taxAmount,
            totalAmount,
            `Walk-In Pharmacy Sale ${saleNum} (${displayCustomer})`,
            req.user!.id,
          ]
        );

        for (const l of saleLines) {
          await execute(
            'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [invRes.insertId, l.code, l.medName, 'pharmacy', l.qty, l.unitPrice, l.lineTotal]
          );
        }

        if (totalAmount > 0) {
          await deps.postInvoiceAccrualJE({
            invoiceId: invRes.insertId,
            invoiceNumber: invNum,
            payerType: 'self-pay',
            totalAmount,
            postedBy: req.user!.id,
            description: `Walk-In pharmacy invoice ${invNum}`,
          });
        }

        const saleRes = await execute(
          `INSERT INTO pharmacy_sales (
            sale_number, sale_type, prescription_id, visit_id, patient_id,
            customer_name, customer_phone, customer_gender, customer_age, customer_type,
            invoice_id, payment_status, dispense_status, subtotal, discount_amount, tax_amount,
            total_amount, paid_amount, notes, created_by
          ) VALUES (?, 'walk_in', ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'pending_payment', 'pending', ?, ?, ?, ?, 0, ?, ?)`,
          [
            saleNum,
            prescription_reference_id ? Number(prescription_reference_id) : null,
            linkedPatient?.id ?? null,
            displayCustomer,
            displayPhone,
            customer_gender || null,
            customer_age ? Number(customer_age) : null,
            customer_type || 'walk_in',
            invRes.insertId,
            subtotal,
            discAmt,
            taxAmount,
            totalAmount,
            notes || null,
            req.user!.id,
          ]
        );

        for (const l of saleLines) {
          await execute(
            `INSERT INTO pharmacy_sale_items (
              sale_id, prescription_item_id, medicine_id, brand_sku_id, stock_batch_id, brand_name,
              medicine_name, generic_name, code,
              quantity, unit_price, purchase_cost, line_total, dispensed_qty
            ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
            [
              saleRes.insertId,
              l.medicineId,
              l.brandSkuId,
              l.stockBatchId,
              l.brandName,
              l.medName,
              l.genericName,
              l.code,
              l.qty,
              l.unitPrice,
              l.purchaseCost,
              l.lineTotal,
            ]
          );
        }

        await deps.createNotification({
          targetRole: 'CSH',
          title: 'Walk-In Pharmacy Bill at Cashier',
          message: `Walk-In ${saleNum} (${displayCustomer}) · ${invNum} · ${settings.currencySymbol}${totalAmount.toFixed(2)} awaiting payment.`,
          severity: 'info',
          entityType: 'pharmacy_sale',
          entityId: saleRes.insertId,
        });

        await writeAuditLog({
          user: req.user,
          action: 'pharmacy.walkin.create',
          entityType: 'pharmacy_sale',
          entityId: saleRes.insertId,
          patientId: linkedPatient?.id ?? null,
          after: { saleNumber: saleNum, invoiceNumber: invNum, customerName: displayCustomer, itemCount: saleLines.length, totalAmount },
          req,
        });

        return {
          ok: true as const,
          saleId: saleRes.insertId,
          saleNumber: saleNum,
          invoiceId: invRes.insertId,
          invoiceNumber: invNum,
          paymentStatus: 'pending_payment',
          dispenseStatus: 'pending',
          totalAmount,
          customerName: displayCustomer,
        };
      });

      if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
      broadcastClinicEvent('pharmacy:updated', { saleId: result.saleId });
      res.status(201).json(result);
    }
  );

  // ---------------------------------------------------------------------------
  // 4. SALES HISTORY, DETAILS & PHARMACY RECEIPT PRINT PAYLOAD
  // ---------------------------------------------------------------------------
  r.get('/sales', requireAuth, requirePermission('pharmacy.prescription.read', 'pharmacy.report.view', 'billing.invoice.read'), async (req, res) => {
    const saleType = req.query.sale_type ? String(req.query.sale_type).trim() : '';
    const paymentStatus = req.query.payment_status ? String(req.query.payment_status).trim() : '';
    const dispenseStatus = req.query.dispense_status ? String(req.query.dispense_status).trim() : '';
    const from = req.query.from ? String(req.query.from).slice(0, 10) : '';
    const to = req.query.to ? String(req.query.to).slice(0, 10) : '';
    const q = req.query.q ? String(req.query.q).trim() : '';

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (saleType && saleType !== 'all') {
      clauses.push('ps.sale_type = ?');
      params.push(saleType);
    }
    if (paymentStatus && paymentStatus !== 'all') {
      clauses.push('ps.payment_status = ?');
      params.push(paymentStatus);
    }
    if (dispenseStatus && dispenseStatus !== 'all') {
      clauses.push('ps.dispense_status = ?');
      params.push(dispenseStatus);
    }
    if (from && to) {
      clauses.push('substr(ps.created_at, 1, 10) BETWEEN ? AND ?');
      params.push(from, to);
    }
    if (q) {
      const like = `%${q}%`;
      clauses.push('(ps.sale_number LIKE ? OR ps.customer_name LIKE ? OR ps.receipt_number LIKE ? OR i.invoice_number LIKE ? OR p.mrn LIKE ? OR p.first_name LIKE ? OR p.last_name LIKE ?)');
      params.push(like, like, like, like, like, like, like);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sales = await query<Record<string, unknown>>(
      `SELECT ps.*,
              i.invoice_number, i.status AS invoice_status,
              p.mrn, p.first_name, p.last_name, p.phone AS patient_phone,
              pr.prescription_number,
              doc.full_name AS prescribing_doctor_name,
              u1.full_name AS created_by_name,
              u2.full_name AS cashier_name,
              u3.full_name AS dispensed_by_name
       FROM pharmacy_sales ps
       LEFT JOIN invoices i ON i.id = ps.invoice_id
       LEFT JOIN patients p ON p.id = ps.patient_id
       LEFT JOIN prescriptions pr ON pr.id = ps.prescription_id
       LEFT JOIN users doc ON doc.id = pr.doctor_id
       LEFT JOIN users u1 ON u1.id = ps.created_by
       LEFT JOIN users u2 ON u2.id = ps.cashier_id
       LEFT JOIN users u3 ON u3.id = ps.dispensed_by
       ${whereSql}
       ORDER BY ps.id DESC LIMIT 120`,
      params
    );

    if (sales.length > 0) {
      const ids = sales.map((s) => Number(s.id));
      const ph = ids.map(() => '?').join(',');
      const [items, returns] = await Promise.all([
        query<Record<string, unknown>>(`SELECT * FROM pharmacy_sale_items WHERE sale_id IN (${ph}) ORDER BY id ASC`, ids),
        query<Record<string, unknown>>(`SELECT id, return_number, sale_id, status, total_refund_amount FROM pharmacy_returns WHERE sale_id IN (${ph})`, ids),
      ]);
      const itemsMap = new Map<number, Record<string, unknown>[]>();
      for (const it of items) {
        const sid = Number(it.sale_id);
        if (!itemsMap.has(sid)) itemsMap.set(sid, []);
        itemsMap.get(sid)!.push(it);
      }
      const retMap = new Map<number, Record<string, unknown>[]>();
      for (const rt of returns) {
        const sid = Number(rt.sale_id);
        if (!retMap.has(sid)) retMap.set(sid, []);
        retMap.get(sid)!.push(rt);
      }
      for (const s of sales) {
        s.items = itemsMap.get(Number(s.id)) || [];
        s.returns = retMap.get(Number(s.id)) || [];
        s.customer_display = s.first_name ? `${s.first_name} ${s.last_name}` : s.customer_name || 'Walk-In Customer';
      }
    }

    res.json({ sales });
  });

  r.get('/sales/:id/receipt', requireAuth, requirePermission('pharmacy.prescription.read', 'billing.receipt.print'), async (req, res) => {
    const saleId = Number(req.params.id);
    const [sale, settings, phmCfg] = await Promise.all([
      queryOne<Record<string, unknown>>(
        `SELECT ps.*,
                i.invoice_number, i.status AS invoice_status,
                p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.phone AS patient_phone,
                pr.prescription_number, pr.doctor_id,
                u1.full_name AS created_by_name, u2.full_name AS cashier_name, u3.full_name AS dispensed_by_name
         FROM pharmacy_sales ps
         LEFT JOIN invoices i ON i.id = ps.invoice_id
         LEFT JOIN patients p ON p.id = ps.patient_id
         LEFT JOIN prescriptions pr ON pr.id = ps.prescription_id
         LEFT JOIN users u1 ON u1.id = ps.created_by
         LEFT JOIN users u2 ON u2.id = ps.cashier_id
         LEFT JOIN users u3 ON u3.id = ps.dispensed_by
         WHERE ps.id = ?`,
        [saleId]
      ),
      deps.getClinicSettings(),
      getPharmacySettings(),
    ]);
    if (!sale) return res.status(404).json({ error: 'Pharmacy sale not found' });

    const [items, dispenseRecords, doctorAttr] = await Promise.all([
      query<Record<string, unknown>>('SELECT * FROM pharmacy_sale_items WHERE sale_id = ? ORDER BY id ASC', [saleId]),
      query<Record<string, unknown>>('SELECT * FROM pharmacy_dispense_records WHERE sale_id = ? ORDER BY id ASC', [saleId]),
      sale.doctor_id ? getDoctorAttribution(Number(sale.doctor_id)) : Promise.resolve(null),
    ]);

    res.json({
      clinic: {
        name: settings.clinicName,
        address: settings.profile?.address,
        phone: settings.profile?.phone,
        email: settings.profile?.email,
        taxId: settings.profile?.taxId,
        tagline: phmCfg.clinicTagline,
        defaultPaperSize: phmCfg.defaultPaperSize,
        currencySymbol: settings.currencySymbol,
        footerNote: settings.billing?.receiptFooterNote,
      },
      sale: {
        ...sale,
        customer_display: sale.first_name ? `${sale.first_name} ${sale.last_name}` : sale.customer_name || 'Walk-In Customer',
        prescribing_doctor_name: doctorAttr?.doctorName || null,
        prescribing_doctor_department: doctorAttr?.doctorDepartment || null,
        prescribing_doctor_license: doctorAttr?.doctorLicense || null,
      },
      items,
      dispenseRecords,
    });
  });

  // ---------------------------------------------------------------------------
  // 5. MEDICINE CATALOG, CATEGORIES & BULK IMPORT
  // ---------------------------------------------------------------------------
  r.get('/medicines', requireAuth, requirePermission('pharmacy.prescription.read', 'pharmacy.medicine.manage', 'store.item.read'), async (req, res) => {
    const q = req.query.q ? String(req.query.q).trim() : '';
    const category = req.query.category ? String(req.query.category).trim() : '';
    const activeOnly = req.query.active === '1';

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (q) {
      const like = `%${q}%`;
      clauses.push('(m.code LIKE ? OR m.medicine_name LIKE ? OR m.generic_name LIKE ? OR m.brand_name LIKE ? OR m.barcode LIKE ?)');
      params.push(like, like, like, like, like);
    }
    if (category && category !== 'all') {
      clauses.push('m.category = ?');
      params.push(category);
    }
    if (activeOnly) {
      clauses.push('m.active = 1');
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const medicines = await query<Record<string, unknown>>(
      `SELECT m.*,
              s.name AS supplier_name,
              mc.name AS category_label,
              si.id AS store_item_id
       FROM medicines m
       LEFT JOIN suppliers s ON s.id = m.supplier_id
       LEFT JOIN medicine_categories mc ON mc.id = m.category_id
       LEFT JOIN store_items si ON si.medicine_id = m.id
       ${whereSql}
       ORDER BY m.generic_name ASC, m.id ASC`,
      params
    );

    const today = await deps.getClinicToday();
    const batches = await query<{
      id: number;
      item_id: number;
      brand_sku_id: number | null;
      qty_on_hand: number;
      batch_number: string;
      expiry_date: string | null;
      unit_cost: number;
      unit_selling_price: number;
      location: string;
    }>(
      `SELECT sb.id, sb.item_id, sb.brand_sku_id, sb.qty_on_hand, sb.batch_number, sb.expiry_date,
              sb.unit_cost, sb.unit_selling_price, sb.location
       FROM stock_batches sb
       WHERE sb.status = 'active' AND sb.qty_on_hand > 0
       ORDER BY COALESCE(sb.expiry_date, '9999-12-31') ASC, sb.id ASC`
    );
    const byItem = new Map<number, typeof batches>();
    for (const b of batches) {
      if (!byItem.has(b.item_id)) byItem.set(b.item_id, []);
      byItem.get(b.item_id)!.push(b);
    }

    for (const m of medicines) {
      const sId = Number(m.store_item_id || 0);
      const itemBatches = sId ? byItem.get(sId) || [] : [];
      const dispValid = itemBatches.filter((b) => b.location === 'dispensary' && (!b.expiry_date || b.expiry_date >= today));
      const storeValid = itemBatches.filter((b) => b.location === 'main_store' && (!b.expiry_date || b.expiry_date >= today));
      const expired = itemBatches.filter((b) => Boolean(b.expiry_date) && b.expiry_date! < today);
      m.dispensary_stock = sId ? dispValid.reduce((s, b) => s + Number(b.qty_on_hand), 0) : Number(m.stock_qty || 0);
      m.main_store_stock = storeValid.reduce((s, b) => s + Number(b.qty_on_hand), 0);
      m.expired_stock = expired.reduce((s, b) => s + Number(b.qty_on_hand), 0);
      m.batches = itemBatches;
    }

    res.json({ medicines });
  });

  r.post('/medicines', requireAuth, requirePermission('pharmacy.medicine.manage', 'catalog.manage'), async (req: AuthRequest, res: Response) => {
    const b = req.body || {};
    const code = String(b.code || '').trim().toUpperCase();
    const genericName = String(b.generic_name || '').trim();
    if (!code || !genericName || Number(b.unit_price) < 0) {
      return res.status(400).json({ error: 'Medicine code, generic_name, and non-negative unit_price are required.' });
    }

    const result = await withTransaction(async () => {
      const dup = await queryOne<{ id: number }>('SELECT id FROM medicines WHERE code = ?', [code]);
      if (dup) return { ok: false as const, error: `Medicine code '${code}' already exists.`, httpStatus: 409 };

      const classification = ['otc', 'prescription_only', 'controlled'].includes(String(b.classification))
        ? String(b.classification)
        : Number(b.prescription_required) === 0
          ? 'otc'
          : 'prescription_only';
      const rxRequired = classification === 'otc' && b.prescription_required === undefined ? 0 : b.prescription_required ? 1 : classification !== 'otc' ? 1 : 0;

      const catName = b.category || 'General';
      const catRow = b.category_id
        ? await queryOne<{ id: number; name: string }>('SELECT id, name FROM medicine_categories WHERE id = ?', [Number(b.category_id)])
        : await queryOne<{ id: number; name: string }>('SELECT id, name FROM medicine_categories WHERE name = ?', [catName]);

      const medName = String(b.medicine_name || `${genericName} ${b.strength || ''}`.trim());
      const unitPrice = Number(b.unit_price || 0);
      const purchasePrice = Number(b.purchase_price !== undefined && b.purchase_price !== '' ? b.purchase_price : Number((unitPrice * 0.55).toFixed(2)));
      const initStock = Math.max(0, Math.floor(Number(b.stock_qty || 0)));
      const batchNum = String(b.batch_number || `INIT-${code}`);
      const expiryDate = String(b.expiry_date || '2028-12-31').slice(0, 10);

      const ins = await execute(
        `INSERT INTO medicines (
          code, medicine_name, generic_name, brand_name, category_id, category, strength, form,
          barcode, manufacturer, unit_of_measure, purchase_price, unit_price, stock_qty,
          reorder_level, max_stock_level, supplier_id, storage_location, classification,
          prescription_required, active, status, batch_number, expiry_date
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
        [
          code,
          medName,
          genericName,
          b.brand_name || null,
          catRow?.id ?? null,
          catRow?.name || catName,
          b.strength || '',
          b.form || b.unit_of_measure || 'Tablet',
          b.barcode || null,
          b.manufacturer || null,
          b.unit_of_measure || b.form || 'Tablet',
          purchasePrice,
          unitPrice,
          initStock,
          Number(b.reorder_level || 20),
          Number(b.max_stock_level || 500),
          b.supplier_id ? Number(b.supplier_id) : null,
          b.storage_location || 'Dispensary Shelf A',
          classification,
          rxRequired,
          batchNum,
          expiryDate,
        ]
      );

      const storeItemId = await ensureStoreItemForMedicine(ins.insertId);
      if (initStock > 0) {
        const bRes = await execute(
          `INSERT INTO stock_batches (item_id, location, batch_number, expiry_date, qty_on_hand, unit_cost, status)
           VALUES (?, 'dispensary', ?, ?, ?, ?, 'active')`,
          [storeItemId, batchNum, expiryDate, initStock, purchasePrice]
        );
        await execute(
          `INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, created_by)
           VALUES (?, ?, 'dispensary', 'opening_stock', ?, ?, ?, 'medicine', ?, ?)`,
          [storeItemId, bRes.insertId, initStock, purchasePrice, Number((initStock * purchasePrice).toFixed(2)), ins.insertId, req.user!.id]
        );
        const openingValue = Number((initStock * purchasePrice).toFixed(2));
        if (openingValue > 0) {
          // Opening stock must hit the inventory GL account, or 1200 understates the stock sub-ledger.
          await deps.postJournalEntry({
            sourceType: 'opening_stock',
            sourceId: ins.insertId,
            description: `Opening stock for new medicine #${ins.insertId}`,
            postedBy: req.user!.id,
            lines: [
              { accountCode: '1200', debit: openingValue, memo: `Opening stock ${initStock} units` },
              { accountCode: '3000', credit: openingValue, memo: 'Opening balance equity' },
            ],
          });
        }
        await deps.syncMedicineFromBatches(ins.insertId);
      }

      await writeAuditLog({
        user: req.user,
        action: 'pharmacy.medicine.create',
        entityType: 'medicine',
        entityId: ins.insertId,
        after: { code, medName, genericName, classification, unitPrice, initStock },
        req,
      });

      return { ok: true as const, id: ins.insertId, code };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('pharmacy:updated', { medicineId: result.id });
    res.status(201).json(result);
  });

  r.put('/medicines/:id', requireAuth, requirePermission('pharmacy.medicine.manage', 'catalog.manage'), async (req: AuthRequest, res: Response) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    const existing = await queryOne<Record<string, unknown>>('SELECT * FROM medicines WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Medicine not found.' });

    const classification = b.classification ?? existing.classification;
    const rxReq =
      b.prescription_required !== undefined
        ? b.prescription_required
          ? 1
          : 0
        : classification === 'otc'
          ? 0
          : 1;

    await execute(
      `UPDATE medicines SET
        medicine_name = COALESCE(?, medicine_name),
        generic_name = COALESCE(?, generic_name),
        brand_name = COALESCE(?, brand_name),
        category_id = COALESCE(?, category_id),
        category = COALESCE(?, category),
        strength = COALESCE(?, strength),
        form = COALESCE(?, form),
        barcode = COALESCE(?, barcode),
        manufacturer = COALESCE(?, manufacturer),
        unit_of_measure = COALESCE(?, unit_of_measure),
        purchase_price = COALESCE(?, purchase_price),
        unit_price = COALESCE(?, unit_price),
        reorder_level = COALESCE(?, reorder_level),
        max_stock_level = COALESCE(?, max_stock_level),
        supplier_id = COALESCE(?, supplier_id),
        storage_location = COALESCE(?, storage_location),
        classification = ?,
        prescription_required = ?,
        updated_at = ?
       WHERE id = ?`,
      [
        b.medicine_name ?? null,
        b.generic_name ?? null,
        b.brand_name ?? null,
        b.category_id ? Number(b.category_id) : null,
        b.category ?? null,
        b.strength ?? null,
        b.form ?? null,
        b.barcode ?? null,
        b.manufacturer ?? null,
        b.unit_of_measure ?? null,
        b.purchase_price !== undefined ? Number(b.purchase_price) : null,
        b.unit_price !== undefined ? Number(b.unit_price) : null,
        b.reorder_level !== undefined ? Number(b.reorder_level) : null,
        b.max_stock_level !== undefined ? Number(b.max_stock_level) : null,
        b.supplier_id !== undefined ? (b.supplier_id ? Number(b.supplier_id) : null) : null,
        b.storage_location ?? null,
        classification,
        rxReq,
        nowSql(),
        id,
      ]
    );

    await execute(
      'UPDATE store_items SET unit_cost = COALESCE(?, unit_cost), selling_price = COALESCE(?, selling_price), reorder_level = COALESCE(?, reorder_level) WHERE medicine_id = ?',
      [
        b.purchase_price !== undefined ? Number(b.purchase_price) : null,
        b.unit_price !== undefined ? Number(b.unit_price) : null,
        b.reorder_level !== undefined ? Number(b.reorder_level) : null,
        id,
      ]
    );

    await writeAuditLog({
      user: req.user,
      action: 'pharmacy.medicine.update',
      entityType: 'medicine',
      entityId: id,
      before: existing,
      after: b,
      req,
    });
    res.json({ ok: true });
  });

  r.patch('/medicines/:id/status', requireAuth, requirePermission('pharmacy.medicine.manage', 'catalog.manage'), async (req: AuthRequest, res: Response) => {
    const id = Number(req.params.id);
    const active = req.body?.active ? 1 : 0;
    await execute('UPDATE medicines SET active = ?, status = ?, updated_at = ? WHERE id = ?', [
      active,
      active ? 'active' : 'inactive',
      nowSql(),
      id,
    ]);
    await writeAuditLog({
      user: req.user,
      action: active ? 'pharmacy.medicine.activate' : 'pharmacy.medicine.deactivate',
      entityType: 'medicine',
      entityId: id,
      after: { active },
      req,
    });
    res.json({ ok: true, active: Boolean(active) });
  });

  r.post('/medicines/import', requireAuth, requirePermission('pharmacy.medicine.manage'), async (req: AuthRequest, res: Response) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    if (rows.length === 0) return res.status(400).json({ error: 'Provide non-empty rows array to import.' });

    const summary = await withTransaction(async () => {
      let created = 0;
      let updated = 0;
      for (const row of rows) {
        const code = String(row.code || '').trim().toUpperCase();
        const generic = String(row.generic_name || '').trim();
        if (!code || !generic) continue;
        const existing = await queryOne<{ id: number }>('SELECT id FROM medicines WHERE code = ?', [code]);
        const unitPrice = Math.max(0, Number(row.unit_price || 0));
        const purchasePrice = Math.max(0, Number(row.purchase_price || unitPrice * 0.55));
        const classification = ['otc', 'prescription_only', 'controlled'].includes(String(row.classification))
          ? String(row.classification)
          : 'prescription_only';
        const rxReq = classification === 'otc' ? 0 : 1;

        if (existing) {
          await execute(
            `UPDATE medicines SET medicine_name = COALESCE(?, medicine_name), generic_name = ?, strength = COALESCE(?, strength),
             form = COALESCE(?, form), category = COALESCE(?, category), unit_price = ?, purchase_price = ?,
             classification = ?, prescription_required = ?, updated_at = ? WHERE id = ?`,
            [row.medicine_name || null, generic, row.strength || null, row.form || null, row.category || null, unitPrice, purchasePrice, classification, rxReq, nowSql(), existing.id]
          );
          updated += 1;
        } else {
          const ins = await execute(
            `INSERT INTO medicines (
              code, medicine_name, generic_name, brand_name, category, strength, form,
              unit_of_measure, purchase_price, unit_price, stock_qty, reorder_level,
              classification, prescription_required, active, status, batch_number, expiry_date
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1, 'active', ?, ?)`,
            [
              code,
              row.medicine_name || `${generic} ${row.strength || ''}`.trim(),
              generic,
              row.brand_name || null,
              row.category || 'General',
              row.strength || '',
              row.form || 'Tablet',
              row.unit_of_measure || row.form || 'Tablet',
              purchasePrice,
              unitPrice,
              Number(row.reorder_level || 20),
              classification,
              rxReq,
              row.batch_number || `IMP-${code}`,
              row.expiry_date || '2028-12-31',
            ]
          );
          const sId = await ensureStoreItemForMedicine(ins.insertId);
          const initQty = Math.max(0, Math.floor(Number(row.stock_qty || 0)));
          if (initQty > 0) {
            const bRes = await execute(
              "INSERT INTO stock_batches (item_id, location, batch_number, expiry_date, qty_on_hand, unit_cost, status) VALUES (?, 'dispensary', ?, ?, ?, ?, 'active')",
              [sId, row.batch_number || `IMP-${code}`, row.expiry_date || '2028-12-31', initQty, purchasePrice]
            );
            await execute(
              "INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, created_by) VALUES (?, ?, 'dispensary', 'opening_stock', ?, ?, ?, 'import', ?, ?)",
              [sId, bRes.insertId, initQty, purchasePrice, Number((initQty * purchasePrice).toFixed(2)), ins.insertId, req.user!.id]
            );
            const openingValue = Number((initQty * purchasePrice).toFixed(2));
            if (openingValue > 0) {
              await deps.postJournalEntry({
                sourceType: 'opening_stock',
                sourceId: ins.insertId,
                description: `Opening stock import for medicine #${ins.insertId}`,
                postedBy: req.user!.id,
                lines: [
                  { accountCode: '1200', debit: openingValue, memo: `Imported opening stock ${initQty} units` },
                  { accountCode: '3000', credit: openingValue, memo: 'Opening balance equity' },
                ],
              });
            }
            await deps.syncMedicineFromBatches(ins.insertId);
          }
          created += 1;
        }
      }
      await writeAuditLog({
        user: req.user,
        action: 'pharmacy.medicine.import',
        entityType: 'medicine',
        entityId: 'bulk',
        after: { created, updated, submitted: rows.length },
        req,
      });
      return { created, updated };
    });

    res.status(201).json(summary);
  });

  r.get('/categories', requireAuth, async (_req, res) => {
    const categories = await query('SELECT * FROM medicine_categories ORDER BY name ASC');
    res.json({ categories });
  });

  r.post('/categories', requireAuth, requirePermission('pharmacy.medicine.manage'), async (req: AuthRequest, res: Response) => {
    const { code, name, description, requires_prescription_default = 1 } = req.body || {};
    if (!code?.trim() || !name?.trim()) return res.status(400).json({ error: 'Category code and name are required.' });
    const ins = await execute(
      'INSERT INTO medicine_categories (code, name, description, requires_prescription_default, active) VALUES (?, ?, ?, ?, 1)',
      [code.trim().toUpperCase(), name.trim(), description || null, requires_prescription_default ? 1 : 0]
    );
    res.status(201).json({ id: ins.insertId });
  });

  // ---------------------------------------------------------------------------
  // 6. SUPPLIERS & PURCHASE ORDERS / RECEIVING
  // ---------------------------------------------------------------------------
  r.get('/suppliers', requireAuth, requirePermission('pharmacy.po.manage', 'pharmacy.medicine.manage', 'store.item.read'), async (_req, res) => {
    const suppliers = await query('SELECT * FROM suppliers ORDER BY name ASC');
    res.json({ suppliers });
  });

  r.post('/suppliers', requireAuth, requirePermission('pharmacy.po.manage'), async (req: AuthRequest, res: Response) => {
    const { code, name, contact_person, phone, email, address, payment_terms, license_number } = req.body || {};
    if (!code?.trim() || !name?.trim()) return res.status(400).json({ error: 'Supplier code and name are required.' });
    const ins = await execute(
      'INSERT INTO suppliers (code, name, contact_person, phone, email, address, payment_terms, license_number, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
      [code.trim().toUpperCase(), name.trim(), contact_person || null, phone || null, email || null, address || null, payment_terms || 'Net 30', license_number || null]
    );
    await writeAuditLog({ user: req.user, action: 'pharmacy.supplier.create', entityType: 'supplier', entityId: ins.insertId, after: { code, name }, req });
    res.status(201).json({ id: ins.insertId });
  });

  r.get('/purchase-orders', requireAuth, requirePermission('pharmacy.po.manage', 'store.item.read'), async (_req, res) => {
    const pos = await query<Record<string, unknown>>(
      `SELECT po.*, s.phone AS supplier_phone, s.payment_terms, u.full_name AS created_by_name
       FROM pharmacy_purchase_orders po
       LEFT JOIN suppliers s ON s.id = po.supplier_id
       LEFT JOIN users u ON u.id = po.created_by
       ORDER BY po.id DESC LIMIT 60`
    );
    if (pos.length > 0) {
      const ids = pos.map((p) => Number(p.id));
      const ph = ids.map(() => '?').join(',');
      const items = await query<Record<string, unknown>>(
        `SELECT poi.*, m.code, m.medicine_name, m.generic_name, m.strength
         FROM pharmacy_purchase_order_items poi
         INNER JOIN medicines m ON m.id = poi.medicine_id
         WHERE poi.po_id IN (${ph})
         ORDER BY poi.id ASC`,
        ids
      );
      const map = new Map<number, Record<string, unknown>[]>();
      for (const it of items) {
        const pid = Number(it.po_id);
        if (!map.has(pid)) map.set(pid, []);
        map.get(pid)!.push(it);
      }
      for (const p of pos) p.items = map.get(Number(p.id)) || [];
    }
    res.json({ purchaseOrders: pos });
  });

  r.post('/purchase-orders', requireAuth, requirePermission('pharmacy.po.manage'), async (req: AuthRequest, res: Response) => {
    const { supplier_id, supplier_name, order_date, expected_date, notes, items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Purchase order requires at least one line item.' });
    }
    const today = await deps.getClinicToday();

    const result = await withTransaction(async () => {
      let supName = String(supplier_name || '').trim();
      if (supplier_id) {
        const sup = await queryOne<{ name: string }>('SELECT name FROM suppliers WHERE id = ?', [Number(supplier_id)]);
        if (sup) supName = sup.name;
      }
      if (!supName) return { ok: false as const, error: 'Supplier is required.', httpStatus: 400 };

      let total = 0;
      const lines: Array<{ medId: number; storeItemId: number; qty: number; unitCost: number; lineTotal: number }> = [];
      for (const it of items) {
        const medId = Number(it?.medicine_id || 0);
        const qty = Math.floor(Number(it?.ordered_qty || 0));
        const cost = Number(it?.unit_cost || 0);
        if (!medId || qty <= 0 || cost < 0) {
          return { ok: false as const, error: 'Each PO line requires valid medicine_id, positive ordered_qty, and non-negative unit_cost.', httpStatus: 400 };
        }
        const storeItemId = await ensureStoreItemForMedicine(medId);
        const lineTotal = Number((qty * cost).toFixed(2));
        total = Number((total + lineTotal).toFixed(2));
        lines.push({ medId, storeItemId, qty, unitCost: cost, lineTotal });
      }

      const poNumber = await nextSequence('PO');
      const poRes = await execute(
        `INSERT INTO pharmacy_purchase_orders (po_number, supplier_id, supplier_name, order_date, expected_date, status, total_amount, notes, created_by)
         VALUES (?, ?, ?, ?, ?, 'ordered', ?, ?, ?)`,
        [poNumber, supplier_id ? Number(supplier_id) : null, supName, order_date || today, expected_date || null, total, notes || null, req.user!.id]
      );

      for (const l of lines) {
        await execute(
          `INSERT INTO pharmacy_purchase_order_items (po_id, medicine_id, store_item_id, ordered_qty, received_qty, unit_cost, line_total)
           VALUES (?, ?, ?, ?, 0, ?, ?)`,
          [poRes.insertId, l.medId, l.storeItemId, l.qty, l.unitCost, l.lineTotal]
        );
      }

      await writeAuditLog({
        user: req.user,
        action: 'pharmacy.po.create',
        entityType: 'pharmacy_purchase_order',
        entityId: poRes.insertId,
        after: { poNumber, supplier: supName, totalAmount: total, itemCount: lines.length },
        req,
      });

      return { ok: true as const, id: poRes.insertId, poNumber, totalAmount: total };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    res.status(201).json(result);
  });

  // Confirm receiving into stock (ONLY confirmed receiving increases stock!)
  r.post('/purchase-orders/:id/receive', requireAuth, requirePermission('pharmacy.po.manage', 'store.grn.create'), async (req: AuthRequest, res: Response) => {
    const poId = Number(req.params.id);
    const { items: recItems, invoice_ref, location = 'dispensary' } = req.body || {};
    if (!['dispensary', 'main_store'].includes(String(location))) {
      return res.status(400).json({ error: 'Receiving location must be dispensary or main_store.' });
    }
    const today = await deps.getClinicToday();

    const result = await withTransaction(async () => {
      const po = await queryOne<{ id: number; po_number: string; supplier_name: string; status: string; created_by: number | null }>(
        'SELECT id, po_number, supplier_name, status, created_by FROM pharmacy_purchase_orders WHERE id = ?',
        [poId]
      );
      if (!po) return { ok: false as const, error: 'Purchase order not found.', httpStatus: 404 };
      if (po.created_by != null && Number(po.created_by) === req.user!.id) {
        return {
          ok: false as const,
          error: 'Segregation of duties: goods must be received by someone other than the user who raised the purchase order.',
          httpStatus: 403,
        };
      }
      if (po.status === 'received' || po.status === 'cancelled') {
        return { ok: false as const, error: `Purchase order is already '${po.status}'.`, httpStatus: 409 };
      }

      const poItems = await query<{
        id: number;
        medicine_id: number;
        store_item_id: number | null;
        ordered_qty: number;
        received_qty: number;
        unit_cost: number;
      }>('SELECT * FROM pharmacy_purchase_order_items WHERE po_id = ?', [poId]);

      const recMap = new Map<number, { qty: number; batch: string; expiry: string; cost?: number; sellPrice?: number }>();
      if (Array.isArray(recItems)) {
        for (const r of recItems) {
          if (r?.item_id) {
            recMap.set(Number(r.item_id), {
              qty: Math.max(0, Math.floor(Number(r.received_qty || 0))),
              batch: String(r.batch_number || '').trim(),
              expiry: String(r.expiry_date || '').slice(0, 10),
              cost: r.unit_cost !== undefined ? Number(r.unit_cost) : undefined,
              sellPrice: r.unit_selling_price !== undefined ? Number(r.unit_selling_price) : undefined,
            });
          }
        }
      }

      const grnNumber = await nextSequence('GRN');
      const grnRes = await execute(
        'INSERT INTO goods_receipts (grn_number, supplier_name, invoice_ref, total_cost, notes, received_by) VALUES (?, ?, ?, 0, ?, ?)',
        [grnNumber, po.supplier_name, invoice_ref || po.po_number, `Pharmacy PO ${po.po_number} (${location})`, req.user!.id]
      );

      let totalReceivedCost = 0;
      let linesReceived = 0;

      for (const poi of poItems) {
        const rem = Math.max(0, Number(poi.ordered_qty) - Number(poi.received_qty));
        const spec = recMap.get(poi.id);
        const recQty = spec ? Math.min(rem, spec.qty) : rem;
        if (recQty <= 0) continue;

        const expiryDate = spec?.expiry || addDaysIso(today, 365);
        if (expiryDate < today) {
          return { ok: false as const, error: `Cannot receive already-expired stock (${expiryDate}).`, httpStatus: 400 };
        }
        const batchNum = spec?.batch || `${po.po_number}-${poi.id}`;
        const unitCost = spec?.cost !== undefined ? spec.cost : Number(poi.unit_cost || 0);
        const storeItemId = poi.store_item_id || (await ensureStoreItemForMedicine(poi.medicine_id));
        const brandMeta = await queryOne<{ id: number; default_selling_price: number }>(
          'SELECT id, default_selling_price FROM inventory_brand_skus WHERE store_item_id = ? LIMIT 1',
          [storeItemId]
        );
        const medMeta = await queryOne<{ unit_price: number }>('SELECT unit_price FROM medicines WHERE id = ?', [poi.medicine_id]);
        const unitSell =
          spec?.sellPrice !== undefined && spec.sellPrice >= 0
            ? spec.sellPrice
            : Number(brandMeta?.default_selling_price || medMeta?.unit_price || 0);

        await execute(
          'INSERT INTO grn_items (grn_id, item_id, brand_sku_id, batch_number, expiry_date, quantity, unit_cost, unit_selling_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [grnRes.insertId, storeItemId, brandMeta?.id ?? null, batchNum, expiryDate, recQty, unitCost, unitSell]
        );

        const batchRes = await execute(
          `INSERT INTO stock_batches (item_id, brand_sku_id, location, batch_number, expiry_date, initial_qty, qty_on_hand, unit_cost, unit_selling_price, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
          [storeItemId, brandMeta?.id ?? null, location, batchNum, expiryDate, recQty, recQty, unitCost, unitSell]
        );
        const lineCost = Number((recQty * unitCost).toFixed(2));
        totalReceivedCost = Number((totalReceivedCost + lineCost).toFixed(2));
        linesReceived += 1;

        await execute(
          `INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, created_by)
           VALUES (?, ?, ?, 'grn_receive', ?, ?, ?, 'pharmacy_po', ?, ?)`,
          [storeItemId, batchRes.insertId, location, recQty, unitCost, lineCost, poId, req.user!.id]
        );
        await execute(
          'UPDATE pharmacy_purchase_order_items SET received_qty = received_qty + ?, batch_number = ?, expiry_date = ? WHERE id = ?',
          [recQty, batchNum, expiryDate, poi.id]
        );
        await deps.syncMedicineFromBatches(poi.medicine_id);
      }

      if (linesReceived === 0) {
        return { ok: false as const, error: 'Specify positive received_qty for at least one PO line.', httpStatus: 400 };
      }

      await execute('UPDATE goods_receipts SET total_cost = ? WHERE id = ?', [totalReceivedCost, grnRes.insertId]);

      const afterItems = await query<{ ordered_qty: number; received_qty: number }>(
        'SELECT ordered_qty, received_qty FROM pharmacy_purchase_order_items WHERE po_id = ?',
        [poId]
      );
      const allDone = afterItems.every((i) => Number(i.received_qty) >= Number(i.ordered_qty));
      const nextStatus = allDone ? 'received' : 'partial';

      await execute(
        'UPDATE pharmacy_purchase_orders SET status = ?, invoice_ref = COALESCE(?, invoice_ref), received_at = ? WHERE id = ?',
        [nextStatus, invoice_ref || null, nowSql(), poId]
      );

      if (totalReceivedCost > 0) {
        const billNum = await nextSequence('AP');
        await execute(
          `INSERT INTO supplier_bills (bill_number, grn_id, supplier_name, invoice_ref, bill_date, due_date, total_amount, paid_amount, status, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'open', ?)`,
          [billNum, grnRes.insertId, po.supplier_name, invoice_ref || po.po_number, today, addDaysIso(today, 30), totalReceivedCost, `Pharmacy PO receiving ${po.po_number} (${grnNumber})`]
        );
        await deps.postJournalEntry({
          sourceType: 'grn_receipt',
          sourceId: poId,
          description: `Pharmacy PO ${po.po_number} (${grnNumber}) received from ${po.supplier_name}`,
          postedBy: req.user!.id,
          lines: [
            { accountCode: '1200', debit: totalReceivedCost, memo: `${po.po_number} (${location})` },
            { accountCode: '2100', credit: totalReceivedCost, memo: po.supplier_name },
          ],
        });
      }

      await writeAuditLog({
        user: req.user,
        action: 'pharmacy.po.receive',
        entityType: 'pharmacy_purchase_order',
        entityId: poId,
        after: { poNumber: po.po_number, status: nextStatus, location, totalReceivedCost },
        req,
      });

      return { ok: true as const, poId, poNumber: po.po_number, status: nextStatus, totalReceivedCost };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('pharmacy:updated', { poId });
    res.json(result);
  });

  // ---------------------------------------------------------------------------
  // 7. CONTROLLED RETURNS & REFUNDS (Segregation of Duties + Condition Guard)
  // ---------------------------------------------------------------------------
  r.get('/returns', requireAuth, requirePermission('pharmacy.return.request', 'pharmacy.return.approve', 'pharmacy.prescription.read'), async (_req, res) => {
    const returns = await query<Record<string, unknown>>(
      `SELECT prt.*,
              ps.sale_number, ps.sale_type, ps.payment_method,
              i.invoice_number, p.mrn, p.first_name, p.last_name,
              u1.full_name AS requested_by_name, u2.full_name AS approved_by_name
       FROM pharmacy_returns prt
       INNER JOIN pharmacy_sales ps ON ps.id = prt.sale_id
       LEFT JOIN invoices i ON i.id = prt.invoice_id
       LEFT JOIN patients p ON p.id = prt.patient_id
       INNER JOIN users u1 ON u1.id = prt.requested_by
       LEFT JOIN users u2 ON u2.id = prt.approved_by
       ORDER BY prt.id DESC LIMIT 60`
    );
    if (returns.length > 0) {
      const ids = returns.map((x) => Number(x.id));
      const ph = ids.map(() => '?').join(',');
      const items = await query<Record<string, unknown>>(
        `SELECT pri.*, m.code, m.medicine_name, m.generic_name
         FROM pharmacy_return_items pri
         INNER JOIN medicines m ON m.id = pri.medicine_id
         WHERE pri.return_id IN (${ph}) ORDER BY pri.id ASC`,
        ids
      );
      const map = new Map<number, Record<string, unknown>[]>();
      for (const it of items) {
        const rid = Number(it.return_id);
        if (!map.has(rid)) map.set(rid, []);
        map.get(rid)!.push(it);
      }
      for (const x of returns) {
        x.items = map.get(Number(x.id)) || [];
        x.customer_display = x.first_name ? `${x.first_name} ${x.last_name}` : x.customer_name || 'Walk-In Customer';
      }
    }
    res.json({ returns });
  });

  r.post('/returns', requireAuth, requirePermission('pharmacy.return.request', 'pharmacy.dispense'), async (req: AuthRequest, res: Response) => {
    const { sale_id, reason, items, inspection_notes } = req.body || {};
    if (!sale_id || !String(reason || '').trim() || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'sale_id, reason, and at least one return item are required.' });
    }

    const result = await withTransaction(async () => {
      const sale = await queryOne<{
        id: number;
        sale_number: string;
        invoice_id: number | null;
        patient_id: number | null;
        customer_name: string | null;
        payment_status: string;
      }>('SELECT * FROM pharmacy_sales WHERE id = ?', [Number(sale_id)]);
      if (!sale) return { ok: false as const, error: 'Pharmacy sale not found.', httpStatus: 404 };
      if (sale.payment_status !== 'paid') {
        return { ok: false as const, error: 'Only paid pharmacy sales can have a return & refund request.', httpStatus: 409 };
      }

      const saleItems = await query<{
        id: number;
        medicine_id: number;
        generic_name: string;
        quantity: number;
        dispensed_qty: number;
        returned_qty: number;
        unit_price: number;
        batch_number: string | null;
        expiry_date: string | null;
      }>('SELECT * FROM pharmacy_sale_items WHERE sale_id = ?', [sale.id]);
      const saleItemMap = new Map(saleItems.map((si) => [si.id, si]));

      let totalRefund = 0;
      const lines: Array<{
        saleItemId: number;
        medicineId: number;
        qty: number;
        unitPrice: number;
        refundAmount: number;
        condition: string;
        batch: string | null;
        expiry: string | null;
      }> = [];

      for (const it of items) {
        const siId = Number(it?.sale_item_id || 0);
        const qty = Math.floor(Number(it?.quantity || 0));
        const cond = ['good', 'damaged', 'expired', 'contaminated'].includes(String(it?.condition_status))
          ? String(it.condition_status)
          : 'good';
        const si = saleItemMap.get(siId);
        if (!si || qty <= 0) {
          return { ok: false as const, error: 'Invalid sale_item_id or quantity in return request.', httpStatus: 400 };
        }
        const returnable = Math.max(0, Number(si.dispensed_qty) - Number(si.returned_qty || 0));
        if (qty > returnable) {
          return {
            ok: false as const,
            error: `Return quantity (${qty}) exceeds dispensed returnable units (${returnable}) for ${si.generic_name}.`,
            httpStatus: 409,
          };
        }
        const refAmt = Number((qty * Number(si.unit_price || 0)).toFixed(2));
        totalRefund = Number((totalRefund + refAmt).toFixed(2));
        lines.push({
          saleItemId: si.id,
          medicineId: si.medicine_id,
          qty,
          unitPrice: Number(si.unit_price || 0),
          refundAmount: refAmt,
          condition: cond,
          batch: si.batch_number,
          expiry: si.expiry_date,
        });
      }

      const retNumber = await nextSequence('RET');
      const retRes = await execute(
        `INSERT INTO pharmacy_returns (
          return_number, sale_id, invoice_id, patient_id, customer_name, reason, status,
          total_refund_amount, restock_approved, inspection_notes, requested_by
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending_approval', ?, 0, ?, ?)`,
        [
          retNumber,
          sale.id,
          sale.invoice_id,
          sale.patient_id,
          sale.customer_name,
          String(reason).trim(),
          totalRefund,
          inspection_notes || null,
          req.user!.id,
        ]
      );

      for (const l of lines) {
        await execute(
          `INSERT INTO pharmacy_return_items (
            return_id, sale_item_id, medicine_id, quantity, unit_price, refund_amount, condition_status, restocked_qty, batch_number, expiry_date
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          [retRes.insertId, l.saleItemId, l.medicineId, l.qty, l.unitPrice, l.refundAmount, l.condition, l.batch, l.expiry]
        );
      }

      await deps.createNotification({
        targetRole: 'ACC',
        title: `Pharmacy Return Approval Needed (${retNumber})`,
        message: `${req.user!.fullName} submitted return ${retNumber} on ${sale.sale_number} ($${totalRefund.toFixed(2)}).`,
        severity: 'warning',
        entityType: 'pharmacy_return',
        entityId: retRes.insertId,
      });

      await writeAuditLog({
        user: req.user,
        action: 'pharmacy.return.request',
        entityType: 'pharmacy_return',
        entityId: retRes.insertId,
        patientId: sale.patient_id,
        after: { returnNumber: retNumber, saleNumber: sale.sale_number, totalRefund, lineCount: lines.length },
        reason: String(reason).trim(),
        req,
      });

      return { ok: true as const, id: retRes.insertId, returnNumber: retNumber, totalRefund };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('pharmacy:updated', { returnId: result.id });
    res.status(201).json(result);
  });

  r.post('/returns/:id/decide', requireAuth, requirePermission('pharmacy.return.approve', 'billing.approval.decide'), async (req: AuthRequest, res: Response) => {
    const id = Number(req.params.id);
    const { decision, restock_approved = true, inspection_notes } = req.body || {};
    if (!['approved', 'rejected'].includes(String(decision))) {
      return res.status(400).json({ error: 'Decision must be approved or rejected.' });
    }
    const today = await deps.getClinicToday();

    const result = await withTransaction(async () => {
      const ret = await queryOne<{
        id: number;
        return_number: string;
        sale_id: number;
        invoice_id: number | null;
        patient_id: number | null;
        reason: string;
        status: string;
        total_refund_amount: number;
        requested_by: number;
      }>('SELECT * FROM pharmacy_returns WHERE id = ?', [id]);
      if (!ret) return { ok: false as const, error: 'Return request not found.', httpStatus: 404 };
      if (ret.status !== 'pending_approval') {
        return { ok: false as const, error: `Return request is already '${ret.status}'.`, httpStatus: 409 };
      }

      if (ret.requested_by === req.user!.id) {
        await writeAuditLog({
          user: req.user,
          action: 'security.segregation_violation_blocked',
          entityType: 'pharmacy_return',
          entityId: id,
          reason: 'Attempted self-approval of pharmacy return',
          req,
        });
        assertDifferentUser(req.user!.id, ret.requested_by, 'pharmacy return approval');
      }

      if (decision === 'rejected') {
        await execute(
          "UPDATE pharmacy_returns SET status = 'rejected', approved_by = ?, decided_at = ?, inspection_notes = COALESCE(?, inspection_notes) WHERE id = ?",
          [req.user!.id, nowSql(), inspection_notes || null, id]
        );
        await writeAuditLog({
          user: req.user,
          action: 'pharmacy.return.reject',
          entityType: 'pharmacy_return',
          entityId: id,
          patientId: ret.patient_id,
          reason: inspection_notes || null,
          req,
        });
        return { ok: true as const, status: 'rejected', restockedUnits: 0, refundAmount: 0 };
      }

      // Approved: process refund + credit note + conditional restock ONLY if condition === 'good' AND restock_approved
      const sale = await queryOne<{ id: number; sale_number: string; total_amount: number; payment_method: string | null }>(
        'SELECT id, sale_number, total_amount, payment_method FROM pharmacy_sales WHERE id = ?',
        [ret.sale_id]
      );
      const retItems = await query<{
        id: number;
        sale_item_id: number;
        medicine_id: number;
        quantity: number;
        condition_status: string;
        batch_number: string | null;
        expiry_date: string | null;
      }>('SELECT * FROM pharmacy_return_items WHERE return_id = ?', [id]);

      let cnId: number | null = null;
      const refundAmt = Number(Number(ret.total_refund_amount || 0).toFixed(2));
      if (ret.invoice_id && refundAmt > 0) {
        const inv = await queryOne<{ id: number; invoice_number: string; patient_id: number | null; paid_amount: number }>(
          'SELECT id, invoice_number, patient_id, paid_amount FROM invoices WHERE id = ?',
          [ret.invoice_id]
        );
        if (inv && Number(inv.paid_amount) > 0) {
          const actualRefund = Number(Math.min(refundAmt, Number(inv.paid_amount)).toFixed(2));
          const lastPay = await queryOne<{ id: number; payment_method: string }>(
            "SELECT id, payment_method FROM payments WHERE invoice_id = ? AND status = 'completed' ORDER BY id DESC LIMIT 1",
            [inv.id]
          );
          const refundMethod = lastPay?.payment_method || sale?.payment_method || 'cash';
          const linkedReceipt = lastPay
            ? await queryOne<{ id: number }>('SELECT id FROM receipts WHERE payment_id = ? LIMIT 1', [lastPay.id])
            : null;

          let shiftId: number | null = null;
          if (refundMethod === 'cash') {
            const openShift = await queryOne<{ id: number }>("SELECT id FROM cashier_shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1");
            if (openShift) {
              shiftId = openShift.id;
              await execute('UPDATE cashier_shifts SET expected_cash = expected_cash - ? WHERE id = ?', [actualRefund, openShift.id]);
            }
          }

          const cnNumber = await nextSequence('CN');
          await execute(
            "INSERT INTO payments (invoice_id, patient_id, shift_id, amount, payment_method, reference_number, status, created_by) VALUES (?, ?, ?, ?, ?, ?, 'refunded', ?)",
            [inv.id, inv.patient_id, shiftId, -actualRefund, refundMethod, cnNumber, req.user!.id]
          );
          const je = await deps.postJournalEntry({
            sourceType: 'refund',
            sourceId: inv.id,
            description: `Pharmacy Return Credit Note ${cnNumber} (${ret.return_number})`,
            postedBy: req.user!.id,
            lines: [
              { accountCode: '4030', debit: actualRefund, memo: `Return ${ret.return_number}` },
              { accountCode: refundMethod === 'cash' ? '1010' : '1020', credit: actualRefund, memo: cnNumber },
            ],
          });
          const cnRes = await execute(
            `INSERT INTO credit_notes (credit_note_number, original_payment_id, receipt_id, invoice_id, patient_id, amount, payment_method, shift_id, journal_entry_id, reason, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [cnNumber, lastPay?.id ?? null, linkedReceipt?.id ?? null, inv.id, inv.patient_id, actualRefund, refundMethod, shiftId, je.entryId, ret.reason, req.user!.id]
          );
          cnId = cnRes.insertId;
          const remPaid = Number((Number(inv.paid_amount) - actualRefund).toFixed(2));
          await execute("UPDATE invoices SET paid_amount = ?, status = CASE WHEN ? <= 0 THEN 'refunded' ELSE 'partial' END WHERE id = ?", [
            remPaid,
            remPaid,
            inv.id,
          ]);
        }
      }

      let totalRestockedUnits = 0;
      let totalRestockCost = 0;
      let totalNonRestockedWriteoff = 0;

      for (const ri of retItems) {
        await execute('UPDATE pharmacy_sale_items SET returned_qty = returned_qty + ? WHERE id = ?', [ri.quantity, ri.sale_item_id]);
        const sItem = await queryOne<{ purchase_cost: number }>('SELECT purchase_cost FROM pharmacy_sale_items WHERE id = ?', [ri.sale_item_id]);
        const unitCost = Number(sItem?.purchase_cost || 0);
        const lineCost = Number((ri.quantity * unitCost).toFixed(2));
        const storeItemId = await ensureStoreItemForMedicine(ri.medicine_id);

        const canRestock = ri.condition_status === 'good' && Boolean(restock_approved) && (!ri.expiry_date || ri.expiry_date >= today);
        if (canRestock) {
          const bRes = await execute(
            "INSERT INTO stock_batches (item_id, location, batch_number, expiry_date, qty_on_hand, unit_cost, status) VALUES (?, 'dispensary', ?, ?, ?, ?, 'active')",
            [storeItemId, ri.batch_number ? `${ri.batch_number}-RET` : `${ret.return_number}`, ri.expiry_date || addDaysIso(today, 180), ri.quantity, unitCost]
          );
          await execute(
            "INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, created_by) VALUES (?, ?, 'dispensary', 'return_restock', ?, ?, ?, 'pharmacy_return', ?, ?)",
            [storeItemId, bRes.insertId, ri.quantity, unitCost, lineCost, id, req.user!.id]
          );
          await execute('UPDATE pharmacy_return_items SET restocked_qty = ? WHERE id = ?', [ri.quantity, ri.id]);
          await deps.syncMedicineFromBatches(ri.medicine_id);
          totalRestockedUnits += Number(ri.quantity);
          totalRestockCost = Number((totalRestockCost + lineCost).toFixed(2));
        } else {
          // NEVER restock damaged / expired / contaminated stock!
          await execute(
            "INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, created_by) VALUES (?, NULL, 'dispensary', 'return_quarantine_writeoff', 0, ?, ?, 'pharmacy_return', ?, ?)",
            [storeItemId, unitCost, lineCost, id, req.user!.id]
          );
          totalNonRestockedWriteoff = Number((totalNonRestockedWriteoff + lineCost).toFixed(2));
        }
      }

      if (totalRestockCost > 0) {
        await deps.postJournalEntry({
          sourceType: 'return_restock',
          sourceId: id,
          description: `Pharmacy Return Restock ${ret.return_number}`,
          postedBy: req.user!.id,
          lines: [
            { accountCode: '1200', debit: totalRestockCost, memo: `Good condition restock ${ret.return_number}` },
            { accountCode: '5010', credit: totalRestockCost, memo: 'COGS reversal on returned good stock' },
          ],
        });
      }

      // Update pharmacy_sales status if all items returned
      const sItemsAfter = await query<{ quantity: number; returned_qty: number }>('SELECT quantity, returned_qty FROM pharmacy_sale_items WHERE sale_id = ?', [
        ret.sale_id,
      ]);
      const fullReturn = sItemsAfter.every((i) => Number(i.returned_qty) >= Number(i.quantity));
      if (fullReturn) {
        await execute("UPDATE pharmacy_sales SET payment_status = 'refunded' WHERE id = ?", [ret.sale_id]);
      }

      await execute(
        "UPDATE pharmacy_returns SET status = 'approved', restock_approved = ?, credit_note_id = ?, approved_by = ?, processed_by = ?, decided_at = ?, refunded_at = ?, inspection_notes = COALESCE(?, inspection_notes) WHERE id = ?",
        [restock_approved ? 1 : 0, cnId, req.user!.id, req.user!.id, nowSql(), nowSql(), inspection_notes || null, id]
      );

      await writeAuditLog({
        user: req.user,
        action: 'pharmacy.return.approve',
        entityType: 'pharmacy_return',
        entityId: id,
        patientId: ret.patient_id,
        after: {
          returnNumber: ret.return_number,
          refundAmount: refundAmt,
          restockedUnits: totalRestockedUnits,
          nonRestockedWriteoffCost: totalNonRestockedWriteoff,
        },
        reason: inspection_notes || ret.reason,
        req,
      });

      return { ok: true as const, status: 'approved', restockedUnits: totalRestockedUnits, refundAmount: refundAmt };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('pharmacy:updated', { returnId: id });
    res.json(result);
  });

  // ---------------------------------------------------------------------------
  // 8. PHARMACY REPORTS, STOCK MOVEMENTS, SETTINGS & SCOPED AUDIT LOGS
  // ---------------------------------------------------------------------------
  r.get('/reports', requireAuth, requirePermission('pharmacy.report.view', 'finance.report.view', 'pharmacy.prescription.read'), async (req, res) => {
    const reportType = String(req.query.type || 'daily').toLowerCase();
    const today = await deps.getClinicToday();
    const range = resolveDateRange(
      ['daily', 'weekly', 'monthly', 'annual'].includes(reportType)
        ? reportType === 'daily'
          ? 'today'
          : reportType === 'weekly'
            ? 'this_week'
            : reportType === 'monthly'
              ? 'this_month'
              : 'annual'
        : 'custom',
      req.query.from ? String(req.query.from) : undefined,
      req.query.to ? String(req.query.to) : undefined,
      today
    );
    const from = req.query.from ? String(req.query.from).slice(0, 10) : range.from;
    const to = req.query.to ? String(req.query.to).slice(0, 10) : range.to;

    const [
      salesRows,
      medPerformance,
      rxRows,
      walkInRows,
      movements,
      lowStock,
      expiring,
      returns,
      totalsRow,
    ] = await Promise.all([
      query<Record<string, unknown>>(
        `SELECT ps.sale_number, ps.sale_type, ps.payment_status, ps.dispense_status, ps.payment_method, ps.receipt_number,
                ps.subtotal, ps.discount_amount, ps.tax_amount, ps.total_amount, ps.paid_at, ps.created_at,
                p.mrn, p.first_name, p.last_name, ps.customer_name,
                u.full_name AS doctor_name
         FROM pharmacy_sales ps
         LEFT JOIN patients p ON p.id = ps.patient_id
         LEFT JOIN prescriptions pr ON pr.id = ps.prescription_id
         LEFT JOIN users u ON u.id = pr.doctor_id
         WHERE ps.payment_status IN ('paid','refunded')
           AND substr(COALESCE(ps.paid_at, ps.created_at), 1, 10) BETWEEN ? AND ?
         ORDER BY ps.id DESC`,
        [from, to]
      ),
      query<Record<string, unknown>>(
        `SELECT psi.code, psi.medicine_name, psi.generic_name, m.category,
                COALESCE(SUM(psi.quantity - psi.returned_qty), 0) AS net_units_sold,
                COALESCE(SUM(psi.line_total), 0) AS gross_revenue,
                COALESCE(SUM(psi.purchase_cost * (psi.quantity - psi.returned_qty)), 0) AS total_cogs,
                COALESCE(SUM(psi.line_total) - SUM(psi.purchase_cost * (psi.quantity - psi.returned_qty)), 0) AS gross_profit
         FROM pharmacy_sale_items psi
         INNER JOIN pharmacy_sales ps ON ps.id = psi.sale_id
         INNER JOIN medicines m ON m.id = psi.medicine_id
         WHERE ps.payment_status IN ('paid','refunded')
           AND substr(COALESCE(ps.paid_at, ps.created_at), 1, 10) BETWEEN ? AND ?
         GROUP BY psi.code, psi.medicine_name, psi.generic_name, m.category
         ORDER BY gross_revenue DESC`,
        [from, to]
      ),
      query<Record<string, unknown>>(
        `SELECT pr.id, pr.prescription_number, pr.status, pr.created_at,
                p.mrn, p.first_name, p.last_name,
                u.full_name AS doctor_name,
                (SELECT COALESCE(SUM(pi.quantity), 0) FROM prescription_items pi WHERE pi.prescription_id = pr.id) AS prescribed_units,
                (SELECT COALESCE(SUM(pi.dispensed_qty), 0) FROM prescription_items pi WHERE pi.prescription_id = pr.id) AS dispensed_units
         FROM prescriptions pr
         INNER JOIN patients p ON p.id = pr.patient_id
         INNER JOIN users u ON u.id = pr.doctor_id
         WHERE substr(pr.created_at, 1, 10) BETWEEN ? AND ?
         ORDER BY pr.id DESC`,
        [from, to]
      ),
      query<Record<string, unknown>>(
        `SELECT ps.sale_number, ps.customer_name, ps.customer_phone, ps.payment_status, ps.dispense_status,
                ps.payment_method, ps.receipt_number, ps.total_amount, ps.created_at
         FROM pharmacy_sales ps
         WHERE ps.sale_type = 'walk_in'
           AND substr(ps.created_at, 1, 10) BETWEEN ? AND ?
         ORDER BY ps.id DESC`,
        [from, to]
      ),
      query<Record<string, unknown>>(
        `SELECT sm.*, si.code AS item_code, si.name AS item_name, sb.batch_number, sb.expiry_date, u.full_name AS created_by_name
         FROM stock_movements sm
         INNER JOIN store_items si ON si.id = sm.item_id
         LEFT JOIN stock_batches sb ON sb.id = sm.batch_id
         LEFT JOIN users u ON u.id = sm.created_by
         WHERE si.category = 'medicine' AND substr(sm.created_at, 1, 10) BETWEEN ? AND ?
         ORDER BY sm.id DESC LIMIT 200`,
        [from, to]
      ),
      query<Record<string, unknown>>(
        `SELECT code, medicine_name, generic_name, category, stock_qty, reorder_level, unit_price, purchase_price
         FROM medicines WHERE active = 1 AND stock_qty <= reorder_level ORDER BY stock_qty ASC`
      ),
      query<Record<string, unknown>>(
        `SELECT sb.id, sb.batch_number, sb.location, sb.expiry_date, sb.qty_on_hand, sb.unit_cost,
                si.code AS item_code, si.name AS item_name
         FROM stock_batches sb
         INNER JOIN store_items si ON si.id = sb.item_id
         WHERE si.category = 'medicine' AND sb.qty_on_hand > 0 AND sb.status = 'active' AND sb.expiry_date IS NOT NULL AND sb.expiry_date <= ?
         ORDER BY sb.expiry_date ASC`,
        [addDaysIso(today, 90)]
      ),
      query<Record<string, unknown>>(
        `SELECT prt.*, ps.sale_number, u1.full_name AS requested_by_name, u2.full_name AS approved_by_name
         FROM pharmacy_returns prt
         INNER JOIN pharmacy_sales ps ON ps.id = prt.sale_id
         INNER JOIN users u1 ON u1.id = prt.requested_by
         LEFT JOIN users u2 ON u2.id = prt.approved_by
         WHERE substr(prt.requested_at, 1, 10) BETWEEN ? AND ?
         ORDER BY prt.id DESC`,
        [from, to]
      ),
      queryOne<{ tx_count: number; gross_sales: number; discounts: number; taxes: number }>(
        `SELECT COUNT(*) AS tx_count,
                COALESCE(SUM(total_amount), 0) AS gross_sales,
                COALESCE(SUM(discount_amount), 0) AS discounts,
                COALESCE(SUM(tax_amount), 0) AS taxes
         FROM pharmacy_sales
         WHERE payment_status IN ('paid','refunded')
           AND substr(COALESCE(paid_at, created_at), 1, 10) BETWEEN ? AND ?`,
        [from, to]
      ),
    ]);

    const totalCogs = medPerformance.reduce((s, r) => s + Number(r.total_cogs || 0), 0);
    const totalRefunds = returns
      .filter((rt) => rt.status === 'approved')
      .reduce((s, rt) => s + Number(rt.total_refund_amount || 0), 0);
    const grossSales = Number(Number(totalsRow?.gross_sales || 0).toFixed(2));
    const netRevenue = Number((grossSales - totalRefunds).toFixed(2));

    res.json({
      reportType,
      range: { from, to },
      summary: {
        transactionCount: Number(totalsRow?.tx_count || 0),
        grossSales,
        discounts: Number(Number(totalsRow?.discounts || 0).toFixed(2)),
        taxes: Number(Number(totalsRow?.taxes || 0).toFixed(2)),
        refunds: Number(totalRefunds.toFixed(2)),
        netRevenue,
        totalCogs: Number(totalCogs.toFixed(2)),
        grossProfit: Number((netRevenue - totalCogs).toFixed(2)),
      },
      sales: salesRows.map((s) => ({
        ...s,
        customer_display: s.first_name ? `${s.first_name} ${s.last_name}` : s.customer_name || 'Walk-In Customer',
      })),
      medicinePerformance: medPerformance,
      prescriptions: rxRows,
      walkInSales: walkInRows,
      stockMovements: movements,
      lowStock,
      expiringBatches: expiring,
      returns,
    });
  });

  r.get('/stock-movements', requireAuth, requirePermission('pharmacy.prescription.read', 'pharmacy.medicine.manage', 'store.item.read'), async (_req, res) => {
    const movements = await query(
      `SELECT sm.*, si.code AS item_code, si.name AS item_name, sb.batch_number, sb.expiry_date, u.full_name AS created_by_name
       FROM stock_movements sm
       INNER JOIN store_items si ON si.id = sm.item_id
       LEFT JOIN stock_batches sb ON sb.id = sm.batch_id
       LEFT JOIN users u ON u.id = sm.created_by
       WHERE si.category = 'medicine'
       ORDER BY sm.id DESC LIMIT 120`
    );
    res.json({ movements });
  });

  r.get('/settings', requireAuth, requirePermission('pharmacy.prescription.read', 'pharmacy.settings.manage', 'admin.role.manage'), async (_req, res) => {
    res.json({ settings: await getPharmacySettings() });
  });

  r.put('/settings', requireAuth, requirePermission('pharmacy.settings.manage', 'admin.role.manage'), async (req: AuthRequest, res: Response) => {
    const current = await getPharmacySettings();
    const b = req.body || {};
    const next = {
      taxRatePercent: Math.max(0, Math.min(50, Number(b.taxRatePercent ?? current.taxRatePercent))),
      maxDiscountPercent: Math.max(0, Math.min(100, Number(b.maxDiscountPercent ?? current.maxDiscountPercent))),
      allowWalkInOtcSales: b.allowWalkInOtcSales !== undefined ? Boolean(b.allowWalkInOtcSales) : current.allowWalkInOtcSales,
      requirePrescriptionForRxOnly:
        b.requirePrescriptionForRxOnly !== undefined ? Boolean(b.requirePrescriptionForRxOnly) : current.requirePrescriptionForRxOnly,
      allowPartialDispensing: b.allowPartialDispensing !== undefined ? Boolean(b.allowPartialDispensing) : current.allowPartialDispensing,
      allowManualPriceOverride: b.allowManualPriceOverride !== undefined ? Boolean(b.allowManualPriceOverride) : current.allowManualPriceOverride,
      allowReturnRestockOnlyIfGood:
        b.allowReturnRestockOnlyIfGood !== undefined ? Boolean(b.allowReturnRestockOnlyIfGood) : current.allowReturnRestockOnlyIfGood,
      expiryAlertDays: Math.max(7, Math.min(365, Math.floor(Number(b.expiryAlertDays ?? current.expiryAlertDays)))),
      prescriptionValidityDays: Math.max(1, Math.min(365, Math.floor(Number(b.prescriptionValidityDays ?? current.prescriptionValidityDays)))),
      defaultPaperSize: b.defaultPaperSize === 'A5' ? 'A5' : 'A4',
      autoSendWalkInToCashier: b.autoSendWalkInToCashier !== undefined ? Boolean(b.autoSendWalkInToCashier) : current.autoSendWalkInToCashier,
      clinicTagline: String(b.clinicTagline ?? current.clinicTagline).trim(),
    };

    const exists = await queryOne("SELECT setting_key FROM system_settings WHERE setting_key = 'pharmacy_config_json'");
    if (exists) {
      await execute("UPDATE system_settings SET setting_value = ?, updated_at = ? WHERE setting_key = 'pharmacy_config_json'", [
        JSON.stringify(next),
        nowSql(),
      ]);
    } else {
      await execute("INSERT INTO system_settings (setting_key, setting_value) VALUES ('pharmacy_config_json', ?)", [JSON.stringify(next)]);
    }

    await writeAuditLog({
      user: req.user,
      action: 'pharmacy.settings.update',
      entityType: 'system_settings',
      entityId: 'pharmacy_config_json',
      before: current,
      after: next,
      req,
    });
    res.json({ settings: next });
  });

  r.get('/audit-logs', requireAuth, requirePermission('pharmacy.prescription.read', 'pharmacy.settings.manage', 'audit.read'), async (_req, res) => {
    const logs = await query(
      `SELECT id, occurred_at, user_name, role_at_time, action, entity_type, entity_id, patient_id, reason, after_json
       FROM audit_logs
       WHERE action LIKE 'pharmacy.%' OR action LIKE 'prescription.%' OR entity_type IN ('pharmacy_sale','pharmacy_return','pharmacy_purchase_order','prescription','medicine')
       ORDER BY id DESC LIMIT 120`
    );
    res.json({ logs });
  });

  return r;
}
