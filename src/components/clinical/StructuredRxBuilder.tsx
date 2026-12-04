import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Ban, Check, Edit3, Pill, Plus, Search, StopCircle, Trash2, X } from 'lucide-react';
import { ApiError, apiFetch } from '../../lib/api';
import type { Prescription, PrescriptionType } from '../../types';

import { cur } from '../../lib/currency';
export interface RxMedicineOption {
  id: number;
  code: string;
  medicine_name?: string | null;
  generic_name: string;
  brand_name?: string | null;
  strength: string;
  form?: string;
  stock_qty: number;
  dispensary_stock?: number;
  dispensary_stock_qty?: number;
  main_store_stock?: number;
  main_store_stock_qty?: number;
  unit_price: number;
}

export interface RxDraftItem {
  medicine_id: string;
  dosage: string;
  route: string;
  frequency: string;
  duration_days: string;
  quantity: string;
  instructions: string;
  start_at: string;
  prn_condition: string;
  stop_review_at: string;
}

const ROUTES = ['Oral', 'IV', 'IM', 'SC', 'Topical', 'Inhaled', 'Rectal', 'Ophthalmic', 'Otic'];
const FREQUENCIES = ['OD', 'BID', 'TID', 'QID', 'STAT', 'PRN', 'Q6H', 'Q8H', 'Q12H', 'HS'];

function makeDefaultRow(meds: RxMedicineOption[]): RxDraftItem {
  return {
    medicine_id: meds[0] ? String(meds[0].id) : '',
    dosage: '1 tablet',
    route: 'Oral',
    frequency: 'BID',
    duration_days: '5',
    quantity: '10',
    instructions: '',
    start_at: '',
    prn_condition: '',
    stop_review_at: '',
  };
}

interface StructuredRxBuilderProps {
  mode: 'opd' | 'ipd';
  visitId?: number | null;
  admissionId?: number | null;
  defaultType?: PrescriptionType;
  patientAllergies?: string | null;
  medCatalog: RxMedicineOption[];
  editingRx?: Prescription | null;
  onCancelEdit?: () => void;
  onCreated: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
  disabled?: boolean;
}

