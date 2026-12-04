import React, { useCallback, useEffect, useState } from 'react';
import { Building2, CheckCircle2, PackageCheck, Plus, Printer, Truck, X } from 'lucide-react';
import { apiFetch } from '../../lib/api';
import { useRealtimeSync } from '../../lib/useRealtimeSync';
import type {
  MedicineCatalogItem,
  PharmacyPurchaseOrder,
  SupplierItem,
  UserContext,
} from '../../types';

import { cur } from '../../lib/currency';
interface PharmacyProcurementPanelProps {
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

interface PoDraftLine {
  medicine_id: number;
  ordered_qty: string;
  unit_cost: string;
}

interface ReceiveDraftLine {
  item_id: number;
  code: string;
  name: string;
  remaining: number;
  received_qty: string;
  batch_number: string;
  expiry_date: string;
  unit_cost: string;
}

export const PharmacyProcurementPanel: React.FC<PharmacyProcurementPanelProps> = ({ user, onNotify }) => {
  const [subView, setSubView] = useState<'pos' | 'suppliers'>('pos');
  const [suppliers, setSuppliers] = useState<SupplierItem[]>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<PharmacyPurchaseOrder[]>([]);
  const [medicines, setMedicines] = useState<MedicineCatalogItem[]>([]);
  const [loading, setLoading] = useState(true);

  const canManagePo = user.permissions.includes('pharmacy.po.manage');
  const canReceive = canManagePo || user.permissions.includes('store.grn.create');

  // New Supplier Modal
  const [showSupplierModal, setShowSupplierModal] = useState(false);
  const [supForm, setSupForm] = useState({
    code: '',
    name: '',
    contact_person: '',
    phone: '',
    email: '',
    address: '',
    payment_terms: 'Net 30',
    license_number: '',
  });

  // New PO Modal
  const [showPoModal, setShowPoModal] = useState(false);
  const [poSupplierId, setPoSupplierId] = useState('');
  const [poOrderDate, setPoOrderDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [poExpectedDate, setPoExpectedDate] = useState('');
  const [poNotes, setPoNotes] = useState('');
  const [poLines, setPoLines] = useState<PoDraftLine[]>([]);

  // Receive Stock Modal
  const [receivePo, setReceivePo] = useState<PharmacyPurchaseOrder | null>(null);
  const [receiveLocation, setReceiveLocation] = useState<'dispensary' | 'main_store'>('dispensary');
  const [receiveInvoiceRef, setReceiveInvoiceRef] = useState('');
  const [receiveLines, setReceiveLines] = useState<ReceiveDraftLine[]>([]);

  // Print PO preview
  const [printPo, setPrintPo] = useState<PharmacyPurchaseOrder | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadData = useCallback(async () => {
    try {
      const [supRes, poRes, medRes] = await Promise.all([
        apiFetch<{ suppliers: SupplierItem[] }>('/api/pharmacy/suppliers'),
        apiFetch<{ purchaseOrders: PharmacyPurchaseOrder[] }>('/api/pharmacy/purchase-orders'),
        apiFetch<{ medicines: MedicineCatalogItem[] }>('/api/pharmacy/medicines?active=1'),
      ]);
      setSuppliers(supRes.suppliers || []);
      setPurchaseOrders(poRes.purchaseOrders || []);
      setMedicines(medRes.medicines || []);
      if (supRes.suppliers?.[0] && !poSupplierId) {
        setPoSupplierId(String(supRes.suppliers[0].id));
      }
      if (medRes.medicines?.[0] && poLines.length === 0) {
        setPoLines([
          {
            medicine_id: medRes.medicines[0].id,
            ordered_qty: '50',
            unit_cost: String(Number(medRes.medicines[0].purchase_price || 0).toFixed(2)),
          },
        ]);
      }
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  }, [onNotify, poSupplierId, poLines.length]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useRealtimeSync(['pharmacy:updated', 'store:updated'], () => {
    loadData();
  });

  async function handleCreateSupplier(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      await apiFetch('/api/pharmacy/suppliers', {
        method: 'POST',
        body: JSON.stringify(supForm),
      });
      onNotify(`Supplier ${supForm.name} added to pharmacy vendor directory.`, 'success');
      setShowSupplierModal(false);
      setSupForm({
        code: '',
        name: '',
        contact_person: '',
        phone: '',
        email: '',
        address: '',
        payment_terms: 'Net 30',
        license_number: '',
      });
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  function addPoLine() {
    const firstMed = medicines[0];
    if (!firstMed) return;
    setPoLines((prev) => [
      ...prev,
      {
        medicine_id: firstMed.id,
        ordered_qty: '25',
        unit_cost: String(Number(firstMed.purchase_price || 0).toFixed(2)),
      },
    ]);
  }

  async function handleCreatePo(e: React.FormEvent) {
    e.preventDefault();
    const validLines = poLines
      .map((l) => ({
        medicine_id: Number(l.medicine_id),
        ordered_qty: Math.floor(Number(l.ordered_qty) || 0),
        unit_cost: Number(l.unit_cost) || 0,
      }))
      .filter((l) => l.medicine_id > 0 && l.ordered_qty > 0);

    if (validLines.length === 0) {
      onNotify('Add at least one medicine line with quantity > 0.', 'error');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiFetch<{ poNumber: string; totalAmount: number }>('/api/pharmacy/purchase-orders', {
        method: 'POST',
        body: JSON.stringify({
          supplier_id: poSupplierId ? Number(poSupplierId) : undefined,
          order_date: poOrderDate,
          expected_date: poExpectedDate || undefined,
          notes: poNotes || undefined,
          items: validLines,
        }),
      });
      onNotify(`Purchase Order ${res.poNumber} issued (${cur()}${Number(res.totalAmount).toFixed(2)}). Stock remains unchanged until confirmed receiving.`, 'success');
      setShowPoModal(false);
      setPoNotes('');
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  function openReceiveModal(po: PharmacyPurchaseOrder) {
    const defaultExp = new Date();
    defaultExp.setFullYear(defaultExp.getFullYear() + 2);
    const expIso = defaultExp.toISOString().slice(0, 10);

    setReceivePo(po);
    setReceiveLocation('dispensary');
    setReceiveInvoiceRef(po.invoice_ref || '');
    setReceiveLines(
      (po.items || [])
        .map((it) => {
          const rem = Math.max(0, Number(it.ordered_qty) - Number(it.received_qty));
          return {
            item_id: it.id,
            code: it.code,
            name: it.medicine_name || `${it.generic_name} ${it.strength}`,
            remaining: rem,
            received_qty: String(rem),
            batch_number: `${po.po_number}-${it.code}`,
            expiry_date: expIso,
            unit_cost: String(Number(it.unit_cost || 0).toFixed(2)),
          };
        })
        .filter((l) => l.remaining > 0)
    );
  }

  async function handleConfirmReceive(e: React.FormEvent) {
    e.preventDefault();
    if (!receivePo) return;
    const payloadItems = receiveLines
      .map((l) => ({
        item_id: l.item_id,
        received_qty: Math.max(0, Math.min(l.remaining, Math.floor(Number(l.received_qty) || 0))),
        batch_number: l.batch_number.trim(),
        expiry_date: l.expiry_date,
        unit_cost: Number(l.unit_cost) || 0,
      }))
      .filter((l) => l.received_qty > 0);

    if (payloadItems.length === 0) {
      onNotify('Enter received quantity > 0 for at least one line item.', 'error');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiFetch<{ poNumber: string; status: string; totalReceivedCost: number }>(
        `/api/pharmacy/purchase-orders/${receivePo.id}/receive`,
        {
          method: 'POST',
          body: JSON.stringify({
            location: receiveLocation,
            invoice_ref: receiveInvoiceRef.trim() || undefined,
            items: payloadItems,
          }),
        }
      );
      onNotify(
        `PO ${res.poNumber} received (${res.status}) · ${cur()}${Number(res.totalReceivedCost).toFixed(2)} posted to Inventory & AP.`,
        'success'
      );
      setReceivePo(null);
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  function statusTone(status: string): string {
    if (status === 'received') return 'text-emerald-700 font-semibold';
    if (status === 'partial') return 'text-sky-700 font-semibold';
    if (status === 'cancelled') return 'text-red-700 font-semibold';
    return 'text-amber-700 font-semibold';
  }

  const poDraftTotal = poLines.reduce(
    (sum, l) => sum + Math.max(0, Number(l.ordered_qty) || 0) * Math.max(0, Number(l.unit_cost) || 0),
    0
  );

  return (
    <div className="space-y-5">
      {/* Header Toolbar */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md text-xs">
          <button
            type="button"
            onClick={() => setSubView('pos')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded font-medium ${
              subView === 'pos' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Truck className="w-3.5 h-3.5" />
            <span>Purchase Orders ({purchaseOrders.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubView('suppliers')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded font-medium ${
              subView === 'suppliers' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Building2 className="w-3.5 h-3.5" />
            <span>Suppliers ({suppliers.length})</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canManagePo && (
            <>
              <button
                type="button"
                onClick={() => setShowSupplierModal(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Supplier</span>
              </button>
              <button
                type="button"
                onClick={() => setShowPoModal(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Create Purchase Order</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Purchase Orders Table */}
      {subView === 'pos' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          {loading ? (
            <div className="p-10 text-center text-sm text-slate-500">Loading purchase orders...</div>
          ) : purchaseOrders.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500">
              No pharmacy purchase orders created yet. Creating a PO does not affect stock until goods receiving is confirmed.
            </div>
          ) : (
            <div className="divide-y divide-slate-200">
              {purchaseOrders.map((po) => (
                <div key={po.id} className="p-4 space-y-3 text-xs">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2.5">
                        <span className="font-mono font-bold text-slate-900 text-sm">{po.po_number}</span>
                        <span className="text-slate-300">·</span>
                        <span className="font-semibold text-slate-800">{po.supplier_name}</span>
                        <span className="text-slate-300">·</span>
                        <span className={`capitalize ${statusTone(po.status)}`}>{po.status}</span>
                      </div>
                      <div className="text-slate-500 mt-1 font-mono">
                        Ordered: {po.order_date}
                        {po.expected_date ? ` · Expected: ${po.expected_date}` : ''}
                        {po.invoice_ref ? ` · Supplier Inv: ${po.invoice_ref}` : ''}
                        {po.received_at ? ` · Received: ${po.received_at}` : ''}
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <span className="font-mono font-bold text-sm text-slate-900 tabular-nums mr-2">
                        {cur()}{Number(po.total_amount).toFixed(2)}
                      </span>
                      <button
                        type="button"
                        onClick={() => setPrintPo(po)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded"
                      >
                        <Printer className="w-3.5 h-3.5" />
                        <span>Print PO</span>
                      </button>
                      {canReceive && (po.status === 'ordered' || po.status === 'partial') && (
                        <button
                          type="button"
                          onClick={() => openReceiveModal(po)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded"
                        >
                          <PackageCheck className="w-3.5 h-3.5" />
                          <span>Confirm Receiving</span>
                        </button>
                      )}
                      {po.status === 'received' && (
                        <span className="inline-flex items-center gap-1 text-emerald-700 font-medium px-2">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>In Stock</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="border border-slate-200 rounded overflow-hidden">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                          <th className="py-2 px-3">Code</th>
                          <th className="py-2 px-3">Medicine</th>
                          <th className="py-2 px-3 text-right">Ordered</th>
                          <th className="py-2 px-3 text-right">Received</th>
                          <th className="py-2 px-3 text-right">Unit Cost</th>
                          <th className="py-2 px-3">Batch / Expiry</th>
                          <th className="py-2 px-3 text-right">Line Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {(po.items || []).map((it) => (
                          <tr key={it.id}>
                            <td className="py-2 px-3 font-mono text-slate-600">{it.code}</td>
                            <td className="py-2 px-3 font-medium text-slate-900">
                              {it.medicine_name || `${it.generic_name} ${it.strength}`}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums">{it.ordered_qty}</td>
                            <td
                              className={`py-2 px-3 text-right font-mono tabular-nums font-semibold ${
                                Number(it.received_qty) >= Number(it.ordered_qty)
                                  ? 'text-emerald-700'
                                  : Number(it.received_qty) > 0
                                    ? 'text-sky-700'
                                    : 'text-slate-400'
                              }`}
                            >
                              {it.received_qty}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums">
                              {cur()}{Number(it.unit_cost).toFixed(2)}
                            </td>
                            <td className="py-2 px-3 font-mono text-slate-500">
                              {it.batch_number ? `${it.batch_number} (exp ${it.expiry_date})` : 'Awaiting delivery'}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                              {cur()}{Number(it.line_total).toFixed(2)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Suppliers Table */}
      {subView === 'suppliers' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                  <th className="py-2.5 px-4">Code</th>
                  <th className="py-2.5 px-4">Supplier Name</th>
                  <th className="py-2.5 px-4">Contact &amp; Phone</th>
                  <th className="py-2.5 px-4">Payment Terms</th>
                  <th className="py-2.5 px-4">License</th>
                  <th className="py-2.5 px-4">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {suppliers.map((s) => (
                  <tr key={s.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4 font-mono font-semibold text-slate-800">{s.code}</td>
                    <td className="py-3 px-4">
                      <div className="font-semibold text-slate-900">{s.name}</div>
                      {s.address && <div className="text-slate-500 mt-0.5">{s.address}</div>}
                    </td>
                    <td className="py-3 px-4">
                      <div className="text-slate-800">{s.contact_person || '—'}</div>
                      <div className="font-mono text-slate-500">{s.phone || s.email || '—'}</div>
                    </td>
                    <td className="py-3 px-4 text-slate-700">{s.payment_terms || 'Net 30'}</td>
                    <td className="py-3 px-4 font-mono text-slate-600">{s.license_number || '—'}</td>
                    <td className="py-3 px-4">
                      <span className={s.active ? 'text-emerald-700 font-semibold' : 'text-slate-400'}>
                        {s.active ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Add Supplier Modal */}
      {showSupplierModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-lg w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">Add Pharmaceutical Supplier</h3>
              <button onClick={() => setShowSupplierModal(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreateSupplier} className="p-6 space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Supplier Code *</label>
                  <input
                    required
                    value={supForm.code}
                    onChange={(e) => setSupForm({ ...supForm, code: e.target.value.toUpperCase() })}
                    placeholder="SUP-003"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Supplier Name *</label>
                  <input
                    required
                    value={supForm.name}
                    onChange={(e) => setSupForm({ ...supForm, name: e.target.value })}
                    placeholder="MedCore Wholesale Ltd"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Contact Person</label>
                  <input
                    value={supForm.contact_person}
                    onChange={(e) => setSupForm({ ...supForm, contact_person: e.target.value })}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Phone</label>
                  <input
                    value={supForm.phone}
                    onChange={(e) => setSupForm({ ...supForm, phone: e.target.value })}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Email</label>
                  <input
                    type="email"
                    value={supForm.email}
                    onChange={(e) => setSupForm({ ...supForm, email: e.target.value })}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Payment Terms</label>
                  <input
                    value={supForm.payment_terms}
                    onChange={(e) => setSupForm({ ...supForm, payment_terms: e.target.value })}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div className="col-span-2">
                  <label className="block font-medium text-slate-700 mb-1">Wholesale License Number</label>
                  <input
                    value={supForm.license_number}
                    onChange={(e) => setSupForm({ ...supForm, license_number: e.target.value })}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded font-mono"
                  />
                </div>
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setShowSupplierModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" disabled={submitting} className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md">
                  Save Supplier
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Create PO Modal */}
      {showPoModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-2xl w-full max-h-[90vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">Create Pharmacy Purchase Order</h3>
              <button onClick={() => setShowPoModal(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreatePo} className="p-6 space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Supplier *</label>
                  <select
                    required
                    value={poSupplierId}
                    onChange={(e) => setPoSupplierId(e.target.value)}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                  >
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.code})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Order Date</label>
                  <input
                    type="date"
                    value={poOrderDate}
                    onChange={(e) => setPoOrderDate(e.target.value)}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Expected Delivery</label>
                  <input
                    type="date"
                    value={poExpectedDate}
                    onChange={(e) => setPoExpectedDate(e.target.value)}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-800">Order Lines</span>
                  <button
                    type="button"
                    onClick={addPoLine}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-teal-800 border border-teal-300 rounded hover:bg-teal-50"
                  >
                    <Plus className="w-3 h-3" />
                    <span>Add Line</span>
                  </button>
                </div>
                {poLines.map((line, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                    <div className="col-span-6">
                      <select
                        value={line.medicine_id}
                        onChange={(e) => {
                          const medId = Number(e.target.value);
                          const m = medicines.find((x) => x.id === medId);
                          setPoLines((prev) =>
                            prev.map((row, i) =>
                              i === idx
                                ? {
                                    ...row,
                                    medicine_id: medId,
                                    unit_cost: m ? String(Number(m.purchase_price || 0).toFixed(2)) : row.unit_cost,
                                  }
                                : row
                            )
                          );
                        }}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                      >
                        {medicines.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.code} — {m.medicine_name || m.generic_name} (Stock: {m.stock_qty})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="col-span-2">
                      <input
                        type="number"
                        min={1}
                        required
                        value={line.ordered_qty}
                        onChange={(e) =>
                          setPoLines((prev) => prev.map((r, i) => (i === idx ? { ...r, ordered_qty: e.target.value } : r)))
                        }
                        placeholder="Qty"
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono text-right"
                      />
                    </div>
                    <div className="col-span-3">
                      <input
                        type="number"
                        step="0.01"
                        min={0}
                        required
                        value={line.unit_cost}
                        onChange={(e) =>
                          setPoLines((prev) => prev.map((r, i) => (i === idx ? { ...r, unit_cost: e.target.value } : r)))
                        }
                        placeholder="Unit Cost"
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono text-right"
                      />
                    </div>
                    <div className="col-span-1 text-right">
                      {poLines.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setPoLines((prev) => prev.filter((_, i) => i !== idx))}
                          className="p-1 text-red-600 hover:bg-red-50 rounded"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">Procurement Notes</label>
                <input
                  value={poNotes}
                  onChange={(e) => setPoNotes(e.target.value)}
                  placeholder="Cold chain handling or urgent dispensary replenishment..."
                  className="w-full px-3 py-1.5 border border-slate-300 rounded"
                />
              </div>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded flex items-center justify-between">
                <span className="text-slate-600">Estimated PO Total (no stock added until confirmed receiving)</span>
                <span className="font-mono font-bold text-sm text-slate-900 tabular-nums">{cur()}{poDraftTotal.toFixed(2)}</span>
              </div>

              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setShowPoModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" disabled={submitting} className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md">
                  Issue Purchase Order
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Receive Stock Modal */}
      {receivePo && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-3xl w-full max-h-[90vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-900">
                  Confirm Stock Receiving · {receivePo.po_number}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Creates active FEFO batches, updates stock movements, and posts supplier AP ledger entry.
                </p>
              </div>
              <button onClick={() => setReceivePo(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleConfirmReceive} className="p-6 space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Receiving Destination *</label>
                  <select
                    value={receiveLocation}
                    onChange={(e) => setReceiveLocation(e.target.value as 'dispensary' | 'main_store')}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded bg-white"
                  >
                    <option value="dispensary">Dispensary (Direct FEFO Sellable Stock)</option>
                    <option value="main_store">Main Store (Bulk Reserve)</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Supplier Invoice / Delivery Note #</label>
                  <input
                    value={receiveInvoiceRef}
                    onChange={(e) => setReceiveInvoiceRef(e.target.value)}
                    placeholder="e.g. SUP-INV-8821"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded font-mono"
                  />
                </div>
              </div>

              <div className="border border-slate-200 rounded overflow-hidden">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <th className="py-2 px-3">Medicine</th>
                      <th className="py-2 px-3 text-right">Pending</th>
                      <th className="py-2 px-3 text-right">Receive Qty</th>
                      <th className="py-2 px-3">Batch # *</th>
                      <th className="py-2 px-3">Expiry Date *</th>
                      <th className="py-2 px-3 text-right">Unit Cost</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {receiveLines.map((line, idx) => (
                      <tr key={line.item_id}>
                        <td className="py-2 px-3">
                          <div className="font-medium text-slate-900">{line.name}</div>
                          <div className="font-mono text-slate-500">{line.code}</div>
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums">{line.remaining}</td>
                        <td className="py-2 px-3 text-right">
                          <input
                            type="number"
                            min={0}
                            max={line.remaining}
                            value={line.received_qty}
                            onChange={(e) =>
                              setReceiveLines((prev) =>
                                prev.map((r, i) => (i === idx ? { ...r, received_qty: e.target.value } : r))
                              )
                            }
                            className="w-20 px-2 py-1 border border-slate-300 rounded font-mono text-right"
                          />
                        </td>
                        <td className="py-2 px-3">
                          <input
                            required
                            value={line.batch_number}
                            onChange={(e) =>
                              setReceiveLines((prev) =>
                                prev.map((r, i) => (i === idx ? { ...r, batch_number: e.target.value } : r))
                              )
                            }
                            className="w-28 px-2 py-1 border border-slate-300 rounded font-mono"
                          />
                        </td>
                        <td className="py-2 px-3">
                          <input
                            type="date"
                            required
                            value={line.expiry_date}
                            onChange={(e) =>
                              setReceiveLines((prev) =>
                                prev.map((r, i) => (i === idx ? { ...r, expiry_date: e.target.value } : r))
                              )
                            }
                            className="px-2 py-1 border border-slate-300 rounded font-mono"
                          />
                        </td>
                        <td className="py-2 px-3 text-right">
                          <input
                            type="number"
                            step="0.01"
                            min={0}
                            value={line.unit_cost}
                            onChange={(e) =>
                              setReceiveLines((prev) =>
                                prev.map((r, i) => (i === idx ? { ...r, unit_cost: e.target.value } : r))
                              )
                            }
                            className="w-20 px-2 py-1 border border-slate-300 rounded font-mono text-right"
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setReceivePo(null)} className="px-4 py-2 border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" disabled={submitting} className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md">
                  Confirm Stock Receipt
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Printable PO Sheet Modal */}
      {printPo && (
        <div className="print-modal-backdrop fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="print-modal-card bg-white border border-slate-200 rounded-lg max-w-2xl w-full p-6 space-y-4 text-xs">
            <div className="flex items-start justify-between border-b-2 border-slate-900 pb-3">
              <div>
                <div className="font-display font-bold text-lg text-slate-900">Clinic360 Pharmacy Procurement</div>
                <div className="uppercase tracking-wider font-semibold text-teal-800">Purchase Order · {printPo.po_number}</div>
              </div>
              <div className="flex items-center gap-2 no-print">
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print PO</span>
                </button>
                <button type="button" onClick={() => setPrintPo(null)} className="p-1 text-slate-400 hover:text-slate-700">
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 p-3 bg-slate-50 border border-slate-200 rounded">
              <div>
                <div className="text-slate-500">Supplier</div>
                <div className="font-semibold text-slate-900">{printPo.supplier_name}</div>
                <div className="text-slate-600 font-mono">{printPo.supplier_phone || '—'} · {printPo.payment_terms || 'Net 30'}</div>
              </div>
              <div>
                <div className="text-slate-500">Order Metadata</div>
                <div className="font-mono text-slate-900">Date: {printPo.order_date} · Status: {printPo.status}</div>
                <div className="text-slate-600">Prepared by: {printPo.created_by_name || 'Pharmacy'}</div>
              </div>
            </div>
            <table className="w-full text-left border-collapse border border-slate-200">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="py-2 px-3">Code</th>
                  <th className="py-2 px-3">Medicine</th>
                  <th className="py-2 px-3 text-right">Ordered</th>
                  <th className="py-2 px-3 text-right">Unit Cost</th>
                  <th className="py-2 px-3 text-right">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(printPo.items || []).map((it) => (
                  <tr key={it.id}>
                    <td className="py-2 px-3 font-mono">{it.code}</td>
                    <td className="py-2 px-3 font-medium">{it.medicine_name || `${it.generic_name} ${it.strength}`}</td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">{it.ordered_qty}</td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">{cur()}{Number(it.unit_cost).toFixed(2)}</td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold">{cur()}{Number(it.line_total).toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="text-right font-mono font-bold text-sm text-slate-900">
              Total Order Value: {cur()}{Number(printPo.total_amount).toFixed(2)}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
