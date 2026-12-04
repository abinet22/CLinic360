import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BedDouble,
  CheckCircle2,
  ClipboardCheck,
  DollarSign,
  FileText,
  FlaskConical,
  Lock,
  Pill,
  Plus,
  Printer,
  Search,
  Sparkles,
  Stethoscope,
  UserCheck,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import type {
  Admission,
  Bed,
  ImagingCatalogItem,
  IpdStatement,
  MedicationAdministration,
  Patient,
  Prescription,
  UrgencyLevel,
  UserContext,
  Ward,
} from '../types';
import { PrintDocumentModal, type PrintDocRequest } from './PrintDocumentModal';
import { WardOccupancyChart } from './WardOccupancyChart';
import { IpdBillingModal } from './IpdBillingModal';
import { StockCountPanel } from './StockCountPanel';
import {
  RxActionModal,
  RxInlineActions,
  StructuredRxBuilder,
  type RxMedicineOption,
} from './clinical/StructuredRxBuilder';

import { cur } from '../lib/currency';
interface InpatientViewProps {
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

export const InpatientView: React.FC<InpatientViewProps> = ({ user, onNotify }) => {
  const [subTab, setSubTab] = useState<'beds' | 'admissions' | 'mar' | 'ward-stock'>('beds');
  const [billingAdmissionId, setBillingAdmissionId] = useState<number | null>(null);
  const [depositWaiverReason, setDepositWaiverReason] = useState('');
  const [depositBlocked, setDepositBlocked] = useState('');
  const [wards, setWards] = useState<Ward[]>([]);
  const [beds, setBeds] = useState<Bed[]>([]);
  const [admissions, setAdmissions] = useState<Admission[]>([]);
  const [mar, setMar] = useState<MedicationAdministration[]>([]);
  const [doctors, setDoctors] = useState<Array<{ id: number; full_name: string; specialty: string | null; department: string | null }>>([]);
  const [patients, setPatients] = useState<Patient[]>([]);
  const [loading, setLoading] = useState(true);

  // Filter Bar
  const [wardFilter, setWardFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [bedStatusFilter, setBedStatusFilter] = useState('all');
  const [acuityFilter, setAcuityFilter] = useState('all');
  const [mineOnly, setMineOnly] = useState(false);
  const [searchFilter, setSearchFilter] = useState('');

  const [showAdmitModal, setShowAdmitModal] = useState(false);
  const [admitForm, setAdmitForm] = useState({
    patient_id: '',
    ward_id: '',
    admission_diagnosis: '',
    initial_medication: '',
    initial_dose: '',
  });

  const [assignTarget, setAssignTarget] = useState<Admission | null>(null);
  const [selectedBedId, setSelectedBedId] = useState('');

  const [assignDocTarget, setAssignDocTarget] = useState<Admission | null>(null);
  const [assignDocId, setAssignDocId] = useState('');
  const [assignAcuity, setAssignAcuity] = useState('stable');

  const [dischargeTarget, setDischargeTarget] = useState<Admission | null>(null);
  const [dischargeSummary, setDischargeSummary] = useState('');
  const [dischargeCondition, setDischargeCondition] = useState('Improved');
  const [dischargeInstructions, setDischargeInstructions] = useState('');
  const [dischargeMedsNote, setDischargeMedsNote] = useState('');
  const [dischargeFollowUp, setDischargeFollowUp] = useState('');

  const [withholdTarget, setWithholdTarget] = useState<MedicationAdministration | null>(null);
  const [withholdReason, setWithholdReason] = useState('');

  const [printRequest, setPrintRequest] = useState<PrintDocRequest | null>(null);
  const [forceClearTarget, setForceClearTarget] = useState<{ adm: Admission; reasonNeededMsg: string } | null>(null);
  const [forceReason, setForceReason] = useState('');

  // IPD Clinical Chart Modal
  const [chartAdmission, setChartAdmission] = useState<Admission | null>(null);
  const [chartDetail, setChartDetail] = useState<IpdStatement | null>(null);
  const [chartTab, setChartTab] = useState<'rounds' | 'meds' | 'diagnostics' | 'notes' | 'vitals'>('rounds');
  const [medCatalog, setMedCatalog] = useState<RxMedicineOption[]>([]);
  const [labCatalog, setLabCatalog] = useState<Array<{ id: number; code: string; name: string; price: number }>>([]);
  const [imgCatalog, setImgCatalog] = useState<ImagingCatalogItem[]>([]);
  const [roundForm, setRoundForm] = useState({
    round_type: 'daily',
    condition_status: 'stable',
    subjective: '',
    objective: '',
    assessment: '',
    plan: '',
    clinical_goals: '',
    discharge_readiness: 'not_ready',
    transfer_recommendation: '',
    note_status: 'draft' as 'draft' | 'signed',
  });
  const [addendumDrafts, setAddendumDrafts] = useState<Record<number, { text: string; reason: string }>>({});
  const [dischargeAddendum, setDischargeAddendum] = useState({ text: '', reason: '' });
  const [editingRx, setEditingRx] = useState<Prescription | null>(null);
  const [rxActionTarget, setRxActionTarget] = useState<{ rx: Prescription; action: 'cancel' | 'discontinue' } | null>(null);
  const [discontinueMarTarget, setDiscontinueMarTarget] = useState<{ orderId: number; name: string } | null>(null);
  const [discontinueMarReason, setDiscontinueMarReason] = useState('');

  const [ipdLabId, setIpdLabId] = useState('');
  const [ipdLabUrgency, setIpdLabUrgency] = useState<UrgencyLevel>('routine');
  const [ipdImgId, setIpdImgId] = useState('');
  const [ipdImgQuestion, setIpdImgQuestion] = useState('');
  const [ipdImgUrgency, setIpdImgUrgency] = useState<UrgencyLevel>('routine');
  const [ipdReferralForm, setIpdReferralForm] = useState({
    referral_type: 'specialist',
    target_specialty: '',
    urgency: 'routine' as UrgencyLevel,
    reason: '',
    clinical_summary: '',
  });

  const [medOrderForm, setMedOrderForm] = useState({
    medicine_id: '',
    medicine_name: '',
    dose: '',
    route: 'Oral',
    frequency: 'BID',
    prn: false,
  });
  const [noteForm, setNoteForm] = useState({ note_type: 'Shift Note', note: '' });
  const [ipdVitalForm, setIpdVitalForm] = useState({
    bp_systolic: '120',
    bp_diastolic: '80',
    heart_rate: '76',
    respiratory_rate: '16',
    temperature_c: '36.8',
    spo2: '98',
    weight_kg: '',
    height_cm: '',
    notes: '',
  });

  const canCreateAdmission = user.permissions.includes('ipd.admission.create');
  const canAssignBed = user.permissions.includes('ipd.bed.assign');
  const canAssignDoctor = canCreateAdmission || canAssignBed;
  const canGiveMar = user.permissions.includes('ipd.mar.give');
  const canOrderDischarge = user.permissions.includes('ipd.discharge.create');
  const canClearDischarge = user.permissions.includes('ipd.discharge.clear');
  const canBillBed = user.permissions.includes('ipd.bed.bill');
  const canCountWardStock =
    user.permissions.includes('store.count.submit') ||
    user.permissions.includes('accounting.ledger.manage') ||
    user.permissions.includes('accounting.expense.approve');
  const canWriteRounds = canCreateAdmission || user.permissions.includes('visit.update');
  const canOrderIpdMeds = canCreateAdmission || user.permissions.includes('prescription.create');
  const canOrderLab = user.permissions.includes('order.lab.create');
  const canOrderImaging = user.permissions.includes('order.imaging.create');
  const canWriteNotes = canGiveMar || canAssignBed || user.permissions.includes('nursing.procedure.perform');
  const canRecordIpdVitals = canGiveMar || user.permissions.includes('vitals.create');

  const loadIpd = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (wardFilter) qs.set('ward_id', wardFilter);
      if (statusFilter !== 'all') qs.set('status', statusFilter);
      if (bedStatusFilter !== 'all') qs.set('bed_status', bedStatusFilter);
      if (acuityFilter !== 'all') qs.set('acuity', acuityFilter);
      if (mineOnly) qs.set('mine', 'true');
      if (searchFilter.trim()) qs.set('q', searchFilter.trim());
      const res = await apiFetch<{
        wards: Ward[];
        beds: Bed[];
        admissions: Admission[];
        mar: MedicationAdministration[];
        doctors?: Array<{ id: number; full_name: string; specialty: string | null; department: string | null }>;
      }>(`/api/ipd/overview?${qs.toString()}`);
      setWards(res.wards);
      setBeds(res.beds);
      setAdmissions(res.admissions);
      setMar(res.mar);
      if (res.doctors) setDoctors(res.doctors);
      if (res.wards[0]) {
        setAdmitForm((prev) => (prev.ward_id ? prev : { ...prev, ward_id: String(res.wards[0].id) }));
      }
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  }, [onNotify, wardFilter, statusFilter, bedStatusFilter, acuityFilter, mineOnly, searchFilter]);

  useEffect(() => {
    loadIpd();
    if (canCreateAdmission && user.permissions.includes('patient.read')) {
      apiFetch<{ patients: Patient[] }>('/api/patients')
        .then((pRes) => {
          setPatients(pRes.patients);
          if (pRes.patients[0]) {
            setAdmitForm((prev) => (prev.patient_id ? prev : { ...prev, patient_id: String(pRes.patients[0].id) }));
          }
        })
        .catch(() => {});
    }
    if (canOrderIpdMeds) {
      apiFetch<{ medicines: RxMedicineOption[] }>('/api/catalog/medicines')
        .then((mRes) => setMedCatalog(mRes.medicines || []))
        .catch(() => {});
    }
    if (canOrderLab) {
      apiFetch<{ labTests?: Array<{ id: number; code: string; name: string; price: number }>; tests?: Array<{ id: number; code: string; name: string; price: number }> }>('/api/catalog/lab-tests')
        .then((lRes) => {
          const list = lRes.labTests || lRes.tests || [];
          setLabCatalog(list);
          if (list[0]) setIpdLabId(String(list[0].id));
        })
        .catch(() => {});
    }
    if (canOrderImaging) {
      apiFetch<{ imagingCatalog?: ImagingCatalogItem[]; catalog?: ImagingCatalogItem[] }>('/api/catalog/imaging')
        .then((iRes) => {
          const list = iRes.imagingCatalog || iRes.catalog || [];
          setImgCatalog(list);
          if (list[0]) setIpdImgId(String(list[0].id));
        })
        .catch(() => {});
    }
  }, [loadIpd, canCreateAdmission, canOrderIpdMeds, canOrderLab, canOrderImaging, user.permissions]);

