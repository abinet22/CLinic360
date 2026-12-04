import { type Response } from 'express';
import { query, queryOne } from '../db.ts';
import {
  type AuthRequest,
  formatUtcSqlDatetime,
  hasPermission,
  isDoctorOnly,
  requireAuth,
  requirePermission,
  verifyAuditChain,
} from '../auth.ts';
import { computePharmacyAnalytics } from '../pharmacyRoutes.ts';
import { createAsyncRouter, getClinicToday, pharmacyDeps } from './shared.ts';

const router = createAsyncRouter();

// ---------------------------------------------------------------------------
// DASHBOARD & CATALOGS
// ---------------------------------------------------------------------------
router.get('/dashboard', requireAuth, async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const today = await getClinicToday();
  const doctorScoped = isDoctorOnly(user);

  const patientCount = doctorScoped
    ? await queryOne<{ cnt: number }>(
        `SELECT COUNT(DISTINCT p.id) AS cnt FROM patients p
         WHERE p.status = 'active'
           AND (
             EXISTS (SELECT 1 FROM visits v WHERE v.patient_id = p.id AND v.doctor_id = ?)
             OR EXISTS (SELECT 1 FROM appointments a WHERE a.patient_id = p.id AND a.doctor_id = ? AND a.status != 'cancelled')
             OR EXISTS (SELECT 1 FROM admissions adm WHERE adm.patient_id = p.id AND adm.admitting_doctor_id = ? AND adm.status = 'admitted')
           )`,
        [user.id, user.id, user.id]
      )
    : await queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM patients WHERE status = 'active'");

  const todayAppts = doctorScoped
    ? await queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM appointments WHERE appointment_date = ? AND status != 'cancelled' AND doctor_id = ?",
        [today, user.id]
      )
    : await queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM appointments WHERE appointment_date = ? AND status != 'cancelled'",
        [today]
      );

  const activeQueue = doctorScoped
    ? await queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM queue_tickets q
         INNER JOIN visits v ON v.id = q.visit_id
         WHERE q.status IN ('waiting','called','in_service') AND v.doctor_id = ?`,
        [user.id]
      )
    : await queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM queue_tickets WHERE status IN ('waiting','called','in_service')"
      );

  const openVisits = doctorScoped
    ? await queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM visits WHERE status != 'closed' AND doctor_id = ?", [user.id])
    : await queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM visits WHERE status != 'closed'");

  const pendingLabs = doctorScoped
    ? await queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM lab_orders lo
         INNER JOIN visits v ON v.id = lo.visit_id
         WHERE lo.status IN ('ordered','collected','resulted') AND v.doctor_id = ?`,
        [user.id]
      )
    : await queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM lab_orders WHERE status IN ('ordered','collected','resulted')"
      );

  const pendingImaging = doctorScoped
    ? await queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM imaging_orders io
         INNER JOIN visits v ON v.id = io.visit_id
         WHERE io.status IN ('ordered','scheduled','performed','reported_draft') AND v.doctor_id = ?`,
        [user.id]
      )
    : await queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM imaging_orders WHERE status IN ('ordered','scheduled','performed','reported_draft')"
      );

  const pendingRx = doctorScoped
    ? await queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM prescriptions pr
         LEFT JOIN visits v ON v.id = pr.visit_id
         WHERE pr.status IN ('awaiting_stock_check','pending_payment','pending','paid_ready_to_dispense')
           AND (v.doctor_id = ? OR pr.doctor_id = ?)`,
        [user.id, user.id]
      )
    : await queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM prescriptions WHERE status IN ('awaiting_stock_check','pending_payment','pending','paid_ready_to_dispense')"
      );

  const pendingApprovals = hasPermission(user, 'billing.approval.decide') || hasPermission(user, 'billing.approval.request')
    ? await queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM approval_requests WHERE status = 'pending'")
    : { cnt: 0 };
  const occupiedBeds = await queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM beds WHERE status = 'occupied'");
  const totalBeds = await queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM beds WHERE status != 'out_of_service'");

  const canSeeFinance =
    hasPermission(user, 'finance.report.view') ||
    hasPermission(user, 'billing.payment.create') ||
    hasPermission(user, 'accounting.ledger.manage') ||
    hasPermission(user, 'finance.bank.manage') ||
    hasPermission(user, 'accounting.expense.create');
  let revenueTotal = 0;
  let unpaidBalance = 0;
  let financialSnapshot: {
    totalInvoicedRevenue: number;
    collectedInvoiceRevenue: number;
    unpaidInvoiceBalance: number;
    invoiceCount: number;
    totalExpenses: number;
    paidExpenses: number;
    pendingExpenseCount: number;
    expenseCount: number;
    cashOnHand: number;
    cashVaultBalance: number;
    cashDrawerNet: number;
    bankBalance: number;
  } | null = null;

  if (canSeeFinance) {
    const [revRow, invStats, expStats, cashBankStats, cashGlRow] = await Promise.all([
      queryOne<{ total: number }>(
        "SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE status IN ('completed','refunded')"
      ),
      queryOne<{
        total_invoiced: number;
        total_collected: number;
        unpaid_balance: number;
        invoice_count: number;
      }>(
        `SELECT
           COALESCE(SUM(CASE WHEN status NOT IN ('voided','refunded') THEN total_amount ELSE 0 END), 0) AS total_invoiced,
           COALESCE(SUM(CASE WHEN status NOT IN ('voided','refunded') THEN paid_amount ELSE 0 END), 0) AS total_collected,
           COALESCE(SUM(CASE WHEN status IN ('unpaid','partial') THEN (total_amount - paid_amount) ELSE 0 END), 0) AS unpaid_balance,
           COUNT(CASE WHEN status NOT IN ('voided','refunded') THEN 1 END) AS invoice_count
         FROM invoices`
      ),
      queryOne<{
        total_expenses: number;
        paid_expenses: number;
        pending_count: number;
        voucher_count: number;
      }>(
        `SELECT
           COALESCE(SUM(CASE WHEN status != 'rejected' THEN amount ELSE 0 END), 0) AS total_expenses,
           COALESCE(SUM(CASE WHEN status != 'rejected' THEN (CASE WHEN status = 'paid' AND paid_amount = 0 THEN amount ELSE paid_amount END) ELSE 0 END), 0) AS paid_expenses,
           COUNT(CASE WHEN status = 'pending' THEN 1 END) AS pending_count,
           COUNT(CASE WHEN status != 'rejected' THEN 1 END) AS voucher_count
         FROM expense_vouchers`
      ),
      queryOne<{
        cash_opening: number;
        cash_current: number;
        bank_current: number;
      }>(
        `SELECT
           COALESCE(SUM(CASE WHEN active = 1 AND account_type = 'cash' THEN opening_balance ELSE 0 END), 0) AS cash_opening,
           COALESCE(SUM(CASE WHEN active = 1 AND account_type = 'cash' THEN current_balance ELSE 0 END), 0) AS cash_current,
           COALESCE(SUM(CASE WHEN active = 1 AND account_type = 'bank' THEN current_balance ELSE 0 END), 0) AS bank_current
         FROM finance_cash_bank_accounts`
      ),
      queryOne<{ gl_net: number }>(
        `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS gl_net
         FROM journal_lines jl
         INNER JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE coa.code = '1010'
            OR coa.code IN (SELECT DISTINCT coa_code FROM finance_cash_bank_accounts WHERE active = 1 AND account_type = 'cash')`
      ),
    ]);

    revenueTotal = Number(revRow?.total || 0);
    unpaidBalance = Number(invStats?.unpaid_balance || 0);

    const cashVaultOpening = Number(cashBankStats?.cash_opening || 0);
    const cashVaultBalance = Number(cashBankStats?.cash_current || 0);
    const cashGlNet = Number(cashGlRow?.gl_net || 0);
    const cashOnHand = Number((cashVaultOpening + cashGlNet).toFixed(2));
    const cashDrawerNet = Number((cashOnHand - cashVaultBalance).toFixed(2));

    financialSnapshot = {
      totalInvoicedRevenue: Number(Number(invStats?.total_invoiced || 0).toFixed(2)),
      collectedInvoiceRevenue: Number(Number(invStats?.total_collected || 0).toFixed(2)),
      unpaidInvoiceBalance: Number(unpaidBalance.toFixed(2)),
      invoiceCount: Number(invStats?.invoice_count || 0),
      totalExpenses: Number(Number(expStats?.total_expenses || 0).toFixed(2)),
      paidExpenses: Number(Number(expStats?.paid_expenses || 0).toFixed(2)),
      pendingExpenseCount: Number(expStats?.pending_count || 0),
      expenseCount: Number(expStats?.voucher_count || 0),
      cashOnHand,
      cashVaultBalance: Number(cashVaultBalance.toFixed(2)),
      cashDrawerNet,
      bankBalance: Number(Number(cashBankStats?.bank_current || 0).toFixed(2)),
    };
  }

  const recentQueue = hasPermission(user, 'queue.manage') || hasPermission(user, 'visit.read') || hasPermission(user, 'patient.read')
    ? doctorScoped
      ? await query(
          `SELECT q.id, q.ticket_number, q.department, q.priority, q.status, q.created_at,
                  p.mrn, p.first_name, p.last_name
           FROM queue_tickets q
           INNER JOIN patients p ON p.id = q.patient_id
           INNER JOIN visits v ON v.id = q.visit_id
           WHERE q.status IN ('waiting','called','in_service') AND v.doctor_id = ?
           ORDER BY CASE q.priority WHEN 'emergency' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END, q.id ASC
           LIMIT 8`,
          [user.id]
        )
      : await query(
          `SELECT q.id, q.ticket_number, q.department, q.priority, q.status, q.created_at,
                  p.mrn, p.first_name, p.last_name
           FROM queue_tickets q
           INNER JOIN patients p ON p.id = q.patient_id
           WHERE q.status IN ('waiting','called','in_service')
           ORDER BY CASE q.priority WHEN 'emergency' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END, q.id ASC
           LIMIT 8`
        )
    : [];

  const upcomingAppointments = hasPermission(user, 'appointment.read')
    ? await query(
        `SELECT a.id, a.appointment_date, a.start_time, a.end_time, a.visit_type, a.status, a.reason,
                p.mrn, p.first_name, p.last_name, u.full_name AS doctor_name
         FROM appointments a
         INNER JOIN patients p ON p.id = a.patient_id
         INNER JOIN users u ON u.id = a.doctor_id
         WHERE a.appointment_date >= ? AND a.status IN ('scheduled','checked_in')${doctorScoped ? ' AND a.doctor_id = ?' : ''}
         ORDER BY a.appointment_date ASC, a.start_time ASC
         LIMIT 8`,
        doctorScoped ? [today, user.id] : [today]
      )
    : [];

  res.json({
    metrics: {
      totalPatients: Number(patientCount?.cnt || 0),
      todayAppointments: Number(todayAppts?.cnt || 0),
      activeQueue: Number(activeQueue?.cnt || 0),
      openVisits: Number(openVisits?.cnt || 0),
      pendingLabs: Number(pendingLabs?.cnt || 0),
      pendingImaging: Number(pendingImaging?.cnt || 0),
      pendingPrescriptions: Number(pendingRx?.cnt || 0),
      pendingApprovals: Number(pendingApprovals?.cnt || 0),
      occupiedBeds: Number(occupiedBeds?.cnt || 0),
      totalBeds: Number(totalBeds?.cnt || 0),
      revenueTotal: canSeeFinance ? revenueTotal : null,
      unpaidBalance: canSeeFinance ? unpaidBalance : null,
      isDoctorScoped: doctorScoped,
    },
    financialSnapshot,
    recentQueue,
    upcomingAppointments,
  });
});

