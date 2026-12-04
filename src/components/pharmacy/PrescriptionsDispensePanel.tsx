import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Lock,
  PackagePlus,
  Printer,
  Search,
  Send,
  X,
} from 'lucide-react';
import { apiFetch } from '../../lib/api';
import { useRealtimeSync } from '../../lib/useRealtimeSync';
import type {
  FefoBatchOption,
  PharmacySettingsConfig,
  Prescription,
  PrescriptionItem,
  UserContext,
} from '../../types';
import type { PrintDocRequest } from '../PrintDocumentModal';

import { cur } from '../../lib/currency';
interface PrescriptionsDispensePanelProps {
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
  onPrintRequest: (req: PrintDocRequest) => void;
}

const DEFAULT_CFG: PharmacySettingsConfig = {
  taxRatePercent: 0,
  maxDiscountPercent: 15,
  allowWalkInOtcSales: true,
  requirePrescriptionForRxOnly: true,
  allowPartialDispensing: true,
  allowManualPriceOverride: false,
  allowReturnRestockOnlyIfGood: true,
  expiryAlertDays: 30,
  prescriptionValidityDays: 30,
  defaultPaperSize: 'A4',
  autoSendWalkInToCashier: true,
  clinicTagline: 'Licensed Outpatient & Retail Dispensary',
};

