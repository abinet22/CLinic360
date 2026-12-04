# API tests

`npm test` boots the real Express API (`server/routes.ts`) on a random port
against a fresh SQLite database in the OS temp dir, seeded with the standard demo
data. The committed `clinic360.db` is never touched. Each test file gets its own
server and database, so files run in parallel and are independent.

| File | Covers |
|---|---|
| `api/payment-gate.test.ts` | Cash-before-service: self-pay consultation and lab gates, partial payments, emergency and authorised bypasses, insurance pass-through, no-invoice check-in rules, rollback of failed check-ins, credit registration pending approval |
| `api/billing-gl.test.ts` | Invoice accruals, cash/card payments, split and over/duplicate payments, shifts, discount/void/refund approvals and their journal entries, shift cash over/short, ledger balance and audit chain |
| `api/inpatient-deposit.test.ts` | Deposit before bed (incl. emergency waiver), discharge bill submit/return/finalize, shortfall collection, unused-deposit refund, clearance, and the 2010 deposit-liability postings |
| `api/roles.test.ts` | Authentication (missing/forged token, logout revocation, cross-site cookie guard) and role denials across REC, NUR, CSH, DOC, LAB, ACC, MGR |

Helpers live in `helpers/`: `server.ts` (boot + `loginAs`, which handles demo 2FA)
and `fixtures.ts` (patient/visit/payment builders and journal-line queries).

Run one file: `npx tsx --test tests/api/billing-gl.test.ts`
