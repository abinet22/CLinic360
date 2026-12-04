/**
 * Cash-before-service: self-pay patients must settle at the cashier before
 * triage, consultation, or diagnostics proceed, unless an emergency or an
 * authorised, reasoned bypass applies.
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, loginAs, type ApiClient, type TestServer } from '../helpers/server.ts';
import { createVisit, ensureShiftOpen, payInvoice, registerPatient, userId, VALID_VITALS } from '../helpers/fixtures.ts';

let srv: TestServer;
let rec: ApiClient;
let nur: ApiClient;
let csh: ApiClient;
let doc: ApiClient;
let lab: ApiClient;
let docId: number;

before(async () => {
  srv = await startTestServer();
  [rec, nur, csh, doc, lab] = await Promise.all(
    ['rec', 'nur', 'csh', 'doc', 'lab'].map((r) => loginAs(srv.baseUrl, `${r}@clinic360.local`))
  );
  docId = await userId(srv, 'doc@clinic360.local');
  await ensureShiftOpen(csh);
});

after(async () => {
  await srv?.close();
});

describe('OPD consultation gate', () => {
  test('self-pay visit starts awaiting payment with an unpaid consultation invoice', async () => {
    const patient = await registerPatient(rec);
    const visit = await createVisit(rec, patient.id);
    assert.equal(visit.workflowStage, 'awaiting_payment');
    assert.equal(visit.consultationInvoiceStatus, 'unpaid');
    assert.ok(visit.consultationFee > 0);
  });

  test('nurse cannot record vitals until the consultation is paid, then can', async () => {
    const patient = await registerPatient(rec);
    const visit = await createVisit(rec, patient.id);

    const blocked = await nur.post(`/visits/${visit.id}/vitals`, VALID_VITALS);
    assert.equal(blocked.status, 402);
    assert.match(blocked.body.error, /Payment Gate/);

    const pay = await payInvoice(csh, visit.consultationInvoiceId!, visit.consultationFee);
    assert.equal(pay.status, 201, JSON.stringify(pay.body));
    assert.equal(pay.body.invoiceStatus, 'paid');
    assert.equal(pay.body.gatesUnlocked.unlockedConsultVisits, 1);

    const row = await srv.db.queryOne<{ workflow_stage: string }>('SELECT workflow_stage FROM visits WHERE id = ?', [visit.id]);
    assert.equal(row?.workflow_stage, 'paid_awaiting_vitals');

    const allowed = await nur.post(`/visits/${visit.id}/vitals`, VALID_VITALS);
    assert.ok(allowed.status < 300, `vitals after payment: ${allowed.status} ${JSON.stringify(allowed.body)}`);
  });

  test('a partial payment does not open the gate', async () => {
    const patient = await registerPatient(rec);
    const visit = await createVisit(rec, patient.id);

    const pay = await payInvoice(csh, visit.consultationInvoiceId!, Number((visit.consultationFee / 2).toFixed(2)));
    assert.equal(pay.status, 201);
    assert.equal(pay.body.invoiceStatus, 'partial');

    const blocked = await nur.post(`/visits/${visit.id}/vitals`, VALID_VITALS);
    assert.equal(blocked.status, 402);
  });

  test('a bypass flag without payment.gate.bypass permission is ignored', async () => {
    const patient = await registerPatient(rec);
    const visit = await createVisit(rec, patient.id);
    const res = await nur.post(`/visits/${visit.id}/vitals`, {
      ...VALID_VITALS,
      bypass_payment_gate: true,
      bypass_reason: 'Patient says they will pay later',
    });
    assert.equal(res.status, 402);
    const bypasses = await srv.db.query('SELECT id FROM payment_gate_bypasses WHERE visit_id = ?', [visit.id]);
    assert.equal(bypasses.length, 0);
  });

  test('an authorised bypass needs a reason and is recorded for follow-up billing', async () => {
    const patient = await registerPatient(rec);
    const visit = await createVisit(rec, patient.id, { doctor_id: docId });

    const noReason = await doc.post(`/visits/${visit.id}/vitals`, { ...VALID_VITALS, bypass_payment_gate: true, bypass_reason: '' });
    assert.equal(noReason.status, 402, 'bypass without a reason must be refused');

    const ok = await doc.post(`/visits/${visit.id}/vitals`, {
      ...VALID_VITALS,
      bypass_payment_gate: true,
      bypass_reason: 'Severe distress, family bringing cash',
    });
    assert.ok(ok.status < 300, `authorised bypass: ${ok.status} ${JSON.stringify(ok.body)}`);

    const bypass = await srv.db.queryOne<{ entity_type: string; follow_up_status: string; reason: string }>(
      'SELECT entity_type, follow_up_status, reason FROM payment_gate_bypasses WHERE visit_id = ?',
      [visit.id]
    );
    assert.equal(bypass?.entity_type, 'visit_consultation');
    assert.equal(bypass?.follow_up_status, 'pending_billing');
    assert.match(bypass!.reason, /Severe distress/);
  });

  test('emergency visits skip the gate automatically and leave an audit trail', async () => {
    const patient = await registerPatient(rec);
    const visit = await createVisit(nur, patient.id, { triage_priority: 'emergency' });
    const res = await nur.post(`/visits/${visit.id}/vitals`, VALID_VITALS);
    assert.ok(res.status < 300, `emergency vitals: ${res.status} ${JSON.stringify(res.body)}`);
    const bypass = await srv.db.queryOne<{ reason: string }>('SELECT reason FROM payment_gate_bypasses WHERE visit_id = ?', [visit.id]);
    assert.match(bypass?.reason || '', /Emergency/);
  });

  test('insurance patients are credit-billed and not held at the gate', async () => {
    const patient = await registerPatient(rec, { patient_type: 'insurance', payer_name: 'Test Insurer', insurance_number: 'INS-1' });
    const visit = await createVisit(rec, patient.id);
    assert.equal(visit.consultationInvoiceStatus, 'credit_billed');
    const res = await nur.post(`/visits/${visit.id}/vitals`, VALID_VITALS);
    assert.ok(res.status < 300, `insurance vitals: ${res.status} ${JSON.stringify(res.body)}`);
  });
});

describe('gate cannot be sidestepped at check-in or registration', () => {
  test('skipping the consultation invoice needs payment.gate.bypass and a reason', async () => {
    const patient = await registerPatient(rec);
    const denied = await rec.post('/visits', { patient_id: patient.id, generate_consultation_invoice: false, bypass_reason: 'Known patient, will pay later' });
    assert.equal(denied.status, 403);
    const visits = await srv.db.query('SELECT id FROM visits WHERE patient_id = ?', [patient.id]);
    assert.equal(visits.length, 0, 'refused check-in must not leave a visit behind');
  });

  test('a failed check-in rolls back its invoice and journal entry', async () => {
    const patient = await registerPatient(rec);
    const jeBefore = await srv.db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM journal_entries');
    // Reception may not take money, so collecting payment at check-in fails after the invoice is drafted.
    const res = await rec.post('/visits', { patient_id: patient.id, collect_payment: true, payment_method: 'cash' });
    assert.equal(res.status, 403);
    const invoices = await srv.db.query('SELECT id FROM invoices WHERE patient_id = ?', [patient.id]);
    assert.equal(invoices.length, 0, 'orphan invoice left behind');
    const jeAfter = await srv.db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM journal_entries');
    assert.equal(Number(jeAfter!.n), Number(jeBefore!.n), 'orphan journal entry left behind');
  });

  test('doctor_id must be a real doctor', async () => {
    const patient = await registerPatient(rec);
    const cshId = await userId(srv, 'csh@clinic360.local');
    const res = await rec.post('/visits', { patient_id: patient.id, doctor_id: cshId });
    assert.equal(res.status, 400);
  });

  test('registering as credit queues an approval and the patient stays self-pay (gated) meanwhile', async () => {
    const noReason = await rec.post('/patients', {
      first_name: 'Credit', last_name: 'NoReason', sex: 'M', date_of_birth: '1980-02-02', phone: '0933000001',
      patient_type: 'credit', payer_name: 'Acme Corp', charge_registration_card: false,
    });
    assert.equal(noReason.status, 400);

    const res = await rec.post('/patients', {
      first_name: 'Credit', last_name: 'Pending', sex: 'M', date_of_birth: '1980-02-02', phone: '0933000002',
      patient_type: 'credit', payer_name: 'Acme Corp', payer_change_reason: 'Employer credit agreement', charge_registration_card: false,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const patientId = res.body.patient.id;
    const row = await srv.db.queryOne<{ patient_type: string }>('SELECT patient_type FROM patients WHERE id = ?', [patientId]);
    assert.equal(row?.patient_type, 'self-pay');
    const approval = await srv.db.queryOne<{ request_type: string; status: string }>(
      "SELECT request_type, status FROM approval_requests WHERE entity_type = 'patient' AND entity_id = ?",
      [patientId]
    );
    assert.equal(approval?.request_type, 'payer_credit');
    assert.equal(approval?.status, 'pending');

    const visit = await createVisit(rec, patientId);
    assert.equal(visit.consultationInvoiceStatus, 'unpaid');
    assert.equal((await nur.post(`/visits/${visit.id}/vitals`, VALID_VITALS)).status, 402);
  });
});

describe('lab diagnostics gate', () => {
  test('lab cannot collect a sample on an unpaid self-pay order until it is paid', async () => {
    const patient = await registerPatient(rec);
    const visit = await createVisit(rec, patient.id, { doctor_id: docId });
    await payInvoice(csh, visit.consultationInvoiceId!, visit.consultationFee);
    const vitals = await nur.post(`/visits/${visit.id}/vitals`, VALID_VITALS);
    assert.ok(vitals.status < 300, JSON.stringify(vitals.body));

    const test = await srv.db.queryOne<{ id: number }>('SELECT id FROM lab_tests ORDER BY id LIMIT 1');
    assert.ok(test, 'seeded lab test catalogue is empty');
    const order = await doc.post(`/visits/${visit.id}/orders/lab`, { test_id: test.id });
    assert.equal(order.status, 201, `lab order: ${JSON.stringify(order.body)}`);

    const labOrder = await srv.db.queryOne<{ id: number; invoice_id: number }>(
      'SELECT id, invoice_id FROM lab_orders WHERE visit_id = ? ORDER BY id DESC LIMIT 1',
      [visit.id]
    );
    assert.ok(labOrder?.invoice_id, 'lab order should raise an invoice');

    const blocked = await lab.patch(`/lab/orders/${labOrder.id}`, { action: 'collect' });
    assert.equal(blocked.status, 402);

    const inv = await srv.db.queryOne<{ total_amount: number }>('SELECT total_amount FROM invoices WHERE id = ?', [labOrder.invoice_id]);
    const pay = await payInvoice(csh, labOrder.invoice_id, Number(inv!.total_amount));
    assert.equal(pay.status, 201, JSON.stringify(pay.body));
    assert.equal(pay.body.gatesUnlocked.unlockedLab, 1);

    const collected = await lab.patch(`/lab/orders/${labOrder.id}`, { action: 'collect' });
    assert.equal(collected.status, 200, JSON.stringify(collected.body));
    assert.match(collected.body.barcode, /^SMP-/);
  });
});
