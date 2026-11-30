import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Banknote,
  Calendar,
  CheckCircle2,
  Package,
  Pill,
  RotateCcw,
  ShoppingBag,
  TrendingUp,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { apiFetch } from '../../lib/api';
import { useAuth } from '../../lib/authContext';
import { useRealtimeSync } from '../../lib/useRealtimeSync';
import type { PharmacyAnalyticsPayload } from '../../types';
import {
  DashboardHeader,
  DashboardSkeleton,
  fmtMoney,
  statusTextTone,
  type RoleDashboardProps,
} from './DashboardPrimitives';

const PRESET_OPTIONS = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'this_week', label: 'This Week' },
  { key: 'last_week', label: 'Last Week' },
  { key: 'this_month', label: 'This Month' },
  { key: 'last_month', label: 'Last Month' },
  { key: 'custom', label: 'Custom' },
] as const;

const CHART_COLORS = ['#0f766e', '#0369a1', '#b45309', '#64748b', '#059669'];

export const PharmacyDashboard: React.FC<RoleDashboardProps> = ({ onNavigate }) => {
  const { hasPermission } = useAuth();
  const [preset, setPreset] = useState<string>('this_month');
  const [fromDate, setFromDate] = useState<string>(() => {
    const d = new Date();
    d.setDate(1);
    return d.toISOString().slice(0, 10);
  });
  const [toDate, setToDate] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [data, setData] = useState<PharmacyAnalyticsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const loadData = useCallback(
    (isManual = false) => {
      if (isManual) setRefreshing(true);
      const qs = new URLSearchParams({ preset });
      if (preset === 'custom') {
        qs.set('from', fromDate);
        qs.set('to', toDate);
      }
      apiFetch<PharmacyAnalyticsPayload>(`/api/dashboard/pharmacy?${qs.toString()}`)
        .then((res) => {
          setData(res);
          if (res.range && preset !== 'custom') {
            setFromDate(res.range.from);
            setToDate(res.range.to);
          }
        })
        .catch(() => {})
        .finally(() => {
          setLoading(false);
          setRefreshing(false);
        });
    },
    [preset, fromDate, toDate]
  );

  useEffect(() => {
    if (preset !== 'custom') {
      loadData();
    }
  }, [preset, loadData]);

  useRealtimeSync(['pharmacy:updated', 'payment:confirmed', 'store:updated'], () => loadData());

  if (loading) return <DashboardSkeleton />;

  const m = data?.metrics;
  const c = data?.charts;

  return (
    <div className="space-y-6">
      <DashboardHeader
        title="Pharmacy & Dispensary Analytics"
        subtitle="Prescription fulfillment, walk-in OTC sales, FEFO inventory health, COGS, and revenue performance"
        scopeLabel={`${m?.readyToDispense ?? 0} Paid & Ready · ${data?.range.from ?? fromDate} to ${data?.range.to ?? toDate}`}
        refreshing={refreshing}
        onRefresh={() => loadData(true)}
        primaryAction={{
          label: 'Open Dispensary Queue',
          onClick: () => onNavigate('diagnostics', 'pharmacy'),
        }}
      />

      {/* Date Range & Quick Navigation Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
          {PRESET_OPTIONS.map((opt) => (
            <button
              key={opt.key}
              type="button"
              onClick={() => setPreset(opt.key)}
              className={`px-2.5 py-1 rounded font-medium whitespace-nowrap ${
                preset === opt.key ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Calendar className="w-3.5 h-3.5 text-slate-400" />
          <input
            type="date"
            value={fromDate}
            onChange={(e) => {
              setPreset('custom');
              setFromDate(e.target.value);
            }}
            className="px-2.5 py-1 border border-slate-300 rounded font-mono"
          />
          <span className="text-slate-400">to</span>
          <input
            type="date"
            value={toDate}
            onChange={(e) => {
              setPreset('custom');
              setToDate(e.target.value);
            }}
            className="px-2.5 py-1 border border-slate-300 rounded font-mono"
          />
          <button
            type="button"
            onClick={() => loadData(true)}
            className="px-3 py-1 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded"
          >
            Apply
          </button>
          {hasPermission('pharmacy.sale.walkin') && (
            <button
              type="button"
              onClick={() => onNavigate('diagnostics', 'pharmacy_walkin')}
              className="px-3 py-1 font-medium text-teal-800 border border-teal-300 hover:bg-teal-50 rounded"
            >
              New Walk-In Sale
            </button>
          )}
        </div>
      </div>

      {/* Primary KPI Grid (16 Metrics across 2 Clean Hairline Grids) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-lg divide-y sm:divide-y-0 sm:divide-x divide-slate-200">
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500 flex items-center justify-between">
            <span>Revenue Today / Week</span>
            <Banknote className="w-4 h-4 text-teal-700" />
          </div>
          <div className="font-display text-xl font-bold text-slate-900 mt-1 font-mono tabular-nums">
            {fmtMoney(m?.revenueToday)}
          </div>
          <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
            {m?.salesTodayCount ?? 0} sales today · Week: {fmtMoney(m?.revenueWeek)} ({m?.salesWeekCount ?? 0})
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs font-medium text-slate-500 flex items-center justify-between">
            <span>Month / Range Net Revenue</span>
            <TrendingUp className="w-4 h-4 text-emerald-700" />
          </div>
          <div className="font-display text-xl font-bold text-emerald-700 mt-1 font-mono tabular-nums">
            {fmtMoney(m?.rangeNetRevenue)}
          </div>
          <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
            Month: {fmtMoney(m?.revenueMonth)} · Gross Profit: {fmtMoney(m?.rangeGrossProfit)}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs font-medium text-slate-500 flex items-center justify-between">
            <span>Prescription vs Walk-In</span>
            <ShoppingBag className="w-4 h-4 text-sky-700" />
          </div>
          <div className="font-display text-xl font-bold text-slate-900 mt-1 font-mono tabular-nums">
            {m?.rxSalesCount ?? 0} Rx · {m?.walkInSalesCount ?? 0} OTC
          </div>
          <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
            Rx {fmtMoney(m?.rxSalesRevenue)} · OTC {fmtMoney(m?.walkInSalesRevenue)}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs font-medium text-slate-500 flex items-center justify-between">
            <span>Inventory Valuation &amp; COGS</span>
            <Package className="w-4 h-4 text-slate-700" />
          </div>
          <div className="font-display text-xl font-bold text-slate-900 mt-1 font-mono tabular-nums">
            {fmtMoney(m?.inventoryValuation)}
          </div>
          <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
            {m?.inventoryUnits ?? 0} active units · Range COGS: {fmtMoney(m?.rangeCogs)}
          </div>
        </div>
      </div>

      {/* Operational KPI Grid */}
      <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-4">
          <div className="text-xs text-slate-500 flex items-center justify-between">
            <span>Prescription Queue Status</span>
            <Pill className="w-3.5 h-3.5 text-teal-700" />
          </div>
          <div className="text-lg font-display font-bold text-slate-900 mt-1 tabular-nums">
            {m?.readyToDispense ?? 0} Ready · {m?.pendingPayment ?? 0} Unpaid
          </div>
          <div className="text-xs text-slate-500 mt-0.5 tabular-nums">
            {m?.partiallyDispensedCount ?? 0} partial · {m?.completedPrescriptions ?? 0} completed
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-slate-500 flex items-center justify-between">
            <span>Units Dispensed Today</span>
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />
          </div>
          <div className="text-lg font-display font-bold text-slate-900 mt-1 font-mono tabular-nums">
            {m?.unitsDispensedToday ?? 0} units
          </div>
          <div className="text-xs text-slate-500 mt-0.5 tabular-nums">
            {m?.pendingPrescriptions ?? 0} total open prescriptions
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-slate-500 flex items-center justify-between">
            <span>Stock &amp; Expiry Risk</span>
            <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
          </div>
          <div className="text-lg font-display font-bold text-amber-700 mt-1 tabular-nums">
            {m?.lowStockCount ?? 0} Low · {m?.outOfStockCount ?? 0} Zero
          </div>
          <div className="text-xs text-slate-500 mt-0.5 tabular-nums">
            {m?.expiringBatchesCount ?? 0} expiring soon · {m?.expiredBatchesCount ?? 0} expired
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-slate-500 flex items-center justify-between">
            <span>Returns, Refunds &amp; POs</span>
            <RotateCcw className="w-3.5 h-3.5 text-red-600" />
          </div>
          <div className="text-lg font-display font-bold text-slate-900 mt-1 font-mono tabular-nums">
            {fmtMoney(m?.refundedAmount)} ({m?.refundedSalesCount ?? 0})
          </div>
          <div className="text-xs text-slate-500 mt-0.5 tabular-nums">
            {m?.pendingReturnsCount ?? 0} pending returns · {m?.pendingPoCount ?? 0} open POs
          </div>
        </div>
      </div>

      {/* Actionable Pharmacy Alerts */}
      {data?.alerts && data.alerts.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-900">Actionable Pharmacy &amp; Inventory Alerts</span>
            <span className="font-mono text-slate-500">{data.alerts.length} active alert(s)</span>
          </div>
          <div className="divide-y divide-slate-100">
            {data.alerts.map((al) => (
              <div key={al.id} className="px-5 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex items-start gap-2.5 min-w-0">
                  <AlertTriangle
                    className={`w-4 h-4 shrink-0 mt-0.5 ${
                      al.severity === 'critical'
                        ? 'text-red-600'
                        : al.severity === 'warning'
                          ? 'text-amber-600'
                          : 'text-sky-600'
                    }`}
                  />
                  <div>
                    <div className="font-semibold text-slate-900">{al.title}</div>
                    <div className="text-slate-500 mt-0.5">{al.detail}</div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('diagnostics', al.actionTab)}
                  className="inline-flex items-center gap-1 px-3 py-1 font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded whitespace-nowrap"
                >
                  <span>Resolve</span>
                  <ArrowRight className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Charts Row 1: 14-Day Rx vs Walk-In Trend & Monthly Revenue/Profit */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900">14-Day Pharmacy Sales Trend</h2>
              <p className="text-xs text-slate-500">Prescription revenue vs Walk-In OTC counter revenue</p>
            </div>
          </div>
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={c?.dailySalesTrend || []}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="day" tick={{ fontSize: 10 }} tickFormatter={(v) => String(v).slice(5)} />
                <YAxis tick={{ fontSize: 10 }} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Area
                  type="monotone"
                  dataKey="rxRevenue"
                  name="Prescription ($)"
                  stackId="1"
                  stroke="#0f766e"
                  fill="#0f766e"
                  fillOpacity={0.25}
                />
                <Area
                  type="monotone"
                  dataKey="walkInRevenue"
                  name="Walk-In OTC ($)"
                  stackId="1"
                  stroke="#0369a1"
                  fill="#0369a1"
                  fillOpacity={0.25}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900">Top Selling Medicines (Range)</h2>
              <p className="text-xs text-slate-500">Revenue and gross profit by dispensed drug</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('diagnostics', 'pharmacy_reports')}
              className="text-xs font-medium text-teal-700 hover:text-teal-800 inline-flex items-center gap-1"
            >
              <span>Full Reports</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="h-64">
            {!c?.topSellingMedicines?.length ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">
                No paid pharmacy sales recorded in this date range yet.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={c.topSellingMedicines.slice(0, 6)} layout="vertical" margin={{ left: 16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis type="number" tick={{ fontSize: 10 }} />
                  <YAxis type="category" dataKey="generic_name" width={110} tick={{ fontSize: 10 }} />
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Bar dataKey="revenue" name="Revenue ($)" fill="#0f766e" radius={[0, 3, 3, 0]} />
                  <Bar dataKey="profit" name="Profit ($)" fill="#059669" radius={[0, 3, 3, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      </div>

      {/* Charts Row 2: Weekly Comparison, Rx vs OTC Split, Payment Methods */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <h2 className="font-display text-sm font-semibold text-slate-900">Weekly Sales Comparison</h2>
          <p className="text-xs text-slate-500 mb-3">Current 7 days vs previous 7 days</p>
          <div className="h-52">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={c?.weeklyComparison || []}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="label" tick={{ fontSize: 10 }} />
                <YAxis tick={{ fontSize: 10 }} />
                <Tooltip />
                <Bar dataKey="revenue" name="Revenue ($)" fill="#0369a1" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <h2 className="font-display text-sm font-semibold text-slate-900">Revenue Mix (Rx vs Walk-In)</h2>
          <p className="text-xs text-slate-500 mb-3">Channel split across selected date range</p>
          <div className="h-52">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={c?.rxVsWalkIn || []}
                  dataKey="revenue"
                  nameKey="type"
                  cx="50%"
                  cy="50%"
                  innerRadius={42}
                  outerRadius={70}
                  paddingAngle={2}
                >
                  {(c?.rxVsWalkIn || []).map((_, idx) => (
                    <Cell key={idx} fill={CHART_COLORS[idx % CHART_COLORS.length]} />
                  ))}
                </Pie>
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 11 }} />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <h2 className="font-display text-sm font-semibold text-slate-900">Payment Methods &amp; Categories</h2>
          <p className="text-xs text-slate-500 mb-3">Settled pharmacy collections by tender type</p>
          <div className="divide-y divide-slate-100 text-xs">
            {!c?.paymentMethods?.length ? (
              <div className="py-12 text-center text-slate-400">No settled pharmacy payments in selected range.</div>
            ) : (
              c.paymentMethods.map((pm) => (
                <div key={pm.method} className="py-2.5 flex items-center justify-between">
                  <div>
                    <div className="font-medium text-slate-900 capitalize">{pm.method.replace('_', ' ')}</div>
                    <div className="text-slate-500 font-mono">{pm.txCount} transaction(s)</div>
                  </div>
                  <div className="font-mono font-semibold text-slate-900 tabular-nums">{fmtMoney(pm.amount)}</div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Dispense Queue & Stock/Expiry Watchlists */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900">Prescription Dispensing Queue</h2>
              <p className="text-xs text-slate-500">Cleared prescriptions and pending cashier bills</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('diagnostics', 'pharmacy')}
              className="text-xs font-medium text-teal-700 hover:text-teal-800 inline-flex items-center gap-1 whitespace-nowrap"
            >
              <span>Dispense</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="divide-y divide-slate-100">
            {!data?.dispenseQueue?.length ? (
              <div className="p-6 text-center text-xs text-slate-500">
                No prescriptions pending in the dispensing queue.
              </div>
            ) : (
              data.dispenseQueue.map((rx) => (
                <div key={rx.id} className="px-5 py-3 flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <div className="font-medium text-slate-900 truncate">
                      {rx.prescription_number || `Rx #${rx.id}`} · {rx.first_name} {rx.last_name}{' '}
                      <span className="font-mono text-slate-400">· {rx.mrn}</span>
                    </div>
                    <div className="text-slate-500 truncate mt-0.5">
                      {rx.item_count} item(s) · {rx.doctor_name || 'OPD Physician'}
                      {rx.invoice_number ? ` · ${rx.invoice_number}` : ''}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className={statusTextTone(rx.status)}>{rx.status.replace(/_/g, ' ')}</div>
                    <div className="font-mono text-[11px] text-slate-400 mt-0.5">
                      {rx.invoice_status || 'cleared'}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900">Stock Reorder &amp; FEFO Expiry Watch</h2>
              <p className="text-xs text-slate-500">Low dispensary balances and batches expiring soon</p>
            </div>
            <div className="flex items-center gap-3">
              {hasPermission('pharmacy.po.manage') && (
                <button
                  type="button"
                  onClick={() => onNavigate('diagnostics', 'pharmacy_procurement')}
                  className="text-xs font-medium text-teal-700 hover:text-teal-800 inline-flex items-center gap-1 whitespace-nowrap"
                >
                  <span>Order Stock</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
              {hasPermission('store.item.read') && (
                <button
                  type="button"
                  onClick={() => onNavigate('store')}
                  className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 whitespace-nowrap"
                >
                  <span>Store &amp; FEFO</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
          <div className="divide-y divide-slate-100">
            {!data?.lowStockMedicines?.length && !data?.expiringBatches?.length ? (
              <div className="p-6 text-center text-xs text-slate-500">
                All dispensary stock levels and batch expiries are healthy.
              </div>
            ) : (
              <>
                {data.lowStockMedicines.slice(0, 5).map((med) => (
                  <div key={`med-${med.id}`} className="px-5 py-3 flex items-center justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <div className="font-medium text-slate-900 truncate">
                        {med.medicine_name || `${med.generic_name} ${med.strength}`} ({med.form})
                      </div>
                      <div className="font-mono text-slate-500 mt-0.5">{med.code}</div>
                    </div>
                    <div className="text-right shrink-0 font-mono tabular-nums">
                      <span className={med.stock_qty <= 0 ? 'text-red-700 font-semibold' : 'text-amber-700 font-semibold'}>
                        {med.stock_qty}
                      </span>
                      <span className="text-slate-400"> / min {med.reorder_level}</span>
                    </div>
                  </div>
                ))}
                {data.expiringBatches.slice(0, 4).map((b) => (
                  <div key={`bat-${b.id}`} className="px-5 py-3 flex items-center justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <div className="font-medium text-slate-900 truncate">
                        {b.item_name} <span className="font-mono text-slate-400">· {b.batch_number}</span>
                      </div>
                      <div className="text-slate-500 truncate mt-0.5">
                        {b.location} · {b.qty_on_hand} {b.unit}
                      </div>
                    </div>
                    <span className="font-mono text-red-700 font-semibold shrink-0">Exp {b.expiry_date}</span>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
