import { type Request, type Response } from 'express';
import { execute, nextSequence, nowSql, query, queryOne, withTransaction } from '../db.ts';
import {
  type AuthRequest,
  type AuthUser,
  assertDifferentUser,
  hasPermission,
  requireAuth,
  requirePermission,
  revokeAllUserSessions,
  writeAuditLog,
} from '../auth.ts';
import {
  createAsyncRouter,
  getClinicToday,
  assertOpenAccountingPeriod,
  postJournalEntry,
  createNotification,
  cur,
} from './shared.ts';

const router = createAsyncRouter();

function isOwnEmployeeRecord(user: AuthUser, emp: { id: number; user_id: number | null } | null | undefined): boolean {
  if (!emp) return false;
  return (emp.user_id != null && Number(emp.user_id) === user.id) || (user.employeeId != null && Number(user.employeeId) === Number(emp.id));
}

// ---------------------------------------------------------------------------
// HR & PAYROLL (HRO) — Progressive PAYE, Verification & Multi-Stage Workflow
// ---------------------------------------------------------------------------
async function computeProgressivePaye(taxableIncome: number): Promise<number> {
  if (taxableIncome <= 0) return 0;
  const brackets = await query<{ lower_bound: number; upper_bound: number | null; rate: number; deduction: number }>(
    'SELECT lower_bound, upper_bound, rate, deduction FROM tax_brackets WHERE active = 1 ORDER BY lower_bound ASC'
  );
  if (brackets.length === 0) {
    return Number((taxableIncome * 0.15).toFixed(2));
  }
  let matched = brackets[0];
  for (const b of brackets) {
    if (taxableIncome >= Number(b.lower_bound) && (b.upper_bound === null || taxableIncome <= Number(b.upper_bound))) {
      matched = b;
      break;
    }
    if (taxableIncome >= Number(b.lower_bound)) {
      matched = b;
    }
  }
  const tax = Math.max(0, taxableIncome * Number(matched.rate) - Number(matched.deduction));
  return Number(tax.toFixed(2));
}

function computeAttendanceMetrics(checkIn?: string | null, checkOut?: string | null) {
  if (!checkIn || !checkOut || !/^\d{2}:\d{2}/.test(checkIn) || !/^\d{2}:\d{2}/.test(checkOut)) {
    return { hoursWorked: 0, lateMinutes: 0, earlyLeaveMinutes: 0 };
  }
  const [inH, inM] = checkIn.split(':').map(Number);
  const [outH, outM] = checkOut.split(':').map(Number);
  const inTotal = inH * 60 + inM;
  const outTotal = outH * 60 + outM;
  const diffMins = Math.max(0, outTotal - inTotal);
  const hoursWorked = Number((diffMins / 60).toFixed(2));
  const lateMinutes = Math.max(0, inTotal - (8 * 60 + 15));
  const earlyLeaveMinutes = Math.max(0, 17 * 60 - outTotal);
  return { hoursWorked, lateMinutes, earlyLeaveMinutes };
}

