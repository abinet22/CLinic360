import { type Response } from 'express';
import { execute, nextSequence, nowSql, query, queryOne, withTransaction } from '../db.ts';
import {
  type AuthRequest,
  assertDifferentUser,
  hasPermission,
  requireAuth,
  requirePermission,
  writeAuditLog,
} from '../auth.ts';
import { broadcastClinicEvent } from '../realtime.ts';
import {
  createAsyncRouter,
  getClinicSettings,
  getClinicToday,
  assertOpenAccountingPeriod,
  postJournalEntry,
  buildPerLineRevenueLines,
  hasInvoiceAccrualJE,
  syncMedicineFromBatches,
  createNotification,
  cur,
} from './shared.ts';

const router = createAsyncRouter();

// ---------------------------------------------------------------------------
// FULL ACCOUNTING LEDGER (CoA, Journals, Reversals, Periods, AR/AP, Expenses)
// ---------------------------------------------------------------------------
router.get(
  '/accounting/overview',
  requireAuth,
  requirePermission(
    'finance.report.view',
    'accounting.ledger.manage',
    'accounting.expense.create',
    'accounting.expense.approve',
    'finance.coa.manage',
    'finance.payroll.generate',
    'finance.payment.manage',
    'finance.receipt.manage',
    'finance.bank.manage',
    'finance.grv.manage'
  ),
  async (_req, res) => {
    const [
      accounts,
      journals,
      journalLines,
      supplierBills,
      expenseVouchers,
      insuranceClaims,
      creditInvoices,
      periods,
      settings,
      payrollComponents,
      cashBankAccounts,
      cashBankTransfers,
      financePayments,
      financeReceipts,
      grvs,
      approvedHrSubmissions,
      payrollRuns,
      payrollItems,
      hrEmployees,
      storeItems,
    ] = await Promise.all([
      query<{
        id: number;
        code: string;
        name: string;
        account_type: string;
        normal_balance: string;
        active: number;
        parent_id: number | null;
        description: string | null;
        tx_count: number;
      }>(
        `SELECT coa.*,
                (SELECT COUNT(*) FROM journal_lines jl WHERE jl.account_id = coa.id) +
                (SELECT COUNT(*) FROM expense_vouchers ev WHERE ev.account_id = coa.id) +
                (SELECT COUNT(*) FROM chart_of_accounts ch WHERE ch.parent_id = coa.id) AS tx_count
         FROM chart_of_accounts coa
         ORDER BY coa.code ASC`
      ),
      query<Record<string, unknown>>(
        `SELECT je.*, u.full_name AS posted_by_name
         FROM journal_entries je
         LEFT JOIN users u ON u.id = je.posted_by
         ORDER BY je.id DESC LIMIT 100`
      ),
      query<{ entry_id: number; account_id: number; code: string; name: string; debit: number; credit: number; memo: string | null }>(
        `SELECT jl.entry_id, jl.account_id, coa.code, coa.name, jl.debit, jl.credit, jl.memo
         FROM journal_lines jl
         INNER JOIN chart_of_accounts coa ON coa.id = jl.account_id`
      ),
      query<Record<string, unknown>>(
        `SELECT sb.*, gr.grn_number
         FROM supplier_bills sb
         LEFT JOIN goods_receipts gr ON gr.id = sb.grn_id
         ORDER BY sb.id DESC LIMIT 60`
      ),
      query<Record<string, unknown>>(
        `SELECT ev.*, coa.code AS account_code, coa.name AS account_name,
                u1.full_name AS requested_by_name, u2.full_name AS approved_by_name,
                je.entry_number AS journal_entry_number,
                cba.account_name AS cash_bank_account_name
         FROM expense_vouchers ev
         INNER JOIN chart_of_accounts coa ON coa.id = ev.account_id
         LEFT JOIN users u1 ON u1.id = ev.requested_by
         LEFT JOIN users u2 ON u2.id = ev.approved_by
         LEFT JOIN journal_entries je ON je.source_type = 'expense' AND je.source_id = ev.id
         LEFT JOIN finance_cash_bank_accounts cba ON cba.id = ev.cash_bank_account_id
         ORDER BY ev.id DESC LIMIT 80`
      ),
      query<Record<string, unknown>>(
        `SELECT ic.*, i.invoice_number, p.mrn, p.first_name, p.last_name
         FROM insurance_claims ic
         INNER JOIN invoices i ON i.id = ic.invoice_id
         INNER JOIN patients p ON p.id = ic.patient_id
         ORDER BY ic.id DESC LIMIT 50`
      ),
      query<Record<string, unknown>>(
        `SELECT i.id, i.invoice_number, i.payer_type, i.payer_name, i.total_amount, i.paid_amount, i.created_at,
                p.mrn, p.first_name, p.last_name
         FROM invoices i
         INNER JOIN patients p ON p.id = i.patient_id
         WHERE i.status = 'credit_billed'
           AND i.id NOT IN (SELECT invoice_id FROM insurance_claims)
         ORDER BY i.id DESC LIMIT 30`
      ),
      query(
        `SELECT ap.*, u.full_name AS closed_by_name
         FROM accounting_periods ap
         LEFT JOIN users u ON u.id = ap.closed_by
         ORDER BY ap.period_code DESC LIMIT 24`
      ),
      getClinicSettings(),
      query('SELECT * FROM payroll_components ORDER BY component_type ASC, code ASC'),
      query('SELECT * FROM finance_cash_bank_accounts ORDER BY account_type ASC, id ASC'),
      query(
        `SELECT t.*, f.account_name AS from_account_name, toAcc.account_name AS to_account_name,
                u.full_name AS created_by_name, je.entry_number AS journal_entry_number
         FROM finance_cash_bank_transfers t
         INNER JOIN finance_cash_bank_accounts f ON f.id = t.from_account_id
         INNER JOIN finance_cash_bank_accounts toAcc ON toAcc.id = t.to_account_id
         LEFT JOIN users u ON u.id = t.created_by
         LEFT JOIN journal_entries je ON je.id = t.journal_entry_id
         ORDER BY t.id DESC LIMIT 60`
      ),
      query(
        `SELECT fp.*, cba.account_name AS cash_bank_account_name, u.full_name AS created_by_name,
                je.entry_number AS journal_entry_number
         FROM finance_payments fp
         INNER JOIN finance_cash_bank_accounts cba ON cba.id = fp.cash_bank_account_id
         LEFT JOIN users u ON u.id = fp.created_by
         LEFT JOIN journal_entries je ON je.id = fp.journal_entry_id
         ORDER BY fp.id DESC LIMIT 100`
      ),
      query(
        `SELECT fr.*, cba.account_name AS cash_bank_account_name, u.full_name AS created_by_name,
                je.entry_number AS journal_entry_number
         FROM finance_receipts fr
         INNER JOIN finance_cash_bank_accounts cba ON cba.id = fr.cash_bank_account_id
         LEFT JOIN users u ON u.id = fr.created_by
         LEFT JOIN journal_entries je ON je.id = fr.journal_entry_id
         ORDER BY fr.id DESC LIMIT 100`
      ),
      query<Record<string, unknown>>(
        `SELECT gr.*, u1.full_name AS received_by_name, u2.full_name AS approved_by_name,
                sb.bill_number, sb.status AS bill_status, sb.paid_amount AS bill_paid_amount
         FROM goods_receipts gr
         LEFT JOIN users u1 ON u1.id = gr.received_by
         LEFT JOIN users u2 ON u2.id = gr.approved_by
         LEFT JOIN supplier_bills sb ON sb.grn_id = gr.id
         ORDER BY gr.id DESC LIMIT 60`
      ),
      query(
        `SELECT hms.*, u.full_name AS submitted_by_name
         FROM hr_monthly_submissions hms
         LEFT JOIN users u ON u.id = hms.submitted_by
         ORDER BY hms.pay_month DESC LIMIT 24`
      ),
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
      query(
        `SELECT id, employee_number, full_name, department_name, job_position, basic_salary, housing_allowance, status
         FROM hr_employees
         WHERE status = 'active'
         ORDER BY employee_number ASC`
      ),
      query('SELECT id, code, name, category, unit, unit_cost FROM store_items ORDER BY name ASC'),
    ]);

    const acctById = new Map(accounts.map((a) => [a.id, a]));
    const enrichedAccounts = accounts.map((a) => {
      const parent = a.parent_id ? acctById.get(a.parent_id) : null;
      return {
        ...a,
        parent_code: parent?.code || null,
        parent_name: parent?.name || null,
      };
    });

    const linesByEntry = new Map<number, typeof journalLines>();
    const totalsByAccount = new Map<number, { debit: number; credit: number }>();
    for (const ln of journalLines) {
      if (!linesByEntry.has(ln.entry_id)) linesByEntry.set(ln.entry_id, []);
      linesByEntry.get(ln.entry_id)!.push(ln);

      if (!totalsByAccount.has(ln.account_id)) totalsByAccount.set(ln.account_id, { debit: 0, credit: 0 });
      const t = totalsByAccount.get(ln.account_id)!;
      t.debit = Number((t.debit + Number(ln.debit || 0)).toFixed(2));
      t.credit = Number((t.credit + Number(ln.credit || 0)).toFixed(2));
    }
    for (const je of journals) {
      je.lines = linesByEntry.get(Number(je.id)) || [];
    }

    const trialBalance = enrichedAccounts.map((a) => {
      const t = totalsByAccount.get(a.id) || { debit: 0, credit: 0 };
      const net = a.normal_balance === 'debit' ? Number((t.debit - t.credit).toFixed(2)) : Number((t.credit - t.debit).toFixed(2));
      return {
        ...a,
        debit_total: t.debit,
        credit_total: t.credit,
        net_balance: net,
      };
    });

    const revenues = trialBalance.filter((a) => a.account_type === 'revenue' && a.net_balance !== 0);
    const expenses = trialBalance.filter((a) => a.account_type === 'expense' && a.net_balance !== 0);
    const totalRevenue = Number(revenues.reduce((s, r) => s + r.net_balance, 0).toFixed(2));
    const totalExpenses = Number(expenses.reduce((s, e) => s + e.net_balance, 0).toFixed(2));
    const currentNetIncome = Number((totalRevenue - totalExpenses).toFixed(2));

    const assets = trialBalance.filter((a) => a.account_type === 'asset' && a.net_balance !== 0);
    const liabilities = trialBalance.filter((a) => a.account_type === 'liability' && a.net_balance !== 0);
    const equity = trialBalance.filter((a) => a.account_type === 'equity' && a.net_balance !== 0);
    const totalAssets = Number(assets.reduce((s, a) => s + a.net_balance, 0).toFixed(2));
    const totalLiabilities = Number(liabilities.reduce((s, l) => s + l.net_balance, 0).toFixed(2));
    const equityAccountsTotal = Number(equity.reduce((s, eq) => s + eq.net_balance, 0).toFixed(2));
    const totalEquity = Number((equityAccountsTotal + currentNetIncome).toFixed(2));
    const totalLiabilitiesAndEquity = Number((totalLiabilities + totalEquity).toFixed(2));

    const itemsByRun = new Map<number, Record<string, unknown>[]>();
    for (const pi of payrollItems) {
      const k = Number(pi.payroll_run_id);
      if (!itemsByRun.has(k)) itemsByRun.set(k, []);
      itemsByRun.get(k)!.push(pi);
    }
    for (const run of payrollRuns) {
      run.items = itemsByRun.get(Number(run.id)) || [];
    }

    const grnItemsRaw = await query<{ grn_id: number; name: string; quantity: number; batch_number: string; expiry_date: string; unit_cost: number }>(
      `SELECT gi.grn_id, si.name, gi.quantity, gi.batch_number, gi.expiry_date, gi.unit_cost
       FROM grn_items gi
       INNER JOIN store_items si ON si.id = gi.item_id
       ORDER BY gi.id ASC`
    );
    const itemsByGrn = new Map<number, string[]>();
    for (const gi of grnItemsRaw) {
      const gid = Number(gi.grn_id);
      if (!itemsByGrn.has(gid)) itemsByGrn.set(gid, []);
      itemsByGrn.get(gid)!.push(`${gi.name} (${gi.quantity} × ${cur()}${Number(gi.unit_cost).toFixed(2)})`);
    }
    for (const g of grvs as Array<Record<string, unknown>>) {
      g.items_summary = (itemsByGrn.get(Number(g.id)) || []).join(', ');
    }

    const nowMs = Date.now();
    for (const clm of insuranceClaims) {
      const subMs = new Date(String(clm.submitted_at)).getTime();
      const ageDays = Math.max(0, Math.floor((nowMs - subMs) / 86400000));
      clm.age_days = ageDays;
      clm.age_bucket = ageDays <= 30 ? '0-30d' : ageDays <= 60 ? '31-60d' : ageDays <= 90 ? '61-90d' : '90+d';
    }

    res.json({
      accounts: enrichedAccounts,
      journals,
      trialBalance,
      incomeStatement: {
        revenues,
        expenses,
        totalRevenue,
        totalExpenses,
        netIncome: currentNetIncome,
      },
      balanceSheet: {
        assets,
        liabilities,
        equity,
        currentNetIncome,
        totalAssets,
        totalLiabilities,
        totalEquity,
        totalLiabilitiesAndEquity,
        balanced: Math.abs(totalAssets - totalLiabilitiesAndEquity) < 0.05,
      },
      supplierBills,
      expenseVouchers,
      insuranceClaims,
      unclaimedCreditInvoices: creditInvoices,
      periods,
      expenseAutoPostLimit: settings.expenseAutoPostLimit,
      payrollComponents,
      cashBankAccounts,
      cashBankTransfers,
      financePayments,
      financeReceipts,
      grvs,
      approvedHrSubmissions,
      payrollRuns,
      hrEmployees,
      storeItems,
    });
  }
);