router.get(
  '/dashboard/admin',
  requireAuth,
  requirePermission('admin.user.manage', 'audit.read', 'admin.config.manage'),
  async (_req: AuthRequest, res: Response) => {
    const nowStr = formatUtcSqlDatetime();
    const [
      totalUsersRow,
      activeUsersRow,
      inactiveUsersRow,
      lockedUsersRow,
      hrActiveRow,
      unlinkedHrRow,
      accessReviewRow,
      activeRolesRow,
      activeDeptsRow,
      activeRoomsRow,
      activeSessionsRow,
      audit24hRow,
      recentAudits,
      pendingAccessUsers,
    ] = await Promise.all([
      queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users'),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM users WHERE active = 1 AND (status IS NULL OR status = 'active')"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM users WHERE active = 0 OR status = 'inactive'"),
      queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM users WHERE status = 'locked' OR (locked_until IS NOT NULL AND locked_until > ?)",
        [nowStr]
      ),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM hr_employees WHERE status = 'active'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM hr_employees WHERE status = 'active' AND user_id IS NULL"),
      queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM hr_employees WHERE access_review_required = 1'),
      queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM roles'),
      queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM departments WHERE active = 1'),
      queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM clinic_rooms WHERE active = 1'),
      queryOne<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM user_sessions WHERE revoked_at IS NULL AND expires_at > ?',
        [nowStr]
      ),
      queryOne<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM audit_logs WHERE occurred_at >= ?',
        [formatUtcSqlDatetime(new Date(Date.now() - 24 * 3600_000))]
      ),
      query(
        `SELECT id, occurred_at, user_name, role_at_time, action, entity_type, entity_id, reason
         FROM audit_logs
         ORDER BY id DESC
         LIMIT 12`
      ),
      query(
        `SELECT he.id AS employee_id, he.employee_number, he.full_name, he.department_name, he.job_position, he.status AS hr_status,
                he.access_review_required, he.terminated_at, he.user_id, u.email, u.active AS user_active, u.status AS user_status
         FROM hr_employees he
         LEFT JOIN users u ON u.id = he.user_id
         WHERE he.access_review_required = 1 OR (he.status = 'active' AND he.user_id IS NULL)
         ORDER BY he.access_review_required DESC, he.id DESC
         LIMIT 12`
      ),
    ]);

    const chainCheck = await verifyAuditChain().catch(() => ({ valid: true, totalRows: 0, brokenAtId: null }));

    res.json({
      metrics: {
        totalUsers: Number(totalUsersRow?.cnt || 0),
        activeUsers: Number(activeUsersRow?.cnt || 0),
        inactiveUsers: Number(inactiveUsersRow?.cnt || 0),
        lockedUsers: Number(lockedUsersRow?.cnt || 0),
        activeHrEmployees: Number(hrActiveRow?.cnt || 0),
        unlinkedHrEmployees: Number(unlinkedHrRow?.cnt || 0),
        accessReviewAlerts: Number(accessReviewRow?.cnt || 0),
        totalRoles: Number(activeRolesRow?.cnt || 0),
        activeDepartments: Number(activeDeptsRow?.cnt || 0),
        activeRooms: Number(activeRoomsRow?.cnt || 0),
        activeSessions: Number(activeSessionsRow?.cnt || 0),
        auditEvents24h: Number(audit24hRow?.cnt || 0),
      },
      auditIntegrity: chainCheck,
      recentAudits,
      accessReviewQueue: pendingAccessUsers,
    });
  }
);

