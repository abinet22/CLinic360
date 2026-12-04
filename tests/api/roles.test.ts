/**
 * Role-based access control: each role can reach its own workflow and is
 * refused (403, before any side effect) on other roles' actions. Also covers
 * authentication basics: missing/forged tokens, logout revocation, and the
 * cookie cross-site mutation guard.
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, loginAs, ApiClient, type TestServer } from '../helpers/server.ts';
import { createVisit, ensureShiftOpen, registerPatient, userId, VALID_VITALS } from '../helpers/fixtures.ts';

type Role = 'rec' | 'nur' | 'csh' | 'doc' | 'doc2' | 'lab' | 'pha' | 'acc' | 'mgr';
const ROLES: Role[] = ['rec', 'nur', 'csh', 'doc', 'doc2', 'lab', 'pha', 'acc', 'mgr'];

let srv: TestServer;
const as = {} as Record<Role, ApiClient>;
let visitId: number;
let invoiceId: number;
let approvalId: number;

before(async () => {
  srv = await startTestServer();
  for (const r of ROLES) as[r] = await loginAs(srv.baseUrl, `${r}@clinic360.local`);
  const docId = await userId(srv, 'doc@clinic360.local');
  const patient = await registerPatient(as.rec);
  const visit = await createVisit(as.rec, patient.id, { doctor_id: docId, triage_priority: 'routine' });
  visitId = visit.id;
  invoiceId = visit.consultationInvoiceId!;
  await ensureShiftOpen(as.csh);
  const approval = await as.csh.post('/billing/approvals', {
    request_type: 'discount',
    entity_id: invoiceId,
    requested_amount: 1,
    reason: 'Role test discount',
  });
  assert.equal(approval.status, 201, JSON.stringify(approval.body));
  approvalId = approval.body.id ?? approval.body.requestId;
});

after(async () => {
  await srv?.close();
});

describe('authentication', () => {
  test('protected endpoints need a session', async () => {
    const anon = new ApiClient(srv.baseUrl);
    assert.equal((await anon.get('/auth/me')).status, 401);
    assert.equal((await anon.post('/billing/payments', { invoice_id: invoiceId, amount: 1 })).status, 401);
  });

  test('a forged token is rejected', async () => {
    const forged = new ApiClient(srv.baseUrl);
    forged.token = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOjF9.not-a-real-signature';
    assert.equal((await forged.get('/auth/me')).status, 401);
  });

  test('wrong password is refused', async () => {
    const c = new ApiClient(srv.baseUrl);
    const res = await c.post('/auth/login', { email: 'rec@clinic360.local', password: 'wrong-password' });
    assert.equal(res.status, 401);
  });

  test('logout revokes the token', async () => {
    const c = await loginAs(srv.baseUrl, 'rec@clinic360.local');
    assert.equal((await c.get('/auth/me')).status, 200);
    assert.ok((await c.post('/auth/logout')).status < 300);
    assert.equal((await c.get('/auth/me')).status, 401);
  });

  test('cookie-authenticated mutation from another origin is blocked', async () => {
    const res = await fetch(`${srv.baseUrl}/billing/payments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `clinic360_session=${as.csh.token}`,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ invoice_id: invoiceId, amount: 1 }),
    });
    assert.equal(res.status, 403);
    const inv = await srv.db.queryOne<{ paid_amount: number }>('SELECT paid_amount FROM invoices WHERE id = ?', [invoiceId]);
    assert.equal(Number(inv?.paid_amount), 0);
  });
});

/**
 * Each row: a role that must NOT be able to perform an action.
 * Paths are functions so they can use ids created in before().
 */
