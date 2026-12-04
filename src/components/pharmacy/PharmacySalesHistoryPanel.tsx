import React, { useCallback, useEffect, useState } from 'react';
import { Ban, CheckCircle2, Download, Eye, Printer, Search, X } from 'lucide-react';
import { apiFetch } from '../../lib/api';
import { useRealtimeSync } from '../../lib/useRealtimeSync';
import type { PharmacySale, UserContext } from '../../types';
import type { PrintDocRequest } from '../PrintDocumentModal';

import { cur } from '../../lib/currency';
interface PharmacySalesHistoryPanelProps {
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
  onPrintRequest: (req: PrintDocRequest) => void;
}

export const PharmacySalesHistoryPanel: React.FC<PharmacySalesHistoryPanelProps> = ({
  user,
  onNotify,
  onPrintRequest,
}) => {
  const [sales, setSales] = useState<PharmacySale[]>([]);
  const [loading, setLoading] = useState(true);
  const [saleType, setSaleType] = useState('all');
  const [paymentStatus, setPaymentStatus] = useState('all');
  const [dispenseStatus, setDispenseStatus] = useState('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [q, setQ] = useState('');
  const [detailSale, setDetailSale] = useState<PharmacySale | null>(null);

  const canDispense = user.permissions.includes('pharmacy.dispense');

  const loadSales = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (saleType !== 'all') qs.set('sale_type', saleType);
      if (paymentStatus !== 'all') qs.set('payment_status', paymentStatus);
      if (dispenseStatus !== 'all') qs.set('dispense_status', dispenseStatus);
      if (fromDate && toDate) {
        qs.set('from', fromDate);
        qs.set('to', toDate);
      }
      if (q.trim()) qs.set('q', q.trim());
      const res = await apiFetch<{ sales: PharmacySale[] }>(`/api/pharmacy/sales?${qs.toString()}`);
      setSales(res.sales);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  }, [saleType, paymentStatus, dispenseStatus, fromDate, toDate, q, onNotify]);

  useEffect(() => {
    loadSales();
  }, [loadSales]);

  useRealtimeSync(['pharmacy:updated', 'payment:confirmed'], () => loadSales());

  async function handleDispense(saleId: number) {
    try {
      const res = await apiFetch<{ dispenseNumber: string }>(`/api/pharmacy/sales/${saleId}/dispense`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      onNotify(`Dispensed (${res.dispenseNumber})`, 'success');
      loadSales();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleCancel(saleId: number, saleNumber: string) {
    try {
      await apiFetch(`/api/pharmacy/sales/${saleId}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Cancelled before payment' }),
      });
      onNotify(`Cancelled ${saleNumber}`, 'success');
      loadSales();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  function exportCsv() {
    const headers = ['Sale No', 'Type', 'Customer', 'MRN', 'Invoice', 'Receipt', 'Doctor', 'Payment Status', 'Dispense Status', 'Method', 'Total', 'Date'];
    const rows = sales.map((s) => [
      s.sale_number,
      s.sale_type,
      s.customer_display || s.customer_name || 'Walk-In',
      s.mrn || '',
      s.invoice_number || '',
      s.receipt_number || '',
      s.prescribing_doctor_name || '',
      s.payment_status,
      s.dispense_status,
      s.payment_method || '',
      Number(s.total_amount).toFixed(2),
      s.created_at,
    ]);
    const csv = [headers, ...rows].map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `pharmacy-sales-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-2 flex-1">
          <div className="relative min-w-[200px] flex-1 max-w-xs">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Sale #, receipt #, invoice #, customer..."
              className="w-full pl-9 pr-3 py-1.5 border border-slate-300 rounded-md"
            />
          </div>
          <select value={saleType} onChange={(e) => setSaleType(e.target.value)} className="px-2.5 py-1.5 border border-slate-300 rounded bg-white">
            <option value="all">All Sale Types</option>
            <option value="prescription">Prescription</option>
            <option value="walk_in">Walk-In OTC</option>
          </select>
          <select value={paymentStatus} onChange={(e) => setPaymentStatus(e.target.value)} className="px-2.5 py-1.5 border border-slate-300 rounded bg-white">
            <option value="all">All Payment Statuses</option>
            <option value="pending_payment">Pending Payment</option>
            <option value="paid">Paid</option>
            <option value="cancelled">Cancelled</option>
            <option value="refunded">Refunded</option>
          </select>
          <select value={dispenseStatus} onChange={(e) => setDispenseStatus(e.target.value)} className="px-2.5 py-1.5 border border-slate-300 rounded bg-white">
            <option value="all">All Dispense Statuses</option>
            <option value="pending">Pending</option>
            <option value="ready_to_dispense">Ready to Dispense</option>
            <option value="partial">Partial</option>
            <option value="dispensed">Dispensed</option>
          </select>
          <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="px-2 py-1.5 border border-slate-300 rounded font-mono" />
          <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="px-2 py-1.5 border border-slate-300 rounded font-mono" />
        </div>
        <button
          type="button"
          onClick={exportCsv}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export CSV</span>
        </button>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        {loading ? (
          <div className="p-10 text-center text-sm text-slate-500">Loading pharmacy sales ledger...</div>
        ) : sales.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">No pharmacy sales match these criteria.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                  <th className="py-2.5 px-4">Sale / Invoice</th>
                  <th className="py-2.5 px-4">Type &amp; Attribution</th>
                  <th className="py-2.5 px-4">Patient / Customer</th>
                  <th className="py-2.5 px-4 text-right">Amount</th>
                  <th className="py-2.5 px-4">Payment &amp; Dispense</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sales.map((s) => (
                  <tr key={s.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4 font-mono">
                      <div className="font-semibold text-slate-900">{s.sale_number}</div>
                      <div className="text-slate-500">
                        {s.invoice_number || '—'}
                        {s.receipt_number ? ` · ${s.receipt_number}` : ''}
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-medium text-slate-900 capitalize">{s.sale_type.replace('_', '-')}</div>
                      <div className="text-slate-500">
                        {s.prescribing_doctor_name ? `Dr. ${s.prescribing_doctor_name}` : `Counter (${s.created_by_name || 'Pharmacist'})`}
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-medium text-slate-900">{s.customer_display || s.customer_name || 'Walk-In'}</div>
                      <div className="font-mono text-slate-500">{s.mrn || s.customer_phone || 'Walk-In'}</div>
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums">
                      <div className="font-semibold text-slate-900">{cur()}{Number(s.total_amount).toFixed(2)}</div>
                      <div className="text-slate-500 capitalize">{s.payment_method ? s.payment_method.replace('_', ' ') : 'Unpaid'}</div>
                    </td>
                    <td className="py-3 px-4 capitalize">
                      <div className={s.payment_status === 'paid' ? 'text-emerald-700 font-semibold' : s.payment_status === 'refunded' ? 'text-red-700 font-semibold' : 'text-amber-700 font-semibold'}>
                        {s.payment_status.replace(/_/g, ' ')}
                      </div>
                      <div className="text-slate-500">{s.dispense_status.replace(/_/g, ' ')}</div>
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap space-x-1.5">
                      <button
                        type="button"
                        onClick={() => setDetailSale(s)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded"
                      >
                        <Eye className="w-3 h-3" />
                        <span>Items</span>
                      </button>
                      {s.payment_status === 'pending_payment' && canDispense && (
                        <button
                          type="button"
                          onClick={() => handleCancel(s.id, s.sale_number)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-700 border border-red-200 hover:bg-red-50 rounded"
                        >
                          <Ban className="w-3 h-3" />
                          <span>Cancel</span>
                        </button>
                      )}
                      {s.payment_status === 'paid' && s.dispense_status !== 'dispensed' && canDispense && (
                        <button
                          type="button"
                          onClick={() => handleDispense(s.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded"
                        >
                          <CheckCircle2 className="w-3 h-3" />
                          <span>Dispense</span>
                        </button>
                      )}
                      {s.payment_status !== 'cancelled' && (
                        <button
                          type="button"
                          onClick={() => onPrintRequest({ type: 'pharmacy_receipt', saleId: s.id })}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded"
                        >
                          <Printer className="w-3 h-3" />
                          <span>Receipt</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {detailSale && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-2xl w-full max-h-[85vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Sale Detail · {detailSale.sale_number}
              </h3>
              <button onClick={() => setDetailSale(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-6 space-y-4 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 p-3 bg-slate-50 border border-slate-200 rounded">
                <div>
                  <div className="text-slate-500">Customer / Patient</div>
                  <div className="font-semibold text-slate-900">{detailSale.customer_display || detailSale.customer_name}</div>
                </div>
                <div>
                  <div className="text-slate-500">Cashier / Receipt</div>
                  <div className="font-mono text-slate-900">
                    {detailSale.cashier_name || '—'} · {detailSale.receipt_number || 'Pending'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Dispensed By</div>
                  <div className="text-slate-900">{detailSale.dispensed_by_name || 'Pending'}</div>
                </div>
              </div>
              <table className="w-full text-left border-collapse border border-slate-200">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <th className="py-2 px-3">Medicine</th>
                    <th className="py-2 px-3">Batch / Expiry</th>
                    <th className="py-2 px-3 text-right">Qty</th>
                    <th className="py-2 px-3 text-right">Dispensed</th>
                    <th className="py-2 px-3 text-right">Returned</th>
                    <th className="py-2 px-3 text-right">Line Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                  {(detailSale.items || []).map((it) => (
                    <tr key={it.id}>
                      <td className="py-2 px-3 font-sans font-medium text-slate-900">{it.generic_name}</td>
                      <td className="py-2 px-3 text-slate-600">{it.batch_number ? `${it.batch_number} (${it.expiry_date || ''})` : '—'}</td>
                      <td className="py-2 px-3 text-right">{it.quantity}</td>
                      <td className="py-2 px-3 text-right text-emerald-700">{it.dispensed_qty}</td>
                      <td className="py-2 px-3 text-right text-amber-700">{it.returned_qty}</td>
                      <td className="py-2 px-3 text-right font-semibold">{cur()}{Number(it.line_total).toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
