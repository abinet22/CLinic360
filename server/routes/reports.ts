import { type Response } from 'express';
import { query, queryOne } from '../db.ts';
import { type AuthRequest, hasPermission, isDoctorOnly, requireAuth } from '../auth.ts';
import { createAsyncRouter } from './shared.ts';

const router = createAsyncRouter();

// ---------------------------------------------------------------------------
// FILTERABLE REPORTS LIBRARY
// ---------------------------------------------------------------------------
router.get('/reports/:type', requireAuth, async (req: AuthRequest, res: Response) => {
  const type = req.params.type;
  const fromRaw = req.query.from ? String(req.query.from).slice(0, 10) : '2020-01-01';
  const toRaw = req.query.to ? String(req.query.to).slice(0, 10) : '2099-12-31';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromRaw) || !/^\d{4}-\d{2}-\d{2}$/.test(toRaw)) {
    return res.status(400).json({ error: 'Invalid date range format (expected YYYY-MM-DD).' });
  }
  const fromDate = fromRaw;
  const toDate = toRaw;

  const allowedByType: Record<string, string[]> = {
    'daily-cash': ['finance.report.view', 'billing.report.own', 'audit.read'],
    'ar-ageing': ['finance.report.view', 'audit.read', 'accounting.ledger.manage'],
    'opd-diagnoses': ['finance.report.view', 'audit.read', 'visit.read'],
    'my-clinical-reports': ['visit.read', 'finance.report.view', 'audit.read'],
    'inpatient-summary': ['ipd.admission.read', 'visit.read', 'finance.report.view', 'audit.read'],
    'lab-turnaround': ['finance.report.view', 'audit.read', 'lab.order.read'],
    'stock-valuation': ['finance.report.view', 'audit.read', 'store.item.read'],
    'payroll-summary': ['finance.report.view', 'accounting.ledger.manage', 'finance.payroll.generate', 'audit.read'],
    'payroll-payments': ['finance.report.view', 'accounting.ledger.manage', 'finance.payroll.generate', 'hr.payroll.pay', 'audit.read'],
    'expense-report': ['finance.report.view', 'accounting.ledger.manage', 'accounting.expense.create', 'audit.read'],
    'grv-report': ['finance.report.view', 'accounting.ledger.manage', 'finance.grv.manage', 'audit.read'],
    'payments-report': ['finance.report.view', 'accounting.ledger.manage', 'finance.payment.manage', 'audit.read'],
    'receipts-report': ['finance.report.view', 'accounting.ledger.manage', 'finance.receipt.manage', 'audit.read'],
    'cash-report': ['finance.report.view', 'accounting.ledger.manage', 'finance.bank.manage', 'audit.read'],
    'bank-report': ['finance.report.view', 'accounting.ledger.manage', 'finance.bank.manage', 'audit.read'],
    'trial-balance': ['finance.report.view', 'accounting.ledger.manage', 'audit.read'],
    'balance-sheet': ['finance.report.view', 'accounting.ledger.manage', 'audit.read'],
  };
  const needed = allowedByType[type];
  if (!needed) return res.status(400).json({ error: 'Unknown report type.' });
  if (!needed.some((p) => hasPermission(req.user!, p))) {
    return res.status(403).json({ error: `Forbidden: requires one of [${needed.join(', ')}]` });
  }

  if (type === 'daily-cash') {
    const canSeeAllCashiers = hasPermission(req.user!, 'finance.report.view') || hasPermission(req.user!, 'audit.read');
    const rows = await query(
      `SELECT substr(pay.created_at, 1, 10) AS payment_date, u.full_name AS cashier_name,
              pay.payment_method, COUNT(*) AS tx_count,
              ROUND(SUM(CASE WHEN pay.status = 'refunded' THEN -pay.amount ELSE pay.amount END), 2) AS total_amount
       FROM payments pay
       LEFT JOIN users u ON u.id = pay.created_by
       WHERE pay.status IN ('completed', 'refunded') AND substr(pay.created_at, 1, 10) BETWEEN ? AND ?${canSeeAllCashiers ? '' : ' AND pay.created_by = ?'}
       GROUP BY substr(pay.created_at, 1, 10), u.full_name, pay.payment_method
       ORDER BY payment_date DESC, cashier_name ASC`,
      canSeeAllCashiers ? [fromDate, toDate] : [fromDate, toDate, req.user!.id]
    );
    return res.json({ reportType: type, fromDate, toDate, ownOnly: !canSeeAllCashiers, rows });
  }

  if (type === 'opd-diagnoses') {
    const doctorScoped = isDoctorOnly(req.user!);
    const rows = await query(
      `SELECT COALESCE(v.diagnosis_code, 'UNSPEC') AS diagnosis_code,
              COALESCE(v.diagnosis_text, v.chief_complaint, 'Pending Assessment') AS diagnosis_text,
              COUNT(*) AS visit_count,
              SUM(CASE WHEN v.triage_priority = 'emergency' THEN 1 ELSE 0 END) AS emergency_count
       FROM visits v
       WHERE substr(v.created_at, 1, 10) BETWEEN ? AND ?${doctorScoped ? ' AND v.doctor_id = ?' : ''}
       GROUP BY COALESCE(v.diagnosis_code, 'UNSPEC'), COALESCE(v.diagnosis_text, v.chief_complaint, 'Pending Assessment')
       ORDER BY visit_count DESC LIMIT 40`,
      doctorScoped ? [fromDate, toDate, req.user!.id] : [fromDate, toDate]
    );
    return res.json({ reportType: type, fromDate, toDate, isDoctorScoped: doctorScoped, rows });
  }

  if (type === 'my-clinical-reports') {
    const doctorScoped = isDoctorOnly(req.user!);
    const [rows, inpatientRows, rxBreakdown, summaryRow] = await Promise.all([
      query(
        `SELECT v.id, v.visit_number, substr(v.created_at, 1, 10) AS visit_date,
                p.mrn, p.first_name || ' ' || p.last_name AS patient_name,
                COALESCE(v.diagnosis_code, '-') AS diagnosis_code,
                COALESCE(v.diagnosis_text, v.chief_complaint, 'Pending Assessment') AS diagnosis_text,
                v.treatment_plan, v.note_status, v.status, v.workflow_stage, v.triage_priority,
                COALESCE(u.full_name, 'Unassigned') AS doctor_name,
                (SELECT COUNT(*) FROM lab_orders lo WHERE lo.visit_id = v.id) AS lab_count,
                (SELECT COUNT(*) FROM imaging_orders io WHERE io.visit_id = v.id) AS imaging_count,
                (SELECT COUNT(*) FROM prescriptions pr WHERE pr.visit_id = v.id) AS rx_count
         FROM visits v
         INNER JOIN patients p ON p.id = v.patient_id
         LEFT JOIN users u ON u.id = v.doctor_id
         WHERE substr(v.created_at, 1, 10) BETWEEN ? AND ?${doctorScoped ? ' AND v.doctor_id = ?' : ''}
         ORDER BY v.id DESC LIMIT 100`,
        doctorScoped ? [fromDate, toDate, req.user!.id] : [fromDate, toDate]
      ),
      query(
        `SELECT a.id, a.admission_number, substr(a.admitted_at, 1, 10) AS admitted_date,
                p.mrn, p.first_name || ' ' || p.last_name AS patient_name,
                w.name AS ward_name, b.room_number, b.bed_number, a.acuity_level, a.status,
                a.admission_diagnosis,
                COALESCE(u_att.full_name, u_adm.full_name) AS doctor_name,
                (SELECT COUNT(*) FROM ward_rounds wr WHERE wr.admission_id = a.id) AS round_count,
                (SELECT COUNT(*) FROM prescriptions pr WHERE pr.admission_id = a.id) AS rx_count
         FROM admissions a
         INNER JOIN patients p ON p.id = a.patient_id
         INNER JOIN wards w ON w.id = a.ward_id
         LEFT JOIN beds b ON b.id = a.bed_id
         INNER JOIN users u_adm ON u_adm.id = a.admitting_doctor_id
         LEFT JOIN users u_att ON u_att.id = a.attending_doctor_id
         WHERE substr(a.admitted_at, 1, 10) BETWEEN ? AND ?${doctorScoped ? ' AND (a.admitting_doctor_id = ? OR a.attending_doctor_id = ?)' : ''}
         ORDER BY a.id DESC LIMIT 80`,
        doctorScoped ? [fromDate, toDate, req.user!.id, req.user!.id] : [fromDate, toDate]
      ),
      query(
        `SELECT COALESCE(pr.prescription_type, 'OUTPATIENT') AS prescription_type, pr.status, COUNT(*) AS count
         FROM prescriptions pr
         WHERE substr(pr.created_at, 1, 10) BETWEEN ? AND ?${doctorScoped ? ' AND pr.doctor_id = ?' : ''}
         GROUP BY COALESCE(pr.prescription_type, 'OUTPATIENT'), pr.status`,
        doctorScoped ? [fromDate, toDate, req.user!.id] : [fromDate, toDate]
      ),
      queryOne<Record<string, number>>(
        `SELECT
          (SELECT COUNT(*) FROM visits v WHERE substr(v.created_at, 1, 10) BETWEEN ? AND ?${doctorScoped ? ' AND v.doctor_id = ?' : ''}) AS total_opd_visits,
          (SELECT COUNT(*) FROM visits v WHERE v.note_status = 'signed' AND substr(v.created_at, 1, 10) BETWEEN ? AND ?${doctorScoped ? ' AND v.doctor_id = ?' : ''}) AS signed_opd_notes,
          (SELECT COUNT(*) FROM admissions a WHERE substr(a.admitted_at, 1, 10) BETWEEN ? AND ?${doctorScoped ? ' AND (a.admitting_doctor_id = ? OR a.attending_doctor_id = ?)' : ''}) AS total_admissions,
          (SELECT COUNT(*) FROM ward_rounds wr WHERE substr(wr.created_at, 1, 10) BETWEEN ? AND ?${doctorScoped ? ' AND wr.doctor_id = ?' : ''}) AS total_ward_rounds,
          (SELECT COUNT(*) FROM prescriptions pr WHERE substr(pr.created_at, 1, 10) BETWEEN ? AND ?${doctorScoped ? ' AND pr.doctor_id = ?' : ''}) AS total_prescriptions`,
        doctorScoped
          ? [
              fromDate, toDate, req.user!.id,
              fromDate, toDate, req.user!.id,
              fromDate, toDate, req.user!.id, req.user!.id,
              fromDate, toDate, req.user!.id,
              fromDate, toDate, req.user!.id,
            ]
          : [fromDate, toDate, fromDate, toDate, fromDate, toDate, fromDate, toDate, fromDate, toDate]
      ),
    ]);
    return res.json({ reportType: type, fromDate, toDate, isDoctorScoped: doctorScoped, summary: summaryRow || {}, rxBreakdown, inpatientRows, rows });
  }

  if (type === 'inpatient-summary') {
    const doctorScoped = isDoctorOnly(req.user!);
    const rows = await query(
      `SELECT a.id, a.admission_number, substr(a.admitted_at, 1, 10) AS admitted_date, substr(a.discharged_at, 1, 10) AS discharged_date,
              p.mrn, p.first_name || ' ' || p.last_name AS patient_name,
              w.name AS ward_name, b.room_number, b.bed_number, a.acuity_level, a.status,
              a.admission_diagnosis, a.discharge_condition,
              COALESCE(u_att.full_name, u_adm.full_name) AS attending_doctor_name,
              (SELECT COUNT(*) FROM ward_rounds wr WHERE wr.admission_id = a.id) AS ward_rounds,
              (SELECT COUNT(*) FROM prescriptions pr WHERE pr.admission_id = a.id) AS prescriptions_count,
              (SELECT COUNT(*) FROM lab_orders lo WHERE lo.admission_id = a.id) AS lab_orders_count,
              (SELECT COUNT(*) FROM imaging_orders io WHERE io.admission_id = a.id) AS imaging_orders_count
       FROM admissions a
       INNER JOIN patients p ON p.id = a.patient_id
       INNER JOIN wards w ON w.id = a.ward_id
       LEFT JOIN beds b ON b.id = a.bed_id
       INNER JOIN users u_adm ON u_adm.id = a.admitting_doctor_id
       LEFT JOIN users u_att ON u_att.id = a.attending_doctor_id
       WHERE substr(a.admitted_at, 1, 10) BETWEEN ? AND ?${doctorScoped ? ' AND (a.admitting_doctor_id = ? OR a.attending_doctor_id = ?)' : ''}
       ORDER BY a.id DESC LIMIT 100`,
      doctorScoped ? [fromDate, toDate, req.user!.id, req.user!.id] : [fromDate, toDate]
    );
    return res.json({ reportType: type, fromDate, toDate, isDoctorScoped: doctorScoped, rows });
  }

  if (type === 'lab-turnaround') {
    const doctorScoped = isDoctorOnly(req.user!);
    const rows = await query(
      `SELECT lo.id, lt.code AS test_code, lt.name AS test_name, p.mrn, p.first_name, p.last_name,
              lo.status, lo.abnormal_flag, lo.created_at, lo.verified_at
       FROM lab_orders lo
       INNER JOIN lab_tests lt ON lt.id = lo.test_id
       INNER JOIN patients p ON p.id = lo.patient_id
       ${doctorScoped ? 'INNER JOIN visits v ON v.id = lo.visit_id' : ''}
       WHERE substr(lo.created_at, 1, 10) BETWEEN ? AND ?${doctorScoped ? " AND (v.doctor_id = ? OR EXISTS (SELECT 1 FROM doctor_assignments da WHERE da.visit_id = v.id AND da.doctor_id = ? AND da.status = 'active'))" : ''}
       ORDER BY lo.id DESC LIMIT 60`,
      doctorScoped ? [fromDate, toDate, req.user!.id, req.user!.id] : [fromDate, toDate]
    );
    return res.json({ reportType: type, fromDate, toDate, isDoctorScoped: doctorScoped, rows });
  }

  if (type === 'stock-valuation') {
    const rows = await query(
      `SELECT si.code AS item_code, si.name AS item_name, si.category,
              COALESCE(im.generic_name, si.name) AS generic_name,
              COALESCE(ib.brand_name, si.name) AS brand_name,
              sb.location, sb.batch_number, sb.expiry_date, sb.qty_on_hand, sb.unit_cost,
              CASE WHEN COALESCE(sb.unit_selling_price, 0) > 0 THEN sb.unit_selling_price ELSE COALESCE(ib.default_selling_price, si.selling_price, 0) END AS unit_selling_price,
              ROUND(sb.qty_on_hand * sb.unit_cost, 2) AS stock_value,
              ROUND(sb.qty_on_hand * (CASE WHEN COALESCE(sb.unit_selling_price, 0) > 0 THEN sb.unit_selling_price ELSE COALESCE(ib.default_selling_price, si.selling_price, 0) END), 2) AS retail_value,
              sb.status
       FROM stock_batches sb
       INNER JOIN store_items si ON si.id = sb.item_id
       LEFT JOIN inventory_brand_skus ib ON ib.id = sb.brand_sku_id
       LEFT JOIN inventory_item_masters im ON im.id = ib.master_id
       WHERE sb.qty_on_hand > 0 OR sb.status = 'blocked_expired'
       ORDER BY CASE WHEN sb.expiry_date IS NULL THEN 1 ELSE 0 END, sb.expiry_date ASC`
    );
    return res.json({ reportType: type, fromDate, toDate, rows });
  }

  if (type === 'payroll-summary') {
    const rows = await query(
      `SELECT pr.run_number, pr.pay_month, pr.status,
              COUNT(pi.id) AS headcount,
              pr.total_gross, pr.total_deductions, pr.total_net,
              ROUND(COALESCE(SUM(pi.paid_amount), 0), 2) AS total_paid_to_staff
       FROM payroll_runs pr
       LEFT JOIN payroll_items pi ON pi.payroll_run_id = pr.id
       GROUP BY pr.id
       ORDER BY pr.pay_month DESC, pr.id DESC`
    );
    return res.json({ reportType: type, fromDate, toDate, rows });
  }

  if (type === 'payroll-payments') {
    const rows = await query(
      `SELECT pr.run_number, pr.pay_month, pi.staff_name, pi.role_code,
              pi.base_salary, pi.allowances, pi.overtime_pay, pi.bonus_earnings,
              pi.paye_tax, pi.pension_employee, pi.other_deductions,
              pi.net_pay, pi.paid_amount, ROUND(pi.net_pay - pi.paid_amount, 2) AS balance_due,
              pi.payment_status, pi.payment_method, pi.payment_ref
       FROM payroll_items pi
       INNER JOIN payroll_runs pr ON pr.id = pi.payroll_run_id
       ORDER BY pr.pay_month DESC, pi.staff_name ASC`
    );
    return res.json({ reportType: type, fromDate, toDate, rows });
  }

  if (type === 'expense-report') {
    const rows = await query(
      `SELECT ev.voucher_number, ev.expense_date, ev.category, coa.code AS gl_code, coa.name AS gl_account,
              ev.payee_name, ev.amount, ev.paid_amount, ev.status, ev.payment_method, ev.reference_number
       FROM expense_vouchers ev
       INNER JOIN chart_of_accounts coa ON coa.id = ev.account_id
       WHERE ev.expense_date BETWEEN ? AND ?
       ORDER BY ev.expense_date DESC, ev.id DESC`,
      [fromDate, toDate]
    );
    return res.json({ reportType: type, fromDate, toDate, rows });
  }

  if (type === 'grv-report') {
    const rows = await query(
      `SELECT gr.grn_number, COALESCE(gr.received_date, substr(gr.received_at,1,10)) AS received_date,
              gr.supplier_name, gr.invoice_ref, gr.department_name, gr.approval_status,
              gr.total_cost, sb.bill_number, sb.status AS bill_status, sb.paid_amount
       FROM goods_receipts gr
       LEFT JOIN supplier_bills sb ON sb.grn_id = gr.id
       WHERE COALESCE(gr.received_date, substr(gr.received_at,1,10)) BETWEEN ? AND ?
       ORDER BY gr.id DESC`,
      [fromDate, toDate]
    );
    return res.json({ reportType: type, fromDate, toDate, rows });
  }

  if (type === 'payments-report') {
    const rows = await query(
      `SELECT fp.payment_number, fp.payment_date, fp.payment_category, fp.payee_name,
              cba.account_name, fp.payment_method, fp.amount, fp.reference_no, fp.linked_type
       FROM finance_payments fp
       INNER JOIN finance_cash_bank_accounts cba ON cba.id = fp.cash_bank_account_id
       WHERE fp.payment_date BETWEEN ? AND ?
       ORDER BY fp.payment_date DESC, fp.id DESC`,
      [fromDate, toDate]
    );
    return res.json({ reportType: type, fromDate, toDate, rows });
  }

  if (type === 'receipts-report') {
    const rows = await query(
      `SELECT fr.receipt_number, fr.receipt_date, fr.income_category, fr.payer_name,
              cba.account_name, fr.payment_method, fr.amount, fr.reference_no
       FROM finance_receipts fr
       INNER JOIN finance_cash_bank_accounts cba ON cba.id = fr.cash_bank_account_id
       WHERE fr.receipt_date BETWEEN ? AND ?
       ORDER BY fr.receipt_date DESC, fr.id DESC`,
      [fromDate, toDate]
    );
    return res.json({ reportType: type, fromDate, toDate, rows });
  }

  if (type === 'cash-report' || type === 'bank-report') {
    const acctType = type === 'cash-report' ? 'cash' : 'bank';
    const rows = await query(
      `SELECT cba.account_name, cba.account_type, cba.account_number, cba.bank_name, cba.coa_code,
              cba.opening_balance, cba.current_balance,
              ROUND(COALESCE((SELECT SUM(fr.amount) FROM finance_receipts fr WHERE fr.cash_bank_account_id = cba.id AND fr.receipt_date BETWEEN ? AND ?), 0), 2) AS total_receipts,
              ROUND(COALESCE((SELECT SUM(fp.amount) FROM finance_payments fp WHERE fp.cash_bank_account_id = cba.id AND fp.payment_date BETWEEN ? AND ?), 0), 2) AS total_payments
       FROM finance_cash_bank_accounts cba
       WHERE cba.account_type = ?
       ORDER BY cba.id ASC`,
      [fromDate, toDate, fromDate, toDate, acctType]
    );
    return res.json({ reportType: type, fromDate, toDate, rows });
  }

  if (type === 'trial-balance' || type === 'balance-sheet') {
    const rows = await query(
      `SELECT coa.code, coa.name, coa.account_type, coa.normal_balance,
              ROUND(COALESCE(SUM(jl.debit), 0), 2) AS total_debit,
              ROUND(COALESCE(SUM(jl.credit), 0), 2) AS total_credit,
              ROUND(CASE WHEN coa.normal_balance = 'debit' THEN COALESCE(SUM(jl.debit - jl.credit), 0) ELSE COALESCE(SUM(jl.credit - jl.debit), 0) END, 2) AS net_balance
       FROM chart_of_accounts coa
       LEFT JOIN journal_lines jl ON jl.account_id = coa.id
       ${type === 'balance-sheet' ? "WHERE coa.account_type IN ('asset','liability','equity')" : ''}
       GROUP BY coa.id
       ORDER BY coa.code ASC`
    );
    return res.json({ reportType: type, fromDate, toDate, rows });
  }

  const claims = await query<Record<string, unknown>>(
    `SELECT ic.claim_number, ic.payer_name, i.invoice_number, p.mrn, p.first_name, p.last_name,
            ic.billed_amount, ic.settled_amount, ROUND(ic.billed_amount - ic.settled_amount, 2) AS balance_due,
            ic.status, ic.submitted_at
     FROM insurance_claims ic
     INNER JOIN invoices i ON i.id = ic.invoice_id
     INNER JOIN patients p ON p.id = ic.patient_id
     ORDER BY ic.id DESC`
  );
  const nowMs = Date.now();
  const rows = claims.map((c) => {
    const ageDays = Math.max(0, Math.floor((nowMs - new Date(String(c.submitted_at)).getTime()) / 86400000));
    return {
      ...c,
      age_days: ageDays,
      age_bucket: ageDays <= 30 ? '0-30 days' : ageDays <= 60 ? '31-60 days' : ageDays <= 90 ? '61-90 days' : '90+ days',
    };
  });
  return res.json({ reportType: type, fromDate, toDate, rows });
});

export default router;
