import { type Request, type Response } from 'express';
import { execute, getDialect, nextSequence, nowSql, query, queryOne, withTransaction } from '../db.ts';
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
  postJournalEntry,
  buildPerLineRevenueLines,
  hasInvoiceAccrualJE,
  postInvoiceAccrualJE,
  createNotification,
  cur,
} from './shared.ts';

const router = createAsyncRouter();

async function unlockPaidInvoiceGates(opts: {
  invoiceId: number;
  invoiceNumber: string;
  receiptNumber?: string;
  paymentMethod?: string;
  userId: number;
}) {
  const refLabel = opts.receiptNumber ? ` (${opts.receiptNumber})` : '';

  const consultVisits = await query<{ id: number; visit_number: string; patient_id: number }>(
    "SELECT id, visit_number, patient_id FROM visits WHERE consultation_invoice_id = ? AND workflow_stage = 'awaiting_payment'",
    [opts.invoiceId]
  );
  for (const cv of consultVisits) {
    await execute("UPDATE visits SET workflow_stage = 'paid_awaiting_vitals' WHERE id = ?", [cv.id]);
    const existingTicket = await queryOne<{ id: number }>(
      "SELECT id FROM queue_tickets WHERE visit_id = ? AND status IN ('waiting','called','in_service') ORDER BY id DESC LIMIT 1",
      [cv.id]
    );
    if (existingTicket) {
      await execute(
        "UPDATE queue_tickets SET department = 'TRIAGE', status = 'waiting', notes = 'Paid - Awaiting Vitals' WHERE id = ?",
        [existingTicket.id]
      );
    } else {
      const tNum = await nextSequence('TICKET');
      await execute(
        "INSERT INTO queue_tickets (ticket_number, department, patient_id, visit_id, priority, status, notes, created_by) VALUES (?, 'TRIAGE', ?, ?, 'routine', 'waiting', 'Paid - Awaiting Vitals', ?)",
        [tNum, cv.patient_id, cv.id, opts.userId]
      );
    }
    await createNotification({
      targetRole: 'NUR',
      title: 'Paid - Awaiting Vitals',
      message: `Consultation paid for ${cv.visit_number}${refLabel}. Patient added to Vital Room queue.`,
      severity: 'info',
      entityType: 'visit',
      entityId: cv.id,
    });
  }

  // Unlock pharmacy_sales (both Rx-based and Walk-In OTC sales)
  const phmSales = await query<{ id: number; sale_number: string; sale_type: string; prescription_id: number | null; customer_name: string | null }>(
    "SELECT id, sale_number, sale_type, prescription_id, customer_name FROM pharmacy_sales WHERE invoice_id = ? AND payment_status != 'cancelled'",
    [opts.invoiceId]
  );
  if (phmSales.length > 0) {
    await execute(
      `UPDATE pharmacy_sales
       SET payment_status = 'paid',
           dispense_status = CASE WHEN dispense_status = 'pending' THEN 'ready_to_dispense' ELSE dispense_status END,
           paid_amount = total_amount,
           paid_at = COALESCE(paid_at, ?),
           cashier_id = COALESCE(cashier_id, ?),
           receipt_number = COALESCE(?, receipt_number),
           payment_method = COALESCE(?, payment_method)
       WHERE invoice_id = ? AND payment_status != 'cancelled'`,
      [nowSql(), opts.userId, opts.receiptNumber || null, opts.paymentMethod || null, opts.invoiceId]
    );
    for (const ps of phmSales) {
      if (ps.sale_type === 'walk_in') {
        await createNotification({
          targetRole: 'PHA',
          title: 'Walk-In Sale Paid - Ready to Dispense',
          message: `Walk-In ${ps.sale_number} (${ps.customer_name || 'Customer'}) paid${refLabel}. Ready at counter for dispensing.`,
          severity: 'info',
          entityType: 'pharmacy_sale',
          entityId: ps.id,
        });
      }
    }
  }

  const rxRows = await query<{ id: number; visit_id: number }>(
    `SELECT id, visit_id FROM prescriptions
     WHERE (invoice_id = ? OR id IN (SELECT prescription_id FROM pharmacy_sales WHERE invoice_id = ? AND prescription_id IS NOT NULL))
       AND status IN ('pending_payment','pending','partial','partially_dispensed')`,
    [opts.invoiceId, opts.invoiceId]
  );
  if (rxRows.length > 0) {
    await execute(
      `UPDATE prescriptions SET status = 'paid_ready_to_dispense'
       WHERE (invoice_id = ? OR id IN (SELECT prescription_id FROM pharmacy_sales WHERE invoice_id = ? AND prescription_id IS NOT NULL))
         AND status IN ('pending_payment','pending','partial','partially_dispensed')`,
      [opts.invoiceId, opts.invoiceId]
    );
    await createNotification({
      targetRole: 'PHA',
      title: 'Paid - Ready to Dispense',
      message: `Pharmacy invoice ${opts.invoiceNumber} paid${refLabel}. Prescription ready for dispensing.`,
      severity: 'info',
      entityType: 'invoice',
      entityId: opts.invoiceId,
    });
  }

  const labRows = await query<{ id: number }>('SELECT id FROM lab_orders WHERE invoice_id = ?', [opts.invoiceId]);
  if (labRows.length > 0) {
    await createNotification({
      targetRole: 'LAB',
      title: 'Paid - Pending Sample',
      message: `Lab invoice ${opts.invoiceNumber} paid${refLabel}. Orders unlocked for sample collection.`,
      severity: 'info',
      entityType: 'invoice',
      entityId: opts.invoiceId,
    });
  }

  const imgRows = await query<{ id: number }>('SELECT id FROM imaging_orders WHERE invoice_id = ?', [opts.invoiceId]);
  if (imgRows.length > 0) {
    await createNotification({
      targetRole: 'IMG',
      title: 'Paid - Pending Scan',
      message: `Imaging invoice ${opts.invoiceNumber} paid${refLabel}. Orders unlocked for scanning.`,
      severity: 'info',
      entityType: 'invoice',
      entityId: opts.invoiceId,
    });
  }

  return {
    unlockedConsultVisits: consultVisits.length,
    unlockedRx: rxRows.length,
    unlockedLab: labRows.length,
    unlockedImaging: imgRows.length,
  };
}