  async function loadChartStatement(admId: number) {
    try {
      const res = await apiFetch<IpdStatement>(`/api/ipd/admissions/${admId}/statement`);
      setChartDetail(res);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  function openChartModal(adm: Admission) {
    setChartAdmission(adm);
    setChartTab('rounds');
    setChartDetail(null);
    setEditingRx(null);
    loadChartStatement(adm.id);
  }

  async function handleSaveRound(e: React.FormEvent, overrideStatus?: 'draft' | 'signed') {
    e.preventDefault();
    if (!chartAdmission) return;
    try {
      const noteStatus = overrideStatus || roundForm.note_status;
      await apiFetch(`/api/ipd/admissions/${chartAdmission.id}/rounds`, {
        method: 'POST',
        body: JSON.stringify({
          round_type: roundForm.round_type,
          condition_status: roundForm.condition_status,
          subjective: roundForm.subjective,
          objective: roundForm.objective,
          assessment: roundForm.assessment,
          plan: roundForm.plan,
          clinical_goals: roundForm.clinical_goals || undefined,
          discharge_readiness: roundForm.discharge_readiness,
          transfer_recommendation: roundForm.transfer_recommendation || undefined,
          note_status: noteStatus,
        }),
      });
      onNotify(noteStatus === 'signed' ? 'Ward round signed and locked' : 'Ward round draft saved', 'success');
      setRoundForm((prev) => ({
        ...prev,
        subjective: '',
        objective: '',
        assessment: '',
        plan: '',
        clinical_goals: '',
        transfer_recommendation: '',
      }));
      loadChartStatement(chartAdmission.id);
      loadIpd();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleSignRound(roundId: number) {
    if (!chartAdmission) return;
    try {
      await apiFetch(`/api/ipd/rounds/${roundId}/sign`, { method: 'PATCH', body: JSON.stringify({}) });
      onNotify('Ward round signed and locked', 'success');
      loadChartStatement(chartAdmission.id);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleAddRoundAddendum(roundId: number) {
    if (!chartAdmission) return;
    const draft = addendumDrafts[roundId];
    if (!draft || !draft.text.trim() || draft.reason.trim().length < 5) {
      onNotify('Enter addendum text and a clinical reason (min 5 chars)', 'error');
      return;
    }
    try {
      await apiFetch(`/api/ipd/rounds/${roundId}/addenda`, {
        method: 'POST',
        body: JSON.stringify({ addendum_text: draft.text.trim(), reason: draft.reason.trim() }),
      });
      onNotify('Post-sign round addendum recorded', 'success');
      setAddendumDrafts((prev) => {
        const next = { ...prev };
        delete next[roundId];
        return next;
      });
      loadChartStatement(chartAdmission.id);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleAddDischargeAddendum(e: React.FormEvent) {
    e.preventDefault();
    if (!chartAdmission) return;
    try {
      await apiFetch(`/api/ipd/admissions/${chartAdmission.id}/discharge-addendum`, {
        method: 'POST',
        body: JSON.stringify({ note: dischargeAddendum.text, reason: dischargeAddendum.reason }),
      });
      onNotify('Post-discharge addendum appended', 'success');
      setDischargeAddendum({ text: '', reason: '' });
      loadChartStatement(chartAdmission.id);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleDiscontinueMarOrder(e: React.FormEvent) {
    e.preventDefault();
    if (!discontinueMarTarget || !chartAdmission) return;
    try {
      await apiFetch(`/api/ipd/medication-orders/${discontinueMarTarget.orderId}/discontinue`, {
        method: 'POST',
        body: JSON.stringify({ reason: discontinueMarReason }),
      });
      onNotify(`Medication order stopped and future MAR slots voided`, 'success');
      setDiscontinueMarTarget(null);
      setDiscontinueMarReason('');
      loadChartStatement(chartAdmission.id);
      loadIpd();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleOrderIpdLab(e: React.FormEvent) {
    e.preventDefault();
    if (!chartAdmission || !ipdLabId) return;
    try {
      await apiFetch(`/api/ipd/admissions/${chartAdmission.id}/orders/lab`, {
        method: 'POST',
        body: JSON.stringify({ test_id: Number(ipdLabId), urgency: ipdLabUrgency }),
      });
      onNotify(`Inpatient lab order placed (${ipdLabUrgency})`, 'success');
      loadChartStatement(chartAdmission.id);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleOrderIpdImaging(e: React.FormEvent) {
    e.preventDefault();
    if (!chartAdmission || !ipdImgId) return;
    try {
      await apiFetch(`/api/ipd/admissions/${chartAdmission.id}/orders/imaging`, {
        method: 'POST',
        body: JSON.stringify({
          catalog_id: Number(ipdImgId),
          clinical_question: ipdImgQuestion || undefined,
          urgency: ipdImgUrgency,
        }),
      });
      onNotify(`Inpatient imaging order placed (${ipdImgUrgency})`, 'success');
      setIpdImgQuestion('');
      loadChartStatement(chartAdmission.id);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleOrderIpdReferral(e: React.FormEvent) {
    e.preventDefault();
    if (!chartAdmission) return;
    try {
      await apiFetch(`/api/ipd/admissions/${chartAdmission.id}/referrals`, {
        method: 'POST',
        body: JSON.stringify(ipdReferralForm),
      });
      onNotify('Inpatient specialist/procedure referral created', 'success');
      setIpdReferralForm({
        referral_type: 'specialist',
        target_specialty: '',
        urgency: 'routine',
        reason: '',
        clinical_summary: '',
      });
      loadChartStatement(chartAdmission.id);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleAssignDoctorSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!assignDocTarget) return;
    try {
      await apiFetch(`/api/ipd/admissions/${assignDocTarget.id}/assign-doctor`, {
        method: 'PATCH',
        body: JSON.stringify({
          attending_doctor_id: assignDocId ? Number(assignDocId) : undefined,
          acuity_level: assignAcuity,
        }),
      });
      onNotify(`Updated attending physician & acuity for ${assignDocTarget.admission_number}`, 'success');
      setAssignDocTarget(null);
      loadIpd();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleSaveMedOrder(e: React.FormEvent) {
    e.preventDefault();
    if (!chartAdmission) return;
    try {
      const res = await apiFetch<{ scheduledSlots: string[] }>(
        `/api/ipd/admissions/${chartAdmission.id}/medication-orders`,
        {
          method: 'POST',
          body: JSON.stringify({
            medicine_id: medOrderForm.medicine_id ? Number(medOrderForm.medicine_id) : undefined,
            medicine_name: medOrderForm.medicine_name,
            dose: medOrderForm.dose,
            route: medOrderForm.route,
            frequency: medOrderForm.frequency,
            prn: medOrderForm.prn,
          }),
        }
      );
      onNotify(`Medication order added (${res.scheduledSlots.join(', ')} MAR slots generated)`, 'success');
      setMedOrderForm({ medicine_id: '', medicine_name: '', dose: '', route: 'Oral', frequency: 'BID', prn: false });
      loadChartStatement(chartAdmission.id);
      loadIpd();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleSaveNursingNote(e: React.FormEvent) {
    e.preventDefault();
    if (!chartAdmission) return;
    try {
      await apiFetch(`/api/ipd/admissions/${chartAdmission.id}/nursing-notes`, {
        method: 'POST',
        body: JSON.stringify(noteForm),
      });
      onNotify('Nursing note logged to chart', 'success');
      setNoteForm({ note_type: 'Shift Note', note: '' });
      loadChartStatement(chartAdmission.id);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleSaveIpdVitals(e: React.FormEvent) {
    e.preventDefault();
    if (!chartAdmission) return;
    try {
      await apiFetch(`/api/ipd/admissions/${chartAdmission.id}/vitals`, {
        method: 'POST',
        body: JSON.stringify({
          bp_systolic: ipdVitalForm.bp_systolic ? Number(ipdVitalForm.bp_systolic) : undefined,
          bp_diastolic: ipdVitalForm.bp_diastolic ? Number(ipdVitalForm.bp_diastolic) : undefined,
          heart_rate: ipdVitalForm.heart_rate ? Number(ipdVitalForm.heart_rate) : undefined,
          respiratory_rate: ipdVitalForm.respiratory_rate ? Number(ipdVitalForm.respiratory_rate) : undefined,
          temperature_c: ipdVitalForm.temperature_c ? Number(ipdVitalForm.temperature_c) : undefined,
          spo2: ipdVitalForm.spo2 ? Number(ipdVitalForm.spo2) : undefined,
          weight_kg: ipdVitalForm.weight_kg ? Number(ipdVitalForm.weight_kg) : undefined,
          height_cm: ipdVitalForm.height_cm ? Number(ipdVitalForm.height_cm) : undefined,
          notes: ipdVitalForm.notes || undefined,
        }),
      });
      onNotify('Inpatient vitals recorded', 'success');
      setIpdVitalForm((prev) => ({ ...prev, notes: '' }));
      loadChartStatement(chartAdmission.id);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleCreateAdmission(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await apiFetch<{ admissionNumber: string }>('/api/ipd/admissions', {
        method: 'POST',
        body: JSON.stringify({
          patient_id: Number(admitForm.patient_id),
          ward_id: Number(admitForm.ward_id),
          admission_diagnosis: admitForm.admission_diagnosis,
          initial_medication: admitForm.initial_medication || undefined,
          initial_dose: admitForm.initial_dose || undefined,
        }),
      });
      onNotify(`Admission order ${res.admissionNumber} sent to Ward Nurse`, 'success');
      setShowAdmitModal(false);
      setAdmitForm((prev) => ({
        ...prev,
        admission_diagnosis: '',
        initial_medication: '',
        initial_dose: '',
      }));
      loadIpd();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleAssignBed(e: React.FormEvent) {
    e.preventDefault();
    if (!assignTarget || !selectedBedId) return;
    try {
      await apiFetch(`/api/ipd/admissions/${assignTarget.id}/assign-bed`, {
        method: 'POST',
        body: JSON.stringify({
          bed_id: Number(selectedBedId),
          deposit_waiver_reason: depositWaiverReason.trim() || undefined,
        }),
      });
      onNotify(`Bed assigned for ${assignTarget.admission_number}`, 'success');
      setAssignTarget(null);
      setSelectedBedId('');
      setDepositWaiverReason('');
      setDepositBlocked('');
      loadIpd();
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.toLowerCase().includes('deposit')) setDepositBlocked(msg);
      onNotify(msg, 'error');
    }
  }

  async function handleUpdateBedStatus(bedId: number, status: 'vacant' | 'cleaning' | 'out_of_service') {
    try {
      await apiFetch(`/api/ipd/beds/${bedId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      onNotify(`Bed status updated to ${status.replace('_', ' ')}`, 'success');
      loadIpd();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleAdministerMar(marId: number, status: 'given' | 'withheld', reason?: string) {
    try {
      await apiFetch(`/api/ipd/mar/${marId}/administer`, {
        method: 'POST',
        body: JSON.stringify({ status, reason_not_given: reason }),
      });
      onNotify(`MAR dose marked as ${status}`, 'success');
      setWithholdTarget(null);
      setWithholdReason('');
      loadIpd();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleOrderDischarge(e: React.FormEvent) {
    e.preventDefault();
    if (!dischargeTarget) return;
    try {
      await apiFetch(`/api/ipd/admissions/${dischargeTarget.id}/discharge-order`, {
        method: 'POST',
        body: JSON.stringify({
          discharge_summary: dischargeSummary,
          discharge_condition: dischargeCondition,
          discharge_instructions: dischargeInstructions || undefined,
          discharge_medications_note: dischargeMedsNote || undefined,
          follow_up_date: dischargeFollowUp || undefined,
        }),
      });
      onNotify(`Discharge ordered for ${dischargeTarget.admission_number} · Cashier clearance notified`, 'success');
      setDischargeTarget(null);
      setDischargeSummary('');
      setDischargeCondition('Improved');
      setDischargeInstructions('');
      setDischargeMedsNote('');
      setDischargeFollowUp('');
      loadIpd();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleAccrueBed(adm: Admission) {
    try {
      const res = await apiFetch<{ invoiceNumber: string; daysToBill: number; total: number; depositApplied: number }>(
        `/api/ipd/admissions/${adm.id}/accrue-bed`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      onNotify(
        `Posted ${res.daysToBill} bed day(s) → ${res.invoiceNumber} (${cur()}${res.total.toFixed(2)}${res.depositApplied > 0 ? `, ${cur()}${res.depositApplied.toFixed(2)} auto-applied from deposit` : ''})`,
        'success'
      );
      loadIpd();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleClearDischarge(adm: Admission, overrideReason?: string) {
    try {
      await apiFetch(`/api/ipd/admissions/${adm.id}/clear`, {
        method: 'POST',
        body: JSON.stringify(overrideReason ? { force_clearance_reason: overrideReason } : {}),
      });
      onNotify(`Financial clearance complete · ${adm.admission_number} discharged`, 'success');
      setForceClearTarget(null);
      setForceReason('');
      loadIpd();
    } catch (err) {
      const msg = (err as Error).message;
      onNotify(msg, 'error');
      if (!overrideReason && (msg.includes('Unbilled') || msg.includes('Outstanding balance'))) {
        setForceClearTarget({ adm, reasonNeededMsg: msg });
      }
    }
  }

  const vacantBeds = beds.filter((b) => b.status === 'vacant' || b.status === 'reserved');
  const dueMarCount = mar.filter((m) => m.status === 'due').length;

  return (
    <div className="space-y-5">
      <WardOccupancyChart wards={wards} beds={beds} admissions={admissions} loading={loading} />

      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
          <button
            onClick={() => setSubTab('beds')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              subTab === 'beds' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <BedDouble className="w-3.5 h-3.5" />
            <span>Ward Bed Board ({beds.length})</span>
          </button>
          <button
            onClick={() => setSubTab('admissions')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              subTab === 'admissions' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <ClipboardCheck className="w-3.5 h-3.5" />
            <span>Admissions &amp; Discharge ({admissions.length})</span>
          </button>
          <button
            onClick={() => setSubTab('mar')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              subTab === 'mar' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Inpatient MAR ({dueMarCount} due)
          </button>
          {canCountWardStock && (
            <button
              onClick={() => setSubTab('ward-stock')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                subTab === 'ward-stock' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Ward Stock Count
            </button>
          )}
        </div>

        {canCreateAdmission && (
          <button
            onClick={() => setShowAdmitModal(true)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Order Admission</span>
          </button>
        )}
      </div>

      {/* Ward / Bed / Acuity / Attending Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-center gap-2.5 text-xs">
        <div className="relative flex-1 min-w-[200px] max-w-xs">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            value={searchFilter}
            onChange={(e) => setSearchFilter(e.target.value)}
            placeholder="Filter patient, MRN, adm #, room, bed..."
            className="w-full pl-8 pr-2.5 py-1.5 border border-slate-300 rounded-md"
          />
        </div>
        <select
          value={wardFilter}
          onChange={(e) => setWardFilter(e.target.value)}
          className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
        >
          <option value="">All Wards</option>
          {wards.map((w) => (
            <option key={w.id} value={w.id}>{w.name}</option>
          ))}
        </select>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
        >
          <option value="all">All Adm Statuses</option>
          <option value="ordered">Ordered</option>
          <option value="admitted">Admitted</option>
          <option value="discharge_ordered">Discharge Ordered</option>
          <option value="discharged">Discharged</option>
        </select>
        <select
          value={bedStatusFilter}
          onChange={(e) => setBedStatusFilter(e.target.value)}
          className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
        >
          <option value="all">All Bed States</option>
          <option value="vacant">Vacant</option>
          <option value="occupied">Occupied</option>
          <option value="cleaning">Cleaning</option>
          <option value="out_of_service">Out of Service</option>
        </select>
        <select
          value={acuityFilter}
          onChange={(e) => setAcuityFilter(e.target.value)}
          className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
        >
          <option value="all">All Acuity</option>
          <option value="critical">Critical</option>
          <option value="guarded">Guarded</option>
          <option value="stable">Stable</option>
        </select>
        <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 border border-slate-200 rounded-md cursor-pointer bg-slate-50">
          <input type="checkbox" checked={mineOnly} onChange={(e) => setMineOnly(e.target.checked)} />
          <span>My Patients Only</span>
        </label>
      </div>

      {/* Ward Bed Board */}
      {subTab === 'beds' && (
        <div className="space-y-5">
          {wards
            .filter((w) => !wardFilter || String(w.id) === wardFilter)
            .map((ward) => {
              const allWardBeds = beds.filter((b) => b.ward_id === ward.id);
              const wardBeds = allWardBeds.filter((b) => {
                if (bedStatusFilter !== 'all' && b.status !== bedStatusFilter) return false;
                if (acuityFilter !== 'all' && b.status === 'occupied' && (b.acuity_level || 'stable') !== acuityFilter) return false;
                if (searchFilter.trim()) {
                  const q = searchFilter.trim().toLowerCase();
                  const txt = `${b.bed_number} ${b.room_number || ''} ${b.first_name || ''} ${b.last_name || ''} ${b.mrn || ''} ${b.admission_number || ''}`.toLowerCase();
                  if (!txt.includes(q)) return false;
                }
                return true;
              });
              const occupiedCount = allWardBeds.filter((b) => b.status === 'occupied').length;
              return (
                <div key={ward.id} className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-slate-50/70">
                    <div>
                      <h3 className="font-display text-sm font-semibold text-slate-900">
                        {ward.name} <span className="font-mono text-xs text-slate-500">({ward.code})</span>
                      </h3>
                      <div className="text-xs text-slate-500 capitalize">
                        {(ward as Ward & { department?: string }).department || ward.ward_type || 'Inpatient'} ward · Daily tariff {cur()}{Number(ward.daily_tariff).toFixed(2)}
                      </div>
                    </div>
                    <div className="text-xs font-mono text-slate-700 tabular-nums">
                      {occupiedCount} / {allWardBeds.length} occupied
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200">
                    {wardBeds.map((bed) => (
                      <div key={bed.id} className="p-4 flex flex-col justify-between gap-3">
                        <div>
                          <div className="flex items-center justify-between">
                            <span className="font-mono text-sm font-semibold text-slate-900">
                              {bed.room_number ? `Rm ${bed.room_number} · ` : ''}
                              {bed.bed_number}
                            </span>
                            <span
                              className={`text-xs font-medium capitalize ${
                                bed.status === 'occupied'
                                  ? 'text-teal-800'
                                  : bed.status === 'cleaning'
                                    ? 'text-amber-700'
                                    : bed.status === 'out_of_service'
                                      ? 'text-red-700'
                                      : 'text-emerald-700'
                              }`}
                            >
                              {bed.status.replace('_', ' ')}
                            </span>
                          </div>

                          {bed.status === 'occupied' && bed.first_name ? (
                            <div className="mt-2 text-xs">
                              <div className="font-medium text-slate-900">
                                {bed.first_name} {bed.last_name}
                              </div>
                              <div className="font-mono text-slate-500 mt-0.5">
                                {bed.mrn} · {bed.admission_number}
                              </div>
                              {bed.acuity_level && (
                                <div
                                  className={`text-[11px] uppercase font-semibold mt-0.5 ${
                                    bed.acuity_level === 'critical'
                                      ? 'text-red-700'
                                      : bed.acuity_level === 'guarded'
                                        ? 'text-amber-700'
                                        : 'text-emerald-700'
                                  }`}
                                >
                                  Acuity: {bed.acuity_level}
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="mt-2 text-xs text-slate-500">
                              {bed.status === 'cleaning'
                                ? 'Housekeeping turnover required'
                                : bed.status === 'out_of_service'
                                  ? 'Maintenance hold'
                                  : 'Ready for patient placement'}
                            </div>
                          )}
                        </div>

                      {canAssignBed && bed.status !== 'occupied' && (
                        <div className="pt-2 border-t border-slate-100 flex items-center gap-2">
                          {bed.status === 'cleaning' && (
                            <button
                              onClick={() => handleUpdateBedStatus(bed.id, 'vacant')}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-emerald-800 border border-emerald-200 hover:bg-emerald-50 rounded"
                            >
                              <Sparkles className="w-3 h-3" />
                              <span>Mark Vacant</span>
                            </button>
                          )}
                          {bed.status === 'vacant' && (
                            <button
                              onClick={() => handleUpdateBedStatus(bed.id, 'out_of_service')}
                              className="px-2.5 py-1 text-xs font-medium text-slate-600 border border-slate-200 hover:bg-slate-50 rounded"
                            >
                              Maintenance Hold
                            </button>
                          )}
                          {bed.status === 'out_of_service' && (
                            <button
                              onClick={() => handleUpdateBedStatus(bed.id, 'vacant')}
                              className="px-2.5 py-1 text-xs font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded"
                            >
                              Restore Vacant
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Admissions & Discharge Table */}
      {subTab === 'admissions' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          {admissions.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500">No inpatient admissions recorded.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-4">Admission</th>
                    <th className="py-2.5 px-4">Patient</th>
                    <th className="py-2.5 px-4">Ward &amp; Bed</th>
                    <th className="py-2.5 px-4">Stay &amp; Billing</th>
                    <th className="py-2.5 px-4">Diagnosis / Summary</th>
                    <th className="py-2.5 px-4">State</th>
                    <th className="py-2.5 px-4 text-right">Workflow</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {admissions.map((adm) => (
                    <tr key={adm.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-mono text-xs">
                        <div className="font-semibold text-slate-900">{adm.admission_number}</div>
                        <div className="text-slate-500">{adm.attending_doctor_name || adm.doctor_name}</div>
                        {adm.acuity_level && (
                          <div
                            className={`uppercase font-semibold mt-0.5 ${
                              adm.acuity_level === 'critical'
                                ? 'text-red-700'
                                : adm.acuity_level === 'guarded'
                                  ? 'text-amber-700'
                                  : 'text-emerald-700'
                            }`}
                          >
                            {adm.acuity_level}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900">
                          {adm.first_name} {adm.last_name}
                        </div>
                        <div className="text-xs font-mono text-slate-500">
                          {adm.mrn} · Allergies: {adm.allergies || 'None'}
                        </div>
                        {adm.latest_bp_systolic != null && (
                          <div className="text-[11px] font-mono text-slate-500 tabular-nums mt-0.5">
                            BP {adm.latest_bp_systolic}/{adm.latest_bp_diastolic}
                            {adm.latest_spo2 != null ? ` · SpO2 ${adm.latest_spo2}%` : ''}
                            {adm.latest_early_warning ? ' · EARLY WARNING' : ''}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs">
                        <div className="font-medium text-slate-900">{adm.ward_name}</div>
                        <div className="font-mono text-slate-500">
                          {adm.room_number ? `Rm ${adm.room_number} · ` : ''}
                          {adm.bed_number || 'Unassigned'}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-xs font-mono tabular-nums space-y-0.5">
                        <div className="text-slate-900">
                          Stay {adm.days_stayed ?? 1}d · Billed {adm.bed_days_billed ?? 0}d
                        </div>
                        {(adm.unbilled_days ?? 0) > 0 && (
                          <div className="text-amber-700 font-semibold">
                            Unbilled: {adm.unbilled_days}d ({cur()}{Number(adm.unbilled_bed_estimate || 0).toFixed(2)})
                          </div>
                        )}
                        <div className="text-slate-500">
                          Dep {cur()}{Number(adm.deposit_balance || 0).toFixed(2)} · Due{' '}
                          <span className={(adm.outstanding_invoices || 0) > 0 ? 'text-red-700 font-semibold' : 'text-emerald-700'}>
                            {cur()}{Number(adm.outstanding_invoices || 0).toFixed(2)}
                          </span>
                        </div>
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-700 max-w-[230px]">
                        <div>{adm.admission_diagnosis}</div>
                        {adm.last_round_at && (
                          <div className="mt-0.5 text-[11px] font-mono text-slate-500">
                            Last round: {String(adm.last_round_at).slice(0, 16)}
                          </div>
                        )}
                        {adm.discharge_summary && (
                          <div className="mt-0.5 text-slate-500 truncate">Summary: {adm.discharge_summary}</div>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs">
                        <span
                          className={
                            adm.status === 'discharged'
                              ? 'text-slate-500'
                              : adm.status === 'discharge_ordered'
                                ? 'text-amber-700 font-semibold'
                                : adm.status === 'ordered'
                                  ? 'text-sky-700 font-semibold'
                                  : 'text-emerald-700 font-semibold'
                          }
                        >
                          {adm.status.replace('_', ' ')}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap space-x-1.5">
                        <button
                          onClick={() => openChartModal(adm)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded"
                        >
                          <Stethoscope className="w-3 h-3" />
                          <span>Chart</span>
                        </button>
                        <button
                          onClick={() => setBillingAdmissionId(adm.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded"
                        >
                          <DollarSign className="w-3 h-3" />
                          <span>Bill &amp; Deposit</span>
                        </button>
                        <button
                          onClick={() => setPrintRequest({ type: 'ipd_statement', admissionId: adm.id })}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded"
                        >
                          <Printer className="w-3 h-3" />
                          <span>Statement</span>
                        </button>
                        {canAssignDoctor && adm.status !== 'discharged' && (
                          <button
                            onClick={() => {
                              setAssignDocTarget(adm);
                              setAssignDocId(String(adm.attending_doctor_id || adm.admitting_doctor_id || ''));
                              setAssignAcuity(adm.acuity_level || 'stable');
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded"
                          >
                            <UserCheck className="w-3 h-3" />
                            <span>Assign MD</span>
                          </button>
                        )}
                        {canBillBed && adm.status !== 'discharged' && (
                          <button
                            onClick={() => handleAccrueBed(adm)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded"
                          >
                            <DollarSign className="w-3 h-3" />
                            <span>Post Bed Charge</span>
                          </button>
                        )}
                        {canAssignBed && (adm.status === 'ordered' || !adm.bed_id) && (
                          <button
                            onClick={() => {
                              setAssignTarget(adm);
                              setDepositBlocked('');
                              setDepositWaiverReason('');
                              const matchBed =
                                vacantBeds.find((b) => b.ward_id === adm.ward_id) || vacantBeds[0];
                              setSelectedBedId(matchBed ? String(matchBed.id) : '');
                            }}
                            className="px-2.5 py-1 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded"
                          >
                            Assign Bed
                          </button>
                        )}
                        {canOrderDischarge && adm.status === 'admitted' && (
                          <button
                            onClick={() => setDischargeTarget(adm)}
                            className="px-2.5 py-1 text-xs font-medium text-slate-800 border border-slate-300 hover:bg-slate-50 rounded"
                          >
                            Order Discharge
                          </button>
                        )}
                        {canClearDischarge && adm.status === 'discharge_ordered' && (
                          <button
                            onClick={() => handleClearDischarge(adm)}
                            className="px-2.5 py-1 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded"
                          >
                            Clear Bill &amp; Discharge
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
      )}

      {/* Medication Administration Record (MAR) */}
      {subTab === 'ward-stock' && <StockCountPanel user={user} onNotify={onNotify} fixedLocation="ward" />}

      {billingAdmissionId != null && (
        <IpdBillingModal
          admissionId={billingAdmissionId}
          user={user}
          onNotify={onNotify}
          onClose={() => setBillingAdmissionId(null)}
          onChanged={loadIpd}
        />
      )}

      {subTab === 'mar' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          {mar.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500">No active inpatient MAR orders.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-4">Time &amp; Bed</th>
                    <th className="py-2.5 px-4">Patient</th>
                    <th className="py-2.5 px-4">Medication &amp; Dose</th>
                    <th className="py-2.5 px-4">MAR Status</th>
                    {canGiveMar && <th className="py-2.5 px-4 text-right">Nurse Administration</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {mar.map((entry) => (
                    <tr key={entry.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-mono text-xs tabular-nums">
                        <div className="font-semibold text-slate-900">{entry.scheduled_time}</div>
                        <div className="text-slate-500">{entry.bed_number || entry.admission_number}</div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900">
                          {entry.first_name} {entry.last_name}
                        </div>
                        <div className="text-xs font-mono text-slate-500">{entry.mrn}</div>
                      </td>
                      <td className="py-3 px-4 text-xs">
                        <div className="font-semibold text-slate-900">{entry.medicine_name}</div>
                        <div className="text-slate-600">{entry.dose}</div>
                      </td>
                      <td className="py-3 px-4 text-xs">
                        <span
                          className={
                            entry.status === 'given'
                              ? 'text-emerald-700 font-semibold'
                              : entry.status === 'withheld'
                                ? 'text-amber-700 font-semibold'
                                : 'text-sky-700 font-semibold'
                          }
                        >
                          {entry.status}
                        </span>
                        {entry.administered_by_name && (
                          <div className="text-slate-500">by {entry.administered_by_name}</div>
                        )}
                        {entry.reason_not_given && (
                          <div className="text-amber-800">Reason: {entry.reason_not_given}</div>
                        )}
                      </td>
                      {canGiveMar && (
                        <td className="py-3 px-4 text-right whitespace-nowrap space-x-1.5">
                          {entry.status === 'due' ? (
                            <>
                              <button
                                onClick={() => handleAdministerMar(entry.id, 'given')}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded"
                              >
                                <CheckCircle2 className="w-3 h-3" />
                                <span>Mark Given</span>
                              </button>
                              <button
                                onClick={() => setWithholdTarget(entry)}
                                className="px-2.5 py-1 text-xs font-medium text-amber-800 border border-amber-300 hover:bg-amber-50 rounded"
                              >
                                Withhold
                              </button>
                            </>
                          ) : (
                            <span className="text-xs font-mono text-slate-400">Logged</span>
                          )}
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

      {/* Create Admission Order Modal */}
      {showAdmitModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">Order Inpatient Admission</h3>
              <button onClick={() => setShowAdmitModal(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreateAdmission} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Patient *</label>
                <select
                  required
                  value={admitForm.patient_id}
                  onChange={(e) => setAdmitForm({ ...admitForm, patient_id: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                >
                  {patients.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.mrn} — {p.first_name} {p.last_name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Target Ward *</label>
                <select
                  required
                  value={admitForm.ward_id}
                  onChange={(e) => setAdmitForm({ ...admitForm, ward_id: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                >
                  {wards.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} ({cur()}{Number(w.daily_tariff).toFixed(2)}/day)
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Admission Diagnosis *</label>
                <input
                  required
                  value={admitForm.admission_diagnosis}
                  onChange={(e) => setAdmitForm({ ...admitForm, admission_diagnosis: e.target.value })}
                  placeholder="Clinical reason for inpatient stay"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Initial MAR Med (Opt)</label>
                  <input
                    value={admitForm.initial_medication}
                    onChange={(e) => setAdmitForm({ ...admitForm, initial_medication: e.target.value })}
                    placeholder="e.g. Ceftriaxone"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Dose</label>
                  <input
                    value={admitForm.initial_dose}
                    onChange={(e) => setAdmitForm({ ...admitForm, initial_dose: e.target.value })}
                    placeholder="e.g. 1g IV q12h"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAdmitModal(false)}
                  className="px-4 py-2 text-xs border border-slate-300 rounded-md"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md"
                >
                  Submit Admission Order
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Assign Bed Modal */}
      {assignTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Assign Bed · {assignTarget.admission_number}
              </h3>
              <button onClick={() => setAssignTarget(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleAssignBed} className="p-6 space-y-4">
              <div className="text-xs text-slate-600">
                Patient: <strong className="text-slate-900">{assignTarget.first_name} {assignTarget.last_name}</strong> ({assignTarget.mrn})
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Select Vacant Bed</label>
                <select
                  required
                  value={selectedBedId}
                  onChange={(e) => setSelectedBedId(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                >
                  {vacantBeds.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.ward_name} — {b.bed_number} ({b.status})
                    </option>
                  ))}
                </select>
              </div>
              {depositBlocked && (
                <div className="space-y-1.5">
                  <p className="px-3 py-2 text-xs bg-amber-50 border border-amber-200 rounded text-amber-800">{depositBlocked}</p>
                  <label className="block text-xs font-medium text-slate-700">Emergency: bed now without the deposit (reason is audited and sent to managers)</label>
                  <input
                    value={depositWaiverReason}
                    onChange={(e) => setDepositWaiverReason(e.target.value)}
                    placeholder="e.g. Unconscious RTA patient, family on the way"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
              )}
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setAssignTarget(null)} className="px-4 py-2 text-xs border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" disabled={!selectedBedId} className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md disabled:opacity-40">
                  Confirm Placement
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Discharge Order Modal */}
      {dischargeTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-lg w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Order Structured Discharge · {dischargeTarget.admission_number}
              </h3>
              <button onClick={() => setDischargeTarget(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleOrderDischarge} className="p-6 space-y-3.5 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Condition at Discharge *</label>
                  <select
                    value={dischargeCondition}
                    onChange={(e) => setDischargeCondition(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-md bg-white"
                  >
                    <option value="Improved">Improved</option>
                    <option value="Stable">Stable</option>
                    <option value="Unchanged">Unchanged</option>
                    <option value="Referred Out">Referred Out</option>
                    <option value="Against Medical Advice">Against Medical Advice (AMA)</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Follow-up Appointment Date</label>
                  <input
                    type="date"
                    value={dischargeFollowUp}
                    onChange={(e) => setDischargeFollowUp(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-md font-mono"
                  />
                </div>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Clinical Discharge Summary *</label>
                <textarea
                  required
                  rows={3}
                  value={dischargeSummary}
                  onChange={(e) => setDischargeSummary(e.target.value)}
                  placeholder="Hospital course, key investigations, final clinical summary..."
                  className="w-full px-3 py-2 border border-slate-300 rounded-md"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Patient Discharge Instructions</label>
                <textarea
                  rows={2}
                  value={dischargeInstructions}
                  onChange={(e) => setDischargeInstructions(e.target.value)}
                  placeholder="Wound care, diet, red-flag return precautions..."
                  className="w-full px-3 py-2 border border-slate-300 rounded-md"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Discharge Medication Reconciliation Note</label>
                <input
                  value={dischargeMedsNote}
                  onChange={(e) => setDischargeMedsNote(e.target.value)}
                  placeholder="Home regimen & stopped inpatient drugs..."
                  className="w-full px-3 py-2 border border-slate-300 rounded-md"
                />
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setDischargeTarget(null)} className="px-4 py-2 border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md">
                  Submit &amp; Request Cashier Clearance
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Assign Attending Physician & Acuity Modal */}
      {assignDocTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Assign Physician &amp; Acuity · {assignDocTarget.admission_number}
              </h3>
              <button onClick={() => setAssignDocTarget(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleAssignDoctorSubmit} className="p-6 space-y-4 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">Attending Physician</label>
                <select
                  value={assignDocId}
                  onChange={(e) => setAssignDocId(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-md bg-white"
                >
                  <option value="">Keep current ({assignDocTarget.attending_doctor_name || assignDocTarget.doctor_name})</option>
                  {doctors.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.full_name} {d.department ? `(${d.department})` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Clinical Acuity Level</label>
                <select
                  value={assignAcuity}
                  onChange={(e) => setAssignAcuity(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-md bg-white"
                >
                  <option value="stable">Stable</option>
                  <option value="guarded">Guarded</option>
                  <option value="critical">Critical</option>
                </select>
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setAssignDocTarget(null)} className="px-4 py-2 border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md">
                  Save Assignment
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Withhold MAR Modal */}
      {withholdTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Withhold Dose · {withholdTarget.medicine_name}
              </h3>
              <button onClick={() => setWithholdTarget(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleAdministerMar(withholdTarget.id, 'withheld', withholdReason);
              }}
              className="p-6 space-y-4"
            >
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Mandatory Clinical Reason *</label>
                <textarea
                  required
                  rows={2}
                  value={withholdReason}
                  onChange={(e) => setWithholdReason(e.target.value)}
                  placeholder="e.g. Patient NPO for procedure, bradycardia, or patient declined"
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                />
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setWithholdTarget(null)} className="px-4 py-2 text-xs border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md">
                  Record Withheld Dose
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Discharge Financial Override Modal */}
      {forceClearTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Financial Clearance Hold · {forceClearTarget.adm.admission_number}
              </h3>
              <button onClick={() => setForceClearTarget(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleClearDischarge(forceClearTarget.adm, forceReason);
              }}
              className="p-6 space-y-4"
            >
              <div className="p-3 bg-amber-50 border border-amber-200 rounded text-xs text-amber-900">
                {forceClearTarget.reasonNeededMsg}
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Exceptional Manager / Credit Override Reason (if discharging before settlement)
                </label>
                <textarea
                  required
                  rows={2}
                  value={forceReason}
                  onChange={(e) => setForceReason(e.target.value)}
                  placeholder="e.g. Approved deferred payment arrangement by Finance Manager"
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                />
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setForceClearTarget(null)} className="px-4 py-2 text-xs border border-slate-300 rounded-md">
                  Go Back &amp; Settle
                </button>
                <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md">
                  Audit Override &amp; Discharge
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Inpatient Clinical Chart Modal */}
      {chartAdmission && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-5xl w-full max-h-[92vh] flex flex-col">
            <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-900">
                  Inpatient Clinical Chart · {chartAdmission.admission_number}
                </h3>
                <div className="text-xs text-slate-600 mt-0.5 flex flex-wrap gap-x-2">
                  <span className="font-medium text-slate-900">
                    {chartAdmission.first_name} {chartAdmission.last_name} ({chartAdmission.mrn})
                  </span>
                  <span>· {chartAdmission.ward_name}</span>
                  {chartAdmission.room_number && <span>· Rm {chartAdmission.room_number}</span>}
                  <span>· {chartAdmission.bed_number || 'Unassigned'}</span>
                  <span>· Attending: {chartAdmission.attending_doctor_name || chartAdmission.doctor_name}</span>
                  <span
                    className={`font-semibold uppercase ${
                      chartAdmission.allergies && chartAdmission.allergies !== 'None known'
                        ? 'text-red-700'
                        : 'text-slate-500'
                    }`}
                  >
                    · Allergies: {chartAdmission.allergies || 'None'}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPrintRequest({ type: 'ipd_statement', admissionId: chartAdmission.id })}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print Chart &amp; Statement</span>
                </button>
                <button onClick={() => setChartAdmission(null)} className="text-slate-400 hover:text-slate-700">
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="px-6 pt-3 border-b border-slate-200 flex flex-wrap gap-1 bg-slate-50/70">
              {(
                [
                  { id: 'rounds', label: `Ward Rounds (${chartDetail?.wardRounds?.length ?? 0})`, Icon: Stethoscope },
                  { id: 'meds', label: `Medications & e-Rx (${(chartDetail?.prescriptions?.length ?? 0) + (chartDetail?.medicationOrders?.length ?? 0)})`, Icon: Pill },
                  { id: 'diagnostics', label: `Diagnostics & Referrals (${(chartDetail?.labOrders?.length ?? 0) + (chartDetail?.imagingOrders?.length ?? 0)})`, Icon: FlaskConical },
                  { id: 'notes', label: `Nursing Notes (${chartDetail?.nursingNotes?.length ?? 0})`, Icon: FileText },
                  { id: 'vitals', label: `IPD Vitals (${chartDetail?.vitals?.length ?? 0})`, Icon: Activity },
                ] as const
              ).map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setChartTab(id)}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap ${
                    chartTab === id
                      ? 'border-teal-700 text-teal-800 bg-white'
                      : 'border-transparent text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            <div className="p-6 overflow-y-auto space-y-5 text-xs flex-1">
              {!chartDetail ? (
                <div className="py-10 text-center text-slate-500">Loading inpatient clinical chart...</div>
              ) : (
                <>
                  {chartTab === 'rounds' && (
                    <div className="space-y-4">
                      {canWriteRounds && chartAdmission.status !== 'discharged' && (
                        <form onSubmit={(e) => handleSaveRound(e)} className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-slate-900">Record Doctor Ward Round (SOAP)</span>
                            <div className="flex flex-wrap gap-2">
                              <select
                                value={roundForm.round_type}
                                onChange={(e) => setRoundForm({ ...roundForm, round_type: e.target.value })}
                                className="px-2 py-1 border border-slate-300 rounded bg-white"
                              >
                                <option value="daily">Daily Ward Round</option>
                                <option value="admission_note">Admission Note</option>
                                <option value="consultant_review">Consultant Review</option>
                                <option value="night_cover">Night / Cross-Cover</option>
                                <option value="pre_discharge">Pre-Discharge Review</option>
                              </select>
                              <select
                                value={roundForm.condition_status}
                                onChange={(e) => setRoundForm({ ...roundForm, condition_status: e.target.value })}
                                className="px-2 py-1 border border-slate-300 rounded bg-white"
                              >
                                <option value="improving">Improving</option>
                                <option value="stable">Stable</option>
                                <option value="guarded">Guarded</option>
                                <option value="critical">Critical</option>
                              </select>
                              <select
                                value={roundForm.discharge_readiness}
                                onChange={(e) => setRoundForm({ ...roundForm, discharge_readiness: e.target.value })}
                                className="px-2 py-1 border border-slate-300 rounded bg-white"
                              >
                                <option value="not_ready">Discharge: Not Ready</option>
                                <option value="conditional">Discharge: Conditional</option>
                                <option value="ready">Discharge: Ready</option>
                              </select>
                            </div>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                              <label className="block text-slate-600 mb-1">Subjective</label>
                              <textarea
                                rows={2}
                                value={roundForm.subjective}
                                onChange={(e) => setRoundForm({ ...roundForm, subjective: e.target.value })}
                                placeholder="Patient symptoms, overnight events..."
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                            </div>
                            <div>
                              <label className="block text-slate-600 mb-1">Objective</label>
                              <textarea
                                rows={2}
                                value={roundForm.objective}
                                onChange={(e) => setRoundForm({ ...roundForm, objective: e.target.value })}
                                placeholder="Physical exam findings, lab trends..."
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                            </div>
                            <div>
                              <label className="block font-medium text-slate-700 mb-1">Assessment *</label>
                              <input
                                required
                                value={roundForm.assessment}
                                onChange={(e) => setRoundForm({ ...roundForm, assessment: e.target.value })}
                                placeholder="Clinical progress & working assessment"
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                            </div>
                            <div>
                              <label className="block font-medium text-slate-700 mb-1">Plan *</label>
                              <input
                                required
                                value={roundForm.plan}
                                onChange={(e) => setRoundForm({ ...roundForm, plan: e.target.value })}
                                placeholder="Medication adjustments, discharge criteria..."
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                            </div>
                            <div>
                              <label className="block text-slate-600 mb-1">Clinical Goals</label>
                              <input
                                value={roundForm.clinical_goals}
                                onChange={(e) => setRoundForm({ ...roundForm, clinical_goals: e.target.value })}
                                placeholder="e.g. Wean O2, mobilize with physio..."
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                            </div>
                            <div>
                              <label className="block text-slate-600 mb-1">Transfer / Escalation Recommendation</label>
                              <input
                                value={roundForm.transfer_recommendation}
                                onChange={(e) => setRoundForm({ ...roundForm, transfer_recommendation: e.target.value })}
                                placeholder="e.g. Step-down to general ward or ICU eval"
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                            </div>
                          </div>
                          <div className="flex justify-end gap-2">
                            <button
                              type="submit"
                              onClick={() => setRoundForm((prev) => ({ ...prev, note_status: 'draft' }))}
                              className="px-3.5 py-1.5 font-medium text-slate-800 border border-slate-300 bg-white hover:bg-slate-50 rounded"
                            >
                              Save Draft
                            </button>
                            <button
                              type="button"
                              onClick={(e) => handleSaveRound(e, 'signed')}
                              className="inline-flex items-center gap-1 px-4 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded"
                            >
                              <Lock className="w-3 h-3" />
                              <span>Save &amp; Sign Round</span>
                            </button>
                          </div>
                        </form>
                      )}

                      {chartAdmission.status === 'discharged' && canWriteRounds && (
                        <form onSubmit={handleAddDischargeAddendum} className="p-4 bg-amber-50/60 border border-amber-200 rounded-md space-y-2.5">
                          <div className="font-semibold text-amber-900">Post-Discharge Clinical Addendum (Immutable Record)</div>
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                            <input
                              required
                              value={dischargeAddendum.text}
                              onChange={(e) => setDischargeAddendum({ ...dischargeAddendum, text: e.target.value })}
                              placeholder="Delayed culture result, follow-up clarification..."
                              className="sm:col-span-2 px-2.5 py-1.5 border border-amber-300 rounded bg-white"
                            />
                            <input
                              required
                              minLength={5}
                              value={dischargeAddendum.reason}
                              onChange={(e) => setDischargeAddendum({ ...dischargeAddendum, reason: e.target.value })}
                              placeholder="Mandatory reason (min 5 chars)"
                              className="px-2.5 py-1.5 border border-amber-300 rounded bg-white"
                            />
                          </div>
                          <div className="flex justify-end">
                            <button type="submit" className="px-3.5 py-1.5 font-medium text-white bg-amber-700 hover:bg-amber-800 rounded">
                              Append Discharge Addendum
                            </button>
                          </div>
                        </form>
                      )}

                      <div className="divide-y divide-slate-200 border border-slate-200 rounded-md">
                        {(!chartDetail.wardRounds || chartDetail.wardRounds.length === 0) ? (
                          <div className="p-6 text-center text-slate-500">No ward rounds documented yet.</div>
                        ) : (
                          chartDetail.wardRounds.map((wr) => {
                            const isSigned = wr.note_status === 'signed';
                            const roundAddenda = (chartDetail.addenda || []).filter(
                              (a) => a.entity_type === 'ward_round' && Number(a.entity_id) === wr.id
                            );
                            return (
                              <div key={wr.id} className="p-4 space-y-1.5">
                                <div className="flex flex-wrap items-center justify-between gap-2 text-slate-500 font-mono">
                                  <span className="font-semibold text-slate-800">
                                    {wr.doctor_name || 'Attending'} · {wr.round_type || 'daily'}
                                    {wr.condition_status ? ` · ${wr.condition_status}` : ''}
                                  </span>
                                  <div className="flex items-center gap-2">
                                    <span className={isSigned ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                                      {isSigned ? 'SIGNED' : 'DRAFT'}
                                    </span>
                                    <span>{wr.recorded_at}</span>
                                    {!isSigned && canWriteRounds && (
                                      <button
                                        type="button"
                                        onClick={() => handleSignRound(wr.id)}
                                        className="px-2 py-0.5 text-[11px] font-sans font-medium text-white bg-teal-700 hover:bg-teal-800 rounded"
                                      >
                                        Sign Round
                                      </button>
                                    )}
                                  </div>
                                </div>
                                {wr.subjective && <div><strong className="text-slate-600">S:</strong> {wr.subjective}</div>}
                                {wr.objective && <div><strong className="text-slate-600">O:</strong> {wr.objective}</div>}
                                <div><strong className="text-slate-700">A:</strong> {wr.assessment}</div>
                                <div><strong className="text-slate-700">P:</strong> {wr.plan}</div>
                                {wr.clinical_goals && <div className="text-slate-600"><strong>Goals:</strong> {wr.clinical_goals}</div>}
                                {roundAddenda.length > 0 && (
                                  <div className="mt-2 pt-2 border-t border-slate-100 space-y-1">
                                    {roundAddenda.map((ad) => (
                                      <div key={ad.id} className="text-[11px] text-slate-700 bg-slate-50 p-2 rounded">
                                        <strong>Addendum ({ad.author_name || 'Clinician'}):</strong> {ad.addendum_text}{' '}
                                        <span className="text-slate-500">[{ad.reason}]</span>
                                      </div>
                                    ))}
                                  </div>
                                )}
                                {isSigned && canWriteRounds && (
                                  <div className="mt-2 pt-2 border-t border-slate-100 flex flex-wrap gap-2">
                                    <input
                                      value={addendumDrafts[wr.id]?.text || ''}
                                      onChange={(e) =>
                                        setAddendumDrafts((prev) => ({
                                          ...prev,
                                          [wr.id]: { text: e.target.value, reason: prev[wr.id]?.reason || '' },
                                        }))
                                      }
                                      placeholder="Addendum text..."
                                      className="flex-1 min-w-[160px] px-2 py-1 border border-slate-300 rounded"
                                    />
                                    <input
                                      value={addendumDrafts[wr.id]?.reason || ''}
                                      onChange={(e) =>
                                        setAddendumDrafts((prev) => ({
                                          ...prev,
                                          [wr.id]: { text: prev[wr.id]?.text || '', reason: e.target.value },
                                        }))
                                      }
                                      placeholder="Reason (min 5 chars)"
                                      className="w-44 px-2 py-1 border border-slate-300 rounded"
                                    />
                                    <button
                                      type="button"
                                      onClick={() => handleAddRoundAddendum(wr.id)}
                                      className="px-2.5 py-1 font-medium text-teal-800 border border-teal-300 hover:bg-teal-50 rounded"
                                    >
                                      Add Addendum
                                    </button>
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}

                  {chartTab === 'meds' && (
                    <div className="space-y-4">
                      {canOrderIpdMeds && (
                        <StructuredRxBuilder
                          mode="ipd"
                          admissionId={chartAdmission.id}
                          visitId={chartAdmission.visit_id || undefined}
                          patientAllergies={chartAdmission.allergies}
                          medCatalog={medCatalog}
                          editingRx={editingRx}
                          onCancelEdit={() => setEditingRx(null)}
                          onCreated={() => {
                            loadChartStatement(chartAdmission.id);
                            loadIpd();
                          }}
                          onNotify={onNotify}
                          disabled={chartAdmission.status === 'discharged'}
                        />
                      )}

                      {chartDetail.prescriptions && chartDetail.prescriptions.length > 0 && (
                        <div className="border border-slate-200 rounded-md overflow-hidden">
                          <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 font-semibold text-slate-900">
                            Inpatient &amp; Discharge E-Prescriptions
                          </div>
                          <div className="divide-y divide-slate-100">
                            {chartDetail.prescriptions.map((pr) => (
                              <div key={pr.id} className="p-3.5 space-y-1.5">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="font-mono font-semibold text-slate-900">
                                    {pr.prescription_number || `RX-#${pr.id}`}{' '}
                                    <span className="font-sans text-teal-800 uppercase">[{pr.prescription_type || 'INPATIENT'}]</span>{' '}
                                    <span className="font-sans font-normal text-slate-500 capitalize">
                                      · {pr.status.replace(/_/g, ' ')}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-1.5">
                                    <RxInlineActions
                                      rx={pr}
                                      canModify={canOrderIpdMeds}
                                      onEdit={(target) => setEditingRx(target)}
                                      onAction={(target, action) => setRxActionTarget({ rx: target, action })}
                                    />
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setPrintRequest({ type: 'pharmacy_prescription', prescriptionId: pr.id, mode: 'original' })
                                      }
                                      className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded"
                                    >
                                      <Printer className="w-3 h-3" />
                                      <span>Print</span>
                                    </button>
                                  </div>
                                </div>
                                <div className="space-y-1">
                                  {(pr.items || []).map((it) => (
                                    <div key={it.id} className="text-slate-700">
                                      • <strong>{it.generic_name} {it.strength}</strong> — {it.dosage} ({it.route || 'Oral'}) · {it.frequency} × {it.duration_days}d · Qty {it.quantity}
                                      {it.prn_condition ? ` · PRN: ${it.prn_condition}` : ''}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {canOrderIpdMeds && chartAdmission.status !== 'discharged' && (
                        <form onSubmit={handleSaveMedOrder} className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-3">
                          <div className="font-semibold text-slate-900">Quick Direct MAR Order (Nurse Administration Schedule)</div>
                          <div className="grid grid-cols-1 sm:grid-cols-6 gap-2.5">
                            {medCatalog.length > 0 && (
                              <div className="sm:col-span-2">
                                <label className="block text-slate-600 mb-1">Formulary Pick (Opt)</label>
                                <select
                                  value={medOrderForm.medicine_id}
                                  onChange={(e) => {
                                    const picked = medCatalog.find((m) => String(m.id) === e.target.value);
                                    setMedOrderForm((prev) => ({
                                      ...prev,
                                      medicine_id: e.target.value,
                                      medicine_name: picked ? `${picked.generic_name} ${picked.strength}`.trim() : prev.medicine_name,
                                    }));
                                  }}
                                  className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                                >
                                  <option value="">Custom / Free text</option>
                                  {medCatalog.map((m) => (
                                    <option key={m.id} value={m.id}>
                                      {m.generic_name} {m.strength}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            )}
                            <div className={medCatalog.length > 0 ? 'sm:col-span-2' : 'sm:col-span-3'}>
                              <label className="block font-medium text-slate-700 mb-1">Medication Name *</label>
                              <input
                                required
                                value={medOrderForm.medicine_name}
                                onChange={(e) => setMedOrderForm({ ...medOrderForm, medicine_name: e.target.value })}
                                placeholder="e.g. Ceftriaxone 1g"
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                            </div>
                            <div className={medCatalog.length > 0 ? 'sm:col-span-2' : 'sm:col-span-3'}>
                              <label className="block font-medium text-slate-700 mb-1">Dose *</label>
                              <input
                                required
                                value={medOrderForm.dose}
                                onChange={(e) => setMedOrderForm({ ...medOrderForm, dose: e.target.value })}
                                placeholder="e.g. 1g"
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                            </div>
                            <div className="sm:col-span-2">
                              <label className="block text-slate-600 mb-1">Route</label>
                              <select
                                value={medOrderForm.route}
                                onChange={(e) => setMedOrderForm({ ...medOrderForm, route: e.target.value })}
                                className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                              >
                                <option value="Oral">Oral</option>
                                <option value="IV">IV</option>
                                <option value="IM">IM</option>
                                <option value="SC">SC</option>
                                <option value="Topical">Topical</option>
                                <option value="Inhaled">Inhaled</option>
                              </select>
                            </div>
                            <div className="sm:col-span-2">
                              <label className="block text-slate-600 mb-1">Frequency</label>
                              <select
                                value={medOrderForm.frequency}
                                onChange={(e) => setMedOrderForm({ ...medOrderForm, frequency: e.target.value })}
                                className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                              >
                                <option value="OD">OD (08:00)</option>
                                <option value="BID">BID (08:00, 20:00)</option>
                                <option value="TID">TID (08:00, 14:00, 20:00)</option>
                                <option value="QID">QID (06, 12, 18, 23)</option>
                                <option value="STAT">STAT (Immediate)</option>
                                <option value="PRN">PRN (As needed)</option>
                              </select>
                            </div>
                            <div className="sm:col-span-2 flex items-end justify-between gap-2">
                              <label className="inline-flex items-center gap-1.5 py-1.5 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={medOrderForm.prn}
                                  onChange={(e) => setMedOrderForm({ ...medOrderForm, prn: e.target.checked })}
                                />
                                <span>PRN only</span>
                              </label>
                              <button type="submit" className="px-3.5 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap">
                                Add to MAR
                              </button>
                            </div>
                          </div>
                        </form>
                      )}

                      <div className="divide-y divide-slate-200 border border-slate-200 rounded-md">
                        {(!chartDetail.medicationOrders || chartDetail.medicationOrders.length === 0) ? (
                          <div className="p-6 text-center text-slate-500">No inpatient MAR orders yet.</div>
                        ) : (
                          chartDetail.medicationOrders.map((mo) => (
                            <div key={mo.id} className="p-3.5 flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <div className="font-semibold text-slate-900">
                                  {mo.medicine_name} · {mo.dose}
                                </div>
                                <div className="text-slate-500 font-mono">
                                  {mo.route} · {mo.frequency}{mo.prn === 1 ? ' (PRN)' : ''} · Ordered by {mo.ordered_by_name || 'Clinician'}
                                </div>
                                {mo.discontinue_reason && (
                                  <div className="text-red-700 text-[11px] mt-0.5">
                                    Stopped ({mo.discontinued_by_name || 'MD'}): {mo.discontinue_reason}
                                  </div>
                                )}
                              </div>
                              <div className="flex items-center gap-2 font-mono">
                                <span className={mo.status === 'stopped' ? 'text-red-700 font-semibold' : 'text-emerald-700 font-semibold'}>
                                  {mo.status}
                                </span>
                                {mo.status === 'active' && canOrderIpdMeds && chartAdmission.status !== 'discharged' && (
                                  <button
                                    type="button"
                                    onClick={() => setDiscontinueMarTarget({ orderId: mo.id, name: mo.medicine_name })}
                                    className="px-2 py-0.5 font-sans text-[11px] font-medium text-red-700 border border-red-200 hover:bg-red-50 rounded"
                                  >
                                    Discontinue MAR
                                  </button>
                                )}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}

                  {chartTab === 'diagnostics' && (
                    <div className="space-y-4">
                      {chartAdmission.status !== 'discharged' && (
                        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                          {canOrderLab && (
                            <form onSubmit={handleOrderIpdLab} className="p-3.5 bg-slate-50 border border-slate-200 rounded space-y-2.5">
                              <div className="font-semibold text-slate-900">Order Inpatient Lab</div>
                              <select
                                value={ipdLabId}
                                onChange={(e) => setIpdLabId(e.target.value)}
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              >
                                {labCatalog.map((t) => (
                                  <option key={t.id} value={t.id}>{t.code} — {t.name}</option>
                                ))}
                              </select>
                              <div className="flex gap-2">
                                <select
                                  value={ipdLabUrgency}
                                  onChange={(e) => setIpdLabUrgency(e.target.value as UrgencyLevel)}
                                  className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                                >
                                  <option value="routine">Routine</option>
                                  <option value="urgent">Urgent</option>
                                  <option value="STAT">STAT</option>
                                </select>
                                <button type="submit" className="flex-1 px-3 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded">
                                  Order Lab
                                </button>
                              </div>
                            </form>
                          )}

                          {canOrderImaging && (
                            <form onSubmit={handleOrderIpdImaging} className="p-3.5 bg-slate-50 border border-slate-200 rounded space-y-2.5">
                              <div className="font-semibold text-slate-900">Order Inpatient Imaging</div>
                              <select
                                value={ipdImgId}
                                onChange={(e) => setIpdImgId(e.target.value)}
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              >
                                {imgCatalog.map((ic) => (
                                  <option key={ic.id} value={ic.id}>[{ic.modality}] {ic.name}</option>
                                ))}
                              </select>
                              <input
                                value={ipdImgQuestion}
                                onChange={(e) => setIpdImgQuestion(e.target.value)}
                                placeholder="Clinical question..."
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                              <div className="flex gap-2">
                                <select
                                  value={ipdImgUrgency}
                                  onChange={(e) => setIpdImgUrgency(e.target.value as UrgencyLevel)}
                                  className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                                >
                                  <option value="routine">Routine</option>
                                  <option value="urgent">Urgent</option>
                                  <option value="STAT">STAT</option>
                                </select>
                                <button type="submit" className="flex-1 px-3 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded">
                                  Order Scan
                                </button>
                              </div>
                            </form>
                          )}

                          {canWriteRounds && (
                            <form onSubmit={handleOrderIpdReferral} className="p-3.5 bg-slate-50 border border-slate-200 rounded space-y-2.5">
                              <div className="font-semibold text-slate-900">Specialist / Procedure Referral</div>
                              <div className="grid grid-cols-2 gap-2">
                                <select
                                  value={ipdReferralForm.referral_type}
                                  onChange={(e) => setIpdReferralForm({ ...ipdReferralForm, referral_type: e.target.value })}
                                  className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                                >
                                  <option value="specialist">Specialist Consult</option>
                                  <option value="procedure">Inpatient Procedure</option>
                                  <option value="physiotherapy">Physiotherapy</option>
                                  <option value="external">External Transfer</option>
                                </select>
                                <select
                                  value={ipdReferralForm.urgency}
                                  onChange={(e) => setIpdReferralForm({ ...ipdReferralForm, urgency: e.target.value as UrgencyLevel })}
                                  className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                                >
                                  <option value="routine">Routine</option>
                                  <option value="urgent">Urgent</option>
                                  <option value="STAT">STAT</option>
                                </select>
                              </div>
                              <input
                                required
                                value={ipdReferralForm.target_specialty}
                                onChange={(e) => setIpdReferralForm({ ...ipdReferralForm, target_specialty: e.target.value })}
                                placeholder="Target specialty / service..."
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                              <div className="flex gap-2">
                                <input
                                  required
                                  value={ipdReferralForm.reason}
                                  onChange={(e) => setIpdReferralForm({ ...ipdReferralForm, reason: e.target.value })}
                                  placeholder="Clinical reason..."
                                  className="flex-1 px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                                />
                                <button type="submit" className="px-3 py-1.5 font-medium text-white bg-slate-900 hover:bg-slate-800 rounded">
                                  Refer
                                </button>
                              </div>
                            </form>
                          )}
                        </div>
                      )}

                      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                        <div className="border border-slate-200 rounded-md overflow-hidden">
                          <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 font-semibold text-slate-900">
                            Inpatient Lab &amp; Imaging Orders
                          </div>
                          <div className="divide-y divide-slate-100">
                            {(!chartDetail.labOrders?.length && !chartDetail.imagingOrders?.length) ? (
                              <div className="p-4 text-center text-slate-500">No diagnostic orders linked to this admission.</div>
                            ) : (
                              <>
                                {(chartDetail.labOrders || []).map((l) => (
                                  <div key={`il-${l.id}`} className="p-3 flex items-center justify-between gap-2">
                                    <div>
                                      <div className="font-semibold text-slate-900">
                                        {l.test_name}{' '}
                                        {l.urgency && l.urgency !== 'routine' && (
                                          <span className="font-mono text-red-700 uppercase">[{l.urgency}]</span>
                                        )}
                                      </div>
                                      <div className="font-mono text-slate-500">
                                        {l.result_value ? `${l.result_value} ${l.unit || ''}` : l.status}
                                      </div>
                                    </div>
                                    {l.status === 'verified' && (
                                      <button
                                        type="button"
                                        onClick={() => setPrintRequest({ type: 'lab', orderId: l.id })}
                                        className="px-2 py-1 border border-slate-200 rounded hover:bg-slate-50"
                                      >
                                        Report
                                      </button>
                                    )}
                                  </div>
                                ))}
                                {(chartDetail.imagingOrders || []).map((im) => (
                                  <div key={`ii-${im.id}`} className="p-3 flex items-center justify-between gap-2">
                                    <div>
                                      <div className="font-semibold text-slate-900">
                                        [{im.modality}] {im.exam_name}{' '}
                                        {im.urgency && im.urgency !== 'routine' && (
                                          <span className="font-mono text-red-700 uppercase">[{im.urgency}]</span>
                                        )}
                                      </div>
                                      <div className="text-slate-600">{im.impression || im.status}</div>
                                    </div>
                                    {im.status === 'reported_final' && (
                                      <button
                                        type="button"
                                        onClick={() => setPrintRequest({ type: 'imaging', orderId: im.id })}
                                        className="px-2 py-1 border border-slate-200 rounded hover:bg-slate-50"
                                      >
                                        Report
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </>
                            )}
                          </div>
                        </div>

                        <div className="border border-slate-200 rounded-md overflow-hidden">
                          <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 font-semibold text-slate-900">
                            Referrals &amp; Consult Requests
                          </div>
                          <div className="divide-y divide-slate-100">
                            {(!chartDetail.referrals || chartDetail.referrals.length === 0) ? (
                              <div className="p-4 text-center text-slate-500">No specialist or procedure referrals recorded.</div>
                            ) : (
                              chartDetail.referrals.map((rf) => (
                                <div key={rf.id} className="p-3 space-y-0.5">
                                  <div className="flex justify-between font-semibold text-slate-900">
                                    <span>{rf.target_specialty} ({rf.referral_type})</span>
                                    <span className="font-mono uppercase text-teal-800">{rf.urgency} · {rf.status}</span>
                                  </div>
                                  <div className="text-slate-600">{rf.reason}</div>
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {chartTab === 'notes' && (
                    <div className="space-y-4">
                      {canWriteNotes && (
                        <form onSubmit={handleSaveNursingNote} className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-3">
                          <div className="font-semibold text-slate-900">Log Inpatient Nursing Note</div>
                          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                            <div>
                              <label className="block text-slate-600 mb-1">Note Type</label>
                              <select
                                value={noteForm.note_type}
                                onChange={(e) => setNoteForm({ ...noteForm, note_type: e.target.value })}
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              >
                                <option value="Shift Note">Shift Note</option>
                                <option value="Handover">Handover</option>
                                <option value="Intake/Output">Intake / Output</option>
                                <option value="Wound Care">Wound / IV Site Care</option>
                              </select>
                            </div>
                            <div className="sm:col-span-3">
                              <label className="block font-medium text-slate-700 mb-1">Nursing Observation *</label>
                              <input
                                required
                                value={noteForm.note}
                                onChange={(e) => setNoteForm({ ...noteForm, note: e.target.value })}
                                placeholder="Patient comfortable, IV site patent, output recorded..."
                                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                            </div>
                          </div>
                          <div className="flex justify-end">
                            <button type="submit" className="px-4 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded">
                              Log Nursing Note
                            </button>
                          </div>
                        </form>
                      )}
                      <div className="divide-y divide-slate-200 border border-slate-200 rounded-md">
                        {(!chartDetail.nursingNotes || chartDetail.nursingNotes.length === 0) ? (
                          <div className="p-6 text-center text-slate-500">No nursing notes recorded yet.</div>
                        ) : (
                          chartDetail.nursingNotes.map((nn) => (
                            <div key={nn.id} className="p-3.5 space-y-1">
                              <div className="flex justify-between font-mono text-slate-500">
                                <span className="font-semibold text-teal-800">{nn.note_type} · {nn.nurse_name || 'Ward Nurse'}</span>
                                <span>{nn.recorded_at}</span>
                              </div>
                              <div className="text-slate-800">{nn.note}</div>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}

                  {chartTab === 'vitals' && (
                    <div className="space-y-4">
                      {canRecordIpdVitals && chartAdmission.status !== 'discharged' && (
                        <form onSubmit={handleSaveIpdVitals} className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-3">
                          <div className="font-semibold text-slate-900">Record Ward Vitals Chart</div>
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                            <div>
                              <label className="block text-slate-600 mb-1">BP Systolic</label>
                              <input type="number" value={ipdVitalForm.bp_systolic} onChange={(e) => setIpdVitalForm({ ...ipdVitalForm, bp_systolic: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white font-mono" />
                            </div>
                            <div>
                              <label className="block text-slate-600 mb-1">BP Diastolic</label>
                              <input type="number" value={ipdVitalForm.bp_diastolic} onChange={(e) => setIpdVitalForm({ ...ipdVitalForm, bp_diastolic: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white font-mono" />
                            </div>
                            <div>
                              <label className="block text-slate-600 mb-1">Temp (°C)</label>
                              <input type="number" step="0.1" value={ipdVitalForm.temperature_c} onChange={(e) => setIpdVitalForm({ ...ipdVitalForm, temperature_c: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white font-mono" />
                            </div>
                            <div>
                              <label className="block text-slate-600 mb-1">SpO2 (%)</label>
                              <input type="number" value={ipdVitalForm.spo2} onChange={(e) => setIpdVitalForm({ ...ipdVitalForm, spo2: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white font-mono" />
                            </div>
                            <div>
                              <label className="block text-slate-600 mb-1">Pulse (bpm)</label>
                              <input type="number" value={ipdVitalForm.heart_rate} onChange={(e) => setIpdVitalForm({ ...ipdVitalForm, heart_rate: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white font-mono" />
                            </div>
                            <div>
                              <label className="block text-slate-600 mb-1">Resp Rate</label>
                              <input type="number" value={ipdVitalForm.respiratory_rate} onChange={(e) => setIpdVitalForm({ ...ipdVitalForm, respiratory_rate: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white font-mono" />
                            </div>
                            <div className="sm:col-span-2">
                              <label className="block text-slate-600 mb-1">Ward Observation Notes</label>
                              <input value={ipdVitalForm.notes} onChange={(e) => setIpdVitalForm({ ...ipdVitalForm, notes: e.target.value })} placeholder="Pain score, posture, O2 flow..." className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white" />
                            </div>
                          </div>
                          <div className="flex justify-end">
                            <button type="submit" className="px-4 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded">
                              Record Ward Vitals
                            </button>
                          </div>
                        </form>
                      )}
                      <div className="divide-y divide-slate-200 border border-slate-200 rounded-md">
                        {(!chartDetail.vitals || chartDetail.vitals.length === 0) ? (
                          <div className="p-6 text-center text-slate-500">No vitals recorded for this admission yet.</div>
                        ) : (
                          chartDetail.vitals.map((vt) => {
                            const tempVal = vt.temperature ?? vt.temperature_c;
                            const hrVal = vt.pulse ?? vt.heart_rate;
                            return (
                              <div key={vt.id} className="p-3 flex flex-wrap items-center justify-between gap-2">
                                <div className="font-mono tabular-nums text-slate-800">
                                  BP <strong>{vt.bp_systolic ?? '-'}/{vt.bp_diastolic ?? '-'}</strong> · Temp{' '}
                                  <strong className={Number(tempVal) >= 38.5 ? 'text-red-700' : 'text-slate-900'}>
                                    {tempVal ?? '-'}°C
                                  </strong>{' '}
                                  · Pulse <strong>{hrVal ?? '-'}</strong> · SpO2{' '}
                                  <strong className={Number(vt.spo2) < 92 ? 'text-red-700' : 'text-slate-900'}>
                                    {vt.spo2 ?? '-'}%
                                  </strong>{' '}
                                  · RR <strong>{vt.respiratory_rate ?? '-'}</strong>
                                  {vt.notes && <span className="font-sans text-slate-600"> — {vt.notes}</span>}
                                </div>
                                <div className="font-mono text-slate-400">
                                  {vt.recorded_by_name ? `${vt.recorded_by_name} · ` : ''}
                                  {vt.recorded_at}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Discontinue Direct MAR Order Modal */}
      {discontinueMarTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Discontinue MAR Order · {discontinueMarTarget.name}
              </h3>
              <button onClick={() => setDiscontinueMarTarget(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleDiscontinueMarOrder} className="p-6 space-y-4 text-xs">
              <div className="p-3 bg-amber-50 border border-amber-200 rounded text-amber-900">
                Stopping this MAR order immediately cancels all remaining due medication administration slots.
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Mandatory Reason * (min 3 chars)</label>
                <input
                  required
                  minLength={3}
                  value={discontinueMarReason}
                  onChange={(e) => setDiscontinueMarReason(e.target.value)}
                  placeholder="e.g. Course completed or switched to oral step-down"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md"
                />
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setDiscontinueMarTarget(null)} className="px-4 py-2 border border-slate-300 rounded-md">
                  Keep Active
                </button>
                <button type="submit" className="px-4 py-2 font-medium text-white bg-red-700 hover:bg-red-800 rounded-md">
                  Confirm Discontinue
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <RxActionModal
        target={rxActionTarget}
        onClose={() => setRxActionTarget(null)}
        onSuccess={() => {
          if (chartAdmission) loadChartStatement(chartAdmission.id);
          loadIpd();
        }}
        onNotify={onNotify}
      />

      <PrintDocumentModal request={printRequest} onClose={() => setPrintRequest(null)} />
    </div>
  );
};