router.get(
  '/dashboard/doctor',
  requireAuth,
  requirePermission('visit.update', 'prescription.create', 'visit.reopen'),
  async (req: AuthRequest, res: Response) => {
    const user = req.user!;
    const today = await getClinicToday();
    const doctorId = user.id;

    const [
      assignedPatientsRow,
      waitingQueueRow,
      activeConsultsRow,
      resultsReadyRow,
      todayApptsRow,
      pendingLabsRow,
      pendingImagingRow,
      inpatientAssignedRow,
      signedConsultsTodayRow,
      pendingRxRow,
      assignedQueue,
      assignedAdmissions,
      todayAppointments,
      recentConsultations,
      pendingLabResults,
      pendingImagingResults,
    ] = await Promise.all([
      queryOne<{ cnt: number }>(
        `SELECT COUNT(DISTINCT p.id) AS cnt
         FROM patients p
         WHERE p.status = 'active'
           AND (
             EXISTS (SELECT 1 FROM visits v WHERE v.patient_id = p.id AND v.doctor_id = ?)
             OR EXISTS (SELECT 1 FROM doctor_assignments da WHERE da.patient_id = p.id AND da.doctor_id = ? AND da.status = 'active')
             OR EXISTS (SELECT 1 FROM appointments a WHERE a.patient_id = p.id AND a.doctor_id = ? AND a.status != 'cancelled')
             OR EXISTS (SELECT 1 FROM admissions adm WHERE adm.patient_id = p.id AND (adm.admitting_doctor_id = ? OR adm.attending_doctor_id = ?) AND adm.status IN ('ordered','admitted','discharge_ordered'))
           )`,
        [doctorId, doctorId, doctorId, doctorId, doctorId]
      ),
      queryOne<{ cnt: number }>(
        `SELECT COUNT(DISTINCT v.id) AS cnt
         FROM visits v
         WHERE v.status != 'closed'
           AND (v.doctor_id = ? OR EXISTS (SELECT 1 FROM doctor_assignments da WHERE da.visit_id = v.id AND da.doctor_id = ? AND da.status = 'active'))
           AND v.workflow_stage IN ('paid_awaiting_vitals','ready_for_doctor','in_consultation')`,
        [doctorId, doctorId]
      ),
      queryOne<{ cnt: number }>(
        `SELECT COUNT(DISTINCT v.id) AS cnt
         FROM visits v
         WHERE v.status != 'closed'
           AND (v.doctor_id = ? OR EXISTS (SELECT 1 FROM doctor_assignments da WHERE da.visit_id = v.id AND da.doctor_id = ? AND da.status = 'active'))`,
        [doctorId, doctorId]
      ),
      queryOne<{ cnt: number }>(
        `SELECT COUNT(DISTINCT v.id) AS cnt
         FROM visits v
         WHERE v.status != 'closed'
           AND v.workflow_stage = 'results_ready'
           AND (v.doctor_id = ? OR EXISTS (SELECT 1 FROM doctor_assignments da WHERE da.visit_id = v.id AND da.doctor_id = ? AND da.status = 'active'))`,
        [doctorId, doctorId]
      ),
      queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM appointments WHERE appointment_date = ? AND doctor_id = ? AND status != 'cancelled'`,
        [today, doctorId]
      ),
      queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM lab_orders lo
         LEFT JOIN visits v ON v.id = lo.visit_id
         LEFT JOIN admissions adm ON adm.id = lo.admission_id
         WHERE lo.status IN ('ordered','collected','resulted')
           AND (v.doctor_id = ? OR adm.admitting_doctor_id = ? OR adm.attending_doctor_id = ? OR lo.ordered_by = ?)`,
        [doctorId, doctorId, doctorId, doctorId]
      ),
      queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM imaging_orders io
         LEFT JOIN visits v ON v.id = io.visit_id
         LEFT JOIN admissions adm ON adm.id = io.admission_id
         WHERE io.status IN ('ordered','scheduled','performed','reported_draft')
           AND (v.doctor_id = ? OR adm.admitting_doctor_id = ? OR adm.attending_doctor_id = ? OR io.ordered_by = ?)`,
        [doctorId, doctorId, doctorId, doctorId]
      ),
      queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM admissions adm
         WHERE adm.status IN ('ordered','admitted','discharge_ordered','cleared')
           AND (adm.admitting_doctor_id = ? OR adm.attending_doctor_id = ?)`,
        [doctorId, doctorId]
      ),
      queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM visits v
         WHERE v.doctor_id = ? AND v.note_status = 'signed' AND substr(COALESCE(v.signed_at, v.updated_at), 1, 10) = ?`,
        [doctorId, today]
      ),
      queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM prescriptions pr
         WHERE pr.doctor_id = ? AND pr.status IN ('awaiting_stock_check','pending_payment','paid_ready_to_dispense','partial')`,
        [doctorId]
      ),
      query(
        `SELECT v.id AS visit_id, v.visit_number, v.triage_priority, v.workflow_stage, v.chief_complaint, v.status, v.note_status, v.created_at,
                p.id AS patient_id, p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth,
                q.ticket_number, q.status AS queue_status,
                (SELECT vt.bp_systolic FROM vitals vt WHERE vt.visit_id = v.id ORDER BY vt.id DESC LIMIT 1) AS bp_systolic,
                (SELECT vt.bp_diastolic FROM vitals vt WHERE vt.visit_id = v.id ORDER BY vt.id DESC LIMIT 1) AS bp_diastolic,
                (SELECT vt.temperature FROM vitals vt WHERE vt.visit_id = v.id ORDER BY vt.id DESC LIMIT 1) AS temperature,
                (SELECT vt.spo2 FROM vitals vt WHERE vt.visit_id = v.id ORDER BY vt.id DESC LIMIT 1) AS spo2,
                (SELECT vt.early_warning_flag FROM vitals vt WHERE vt.visit_id = v.id ORDER BY vt.id DESC LIMIT 1) AS early_warning_flag
         FROM visits v
         INNER JOIN patients p ON p.id = v.patient_id
         LEFT JOIN queue_tickets q ON q.visit_id = v.id AND q.status IN ('waiting','called','in_service')
         WHERE v.status != 'closed'
           AND (v.doctor_id = ? OR EXISTS (SELECT 1 FROM doctor_assignments da WHERE da.visit_id = v.id AND da.doctor_id = ? AND da.status = 'active'))
         ORDER BY CASE v.triage_priority WHEN 'emergency' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END, v.id ASC
         LIMIT 15`,
        [doctorId, doctorId]
      ),
      query<Record<string, unknown>>(
        `SELECT a.id AS id, a.id AS admission_id, a.admission_number, a.patient_id, a.visit_id, a.ward_id, a.bed_id,
                a.admission_diagnosis, a.acuity_level, a.status, a.admitted_at,
                p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth, p.allergies,
                w.name AS ward_name, b.room_number, b.bed_number, b.status AS bed_status,
                u_att.full_name AS attending_doctor_name,
                (SELECT vt.bp_systolic FROM vitals vt WHERE vt.admission_id = a.id ORDER BY vt.id DESC LIMIT 1) AS latest_bp_systolic,
                (SELECT vt.bp_diastolic FROM vitals vt WHERE vt.admission_id = a.id ORDER BY vt.id DESC LIMIT 1) AS latest_bp_diastolic,
                (SELECT vt.temperature FROM vitals vt WHERE vt.admission_id = a.id ORDER BY vt.id DESC LIMIT 1) AS latest_temperature,
                (SELECT vt.spo2 FROM vitals vt WHERE vt.admission_id = a.id ORDER BY vt.id DESC LIMIT 1) AS latest_spo2,
                (SELECT vt.early_warning_flag FROM vitals vt WHERE vt.admission_id = a.id ORDER BY vt.id DESC LIMIT 1) AS latest_early_warning,
                (SELECT wr.created_at FROM ward_rounds wr WHERE wr.admission_id = a.id ORDER BY wr.id DESC LIMIT 1) AS last_round_at
         FROM admissions a
         INNER JOIN patients p ON p.id = a.patient_id
         INNER JOIN wards w ON w.id = a.ward_id
         LEFT JOIN beds b ON b.id = a.bed_id
         LEFT JOIN users u_att ON u_att.id = COALESCE(a.attending_doctor_id, a.admitting_doctor_id)
         WHERE a.status IN ('ordered','admitted','discharge_ordered','cleared')
           AND (a.admitting_doctor_id = ? OR a.attending_doctor_id = ?)
         ORDER BY CASE a.acuity_level WHEN 'critical' THEN 1 WHEN 'guarded' THEN 2 ELSE 3 END, a.id DESC
         LIMIT 15`,
        [doctorId, doctorId]
      ),
      query(
        `SELECT a.id, a.appointment_date, a.start_time, a.end_time, a.visit_type, a.status, a.reason,
                p.id AS patient_id, p.mrn, p.first_name, p.last_name
         FROM appointments a
         INNER JOIN patients p ON p.id = a.patient_id
         WHERE a.doctor_id = ? AND a.appointment_date >= ? AND a.status IN ('scheduled','checked_in')
         ORDER BY a.appointment_date ASC, a.start_time ASC
         LIMIT 10`,
        [doctorId, today]
      ),
      query(
        `SELECT v.id, v.visit_number, v.diagnosis_code, v.diagnosis_text, v.status, v.note_status, v.workflow_stage, v.updated_at,
                p.mrn, p.first_name, p.last_name
         FROM visits v
         INNER JOIN patients p ON p.id = v.patient_id
         WHERE v.doctor_id = ?
         ORDER BY v.updated_at DESC, v.id DESC
         LIMIT 8`,
        [doctorId]
      ),
      query(
        `SELECT lo.id, lo.visit_id, lo.admission_id, lo.urgency, lo.status, lo.abnormal_flag, lo.result_value, lo.verified_at, lo.created_at,
                lt.code AS test_code, lt.name AS test_name, lt.unit,
                p.mrn, p.first_name, p.last_name
         FROM lab_orders lo
         INNER JOIN lab_tests lt ON lt.id = lo.test_id
         LEFT JOIN visits v ON v.id = lo.visit_id
         LEFT JOIN admissions adm ON adm.id = lo.admission_id
         INNER JOIN patients p ON p.id = lo.patient_id
         WHERE (v.doctor_id = ? OR adm.admitting_doctor_id = ? OR adm.attending_doctor_id = ? OR lo.ordered_by = ?)
           AND lo.status IN ('ordered','collected','resulted','verified')
         ORDER BY CASE WHEN lo.status = 'verified' THEN 0 ELSE 1 END, lo.id DESC
         LIMIT 10`,
        [doctorId, doctorId, doctorId, doctorId]
      ),
      query(
        `SELECT io.id, io.visit_id, io.admission_id, io.urgency, io.status, io.impression, io.finalised_at, io.created_at,
                ic.code AS exam_code, ic.name AS exam_name, ic.modality,
                p.mrn, p.first_name, p.last_name
         FROM imaging_orders io
         INNER JOIN imaging_catalog ic ON ic.id = io.catalog_id
         LEFT JOIN visits v ON v.id = io.visit_id
         LEFT JOIN admissions adm ON adm.id = io.admission_id
         INNER JOIN patients p ON p.id = io.patient_id
         WHERE (v.doctor_id = ? OR adm.admitting_doctor_id = ? OR adm.attending_doctor_id = ? OR io.ordered_by = ?)
           AND io.status IN ('ordered','scheduled','performed','reported_draft','reported_final')
         ORDER BY CASE WHEN io.status = 'reported_final' THEN 0 ELSE 1 END, io.id DESC
         LIMIT 10`,
        [doctorId, doctorId, doctorId, doctorId]
      ),
    ]);

    const nowMs = Date.now();
    for (const adm of assignedAdmissions) {
      const startMs = new Date(String(adm.admitted_at)).getTime();
      adm.days_stayed = Math.max(1, Math.ceil((nowMs - startMs) / 86400000));
    }

    res.json({
      doctorScoped: true,
      metrics: {
        assignedPatients: Number(assignedPatientsRow?.cnt || 0),
        waitingQueue: Number(waitingQueueRow?.cnt || 0),
        activeConsultations: Number(activeConsultsRow?.cnt || 0),
        resultsReady: Number(resultsReadyRow?.cnt || 0),
        todayAppointments: Number(todayApptsRow?.cnt || 0),
        pendingLabs: Number(pendingLabsRow?.cnt || 0),
        pendingImaging: Number(pendingImagingRow?.cnt || 0),
        inpatientAssigned: Number(inpatientAssignedRow?.cnt || 0),
        signedConsultsToday: Number(signedConsultsTodayRow?.cnt || 0),
        pendingPrescriptions: Number(pendingRxRow?.cnt || 0),
      },
      assignedQueue,
      assignedAdmissions,
      todayAppointments,
      recentConsultations,
      pendingLabResults,
      pendingImagingResults,
    });
  }
);