const DENIED: Array<{ role: Role; what: string; method: 'post' | 'patch' | 'get'; path: () => string; body?: () => unknown }> = [
  // Only cashiers take money
  { role: 'rec', what: 'take a payment', method: 'post', path: () => '/billing/payments', body: () => ({ invoice_id: invoiceId, amount: 1 }) },
  { role: 'nur', what: 'take a payment', method: 'post', path: () => '/billing/payments', body: () => ({ invoice_id: invoiceId, amount: 1 }) },
  { role: 'doc', what: 'take a payment', method: 'post', path: () => '/billing/payments', body: () => ({ invoice_id: invoiceId, amount: 1 }) },
  { role: 'lab', what: 'take a payment', method: 'post', path: () => '/billing/payments', body: () => ({ invoice_id: invoiceId, amount: 1 }) },
  { role: 'acc', what: 'take a payment', method: 'post', path: () => '/billing/payments', body: () => ({ invoice_id: invoiceId, amount: 1 }) },
  { role: 'doc', what: 'open a cashier shift', method: 'post', path: () => '/billing/shifts/open' },
  { role: 'lab', what: 'raise an invoice', method: 'post', path: () => '/billing/invoices', body: () => ({ patient_id: 1, items: [{ description: 'x', unit_price: 1 }] }) },
  // Clinical actions stay with clinicians
  { role: 'csh', what: 'record vitals', method: 'post', path: () => `/visits/${visitId}/vitals`, body: () => VALID_VITALS },
  { role: 'rec', what: 'record vitals', method: 'post', path: () => `/visits/${visitId}/vitals`, body: () => VALID_VITALS },
  { role: 'nur', what: 'order a lab test', method: 'post', path: () => `/visits/${visitId}/orders/lab`, body: () => ({ test_id: 1 }) },
  { role: 'rec', what: 'order a lab test', method: 'post', path: () => `/visits/${visitId}/orders/lab`, body: () => ({ test_id: 1 }) },
  { role: 'csh', what: 'order a lab test', method: 'post', path: () => `/visits/${visitId}/orders/lab`, body: () => ({ test_id: 1 }) },
  { role: 'doc', what: 'check in a visit (front desk only)', method: 'post', path: () => '/visits', body: () => ({ patient_id: 1 }) },
  { role: 'csh', what: 'collect a lab sample', method: 'patch', path: () => '/lab/orders/1', body: () => ({ action: 'collect' }) },
  // Approvals and ledger stay with finance
  { role: 'csh', what: 'approve its own discount request', method: 'post', path: () => `/billing/approvals/${approvalId}/decide`, body: () => ({ decision: 'approved' }) },
  { role: 'rec', what: 'approve a discount', method: 'post', path: () => `/billing/approvals/${approvalId}/decide`, body: () => ({ decision: 'approved' }) },
  { role: 'doc', what: 'approve a discount', method: 'post', path: () => `/billing/approvals/${approvalId}/decide`, body: () => ({ decision: 'approved' }) },
  { role: 'csh', what: 'post a manual journal', method: 'post', path: () => '/accounting/journal', body: () => ({}) },
  { role: 'doc', what: 'post a manual journal', method: 'post', path: () => '/accounting/journal', body: () => ({}) },
  { role: 'mgr', what: 'post a manual journal', method: 'post', path: () => '/accounting/journal', body: () => ({}) },
  // Inpatient settlement: Finance finalizes, the cashier refunds
  { role: 'csh', what: 'finalize an inpatient bill', method: 'post', path: () => '/ipd/admissions/1/bill/finalize' },
  { role: 'doc', what: 'finalize an inpatient bill', method: 'post', path: () => '/ipd/admissions/1/bill/finalize' },
  { role: 'acc', what: 'refund an inpatient deposit', method: 'post', path: () => '/ipd/admissions/1/bill/refund', body: () => ({ refund_method: 'cash' }) },
  { role: 'nur', what: 'collect a deposit', method: 'post', path: () => '/billing/deposits', body: () => ({ patient_id: 1, amount: 10 }) },
  { role: 'nur', what: 'view the accounting overview', method: 'get', path: () => '/accounting/overview' },
  { role: 'lab', what: 'view the accounting overview', method: 'get', path: () => '/accounting/overview' },
];

describe('role denials', () => {
  for (const row of DENIED) {
    test(`${row.role.toUpperCase()} cannot ${row.what}`, async () => {
      const client = as[row.role];
      const res =
        row.method === 'get' ? await client.get(row.path()) : await client[row.method](row.path(), row.body ? row.body() : {});
      assert.equal(res.status, 403, `${row.method.toUpperCase()} ${row.path()} -> ${res.status} ${JSON.stringify(res.body)}`);
    });
  }

  test('denied requests had no side effects', async () => {
    const inv = await srv.db.queryOne<{ paid_amount: number; discount_amount: number }>(
      'SELECT paid_amount, discount_amount FROM invoices WHERE id = ?',
      [invoiceId]
    );
    assert.equal(Number(inv?.paid_amount), 0);
    assert.equal(Number(inv?.discount_amount), 0);
    const approval = await srv.db.queryOne<{ status: string }>('SELECT status FROM approval_requests WHERE id = ?', [approvalId]);
    assert.equal(approval?.status, 'pending');
  });
});

describe('role grants and ownership', () => {
  test('ACC can view the accounting overview', async () => {
    const res = await as.acc.get('/accounting/overview');
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
  });

  test('a doctor cannot order labs on another doctor\'s patient', async () => {
    const res = await as.doc2.post(`/visits/${visitId}/orders/lab`, { test_id: 1 });
    assert.equal(res.status, 403, JSON.stringify(res.body));
  });

  test('only emergency-permitted roles can set emergency priority', async () => {
    const patient = await registerPatient(as.rec);
    const recRes = await as.rec.post('/visits', { patient_id: patient.id, triage_priority: 'emergency' });
    assert.equal(recRes.status, 403);
    const nurRes = await as.nur.post('/visits', { patient_id: patient.id, triage_priority: 'emergency' });
    assert.equal(nurRes.status, 201, JSON.stringify(nurRes.body));
  });
});