export const StructuredRxBuilder: React.FC<StructuredRxBuilderProps> = ({
  mode,
  visitId,
  admissionId,
  defaultType,
  patientAllergies,
  medCatalog,
  editingRx,
  onCancelEdit,
  onCreated,
  onNotify,
  disabled,
}) => {
  const [rxType, setRxType] = useState<PrescriptionType>(
    defaultType || (mode === 'ipd' ? 'INPATIENT' : 'OUTPATIENT')
  );
  const [syncToMar, setSyncToMar] = useState(true);
  const [medSearch, setMedSearch] = useState('');
  const [items, setItems] = useState<RxDraftItem[]>(() => [makeDefaultRow(medCatalog)]);
  const [notes, setNotes] = useState('');
  const [allergyOverride, setAllergyOverride] = useState('');
  const [duplicateOverride, setDuplicateOverride] = useState('');
  const [allergyRequired, setAllergyRequired] = useState(false);
  const [duplicateConflicts, setDuplicateConflicts] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (editingRx) {
      setRxType((editingRx.prescription_type as PrescriptionType) || (mode === 'ipd' ? 'INPATIENT' : 'OUTPATIENT'));
      setNotes(editingRx.notes || '');
      setItems(
        editingRx.items.map((it) => ({
          medicine_id: String(it.medicine_id),
          dosage: it.dosage || '1 tablet',
          route: it.route || 'Oral',
          frequency: it.frequency || 'BID',
          duration_days: String(it.duration_days || 5),
          quantity: String(it.quantity || 1),
          instructions: it.instructions || '',
          start_at: it.start_at || '',
          prn_condition: it.prn_condition || '',
          stop_review_at: it.stop_review_at || '',
        }))
      );
      setAllergyRequired(false);
      setDuplicateConflicts([]);
      return;
    }
    setRxType(defaultType || (mode === 'ipd' ? 'INPATIENT' : 'OUTPATIENT'));
  }, [editingRx, defaultType, mode]);

  useEffect(() => {
    if (!editingRx && medCatalog.length > 0) {
      setItems((prev) =>
        prev.map((row, idx) => (idx === 0 && !row.medicine_id ? { ...row, medicine_id: String(medCatalog[0].id) } : row))
      );
    }
  }, [medCatalog, editingRx]);

  const filteredCatalog = useMemo(() => {
    const q = medSearch.trim().toLowerCase();
    if (!q) return medCatalog;
    return medCatalog.filter((m) =>
      `${m.code} ${m.medicine_name || ''} ${m.generic_name} ${m.brand_name || ''} ${m.strength} ${m.form || ''}`
        .toLowerCase()
        .includes(q)
    );
  }, [medCatalog, medSearch]);

  const allergyTokens = useMemo(
    () =>
      (patientAllergies || '')
        .toLowerCase()
        .split(/[,;/\s]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 3 && s !== 'none' && s !== 'known' && s !== 'restricted'),
    [patientAllergies]
  );

  const liveAllergyWarnings = useMemo(
    () =>
      items
        .map((it) => medCatalog.find((m) => String(m.id) === it.medicine_id))
        .filter((med): med is RxMedicineOption => {
          if (!med || allergyTokens.length === 0) return false;
          const g = med.generic_name.toLowerCase();
          return (
            allergyTokens.some((tok) => g.includes(tok) || tok.includes(g)) ||
            (allergyTokens.some((t) => t.includes('penicillin')) && (g.includes('amoxicillin') || g.includes('ampicillin'))) ||
            (allergyTokens.some((t) => t.includes('sulfa')) && g.includes('sulfamethoxazole'))
          );
        }),
    [items, medCatalog, allergyTokens]
  );

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (disabled) return;
    if (!editingRx && !visitId && !admissionId) {
      onNotify('Select an active visit or inpatient admission before prescribing.', 'error');
      return;
    }
    const validItems = items.filter((it) => it.medicine_id && it.dosage.trim() && it.frequency.trim() && Number(it.quantity) > 0 && Number(it.duration_days) > 0);
    if (validItems.length !== items.length || validItems.length === 0) {
      onNotify('Every medication item requires an active medicine, dosage, frequency, duration (> 0 days), and positive quantity (> 0).', 'error');
      return;
    }

    const payload = {
      prescription_type: rxType,
      sync_to_mar: mode === 'ipd' && rxType === 'INPATIENT' ? syncToMar : false,
      notes: notes.trim() || undefined,
      overrideAllergyReason: allergyOverride.trim() || undefined,
      overrideDuplicateReason: duplicateOverride.trim() || undefined,
      items: validItems.map((it) => ({
        medicine_id: Number(it.medicine_id),
        dosage: it.dosage.trim(),
        route: it.route.trim() || 'Oral',
        frequency: it.frequency.trim(),
        duration_days: Number(it.duration_days),
        quantity: Number(it.quantity),
        instructions: it.instructions.trim() || undefined,
        start_at: it.start_at.trim() || undefined,
        prn_condition: it.prn_condition.trim() || undefined,
        stop_review_at: it.stop_review_at.trim() || undefined,
      })),
    };

    setSubmitting(true);
    try {
      if (editingRx) {
        await apiFetch(`/api/prescriptions/${editingRx.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        onNotify(`Prescription ${editingRx.prescription_number || `#${editingRx.id}`} updated`, 'success');
        onCancelEdit?.();
      } else {
        const endpoint =
          mode === 'ipd' && admissionId
            ? `/api/ipd/admissions/${admissionId}/prescriptions`
            : `/api/visits/${visitId}/orders/prescription`;
        const res = await apiFetch<{ id: number; prescriptionNumber?: string; marSyncedCount?: number }>(endpoint, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        const label = res.prescriptionNumber || `Rx #${res.id}`;
        const marMsg = res.marSyncedCount ? ` · ${res.marSyncedCount} order(s) synced to Ward MAR` : '';
        onNotify(`${rxType} e-Prescription ${label} (${validItems.length} item${validItems.length > 1 ? 's' : ''}) submitted to Pharmacy${marMsg}`, 'success');
        setNotes('');
        setAllergyOverride('');
        setDuplicateOverride('');
        setAllergyRequired(false);
        setDuplicateConflicts([]);
        setItems([makeDefaultRow(medCatalog)]);
      }
      onCreated();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        if (Array.isArray(err.data?.allergyConflicts)) {
          setAllergyRequired(true);
        }
        if (Array.isArray(err.data?.duplicateConflicts)) {
          setDuplicateConflicts(err.data.duplicateConflicts as string[]);
        }
      }
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-slate-800 inline-flex items-center gap-1.5">
            <Pill className="w-3.5 h-3.5 text-teal-700" />
            <span>{editingRx ? `Revise ${editingRx.prescription_number || `Rx #${editingRx.id}`}` : 'Structured e-Prescription Builder'}</span>
          </span>
          {!editingRx && (
            <div className="inline-flex border border-slate-300 rounded overflow-hidden">
              {(mode === 'ipd' ? (['INPATIENT', 'DISCHARGE'] as const) : (['OUTPATIENT', 'DISCHARGE'] as const)).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setRxType(t)}
                  className={`px-2.5 py-1 font-mono text-[11px] font-medium whitespace-nowrap ${
                    rxType === t ? 'bg-slate-900 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {t}
                </button>
              ))}
            </div>
          )}
          {mode === 'ipd' && rxType === 'INPATIENT' && !editingRx && (
            <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer ml-1">
              <input type="checkbox" checked={syncToMar} onChange={(e) => setSyncToMar(e.target.checked)} />
              <span>Auto-sync to Nurse MAR</span>
            </label>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-1/2 -translate-y-1/2" />
            <input
              value={medSearch}
              onChange={(e) => setMedSearch(e.target.value)}
              placeholder="Filter medicines..."
              className="pl-7 pr-2.5 py-1 text-xs border border-slate-300 rounded bg-white w-44"
            />
          </div>
          <button
            type="button"
            onClick={() => setItems((prev) => [...prev, makeDefaultRow(filteredCatalog.length > 0 ? filteredCatalog : medCatalog)])}
            className="inline-flex items-center gap-1 px-2.5 py-1 font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Item</span>
          </button>
          {editingRx && onCancelEdit && (
            <button
              type="button"
              onClick={onCancelEdit}
              className="px-2.5 py-1 font-medium text-slate-600 border border-slate-300 hover:bg-slate-50 rounded whitespace-nowrap"
            >
              Cancel Edit
            </button>
          )}
        </div>
      </div>

      {(liveAllergyWarnings.length > 0 || allergyRequired) && (
        <div className="p-2.5 bg-red-50 border border-red-200 rounded text-red-900 space-y-1.5">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
            <div>
              <strong>Allergy Conflict Alert:</strong> Documented allergies (<em>{patientAllergies || 'Recorded allergy'}</em>) may conflict with{' '}
              <strong>
                {liveAllergyWarnings.length > 0 ? liveAllergyWarnings.map((m) => m.generic_name).join(', ') : 'selected medicine'}
              </strong>
              .
            </div>
          </div>
          <input
            required
            minLength={5}
            value={allergyOverride}
            onChange={(e) => setAllergyOverride(e.target.value)}
            placeholder="Mandatory allergy override clinical justification (min 5 chars)..."
            className="w-full px-2.5 py-1.5 bg-white border border-red-300 rounded text-slate-900"
          />
        </div>
      )}

      {duplicateConflicts.length > 0 && (
        <div className="p-2.5 bg-amber-50 border border-amber-200 rounded text-amber-950 space-y-1.5">
          <div className="font-semibold flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
            <span>Duplicate Therapy / Active Overlap Detected</span>
          </div>
          <div className="text-[11px]">{duplicateConflicts.join(' · ')}</div>
          <input
            required
            minLength={5}
            value={duplicateOverride}
            onChange={(e) => setDuplicateOverride(e.target.value)}
            placeholder="Mandatory duplicate-therapy justification (min 5 chars)..."
            className="w-full px-2.5 py-1.5 bg-white border border-amber-300 rounded text-slate-900"
          />
        </div>
      )}

      <div className="space-y-2">
        {items.map((row, idx) => {
          const pickedMed = medCatalog.find((m) => String(m.id) === row.medicine_id);
          const availList = filteredCatalog.some((m) => String(m.id) === row.medicine_id) || !pickedMed
            ? filteredCatalog
            : [pickedMed, ...filteredCatalog];
          const dispStock = pickedMed ? (pickedMed.dispensary_stock_qty ?? pickedMed.dispensary_stock ?? pickedMed.stock_qty ?? 0) : 0;
          const mainStock = pickedMed ? (pickedMed.main_store_stock_qty ?? pickedMed.main_store_stock ?? 0) : 0;

          return (
            <div key={idx} className="p-2.5 bg-slate-50 border border-slate-200 rounded space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                <div className="sm:col-span-4">
                  <select
                    value={row.medicine_id}
                    onChange={(e) => {
                      const next = [...items];
                      next[idx] = { ...row, medicine_id: e.target.value };
                      setItems(next);
                    }}
                    className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                  >
                    {availList.length === 0 ? (
                      <option value="">No matching active medicines</option>
                    ) : (
                      availList.map((m) => {
                        const st = m.dispensary_stock_qty ?? m.dispensary_stock ?? m.stock_qty ?? 0;
                        const mst = m.main_store_stock_qty ?? m.main_store_stock ?? 0;
                        return (
                          <option key={m.id} value={m.id}>
                            {m.medicine_name || m.generic_name} {m.strength} ({m.form || 'unit'}) · Disp {st}{mst > 0 ? ` (+Main ${mst})` : ''} · {cur()}{Number(m.unit_price).toFixed(2)}
                          </option>
                        );
                      })
                    )}
                  </select>
                </div>
                <input
                  required
                  value={row.dosage}
                  onChange={(e) => {
                    const next = [...items];
                    next[idx] = { ...row, dosage: e.target.value };
                    setItems(next);
                  }}
                  placeholder="Dose (e.g. 500mg / 1 tab)"
                  className="sm:col-span-2 px-2 py-1.5 border border-slate-300 rounded bg-white"
                />
                <select
                  value={row.route}
                  onChange={(e) => {
                    const next = [...items];
                    next[idx] = { ...row, route: e.target.value };
                    setItems(next);
                  }}
                  className="sm:col-span-1 px-1.5 py-1.5 border border-slate-300 rounded bg-white"
                >
                  {ROUTES.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
                <select
                  value={FREQUENCIES.includes(row.frequency) ? row.frequency : 'CUSTOM'}
                  onChange={(e) => {
                    const next = [...items];
                    next[idx] = { ...row, frequency: e.target.value === 'CUSTOM' ? 'Twice daily' : e.target.value };
                    setItems(next);
                  }}
                  className="sm:col-span-2 px-2 py-1.5 border border-slate-300 rounded bg-white"
                >
                  {FREQUENCIES.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                  {!FREQUENCIES.includes(row.frequency) && <option value="CUSTOM">{row.frequency}</option>}
                </select>
                <input
                  required
                  type="number"
                  min={1}
                  value={row.duration_days}
                  onChange={(e) => {
                    const next = [...items];
                    next[idx] = { ...row, duration_days: e.target.value };
                    setItems(next);
                  }}
                  title="Duration (days)"
                  placeholder="Days"
                  className="sm:col-span-1 px-2 py-1.5 font-mono border border-slate-300 rounded bg-white text-right tabular-nums"
                />
                <input
                  required
                  type="number"
                  min={1}
                  value={row.quantity}
                  onChange={(e) => {
                    const next = [...items];
                    next[idx] = { ...row, quantity: e.target.value };
                    setItems(next);
                  }}
                  title="Quantity to dispense"
                  placeholder="Qty"
                  className="sm:col-span-1 px-2 py-1.5 font-mono border border-slate-300 rounded bg-white text-right tabular-nums"
                />
                <div className="sm:col-span-1 flex items-center justify-end gap-1">
                  {pickedMed && (
                    <span
                      title={`Dispensary: ${dispStock}${mainStock > 0 ? ` | Main Store Reserve: ${mainStock}` : ''}`}
                      className={`font-mono text-[10px] tabular-nums whitespace-nowrap ${dispStock <= 0 ? (mainStock > 0 ? 'text-amber-700 font-semibold' : 'text-red-700 font-semibold') : 'text-slate-500'}`}
                    >
                      {dispStock}{mainStock > 0 ? `+${mainStock}` : ''}
                    </span>
                  )}
                  {items.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setItems((prev) => prev.filter((_, i) => i !== idx))}
                      className="p-1 text-red-600 hover:bg-red-50 rounded"
                      title="Remove medication row"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              <div className={`grid grid-cols-1 ${rxType === 'INPATIENT' ? 'sm:grid-cols-4' : 'sm:grid-cols-1'} gap-2`}>
                <input
                  value={row.instructions}
                  onChange={(e) => {
                    const next = [...items];
                    next[idx] = { ...row, instructions: e.target.value };
                    setItems(next);
                  }}
                  placeholder="Sig / Administration instructions (e.g. Take after meals)"
                  className="px-2 py-1 border border-slate-200 rounded bg-white"
                />
                {rxType === 'INPATIENT' && (
                  <>
                    <input
                      value={row.start_at}
                      onChange={(e) => {
                        const next = [...items];
                        next[idx] = { ...row, start_at: e.target.value };
                        setItems(next);
                      }}
                      placeholder="Start time (e.g. Now / 20:00)"
                      className="px-2 py-1 font-mono border border-slate-200 rounded bg-white"
                    />
                    <input
                      value={row.prn_condition}
                      onChange={(e) => {
                        const next = [...items];
                        next[idx] = { ...row, prn_condition: e.target.value };
                        setItems(next);
                      }}
                      placeholder="PRN trigger (if PRN)"
                      className="px-2 py-1 border border-slate-200 rounded bg-white"
                    />
                    <input
                      type="date"
                      value={row.stop_review_at}
                      onChange={(e) => {
                        const next = [...items];
                        next[idx] = { ...row, stop_review_at: e.target.value };
                        setItems(next);
                      }}
                      title="Stop / Review date"
                      className="px-2 py-1 font-mono border border-slate-200 rounded bg-white"
                    />
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <input
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Pharmacist counseling or ward administration notes (optional)..."
          className="flex-1 min-w-[220px] px-2.5 py-1.5 border border-slate-300 rounded bg-white"
        />
        <button
          type="submit"
          disabled={disabled || submitting}
          className="inline-flex items-center gap-1.5 px-4 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap disabled:opacity-40"
        >
          {editingRx ? <Check className="w-3.5 h-3.5" /> : <Pill className="w-3.5 h-3.5" />}
          <span>{editingRx ? 'Save Prescription Changes' : `Send ${rxType} e-Rx (${items.length})`}</span>
        </button>
      </div>
    </form>
  );
};

interface RxActionModalProps {
  target: {
    rx: Prescription;
    action: 'cancel' | 'discontinue';
  } | null;
  onClose: () => void;
  onSuccess: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

export const RxActionModal: React.FC<RxActionModalProps> = ({ target, onClose, onSuccess, onNotify }) => {
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  if (!target) return null;
  const isCancel = target.action === 'cancel';

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!target || reason.trim().length < 5) return;
    setSubmitting(true);
    try {
      await apiFetch(`/api/prescriptions/${target.rx.id}/${target.action}`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason.trim() }),
      });
      onNotify(
        isCancel
          ? `Prescription ${target.rx.prescription_number || `#${target.rx.id}`} cancelled and unpaid pharmacy bill voided.`
          : `Prescription ${target.rx.prescription_number || `#${target.rx.id}`} discontinued; active MAR slots stopped.`,
        'success'
      );
      setReason('');
      onClose();
      onSuccess();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
      <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <h3 className="font-display text-base font-semibold text-slate-900 flex items-center gap-2">
            {isCancel ? <Ban className="w-4 h-4 text-red-700" /> : <StopCircle className="w-4 h-4 text-amber-700" />}
            <span>
              {isCancel ? 'Cancel Prescription' : 'Discontinue Therapy'} · {target.rx.prescription_number || `Rx #${target.rx.id}`}
            </span>
          </h3>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <X className="w-5 h-5" />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="p-6 space-y-4 text-xs">
          <div className="p-3 bg-slate-50 border border-slate-200 rounded text-slate-700">
            {isCancel
              ? 'Cancelling an unfulfilled prescription voids any unpaid Pharmacy bill and blocks dispensing.'
              : 'Discontinuing stops further Pharmacy dispensing and voids remaining scheduled ward MAR doses while preserving administered history.'}
          </div>
          <div>
            <label className="block font-medium text-slate-700 mb-1">Mandatory Clinical Reason * (min 5 chars)</label>
            <textarea
              required
              minLength={5}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={isCancel ? 'e.g. Patient allergy clarified, switched to alternative' : 'e.g. Therapy stepped down / adverse reaction observed'}
              className="w-full px-3 py-2 border border-slate-300 rounded-md"
            />
          </div>
          <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
            <button type="button" onClick={onClose} className="px-4 py-2 border border-slate-300 rounded-md">
              Keep Active
            </button>
            <button
              type="submit"
              disabled={submitting || reason.trim().length < 5}
              className={`px-4 py-2 font-medium text-white rounded-md disabled:opacity-40 ${
                isCancel ? 'bg-red-700 hover:bg-red-800' : 'bg-amber-700 hover:bg-amber-800'
              }`}
            >
              {isCancel ? 'Confirm Cancel' : 'Confirm Discontinue'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export const RxInlineActions: React.FC<{
  rx: Prescription;
  canModify: boolean;
  onEdit?: (rx: Prescription) => void;
  onAction: (rx: Prescription, action: 'cancel' | 'discontinue') => void;
}> = ({ rx, canModify, onEdit, onAction }) => {
  if (!canModify) return null;
  const isTerminal = ['cancelled', 'discontinued', 'dispensed', 'expired'].includes(rx.status);
  const canEdit = rx.status === 'awaiting_stock_check' && !rx.invoice_id;
  const totalDispensed = (rx.items || []).reduce((s, it) => s + Number(it.dispensed_qty || 0), 0);
  const canCancel = !isTerminal && totalDispensed === 0 && rx.invoice_status !== 'paid';
  const canDiscontinue = !['cancelled', 'discontinued', 'expired'].includes(rx.status);

  return (
    <div className="inline-flex items-center gap-1">
      {canEdit && onEdit && (
        <button
          type="button"
          onClick={() => onEdit(rx)}
          className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded whitespace-nowrap"
        >
          <Edit3 className="w-3 h-3" />
          <span>Revise</span>
        </button>
      )}
      {canCancel && (
        <button
          type="button"
          onClick={() => onAction(rx, 'cancel')}
          className="px-2 py-0.5 text-[11px] font-medium text-red-700 border border-red-200 hover:bg-red-50 rounded whitespace-nowrap"
        >
          Cancel
        </button>
      )}
      {canDiscontinue && (
        <button
          type="button"
          onClick={() => onAction(rx, 'discontinue')}
          className="px-2 py-0.5 text-[11px] font-medium text-amber-800 border border-amber-200 hover:bg-amber-50 rounded whitespace-nowrap"
        >
          Discontinue
        </button>
      )}
    </div>
  );
};
