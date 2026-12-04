import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, RotateCcw, ShieldAlert, XCircle } from 'lucide-react';
import { apiFetch } from '../../lib/api';
import { useRealtimeSync } from '../../lib/useRealtimeSync';
import type { PharmacyReturnRequest, PharmacySale, UserContext } from '../../types';

import { cur } from '../../lib/currency';
interface PharmacyReturnsPanelProps {
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

type ReturnCondition = 'good' | 'damaged' | 'expired' | 'contaminated';

export const PharmacyReturnsPanel: React.FC<PharmacyReturnsPanelProps> = ({ user, onNotify }) => {
  const [returns, setReturns] = useState<PharmacyReturnRequest[]>([]);
  const [paidSales, setPaidSales] = useState<PharmacySale[]>([]);
  const [loading, setLoading] = useState(true);

  const [selectedSaleId, setSelectedSaleId] = useState('');
  const [returnReason, setReturnReason] = useState('');
  const [inspectionNotes, setInspectionNotes] = useState('');
  const [itemDrafts, setItemDrafts] = useState<Record<number, { qty: string; condition: ReturnCondition }>>({});
  const [submitting, setSubmitting] = useState(false);

  const [restockDecisionNote, setRestockDecisionNote] = useState<Record<number, string>>({});
  const [restockApproveFlag, setRestockApproveFlag] = useState<Record<number, boolean>>({});

  const canRequest =
    user.permissions.includes('pharmacy.return.request') || user.permissions.includes('pharmacy.dispense');
  const canApprove =
    user.permissions.includes('pharmacy.return.approve') || user.permissions.includes('billing.approval.decide');

  const loadData = useCallback(async () => {
    try {
      const [retRes, salesRes] = await Promise.all([
        apiFetch<{ returns: PharmacyReturnRequest[] }>('/api/pharmacy/returns'),
        apiFetch<{ sales: PharmacySale[] }>('/api/pharmacy/sales?payment_status=paid'),
      ]);
      setReturns(retRes.returns || []);
      const eligible = (salesRes.sales || []).filter((s) =>
        (s.items || []).some((it) => Number(it.dispensed_qty) - Number(it.returned_qty || 0) > 0)
      );
      setPaidSales(eligible);
      if (eligible[0] && !selectedSaleId) {
        setSelectedSaleId(String(eligible[0].id));
      }
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  }, [onNotify, selectedSaleId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useRealtimeSync(['pharmacy:updated', 'payment:confirmed'], () => {
    loadData();
  });

  const selectedSale = useMemo(
    () => paidSales.find((s) => String(s.id) === selectedSaleId) || null,
    [paidSales, selectedSaleId]
  );

  async function handleSubmitReturn(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedSale) return;
    const lines = (selectedSale.items || [])
      .map((it) => {
        const returnable = Math.max(0, Number(it.dispensed_qty) - Number(it.returned_qty || 0));
        const draft = itemDrafts[it.id];
        const qty = Math.max(0, Math.min(returnable, Math.floor(Number(draft?.qty || 0))));
        return {
          sale_item_id: it.id,
          quantity: qty,
          condition_status: (draft?.condition || 'good') as ReturnCondition,
        };
      })
      .filter((l) => l.quantity > 0);

    if (lines.length === 0) {
      onNotify('Specify a positive return quantity for at least one dispensed medicine line.', 'error');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiFetch<{ returnNumber: string; totalRefund: number }>('/api/pharmacy/returns', {
        method: 'POST',
        body: JSON.stringify({
          sale_id: selectedSale.id,
          reason: returnReason.trim(),
          inspection_notes: inspectionNotes.trim() || undefined,
          items: lines,
        }),
      });
      onNotify(
        `Return request ${res.returnNumber} submitted (${cur()}${Number(res.totalRefund).toFixed(2)}). Awaiting separate approver review.`,
        'success'
      );
      setReturnReason('');
      setInspectionNotes('');
      setItemDrafts({});
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDecideReturn(ret: PharmacyReturnRequest, decision: 'approved' | 'rejected') {
    setSubmitting(true);
    try {
      const restockApproved = restockApproveFlag[ret.id] !== undefined ? restockApproveFlag[ret.id] : true;
      const res = await apiFetch<{ status: string; restockedUnits: number; refundAmount: number }>(
        `/api/pharmacy/returns/${ret.id}/decide`,
        {
          method: 'POST',
          body: JSON.stringify({
            decision,
            restock_approved: restockApproved,
            inspection_notes: restockDecisionNote[ret.id]?.trim() || undefined,
          }),
        }
      );
      onNotify(
        decision === 'approved'
          ? `Return ${ret.return_number} approved · Refund ${cur()}${Number(res.refundAmount).toFixed(2)} · Restocked ${res.restockedUnits} good unit(s).`
          : `Return ${ret.return_number} rejected.`,
        'success'
      );
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-5">
      {/* Return Policy Banner */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2 text-slate-700">
          <ShieldAlert className="w-4 h-4 text-teal-700 shrink-0" />
          <span>
            <strong>Controlled Return Policy:</strong> Segregation of duties prevents self-approval. Only items marked{' '}
            <strong className="text-emerald-700">Good (Sealed/Unopened)</strong> and non-expired are restocked;{' '}
            <strong className="text-red-700">Damaged, Expired, or Contaminated</strong> units are quarantined and never returned to sellable FEFO stock.
          </span>
        </div>
      </div>

      {/* Create Return Request Form */}
      {canRequest && (
        <form onSubmit={handleSubmitReturn} className="bg-white border border-slate-200 rounded-lg p-5 space-y-4 text-xs">
          <div className="flex items-center justify-between border-b border-slate-200 pb-3">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900">Submit Medicine Return &amp; Refund Request</h3>
              <p className="text-slate-500 mt-0.5">Select a paid &amp; dispensed pharmacy sale and inspect returned line condition.</p>
            </div>
          </div>

          {paidSales.length === 0 ? (
            <div className="py-4 text-slate-500">No paid &amp; dispensed pharmacy sales have returnable quantities right now.</div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Paid Pharmacy Sale *</label>
                  <select
                    value={selectedSaleId}
                    onChange={(e) => {
                      setSelectedSaleId(e.target.value);
                      setItemDrafts({});
                    }}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded bg-white"
                  >
                    {paidSales.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.sale_number} · {s.customer_display || s.customer_name || 'Customer'} ({cur()}{Number(s.total_amount).toFixed(2)})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Return Reason *</label>
                  <input
                    required
                    value={returnReason}
                    onChange={(e) => setReturnReason(e.target.value)}
                    placeholder="e.g. Unopened extra strip returned / Adverse reaction"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Pharmacist Inspection Notes</label>
                  <input
                    value={inspectionNotes}
                    onChange={(e) => setInspectionNotes(e.target.value)}
                    placeholder="Seal integrity & batch inspection note"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded"
                  />
                </div>
              </div>

              {selectedSale && (
                <div className="border border-slate-200 rounded overflow-hidden">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                        <th className="py-2 px-3">Medicine &amp; Batch</th>
                        <th className="py-2 px-3 text-right">Dispensed</th>
                        <th className="py-2 px-3 text-right">Returnable</th>
                        <th className="py-2 px-3 text-right">Unit Price</th>
                        <th className="py-2 px-3 text-right">Return Qty</th>
                        <th className="py-2 px-3">Physical Condition</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(selectedSale.items || []).map((it) => {
                        const returnable = Math.max(0, Number(it.dispensed_qty) - Number(it.returned_qty || 0));
                        const draft = itemDrafts[it.id] || { qty: '0', condition: 'good' as ReturnCondition };
                        return (
                          <tr key={it.id}>
                            <td className="py-2.5 px-3">
                              <div className="font-medium text-slate-900">{it.medicine_name}</div>
                              <div className="font-mono text-slate-500">
                                {it.batch_number ? `Batch ${it.batch_number} · Exp ${it.expiry_date}` : it.code}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{it.dispensed_qty}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                              {returnable}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                              {cur()}{Number(it.unit_price).toFixed(2)}
                            </td>
                            <td className="py-2.5 px-3 text-right">
                              <input
                                type="number"
                                min={0}
                                max={returnable}
                                disabled={returnable <= 0}
                                value={draft.qty}
                                onChange={(e) =>
                                  setItemDrafts((prev) => ({
                                    ...prev,
                                    [it.id]: { ...draft, qty: e.target.value },
                                  }))
                                }
                                className="w-20 px-2 py-1 border border-slate-300 rounded font-mono text-right"
                              />
                            </td>
                            <td className="py-2.5 px-3">
                              <select
                                value={draft.condition}
                                onChange={(e) =>
                                  setItemDrafts((prev) => ({
                                    ...prev,
                                    [it.id]: { ...draft, condition: e.target.value as ReturnCondition },
                                  }))
                                }
                                className="px-2.5 py-1 border border-slate-300 rounded bg-white"
                              >
                                <option value="good">Good — Unopened / Restock Eligible</option>
                                <option value="damaged">Damaged — Quarantine (No Restock)</option>
                                <option value="expired">Expired — Quarantine (No Restock)</option>
                                <option value="contaminated">Contaminated — Quarantine (No Restock)</option>
                              </select>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center gap-1.5 px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md disabled:opacity-40"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Submit Return Request for Approval</span>
                </button>
              </div>
            </>
          )}
        </form>
      )}

      {/* Returns Queue */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between text-xs">
          <span className="font-semibold text-slate-900">Pharmacy Returns &amp; Credit Note Approvals</span>
          <span className="font-mono text-slate-500">{returns.length} request(s)</span>
        </div>

        {loading ? (
          <div className="p-8 text-center text-sm text-slate-500">Loading pharmacy returns...</div>
        ) : returns.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">No pharmacy returns recorded.</div>
        ) : (
          <div className="divide-y divide-slate-200">
            {returns.map((ret) => {
              const isSelfRequester = ret.requested_by === user.id;
              const isPending = ret.status === 'pending_approval';
              const anyNonGood = (ret.items || []).some((i) => i.condition_status !== 'good');
              return (
                <div key={ret.id} className="p-4 space-y-3 text-xs">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-bold text-slate-900 text-sm">{ret.return_number}</span>
                        <span className="text-slate-300">·</span>
                        <span className="font-mono text-slate-700">{ret.sale_number}</span>
                        {ret.invoice_number && <span className="font-mono text-slate-400">({ret.invoice_number})</span>}
                        <span className="text-slate-300">·</span>
                        <span className="font-semibold text-slate-900">{ret.customer_display}</span>
                        <span className="text-slate-300">·</span>
                        <span
                          className={`capitalize font-semibold ${
                            ret.status === 'approved'
                              ? 'text-emerald-700'
                              : ret.status === 'rejected'
                                ? 'text-red-700'
                                : 'text-amber-700'
                          }`}
                        >
                          {ret.status.replace('_', ' ')}
                        </span>
                      </div>
                      <div className="text-slate-600 mt-1">
                        Reason: <strong className="text-slate-800">{ret.reason}</strong> · Requested by{' '}
                        <span className="font-medium">{ret.requested_by_name}</span> on {ret.requested_at}
                        {ret.approved_by_name && ` · Decided by ${ret.approved_by_name}`}
                      </div>
                    </div>

                    <div className="text-right font-mono tabular-nums">
                      <div className="text-sm font-bold text-slate-900">Refund {cur()}{Number(ret.total_refund_amount).toFixed(2)}</div>
                      {anyNonGood && (
                        <div className="text-[11px] text-amber-800 inline-flex items-center gap-1 mt-0.5">
                          <AlertTriangle className="w-3 h-3" />
                          <span>Contains non-restockable items</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="border border-slate-200 rounded overflow-hidden">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                          <th className="py-2 px-3">Medicine</th>
                          <th className="py-2 px-3">Condition</th>
                          <th className="py-2 px-3 text-right">Return Qty</th>
                          <th className="py-2 px-3 text-right">Restocked</th>
                          <th className="py-2 px-3 text-right">Refund Value</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {(ret.items || []).map((it) => (
                          <tr key={it.id}>
                            <td className="py-2 px-3 font-medium text-slate-900">
                              {it.medicine_name || it.generic_name}
                              {it.batch_number && <span className="font-mono text-slate-400 ml-2">({it.batch_number})</span>}
                            </td>
                            <td className="py-2 px-3 capitalize">
                              <span
                                className={
                                  it.condition_status === 'good'
                                    ? 'text-emerald-700 font-semibold'
                                    : 'text-red-700 font-semibold'
                                }
                              >
                                {it.condition_status}
                              </span>
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums">{it.quantity}</td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums">
                              {it.restocked_qty > 0 ? (
                                <span className="text-emerald-700 font-semibold">{it.restocked_qty}</span>
                              ) : (
                                <span className="text-slate-400">0</span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold">
                              {cur()}{Number(it.refund_amount).toFixed(2)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {isPending && canApprove && (
                    <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
                      {isSelfRequester ? (
                        <div className="text-amber-800 font-medium inline-flex items-center gap-1.5">
                          <ShieldAlert className="w-4 h-4" />
                          <span>Segregation of Duties: You submitted this return. Another Finance/Admin approver must decide it.</span>
                        </div>
                      ) : (
                        <>
                          <div className="flex flex-wrap items-center gap-3 flex-1">
                            <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700">
                              <input
                                type="checkbox"
                                checked={restockApproveFlag[ret.id] !== undefined ? restockApproveFlag[ret.id] : true}
                                onChange={(e) =>
                                  setRestockApproveFlag((prev) => ({ ...prev, [ret.id]: e.target.checked }))
                                }
                              />
                              <span>Allow restock for Good-condition items</span>
                            </label>
                            <input
                              value={restockDecisionNote[ret.id] || ''}
                              onChange={(e) =>
                                setRestockDecisionNote((prev) => ({ ...prev, [ret.id]: e.target.value }))
                              }
                              placeholder="Approval / quarantine note (optional)..."
                              className="flex-1 min-w-[200px] px-2.5 py-1 border border-slate-300 rounded"
                            />
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={submitting}
                              onClick={() => handleDecideReturn(ret, 'rejected')}
                              className="inline-flex items-center gap-1 px-3 py-1.5 font-medium text-red-700 border border-red-200 hover:bg-red-50 rounded"
                            >
                              <XCircle className="w-3.5 h-3.5" />
                              <span>Reject</span>
                            </button>
                            <button
                              type="button"
                              disabled={submitting}
                              onClick={() => handleDecideReturn(ret, 'approved')}
                              className="inline-flex items-center gap-1 px-3.5 py-1.5 font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>Approve Refund &amp; Restock</span>
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