// ---------------------------------------------------------------------------
// SECURE BILLING, SHIFTS, RECEIPTS (REPRINTS), BYPASSES & APPROVALS
// ---------------------------------------------------------------------------
router.get('/billing/shifts', requireAuth, requirePermission('billing.shift.manage', 'billing.shift.reconcile', 'finance.report.view'), async (req: AuthRequest, res: Response) => {
  const isCashierOnly =
    !hasPermission(req.user!, 'finance.report.view') &&
    !req.user!.roles.includes('ADM') &&
    !req.user!.roles.includes('MGR') &&
    !req.user!.roles.includes('ACC');
  let sql = `
    SELECT cs.*, u.full_name AS cashier_name
    FROM cashier_shifts cs
    INNER JOIN users u ON u.id = cs.cashier_id
  `;
  const params: unknown[] = [];
  if (isCashierOnly) {
    sql += ' WHERE cs.cashier_id = ?';
    params.push(req.user!.id);
  }
  sql += ' ORDER BY cs.id DESC LIMIT 20';
  const shifts = await query(sql, params);
  res.json({ shifts });
});

router.post('/billing/shifts/open', requireAuth, requirePermission('billing.shift.manage'), async (req: AuthRequest, res: Response) => {
  const existingOpen = await queryOne<{ id: number }>("SELECT id FROM cashier_shifts WHERE cashier_id = ? AND status = 'open'", [
    req.user!.id,
  ]);
  if (existingOpen) {
    return res.status(409).json({ error: 'You already have an open cashier shift.' });
  }
  const openingFloat = Number(req.body?.opening_float || 0);
  const inserted = await execute(
    "INSERT INTO cashier_shifts (cashier_id, opening_float, expected_cash, status) VALUES (?, ?, ?, 'open')",
    [req.user!.id, openingFloat, openingFloat]
  );
  await writeAuditLog({
    user: req.user,
    action: 'billing.shift.open',
    entityType: 'cashier_shift',
    entityId: inserted.insertId,
    after: { openingFloat },
    req,
  });
  res.status(201).json({ id: inserted.insertId });
});

router.post('/billing/shifts/close', requireAuth, requirePermission('billing.shift.manage'), async (req: AuthRequest, res: Response) => {
  const { shift_id, counted_cash, notes } = req.body || {};
  const shift = await queryOne<{ id: number; cashier_id: number; expected_cash: number; status: string }>(
    'SELECT * FROM cashier_shifts WHERE id = ?',
    [shift_id]
  );
  if (!shift || shift.status !== 'open') return res.status(404).json({ error: 'Open shift not found.' });
  if (shift.cashier_id !== req.user!.id && !hasPermission(req.user!, 'finance.report.view')) {
    return res.status(403).json({ error: 'Can only close your own cashier shift.' });
  }

  const counted = Number(counted_cash);
  if (counted_cash === undefined || counted_cash === null || counted_cash === '' || !Number.isFinite(counted) || counted < 0) {
    return res.status(400).json({ error: 'Enter the counted cash amount (0 or more) to close the shift.' });
  }
  const variance = Number((counted - Number(shift.expected_cash)).toFixed(2));
  if (Math.abs(variance) > 0.01 && !notes?.trim()) {
    return res.status(400).json({
      error: `Cash variance of ${cur()}${variance.toFixed(2)} detected. Enter a variance explanation note before closing shift.`,
    });
  }

  await withTransaction(async () => {
    await execute("UPDATE cashier_shifts SET counted_cash = ?, variance = ?, status = 'closed', closed_at = ?, notes = ? WHERE id = ?", [
      counted,
      variance,
      nowSql(),
      notes || null,
      shift.id,
    ]);
    // Post cash over/short so GL cash (1010) matches the cash actually in the drawer.
    if (Math.abs(variance) > 0.01) {
      const amt = Math.abs(variance);
      await postJournalEntry({
        sourceType: 'cash_variance',
        sourceId: shift.id,
        description: `Cashier shift #${shift.id} cash ${variance < 0 ? 'short' : 'over'}: ${String(notes || '').trim()}`,
        postedBy: req.user!.id,
        lines:
          variance < 0
            ? [
                { accountCode: '5410', debit: amt, memo: `Shift #${shift.id} shortage` },
                { accountCode: '1010', credit: amt, memo: `Shift #${shift.id} drawer short` },
              ]
            : [
                { accountCode: '1010', debit: amt, memo: `Shift #${shift.id} drawer over` },
                { accountCode: '5410', credit: amt, memo: `Shift #${shift.id} overage` },
              ],
      });
    }
  });

  if (Math.abs(variance) > 0.01) {
    await createNotification({
      targetRole: 'ACC',
      title: 'Cashier Shift Variance',
      message: `Shift #${shift.id} closed with variance ${cur()}${variance.toFixed(2)}.`,
      severity: 'warning',
      entityType: 'cashier_shift',
      entityId: shift.id,
    });
  }

  await writeAuditLog({
    user: req.user,
    action: 'billing.shift.close',
    entityType: 'cashier_shift',
    entityId: shift.id,
    after: { expected_cash: shift.expected_cash, counted_cash: counted, variance },
    reason: notes || null,
    req,
  });

  res.json({ ok: true, variance });
});

router.post('/billing/shifts/:id/reconcile', requireAuth, requirePermission('billing.shift.reconcile'), async (req: AuthRequest, res: Response) => {
  const shiftId = Number(req.params.id);
  const shift = await queryOne<{ id: number; status: string }>('SELECT id, status FROM cashier_shifts WHERE id = ?', [shiftId]);
  if (!shift || shift.status !== 'closed') {
    return res.status(409).json({ error: 'Only closed shifts can be reconciled by Finance.' });
  }
  await execute("UPDATE cashier_shifts SET status = 'reconciled', reconciled_by = ? WHERE id = ?", [req.user!.id, shiftId]);
  await writeAuditLog({
    user: req.user,
    action: 'billing.shift.reconcile',
    entityType: 'cashier_shift',
    entityId: shiftId,
    req,
  });
  res.json({ ok: true });
});