router.get(
  '/dashboard/nurse',
  requireAuth,
  requirePermission('vitals.create', 'vitals.read', 'ipd.mar.give', 'ipd.bed.assign'),
  async (req: AuthRequest, res: Response) => {
    const user = req.user!;
    const unitIds = user.clinicUnitIds || [];
    const deptNamesLower = (user.departmentNames || []).map((n) => n.toLowerCase());
    const hasRestrictedScope =
      unitIds.length > 0 &&
      !user.roles.includes('ADM') &&
      !user.roles.includes('MGR') &&
      !user.departmentCodes.includes('TRIAGE') &&
      !user.departmentCodes.includes('WRD');

    const unitPlaceholders = unitIds.map(() => '?').join(',');
    const unitTriageFilter = hasRestrictedScope
      ? ` AND (
            EXISTS (
              SELECT 1 FROM doctor_assignments da
              WHERE da.visit_id = v.id AND da.status = 'active' AND da.clinic_room_id IN (${unitPlaceholders})
            )
            OR EXISTS (
              SELECT 1 FROM clinic_rooms cr
              LEFT JOIN specialties sp ON sp.id = cr.specialty_id
              WHERE cr.id IN (${unitPlaceholders})
                AND (sp.name = v.specialty OR LOWER(cr.room_type) = LOWER(COALESCE(q.department, '')))
            )
          )`
      : '';
    const unitTriageParams = hasRestrictedScope ? [...unitIds, ...unitIds] : [];
    const deptMatchWards =
      deptNamesLower.length > 0 && !user.departmentCodes.includes('TRIAGE') && !user.departmentCodes.includes('WRD') && !user.roles.includes('ADM') && !user.roles.includes('MGR');

    const [
      awaitingVitalsRow,
      abnormalVitalsRow,
      pendingProcRow,
      dueMarRow,
      occupiedBedsRow,
      totalBedsRow,
      triageQueue,
      abnormalVitals,
      pendingProcedures,
      dueMedications,
      wardSnapshot,
    ] = await Promise.all([
      queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM visits v
         LEFT JOIN queue_tickets q ON q.visit_id = v.id AND q.status IN ('waiting','called','in_service')
         WHERE v.status != 'closed'
           AND (
             v.workflow_stage = 'paid_awaiting_vitals'
             OR NOT EXISTS (SELECT 1 FROM vitals vt WHERE vt.visit_id = v.id)
           )${unitTriageFilter}`,
        unitTriageParams
      ),
      queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM vitals vt
         WHERE vt.early_warning_flag = 1
            OR vt.temperature >= 38
            OR vt.spo2 < 94
            OR vt.pulse > 110
            OR vt.pulse < 50
            OR vt.bp_systolic >= 140
            OR vt.bp_systolic <= 90`
      ),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM nursing_procedures WHERE status = 'pending'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM medication_administrations WHERE status = 'due'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM beds WHERE status = 'occupied'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM beds WHERE status != 'out_of_service'"),
      query(
        `SELECT v.id AS visit_id, v.visit_number, v.triage_priority, v.workflow_stage, v.chief_complaint, v.specialty, v.created_at,
                p.id AS patient_id, p.mrn, p.first_name, p.last_name, p.sex, p.date_of_birth,
                q.ticket_number, q.department, q.status AS queue_status,
                u.full_name AS doctor_name,
                (SELECT COUNT(*) FROM vitals vt WHERE vt.visit_id = v.id) AS vitals_count
         FROM visits v
         INNER JOIN patients p ON p.id = v.patient_id
         LEFT JOIN queue_tickets q ON q.visit_id = v.id AND q.status IN ('waiting','called','in_service')
         LEFT JOIN users u ON u.id = v.doctor_id
         WHERE v.status != 'closed'
           AND (
             v.workflow_stage IN ('paid_awaiting_vitals','ready_for_doctor')
             OR NOT EXISTS (SELECT 1 FROM vitals vt WHERE vt.visit_id = v.id)
           )${unitTriageFilter}
         ORDER BY CASE v.triage_priority WHEN 'emergency' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END, v.id ASC
         LIMIT 15`,
        unitTriageParams
      ),
      query(
        `SELECT vt.id, vt.visit_id, vt.admission_id, vt.patient_id, vt.bp_systolic, vt.bp_diastolic, vt.temperature,
                vt.pulse, vt.spo2, vt.respiratory_rate, vt.early_warning_flag, vt.recorded_at,
                p.mrn, p.first_name, p.last_name
         FROM vitals vt
         INNER JOIN patients p ON p.id = vt.patient_id
         WHERE vt.early_warning_flag = 1
            OR vt.temperature >= 38
            OR vt.spo2 < 94
            OR vt.pulse > 110
            OR vt.pulse < 50
            OR vt.bp_systolic >= 140
            OR vt.bp_systolic <= 90
         ORDER BY vt.id DESC
         LIMIT 10`
      ),
      query(
        `SELECT np.id, np.visit_id, np.patient_id, np.service_code, np.service_name, np.status, np.created_at,
                p.mrn, p.first_name, p.last_name
         FROM nursing_procedures np
         INNER JOIN patients p ON p.id = np.patient_id
         WHERE np.status = 'pending'
         ORDER BY np.id ASC
         LIMIT 10`
      ),
      query(
        `SELECT ma.id, ma.admission_id, ma.patient_id, ma.medicine_name, ma.dose, ma.scheduled_time, ma.status,
                p.mrn, p.first_name, p.last_name,
                w.name AS ward_name, w.department AS ward_department, b.bed_number
         FROM medication_administrations ma
         INNER JOIN admissions adm ON adm.id = ma.admission_id
         INNER JOIN patients p ON p.id = ma.patient_id
         LEFT JOIN wards w ON w.id = adm.ward_id
         LEFT JOIN beds b ON b.id = adm.bed_id
         WHERE ma.status = 'due' AND adm.status = 'admitted'
         ORDER BY ma.scheduled_time ASC, ma.id ASC
         LIMIT 10`
      ),
      query(
        `SELECT w.id, w.code, w.name, w.department,
                COUNT(b.id) AS total_beds,
                SUM(CASE WHEN b.status = 'occupied' THEN 1 ELSE 0 END) AS occupied_beds,
                SUM(CASE WHEN b.status = 'vacant' THEN 1 ELSE 0 END) AS available_beds
         FROM wards w
         LEFT JOIN beds b ON b.ward_id = w.id AND b.status != 'out_of_service'
         GROUP BY w.id, w.code, w.name, w.department
         ORDER BY w.name ASC`
      ),
    ]);

    const scopedWards = deptMatchWards
      ? (wardSnapshot as Array<{ department?: string; name?: string }>).filter((w) =>
          deptNamesLower.some(
            (dn) =>
              String(w.department || '').toLowerCase().includes(dn) ||
              dn.includes(String(w.department || '').toLowerCase())
          )
        )
      : wardSnapshot;

    res.json({
      unitScoped: hasRestrictedScope || deptMatchWards,
      assignedUnits: user.clinicUnits,
      metrics: {
        awaitingVitals: Number(awaitingVitalsRow?.cnt || 0),
        abnormalVitals: Number(abnormalVitalsRow?.cnt || 0),
        pendingProcedures: Number(pendingProcRow?.cnt || 0),
        dueMedications: Number(dueMarRow?.cnt || 0),
        occupiedBeds: Number(occupiedBedsRow?.cnt || 0),
        totalBeds: Number(totalBedsRow?.cnt || 0),
      },
      triageQueue,
      abnormalVitals,
      pendingProcedures,
      dueMedications,
      wardSnapshot: scopedWards,
    });
  }
);

