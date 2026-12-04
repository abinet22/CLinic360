import React, { useCallback, useEffect, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { UserContext } from '../types';

interface BillTotals {
  estimated_total: number;
  deposit_required: number;
  deposit_collected: number;
  deposit_available: number;
  billed: number;
  paid: number;
  payer_billed: number;
  self_pay_outstanding: number;
  days_stayed: number;
  unbilled_days: number;
  unbilled_bed_estimate: number;
  balance_due: number;
  refund_due: number;
  over_estimate: boolean;
}

interface BillInvoice {
  id: number;
  invoice_number: string;
  created_at: string;
  total_amount: number;
  paid_amount: number;
  status: string;
  payer_type: string;
  notes: string | null;
  before_admission: number;
  items: Array<{ id: number; description: string; quantity: number; unit_price: number; line_total: number }>;
}

interface BillDeposit {
  id: number;
  deposit_number: string;
  amount: number;
  remaining_amount: number;
  status: string;
  payment_method: string;
  created_at: string;
}

interface BillResponse {
  admission: Record<string, unknown> & {
    id: number;
    admission_number: string;
    status: string;
    bill_status: string;
    patient_type: string;
    first_name: string;
    last_name: string;
    mrn: string;
    estimate_note: string | null;
    deposit_rule_id: number | null;
    deposit_waiver_reason: string | null;
    bill_submitted_by: number | null;
    bill_submitted_by_name: string | null;
    bill_finalized_by_name: string | null;
    bill_refunded_amount: number;
  };
  invoices: BillInvoice[];
  deposits: BillDeposit[];
  totals: BillTotals;
}

interface DepositRule {
  id: number;
  name: string;
  rule_type: 'percent' | 'fixed';
  value: number;
}

interface WardItem {
  item_id: number;
  item_code: string;
  item_name: string;
  unit: string | null;
  qty_available: number;
  unit_price: number;
}

interface IpdBillingModalProps {
  admissionId: number;
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
  onClose: () => void;
  onChanged: () => void;
}

const money = (n: unknown) => Number(n || 0).toFixed(2);

const BILL_STAGE: Record<string, string> = {
  open: 'Open: ward charges are still being added',
  submitted: 'Sent by the ward: waiting for Finance to reconcile',
  finalized: 'Finalized by Finance: cashier settles, then discharge',
  closed: 'Closed: patient discharged',
};

export const IpdBillingModal: React.FC<IpdBillingModalProps> = ({ admissionId, user, onNotify, onClose, onChanged }) => {
  const perms = user.permissions;
  const canEstimate = perms.includes('ipd.admission.create') || perms.includes('ipd.bed.assign') || perms.includes('billing.deposit.create');
  const canCharge = perms.includes('ipd.charge.post') || perms.includes('ipd.mar.give');
  const canSubmit = perms.includes('ipd.charge.post') || perms.includes('ipd.bed.assign');
  const canFinalize = perms.includes('ipd.bill.finalize');
  const canRefund = perms.includes('billing.deposit.refund');

  const [bill, setBill] = useState<BillResponse | null>(null);
  const [estimate, setEstimate] = useState('');
  const [depositRequired, setDepositRequired] = useState('');
  const [estimateNote, setEstimateNote] = useState('');
  const [rules, setRules] = useState<DepositRule[]>([]);
  const [ruleId, setRuleId] = useState('');
  const [wardItems, setWardItems] = useState<WardItem[]>([]);
  const [chargeLines, setChargeLines] = useState<Array<{ item_id: string; quantity: string }>>([{ item_id: '', quantity: '1' }]);
  const [chargeNote, setChargeNote] = useState('');
  const [returnReason, setReturnReason] = useState('');
  const [refundMethod, setRefundMethod] = useState('cash');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<BillResponse>(`/api/ipd/admissions/${admissionId}/bill`);
      setBill(res);
      setEstimate(res.totals.estimated_total > 0 ? String(res.totals.estimated_total) : '');
      setDepositRequired(res.totals.deposit_required > 0 ? String(res.totals.deposit_required) : '');
      setEstimateNote(String(res.admission.estimate_note || ''));
      setRuleId(res.admission.deposit_rule_id ? String(res.admission.deposit_rule_id) : '');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }, [admissionId, onNotify]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!canEstimate) return;
    apiFetch<{ rules: DepositRule[] }>('/api/ipd/deposit-rules')
      .then((r) => setRules(r.rules))
      .catch(() => setRules([]));
  }, [canEstimate]);

  // Picking a rule (or changing the estimate) fills in the suggested deposit; staff can still overwrite it.
  function suggest(rId: string, est: string) {
    const rule = rules.find((r) => String(r.id) === rId);
    if (!rule) return;
    const e = Number(est);
    if (rule.rule_type === 'fixed') setDepositRequired(String(Number(rule.value)));
    else if (e > 0) setDepositRequired(((e * Number(rule.value)) / 100).toFixed(2));
  }

  useEffect(() => {
    if (!canCharge) return;
    apiFetch<{ items: WardItem[] }>('/api/ipd/ward-stock')
      .then((r) => setWardItems(r.items))
      .catch(() => setWardItems([]));
  }, [canCharge]);

  async function run(label: string, fn: () => Promise<string>) {
    setBusy(true);
    try {
      const msg = await fn();
      onNotify(msg || label, 'success');
      await load();
      onChanged();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  if (!bill) {
    return (
      <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
        <div className="bg-white rounded-lg p-6 text-sm text-slate-600">Loading bill…</div>
      </div>
    );
  }

  const a = bill.admission;
  const t = bill.totals;
  const stage = a.bill_status || 'open';
  const isSelfPay = a.patient_type === 'self-pay';
  const depositShort = isSelfPay && t.deposit_required > 0 && t.deposit_collected < t.deposit_required - 0.01;

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
      <div className="bg-white border border-slate-200 rounded-lg max-w-4xl w-full max-h-[92vh] overflow-y-auto">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between sticky top-0 bg-white">
          <div>
            <h3 className="font-display text-base font-semibold text-slate-900">
              Inpatient bill · {a.admission_number}
            </h3>
            <p className="text-xs text-slate-500">
              {a.first_name} {a.last_name} ({a.mrn}) · {a.patient_type} · {BILL_STAGE[stage] || stage}
            </p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-5 text-xs">
          {/* Totals */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <Stat label="Estimate" value={money(t.estimated_total)} hint={t.over_estimate ? 'Charges are above the estimate' : undefined} warn={t.over_estimate} />
            <Stat
              label="Deposit collected"
              value={money(t.deposit_collected)}
              hint={t.deposit_required > 0 ? `Required ${money(t.deposit_required)}` : 'No deposit set'}
              warn={depositShort}
            />
            <Stat label="Charged so far" value={money(t.billed + t.unbilled_bed_estimate)} hint={t.unbilled_days > 0 ? `incl. ${t.unbilled_days} bed day(s) not yet posted` : `${t.days_stayed} day(s) stay`} />
            {t.refund_due > 0 ? (
              <Stat
                label={stage === 'finalized' ? 'Refund to patient' : 'Deposit left'}
                value={money(t.refund_due)}
                hint={stage === 'finalized' ? 'Unused deposit' : 'Refunded at discharge if unused'}
                good
              />
            ) : (
              <Stat
                label={stage === 'finalized' ? 'Balance to pay' : 'Owed beyond deposit'}
                value={money(t.balance_due)}
                hint={stage === 'finalized' ? 'Collect at the cashier' : 'So far; collected at discharge'}
                warn={t.balance_due > 0}
              />
            )}
          </div>
          {a.deposit_waiver_reason && (
            <p className="px-3 py-2 bg-amber-50 border border-amber-200 rounded text-amber-800">
              Bed given before the deposit was paid: {a.deposit_waiver_reason}
            </p>
          )}

          {/* Estimate */}
          {canEstimate && stage === 'open' && a.status !== 'discharged' && (
            <section className="border border-slate-200 rounded-lg p-3.5 space-y-2">
              <h4 className="font-semibold text-slate-900">Cost estimate and deposit</h4>
              <div className="flex flex-wrap gap-2 items-end">
                <label className="flex flex-col gap-1">
                  <span className="text-slate-600">Procedure / admission type</span>
                  <select
                    value={ruleId}
                    onChange={(e) => {
                      setRuleId(e.target.value);
                      suggest(e.target.value, estimate);
                    }}
                    className="w-56 px-2 py-1.5 border border-slate-300 rounded-md bg-white"
                  >
                    <option value="">{rules.length ? 'No rule (type the deposit)' : 'No rules set by admin'}</option>
                    {rules.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name} · {r.rule_type === 'percent' ? `${Number(r.value)}%` : `${Number(r.value).toFixed(2)} fixed`}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-slate-600">Estimated total</span>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={estimate}
                    onChange={(e) => {
                      setEstimate(e.target.value);
                      suggest(ruleId, e.target.value);
                    }}
                    className="w-32 px-2 py-1.5 border border-slate-300 rounded-md"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-slate-600">Deposit required</span>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={depositRequired}
                    placeholder="Amount to collect"
                    onChange={(e) => setDepositRequired(e.target.value)}
                    className="w-32 px-2 py-1.5 border border-slate-300 rounded-md"
                  />
                </label>
                <input value={estimateNote} onChange={(e) => setEstimateNote(e.target.value)} placeholder="Basis, e.g. 5 days + surgery" className="flex-1 min-w-[160px] px-2 py-1.5 border border-slate-300 rounded-md" />
                <button
                  disabled={busy || !estimate || depositRequired === ''}
                  onClick={() =>
                    run('Estimate saved', async () => {
                      const r = await apiFetch<{ deposit_required: number }>(`/api/ipd/admissions/${admissionId}/estimate`, {
                        method: 'PATCH',
                        body: JSON.stringify({
                          estimated_total: Number(estimate),
                          deposit_required: Number(depositRequired),
                          deposit_rule_id: ruleId ? Number(ruleId) : undefined,
                          note: estimateNote,
                        }),
                      });
                      return `Estimate saved. Cashier notified to collect a deposit of ${money(r.deposit_required)}.`;
                    })
                  }
                  className="px-3.5 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md disabled:opacity-40"
                >
                  Save estimate
                </button>
              </div>
              <p className="text-slate-500">The cashier collects the deposit in Billing &amp; Cashier → Deposits. A self-pay patient gets a bed once it is paid.</p>
            </section>
          )}

          {/* Ward charges */}
          {canCharge && stage === 'open' && ['admitted', 'discharge_ordered'].includes(a.status) && (
            <section className="border border-slate-200 rounded-lg p-3.5 space-y-2">
              <h4 className="font-semibold text-slate-900">Record ward supplies and medicines used</h4>
              {wardItems.length === 0 ? (
                <p className="text-slate-500">Ward stock is empty. Requisition items from Main Store first.</p>
              ) : (
                <>
                  {chargeLines.map((line, idx) => (
                    <div key={idx} className="flex flex-wrap gap-2 items-center">
                      <select
                        value={line.item_id}
                        onChange={(e) => setChargeLines((ls) => ls.map((l, i) => (i === idx ? { ...l, item_id: e.target.value } : l)))}
                        className="flex-1 min-w-[220px] px-2 py-1.5 border border-slate-300 rounded-md bg-white"
                      >
                        <option value="">Select ward stock item…</option>
                        {wardItems.map((w) => (
                          <option key={w.item_id} value={w.item_id}>
                            {w.item_name} · {money(w.unit_price)} each · {w.qty_available} on hand
                          </option>
                        ))}
                      </select>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={line.quantity}
                        onChange={(e) => setChargeLines((ls) => ls.map((l, i) => (i === idx ? { ...l, quantity: e.target.value } : l)))}
                        className="w-20 px-2 py-1.5 border border-slate-300 rounded-md text-right"
                      />
                      {chargeLines.length > 1 && (
                        <button onClick={() => setChargeLines((ls) => ls.filter((_, i) => i !== idx))} className="p-1.5 text-slate-400 hover:text-red-700">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
                  <div className="flex flex-wrap gap-2 items-center">
                    <button onClick={() => setChargeLines((ls) => [...ls, { item_id: '', quantity: '1' }])} className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-200 rounded-md hover:bg-slate-50">
                      <Plus className="w-3 h-3" /> Add line
                    </button>
                    <input value={chargeNote} onChange={(e) => setChargeNote(e.target.value)} placeholder="Note (optional)" className="flex-1 min-w-[160px] px-2 py-1.5 border border-slate-300 rounded-md" />
                    <button
                      disabled={busy || !chargeLines.some((l) => l.item_id)}
                      onClick={() =>
                        run('Charges recorded', async () => {
                          const items = chargeLines.filter((l) => l.item_id).map((l) => ({ item_id: Number(l.item_id), quantity: Number(l.quantity) }));
                          const r = await apiFetch<{ invoiceNumber: string; total: number; depositApplied: number }>(`/api/ipd/admissions/${admissionId}/charges`, {
                            method: 'POST',
                            body: JSON.stringify({ items, note: chargeNote.trim() || undefined }),
                          });
                          setChargeLines([{ item_id: '', quantity: '1' }]);
                          setChargeNote('');
                          const stock = await apiFetch<{ items: WardItem[] }>('/api/ipd/ward-stock');
                          setWardItems(stock.items);
                          return `${r.invoiceNumber}: ${money(r.total)} charged${r.depositApplied > 0 ? `, ${money(r.depositApplied)} taken from the deposit` : ''}`;
                        })
                      }
                      className="px-3.5 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md disabled:opacity-40"
                    >
                      Charge to patient
                    </button>
                  </div>
                </>
              )}
            </section>
          )}

          {/* Bill list */}
          <section className="space-y-2">
            <h4 className="font-semibold text-slate-900">Bill list</h4>
            <div className="border border-slate-200 rounded-lg overflow-x-auto">
              <table className="w-full">
                <thead className="bg-slate-50 text-slate-500 uppercase tracking-wide text-[10px]">
                  <tr>
                    <th className="text-left py-2 px-3">Invoice</th>
                    <th className="text-left py-2 px-3">Items</th>
                    <th className="text-right py-2 px-3">Total</th>
                    <th className="text-right py-2 px-3">Paid</th>
                    <th className="text-left py-2 px-3">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {bill.invoices.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-4 text-center text-slate-500">
                        No charges yet.
                      </td>
                    </tr>
                  )}
                  {bill.invoices.map((inv) => (
                    <tr key={inv.id} className="border-t border-slate-100 align-top">
                      <td className="py-2 px-3">
                        <div className="font-mono font-medium text-slate-900">{inv.invoice_number}</div>
                        <div className="text-slate-500">{String(inv.created_at).slice(0, 16)}</div>
                        {inv.before_admission === 1 && <div className="text-amber-700">Older unpaid bill</div>}
                      </td>
                      <td className="py-2 px-3 text-slate-700">
                        {inv.items.map((it) => (
                          <div key={it.id}>
                            {it.description} × {it.quantity} <span className="text-slate-500">({money(it.line_total)})</span>
                          </div>
                        ))}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums">{money(inv.total_amount)}</td>
                      <td className="py-2 px-3 text-right tabular-nums">{money(inv.paid_amount)}</td>
                      <td className="py-2 px-3">{inv.status.replace('_', ' ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Deposits */}
          <section className="space-y-2">
            <h4 className="font-semibold text-slate-900">Deposits</h4>
            {bill.deposits.length === 0 ? (
              <p className="text-slate-500">No deposit collected yet.</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {bill.deposits.map((d) => (
                  <div key={d.id} className="px-3 py-2 border border-slate-200 rounded-md">
                    <div className="font-mono font-medium text-slate-900">{d.deposit_number}</div>
                    <div className="text-slate-600">
                      {money(d.amount)} paid · {money(d.remaining_amount)} unused · {d.status}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Workflow actions */}
          <section className="border-t border-slate-200 pt-4 space-y-3">
            {stage === 'open' && canSubmit && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  disabled={busy || a.status !== 'discharge_ordered'}
                  onClick={() =>
                    run('Bill sent', async () => {
                      const r = await apiFetch<{ finalBedInvoice: string | null }>(`/api/ipd/admissions/${admissionId}/bill/submit`, { method: 'POST', body: '{}' });
                      return `Bill list sent to Finance${r.finalBedInvoice ? ` (final bed days on ${r.finalBedInvoice})` : ''}.`;
                    })
                  }
                  className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md disabled:opacity-40"
                >
                  Send bill list to Finance
                </button>
                <span className="text-slate-500">
                  {a.status === 'discharge_ordered'
                    ? 'Posts any remaining bed days and locks the ward charges.'
                    : 'Available after the doctor signs the discharge order.'}
                </span>
              </div>
            )}

            {stage === 'submitted' && canFinalize && (
              <div className="flex flex-wrap items-center gap-2">
                {a.bill_submitted_by === user.id ? (
                  <span className="text-slate-500">You sent this bill list, so another Finance user must finalize it.</span>
                ) : (
                  <>
                    <button
                      disabled={busy}
                      onClick={() =>
                        run('Bill finalized', async () => {
                          const r = await apiFetch<{ totals: BillTotals }>(`/api/ipd/admissions/${admissionId}/bill/finalize`, { method: 'POST', body: '{}' });
                          return r.totals.balance_due > 0
                            ? `Finalized. Cashier to collect ${money(r.totals.balance_due)}.`
                            : r.totals.refund_due > 0
                              ? `Finalized. Cashier to refund ${money(r.totals.refund_due)}.`
                              : 'Finalized. The deposit covers the bill exactly.';
                        })
                      }
                      className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md disabled:opacity-40"
                    >
                      Reconcile with deposit and finalize
                    </button>
                    <input value={returnReason} onChange={(e) => setReturnReason(e.target.value)} placeholder="What is missing?" className="flex-1 min-w-[160px] px-2 py-1.5 border border-slate-300 rounded-md" />
                    <button
                      disabled={busy || returnReason.trim().length < 5}
                      onClick={() =>
                        run('Sent back', async () => {
                          await apiFetch(`/api/ipd/admissions/${admissionId}/bill/return`, { method: 'POST', body: JSON.stringify({ reason: returnReason.trim() }) });
                          setReturnReason('');
                          return 'Bill sent back to the ward.';
                        })
                      }
                      className="px-3.5 py-2 border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-40"
                    >
                      Send back to ward
                    </button>
                  </>
                )}
              </div>
            )}

            {stage === 'finalized' && (
              <div className="space-y-2">
                {t.balance_due > 0 && (
                  <p className="px-3 py-2 bg-amber-50 border border-amber-200 rounded text-amber-800">
                    Collect {money(t.balance_due)} at Billing &amp; Cashier against the unpaid invoices above, then clear the discharge.
                  </p>
                )}
                {t.refund_due > 0 && canRefund && (
                  <div className="flex flex-wrap items-center gap-2">
                    <select value={refundMethod} onChange={(e) => setRefundMethod(e.target.value)} className="px-2 py-1.5 border border-slate-300 rounded-md bg-white">
                      <option value="cash">Cash</option>
                      <option value="bank_transfer">Bank transfer</option>
                      <option value="mobile_money">Mobile money</option>
                    </select>
                    <button
                      disabled={busy}
                      onClick={() =>
                        run('Refunded', async () => {
                          const r = await apiFetch<{ amount: number }>(`/api/ipd/admissions/${admissionId}/bill/refund`, {
                            method: 'POST',
                            body: JSON.stringify({ refund_method: refundMethod }),
                          });
                          return `Refunded ${money(r.amount)} to the patient. Discharge can now be cleared.`;
                        })
                      }
                      className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md disabled:opacity-40"
                    >
                      Refund {money(t.refund_due)} unused deposit
                    </button>
                  </div>
                )}
                {t.refund_due > 0 && !canRefund && <p className="text-slate-600">The cashier refunds {money(t.refund_due)} before discharge.</p>}
                {t.balance_due <= 0 && t.refund_due <= 0 && <p className="text-emerald-700 font-medium">Settled. The cashier can clear the discharge.</p>}
                {Number(a.bill_refunded_amount || 0) > 0 && <p className="text-slate-600">Refunded {money(a.bill_refunded_amount)}.</p>}
              </div>
            )}
            <p className="text-slate-400">
              {a.bill_submitted_by_name ? `Sent by ${a.bill_submitted_by_name}. ` : ''}
              {a.bill_finalized_by_name ? `Finalized by ${a.bill_finalized_by_name}.` : ''}
            </p>
          </section>
        </div>
      </div>
    </div>
  );
};

const Stat: React.FC<{ label: string; value: string; hint?: string; warn?: boolean; good?: boolean }> = ({ label, value, hint, warn, good }) => (
  <div className={`border rounded-lg px-3 py-2.5 ${warn ? 'border-amber-300 bg-amber-50' : good ? 'border-emerald-300 bg-emerald-50' : 'border-slate-200'}`}>
    <div className="text-[10px] uppercase tracking-wide text-slate-500">{label}</div>
    <div className="text-base font-semibold text-slate-900 tabular-nums">{value}</div>
    {hint && <div className={`mt-0.5 ${warn ? 'text-amber-800' : 'text-slate-500'}`}>{hint}</div>}
  </div>
);