router.post('/accounting/accounts', requireAuth, requirePermission('finance.coa.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const { code, name, account_type, normal_balance, parent_id, description } = req.body || {};
  const cleanCode = String(code || '').trim();
  const cleanName = String(name || '').trim();
  if (!cleanCode || !cleanName || !['asset', 'liability', 'equity', 'revenue', 'expense'].includes(String(account_type))) {
    return res.status(400).json({ error: 'Valid account code, name, and category (asset/liability/equity/revenue/expense) are required.' });
  }
  const dup = await queryOne('SELECT id FROM chart_of_accounts WHERE code = ?', [cleanCode]);
  if (dup) return res.status(409).json({ error: `Account code ${cleanCode} already exists.` });
  const normal =
    normal_balance && ['debit', 'credit'].includes(String(normal_balance))
      ? String(normal_balance)
      : ['asset', 'expense'].includes(String(account_type))
        ? 'debit'
        : 'credit';

  const ins = await execute(
    'INSERT INTO chart_of_accounts (code, name, account_type, normal_balance, parent_id, description, active) VALUES (?, ?, ?, ?, ?, ?, 1)',
    [cleanCode, cleanName, account_type, normal, parent_id ? Number(parent_id) : null, description?.trim() || null]
  );
  await writeAuditLog({
    user: req.user,
    action: 'finance.coa.create',
    entityType: 'chart_of_account',
    entityId: ins.insertId,
    after: { code: cleanCode, name: cleanName, account_type, normal_balance: normal, parent_id: parent_id || null },
    req,
  });
  res.status(201).json({ id: ins.insertId, code: cleanCode });
});

router.put('/accounting/accounts/:id', requireAuth, requirePermission('finance.coa.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const acct = await queryOne<{ id: number; code: string; name: string }>('SELECT id, code, name FROM chart_of_accounts WHERE id = ?', [id]);
  if (!acct) return res.status(404).json({ error: 'Account not found.' });
  const { name, account_type, normal_balance, parent_id, description, active } = req.body || {};
  if (parent_id && Number(parent_id) === id) {
    return res.status(400).json({ error: 'Account cannot be its own parent.' });
  }
  await execute(
    `UPDATE chart_of_accounts
     SET name = COALESCE(?, name),
         account_type = COALESCE(?, account_type),
         normal_balance = COALESCE(?, normal_balance),
         parent_id = ?,
         description = COALESCE(?, description),
         active = COALESCE(?, active)
     WHERE id = ?`,
    [
      name?.trim() || null,
      account_type || null,
      normal_balance || null,
      parent_id !== undefined ? (parent_id ? Number(parent_id) : null) : null,
      description !== undefined ? (description?.trim() || null) : null,
      active !== undefined ? (active ? 1 : 0) : null,
      id,
    ]
  );
  await writeAuditLog({
    user: req.user,
    action: 'finance.coa.update',
    entityType: 'chart_of_account',
    entityId: id,
    after: { name, account_type, normal_balance, parent_id, active },
    req,
  });
  res.json({ ok: true });
});

router.patch('/accounting/accounts/:id/toggle', requireAuth, requirePermission('finance.coa.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const acct = await queryOne<{ id: number; code: string; active: number }>('SELECT id, code, active FROM chart_of_accounts WHERE id = ?', [id]);
  if (!acct) return res.status(404).json({ error: 'Account not found.' });
  const nextActive = acct.active ? 0 : 1;
  await execute('UPDATE chart_of_accounts SET active = ? WHERE id = ?', [nextActive, id]);
  await writeAuditLog({
    user: req.user,
    action: 'finance.coa.toggle',
    entityType: 'chart_of_account',
    entityId: id,
    after: { code: acct.code, active: nextActive },
    req,
  });
  res.json({ ok: true, active: nextActive });
});

router.delete('/accounting/accounts/:id', requireAuth, requirePermission('finance.coa.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const acct = await queryOne<{ id: number; code: string; name: string }>('SELECT id, code, name FROM chart_of_accounts WHERE id = ?', [id]);
  if (!acct) return res.status(404).json({ error: 'Account not found.' });

  const [jlCnt, evCnt, childCnt, cbCnt] = await Promise.all([
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM journal_lines WHERE account_id = ?', [id]),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM expense_vouchers WHERE account_id = ?', [id]),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM chart_of_accounts WHERE parent_id = ?', [id]),
    queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM finance_cash_bank_accounts WHERE coa_code = ?', [acct.code]),
  ]);
  if (Number(jlCnt?.cnt || 0) > 0 || Number(evCnt?.cnt || 0) > 0 || Number(childCnt?.cnt || 0) > 0 || Number(cbCnt?.cnt || 0) > 0) {
    return res.status(409).json({
      error: `Cannot delete account ${acct.code}: it is referenced by posted journals, expenses, cash/bank accounts, or child accounts. Deactivate it instead.`,
    });
  }

  await execute('DELETE FROM chart_of_accounts WHERE id = ?', [id]);
  await writeAuditLog({
    user: req.user,
    action: 'finance.coa.delete',
    entityType: 'chart_of_account',
    entityId: id,
    before: acct,
    req,
  });
  res.json({ ok: true });
});

