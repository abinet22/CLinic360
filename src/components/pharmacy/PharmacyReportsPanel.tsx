import React, { useCallback, useEffect, useState } from 'react';
import { Download, Printer, RefreshCw } from 'lucide-react';
import { apiFetch } from '../../lib/api';

import { cur } from '../../lib/currency';
interface PharmacyReportsPanelProps {
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

interface PharmacyReportsPayload {
  reportType: string;
  range: { from: string; to: string };
  summary: {
    transactionCount: number;
    grossSales: number;
    discounts: number;
    taxes: number;
    refunds: number;
    netRevenue: number;
    totalCogs: number;
    grossProfit: number;
  };
  sales: Array<{
    sale_number: string;
    sale_type: string;
    payment_status: string;
    dispense_status: string;
    payment_method: string | null;
    receipt_number: string | null;
    total_amount: number;
    customer_display: string;
    doctor_name: string | null;
    created_at: string;
  }>;
  medicinePerformance: Array<{
    code: string;
    medicine_name: string;
    generic_name: string;
    category: string;
    net_units_sold: number;
    gross_revenue: number;
    total_cogs: number;
    gross_profit: number;
  }>;
  prescriptions: Array<{
    id: number;
    prescription_number: string | null;
    status: string;
    mrn: string;
    first_name: string;
    last_name: string;
    doctor_name: string;
    prescribed_units: number;
    dispensed_units: number;
    created_at: string;
  }>;
  walkInSales: Array<{
    sale_number: string;
    customer_name: string | null;
    customer_phone: string | null;
    payment_status: string;
    dispense_status: string;
    payment_method: string | null;
    receipt_number: string | null;
    total_amount: number;
    created_at: string;
  }>;
  stockMovements: Array<{
    id: number;
    item_code: string;
    item_name: string;
    location: string;
    movement_type: string;
    quantity_change: number;
    batch_number: string | null;
    expiry_date: string | null;
    created_by_name: string | null;
    created_at: string;
  }>;
  lowStock: Array<{
    code: string;
    medicine_name: string | null;
    generic_name: string;
    category: string;
    stock_qty: number;
    reorder_level: number;
    unit_price: number;
    purchase_price: number;
  }>;
  expiringBatches: Array<{
    id: number;
    batch_number: string;
    location: string;
    expiry_date: string;
    qty_on_hand: number;
    unit_cost: number;
    item_code: string;
    item_name: string;
  }>;
  returns: Array<{
    id: number;
    return_number: string;
    sale_number: string;
    reason: string;
    status: string;
    total_refund_amount: number;
    requested_by_name: string;
    approved_by_name: string | null;
    requested_at: string;
  }>;
}

type ReportViewTab =
  | 'sales'
  | 'medicine'
  | 'rx_fulfillment'
  | 'walkin'
  | 'movements'
  | 'low_stock'
  | 'expiring'
  | 'returns';

export const PharmacyReportsPanel: React.FC<PharmacyReportsPanelProps> = ({ onNotify }) => {
  const [periodType, setPeriodType] = useState<'daily' | 'weekly' | 'monthly' | 'annual' | 'custom'>('monthly');
  const [fromDate, setFromDate] = useState(() => {
    const d = new Date();
    d.setDate(1);
    return d.toISOString().slice(0, 10);
  });
  const [toDate, setToDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [activeTab, setActiveTab] = useState<ReportViewTab>('sales');
  const [data, setData] = useState<PharmacyReportsPayload | null>(null);
  const [loading, setLoading] = useState(true);

  const loadReports = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ type: periodType });
      if (periodType === 'custom') {
        qs.set('from', fromDate);
        qs.set('to', toDate);
      }
      const res = await apiFetch<PharmacyReportsPayload>(`/api/pharmacy/reports?${qs.toString()}`);
      setData(res);
      if (res.range) {
        setFromDate(res.range.from);
        setToDate(res.range.to);
      }
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  }, [periodType, fromDate, toDate, onNotify]);

  useEffect(() => {
    if (periodType !== 'custom') {
      loadReports();
    }
  }, [periodType, loadReports]);

  function exportCurrentCsv() {
    if (!data) return;
    let headers: string[] = [];
    let rows: Array<Array<string | number>> = [];

    if (activeTab === 'sales') {
      headers = ['Sale #', 'Type', 'Customer', 'Prescriber', 'Receipt', 'Payment', 'Dispense', 'Total', 'Created'];
      rows = data.sales.map((s) => [
        s.sale_number,
        s.sale_type,
        s.customer_display,
        s.doctor_name || '',
        s.receipt_number || '',
        s.payment_status,
        s.dispense_status,
        Number(s.total_amount).toFixed(2),
        s.created_at,
      ]);
    } else if (activeTab === 'medicine') {
      headers = ['Code', 'Medicine', 'Category', 'Net Units Sold', 'Gross Revenue', 'COGS', 'Gross Profit'];
      rows = data.medicinePerformance.map((m) => [
        m.code,
        m.medicine_name || m.generic_name,
        m.category,
        m.net_units_sold,
        Number(m.gross_revenue).toFixed(2),
        Number(m.total_cogs).toFixed(2),
        Number(m.gross_profit).toFixed(2),
      ]);
    } else if (activeTab === 'rx_fulfillment') {
      headers = ['Rx #', 'Patient', 'MRN', 'Doctor', 'Prescribed', 'Dispensed', 'Status', 'Created'];
      rows = data.prescriptions.map((r) => [
        r.prescription_number || `RX-#${r.id}`,
        `${r.first_name} ${r.last_name}`,
        r.mrn,
        r.doctor_name,
        r.prescribed_units,
        r.dispensed_units,
        r.status,
        r.created_at,
      ]);
    } else if (activeTab === 'walkin') {
      headers = ['Sale #', 'Customer', 'Phone', 'Payment', 'Dispense', 'Receipt', 'Total', 'Date'];
      rows = data.walkInSales.map((w) => [
        w.sale_number,
        w.customer_name || 'Walk-In Customer',
        w.customer_phone || '',
        w.payment_status,
        w.dispense_status,
        w.receipt_number || '',
        Number(w.total_amount).toFixed(2),
        w.created_at,
      ]);
    } else if (activeTab === 'movements') {
      headers = ['Item Code', 'Item Name', 'Location', 'Movement Type', 'Qty Change', 'Batch', 'Expiry', 'Staff', 'Timestamp'];
      rows = data.stockMovements.map((m) => [
        m.item_code,
        m.item_name,
        m.location,
        m.movement_type,
        m.quantity_change,
        m.batch_number || '',
        m.expiry_date || '',
        m.created_by_name || '',
        m.created_at,
      ]);
    } else if (activeTab === 'low_stock') {
      headers = ['Code', 'Medicine', 'Category', 'On Hand', 'Reorder Level', 'Unit Price'];
      rows = data.lowStock.map((l) => [
        l.code,
        l.medicine_name || l.generic_name,
        l.category,
        l.stock_qty,
        l.reorder_level,
        Number(l.unit_price).toFixed(2),
      ]);
    } else if (activeTab === 'expiring') {
      headers = ['Code', 'Medicine', 'Batch', 'Location', 'Expiry Date', 'Qty On Hand', 'Unit Cost'];
      rows = data.expiringBatches.map((b) => [
        b.item_code,
        b.item_name,
        b.batch_number,
        b.location,
        b.expiry_date,
        b.qty_on_hand,
        Number(b.unit_cost).toFixed(2),
      ]);
    } else {
      headers = ['Return #', 'Sale #', 'Reason', 'Status', 'Refund Amount', 'Requested By', 'Approved By', 'Date'];
      rows = data.returns.map((rt) => [
        rt.return_number,
        rt.sale_number,
        rt.reason,
        rt.status,
        Number(rt.total_refund_amount).toFixed(2),
        rt.requested_by_name,
        rt.approved_by_name || '',
        rt.requested_at,
      ]);
    }

    const csv = [headers, ...rows]
      .map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `pharmacy_${activeTab}_${data.range.from}_${data.range.to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const s = data?.summary;

  return (
    <div className="space-y-5">
      {/* Period & Actions Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
          {[
            { key: 'daily', label: 'Daily' },
            { key: 'weekly', label: 'Weekly' },
            { key: 'monthly', label: 'Monthly' },
            { key: 'annual', label: 'Annual' },
            { key: 'custom', label: 'Custom Range' },
          ].map((p) => (
            <button
              key={p.key}
              type="button"
              onClick={() => setPeriodType(p.key as typeof periodType)}
              className={`px-3 py-1.5 rounded font-medium ${
                periodType === p.key ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="date"
            value={fromDate}
            onChange={(e) => {
              setPeriodType('custom');
              setFromDate(e.target.value);
            }}
            className="px-2.5 py-1.5 border border-slate-300 rounded font-mono"
          />
          <span className="text-slate-400">to</span>
          <input
            type="date"
            value={toDate}
            onChange={(e) => {
              setPeriodType('custom');
              setToDate(e.target.value);
            }}
            className="px-2.5 py-1.5 border border-slate-300 rounded font-mono"
          />
          <button
            type="button"
            onClick={loadReports}
            className="inline-flex items-center gap-1 px-3 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Run Report</span>
          </button>
          <button
            type="button"
            onClick={exportCurrentCsv}
            disabled={!data}
            className="inline-flex items-center gap-1 px-3 py-1.5 font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded"
          >
            <Download className="w-3.5 h-3.5" />
            <span>CSV</span>
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1 px-3 py-1.5 font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded no-print"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Print</span>
          </button>
        </div>
      </div>

      {/* KPI Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-6 bg-white border border-slate-200 rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-4">
          <div className="text-xs text-slate-500">Paid Transactions</div>
          <div className="font-display text-xl font-bold text-slate-900 mt-1 tabular-nums">{s?.transactionCount ?? 0}</div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Gross Sales</div>
          <div className="font-display text-xl font-bold text-slate-900 mt-1 font-mono tabular-nums">
            {cur()}{Number(s?.grossSales ?? 0).toFixed(2)}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Approved Refunds</div>
          <div className="font-display text-xl font-bold text-red-700 mt-1 font-mono tabular-nums">
            -{cur()}{Number(s?.refunds ?? 0).toFixed(2)}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Net Revenue</div>
          <div className="font-display text-xl font-bold text-teal-800 mt-1 font-mono tabular-nums">
            {cur()}{Number(s?.netRevenue ?? 0).toFixed(2)}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">COGS (Dispensed)</div>
          <div className="font-display text-xl font-bold text-slate-700 mt-1 font-mono tabular-nums">
            {cur()}{Number(s?.totalCogs ?? 0).toFixed(2)}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Gross Profit</div>
          <div className="font-display text-xl font-bold text-emerald-700 mt-1 font-mono tabular-nums">
            {cur()}{Number(s?.grossProfit ?? 0).toFixed(2)}
          </div>
        </div>
      </div>

      {/* Report Dataset Tabs */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center gap-1 text-xs">
          {[
            { key: 'sales', label: `Sales Summary (${data?.sales.length ?? 0})` },
            { key: 'medicine', label: `Medicine Performance (${data?.medicinePerformance.length ?? 0})` },
            { key: 'rx_fulfillment', label: `Rx Fulfillment (${data?.prescriptions.length ?? 0})` },
            { key: 'walkin', label: `Walk-In Sales (${data?.walkInSales.length ?? 0})` },
            { key: 'movements', label: `Stock Movements (${data?.stockMovements.length ?? 0})` },
            { key: 'low_stock', label: `Low Stock (${data?.lowStock.length ?? 0})` },
            { key: 'expiring', label: `Expiring 90d (${data?.expiringBatches.length ?? 0})` },
            { key: 'returns', label: `Returns & Refunds (${data?.returns.length ?? 0})` },
          ].map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setActiveTab(t.key as ReportViewTab)}
              className={`px-3 py-1.5 rounded font-medium whitespace-nowrap ${
                activeTab === t.key ? 'bg-white text-slate-900 border border-slate-200 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {loading ? (
          <div className="p-10 text-center text-sm text-slate-500">Generating pharmacy report...</div>
        ) : !data ? null : (
          <div className="overflow-x-auto">
            {activeTab === 'sales' && (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                    <th className="py-2.5 px-4">Sale #</th>
                    <th className="py-2.5 px-4">Type</th>
                    <th className="py-2.5 px-4">Customer</th>
                    <th className="py-2.5 px-4">Prescriber</th>
                    <th className="py-2.5 px-4">Method / Receipt</th>
                    <th className="py-2.5 px-4">Dispense</th>
                    <th className="py-2.5 px-4 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.sales.map((row) => (
                    <tr key={row.sale_number}>
                      <td className="py-2.5 px-4 font-mono font-semibold text-slate-900">{row.sale_number}</td>
                      <td className="py-2.5 px-4 capitalize">{row.sale_type.replace('_', '-')}</td>
                      <td className="py-2.5 px-4 font-medium text-slate-900">{row.customer_display}</td>
                      <td className="py-2.5 px-4 text-slate-600">{row.doctor_name || 'OTC Counter'}</td>
                      <td className="py-2.5 px-4 font-mono text-slate-600">
                        {(row.payment_method || '—').replace('_', ' ')} {row.receipt_number ? `· ${row.receipt_number}` : ''}
                      </td>
                      <td className="py-2.5 px-4 capitalize">{row.dispense_status.replace('_', ' ')}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold">
                        {cur()}{Number(row.total_amount).toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {activeTab === 'medicine' && (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                    <th className="py-2.5 px-4">Code</th>
                    <th className="py-2.5 px-4">Medicine</th>
                    <th className="py-2.5 px-4">Category</th>
                    <th className="py-2.5 px-4 text-right">Net Units</th>
                    <th className="py-2.5 px-4 text-right">Gross Revenue</th>
                    <th className="py-2.5 px-4 text-right">COGS</th>
                    <th className="py-2.5 px-4 text-right">Gross Profit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.medicinePerformance.map((m) => (
                    <tr key={m.code}>
                      <td className="py-2.5 px-4 font-mono text-slate-600">{m.code}</td>
                      <td className="py-2.5 px-4 font-medium text-slate-900">{m.medicine_name || m.generic_name}</td>
                      <td className="py-2.5 px-4 text-slate-600">{m.category}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">{m.net_units_sold}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">{cur()}{Number(m.gross_revenue).toFixed(2)}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600">{cur()}{Number(m.total_cogs).toFixed(2)}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-emerald-700">
                        {cur()}{Number(m.gross_profit).toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {activeTab === 'rx_fulfillment' && (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                    <th className="py-2.5 px-4">Rx #</th>
                    <th className="py-2.5 px-4">Patient</th>
                    <th className="py-2.5 px-4">Prescribing Doctor</th>
                    <th className="py-2.5 px-4 text-right">Prescribed</th>
                    <th className="py-2.5 px-4 text-right">Dispensed</th>
                    <th className="py-2.5 px-4">Status</th>
                    <th className="py-2.5 px-4">Created</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.prescriptions.map((r) => (
                    <tr key={r.id}>
                      <td className="py-2.5 px-4 font-mono font-semibold text-slate-900">{r.prescription_number || `RX-#${r.id}`}</td>
                      <td className="py-2.5 px-4">
                        {r.first_name} {r.last_name} <span className="font-mono text-slate-400">({r.mrn})</span>
                      </td>
                      <td className="py-2.5 px-4 text-slate-700">{r.doctor_name}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">{r.prescribed_units}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-emerald-700">
                        {r.dispensed_units}
                      </td>
                      <td className="py-2.5 px-4 capitalize">{r.status.replace(/_/g, ' ')}</td>
                      <td className="py-2.5 px-4 font-mono text-slate-500">{r.created_at.slice(0, 16)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {activeTab === 'walkin' && (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                    <th className="py-2.5 px-4">Sale #</th>
                    <th className="py-2.5 px-4">Customer</th>
                    <th className="py-2.5 px-4">Payment</th>
                    <th className="py-2.5 px-4">Dispense</th>
                    <th className="py-2.5 px-4">Receipt</th>
                    <th className="py-2.5 px-4 text-right">Total</th>
                    <th className="py-2.5 px-4">Timestamp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.walkInSales.map((w) => (
                    <tr key={w.sale_number}>
                      <td className="py-2.5 px-4 font-mono font-semibold">{w.sale_number}</td>
                      <td className="py-2.5 px-4">
                        {w.customer_name || 'Walk-In Customer'}
                        {w.customer_phone && <span className="font-mono text-slate-400 ml-2">{w.customer_phone}</span>}
                      </td>
                      <td className="py-2.5 px-4 capitalize">{w.payment_status.replace('_', ' ')}</td>
                      <td className="py-2.5 px-4 capitalize">{w.dispense_status.replace('_', ' ')}</td>
                      <td className="py-2.5 px-4 font-mono text-slate-600">{w.receipt_number || '—'}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold">{cur()}{Number(w.total_amount).toFixed(2)}</td>
                      <td className="py-2.5 px-4 font-mono text-slate-500">{w.created_at.slice(0, 16)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {activeTab === 'movements' && (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                    <th className="py-2.5 px-4">Timestamp</th>
                    <th className="py-2.5 px-4">Medicine</th>
                    <th className="py-2.5 px-4">Location</th>
                    <th className="py-2.5 px-4">Movement</th>
                    <th className="py-2.5 px-4">Batch / Exp</th>
                    <th className="py-2.5 px-4 text-right">Qty Delta</th>
                    <th className="py-2.5 px-4">Staff</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.stockMovements.map((m) => (
                    <tr key={m.id}>
                      <td className="py-2.5 px-4 font-mono text-slate-500">{m.created_at.slice(0, 16)}</td>
                      <td className="py-2.5 px-4 font-medium text-slate-900">
                        <span className="font-mono text-slate-500 mr-1.5">{m.item_code}</span>
                        {m.item_name}
                      </td>
                      <td className="py-2.5 px-4 font-mono">{m.location}</td>
                      <td className="py-2.5 px-4 capitalize">{m.movement_type.replace(/_/g, ' ')}</td>
                      <td className="py-2.5 px-4 font-mono text-slate-500">
                        {m.batch_number ? `${m.batch_number} (${m.expiry_date})` : '—'}
                      </td>
                      <td
                        className={`py-2.5 px-4 text-right font-mono tabular-nums font-semibold ${
                          m.quantity_change > 0 ? 'text-emerald-700' : m.quantity_change < 0 ? 'text-amber-700' : 'text-slate-500'
                        }`}
                      >
                        {m.quantity_change > 0 ? `+${m.quantity_change}` : m.quantity_change}
                      </td>
                      <td className="py-2.5 px-4 text-slate-600">{m.created_by_name || 'System'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {activeTab === 'low_stock' && (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                    <th className="py-2.5 px-4">Code</th>
                    <th className="py-2.5 px-4">Medicine</th>
                    <th className="py-2.5 px-4">Category</th>
                    <th className="py-2.5 px-4 text-right">Stock On Hand</th>
                    <th className="py-2.5 px-4 text-right">Reorder Threshold</th>
                    <th className="py-2.5 px-4 text-right">Unit Price</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.lowStock.map((l) => (
                    <tr key={l.code}>
                      <td className="py-2.5 px-4 font-mono">{l.code}</td>
                      <td className="py-2.5 px-4 font-medium text-slate-900">{l.medicine_name || l.generic_name}</td>
                      <td className="py-2.5 px-4">{l.category}</td>
                      <td className={`py-2.5 px-4 text-right font-mono tabular-nums font-bold ${l.stock_qty <= 0 ? 'text-red-700' : 'text-amber-700'}`}>
                        {l.stock_qty}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500">{l.reorder_level}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">{cur()}{Number(l.unit_price).toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {activeTab === 'expiring' && (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                    <th className="py-2.5 px-4">Code</th>
                    <th className="py-2.5 px-4">Medicine</th>
                    <th className="py-2.5 px-4">Batch #</th>
                    <th className="py-2.5 px-4">Location</th>
                    <th className="py-2.5 px-4">Expiry Date</th>
                    <th className="py-2.5 px-4 text-right">Qty On Hand</th>
                    <th className="py-2.5 px-4 text-right">Stock Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.expiringBatches.map((b) => (
                    <tr key={b.id}>
                      <td className="py-2.5 px-4 font-mono">{b.item_code}</td>
                      <td className="py-2.5 px-4 font-medium text-slate-900">{b.item_name}</td>
                      <td className="py-2.5 px-4 font-mono">{b.batch_number}</td>
                      <td className="py-2.5 px-4 font-mono">{b.location}</td>
                      <td className="py-2.5 px-4 font-mono font-semibold text-red-700">{b.expiry_date}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">{b.qty_on_hand}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">
                        {cur()}{(Number(b.qty_on_hand) * Number(b.unit_cost)).toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {activeTab === 'returns' && (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                    <th className="py-2.5 px-4">Return #</th>
                    <th className="py-2.5 px-4">Sale #</th>
                    <th className="py-2.5 px-4">Reason</th>
                    <th className="py-2.5 px-4">Requested By</th>
                    <th className="py-2.5 px-4">Approved By</th>
                    <th className="py-2.5 px-4">Status</th>
                    <th className="py-2.5 px-4 text-right">Refund</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.returns.map((rt) => (
                    <tr key={rt.id}>
                      <td className="py-2.5 px-4 font-mono font-semibold">{rt.return_number}</td>
                      <td className="py-2.5 px-4 font-mono">{rt.sale_number}</td>
                      <td className="py-2.5 px-4 text-slate-700">{rt.reason}</td>
                      <td className="py-2.5 px-4">{rt.requested_by_name}</td>
                      <td className="py-2.5 px-4">{rt.approved_by_name || '—'}</td>
                      <td className="py-2.5 px-4 capitalize font-medium">{rt.status.replace('_', ' ')}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold">
                        {cur()}{Number(rt.total_refund_amount).toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
