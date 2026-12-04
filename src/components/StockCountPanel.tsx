import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ClipboardList, RefreshCw, X } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { UserContext } from '../types';

interface SheetLine {
  batch_id: number;
  batch_number: string;
  expiry_date: string | null;
  item_id: number;
  item_code: string;
  item_name: string;
  unit: string | null;
  pending_adjustments: number;
}

interface CountRow {
  id: number;
  count_number: string;
  location: string;
  location_name: string | null;
  status: string;
  note: string | null;
  line_count: number;
  variance_count: number;
  variance_value: number;
  counted_by: number;
  counted_by_name: string | null;
  counted_at: string;
  decided_by_name: string | null;
  pending_count: number;
}

interface CountLine {
  id: number;
  item_code: string;
  item_name: string;
  batch_number: string;
  expiry_date: string | null;
  system_qty: number;
  counted_qty: number;
  variance: number;
  variance_value: number;
  adjustment_status: string | null;
  decision_note: string | null;
}

interface StockCountPanelProps {
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
  /** Lock the panel to one store (the ward screen passes 'ward'). */
  fixedLocation?: string;
  locations?: Array<{ code: string; name: string }>;
}

const money = (n: number) => Number(n || 0).toFixed(2);

export const StockCountPanel: React.FC<StockCountPanelProps> = ({ user, onNotify, fixedLocation, locations = [] }) => {
  const canCount =
    user.permissions.includes('store.count.submit') ||
    user.permissions.includes('store.expiry.manage') ||
    user.permissions.includes('store.requisition.issue');
  const canApprove = user.permissions.includes('accounting.ledger.manage') || user.permissions.includes('accounting.expense.approve');

  const [location, setLocation] = useState(fixedLocation || 'ward');
  const [sheet, setSheet] = useState<SheetLine[] | null>(null);
  const [counted, setCounted] = useState<Record<number, string>>({});
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [counts, setCounts] = useState<CountRow[]>([]);
  const [detail, setDetail] = useState<{ count: CountRow; lines: CountLine[] } | null>(null);
  const [decisionNote, setDecisionNote] = useState('');

  const loadCounts = useCallback(async () => {
    try {
      const res = await apiFetch<{ counts: CountRow[] }>(`/api/store/counts?location=${encodeURIComponent(location)}`);
      setCounts(res.counts);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }, [location, onNotify]);

  useEffect(() => {
    loadCounts();
  }, [loadCounts]);

  async function startCount() {
    try {
      const res = await apiFetch<{ lines: SheetLine[] }>(`/api/store/counts/sheet?location=${encodeURIComponent(location)}`);
      setSheet(res.lines);
      setCounted({});
      setNote('');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function submitCount(e: React.FormEvent) {
    e.preventDefault();
    if (!sheet) return;
    const lines = sheet
      .filter((l) => counted[l.batch_id] !== undefined && counted[l.batch_id] !== '')
      .map((l) => ({ batch_id: l.batch_id, counted_qty: Number(counted[l.batch_id]) }));
    if (lines.length === 0) {
      onNotify('Enter the counted quantity for at least one batch.', 'error');
      return;
    }
    if (lines.some((l) => !Number.isInteger(l.counted_qty) || l.counted_qty < 0)) {
      onNotify('Counted quantities must be whole numbers of zero or more.', 'error');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch<{ countNumber: string; varianceCount: number; varianceValue: number }>('/api/store/counts', {
        method: 'POST',
        body: JSON.stringify({ location, lines, note: note.trim() || undefined }),
      });
      onNotify(
        res.varianceCount > 0
          ? `${res.countNumber} sent to Finance: ${res.varianceCount} difference(s), net ${money(res.varianceValue)}`
          : `${res.countNumber} recorded. Every batch matched the system.`,
        'success'
      );
      setSheet(null);
      loadCounts();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  async function openDetail(id: number) {
    try {
      const res = await apiFetch<{ count: CountRow; lines: CountLine[] }>(`/api/store/counts/${id}`);
      setDetail(res);
      setDecisionNote('');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function decide(decision: 'approved' | 'rejected') {
    if (!detail) return;
    try {
      const res = await apiFetch<{ applied: number; stale: number }>(`/api/store/counts/${detail.count.id}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, decision_note: decisionNote.trim() || undefined }),
      });
      onNotify(
        `${detail.count.count_number} ${decision}${res.stale > 0 ? `. ${res.stale} batch(es) moved after the count and need a recount.` : ''}`,
        'success'
      );
      setDetail(null);
      loadCounts();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  const enteredCount = sheet ? sheet.filter((l) => counted[l.batch_id] !== undefined && counted[l.batch_id] !== '').length : 0;

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-1.5">
            <ClipboardList className="w-4 h-4 text-teal-700" />
            Physical stock count
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Count what is on the shelf. System quantities stay hidden until you submit. Differences go to Finance for approval before stock changes.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {!fixedLocation && (
            <select
              value={location}
              onChange={(e) => {
                setLocation(e.target.value);
                setSheet(null);
              }}
              className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
            >
              {locations.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.name}
                </option>
              ))}
            </select>
          )}
          {canCount && !sheet && (
            <button
              onClick={startCount}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md"
            >
              Start count
            </button>
          )}
          <button onClick={loadCounts} className="p-1.5 text-slate-500 hover:text-slate-800 border border-slate-200 rounded-md" title="Refresh">
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {sheet && (
        <form onSubmit={submitCount} className="bg-white border border-slate-200 rounded-lg">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between text-xs">
            <span className="font-medium text-slate-900">
              Count sheet · {enteredCount} of {sheet.length} batches entered
            </span>
            <button type="button" onClick={() => setSheet(null)} className="text-slate-400 hover:text-slate-700">
              <X className="w-4 h-4" />
            </button>
          </div>
          {sheet.length === 0 ? (
            <p className="p-4 text-xs text-slate-500">No stock is recorded at this location.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 text-slate-500 uppercase tracking-wide text-[10px]">
                  <tr>
                    <th className="text-left py-2 px-4">Item</th>
                    <th className="text-left py-2 px-4">Batch</th>
                    <th className="text-left py-2 px-4">Expiry</th>
                    <th className="text-right py-2 px-4">Counted qty</th>
                  </tr>
                </thead>
                <tbody>
                  {sheet.map((l) => (
                    <tr key={l.batch_id} className="border-t border-slate-100">
                      <td className="py-2 px-4">
                        <div className="font-medium text-slate-900">{l.item_name}</div>
                        <div className="font-mono text-slate-500">{l.item_code}</div>
                      </td>
                      <td className="py-2 px-4 font-mono">{l.batch_number}</td>
                      <td className="py-2 px-4 font-mono">{l.expiry_date || '—'}</td>
                      <td className="py-2 px-4 text-right">
                        {l.pending_adjustments > 0 ? (
                          <span className="text-amber-700">Awaiting Finance</span>
                        ) : (
                          <input
                            type="number"
                            min={0}
                            step={1}
                            inputMode="numeric"
                            value={counted[l.batch_id] ?? ''}
                            onChange={(e) => setCounted((c) => ({ ...c, [l.batch_id]: e.target.value }))}
                            className="w-24 px-2 py-1 text-right border border-slate-300 rounded-md tabular-nums"
                            placeholder={l.unit || 'qty'}
                          />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="px-4 py-3 border-t border-slate-200 flex flex-wrap items-center gap-2">
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Note (optional), e.g. end-of-week ward count"
              className="flex-1 min-w-[200px] px-3 py-1.5 text-xs border border-slate-300 rounded-md"
            />
            <button
              type="submit"
              disabled={submitting || enteredCount === 0}
              className="px-4 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md disabled:opacity-40"
            >
              Submit count
            </button>
          </div>
        </form>
      )}

      <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 text-slate-500 uppercase tracking-wide text-[10px]">
            <tr>
              <th className="text-left py-2 px-4">Count</th>
              <th className="text-left py-2 px-4">Counted by</th>
              <th className="text-right py-2 px-4">Batches</th>
              <th className="text-right py-2 px-4">Differences</th>
              <th className="text-right py-2 px-4">Net value</th>
              <th className="text-left py-2 px-4">Status</th>
              <th className="py-2 px-4" />
            </tr>
          </thead>
          <tbody>
            {counts.length === 0 && (
              <tr>
                <td colSpan={7} className="py-6 text-center text-slate-500">
                  No counts recorded yet.
                </td>
              </tr>
            )}
            {counts.map((c) => (
              <tr key={c.id} className="border-t border-slate-100">
                <td className="py-2 px-4">
                  <div className="font-mono font-medium text-slate-900">{c.count_number}</div>
                  <div className="text-slate-500">{String(c.counted_at).slice(0, 16)}</div>
                </td>
                <td className="py-2 px-4">{c.counted_by_name}</td>
                <td className="py-2 px-4 text-right tabular-nums">{c.line_count}</td>
                <td className="py-2 px-4 text-right tabular-nums">{c.variance_count}</td>
                <td className={`py-2 px-4 text-right tabular-nums ${c.variance_value < 0 ? 'text-red-700' : 'text-slate-900'}`}>
                  {money(c.variance_value)}
                </td>
                <td className="py-2 px-4">
                  <span
                    className={
                      c.status === 'submitted'
                        ? 'text-amber-700 font-semibold'
                        : c.status === 'rejected'
                          ? 'text-red-700'
                          : 'text-emerald-700'
                    }
                  >
                    {c.status === 'submitted' ? 'awaiting Finance' : c.status === 'closed' ? 'matched' : c.status}
                  </span>
                </td>
                <td className="py-2 px-4 text-right">
                  <button onClick={() => openDetail(c.id)} className="px-2.5 py-1 text-xs border border-slate-200 rounded hover:bg-slate-50">
                    View
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {detail && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-3xl w-full max-h-[90vh] overflow-y-auto">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                {detail.count.count_number} · {detail.count.location_name || detail.count.location}
              </h3>
              <button onClick={() => setDetail(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 text-slate-500 uppercase tracking-wide text-[10px]">
                  <tr>
                    <th className="text-left py-2 px-4">Item / batch</th>
                    <th className="text-right py-2 px-4">System</th>
                    <th className="text-right py-2 px-4">Counted</th>
                    <th className="text-right py-2 px-4">Difference</th>
                    <th className="text-right py-2 px-4">Value</th>
                    <th className="text-left py-2 px-4">Result</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.lines.map((l) => (
                    <tr key={l.id} className="border-t border-slate-100">
                      <td className="py-2 px-4">
                        <div className="font-medium text-slate-900">{l.item_name}</div>
                        <div className="font-mono text-slate-500">{l.batch_number}</div>
                      </td>
                      <td className="py-2 px-4 text-right tabular-nums">{l.system_qty}</td>
                      <td className="py-2 px-4 text-right tabular-nums">{l.counted_qty}</td>
                      <td className={`py-2 px-4 text-right tabular-nums ${l.variance < 0 ? 'text-red-700 font-semibold' : l.variance > 0 ? 'text-sky-700 font-semibold' : 'text-slate-500'}`}>
                        {l.variance > 0 ? `+${l.variance}` : l.variance}
                      </td>
                      <td className="py-2 px-4 text-right tabular-nums">{money(l.variance_value)}</td>
                      <td className="py-2 px-4 text-slate-600">
                        {l.adjustment_status ? (l.adjustment_status === 'stale' ? 'recount needed' : l.adjustment_status) : 'matched'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {canApprove && detail.count.status === 'submitted' && (
              <div className="px-5 py-3.5 border-t border-slate-200 flex flex-wrap items-center gap-2">
                {detail.count.counted_by === user.id ? (
                  <span className="text-xs text-slate-500">You counted this stock, so someone else in Finance must approve it.</span>
                ) : (
                  <>
                    <input
                      value={decisionNote}
                      onChange={(e) => setDecisionNote(e.target.value)}
                      placeholder="Decision note (optional)"
                      className="flex-1 min-w-[200px] px-3 py-1.5 text-xs border border-slate-300 rounded-md"
                    />
                    <button onClick={() => decide('rejected')} className="px-3.5 py-1.5 text-xs border border-red-200 text-red-700 rounded-md hover:bg-red-50">
                      Reject
                    </button>
                    <button
                      onClick={() => decide('approved')}
                      className="inline-flex items-center gap-1 px-3.5 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Approve and adjust stock
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
