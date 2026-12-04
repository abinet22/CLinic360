import assert from 'node:assert/strict';
import type { ApiClient, TestServer } from './server.ts';

let phoneSeq = 0;

/** Registers a patient through the real front-desk endpoint. */
export async function registerPatient(
  rec: ApiClient,
  overrides: Record<string, unknown> = {}
): Promise<{ id: number; mrn: string }> {
  phoneSeq += 1;
  const res = await rec.post('/patients', {
    first_name: 'Test',
    last_name: `Patient${phoneSeq}`,
    sex: 'F',
    date_of_birth: '1990-01-01',
    phone: `09110${String(phoneSeq).padStart(5, '0')}`,
    patient_type: 'self-pay',
    charge_registration_card: false,
    ...overrides,
  });
  assert.equal(res.status, 201, `register patient: ${JSON.stringify(res.body)}`);
  return { id: res.body.patient.id, mrn: res.body.patient.mrn };
}

export interface CreatedVisit {
  id: number;
  workflowStage: string;
  consultationInvoiceId: number | null;
  consultationInvoiceStatus: string | null;
  consultationFee: number;
}

/** Opens an OPD visit (which raises the consultation invoice). */
export async function createVisit(rec: ApiClient, patientId: number, overrides: Record<string, unknown> = {}): Promise<CreatedVisit> {
  const res = await rec.post('/visits', { patient_id: patientId, chief_complaint: 'Cough for 3 days', ...overrides });
  assert.equal(res.status, 201, `create visit: ${JSON.stringify(res.body)}`);
  return res.body as CreatedVisit;
}

/** Opens a cashier shift if the cashier does not already have one. */
export async function ensureShiftOpen(csh: ApiClient): Promise<void> {
  const res = await csh.post('/billing/shifts/open', { opening_float: 100 });
  assert.ok(res.status === 201 || res.status === 409, `open shift: ${res.status} ${JSON.stringify(res.body)}`);
}

export async function payInvoice(csh: ApiClient, invoiceId: number, amount: number, method = 'cash') {
  return csh.post('/billing/payments', { invoice_id: invoiceId, amount, payment_method: method });
}

export const VALID_VITALS = { bp_systolic: 120, bp_diastolic: 80, temperature: 36.8, pulse: 78, respiratory_rate: 16, spo2: 98 };

export interface JournalLine {
  entry_id: number;
  source_type: string;
  source_id: number | null;
  code: string;
  debit: number;
  credit: number;
}

/** All GL lines posted for a given journal source (e.g. 'invoice', 42). */
export async function journalLinesFor(srv: TestServer, sourceType: string, sourceId: number): Promise<JournalLine[]> {
  return srv.db.query<JournalLine>(
    `SELECT je.id AS entry_id, je.source_type, je.source_id, a.code, jl.debit, jl.credit
     FROM journal_lines jl
     INNER JOIN journal_entries je ON je.id = jl.entry_id
     INNER JOIN chart_of_accounts a ON a.id = jl.account_id
     WHERE je.source_type = ? AND je.source_id = ?
     ORDER BY jl.id`,
    [sourceType, sourceId]
  );
}

/** Net debit (debit - credit) per account code, rounded to cents. */
export function netByAccount(lines: JournalLine[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of lines) {
    out[l.code] = Number(((out[l.code] || 0) + Number(l.debit) - Number(l.credit)).toFixed(2));
  }
  return out;
}

export async function userId(srv: TestServer, email: string): Promise<number> {
  const row = await srv.db.queryOne<{ id: number }>('SELECT id FROM users WHERE email = ?', [email]);
  assert.ok(row, `seed user ${email} missing`);
  return Number(row.id);
}
