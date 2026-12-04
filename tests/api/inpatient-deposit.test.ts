/**
 * Inpatient deposit and discharge settlement:
 *   admit -> estimate + required deposit -> cashier collects deposit -> bed assigned
 *   -> doctor's discharge order -> ward sends bill list (final bed days, deposit drawn)
 *   -> Finance finalizes -> cashier collects the shortfall or refunds unused deposit
 *   -> clearance.
 *
 * GL accounts: 1010 cash · 1150 AR self-pay · 2010 patient deposit liability · 4040 bed/nursing revenue
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, loginAs, type ApiClient, type TestServer } from '../helpers/server.ts';
import { ensureShiftOpen, journalLinesFor, netByAccount, registerPatient, payInvoice } from '../helpers/fixtures.ts';

let srv: TestServer;
let rec: ApiClient;
let doc: ApiClient;
let wrd: ApiClient;
let csh: ApiClient;
let acc: ApiClient;
let ward: { id: number; daily_tariff: number };

before(async () => {
  srv = await startTestServer();
  [rec, doc, wrd, csh, acc] = await Promise.all(
    ['rec', 'doc', 'wrd', 'csh', 'acc'].map((r) => loginAs(srv.baseUrl, `${r}@clinic360.local`))
  );
  await ensureShiftOpen(csh);
  // A dedicated test ward so bed availability does not depend on demo data.
  const created = await srv.db.execute(
    "INSERT INTO wards (code, name, department, daily_tariff) VALUES ('TST', 'Test Ward', 'Internal Medicine', 120)"
  );
  for (let i = 1; i <= 12; i++) {
    await srv.db.execute("INSERT INTO beds (ward_id, bed_number, status) VALUES (?, ?, 'vacant')", [created.insertId, `T-${i}`]);
  }
  const w = { id: created.insertId, daily_tariff: 120 };
  ward = { id: Number(w.id), daily_tariff: Number(w.daily_tariff) };
});

after(async () => {
  await srv?.close();
});

async function vacantBed(): Promise<number> {
  const b = await srv.db.queryOne<{ id: number }>("SELECT id FROM beds WHERE ward_id = ? AND status = 'vacant' ORDER BY id LIMIT 1", [ward.id]);
  assert.ok(b, 'no vacant bed left');
  return Number(b.id);
}

async function admit(): Promise<{ patientId: number; admissionId: number }> {
  const patient = await registerPatient(rec);
  const res = await doc.post('/ipd/admissions', { patient_id: patient.id, ward_id: ward.id, admission_diagnosis: 'Community-acquired pneumonia' });
  assert.equal(res.status, 201, `admit: ${JSON.stringify(res.body)}`);
  return { patientId: patient.id, admissionId: res.body.id };
}

async function setEstimate(admissionId: number, estimated_total: number, deposit_required: number) {
  const res = await wrd.patch(`/ipd/admissions/${admissionId}/estimate`, { estimated_total, deposit_required });
  assert.equal(res.status, 200, `estimate: ${JSON.stringify(res.body)}`);
}

async function collectDeposit(patientId: number, admissionId: number, amount: number) {
  const res = await csh.post('/billing/deposits', { patient_id: patientId, admission_id: admissionId, amount, payment_method: 'cash' });
  assert.equal(res.status, 201, `deposit: ${JSON.stringify(res.body)}`);
  return res.body as { id: number; depositNumber: string };
}

async function dischargeAndSubmit(admissionId: number) {
  const order = await doc.post(`/ipd/admissions/${admissionId}/discharge-order`, { discharge_summary: 'Afebrile 48h, tolerating oral antibiotics.' });
  assert.ok(order.status < 300, `discharge order: ${order.status} ${JSON.stringify(order.body)}`);
  const submit = await wrd.post(`/ipd/admissions/${admissionId}/bill/submit`);
  assert.equal(submit.status, 200, `bill submit: ${JSON.stringify(submit.body)}`);
  return submit.body;
}

async function admissionRow(id: number) {
  return srv.db.queryOne<{ status: string; bill_status: string; deposit_paid: number }>(
    'SELECT status, bill_status, deposit_paid FROM admissions WHERE id = ?',
    [id]
  );
}

describe('deposit before bed', () => {
  test('a self-pay patient gets no bed until an estimate is set and the deposit is paid', async () => {
    const { patientId, admissionId } = await admit();
    const bedId = await vacantBed();

    const noEstimate = await wrd.post(`/ipd/admissions/${admissionId}/assign-bed`, { bed_id: bedId });
    assert.equal(noEstimate.status, 402);
    assert.equal(noEstimate.body.depositRequired, true);

    await setEstimate(admissionId, 1000, 400);
    const unpaid = await wrd.post(`/ipd/admissions/${admissionId}/assign-bed`, { bed_id: bedId });
    assert.equal(unpaid.status, 402);

    await collectDeposit(patientId, admissionId, 150);
    const partial = await wrd.post(`/ipd/admissions/${admissionId}/assign-bed`, { bed_id: bedId });
    assert.equal(partial.status, 402, 'a part deposit must not release the bed');
    assert.match(partial.body.error, /150\.00 of 400\.00/);

    await collectDeposit(patientId, admissionId, 250);
    const ok = await wrd.post(`/ipd/admissions/${admissionId}/assign-bed`, { bed_id: bedId });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.depositWaived, false);

    const adm = await admissionRow(admissionId);
    assert.equal(adm?.status, 'admitted');
    assert.equal(Number(adm?.deposit_paid), 400);
    const bed = await srv.db.queryOne<{ status: string }>('SELECT status FROM beds WHERE id = ?', [bedId]);
    assert.equal(bed?.status, 'occupied');
  });

  test('deposit estimate must be positive and the deposit cannot exceed it', async () => {
    const { admissionId } = await admit();
    assert.equal((await wrd.patch(`/ipd/admissions/${admissionId}/estimate`, { estimated_total: 0, deposit_required: 0 })).status, 400);
    assert.equal((await wrd.patch(`/ipd/admissions/${admissionId}/estimate`, { estimated_total: 500, deposit_required: 600 })).status, 400);
    assert.equal((await wrd.patch(`/ipd/admissions/${admissionId}/estimate`, { estimated_total: 500 })).status, 400, 'deposit amount must be explicit');
  });

  test('an emergency can be bedded without the deposit when a reason is given, and managers are alerted', async () => {
    const { admissionId } = await admit();
    const bedId = await vacantBed();
    const res = await wrd.post(`/ipd/admissions/${admissionId}/assign-bed`, { bed_id: bedId, deposit_waiver_reason: 'Septic shock, resuscitation in progress' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.depositWaived, true);
    const note = await srv.db.queryOne<{ id: number }>(
      "SELECT id FROM notifications WHERE target_role = 'MGR' AND entity_type = 'admission' AND entity_id = ?",
      [admissionId]
    );
    assert.ok(note, 'managers should be notified of a waived deposit');
  });

  test('deposit posts Dr cash / Cr patient deposit liability', async () => {
    const { patientId, admissionId } = await admit();
    const dep = await collectDeposit(patientId, admissionId, 120);
    const lines = await journalLinesFor(srv, 'deposit', dep.id);
    assert.deepEqual(netByAccount(lines), { '1010': 120, '2010': -120 });
  });
});

describe('discharge settlement', () => {
  test('deposit larger than the bill: Finance finalizes, cashier refunds the rest, then clearance', async () => {
    const { patientId, admissionId } = await admit();
    const deposit = Number((ward.daily_tariff * 3).toFixed(2));
    await setEstimate(admissionId, deposit * 2, deposit);
    await collectDeposit(patientId, admissionId, deposit);
    assert.equal((await wrd.post(`/ipd/admissions/${admissionId}/assign-bed`, { bed_id: await vacantBed() })).status, 200);

    // Clearance needs the doctor's order first.
    const early = await csh.post(`/ipd/admissions/${admissionId}/clear`);
    assert.equal(early.status, 409);

    const submitted = await dischargeAndSubmit(admissionId);
    assert.equal(submitted.totals.billed, ward.daily_tariff, 'one bed day billed');

    // The bed invoice accrues and the deposit is drawn against it straight away.
    const bedInv = await srv.db.queryOne<{ id: number; status: string; total_amount: number }>(
      "SELECT id, status, total_amount FROM invoices WHERE admission_id = ? AND notes LIKE 'Inpatient bed tariff%'",
      [admissionId]
    );
    assert.equal(bedInv?.status, 'paid');
    assert.deepEqual(netByAccount(await journalLinesFor(srv, 'ipd_bed', bedInv!.id)), { '1150': ward.daily_tariff, '4040': -ward.daily_tariff });
    assert.deepEqual(netByAccount(await journalLinesFor(srv, 'deposit_apply', bedInv!.id)), { '2010': ward.daily_tariff, '1150': -ward.daily_tariff });

    // Ward cannot add charges or finalize once the list is sent; cashier cannot clear before Finance.
    assert.equal((await wrd.post(`/ipd/admissions/${admissionId}/bill/finalize`)).status, 403);
    const beforeFinal = await csh.post(`/ipd/admissions/${admissionId}/clear`);
    assert.equal(beforeFinal.status, 409);
    assert.match(beforeFinal.body.error, /Finance has not finalized/);
    assert.equal((await csh.post(`/ipd/admissions/${admissionId}/bill/refund`, { refund_method: 'cash' })).status, 409, 'no refund before finalization');

    const fin = await acc.post(`/ipd/admissions/${admissionId}/bill/finalize`);
    assert.equal(fin.status, 200, JSON.stringify(fin.body));
    const refundDue = Number((deposit - ward.daily_tariff).toFixed(2));
    assert.equal(fin.body.totals.balance_due, 0);
    assert.equal(fin.body.totals.refund_due, refundDue);

    const blocked = await csh.post(`/ipd/admissions/${admissionId}/clear`);
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.error, /Refund the unused deposit/);

    const refund = await csh.post(`/ipd/admissions/${admissionId}/bill/refund`, { refund_method: 'cash' });
    assert.equal(refund.status, 200, JSON.stringify(refund.body));
    assert.equal(refund.body.amount, refundDue);
    assert.deepEqual(netByAccount(await journalLinesFor(srv, 'deposit_refund', admissionId)), { '2010': refundDue, '1010': -refundDue });

    const clear = await csh.post(`/ipd/admissions/${admissionId}/clear`);
    assert.equal(clear.status, 200, JSON.stringify(clear.body));
    const adm = await admissionRow(admissionId);
    assert.equal(adm?.status, 'discharged');
    assert.equal(adm?.bill_status, 'closed');

    // Deposit liability for this patient is fully released.
    const liab = await srv.db.queryOne<{ net: number }>(
      `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS net
       FROM journal_lines jl
       INNER JOIN journal_entries je ON je.id = jl.entry_id
       INNER JOIN chart_of_accounts a ON a.id = jl.account_id
       WHERE a.code = '2010' AND (
         (je.source_type = 'deposit' AND je.source_id IN (SELECT id FROM patient_deposits WHERE patient_id = ?)) OR
         (je.source_type = 'deposit_apply' AND je.source_id IN (SELECT id FROM invoices WHERE patient_id = ?)) OR
         (je.source_type = 'deposit_refund' AND je.source_id = ?))`,
      [patientId, patientId, admissionId]
    );
    assert.equal(Number(Number(liab?.net).toFixed(2)), 0);
  });

  test('deposit smaller than the bill: clearance waits for the cashier to collect the balance', async () => {
    const { patientId, admissionId } = await admit();
    const deposit = Number((ward.daily_tariff / 4).toFixed(2));
    await setEstimate(admissionId, ward.daily_tariff * 2, deposit);
    await collectDeposit(patientId, admissionId, deposit);
    assert.equal((await wrd.post(`/ipd/admissions/${admissionId}/assign-bed`, { bed_id: await vacantBed() })).status, 200);
    await dischargeAndSubmit(admissionId);

    const fin = await acc.post(`/ipd/admissions/${admissionId}/bill/finalize`);
    assert.equal(fin.status, 200, JSON.stringify(fin.body));
    const due = Number((ward.daily_tariff - deposit).toFixed(2));
    assert.equal(fin.body.totals.balance_due, due);
    assert.equal(fin.body.totals.refund_due, 0);

    const blocked = await csh.post(`/ipd/admissions/${admissionId}/clear`);
    assert.equal(blocked.status, 402, JSON.stringify(blocked.body));

    assert.equal((await csh.post(`/ipd/admissions/${admissionId}/bill/refund`, { refund_method: 'cash' })).status, 409, 'nothing to refund');

    const bedInv = await srv.db.queryOne<{ id: number; status: string; paid_amount: number }>(
      "SELECT id, status, paid_amount FROM invoices WHERE admission_id = ? AND notes LIKE 'Inpatient bed tariff%'",
      [admissionId]
    );
    assert.equal(bedInv?.status, 'partial');
    assert.equal(Number(bedInv?.paid_amount), deposit);
    const pay = await payInvoice(csh, bedInv!.id, due);
    assert.equal(pay.status, 201, JSON.stringify(pay.body));

    const clear = await csh.post(`/ipd/admissions/${admissionId}/clear`);
    assert.equal(clear.status, 200, JSON.stringify(clear.body));
    assert.equal((await admissionRow(admissionId))?.status, 'discharged');
  });

  test('Finance can send a bill back to the ward, which reopens it for charges', async () => {
    const { patientId, admissionId } = await admit();
    await setEstimate(admissionId, ward.daily_tariff * 2, ward.daily_tariff);
    await collectDeposit(patientId, admissionId, ward.daily_tariff);
    assert.equal((await wrd.post(`/ipd/admissions/${admissionId}/assign-bed`, { bed_id: await vacantBed() })).status, 200);
    await dischargeAndSubmit(admissionId);

    assert.equal((await acc.post(`/ipd/admissions/${admissionId}/bill/return`, { reason: '' })).status, 400, 'reason required');
    const ret = await acc.post(`/ipd/admissions/${admissionId}/bill/return`, { reason: 'Oxygen use not charged' });
    assert.equal(ret.status, 200);
    assert.equal((await admissionRow(admissionId))?.bill_status, 'open');
    assert.equal((await acc.post(`/ipd/admissions/${admissionId}/bill/finalize`)).status, 409, 'cannot finalize an open bill');
  });

  test('the patient cannot have two open admissions', async () => {
    const { patientId } = await admit();
    const again = await doc.post('/ipd/admissions', { patient_id: patientId, ward_id: ward.id, admission_diagnosis: 'Duplicate' });
    assert.equal(again.status, 409);
  });
});