router.get(
  '/dashboard/cashier',
  requireAuth,
  requirePermission('billing.invoice.read', 'billing.payment.create', 'billing.shift.manage'),
  async (req: AuthRequest, res: Response) => {
    const user = req.user!;
    const today = await getClinicToday();

    const [
      openShift,
      unpaidStatsRow,
      todayCollectionsRow,
      todayPaymentsByMethod,
      pendingBypassesRow,
      recentUnpaidInvoices,
      recentReceipts,
    ] = await Promise.all([
      queryOne(
        `SELECT id, opening_float, expected_cash, status, opened_at
         FROM cashier_shifts
         WHERE cashier_id = ? AND status = 'open'
         ORDER BY id DESC
         LIMIT 1`,
        [user.id]
      ),
      queryOne<{ cnt: number; balance: number }>(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount - paid_amount), 0) AS balance
         FROM invoices
         WHERE status IN ('unpaid','partial')`
      ),
      queryOne<{ cnt: number; total: number }>(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
         FROM payments
         WHERE status = 'completed' AND substr(created_at, 1, 10) = ?`,
        [today]
      ),
      query(
        `SELECT payment_method AS method, COUNT(*) AS tx_count, COALESCE(SUM(amount), 0) AS total_amount
         FROM payments
         WHERE status = 'completed' AND substr(created_at, 1, 10) = ?
         GROUP BY payment_method
         ORDER BY total_amount DESC`,
        [today]
      ),
      queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM payment_gate_bypasses WHERE follow_up_status = 'pending_billing'"
      ),
      query<Record<string, unknown>>(
        `SELECT i.id, i.invoice_number, i.patient_id, i.visit_id, i.total_amount, i.paid_amount,
                (i.total_amount - i.paid_amount) AS balance_due, i.payer_type, i.source_type, i.customer_name, i.status, i.created_at,
                p.mrn, p.first_name, p.last_name
         FROM invoices i
         LEFT JOIN patients p ON p.id = i.patient_id
         WHERE i.status IN ('unpaid','partial')
         ORDER BY i.id DESC
         LIMIT 12`
      ),
      query<Record<string, unknown>>(
        `SELECT pm.id, r.receipt_number, pm.amount, pm.payment_method AS method, pm.reference_number AS reference_no, pm.status, pm.created_at,
                i.invoice_number, i.customer_name, p.mrn, p.first_name, p.last_name
         FROM payments pm
         INNER JOIN invoices i ON i.id = pm.invoice_id
         LEFT JOIN receipts r ON r.payment_id = pm.id
         LEFT JOIN patients p ON p.id = pm.patient_id
         ORDER BY pm.id DESC
         LIMIT 10`
      ),
    ]);

    const normalizedUnpaid = recentUnpaidInvoices.map((inv) => ({
      ...inv,
      mrn: inv.mrn || 'WALK-IN',
      first_name: inv.first_name || inv.customer_name || 'Walk-In',
      last_name: inv.first_name ? inv.last_name : '',
    }));
    const normalizedReceipts = recentReceipts.map((rc) => ({
      ...rc,
      mrn: rc.mrn || 'WALK-IN',
      first_name: rc.first_name || rc.customer_name || 'Walk-In',
      last_name: rc.first_name ? rc.last_name : '',
    }));

    res.json({
      openShift: openShift || null,
      metrics: {
        unpaidInvoiceCount: Number(unpaidStatsRow?.cnt || 0),
        outstandingReceivables: Number(Number(unpaidStatsRow?.balance || 0).toFixed(2)),
        todayReceiptCount: Number(todayCollectionsRow?.cnt || 0),
        todayCollectionsTotal: Number(Number(todayCollectionsRow?.total || 0).toFixed(2)),
        pendingPaymentBypasses: Number(pendingBypassesRow?.cnt || 0),
        shiftOpen: Boolean(openShift),
        shiftExpectedCash: Number(Number((openShift as { expected_cash?: number } | null)?.expected_cash || 0).toFixed(2)),
      },
      todayPaymentsByMethod,
      recentUnpaidInvoices: normalizedUnpaid,
      recentReceipts: normalizedReceipts,
    });
  }
);

