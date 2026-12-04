import React, { useCallback, useEffect, useState } from 'react';
import { Download, Edit3, FolderPlus, Plus, Power, Search, Upload, X } from 'lucide-react';
import { apiFetch } from '../../lib/api';
import { useRealtimeSync } from '../../lib/useRealtimeSync';
import type {
  MedicineCatalogItem,
  MedicineCategoryItem,
  SupplierItem,
  UserContext,
} from '../../types';

import { cur } from '../../lib/currency';
interface MedicineCatalogPanelProps {
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

export const MedicineCatalogPanel: React.FC<MedicineCatalogPanelProps> = ({ user, onNotify }) => {
  const [medicines, setMedicines] = useState<MedicineCatalogItem[]>([]);
  const [categories, setCategories] = useState<MedicineCategoryItem[]>([]);
  const [suppliers, setSuppliers] = useState<SupplierItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [catFilter, setCatFilter] = useState('all');

  const [editModal, setEditModal] = useState<{ mode: 'create' | 'edit'; item?: MedicineCatalogItem } | null>(null);
  const [form, setForm] = useState({
    code: '',
    medicine_name: '',
    generic_name: '',
    brand_name: '',
    category: 'General',
    strength: '',
    form: 'Tablet',
    barcode: '',
    manufacturer: '',
    unit_of_measure: 'Tablet',
    purchase_price: '0',
    unit_price: '0',
    stock_qty: '0',
    reorder_level: '20',
    supplier_id: '',
    storage_location: 'Dispensary Shelf A',
    classification: 'prescription_only',
    batch_number: '',
    expiry_date: '2028-12-31',
  });

  const [showCatModal, setShowCatModal] = useState(false);
  const [catForm, setCatForm] = useState({ code: '', name: '', description: '', requires_prescription_default: true });

  const [showImportModal, setShowImportModal] = useState(false);
  const [importCsvText, setImportCsvText] = useState(
    'code,medicine_name,generic_name,brand_name,category,strength,form,classification,purchase_price,unit_price,stock_qty,reorder_level,expiry_date\nMED-VITC,Vitamin C 500mg,Ascorbic Acid,C-Vite,Supplements,500mg,Tablet,otc,0.10,0.40,120,25,2028-10-31'
  );

  const canManage = user.permissions.includes('pharmacy.medicine.manage') || user.permissions.includes('catalog.manage');

  const loadData = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (q.trim()) qs.set('q', q.trim());
      if (catFilter !== 'all') qs.set('category', catFilter);
      const [medRes, catRes, supRes] = await Promise.all([
        apiFetch<{ medicines: MedicineCatalogItem[] }>(`/api/pharmacy/medicines?${qs.toString()}`),
        apiFetch<{ categories: MedicineCategoryItem[] }>('/api/pharmacy/categories'),
        apiFetch<{ suppliers: SupplierItem[] }>('/api/pharmacy/suppliers').catch(() => ({ suppliers: [] })),
      ]);
      setMedicines(medRes.medicines);
      setCategories(catRes.categories);
      setSuppliers(supRes.suppliers || []);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  }, [q, catFilter, onNotify]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useRealtimeSync(['pharmacy:updated', 'store:updated'], () => loadData());

  function openCreate() {
    setForm({
      code: '',
      medicine_name: '',
      generic_name: '',
      brand_name: '',
      category: categories[0]?.name || 'General',
      strength: '',
      form: 'Tablet',
      barcode: '',
      manufacturer: '',
      unit_of_measure: 'Tablet',
      purchase_price: '0.50',
      unit_price: '1.00',
      stock_qty: '0',
      reorder_level: '20',
      supplier_id: '',
      storage_location: 'Dispensary Shelf A',
      classification: 'prescription_only',
      batch_number: '',
      expiry_date: '2028-12-31',
    });
    setEditModal({ mode: 'create' });
  }

  function openEdit(m: MedicineCatalogItem) {
    setForm({
      code: m.code,
      medicine_name: m.medicine_name || '',
      generic_name: m.generic_name,
      brand_name: m.brand_name || '',
      category: m.category || 'General',
      strength: m.strength,
      form: m.form,
      barcode: m.barcode || '',
      manufacturer: m.manufacturer || '',
      unit_of_measure: m.unit_of_measure || m.form || 'Tablet',
      purchase_price: String(m.purchase_price ?? 0),
      unit_price: String(m.unit_price ?? 0),
      stock_qty: String(m.stock_qty ?? 0),
      reorder_level: String(m.reorder_level ?? 20),
      supplier_id: m.supplier_id ? String(m.supplier_id) : '',
      storage_location: m.storage_location || 'Dispensary Shelf A',
      classification: m.classification || (m.prescription_required ? 'prescription_only' : 'otc'),
      batch_number: m.batch_number || '',
      expiry_date: m.expiry_date || '',
    });
    setEditModal({ mode: 'edit', item: m });
  }