router.get('/billing/invoices', requireAuth, requirePermission('billing.invoice.read'), async (req, res) => {
  const statusFilter = req.query.status ? String(req.query.status).trim() : '';
  const search = req.query.q ? String(req.query.q).trim() : '';
  const limit = Math.min(100, Math.max(10, Number(req.query.limit || 60)));
  const page = Math.max(1, Number(req.query.page || 1));
  const offset = (page - 1) * limit;

  let whereSql = ' WHERE 1=1';
  const params: unknown[] = [];
  if (statusFilter && statusFilter !== 'all') {
    whereSql += ' AND i.status = ?';
    params.push(statusFilter);
  }
  if (search) {
    const like = `%${search}%`;
    whereSql += ' AND (i.invoice_number LIKE ? OR i.customer_name LIKE ? OR p.mrn LIKE ? OR p.first_name LIKE ? OR p.last_name LIKE ?)';
    params.push(like, like, like, like, like);
  }

  const countRow = await queryOne<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM invoices i LEFT JOIN patients p ON p.id = i.patient_id${whereSql}`,
    params
  );

  const invoices = await query<Record<string, unknown>>(
    `SELECT i.*, p.mrn, p.first_name, p.last_name, p.phone
     FROM invoices i
     LEFT JOIN patients p ON p.id = i.patient_id${whereSql}
     ORDER BY i.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  if (invoices.length > 0) {
    const invIds = invoices.map((i) => i.id);
    const ph = invIds.map(() => '?').join(',');
    const [allItems, allPayments] = await Promise.all([
      query<Record<string, unknown>>(`SELECT * FROM invoice_items WHERE invoice_id IN (${ph})`, invIds),
      query<Record<string, unknown>>(
        `SELECT pay.*, r.receipt_number, u.full_name AS cashier_name
         FROM payments pay
         LEFT JOIN receipts r ON r.payment_id = pay.id
         LEFT JOIN users u ON u.id = pay.created_by
         WHERE pay.invoice_id IN (${ph})
         ORDER BY pay.id DESC`,
        invIds
      ),
    ]);

    const itemsByInv = new Map<number, Record<string, unknown>[]>();
    for (const it of allItems) {
      const k = Number(it.invoice_id);
      if (!itemsByInv.has(k)) itemsByInv.set(k, []);
      itemsByInv.get(k)!.push(it);
    }

    const paysByInv = new Map<number, Record<string, unknown>[]>();
    for (const py of allPayments) {
      const k = Number(py.invoice_id);
      if (!paysByInv.has(k)) paysByInv.set(k, []);
      paysByInv.get(k)!.push(py);
    }

    for (const inv of invoices) {
      inv.items = itemsByInv.get(Number(inv.id)) || [];
      inv.payments = paysByInv.get(Number(inv.id)) || [];
      if (!inv.first_name) {
        inv.mrn = inv.mrn || 'WALK-IN';
        inv.first_name = inv.customer_name || 'Walk-In Customer';
        inv.last_name = '';
        inv.phone = inv.phone || inv.customer_phone || null;
      }
    }
  }

  res.json({ invoices, total: Number(countRow?.cnt || 0), page, limit });
});