router.post('/accounting/payroll-components', requireAuth, requirePermission('finance.payroll.generate', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const { code, name, component_type, calc_method = 'fixed', default_value = 0, account_code = '5100', is_recurring = true, is_taxable = true, is_pensionable = false } = req.body || {};
  const cleanCode = String(code || '').trim().toUpperCase();
  const cleanName = String(name || '').trim();
  if (!cleanCode || !cleanName || !['earning', 'deduction'].includes(String(component_type))) {
    return res.status(400).json({ error: 'Code, name, and component_type (earning/deduction) are required.' });
  }
  const existing = await queryOne('SELECT id FROM payroll_components WHERE code = ?', [cleanCode]);
  if (existing) return res.status(409).json({ error: `Payroll component ${cleanCode} already exists.` });

  const ins = await execute(
    `INSERT INTO payroll_components (code, name, component_type, calc_method, default_value, account_code, is_recurring, is_taxable, is_pensionable, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [cleanCode, cleanName, component_type, calc_method, Number(default_value || 0), account_code, is_recurring ? 1 : 0, is_taxable ? 1 : 0, is_pensionable ? 1 : 0]
  );
  await writeAuditLog({
    user: req.user,
    action: 'finance.payroll_component.create',
    entityType: 'payroll_component',
    entityId: ins.insertId,
    after: { code: cleanCode, name: cleanName, component_type, account_code },
    req,
  });
  res.status(201).json({ id: ins.insertId });
});

router.put('/accounting/payroll-components/:id', requireAuth, requirePermission('finance.payroll.generate', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const { name, calc_method, default_value, account_code, is_recurring, is_taxable, is_pensionable, active } = req.body || {};
  await execute(
    `UPDATE payroll_components
     SET name = COALESCE(?, name),
         calc_method = COALESCE(?, calc_method),
         default_value = COALESCE(?, default_value),
         account_code = COALESCE(?, account_code),
         is_recurring = COALESCE(?, is_recurring),
         is_taxable = COALESCE(?, is_taxable),
         is_pensionable = COALESCE(?, is_pensionable),
         active = COALESCE(?, active)
     WHERE id = ?`,
    [
      name?.trim() || null,
      calc_method || null,
      default_value !== undefined ? Number(default_value) : null,
      account_code || null,
      is_recurring !== undefined ? (is_recurring ? 1 : 0) : null,
      is_taxable !== undefined ? (is_taxable ? 1 : 0) : null,
      is_pensionable !== undefined ? (is_pensionable ? 1 : 0) : null,
      active !== undefined ? (active ? 1 : 0) : null,
      id,
    ]
  );
  res.json({ ok: true });
});

router.post('/accounting/periods/close', requireAuth, requirePermission('accounting.period.manage'), async (req: AuthRequest, res: Response) => {
  const periodCode = String(req.body?.period_code || '').trim();
  if (!/^\d{4}-\d{2}$/.test(periodCode)) {
    return res.status(400).json({ error: 'period_code must be formatted as YYYY-MM.' });
  }
  const [yr, mo] = periodCode.split('-').map(Number);
  const startDate = `${periodCode}-01`;
  const endDate = new Date(Date.UTC(yr, mo, 0)).toISOString().slice(0, 10);

  const existing = await queryOne<{ id: number; status: string }>('SELECT id, status FROM accounting_periods WHERE period_code = ?', [periodCode]);
  if (existing?.status === 'closed') {
    return res.status(409).json({ error: `Accounting period ${periodCode} is already closed.` });
  }

  if (existing) {
    await execute("UPDATE accounting_periods SET status = 'closed', closed_by = ?, closed_at = ? WHERE id = ?", [
      req.user!.id,
      nowSql(),
      existing.id,
    ]);
  } else {
    await execute(
      "INSERT INTO accounting_periods (period_code, start_date, end_date, status, closed_by, closed_at) VALUES (?, ?, ?, 'closed', ?, ?)",
      [periodCode, startDate, endDate, req.user!.id, nowSql()]
    );
  }

  await writeAuditLog({
    user: req.user,
    action: 'accounting.period.close',
    entityType: 'accounting_period',
    entityId: periodCode,
    after: { periodCode, startDate, endDate },
    req,
  });

  res.json({ ok: true, periodCode, status: 'closed' });
});

router.post('/accounting/journal', requireAuth, requirePermission('accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const { entry_date, description, lines } = req.body || {};
  if (!description?.trim() || !Array.isArray(lines) || lines.length < 2) {
    return res.status(400).json({ error: 'Description and at least 2 journal lines are required.' });
  }
  try {
    const posted = await withTransaction(async () => {
      const je = await postJournalEntry({
        entryDate: entry_date,
        sourceType: 'manual',
        description: description.trim(),
        postedBy: req.user!.id,
        lines,
      });
      await writeAuditLog({
        user: req.user,
        action: 'accounting.journal.create',
        entityType: 'journal_entry',
        entityId: je.entryId,
        after: { entryNumber: je.entryNumber, totalDebit: je.totalDebit, description: description.trim() },
        req,
      });
      return je;
    });
    broadcastClinicEvent('finance:updated', { type: 'journal', entryNumber: posted.entryNumber });
    res.status(201).json(posted);
  } catch (err) {
    const status = (err as Error & { status?: number }).status || 400;
    res.status(status).json({ error: (err as Error).message });
  }
});

router.post('/accounting/journals/:id/reverse', requireAuth, requirePermission('accounting.journal.reverse', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const origId = Number(req.params.id);
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 5) {
    return res.status(400).json({ error: 'A formal reversal reason (minimum 5 characters) is required.' });
  }

  const result = await withTransaction(async () => {
    const orig = await queryOne<{
      id: number;
      entry_number: string;
      entry_date: string;
      description: string;
      reversal_of_id: number | null;
    }>('SELECT * FROM journal_entries WHERE id = ?', [origId]);
    if (!orig) return { ok: false as const, error: 'Journal entry not found.', httpStatus: 404 };
    if (orig.reversal_of_id) {
      return { ok: false as const, error: 'Cannot reverse an entry that is already a reversal.', httpStatus: 409 };
    }
    const alreadyReversed = await queryOne<{ entry_number: string }>(
      'SELECT entry_number FROM journal_entries WHERE reversal_of_id = ?',
      [origId]
    );
    if (alreadyReversed) {
      return { ok: false as const, error: `Journal entry already reversed by ${alreadyReversed.entry_number}.`, httpStatus: 409 };
    }

    const origLines = await query<{ code: string; debit: number; credit: number; memo: string | null }>(
      `SELECT coa.code, jl.debit, jl.credit, jl.memo
       FROM journal_lines jl
       INNER JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE jl.entry_id = ?`,
      [origId]
    );

    const revJe = await postJournalEntry({
      sourceType: 'reversal',
      sourceId: origId,
      reversalOfId: origId,
      description: `Reversal of ${orig.entry_number}: ${reason}`,
      postedBy: req.user!.id,
      lines: origLines.map((ln) => ({
        accountCode: ln.code,
        debit: Number(ln.credit || 0),
        credit: Number(ln.debit || 0),
        memo: `Reverse ${orig.entry_number}${ln.memo ? ` · ${ln.memo}` : ''}`,
      })),
    });

    await writeAuditLog({
      user: req.user,
      action: 'accounting.journal.reverse',
      entityType: 'journal_entry',
      entityId: revJe.entryId,
      reason,
      after: { reversedEntryId: origId, reversedEntryNumber: orig.entry_number, reversalEntryNumber: revJe.entryNumber },
      req,
    });
    return { ok: true as const, ...revJe };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('finance:updated', { type: 'journal_reversal', entryId: result.entryId });
  res.status(201).json(result);
});

router.post('/accounting/ap/:id/pay', requireAuth, requirePermission('accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const billId = Number(req.params.id);
  const { amount, payment_method = 'bank_transfer' } = req.body || {};
  const payAmt = Number(amount || 0);
  if (payAmt <= 0) return res.status(400).json({ error: 'Positive payment amount is required.' });

  const result = await withTransaction(async () => {
    const bill = await queryOne<{ id: number; bill_number: string; supplier_name: string; total_amount: number; paid_amount: number; status: string }>(
      'SELECT * FROM supplier_bills WHERE id = ?',
      [billId]
    );
    if (!bill) return { ok: false as const, error: 'Supplier bill not found', httpStatus: 404 };
    const rem = Number((Number(bill.total_amount) - Number(bill.paid_amount)).toFixed(2));
    if (rem <= 0) return { ok: false as const, error: 'Bill is already paid.', httpStatus: 409 };
    if (payAmt > rem + 0.01) {
      return {
        ok: false as const,
        error: `Payment amount (${payAmt.toFixed(2)}) exceeds remaining supplier bill balance (${rem.toFixed(2)}).`,
        httpStatus: 400,
      };
    }
    const actualPay = Number(Math.min(payAmt, rem).toFixed(2));
    const nextPaid = Number((Number(bill.paid_amount) + actualPay).toFixed(2));
    const nextStatus = nextPaid >= Number(bill.total_amount) - 0.01 ? 'paid' : 'partial';

    await execute('UPDATE supplier_bills SET paid_amount = ?, status = ? WHERE id = ?', [nextPaid, nextStatus, billId]);
    const je = await postJournalEntry({
      sourceType: 'ap_payment',
      sourceId: billId,
      description: `Supplier AP payment ${bill.bill_number} (${bill.supplier_name})`,
      postedBy: req.user!.id,
      lines: [
        { accountCode: '2100', debit: actualPay, memo: bill.bill_number },
        { accountCode: payment_method === 'cash' ? '1010' : '1020', credit: actualPay, memo: bill.supplier_name },
      ],
    });
    await writeAuditLog({
      user: req.user,
      action: 'accounting.ap.pay',
      entityType: 'supplier_bill',
      entityId: billId,
      after: { billNumber: bill.bill_number, paid: actualPay, status: nextStatus, entryNumber: je.entryNumber },
      req,
    });
    return { ok: true as const, paid: actualPay, status: nextStatus, entryNumber: je.entryNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(result);
});

router.post('/accounting/ar-claims', requireAuth, requirePermission('accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const { invoice_id, notes } = req.body || {};
  if (!invoice_id) return res.status(400).json({ error: 'invoice_id is required' });

  const result = await withTransaction(async () => {
    const inv = await queryOne<{ id: number; invoice_number: string; patient_id: number; payer_name: string | null; total_amount: number }>(
      'SELECT * FROM invoices WHERE id = ?',
      [Number(invoice_id)]
    );
    if (!inv) return { ok: false as const, error: 'Credit/Insurance invoice not found', httpStatus: 404 };
    const existing = await queryOne('SELECT id FROM insurance_claims WHERE invoice_id = ?', [inv.id]);
    if (existing) return { ok: false as const, error: 'Insurance claim already submitted for this invoice.', httpStatus: 409 };

    const claimNumber = await nextSequence('CLM');
    const clmRes = await execute(
      `INSERT INTO insurance_claims (claim_number, payer_name, invoice_id, patient_id, billed_amount, settled_amount, status, submitted_at, notes)
       VALUES (?, ?, ?, ?, ?, 0, 'submitted', ?, ?)`,
      [claimNumber, inv.payer_name || 'Insurance Payer', inv.id, inv.patient_id, Number(inv.total_amount), nowSql(), notes || null]
    );

    const alreadyRecognized = await hasInvoiceAccrualJE(inv.id);
    if (!alreadyRecognized && Number(inv.total_amount) > 0) {
      const revLines = await buildPerLineRevenueLines(inv.id, Number(inv.total_amount), 'credit', inv.invoice_number);
      await postJournalEntry({
        sourceType: 'ar_claim',
        sourceId: clmRes.insertId,
        description: `Insurance claim ${claimNumber} (${inv.invoice_number})`,
        postedBy: req.user!.id,
        lines: [{ accountCode: '1100', debit: Number(inv.total_amount), memo: claimNumber }, ...revLines],
      });
    }

    await writeAuditLog({
      user: req.user,
      action: 'accounting.ar.submit',
      entityType: 'insurance_claim',
      entityId: clmRes.insertId,
      patientId: inv.patient_id,
      after: { claimNumber, invoiceNumber: inv.invoice_number, amount: inv.total_amount },
      req,
    });
    return { ok: true as const, id: clmRes.insertId, claimNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.status(201).json(result);
});

router.post('/accounting/ar-claims/:id/settle', requireAuth, requirePermission('accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const claimId = Number(req.params.id);
  const { amount, notes } = req.body || {};
  const settleAmt = Number(amount || 0);
  if (settleAmt <= 0) return res.status(400).json({ error: 'Positive settlement amount is required.' });

  const result = await withTransaction(async () => {
    const clm = await queryOne<{
      id: number;
      claim_number: string;
      payer_name: string;
      invoice_id: number;
      patient_id: number;
      billed_amount: number;
      settled_amount: number;
    }>('SELECT * FROM insurance_claims WHERE id = ?', [claimId]);
    if (!clm) return { ok: false as const, error: 'Insurance claim not found', httpStatus: 404 };

    const rem = Number((Number(clm.billed_amount) - Number(clm.settled_amount)).toFixed(2));
    const apply = Math.min(settleAmt, rem);
    if (apply <= 0) return { ok: false as const, error: 'Claim is already fully settled.', httpStatus: 409 };

    const nextSettled = Number((Number(clm.settled_amount) + apply).toFixed(2));
    const nextStatus = nextSettled >= Number(clm.billed_amount) - 0.01 ? 'settled' : 'partial';

    await execute('UPDATE insurance_claims SET settled_amount = ?, status = ?, settled_at = ?, notes = COALESCE(?, notes) WHERE id = ?', [
      nextSettled,
      nextStatus,
      nowSql(),
      notes || null,
      claimId,
    ]);

    await execute(
      "UPDATE invoices SET paid_amount = paid_amount + ?, status = CASE WHEN paid_amount + ? >= total_amount - 0.01 THEN 'paid' ELSE 'partial' END WHERE id = ?",
      [apply, apply, clm.invoice_id]
    );

    const je = await postJournalEntry({
      sourceType: 'ar_settle',
      sourceId: claimId,
      description: `Insurance claim settlement ${clm.claim_number} (${clm.payer_name})`,
      postedBy: req.user!.id,
      lines: [
        { accountCode: '1020', debit: apply, memo: clm.claim_number },
        { accountCode: '1100', credit: apply, memo: clm.payer_name },
      ],
    });
    await writeAuditLog({
      user: req.user,
      action: 'accounting.ar.settle',
      entityType: 'insurance_claim',
      entityId: claimId,
      patientId: clm.patient_id,
      after: { claimNumber: clm.claim_number, settled: apply, status: nextStatus, entryNumber: je.entryNumber },
      req,
    });
    return { ok: true as const, settled: apply, status: nextStatus, entryNumber: je.entryNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(result);
});

router.post('/accounting/expenses', requireAuth, requirePermission('accounting.ledger.manage', 'accounting.expense.create'), async (req: AuthRequest, res: Response) => {
  const {
    expense_date,
    category,
    account_code = '5200',
    payee_name,
    amount,
    payment_method = 'bank_transfer',
    description,
    reference_number,
    attachment_ref,
    cash_bank_account_id,
    auto_post = true,
  } = req.body || {};
  const amt = Number(Number(amount || 0).toFixed(2));
  if (!category?.trim() || !payee_name?.trim() || amt <= 0 || !description?.trim()) {
    return res.status(400).json({ error: 'Category, payee, positive amount, and description are required.' });
  }
  if (!['bank_transfer', 'cash'].includes(String(payment_method))) {
    return res.status(400).json({ error: 'Payment method must be bank_transfer or cash.' });
  }
  const acct = await queryOne<{ id: number; code: string; name: string; account_type: string }>(
    'SELECT id, code, name, account_type FROM chart_of_accounts WHERE code = ? AND active = 1',
    [account_code]
  );
  if (!acct || acct.account_type !== 'expense') {
    return res.status(400).json({ error: 'Select a valid active Expense GL account.' });
  }

  const settings = await getClinicSettings();
  const voucherDate = expense_date ? String(expense_date).slice(0, 10) : await getClinicToday();
  try {
    await assertOpenAccountingPeriod(voucherDate);
  } catch (err) {
    return res.status((err as Error & { status?: number }).status || 409).json({ error: (err as Error).message });
  }

  let cbAcct: { id: number; coa_code: string; account_name: string } | null = null;
  if (cash_bank_account_id) {
    cbAcct = await queryOne<{ id: number; coa_code: string; account_name: string }>(
      'SELECT id, coa_code, account_name FROM finance_cash_bank_accounts WHERE id = ? AND active = 1',
      [Number(cash_bank_account_id)]
    );
  } else {
    const targetCoa = payment_method === 'cash' ? '1010' : '1020';
    cbAcct = await queryOne<{ id: number; coa_code: string; account_name: string }>(
      'SELECT id, coa_code, account_name FROM finance_cash_bank_accounts WHERE coa_code = ? AND active = 1 ORDER BY id ASC LIMIT 1',
      [targetCoa]
    );
  }

  const canApproveOwnUnderLimit = amt <= settings.expenseAutoPostLimit && hasPermission(req.user!, 'accounting.ledger.manage');
  const hasExplicitApprove = hasPermission(req.user!, 'accounting.expense.approve');
  const shouldAutoPost = auto_post !== false && (canApproveOwnUnderLimit || (hasExplicitApprove && amt <= settings.expenseAutoPostLimit));

  const created = await withTransaction(async () => {
    const voucherNumber = await nextSequence('EXP');
    const status = shouldAutoPost ? 'paid' : 'pending';
    const inserted = await execute(
      `INSERT INTO expense_vouchers (voucher_number, expense_date, category, account_id, payee_name, amount, paid_amount, payment_method, cash_bank_account_id, reference_number, attachment_ref, description, status, requested_by, approved_by, paid_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        voucherNumber,
        voucherDate,
        category.trim(),
        acct.id,
        payee_name.trim(),
        amt,
        shouldAutoPost ? amt : 0,
        payment_method,
        cbAcct?.id || null,
        reference_number?.trim() || null,
        attachment_ref?.trim() || null,
        description.trim(),
        status,
        req.user!.id,
        shouldAutoPost ? req.user!.id : null,
        shouldAutoPost ? nowSql() : null,
      ]
    );

    let entryNumber: string | null = null;
    let journalEntryId: number | null = null;
    if (shouldAutoPost) {
      const creditCode = cbAcct?.coa_code || (payment_method === 'cash' ? '1010' : '1020');
      const je = await postJournalEntry({
        entryDate: voucherDate,
        sourceType: 'expense',
        sourceId: inserted.insertId,
        description: `Expense ${voucherNumber}: ${payee_name.trim()} (${category.trim()})`,
        postedBy: req.user!.id,
        lines: [
          { accountCode: acct.code, debit: amt, memo: description.trim() },
          {
            accountCode: creditCode,
            credit: amt,
            memo: `${voucherNumber} · ${cbAcct?.account_name || (payment_method === 'cash' ? 'Petty Cash' : 'Operating Bank')}`,
          },
        ],
      });
      entryNumber = je.entryNumber;
      journalEntryId = je.entryId;

      if (cbAcct) {
        await execute('UPDATE finance_cash_bank_accounts SET current_balance = ROUND(current_balance - ?, 2) WHERE id = ?', [amt, cbAcct.id]);
        const fpNum = await nextSequence('FPV');
        await execute(
          `INSERT INTO finance_payments (payment_number, payment_date, payment_category, payee_name, cash_bank_account_id, payment_method, amount, reference_no, attachment_ref, linked_type, linked_id, notes, journal_entry_id, created_by)
           VALUES (?, ?, 'expense', ?, ?, ?, ?, ?, ?, 'expense', ?, ?, ?, ?)`,
          [fpNum, voucherDate, payee_name.trim(), cbAcct.id, payment_method, amt, reference_number?.trim() || voucherNumber, attachment_ref?.trim() || null, inserted.insertId, description.trim(), je.entryId, req.user!.id]
        );
      }
    } else {
      await createNotification({
        targetRole: 'MGR',
        title: 'Expense Voucher Pending Approval',
        message: `${voucherNumber} for ${settings.currencySymbol}${amt.toFixed(2)} (${payee_name.trim()}) requires approval.`,
        severity: 'warning',
        entityType: 'expense_voucher',
        entityId: inserted.insertId,
      });
    }

    await writeAuditLog({
      user: req.user,
      action: 'accounting.expense.create',
      entityType: 'expense_voucher',
      entityId: inserted.insertId,
      after: {
        voucherNumber,
        expense_date: voucherDate,
        account_code: acct.code,
        payee_name: payee_name.trim(),
        amount: amt,
        payment_method,
        status,
        entryNumber,
      },
      req,
    });

    return { id: inserted.insertId, voucherNumber, status, entryNumber, journalEntryId };
  });

  broadcastClinicEvent('finance:updated', { type: 'expense', voucherNumber: created.voucherNumber });
  res.status(201).json(created);
});

