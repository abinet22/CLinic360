/**
 * Billing and general-ledger postings: every financial event must post a
 * balanced journal entry to the right accounts, and invoice/payment state
 * must stay consistent.
 *
 * Accounts used (seeded chart of accounts):
 *   1010 Cash on hand · 1020 Bank · 1100 AR insurance/credit · 1150 AR self-pay
 *   4010 Consultation revenue · 4020 Lab/imaging revenue
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, loginAs, type ApiClient, type TestServer } from '../helpers/server.ts';
import {
  createVisit,
  ensureShiftOpen,
  journalLinesFor,
  netByAccount,
  payInvoice,
  registerPatient,
} from '../helpers/fixtures.ts';

let srv: TestServer;
let rec: ApiClient;
let csh: ApiClient;
let acc: ApiClient;

before(async () => {
  srv = await startTestServer();
  [rec, csh, acc] = await Promise.all(['rec', 'csh', 'acc'].map((r) => loginAs(srv.baseUrl, `${r}@clinic360.local`)));
  await ensureShiftOpen(csh);
});

after(async () => {
  await srv?.close();
});

async function invoiceRow(id: number) {
  return srv.db.queryOne<{ status: string; total_amount: number; paid_amount: number; discount_amount: number }>(
    'SELECT status, total_amount, paid_amount, discount_amount FROM invoices WHERE id = ?',
    [id]
  );
}

describe('invoice accrual', () => {
  test('self-pay consultation invoice posts Dr AR self-pay / Cr consultation revenue', async () => {
    const p = await registerPatient(rec);
    const v = await createVisit(rec, p.id);
    const lines = await journalLinesFor(srv, 'invoice', v.consultationInvoiceId!);
    assert.deepEqual(netByAccount(lines), { '1150': v.consultationFee, '4010': -v.consultationFee });
  });

  test('insurance invoice accrues to AR insurance/credit (1100)', async () => {
    const p = await registerPatient(rec, { patient_type: 'insurance', payer_name: 'Test Insurer', insurance_number: 'INS-2' });
    const v = await createVisit(rec, p.id);
    const lines = await journalLinesFor(srv, 'invoice', v.consultationInvoiceId!);
    assert.deepEqual(netByAccount(lines), { '1100': v.consultationFee, '4010': -v.consultationFee });
  });

  test('registration card fee is accrued when charged', async () => {
    const res = await rec.post('/patients', {
      first_name: 'Card',
      last_name: 'Fee',
      sex: 'M',
      date_of_birth: '1985-05-05',
      phone: '0922000001',
      patient_type: 'self-pay',
    });
    assert.equal(res.status, 201);
    const inv = await srv.db.queryOne<{ id: number; total_amount: number }>(
      "SELECT id, total_amount FROM invoices WHERE patient_id = ? AND notes = 'Registration card fee'",
      [res.body.patient.id]
    );
    assert.ok(inv && inv.total_amount > 0);
    const lines = await journalLinesFor(srv, 'invoice', inv.id);
    assert.deepEqual(netByAccount(lines), { '1150': inv.total_amount, '4010': -inv.total_amount });
  });

  test('manual invoice splits revenue by line category', async () => {
    const p = await registerPatient(rec);
    const res = await csh.post('/billing/invoices', {
      patient_id: p.id,
      items: [
        { description: 'CBC', category: 'lab', quantity: 1, unit_price: 30 },
        { description: 'Dressing', category: 'nursing', quantity: 2, unit_price: 10 },
      ],
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const invoiceId = res.body.invoiceId ?? res.body.id;
    assert.ok(invoiceId, `invoice id missing from ${JSON.stringify(res.body)}`);
    const lines = await journalLinesFor(srv, 'invoice', invoiceId);
    assert.deepEqual(netByAccount(lines), { '1150': 50, '4020': -30, '4040': -20 });
  });

  test('invoice with a negative price is rejected and posts nothing', async () => {
    const p = await registerPatient(rec);
    const before = await srv.db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM journal_entries');
    const res = await csh.post('/billing/invoices', {
      patient_id: p.id,
      items: [{ description: 'Bogus', quantity: 1, unit_price: -5 }],
    });
    assert.equal(res.status, 400);
    const afterCount = await srv.db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM journal_entries');
    assert.equal(Number(afterCount!.n), Number(before!.n));
  });
});

describe('cashier payments', () => {
  test('cash payment clears AR into cash on hand and updates shift expected cash', async () => {
    const p = await registerPatient(rec);
    const v = await createVisit(rec, p.id);
    const shiftBefore = await srv.db.queryOne<{ expected_cash: number }>(
      "SELECT expected_cash FROM cashier_shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1"
    );

    const pay = await payInvoice(csh, v.consultationInvoiceId!, v.consultationFee, 'cash');
    assert.equal(pay.status, 201, JSON.stringify(pay.body));
    assert.match(pay.body.receiptNumber, /\S/);

    const lines = await journalLinesFor(srv, 'payment', pay.body.paymentId);
    assert.deepEqual(netByAccount(lines), { '1010': v.consultationFee, '1150': -v.consultationFee });

    const shiftAfter = await srv.db.queryOne<{ expected_cash: number }>(
      "SELECT expected_cash FROM cashier_shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1"
    );
    assert.equal(Number(shiftAfter!.expected_cash) - Number(shiftBefore!.expected_cash), v.consultationFee);

    const inv = await invoiceRow(v.consultationInvoiceId!);
    assert.equal(inv?.status, 'paid');
    assert.equal(Number(inv?.paid_amount), v.consultationFee);
  });

  test('card payment posts to bank (1020), not cash', async () => {
    const p = await registerPatient(rec);
    const v = await createVisit(rec, p.id);
    const pay = await payInvoice(csh, v.consultationInvoiceId!, v.consultationFee, 'card');
    assert.equal(pay.status, 201);
    const lines = await journalLinesFor(srv, 'payment', pay.body.paymentId);
    assert.deepEqual(netByAccount(lines), { '1020': v.consultationFee, '1150': -v.consultationFee });
  });

  test('split payments: partial then remainder; overpayment and duplicate payment are blocked', async () => {
    const p = await registerPatient(rec);
    const v = await createVisit(rec, p.id);
    const fee = v.consultationFee;
    const first = Number((fee - 10).toFixed(2));

    const p1 = await payInvoice(csh, v.consultationInvoiceId!, first);
    assert.equal(p1.status, 201);
    assert.equal(p1.body.invoiceStatus, 'partial');

    const over = await payInvoice(csh, v.consultationInvoiceId!, 50);
    assert.equal(over.status, 400);
    assert.match(over.body.error, /exceeds remaining balance/);

    const p2 = await payInvoice(csh, v.consultationInvoiceId!, 10);
    assert.equal(p2.status, 201);
    assert.equal(p2.body.invoiceStatus, 'paid');

    const dup = await payInvoice(csh, v.consultationInvoiceId!, 1);
    assert.equal(dup.status, 409);

    const inv = await invoiceRow(v.consultationInvoiceId!);
    assert.equal(Number(inv?.paid_amount), fee);
  });

  test('invalid amounts and methods are rejected', async () => {
    const p = await registerPatient(rec);
    const v = await createVisit(rec, p.id);
    assert.equal((await payInvoice(csh, v.consultationInvoiceId!, 0)).status, 400);
    assert.equal((await payInvoice(csh, v.consultationInvoiceId!, -5)).status, 400);
    assert.equal((await payInvoice(csh, v.consultationInvoiceId!, 5, 'bitcoin')).status, 400);
  });

  test('payments require an open cashier shift', async () => {
    const p = await registerPatient(rec);
    const v = await createVisit(rec, p.id);
    const cshId = (await srv.db.queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'csh@clinic360.local'"))!.id;
    await srv.db.execute("UPDATE cashier_shifts SET status = 'closed' WHERE cashier_id = ? AND status = 'open'", [cshId]);
    try {
      const res = await payInvoice(csh, v.consultationInvoiceId!, v.consultationFee);
      assert.equal(res.status, 409);
      assert.match(res.body.error, /Cashier Shift/);
    } finally {
      await ensureShiftOpen(csh);
    }
  });
});

describe('approvals: discount, void, refund', () => {
  async function requestAndApprove(body: Record<string, unknown>) {
    const reqRes = await csh.post('/billing/approvals', body);
    assert.equal(reqRes.status, 201, `request approval: ${JSON.stringify(reqRes.body)}`);
    const approvalId = reqRes.body.id ?? reqRes.body.requestId;
    assert.ok(approvalId, `approval id missing from ${JSON.stringify(reqRes.body)}`);
    const decided = await acc.post(`/billing/approvals/${approvalId}/decide`, { decision: 'approved', decision_note: 'ok' });
    assert.equal(decided.status, 200, `decide: ${JSON.stringify(decided.body)}`);
    return Number(approvalId);
  }

  test('approved discount reduces the invoice and reverses revenue against AR', async () => {
    const p = await registerPatient(rec);
    const v = await createVisit(rec, p.id);
    const approvalId = await requestAndApprove({
      request_type: 'discount',
      entity_id: v.consultationInvoiceId,
      requested_amount: 5,
      reason: 'Staff family discount',
    });
    const inv = await invoiceRow(v.consultationInvoiceId!);
    assert.equal(Number(inv?.discount_amount), 5);
    assert.equal(Number(inv?.total_amount), v.consultationFee - 5);

    const lines = await journalLinesFor(srv, 'discount', approvalId);
    assert.deepEqual(netByAccount(lines), { '4010': 5, '1150': -5 });
  });

  test('approved void of an unpaid invoice fully reverses its accrual', async () => {
    const p = await registerPatient(rec);
    const v = await createVisit(rec, p.id);
    await requestAndApprove({ request_type: 'void_invoice', entity_id: v.consultationInvoiceId, reason: 'Registered in error' });
    const inv = await invoiceRow(v.consultationInvoiceId!);
    assert.equal(inv?.status, 'voided');

    const all = [
      ...(await journalLinesFor(srv, 'invoice', v.consultationInvoiceId!)),
      ...(await journalLinesFor(srv, 'void_invoice', v.consultationInvoiceId!)),
    ];
    for (const [code, net] of Object.entries(netByAccount(all))) {
      assert.equal(net, 0, `account ${code} should net to zero after void`);
    }
  });

  test('approved refund posts a credit note out of cash and marks the invoice refunded', async () => {
    const p = await registerPatient(rec);
    const v = await createVisit(rec, p.id);
    const pay = await payInvoice(csh, v.consultationInvoiceId!, v.consultationFee, 'cash');
    assert.equal(pay.status, 201);

    await requestAndApprove({
      request_type: 'refund',
      entity_id: v.consultationInvoiceId,
      requested_amount: v.consultationFee,
      reason: 'Doctor unavailable, patient left',
    });
    const inv = await invoiceRow(v.consultationInvoiceId!);
    assert.equal(inv?.status, 'refunded');
    assert.equal(Number(inv?.paid_amount), 0);

    const lines = await journalLinesFor(srv, 'refund', v.consultationInvoiceId!);
    assert.deepEqual(netByAccount(lines), { '4010': v.consultationFee, '1010': -v.consultationFee });

    const cn = await srv.db.queryOne<{ journal_entry_id: number | null; amount: number }>(
      'SELECT journal_entry_id, amount FROM credit_notes WHERE invoice_id = ?',
      [v.consultationInvoiceId]
    );
    assert.ok(cn?.journal_entry_id, 'credit note must link to its journal entry');
    assert.equal(Number(cn.amount), v.consultationFee);
  });

  test('a paid invoice cannot be voided directly', async () => {
    const p = await registerPatient(rec);
    const v = await createVisit(rec, p.id);
    await payInvoice(csh, v.consultationInvoiceId!, v.consultationFee);
    const reqRes = await csh.post('/billing/approvals', {
      request_type: 'void_invoice',
      entity_id: v.consultationInvoiceId,
      reason: 'Trying to void paid invoice',
    });
    if (reqRes.status === 201) {
      const id = reqRes.body.id ?? reqRes.body.requestId;
      const decided = await acc.post(`/billing/approvals/${id}/decide`, { decision: 'approved' });
      assert.equal(decided.status, 409);
    } else {
      assert.ok(reqRes.status >= 400 && reqRes.status < 500);
    }
    const inv = await invoiceRow(v.consultationInvoiceId!);
    assert.equal(inv?.status, 'paid');
  });
});

describe('shift close', () => {
  test('a cash shortage posts Dr 5410 cash over/short / Cr cash, and needs a note', async () => {
    const shift = await srv.db.queryOne<{ id: number; expected_cash: number }>(
      "SELECT s.id, s.expected_cash FROM cashier_shifts s INNER JOIN users u ON u.id = s.cashier_id WHERE u.email = 'csh@clinic360.local' AND s.status = 'open'"
    );
    assert.ok(shift);
    const short = Number((Number(shift.expected_cash) - 7.5).toFixed(2));

    const noNote = await csh.post('/billing/shifts/close', { shift_id: shift.id, counted_cash: short });
    assert.equal(noNote.status, 400);

    const res = await csh.post('/billing/shifts/close', { shift_id: shift.id, counted_cash: short, notes: 'Change given twice' });
    assert.ok(res.status < 300, `close shift: ${res.status} ${JSON.stringify(res.body)}`);
    assert.deepEqual(netByAccount(await journalLinesFor(srv, 'cash_variance', shift.id)), { '5410': 7.5, '1010': -7.5 });
    await ensureShiftOpen(csh);
  });
});

describe('ledger integrity', () => {
  test('every journal entry in the ledger is balanced and matches its header totals', async () => {
    const rows = await srv.db.query<{ id: number; entry_number: string; total_debit: number; total_credit: number; d: number; c: number }>(
      `SELECT je.id, je.entry_number, je.total_debit, je.total_credit,
              COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c
       FROM journal_entries je
       LEFT JOIN journal_lines jl ON jl.entry_id = je.id
       GROUP BY je.id, je.entry_number, je.total_debit, je.total_credit`
    );
    assert.ok(rows.length > 0);
    for (const r of rows) {
      assert.ok(Math.abs(Number(r.d) - Number(r.c)) < 0.01, `${r.entry_number} unbalanced: Dr ${r.d} Cr ${r.c}`);
      assert.ok(Math.abs(Number(r.d) - Number(r.total_debit)) < 0.01, `${r.entry_number} header debit mismatch`);
      assert.ok(Math.abs(Number(r.c) - Number(r.total_credit)) < 0.01, `${r.entry_number} header credit mismatch`);
    }
  });

  test('audit hash chain is intact after all financial activity', async () => {
    const { verifyAuditChain } = await import('../../server/auth.ts');
    const result = await verifyAuditChain();
    assert.equal(result.valid, true, `audit chain broken at row ${result.brokenAtId}`);
  });
});