export const PrescriptionsDispensePanel: React.FC<PrescriptionsDispensePanelProps> = ({
  user,
  onNotify,
  onPrintRequest,
}) => {
  const [prescriptions, setPrescriptions] = useState<Prescription[]>([]);
  const [cfg, setCfg] = useState<PharmacySettingsConfig>(DEFAULT_CFG);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<string>('active_queue');
  const [rxTypeFilter, setRxTypeFilter] = useState<'ALL' | 'OUTPATIENT' | 'INPATIENT' | 'DISCHARGE'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedRxId, setSelectedRxId] = useState<number | null>(null);

  // Per-prescription item selection & quantities for billing ("Send to Cashier")
  const [checkedItems, setCheckedItems] = useState<Record<number, Record<number, boolean>>>({});
  const [billQtyDrafts, setBillQtyDrafts] = useState<Record<number, Record<number, string>>>({});
  const [selectedBatchByRxItem, setSelectedBatchByRxItem] = useState<Record<number, Record<number, number>>>({});
  const [externalMarkDrafts, setExternalMarkDrafts] = useState<Record<number, Record<number, boolean>>>({});
  const [discountDrafts, setDiscountDrafts] = useState<Record<number, string>>({});
  const [billNotesDrafts, setBillNotesDrafts] = useState<Record<number, string>>({});

  // Per-sale dispense quantity drafts & overrides
  const [dispenseQtyDrafts, setDispenseQtyDrafts] = useState<Record<number, Record<number, string>>>({});
  const [allergyOverrideReason, setAllergyOverrideReason] = useState<Record<number, string>>({});
  const [emergencyBypass, setEmergencyBypass] = useState<Record<number, boolean>>({});
  const [bypassReason, setBypassReason] = useState<Record<number, string>>({});
  const [submittingId, setSubmittingId] = useState<number | null>(null);

  // Store restock modal
  const [restockTarget, setRestockTarget] = useState<{ storeItemId: number; name: string } | null>(null);
  const [restockQty, setRestockQty] = useState('50');
  const [restockNotes, setRestockNotes] = useState('');

  const canDispense = user.permissions.includes('pharmacy.dispense');
  const canBypassGate = user.permissions.includes('payment.gate.bypass');
  const canRequestRestock = user.permissions.includes('store.requisition.create');

  const loadPrescriptions = useCallback(async () => {
    try {
      const [rxRes, cfgRes] = await Promise.all([
        apiFetch<{ prescriptions: Prescription[] }>('/api/pharmacy/prescriptions'),
        apiFetch<{ settings: PharmacySettingsConfig }>('/api/pharmacy/settings').catch(() => ({ settings: DEFAULT_CFG })),
      ]);
      setPrescriptions(rxRes.prescriptions);
      if (cfgRes?.settings) setCfg(cfgRes.settings);
      setSelectedRxId((prev) => {
        if (prev && rxRes.prescriptions.some((p) => p.id === prev)) return prev;
        return rxRes.prescriptions[0]?.id ?? null;
      });
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    loadPrescriptions();
  }, [loadPrescriptions]);

  useRealtimeSync(['pharmacy:updated', 'payment:confirmed', 'visit:updated', 'store:updated'], () => {
    loadPrescriptions();
  });

  const filteredPrescriptions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return prescriptions.filter((pr) => {
      const rxType = String(pr.prescription_type || 'OUTPATIENT').toUpperCase();
      if (rxTypeFilter !== 'ALL' && rxType !== rxTypeFilter) return false;
      if (statusFilter === 'active_queue') {
        if (['dispensed', 'cancelled', 'expired', 'discontinued'].includes(pr.status)) return false;
      } else if (statusFilter !== 'all') {
        if (pr.status !== statusFilter) return false;
      }
      if (!q) return true;
      const patientFull = `${pr.first_name} ${pr.last_name}`.toLowerCase();
      return (
        patientFull.includes(q) ||
        pr.mrn.toLowerCase().includes(q) ||
        (pr.prescription_number || `rx-${pr.id}`).toLowerCase().includes(q) ||
        pr.doctor_name.toLowerCase().includes(q) ||
        (pr.phone || '').toLowerCase().includes(q) ||
        (pr.ward_name || '').toLowerCase().includes(q) ||
        (pr.bed_number || '').toLowerCase().includes(q) ||
        (pr.admission_number || '').toLowerCase().includes(q)
      );
    });
  }, [prescriptions, statusFilter, rxTypeFilter, searchQuery]);

  const activeRx = useMemo(
    () => filteredPrescriptions.find((p) => p.id === selectedRxId) || filteredPrescriptions[0] || null,
    [filteredPrescriptions, selectedRxId]
  );

  // Helper: compute remaining / available-to-bill for an item
  function getItemAvailToBill(it: PrescriptionItem) {
    if (it.available_to_bill_qty !== undefined) return Math.max(0, Number(it.available_to_bill_qty));
    return Math.max(0, Number(it.quantity) - Number(it.dispensed_qty || 0) - Number(it.pending_billed_qty || 0));
  }

  function getChosenBatch(rxId: number, it: PrescriptionItem): FefoBatchOption | null {
    const batches = it.fefo_batches || [];
    if (batches.length === 0) return null;
    const chosenId = selectedBatchByRxItem[rxId]?.[it.id];
    if (chosenId) {
      const found = batches.find((b) => b.id === chosenId);
      if (found) return found;
    }
    return batches[0];
  }

  function getItemEffectiveStock(rxId: number, it: PrescriptionItem): number {
    const chosen = getChosenBatch(rxId, it);
    if (chosen) return Math.max(0, Number(chosen.qty_on_hand || 0));
    return Math.max(0, Number(it.stock_qty || 0));
  }

  function getItemEffectivePrice(pr: Prescription, it: PrescriptionItem): number {
    if (pr.patient_type === 'exempt') return 0;
    const chosen = getChosenBatch(pr.id, it);
    if (chosen) {
      return Number(chosen.effective_selling_price ?? chosen.unit_selling_price ?? it.unit_price ?? 0);
    }
    return Number(it.unit_price || 0);
  }

  function isItemChecked(rxId: number, it: PrescriptionItem): boolean {
    const availBill = getItemAvailToBill(it);
    if (availBill <= 0 || getItemEffectiveStock(rxId, it) <= 0) return false;
    const rxChecks = checkedItems[rxId];
    if (rxChecks && rxChecks[it.id] !== undefined) return rxChecks[it.id];
    return true;
  }

  function getItemBillQty(rxId: number, it: PrescriptionItem): number {
    const availBill = getItemAvailToBill(it);
    const maxSellable = Math.min(availBill, getItemEffectiveStock(rxId, it));
    const draft = billQtyDrafts[rxId]?.[it.id];
    if (draft !== undefined) {
      const parsed = Math.floor(Number(draft) || 0);
      return Math.max(0, Math.min(maxSellable, parsed));
    }
    return maxSellable;
  }

  function toggleAllItems(pr: Prescription, checked: boolean) {
    const map: Record<number, boolean> = {};
    for (const it of pr.items) {
      const availBill = getItemAvailToBill(it);
      map[it.id] = checked && availBill > 0 && getItemEffectiveStock(pr.id, it) > 0;
    }
    setCheckedItems((prev) => ({ ...prev, [pr.id]: map }));
  }

  async function handleSendToCashier(pr: Prescription) {
    const itemsPayload = pr.items
      .map((it) => {
        const markExt = Boolean(externalMarkDrafts[pr.id]?.[it.id]);
        const checked = isItemChecked(pr.id, it);
        const qty = checked && !markExt ? getItemBillQty(pr.id, it) : 0;
        const chosenBatch = getChosenBatch(pr.id, it);
        return {
          item_id: it.id,
          selected_qty: qty,
          mark_external: markExt,
          selected_batch_id: chosenBatch ? chosenBatch.id : undefined,
          selected_brand_sku_id: chosenBatch?.brand_sku_id ?? undefined,
        };
      })
      .filter((l) => l.selected_qty > 0 || l.mark_external);

    if (itemsPayload.length === 0) {
      onNotify('Select at least one in-stock medicine with quantity > 0 to send to Cashier.', 'error');
      return;
    }

    setSubmittingId(pr.id);
    try {
      const res = await apiFetch<{
        saleNumber?: string;
        invoiceNumber?: string | null;
        totalAmount?: number;
        status: string;
        allExternal?: boolean;
      }>(`/api/pharmacy/prescriptions/${pr.id}/send-to-cashier`, {
        method: 'POST',
        body: JSON.stringify({
          items: itemsPayload,
          discount_amount: Number(discountDrafts[pr.id] || 0),
          notes: billNotesDrafts[pr.id] || undefined,
          allow_partial_later: true,
        }),
      });
      if (res.allExternal) {
        onNotify(`${pr.prescription_number || `Rx #${pr.id}`}: marked for external purchase.`, 'success');
      } else {
        onNotify(
          `Bill ${res.saleNumber || ''} (${res.invoiceNumber}) sent to Cashier · ${cur()}${Number(res.totalAmount || 0).toFixed(2)}`,
          'success'
        );
      }
      setCheckedItems((prev) => {
        const next = { ...prev };
        delete next[pr.id];
        return next;
      });
      setBillQtyDrafts((prev) => {
        const next = { ...prev };
        delete next[pr.id];
        return next;
      });
      setSelectedBatchByRxItem((prev) => {
        const next = { ...prev };
        delete next[pr.id];
        return next;
      });
      loadPrescriptions();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmittingId(null);
    }
  }

  async function handleCancelUnpaidSale(saleId: number, saleNumber: string) {
    setSubmittingId(saleId);
    try {
      await apiFetch(`/api/pharmacy/sales/${saleId}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Cancelled at pharmacy counter prior to payment' }),
      });
      onNotify(`Unpaid bill ${saleNumber} cancelled. Prescription quantities released without stock deduction.`, 'success');
      loadPrescriptions();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmittingId(null);
    }
  }

  async function handleDispenseSale(pr: Prescription, saleId: number | null, completeVisit = false) {
    setSubmittingId(pr.id);
    try {
      const activeSale = saleId ? pr.sales?.find((s) => s.id === saleId) : null;
      const itemsPayload = activeSale?.items
        ? activeSale.items
            .map((si) => {
              const rem = Math.max(0, Number(si.quantity) - Number(si.dispensed_qty || 0));
              const draft = dispenseQtyDrafts[activeSale.id]?.[si.id];
              const qty = draft !== undefined ? Math.max(0, Math.min(rem, Math.floor(Number(draft) || 0))) : rem;
              return { sale_item_id: si.id, dispense_qty: qty };
            })
            .filter((x) => x.dispense_qty > 0)
        : pr.items
            .map((it) => {
              const rem = Math.max(0, Number(it.quantity) - Number(it.dispensed_qty || 0));
              const draft = dispenseQtyDrafts[pr.id]?.[it.id];
              const qty = draft !== undefined ? Math.max(0, Math.min(rem, Math.floor(Number(draft) || 0))) : rem;
              return { item_id: it.id, dispense_qty: qty };
            })
            .filter((x) => x.dispense_qty > 0);

      const endpoint = saleId ? `/api/pharmacy/sales/${saleId}/dispense` : `/api/pharmacy/dispense/${pr.id}`;
      const res = await apiFetch<{
        dispenseNumber: string;
        status: string;
        visitCompleted?: boolean;
        fefoAllocations?: Array<{ medicine: string; qty: number; batches: Array<{ batch: string; taken: number }> }>;
      }>(endpoint, {
        method: 'POST',
        body: JSON.stringify({
          overrideAllergyReason: allergyOverrideReason[pr.id]?.trim() || undefined,
          bypass_payment_gate: Boolean(emergencyBypass[pr.id]),
          bypass_reason: emergencyBypass[pr.id] ? bypassReason[pr.id] : undefined,
          complete_visit: completeVisit,
          items: itemsPayload,
        }),
      });
      const batchSummary = res.fefoAllocations
        ?.map((a) => `${a.medicine}: ${a.batches.map((b) => `${b.batch}(${b.taken})`).join('+')}`)
        .join('; ');
      onNotify(
        `${res.dispenseNumber} recorded (${res.status.replace('_', ' ')})${batchSummary ? ` · FEFO: ${batchSummary}` : ''}`,
        'success'
      );
      loadPrescriptions();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmittingId(null);
    }
  }

  async function handleSubmitRestock(e: React.FormEvent) {
    e.preventDefault();
    if (!restockTarget) return;
    try {
      const res = await apiFetch<{ reqNumber: string }>('/api/store/requisitions', {
        method: 'POST',
        body: JSON.stringify({
          to_location: 'dispensary',
          item_id: restockTarget.storeItemId,
          requested_qty: Number(restockQty),
          notes: restockNotes || `Dispensary restock request for ${restockTarget.name}`,
        }),
      });
      onNotify(`Requisition ${res.reqNumber} submitted to Main Store`, 'success');
      setRestockTarget(null);
      setRestockNotes('');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  function hasAllergyConflict(pr: Prescription): boolean {
    const words = (pr.allergies || '')
      .toLowerCase()
      .split(/[,;/\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 3 && s !== 'none' && s !== 'known' && s !== 'restricted');
    if (words.length === 0) return false;
    return pr.items.some((it) => {
      const g = it.generic_name.toLowerCase();
      return (
        words.some((w) => g.includes(w) || w.includes(g)) ||
        (words.some((w) => w.includes('penicillin')) && (g.includes('amoxicillin') || g.includes('ampicillin'))) ||
        (words.some((w) => w.includes('sulfa')) && g.includes('sulfamethoxazole'))
      );
    });
  }

  function statusTone(status: string): string {
    if (status === 'dispensed') return 'text-emerald-700 font-semibold';
    if (status === 'paid_ready_to_dispense') return 'text-teal-700 font-semibold';
    if (status === 'partial' || status === 'partially_dispensed') return 'text-sky-700 font-semibold';
    if (status === 'pending_payment') return 'text-amber-700 font-semibold';
    if (status === 'cancelled' || status === 'expired' || status === 'discontinued') return 'text-red-700 font-semibold';
    return 'text-slate-700 font-medium';
  }

  if (loading) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-sm text-slate-500">
        Loading outpatient, inpatient &amp; discharge prescriptions &amp; FEFO dispensary batches...
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Filter Toolbar */}
      <div className="bg-white border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="relative flex-1 min-w-[220px] max-w-sm">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search Rx #, MRN, ward/bed, patient, or physician..."
            className="w-full pl-9 pr-3 py-1.5 text-xs border border-slate-300 rounded-md"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md text-xs">
            {(
              [
                { key: 'ALL', label: 'All Types' },
                { key: 'OUTPATIENT', label: 'OPD' },
                { key: 'INPATIENT', label: 'Inpatient' },
                { key: 'DISCHARGE', label: 'Discharge' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.key}
                type="button"
                onClick={() => setRxTypeFilter(opt.key)}
                className={`px-2.5 py-1 rounded font-medium whitespace-nowrap transition-colors ${
                  rxTypeFilter === opt.key ? 'bg-teal-700 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md text-xs">
            {[
              { key: 'active_queue', label: 'Active Queue' },
              { key: 'awaiting_stock_check', label: 'New / Stock Check' },
              { key: 'pending_payment', label: 'Awaiting Cashier' },
              { key: 'paid_ready_to_dispense', label: 'Paid & Ready' },
              { key: 'partial', label: 'Partial' },
              { key: 'dispensed', label: 'Completed' },
              { key: 'discontinued', label: 'Discontinued' },
              { key: 'all', label: 'All' },
            ].map((opt) => (
              <button
                key={opt.key}
                type="button"
                onClick={() => setStatusFilter(opt.key)}
                className={`px-2.5 py-1 rounded font-medium whitespace-nowrap transition-colors ${
                  statusFilter === opt.key ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {filteredPrescriptions.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-sm text-slate-500">
          No prescriptions match the selected filter.
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
          {/* Left Queue Table */}
          <div className="xl:col-span-5 bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-900">Prescription Queue</span>
              <span className="font-mono text-slate-500 tabular-nums">{filteredPrescriptions.length} script(s)</span>
            </div>
            <div className="divide-y divide-slate-100 max-h-[760px] overflow-y-auto">
              {filteredPrescriptions.map((pr) => {
                const isSelected = activeRx?.id === pr.id;
                const totalPrescribed = pr.items.reduce((s, i) => s + Number(i.quantity || 0), 0);
                const totalDispensed = pr.items.reduce((s, i) => s + Number(i.dispensed_qty || 0), 0);
                const totalRemaining = Math.max(0, totalPrescribed - totalDispensed);
                return (
                  <button
                    key={pr.id}
                    type="button"
                    onClick={() => setSelectedRxId(pr.id)}
                    className={`w-full text-left px-4 py-3.5 transition-colors block ${
                      isSelected ? 'bg-teal-50/70' : 'hover:bg-slate-50/80'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2 text-xs">
                      <div className="font-mono font-semibold text-slate-900">
                        {pr.prescription_number || `RX-#${pr.id}`}
                        <span className="ml-1.5 font-sans text-[11px] font-semibold uppercase text-teal-800">
                          [{pr.prescription_type || 'OUTPATIENT'}]
                        </span>
                        {pr.visit_number ? <span className="text-slate-400 font-normal"> · {pr.visit_number}</span> : null}
                      </div>
                      <span className={`capitalize ${statusTone(pr.status)}`}>{pr.status.replace(/_/g, ' ')}</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-slate-900 truncate">
                        {pr.first_name} {pr.last_name}
                      </span>
                      <span className="font-mono text-slate-500 shrink-0">{pr.mrn}</span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500 truncate">
                      Dr. {pr.doctor_name} · {pr.doctor_department || pr.doctor_specialty || 'OPD'}
                      {pr.ward_name ? ` · ${pr.ward_name}${pr.bed_number ? ` (${pr.bed_number})` : ''}` : ''}
                    </div>
                    <div className="mt-1.5 flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500">
                      <span>{pr.items.length} med(s) · {pr.created_at.slice(0, 10)}</span>
                      <span>
                        Disp {totalDispensed}/{totalPrescribed} · Rem {totalRemaining}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Detail, Multi-Round Cashier Billing & FEFO Dispensing Workspace */}
          {activeRx && (
            <div className="xl:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden">
              {/* Patient & Prescriber Header */}
              <div className="p-5 border-b border-slate-200 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-mono font-bold text-slate-900 text-sm">
                        {activeRx.prescription_number || `RX-#${activeRx.id}`}
                      </span>
                      <span className="font-semibold uppercase text-teal-800">
                        {activeRx.prescription_type || 'OUTPATIENT'}
                      </span>
                      <span className="text-slate-300">·</span>
                      <span className="font-semibold text-slate-900 text-sm">
                        {activeRx.first_name} {activeRx.last_name}
                      </span>
                      <span className="font-mono text-slate-500">{activeRx.mrn}</span>
                      <span className="text-slate-300">·</span>
                      <span className="capitalize text-slate-600">{activeRx.patient_type}</span>
                    </div>
                    <div className="mt-1.5 text-xs text-slate-600 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span>
                        Prescribing Physician: <strong className="text-slate-900">{activeRx.doctor_name}</strong>
                        {activeRx.doctor_department ? ` · ${activeRx.doctor_department}` : ''}
                        {activeRx.doctor_license ? ` (Lic: ${activeRx.doctor_license})` : ''}
                      </span>
                      {(activeRx.ward_name || activeRx.admission_number) && (
                        <>
                          <span className="text-slate-300">|</span>
                          <span className="font-medium text-teal-900">
                            {activeRx.ward_name || 'Inpatient'}
                            {activeRx.room_number ? ` · Rm ${activeRx.room_number}` : ''}
                            {activeRx.bed_number ? ` · Bed ${activeRx.bed_number}` : ''}
                            {activeRx.admission_number ? ` (${activeRx.admission_number})` : ''}
                          </span>
                        </>
                      )}
                      {activeRx.diagnosis_text && (
                        <>
                          <span className="text-slate-300">|</span>
                          <span>
                            Dx: <strong className="text-slate-800">{activeRx.diagnosis_text}</strong>
                          </span>
                        </>
                      )}
                    </div>
                    <div className="mt-1 text-xs flex flex-wrap items-center gap-3">
                      <span
                        className={
                          activeRx.allergies && activeRx.allergies !== 'None known'
                            ? 'text-red-700 font-semibold inline-flex items-center gap-1'
                            : 'text-slate-500'
                        }
                      >
                        {activeRx.allergies && activeRx.allergies !== 'None known' && (
                          <AlertTriangle className="w-3.5 h-3.5" />
                        )}
                        Allergies: {activeRx.allergies || 'None known'}
                      </span>
                      {activeRx.expiry_date && (
                        <span className="font-mono text-slate-500">Valid until {activeRx.expiry_date}</span>
                      )}
                      <span className={`capitalize ${statusTone(activeRx.status)}`}>
                        {activeRx.status.replace(/_/g, ' ')}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        onPrintRequest({
                          type: 'pharmacy_prescription',
                          prescriptionId: activeRx.id,
                          mode: 'original',
                        })
                      }
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md whitespace-nowrap"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      <span>Print Rx (A4/A5)</span>
                    </button>
                    {activeRx.dispense_history && activeRx.dispense_history.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          onPrintRequest({
                            type: 'pharmacy_prescription',
                            prescriptionId: activeRx.id,
                            mode: 'dispense',
                          })
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-teal-800 border border-teal-300 hover:bg-teal-50 rounded-md whitespace-nowrap"
                      >
                        <ClipboardCheck className="w-3.5 h-3.5" />
                        <span>Dispense Record</span>
                      </button>
                    )}
                  </div>
                </div>

                {(activeRx.status === 'cancelled' || activeRx.status === 'discontinued') && (
                  <div className="p-3 bg-red-50 border border-red-200 rounded text-xs text-red-900">
                    <strong>
                      Prescription {activeRx.status === 'cancelled' ? 'Cancelled' : 'Discontinued'} by Clinician:
                    </strong>{' '}
                    {activeRx.discontinue_reason || activeRx.cancel_reason || 'Dispensing blocked.'}
                  </div>
                )}

                {activeRx.notes && (
                  <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded text-xs text-slate-700">
                    <span className="font-semibold text-slate-800">Doctor Instructions: </span>
                    {activeRx.notes}
                  </div>
                )}

                {hasAllergyConflict(activeRx) && !['dispensed', 'cancelled', 'discontinued'].includes(activeRx.status) && (
                  <div className="p-3 bg-red-50 border border-red-200 rounded text-xs space-y-2">
                    <div className="font-semibold text-red-800 flex items-center gap-1.5">
                      <AlertTriangle className="w-4 h-4" />
                      <span>Allergy Contraindication Detected — Mandatory Override Reason Required Before Dispensing</span>
                    </div>
                    <input
                      value={allergyOverrideReason[activeRx.id] || ''}
                      onChange={(e) => setAllergyOverrideReason({ ...allergyOverrideReason, [activeRx.id]: e.target.value })}
                      placeholder="Pharmacist / Prescriber clinical clearance note (min 5 chars)..."
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-red-300 rounded"
                    />
                  </div>
                )}
              </div>

              {/* Active Pending/Paid Pharmacy Sales Rounds for This Prescription */}
              {activeRx.sales && activeRx.sales.filter((s) => s.payment_status !== 'cancelled').length > 0 && (
                <div className="px-5 py-3.5 bg-slate-50/80 border-b border-slate-200 space-y-3">
                  <div className="text-xs font-semibold text-slate-800">Cashier Bills &amp; Dispense Rounds on This Prescription</div>
                  {activeRx.sales
                    .filter((s) => s.payment_status !== 'cancelled')
                    .map((sale) => {
                      const isPaid = sale.payment_status === 'paid' || activeRx.patient_type !== 'self-pay';
                      const isDone = sale.dispense_status === 'dispensed';
                      const bypassOk =
                        canBypassGate &&
                        Boolean(emergencyBypass[activeRx.id]) &&
                        (bypassReason[activeRx.id]?.trim().length ?? 0) >= 5;

                      return (
                        <div key={sale.id} className="bg-white border border-slate-200 rounded-md p-3.5 space-y-2.5 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2 font-mono">
                              <span className="font-bold text-slate-900">{sale.sale_number}</span>
                              {sale.invoice_number && <span className="text-slate-500">· {sale.invoice_number}</span>}
                              <span className="text-slate-900 font-semibold tabular-nums">{cur()}{Number(sale.total_amount).toFixed(2)}</span>
                              <span className="text-slate-300">·</span>
                              <span className={isPaid ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                                {sale.payment_status === 'paid'
                                  ? `Paid (${sale.payment_method || 'cleared'}${sale.receipt_number ? ` · ${sale.receipt_number}` : ''})`
                                  : 'Awaiting Cashier Payment'}
                              </span>
                              <span className="text-slate-300">·</span>
                              <span className={isDone ? 'text-emerald-700 font-semibold' : 'text-sky-700 font-medium capitalize'}>
                                {sale.dispense_status.replace(/_/g, ' ')}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              {sale.payment_status === 'paid' && (
                                <button
                                  type="button"
                                  onClick={() => onPrintRequest({ type: 'pharmacy_receipt', saleId: sale.id })}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded"
                                >
                                  <Printer className="w-3 h-3" />
                                  <span>Receipt</span>
                                </button>
                              )}
                              {sale.payment_status === 'pending_payment' && canDispense && (
                                <button
                                  type="button"
                                  disabled={submittingId === sale.id}
                                  onClick={() => handleCancelUnpaidSale(sale.id, sale.sale_number)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-700 border border-red-200 hover:bg-red-50 rounded"
                                >
                                  <Ban className="w-3 h-3" />
                                  <span>Cancel Unpaid Bill</span>
                                </button>
                              )}
                              {!isDone && canDispense && (isPaid || bypassOk) && !['cancelled', 'discontinued', 'expired'].includes(activeRx.status) && (
                                <>
                                  <button
                                    type="button"
                                    disabled={submittingId === activeRx.id}
                                    onClick={() => handleDispenseSale(activeRx, sale.id, false)}
                                    className="px-3 py-1 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap"
                                  >
                                    Confirm FEFO Dispense
                                  </button>
                                  <button
                                    type="button"
                                    disabled={submittingId === activeRx.id}
                                    onClick={() => handleDispenseSale(activeRx, sale.id, true)}
                                    className="px-3 py-1 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded whitespace-nowrap"
                                  >
                                    Dispense &amp; Close Visit
                                  </button>
                                </>
                              )}
                              {!isDone && !isPaid && !bypassOk && (
                                <span className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-slate-600 bg-slate-100 rounded">
                                  <Lock className="w-3 h-3" />
                                  <span>Cashier Gate Locked</span>
                                </span>
                              )}
                            </div>
                          </div>

                          {sale.items && sale.items.length > 0 && (
                            <div className="border-t border-slate-100 pt-2 space-y-1.5">
                              {sale.items.map((si) => {
                                const remInRound = Math.max(0, Number(si.quantity) - Number(si.dispensed_qty || 0));
                                const draftVal = dispenseQtyDrafts[sale.id]?.[si.id] ?? String(remInRound);
                                return (
                                  <div key={si.id} className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                    <div className="text-slate-700">
                                      <span className="font-medium text-slate-900">
                                        {si.generic_name}
                                        {si.brand_name ? ` (${si.brand_name})` : ''}
                                      </span>
                                      <span className="font-mono text-slate-500 ml-2">
                                        Billed {si.quantity} × {cur()}{Number(si.unit_price || 0).toFixed(2)} · Dispensed {si.dispensed_qty}
                                        {si.batch_number ? ` · Batch ${si.batch_number}` : ''}
                                      </span>
                                    </div>
                                    {!isDone && (isPaid || bypassOk) && remInRound > 0 && (
                                      <div className="flex items-center gap-1.5">
                                        <span className="text-slate-500">Dispense now:</span>
                                        <input
                                          type="number"
                                          min={0}
                                          max={remInRound}
                                          value={draftVal}
                                          onChange={(e) =>
                                            setDispenseQtyDrafts((prev) => ({
                                              ...prev,
                                              [sale.id]: { ...(prev[sale.id] || {}), [si.id]: e.target.value },
                                            }))
                                          }
                                          className="w-16 px-2 py-0.5 font-mono text-right border border-slate-300 rounded"
                                        />
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {!isPaid && !isDone && canBypassGate && (
                            <div className="pt-2 border-t border-amber-200 flex flex-wrap items-center gap-2">
                              <label className="inline-flex items-center gap-1.5 text-amber-900 font-medium cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={Boolean(emergencyBypass[activeRx.id])}
                                  onChange={(e) => setEmergencyBypass({ ...emergencyBypass, [activeRx.id]: e.target.checked })}
                                />
                                <span>Clinical payment-gate override</span>
                              </label>
                              {emergencyBypass[activeRx.id] && (
                                <input
                                  value={bypassReason[activeRx.id] || ''}
                                  onChange={(e) => setBypassReason({ ...bypassReason, [activeRx.id]: e.target.value })}
                                  placeholder="Mandatory emergency audit reason (min 5 chars)..."
                                  className="flex-1 min-w-[200px] px-2.5 py-1 text-xs border border-amber-300 rounded"
                                />
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>
              )}

              {/* Legacy Paid Rx Dispense Fallback (when no pharmacy_sales row exists yet) */}
              {(!activeRx.sales || activeRx.sales.filter((s) => s.payment_status !== 'cancelled').length === 0) &&
                activeRx.status === 'paid_ready_to_dispense' &&
                canDispense && (
                  <div className="px-5 py-3 bg-teal-50/70 border-b border-teal-200 flex items-center justify-between gap-3 text-xs">
                    <span className="font-medium text-teal-900">
                      Cleared prescription ready for atomic FEFO dispensing.
                    </span>
                    <button
                      type="button"
                      disabled={submittingId === activeRx.id}
                      onClick={() => handleDispenseSale(activeRx, null, false)}
                      className="px-3.5 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md"
                    >
                      Dispense Now (FEFO)
                    </button>
                  </div>
                )}

              {/* Prescribed Items Table & Multi-Round Selection Builder */}
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <th className="py-2.5 px-3 w-8">
                        <input
                          type="checkbox"
                          title="Select/deselect all billable items"
                          onChange={(e) => toggleAllItems(activeRx, e.target.checked)}
                        />
                      </th>
                      <th className="py-2.5 px-3">Medicine &amp; Regimen</th>
                      <th className="py-2.5 px-3 text-right">Rx / Disp / Rem</th>
                      <th className="py-2.5 px-3 text-right">FEFO Stock</th>
                      <th className="py-2.5 px-3 text-right">Bill Qty</th>
                      <th className="py-2.5 px-3 text-right">Subtotal</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {activeRx.items.map((it) => {
                      const availToBill = getItemAvailToBill(it);
                      const pendingBilled = Number(it.pending_billed_qty || 0);
                      const remainingTotal = Math.max(0, Number(it.quantity) - Number(it.dispensed_qty || 0));
                      const poolAvail = Number(it.stock_qty || 0);
                      const chosenBatch = getChosenBatch(activeRx.id, it);
                      const batchAvail = getItemEffectiveStock(activeRx.id, it);
                      const mainStoreReserve = Number(it.main_store_reserve_qty || 0);
                      const checked = isItemChecked(activeRx.id, it);
                      const markExt = Boolean(externalMarkDrafts[activeRx.id]?.[it.id]);
                      const billQty = checked && !markExt ? getItemBillQty(activeRx.id, it) : 0;
                      const unitPrice = getItemEffectivePrice(activeRx, it);
                      const lineSub = billQty * unitPrice;
                      const isRxActive = !['dispensed', 'cancelled', 'expired', 'discontinued'].includes(activeRx.status);

                      return (
                        <tr key={it.id} className="hover:bg-slate-50/70 align-top">
                          <td className="py-3 px-3">
                            <input
                              type="checkbox"
                              disabled={availToBill <= 0 || batchAvail <= 0 || !isRxActive}
                              checked={checked && !markExt}
                              onChange={(e) =>
                                setCheckedItems((prev) => ({
                                  ...prev,
                                  [activeRx.id]: { ...(prev[activeRx.id] || {}), [it.id]: e.target.checked },
                                }))
                              }
                            />
                          </td>
                          <td className="py-3 px-3">
                            <div className="font-semibold text-slate-900">
                              {it.medicine_name || `${it.generic_name} ${it.strength}`}
                            </div>
                            <div className="text-slate-600 mt-0.5">
                              {it.dosage} · {it.route || 'Oral'} · {it.frequency} × {it.duration_days}d
                              {it.instructions ? ` · ${it.instructions}` : ''}
                            </div>
                            {(it.start_at || it.prn_condition || it.stop_review_at) && (
                              <div className="font-mono text-[11px] text-teal-800 mt-0.5">
                                {it.start_at ? `Start ${it.start_at}` : ''}
                                {it.prn_condition ? ` · PRN: ${it.prn_condition}` : ''}
                                {it.stop_review_at ? ` · Review/Stop: ${it.stop_review_at}` : ''}
                              </div>
                            )}
                            {it.fefo_batches && it.fefo_batches.length > 0 && availToBill > 0 && isRxActive ? (
                              <div className="mt-1.5">
                                <label className="block text-[10px] font-medium uppercase tracking-wide text-slate-500 mb-0.5">
                                  Dispensary Brand &amp; Batch (Unit Price)
                                </label>
                                <select
                                  value={chosenBatch?.id ?? it.fefo_batches[0].id}
                                  onChange={(e) => {
                                    const bId = Number(e.target.value);
                                    setSelectedBatchByRxItem((prev) => ({
                                      ...prev,
                                      [activeRx.id]: { ...(prev[activeRx.id] || {}), [it.id]: bId },
                                    }));
                                  }}
                                  className="w-full max-w-md px-2 py-1 text-[11px] font-mono border border-slate-300 rounded bg-white text-slate-800"
                                >
                                  {it.fefo_batches.map((b) => {
                                    const bPrice =
                                      activeRx.patient_type === 'exempt'
                                        ? 0
                                        : Number(b.effective_selling_price ?? b.unit_selling_price ?? it.unit_price ?? 0);
                                    return (
                                      <option key={b.id} value={b.id}>
                                        {b.brand_name || it.brand_name || 'Generic'}
                                        {b.sku_code ? ` [${b.sku_code}]` : ''} · {b.batch_number} · Exp {b.expiry_date || 'No Exp'} · {b.qty_on_hand} avail · {cur()}{bPrice.toFixed(2)}/u
                                      </option>
                                    );
                                  })}
                                </select>
                              </div>
                            ) : (
                              it.fefo_batches &&
                              it.fefo_batches.length > 0 && (
                                <div className="font-mono text-[11px] text-slate-500 mt-1">
                                  FEFO:{' '}
                                  {it.fefo_batches
                                    .slice(0, 2)
                                    .map((b) => `${b.brand_name || 'Generic'} ${b.batch_number} (exp ${b.expiry_date || 'N/A'}: ${b.qty_on_hand})`)
                                    .join(' · ')}
                                </div>
                              )
                            )}
                            {pendingBilled > 0 && (
                              <div className="text-[11px] font-medium text-amber-700 mt-0.5 inline-flex items-center gap-1">
                                <Clock className="w-3 h-3" />
                                <span>{pendingBilled} unit(s) currently pending at Cashier</span>
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            <div className="text-slate-900 font-semibold">{it.quantity}</div>
                            <div className="text-emerald-700">Disp {it.dispensed_qty}</div>
                            <div className={remainingTotal > 0 ? 'text-amber-700' : 'text-slate-400'}>Rem {remainingTotal}</div>
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums">
                            <div className={poolAvail <= 0 ? 'text-red-700 font-semibold' : poolAvail < availToBill ? 'text-amber-700 font-semibold' : 'text-slate-900'}>
                              {chosenBatch ? `${batchAvail} / ${poolAvail}` : poolAvail}
                            </div>
                            <div className="text-[11px] text-slate-600 font-semibold">{cur()}{unitPrice.toFixed(2)}/u</div>
                            {mainStoreReserve > 0 && (
                              <div className="text-[10px] text-sky-700">Main Store: {mainStoreReserve}</div>
                            )}
                            {poolAvail < availToBill && it.store_item_id && canRequestRestock && (
                              <button
                                type="button"
                                onClick={() => setRestockTarget({ storeItemId: it.store_item_id!, name: it.generic_name })}
                                className="mt-1 inline-flex items-center gap-1 text-[11px] text-amber-800 hover:underline"
                              >
                                <PackagePlus className="w-3 h-3" />
                                <span>Restock</span>
                              </button>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right">
                            {availToBill > 0 && isRxActive ? (
                              <div className="space-y-1 flex flex-col items-end">
                                <input
                                  type="number"
                                  min={0}
                                  max={Math.min(availToBill, batchAvail)}
                                  disabled={!checked || markExt || batchAvail <= 0}
                                  value={checked && !markExt ? String(billQty) : '0'}
                                  onChange={(e) =>
                                    setBillQtyDrafts((prev) => ({
                                      ...prev,
                                      [activeRx.id]: { ...(prev[activeRx.id] || {}), [it.id]: e.target.value },
                                    }))
                                  }
                                  className="w-16 px-2 py-1 text-right font-mono border border-slate-300 rounded disabled:bg-slate-100"
                                />
                                <label className="inline-flex items-center gap-1 text-[11px] text-slate-500 cursor-pointer">
                                  <input
                                    type="checkbox"
                                    checked={markExt}
                                    onChange={(e) =>
                                      setExternalMarkDrafts((prev) => ({
                                        ...prev,
                                        [activeRx.id]: { ...(prev[activeRx.id] || {}), [it.id]: e.target.checked },
                                      }))
                                    }
                                  />
                                  <span>External</span>
                                </label>
                              </div>
                            ) : (
                              <span className="font-mono text-slate-400">
                                {remainingTotal === 0 ? (
                                  <span className="text-emerald-700 inline-flex items-center gap-1">
                                    <CheckCircle2 className="w-3 h-3" /> Done
                                  </span>
                                ) : (
                                  'Billed'
                                )}
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                            {cur()}{lineSub.toFixed(2)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Dynamic Selected-Items Billing Bar (Send to Cashier) */}
              {!['dispensed', 'cancelled', 'expired', 'discontinued'].includes(activeRx.status) &&
                activeRx.items.some((it) => getItemAvailToBill(it) > 0) &&
                canDispense && (
                  <div className="p-4 bg-slate-50 border-t border-slate-200 space-y-3 text-xs">
                    {(() => {
                      const subtotal = activeRx.items.reduce((sum, it) => {
                        if (!isItemChecked(activeRx.id, it) || externalMarkDrafts[activeRx.id]?.[it.id]) return sum;
                        const qty = getItemBillQty(activeRx.id, it);
                        const price = getItemEffectivePrice(activeRx, it);
                        return sum + qty * price;
                      }, 0);
                      const disc = Math.max(0, Number(discountDrafts[activeRx.id] || 0));
                      const taxable = Math.max(0, subtotal - disc);
                      const tax = (taxable * Number(cfg.taxRatePercent || 0)) / 100;
                      const grandTotal = taxable + tax;

                      return (
                        <div className="flex flex-wrap items-end justify-between gap-4">
                          <div className="flex flex-wrap items-center gap-3">
                            <div>
                              <label className="block text-[11px] text-slate-500 mb-1">
                                Discount ($) · max {cfg.maxDiscountPercent}%
                              </label>
                              <input
                                type="number"
                                step="0.01"
                                min={0}
                                value={discountDrafts[activeRx.id] || '0'}
                                onChange={(e) => setDiscountDrafts({ ...discountDrafts, [activeRx.id]: e.target.value })}
                                className="w-24 px-2.5 py-1.5 font-mono border border-slate-300 rounded bg-white"
                              />
                            </div>
                            <div className="min-w-[200px]">
                              <label className="block text-[11px] text-slate-500 mb-1">Pharmacist Note (Optional)</label>
                              <input
                                value={billNotesDrafts[activeRx.id] || ''}
                                onChange={(e) => setBillNotesDrafts({ ...billNotesDrafts, [activeRx.id]: e.target.value })}
                                placeholder="Partial fulfillment or counseling note..."
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-4">
                            <div className="text-right font-mono tabular-nums">
                              <div className="text-[11px] text-slate-500">
                                Sub {cur()}{subtotal.toFixed(2)} {cfg.taxRatePercent > 0 ? `· Tax ${cur()}${tax.toFixed(2)}` : ''}
                              </div>
                              <div className="text-base font-bold text-slate-900">{cur()}{grandTotal.toFixed(2)}</div>
                            </div>
                            <button
                              type="button"
                              disabled={submittingId === activeRx.id}
                              onClick={() => handleSendToCashier(activeRx)}
                              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded-md whitespace-nowrap disabled:opacity-50"
                            >
                              <Send className="w-3.5 h-3.5" />
                              <span>Send Selected to Cashier</span>
                            </button>
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}

              {/* Dispense Audit History on This Prescription */}
              {activeRx.dispense_history && activeRx.dispense_history.length > 0 && (
                <div className="p-4 border-t border-slate-200 space-y-2 text-xs">
                  <div className="font-semibold text-slate-800">Dispensing Audit History</div>
                  {activeRx.dispense_history.map((dh) => (
                    <div key={dh.id} className="p-2.5 bg-slate-50 border border-slate-200 rounded space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
                        <span className="font-semibold text-slate-900">{dh.dispense_number}</span>
                        <span className="text-slate-500">
                          Dispensed by {dh.dispensed_by_name} · {dh.dispensed_at}
                        </span>
                      </div>
                      {dh.items && dh.items.length > 0 && (
                        <div className="text-[11px] text-slate-600">
                          {dh.items
                            .map(
                              (di) =>
                                `${di.generic_name}: +${di.dispensed_now_qty} (rem ${di.remaining_qty}${di.batch_number ? `, batch ${di.batch_number}` : ''})`
                            )
                            .join(' · ')}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Dispensary Restock Requisition Modal */}
      {restockTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Request Restock · {restockTarget.name}
              </h3>
              <button onClick={() => setRestockTarget(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSubmitRestock} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Requested Quantity from Main Store *</label>
                <input
                  type="number"
                  min={1}
                  required
                  value={restockQty}
                  onChange={(e) => setRestockQty(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Notes</label>
                <input
                  value={restockNotes}
                  onChange={(e) => setRestockNotes(e.target.value)}
                  placeholder="Urgent dispensary replenishment"
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                />
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setRestockTarget(null)} className="px-4 py-2 text-xs border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md">
                  Send Requisition
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