router.get(
  '/dashboard/lab',
  requireAuth,
  requirePermission('lab.order.read', 'lab.sample.collect', 'lab.result.enter', 'lab.result.verify'),
  async (_req: AuthRequest, res: Response) => {
    const today = await getClinicToday();

    const [
      orderedRow,
      collectedRow,
      resultedRow,
      verifiedTodayRow,
      criticalUnackRow,
      rejectedRow,
      pendingWorklist,
      criticalAlerts,
    ] = await Promise.all([
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM lab_orders WHERE status = 'ordered'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM lab_orders WHERE status = 'collected'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM lab_orders WHERE status = 'resulted'"),
      queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM lab_orders WHERE status IN ('verified','amended') AND substr(COALESCE(verified_at, created_at), 1, 10) = ?",
        [today]
      ),
      queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM lab_orders WHERE abnormal_flag = 'critical' AND critical_ack_by IS NULL"
      ),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM lab_orders WHERE status = 'rejected'"),
      query(
        `SELECT lo.id, lo.visit_id, lo.patient_id, lo.sample_barcode, lo.status, lo.abnormal_flag, lo.result_value, lo.created_at,
                lt.code AS test_code, lt.name AS test_name, lt.sample_type, lt.unit,
                p.mrn, p.first_name, p.last_name,
                v.triage_priority,
                i.status AS invoice_status
         FROM lab_orders lo
         INNER JOIN lab_tests lt ON lt.id = lo.test_id
         INNER JOIN patients p ON p.id = lo.patient_id
         LEFT JOIN visits v ON v.id = lo.visit_id
         LEFT JOIN invoices i ON i.id = lo.invoice_id
         WHERE lo.status IN ('ordered','collected','resulted')
         ORDER BY CASE v.triage_priority WHEN 'emergency' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END, lo.id ASC
         LIMIT 18`
      ),
      query(
        `SELECT lo.id, lo.visit_id, lo.result_value, lo.abnormal_flag, lo.status, lo.verified_at, lo.created_at,
                lt.code AS test_code, lt.name AS test_name, lt.unit,
                p.mrn, p.first_name, p.last_name
         FROM lab_orders lo
         INNER JOIN lab_tests lt ON lt.id = lo.test_id
         INNER JOIN patients p ON p.id = lo.patient_id
         WHERE lo.abnormal_flag IN ('critical','high','low')
         ORDER BY CASE WHEN lo.abnormal_flag = 'critical' AND lo.critical_ack_by IS NULL THEN 0 ELSE 1 END, lo.id DESC
         LIMIT 10`
      ),
    ]);

    res.json({
      metrics: {
        awaitingCollection: Number(orderedRow?.cnt || 0),
        collectedInProgress: Number(collectedRow?.cnt || 0),
        awaitingVerification: Number(resultedRow?.cnt || 0),
        verifiedToday: Number(verifiedTodayRow?.cnt || 0),
        criticalUnacknowledged: Number(criticalUnackRow?.cnt || 0),
        rejectedSamples: Number(rejectedRow?.cnt || 0),
      },
      pendingWorklist,
      criticalAlerts,
    });
  }
);

