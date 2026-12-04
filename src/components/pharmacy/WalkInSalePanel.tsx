import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Ban, CheckCircle2, Lock, Plus, Printer, Search, ShoppingBag, Trash2 } from 'lucide-react';
import { apiFetch } from '../../lib/api';
import { useRealtimeSync } from '../../lib/useRealtimeSync';
import type {
  MedicineCatalogItem,
  Patient,
  PharmacySale,
  PharmacySettingsConfig,
  UserContext,
} from '../../types';
import type { PrintDocRequest } from '../PrintDocumentModal';

import { cur } from '../../lib/currency';
interface WalkInSalePanelProps {
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
  onPrintRequest: (req: PrintDocRequest) => void;
}

interface CartLine {
  medicine: MedicineCatalogItem;
  quantity: number;
}

export const WalkInSalePanel: React.FC<WalkInSalePanelProps> = ({ user, onNotify, onPrintRequest }) => {
  const [medicines, setMedicines] = useState<MedicineCatalogItem[]>([]);
  const [walkInSales, setWalkInSales] = useState<PharmacySale[]>([]);
  const [patients, setPatients] = useState<Patient[]>([]);
  const [taxRatePct, setTaxRatePct] = useState(0);
  const [maxDiscountPct, setMaxDiscountPct] = useState(15);
  const [loading, setLoading] = useState(true);

  const [medSearch, setMedSearch] = useState('');
  const [cart, setCart] = useState<CartLine[]>([]);
  const [linkedPatientId, setLinkedPatientId] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerGender, setCustomerGender] = useState('');
  const [customerAge, setCustomerAge] = useState('');
  const [customerType, setCustomerType] = useState('walk_in');
  const [discountAmount, setDiscountAmount] = useState('0');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const canWalkIn = user.permissions.includes('pharmacy.sale.walkin') || user.permissions.includes('pharmacy.dispense');
  const canDispense = user.permissions.includes('pharmacy.dispense');

  const loadData = useCallback(async () => {
    try {
      const [medRes, salesRes, cfgRes, patRes] = await Promise.all([
        apiFetch<{ medicines: MedicineCatalogItem[] }>('/api/pharmacy/medicines?active=1'),
        apiFetch<{ sales: PharmacySale[] }>('/api/pharmacy/sales?sale_type=walk_in'),
        apiFetch<{ settings: PharmacySettingsConfig }>('/api/pharmacy/settings').catch(() => null),
        apiFetch<{ patients: Patient[] }>('/api/patients').catch(() => ({ patients: [] })),
      ]);
      setMedicines(medRes.medicines);
      setWalkInSales(salesRes.sales);
      if (cfgRes?.settings) {
        setTaxRatePct(Number(cfgRes.settings.taxRatePercent || 0));
        setMaxDiscountPct(Number(cfgRes.settings.maxDiscountPercent || 15));
      }
      setPatients(patRes.patients || []);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useRealtimeSync(['pharmacy:updated', 'payment:confirmed'], () => {
    loadData();
  });

  const filteredMedicines = useMemo(() => {
    const q = medSearch.trim().toLowerCase();
    return medicines.filter((m) => {
      if (!q) return true;
      return (
        m.code.toLowerCase().includes(q) ||
        (m.medicine_name || '').toLowerCase().includes(q) ||
        m.generic_name.toLowerCase().includes(q) ||
        (m.brand_name || '').toLowerCase().includes(q) ||
        (m.barcode || '').toLowerCase().includes(q)
      );
    });
  }, [medicines, medSearch]);

  function addToCart(med: MedicineCatalogItem) {
    const isRxOnly =
      Number(med.prescription_required || 0) === 1 ||
      med.classification === 'prescription_only' ||
      med.classification === 'controlled';
    if (isRxOnly) {
      onNotify(
        `Regulatory Block: ${med.medicine_name || med.generic_name} requires a doctor prescription and cannot be sold walk-in OTC.`,
        'error'
      );
      return;
    }
    const avail = Number(med.dispensary_stock ?? med.stock_qty ?? 0);
    if (avail <= 0) {
      onNotify(`${med.generic_name} is out of stock on dispensary shelves.`, 'error');
      return;
    }
    setCart((prev) => {
      const existing = prev.find((c) => c.medicine.id === med.id);
      if (existing) {
        if (existing.quantity + 1 > avail) {
          onNotify(`Only ${avail} units available for ${med.generic_name}.`, 'error');
          return prev;
        }
        return prev.map((c) => (c.medicine.id === med.id ? { ...c, quantity: c.quantity + 1 } : c));
      }
      return [...prev, { medicine: med, quantity: 1 }];
    });
  }

  function updateCartQty(medId: number, qty: number) {
    setCart((prev) =>
      prev
        .map((c) => {
          if (c.medicine.id !== medId) return c;
          const maxAvail = Number(c.medicine.dispensary_stock ?? c.medicine.stock_qty ?? 0);
          return { ...c, quantity: Math.max(1, Math.min(maxAvail, Math.floor(qty || 1))) };
        })
    );
  }

  function removeFromCart(medId: number) {
    setCart((prev) => prev.filter((c) => c.medicine.id !== medId));
  }

  const subtotal = useMemo(
    () => cart.reduce((s, l) => s + l.quantity * Number(l.medicine.unit_price || 0), 0),
    [cart]
  );
  const discNum = Math.max(0, Number(discountAmount || 0));
  const taxableBase = Math.max(0, subtotal - discNum);
  const taxAmt = (taxableBase * taxRatePct) / 100;
  const grandTotal = taxableBase + taxAmt;

  async function handleSubmitWalkIn(e: React.FormEvent) {
    e.preventDefault();
    if (cart.length === 0) {
      onNotify('Add at least one OTC medicine to create a walk-in sale.', 'error');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch<{
        saleNumber: string;
        invoiceNumber: string;
        totalAmount: number;
        customerName: string;
      }>('/api/pharmacy/walkin-sales', {
        method: 'POST',
        body: JSON.stringify({
          patient_id: linkedPatientId ? Number(linkedPatientId) : undefined,
          customer_name: customerName.trim() || undefined,
          customer_phone: customerPhone.trim() || undefined,
          customer_gender: customerGender || undefined,
          customer_age: customerAge ? Number(customerAge) : undefined,
          customer_type: customerType,
          items: cart.map((c) => ({ medicine_id: c.medicine.id, quantity: c.quantity })),
          discount_amount: discNum,
          notes: notes.trim() || undefined,
        }),
      });
      onNotify(
        `Walk-in bill ${res.saleNumber} (${res.invoiceNumber}) sent to Cashier for ${res.customerName} · ${cur()}${Number(res.totalAmount).toFixed(2)}`,
        'success'
      );
      setCart([]);
      setCustomerName('');
      setCustomerPhone('');
      setCustomerGender('');
      setCustomerAge('');
      setLinkedPatientId('');
      setDiscountAmount('0');
      setNotes('');
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDispenseWalkIn(saleId: number) {
    try {
      const res = await apiFetch<{ dispenseNumber: string }>(`/api/pharmacy/sales/${saleId}/dispense`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      onNotify(`Walk-in sale dispensed (${res.dispenseNumber}) & FEFO stock updated.`, 'success');
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleCancelWalkIn(saleId: number, saleNumber: string) {
    try {
      await apiFetch(`/api/pharmacy/sales/${saleId}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Walk-in bill cancelled before cashier payment' }),
      });
      onNotify(`Unpaid walk-in bill ${saleNumber} cancelled (no stock deducted).`, 'success');
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  if (loading) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-sm text-slate-500">
        Loading OTC catalog &amp; walk-in counter queue...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left: Medicine Picker */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900">Dispensary OTC Medicine Selection</h3>
              <p className="text-xs text-slate-500">
                Prescription-only and controlled drugs are strictly restricted from walk-in checkout.
              </p>
            </div>
            <div className="relative min-w-[220px] flex-1 max-w-xs">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                value={medSearch}
                onChange={(e) => setMedSearch(e.target.value)}
                placeholder="Name, generic, brand, barcode..."
                className="w-full pl-9 pr-3 py-1.5 text-xs border border-slate-300 rounded-md"
              />
            </div>
          </div>

          <div className="overflow-x-auto max-h-[500px] overflow-y-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                  <th className="py-2.5 px-4">Medicine</th>
                  <th className="py-2.5 px-4">Regulation</th>
                  <th className="py-2.5 px-4 text-right">Dispensary Stock</th>
                  <th className="py-2.5 px-4 text-right">Unit Price</th>
                  <th className="py-2.5 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredMedicines.map((m) => {
                  const isRxOnly =
                    Number(m.prescription_required || 0) === 1 ||
                    m.classification === 'prescription_only' ||
                    m.classification === 'controlled';
                  const avail = Number(m.dispensary_stock ?? m.stock_qty ?? 0);
                  return (
                    <tr key={m.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-4">
                        <div className="font-medium text-slate-900">{m.medicine_name || `${m.generic_name} ${m.strength}`}</div>
                        <div className="font-mono text-[11px] text-slate-500">
                          {m.code} · {m.category} · {m.form}
                        </div>
                      </td>
                      <td className="py-2.5 px-4">
                        {isRxOnly ? (
                          <span className="text-red-700 font-semibold inline-flex items-center gap-1">
                            <Lock className="w-3 h-3" />
                            <span>{m.classification === 'controlled' ? 'Controlled (Rx)' : 'Rx Required'}</span>
                          </span>
                        ) : (
                          <span className="text-emerald-700 font-medium">OTC Allowed</span>
                        )}
                      </td>
                      <td className={`py-2.5 px-4 text-right font-mono tabular-nums ${avail <= 0 ? 'text-red-700 font-semibold' : 'text-slate-900'}`}>
                        {avail}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-slate-900">
                        {cur()}{Number(m.unit_price || 0).toFixed(2)}
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        <button
                          type="button"
                          disabled={!canWalkIn || isRxOnly || avail <= 0}
                          onClick={() => addToCart(m)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded disabled:bg-slate-200 disabled:text-slate-500"
                        >
                          <Plus className="w-3 h-3" />
                          <span>Add</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* Right: Walk-In Checkout Builder */}
        <form onSubmit={handleSubmitWalkIn} className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-5 space-y-4 text-xs">
          <div className="flex items-center justify-between border-b border-slate-200 pb-3">
            <div className="flex items-center gap-2">
              <ShoppingBag className="w-4 h-4 text-teal-700" />
              <h3 className="font-display text-sm font-semibold text-slate-900">Walk-In Sale &amp; Cashier Request</h3>
            </div>
            <span className="font-mono text-slate-500 tabular-nums">{cart.length} line(s)</span>
          </div>

          <div className="space-y-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Link Existing Patient (Optional)</label>
              <select
                value={linkedPatientId}
                onChange={(e) => setLinkedPatientId(e.target.value)}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
              >
                <option value="">Unregistered Walk-In Customer</option>
                {patients.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.mrn} — {p.first_name} {p.last_name} ({p.phone})
                  </option>
                ))}
              </select>
            </div>

            {!linkedPatientId && (
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-slate-600 mb-1">Customer Name (Optional)</label>
                  <input
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="Walk-In Customer"
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Phone (Optional)</label>
                  <input
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(e.target.value)}
                    placeholder="+1-555-..."
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Gender</label>
                  <select
                    value={customerGender}
                    onChange={(e) => setCustomerGender(e.target.value)}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                  >
                    <option value="">Not specified</option>
                    <option value="Female">Female</option>
                    <option value="Male">Male</option>
                    <option value="Other">Other</option>
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-slate-600 mb-1">Age</label>
                    <input
                      type="number"
                      min={0}
                      max={120}
                      value={customerAge}
                      onChange={(e) => setCustomerAge(e.target.value)}
                      className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1">Type</label>
                    <select
                      value={customerType}
                      onChange={(e) => setCustomerType(e.target.value)}
                      className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                    >
                      <option value="walk_in">Walk-In</option>
                      <option value="staff">Staff</option>
                      <option value="corporate">Corporate</option>
                    </select>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="border-t border-slate-200 pt-3 space-y-2">
            <div className="font-semibold text-slate-800">Cart Items</div>
            {cart.length === 0 ? (
              <div className="py-5 text-center text-slate-400 border border-dashed border-slate-200 rounded">
                Select OTC medicines from the catalog to build a counter bill.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 border border-slate-200 rounded">
                {cart.map((c) => (
                  <div key={c.medicine.id} className="p-2.5 flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-slate-900 truncate">
                        {c.medicine.medicine_name || c.medicine.generic_name}
                      </div>
                      <div className="font-mono text-[11px] text-slate-500">
                        {cur()}{Number(c.medicine.unit_price).toFixed(2)} / unit
                      </div>
                    </div>
                    <input
                      type="number"
                      min={1}
                      max={Number(c.medicine.dispensary_stock ?? c.medicine.stock_qty ?? 1)}
                      value={c.quantity}
                      onChange={(e) => updateCartQty(c.medicine.id, Number(e.target.value))}
                      className="w-16 px-2 py-1 text-right font-mono border border-slate-300 rounded"
                    />
                    <div className="w-16 text-right font-mono tabular-nums font-semibold text-slate-900">
                      {cur()}{(c.quantity * Number(c.medicine.unit_price)).toFixed(2)}
                    </div>
                    <button
                      type="button"
                      onClick={() => removeFromCart(c.medicine.id)}
                      className="text-slate-400 hover:text-red-600 p-1"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3 pt-1">
            <div>
              <label className="block text-slate-600 mb-1">Discount ($) · max {maxDiscountPct}%</label>
              <input
                type="number"
                step="0.01"
                min={0}
                value={discountAmount}
                onChange={(e) => setDiscountAmount(e.target.value)}
                className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded"
              />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Counter Notes</label>
              <input
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional note"
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
              />
            </div>
          </div>

          <div className="p-3 bg-slate-50 border border-slate-200 rounded space-y-1 font-mono tabular-nums">
            <div className="flex justify-between text-slate-600">
              <span>Subtotal</span>
              <span>{cur()}{subtotal.toFixed(2)}</span>
            </div>
            {discNum > 0 && (
              <div className="flex justify-between text-amber-700">
                <span>Discount</span>
                <span>-{cur()}{discNum.toFixed(2)}</span>
              </div>
            )}
            {taxRatePct > 0 && (
              <div className="flex justify-between text-slate-600">
                <span>Tax ({taxRatePct}%)</span>
                <span>{cur()}{taxAmt.toFixed(2)}</span>
              </div>
            )}
            <div className="flex justify-between text-sm font-bold text-slate-900 pt-1 border-t border-slate-200">
              <span>Payable at Cashier</span>
              <span>{cur()}{grandTotal.toFixed(2)}</span>
            </div>
          </div>

          <button
            type="submit"
            disabled={!canWalkIn || submitting || cart.length === 0}
            className="w-full py-2.5 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded-md disabled:opacity-50"
          >
            {submitting ? 'Generating Cashier Bill...' : 'Send Walk-In Bill to Cashier (No Stock Deduction Yet)'}
          </button>
        </form>
      </div>

      {/* Live Walk-In Counter Queue */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h3 className="font-display text-sm font-semibold text-slate-900">Walk-In Counter Queue</h3>
            <p className="text-xs text-slate-500">
              Wait for Cashier settlement, then confirm counter dispensing to deduct FEFO stock and print receipt.
            </p>
          </div>
          <span className="font-mono text-xs text-slate-500 tabular-nums">{walkInSales.length} sale(s)</span>
        </div>

        {walkInSales.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">No walk-in sales recorded yet.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                  <th className="py-2.5 px-4">Sale &amp; Invoice</th>
                  <th className="py-2.5 px-4">Customer</th>
                  <th className="py-2.5 px-4">Medicines</th>
                  <th className="py-2.5 px-4 text-right">Total</th>
                  <th className="py-2.5 px-4">Cashier / Dispense</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {walkInSales.map((s) => (
                  <tr key={s.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4 font-mono">
                      <div className="font-semibold text-slate-900">{s.sale_number}</div>
                      <div className="text-slate-500">{s.invoice_number}</div>
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-medium text-slate-900">{s.customer_display || s.customer_name || 'Walk-In Customer'}</div>
                      <div className="font-mono text-slate-500">{s.mrn || s.customer_phone || s.customer_type || 'Walk-In'}</div>
                    </td>
                    <td className="py-3 px-4 text-slate-600 max-w-xs">
                      {(s.items || []).map((it) => `${it.generic_name} × ${it.quantity}`).join(' · ')}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                      {cur()}{Number(s.total_amount).toFixed(2)}
                    </td>
                    <td className="py-3 px-4">
                      <div
                        className={
                          s.payment_status === 'paid'
                            ? 'text-emerald-700 font-semibold'
                            : s.payment_status === 'cancelled'
                              ? 'text-red-700'
                              : 'text-amber-700 font-semibold'
                        }
                      >
                        {s.payment_status.replace(/_/g, ' ')}
                        {s.receipt_number ? ` · ${s.receipt_number}` : ''}
                      </div>
                      <div className="text-slate-500 capitalize">Dispense: {s.dispense_status.replace(/_/g, ' ')}</div>
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap space-x-1.5">
                      {s.payment_status === 'pending_payment' && canDispense && (
                        <button
                          type="button"
                          onClick={() => handleCancelWalkIn(s.id, s.sale_number)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-700 border border-red-200 hover:bg-red-50 rounded"
                        >
                          <Ban className="w-3 h-3" />
                          <span>Cancel</span>
                        </button>
                      )}
                      {s.payment_status === 'paid' && s.dispense_status !== 'dispensed' && canDispense && (
                        <button
                          type="button"
                          onClick={() => handleDispenseWalkIn(s.id)}
                          className="inline-flex items-center gap-1 px-3 py-1 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded"
                        >
                          <CheckCircle2 className="w-3 h-3" />
                          <span>Dispense Now</span>
                        </button>
                      )}
                      {s.payment_status === 'paid' && (
                        <button
                          type="button"
                          onClick={() => onPrintRequest({ type: 'pharmacy_receipt', saleId: s.id })}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded"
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
    </div>
  );
};