router.post('/accounting/expenses/:id/decide', requireAuth, requirePermission('accounting.expense.approve', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const { decision, cash_bank_account_id } = req.body || {};
  if (!['approved', 'paid', 'rejected'].includes(decision)) {
    return res.status(400).json({ error: 'Decision must be approved, paid (approve & pay immediately), or rejected.' });
  }

  const result = await withTransaction(async () => {
    const ev = await queryOne<{
      id: number;
      voucher_number: string;
      expense_date: string;
      payee_name: string;
      amount: number;
      payment_method: string;
      cash_bank_account_id: number | null;
      reference_number: string | null;
      attachment_ref: string | null;
      description: string;
      status: string;
      requested_by: number;
      account_code: string;
    }>(
      `SELECT ev.*, coa.code AS account_code
       FROM expense_vouchers ev
       INNER JOIN chart_of_accounts coa ON coa.id = ev.account_id
       WHERE ev.id = ?`,
      [id]
    );
    if (!ev) return { ok: false as const, error: 'Expense voucher not found', httpStatus: 404 };
    if (ev.status !== 'pending') return { ok: false as const, error: 'Expense voucher already processed.', httpStatus: 409 };
    assertDifferentUser(req.user!.id, ev.requested_by, 'approve or reject an expense voucher you created');

    await assertOpenAccountingPeriod(ev.expense_date || (await getClinicToday()));

    let entryNumber: string | null = null;
    if (decision === 'rejected') {
      await execute("UPDATE expense_vouchers SET status = 'rejected', approved_by = ? WHERE id = ?", [req.user!.id, id]);
    } else if (decision === 'approved') {
      const je = await postJournalEntry({
        entryDate: ev.expense_date,
        sourceType: 'expense',
        sourceId: id,
        description: `Approved Expense Payable ${ev.voucher_number}: ${ev.payee_name}`,
        postedBy: req.user!.id,
        lines: [
          { accountCode: ev.account_code, debit: Number(ev.amount), memo: ev.description },
          { accountCode: '2100', credit: Number(ev.amount), memo: `${ev.voucher_number} payable` },
        ],
      });
      entryNumber = je.entryNumber;
      await execute("UPDATE expense_vouchers SET status = 'approved', approved_by = ? WHERE id = ?", [req.user!.id, id]);
    } else {
      const cbId = cash_bank_account_id ? Number(cash_bank_account_id) : ev.cash_bank_account_id;
      let cbAcct = cbId
        ? await queryOne<{ id: number; coa_code: string; account_name: string }>('SELECT id, coa_code, account_name FROM finance_cash_bank_accounts WHERE id = ? AND active = 1', [cbId])
        : null;
      if (!cbAcct) {
        cbAcct = await queryOne<{ id: number; coa_code: string; account_name: string }>(
          'SELECT id, coa_code, account_name FROM finance_cash_bank_accounts WHERE coa_code = ? AND active = 1 ORDER BY id ASC LIMIT 1',
          [ev.payment_method === 'cash' ? '1010' : '1020']
        );
      }
      const creditCode = cbAcct?.coa_code || (ev.payment_method === 'cash' ? '1010' : '1020');
      const je = await postJournalEntry({
        entryDate: ev.expense_date,
        sourceType: 'expense',
        sourceId: id,
        description: `Expense ${ev.voucher_number}: ${ev.payee_name}`,
        postedBy: req.user!.id,
        lines: [
          { accountCode: ev.account_code, debit: Number(ev.amount), memo: ev.description },
          { accountCode: creditCode, credit: Number(ev.amount), memo: ev.voucher_number },
        ],
      });
      entryNumber = je.entryNumber;
      await execute("UPDATE expense_vouchers SET status = 'paid', paid_amount = ?, cash_bank_account_id = ?, approved_by = ?, paid_at = ? WHERE id = ?", [
        Number(ev.amount),
        cbAcct?.id || null,
        req.user!.id,
        nowSql(),
        id,
      ]);
      if (cbAcct) {
        await execute('UPDATE finance_cash_bank_accounts SET current_balance = ROUND(current_balance - ?, 2) WHERE id = ?', [Number(ev.amount), cbAcct.id]);
        const fpNum = await nextSequence('FPV');
        await execute(
          `INSERT INTO finance_payments (payment_number, payment_date, payment_category, payee_name, cash_bank_account_id, payment_method, amount, reference_no, attachment_ref, linked_type, linked_id, notes, journal_entry_id, created_by)
           VALUES (?, ?, 'expense', ?, ?, ?, ?, ?, ?, 'expense', ?, ?, ?, ?)`,
          [fpNum, ev.expense_date, ev.payee_name, cbAcct.id, ev.payment_method, Number(ev.amount), ev.reference_number || ev.voucher_number, ev.attachment_ref, id, ev.description, je.entryId, req.user!.id]
        );
      }
    }

    await writeAuditLog({
      user: req.user,
      action: `accounting.expense.${decision}`,
      entityType: 'expense_voucher',
      entityId: id,
      after: { voucherNumber: ev.voucher_number, decision, entryNumber },
      req,
    });
    return { ok: true as const, status: decision, entryNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('finance:updated', { type: 'expense_decide', id });
  res.json(result);
});

router.post('/accounting/expenses/:id/pay', requireAuth, requirePermission('finance.payment.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const { amount, cash_bank_account_id, payment_method = 'bank_transfer', payment_date, reference_no, notes } = req.body || {};
  const payAmt = Number(Number(amount || 0).toFixed(2));
  if (payAmt <= 0) return res.status(400).json({ error: 'Positive payment amount is required.' });
  const payDate = payment_date ? String(payment_date).slice(0, 10) : await getClinicToday();

  const result = await withTransaction(async () => {
    await assertOpenAccountingPeriod(payDate);
    const ev = await queryOne<{
      id: number;
      voucher_number: string;
      payee_name: string;
      amount: number;
      paid_amount: number;
      status: string;
      description: string;
    }>('SELECT * FROM expense_vouchers WHERE id = ?', [id]);
    if (!ev) return { ok: false as const, error: 'Expense voucher not found.', httpStatus: 404 };
    if (!['approved', 'partial'].includes(ev.status)) {
      return { ok: false as const, error: `Expense voucher must be approved before disbursement (current: ${ev.status}).`, httpStatus: 409 };
    }
    const remaining = Number((Number(ev.amount) - Number(ev.paid_amount || 0)).toFixed(2));
    if (remaining <= 0) return { ok: false as const, error: 'Expense voucher is already fully paid.', httpStatus: 409 };
    if (payAmt > remaining + 0.01) {
      return {
        ok: false as const,
        error: `Payment amount (${payAmt.toFixed(2)}) exceeds remaining expense voucher balance (${remaining.toFixed(2)}).`,
        httpStatus: 400,
      };
    }
    const actualPay = Number(Math.min(payAmt, remaining).toFixed(2));

    let cbAcct = cash_bank_account_id
      ? await queryOne<{ id: number; coa_code: string; account_name: string }>('SELECT id, coa_code, account_name FROM finance_cash_bank_accounts WHERE id = ? AND active = 1', [Number(cash_bank_account_id)])
      : null;
    if (!cbAcct) {
      cbAcct = await queryOne<{ id: number; coa_code: string; account_name: string }>(
        'SELECT id, coa_code, account_name FROM finance_cash_bank_accounts WHERE coa_code = ? AND active = 1 ORDER BY id ASC LIMIT 1',
        [payment_method === 'cash' ? '1010' : '1020']
      );
    }
    if (!cbAcct) return { ok: false as const, error: 'Active Cash/Bank account not found.', httpStatus: 400 };

    const nextPaid = Number((Number(ev.paid_amount || 0) + actualPay).toFixed(2));
    const nextStatus = nextPaid >= Number(ev.amount) - 0.01 ? 'paid' : 'partial';

    const je = await postJournalEntry({
      entryDate: payDate,
      sourceType: 'expense_payment',
      sourceId: id,
      description: `Expense Disbursement ${ev.voucher_number} (${ev.payee_name})`,
      postedBy: req.user!.id,
      lines: [
        { accountCode: '2100', debit: actualPay, memo: `Settle ${ev.voucher_number}` },
        { accountCode: cbAcct.coa_code, credit: actualPay, memo: cbAcct.account_name },
      ],
    });

    await execute('UPDATE expense_vouchers SET paid_amount = ?, status = ?, cash_bank_account_id = ?, paid_at = ? WHERE id = ?', [
      nextPaid,
      nextStatus,
      cbAcct.id,
      nowSql(),
      id,
    ]);
    await execute('UPDATE finance_cash_bank_accounts SET current_balance = ROUND(current_balance - ?, 2) WHERE id = ?', [actualPay, cbAcct.id]);

    const fpNum = await nextSequence('FPV');
    await execute(
      `INSERT INTO finance_payments (payment_number, payment_date, payment_category, payee_name, cash_bank_account_id, payment_method, amount, reference_no, linked_type, linked_id, notes, journal_entry_id, created_by)
       VALUES (?, ?, 'expense', ?, ?, ?, ?, ?, 'expense', ?, ?, ?, ?)`,
      [fpNum, payDate, ev.payee_name, cbAcct.id, payment_method, actualPay, reference_no?.trim() || ev.voucher_number, id, notes?.trim() || ev.description, je.entryId, req.user!.id]
    );

    await writeAuditLog({
      user: req.user,
      action: 'accounting.expense.pay',
      entityType: 'expense_voucher',
      entityId: id,
      after: { voucherNumber: ev.voucher_number, paid: actualPay, status: nextStatus, paymentNumber: fpNum, entryNumber: je.entryNumber },
      req,
    });
    return { ok: true as const, paid: actualPay, status: nextStatus, paymentNumber: fpNum, entryNumber: je.entryNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('finance:updated', { type: 'expense_pay', id });
  res.json(result);
});

router.post('/accounting/grvs', requireAuth, requirePermission('finance.grv.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const {
    supplier_name,
    invoice_ref,
    delivery_date,
    received_date,
    department_name = 'Main Store',
    attachment_ref,
    notes,
    approve_immediately = false,
    item_id,
    new_item_name,
    new_item_category = 'consumable',
    batch_number,
    expiry_date,
    quantity,
    unit_cost,
    unit_selling_price,
    brand_sku_id,
  } = req.body || {};

  if (approve_immediately) {
    return res.status(403).json({
      error: 'Segregation of Duties Violation: GRVs must be saved as pending and approved by a separate Finance or Manager user.',
    });
  }

  const qty = Number(quantity || 0);
  const cost = Number(unit_cost || 0);
  if (!supplier_name?.trim() || (!item_id && !new_item_name?.trim()) || !batch_number?.trim() || qty <= 0 || cost < 0) {
    return res.status(400).json({ error: 'Supplier, item, batch number, positive quantity, and valid unit cost are required.' });
  }
  const recDate = received_date ? String(received_date).slice(0, 10) : await getClinicToday();

  const result = await withTransaction(async () => {
    await assertOpenAccountingPeriod(recDate);

    if (invoice_ref?.trim()) {
      const dup = await queryOne<{ grn_number: string }>(
        'SELECT grn_number FROM goods_receipts WHERE LOWER(supplier_name) = LOWER(?) AND LOWER(invoice_ref) = LOWER(?) LIMIT 1',
        [supplier_name.trim(), invoice_ref.trim()]
      );
      if (dup) {
        return {
          ok: false as const,
          error: `Duplicate supplier invoice reference '${invoice_ref.trim()}' for ${supplier_name.trim()} (already in ${dup.grn_number}).`,
          httpStatus: 409,
        };
      }
    }

    let targetItem: { id: number; code: string; name: string; category: string } | null = null;
    let resolvedBrand: { id: number; requires_expiry: number; default_selling_price: number } | null = null;
    if (item_id) {
      targetItem = await queryOne<{ id: number; code: string; name: string; category: string }>(
        'SELECT id, code, name, category FROM store_items WHERE id = ?',
        [Number(item_id)]
      );
      if (!targetItem) return { ok: false as const, error: 'Store item not found.', httpStatus: 404 };
      resolvedBrand = await queryOne<{ id: number; requires_expiry: number; default_selling_price: number }>(
        `SELECT ib.id, COALESCE(im.requires_expiry, 1) AS requires_expiry, ib.default_selling_price
         FROM inventory_brand_skus ib
         INNER JOIN inventory_item_masters im ON im.id = ib.master_id
         WHERE ${brand_sku_id ? 'ib.id = ?' : 'ib.store_item_id = ?'} LIMIT 1`,
        [brand_sku_id ? Number(brand_sku_id) : targetItem.id]
      );
    } else {
      const genCode = `GRV-${Date.now().toString().slice(-5)}`;
      const safeCat = ['medicine', 'reagent', 'consumable'].includes(new_item_category) ? new_item_category : 'consumable';
      const itemIns = await execute(
        'INSERT INTO store_items (code, name, category, unit, reorder_level, unit_cost, selling_price) VALUES (?, ?, ?, ?, 10, ?, ?)',
        [genCode, new_item_name.trim(), safeCat, 'Unit', cost, Number((cost * 1.3).toFixed(2))]
      );
      targetItem = { id: itemIns.insertId, code: genCode, name: new_item_name.trim(), category: safeCat };
    }

    const requiresExp = resolvedBrand ? Number(resolvedBrand.requires_expiry) === 1 : targetItem.category !== 'consumable';
    const cleanExp = expiry_date ? String(expiry_date).slice(0, 10) : null;
    if (requiresExp && !cleanExp) {
      return { ok: false as const, error: 'Expiry date is mandatory for medicines and expiry-tracked reagents.', httpStatus: 400 };
    }
    const sellPrice =
      unit_selling_price !== undefined && unit_selling_price !== ''
        ? Math.max(0, Number(unit_selling_price))
        : Number(resolvedBrand?.default_selling_price || 0);

    const grnNumber = await nextSequence('GRN');
    const totalCost = Number((qty * cost).toFixed(2));
    const appStatus = approve_immediately ? 'approved' : 'pending';

    const grnRes = await execute(
      `INSERT INTO goods_receipts (grn_number, supplier_name, invoice_ref, delivery_date, received_date, department_name, attachment_ref, approval_status, approved_by, approved_at, total_cost, notes, received_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        grnNumber,
        supplier_name.trim(),
        invoice_ref?.trim() || null,
        delivery_date || recDate,
        recDate,
        department_name.trim(),
        attachment_ref?.trim() || null,
        appStatus,
        approve_immediately ? req.user!.id : null,
        approve_immediately ? nowSql() : null,
        totalCost,
        notes?.trim() || null,
        req.user!.id,
      ]
    );

    await execute(
      'INSERT INTO grn_items (grn_id, item_id, brand_sku_id, batch_number, expiry_date, quantity, unit_cost, unit_selling_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [grnRes.insertId, targetItem.id, resolvedBrand?.id ?? null, batch_number.trim(), cleanExp, qty, cost, sellPrice]
    );

    let billNumber: string | null = null;
    let entryNumber: string | null = null;
    if (approve_immediately) {
      const batchRes = await execute(
        "INSERT INTO stock_batches (item_id, brand_sku_id, location, batch_number, expiry_date, initial_qty, qty_on_hand, unit_cost, unit_selling_price, status) VALUES (?, ?, 'main_store', ?, ?, ?, ?, ?, ?, 'active')",
        [targetItem.id, resolvedBrand?.id ?? null, batch_number.trim(), cleanExp, qty, qty, cost, sellPrice]
      );
      let jeId: number | null = null;
      if (totalCost > 0) {
        billNumber = await nextSequence('AP');
        const dueStr = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
        await execute(
          `INSERT INTO supplier_bills (bill_number, grn_id, supplier_name, invoice_ref, bill_date, due_date, total_amount, paid_amount, status, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'open', ?)`,
          [billNumber, grnRes.insertId, supplier_name.trim(), invoice_ref?.trim() || null, recDate, dueStr, totalCost, `Posted from GRV ${grnNumber}`]
        );
        const je = await postJournalEntry({
          entryDate: recDate,
          sourceType: 'grn',
          sourceId: grnRes.insertId,
          description: `Finance GRV ${grnNumber} (${supplier_name.trim()})`,
          postedBy: req.user!.id,
          lines: [
            { accountCode: '1200', debit: totalCost, memo: `${targetItem.code} x ${qty}` },
            { accountCode: '2100', credit: totalCost, memo: `${billNumber} payable to ${supplier_name.trim()}` },
          ],
        });
        jeId = je.entryId;
        entryNumber = je.entryNumber;
      }
      await execute(
        `INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, journal_entry_id, created_by)
         VALUES (?, ?, 'main_store', 'grn_receive', ?, ?, ?, 'goods_receipt', ?, ?, ?)`,
        [targetItem.id, batchRes.insertId, qty, cost, totalCost, grnRes.insertId, jeId, req.user!.id]
      );
    }

    await writeAuditLog({
      user: req.user,
      action: 'finance.grv.create',
      entityType: 'goods_receipt',
      entityId: grnRes.insertId,
      after: { grnNumber, supplier_name, invoice_ref, approval_status: appStatus, totalCost, billNumber, entryNumber },
      req,
    });

    return { ok: true as const, id: grnRes.insertId, grnNumber, approval_status: appStatus, billNumber, entryNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.status(201).json(result);
});

// Approving a GRV creates the supplier payable, so it is a Finance/Manager duty, not a storekeeper one.
router.post('/accounting/grvs/:id/decide', requireAuth, requirePermission('accounting.ledger.manage', 'accounting.expense.approve'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const { decision, reason } = req.body || {};
  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ error: 'Decision must be approved or rejected.' });
  }

  const result = await withTransaction(async () => {
    const grn = await queryOne<{
      id: number;
      grn_number: string;
      supplier_name: string;
      invoice_ref: string | null;
      received_date: string | null;
      received_by: number | null;
      total_cost: number;
      approval_status: string;
    }>('SELECT * FROM goods_receipts WHERE id = ?', [id]);
    if (!grn) return { ok: false as const, error: 'GRV not found.', httpStatus: 404 };
    if (grn.received_by != null && Number(grn.received_by) === req.user!.id) {
      return {
        ok: false as const,
        error: 'Segregation of Duties Violation: Cannot approve or reject a GRV you created/received.',
        httpStatus: 403,
      };
    }
    if (grn.approval_status !== 'pending') {
      return { ok: false as const, error: `GRV is already ${grn.approval_status}.`, httpStatus: 409 };
    }

    if (decision === 'rejected') {
      await execute("UPDATE goods_receipts SET approval_status = 'rejected', approved_by = ?, approved_at = ?, rejected_reason = ? WHERE id = ?", [
        req.user!.id,
        nowSql(),
        reason?.trim() || 'Rejected by Finance',
        id,
      ]);
      await writeAuditLog({ user: req.user, action: 'finance.grv.reject', entityType: 'goods_receipt', entityId: id, reason: reason || null, req });
      return { ok: true as const, status: 'rejected' };
    }

    const recDate = grn.received_date || (await getClinicToday());
    await assertOpenAccountingPeriod(recDate);
    const items = await query<{ item_id: number; brand_sku_id: number | null; code: string; batch_number: string; expiry_date: string | null; quantity: number; unit_cost: number; unit_selling_price: number }>(
      'SELECT gi.*, si.code FROM grn_items gi INNER JOIN store_items si ON si.id = gi.item_id WHERE gi.grn_id = ?',
      [id]
    );
    const totalCost = Number(grn.total_cost || 0);
    let billNumber: string | null = null;
    let entryNumber: string | null = null;
    let jeId: number | null = null;

    if (totalCost > 0) {
      billNumber = await nextSequence('AP');
      const dueStr = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
      await execute(
        `INSERT INTO supplier_bills (bill_number, grn_id, supplier_name, invoice_ref, bill_date, due_date, total_amount, paid_amount, status, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'open', ?)`,
        [billNumber, id, grn.supplier_name, grn.invoice_ref || null, recDate, dueStr, totalCost, `Approved GRV ${grn.grn_number}`]
      );
      const je = await postJournalEntry({
        entryDate: recDate,
        sourceType: 'grn',
        sourceId: id,
        description: `Approved GRV ${grn.grn_number} (${grn.supplier_name})`,
        postedBy: req.user!.id,
        lines: [
          { accountCode: '1200', debit: totalCost, memo: `Approved GRV ${grn.grn_number}` },
          { accountCode: '2100', credit: totalCost, memo: `${billNumber} payable to ${grn.supplier_name}` },
        ],
      });
      jeId = je.entryId;
      entryNumber = je.entryNumber;
    }

    const destLocation = (grn as { destination_location?: string | null }).destination_location || 'main_store';
    for (const ln of items) {
      const bRes = await execute(
        "INSERT INTO stock_batches (item_id, brand_sku_id, location, batch_number, expiry_date, initial_qty, qty_on_hand, unit_cost, unit_selling_price, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')",
        [ln.item_id, ln.brand_sku_id ?? null, destLocation, ln.batch_number, ln.expiry_date || null, ln.quantity, ln.quantity, ln.unit_cost, Number(ln.unit_selling_price || 0)]
      );
      await execute(
        `INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, journal_entry_id, created_by)
         VALUES (?, ?, ?, 'grn_receive', ?, ?, ?, 'goods_receipt', ?, ?, ?)`,
        [ln.item_id, bRes.insertId, destLocation, ln.quantity, ln.unit_cost, Number((ln.quantity * ln.unit_cost).toFixed(2)), id, jeId, req.user!.id]
      );
      if (destLocation === 'dispensary') {
        const si = await queryOne<{ medicine_id: number | null }>('SELECT medicine_id FROM store_items WHERE id = ?', [ln.item_id]);
        if (si?.medicine_id) await syncMedicineFromBatches(si.medicine_id);
      }
    }

    await execute("UPDATE goods_receipts SET approval_status = 'approved', approved_by = ?, approved_at = ? WHERE id = ?", [req.user!.id, nowSql(), id]);
    await writeAuditLog({
      user: req.user,
      action: 'finance.grv.approve',
      entityType: 'goods_receipt',
      entityId: id,
      after: { grnNumber: grn.grn_number, billNumber, entryNumber },
      req,
    });
    return { ok: true as const, status: 'approved', billNumber, entryNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(result);
});

router.post('/accounting/payments', requireAuth, requirePermission('finance.payment.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const {
    payment_date,
    payment_category,
    payee_name,
    cash_bank_account_id,
    payment_method = 'bank_transfer',
    amount,
    debit_account_code = '5200',
    reference_no,
    attachment_ref,
    linked_type,
    linked_id,
    notes,
  } = req.body || {};

  const payAmt = Number(Number(amount || 0).toFixed(2));
  if (!payment_category?.trim() || !payee_name?.trim() || !cash_bank_account_id || payAmt <= 0) {
    return res.status(400).json({ error: 'Category, payee, cash/bank account, and positive amount are required.' });
  }
  const payDate = payment_date ? String(payment_date).slice(0, 10) : await getClinicToday();

  const result = await withTransaction(async () => {
    await assertOpenAccountingPeriod(payDate);
    const cbAcct = await queryOne<{ id: number; account_name: string; coa_code: string }>(
      'SELECT id, account_name, coa_code FROM finance_cash_bank_accounts WHERE id = ? AND active = 1',
      [Number(cash_bank_account_id)]
    );
    if (!cbAcct) return { ok: false as const, error: 'Active Cash/Bank account not found.', httpStatus: 404 };

    let effectiveDebitCode = String(debit_account_code || '5200');
    let actualPay = payAmt;

    if (linked_type === 'supplier_bill' && linked_id) {
      const bill = await queryOne<{ id: number; bill_number: string; total_amount: number; paid_amount: number }>('SELECT * FROM supplier_bills WHERE id = ?', [Number(linked_id)]);
      if (!bill) return { ok: false as const, error: 'Linked supplier bill not found.', httpStatus: 404 };
      const rem = Number((Number(bill.total_amount) - Number(bill.paid_amount)).toFixed(2));
      if (rem <= 0) return { ok: false as const, error: 'Supplier bill is already fully paid.', httpStatus: 409 };
      if (payAmt > rem + 0.01) return { ok: false as const, error: `Amount exceeds remaining bill balance (${cur()}${rem.toFixed(2)}).`, httpStatus: 409 };
      actualPay = Math.min(payAmt, rem);
      const nextPaid = Number((Number(bill.paid_amount) + actualPay).toFixed(2));
      const nextStatus = nextPaid >= Number(bill.total_amount) - 0.01 ? 'paid' : 'partial';
      await execute('UPDATE supplier_bills SET paid_amount = ?, status = ? WHERE id = ?', [nextPaid, nextStatus, bill.id]);
      effectiveDebitCode = '2100';
    } else if (linked_type === 'expense' && linked_id) {
      const ev = await queryOne<{ id: number; voucher_number: string; amount: number; paid_amount: number; status: string }>('SELECT * FROM expense_vouchers WHERE id = ?', [Number(linked_id)]);
      if (!ev) return { ok: false as const, error: 'Linked expense voucher not found.', httpStatus: 404 };
      if (!['approved', 'partial'].includes(ev.status)) {
        return { ok: false as const, error: 'Linked expense voucher must be in approved/partial state.', httpStatus: 409 };
      }
      const rem = Number((Number(ev.amount) - Number(ev.paid_amount || 0)).toFixed(2));
      if (rem <= 0) return { ok: false as const, error: 'Expense voucher is already fully paid.', httpStatus: 409 };
      if (payAmt > rem + 0.01) return { ok: false as const, error: `Amount exceeds remaining expense balance (${cur()}${rem.toFixed(2)}).`, httpStatus: 409 };
      actualPay = Math.min(payAmt, rem);
      const nextPaid = Number((Number(ev.paid_amount || 0) + actualPay).toFixed(2));
      const nextStatus = nextPaid >= Number(ev.amount) - 0.01 ? 'paid' : 'partial';
      await execute('UPDATE expense_vouchers SET paid_amount = ?, status = ?, cash_bank_account_id = ?, paid_at = ? WHERE id = ?', [
        nextPaid,
        nextStatus,
        cbAcct.id,
        nowSql(),
        ev.id,
      ]);
      effectiveDebitCode = '2100';
    } else {
      const drAcct = await queryOne<{ id: number }>('SELECT id FROM chart_of_accounts WHERE code = ? AND active = 1', [effectiveDebitCode]);
      if (!drAcct) return { ok: false as const, error: `Active debit COA account ${effectiveDebitCode} not found.`, httpStatus: 400 };
    }

    const fpNum = await nextSequence('FPV');
    const je = await postJournalEntry({
      entryDate: payDate,
      sourceType: 'finance_payment',
      description: `Payment ${fpNum} (${payment_category.trim()}): ${payee_name.trim()}`,
      postedBy: req.user!.id,
      lines: [
        { accountCode: effectiveDebitCode, debit: actualPay, memo: notes?.trim() || `${fpNum} · ${payment_category.trim()}` },
        { accountCode: cbAcct.coa_code, credit: actualPay, memo: `${fpNum} · ${cbAcct.account_name}` },
      ],
    });

    await execute('UPDATE finance_cash_bank_accounts SET current_balance = ROUND(current_balance - ?, 2) WHERE id = ?', [actualPay, cbAcct.id]);
    const ins = await execute(
      `INSERT INTO finance_payments (payment_number, payment_date, payment_category, payee_name, cash_bank_account_id, payment_method, amount, reference_no, attachment_ref, linked_type, linked_id, notes, journal_entry_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        fpNum,
        payDate,
        payment_category.trim(),
        payee_name.trim(),
        cbAcct.id,
        payment_method,
        actualPay,
        reference_no?.trim() || null,
        attachment_ref?.trim() || null,
        linked_type || null,
        linked_id ? Number(linked_id) : null,
        notes?.trim() || null,
        je.entryId,
        req.user!.id,
      ]
    );

    await writeAuditLog({
      user: req.user,
      action: 'finance.payment.create',
      entityType: 'finance_payment',
      entityId: ins.insertId,
      after: { paymentNumber: fpNum, payee_name, amount: actualPay, debit_account_code: effectiveDebitCode, entryNumber: je.entryNumber },
      req,
    });
    return { ok: true as const, id: ins.insertId, paymentNumber: fpNum, entryNumber: je.entryNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('finance:updated', { type: 'payment', paymentNumber: result.paymentNumber });
  res.status(201).json(result);
});

router.post('/accounting/receipts', requireAuth, requirePermission('finance.receipt.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const {
    receipt_date,
    income_category,
    payer_name,
    cash_bank_account_id,
    payment_method = 'bank_transfer',
    amount,
    credit_account_code = '4050',
    reference_no,
    attachment_ref,
    notes,
  } = req.body || {};

  const recAmt = Number(Number(amount || 0).toFixed(2));
  if (!income_category?.trim() || !payer_name?.trim() || !cash_bank_account_id || recAmt <= 0) {
    return res.status(400).json({ error: 'Income category, payer, cash/bank account, and positive amount are required.' });
  }
  const recDate = receipt_date ? String(receipt_date).slice(0, 10) : await getClinicToday();

  const result = await withTransaction(async () => {
    await assertOpenAccountingPeriod(recDate);
    const cbAcct = await queryOne<{ id: number; account_name: string; coa_code: string }>(
      'SELECT id, account_name, coa_code FROM finance_cash_bank_accounts WHERE id = ? AND active = 1',
      [Number(cash_bank_account_id)]
    );
    if (!cbAcct) return { ok: false as const, error: 'Active Cash/Bank account not found.', httpStatus: 404 };

    const crAcct = await queryOne<{ id: number; code: string }>('SELECT id, code FROM chart_of_accounts WHERE code = ? AND active = 1', [
      String(credit_account_code || '4050'),
    ]);
    if (!crAcct) return { ok: false as const, error: `Active credit GL account ${credit_account_code} not found.`, httpStatus: 400 };

    const frNum = await nextSequence('FRV');
    const je = await postJournalEntry({
      entryDate: recDate,
      sourceType: 'finance_receipt',
      description: `General Receipt ${frNum} (${income_category.trim()}): ${payer_name.trim()}`,
      postedBy: req.user!.id,
      lines: [
        { accountCode: cbAcct.coa_code, debit: recAmt, memo: `${frNum} · ${cbAcct.account_name}` },
        { accountCode: crAcct.code, credit: recAmt, memo: notes?.trim() || `${frNum} · ${income_category.trim()}` },
      ],
    });

    await execute('UPDATE finance_cash_bank_accounts SET current_balance = ROUND(current_balance + ?, 2) WHERE id = ?', [recAmt, cbAcct.id]);
    const ins = await execute(
      `INSERT INTO finance_receipts (receipt_number, receipt_date, income_category, payer_name, cash_bank_account_id, payment_method, amount, reference_no, attachment_ref, notes, journal_entry_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        frNum,
        recDate,
        income_category.trim(),
        payer_name.trim(),
        cbAcct.id,
        payment_method,
        recAmt,
        reference_no?.trim() || null,
        attachment_ref?.trim() || null,
        notes?.trim() || null,
        je.entryId,
        req.user!.id,
      ]
    );

    await writeAuditLog({
      user: req.user,
      action: 'finance.receipt.create',
      entityType: 'finance_receipt',
      entityId: ins.insertId,
      after: { receiptNumber: frNum, payer_name, amount: recAmt, credit_account_code: crAcct.code, entryNumber: je.entryNumber },
      req,
    });
    return { ok: true as const, id: ins.insertId, receiptNumber: frNum, entryNumber: je.entryNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('finance:updated', { type: 'receipt', receiptNumber: result.receiptNumber });
  res.status(201).json(result);
});

router.post('/accounting/cash-bank/accounts', requireAuth, requirePermission('finance.bank.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const { account_name, account_type = 'bank', account_number, bank_name, coa_code, opening_balance = 0 } = req.body || {};
  if (!account_name?.trim() || !['cash', 'bank'].includes(String(account_type))) {
    return res.status(400).json({ error: 'Account name and type (cash/bank) are required.' });
  }
  const targetCoa = coa_code?.trim() || (account_type === 'cash' ? '1010' : '1020');
  const coa = await queryOne('SELECT id FROM chart_of_accounts WHERE code = ? AND active = 1', [targetCoa]);
  if (!coa) return res.status(400).json({ error: `COA code ${targetCoa} not found.` });

  const openBal = Number(Number(opening_balance || 0).toFixed(2));
  const ins = await execute(
    `INSERT INTO finance_cash_bank_accounts (account_name, account_type, account_number, bank_name, coa_code, opening_balance, current_balance, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    [account_name.trim(), account_type, account_number?.trim() || null, bank_name?.trim() || null, targetCoa, openBal, openBal]
  );
  await writeAuditLog({
    user: req.user,
    action: 'finance.bank.account.create',
    entityType: 'cash_bank_account',
    entityId: ins.insertId,
    after: { account_name, account_type, coa_code: targetCoa, opening_balance: openBal },
    req,
  });
  broadcastClinicEvent('finance:updated', { type: 'cash_bank_account', id: ins.insertId });
  res.status(201).json({ id: ins.insertId });
});

router.post('/accounting/cash-bank/transfer', requireAuth, requirePermission('finance.bank.manage', 'accounting.ledger.manage'), async (req: AuthRequest, res: Response) => {
  const { from_account_id, to_account_id, amount, transfer_date, reference_no, notes } = req.body || {};
  const amt = Number(Number(amount || 0).toFixed(2));
  if (!from_account_id || !to_account_id || Number(from_account_id) === Number(to_account_id) || amt <= 0) {
    return res.status(400).json({ error: 'Distinct source and destination accounts and positive transfer amount are required.' });
  }
  const trDate = transfer_date ? String(transfer_date).slice(0, 10) : await getClinicToday();

  const result = await withTransaction(async () => {
    await assertOpenAccountingPeriod(trDate);
    const fromAcc = await queryOne<{ id: number; account_name: string; coa_code: string; current_balance: number }>(
      'SELECT * FROM finance_cash_bank_accounts WHERE id = ? AND active = 1',
      [Number(from_account_id)]
    );
    const toAcc = await queryOne<{ id: number; account_name: string; coa_code: string; current_balance: number }>(
      'SELECT * FROM finance_cash_bank_accounts WHERE id = ? AND active = 1',
      [Number(to_account_id)]
    );
    if (!fromAcc || !toAcc) return { ok: false as const, error: 'Source or destination account not found.', httpStatus: 404 };

    const trNum = await nextSequence('TRF');
    const je = await postJournalEntry({
      entryDate: trDate,
      sourceType: 'cash_bank_transfer',
      description: `Fund Transfer ${trNum}: ${fromAcc.account_name} -> ${toAcc.account_name}`,
      postedBy: req.user!.id,
      lines: [
        { accountCode: toAcc.coa_code, debit: amt, memo: `Transfer into ${toAcc.account_name}` },
        { accountCode: fromAcc.coa_code, credit: amt, memo: `Transfer from ${fromAcc.account_name}` },
      ],
    });

    await execute('UPDATE finance_cash_bank_accounts SET current_balance = ROUND(current_balance - ?, 2) WHERE id = ?', [amt, fromAcc.id]);
    await execute('UPDATE finance_cash_bank_accounts SET current_balance = ROUND(current_balance + ?, 2) WHERE id = ?', [amt, toAcc.id]);
    const ins = await execute(
      `INSERT INTO finance_cash_bank_transfers (transfer_number, transfer_date, from_account_id, to_account_id, amount, reference_no, notes, journal_entry_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [trNum, trDate, fromAcc.id, toAcc.id, amt, reference_no?.trim() || null, notes?.trim() || null, je.entryId, req.user!.id]
    );

    await writeAuditLog({
      user: req.user,
      action: 'finance.bank.transfer',
      entityType: 'cash_bank_transfer',
      entityId: ins.insertId,
      after: { transferNumber: trNum, from: fromAcc.account_name, to: toAcc.account_name, amount: amt, entryNumber: je.entryNumber },
      req,
    });
    return { ok: true as const, id: ins.insertId, transferNumber: trNum, entryNumber: je.entryNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('finance:updated', { type: 'cash_bank_transfer', transferNumber: result.transferNumber });
  res.status(201).json(result);
});

export default router;