  async function handleSaveMedicine(e: React.FormEvent) {
    e.preventDefault();
    try {
      const payload = {
        ...form,
        purchase_price: Number(form.purchase_price || 0),
        unit_price: Number(form.unit_price || 0),
        stock_qty: Number(form.stock_qty || 0),
        reorder_level: Number(form.reorder_level || 20),
        supplier_id: form.supplier_id ? Number(form.supplier_id) : null,
        prescription_required: form.classification === 'otc' ? 0 : 1,
      };
      if (editModal?.mode === 'edit' && editModal.item) {
        await apiFetch(`/api/pharmacy/medicines/${editModal.item.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        onNotify(`Updated ${form.generic_name}`, 'success');
      } else {
        await apiFetch('/api/pharmacy/medicines', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        onNotify(`Added ${form.generic_name} to pharmacy catalog`, 'success');
      }
      setEditModal(null);
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function toggleStatus(m: MedicineCatalogItem) {
    try {
      await apiFetch(`/api/pharmacy/medicines/${m.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ active: m.active ? 0 : 1 }),
      });
      onNotify(`${m.generic_name} ${m.active ? 'deactivated' : 'activated'}`, 'success');
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleSaveCategory(e: React.FormEvent) {
    e.preventDefault();
    try {
      await apiFetch('/api/pharmacy/categories', {
        method: 'POST',
        body: JSON.stringify(catForm),
      });
      onNotify(`Category ${catForm.name} created`, 'success');
      setShowCatModal(false);
      setCatForm({ code: '', name: '', description: '', requires_prescription_default: true });
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleImportCsv(e: React.FormEvent) {
    e.preventDefault();
    const lines = importCsvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) {
      onNotify('Provide a CSV header row plus at least one data row.', 'error');
      return;
    }
    const headers = lines[0].split(',').map((h) => h.trim());
    const rows = lines.slice(1).map((line) => {
      const cols = line.split(',').map((c) => c.trim());
      const obj: Record<string, string> = {};
      headers.forEach((h, i) => {
        obj[h] = cols[i] || '';
      });
      return obj;
    });
    try {
      const res = await apiFetch<{ created: number; updated: number }>('/api/pharmacy/medicines/import', {
        method: 'POST',
        body: JSON.stringify({ rows }),
      });
      onNotify(`Bulk import complete: ${res.created} created, ${res.updated} updated`, 'success');
      setShowImportModal(false);
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  function exportCsv() {
    const headers = ['Code', 'Medicine Name', 'Generic', 'Brand', 'Category', 'Strength', 'Form', 'Classification', 'Cost', 'Selling Price', 'Dispensary Stock', 'Main Store Stock', 'Expired Stock', 'Reorder Level', 'Status'];
    const rows = medicines.map((m) => [
      m.code,
      m.medicine_name || m.generic_name,
      m.generic_name,
      m.brand_name || '',
      m.category,
      m.strength,
      m.form,
      m.classification,
      Number(m.purchase_price || 0).toFixed(2),
      Number(m.unit_price || 0).toFixed(2),
      m.dispensary_stock ?? m.stock_qty,
      m.main_store_stock ?? 0,
      m.expired_stock ?? 0,
      m.reorder_level,
      m.active ? 'active' : 'inactive',
    ]);
    const csv = [headers, ...rows].map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `pharmacy-catalog-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-2 flex-1">
          <div className="relative min-w-[220px] flex-1 max-w-sm">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search code, medicine, generic, brand, barcode..."
              className="w-full pl-9 pr-3 py-1.5 border border-slate-300 rounded-md"
            />
          </div>
          <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)} className="px-2.5 py-1.5 border border-slate-300 rounded bg-white">
            <option value="all">All Categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.name}>{c.name}</option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={exportCsv} className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50 font-medium text-slate-700">
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </button>
          {canManage && (
            <>
              <button type="button" onClick={() => setShowCatModal(true)} className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50 font-medium text-slate-700">
                <FolderPlus className="w-3.5 h-3.5" />
                <span>Category</span>
              </button>
              <button type="button" onClick={() => setShowImportModal(true)} className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50 font-medium text-slate-700">
                <Upload className="w-3.5 h-3.5" />
                <span>Import CSV</span>
              </button>
              <button type="button" onClick={openCreate} className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-teal-700 hover:bg-teal-800 text-white font-medium rounded">
                <Plus className="w-3.5 h-3.5" />
                <span>Add Medicine</span>
              </button>
            </>
          )}
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        {loading ? (
          <div className="p-10 text-center text-sm text-slate-500">Loading medicine catalog...</div>
        ) : medicines.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">No medicines found.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                  <th className="py-2.5 px-4">Code &amp; Medicine</th>
                  <th className="py-2.5 px-4">Category &amp; Class</th>
                  <th className="py-2.5 px-4 text-right">Cost / Price</th>
                  <th className="py-2.5 px-4 text-right">Dispensary</th>
                  <th className="py-2.5 px-4 text-right">Main Store</th>
                  <th className="py-2.5 px-4 text-right">Expired</th>
                  <th className="py-2.5 px-4">Status</th>
                  {canManage && <th className="py-2.5 px-4 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {medicines.map((m) => {
                  const disp = Number(m.dispensary_stock ?? m.stock_qty ?? 0);
                  const low = disp <= Number(m.reorder_level || 20);
                  return (
                    <tr key={m.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900">
                          {m.medicine_name || `${m.generic_name} ${m.strength}`}
                        </div>
                        <div className="font-mono text-slate-500">
                          {m.code} · {m.generic_name} {m.strength} ({m.form})
                          {m.brand_name ? ` · ${m.brand_name}` : ''}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="text-slate-900">{m.category}</div>
                        <div className={m.classification === 'otc' ? 'text-emerald-700' : m.classification === 'controlled' ? 'text-red-700 font-semibold' : 'text-sky-700'}>
                          {m.classification === 'otc' ? 'OTC' : m.classification === 'controlled' ? 'Controlled Rx' : 'Rx Only'}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums">
                        <div className="font-semibold text-slate-900">{cur()}{Number(m.unit_price || 0).toFixed(2)}</div>
                        <div className="text-slate-500">Cost {cur()}{Number(m.purchase_price || 0).toFixed(2)}</div>
                      </td>
                      <td className={`py-3 px-4 text-right font-mono tabular-nums font-semibold ${disp <= 0 ? 'text-red-700' : low ? 'text-amber-700' : 'text-slate-900'}`}>
                        {disp}
                        <div className="text-[11px] font-normal text-slate-400">min {m.reorder_level}</div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700">{m.main_store_stock ?? 0}</td>
                      <td className={`py-3 px-4 text-right font-mono tabular-nums ${(m.expired_stock ?? 0) > 0 ? 'text-red-700 font-semibold' : 'text-slate-400'}`}>
                        {m.expired_stock ?? 0}
                      </td>
                      <td className="py-3 px-4">
                        <span className={m.active ? 'text-emerald-700 font-medium' : 'text-slate-400'}>
                          {m.active ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                      {canManage && (
                        <td className="py-3 px-4 text-right whitespace-nowrap space-x-1.5">
                          <button
                            type="button"
                            onClick={() => openEdit(m)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50 text-slate-700"
                          >
                            <Edit3 className="w-3 h-3" />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => toggleStatus(m)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 border border-slate-200 rounded hover:bg-slate-50 text-slate-600"
                          >
                            <Power className="w-3 h-3" />
                            <span>{m.active ? 'Disable' : 'Enable'}</span>
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Add / Edit Medicine Modal */}
      {editModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-2xl w-full max-h-[90vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                {editModal.mode === 'create' ? 'Add Medicine to Catalog' : `Edit ${editModal.item?.code}`}
              </h3>
              <button onClick={() => setEditModal(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSaveMedicine} className="p-6 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">SKU Code *</label>
                <input required disabled={editModal.mode === 'edit'} value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded disabled:bg-slate-100" />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Display Medicine Name *</label>
                <input required value={form.medicine_name} onChange={(e) => setForm({ ...form, medicine_name: e.target.value })} placeholder="e.g. Amoxicillin 500mg Capsule" className="w-full px-2.5 py-1.5 border border-slate-300 rounded" />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Generic Name *</label>
                <input required value={form.generic_name} onChange={(e) => setForm({ ...form, generic_name: e.target.value })} className="w-full px-2.5 py-1.5 border border-slate-300 rounded" />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Brand Name</label>
                <input value={form.brand_name} onChange={(e) => setForm({ ...form, brand_name: e.target.value })} className="w-full px-2.5 py-1.5 border border-slate-300 rounded" />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Category</label>
                <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white">
                  {categories.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
                  <option value="General">General</option>
                </select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Regulatory Classification</label>
                <select value={form.classification} onChange={(e) => setForm({ ...form, classification: e.target.value })} className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white">
                  <option value="otc">OTC (Walk-In Allowed)</option>
                  <option value="prescription_only">Prescription-Only (Rx)</option>
                  <option value="controlled">Controlled Substance</option>
                </select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Strength</label>
                <input value={form.strength} onChange={(e) => setForm({ ...form, strength: e.target.value })} placeholder="500mg" className="w-full px-2.5 py-1.5 border border-slate-300 rounded" />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Dosage Form</label>
                <input value={form.form} onChange={(e) => setForm({ ...form, form: e.target.value, unit_of_measure: e.target.value })} className="w-full px-2.5 py-1.5 border border-slate-300 rounded" />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Purchase Cost ($)</label>
                <input type="number" step="0.01" min={0} value={form.purchase_price} onChange={(e) => setForm({ ...form, purchase_price: e.target.value })} className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded" />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Selling Price ($) *</label>
                <input type="number" step="0.01" min={0} required value={form.unit_price} onChange={(e) => setForm({ ...form, unit_price: e.target.value })} className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded" />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Reorder Alert Level</label>
                <input type="number" min={0} value={form.reorder_level} onChange={(e) => setForm({ ...form, reorder_level: e.target.value })} className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded" />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Preferred Supplier</label>
                <select value={form.supplier_id} onChange={(e) => setForm({ ...form, supplier_id: e.target.value })} className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white">
                  <option value="">None</option>
                  {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
              {editModal.mode === 'create' && (
                <>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Opening Dispensary Qty</label>
                    <input type="number" min={0} value={form.stock_qty} onChange={(e) => setForm({ ...form, stock_qty: e.target.value })} className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded" />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Initial Batch / Expiry</label>
                    <div className="grid grid-cols-2 gap-2">
                      <input value={form.batch_number} onChange={(e) => setForm({ ...form, batch_number: e.target.value })} placeholder="Batch #" className="px-2 py-1.5 font-mono border border-slate-300 rounded" />
                      <input type="date" value={form.expiry_date} onChange={(e) => setForm({ ...form, expiry_date: e.target.value })} className="px-2 py-1.5 font-mono border border-slate-300 rounded" />
                    </div>
                  </div>
                </>
              )}
              <div className="sm:col-span-2 pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setEditModal(null)} className="px-4 py-2 border border-slate-300 rounded">Cancel</button>
                <button type="submit" className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded">Save Medicine</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add Category Modal */}
      {showCatModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">New Medicine Category</h3>
              <button onClick={() => setShowCatModal(false)} className="text-slate-400 hover:text-slate-700"><X className="w-5 h-5" /></button>
            </div>
            <form onSubmit={handleSaveCategory} className="p-6 space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">Code *</label>
                <input required value={catForm.code} onChange={(e) => setCatForm({ ...catForm, code: e.target.value })} placeholder="CAT-CARDIO" className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded" />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Name *</label>
                <input required value={catForm.name} onChange={(e) => setCatForm({ ...catForm, name: e.target.value })} placeholder="Cardiovascular" className="w-full px-2.5 py-1.5 border border-slate-300 rounded" />
              </div>
              <label className="inline-flex items-center gap-2 text-slate-700">
                <input type="checkbox" checked={catForm.requires_prescription_default} onChange={(e) => setCatForm({ ...catForm, requires_prescription_default: e.target.checked })} />
                <span>Require prescription by default</span>
              </label>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setShowCatModal(false)} className="px-4 py-2 border border-slate-300 rounded">Cancel</button>
                <button type="submit" className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded">Create Category</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Bulk CSV Import Modal */}
      {showImportModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-2xl w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">Bulk CSV Medicine Import</h3>
              <button onClick={() => setShowImportModal(false)} className="text-slate-400 hover:text-slate-700"><X className="w-5 h-5" /></button>
            </div>
            <form onSubmit={handleImportCsv} className="p-6 space-y-3 text-xs">
              <p className="text-slate-600">Paste comma-separated medicine rows. Existing codes update prices/classification; new codes create catalog items and opening dispensary batches.</p>
              <textarea
                rows={8}
                value={importCsvText}
                onChange={(e) => setImportCsvText(e.target.value)}
                className="w-full px-3 py-2 font-mono border border-slate-300 rounded"
              />
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setShowImportModal(false)} className="px-4 py-2 border border-slate-300 rounded">Cancel</button>
                <button type="submit" className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded">Import Rows</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