router.post('/billing/invoices', requireAuth, requirePermission('billing.invoice.create'), async (req: AuthRequest, res: Response) => {
  const { patient_id, items, notes } = req.body || {};
  if (!patient_id || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Patient and at least one billable item are required.' });
  }
  for (const item of items) {
    const qty = Number(item?.quantity ?? 1);
    const price = Number(item?.unit_price ?? 0);
    if (!String(item?.description || '').trim() || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price < 0) {
      return res.status(400).json({ error: 'Every invoice line item requires a description, positive quantity, and non-negative unit_price.' });
    }
  }

  const result = await withTransaction(async () => {
    const patient = await queryOne<{ patient_type: string; payer_name: string | null }>(
      'SELECT patient_type, payer_name FROM patients WHERE id = ?',
      [patient_id]
    );
    if (!patient) return { ok: false as const, error: 'Patient not found', httpStatus: 404 };

    const subtotal = items.reduce((sum: number, item: { quantity?: number; unit_price: number }) => {
      return sum + Number(item.quantity ?? 1) * Number(item.unit_price ?? 0);
    }, 0);

    const invNum = await nextSequence('INV');
    const invStatus = patient.patient_type === 'insurance' || patient.patient_type === 'credit'
      ? 'credit_billed'
      : patient.patient_type === 'exempt'
        ? 'paid'
        : 'unpaid';
    const finalTotal = patient.patient_type === 'exempt' ? 0 : Number(subtotal.toFixed(2));

    const invRes = await execute(
      `INSERT INTO invoices (invoice_number, patient_id, payer_type, payer_name, subtotal, discount_amount, total_amount, paid_amount, status, notes, created_by)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      [invNum, patient_id, patient.patient_type, patient.payer_name, finalTotal, finalTotal, invStatus === 'paid' ? finalTotal : 0, invStatus, notes || null, req.user!.id]
    );

    for (const item of items) {
      const qty = Number(item.quantity ?? 1);
      const price = patient.patient_type === 'exempt' ? 0 : Number(item.unit_price ?? 0);
      await execute(
        'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [invRes.insertId, item.service_code || null, String(item.description).trim(), item.category || 'consultation', qty, price, Number((qty * price).toFixed(2))]
      );
    }

    if (finalTotal > 0 && patient.patient_type !== 'exempt') {
      await postInvoiceAccrualJE({
        invoiceId: invRes.insertId,
        invoiceNumber: invNum,
        payerType: patient.patient_type,
        totalAmount: finalTotal,
        postedBy: req.user!.id,
      });
    }

    await writeAuditLog({
      user: req.user,
      action: 'billing.invoice.create',
      entityType: 'invoice',
      entityId: invRes.insertId,
      patientId: Number(patient_id),
      after: { invoiceNumber: invNum, totalAmount: finalTotal, status: invStatus },
      req,
    });

    return { ok: true as const, id: invRes.insertId, invoiceNumber: invNum };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.status(201).json(result);
});

router.post('/billing/payments', requireAuth, requirePermission('billing.payment.create'), async (req: AuthRequest, res: Response) => {
  const { invoice_id, amount, payment_method = 'cash', reference_number } = req.body || {};
  const payAmount = Number(amount || 0);
  if (!invoice_id || payAmount <= 0) {
    return res.status(400).json({ error: 'Valid invoice_id and positive payment amount are required.' });
  }
  if (!['cash', 'card', 'mobile_money', 'bank_transfer'].includes(String(payment_method))) {
    return res.status(400).json({ error: 'Invalid payment method.' });
  }

  const result = await withTransaction(async () => {
    const openShift = await queryOne<{ id: number }>("SELECT id FROM cashier_shifts WHERE cashier_id = ? AND status = 'open'", [
      req.user!.id,
    ]);
    if (!openShift) {
      return { ok: false as const, error: 'You must open a Cashier Shift before collecting payments.', httpStatus: 409 };
    }

    const inv = await queryOne<{
      id: number;
      invoice_number: string;
      patient_id: number | null;
      payer_type: string;
      total_amount: number;
      paid_amount: number;
      status: string;
    }>(getDialect() === 'mysql' ? 'SELECT * FROM invoices WHERE id = ? FOR UPDATE' : 'SELECT * FROM invoices WHERE id = ?', [invoice_id]);
    if (!inv) return { ok: false as const, error: 'Invoice not found', httpStatus: 404 };
    if (inv.status === 'paid') {
      return { ok: false as const, error: `Invoice ${inv.invoice_number} is already paid. Duplicate payment blocked.`, httpStatus: 409 };
    }
    if (inv.status === 'voided' || inv.status === 'refunded') {
      return { ok: false as const, error: `Cannot pay a ${inv.status} invoice.`, httpStatus: 409 };
    }

    const remaining = Number((Number(inv.total_amount) - Number(inv.paid_amount)).toFixed(2));
    if (payAmount > remaining + 0.01) {
      return { ok: false as const, error: `Payment (${payAmount}) exceeds remaining balance (${remaining}).`, httpStatus: 400 };
    }

    const payRes = await execute(
      `INSERT INTO payments (invoice_id, patient_id, shift_id, amount, payment_method, reference_number, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 'completed', ?)`,
      [inv.id, inv.patient_id ?? null, openShift.id, payAmount, payment_method, reference_number || null, req.user!.id]
    );

    const receiptNumber = await nextSequence('RCP');
    const rcpRes = await execute(
      `INSERT INTO receipts (receipt_number, payment_id, invoice_id, patient_id, amount, payment_method, issued_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [receiptNumber, payRes.insertId, inv.id, inv.patient_id ?? null, payAmount, payment_method, req.user!.id]
    );

    const newPaid = Number((Number(inv.paid_amount) + payAmount).toFixed(2));
    const newStatus = newPaid >= Number(inv.total_amount) - 0.01 ? 'paid' : 'partial';
    await execute('UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?', [newPaid, newStatus, inv.id]);

    if (payment_method === 'cash') {
      await execute('UPDATE cashier_shifts SET expected_cash = expected_cash + ? WHERE id = ?', [payAmount, openShift.id]);
    }

    const cashOrBankAcct = payment_method === 'cash' ? '1010' : '1020';
    const hasAccrual = await hasInvoiceAccrualJE(inv.id);
    const creditLines = hasAccrual
      ? [
          {
            accountCode: inv.payer_type === 'insurance' || inv.payer_type === 'credit' ? '1100' : '1150',
            credit: payAmount,
            memo: inv.invoice_number,
          },
        ]
      : await buildPerLineRevenueLines(inv.id, payAmount, 'credit', inv.invoice_number);

    await postJournalEntry({
      sourceType: 'payment',
      sourceId: payRes.insertId,
      description: `Cashier payment ${receiptNumber} for ${inv.invoice_number}`,
      postedBy: req.user!.id,
      lines: [{ accountCode: cashOrBankAcct, debit: payAmount, memo: `${payment_method} receipt ${receiptNumber}` }, ...creditLines],
    });

    let gatesUnlocked = { unlockedConsultVisits: 0, unlockedRx: 0, unlockedLab: 0, unlockedImaging: 0 };
    if (newStatus === 'paid') {
      gatesUnlocked = await unlockPaidInvoiceGates({
        invoiceId: inv.id,
        invoiceNumber: inv.invoice_number,
        receiptNumber,
        paymentMethod: String(payment_method),
        userId: req.user!.id,
      });
    }

    await writeAuditLog({
      user: req.user,
      action: 'billing.payment.create',
      entityType: 'payment',
      entityId: payRes.insertId,
      patientId: inv.patient_id,
      after: { invoiceId: inv.id, amount: payAmount, method: payment_method, receiptNumber, gatesUnlocked },
      req,
    });

    return {
      ok: true as const,
      paymentId: payRes.insertId,
      receiptId: rcpRes.insertId,
      receiptNumber,
      invoiceId: inv.id,
      invoiceStatus: newStatus,
      gatesUnlocked,
    };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('payment:confirmed', { invoiceId: result.invoiceId, invoiceStatus: result.invoiceStatus, receiptNumber: result.receiptNumber });
  if (result.invoiceStatus === 'paid') {
    broadcastClinicEvent('visit:updated', { invoiceId: result.invoiceId });
    broadcastClinicEvent('queue:updated', { invoiceId: result.invoiceId });
    broadcastClinicEvent('lab:updated', { invoiceId: result.invoiceId });
    broadcastClinicEvent('imaging:updated', { invoiceId: result.invoiceId });
    broadcastClinicEvent('pharmacy:updated', { invoiceId: result.invoiceId });
  }
  res.status(201).json(result);
});

router.get('/billing/deposits', requireAuth, requirePermission('billing.invoice.read', 'billing.deposit.create'), async (_req, res) => {
  const deposits = await query(
    `SELECT pd.*, p.mrn, p.first_name, p.last_name, u.full_name AS collected_by_name, a.admission_number
     FROM patient_deposits pd
     INNER JOIN patients p ON p.id = pd.patient_id
     LEFT JOIN users u ON u.id = pd.collected_by
     LEFT JOIN admissions a ON a.id = pd.admission_id
     ORDER BY pd.id DESC LIMIT 50`
  );
  res.json({ deposits });
});

router.post('/billing/deposits', requireAuth, requirePermission('billing.deposit.create'), async (req: AuthRequest, res: Response) => {
  const { patient_id, admission_id, amount, payment_method = 'cash', reference_number } = req.body || {};
  const depAmt = Number(amount || 0);
  if (!patient_id || depAmt <= 0) {
    return res.status(400).json({ error: 'Patient and positive deposit amount are required.' });
  }

  const result = await withTransaction(async () => {
    const openShift = await queryOne<{ id: number }>("SELECT id FROM cashier_shifts WHERE cashier_id = ? AND status = 'open'", [
      req.user!.id,
    ]);
    if (!openShift) {
      return { ok: false as const, error: 'You must open a Cashier Shift before collecting patient deposits.', httpStatus: 409 };
    }

    let linkAdmissionId: number | null = admission_id ? Number(admission_id) : null;
    if (linkAdmissionId) {
      const a = await queryOne<{ id: number }>("SELECT id FROM admissions WHERE id = ? AND patient_id = ? AND status <> 'discharged'", [linkAdmissionId, Number(patient_id)]);
      if (!a) return { ok: false as const, error: 'That admission is not open for this patient.', httpStatus: 400 };
    } else {
      const a = await queryOne<{ id: number }>("SELECT id FROM admissions WHERE patient_id = ? AND status <> 'discharged' ORDER BY id DESC LIMIT 1", [Number(patient_id)]);
      linkAdmissionId = a?.id ?? null;
    }
    const depositNumber = await nextSequence('DEP');
    const depRes = await execute(
      `INSERT INTO patient_deposits (deposit_number, patient_id, admission_id, shift_id, amount, remaining_amount, payment_method, reference_number, status, collected_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [depositNumber, Number(patient_id), linkAdmissionId, openShift.id, depAmt, depAmt, payment_method, reference_number || null, req.user!.id]
    );

    if (payment_method === 'cash') {
      await execute('UPDATE cashier_shifts SET expected_cash = expected_cash + ? WHERE id = ?', [depAmt, openShift.id]);
    }
    if (linkAdmissionId) {
      await execute('UPDATE admissions SET deposit_paid = deposit_paid + ? WHERE id = ?', [depAmt, linkAdmissionId]);
    }

    await postJournalEntry({
      sourceType: 'deposit',
      sourceId: depRes.insertId,
      description: `Patient advance deposit ${depositNumber}`,
      postedBy: req.user!.id,
      lines: [
        { accountCode: payment_method === 'cash' ? '1010' : '1020', debit: depAmt, memo: depositNumber },
        { accountCode: '2010', credit: depAmt, memo: 'Patient deposit liability' },
      ],
    });

    await writeAuditLog({
      user: req.user,
      action: 'billing.deposit.create',
      entityType: 'patient_deposit',
      entityId: depRes.insertId,
      patientId: Number(patient_id),
      after: { depositNumber, amount: depAmt, payment_method, admission_id: linkAdmissionId },
      req,
    });

    return { ok: true as const, id: depRes.insertId, depositNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.status(201).json(result);
});

router.post('/billing/deposits/:id/apply', requireAuth, requirePermission('billing.deposit.create'), async (req: AuthRequest, res: Response) => {
  const depId = Number(req.params.id);
  const { invoice_id } = req.body || {};
  if (!invoice_id) return res.status(400).json({ error: 'invoice_id is required' });

  const result = await withTransaction(async () => {
    const dep = await queryOne<{ id: number; deposit_number: string; patient_id: number; remaining_amount: number; status: string }>(
      'SELECT * FROM patient_deposits WHERE id = ?',
      [depId]
    );
    if (!dep || dep.status !== 'active' || Number(dep.remaining_amount) <= 0) {
      return { ok: false as const, error: 'Active deposit with positive balance not found.', httpStatus: 404 };
    }

    const inv = await queryOne<{
      id: number;
      invoice_number: string;
      patient_id: number;
      payer_type: string;
      total_amount: number;
      paid_amount: number;
      status: string;
    }>('SELECT * FROM invoices WHERE id = ?', [Number(invoice_id)]);
    if (!inv || inv.patient_id !== dep.patient_id) {
      return { ok: false as const, error: 'Matching patient invoice not found.', httpStatus: 404 };
    }
    if (inv.status === 'paid' || inv.status === 'voided' || inv.status === 'refunded') {
      return { ok: false as const, error: 'Invoice is already settled or voided.', httpStatus: 409 };
    }

    const invBal = Number((Number(inv.total_amount) - Number(inv.paid_amount)).toFixed(2));
    const applyAmt = Math.min(invBal, Number(dep.remaining_amount));
    const newDepRem = Number((Number(dep.remaining_amount) - applyAmt).toFixed(2));
    const newPaid = Number((Number(inv.paid_amount) + applyAmt).toFixed(2));
    const newInvStatus = newPaid >= Number(inv.total_amount) - 0.01 ? 'paid' : 'partial';

    await execute("UPDATE patient_deposits SET remaining_amount = ?, status = CASE WHEN ? <= 0 THEN 'applied' ELSE 'active' END WHERE id = ?", [
      newDepRem,
      newDepRem,
      dep.id,
    ]);
    await execute('UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?', [newPaid, newInvStatus, inv.id]);

    const hasAccrual = await hasInvoiceAccrualJE(inv.id);
    const creditLines = hasAccrual
      ? [
          {
            accountCode: inv.payer_type === 'insurance' || inv.payer_type === 'credit' ? '1100' : '1150',
            credit: applyAmt,
            memo: inv.invoice_number,
          },
        ]
      : await buildPerLineRevenueLines(inv.id, applyAmt, 'credit', inv.invoice_number);

    await postJournalEntry({
      sourceType: 'deposit_apply',
      sourceId: inv.id,
      description: `Apply deposit ${dep.deposit_number} to ${inv.invoice_number}`,
      postedBy: req.user!.id,
      lines: [{ accountCode: '2010', debit: applyAmt, memo: dep.deposit_number }, ...creditLines],
    });

    let gatesUnlocked = { unlockedConsultVisits: 0, unlockedRx: 0, unlockedLab: 0, unlockedImaging: 0 };
    if (newInvStatus === 'paid') {
      gatesUnlocked = await unlockPaidInvoiceGates({
        invoiceId: inv.id,
        invoiceNumber: inv.invoice_number,
        userId: req.user!.id,
      });
    }

    await writeAuditLog({
      user: req.user,
      action: 'billing.deposit.apply',
      entityType: 'invoice',
      entityId: inv.id,
      patientId: inv.patient_id,
      after: { depositNumber: dep.deposit_number, invoiceNumber: inv.invoice_number, applied: applyAmt, invoiceStatus: newInvStatus },
      req,
    });

    return { ok: true as const, appliedAmount: applyAmt, invoiceId: inv.id, invoiceStatus: newInvStatus, gatesUnlocked };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('payment:confirmed', { invoiceId: result.invoiceId, invoiceStatus: result.invoiceStatus });
  if (result.invoiceStatus === 'paid') {
    broadcastClinicEvent('visit:updated', { invoiceId: result.invoiceId });
    broadcastClinicEvent('queue:updated', { invoiceId: result.invoiceId });
    broadcastClinicEvent('lab:updated', { invoiceId: result.invoiceId });
    broadcastClinicEvent('imaging:updated', { invoiceId: result.invoiceId });
    broadcastClinicEvent('pharmacy:updated', { invoiceId: result.invoiceId });
  }
  res.json(result);
});

router.get('/billing/receipts/:receiptNumber', requireAuth, requirePermission('billing.receipt.print', 'finance.report.view'), async (req, res) => {
  const receipt = await queryOne<Record<string, unknown>>(
    `SELECT r.*, i.invoice_number, i.total_amount, i.paid_amount, i.discount_amount, i.customer_name, i.customer_phone, i.source_type,
            p.mrn, p.first_name, p.last_name, p.phone, u.full_name AS cashier_name
     FROM receipts r
     INNER JOIN invoices i ON i.id = r.invoice_id
     LEFT JOIN patients p ON p.id = r.patient_id
     INNER JOIN users u ON u.id = r.issued_by
     WHERE r.receipt_number = ?`,
    [req.params.receiptNumber]
  );
  if (!receipt) return res.status(404).json({ error: 'Receipt not found' });
  if (!receipt.first_name) {
    receipt.mrn = receipt.mrn || 'WALK-IN';
    receipt.first_name = receipt.customer_name || 'Walk-In Customer';
    receipt.last_name = '';
    receipt.phone = receipt.phone || receipt.customer_phone || null;
  }
  const items = await query('SELECT * FROM invoice_items WHERE invoice_id = ?', [(receipt as { invoice_id: number }).invoice_id]);
  res.json({ receipt, items });
});

router.post('/billing/receipts/:receiptNumber/reprint', requireAuth, requirePermission('billing.receipt.print', 'finance.report.view'), async (req: AuthRequest, res: Response) => {
  const rcp = await queryOne<{ id: number; patient_id: number; reprint_count: number }>(
    'SELECT id, patient_id, reprint_count FROM receipts WHERE receipt_number = ?',
    [req.params.receiptNumber]
  );
  if (!rcp) return res.status(404).json({ error: 'Receipt not found' });
  const nextCount = Number(rcp.reprint_count || 0) + 1;
  await execute('UPDATE receipts SET reprint_count = ? WHERE id = ?', [nextCount, rcp.id]);
  await writeAuditLog({
    user: req.user,
    action: 'receipt.reprint',
    entityType: 'receipt',
    entityId: req.params.receiptNumber,
    patientId: rcp.patient_id,
    after: { copyNumber: nextCount },
    req,
  });
  res.json({ reprintCount: nextCount });
});

router.get('/billing/bypasses', requireAuth, requirePermission('billing.invoice.read', 'finance.report.view', 'audit.read'), async (_req, res) => {
  const bypasses = await query(
    `SELECT pgb.*, p.mrn, p.first_name, p.last_name, v.visit_number,
            u1.full_name AS set_by_name, u2.full_name AS resolved_by_name
     FROM payment_gate_bypasses pgb
     INNER JOIN patients p ON p.id = pgb.patient_id
     LEFT JOIN visits v ON v.id = pgb.visit_id
     LEFT JOIN users u1 ON u1.id = pgb.set_by
     LEFT JOIN users u2 ON u2.id = pgb.resolved_by
     ORDER BY CASE WHEN pgb.follow_up_status = 'pending_billing' THEN 0 ELSE 1 END, pgb.id DESC
     LIMIT 80`
  );
  res.json({ bypasses });
});

router.post('/billing/bypasses/:id/resolve', requireAuth, requirePermission('billing.invoice.create', 'billing.payment.create', 'finance.report.view'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const resolutionNote = String(req.body?.resolution_note || 'Settled / billed post-emergency').trim();
  const row = await queryOne<{ id: number; patient_id: number; follow_up_status: string }>(
    'SELECT id, patient_id, follow_up_status FROM payment_gate_bypasses WHERE id = ?',
    [id]
  );
  if (!row) return res.status(404).json({ error: 'Bypass record not found' });
  if (row.follow_up_status === 'resolved') return res.status(409).json({ error: 'Bypass already resolved.' });

  await execute(
    "UPDATE payment_gate_bypasses SET follow_up_status = 'resolved', resolved_by = ?, resolution_note = ?, resolved_at = ? WHERE id = ?",
    [req.user!.id, resolutionNote, nowSql(), id]
  );
  await writeAuditLog({
    user: req.user,
    action: 'payment.gate.bypass.resolved',
    entityType: 'payment_gate_bypass',
    entityId: id,
    patientId: row.patient_id,
    reason: resolutionNote,
    req,
  });
  res.json({ ok: true });
});

router.get('/billing/approvals', requireAuth, requirePermission('billing.approval.request', 'billing.approval.decide', 'finance.report.view'), async (_req, res) => {
  const approvals = await query(
    `SELECT ar.*, u1.full_name AS requested_by_name, u2.full_name AS decided_by_name,
            i.invoice_number, i.total_amount, a.admission_number,
            COALESCE(p.first_name, p2.first_name, p3.first_name) AS first_name,
            COALESCE(p.last_name, p2.last_name, p3.last_name) AS last_name,
            COALESCE(p.mrn, p2.mrn, p3.mrn) AS mrn
     FROM approval_requests ar
     INNER JOIN users u1 ON u1.id = ar.requested_by
     LEFT JOIN users u2 ON u2.id = ar.decided_by
     LEFT JOIN invoices i ON ar.entity_type = 'invoice' AND i.id = ar.entity_id
     LEFT JOIN patients p ON p.id = i.patient_id
     LEFT JOIN admissions a ON ar.entity_type = 'admission' AND a.id = ar.entity_id
     LEFT JOIN patients p2 ON p2.id = a.patient_id
     LEFT JOIN patients p3 ON ar.entity_type = 'patient' AND p3.id = ar.entity_id
     ORDER BY ar.id DESC LIMIT 50`
  );
  res.json({ approvals });
});

router.post('/billing/approvals', requireAuth, requirePermission('billing.approval.request'), async (req: AuthRequest, res: Response) => {
  const { request_type, entity_type, entity_id, requested_amount, reason } = req.body || {};
  const allowedTypes = ['discount', 'refund', 'void_invoice', 'discharge_override', 'payer_exempt', 'payer_credit'];
  if (!allowedTypes.includes(String(request_type)) || !entity_id || !reason?.trim()) {
    return res.status(400).json({ error: 'Valid request type, target entity ID, and formal reason are required.' });
  }
  const resolvedEntityType =
    request_type === 'discharge_override'
      ? 'admission'
      : request_type === 'payer_exempt' || request_type === 'payer_credit'
        ? 'patient'
        : 'invoice';

  let parsedAmount: number | null = requested_amount != null && requested_amount !== '' ? Number(requested_amount) : null;
  if (['discount', 'refund'].includes(String(request_type))) {
    if (parsedAmount === null || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: `${String(request_type)} requires a positive requested_amount.` });
    }
    parsedAmount = Number(parsedAmount.toFixed(2));
  }

  if (resolvedEntityType === 'invoice') {
    const inv = await queryOne<{ id: number; status: string; subtotal: number; discount_amount: number; paid_amount: number }>(
      'SELECT id, status, subtotal, discount_amount, paid_amount FROM invoices WHERE id = ?',
      [Number(entity_id)]
    );
    if (!inv) return res.status(404).json({ error: 'Target invoice not found.' });
    if (inv.status === 'voided' || inv.status === 'refunded') {
      return res.status(409).json({ error: `Cannot create approval request on a '${inv.status}' invoice.` });
    }
    if (request_type === 'discount' && parsedAmount! > Number(inv.subtotal) - Number(inv.discount_amount || 0) + 0.01) {
      return res.status(400).json({ error: 'Requested discount exceeds remaining invoice subtotal.' });
    }
    if (request_type === 'refund' && parsedAmount! > Number(inv.paid_amount) + 0.01) {
      return res.status(400).json({ error: 'Requested refund exceeds paid amount on invoice.' });
    }
    if (request_type === 'void_invoice' && Number(inv.paid_amount) > 0) {
      return res.status(409).json({ error: 'Paid invoices cannot be voided directly. Submit a Refund request instead.' });
    }
  }

  const inserted = await execute(
    `INSERT INTO approval_requests (request_type, entity_type, entity_id, requested_amount, reason, status, requested_by)
     VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
    [request_type, resolvedEntityType, Number(entity_id), parsedAmount, reason.trim(), req.user!.id]
  );

  await createNotification({
    targetRole: request_type === 'discharge_override' ? 'MGR' : 'ACC',
    title: `Approval Needed: ${String(request_type).replace(/_/g, ' ')}`,
    message: `${req.user!.fullName} requested ${String(request_type).replace(/_/g, ' ')} on ${resolvedEntityType} #${entity_id}.`,
    severity: 'warning',
    entityType: 'approval_request',
    entityId: inserted.insertId,
  });

  await writeAuditLog({
    user: req.user,
    action: 'billing.approval.request',
    entityType: 'approval_request',
    entityId: inserted.insertId,
    after: { request_type, entity_type: resolvedEntityType, entity_id, requested_amount: parsedAmount },
    reason: reason.trim(),
    req,
  });
  res.status(201).json({ id: inserted.insertId });
});

router.post('/billing/approvals/:id/decide', requireAuth, requirePermission('billing.approval.decide'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const { decision, decision_note } = req.body || {};
  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ error: 'Decision must be approved or rejected.' });
  }

  const result = await withTransaction(async () => {
    const reqRow = await queryOne<{
      id: number;
      request_type: string;
      entity_type: string;
      entity_id: number;
      requested_amount: number | null;
      reason: string;
      requested_by: number;
      status: string;
    }>('SELECT * FROM approval_requests WHERE id = ?', [id]);

    if (!reqRow) return { ok: false as const, error: 'Approval request not found', httpStatus: 404 };
    if (reqRow.status !== 'pending') return { ok: false as const, error: 'Request already decided.', httpStatus: 409 };

    if (reqRow.requested_by === req.user!.id) {
      await writeAuditLog({
        user: req.user,
        action: 'security.segregation_violation_blocked',
        entityType: 'approval_request',
        entityId: id,
        reason: 'Attempted self-approval',
        req,
      });
      assertDifferentUser(req.user!.id, reqRow.requested_by, 'approval request');
    }

    await execute('UPDATE approval_requests SET status = ?, decided_by = ?, decision_note = ?, decided_at = ? WHERE id = ?', [
      decision,
      req.user!.id,
      decision_note || null,
      nowSql(),
      id,
    ]);

    if (decision === 'approved') {
      if (reqRow.entity_type === 'invoice') {
        const inv = await queryOne<{
          id: number;
          invoice_number: string;
          patient_id: number;
          payer_type: string;
          status: string;
          subtotal: number;
          discount_amount: number;
          total_amount: number;
          paid_amount: number;
        }>(
          'SELECT id, invoice_number, patient_id, payer_type, status, subtotal, discount_amount, total_amount, paid_amount FROM invoices WHERE id = ?',
          [reqRow.entity_id]
        );
        if (inv) {
          if (inv.status === 'voided' || inv.status === 'refunded') {
            return { ok: false as const, error: `Invoice is already ${inv.status}.`, httpStatus: 409 };
          }
          const hasAccrual = await hasInvoiceAccrualJE(inv.id);
          const receivableAcct = inv.payer_type === 'insurance' || inv.payer_type === 'credit' ? '1100' : '1150';

          if (reqRow.request_type === 'discount' && reqRow.requested_amount) {
            const reqDisc = Math.min(Number(inv.subtotal) - Number(inv.discount_amount || 0), Number(reqRow.requested_amount));
            const disc = Number((Number(inv.discount_amount || 0) + reqDisc).toFixed(2));
            const newTotal = Number((Number(inv.subtotal) - disc).toFixed(2));
            const unpaidStatus = inv.payer_type === 'insurance' || inv.payer_type === 'credit' ? 'credit_billed' : 'unpaid';
            const newStatus = Number(inv.paid_amount) >= newTotal ? 'paid' : Number(inv.paid_amount) > 0 ? 'partial' : unpaidStatus;
            await execute('UPDATE invoices SET discount_amount = ?, total_amount = ?, status = ? WHERE id = ?', [
              disc,
              newTotal,
              newStatus,
              inv.id,
            ]);
            if (reqDisc > 0 && hasAccrual) {
              const revDebits = await buildPerLineRevenueLines(inv.id, reqDisc, 'debit', `Discount ${inv.invoice_number}`);
              await postJournalEntry({
                sourceType: 'discount',
                sourceId: reqRow.id,
                description: `Approved discount on ${inv.invoice_number}`,
                postedBy: req.user!.id,
                lines: [...revDebits, { accountCode: receivableAcct, credit: reqDisc, memo: inv.invoice_number }],
              });
            }
            if (newStatus === 'paid') {
              await unlockPaidInvoiceGates({
                invoiceId: inv.id,
                invoiceNumber: inv.invoice_number,
                userId: req.user!.id,
              });
            }
          } else if (reqRow.request_type === 'refund' && Number(inv.paid_amount) > 0) {
            const refundAmt = Number(Math.min(Number(reqRow.requested_amount || inv.paid_amount), Number(inv.paid_amount)).toFixed(2));
            const lastPay = await queryOne<{ id: number; payment_method: string }>(
              "SELECT id, payment_method FROM payments WHERE invoice_id = ? AND status = 'completed' ORDER BY id DESC LIMIT 1",
              [inv.id]
            );
            const refundMethod = lastPay?.payment_method || 'cash';
            const linkedReceipt = lastPay
              ? await queryOne<{ id: number }>('SELECT id FROM receipts WHERE payment_id = ? LIMIT 1', [lastPay.id])
              : null;

            let shiftId: number | null = null;
            if (refundMethod === 'cash') {
              const openShift = await queryOne<{ id: number }>("SELECT id FROM cashier_shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1");
              if (!openShift) {
                return {
                  ok: false as const,
                  error: 'An open cashier shift is required to process cash refund reversals.',
                  httpStatus: 409,
                };
              }
              shiftId = openShift.id;
              await execute('UPDATE cashier_shifts SET expected_cash = expected_cash - ? WHERE id = ?', [refundAmt, openShift.id]);
            }

            const cnNumber = await nextSequence('CN');
            await execute(
              "INSERT INTO payments (invoice_id, patient_id, shift_id, amount, payment_method, reference_number, status, created_by) VALUES (?, ?, ?, ?, ?, ?, 'refunded', ?)",
              [inv.id, inv.patient_id, shiftId, -refundAmt, refundMethod, cnNumber, req.user!.id]
            );
            const revDebits = await buildPerLineRevenueLines(inv.id, refundAmt, 'debit', `Credit Note ${cnNumber}`);
            const je = await postJournalEntry({
              sourceType: 'refund',
              sourceId: inv.id,
              description: `Refund Credit Note ${cnNumber} (${inv.invoice_number})`,
              postedBy: req.user!.id,
              lines: [
                ...revDebits,
                { accountCode: refundMethod === 'cash' ? '1010' : '1020', credit: refundAmt, memo: cnNumber },
              ],
            });
            await execute(
              `INSERT INTO credit_notes (credit_note_number, original_payment_id, receipt_id, invoice_id, patient_id, amount, payment_method, shift_id, journal_entry_id, reason, created_by)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [cnNumber, lastPay?.id ?? null, linkedReceipt?.id ?? null, inv.id, inv.patient_id, refundAmt, refundMethod, shiftId, je.entryId, reqRow.reason, req.user!.id]
            );
            const remPaid = Number((Number(inv.paid_amount) - refundAmt).toFixed(2));
            await execute("UPDATE invoices SET paid_amount = ?, status = CASE WHEN ? <= 0 THEN 'refunded' ELSE 'partial' END WHERE id = ?", [
              remPaid,
              remPaid,
              inv.id,
            ]);
          } else if (reqRow.request_type === 'void_invoice') {
            if (Number(inv.paid_amount) > 0) {
              return {
                ok: false as const,
                error: 'Paid invoices cannot be voided directly. Submit a Refund approval request instead.',
                httpStatus: 409,
              };
            }
            await execute("UPDATE invoices SET status = 'voided' WHERE id = ?", [inv.id]);
            await execute("UPDATE lab_orders SET status = 'cancelled' WHERE invoice_id = ? AND status IN ('ordered','collected')", [inv.id]);
            await execute("UPDATE imaging_orders SET status = 'cancelled' WHERE invoice_id = ? AND status IN ('ordered','scheduled')", [inv.id]);
            // Release pharmacy_sales & pending_billed_qty when voiding unpaid invoice
            const linkedSales = await query<{ id: number; prescription_id: number | null }>(
              'SELECT id, prescription_id FROM pharmacy_sales WHERE invoice_id = ?',
              [inv.id]
            );
            for (const ps of linkedSales) {
              const sItems = await query<{ prescription_item_id: number | null; quantity: number }>(
                'SELECT prescription_item_id, quantity FROM pharmacy_sale_items WHERE sale_id = ?',
                [ps.id]
              );
              for (const si of sItems) {
                if (si.prescription_item_id) {
                  await execute(
                    'UPDATE prescription_items SET pending_billed_qty = CASE WHEN COALESCE(pending_billed_qty, 0) >= ? THEN pending_billed_qty - ? ELSE 0 END WHERE id = ?',
                    [Number(si.quantity), Number(si.quantity), si.prescription_item_id]
                  );
                }
              }
              await execute("UPDATE pharmacy_sales SET payment_status = 'cancelled', dispense_status = 'cancelled' WHERE id = ?", [ps.id]);
              if (ps.prescription_id) {
                const rxItems = await query<{ dispensed_qty: number }>('SELECT dispensed_qty FROM prescription_items WHERE prescription_id = ?', [ps.prescription_id]);
                const anyDisp = rxItems.some((i) => Number(i.dispensed_qty || 0) > 0);
                await execute('UPDATE prescriptions SET status = ? WHERE id = ?', [anyDisp ? 'partial' : 'awaiting_stock_check', ps.prescription_id]);
              }
            }
            await execute("UPDATE prescriptions SET status = 'cancelled' WHERE invoice_id = ? AND status IN ('draft','pending_payment','pending')", [inv.id]);
            await execute("UPDATE nursing_procedures SET status = 'cancelled' WHERE invoice_id = ? AND status = 'ordered'", [inv.id]);

            if (hasAccrual && Number(inv.total_amount) > 0) {
              const amt = Number(inv.total_amount);
              const revDebits = await buildPerLineRevenueLines(inv.id, amt, 'debit', `Void ${inv.invoice_number}`);
              await postJournalEntry({
                sourceType: 'void_invoice',
                sourceId: inv.id,
                description: `Void unpaid invoice ${inv.invoice_number}`,
                postedBy: req.user!.id,
                lines: [...revDebits, { accountCode: receivableAcct, credit: amt, memo: inv.invoice_number }],
              });
            }
          }
        }
      } else if (reqRow.entity_type === 'admission' && reqRow.request_type === 'discharge_override') {
        await createNotification({
          targetRole: 'WRD',
          title: 'Discharge Override Approved',
          message: `Financial override approved for Admission #${reqRow.entity_id}. Cashier can now clear discharge.`,
          severity: 'info',
          entityType: 'admission',
          entityId: reqRow.entity_id,
        });
      } else if (reqRow.entity_type === 'patient' && reqRow.request_type === 'payer_credit') {
        const pat = await queryOne<{ id: number; patient_type: string }>('SELECT id, patient_type FROM patients WHERE id = ?', [reqRow.entity_id]);
        const payerMatch = /\[payer: (.+)\]\s*$/.exec(String(reqRow.reason || ''));
        const creditPayer = payerMatch ? payerMatch[1].trim() : null;
        if (pat && creditPayer) {
          await execute("UPDATE patients SET patient_type = 'credit', payer_name = ? WHERE id = ?", [creditPayer, pat.id]);
          await execute(
            "INSERT INTO patient_payer_history (patient_id, from_type, to_type, payer_name, reason, changed_by, approved_by) VALUES (?, ?, 'credit', ?, ?, ?, ?)",
            [pat.id, pat.patient_type, creditPayer, reqRow.reason, reqRow.requested_by, req.user!.id]
          );
        }
      } else if (reqRow.entity_type === 'patient' && reqRow.request_type === 'payer_exempt') {
        const pat = await queryOne<{ id: number; patient_type: string }>('SELECT id, patient_type FROM patients WHERE id = ?', [reqRow.entity_id]);
        if (pat) {
          await execute("UPDATE patients SET patient_type = 'exempt', payer_name = 'Exempt / Charity Care' WHERE id = ?", [pat.id]);
          await execute(
            "INSERT INTO patient_payer_history (patient_id, from_type, to_type, payer_name, reason, changed_by, approved_by) VALUES (?, ?, 'exempt', 'Exempt / Charity Care', ?, ?, ?)",
            [pat.id, pat.patient_type, reqRow.reason, reqRow.requested_by, req.user!.id]
          );
        }
      }
    }

    await createNotification({
      targetRole: 'CSH',
      title: `Request ${decision}`,
      message: `${reqRow.request_type.replace(/_/g, ' ')} request #${id} was ${decision}.`,
      severity: decision === 'approved' ? 'info' : 'warning',
      entityType: 'approval_request',
      entityId: id,
    });

    await writeAuditLog({
      user: req.user,
      action: `billing.approval.${decision}`,
      entityType: 'approval_request',
      entityId: id,
      reason: decision_note || null,
      req,
    });

    return { ok: true as const, invoiceId: reqRow.entity_id };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('payment:confirmed', { invoiceId: result.invoiceId });
  broadcastClinicEvent('visit:updated', { invoiceId: result.invoiceId });
  res.json(result);
});

export default router;