async function generatePayrollRunHandler(req: AuthRequest, res: Response) {
  const payMonth = String(req.body?.pay_month || new Date().toISOString().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(payMonth)) {
    return res.status(400).json({ error: 'pay_month must be YYYY-MM.' });
  }
  const monthStart = `${payMonth}-01`;
  const [yr, mo] = payMonth.split('-').map(Number);
  const monthEnd = new Date(Date.UTC(yr, mo, 0)).toISOString().slice(0, 10);

  const result = await withTransaction(async () => {
    const existing = await queryOne<{ id: number; run_number: string }>(
      "SELECT id, run_number FROM payroll_runs WHERE pay_month = ? AND status != 'rejected'",
      [payMonth]
    );
    if (existing) {
      return { ok: false as const, error: `Payroll run for ${payMonth} already exists (${existing.run_number}).`, httpStatus: 409 };
    }

    const employees = await query<{
      id: number;
      user_id: number | null;
      full_name: string;
      role_code: string;
      basic_salary: number;
      housing_allowance: number;
    }>(
      `SELECT he.id, he.user_id, he.full_name,
              COALESCE((SELECT r.code FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = he.user_id ORDER BY ur.role_id ASC LIMIT 1), 'EMP') AS role_code,
              he.basic_salary, he.housing_allowance
       FROM hr_employees he
       WHERE he.status = 'active'
         AND he.contract_start <= ?
         AND (he.contract_end IS NULL OR he.contract_end >= ?)`,
      [monthEnd, monthStart]
    );

    if (employees.length === 0) {
      return { ok: false as const, error: 'No active employees eligible for this pay period.', httpStatus: 400 };
    }

    const [approvedOts, activeAdjs, unpaidLeaves, absentDays] = await Promise.all([
      query<{ id: number; employee_id: number; computed_amount: number }>(
        "SELECT id, employee_id, computed_amount FROM hr_overtime WHERE status = 'approved' AND payroll_run_id IS NULL AND substr(overtime_date, 1, 7) = ?",
        [payMonth]
      ),
      query<{ employee_id: number; adjustment_type: string; category: string; amount: number }>(
        "SELECT employee_id, adjustment_type, category, amount FROM hr_adjustments WHERE status = 'active' AND (effective_month = ? OR recurring = 1)",
        [payMonth]
      ),
      query<{ employee_id: number | null; user_id: number | null; days_count: number }>(
        "SELECT employee_id, user_id, days_count FROM leave_requests WHERE status = 'approved' AND LOWER(leave_type) = 'unpaid' AND substr(start_date, 1, 7) = ?",
        [payMonth]
      ),
      query<{ employee_id: number; cnt: number }>(
        "SELECT employee_id, COUNT(*) AS cnt FROM hr_attendance WHERE status = 'absent' AND substr(attendance_date, 1, 7) = ? GROUP BY employee_id",
        [payMonth]
      ),
    ]);

    const otByEmp = new Map<number, number>();
    const consumedOtIds: number[] = [];
    for (const o of approvedOts) {
      otByEmp.set(Number(o.employee_id), Number(((otByEmp.get(Number(o.employee_id)) || 0) + Number(o.computed_amount || 0)).toFixed(2)));
      consumedOtIds.push(o.id);
    }

    const allowAdjByEmp = new Map<number, number>();
    const bonusByEmp = new Map<number, number>();
    const dedByEmp = new Map<number, number>();
    for (const a of activeAdjs) {
      const eid = Number(a.employee_id);
      if (a.adjustment_type === 'earning') {
        if (['Bonus', 'Incentive', 'Overtime'].includes(a.category)) {
          bonusByEmp.set(eid, Number(((bonusByEmp.get(eid) || 0) + Number(a.amount)).toFixed(2)));
        } else {
          allowAdjByEmp.set(eid, Number(((allowAdjByEmp.get(eid) || 0) + Number(a.amount)).toFixed(2)));
        }
      } else {
        dedByEmp.set(eid, Number(((dedByEmp.get(eid) || 0) + Number(a.amount)).toFixed(2)));
      }
    }

    const absentByEmp = new Map<number, number>(absentDays.map((a) => [Number(a.employee_id), Number(a.cnt || 0)]));

    const runNumber = await nextSequence('PAY');
    let totalGross = 0;
    let totalDed = 0;
    let totalNet = 0;

    const computedLines = [];
    for (const emp of employees) {
      const base = Number(emp.basic_salary);
      const allow = Number((Number(emp.housing_allowance || 0) + (allowAdjByEmp.get(emp.id) || 0)).toFixed(2));
      const otPay = otByEmp.get(emp.id) || 0;
      const bonus = bonusByEmp.get(emp.id) || 0;

      let unpaidLeaveDays = absentByEmp.get(emp.id) || 0;
      for (const ul of unpaidLeaves) {
        if ((ul.employee_id && Number(ul.employee_id) === emp.id) || (!ul.employee_id && emp.user_id && Number(ul.user_id) === emp.user_id)) {
          unpaidLeaveDays += Number(ul.days_count || 0);
        }
      }
      const unpaidDeduction = Number(((unpaidLeaveDays * base) / 22).toFixed(2));
      const otherDed = Number(((dedByEmp.get(emp.id) || 0) + unpaidDeduction).toFixed(2));

      const gross = Number((base + allow + otPay + bonus).toFixed(2));
      const pensionEe = Number((base * 0.07).toFixed(2));
      const pensionEr = Number((base * 0.11).toFixed(2));
      const taxableIncome = Math.max(0, gross - pensionEe);
      const paye = await computeProgressivePaye(taxableIncome);
      const totalEmpDed = Number((paye + pensionEe + otherDed).toFixed(2));
      const net = Math.max(0, Number((gross - totalEmpDed).toFixed(2)));

      totalGross += gross;
      totalDed += totalEmpDed;
      totalNet += net;
      computedLines.push({
        employee_id: emp.id,
        user_id: emp.user_id,
        staff_name: emp.full_name,
        role_code: emp.role_code,
        base_salary: base,
        allowances: allow,
        taxable_allowances: allow,
        overtime_pay: otPay,
        bonus_earnings: bonus,
        pension_employee: pensionEe,
        pension_employer: pensionEr,
        paye_tax: paye,
        other_deductions: otherDed,
        tax_deduction: totalEmpDed,
        net_pay: net,
      });
    }

    const runRes = await execute(
      "INSERT INTO payroll_runs (run_number, pay_month, total_gross, total_deductions, total_net, status, created_by) VALUES (?, ?, ?, ?, ?, 'draft', ?)",
      [runNumber, payMonth, Number(totalGross.toFixed(2)), Number(totalDed.toFixed(2)), Number(totalNet.toFixed(2)), req.user!.id]
    );

    for (const ln of computedLines) {
      await execute(
        `INSERT INTO payroll_items (
          payroll_run_id, user_id, employee_id, staff_name, role_code, base_salary, allowances, taxable_allowances,
          overtime_pay, bonus_earnings, pension_employee, pension_employer, paye_tax, other_deductions, tax_deduction, net_pay, paid_amount, payment_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'unpaid')`,
        [
          runRes.insertId,
          ln.user_id,
          ln.employee_id,
          ln.staff_name,
          ln.role_code,
          ln.base_salary,
          ln.allowances,
          ln.taxable_allowances,
          ln.overtime_pay,
          ln.bonus_earnings,
          ln.pension_employee,
          ln.pension_employer,
          ln.paye_tax,
          ln.other_deductions,
          ln.tax_deduction,
          ln.net_pay,
        ]
      );
    }

    for (const otId of consumedOtIds) {
      await execute('UPDATE hr_overtime SET payroll_run_id = ? WHERE id = ?', [runRes.insertId, otId]);
    }
    await execute("UPDATE hr_monthly_submissions SET status = 'processed' WHERE pay_month = ?", [payMonth]);

    await writeAuditLog({
      user: req.user,
      action: 'hr.payroll.generate',
      entityType: 'payroll_run',
      entityId: runRes.insertId,
      after: { runNumber, payMonth, headcount: computedLines.length, totalGross: Number(totalGross.toFixed(2)), totalNet: Number(totalNet.toFixed(2)) },
      req,
    });

    return { ok: true as const, id: runRes.insertId, runNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.status(201).json(result);
}

router.get(
  '/hr/overview',
  requireAuth,
  requirePermission(
    'hr.manage',
    'hr.attendance.manage',
    'hr.overtime.manage',
    'hr.payroll.submit',
    'hr.leave.request',
    'hr.payroll.verify',
    'hr.payroll.approve',
    'hr.payroll.post',
    'hr.payroll.pay',
    'finance.payroll.generate'
  ),
  async (req: AuthRequest, res: Response) => {
    const isHrManager = hasPermission(req.user!, 'hr.manage', 'hr.attendance.manage', 'hr.overtime.manage', 'hr.payroll.submit');
    const canViewPayroll =
      isHrManager ||
      hasPermission(req.user!, 'hr.payroll.verify', 'hr.payroll.approve', 'hr.payroll.post', 'hr.payroll.pay', 'finance.payroll.generate');

    const leaveRequests = isHrManager
      ? await query(
          `SELECT lr.*,
                  COALESCE(he.full_name, u1.full_name, 'Staff') AS staff_name,
                  he.employee_number,
                  he.department_name,
                  COALESCE((SELECT GROUP_CONCAT(r.code) FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = lr.user_id), 'EMP') AS role_code,
                  u2.full_name AS decided_by_name
           FROM leave_requests lr
           LEFT JOIN hr_employees he ON (he.id = lr.employee_id OR (lr.employee_id IS NULL AND he.user_id = lr.user_id))
           LEFT JOIN users u1 ON u1.id = lr.user_id
           LEFT JOIN users u2 ON u2.id = lr.decided_by
           ORDER BY lr.id DESC LIMIT 120`
        )
      : await query(
          `SELECT lr.*,
                  COALESCE(he.full_name, u1.full_name, 'Staff') AS staff_name,
                  he.employee_number,
                  he.department_name,
                  COALESCE((SELECT GROUP_CONCAT(r.code) FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = lr.user_id), 'EMP') AS role_code,
                  u2.full_name AS decided_by_name
           FROM leave_requests lr
           LEFT JOIN hr_employees he ON (he.id = lr.employee_id OR (lr.employee_id IS NULL AND he.user_id = lr.user_id))
           LEFT JOIN users u1 ON u1.id = lr.user_id
           LEFT JOIN users u2 ON u2.id = lr.decided_by
           WHERE lr.user_id = ?
           ORDER BY lr.id DESC LIMIT 40`,
          [req.user!.id]
        );

    const leaveTypes = await query<{ id: number; code: string; name: string; annual_allowance_days: number; paid: number; description: string | null; active: number }>(
      'SELECT * FROM hr_leave_types WHERE active = 1 ORDER BY id ASC'
    );

    if (!isHrManager && !canViewPayroll) {
      return res.json({
        isHrManager: false,
        canViewPayroll: false,
        employees: [],
        employeeDocuments: [],
        attendance: [],
        leaveTypes,
        leaveBalances: [],
        overtime: [],
        adjustments: [],
        monthlySubmissions: [],
        contracts: [],
        leaveRequests,
        payrollRuns: [],
        staffUsers: [],
        taxBrackets: [],
      });
    }

    const currentYear = String(new Date().getUTCFullYear());
    const [
      employeesRaw,
      employeeDocuments,
      attendance,
      overtime,
      adjustments,
      monthlySubmissions,
      contractsRaw,
      payrollRuns,
      payrollItems,
      staffUsers,
      taxBrackets,
      yearLeaveUsage,
    ] = await Promise.all([
      isHrManager
        ? query<Record<string, unknown>>(
            `SELECT he.*, u.email AS user_email, u.active AS user_active,
                    (SELECT GROUP_CONCAT(r.code) FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = he.user_id) AS role_code,
                    (SELECT COUNT(*) FROM hr_employee_documents doc WHERE doc.employee_id = he.id) AS document_count
             FROM hr_employees he
             LEFT JOIN users u ON u.id = he.user_id
             ORDER BY he.employee_number ASC`
          )
        : Promise.resolve([]),
      isHrManager
        ? query(
            `SELECT doc.*, he.employee_number, he.full_name AS employee_name, u.full_name AS uploaded_by_name
             FROM hr_employee_documents doc
             INNER JOIN hr_employees he ON he.id = doc.employee_id
             LEFT JOIN users u ON u.id = doc.uploaded_by
             ORDER BY doc.id DESC LIMIT 120`
          )
        : Promise.resolve([]),
      isHrManager
        ? query(
            `SELECT att.*, he.employee_number, he.full_name, he.department_name
             FROM hr_attendance att
             INNER JOIN hr_employees he ON he.id = att.employee_id
             ORDER BY att.attendance_date DESC, he.full_name ASC LIMIT 250`
          )
        : Promise.resolve([]),
      isHrManager
        ? query(
            `SELECT ot.*, he.employee_number, he.full_name, he.department_name, u.full_name AS decided_by_name
             FROM hr_overtime ot
             INNER JOIN hr_employees he ON he.id = ot.employee_id
             LEFT JOIN users u ON u.id = ot.decided_by
             ORDER BY ot.overtime_date DESC, ot.id DESC LIMIT 150`
          )
        : Promise.resolve([]),
      isHrManager
        ? query(
            `SELECT adj.*, he.employee_number, he.full_name, he.department_name, u.full_name AS created_by_name
             FROM hr_adjustments adj
             INNER JOIN hr_employees he ON he.id = adj.employee_id
             LEFT JOIN users u ON u.id = adj.created_by
             ORDER BY adj.effective_month DESC, adj.id DESC LIMIT 150`
          )
        : Promise.resolve([]),
      query(
        `SELECT hms.*, u.full_name AS submitted_by_name
         FROM hr_monthly_submissions hms
         LEFT JOIN users u ON u.id = hms.submitted_by
         ORDER BY hms.pay_month DESC LIMIT 24`
      ),
      isHrManager
        ? query<Record<string, unknown>>(
            `SELECT sc.*, u.full_name, u.email, u.specialty, u.active,
                    (SELECT GROUP_CONCAT(r.code) FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id) AS role_code,
                    (SELECT GROUP_CONCAT(r.name) FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id) AS role_name
             FROM staff_contracts sc
             INNER JOIN users u ON u.id = sc.user_id
             ORDER BY sc.employee_code ASC`
          )
        : Promise.resolve([]),
      query<Record<string, unknown>>(
        `SELECT pr.*, je.entry_number AS journal_entry_number, pje.entry_number AS payment_journal_entry_number,
                u.full_name AS created_by_name, uv.full_name AS verified_by_name,
                ua.full_name AS approved_by_name, up.full_name AS paid_by_name
         FROM payroll_runs pr
         LEFT JOIN journal_entries je ON je.id = pr.journal_entry_id
         LEFT JOIN journal_entries pje ON pje.id = pr.payment_journal_entry_id
         LEFT JOIN users u ON u.id = pr.created_by
         LEFT JOIN users uv ON uv.id = pr.verified_by
         LEFT JOIN users ua ON ua.id = pr.approved_by
         LEFT JOIN users up ON up.id = pr.paid_by
         ORDER BY pr.id DESC LIMIT 24`
      ),
      query<Record<string, unknown>>('SELECT * FROM payroll_items ORDER BY id ASC'),
      isHrManager
        ? query(
            `SELECT u.id, u.full_name, u.email,
                    (SELECT GROUP_CONCAT(r.code) FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id) AS role_code,
                    (SELECT GROUP_CONCAT(r.name) FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id) AS role_name
             FROM users u
             WHERE u.active = 1
             ORDER BY u.full_name`
          )
        : Promise.resolve([]),
      query('SELECT * FROM tax_brackets WHERE active = 1 ORDER BY lower_bound ASC'),
      query<{ employee_id: number | null; user_id: number | null; leave_type: string; status: string; days: number }>(
        `SELECT employee_id, user_id, LOWER(leave_type) AS leave_type, status, COALESCE(SUM(days_count), 0) AS days
         FROM leave_requests
         WHERE substr(start_date, 1, 4) = ? AND status IN ('approved','pending')
         GROUP BY employee_id, user_id, LOWER(leave_type), status`,
        [currentYear]
      ),
    ]);

    const nowMs = Date.now();
    const decorateLicence = <T extends Record<string, unknown>>(row: T) => {
      let licenceDaysRemaining: number | null = null;
      if (row.licence_expiry) {
        licenceDaysRemaining = Math.ceil((new Date(String(row.licence_expiry)).getTime() - nowMs) / 86400000);
      }
      return {
        ...row,
        licence_days_remaining: licenceDaysRemaining,
        licence_alert:
          licenceDaysRemaining === null
            ? 'none'
            : licenceDaysRemaining <= 0
              ? 'expired'
              : licenceDaysRemaining <= 60
                ? 'expiring_soon'
                : 'valid',
      };
    };

    const employees = employeesRaw.map(decorateLicence);
    const contracts = contractsRaw.map(decorateLicence);

    const leaveBalances: Array<Record<string, unknown>> = [];
    for (const emp of employeesRaw) {
      if (emp.status !== 'active') continue;
      for (const lt of leaveTypes) {
        if (Number(lt.annual_allowance_days) <= 0) continue;
        let usedDays = 0;
        let pendingDays = 0;
        for (const u of yearLeaveUsage) {
          const matchesEmp = (u.employee_id && Number(u.employee_id) === Number(emp.id)) || (!u.employee_id && emp.user_id && Number(u.user_id) === Number(emp.user_id));
          if (!matchesEmp) continue;
          if (u.leave_type === lt.code.toLowerCase()) {
            if (u.status === 'approved') usedDays += Number(u.days || 0);
            if (u.status === 'pending') pendingDays += Number(u.days || 0);
          }
        }
        leaveBalances.push({
          employee_id: emp.id,
          employee_number: emp.employee_number,
          full_name: emp.full_name,
          department_name: emp.department_name,
          leave_type_code: lt.code,
          leave_type_name: lt.name,
          annual_allowance_days: lt.annual_allowance_days,
          used_days: usedDays,
          pending_days: pendingDays,
          remaining_days: Math.max(0, Number(lt.annual_allowance_days) - usedDays),
        });
      }
    }

    const itemsByRun = new Map<number, Record<string, unknown>[]>();
    for (const pi of payrollItems) {
      const k = Number(pi.payroll_run_id);
      if (!itemsByRun.has(k)) itemsByRun.set(k, []);
      itemsByRun.get(k)!.push(pi);
    }
    for (const run of payrollRuns) {
      run.items = itemsByRun.get(Number(run.id)) || [];
    }

    res.json({
      isHrManager,
      canViewPayroll,
      employees,
      employeeDocuments,
      attendance,
      leaveTypes,
      leaveBalances,
      overtime,
      adjustments,
      monthlySubmissions,
      contracts,
      leaveRequests,
      payrollRuns,
      staffUsers,
      taxBrackets,
    });
  }
);

router.get('/hr/my-payslips', requireAuth, requirePermission('hr.payslip.own', 'hr.leave.request'), async (req: AuthRequest, res: Response) => {
  const payslips = await query(
    `SELECT pi.*, pr.run_number, pr.pay_month, pr.status AS run_status, pr.posted_at, pr.paid_at,
            COALESCE(he.employee_number, sc.employee_code) AS employee_code,
            COALESCE(he.department_name, sc.department_name) AS department_name
     FROM payroll_items pi
     INNER JOIN payroll_runs pr ON pr.id = pi.payroll_run_id
     LEFT JOIN hr_employees he ON (he.id = pi.employee_id OR he.user_id = pi.user_id)
     LEFT JOIN staff_contracts sc ON sc.user_id = pi.user_id
     WHERE pi.user_id = ? AND pr.status IN ('approved','posted','partially_paid','paid')
     ORDER BY pr.pay_month DESC, pr.id DESC LIMIT 24`,
    [req.user!.id]
  );
  res.json({ payslips });
});

router.post('/hr/employees', requireAuth, requirePermission('hr.manage'), async (req: AuthRequest, res: Response) => {
  const {
    user_id,
    employee_number,
    full_name,
    gender = 'unspecified',
    phone,
    email,
    address,
    emergency_contact_name,
    emergency_contact_phone,
    department_name,
    job_position = 'Clinic Staff',
    employment_type = 'full_time',
    hire_date,
    contract_start,
    contract_end,
    basic_salary,
    housing_allowance = 0,
    licence_number,
    licence_expiry,
  } = req.body || {};

  if (!full_name?.trim() || !department_name?.trim() || Number(basic_salary) <= 0) {
    return res.status(400).json({ error: 'Full name, department, and positive basic salary are required.' });
  }

  const todayStr = await getClinicToday();
  const hDate = hire_date || contract_start || todayStr;
  const cStart = contract_start || hire_date || todayStr;
  const empNum = employee_number?.trim() ? employee_number.trim().toUpperCase() : await nextSequence('EMP');

  const dupCode = await queryOne('SELECT id FROM hr_employees WHERE employee_number = ?', [empNum]);
  if (dupCode) return res.status(409).json({ error: `Employee number ${empNum} already exists.` });
  if (user_id) {
    const dupUser = await queryOne('SELECT id FROM hr_employees WHERE user_id = ?', [Number(user_id)]);
    if (dupUser) return res.status(409).json({ error: 'Selected system user is already linked to another employee profile.' });
  }

  const ins = await execute(
    `INSERT INTO hr_employees (
      employee_number, user_id, full_name, gender, phone, email, address,
      emergency_contact_name, emergency_contact_phone, department_name, job_position,
      employment_type, hire_date, contract_start, contract_end, basic_salary, housing_allowance,
      licence_number, licence_expiry, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
    [
      empNum,
      user_id ? Number(user_id) : null,
      full_name.trim(),
      gender,
      phone?.trim() || null,
      email?.trim() || null,
      address?.trim() || null,
      emergency_contact_name?.trim() || null,
      emergency_contact_phone?.trim() || null,
      department_name.trim(),
      job_position.trim(),
      employment_type,
      hDate,
      cStart,
      contract_end || null,
      Number(basic_salary),
      Number(housing_allowance || 0),
      licence_number?.trim() || null,
      licence_expiry || null,
    ]
  );

  if (user_id) {
    const sc = await queryOne<{ id: number }>('SELECT id FROM staff_contracts WHERE user_id = ?', [Number(user_id)]);
    if (sc) {
      await execute(
        `UPDATE staff_contracts SET employee_code = ?, department_name = ?, contract_type = ?, base_salary = ?, housing_allowance = ?, licence_number = ?, licence_expiry = ?, contract_start = ?, contract_end = ?, status = 'active', updated_at = ? WHERE id = ?`,
        [empNum, department_name.trim(), employment_type, Number(basic_salary), Number(housing_allowance || 0), licence_number?.trim() || null, licence_expiry || null, cStart, contract_end || null, nowSql(), sc.id]
      );
    } else {
      await execute(
        `INSERT INTO staff_contracts (user_id, employee_code, department_name, contract_type, base_salary, housing_allowance, licence_number, licence_expiry, contract_start, contract_end, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
        [Number(user_id), empNum, department_name.trim(), employment_type, Number(basic_salary), Number(housing_allowance || 0), licence_number?.trim() || null, licence_expiry || null, cStart, contract_end || null]
      );
    }
  }

  await writeAuditLog({
    user: req.user,
    action: 'hr.employee.create',
    entityType: 'hr_employee',
    entityId: ins.insertId,
    after: { employee_number: empNum, full_name, department_name, job_position, basic_salary },
    req,
  });
  res.status(201).json({ id: ins.insertId, employee_number: empNum });
});

router.put('/hr/employees/:id', requireAuth, requirePermission('hr.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const existing = await queryOne<{ id: number; user_id: number | null; employee_number: string }>('SELECT id, user_id, employee_number FROM hr_employees WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Employee not found.' });
  if (isOwnEmployeeRecord(req.user!, existing)) {
    return res.status(403).json({ error: 'Segregation of duties: HR records, salary, attendance and pay adjustments for yourself must be entered by another HR user.' });
  }

  const b = req.body || {};
  await execute(
    `UPDATE hr_employees SET
       full_name = COALESCE(?, full_name),
       gender = COALESCE(?, gender),
       phone = COALESCE(?, phone),
       email = COALESCE(?, email),
       address = COALESCE(?, address),
       emergency_contact_name = COALESCE(?, emergency_contact_name),
       emergency_contact_phone = COALESCE(?, emergency_contact_phone),
       department_name = COALESCE(?, department_name),
       job_position = COALESCE(?, job_position),
       employment_type = COALESCE(?, employment_type),
       contract_start = COALESCE(?, contract_start),
       contract_end = ?,
       basic_salary = COALESCE(?, basic_salary),
       housing_allowance = COALESCE(?, housing_allowance),
       licence_number = ?,
       licence_expiry = ?,
       updated_at = ?
     WHERE id = ?`,
    [
      b.full_name?.trim() || null,
      b.gender || null,
      b.phone !== undefined ? (b.phone?.trim() || null) : null,
      b.email !== undefined ? (b.email?.trim() || null) : null,
      b.address !== undefined ? (b.address?.trim() || null) : null,
      b.emergency_contact_name !== undefined ? (b.emergency_contact_name?.trim() || null) : null,
      b.emergency_contact_phone !== undefined ? (b.emergency_contact_phone?.trim() || null) : null,
      b.department_name?.trim() || null,
      b.job_position?.trim() || null,
      b.employment_type || null,
      b.contract_start || null,
      b.contract_end !== undefined ? (b.contract_end || null) : null,
      b.basic_salary !== undefined ? Number(b.basic_salary) : null,
      b.housing_allowance !== undefined ? Number(b.housing_allowance) : null,
      b.licence_number !== undefined ? (b.licence_number?.trim() || null) : null,
      b.licence_expiry !== undefined ? (b.licence_expiry || null) : null,
      nowSql(),
      id,
    ]
  );

  if (existing.user_id) {
    await execute(
      `UPDATE staff_contracts SET
         department_name = COALESCE(?, department_name),
         contract_type = COALESCE(?, contract_type),
         base_salary = COALESCE(?, base_salary),
         housing_allowance = COALESCE(?, housing_allowance),
         licence_number = ?,
         licence_expiry = ?,
         contract_start = COALESCE(?, contract_start),
         contract_end = ?,
         updated_at = ?
       WHERE user_id = ?`,
      [
        b.department_name?.trim() || null,
        b.employment_type || null,
        b.basic_salary !== undefined ? Number(b.basic_salary) : null,
        b.housing_allowance !== undefined ? Number(b.housing_allowance) : null,
        b.licence_number !== undefined ? (b.licence_number?.trim() || null) : null,
        b.licence_expiry !== undefined ? (b.licence_expiry || null) : null,
        b.contract_start || null,
        b.contract_end !== undefined ? (b.contract_end || null) : null,
        nowSql(),
        existing.user_id,
      ]
    );
  }

  await writeAuditLog({
    user: req.user,
    action: 'hr.employee.update',
    entityType: 'hr_employee',
    entityId: id,
    after: b,
    req,
  });
  res.json({ ok: true });
});

router.patch('/hr/employees/:id/status', requireAuth, requirePermission('hr.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const { status, reason } = req.body || {};
  const nextStatus = String(status || '').trim().toLowerCase();
  if (!['active', 'inactive', 'resigned', 'terminated'].includes(nextStatus)) {
    return res.status(400).json({ error: 'Status must be active, inactive, resigned, or terminated.' });
  }
  const emp = await queryOne<{ id: number; user_id: number | null; employee_number: string; full_name: string; status: string }>(
    'SELECT id, user_id, employee_number, full_name, status FROM hr_employees WHERE id = ?',
    [id]
  );
  if (!emp) return res.status(404).json({ error: 'Employee not found.' });
  if (isOwnEmployeeRecord(req.user!, emp)) {
    return res.status(403).json({ error: 'Segregation of duties: HR records, salary, attendance and pay adjustments for yourself must be entered by another HR user.' });
  }
  if ((nextStatus === 'terminated' || nextStatus === 'resigned') && !reason?.trim()) {
    return res.status(400).json({ error: `Formal reason is required when marking an employee as ${nextStatus}.` });
  }

  const isOffboarded = nextStatus === 'inactive' || nextStatus === 'resigned' || nextStatus === 'terminated';
  const termDate = nextStatus === 'terminated' || nextStatus === 'resigned' ? await getClinicToday() : null;

  // Non-destructive offboarding: find linked system accounts, revoke sessions, and deactivate on any offboarded status without deleting clinical/financial/audit history
  const linkedUsers = await query<{ id: number; email: string }>(
    'SELECT id, email FROM users WHERE employee_id = ? OR id = ?',
    [id, emp.user_id || -1]
  );

  // Re-hire safeguard: keep access_review_required = 1 when transitioning back to 'active' if linked user accounts exist
  const requiresAccessReview = isOffboarded ? 1 : linkedUsers.length > 0 && emp.status !== 'active' ? 1 : 0;

  await execute(
    'UPDATE hr_employees SET status = ?, terminated_at = ?, termination_reason = ?, access_review_required = ?, updated_at = ? WHERE id = ?',
    [nextStatus, termDate, reason?.trim() || null, requiresAccessReview, nowSql(), id]
  );

  let totalRevokedSessions = 0;
  for (const lu of linkedUsers) {
    await execute('UPDATE staff_contracts SET status = ?, updated_at = ? WHERE user_id = ?', [
      nextStatus === 'active' ? 'active' : 'terminated',
      nowSql(),
      lu.id,
    ]);
    if (isOffboarded) {
      await execute("UPDATE users SET active = 0, status = 'inactive', updated_at = ? WHERE id = ?", [nowSql(), lu.id]);
      totalRevokedSessions += await revokeAllUserSessions(lu.id, req.user!.id);
    }
    // Note: when nextStatus === 'active' (re-hire), linked user accounts remain inactive until explicitly reviewed & activated by System Administration.
  }

  if (isOffboarded && linkedUsers.length > 0) {
    await createNotification({
      targetRole: 'ADM',
      title: 'Access Review Required: HR Offboarding',
      message: `HR marked ${emp.employee_number} (${emp.full_name}) as ${nextStatus}. ${linkedUsers.length} linked account(s) deactivated and ${totalRevokedSessions} active session(s) revoked.`,
      severity: 'warning',
      entityType: 'hr_employee',
      entityId: id,
    });
  } else if (nextStatus === 'active' && emp.status !== 'active' && linkedUsers.length > 0) {
    await createNotification({
      targetRole: 'ADM',
      title: 'Re-Hired Staff Access Review Required',
      message: `HR reactivated ${emp.employee_number} (${emp.full_name}). Linked user account(s) remain disabled pending explicit Administrator review and reactivation.`,
      severity: 'warning',
      entityType: 'hr_employee',
      entityId: id,
    });
    await writeAuditLog({
      user: req.user,
      action: 'hr.employee.rehired_pending_admin_review',
      entityType: 'hr_employee',
      entityId: id,
      before: { status: emp.status },
      after: { status: nextStatus, linkedUsers: linkedUsers.map((u) => u.id), userAccountsKeptInactive: true },
      reason: reason?.trim() || null,
      req,
    });
  }

  await writeAuditLog({
    user: req.user,
    action: `hr.employee.${nextStatus}`,
    entityType: 'hr_employee',
    entityId: id,
    before: { status: emp.status },
    after: {
      status: nextStatus,
      terminated_at: termDate,
      access_review_required: Boolean(requiresAccessReview),
      linkedUsers: linkedUsers.map((u) => u.id),
      revokedSessions: totalRevokedSessions,
    },
    reason: reason?.trim() || null,
    req,
  });
  res.json({ ok: true, status: nextStatus, accessReviewRequired: Boolean(requiresAccessReview), revokedSessions: totalRevokedSessions });
});

router.post('/hr/employees/:id/documents', requireAuth, requirePermission('hr.manage'), async (req: AuthRequest, res: Response) => {
  const empId = Number(req.params.id);
  const { doc_type = 'contract', title, file_ref, expiry_date, notes } = req.body || {};
  if (!title?.trim()) return res.status(400).json({ error: 'Document title is required.' });
  const emp = await queryOne('SELECT id FROM hr_employees WHERE id = ?', [empId]);
  if (!emp) return res.status(404).json({ error: 'Employee not found.' });

  const ins = await execute(
    'INSERT INTO hr_employee_documents (employee_id, doc_type, title, file_ref, expiry_date, notes, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [empId, doc_type, title.trim(), file_ref?.trim() || null, expiry_date || null, notes?.trim() || null, req.user!.id]
  );
  await writeAuditLog({
    user: req.user,
    action: 'hr.employee.document.add',
    entityType: 'hr_employee_document',
    entityId: ins.insertId,
    after: { employee_id: empId, doc_type, title },
    req,
  });
  res.status(201).json({ id: ins.insertId });
});

router.delete('/hr/documents/:docId', requireAuth, requirePermission('hr.manage'), async (req: AuthRequest, res: Response) => {
  const docId = Number(req.params.docId);
  const doc = await queryOne('SELECT * FROM hr_employee_documents WHERE id = ?', [docId]);
  if (!doc) return res.status(404).json({ error: 'Document not found.' });
  await execute('DELETE FROM hr_employee_documents WHERE id = ?', [docId]);
  await writeAuditLog({ user: req.user, action: 'hr.employee.document.delete', entityType: 'hr_employee_document', entityId: docId, before: doc, req });
  res.json({ ok: true });
});

router.post('/hr/attendance', requireAuth, requirePermission('hr.attendance.manage', 'hr.manage'), async (req: AuthRequest, res: Response) => {
  const { employee_id, attendance_date, check_in, check_out, status, hours_worked, notes } = req.body || {};
  if (!employee_id || !attendance_date) {
    return res.status(400).json({ error: 'Employee and attendance date are required.' });
  }
  const emp = await queryOne<{ id: number; user_id: number | null }>('SELECT id, user_id FROM hr_employees WHERE id = ?', [Number(employee_id)]);
  if (!emp) return res.status(404).json({ error: 'Employee not found.' });

  if (isOwnEmployeeRecord(req.user!, emp)) {
    return res.status(403).json({ error: 'Segregation of duties: HR records, salary, attendance and pay adjustments for yourself must be entered by another HR user.' });
  }
  const metrics = computeAttendanceMetrics(check_in, check_out);
  const finalHours = hours_worked !== undefined && hours_worked !== '' ? Number(hours_worked) : metrics.hoursWorked;
  const derivedStatus =
    status && ['present', 'late', 'early_departure', 'absent', 'on_leave'].includes(status)
      ? status
      : metrics.lateMinutes > 0
        ? 'late'
        : metrics.earlyLeaveMinutes > 0
          ? 'early_departure'
          : 'present';

  const existing = await queryOne<{ id: number }>('SELECT id FROM hr_attendance WHERE employee_id = ? AND attendance_date = ?', [emp.id, attendance_date]);
  if (existing) {
    await execute(
      `UPDATE hr_attendance
       SET check_in = ?, check_out = ?, hours_worked = ?, status = ?, late_minutes = ?, early_leave_minutes = ?, notes = ?, updated_by = ?, updated_at = ?
       WHERE id = ?`,
      [check_in || null, check_out || null, finalHours, derivedStatus, metrics.lateMinutes, metrics.earlyLeaveMinutes, notes?.trim() || null, req.user!.id, nowSql(), existing.id]
    );
    await writeAuditLog({
      user: req.user,
      action: 'hr.attendance.update',
      entityType: 'hr_attendance',
      entityId: existing.id,
      after: { employee_id: emp.id, attendance_date, status: derivedStatus, hours_worked: finalHours },
      req,
    });
    return res.json({ id: existing.id, updated: true, status: derivedStatus, hours_worked: finalHours });
  }

  const ins = await execute(
    `INSERT INTO hr_attendance (employee_id, user_id, attendance_date, check_in, check_out, hours_worked, status, late_minutes, early_leave_minutes, notes, recorded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [emp.id, emp.user_id, attendance_date, check_in || null, check_out || null, finalHours, derivedStatus, metrics.lateMinutes, metrics.earlyLeaveMinutes, notes?.trim() || null, req.user!.id]
  );
  await writeAuditLog({
    user: req.user,
    action: 'hr.attendance.record',
    entityType: 'hr_attendance',
    entityId: ins.insertId,
    after: { employee_id: emp.id, attendance_date, status: derivedStatus, hours_worked: finalHours },
    req,
  });
  res.status(201).json({ id: ins.insertId, status: derivedStatus, hours_worked: finalHours });
});

router.put('/hr/attendance/:id', requireAuth, requirePermission('hr.attendance.manage', 'hr.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const prev = await queryOne('SELECT * FROM hr_attendance WHERE id = ?', [id]);
  if (!prev) return res.status(404).json({ error: 'Attendance record not found.' });
  if (isOwnEmployeeRecord(req.user!, { id: Number((prev as { employee_id?: number }).employee_id || 0), user_id: ((prev as { user_id?: number | null }).user_id ?? null) })) {
    return res.status(403).json({ error: 'Segregation of duties: HR records, salary, attendance and pay adjustments for yourself must be entered by another HR user.' });
  }
  const { check_in, check_out, status, hours_worked, notes } = req.body || {};
  const metrics = computeAttendanceMetrics(check_in, check_out);
  const finalHours = hours_worked !== undefined && hours_worked !== '' ? Number(hours_worked) : metrics.hoursWorked;
  await execute(
    `UPDATE hr_attendance SET check_in = ?, check_out = ?, hours_worked = ?, status = ?, late_minutes = ?, early_leave_minutes = ?, notes = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
    [check_in || null, check_out || null, finalHours, status || 'present', metrics.lateMinutes, metrics.earlyLeaveMinutes, notes?.trim() || null, req.user!.id, nowSql(), id]
  );
  await writeAuditLog({ user: req.user, action: 'hr.attendance.correct', entityType: 'hr_attendance', entityId: id, before: prev, after: { check_in, check_out, status, hours_worked: finalHours, notes }, req });
  res.json({ ok: true });
});

router.post('/hr/leave-types', requireAuth, requirePermission('hr.manage'), async (req: AuthRequest, res: Response) => {
  const { code, name, annual_allowance_days = 0, paid = true, description } = req.body || {};
  const cleanCode = String(code || '').trim().toLowerCase();
  if (!cleanCode || !name?.trim()) return res.status(400).json({ error: 'Code and name are required.' });
  const existing = await queryOne<{ id: number }>('SELECT id FROM hr_leave_types WHERE code = ?', [cleanCode]);
  if (existing) {
    await execute(
      'UPDATE hr_leave_types SET name = ?, annual_allowance_days = ?, paid = ?, description = ?, active = 1 WHERE id = ?',
      [name.trim(), Number(annual_allowance_days || 0), paid ? 1 : 0, description?.trim() || null, existing.id]
    );
    return res.json({ id: existing.id, updated: true });
  }
  const ins = await execute(
    'INSERT INTO hr_leave_types (code, name, annual_allowance_days, paid, description, active) VALUES (?, ?, ?, ?, ?, 1)',
    [cleanCode, name.trim(), Number(annual_allowance_days || 0), paid ? 1 : 0, description?.trim() || null]
  );
  res.status(201).json({ id: ins.insertId });
});

router.post('/hr/contracts', requireAuth, requirePermission('hr.manage'), async (req: AuthRequest, res: Response) => {
  const { user_id, employee_code, department_name, contract_type = 'full_time', base_salary, housing_allowance = 0, licence_number, licence_expiry, contract_start, contract_end } = req.body || {};
  if (!user_id || !employee_code?.trim() || !department_name?.trim() || Number(base_salary) <= 0 || !contract_start) {
    return res.status(400).json({ error: 'Staff member, employee code, department, positive base salary, and start date are required.' });
  }
  if (Number(user_id) === req.user!.id) {
    return res.status(403).json({ error: 'Segregation of duties: your own contract and salary must be entered by another HR user.' });
  }

  const existing = await queryOne<{ id: number }>('SELECT id FROM staff_contracts WHERE user_id = ?', [Number(user_id)]);
  if (existing) {
    await execute(
      `UPDATE staff_contracts SET employee_code = ?, department_name = ?, contract_type = ?, base_salary = ?, housing_allowance = ?, licence_number = ?, licence_expiry = ?, contract_start = ?, contract_end = ?, updated_at = ? WHERE id = ?`,
      [employee_code.trim(), department_name.trim(), contract_type, Number(base_salary), Number(housing_allowance || 0), licence_number || null, licence_expiry || null, contract_start, contract_end || null, nowSql(), existing.id]
    );
    await execute(
      `UPDATE hr_employees SET employee_number = ?, department_name = ?, employment_type = ?, basic_salary = ?, housing_allowance = ?, licence_number = ?, licence_expiry = ?, contract_start = ?, contract_end = ?, updated_at = ? WHERE user_id = ?`,
      [employee_code.trim(), department_name.trim(), contract_type, Number(base_salary), Number(housing_allowance || 0), licence_number || null, licence_expiry || null, contract_start, contract_end || null, nowSql(), Number(user_id)]
    );
    await writeAuditLog({
      user: req.user,
      action: 'hr.contract.update',
      entityType: 'staff_contract',
      entityId: existing.id,
      after: { employee_code, base_salary, licence_expiry, contract_end },
      req,
    });
    return res.json({ id: existing.id, updated: true });
  }

  const inserted = await execute(
    `INSERT INTO staff_contracts (user_id, employee_code, department_name, contract_type, base_salary, housing_allowance, licence_number, licence_expiry, contract_start, contract_end, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
    [Number(user_id), employee_code.trim(), department_name.trim(), contract_type, Number(base_salary), Number(housing_allowance || 0), licence_number || null, licence_expiry || null, contract_start, contract_end || null]
  );
  await writeAuditLog({
    user: req.user,
    action: 'hr.contract.create',
    entityType: 'staff_contract',
    entityId: inserted.insertId,
    after: { user_id, employee_code, base_salary },
    req,
  });
  res.status(201).json({ id: inserted.insertId });
});

router.post('/hr/leave', requireAuth, requirePermission('hr.leave.request', 'hr.manage'), async (req: AuthRequest, res: Response) => {
  const { user_id, employee_id, leave_type = 'annual', start_date, end_date, reason } = req.body || {};
  if (!start_date || !end_date || !reason?.trim()) {
    return res.status(400).json({ error: 'Start date, end date, and reason are required.' });
  }
  const sMs = new Date(start_date).getTime();
  const eMs = new Date(end_date).getTime();
  if (Number.isNaN(sMs) || Number.isNaN(eMs) || eMs < sMs) {
    return res.status(400).json({ error: 'End date must be on or after start date.' });
  }
  const daysCount = Math.max(1, Math.round((eMs - sMs) / 86400000) + 1);
  if (daysCount > 90) {
    return res.status(400).json({ error: 'Single leave request cannot exceed 90 days.' });
  }

  let resolvedEmpId: number | null = null;
  let resolvedUserId: number | null = req.user!.id;
  if (hasPermission(req.user!, 'hr.manage') && employee_id) {
    const emp = await queryOne<{ id: number; user_id: number | null }>('SELECT id, user_id FROM hr_employees WHERE id = ?', [Number(employee_id)]);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });
    resolvedEmpId = emp.id;
    resolvedUserId = emp.user_id ?? null;
  } else if (hasPermission(req.user!, 'hr.manage') && user_id) {
    resolvedUserId = Number(user_id);
    const emp = await queryOne<{ id: number }>('SELECT id FROM hr_employees WHERE user_id = ?', [resolvedUserId]);
    resolvedEmpId = emp?.id ?? null;
  } else {
    const emp = await queryOne<{ id: number }>('SELECT id FROM hr_employees WHERE user_id = ?', [req.user!.id]);
    resolvedEmpId = emp?.id ?? null;
  }

  const inserted = await execute(
    "INSERT INTO leave_requests (user_id, employee_id, leave_type, start_date, end_date, days_count, reason, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')",
    [resolvedUserId, resolvedEmpId, String(leave_type).toLowerCase(), start_date, end_date, daysCount, reason.trim()]
  );
  await createNotification({
    targetRole: 'HRO',
    title: 'New Staff Leave Request',
    message: `${req.user!.fullName} submitted a ${daysCount}-day ${leave_type} leave request (${start_date} to ${end_date}).`,
    severity: 'info',
    entityType: 'leave_request',
    entityId: inserted.insertId,
  });
  await writeAuditLog({
    user: req.user,
    action: 'hr.leave.request',
    entityType: 'leave_request',
    entityId: inserted.insertId,
    after: { resolvedUserId, resolvedEmpId, leave_type, start_date, end_date, daysCount },
    req,
  });
  res.status(201).json({ id: inserted.insertId, daysCount });
});

router.post('/hr/leave/:id/decide', requireAuth, requirePermission('hr.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const { decision, decision_note } = req.body || {};
  if (!['approved', 'rejected', 'cancelled'].includes(decision)) {
    return res.status(400).json({ error: 'Decision must be approved, rejected, or cancelled.' });
  }
  if (decision === 'rejected' && !decision_note?.trim()) {
    return res.status(400).json({ error: 'A formal rejection reason is required.' });
  }

  const result = await withTransaction(async () => {
    const lr = await queryOne<{ id: number; user_id: number | null; employee_id: number | null; start_date: string; end_date: string; leave_type: string; status: string }>(
      'SELECT * FROM leave_requests WHERE id = ?',
      [id]
    );
    if (!lr) return { ok: false as const, error: 'Leave request not found', httpStatus: 404 };

    if (decision === 'cancelled') {
      if (!['pending', 'approved'].includes(lr.status)) {
        return { ok: false as const, error: 'Only pending or approved leave can be cancelled.', httpStatus: 409 };
      }
      await execute('UPDATE leave_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?', [
        'cancelled',
        req.user!.id,
        nowSql(),
        decision_note?.trim() || null,
        id,
      ]);
      await execute('DELETE FROM doctor_blocks WHERE source_leave_id = ?', [id]);
      await writeAuditLog({
        user: req.user,
        action: 'hr.leave.cancelled',
        entityType: 'leave_request',
        entityId: id,
        reason: decision_note?.trim() || null,
        req,
      });
      return { ok: true as const, decision: 'cancelled', blocksCreated: 0, conflictingAppointments: [] };
    }

    if (lr.status !== 'pending') return { ok: false as const, error: 'Leave request already decided.', httpStatus: 409 };
    if (lr.user_id) {
      assertDifferentUser(req.user!.id, lr.user_id, 'approve or reject your own leave request');
    }

    await execute('UPDATE leave_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?', [
      decision,
      req.user!.id,
      nowSql(),
      decision_note?.trim() || null,
      id,
    ]);

    let blocksCreated = 0;
    let conflictingAppointments: Array<{ id: number; appointment_date: string; start_time: string }> = [];
    if (decision === 'approved' && lr.user_id) {
      const isDoc = await queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? AND r.code = 'DOC'`,
        [lr.user_id]
      );
      if (Number(isDoc?.cnt || 0) > 0) {
        const start = new Date(`${lr.start_date}T00:00:00Z`);
        const end = new Date(`${lr.end_date}T00:00:00Z`);
        for (let d = new Date(start); d <= end && blocksCreated < 90; d.setUTCDate(d.getUTCDate() + 1)) {
          const dateStr = d.toISOString().slice(0, 10);
          await execute(
            "INSERT INTO doctor_blocks (doctor_id, block_date, start_time, end_time, block_type, reason, source_leave_id, created_by) VALUES (?, ?, '08:00', '17:00', 'leave', ?, ?, ?)",
            [lr.user_id, dateStr, `Approved ${lr.leave_type} leave`, id, req.user!.id]
          );
          blocksCreated++;
        }
        conflictingAppointments = await query<{ id: number; appointment_date: string; start_time: string }>(
          `SELECT id, appointment_date, start_time FROM appointments
           WHERE doctor_id = ? AND appointment_date BETWEEN ? AND ? AND status IN ('scheduled','checked_in')`,
          [lr.user_id, lr.start_date, lr.end_date]
        );
        if (conflictingAppointments.length > 0) {
          await createNotification({
            targetRole: 'REC',
            title: 'Reschedule Needed: Clinician Leave Approved',
            message: `${conflictingAppointments.length} appointment(s) overlap approved leave (${lr.start_date} – ${lr.end_date}).`,
            severity: 'warning',
            entityType: 'leave_request',
            entityId: id,
          });
        }
      }
    }

    await writeAuditLog({
      user: req.user,
      action: `hr.leave.${decision}`,
      entityType: 'leave_request',
      entityId: id,
      after: { decision, blocksCreated, conflictingCount: conflictingAppointments.length },
      reason: decision_note?.trim() || null,
      req,
    });
    return { ok: true as const, decision, blocksCreated, conflictingAppointments };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(result);
});

router.post('/hr/overtime', requireAuth, requirePermission('hr.overtime.manage', 'hr.manage'), async (req: AuthRequest, res: Response) => {
  const { employee_id, overtime_date, hours, day_type = 'regular', rate_multiplier, reason } = req.body || {};
  const hrs = Number(hours || 0);
  if (!employee_id || !overtime_date || hrs <= 0 || !reason?.trim()) {
    return res.status(400).json({ error: 'Employee, overtime date, positive hours, and reason are required.' });
  }
  const emp = await queryOne<{ id: number; user_id: number | null; basic_salary: number }>('SELECT id, user_id, basic_salary FROM hr_employees WHERE id = ?', [Number(employee_id)]);
  if (!emp) return res.status(404).json({ error: 'Employee not found.' });

  const defaultMult = day_type === 'holiday' ? 2.5 : day_type === 'weekend' ? 2.0 : 1.5;
  const mult = Number(rate_multiplier || defaultMult);
  const hourlyRate = Number((Number(emp.basic_salary) / 160).toFixed(2));
  const amount = Number((hrs * hourlyRate * mult).toFixed(2));

  const ins = await execute(
    `INSERT INTO hr_overtime (employee_id, user_id, overtime_date, hours, day_type, rate_multiplier, hourly_rate_snapshot, computed_amount, reason, status, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [emp.id, emp.user_id, overtime_date, hrs, day_type, mult, hourlyRate, amount, reason.trim(), req.user!.id]
  );
  await writeAuditLog({
    user: req.user,
    action: 'hr.overtime.create',
    entityType: 'hr_overtime',
    entityId: ins.insertId,
    after: { employee_id: emp.id, overtime_date, hours: hrs, day_type, mult, computed_amount: amount },
    req,
  });
  res.status(201).json({ id: ins.insertId, computed_amount: amount });
});

router.post('/hr/overtime/:id/decide', requireAuth, requirePermission('hr.overtime.manage', 'hr.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const { decision, decision_note } = req.body || {};
  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ error: 'Decision must be approved or rejected.' });
  }
  const ot = await queryOne<{ id: number; user_id: number | null; created_by: number | null; status: string }>(
    'SELECT id, user_id, created_by, status FROM hr_overtime WHERE id = ?',
    [id]
  );
  if (!ot) return res.status(404).json({ error: 'Overtime record not found.' });
  if (ot.status !== 'pending') return res.status(409).json({ error: 'Overtime record already decided.' });
  if ((ot.user_id && Number(ot.user_id) === req.user!.id) || (ot.created_by && Number(ot.created_by) === req.user!.id)) {
    return res.status(403).json({ error: 'Segregation of duties violation: cannot approve or reject your own or self-entered overtime.' });
  }

  await execute('UPDATE hr_overtime SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?', [
    decision,
    req.user!.id,
    nowSql(),
    decision_note?.trim() || null,
    id,
  ]);
  await writeAuditLog({ user: req.user, action: `hr.overtime.${decision}`, entityType: 'hr_overtime', entityId: id, reason: decision_note || null, req });
  res.json({ ok: true, status: decision });
});

router.post('/hr/adjustments', requireAuth, requirePermission('hr.manage', 'hr.payroll.submit'), async (req: AuthRequest, res: Response) => {
  const { employee_id, adjustment_type, category, description, amount, effective_month, effective_date, recurring = false } = req.body || {};
  const amt = Number(Number(amount || 0).toFixed(2));
  if (!employee_id || !['earning', 'deduction'].includes(String(adjustment_type)) || !category?.trim() || !description?.trim() || amt <= 0) {
    return res.status(400).json({ error: 'Employee, type (earning/deduction), category, description, and positive amount are required.' });
  }
  const emp = await queryOne<{ id: number; user_id: number | null }>('SELECT id, user_id FROM hr_employees WHERE id = ?', [Number(employee_id)]);
  if (!emp) return res.status(404).json({ error: 'Employee not found.' });
  if (isOwnEmployeeRecord(req.user!, emp)) {
    return res.status(403).json({ error: 'Segregation of duties: HR records, salary, attendance and pay adjustments for yourself must be entered by another HR user.' });
  }
  const effDate = effective_date || (await getClinicToday());
  const effMonth = effective_month || effDate.slice(0, 7);

  const ins = await execute(
    `INSERT INTO hr_adjustments (employee_id, user_id, adjustment_type, category, description, amount, effective_month, effective_date, recurring, status, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
    [emp.id, emp.user_id, adjustment_type, category.trim(), description.trim(), amt, effMonth, effDate, recurring ? 1 : 0, req.user!.id]
  );
  await writeAuditLog({
    user: req.user,
    action: 'hr.adjustment.create',
    entityType: 'hr_adjustment',
    entityId: ins.insertId,
    after: { employee_id: emp.id, adjustment_type, category, amount: amt, effective_month: effMonth, recurring },
    req,
  });
  res.status(201).json({ id: ins.insertId });
});

router.patch('/hr/adjustments/:id/cancel', requireAuth, requirePermission('hr.manage', 'hr.payroll.submit'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  await execute("UPDATE hr_adjustments SET status = 'cancelled' WHERE id = ?", [id]);
  await writeAuditLog({ user: req.user, action: 'hr.adjustment.cancel', entityType: 'hr_adjustment', entityId: id, req });
  res.json({ ok: true });
});

router.post('/hr/payroll-inputs/submit', requireAuth, requirePermission('hr.payroll.submit', 'hr.manage'), async (req: AuthRequest, res: Response) => {
  const payMonth = String(req.body?.pay_month || new Date().toISOString().slice(0, 7));
  const notes = req.body?.notes ? String(req.body.notes).trim() : null;
  if (!/^\d{4}-\d{2}$/.test(payMonth)) {
    return res.status(400).json({ error: 'pay_month must be formatted as YYYY-MM.' });
  }
  const monthStart = `${payMonth}-01`;
  const [yr, mo] = payMonth.split('-').map(Number);
  const monthEnd = new Date(Date.UTC(yr, mo, 0)).toISOString().slice(0, 10);

  const [emps, attSum, otSum, adjEarn, adjDed] = await Promise.all([
    queryOne<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM hr_employees WHERE status = 'active' AND contract_start <= ? AND (contract_end IS NULL OR contract_end >= ?)",
      [monthEnd, monthStart]
    ),
    queryOne<{ hrs: number }>(
      'SELECT COALESCE(SUM(hours_worked), 0) AS hrs FROM hr_attendance WHERE substr(attendance_date, 1, 7) = ?',
      [payMonth]
    ),
    queryOne<{ amt: number }>(
      "SELECT COALESCE(SUM(computed_amount), 0) AS amt FROM hr_overtime WHERE status = 'approved' AND substr(overtime_date, 1, 7) = ?",
      [payMonth]
    ),
    queryOne<{ amt: number }>(
      "SELECT COALESCE(SUM(amount), 0) AS amt FROM hr_adjustments WHERE status = 'active' AND adjustment_type = 'earning' AND (effective_month = ? OR recurring = 1)",
      [payMonth]
    ),
    queryOne<{ amt: number }>(
      "SELECT COALESCE(SUM(amount), 0) AS amt FROM hr_adjustments WHERE status = 'active' AND adjustment_type = 'deduction' AND (effective_month = ? OR recurring = 1)",
      [payMonth]
    ),
  ]);

  const totalEmployees = Number(emps?.cnt || 0);
  const totalAttendanceHours = Number(Number(attSum?.hrs || 0).toFixed(2));
  const totalOvertimeAmount = Number(Number(otSum?.amt || 0).toFixed(2));
  const totalExtraEarnings = Number(Number(adjEarn?.amt || 0).toFixed(2));
  const totalExtraDeductions = Number(Number(adjDed?.amt || 0).toFixed(2));

  const existing = await queryOne<{ id: number; status: string }>('SELECT id, status FROM hr_monthly_submissions WHERE pay_month = ?', [payMonth]);
  if (existing) {
    if (existing.status === 'processed') {
      return res.status(409).json({ error: `Payroll inputs for ${payMonth} have already been processed into a payroll run.` });
    }
    await execute(
      `UPDATE hr_monthly_submissions
       SET status = 'submitted', total_employees = ?, total_attendance_hours = ?, total_overtime_amount = ?, total_extra_earnings = ?, total_extra_deductions = ?, notes = ?, submitted_by = ?, submitted_at = ?
       WHERE id = ?`,
      [totalEmployees, totalAttendanceHours, totalOvertimeAmount, totalExtraEarnings, totalExtraDeductions, notes, req.user!.id, nowSql(), existing.id]
    );
  } else {
    await execute(
      `INSERT INTO hr_monthly_submissions (pay_month, status, total_employees, total_attendance_hours, total_overtime_amount, total_extra_earnings, total_extra_deductions, notes, submitted_by)
       VALUES (?, 'submitted', ?, ?, ?, ?, ?, ?, ?)`,
      [payMonth, totalEmployees, totalAttendanceHours, totalOvertimeAmount, totalExtraEarnings, totalExtraDeductions, notes, req.user!.id]
    );
  }

  await createNotification({
    targetRole: 'ACC',
    title: 'HR Monthly Payroll Inputs Ready',
    message: `HR submitted ${payMonth} payroll inputs (${totalEmployees} active employees, ${cur()}${totalOvertimeAmount.toFixed(2)} approved OT) for Finance payroll generation.`,
    severity: 'info',
    entityType: 'hr_monthly_submission',
  });
  await writeAuditLog({
    user: req.user,
    action: 'hr.payroll_inputs.submit',
    entityType: 'hr_monthly_submission',
    entityId: payMonth,
    after: { payMonth, totalEmployees, totalAttendanceHours, totalOvertimeAmount, totalExtraEarnings, totalExtraDeductions },
    req,
  });

  res.json({
    ok: true,
    payMonth,
    totalEmployees,
    totalAttendanceHours,
    totalOvertimeAmount,
    totalExtraEarnings,
    totalExtraDeductions,
  });
});

router.get(
  '/hr/reports/:type',
  requireAuth,
  requirePermission('hr.manage', 'hr.attendance.manage', 'hr.overtime.manage', 'hr.payroll.submit', 'finance.report.view', 'audit.read'),
  async (req: AuthRequest, res: Response) => {
    const type = req.params.type;
    const month = req.query.month ? String(req.query.month).slice(0, 7) : new Date().toISOString().slice(0, 7);

    if (type === 'employees') {
      const rows = await query(
        `SELECT employee_number, full_name, gender, department_name, job_position, employment_type,
                hire_date, contract_start, contract_end, basic_salary, housing_allowance, status
         FROM hr_employees
         ORDER BY department_name ASC, full_name ASC`
      );
      return res.json({ reportType: type, month, rows });
    }
    if (type === 'attendance') {
      const rows = await query(
        `SELECT he.employee_number, he.full_name, he.department_name,
                COUNT(att.id) AS days_logged,
                SUM(CASE WHEN att.status IN ('present','late','early_departure') THEN 1 ELSE 0 END) AS days_present,
                SUM(CASE WHEN att.status = 'absent' THEN 1 ELSE 0 END) AS days_absent,
                SUM(CASE WHEN att.status = 'late' THEN 1 ELSE 0 END) AS late_days,
                ROUND(COALESCE(SUM(att.hours_worked), 0), 2) AS total_hours
         FROM hr_employees he
         LEFT JOIN hr_attendance att ON att.employee_id = he.id AND substr(att.attendance_date, 1, 7) = ?
         GROUP BY he.id
         ORDER BY he.department_name, he.full_name`,
        [month]
      );
      return res.json({ reportType: type, month, rows });
    }
    if (type === 'absenteeism') {
      const rows = await query(
        `SELECT he.employee_number, he.full_name, he.department_name, att.attendance_date, att.status, att.notes
         FROM hr_attendance att
         INNER JOIN hr_employees he ON he.id = att.employee_id
         WHERE substr(att.attendance_date, 1, 7) = ? AND att.status = 'absent'
         ORDER BY att.attendance_date DESC`,
        [month]
      );
      return res.json({ reportType: type, month, rows });
    }
    if (type === 'late') {
      const rows = await query(
        `SELECT he.employee_number, he.full_name, he.department_name, att.attendance_date,
                att.check_in, att.check_out, att.late_minutes, att.early_leave_minutes, att.status
         FROM hr_attendance att
         INNER JOIN hr_employees he ON he.id = att.employee_id
         WHERE substr(att.attendance_date, 1, 7) = ? AND (att.late_minutes > 0 OR att.early_leave_minutes > 0 OR att.status IN ('late','early_departure'))
         ORDER BY att.attendance_date DESC`,
        [month]
      );
      return res.json({ reportType: type, month, rows });
    }
    if (type === 'leave-balances') {
      const yr = month.slice(0, 4);
      const rows = await query(
        `SELECT he.employee_number, he.full_name, he.department_name, lt.name AS leave_type, lt.annual_allowance_days,
                COALESCE((SELECT SUM(lr.days_count) FROM leave_requests lr WHERE (lr.employee_id = he.id OR (lr.employee_id IS NULL AND lr.user_id = he.user_id)) AND LOWER(lr.leave_type) = lt.code AND lr.status = 'approved' AND substr(lr.start_date, 1, 4) = ?), 0) AS used_days
         FROM hr_employees he
         CROSS JOIN hr_leave_types lt
         WHERE he.status = 'active' AND lt.active = 1 AND lt.annual_allowance_days > 0
         ORDER BY he.full_name, lt.id`,
        [yr]
      );
      return res.json({
        reportType: type,
        month,
        rows: rows.map((r) => ({ ...r, remaining_days: Math.max(0, Number(r.annual_allowance_days) - Number(r.used_days)) })),
      });
    }
    if (type === 'leave-utilization') {
      const rows = await query(
        `SELECT COALESCE(he.employee_number, 'USR') AS employee_number,
                COALESCE(he.full_name, u.full_name) AS staff_name,
                he.department_name, lr.leave_type, lr.start_date, lr.end_date, lr.days_count, lr.status, lr.reason
         FROM leave_requests lr
         LEFT JOIN hr_employees he ON (he.id = lr.employee_id OR (lr.employee_id IS NULL AND he.user_id = lr.user_id))
         LEFT JOIN users u ON u.id = lr.user_id
         ORDER BY lr.start_date DESC LIMIT 100`
      );
      return res.json({ reportType: type, month, rows });
    }
    if (type === 'overtime') {
      const rows = await query(
        `SELECT he.employee_number, he.full_name, he.department_name, ot.overtime_date,
                ot.day_type, ot.hours, ot.rate_multiplier, ot.computed_amount, ot.status, ot.reason
         FROM hr_overtime ot
         INNER JOIN hr_employees he ON he.id = ot.employee_id
         WHERE substr(ot.overtime_date, 1, 7) = ?
         ORDER BY ot.overtime_date DESC`,
        [month]
      );
      return res.json({ reportType: type, month, rows });
    }
    if (type === 'earnings-deductions') {
      const rows = await query(
        `SELECT he.employee_number, he.full_name, he.department_name, adj.adjustment_type,
                adj.category, adj.description, adj.amount, adj.effective_month, adj.recurring, adj.status
         FROM hr_adjustments adj
         INNER JOIN hr_employees he ON he.id = adj.employee_id
         WHERE adj.effective_month = ? OR adj.recurring = 1
         ORDER BY adj.adjustment_type, he.full_name`,
        [month]
      );
      return res.json({ reportType: type, month, rows });
    }
    if (type === 'turnover') {
      const rows = await query(
        `SELECT employee_number, full_name, department_name, job_position, employment_type,
                hire_date, status, terminated_at, termination_reason
         FROM hr_employees
         WHERE status IN ('inactive', 'terminated')
         ORDER BY terminated_at DESC, id DESC`
      );
      return res.json({ reportType: type, month, rows });
    }
    return res.status(400).json({ error: 'Unknown HR report type.' });
  }
);

router.post('/hr/payroll/generate', requireAuth, requirePermission('finance.payroll.generate', 'accounting.ledger.manage'), generatePayrollRunHandler);

router.post('/accounting/payroll/generate', requireAuth, requirePermission('finance.payroll.generate', 'accounting.ledger.manage'), generatePayrollRunHandler);

router.put('/hr/payroll/items/:itemId', requireAuth, requirePermission('finance.payroll.generate', 'hr.payroll.verify', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const itemId = Number(req.params.itemId);
  const { allowances, overtime_pay, bonus_earnings, other_deductions } = req.body || {};

  const result = await withTransaction(async () => {
    const item = await queryOne<{
      id: number;
      payroll_run_id: number;
      base_salary: number;
      allowances: number;
      overtime_pay: number;
      bonus_earnings: number;
      other_deductions: number;
      run_status: string;
    }>(
      `SELECT pi.*, pr.status AS run_status FROM payroll_items pi INNER JOIN payroll_runs pr ON pr.id = pi.payroll_run_id WHERE pi.id = ?`,
      [itemId]
    );
    if (!item) return { ok: false as const, error: 'Payroll line item not found.', httpStatus: 404 };
    if (Number((item as { user_id?: number }).user_id) === req.user!.id) {
      return { ok: false as const, error: 'Segregation of duties: you cannot edit your own payroll line.', httpStatus: 403 };
    }
    if (!['draft', 'verified'].includes(item.run_status)) {
      return { ok: false as const, error: 'Can only edit payroll items while run is in draft or verified status.', httpStatus: 409 };
    }

    const base = Number(item.base_salary);
    const nextAllow = allowances !== undefined ? Number(allowances) : Number(item.allowances || 0);
    const nextOt = overtime_pay !== undefined ? Number(overtime_pay) : Number(item.overtime_pay || 0);
    const nextBonus = bonus_earnings !== undefined ? Number(bonus_earnings) : Number(item.bonus_earnings || 0);
    const nextOtherDed = other_deductions !== undefined ? Number(other_deductions) : Number(item.other_deductions || 0);

    const gross = Number((base + nextAllow + nextOt + nextBonus).toFixed(2));
    const pensionEe = Number((base * 0.07).toFixed(2));
    const taxableIncome = Math.max(0, gross - pensionEe);
    const paye = await computeProgressivePaye(taxableIncome);
    const totalEmpDed = Number((paye + pensionEe + nextOtherDed).toFixed(2));
    const net = Math.max(0, Number((gross - totalEmpDed).toFixed(2)));

    await execute(
      `UPDATE payroll_items
       SET allowances = ?, taxable_allowances = ?, overtime_pay = ?, bonus_earnings = ?, other_deductions = ?, paye_tax = ?, tax_deduction = ?, net_pay = ?
       WHERE id = ?`,
      [nextAllow, nextAllow, nextOt, nextBonus, nextOtherDed, paye, totalEmpDed, net, itemId]
    );

    const allItems = await query<{ base_salary: number; allowances: number; overtime_pay: number; bonus_earnings: number; tax_deduction: number; net_pay: number }>(
      'SELECT base_salary, allowances, overtime_pay, bonus_earnings, tax_deduction, net_pay FROM payroll_items WHERE payroll_run_id = ?',
      [item.payroll_run_id]
    );
    const runGross = Number(allItems.reduce((s, r) => s + Number(r.base_salary) + Number(r.allowances) + Number(r.overtime_pay || 0) + Number(r.bonus_earnings || 0), 0).toFixed(2));
    const runDed = Number(allItems.reduce((s, r) => s + Number(r.tax_deduction), 0).toFixed(2));
    const runNet = Number(allItems.reduce((s, r) => s + Number(r.net_pay), 0).toFixed(2));
    await execute('UPDATE payroll_runs SET total_gross = ?, total_deductions = ?, total_net = ? WHERE id = ?', [
      runGross,
      runDed,
      runNet,
      item.payroll_run_id,
    ]);

    await writeAuditLog({
      user: req.user,
      action: 'hr.payroll.item.adjust',
      entityType: 'payroll_item',
      entityId: itemId,
      after: { allowances: nextAllow, overtime_pay: nextOt, bonus_earnings: nextBonus, other_deductions: nextOtherDed, net_pay: net },
      req,
    });
    return { ok: true as const, net_pay: net };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(result);
});

router.post('/hr/payroll/:id/verify', requireAuth, requirePermission('hr.payroll.verify', 'finance.payroll.generate'), async (req: AuthRequest, res: Response) => {
  const runId = Number(req.params.id);
  const run = await queryOne<{ id: number; run_number: string; status: string; created_by: number }>('SELECT * FROM payroll_runs WHERE id = ?', [runId]);
  if (!run) return res.status(404).json({ error: 'Payroll run not found' });
  if (run.status !== 'draft') return res.status(409).json({ error: `Cannot verify payroll in '${run.status}' status.` });
  assertDifferentUser(req.user!.id, run.created_by, 'verify a payroll run you drafted');

  await execute("UPDATE payroll_runs SET status = 'verified', verified_by = ?, verified_at = ? WHERE id = ?", [req.user!.id, nowSql(), runId]);
  await writeAuditLog({
    user: req.user,
    action: 'hr.payroll.verify',
    entityType: 'payroll_run',
    entityId: runId,
    after: { runNumber: run.run_number },
    req,
  });
  res.json({ ok: true });
});

router.post('/hr/payroll/:id/approve', requireAuth, requirePermission('hr.payroll.approve', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const runId = Number(req.params.id);
  const run = await queryOne<{ id: number; run_number: string; status: string; created_by: number; verified_by: number | null }>(
    'SELECT * FROM payroll_runs WHERE id = ?',
    [runId]
  );
  if (!run) return res.status(404).json({ error: 'Payroll run not found' });
  if (!['draft', 'verified'].includes(run.status)) return res.status(409).json({ error: 'Payroll run must be in draft or verified state for approval.' });
  assertDifferentUser(req.user!.id, run.created_by, 'approve a payroll run you drafted');

  await execute("UPDATE payroll_runs SET status = 'approved', approved_by = ?, approved_at = ? WHERE id = ?", [req.user!.id, nowSql(), runId]);
  await writeAuditLog({
    user: req.user,
    action: 'hr.payroll.approve',
    entityType: 'payroll_run',
    entityId: runId,
    after: { runNumber: run.run_number },
    req,
  });
  res.json({ ok: true });
});

router.post('/hr/payroll/:id/reject', requireAuth, requirePermission('hr.payroll.approve', 'hr.payroll.verify', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const runId = Number(req.params.id);
  const reason = String(req.body?.reason || '').trim();
  const run = await queryOne<{ id: number; run_number: string; pay_month: string; status: string }>('SELECT * FROM payroll_runs WHERE id = ?', [runId]);
  if (!run) return res.status(404).json({ error: 'Payroll run not found.' });
  if (!['draft', 'verified'].includes(run.status)) {
    return res.status(409).json({ error: `Cannot reject payroll in '${run.status}' status.` });
  }
  await execute("UPDATE payroll_runs SET status = 'rejected' WHERE id = ?", [runId]);
  await execute('UPDATE hr_overtime SET payroll_run_id = NULL WHERE payroll_run_id = ?', [runId]);
  await execute("UPDATE hr_monthly_submissions SET status = 'submitted' WHERE pay_month = ?", [run.pay_month]);
  await writeAuditLog({ user: req.user, action: 'hr.payroll.reject', entityType: 'payroll_run', entityId: runId, reason: reason || 'Rejected by Finance/Manager', req });
  res.json({ ok: true });
});

router.post('/hr/payroll/:id/post', requireAuth, requirePermission('hr.payroll.post', 'finance.payroll.generate', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const runId = Number(req.params.id);
  const result = await withTransaction(async () => {
    const run = await queryOne<{ id: number; run_number: string; pay_month: string; total_gross: number; total_deductions: number; total_net: number; status: string; journal_entry_id: number | null }>(
      'SELECT * FROM payroll_runs WHERE id = ?',
      [runId]
    );
    if (!run) return { ok: false as const, error: 'Payroll run not found', httpStatus: 404 };
    if (run.journal_entry_id) {
      return { ok: false as const, error: 'Payroll run has already been posted to General Ledger.', httpStatus: 409 };
    }
    if (run.status !== 'approved') {
      return { ok: false as const, error: `Payroll must be approved before GL posting (current: '${run.status}').`, httpStatus: 409 };
    }

    const items = await query<{ paye_tax: number; pension_employee: number; pension_employer: number; other_deductions: number; net_pay: number }>(
      'SELECT paye_tax, pension_employee, pension_employer, other_deductions, net_pay FROM payroll_items WHERE payroll_run_id = ?',
      [runId]
    );
    const totalPaye = Number(items.reduce((s, i) => s + Number(i.paye_tax || 0), 0).toFixed(2));
    const totalPensionEe = Number(items.reduce((s, i) => s + Number(i.pension_employee || 0), 0).toFixed(2));
    const totalPensionEr = Number(items.reduce((s, i) => s + Number(i.pension_employer || 0), 0).toFixed(2));
    const totalOtherDed = Number(items.reduce((s, i) => s + Number(i.other_deductions || 0), 0).toFixed(2));
    const totalNet = Number(items.reduce((s, i) => s + Number(i.net_pay || 0), 0).toFixed(2));
    const totalExpense = Number((Number(run.total_gross) + totalPensionEr - totalOtherDed).toFixed(2));
    const totalPension = Number((totalPensionEe + totalPensionEr).toFixed(2));

    const lines: Array<{ accountCode: string; debit?: number; credit?: number; memo?: string }> = [
      { accountCode: '5100', debit: totalExpense, memo: `Gross ${cur()}${run.total_gross} + Employer Pension ${cur()}${totalPensionEr}` },
      { accountCode: '2200', credit: totalNet, memo: `Net salaries payable ${run.pay_month}` },
    ];
    if (totalPaye > 0) lines.push({ accountCode: '2210', credit: totalPaye, memo: `PAYE income tax ${run.pay_month}` });
    if (totalPension > 0) lines.push({ accountCode: '2220', credit: totalPension, memo: `Employee & Employer pension ${run.pay_month}` });

    const je = await postJournalEntry({
      sourceType: 'payroll',
      sourceId: runId,
      description: `Monthly Payroll Accrual ${run.pay_month} (${run.run_number})`,
      postedBy: req.user!.id,
      lines,
    });

    await execute("UPDATE payroll_runs SET status = 'posted', journal_entry_id = ?, posted_at = ? WHERE id = ?", [
      je.entryId,
      nowSql(),
      runId,
    ]);

    await writeAuditLog({
      user: req.user,
      action: 'hr.payroll.post',
      entityType: 'payroll_run',
      entityId: runId,
      after: { runNumber: run.run_number, entryNumber: je.entryNumber, totalExpense, totalNet, totalPaye, totalPension },
      req,
    });

    return { ok: true as const, entryNumber: je.entryNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(result);
});

router.post('/hr/payroll/:id/items/:itemId/pay', requireAuth, requirePermission('hr.payroll.pay', 'finance.payment.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const runId = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  const { amount, cash_bank_account_id, payment_method = 'bank_transfer', payment_date, reference_no, notes } = req.body || {};
  const payAmt = Number(Number(amount || 0).toFixed(2));
  if (payAmt <= 0) return res.status(400).json({ error: 'Positive disbursement amount is required.' });
  const payDate = payment_date ? String(payment_date).slice(0, 10) : await getClinicToday();

  const result = await withTransaction(async () => {
    await assertOpenAccountingPeriod(payDate);
    const run = await queryOne<{ id: number; run_number: string; pay_month: string; status: string }>('SELECT * FROM payroll_runs WHERE id = ?', [runId]);
    if (!run) return { ok: false as const, error: 'Payroll run not found.', httpStatus: 404 };
    if (!['posted', 'partially_paid'].includes(run.status)) {
      return { ok: false as const, error: 'Payroll run must be posted to General Ledger before employee disbursement.', httpStatus: 409 };
    }
    const item = await queryOne<{ id: number; payroll_run_id: number; staff_name: string; net_pay: number; paid_amount: number }>(
      'SELECT * FROM payroll_items WHERE id = ? AND payroll_run_id = ?',
      [itemId, runId]
    );
    if (!item) return { ok: false as const, error: 'Payroll item not found.', httpStatus: 404 };
    const remaining = Number((Number(item.net_pay) - Number(item.paid_amount || 0)).toFixed(2));
    if (remaining <= 0) return { ok: false as const, error: `${item.staff_name} has already been paid in full.`, httpStatus: 409 };
    const actualPay = Math.min(payAmt, remaining);

    let cbAcct = cash_bank_account_id
      ? await queryOne<{ id: number; account_name: string; coa_code: string }>('SELECT id, account_name, coa_code FROM finance_cash_bank_accounts WHERE id = ? AND active = 1', [Number(cash_bank_account_id)])
      : null;
    if (!cbAcct) {
      cbAcct = await queryOne<{ id: number; account_name: string; coa_code: string }>(
        'SELECT id, account_name, coa_code FROM finance_cash_bank_accounts WHERE coa_code = ? AND active = 1 ORDER BY id ASC LIMIT 1',
        [payment_method === 'cash' ? '1010' : '1020']
      );
    }
    if (!cbAcct) return { ok: false as const, error: 'Active Cash/Bank account not found.', httpStatus: 400 };

    const fpNum = await nextSequence('FPV');
    const je = await postJournalEntry({
      entryDate: payDate,
      sourceType: 'payroll_payment',
      sourceId: runId,
      description: `Salary Payment ${fpNum}: ${item.staff_name} (${run.pay_month})`,
      postedBy: req.user!.id,
      lines: [
        { accountCode: '2200', debit: actualPay, memo: `${run.run_number} · ${item.staff_name}` },
        { accountCode: cbAcct.coa_code, credit: actualPay, memo: `${fpNum} · ${cbAcct.account_name}` },
      ],
    });

    const nextPaid = Number((Number(item.paid_amount || 0) + actualPay).toFixed(2));
    const itemStatus = nextPaid >= Number(item.net_pay) - 0.01 ? 'paid' : 'partial';
    await execute(
      'UPDATE payroll_items SET paid_amount = ?, payment_status = ?, payment_method = ?, payment_ref = ?, paid_at = ? WHERE id = ?',
      [nextPaid, itemStatus, payment_method, reference_no?.trim() || fpNum, nowSql(), itemId]
    );
    await execute('UPDATE finance_cash_bank_accounts SET current_balance = ROUND(current_balance - ?, 2) WHERE id = ?', [actualPay, cbAcct.id]);
    await execute(
      `INSERT INTO finance_payments (payment_number, payment_date, payment_category, payee_name, cash_bank_account_id, payment_method, amount, reference_no, linked_type, linked_id, notes, journal_entry_id, created_by)
       VALUES (?, ?, 'salary', ?, ?, ?, ?, ?, 'payroll_item', ?, ?, ?, ?)`,
      [fpNum, payDate, item.staff_name, cbAcct.id, payment_method, actualPay, reference_no?.trim() || fpNum, itemId, notes?.trim() || `Payroll ${run.run_number} (${run.pay_month})`, je.entryId, req.user!.id]
    );

    const unpaidCount = await queryOne<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM payroll_items WHERE payroll_run_id = ? AND payment_status != 'paid'",
      [runId]
    );
    const nextRunStatus = Number(unpaidCount?.cnt || 0) === 0 ? 'paid' : 'partially_paid';
    await execute('UPDATE payroll_runs SET status = ?, paid_by = ?, paid_at = ? WHERE id = ?', [
      nextRunStatus,
      req.user!.id,
      nowSql(),
      runId,
    ]);

    await writeAuditLog({
      user: req.user,
      action: 'hr.payroll.item.pay',
      entityType: 'payroll_item',
      entityId: itemId,
      after: { runNumber: run.run_number, staff_name: item.staff_name, paid: actualPay, itemStatus, paymentNumber: fpNum, entryNumber: je.entryNumber },
      req,
    });
    return { ok: true as const, paid: actualPay, itemStatus, runStatus: nextRunStatus, paymentNumber: fpNum, entryNumber: je.entryNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(result);
});

router.post('/hr/payroll/:id/pay', requireAuth, requirePermission('hr.payroll.pay', 'finance.payment.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const runId = Number(req.params.id);
  const { cash_bank_account_id, payment_method = 'bank_transfer', payment_date, reference_no } = req.body || {};
  const payDate = payment_date ? String(payment_date).slice(0, 10) : await getClinicToday();

  const result = await withTransaction(async () => {
    await assertOpenAccountingPeriod(payDate);
    const run = await queryOne<{ id: number; run_number: string; pay_month: string; total_net: number; status: string }>(
      'SELECT * FROM payroll_runs WHERE id = ?',
      [runId]
    );
    if (!run) return { ok: false as const, error: 'Payroll run not found', httpStatus: 404 };
    if (!['posted', 'partially_paid'].includes(run.status)) {
      return { ok: false as const, error: 'Payroll run must be posted to General Ledger before bank disbursement.', httpStatus: 409 };
    }

    const unpaidItems = await query<{ id: number; staff_name: string; net_pay: number; paid_amount: number }>(
      "SELECT id, staff_name, net_pay, paid_amount FROM payroll_items WHERE payroll_run_id = ? AND payment_status != 'paid'",
      [runId]
    );
    const remainingTotal = Number(unpaidItems.reduce((s, it) => s + Math.max(0, Number(it.net_pay) - Number(it.paid_amount || 0)), 0).toFixed(2));
    if (remainingTotal <= 0) {
      return { ok: false as const, error: 'All employees in this payroll run are already paid.', httpStatus: 409 };
    }

    let cbAcct = cash_bank_account_id
      ? await queryOne<{ id: number; account_name: string; coa_code: string }>('SELECT id, account_name, coa_code FROM finance_cash_bank_accounts WHERE id = ? AND active = 1', [Number(cash_bank_account_id)])
      : null;
    if (!cbAcct) {
      cbAcct = await queryOne<{ id: number; account_name: string; coa_code: string }>(
        'SELECT id, account_name, coa_code FROM finance_cash_bank_accounts WHERE coa_code = ? AND active = 1 ORDER BY id ASC LIMIT 1',
        [payment_method === 'cash' ? '1010' : '1020']
      );
    }
    const creditCode = cbAcct?.coa_code || (payment_method === 'cash' ? '1010' : '1020');

    const fpNum = await nextSequence('FPV');
    const je = await postJournalEntry({
      entryDate: payDate,
      sourceType: 'payroll_payment',
      sourceId: runId,
      description: `Payroll Batch Disbursement ${run.pay_month} (${run.run_number})`,
      postedBy: req.user!.id,
      lines: [
        { accountCode: '2200', debit: remainingTotal, memo: `Clear net salaries payable ${run.run_number}` },
        { accountCode: creditCode, credit: remainingTotal, memo: `${fpNum} · ${cbAcct?.account_name || 'Bank payroll transfer'}` },
      ],
    });

    for (const it of unpaidItems) {
      await execute(
        "UPDATE payroll_items SET paid_amount = net_pay, payment_status = 'paid', payment_method = ?, payment_ref = ?, paid_at = ? WHERE id = ?",
        [payment_method, reference_no?.trim() || fpNum, nowSql(), it.id]
      );
    }
    if (cbAcct) {
      await execute('UPDATE finance_cash_bank_accounts SET current_balance = ROUND(current_balance - ?, 2) WHERE id = ?', [remainingTotal, cbAcct.id]);
      await execute(
        `INSERT INTO finance_payments (payment_number, payment_date, payment_category, payee_name, cash_bank_account_id, payment_method, amount, reference_no, linked_type, linked_id, notes, journal_entry_id, created_by)
         VALUES (?, ?, 'salary', ?, ?, ?, ?, ?, 'payroll_run', ?, ?, ?, ?)`,
        [fpNum, payDate, `All Remaining Staff (${unpaidItems.length})`, cbAcct.id, payment_method, remainingTotal, reference_no?.trim() || run.run_number, runId, `Full batch payroll settlement ${run.pay_month}`, je.entryId, req.user!.id]
      );
    }

    await execute("UPDATE payroll_runs SET status = 'paid', payment_journal_entry_id = ?, paid_by = ?, paid_at = ? WHERE id = ?", [
      je.entryId,
      req.user!.id,
      nowSql(),
      runId,
    ]);
    await writeAuditLog({
      user: req.user,
      action: 'hr.payroll.pay',
      entityType: 'payroll_run',
      entityId: runId,
      after: { runNumber: run.run_number, entryNumber: je.entryNumber, netPaid: remainingTotal, paymentNumber: fpNum },
      req,
    });
    return { ok: true as const, entryNumber: je.entryNumber, paymentNumber: fpNum, netPaid: remainingTotal };
  });
  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(result);
});

export default router;