router.get(
  '/dashboard/radiology',
  requireAuth,
  requirePermission('imaging.order.read', 'imaging.exam.perform', 'imaging.report.finalise'),
  async (_req: AuthRequest, res: Response) => {
    const today = await getClinicToday();

    const [
      orderedRow,
      scheduledRow,
      performedRow,
      draftRow,
      finalisedTodayRow,
      worklist,
      modalityBreakdown,
    ] = await Promise.all([
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM imaging_orders WHERE status = 'ordered'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM imaging_orders WHERE status = 'scheduled'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM imaging_orders WHERE status = 'performed'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM imaging_orders WHERE status = 'reported_draft'"),
      queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM imaging_orders WHERE status = 'reported_final' AND substr(COALESCE(finalised_at, created_at), 1, 10) = ?",
        [today]
      ),
      query(
        `SELECT io.id, io.visit_id, io.patient_id, io.status, io.findings, io.impression, io.created_at,
                ic.code AS exam_code, ic.name AS exam_name, ic.modality, ic.body_region,
                p.mrn, p.first_name, p.last_name,
                v.triage_priority,
                i.status AS invoice_status
         FROM imaging_orders io
         INNER JOIN imaging_catalog ic ON ic.id = io.catalog_id
         INNER JOIN patients p ON p.id = io.patient_id
         LEFT JOIN visits v ON v.id = io.visit_id
         LEFT JOIN invoices i ON i.id = io.invoice_id
         WHERE io.status IN ('ordered','scheduled','performed','reported_draft')
         ORDER BY CASE v.triage_priority WHEN 'emergency' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END, io.id ASC
         LIMIT 18`
      ),
      query(
        `SELECT ic.modality, COUNT(*) AS open_count
         FROM imaging_orders io
         INNER JOIN imaging_catalog ic ON ic.id = io.catalog_id
         WHERE io.status IN ('ordered','scheduled','performed','reported_draft')
         GROUP BY ic.modality
         ORDER BY open_count DESC`
      ),
    ]);

    res.json({
      metrics: {
        orderedQueue: Number(orderedRow?.cnt || 0),
        scheduledQueue: Number(scheduledRow?.cnt || 0),
        awaitingReport: Number(performedRow?.cnt || 0),
        draftReports: Number(draftRow?.cnt || 0),
        finalisedToday: Number(finalisedTodayRow?.cnt || 0),
      },
      worklist,
      modalityBreakdown,
    });
  }
);

