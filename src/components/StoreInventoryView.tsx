import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  BarChart3,
  Boxes,
  ClipboardList,
  Download,
  Layers,
  PackageMinus,
  PackagePlus,
  Plus,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { StockCountPanel } from './StockCountPanel';
import { apiFetch } from '../lib/api';
import { useRealtimeSync } from '../lib/useRealtimeSync';
import type {
  DepartmentConsumption,
  ExpiryAlert,
  GoodsReceipt,
  InventoryBrandSku,
  InventoryItemMaster,
  InventoryLocation,
  InventoryReportsPayload,
  StockBatch,
  StockRequisition,
  StoreItem,
  UserContext,
} from '../types';

import { cur } from '../lib/currency';
interface StoreInventoryViewProps {
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

type StoreTab = 'stock' | 'catalog' | 'grn' | 'transfers' | 'expiry' | 'counts' | 'reports';
type ReportTab = 'balance' | 'valuation' | 'expiry' | 'consumption';

export const StoreInventoryView: React.FC<StoreInventoryViewProps> = ({ user, onNotify }) => {
  const [subTab, setSubTab] = useState<StoreTab>('stock');
  const [locations, setLocations] = useState<InventoryLocation[]>([]);
  const [masters, setMasters] = useState<InventoryItemMaster[]>([]);
  const [brands, setBrands] = useState<InventoryBrandSku[]>([]);
  const [items, setItems] = useState<StoreItem[]>([]);
  const [batches, setBatches] = useState<StockBatch[]>([]);
  const [grns, setGrns] = useState<GoodsReceipt[]>([]);
  const [requisitions, setRequisitions] = useState<StockRequisition[]>([]);
  const [consumptions, setConsumptions] = useState<DepartmentConsumption[]>([]);
  const [expiryAlerts, setExpiryAlerts] = useState<ExpiryAlert[]>([]);
  const [stockSearch, setStockSearch] = useState('');
  const [stockTypeFilter, setStockTypeFilter] = useState<'all' | 'medicine' | 'non_medicine'>('all');
  const [expiryBandFilter, setExpiryBandFilter] = useState<'all' | ExpiryAlert['alert_band']>('all');

  // 3-Tier Master & Brand registration modal
  const [showMasterModal, setShowMasterModal] = useState(false);
  const [regMode, setRegMode] = useState<'new_master' | 'attach_brand'>('new_master');
  const [masterForm, setMasterForm] = useState({
    existing_master_id: '',
    item_type: 'medicine' as 'medicine' | 'non_medicine',
    generic_name: '',
    strength: '',
    dosage_form_or_spec: 'Capsule',
    sub_category: 'prescription_only',
    base_uom: 'Capsule',
    reorder_level: '30',
    requires_expiry: true,
    brand_name: '',
    sku_code: '',
    manufacturer: '',
    barcode: '',
    category_name: 'General',
    default_unit_cost: '0.50',
    default_selling_price: '1.25',
    pack_uom_name: 'Box',
    pack_conversion: '100',
    notes: '',
  });

  // GRN state (supports Brand/SKU, Pack UoM conversion, nullable expiry for non-medicines, per-batch pricing)
  const [grnForm, setGrnForm] = useState({
    supplier_name: '',
    invoice_ref: '',
    brand_sku_id: '',
    item_id: '',
    batch_number: '',
    expiry_date: '2027-09-30',
    uom_name: '',
    uom_qty: '10',
    unit_cost: '0.50',
    unit_selling_price: '1.25',
    destination_location: 'main_store',
    notes: '',
  });

  // Requisition (Transfer) & Department Consumption state
  const [reqForm, setReqForm] = useState({
    to_location: 'dispensary',
    item_id: '',
    requested_qty: '50',
    notes: '',
  });
  const [consumeForm, setConsumeForm] = useState({
    location_code: 'nursing',
    item_id: '',
    quantity: '10',
    department_note: '',
  });

  // Quarantine / Block batch modal
  const [blockTarget, setBlockTarget] = useState<StockBatch | null>(null);
  const [blockReason, setBlockReason] = useState('');

  // Reports state
  const [reportTab, setReportTab] = useState<ReportTab>('balance');
  const [reportLoc, setReportLoc] = useState('all');
  const [reportType, setReportType] = useState('all');
  const [reportFrom, setReportFrom] = useState('2025-01-01');
  const [reportTo, setReportTo] = useState('2027-12-31');
  const [reportsData, setReportsData] = useState<InventoryReportsPayload | null>(null);
  const [loadingReports, setLoadingReports] = useState(false);

  const canCreateMaster = user.permissions.some((p) =>
    ['store.grn.create', 'pharmacy.medicine.manage', 'catalog.manage'].includes(p)
  );
  const canReceiveGrn = user.permissions.includes('store.grn.create');
  const canCreateReq = user.permissions.includes('store.requisition.create');
  const canIssueReq = user.permissions.includes('store.requisition.issue');
  const canManageExpiry = user.permissions.includes('store.expiry.manage');
  const canLogConsumption = user.permissions.some((p) =>
    ['store.requisition.create', 'store.requisition.issue', 'nursing.procedure.perform', 'lab.result.enter', 'ipd.bed.assign'].includes(p)
  );

  const loadStore = useCallback(async () => {
    try {
      const res = await apiFetch<{
        locations: InventoryLocation[];
        masters: InventoryItemMaster[];
        brands: InventoryBrandSku[];
        items: StoreItem[];
        batches: StockBatch[];
        grns: GoodsReceipt[];
        requisitions: StockRequisition[];
        consumptions: DepartmentConsumption[];
        expiryAlerts: ExpiryAlert[];
      }>('/api/store/overview');

      setLocations(res.locations || []);
      setMasters(res.masters || []);
      setBrands(res.brands || []);
      setItems(res.items || []);
      setBatches(res.batches || []);
      setGrns(res.grns || []);
      setRequisitions(res.requisitions || []);
      setConsumptions(res.consumptions || []);
      setExpiryAlerts(res.expiryAlerts || []);

      if (res.brands?.[0]) {
        const b0 = res.brands[0];
        setGrnForm((p) =>
          p.brand_sku_id
            ? p
            : {
                ...p,
                brand_sku_id: String(b0.id),
                item_id: b0.store_item_id ? String(b0.store_item_id) : p.item_id,
                uom_name: b0.base_uom || 'Unit',
                unit_cost: String(b0.default_unit_cost ?? 0.5),
                unit_selling_price: String(b0.default_selling_price ?? 0),
                expiry_date: b0.requires_expiry === 0 ? '' : p.expiry_date || '2027-09-30',
              }
        );
      } else if (res.items?.[0]) {
        setGrnForm((p) => (p.item_id ? p : { ...p, item_id: String(res.items[0].id) }));
      }
      if (res.items?.[0]) {
        setReqForm((p) => (p.item_id ? p : { ...p, item_id: String(res.items[0].id) }));
        setConsumeForm((p) => (p.item_id ? p : { ...p, item_id: String(res.items[0].id) }));
      }
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }, [onNotify]);

  const loadReports = useCallback(async () => {
    setLoadingReports(true);
    try {
      const qs = new URLSearchParams();
      if (reportLoc !== 'all') qs.set('location', reportLoc);
      if (reportType !== 'all') qs.set('item_type', reportType);
      if (reportFrom) qs.set('from', reportFrom);
      if (reportTo) qs.set('to', reportTo);
      const data = await apiFetch<InventoryReportsPayload>(`/api/inventory/reports?${qs.toString()}`);
      setReportsData(data);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoadingReports(false);
    }
  }, [reportLoc, reportType, reportFrom, reportTo, onNotify]);

  useEffect(() => {
    loadStore();
  }, [loadStore]);

  useEffect(() => {
    if (subTab === 'reports') {
      loadReports();
    }
  }, [subTab, loadReports]);

  useRealtimeSync(['store:updated', 'pharmacy:updated'], () => {
    loadStore();
    if (subTab === 'reports') loadReports();
  });

  const selectedGrnBrand = useMemo(
    () => brands.find((b) => String(b.id) === grnForm.brand_sku_id) || null,
    [brands, grnForm.brand_sku_id]
  );

  const grnRequiresExpiry = useMemo(() => {
    if (selectedGrnBrand) return Number(selectedGrnBrand.requires_expiry ?? 1) === 1;
    const item = items.find((i) => String(i.id) === grnForm.item_id);
    return item ? Number(item.requires_expiry ?? (item.category === 'consumable' ? 0 : 1)) === 1 : true;
  }, [selectedGrnBrand, items, grnForm.item_id]);

  const grnUomOptions = useMemo(() => {
    if (!selectedGrnBrand) return [{ uom_name: 'Base Unit', conversion_to_base: 1 }];
    const list = selectedGrnBrand.uoms || [];
    if (list.length > 0) return list;
    return [{ uom_name: selectedGrnBrand.base_uom || 'Unit', conversion_to_base: 1 }];
  }, [selectedGrnBrand]);

  const selectedGrnUomConv = useMemo(() => {
    const match = grnUomOptions.find((u) => u.uom_name === grnForm.uom_name);
    return match ? Number(match.conversion_to_base || 1) : 1;
  }, [grnUomOptions, grnForm.uom_name]);

  const grnComputedBaseQty = useMemo(
    () => Math.max(0, Math.floor(Number(grnForm.uom_qty || 0) * selectedGrnUomConv)),
    [grnForm.uom_qty, selectedGrnUomConv]
  );

  const subStoreLocations = useMemo(
    () => locations.filter((l) => l.code !== 'main_store'),
    [locations]
  );

  const filteredItems = useMemo(() => {
    const q = stockSearch.trim().toLowerCase();
    return items.filter((it) => {
      const iType = it.item_type || (it.category === 'medicine' ? 'medicine' : 'non_medicine');
      if (stockTypeFilter !== 'all' && iType !== stockTypeFilter) return false;
      if (!q) return true;
      return `${it.code} ${it.name} ${it.generic_name || ''} ${it.brand_name || ''} ${it.category}`
        .toLowerCase()
        .includes(q);
    });
  }, [items, stockSearch, stockTypeFilter]);

  const filteredBatches = useMemo(() => {
    const q = stockSearch.trim().toLowerCase();
    return batches.filter((b) => {
      const iType = b.item_type || (b.category === 'medicine' ? 'medicine' : 'non_medicine');
      if (stockTypeFilter !== 'all' && iType !== stockTypeFilter) return false;
      if (!q) return true;
      return `${b.batch_number} ${b.item_code} ${b.item_name} ${b.generic_name || ''} ${b.brand_name || ''} ${b.location}`
        .toLowerCase()
        .includes(q);
    });
  }, [batches, stockSearch, stockTypeFilter]);

  const filteredExpiryAlerts = useMemo(() => {
    if (expiryBandFilter === 'all') return expiryAlerts;
    return expiryAlerts.filter((a) => a.alert_band === expiryBandFilter);
  }, [expiryAlerts, expiryBandFilter]);

  const brandsByMaster = useMemo(() => {
    const map = new Map<number, InventoryBrandSku[]>();
    for (const b of brands) {
      const mId = Number(b.master_id);
      if (!map.has(mId)) map.set(mId, []);
      map.get(mId)!.push(b);
    }
    return map;
  }, [brands]);

  const stockByItemMap = useMemo(() => {
    const map = new Map<number, StoreItem>();
    for (const it of items) map.set(it.id, it);
    return map;
  }, [items]);

  function handleSelectGrnBrand(brandIdStr: string) {
    const b = brands.find((x) => String(x.id) === brandIdStr);
    if (!b) {
      setGrnForm((p) => ({ ...p, brand_sku_id: brandIdStr }));
      return;
    }
    const defaultUom = b.uoms?.find((u) => u.is_purchase_default) || b.uoms?.[0];
    setGrnForm((p) => ({
      ...p,
      brand_sku_id: brandIdStr,
      item_id: b.store_item_id ? String(b.store_item_id) : '',
      uom_name: defaultUom?.uom_name || b.base_uom || 'Unit',
      unit_cost: String(b.default_unit_cost ?? 0.5),
      unit_selling_price: String(b.default_selling_price ?? 0),
      expiry_date: Number(b.requires_expiry ?? 1) === 1 ? p.expiry_date || '2027-09-30' : '',
    }));
  }

  async function handleSaveMasterOrBrand(e: React.FormEvent) {
    e.preventDefault();
    try {
      const uomsPayload: Array<{ uom_name: string; conversion_to_base: number; is_purchase_default?: boolean }> = [];
      const packName = masterForm.pack_uom_name.trim();
      const packConv = Math.floor(Number(masterForm.pack_conversion || 0));
      if (packName && packConv > 1) {
        uomsPayload.push({ uom_name: packName, conversion_to_base: packConv, is_purchase_default: true });
      }

      if (regMode === 'attach_brand') {
        const res = await apiFetch<{ skuCode: string; brandName: string }>('/api/inventory/brands', {
          method: 'POST',
          body: JSON.stringify({
            master_id: Number(masterForm.existing_master_id),
            brand_name: masterForm.brand_name.trim(),
            sku_code: masterForm.sku_code.trim().toUpperCase(),
            manufacturer: masterForm.manufacturer.trim() || undefined,
            barcode: masterForm.barcode.trim() || undefined,
            category_name: masterForm.category_name.trim() || 'General',
            default_unit_cost: Number(masterForm.default_unit_cost || 0),
            default_selling_price: Number(masterForm.default_selling_price || 0),
            uoms: uomsPayload,
          }),
        });
        onNotify(`Attached brand ${res.brandName} (${res.skuCode}) to generic master`, 'success');
      } else {
        const res = await apiFetch<{ skuCode: string; genericName: string }>('/api/inventory/masters', {
          method: 'POST',
          body: JSON.stringify({
            item_type: masterForm.item_type,
            generic_name: masterForm.generic_name.trim(),
            strength: masterForm.item_type === 'medicine' ? masterForm.strength.trim() : undefined,
            dosage_form_or_spec: masterForm.dosage_form_or_spec.trim(),
            sub_category: masterForm.sub_category,
            base_uom: masterForm.base_uom.trim(),
            reorder_level: Number(masterForm.reorder_level || 20),
            requires_expiry: masterForm.item_type === 'medicine' ? true : masterForm.requires_expiry,
            brand_name: masterForm.brand_name.trim(),
            sku_code: masterForm.sku_code.trim().toUpperCase(),
            manufacturer: masterForm.manufacturer.trim() || undefined,
            barcode: masterForm.barcode.trim() || undefined,
            category_name: masterForm.category_name.trim() || 'General',
            default_unit_cost: Number(masterForm.default_unit_cost || 0),
            default_selling_price:
              masterForm.item_type === 'medicine' ? Number(masterForm.default_selling_price || 0) : 0,
            uoms: uomsPayload,
            notes: masterForm.notes.trim() || undefined,
          }),
        });
        onNotify(`Registered ${res.genericName} (${res.skuCode}) in 3-tier catalog`, 'success');
      }

      setShowMasterModal(false);
      setMasterForm((p) => ({
        ...p,
        generic_name: '',
        strength: '',
        brand_name: '',
        sku_code: '',
        manufacturer: '',
        barcode: '',
        notes: '',
      }));
      loadStore();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleReceiveGrn(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await apiFetch<{ grnNumber: string; baseQty: number; location: string }>('/api/store/grn', {
        method: 'POST',
        body: JSON.stringify({
          supplier_name: grnForm.supplier_name.trim(),
          invoice_ref: grnForm.invoice_ref.trim() || undefined,
          brand_sku_id: grnForm.brand_sku_id ? Number(grnForm.brand_sku_id) : undefined,
          item_id: grnForm.item_id ? Number(grnForm.item_id) : undefined,
          batch_number: grnForm.batch_number.trim(),
          expiry_date: grnForm.expiry_date.trim() ? grnForm.expiry_date.trim() : null,
          uom_name: grnForm.uom_name || undefined,
          uom_qty: Number(grnForm.uom_qty),
          unit_cost: Number(grnForm.unit_cost),
          unit_selling_price: Number(grnForm.unit_selling_price || 0),
          destination_location: grnForm.destination_location,
          notes: grnForm.notes.trim() || undefined,
        }),
      });
      onNotify(
        `Recorded ${res.grnNumber} (+${res.baseQty} base units for ${res.location.replace('_', ' ')}). Stock is released once Finance approves the GRV.`,
        'success'
      );
      setGrnForm((p) => ({
        ...p,
        supplier_name: '',
        invoice_ref: '',
        batch_number: '',
        notes: '',
      }));
      loadStore();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleCreateRequisition(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await apiFetch<{ reqNumber: string }>('/api/store/requisitions', {
        method: 'POST',
        body: JSON.stringify({
          to_location: reqForm.to_location,
          item_id: Number(reqForm.item_id),
          requested_qty: Number(reqForm.requested_qty),
          notes: reqForm.notes.trim() || undefined,
        }),
      });
      onNotify(`Requisition ${res.reqNumber} submitted to Main Store`, 'success');
      setReqForm((p) => ({ ...p, notes: '' }));
      loadStore();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleIssueRequisition(reqId: number) {
    try {
      const res = await apiFetch<{ fefoTransfers: Array<{ item: string; issued: number; batches: string[] }> }>(
        `/api/store/requisitions/${reqId}/issue`,
        { method: 'POST' }
      );
      const summary = res.fefoTransfers.map((t) => `${t.item}: ${t.batches.join(', ')}`).join(' · ');
      onNotify(`Issued via FEFO (${summary})`, 'success');
      loadStore();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleLogConsumption(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await apiFetch<{ consumptionNumber: string; totalCost: number }>('/api/store/consumptions', {
        method: 'POST',
        body: JSON.stringify({
          location_code: consumeForm.location_code,
          item_id: Number(consumeForm.item_id),
          quantity: Number(consumeForm.quantity),
          department_note: consumeForm.department_note.trim() || undefined,
        }),
      });
      onNotify(`Logged usage ${res.consumptionNumber} (${cur()}${Number(res.totalCost).toFixed(2)} COGS)`, 'success');
      setConsumeForm((p) => ({ ...p, department_note: '' }));
      loadStore();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleBlockBatch(e: React.FormEvent) {
    e.preventDefault();
    if (!blockTarget) return;
    try {
      await apiFetch(`/api/store/batches/${blockTarget.id}/block`, {
        method: 'POST',
        body: JSON.stringify({ reason: blockReason }),
      });
      onNotify(`Batch ${blockTarget.batch_number} quarantined & blocked from FEFO dispensing`, 'success');
      setBlockTarget(null);
      setBlockReason('');
      loadStore();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  function exportReportCsv() {
    if (!reportsData) return;
    let headers: string[] = [];
    let rows: Array<Array<string | number>> = [];

    if (reportTab === 'balance' || reportTab === 'valuation') {
      headers = ['Generic Master', 'Type', 'Brand', 'SKU', 'Batch', 'Location', 'Expiry', 'Qty On Hand', 'Unit Cost', 'Selling Price', 'Cost Value', 'Retail Value'];
      rows = reportsData.stockBalance.map((r) => [
        r.generic_name,
        r.item_type,
        r.brand_name,
        r.sku_code,
        r.batch_number,
        r.location,
        r.expiry_date || 'No Expiry',
        r.qty_on_hand,
        Number(r.unit_cost).toFixed(2),
        Number(r.unit_selling_price).toFixed(2),
        Number(r.cost_value).toFixed(2),
        Number(r.retail_value).toFixed(2),
      ]);
    } else if (reportTab === 'expiry') {
      headers = ['Band', 'Days Left', 'Generic', 'Brand', 'Batch', 'Location', 'Expiry Date', 'Qty', 'Cost Value'];
      rows = reportsData.expiryReport.rows.map((r) => [
        r.alert_band,
        r.days_left,
        r.generic_name,
        r.brand_name,
        r.batch_number,
        r.location,
        r.expiry_date || '',
        r.qty_on_hand,
        Number(r.cost_value).toFixed(2),
      ]);
    } else {
      headers = ['Ref', 'Department', 'Item Code', 'Item Name', 'Batch', 'Qty', 'Unit Cost', 'Total Cost', 'Logged By', 'Date', 'Notes'];
      rows = reportsData.departmentalConsumption.rows.map((c) => [
        c.consumption_number,
        c.location_name || c.location_code,
        c.item_code || '',
        c.item_name || '',
        c.batch_number || '',
        c.quantity,
        Number(c.unit_cost).toFixed(2),
        Number(c.total_cost).toFixed(2),
        c.consumed_by_name || '',
        c.consumed_at,
        c.department_note || '',
      ]);
    }

    const csv = [headers, ...rows].map((line) => line.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `inventory-${reportTab}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const pendingReqCount = requisitions.filter((r) => r.status === 'pending').length;
  const expiredCount = expiryAlerts.filter((a) => a.alert_band === 'expired').length;
  const totalUnitsAllLocations = items.reduce((s, it) => s + Number(it.total_qty || 0), 0);
  const lowStockCount = items.filter((it) => Number(it.total_qty || 0) <= Number(it.reorder_level || 0)).length;

  return (
    <div className="space-y-5">
      {/* Top KPI Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="bg-white border border-slate-200 rounded-lg px-4 py-3">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Generic Masters (Tier 1)</div>
          <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900">{masters.length}</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg px-4 py-3">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Brand SKUs (Tier 2)</div>
          <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900">{brands.length || items.length}</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg px-4 py-3">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Total Base Units</div>
          <div className="mt-1 text-xl font-bold font-mono tabular-nums text-teal-800">{totalUnitsAllLocations}</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg px-4 py-3">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Low Stock / Reorder</div>
          <div className={`mt-1 text-xl font-bold font-mono tabular-nums ${lowStockCount > 0 ? 'text-amber-700' : 'text-slate-900'}`}>
            {lowStockCount}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg px-4 py-3">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Expiry Horizon (≤90d)</div>
          <div className={`mt-1 text-xl font-bold font-mono tabular-nums ${expiredCount > 0 ? 'text-red-700' : 'text-slate-900'}`}>
            {expiryAlerts.length}
          </div>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
          <button
            type="button"
            onClick={() => setSubTab('stock')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'stock' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Boxes className="w-3.5 h-3.5" />
            <span>Stock &amp; Batches ({items.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('catalog')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'catalog' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            <span>Catalog &amp; Brands ({masters.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('grn')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'grn' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <PackagePlus className="w-3.5 h-3.5" />
            <span>Receive Goods / GRN ({grns.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('transfers')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'transfers' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <ArrowRightLeft className="w-3.5 h-3.5" />
            <span>Transfers &amp; Usage ({pendingReqCount} pending)</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('expiry')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'expiry' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <ShieldAlert className={`w-3.5 h-3.5 ${expiredCount > 0 ? 'text-red-700' : ''}`} />
            <span>Expiry Horizon ({expiryAlerts.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('reports')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'reports' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <BarChart3 className="w-3.5 h-3.5" />
            <span>Inventory Reports</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('counts')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'counts' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <span>Stock Counts</span>
          </button>
        </div>

        {canCreateMaster && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setRegMode('new_master');
                setShowMasterModal(true);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Register Item / Brand</span>
            </button>
          </div>
        )}
      </div>

      {subTab === 'counts' && (
        <StockCountPanel user={user} onNotify={onNotify} locations={locations.map((l) => ({ code: l.code, name: l.name }))} />
      )}

      {/* 1. STOCK LEVELS & BATCHES */}
      {subTab === 'stock' && (
        <div className="space-y-5">
          <div className="bg-white border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[220px] max-w-sm">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                value={stockSearch}
                onChange={(e) => setStockSearch(e.target.value)}
                placeholder="Filter by generic, brand, SKU, batch, or location..."
                className="w-full pl-9 pr-3 py-1.5 text-xs border border-slate-300 rounded-md"
              />
            </div>
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md text-xs">
              {(
                [
                  { id: 'all', label: 'All Items' },
                  { id: 'medicine', label: 'Medicines' },
                  { id: 'non_medicine', label: 'Non-Medicines & Supplies' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setStockTypeFilter(opt.id)}
                  className={`px-2.5 py-1 rounded font-medium whitespace-nowrap ${
                    stockTypeFilter === opt.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50/70">
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Multi-Location Inventory Matrix (Main Store &amp; Clinical Sub-Stores)
              </h3>
              <span className="text-xs text-slate-500">FEFO deducts earliest valid expiry batch automatically</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-4">SKU &amp; Item (Generic · Brand)</th>
                    <th className="py-2.5 px-3">Type</th>
                    <th className="py-2.5 px-3 text-right">Main Store</th>
                    <th className="py-2.5 px-3 text-right">Dispensary</th>
                    <th className="py-2.5 px-3 text-right">Lab</th>
                    <th className="py-2.5 px-3 text-right">Ward / Nursing</th>
                    <th className="py-2.5 px-3 text-right">Dental / EMG</th>
                    <th className="py-2.5 px-3 text-right">Reorder At</th>
                    <th className="py-2.5 px-3">Earliest Expiry</th>
                    {canCreateReq && <th className="py-2.5 px-4 text-right">Restock</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {filteredItems.map((it) => {
                    const lowTotal = it.total_qty <= it.reorder_level;
                    const wardNur = Number(it.ward_qty || 0) + Number(it.nursing_qty || 0);
                    const denEmg = Number(it.dental_qty || 0) + Number(it.emg_qty || 0) + Number(it.other_dept_qty || 0);
                    const iType = it.item_type || (it.category === 'medicine' ? 'medicine' : 'non_medicine');
                    return (
                      <tr key={it.id} className="hover:bg-slate-50/70">
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-900">{it.name}</div>
                          <div className="font-mono text-slate-500">
                            {it.code} · {it.generic_name || it.name}
                            {it.brand_name ? ` (${it.brand_name})` : ''} · {it.unit}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-slate-600 whitespace-nowrap">
                          <span className={iType === 'medicine' ? 'text-teal-800 font-medium' : 'text-sky-800 font-medium'}>
                            {iType === 'medicine' ? 'Medicine' : `Non-Med (${it.category})`}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-900 font-semibold">
                          {it.main_store_qty}
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-teal-800 font-semibold">
                          {it.dispensary_qty}
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-sky-800 font-semibold">
                          {it.lab_qty}
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-700">{wardNur}</td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-700">{denEmg}</td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-500">
                          {it.reorder_level}
                          {lowTotal && <span className="ml-1.5 text-red-700 font-semibold">LOW</span>}
                        </td>
                        <td className="py-3 px-3 font-mono text-slate-700 tabular-nums whitespace-nowrap">
                          {it.earliest_expiry || (it.requires_expiry === 0 ? 'No Expiry' : '—')}
                        </td>
                        {canCreateReq && (
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => {
                                setReqForm({
                                  to_location:
                                    it.category === 'reagent'
                                      ? 'lab'
                                      : it.category === 'consumable'
                                        ? 'nursing'
                                        : 'dispensary',
                                  item_id: String(it.id),
                                  requested_qty: '50',
                                  notes: `Restock ${it.code}`,
                                });
                                setSubTab('transfers');
                              }}
                              className="px-2.5 py-1 text-xs font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded whitespace-nowrap"
                            >
                              Transfer
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Tier 3 Batch Ledger */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-5 py-3 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between">
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Tier 3 Stock Batches (Per-Batch Independent Cost &amp; Selling Pricing)
              </h3>
              <span className="font-mono text-xs text-slate-500 tabular-nums">{filteredBatches.length} batch(es)</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-4">Batch No</th>
                    <th className="py-2.5 px-4">Generic Master → Brand</th>
                    <th className="py-2.5 px-3">Location</th>
                    <th className="py-2.5 px-3">Expiry</th>
                    <th className="py-2.5 px-3 text-right">Unit Cost</th>
                    <th className="py-2.5 px-3 text-right">Unit Selling</th>
                    <th className="py-2.5 px-3 text-right">Qty On Hand</th>
                    <th className="py-2.5 px-3">Status</th>
                    {canManageExpiry && <th className="py-2.5 px-4 text-right">Control</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {filteredBatches.map((b) => (
                    <tr key={b.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-4 font-mono font-semibold text-slate-900">{b.batch_number}</td>
                      <td className="py-2.5 px-4">
                        <div className="font-medium text-slate-900">{b.generic_name || b.item_name}</div>
                        <div className="font-mono text-[11px] text-slate-500">
                          {b.brand_name || b.item_name} · {b.item_code}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-mono capitalize text-slate-600">{b.location.replace('_', ' ')}</td>
                      <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">
                        {b.expiry_date || <span className="text-slate-400">No Expiry</span>}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                        {cur()}{Number(b.unit_cost || 0).toFixed(2)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                        {b.item_type === 'non_medicine' || b.category === 'consumable'
                          ? 'Internal'
                          : `${cur()}${Number(b.effective_selling_price ?? b.unit_selling_price ?? 0).toFixed(2)}`}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold">{b.qty_on_hand}</td>
                      <td className="py-2.5 px-3">
                        <span className={b.status === 'blocked_expired' ? 'text-red-700 font-semibold' : 'text-emerald-700 font-medium'}>
                          {b.status === 'blocked_expired' ? `Quarantined (${b.block_reason || 'Expired'})` : 'Active'}
                        </span>
                      </td>
                      {canManageExpiry && (
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          {b.status === 'active' && (
                            <button
                              type="button"
                              onClick={() => setBlockTarget(b)}
                              className="px-2.5 py-1 text-xs font-medium text-red-700 border border-red-200 hover:bg-red-50 rounded"
                            >
                              Block Batch
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* 2. 3-TIER CATALOG & BRAND HIERARCHY */}
      {subTab === 'catalog' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900">
                3-Tier Catalog: Generic Item Master (Tier 1) → Brand SKUs &amp; Pack UoMs (Tier 2)
              </h3>
              <p className="text-xs text-slate-500">
                Doctors prescribe at the Generic Master level; Storekeepers receive and Pharmacy dispenses at exact Brand &amp; Batch level.
              </p>
            </div>
            {canCreateMaster && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setRegMode('attach_brand');
                    setMasterForm((p) => ({
                      ...p,
                      existing_master_id: masters[0] ? String(masters[0].id) : '',
                    }));
                    setShowMasterModal(true);
                  }}
                  className="px-3 py-1.5 text-xs font-medium text-teal-800 border border-teal-300 hover:bg-teal-50 rounded whitespace-nowrap"
                >
                  + Attach Brand to Generic
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setRegMode('new_master');
                    setShowMasterModal(true);
                  }}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap"
                >
                  + New Generic Master
                </button>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4">
            {masters.map((m) => {
              const childBrands = brandsByMaster.get(m.id) || [];
              return (
                <div key={m.id} className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-5 py-3 bg-slate-50/70 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="font-mono font-bold text-slate-900">{m.master_code}</span>
                      <span className="font-semibold text-slate-900 text-sm">{m.generic_name}</span>
                      <span className={m.item_type === 'medicine' ? 'text-teal-800 font-semibold' : 'text-sky-800 font-semibold'}>
                        {m.item_type === 'medicine' ? 'Medicine' : 'Non-Medicine'} · {m.sub_category}
                      </span>
                      <span className="text-slate-500">
                        Spec: {m.dosage_form_or_spec} · Base UoM: {m.base_uom}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 font-mono text-slate-600 tabular-nums">
                      <span>Reorder ≤ {m.reorder_level}</span>
                      <span>Expiry: {m.requires_expiry ? 'Mandatory' : 'Optional'}</span>
                      {canCreateMaster && (
                        <button
                          type="button"
                          onClick={() => {
                            setRegMode('attach_brand');
                            setMasterForm((p) => ({
                              ...p,
                              existing_master_id: String(m.id),
                              item_type: m.item_type,
                              base_uom: m.base_uom,
                            }));
                            setShowMasterModal(true);
                          }}
                          className="font-sans text-xs font-medium text-teal-700 hover:underline"
                        >
                          + Add Brand
                        </button>
                      )}
                    </div>
                  </div>

                  {childBrands.length === 0 ? (
                    <div className="px-5 py-3 text-xs text-slate-500">No commercial brands linked yet.</div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-100 text-slate-500">
                            <th className="py-2 px-5">SKU Code</th>
                            <th className="py-2 px-3">Brand / Commercial Name</th>
                            <th className="py-2 px-3">Manufacturer</th>
                            <th className="py-2 px-3">UoM Pack Conversions</th>
                            <th className="py-2 px-3 text-right">Default Cost</th>
                            <th className="py-2 px-3 text-right">Default Selling</th>
                            <th className="py-2 px-5 text-right">Total Active Stock</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {childBrands.map((b) => {
                            const si = b.store_item_id ? stockByItemMap.get(b.store_item_id) : undefined;
                            const uomText = (b.uoms || [])
                              .map((u) => (u.conversion_to_base === 1 ? `1 ${u.uom_name}` : `1 ${u.uom_name} = ${u.conversion_to_base} ${m.base_uom}`))
                              .join(' · ');
                            return (
                              <tr key={b.id} className="hover:bg-slate-50/70">
                                <td className="py-2.5 px-5 font-mono font-semibold text-slate-900">{b.sku_code}</td>
                                <td className="py-2.5 px-3 font-medium text-slate-900">{b.brand_name}</td>
                                <td className="py-2.5 px-3 text-slate-600">{b.manufacturer || '—'}</td>
                                <td className="py-2.5 px-3 font-mono text-slate-600">{uomText || `1 ${m.base_uom}`}</td>
                                <td className="py-2.5 px-3 text-right font-mono tabular-nums">{cur()}{Number(b.default_unit_cost || 0).toFixed(2)}</td>
                                <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                                  {m.item_type === 'non_medicine' ? 'Internal' : `${cur()}${Number(b.default_selling_price || 0).toFixed(2)}`}
                                </td>
                                <td className="py-2.5 px-5 text-right font-mono tabular-nums font-semibold text-teal-800">
                                  {si ? `${si.total_qty} (Disp ${si.dispensary_qty})` : '0'}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 3. RECEIVE GOODS (GRN WITH MULTI-UOM & PER-BATCH COST/PRICE) */}
      {subTab === 'grn' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {canReceiveGrn && (
            <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-5 self-start">
              <h3 className="font-display text-sm font-semibold text-slate-900 mb-1">
                Goods Received Note (GRN · Tier 3 Batch Entry)
              </h3>
              <p className="text-xs text-slate-500 mb-4">
                Each delivery creates a new batch record preserving its own cost and selling price without overwriting older batches.
              </p>
              <form onSubmit={handleReceiveGrn} className="space-y-3 text-xs">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Supplier / Distributor *</label>
                    <input
                      required
                      value={grnForm.supplier_name}
                      onChange={(e) => setGrnForm({ ...grnForm, supplier_name: e.target.value })}
                      placeholder="e.g. MedCore Wholesale"
                      className="w-full px-3 py-2 border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Supplier Invoice Ref</label>
                    <input
                      value={grnForm.invoice_ref}
                      onChange={(e) => setGrnForm({ ...grnForm, invoice_ref: e.target.value })}
                      placeholder="SUP-2026-991"
                      className="w-full px-3 py-2 font-mono border border-slate-300 rounded-md"
                    />
                  </div>
                </div>

                <div>
                  <label className="block font-medium text-slate-700 mb-1">Generic Master → Brand / SKU *</label>
                  <select
                    required
                    value={grnForm.brand_sku_id}
                    onChange={(e) => handleSelectGrnBrand(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-md bg-white"
                  >
                    {brands.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.generic_name} → {b.brand_name} ({b.sku_code}) · [{b.item_type === 'non_medicine' ? 'Non-Med' : 'Medicine'}]
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Batch / Lot Number *</label>
                    <input
                      required
                      value={grnForm.batch_number}
                      onChange={(e) => setGrnForm({ ...grnForm, batch_number: e.target.value })}
                      placeholder="BCH-2026-NEW"
                      className="w-full px-3 py-2 font-mono border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">
                      Expiry Date {grnRequiresExpiry ? '*' : '(Optional)'}
                    </label>
                    <input
                      type="date"
                      required={grnRequiresExpiry}
                      value={grnForm.expiry_date}
                      onChange={(e) => setGrnForm({ ...grnForm, expiry_date: e.target.value })}
                      className="w-full px-3 py-2 font-mono border border-slate-300 rounded-md"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Receive UoM</label>
                    <select
                      value={grnForm.uom_name}
                      onChange={(e) => setGrnForm({ ...grnForm, uom_name: e.target.value })}
                      className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
                    >
                      {grnUomOptions.map((u) => (
                        <option key={u.uom_name} value={u.uom_name}>
                          {u.uom_name} (×{u.conversion_to_base})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Pack Qty *</label>
                    <input
                      type="number"
                      min={1}
                      required
                      value={grnForm.uom_qty}
                      onChange={(e) => setGrnForm({ ...grnForm, uom_qty: e.target.value })}
                      className="w-full px-2.5 py-2 font-mono border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Base Units</label>
                    <div className="px-2.5 py-2 font-mono font-bold text-teal-800 bg-slate-50 border border-slate-200 rounded-md tabular-nums">
                      = {grnComputedBaseQty} {selectedGrnBrand?.base_uom || 'units'}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Base Unit Cost ($) *</label>
                    <input
                      type="number"
                      step="0.01"
                      min={0}
                      required
                      value={grnForm.unit_cost}
                      onChange={(e) => setGrnForm({ ...grnForm, unit_cost: e.target.value })}
                      className="w-full px-2.5 py-2 font-mono border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Batch Selling Price ($)</label>
                    <input
                      type="number"
                      step="0.01"
                      min={0}
                      disabled={selectedGrnBrand?.item_type === 'non_medicine'}
                      value={selectedGrnBrand?.item_type === 'non_medicine' ? '0' : grnForm.unit_selling_price}
                      onChange={(e) => setGrnForm({ ...grnForm, unit_selling_price: e.target.value })}
                      className="w-full px-2.5 py-2 font-mono border border-slate-300 rounded-md disabled:bg-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Receive Into</label>
                    <select
                      value={grnForm.destination_location}
                      onChange={(e) => setGrnForm({ ...grnForm, destination_location: e.target.value })}
                      className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
                    >
                      {locations.map((loc) => (
                        <option key={loc.code} value={loc.code}>
                          {loc.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <button
                  type="submit"
                  className="w-full px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md"
                >
                  Post GRN &amp; Create Batch ({grnComputedBaseQty} Base Units)
                </button>
              </form>
            </div>
          )}

          <div className={`${canReceiveGrn ? 'lg:col-span-7' : 'lg:col-span-12'} bg-white border border-slate-200 rounded-lg overflow-hidden`}>
            <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70">
              <h3 className="font-display text-sm font-semibold text-slate-900">Goods Receipt Notes (GRN Ledger)</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-4">GRN No</th>
                    <th className="py-2.5 px-4">Supplier &amp; Invoice Ref</th>
                    <th className="py-2.5 px-4 text-right">Total Cost</th>
                    <th className="py-2.5 px-4">Received By</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {grns.map((g) => (
                    <tr key={g.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-mono font-semibold text-slate-900">{g.grn_number}</td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900">{g.supplier_name}</div>
                        <div className="font-mono text-slate-500">{g.invoice_ref || g.notes || 'Direct delivery'}</div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold">
                        {cur()}{Number(g.total_cost).toFixed(2)}
                      </td>
                      <td className="py-3 px-4 text-slate-600">
                        <div>{g.received_by_name || 'Storekeeper'}</div>
                        <div className="font-mono text-[11px] text-slate-400">{g.received_at}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* 4. MULTI-LOCATION FEFO TRANSFERS & DEPARTMENT CONSUMPTION */}
      {subTab === 'transfers' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {canCreateReq && (
              <div className="lg:col-span-4 bg-white border border-slate-200 rounded-lg p-5 self-start">
                <h3 className="font-display text-sm font-semibold text-slate-900 mb-4 flex items-center gap-2">
                  <ClipboardList className="w-4 h-4 text-teal-700" />
                  <span>Transfer Stock from Main Store (FEFO)</span>
                </h3>
                <form onSubmit={handleCreateRequisition} className="space-y-3 text-xs">
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Destination Sub-Store *</label>
                    <select
                      value={reqForm.to_location}
                      onChange={(e) => setReqForm({ ...reqForm, to_location: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-md bg-white"
                    >
                      {subStoreLocations.map((loc) => (
                        <option key={loc.code} value={loc.code}>
                          {loc.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Item *</label>
                    <select
                      required
                      value={reqForm.item_id}
                      onChange={(e) => setReqForm({ ...reqForm, item_id: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-md bg-white"
                    >
                      {items.map((it) => (
                        <option key={it.id} value={it.id}>
                          {it.name} (Main Store: {it.main_store_qty})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Requested Base Qty *</label>
                    <input
                      type="number"
                      min={1}
                      required
                      value={reqForm.requested_qty}
                      onChange={(e) => setReqForm({ ...reqForm, requested_qty: e.target.value })}
                      className="w-full px-3 py-2 font-mono border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Notes</label>
                    <input
                      value={reqForm.notes}
                      onChange={(e) => setReqForm({ ...reqForm, notes: e.target.value })}
                      placeholder="Department replenishment request"
                      className="w-full px-3 py-2 border border-slate-300 rounded-md"
                    />
                  </div>
                  <button
                    type="submit"
                    className="w-full px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md"
                  >
                    Submit Transfer Requisition
                  </button>
                </form>
              </div>
            )}

            <div className={`${canCreateReq ? 'lg:col-span-8' : 'lg:col-span-12'} bg-white border border-slate-200 rounded-lg overflow-hidden`}>
              <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70">
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  Sub-Store Transfer Requisitions &amp; FEFO Fulfilment
                </h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                      <th className="py-2.5 px-4">Req No</th>
                      <th className="py-2.5 px-4">Destination</th>
                      <th className="py-2.5 px-4">Items Requested</th>
                      <th className="py-2.5 px-4">Status</th>
                      {canIssueReq && <th className="py-2.5 px-4 text-right">FEFO Issue</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {requisitions.map((r) => (
                      <tr key={r.id} className="hover:bg-slate-50/70">
                        <td className="py-3 px-4 font-mono font-semibold text-slate-900">
                          <div>{r.req_number}</div>
                          <div className="text-[11px] font-normal text-slate-500">{r.requested_by_name}</div>
                        </td>
                        <td className="py-3 px-4 font-mono capitalize text-slate-700">{r.to_location.replace('_', ' ')}</td>
                        <td className="py-3 px-4">
                          {r.items?.map((ri) => (
                            <div key={ri.id} className="font-medium text-slate-900">
                              {ri.item_name} — Req {ri.requested_qty} {ri.unit}
                              {r.status === 'issued' && <span className="text-emerald-700 font-mono"> (Issued {ri.issued_qty})</span>}
                            </div>
                          ))}
                          {r.notes && <div className="text-slate-500 mt-0.5">{r.notes}</div>}
                        </td>
                        <td className="py-3 px-4 capitalize">
                          <span className={r.status === 'issued' ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                            {r.status}
                          </span>
                          {r.issued_by_name && <div className="text-[11px] text-slate-400">by {r.issued_by_name}</div>}
                        </td>
                        {canIssueReq && (
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            {r.status === 'pending' && (
                              <button
                                type="button"
                                onClick={() => handleIssueRequisition(r.id)}
                                className="px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap"
                              >
                                Issue (FEFO)
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Departmental Consumption Logger */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {canLogConsumption && (
              <div className="lg:col-span-4 bg-white border border-slate-200 rounded-lg p-5 self-start">
                <h3 className="font-display text-sm font-semibold text-slate-900 mb-4 flex items-center gap-2">
                  <PackageMinus className="w-4 h-4 text-sky-700" />
                  <span>Log Departmental Consumption</span>
                </h3>
                <form onSubmit={handleLogConsumption} className="space-y-3 text-xs">
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Clinical Department / Sub-Store *</label>
                    <select
                      value={consumeForm.location_code}
                      onChange={(e) => setConsumeForm({ ...consumeForm, location_code: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-md bg-white"
                    >
                      {subStoreLocations.map((loc) => (
                        <option key={loc.code} value={loc.code}>
                          {loc.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Consumed Item *</label>
                    <select
                      required
                      value={consumeForm.item_id}
                      onChange={(e) => setConsumeForm({ ...consumeForm, item_id: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-md bg-white"
                    >
                      {items.map((it) => {
                        const locQty = it.location_qtys?.[consumeForm.location_code] ?? 0;
                        return (
                          <option key={it.id} value={it.id}>
                            {it.name} (In {consumeForm.location_code}: {locQty})
                          </option>
                        );
                      })}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Quantity Used *</label>
                    <input
                      type="number"
                      min={1}
                      required
                      value={consumeForm.quantity}
                      onChange={(e) => setConsumeForm({ ...consumeForm, quantity: e.target.value })}
                      className="w-full px-3 py-2 font-mono border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Usage Note</label>
                    <input
                      value={consumeForm.department_note}
                      onChange={(e) => setConsumeForm({ ...consumeForm, department_note: e.target.value })}
                      placeholder="e.g. Dressing trolley / OPD procedure room"
                      className="w-full px-3 py-2 border border-slate-300 rounded-md"
                    />
                  </div>
                  <button
                    type="submit"
                    className="w-full px-4 py-2 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded-md"
                  >
                    Record Consumption &amp; Post Expense
                  </button>
                </form>
              </div>
            )}

            <div className={`${canLogConsumption ? 'lg:col-span-8' : 'lg:col-span-12'} bg-white border border-slate-200 rounded-lg overflow-hidden`}>
              <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70">
                <h3 className="font-display text-sm font-semibold text-slate-900">Departmental Consumption Ledger</h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                      <th className="py-2.5 px-4">Ref</th>
                      <th className="py-2.5 px-4">Department</th>
                      <th className="py-2.5 px-4">Item &amp; Batch</th>
                      <th className="py-2.5 px-3 text-right">Qty Used</th>
                      <th className="py-2.5 px-4 text-right">Cost Value</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {consumptions.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-8 text-center text-slate-500">
                          No department consumption events recorded yet.
                        </td>
                      </tr>
                    ) : (
                      consumptions.map((c) => (
                        <tr key={c.id} className="hover:bg-slate-50/70">
                          <td className="py-3 px-4 font-mono font-semibold text-slate-900">
                            <div>{c.consumption_number}</div>
                            <div className="text-[11px] font-normal text-slate-400">{c.consumed_at}</div>
                          </td>
                          <td className="py-3 px-4">
                            <div className="font-medium text-slate-900">{c.location_name || c.location_code}</div>
                            <div className="text-[11px] text-slate-500">{c.consumed_by_name || 'Staff'}</div>
                          </td>
                          <td className="py-3 px-4">
                            <div className="font-medium text-slate-900">{c.item_name}</div>
                            <div className="font-mono text-[11px] text-slate-500">
                              {c.batch_number ? `Batch ${c.batch_number}` : ''} {c.department_note ? `· ${c.department_note}` : ''}
                            </div>
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums font-semibold">
                            {c.quantity} {c.unit}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                            {cur()}{Number(c.total_cost || 0).toFixed(2)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 5. EXPIRY HORIZON MONITOR (EXPIRED / 30d / 60d / 90d) */}
      {subTab === 'expiry' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-700" />
                <span>Expiry Horizon Monitor (Expired · ≤30d · ≤60d · ≤90d)</span>
              </h3>
              <p className="text-xs text-slate-500">
                Non-expiry consumables are excluded automatically. Expired batches are blocked from FEFO picking.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md text-xs">
              {(
                [
                  { id: 'all', label: `All (${expiryAlerts.length})` },
                  { id: 'expired', label: `Expired (${expiryAlerts.filter((a) => a.alert_band === 'expired').length})` },
                  { id: 'critical_30d', label: `≤30d (${expiryAlerts.filter((a) => a.alert_band === 'critical_30d').length})` },
                  { id: 'warning_60d', label: `≤60d (${expiryAlerts.filter((a) => a.alert_band === 'warning_60d').length})` },
                  { id: 'watch_90d', label: `≤90d (${expiryAlerts.filter((a) => a.alert_band === 'watch_90d').length})` },
                ] as const
              ).map((b) => (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => setExpiryBandFilter(b.id)}
                  className={`px-2.5 py-1 rounded font-medium whitespace-nowrap ${
                    expiryBandFilter === b.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {b.label}
                </button>
              ))}
            </div>
          </div>

          {filteredExpiryAlerts.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500">No batches match this expiry horizon filter.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-4">Risk Band</th>
                    <th className="py-2.5 px-4">Batch &amp; Item</th>
                    <th className="py-2.5 px-4">Location</th>
                    <th className="py-2.5 px-4">Expiry Date</th>
                    <th className="py-2.5 px-4 text-right">Qty at Risk</th>
                    {canManageExpiry && <th className="py-2.5 px-4 text-right">Quarantine Action</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {filteredExpiryAlerts.map((a) => (
                    <tr key={a.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-semibold whitespace-nowrap">
                        <span
                          className={
                            a.alert_band === 'expired'
                              ? 'text-red-700'
                              : a.alert_band === 'critical_30d'
                                ? 'text-amber-700'
                                : a.alert_band === 'warning_60d'
                                  ? 'text-orange-700'
                                  : 'text-sky-700'
                          }
                        >
                          {a.alert_band === 'expired'
                            ? 'EXPIRED'
                            : a.alert_band === 'critical_30d'
                              ? 'Critical ≤ 30d'
                              : a.alert_band === 'warning_60d'
                                ? 'Warning ≤ 60d'
                                : 'Watch ≤ 90d'}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900">{a.generic_name || a.item_name}</div>
                        <div className="font-mono text-slate-500">
                          {a.batch_number} {a.brand_name ? `· ${a.brand_name}` : ''}
                        </div>
                      </td>
                      <td className="py-3 px-4 font-mono capitalize text-slate-600">{a.location.replace('_', ' ')}</td>
                      <td className="py-3 px-4 font-mono font-semibold tabular-nums">{a.expiry_date || '—'}</td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold">
                        {a.qty_on_hand} {a.unit}
                      </td>
                      {canManageExpiry && (
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              setBlockTarget(a);
                              setBlockReason(a.alert_band === 'expired' ? 'Expired stock quarantined from floor' : '');
                            }}
                            className="px-3 py-1 text-xs font-medium text-red-700 border border-red-200 hover:bg-red-50 rounded"
                          >
                            Quarantine / Block
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* 6. INVENTORY REPORTS (4 REQUIRED REPORTS + CSV EXPORT) */}
      {subTab === 'reports' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
              {(
                [
                  { id: 'balance', label: '1. Batch & Brand Stock Balance' },
                  { id: 'valuation', label: '2. Inventory Valuation (Cost vs Retail)' },
                  { id: 'expiry', label: '3. Near-Expiry & Expired (30/60/90d)' },
                  { id: 'consumption', label: '4. Departmental Consumption' },
                ] as const
              ).map((rt) => (
                <button
                  key={rt.id}
                  type="button"
                  onClick={() => setReportTab(rt.id)}
                  className={`px-3 py-1.5 rounded font-medium whitespace-nowrap ${
                    reportTab === rt.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {rt.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={reportLoc}
                onChange={(e) => setReportLoc(e.target.value)}
                className="px-2.5 py-1.5 border border-slate-300 rounded bg-white"
              >
                <option value="all">All Locations</option>
                {locations.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.name}
                  </option>
                ))}
              </select>
              <select
                value={reportType}
                onChange={(e) => setReportType(e.target.value)}
                className="px-2.5 py-1.5 border border-slate-300 rounded bg-white"
              >
                <option value="all">All Types</option>
                <option value="medicine">Medicines</option>
                <option value="non_medicine">Non-Medicines</option>
              </select>
              <input
                type="date"
                value={reportFrom}
                onChange={(e) => setReportFrom(e.target.value)}
                className="px-2 py-1.5 font-mono border border-slate-300 rounded"
              />
              <input
                type="date"
                value={reportTo}
                onChange={(e) => setReportTo(e.target.value)}
                className="px-2 py-1.5 font-mono border border-slate-300 rounded"
              />
              <button
                type="button"
                onClick={exportReportCsv}
                disabled={!reportsData}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50 font-medium text-slate-700 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export CSV</span>
              </button>
            </div>
          </div>

          {loadingReports || !reportsData ? (
            <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-sm text-slate-500">
              Computing 3-tier inventory reports...
            </div>
          ) : (
            <>
              {reportTab === 'balance' && (
                <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between">
                    <h3 className="font-display text-sm font-semibold text-slate-900">
                      Batch &amp; Brand Stock Balance Report (Generic → Brand → Batch → Unit Price)
                    </h3>
                    <span className="font-mono text-xs text-slate-500 tabular-nums">
                      {reportsData.stockBalance.length} batch row(s)
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-medium">
                          <th className="py-2.5 px-4">Generic Master</th>
                          <th className="py-2.5 px-3">Brand / SKU</th>
                          <th className="py-2.5 px-3">Batch No</th>
                          <th className="py-2.5 px-3">Location</th>
                          <th className="py-2.5 px-3">Expiry</th>
                          <th className="py-2.5 px-3 text-right">Qty</th>
                          <th className="py-2.5 px-3 text-right">Unit Cost</th>
                          <th className="py-2.5 px-4 text-right">Unit Selling Price</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {reportsData.stockBalance.map((r) => (
                          <tr key={r.batch_id} className="hover:bg-slate-50/70">
                            <td className="py-2.5 px-4 font-medium text-slate-900">{r.generic_name}</td>
                            <td className="py-2.5 px-3">
                              <div>{r.brand_name}</div>
                              <div className="font-mono text-[11px] text-slate-500">{r.sku_code}</div>
                            </td>
                            <td className="py-2.5 px-3 font-mono font-semibold">{r.batch_number}</td>
                            <td className="py-2.5 px-3 font-mono capitalize text-slate-600">{r.location.replace('_', ' ')}</td>
                            <td className="py-2.5 px-3 font-mono tabular-nums">{r.expiry_date || 'No Expiry'}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold">
                              {r.qty_on_hand} {r.base_uom}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{cur()}{Number(r.unit_cost).toFixed(2)}</td>
                            <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-teal-800">
                              {r.item_type === 'non_medicine' ? 'Internal' : `${cur()}${Number(r.unit_selling_price).toFixed(2)}`}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {reportTab === 'valuation' && (
                <div className="space-y-4">
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                    <div className="bg-white border border-slate-200 rounded-lg p-4">
                      <div className="text-[11px] font-medium text-slate-500 uppercase">Total Cost Valuation</div>
                      <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900">
                        {cur()}{reportsData.valuation.summary.totalCostValue.toFixed(2)}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1">
                        Med {cur()}{reportsData.valuation.summary.medicineCostValue.toFixed(2)} · Supplies {cur()}{reportsData.valuation.summary.nonMedCostValue.toFixed(2)}
                      </div>
                    </div>
                    <div className="bg-white border border-slate-200 rounded-lg p-4">
                      <div className="text-[11px] font-medium text-slate-500 uppercase">Medicine Retail Valuation</div>
                      <div className="mt-1 text-xl font-bold font-mono tabular-nums text-teal-800">
                        {cur()}{reportsData.valuation.summary.medicineRetailValue.toFixed(2)}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1">At batch-specific selling prices</div>
                    </div>
                    <div className="bg-white border border-slate-200 rounded-lg p-4">
                      <div className="text-[11px] font-medium text-slate-500 uppercase">Projected Gross Margin</div>
                      <div className="mt-1 text-xl font-bold font-mono tabular-nums text-emerald-700">
                        {cur()}{reportsData.valuation.summary.projectedMargin.toFixed(2)}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1">Medicine retail minus cost</div>
                    </div>
                    <div className="bg-white border border-slate-200 rounded-lg p-4">
                      <div className="text-[11px] font-medium text-slate-500 uppercase">Active Units / Batches</div>
                      <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900">
                        {reportsData.valuation.summary.totalUnits}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1">
                        Across {reportsData.valuation.summary.totalBatches} active batches
                      </div>
                    </div>
                  </div>

                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-5 py-3 border-b border-slate-200 bg-slate-50/70">
                      <h3 className="font-display text-sm font-semibold text-slate-900">Valuation by Store Location</h3>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-medium">
                            <th className="py-2.5 px-4">Location</th>
                            <th className="py-2.5 px-4 text-right">Units</th>
                            <th className="py-2.5 px-4 text-right">Cost Value</th>
                            <th className="py-2.5 px-4 text-right">Retail Value</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {reportsData.valuation.byLocation.map((loc) => (
                            <tr key={loc.location} className="hover:bg-slate-50/70">
                              <td className="py-2.5 px-4 font-mono capitalize font-semibold text-slate-900">
                                {loc.location.replace('_', ' ')}
                              </td>
                              <td className="py-2.5 px-4 text-right font-mono tabular-nums">{loc.units}</td>
                              <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold">{cur()}{loc.cost_value.toFixed(2)}</td>
                              <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-teal-800">
                                {cur()}{loc.retail_value.toFixed(2)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {reportTab === 'expiry' && (
                <div className="space-y-4">
                  <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                    <div className="bg-white border border-slate-200 rounded-lg p-3.5">
                      <div className="text-[11px] font-medium text-slate-500 uppercase">Expired</div>
                      <div className="mt-1 text-xl font-bold font-mono text-red-700">{reportsData.expiryReport.summary.expiredCount}</div>
                    </div>
                    <div className="bg-white border border-slate-200 rounded-lg p-3.5">
                      <div className="text-[11px] font-medium text-slate-500 uppercase">Critical ≤30d</div>
                      <div className="mt-1 text-xl font-bold font-mono text-amber-700">{reportsData.expiryReport.summary.critical30dCount}</div>
                    </div>
                    <div className="bg-white border border-slate-200 rounded-lg p-3.5">
                      <div className="text-[11px] font-medium text-slate-500 uppercase">Warning ≤60d</div>
                      <div className="mt-1 text-xl font-bold font-mono text-orange-700">{reportsData.expiryReport.summary.warning60dCount}</div>
                    </div>
                    <div className="bg-white border border-slate-200 rounded-lg p-3.5">
                      <div className="text-[11px] font-medium text-slate-500 uppercase">Watch ≤90d</div>
                      <div className="mt-1 text-xl font-bold font-mono text-sky-700">{reportsData.expiryReport.summary.watch90dCount}</div>
                    </div>
                    <div className="bg-white border border-slate-200 rounded-lg p-3.5">
                      <div className="text-[11px] font-medium text-slate-500 uppercase">Cost Value At Risk</div>
                      <div className="mt-1 text-xl font-bold font-mono text-slate-900">
                        {cur()}{reportsData.expiryReport.summary.valueAtRisk.toFixed(2)}
                      </div>
                    </div>
                  </div>

                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-medium">
                            <th className="py-2.5 px-4">Band</th>
                            <th className="py-2.5 px-3">Generic &amp; Brand</th>
                            <th className="py-2.5 px-3">Batch</th>
                            <th className="py-2.5 px-3">Location</th>
                            <th className="py-2.5 px-3">Expiry</th>
                            <th className="py-2.5 px-3 text-right">Days Left</th>
                            <th className="py-2.5 px-3 text-right">Qty</th>
                            <th className="py-2.5 px-4 text-right">Cost Value</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {reportsData.expiryReport.rows.map((r) => (
                            <tr key={r.batch_id} className="hover:bg-slate-50/70">
                              <td className="py-2.5 px-4 font-semibold uppercase text-[11px]">
                                <span
                                  className={
                                    r.alert_band === 'expired'
                                      ? 'text-red-700'
                                      : r.alert_band === 'critical_30d'
                                        ? 'text-amber-700'
                                        : r.alert_band === 'warning_60d'
                                          ? 'text-orange-700'
                                          : 'text-sky-700'
                                  }
                                >
                                  {r.alert_band.replace('_', ' ')}
                                </span>
                              </td>
                              <td className="py-2.5 px-3">
                                <div className="font-medium text-slate-900">{r.generic_name}</div>
                                <div className="font-mono text-[11px] text-slate-500">{r.brand_name}</div>
                              </td>
                              <td className="py-2.5 px-3 font-mono">{r.batch_number}</td>
                              <td className="py-2.5 px-3 font-mono capitalize">{r.location.replace('_', ' ')}</td>
                              <td className="py-2.5 px-3 font-mono tabular-nums">{r.expiry_date}</td>
                              <td className="py-2.5 px-3 text-right font-mono tabular-nums">{r.days_left}d</td>
                              <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold">{r.qty_on_hand}</td>
                              <td className="py-2.5 px-4 text-right font-mono tabular-nums">{cur()}{Number(r.cost_value).toFixed(2)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {reportTab === 'consumption' && (
                <div className="space-y-4">
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-5 py-3 border-b border-slate-200 bg-slate-50/70">
                      <h3 className="font-display text-sm font-semibold text-slate-900">Departmental Usage Summary</h3>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-medium">
                            <th className="py-2.5 px-4">Clinical Department</th>
                            <th className="py-2.5 px-4 text-right">Usage Events</th>
                            <th className="py-2.5 px-4 text-right">Units Consumed</th>
                            <th className="py-2.5 px-4 text-right">Total Cost ($)</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {reportsData.departmentalConsumption.byDepartment.length === 0 ? (
                            <tr>
                              <td colSpan={4} className="py-6 text-center text-slate-500">
                                No departmental consumption entries in selected period.
                              </td>
                            </tr>
                          ) : (
                            reportsData.departmentalConsumption.byDepartment.map((d) => (
                              <tr key={d.location_code} className="hover:bg-slate-50/70">
                                <td className="py-2.5 px-4 font-semibold text-slate-900">{d.location_name}</td>
                                <td className="py-2.5 px-4 text-right font-mono tabular-nums">{d.events}</td>
                                <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold">{d.total_units}</td>
                                <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                                  {cur()}{d.total_cost.toFixed(2)}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-5 py-3 border-b border-slate-200 bg-slate-50/70">
                      <h3 className="font-display text-sm font-semibold text-slate-900">Detailed Consumption &amp; Sub-Store Issue Lines</h3>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-medium">
                            <th className="py-2.5 px-4">Ref</th>
                            <th className="py-2.5 px-3">Department</th>
                            <th className="py-2.5 px-3">Item &amp; Batch</th>
                            <th className="py-2.5 px-3 text-right">Qty</th>
                            <th className="py-2.5 px-3 text-right">Cost Value</th>
                            <th className="py-2.5 px-4">Logged By</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {reportsData.departmentalConsumption.rows.map((c) => (
                            <tr key={c.id} className="hover:bg-slate-50/70">
                              <td className="py-2.5 px-4 font-mono font-semibold text-slate-900">{c.consumption_number}</td>
                              <td className="py-2.5 px-3">{c.location_name || c.location_code}</td>
                              <td className="py-2.5 px-3">
                                <div className="font-medium text-slate-900">{c.item_name}</div>
                                <div className="font-mono text-[11px] text-slate-500">
                                  {c.batch_number ? `Batch ${c.batch_number}` : ''} {c.department_note ? `· ${c.department_note}` : ''}
                                </div>
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono tabular-nums">{c.quantity} {c.unit}</td>
                              <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold">
                                {cur()}{Number(c.total_cost || 0).toFixed(2)}
                              </td>
                              <td className="py-2.5 px-4 text-slate-600">{c.consumed_by_name || 'Staff'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Register New Generic Master / Attach Brand Modal */}
      {showMasterModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-2xl w-full max-h-[92vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                3-Tier Inventory Registration
              </h3>
              <button type="button" onClick={() => setShowMasterModal(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSaveMasterOrBrand} className="p-6 space-y-4 text-xs">
              <div className="flex items-center gap-2 p-1 bg-slate-100 rounded-md w-fit">
                <button
                  type="button"
                  onClick={() => setRegMode('new_master')}
                  className={`px-3 py-1.5 rounded font-medium ${regMode === 'new_master' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'}`}
                >
                  New Generic Master + Brand
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setRegMode('attach_brand');
                    if (!masterForm.existing_master_id && masters[0]) {
                      setMasterForm((p) => ({ ...p, existing_master_id: String(masters[0].id) }));
                    }
                  }}
                  className={`px-3 py-1.5 rounded font-medium ${regMode === 'attach_brand' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'}`}
                >
                  Attach Brand to Existing Generic
                </button>
              </div>

              {regMode === 'attach_brand' ? (
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Select Existing Generic Master *</label>
                  <select
                    required
                    value={masterForm.existing_master_id}
                    onChange={(e) => {
                      const found = masters.find((m) => String(m.id) === e.target.value);
                      setMasterForm((p) => ({
                        ...p,
                        existing_master_id: e.target.value,
                        item_type: found?.item_type || p.item_type,
                        base_uom: found?.base_uom || p.base_uom,
                      }));
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-md bg-white"
                  >
                    {masters.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.master_code} — {m.generic_name} [{m.item_type}] ({m.base_uom})
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div className="space-y-3 p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">Item Category *</label>
                      <select
                        value={masterForm.item_type}
                        onChange={(e) => {
                          const t = e.target.value as 'medicine' | 'non_medicine';
                          setMasterForm((p) => ({
                            ...p,
                            item_type: t,
                            sub_category: t === 'medicine' ? 'prescription_only' : 'consumable',
                            dosage_form_or_spec: t === 'medicine' ? 'Tablet' : 'Piece',
                            base_uom: t === 'medicine' ? 'Tablet' : 'Piece',
                            requires_expiry: t === 'medicine',
                          }));
                        }}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                      >
                        <option value="medicine">Medicine (Syncs to Pharmacy &amp; Rx)</option>
                        <option value="non_medicine">Non-Medicine (Supplies / Reagents)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">
                        {masterForm.item_type === 'medicine' ? 'Generic Drug Name *' : 'Generic Supply Name *'}
                      </label>
                      <input
                        required
                        value={masterForm.generic_name}
                        onChange={(e) => setMasterForm({ ...masterForm, generic_name: e.target.value })}
                        placeholder={masterForm.item_type === 'medicine' ? 'e.g. Amoxicillin' : 'e.g. Latex Exam Gloves - Medium'}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                      />
                    </div>
                    {masterForm.item_type === 'medicine' ? (
                      <div>
                        <label className="block font-medium text-slate-700 mb-1">Strength *</label>
                        <input
                          required
                          value={masterForm.strength}
                          onChange={(e) => setMasterForm({ ...masterForm, strength: e.target.value })}
                          placeholder="e.g. 500mg"
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                        />
                      </div>
                    ) : (
                      <div>
                        <label className="block font-medium text-slate-700 mb-1">Supply Sub-Type</label>
                        <select
                          value={masterForm.sub_category}
                          onChange={(e) => setMasterForm({ ...masterForm, sub_category: e.target.value })}
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                        >
                          <option value="consumable">Clinical Consumable</option>
                          <option value="reagent">Lab Reagent</option>
                          <option value="device">Medical Device / Kit</option>
                        </select>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">
                        {masterForm.item_type === 'medicine' ? 'Dosage Form' : 'Specification'}
                      </label>
                      <input
                        required
                        value={masterForm.dosage_form_or_spec}
                        onChange={(e) => setMasterForm({ ...masterForm, dosage_form_or_spec: e.target.value })}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">Base UoM *</label>
                      <input
                        required
                        value={masterForm.base_uom}
                        onChange={(e) => setMasterForm({ ...masterForm, base_uom: e.target.value })}
                        placeholder="Capsule / Piece"
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">Reorder Alert</label>
                      <input
                        type="number"
                        min={0}
                        value={masterForm.reorder_level}
                        onChange={(e) => setMasterForm({ ...masterForm, reorder_level: e.target.value })}
                        className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded bg-white"
                      />
                    </div>
                    {masterForm.item_type === 'medicine' ? (
                      <div>
                        <label className="block font-medium text-slate-700 mb-1">Rx Classification</label>
                        <select
                          value={masterForm.sub_category}
                          onChange={(e) => setMasterForm({ ...masterForm, sub_category: e.target.value })}
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                        >
                          <option value="prescription_only">Rx Only</option>
                          <option value="otc">OTC</option>
                          <option value="controlled">Controlled</option>
                        </select>
                      </div>
                    ) : (
                      <label className="flex items-center gap-2 pt-5 cursor-pointer text-slate-700">
                        <input
                          type="checkbox"
                          checked={masterForm.requires_expiry}
                          onChange={(e) => setMasterForm({ ...masterForm, requires_expiry: e.target.checked })}
                        />
                        <span>Track Expiry</span>
                      </label>
                    )}
                  </div>
                </div>
              )}

              {/* Tier 2 Brand & Pack UoM */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Commercial Brand Name *</label>
                  <input
                    required
                    value={masterForm.brand_name}
                    onChange={(e) => setMasterForm({ ...masterForm, brand_name: e.target.value })}
                    placeholder="e.g. Trimox / SafeTouch"
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">SKU Code *</label>
                  <input
                    required
                    value={masterForm.sku_code}
                    onChange={(e) => setMasterForm({ ...masterForm, sku_code: e.target.value.toUpperCase() })}
                    placeholder="e.g. MED-AMOX-TRM"
                    className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Manufacturer</label>
                  <input
                    value={masterForm.manufacturer}
                    onChange={(e) => setMasterForm({ ...masterForm, manufacturer: e.target.value })}
                    placeholder="e.g. GSK / Ansell"
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Default Unit Cost ($) *</label>
                  <input
                    type="number"
                    step="0.01"
                    min={0}
                    required
                    value={masterForm.default_unit_cost}
                    onChange={(e) => setMasterForm({ ...masterForm, default_unit_cost: e.target.value })}
                    className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Default Selling Price ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    min={0}
                    disabled={masterForm.item_type === 'non_medicine'}
                    value={masterForm.item_type === 'non_medicine' ? '0' : masterForm.default_selling_price}
                    onChange={(e) => setMasterForm({ ...masterForm, default_selling_price: e.target.value })}
                    className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded disabled:bg-slate-100"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Purchase Pack UoM &amp; Factor</label>
                  <div className="grid grid-cols-2 gap-1.5">
                    <input
                      value={masterForm.pack_uom_name}
                      onChange={(e) => setMasterForm({ ...masterForm, pack_uom_name: e.target.value })}
                      placeholder="Box"
                      className="px-2 py-1.5 border border-slate-300 rounded"
                    />
                    <input
                      type="number"
                      min={1}
                      value={masterForm.pack_conversion}
                      onChange={(e) => setMasterForm({ ...masterForm, pack_conversion: e.target.value })}
                      title="Base units per pack"
                      className="px-2 py-1.5 font-mono border border-slate-300 rounded"
                    />
                  </div>
                </div>
              </div>

              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setShowMasterModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md">
                  {regMode === 'attach_brand' ? 'Attach Brand SKU' : 'Create Generic Master & Brand'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Quarantine / Block Batch Modal */}
      {blockTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Quarantine Batch · {blockTarget.batch_number}
              </h3>
              <button type="button" onClick={() => setBlockTarget(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleBlockBatch} className="p-6 space-y-4">
              <div className="text-xs text-slate-600">
                Item: <strong className="text-slate-900">{blockTarget.item_name}</strong> ({blockTarget.qty_on_hand} units, Exp {blockTarget.expiry_date || 'N/A'})
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Mandatory Quarantine Reason *</label>
                <textarea
                  required
                  rows={2}
                  value={blockReason}
                  onChange={(e) => setBlockReason(e.target.value)}
                  placeholder="e.g. Expired stock removed, damaged packaging, or supplier recall"
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                />
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setBlockTarget(null)} className="px-4 py-2 text-xs border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-red-700 hover:bg-red-800 rounded-md">
                  Confirm Quarantine
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