router.get(
  '/dashboard/pharmacy',
  requireAuth,
  requirePermission('pharmacy.prescription.read', 'pharmacy.dispense', 'pharmacy.report.view'),
  async (req: AuthRequest, res: Response) => {
    const analytics = await computePharmacyAnalytics(pharmacyDeps, {
      preset: req.query.preset ? String(req.query.preset) : 'this_month',
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
    });
    res.json(analytics);
  }
);

router.get(
  '/dashboard/hr',
  requireAuth,
  requirePermission('hr.manage', 'hr.attendance.manage', 'hr.overtime.manage', 'hr.payroll.submit'),
  async (_req: AuthRequest, res: Response) => {
    const today = await getClinicToday();

    const [
      activeStaffRow,
      inactiveStaffRow,
      presentTodayRow,
      lateTodayRow,
      pendingLeaveRow,
      pendingOvertimeRow,
      draftPayrollRow,
      departmentBreakdown,
      pendingLeaveRequests,
      pendingOvertimeList,
      recentPayrollRuns,
    ] = await Promise.all([
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM hr_employees WHERE status = 'active'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM hr_employees WHERE status != 'active'"),
      queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM hr_attendance WHERE attendance_date = ? AND status IN ('present','late')",
        [today]
      ),
      queryOne<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM hr_attendance WHERE attendance_date = ? AND late_minutes > 0',
        [today]
      ),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM leave_requests WHERE status = 'pending'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM hr_overtime WHERE status = 'pending'"),
      queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM payroll_runs WHERE status IN ('draft','submitted','verified','approved')"),
      query(
        `SELECT department_name, COUNT(*) AS staff_count
         FROM hr_employees
         WHERE status = 'active'
         GROUP BY department_name
         ORDER BY staff_count DESC, department_name ASC`
      ),
      query(
        `SELECT lr.id, lr.leave_type, lr.start_date, lr.end_date, lr.days_count, lr.reason, lr.status,
                COALESCE(he.full_name, u.full_name, 'Staff') AS staff_name, he.department_name
         FROM leave_requests lr
         LEFT JOIN hr_employees he ON he.id = lr.employee_id OR (lr.employee_id IS NULL AND he.user_id = lr.user_id)
         LEFT JOIN users u ON u.id = lr.user_id
         WHERE lr.status = 'pending'
         ORDER BY lr.id ASC
         LIMIT 10`
      ),
      query(
        `SELECT ot.id, ot.overtime_date, ot.hours, ot.day_type, ot.computed_amount, ot.reason, ot.status,
                he.full_name AS staff_name, he.department_name
         FROM hr_overtime ot
         INNER JOIN hr_employees he ON he.id = ot.employee_id
         WHERE ot.status = 'pending'
         ORDER BY ot.id ASC
         LIMIT 10`
      ),
      query(
        `SELECT id, run_number, pay_month, total_gross, total_deductions, total_net, status, created_at
         FROM payroll_runs
         ORDER BY id DESC
         LIMIT 6`
      ),
    ]);

    res.json({
      metrics: {
        activeEmployees: Number(activeStaffRow?.cnt || 0),
        inactiveEmployees: Number(inactiveStaffRow?.cnt || 0),
        presentToday: Number(presentTodayRow?.cnt || 0),
        lateToday: Number(lateTodayRow?.cnt || 0),
        pendingLeaves: Number(pendingLeaveRow?.cnt || 0),
        pendingOvertime: Number(pendingOvertimeRow?.cnt || 0),
        openPayrollRuns: Number(draftPayrollRow?.cnt || 0),
      },
      departmentBreakdown,
      pendingLeaveRequests,
      pendingOvertimeList,
      recentPayrollRuns,
    });
  }
);

export default router;
