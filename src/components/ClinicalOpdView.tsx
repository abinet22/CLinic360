import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BedDouble,
  Check,
  CheckCircle2,
  ClipboardList,
  Edit3,
  Eye,
  FileText,
  FlaskConical,
  Lock,
  Pill,
  Plus,
  Printer,
  Scan,
  Send,
  Stethoscope,
  Syringe,
  Unlock,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useRealtimeSync } from '../lib/useRealtimeSync';
import type {
  ClinicalDiagnosis,
  ClinicalNoteAddendum,
  ClinicalReferral,
  DoctorAssignedAdmission,
  ImagingAttachment,
  ImagingCatalogItem,
  IpdStatement,
  LabOrder,
  LabPanelResultItem,
  NursingProcedure,
  PatientClinicalSnapshot,
  Prescription,
  ServiceItem,
  UrgencyLevel,
  UserContext,
  Visit,
  VitalsRecord,
  Ward,
} from '../types';
import { PrintDocumentModal, type PrintDocRequest } from './PrintDocumentModal';
import {
  RxActionModal,
  RxInlineActions,
  StructuredRxBuilder,
  type RxMedicineOption,
} from './clinical/StructuredRxBuilder';

import { cur } from '../lib/currency';
interface LabTestCatalog {
  id: number;
  code: string;
  name: string;
  price: number;
}

interface ClinicalReportRow {
  id: number;
  visit_number: string;
  visit_date: string;
  mrn: string;
  patient_name: string;
  diagnosis_code: string;
  diagnosis_text: string;
  treatment_plan: string | null;
  status: string;
  note_status?: string;
  workflow_stage: string | null;
  triage_priority: string;
  doctor_name: string;
  lab_count: number;
  imaging_count: number;
  rx_count: number;
}

interface ClinicalReportsPayload {
  summary?: {
    total_opd_visits?: number;
    signed_opd_notes?: number;
    total_admissions?: number;
    total_ward_rounds?: number;
    total_prescriptions?: number;
  };
  rxBreakdown?: Array<{ prescription_type: string; status: string; count: number }>;
  inpatientRows?: Array<{
    id: number;
    admission_number: string;
    admitted_date: string;
    mrn: string;
    patient_name: string;
    ward_name: string;
    room_number: string | null;
    bed_number: string | null;
    acuity_level: string | null;
    admission_diagnosis: string;
    status: string;
    attending_doctor_name: string;
    round_count: number;
  }>;
  rows: ClinicalReportRow[];
}

interface ClinicalOpdViewProps {
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
  initialSection?: 'all' | 'vitals_only' | 'consultations' | 'prescriptions' | 'lab_requests' | 'reports';
}

export const ClinicalOpdView: React.FC<ClinicalOpdViewProps> = ({ user, onNotify, initialSection }) => {
  const [section, setSection] = useState<'all' | 'vitals_only' | 'consultations' | 'prescriptions' | 'lab_requests' | 'reports'>(
    initialSection || 'all'
  );
  const [visits, setVisits] = useState<Visit[]>([]);
  const [selectedVisitId, setSelectedVisitId] = useState<number | null>(null);
  const [doctorLabOrders, setDoctorLabOrders] = useState<LabOrder[]>([]);
  const [doctorPrescriptions, setDoctorPrescriptions] = useState<Prescription[]>([]);
  const [clinicalReportsData, setClinicalReportsData] = useState<ClinicalReportsPayload>({ rows: [] });
  const [reportFrom, setReportFrom] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return d.toISOString().slice(0, 10);
  });
  const [reportTo, setReportTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [worklistLoading, setWorklistLoading] = useState(false);

  // Queue mode: OPD visits vs Inpatient Bed-Assigned Roster
  const [rosterMode, setRosterMode] = useState<'opd' | 'ipd_roster'>('opd');
  const [ipdRoster, setIpdRoster] = useState<DoctorAssignedAdmission[]>([]);
  const [ipdRosterSearch, setIpdRosterSearch] = useState('');
  const [ipdRosterWard, setIpdRosterWard] = useState('');
  const [ipdRosterAcuity, setIpdRosterAcuity] = useState('all');
  const [selectedAdmId, setSelectedAdmId] = useState<number | null>(null);
  const [selectedAdmDetail, setSelectedAdmDetail] = useState<IpdStatement | null>(null);
  const [ipdRoundForm, setIpdRoundForm] = useState({
    round_type: 'daily',
    condition_status: 'stable',
    subjective: '',
    objective: '',
    assessment: '',
    plan: '',
    clinical_goals: '',
    discharge_readiness: 'not_ready',
    note_status: 'draft' as 'draft' | 'signed',
  });

  const [visitDetail, setVisitDetail] = useState<{
    visit: Visit;
    vitals: VitalsRecord[];
    labOrders: Array<{
      id: number;
      test_name: string;
      urgency?: string;
      status: string;
      result_value: string | null;
      previous_result_value: string | null;
      abnormal_flag: string | null;
      critical_ack_at: string | null;
      invoice_status: string | null;
      panel_results_json?: string | null;
    }>;
    imagingOrders: Array<{
      id: number;
      exam_name: string;
      modality: string;
      urgency?: string;
      status: string;
      impression: string | null;
      invoice_status: string | null;
      attachment_count?: number;
    }>;
    prescriptions: Prescription[];
    nursingProcedures?: NursingProcedure[];
    diagnoses?: ClinicalDiagnosis[];
    addenda?: ClinicalNoteAddendum[];
    referrals?: ClinicalReferral[];
  } | null>(null);
  const [snapshot, setSnapshot] = useState<PatientClinicalSnapshot | null>(null);
  const [showSnapshot, setShowSnapshot] = useState(true);
  const [printRequest, setPrintRequest] = useState<PrintDocRequest | null>(null);

  const [labCatalog, setLabCatalog] = useState<LabTestCatalog[]>([]);
  const [imagingCatalog, setImagingCatalog] = useState<ImagingCatalogItem[]>([]);
  const [medCatalog, setMedCatalog] = useState<RxMedicineOption[]>([]);
  const [nursingCatalog, setNursingCatalog] = useState<ServiceItem[]>([]);
  const [wards, setWards] = useState<Ward[]>([]);

  const [vitalsForm, setVitalsForm] = useState({
    bp_systolic: '120',
    bp_diastolic: '80',
    temperature: '36.8',
    pulse: '76',
    respiratory_rate: '16',
    spo2: '98',
    weight_kg: '70',
    height_cm: '170',
    triage_priority: 'routine',
    notes: '',
  });

  const [consultForm, setConsultForm] = useState({
    chief_complaint: '',
    history_notes: '',
    exam_notes: '',
    diagnosis_code: '',
    diagnosis_text: '',
    clinical_goals: '',
    chronic_conditions: '',
    treatment_plan: '',
    follow_up_date: '',
  });
  const [diagnosesRows, setDiagnosesRows] = useState<
    Array<{ icd_code: string; description: string; diagnosis_type: 'primary' | 'secondary' }>
  >([{ icd_code: '', description: '', diagnosis_type: 'primary' }]);
  const [addendumForm, setAddendumForm] = useState({ addendum_text: '', reason: '' });

  const [selectedLabId, setSelectedLabId] = useState('');
  const [labUrgency, setLabUrgency] = useState<UrgencyLevel>('routine');
  const [selectedImagingId, setSelectedImagingId] = useState('');
  const [imagingUrgency, setImagingUrgency] = useState<UrgencyLevel>('routine');
  const [imagingQuestion, setImagingQuestion] = useState('');
  const [referralForm, setReferralForm] = useState({
    referral_type: 'specialist',
    target_specialty: '',
    urgency: 'routine' as UrgencyLevel,
    reason: '',
    clinical_summary: '',
  });

  const [selectedNurseCode, setSelectedNurseCode] = useState('');
  const [nurseQty, setNurseQty] = useState('1');
  const [nurseNotes, setNurseNotes] = useState('');
  const [nursePerformNow, setNursePerformNow] = useState(true);
  const [scanViewerOrder, setScanViewerOrder] = useState<{ id: number; exam_name: string; modality: string } | null>(null);
  const [scanAttachments, setScanAttachments] = useState<ImagingAttachment[]>([]);
  const [scanInvert, setScanInvert] = useState(false);

  const [stageFilter, setStageFilter] = useState<'all' | 'vital_room' | 'doctor_queue' | 'results_ready'>('all');
  const [vitalsBypassGate, setVitalsBypassGate] = useState(false);
  const [vitalsBypassReason, setVitalsBypassReason] = useState('');

  const [editingRx, setEditingRx] = useState<Prescription | null>(null);
  const [rxActionTarget, setRxActionTarget] = useState<{ rx: Prescription; action: 'cancel' | 'discontinue' } | null>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [showAdmitModal, setShowAdmitModal] = useState(false);
  const [admitWardId, setAdmitWardId] = useState('');
  const [admitDx, setAdmitDx] = useState('');

  // 24h vitals correction modal
  const [correctVitalTarget, setCorrectVitalTarget] = useState<VitalsRecord | null>(null);
  const [correctVitalForm, setCorrectVitalForm] = useState({
    bp_systolic: '',
    bp_diastolic: '',
    temperature: '',
    pulse: '',
    respiratory_rate: '',
    spo2: '',
    weight_kg: '',
    height_cm: '',
    notes: '',
    correction_reason: '',
  });

  // Order cancellation modal
  const [cancelOrderTarget, setCancelOrderTarget] = useState<{
    type: 'lab' | 'imaging' | 'nursing';
    id: number;
    label: string;
  } | null>(null);
  const [cancelOrderReason, setCancelOrderReason] = useState('');

  const canVitals = user.permissions.includes('vitals.create');
  const canBypassGate = user.permissions.includes('payment.gate.bypass');
  const canUpdateVisit = user.permissions.includes('visit.update');
  const canCloseVisit = user.permissions.includes('visit.close');
  const canReopenVisit = user.permissions.includes('visit.reopen');
  const canOrderLab = user.permissions.includes('order.lab.create');
  const canOrderImaging = user.permissions.includes('order.imaging.create');
  const canNursingOrder = user.permissions.includes('nursing.procedure.perform') || canOrderLab;
  const canCompleteNursing = user.permissions.includes('nursing.procedure.perform');
  const canPrescribe = user.permissions.includes('prescription.create');
  const canAdmit = user.permissions.includes('ipd.admission.create');
  const canReadIpdRoster = user.permissions.includes('ipd.admission.read');
  const canReadLabOrders = user.permissions.includes('lab.order.read') || canOrderLab;
  const canReadImagingOrders = user.permissions.includes('imaging.order.read') || canOrderImaging;
  const canReadRx = user.permissions.includes('pharmacy.prescription.read') || canPrescribe;
  const canSeeNursingSection =
    canNursingOrder || canCompleteNursing || user.roles.includes('MGR') || user.roles.includes('ADM');

  useEffect(() => {
    if (initialSection) {
      setSection(initialSection);
    }
  }, [initialSection]);

  const loadVisits = useCallback(async () => {
    try {
      const res = await apiFetch<{ visits: Visit[] }>('/api/visits');
      setVisits(res.visits);
      if (!selectedVisitId && res.visits[0]) {
        setSelectedVisitId(res.visits[0].id);
      }
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }, [onNotify, selectedVisitId]);

  const loadIpdRoster = useCallback(async () => {
    if (!canReadIpdRoster) return;
    try {
      const qs = new URLSearchParams();
      if (ipdRosterWard) qs.set('ward_id', ipdRosterWard);
      if (ipdRosterAcuity !== 'all') qs.set('acuity', ipdRosterAcuity);
      if (ipdRosterSearch.trim()) qs.set('q', ipdRosterSearch.trim());
      const res = await apiFetch<{ roster: DoctorAssignedAdmission[] }>(`/api/ipd/doctor-roster?${qs.toString()}`);
      setIpdRoster(res.roster || []);
      if (!selectedAdmId && res.roster[0]) {
        setSelectedAdmId(res.roster[0].id);
      }
    } catch {
      // non-fatal
    }
  }, [canReadIpdRoster, ipdRosterWard, ipdRosterAcuity, ipdRosterSearch, selectedAdmId]);

  const loadAdmDetail = useCallback(async (admId: number) => {
    try {
      const res = await apiFetch<IpdStatement>(`/api/ipd/admissions/${admId}/statement`);
      setSelectedAdmDetail(res);
      if (res.admission?.patient_id) {
        apiFetch<PatientClinicalSnapshot>(`/api/patients/${res.admission.patient_id}/clinical-snapshot`)
          .then(setSnapshot)
          .catch(() => {});
      }
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }, [onNotify]);

  const loadSectionData = useCallback(async () => {
    if (section === 'lab_requests' && canReadLabOrders) {
      setWorklistLoading(true);
      try {
        const res = await apiFetch<{ orders: LabOrder[] }>('/api/lab/orders');
        setDoctorLabOrders(res.orders || []);
      } catch (err) {
        onNotify((err as Error).message, 'error');
      } finally {
        setWorklistLoading(false);
      }
    } else if (section === 'prescriptions' && canReadRx) {
      setWorklistLoading(true);
      try {
        const res = await apiFetch<{ prescriptions: Prescription[] }>('/api/pharmacy/prescriptions');
        setDoctorPrescriptions(res.prescriptions || []);
      } catch (err) {
        onNotify((err as Error).message, 'error');
      } finally {
        setWorklistLoading(false);
      }
    } else if (section === 'reports') {
      setWorklistLoading(true);
      try {
        const res = await apiFetch<ClinicalReportsPayload>(
          `/api/reports/my-clinical-reports?from=${encodeURIComponent(reportFrom)}&to=${encodeURIComponent(reportTo)}`
        );
        setClinicalReportsData(res);
      } catch (err) {
        onNotify((err as Error).message, 'error');
      } finally {
        setWorklistLoading(false);
      }
    }
  }, [section, canReadLabOrders, canReadRx, reportFrom, reportTo, onNotify]);

  const loadVisitDetail = useCallback(async (id: number) => {
    try {
      const res = await apiFetch<NonNullable<typeof visitDetail>>(`/api/visits/${id}`);
      setVisitDetail(res);
      setConsultForm({
        chief_complaint: res.visit.chief_complaint || '',
        history_notes: res.visit.history_notes || '',
        exam_notes: res.visit.exam_notes || '',
        diagnosis_code: res.visit.diagnosis_code || '',
        diagnosis_text: res.visit.diagnosis_text || '',
        clinical_goals: res.visit.clinical_goals || '',
        chronic_conditions: res.visit.chronic_conditions || '',
        treatment_plan: res.visit.treatment_plan || '',
        follow_up_date: res.visit.follow_up_date || '',
      });
      if (res.diagnoses && res.diagnoses.length > 0) {
        setDiagnosesRows(
          res.diagnoses.map((d) => ({
            icd_code: d.icd_code || '',
            description: d.description || '',
            diagnosis_type: d.diagnosis_type === 'secondary' ? 'secondary' : 'primary',
          }))
        );
      } else {
        setDiagnosesRows([
          {
            icd_code: res.visit.diagnosis_code || '',
            description: res.visit.diagnosis_text || '',
            diagnosis_type: 'primary',
          },
        ]);
      }
      if (res.visit.patient_id) {
        apiFetch<PatientClinicalSnapshot>(`/api/patients/${res.visit.patient_id}/clinical-snapshot`)
          .then(setSnapshot)
          .catch(() => {});
      }
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }, [onNotify]);

  useEffect(() => {
    loadVisits();
    loadIpdRoster();
    Promise.all([
      apiFetch<{ labTests: LabTestCatalog[] }>('/api/catalog/lab-tests'),
      apiFetch<{ imagingCatalog: ImagingCatalogItem[] }>('/api/catalog/imaging'),
      apiFetch<{ medicines: RxMedicineOption[] }>('/api/catalog/medicines'),
      apiFetch<{ services: ServiceItem[] }>('/api/catalog/services'),
    ])
      .then(([labs, imgs, meds, svcs]) => {
        setLabCatalog(labs.labTests);
        setImagingCatalog(imgs.imagingCatalog);
        setMedCatalog(meds.medicines);
        const nurList = svcs.services.filter(
          (s) => s.code.startsWith('NUR-') || s.category === 'procedure' || s.category === 'nursing'
        );
        setNursingCatalog(nurList);
        if (labs.labTests[0]) setSelectedLabId(String(labs.labTests[0].id));
        if (imgs.imagingCatalog[0]) setSelectedImagingId(String(imgs.imagingCatalog[0].id));
        if (nurList[0]) setSelectedNurseCode(nurList[0].code);
      })
      .catch(() => {});

    if (canReadIpdRoster) {
      apiFetch<{ wards: Ward[] }>('/api/ipd/overview')
        .then((res) => {
          setWards(res.wards);
          if (res.wards[0]) setAdmitWardId(String(res.wards[0].id));
        })
        .catch(() => {});
    }
  }, [loadVisits, loadIpdRoster, canReadIpdRoster]);

  useEffect(() => {
    loadSectionData();
  }, [loadSectionData]);

  useEffect(() => {
    if (rosterMode === 'ipd_roster') {
      loadIpdRoster();
    }
  }, [rosterMode, loadIpdRoster]);

  useEffect(() => {
    if (rosterMode === 'ipd_roster' && selectedAdmId) {
      loadAdmDetail(selectedAdmId);
    }
  }, [rosterMode, selectedAdmId, loadAdmDetail]);

  useEffect(() => {
    if (selectedVisitId && rosterMode === 'opd') {
      setVitalsBypassGate(false);
      setVitalsBypassReason('');
      setEditingRx(null);
      loadVisitDetail(selectedVisitId);
    }
  }, [selectedVisitId, rosterMode, loadVisitDetail]);

  useRealtimeSync(
    ['visit:updated', 'vitals:recorded', 'lab:updated', 'imaging:updated', 'pharmacy:updated', 'payment:confirmed'],
    () => {
      loadVisits();
      if (rosterMode === 'ipd_roster') {
        loadIpdRoster();
        if (selectedAdmId) loadAdmDetail(selectedAdmId);
      } else if (selectedVisitId) {
        loadVisitDetail(selectedVisitId);
      }
      loadSectionData();
    }
  );

  async function handleSaveVitals(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedVisitId) return;
    try {
      const res = await apiFetch<{ bmi: number | null; earlyWarningFlag: boolean }>(
        `/api/visits/${selectedVisitId}/vitals`,
        {
          method: 'POST',
          body: JSON.stringify({
            ...vitalsForm,
            bp_systolic: Number(vitalsForm.bp_systolic),
            bp_diastolic: Number(vitalsForm.bp_diastolic),
            temperature: Number(vitalsForm.temperature),
            pulse: Number(vitalsForm.pulse),
            respiratory_rate: Number(vitalsForm.respiratory_rate),
            spo2: Number(vitalsForm.spo2),
            weight_kg: Number(vitalsForm.weight_kg),
            height_cm: Number(vitalsForm.height_cm),
            bypass_payment_gate: vitalsBypassGate,
            bypass_reason: vitalsBypassGate ? vitalsBypassReason : undefined,
          }),
        }
      );
      onNotify(
        `Vitals recorded (BMI ${res.bmi ?? '-'})${res.earlyWarningFlag ? ' · Early-warning vitals alert flagged' : ''} · Routed to Doctor queue`,
        'success'
      );
      setVitalsBypassGate(false);
      setVitalsBypassReason('');
      loadVisitDetail(selectedVisitId);
      loadVisits();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  function openCorrectVital(vt: VitalsRecord) {
    setCorrectVitalTarget(vt);
    setCorrectVitalForm({
      bp_systolic: vt.bp_systolic != null ? String(vt.bp_systolic) : '',
      bp_diastolic: vt.bp_diastolic != null ? String(vt.bp_diastolic) : '',
      temperature: vt.temperature != null ? String(vt.temperature) : '',
      pulse: vt.pulse != null ? String(vt.pulse) : '',
      respiratory_rate: vt.respiratory_rate != null ? String(vt.respiratory_rate) : '',
      spo2: vt.spo2 != null ? String(vt.spo2) : '',
      weight_kg: vt.weight_kg != null ? String(vt.weight_kg) : '',
      height_cm: vt.height_cm != null ? String(vt.height_cm) : '',
      notes: vt.notes || '',
      correction_reason: '',
    });
  }

  async function handleSubmitCorrectVital(e: React.FormEvent) {
    e.preventDefault();
    if (!correctVitalTarget || !selectedVisitId) return;
    try {
      await apiFetch(`/api/vitals/${correctVitalTarget.id}/correct`, {
        method: 'POST',
        body: JSON.stringify({
          bp_systolic: correctVitalForm.bp_systolic ? Number(correctVitalForm.bp_systolic) : undefined,
          bp_diastolic: correctVitalForm.bp_diastolic ? Number(correctVitalForm.bp_diastolic) : undefined,
          temperature: correctVitalForm.temperature ? Number(correctVitalForm.temperature) : undefined,
          pulse: correctVitalForm.pulse ? Number(correctVitalForm.pulse) : undefined,
          respiratory_rate: correctVitalForm.respiratory_rate ? Number(correctVitalForm.respiratory_rate) : undefined,
          spo2: correctVitalForm.spo2 ? Number(correctVitalForm.spo2) : undefined,
          weight_kg: correctVitalForm.weight_kg ? Number(correctVitalForm.weight_kg) : undefined,
          height_cm: correctVitalForm.height_cm ? Number(correctVitalForm.height_cm) : undefined,
          notes: correctVitalForm.notes || undefined,
          correction_reason: correctVitalForm.correction_reason,
        }),
      });
      onNotify(`Vitals amendment recorded for entry #${correctVitalTarget.id}`, 'success');
      setCorrectVitalTarget(null);
      loadVisitDetail(selectedVisitId);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleCancelOrderSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!cancelOrderTarget || !selectedVisitId) return;
    try {
      await apiFetch(`/api/orders/${cancelOrderTarget.type}/${cancelOrderTarget.id}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: cancelOrderReason }),
      });
      onNotify(`Cancelled ${cancelOrderTarget.label} and voided unpaid invoice`, 'success');
      setCancelOrderTarget(null);
      setCancelOrderReason('');
      loadVisitDetail(selectedVisitId);
      loadVisits();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleSaveConsult(actionMode: 'draft' | 'sign') {
    if (!selectedVisitId) return;
    const validDiags = diagnosesRows
      .filter((d) => d.description.trim() || d.icd_code.trim())
      .map((d) => ({
        icd_code: d.icd_code.trim() || undefined,
        description: d.description.trim() || d.icd_code.trim(),
        diagnosis_type: d.diagnosis_type,
      }));
    try {
      const res = await apiFetch<{ noteStatus: string; followUpAppointmentId?: number | null }>(
        `/api/visits/${selectedVisitId}/consultation`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            ...consultForm,
            action: actionMode,
            diagnoses: validDiags.length > 0 ? validDiags : undefined,
          }),
        }
      );
      onNotify(
        actionMode === 'sign'
          ? `Consultation note signed & locked${res.followUpAppointmentId ? ' · Follow-up appointment scheduled' : ''}`
          : `Consultation draft saved${res.followUpAppointmentId ? ' · Follow-up appointment scheduled' : ''}`,
        'success'
      );
      loadVisitDetail(selectedVisitId);
      loadVisits();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleAddVisitAddendum(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedVisitId) return;
    try {
      await apiFetch(`/api/visits/${selectedVisitId}/addenda`, {
        method: 'POST',
        body: JSON.stringify(addendumForm),
      });
      onNotify('Post-sign clinical addendum appended & audited', 'success');
      setAddendumForm({ addendum_text: '', reason: '' });
      loadVisitDetail(selectedVisitId);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleOrderLab() {
    if (!selectedVisitId || !selectedLabId) return;
    try {
      const res = await apiFetch<{ invoiceNumber: string }>(`/api/visits/${selectedVisitId}/orders/lab`, {
        method: 'POST',
        body: JSON.stringify({ test_id: Number(selectedLabId), urgency: labUrgency }),
      });
      onNotify(`Lab test (${labUrgency}) ordered · Invoice ${res.invoiceNumber} created`, 'success');
      loadVisitDetail(selectedVisitId);
      loadSectionData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleOrderImaging() {
    if (!selectedVisitId || !selectedImagingId) return;
    try {
      const res = await apiFetch<{ invoiceNumber: string }>(`/api/visits/${selectedVisitId}/orders/imaging`, {
        method: 'POST',
        body: JSON.stringify({
          catalog_id: Number(selectedImagingId),
          clinical_question: imagingQuestion || undefined,
          urgency: imagingUrgency,
        }),
      });
      onNotify(`Imaging (${imagingUrgency}) ordered · Invoice ${res.invoiceNumber} created`, 'success');
      setImagingQuestion('');
      loadVisitDetail(selectedVisitId);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleCreateReferral(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedVisitId) return;
    try {
      await apiFetch(`/api/visits/${selectedVisitId}/referrals`, {
        method: 'POST',
        body: JSON.stringify(referralForm),
      });
      onNotify('Specialist / procedure referral created', 'success');
      setReferralForm({
        referral_type: 'specialist',
        target_specialty: '',
        urgency: 'routine',
        reason: '',
        clinical_summary: '',
      });
      loadVisitDetail(selectedVisitId);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleUpdateReferralStatus(refId: number, status: string) {
    if (!selectedVisitId) return;
    try {
      await apiFetch(`/api/referrals/${refId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      onNotify(`Referral updated to ${status}`, 'success');
      loadVisitDetail(selectedVisitId);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleSaveIpdQuickRound(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedAdmId) return;
    try {
      await apiFetch(`/api/ipd/admissions/${selectedAdmId}/rounds`, {
        method: 'POST',
        body: JSON.stringify(ipdRoundForm),
      });
      onNotify(`Ward round (${ipdRoundForm.note_status}) saved`, 'success');
      setIpdRoundForm({
        round_type: 'daily',
        condition_status: 'stable',
        subjective: '',
        objective: '',
        assessment: '',
        plan: '',
        clinical_goals: '',
        discharge_readiness: 'not_ready',
        note_status: 'draft',
      });
      loadAdmDetail(selectedAdmId);
      loadIpdRoster();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleOrderNursingProcedure(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedVisitId || !selectedNurseCode) return;
    try {
      const res = await apiFetch<{ invoiceNumber: string }>(`/api/visits/${selectedVisitId}/nursing-procedures`, {
        method: 'POST',
        body: JSON.stringify({
          service_code: selectedNurseCode,
          quantity: Number(nurseQty || 1),
          notes: nurseNotes || undefined,
          perform_now: canCompleteNursing ? nursePerformNow : false,
        }),
      });
      onNotify(`Nursing procedure billed (${res.invoiceNumber})`, 'success');
      setNurseNotes('');
      setNurseQty('1');
      loadVisitDetail(selectedVisitId);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleCompleteNursingProcedure(procId: number) {
    if (!selectedVisitId) return;
    try {
      await apiFetch(`/api/nursing-procedures/${procId}/complete`, {
        method: 'PATCH',
        body: JSON.stringify({}),
      });
      onNotify('Nursing procedure marked completed', 'success');
      loadVisitDetail(selectedVisitId);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleOpenScans(order: { id: number; exam_name: string; modality: string }) {
    setScanViewerOrder(order);
    setScanInvert(false);
    try {
      const res = await apiFetch<{ attachments: ImagingAttachment[] }>(`/api/imaging/orders/${order.id}/attachments`);
      setScanAttachments(res.attachments);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleAckCriticalLab(orderId: number) {
    if (!selectedVisitId) return;
    try {
      await apiFetch(`/api/lab/orders/${orderId}`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'ack_critical' }),
      });
      onNotify('Critical lab result acknowledged & logged', 'success');
      if (selectedVisitId) loadVisitDetail(selectedVisitId);
      loadSectionData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleAdmitFromVisit(e: React.FormEvent) {
    e.preventDefault();
    if (!visitDetail) return;
    try {
      const res = await apiFetch<{ admissionNumber: string }>('/api/ipd/admissions', {
        method: 'POST',
        body: JSON.stringify({
          patient_id: visitDetail.visit.patient_id,
          visit_id: visitDetail.visit.id,
          ward_id: Number(admitWardId),
          admission_diagnosis: admitDx || visitDetail.visit.diagnosis_text || 'Inpatient observation',
        }),
      });
      onNotify(`Inpatient admission ${res.admissionNumber} ordered`, 'success');
      setShowAdmitModal(false);
      setAdmitDx('');
      loadIpdRoster();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleCloseVisit() {
    if (!selectedVisitId) return;
    try {
      await apiFetch(`/api/visits/${selectedVisitId}/close`, { method: 'POST' });
      onNotify('Visit closed and locked', 'success');
      loadVisitDetail(selectedVisitId);
      loadVisits();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  async function handleReopenVisit() {
    if (!selectedVisitId || !reopenReason.trim()) return;
    try {
      await apiFetch(`/api/visits/${selectedVisitId}/reopen`, {
        method: 'POST',
        body: JSON.stringify({ reason: reopenReason }),
      });
      setReopenReason('');
      onNotify('Closed visit reopened and audited', 'success');
      loadVisitDetail(selectedVisitId);
      loadVisits();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  const v = visitDetail?.visit;
  const isClosed = v?.status === 'closed';
  const isNoteSigned = v?.note_status === 'signed';

  function formatWorkflowStage(item: Visit): { label: string; cls: string } {
    const st = item.workflow_stage;
    if (st === 'awaiting_payment') {
      return { label: 'Awaiting Payment', cls: 'text-red-700 font-semibold' };
    }
    if (st === 'paid_awaiting_vitals') {
      return { label: 'Paid - Awaiting Vitals', cls: 'text-teal-800 font-semibold' };
    }
    if (st === 'ready_for_doctor') {
      return { label: 'Ready for Doctor', cls: 'text-sky-700 font-semibold' };
    }
    if (st === 'results_ready' || item.results_ready) {
      return { label: 'Results Ready', cls: 'text-emerald-700 font-semibold' };
    }
    if (st === 'awaiting_diagnostics') {
      return { label: 'Awaiting Lab/Scan', cls: 'text-amber-700 font-medium' };
    }
    if (st === 'awaiting_pharmacy') {
      return { label: 'At Pharmacy', cls: 'text-indigo-700 font-medium' };
    }
    if (st === 'completed' || item.status === 'closed') {
      return { label: 'Completed', cls: 'text-slate-500' };
    }
    return { label: item.status.replace('_', ' '), cls: 'text-slate-600' };
  }

  const filteredVisits = visits.filter((item) => {
    if (stageFilter === 'all') return true;
    if (stageFilter === 'vital_room') {
      return item.workflow_stage === 'paid_awaiting_vitals' || item.workflow_stage === 'awaiting_payment';
    }
    if (stageFilter === 'doctor_queue') {
      return item.workflow_stage === 'ready_for_doctor' || item.workflow_stage === 'in_consultation';
    }
    if (stageFilter === 'results_ready') {
      return item.workflow_stage === 'results_ready' || Boolean(item.results_ready);
    }
    return true;
  });

  if (section === 'reports') {
    const clinicalReports = clinicalReportsData.rows || [];
    const summary = clinicalReportsData.summary;
    const rxBreakdown = clinicalReportsData.rxBreakdown || [];
    const inpatientRows = clinicalReportsData.inpatientRows || [];
    const completedCount = clinicalReports.filter((r) => r.status === 'closed').length;
    const totalLabs = clinicalReports.reduce((acc, r) => acc + Number(r.lab_count || 0), 0);
    const totalRx = summary?.total_prescriptions ?? clinicalReports.reduce((acc, r) => acc + Number(r.rx_count || 0), 0);

    return (
      <div className="space-y-5">
        <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900 flex items-center gap-2">
              <FileText className="w-4 h-4 text-teal-700" />
              <span>My Clinical Reports</span>
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              OPD consultations, signed notes, inpatient rounds, and structured e-prescription metrics scoped to your practice.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label className="text-slate-600">From</label>
            <input
              type="date"
              value={reportFrom}
              onChange={(e) => setReportFrom(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 rounded font-mono"
            />
            <label className="text-slate-600">To</label>
            <input
              type="date"
              value={reportTo}
              onChange={(e) => setReportTo(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 rounded font-mono"
            />
            <button
              type="button"
              onClick={() => loadSectionData()}
              className="px-3 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap"
            >
              Refresh
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
          <div className="bg-white border border-slate-200 rounded-lg p-4">
            <div className="text-xs text-slate-500">OPD Consultations</div>
            <div className="text-xl font-display font-semibold text-slate-900 mt-1 tabular-nums">
              {summary?.total_opd_visits ?? clinicalReports.length}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">{completedCount} closed</div>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-4">
            <div className="text-xs text-slate-500">Signed OPD Notes</div>
            <div className="text-xl font-display font-semibold text-emerald-700 mt-1 tabular-nums">
              {summary?.signed_opd_notes ?? clinicalReports.filter((r) => r.note_status === 'signed').length}
            </div>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-4">
            <div className="text-xs text-slate-500">Inpatient Admissions</div>
            <div className="text-xl font-display font-semibold text-slate-900 mt-1 tabular-nums">
              {summary?.total_admissions ?? inpatientRows.length}
            </div>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-4">
            <div className="text-xs text-slate-500">Ward Rounds</div>
            <div className="text-xl font-display font-semibold text-slate-900 mt-1 tabular-nums">
              {summary?.total_ward_rounds ?? 0}
            </div>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-4">
            <div className="text-xs text-slate-500">e-Prescriptions / Labs</div>
            <div className="text-xl font-display font-semibold text-teal-800 mt-1 tabular-nums">
              {totalRx} <span className="text-xs font-normal text-slate-400">/ {totalLabs} labs</span>
            </div>
          </div>
        </div>

        {rxBreakdown.length > 0 && (
          <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center gap-3 text-xs">
            <span className="font-semibold text-slate-800">Prescription Breakdown:</span>
            {rxBreakdown.map((b, i) => (
              <span key={i} className="px-2.5 py-1 bg-slate-50 border border-slate-200 rounded font-mono text-slate-700 tabular-nums">
                {b.prescription_type} · {b.status.replace(/_/g, ' ')}: <strong>{b.count}</strong>
              </span>
            ))}
          </div>
        )}

        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 text-xs font-semibold text-slate-900">
            Outpatient Consultations
          </div>
          {worklistLoading ? (
            <div className="p-8 text-center text-sm text-slate-500">Loading clinical reports...</div>
          ) : clinicalReports.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500">No assigned consultations found in this date range.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 font-medium text-slate-500">
                    <th className="py-2.5 px-4">Visit &amp; Date</th>
                    <th className="py-2.5 px-4">Patient</th>
                    <th className="py-2.5 px-4">Diagnosis (ICD-10)</th>
                    <th className="py-2.5 px-4 text-right">Lab / Img / Rx</th>
                    <th className="py-2.5 px-4">Note / Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {clinicalReports.map((row) => (
                    <tr key={row.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-mono">
                        <div className="font-semibold text-slate-900">{row.visit_number}</div>
                        <div className="text-slate-500">{row.visit_date}</div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900">{row.patient_name}</div>
                        <div className="font-mono text-slate-500">{row.mrn}</div>
                      </td>
                      <td className="py-3 px-4 max-w-sm">
                        <div className="font-medium text-slate-900">
                          <span className="font-mono text-teal-800 mr-1.5">[{row.diagnosis_code || '—'}]</span>
                          {row.diagnosis_text}
                        </div>
                        {row.treatment_plan && <div className="text-slate-500 truncate mt-0.5">{row.treatment_plan}</div>}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700">
                        {row.lab_count} / {row.imaging_count} / {row.rx_count}
                      </td>
                      <td className="py-3 px-4 capitalize font-medium text-slate-800">
                        {row.note_status === 'signed' ? 'Signed · ' : ''}
                        {row.status.replace('_', ' ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {inpatientRows.length > 0 && (
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 text-xs font-semibold text-slate-900">
              Inpatient Admissions &amp; Ward Rounds
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 font-medium text-slate-500">
                    <th className="py-2.5 px-4">Admission &amp; Date</th>
                    <th className="py-2.5 px-4">Patient</th>
                    <th className="py-2.5 px-4">Ward / Bed</th>
                    <th className="py-2.5 px-4">Diagnosis</th>
                    <th className="py-2.5 px-4 text-right">Rounds</th>
                    <th className="py-2.5 px-4">State</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {inpatientRows.map((row) => (
                    <tr key={row.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-mono">
                        <div className="font-semibold text-slate-900">{row.admission_number}</div>
                        <div className="text-slate-500">{row.admitted_date}</div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900">{row.patient_name}</div>
                        <div className="font-mono text-slate-500">{row.mrn}</div>
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-700">
                        {row.ward_name} · {row.room_number ? `${row.room_number} ` : ''}{row.bed_number || 'Unassigned'}
                      </td>
                      <td className="py-3 px-4 text-slate-700 max-w-xs truncate">{row.admission_diagnosis}</td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums">{row.round_count}</td>
                      <td className="py-3 px-4 capitalize text-slate-800">{row.status.replace('_', ' ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        <PrintDocumentModal request={printRequest} onClose={() => setPrintRequest(null)} />
      </div>
    );
  }

  if (section === 'lab_requests') {
    const openVisits = visits.filter((vi) => vi.status !== 'closed');
    return (
      <div className="space-y-5">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 flex items-center gap-2">
                <FlaskConical className="w-4 h-4 text-teal-700" />
                <span>Lab Requests</span>
              </h2>
              <p className="text-xs text-slate-500">
                Order laboratory investigations for your assigned patients and review verified or critical results.
              </p>
            </div>
          </div>
          {canOrderLab && openVisits.length > 0 && (
            <div className="pt-2 border-t border-slate-100 grid grid-cols-1 md:grid-cols-12 gap-2.5 items-center text-xs">
              <select
                value={selectedVisitId || ''}
                onChange={(e) => setSelectedVisitId(Number(e.target.value))}
                className="md:col-span-4 px-2.5 py-2 border border-slate-300 rounded bg-white"
              >
                {openVisits.map((vi) => (
                  <option key={vi.id} value={vi.id}>
                    {vi.visit_number} — {vi.first_name} {vi.last_name} ({vi.mrn})
                  </option>
                ))}
              </select>
              <select
                value={selectedLabId}
                onChange={(e) => setSelectedLabId(e.target.value)}
                className="md:col-span-4 px-2.5 py-2 border border-slate-300 rounded bg-white"
              >
                {labCatalog.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({cur()}{Number(t.price).toFixed(2)})
                  </option>
                ))}
              </select>
              <select
                value={labUrgency}
                onChange={(e) => setLabUrgency(e.target.value as UrgencyLevel)}
                className="md:col-span-2 px-2.5 py-2 border border-slate-300 rounded bg-white font-mono"
              >
                <option value="routine">Routine</option>
                <option value="urgent">Urgent</option>
                <option value="STAT">STAT</option>
              </select>
              <button
                type="button"
                onClick={handleOrderLab}
                className="md:col-span-2 px-3.5 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap"
              >
                Order Lab Test
              </button>
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          {worklistLoading ? (
            <div className="p-8 text-center text-sm text-slate-500">Loading lab requests...</div>
          ) : doctorLabOrders.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500">No laboratory requests found for your assigned patients.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 font-medium text-slate-500">
                    <th className="py-2.5 px-4">Order</th>
                    <th className="py-2.5 px-4">Patient</th>
                    <th className="py-2.5 px-4">Test</th>
                    <th className="py-2.5 px-4">Status &amp; Bill</th>
                    <th className="py-2.5 px-4">Result</th>
                    <th className="py-2.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {doctorLabOrders.map((lo) => (
                    <tr key={lo.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-mono">
                        <div className="font-semibold text-slate-900">
                          #{lo.id} · {lo.test_code}
                          {lo.urgency && lo.urgency !== 'routine' && (
                            <span className="ml-1.5 text-red-700 uppercase font-semibold">{lo.urgency}</span>
                          )}
                        </div>
                        <div className="text-slate-500">{lo.created_at}</div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900">{lo.first_name} {lo.last_name}</div>
                        <div className="font-mono text-slate-500">{lo.mrn}</div>
                      </td>
                      <td className="py-3 px-4 font-medium text-slate-900">{lo.test_name}</td>
                      <td className="py-3 px-4 font-mono">
                        <div className="capitalize text-slate-800">{lo.status}</div>
                        <div className="text-slate-500">{lo.invoice_number || 'Direct'} ({lo.invoice_status || 'n/a'})</div>
                      </td>
                      <td className="py-3 px-4 font-mono">
                        <span className={lo.abnormal_flag === 'critical' ? 'text-red-700 font-semibold' : 'text-slate-900'}>
                          {lo.result_value || 'Pending'}
                        </span>
                        {lo.abnormal_flag && lo.abnormal_flag !== 'normal' && (
                          <span className="ml-1.5 text-red-700 uppercase">({lo.abnormal_flag})</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right space-x-1.5 whitespace-nowrap">
                        {lo.abnormal_flag === 'critical' && !lo.critical_ack_at && canUpdateVisit && (
                          <button
                            onClick={() => handleAckCriticalLab(lo.id)}
                            className="px-2.5 py-1 text-xs font-medium text-white bg-red-700 hover:bg-red-800 rounded"
                          >
                            Ack Critical
                          </button>
                        )}
                        {(lo.status === 'verified' || lo.status === 'amended') && (
                          <button
                            onClick={() => setPrintRequest({ type: 'lab', orderId: lo.id })}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded"
                          >
                            <Printer className="w-3 h-3" />
                            <span>Print Report</span>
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
        <PrintDocumentModal request={printRequest} onClose={() => setPrintRequest(null)} />
      </div>
    );
  }

  if (section === 'prescriptions') {
    const openVisits = visits.filter((vi) => vi.status !== 'closed');
    const selectedOpenVisit = openVisits.find((vi) => vi.id === selectedVisitId) || openVisits[0] || null;
    return (
      <div className="space-y-5">
        {canPrescribe && (
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900 flex items-center gap-2">
                  <Pill className="w-4 h-4 text-teal-700" />
                  <span>Structured Outpatient &amp; Discharge e-Prescribing</span>
                </h2>
                <p className="text-xs text-slate-500">
                  Issue pharmacy-ready prescriptions with allergy/duplicate safety checks and live dispensary stock visibility.
                </p>
              </div>
            </div>
            {openVisits.length === 0 ? (
              <div className="text-xs text-slate-500">No open assigned visits available for prescribing.</div>
            ) : (
              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Assigned Patient Visit *</label>
                  <select
                    value={selectedOpenVisit?.id || ''}
                    onChange={(e) => setSelectedVisitId(Number(e.target.value))}
                    className="w-full max-w-xl px-2.5 py-2 text-xs border border-slate-300 rounded bg-white"
                  >
                    {openVisits.map((vi) => (
                      <option key={vi.id} value={vi.id}>
                        {vi.visit_number} — {vi.first_name} {vi.last_name} ({vi.mrn}) · Allergies: {vi.allergies || 'None'}
                      </option>
                    ))}
                  </select>
                </div>
                <StructuredRxBuilder
                  mode="opd"
                  visitId={selectedOpenVisit?.id}
                  patientAllergies={selectedOpenVisit?.allergies}
                  medCatalog={medCatalog}
                  editingRx={editingRx}
                  onCancelEdit={() => setEditingRx(null)}
                  onCreated={() => {
                    loadSectionData();
                    if (selectedOpenVisit) loadVisitDetail(selectedOpenVisit.id);
                  }}
                  onNotify={onNotify}
                />
              </div>
            )}
          </div>
        )}

        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
            <h3 className="font-display text-sm font-semibold text-slate-900">Issued Prescriptions</h3>
            <span className="text-xs font-mono text-slate-500 tabular-nums">{doctorPrescriptions.length} records</span>
          </div>
          {worklistLoading ? (
            <div className="p-8 text-center text-sm text-slate-500">Loading prescriptions...</div>
          ) : doctorPrescriptions.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500">No prescriptions recorded for your assigned patients.</div>
          ) : (
            <div className="divide-y divide-slate-100 text-xs">
              {doctorPrescriptions.map((pr) => (
                <div key={pr.id} className="p-4 flex flex-wrap items-start justify-between gap-3 hover:bg-slate-50/60">
                  <div className="space-y-1">
                    <div className="font-mono text-slate-500 flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-slate-900">{pr.prescription_number || `Rx #${pr.id}`}</span>
                      <span className="px-1.5 py-0.5 bg-slate-100 text-slate-700 rounded text-[10px]">
                        {pr.prescription_type || 'OUTPATIENT'}
                      </span>
                      <span>· {pr.visit_number || pr.admission_number || `Visit #${pr.visit_id}`}</span>
                      {pr.ward_name && (
                        <span className="text-teal-800">
                          · {pr.ward_name} {pr.room_number ? `${pr.room_number} ` : ''}{pr.bed_number || ''}
                        </span>
                      )}
                      <span>·</span>
                      <span className={`capitalize font-semibold ${pr.status === 'cancelled' || pr.status === 'discontinued' ? 'text-red-700' : 'text-slate-700'}`}>
                        {pr.status.replace(/_/g, ' ')}
                      </span>
                    </div>
                    <div className="font-medium text-slate-900">
                      {pr.first_name} {pr.last_name} <span className="font-mono text-slate-500">({pr.mrn})</span>
                    </div>
                    {(pr.items || []).map((it, idx) => (
                      <div key={idx} className="text-slate-700">
                        • {it.generic_name} {it.strength} — {it.dosage} {it.route ? `(${it.route}) ` : ''}· {it.frequency} × {it.duration_days}d (Qty {it.quantity}, Disp {it.dispensed_qty || 0})
                        {it.instructions ? ` · ${it.instructions}` : ''}
                      </div>
                    ))}
                    {(pr.cancel_reason || pr.discontinue_reason) && (
                      <div className="text-[11px] text-red-700">
                        Reason: {pr.cancel_reason || pr.discontinue_reason}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-slate-500">
                      {pr.invoice_number ? `${pr.invoice_number} (${pr.invoice_status || 'n/a'})` : pr.patient_type}
                    </span>
                    <RxInlineActions
                      rx={pr}
                      canModify={canPrescribe}
                      onEdit={(rx) => setEditingRx(rx)}
                      onAction={(rx, action) => setRxActionTarget({ rx, action })}
                    />
                    <button
                      onClick={() => setPrintRequest({ type: 'pharmacy_prescription', prescriptionId: pr.id, mode: 'original' })}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded whitespace-nowrap"
                    >
                      <Printer className="w-3 h-3" />
                      <span>Print Rx</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <RxActionModal
          target={rxActionTarget}
          onClose={() => setRxActionTarget(null)}
          onSuccess={() => {
            loadSectionData();
            if (selectedOpenVisit) loadVisitDetail(selectedOpenVisit.id);
          }}
          onNotify={onNotify}
        />
        <PrintDocumentModal request={printRequest} onClose={() => setPrintRequest(null)} />
      </div>
    );
  }

  const noteLocked = Boolean(isClosed || isNoteSigned);
  const filteredIpdRoster = ipdRoster;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
      {/* Left Queue / Bed Roster Panel */}
      <div className="lg:col-span-4 bg-white border border-slate-200 rounded-lg overflow-hidden self-start">
        <div className="px-4 py-3 border-b border-slate-200 space-y-2.5">
          {canReadIpdRoster && section !== 'vitals_only' && (
            <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-md text-xs font-medium">
              <button
                type="button"
                onClick={() => setRosterMode('opd')}
                className={`py-1.5 rounded transition-colors whitespace-nowrap ${
                  rosterMode === 'opd' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                OPD Queue ({visits.length})
              </button>
              <button
                type="button"
                onClick={() => setRosterMode('ipd_roster')}
                className={`py-1.5 rounded transition-colors whitespace-nowrap ${
                  rosterMode === 'ipd_roster' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Inpatient Beds ({ipdRoster.length})
              </button>
            </div>
          )}

          {rosterMode === 'opd' ? (
            <>
              <div className="flex items-center justify-between">
                <h2 className="font-display text-sm font-semibold text-slate-900">OPD &amp; Vital Room Queue</h2>
                <span className="text-xs font-mono text-slate-500 tabular-nums">{filteredVisits.length}/{visits.length}</span>
              </div>
              <div className="flex flex-wrap gap-1 p-1 bg-slate-100 rounded-md text-[11px] font-medium">
                {[
                  { id: 'all', label: 'All' },
                  { id: 'vital_room', label: 'Vital Room' },
                  { id: 'doctor_queue', label: 'Doctor Queue' },
                  { id: 'results_ready', label: 'Results Ready' },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setStageFilter(tab.id as typeof stageFilter)}
                    className={`px-2.5 py-1 rounded transition-colors ${
                      stageFilter === tab.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-sm font-semibold text-slate-900">Inpatient Bed-Assigned Roster</h2>
                <span className="text-xs font-mono text-slate-500 tabular-nums">{filteredIpdRoster.length} active</span>
              </div>
              <input
                value={ipdRosterSearch}
                onChange={(e) => setIpdRosterSearch(e.target.value)}
                placeholder="Search patient, MRN, bed..."
                className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
              />
              <div className="grid grid-cols-2 gap-2 text-xs">
                <select
                  value={ipdRosterWard}
                  onChange={(e) => setIpdRosterWard(e.target.value)}
                  className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="">All Wards</option>
                  {wards.map((w) => (
                    <option key={w.id} value={w.id}>{w.name}</option>
                  ))}
                </select>
                <select
                  value={ipdRosterAcuity}
                  onChange={(e) => setIpdRosterAcuity(e.target.value)}
                  className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="all">All Acuity</option>
                  <option value="critical">Critical</option>
                  <option value="guarded">Guarded</option>
                  <option value="stable">Stable</option>
                </select>
              </div>
            </div>
          )}
        </div>

        <div className="divide-y divide-slate-100 max-h-[680px] overflow-y-auto">
          {rosterMode === 'opd' ? (
            filteredVisits.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">No visits in this queue stage.</div>
            ) : (
              filteredVisits.map((item) => {
                const stage = formatWorkflowStage(item);
                return (
                  <button
                    key={item.id}
                    onClick={() => setSelectedVisitId(item.id)}
                    className={`w-full text-left p-4 transition-colors ${
                      selectedVisitId === item.id ? 'bg-teal-50/70' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs font-mono gap-2">
                      <span className="font-semibold text-slate-900">{item.visit_number}</span>
                      <span className={stage.cls}>{stage.label}</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="font-medium text-sm text-slate-900">
                        {item.first_name} {item.last_name}
                      </span>
                      <span
                        className={`text-[11px] font-mono ${
                          item.triage_priority === 'emergency'
                            ? 'text-red-700 font-semibold'
                            : item.triage_priority === 'urgent'
                              ? 'text-amber-700 font-medium'
                              : 'text-slate-400'
                        }`}
                      >
                        {item.triage_priority}
                      </span>
                    </div>
                    <div className="text-xs text-slate-500 truncate mt-0.5">
                      {item.mrn} · {item.doctor_name || 'Any Doctor'} · {item.chief_complaint || 'Consultation'}
                    </div>
                  </button>
                );
              })
            )
          ) : filteredIpdRoster.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">No assigned inpatients match the filter criteria.</div>
          ) : (
            filteredIpdRoster.map((adm) => (
              <button
                key={adm.id}
                onClick={() => setSelectedAdmId(adm.id)}
                className={`w-full text-left p-4 transition-colors ${
                  selectedAdmId === adm.id ? 'bg-teal-50/70' : 'hover:bg-slate-50'
                }`}
              >
                <div className="flex items-center justify-between text-xs font-mono gap-2">
                  <span className="font-semibold text-slate-900">
                    {adm.ward_name} · {adm.room_number ? `${adm.room_number} ` : ''}{adm.bed_number || 'Unplaced'}
                  </span>
                  <span
                    className={`uppercase font-semibold ${
                      adm.acuity_level === 'critical'
                        ? 'text-red-700'
                        : adm.acuity_level === 'guarded'
                          ? 'text-amber-700'
                          : 'text-emerald-700'
                    }`}
                  >
                    {adm.acuity_level || 'stable'}
                  </span>
                </div>
                <div className="mt-1 flex items-center justify-between gap-2">
                  <span className="font-medium text-sm text-slate-900">
                    {adm.first_name} {adm.last_name}
                  </span>
                  <span className="text-[11px] font-mono text-slate-500 tabular-nums">LOS {adm.days_stayed ?? 1}d</span>
                </div>
                <div className="text-xs text-slate-500 truncate mt-0.5">
                  {adm.mrn} · {adm.admission_diagnosis}
                </div>
                <div className="mt-1 text-[11px] font-mono text-slate-500 tabular-nums flex flex-wrap items-center gap-2">
                  {adm.latest_bp_systolic != null ? (
                    <span>
                      BP {adm.latest_bp_systolic}/{adm.latest_bp_diastolic} · SpO2 {adm.latest_spo2 ?? '-'}%
                    </span>
                  ) : (
                    <span>Vitals pending</span>
                  )}
                  {adm.latest_early_warning === 1 && <span className="text-red-700 font-semibold">EWS Alert</span>}
                  {adm.last_round_at && <span>· Round {adm.last_round_at.slice(0, 10)}</span>}
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      {/* Right Workspace */}
      <div className="lg:col-span-8 space-y-6">
        {rosterMode === 'ipd_roster' ? (
          !selectedAdmDetail ? (
            <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-sm text-slate-500">
              Select an admitted patient from your Inpatient Bed Roster to conduct ward rounds and manage orders.
            </div>
          ) : (() => {
            const adm = selectedAdmDetail.admission;
            const ipdReadOnly = adm.status === 'discharged';
            return (
              <>
                <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-500">
                      <span className="font-semibold text-slate-900">{adm.admission_number}</span>
                      <span>·</span>
                      <span>{adm.ward_name} · {adm.room_number ? `${adm.room_number} ` : ''}{adm.bed_number || 'No bed yet'}</span>
                      <span>·</span>
                      <span className="uppercase font-semibold text-teal-800">{adm.acuity_level || 'stable'}</span>
                    </div>
                    <h2 className="font-display text-lg font-semibold text-slate-900 mt-1">
                      {adm.first_name} {adm.last_name} <span className="font-mono text-xs text-slate-500">({adm.mrn})</span>
                    </h2>
                    <div className="text-xs text-slate-600 mt-1">
                      Attending: <strong>{adm.attending_doctor_name || adm.doctor_name}</strong>
                      <span className="mx-2 text-slate-300">|</span>
                      <span className={adm.allergies && adm.allergies !== 'None known' ? 'text-red-700 font-semibold' : 'text-slate-600'}>
                        Allergies: {adm.allergies || 'None known'}
                      </span>
                      {adm.chronic_conditions && (
                        <>
                          <span className="mx-2 text-slate-300">|</span>
                          <span>Chronic: {adm.chronic_conditions}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setPrintRequest({ type: 'ipd_statement', admissionId: adm.id })}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md whitespace-nowrap"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      <span>Print IPD Summary</span>
                    </button>
                  </div>
                </div>

                {/* Unified Patient Clinical Snapshot */}
                {snapshot && (
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setShowSnapshot((s) => !s)}
                      className="w-full px-5 py-3 border-b border-slate-200 flex items-center justify-between text-xs font-semibold text-slate-900 bg-slate-50/70"
                    >
                      <span className="inline-flex items-center gap-2">
                        <ClipboardList className="w-4 h-4 text-teal-700" />
                        <span>Unified Patient Clinical Snapshot</span>
                      </span>
                      <span className="font-mono text-slate-500">{showSnapshot ? 'Hide' : 'Show'}</span>
                    </button>
                    {showSnapshot && (
                      <div className="p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        <div className="p-3 bg-slate-50 border border-slate-200 rounded space-y-1">
                          <div className="font-semibold text-slate-800">Active OPD &amp; MAR Medications</div>
                          {snapshot.activeOpdMeds.length === 0 && snapshot.activeIpdMeds.length === 0 ? (
                            <div className="text-slate-500">No active medications recorded.</div>
                          ) : (
                            <div className="space-y-0.5 text-slate-700">
                              {snapshot.activeIpdMeds.slice(0, 4).map((m) => (
                                <div key={`ipd-${m.id}`}>[MAR] {m.medicine_name} · {m.dose} ({m.frequency})</div>
                              ))}
                              {snapshot.activeOpdMeds.slice(0, 4).map((m, i) => (
                                <div key={`opd-${i}`}>[{m.prescription_type}] {m.generic_name} {m.strength} · {m.dosage} {m.frequency}</div>
                              ))}
                            </div>
                          )}
                        </div>
                        <div className="p-3 bg-slate-50 border border-slate-200 rounded space-y-1">
                          <div className="font-semibold text-slate-800">Recent Diagnostics &amp; Encounters</div>
                          <div className="text-slate-700 space-y-0.5">
                            {snapshot.verifiedLabs.slice(0, 3).map((l) => (
                              <div key={l.id} className="font-mono">
                                [Lab] {l.test_code}: {l.result_value} ({l.abnormal_flag || 'normal'})
                              </div>
                            ))}
                            {snapshot.finalImaging.slice(0, 2).map((im) => (
                              <div key={im.id}>[Img] {im.exam_name}: {im.impression || 'Final'}</div>
                            ))}
                            {snapshot.verifiedLabs.length === 0 && snapshot.finalImaging.length === 0 && (
                              <div className="text-slate-500">No recent finalized lab or imaging results.</div>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Quick Ward Round SOAP */}
                {!ipdReadOnly && canUpdateVisit && (
                  <form onSubmit={handleSaveIpdQuickRound} className="bg-white border border-slate-200 rounded-lg p-5 space-y-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
                        <Stethoscope className="w-4 h-4 text-teal-700" />
                        <span>Ward Round Assessment (SOAP)</span>
                      </h3>
                      <div className="flex items-center gap-2">
                        <select
                          value={ipdRoundForm.round_type}
                          onChange={(e) => setIpdRoundForm({ ...ipdRoundForm, round_type: e.target.value })}
                          className="px-2 py-1 border border-slate-300 rounded bg-white"
                        >
                          <option value="daily">Daily Round</option>
                          <option value="admission_note">Admission Note</option>
                          <option value="consultant_review">Consultant Review</option>
                          <option value="night_cover">Night Cover</option>
                          <option value="pre_discharge">Pre-Discharge</option>
                        </select>
                        <select
                          value={ipdRoundForm.condition_status}
                          onChange={(e) => setIpdRoundForm({ ...ipdRoundForm, condition_status: e.target.value })}
                          className="px-2 py-1 border border-slate-300 rounded bg-white"
                        >
                          <option value="improving">Improving</option>
                          <option value="stable">Stable</option>
                          <option value="guarded">Guarded</option>
                          <option value="critical">Critical</option>
                        </select>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <textarea
                        rows={2}
                        value={ipdRoundForm.subjective}
                        onChange={(e) => setIpdRoundForm({ ...ipdRoundForm, subjective: e.target.value })}
                        placeholder="Subjective: Symptoms, overnight events..."
                        className="px-2.5 py-1.5 border border-slate-300 rounded"
                      />
                      <textarea
                        rows={2}
                        value={ipdRoundForm.objective}
                        onChange={(e) => setIpdRoundForm({ ...ipdRoundForm, objective: e.target.value })}
                        placeholder="Objective: Exam, drains, fluid balance, lab review..."
                        className="px-2.5 py-1.5 border border-slate-300 rounded"
                      />
                      <input
                        required
                        value={ipdRoundForm.assessment}
                        onChange={(e) => setIpdRoundForm({ ...ipdRoundForm, assessment: e.target.value })}
                        placeholder="Assessment * (working diagnosis / clinical progress)"
                        className="px-2.5 py-1.5 border border-slate-300 rounded"
                      />
                      <input
                        required
                        value={ipdRoundForm.plan}
                        onChange={(e) => setIpdRoundForm({ ...ipdRoundForm, plan: e.target.value })}
                        placeholder="Plan * (therapy, tests, discharge milestones)"
                        className="px-2.5 py-1.5 border border-slate-300 rounded"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-center">
                      <input
                        value={ipdRoundForm.clinical_goals}
                        onChange={(e) => setIpdRoundForm({ ...ipdRoundForm, clinical_goals: e.target.value })}
                        placeholder="Clinical goals / milestones..."
                        className="sm:col-span-2 px-2.5 py-1.5 border border-slate-300 rounded"
                      />
                      <select
                        value={ipdRoundForm.discharge_readiness}
                        onChange={(e) => setIpdRoundForm({ ...ipdRoundForm, discharge_readiness: e.target.value })}
                        className="px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                      >
                        <option value="not_ready">Discharge: Not Ready</option>
                        <option value="conditional">Discharge: Conditional</option>
                        <option value="ready">Discharge: Ready</option>
                      </select>
                    </div>
                    <div className="flex justify-end gap-2">
                      <button
                        type="submit"
                        onClick={() => setIpdRoundForm((f) => ({ ...f, note_status: 'draft' }))}
                        className="px-3.5 py-1.5 font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded whitespace-nowrap"
                      >
                        Save Draft Round
                      </button>
                      <button
                        type="submit"
                        onClick={() => setIpdRoundForm((f) => ({ ...f, note_status: 'signed' }))}
                        className="px-4 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap"
                      >
                        Save &amp; Sign Round
                      </button>
                    </div>
                  </form>
                )}

                {/* Inpatient / Discharge Structured e-Rx */}
                {canPrescribe && (
                  <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
                    <StructuredRxBuilder
                      mode="ipd"
                      admissionId={adm.id}
                      patientAllergies={adm.allergies}
                      medCatalog={medCatalog}
                      editingRx={editingRx}
                      onCancelEdit={() => setEditingRx(null)}
                      onCreated={() => loadAdmDetail(adm.id)}
                      onNotify={onNotify}
                      disabled={ipdReadOnly}
                    />
                    {selectedAdmDetail.prescriptions && selectedAdmDetail.prescriptions.length > 0 && (
                      <div className="divide-y divide-slate-100 border border-slate-200 rounded-md text-xs">
                        {selectedAdmDetail.prescriptions.map((pr) => (
                          <div key={pr.id} className="p-3 space-y-1">
                            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-slate-500">
                              <span>
                                <strong className="text-slate-900">{pr.prescription_number || `Rx #${pr.id}`}</strong> · {pr.prescription_type} · {pr.status.replace(/_/g, ' ')}
                              </span>
                              <div className="flex items-center gap-1.5">
                                <RxInlineActions
                                  rx={pr}
                                  canModify={canPrescribe && !ipdReadOnly}
                                  onEdit={(rx) => setEditingRx(rx)}
                                  onAction={(rx, action) => setRxActionTarget({ rx, action })}
                                />
                                <button
                                  type="button"
                                  onClick={() => setPrintRequest({ type: 'pharmacy_prescription', prescriptionId: pr.id, mode: 'original' })}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 font-sans text-[11px] font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded"
                                >
                                  <Printer className="w-3 h-3" />
                                  <span>Print Rx</span>
                                </button>
                              </div>
                            </div>
                            {(pr.items || []).map((it, idx) => (
                              <div key={idx} className="text-slate-800">
                                • {it.generic_name} {it.strength} — {it.dosage} ({it.route || 'Oral'}), {it.frequency} × {it.duration_days}d (Qty {it.quantity})
                              </div>
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Recent Ward Rounds */}
                <div className="bg-white border border-slate-200 rounded-lg overflow-hidden text-xs">
                  <div className="px-5 py-3 border-b border-slate-200 font-semibold text-slate-900">
                    Ward Rounds History ({selectedAdmDetail.wardRounds?.length ?? 0})
                  </div>
                  <div className="divide-y divide-slate-100">
                    {(!selectedAdmDetail.wardRounds || selectedAdmDetail.wardRounds.length === 0) ? (
                      <div className="p-6 text-center text-slate-500">No ward rounds documented yet.</div>
                    ) : (
                      selectedAdmDetail.wardRounds.map((wr) => (
                        <div key={wr.id} className="p-4 space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-slate-500">
                            <span>
                              <strong className="text-slate-900">{wr.doctor_name || 'Attending'}</strong> · {wr.round_type || 'daily'} ·{' '}
                              <span className="capitalize">{wr.condition_status || 'stable'}</span> ·{' '}
                              <span className={wr.note_status === 'signed' ? 'text-emerald-700 font-semibold' : 'text-amber-700'}>
                                {wr.note_status || 'draft'}
                              </span>
                            </span>
                            <div className="flex items-center gap-2">
                              {wr.note_status !== 'signed' && !ipdReadOnly && canUpdateVisit && (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    await apiFetch(`/api/ipd/rounds/${wr.id}/sign`, { method: 'PATCH', body: JSON.stringify({}) });
                                    onNotify('Ward round signed', 'success');
                                    loadAdmDetail(adm.id);
                                  }}
                                  className="px-2 py-0.5 font-sans font-medium text-teal-800 border border-teal-300 hover:bg-teal-50 rounded"
                                >
                                  Sign Round
                                </button>
                              )}
                              <span>{wr.recorded_at}</span>
                            </div>
                          </div>
                          {wr.subjective && <div><strong>S:</strong> {wr.subjective}</div>}
                          {wr.objective && <div><strong>O:</strong> {wr.objective}</div>}
                          <div><strong>A:</strong> {wr.assessment}</div>
                          <div><strong>P:</strong> {wr.plan}</div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </>
            );
          })()
        ) : !v ? (
          <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-sm text-slate-500">
            Select a visit from the left panel to record triage vitals or conduct consultation.
          </div>
        ) : (
          <>
            {/* Patient Clinical Header */}
            <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-500">
                  <span>{v.visit_number}</span>
                  <span>·</span>
                  <span>{v.mrn}</span>
                  <span>·</span>
                  <span className="capitalize">{v.patient_type}</span>
                  {section !== 'vitals_only' && (
                    <>
                      <span>·</span>
                      <span className={isNoteSigned ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                        Note: {isNoteSigned ? 'Signed & Locked' : 'Draft'}
                      </span>
                    </>
                  )}
                </div>
                <h2 className="font-display text-lg font-semibold text-slate-900 mt-1">
                  {v.first_name} {v.last_name}
                </h2>
                <div className="text-xs text-slate-600 mt-1">
                  <span>{v.sex} · DOB {v.date_of_birth} · Blood {v.blood_group || 'Unknown'}</span>
                  <span className="mx-2 text-slate-300">|</span>
                  <span className={v.allergies && v.allergies !== 'None known' ? 'text-red-700 font-semibold' : 'text-slate-600'}>
                    Allergies: {v.allergies || 'None known'}
                  </span>
                  {(v.chronic_conditions || snapshot?.chronicConditions) && (
                    <>
                      <span className="mx-2 text-slate-300">|</span>
                      <span>Chronic: {v.chronic_conditions || snapshot?.chronicConditions}</span>
                    </>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {section !== 'vitals_only' && (
                  <button
                    type="button"
                    onClick={() => setPrintRequest({ type: 'consultation_summary', visitId: v.id })}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md whitespace-nowrap"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Print Summary</span>
                  </button>
                )}
                {section !== 'vitals_only' && !isClosed && canAdmit && (
                  <button
                    onClick={() => {
                      setAdmitDx(v.diagnosis_text || v.chief_complaint || '');
                      setShowAdmitModal(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-teal-800 border border-teal-300 hover:bg-teal-50 rounded-md whitespace-nowrap"
                  >
                    <BedDouble className="w-3.5 h-3.5" />
                    <span>Admit to Ward</span>
                  </button>
                )}
                {section !== 'vitals_only' && !isClosed && canCloseVisit && (
                  <button
                    onClick={handleCloseVisit}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md whitespace-nowrap"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>Close &amp; Lock Visit</span>
                  </button>
                )}
                {isClosed && (
                  <div className="text-xs font-medium text-slate-700 flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-slate-500" />
                    <span>Visit Locked</span>
                  </div>
                )}
              </div>
            </div>

            {/* Unified Patient Clinical Snapshot */}
            {section !== 'vitals_only' && snapshot && (
              <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowSnapshot((s) => !s)}
                  className="w-full px-5 py-3 border-b border-slate-200 flex items-center justify-between text-xs font-semibold text-slate-900 bg-slate-50/70"
                >
                  <span className="inline-flex items-center gap-2">
                    <ClipboardList className="w-4 h-4 text-teal-700" />
                    <span>Unified Patient Clinical Snapshot (History, Meds, Labs &amp; Admissions)</span>
                  </span>
                  <span className="font-mono text-slate-500">{showSnapshot ? 'Hide' : 'Show'}</span>
                </button>
                {showSnapshot && (
                  <div className="p-4 grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                    <div className="p-3 bg-slate-50 border border-slate-200 rounded space-y-1">
                      <div className="font-semibold text-slate-800">Active Medications (OPD + IPD)</div>
                      {snapshot.activeOpdMeds.length === 0 && snapshot.activeIpdMeds.length === 0 ? (
                        <div className="text-slate-500">No active medications.</div>
                      ) : (
                        <div className="space-y-0.5 text-slate-700">
                          {snapshot.activeOpdMeds.slice(0, 4).map((m, i) => (
                            <div key={`opd-${i}`}>• {m.generic_name} {m.strength} ({m.dosage} {m.frequency})</div>
                          ))}
                          {snapshot.activeIpdMeds.slice(0, 3).map((m) => (
                            <div key={`ipd-${m.id}`}>• [IPD] {m.medicine_name} {m.dose}</div>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="p-3 bg-slate-50 border border-slate-200 rounded space-y-1">
                      <div className="font-semibold text-slate-800">Prior Encounters &amp; Admissions</div>
                      {snapshot.priorVisits.length === 0 && snapshot.admissions.length === 0 ? (
                        <div className="text-slate-500">First recorded encounter.</div>
                      ) : (
                        <div className="space-y-0.5 text-slate-700">
                          {snapshot.priorVisits.slice(0, 3).map((pv) => (
                            <div key={pv.id} className="truncate">
                              <span className="font-mono">{pv.visit_number}</span>: {pv.diagnosis_text || pv.chief_complaint || 'Consult'}
                            </div>
                          ))}
                          {snapshot.admissions.slice(0, 2).map((pa) => (
                            <div key={pa.id} className="truncate">
                              <span className="font-mono">{pa.admission_number}</span> ({pa.ward_name}): {pa.admission_diagnosis}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="p-3 bg-slate-50 border border-slate-200 rounded space-y-1">
                      <div className="font-semibold text-slate-800">Verified Labs &amp; Imaging</div>
                      {snapshot.verifiedLabs.length === 0 && snapshot.finalImaging.length === 0 ? (
                        <div className="text-slate-500">No prior verified diagnostics.</div>
                      ) : (
                        <div className="space-y-0.5 text-slate-700">
                          {snapshot.verifiedLabs.slice(0, 3).map((l) => (
                            <div key={l.id} className="font-mono truncate">
                              {l.test_code}: {l.result_value} ({l.abnormal_flag || 'normal'})
                            </div>
                          ))}
                          {snapshot.finalImaging.slice(0, 2).map((im) => (
                            <div key={im.id} className="truncate">
                              [{im.modality}] {im.impression || im.exam_name}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Manager Reopen Box when closed */}
            {section !== 'vitals_only' && isClosed && canReopenVisit && (
              <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 flex flex-wrap items-center gap-3">
                <Unlock className="w-4 h-4 text-amber-800 shrink-0" />
                <input
                  value={reopenReason}
                  onChange={(e) => setReopenReason(e.target.value)}
                  placeholder="Enter mandatory audit reason to reopen closed visit..."
                  className="flex-1 min-w-[240px] px-3 py-1.5 text-xs border border-amber-300 rounded bg-white"
                />
                <button
                  onClick={handleReopenVisit}
                  className="px-3.5 py-1.5 text-xs font-medium text-white bg-amber-700 hover:bg-amber-800 rounded"
                >
                  Reopen Visit
                </button>
              </div>
            )}

            {/* Vitals & Triage Capture + History */}
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
                  <Activity className="w-4 h-4 text-teal-700" />
                  <span>Triage &amp; Vitals</span>
                </h3>
              </div>

              {visitDetail.vitals.length > 0 && (
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-md">
                  {visitDetail.vitals.map((vt) => (
                    <div key={vt.id} className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="font-mono tabular-nums text-slate-800">
                        BP <strong className="text-slate-900">{vt.bp_systolic}/{vt.bp_diastolic}</strong> · Temp{' '}
                        <strong className={Number(vt.temperature) >= 38.5 ? 'text-red-700' : 'text-slate-900'}>{vt.temperature}°C</strong> · Pulse{' '}
                        <strong>{vt.pulse}</strong> · SpO2{' '}
                        <strong className={Number(vt.spo2) < 92 ? 'text-red-700' : 'text-slate-900'}>{vt.spo2}%</strong> · BMI{' '}
                        <strong>{vt.bmi ?? '-'}</strong>
                        {vt.corrected_of_id && (
                          <span className="ml-2 font-sans text-amber-800 bg-amber-50 px-1.5 py-0.5 rounded">
                            Amended #{vt.corrected_of_id}: {vt.correction_reason}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        {vt.early_warning_flag === 1 && (
                          <span className="inline-flex items-center gap-1 text-red-700 font-semibold">
                            <AlertTriangle className="w-3.5 h-3.5" />
                            <span>Early Warning</span>
                          </span>
                        )}
                        {canVitals && !isClosed && (
                          <button
                            type="button"
                            onClick={() => openCorrectVital(vt)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded"
                            title="Amend vitals within 24h window"
                          >
                            <Edit3 className="w-3 h-3" />
                            <span>Amend</span>
                          </button>
                        )}
                        <span className="font-mono text-slate-400">{vt.recorded_at}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {canVitals && !isClosed && (
                <form onSubmit={handleSaveVitals} className="space-y-3 pt-2">
                  {v.consultation_cleared === false && v.triage_priority !== 'emergency' && (
                    <div className="p-3 bg-red-50 border border-red-200 rounded-md text-xs text-red-900 space-y-2">
                      <div className="font-semibold">
                        Payment Gate Locked: Consultation invoice ({v.consultation_invoice_number || 'Self-pay'}) is unpaid. Send patient to Cashier before recording vitals.
                      </div>
                      {canBypassGate && (
                        <div className="space-y-1.5 pt-1 border-t border-red-200">
                          <label className="inline-flex items-center gap-1.5 text-amber-900 font-medium cursor-pointer">
                            <input
                              type="checkbox"
                              checked={vitalsBypassGate}
                              onChange={(e) => setVitalsBypassGate(e.target.checked)}
                            />
                            <span>Authorize clinical payment-gate override</span>
                          </label>
                          {vitalsBypassGate && (
                            <input
                              required
                              minLength={5}
                              value={vitalsBypassReason}
                              onChange={(e) => setVitalsBypassReason(e.target.value)}
                              placeholder="Mandatory audit reason (min 5 chars)..."
                              className="w-full px-2.5 py-1.5 text-xs bg-white border border-amber-300 rounded"
                            />
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">BP Systolic</label>
                      <input type="number" value={vitalsForm.bp_systolic} onChange={(e) => setVitalsForm({ ...vitalsForm, bp_systolic: e.target.value })} className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">BP Diastolic</label>
                      <input type="number" value={vitalsForm.bp_diastolic} onChange={(e) => setVitalsForm({ ...vitalsForm, bp_diastolic: e.target.value })} className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Temp (°C)</label>
                      <input type="number" step="0.1" value={vitalsForm.temperature} onChange={(e) => setVitalsForm({ ...vitalsForm, temperature: e.target.value })} className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">SpO2 (%)</label>
                      <input type="number" value={vitalsForm.spo2} onChange={(e) => setVitalsForm({ ...vitalsForm, spo2: e.target.value })} className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Pulse (bpm)</label>
                      <input type="number" value={vitalsForm.pulse} onChange={(e) => setVitalsForm({ ...vitalsForm, pulse: e.target.value })} className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Resp Rate (/min)</label>
                      <input type="number" value={vitalsForm.respiratory_rate} onChange={(e) => setVitalsForm({ ...vitalsForm, respiratory_rate: e.target.value })} className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Weight (kg)</label>
                      <input type="number" step="0.1" value={vitalsForm.weight_kg} onChange={(e) => setVitalsForm({ ...vitalsForm, weight_kg: e.target.value })} className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Height (cm)</label>
                      <input type="number" step="0.1" value={vitalsForm.height_cm} onChange={(e) => setVitalsForm({ ...vitalsForm, height_cm: e.target.value })} className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Triage Priority</label>
                      <select value={vitalsForm.triage_priority} onChange={(e) => setVitalsForm({ ...vitalsForm, triage_priority: e.target.value })} className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white">
                        <option value="routine">Routine</option>
                        <option value="urgent">Urgent</option>
                        <option value="emergency">Emergency</option>
                      </select>
                    </div>
                    <div className="sm:col-span-3">
                      <label className="block text-xs text-slate-600 mb-1">Triage / Vital Room Notes</label>
                      <input
                        value={vitalsForm.notes}
                        onChange={(e) => setVitalsForm({ ...vitalsForm, notes: e.target.value })}
                        placeholder="Pain score, presenting complaints, urgent observations..."
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded"
                      />
                    </div>
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={
                        v.consultation_cleared === false &&
                        v.triage_priority !== 'emergency' &&
                        !(canBypassGate && vitalsBypassGate && vitalsBypassReason.trim().length >= 5)
                      }
                      className="px-4 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded disabled:opacity-40"
                    >
                      Record Vitals &amp; Route to Doctor
                    </button>
                  </div>
                </form>
              )}
            </div>

            {/* OPD Consultation Notes */}
            {section !== 'vitals_only' && canUpdateVisit && (
              <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-display text-sm font-semibold text-slate-900">OPD Clinical Consultation</h3>
                  <span className={`text-xs font-mono ${isNoteSigned ? 'text-emerald-700 font-semibold' : 'text-slate-500'}`}>
                    {isNoteSigned ? `Signed ${v.signed_at || ''} ${v.signed_by_name ? `by ${v.signed_by_name}` : ''}` : 'Editable Draft'}
                  </span>
                </div>

                {isNoteSigned && (
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded text-xs text-emerald-950 flex items-center gap-2">
                    <Lock className="w-4 h-4 text-emerald-700 shrink-0" />
                    <span>
                      This consultation note is signed and locked against direct overwriting. Use the audited Addendum section below for follow-up clarifications.
                    </span>
                  </div>
                )}

                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Chief Complaint</label>
                    <input
                      disabled={!canUpdateVisit || noteLocked}
                      value={consultForm.chief_complaint}
                      onChange={(e) => setConsultForm({ ...consultForm, chief_complaint: e.target.value })}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md disabled:bg-slate-50"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">History of Present Illness</label>
                      <textarea
                        rows={3}
                        disabled={!canUpdateVisit || noteLocked}
                        value={consultForm.history_notes}
                        onChange={(e) => setConsultForm({ ...consultForm, history_notes: e.target.value })}
                        className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md disabled:bg-slate-50"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Physical Examination</label>
                      <textarea
                        rows={3}
                        disabled={!canUpdateVisit || noteLocked}
                        value={consultForm.exam_notes}
                        onChange={(e) => setConsultForm({ ...consultForm, exam_notes: e.target.value })}
                        className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md disabled:bg-slate-50"
                      />
                    </div>
                  </div>

                  {/* Multi-row ICD-10 Diagnoses */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="block text-xs font-medium text-slate-700">Structured Diagnoses (ICD-10)</label>
                      {!noteLocked && (
                        <button
                          type="button"
                          onClick={() =>
                            setDiagnosesRows((prev) => [
                              ...prev,
                              { icd_code: '', description: '', diagnosis_type: 'secondary' },
                            ])
                          }
                          className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded"
                        >
                          <Plus className="w-3 h-3" />
                          <span>Add Diagnosis</span>
                        </button>
                      )}
                    </div>
                    {diagnosesRows.map((dx, idx) => (
                      <div key={idx} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                        <input
                          disabled={!canUpdateVisit || noteLocked}
                          value={dx.icd_code}
                          onChange={(e) => {
                            const next = [...diagnosesRows];
                            next[idx] = { ...dx, icd_code: e.target.value };
                            setDiagnosesRows(next);
                          }}
                          placeholder="ICD-10 (e.g. J20.9)"
                          className="sm:col-span-2 px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded disabled:bg-slate-50"
                        />
                        <input
                          disabled={!canUpdateVisit || noteLocked}
                          value={dx.description}
                          onChange={(e) => {
                            const next = [...diagnosesRows];
                            next[idx] = { ...dx, description: e.target.value };
                            setDiagnosesRows(next);
                          }}
                          placeholder="Diagnosis description *"
                          className="sm:col-span-7 px-2.5 py-1.5 text-xs border border-slate-300 rounded disabled:bg-slate-50"
                        />
                        <select
                          disabled={!canUpdateVisit || noteLocked}
                          value={dx.diagnosis_type}
                          onChange={(e) => {
                            const next = [...diagnosesRows];
                            next[idx] = { ...dx, diagnosis_type: e.target.value as 'primary' | 'secondary' };
                            setDiagnosesRows(next);
                          }}
                          className="sm:col-span-2 px-2 py-1.5 text-xs border border-slate-300 rounded bg-white disabled:bg-slate-50"
                        >
                          <option value="primary">Primary</option>
                          <option value="secondary">Secondary</option>
                        </select>
                        <div className="sm:col-span-1 flex justify-end">
                          {diagnosesRows.length > 1 && !noteLocked && (
                            <button
                              type="button"
                              onClick={() => setDiagnosesRows((prev) => prev.filter((_, i) => i !== idx))}
                              className="p-1 text-red-600 hover:bg-red-50 rounded"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Clinical Care Goals</label>
                      <input
                        disabled={!canUpdateVisit || noteLocked}
                        value={consultForm.clinical_goals}
                        onChange={(e) => setConsultForm({ ...consultForm, clinical_goals: e.target.value })}
                        placeholder="Target clinical endpoints / monitoring criteria"
                        className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-md disabled:bg-slate-50"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Chronic Conditions Summary</label>
                      <input
                        disabled={!canUpdateVisit || noteLocked}
                        value={consultForm.chronic_conditions}
                        onChange={(e) => setConsultForm({ ...consultForm, chronic_conditions: e.target.value })}
                        placeholder="e.g. Hypertension, Type 2 Diabetes"
                        className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-md disabled:bg-slate-50"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-medium text-slate-700 mb-1">Treatment Plan</label>
                      <textarea
                        rows={2}
                        disabled={!canUpdateVisit || noteLocked}
                        value={consultForm.treatment_plan}
                        onChange={(e) => setConsultForm({ ...consultForm, treatment_plan: e.target.value })}
                        className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md disabled:bg-slate-50"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Follow-Up Date (Auto-Books)</label>
                      <input
                        type="date"
                        disabled={!canUpdateVisit || noteLocked}
                        value={consultForm.follow_up_date}
                        onChange={(e) => setConsultForm({ ...consultForm, follow_up_date: e.target.value })}
                        className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md disabled:bg-slate-50"
                      />
                    </div>
                  </div>

                  {canUpdateVisit && !noteLocked && (
                    <div className="flex flex-wrap justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => handleSaveConsult('draft')}
                        className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md whitespace-nowrap"
                      >
                        Save Draft
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSaveConsult('sign')}
                        className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md whitespace-nowrap"
                      >
                        <Lock className="w-3.5 h-3.5" />
                        <span>Sign &amp; Lock Note</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* Signed-Note Addenda */}
                {(isNoteSigned || isClosed || (visitDetail.addenda && visitDetail.addenda.length > 0)) && (
                  <div className="pt-4 border-t border-slate-200 space-y-3 text-xs">
                    <div className="font-semibold text-slate-800">
                      Audited Clinical Note Addenda ({visitDetail.addenda?.length ?? 0})
                    </div>
                    {visitDetail.addenda && visitDetail.addenda.length > 0 && (
                      <div className="divide-y divide-slate-100 border border-slate-200 rounded bg-slate-50/70">
                        {visitDetail.addenda.map((ad) => (
                          <div key={ad.id} className="p-3 space-y-1">
                            <div className="flex justify-between font-mono text-[11px] text-slate-500">
                              <span className="font-semibold text-slate-800">{ad.author_name || 'Clinician'}</span>
                              <span>{ad.created_at}</span>
                            </div>
                            <div className="text-slate-900">{ad.addendum_text}</div>
                            <div className="text-[11px] text-slate-500">Reason: {ad.reason}</div>
                          </div>
                        ))}
                      </div>
                    )}
                    {canUpdateVisit && (
                      <form onSubmit={handleAddVisitAddendum} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                        <input
                          required
                          value={addendumForm.addendum_text}
                          onChange={(e) => setAddendumForm({ ...addendumForm, addendum_text: e.target.value })}
                          placeholder="Add clinical addendum..."
                          className="sm:col-span-6 px-2.5 py-1.5 border border-slate-300 rounded"
                        />
                        <input
                          required
                          minLength={5}
                          value={addendumForm.reason}
                          onChange={(e) => setAddendumForm({ ...addendumForm, reason: e.target.value })}
                          placeholder="Reason (min 5 chars)..."
                          className="sm:col-span-4 px-2.5 py-1.5 border border-slate-300 rounded"
                        />
                        <button
                          type="submit"
                          className="sm:col-span-2 px-3 py-1.5 font-medium text-white bg-slate-900 hover:bg-slate-800 rounded whitespace-nowrap"
                        >
                          Add Addendum
                        </button>
                      </form>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Orders: Lab, Imaging, Nursing, Referrals & Pharmacy */}
            {section !== 'vitals_only' && (canReadLabOrders || canReadImagingOrders || canSeeNursingSection || canReadRx) && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {canReadLabOrders && (
              <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
                <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
                  <FlaskConical className="w-4 h-4 text-teal-700" />
                  <span>Laboratory Orders</span>
                </h3>
                {canOrderLab && !isClosed && (
                  <div className="flex flex-wrap gap-2">
                    <select
                      value={selectedLabId}
                      onChange={(e) => setSelectedLabId(e.target.value)}
                      className="flex-1 min-w-[160px] px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
                    >
                      {labCatalog.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name} ({cur()}{Number(t.price).toFixed(2)})
                        </option>
                      ))}
                    </select>
                    <select
                      value={labUrgency}
                      onChange={(e) => setLabUrgency(e.target.value as UrgencyLevel)}
                      className="px-2 py-1.5 text-xs font-mono border border-slate-300 rounded bg-white"
                    >
                      <option value="routine">Routine</option>
                      <option value="urgent">Urgent</option>
                      <option value="STAT">STAT</option>
                    </select>
                    <button
                      onClick={handleOrderLab}
                      className="px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap"
                    >
                      Order Lab
                    </button>
                  </div>
                )}
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-md text-xs">
                  {visitDetail.labOrders.length === 0 ? (
                    <div className="p-3 text-slate-500">No lab tests ordered for this visit.</div>
                  ) : (
                    visitDetail.labOrders.map((lo) => {
                      let panelItems: LabPanelResultItem[] = [];
                      if (lo.panel_results_json) {
                        try {
                          const parsed = JSON.parse(lo.panel_results_json);
                          if (Array.isArray(parsed)) panelItems = parsed;
                        } catch {
                          panelItems = [];
                        }
                      }
                      return (
                        <div key={lo.id} className="p-2.5 space-y-1.5">
                          <div className="flex justify-between items-center gap-2">
                            <div>
                              <div className="font-medium text-slate-900">
                                {lo.test_name}
                                {lo.urgency && lo.urgency !== 'routine' && (
                                  <span className="ml-1.5 font-mono text-[11px] uppercase text-red-700 font-semibold">
                                    {lo.urgency}
                                  </span>
                                )}
                              </div>
                              <div className="text-slate-500 font-mono">
                                {lo.status} · Bill {lo.invoice_status || 'n/a'}
                              </div>
                              {lo.previous_result_value && (
                                <div className="text-[11px] text-amber-700 font-mono">
                                  Amended (prev: {lo.previous_result_value})
                                </div>
                              )}
                            </div>
                            <div className="text-right space-y-1">
                              {lo.result_value && (
                                <div className={`font-mono font-semibold ${lo.abnormal_flag === 'critical' ? 'text-red-700' : 'text-slate-900'}`}>
                                  {lo.result_value} {lo.abnormal_flag && lo.abnormal_flag !== 'normal' ? `(${lo.abnormal_flag})` : ''}
                                </div>
                              )}
                              {lo.abnormal_flag === 'critical' && !lo.critical_ack_at && canUpdateVisit && (
                                <button
                                  onClick={() => handleAckCriticalLab(lo.id)}
                                  className="px-2 py-0.5 text-[11px] font-medium text-white bg-red-700 hover:bg-red-800 rounded"
                                >
                                  Ack Critical
                                </button>
                              )}
                              {lo.critical_ack_at && (
                                <div className="text-[11px] text-emerald-700 inline-flex items-center gap-1">
                                  <CheckCircle2 className="w-3 h-3" />
                                  <span>Acked</span>
                                </div>
                              )}
                              {(lo.status === 'verified' || lo.status === 'amended') && (
                                <div>
                                  <button
                                    onClick={() => setPrintRequest({ type: 'lab', orderId: lo.id })}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded"
                                  >
                                    <Printer className="w-3 h-3" />
                                    <span>Print Report</span>
                                  </button>
                                </div>
                              )}
                              {lo.status === 'ordered' && !isClosed && canOrderLab && (
                                <div>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setCancelOrderReason('');
                                      setCancelOrderTarget({ type: 'lab', id: lo.id, label: `Lab: ${lo.test_name}` });
                                    }}
                                    className="px-2 py-0.5 text-[11px] font-medium text-red-700 border border-red-200 hover:bg-red-50 rounded"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                          {panelItems.length > 0 && (
                            <div className="grid grid-cols-2 gap-1.5 pt-1.5 border-t border-slate-100 text-[11px] font-mono">
                              {panelItems.map((it, idx) => (
                                <div key={idx} className="bg-slate-50 px-2 py-1 rounded flex justify-between">
                                  <span className="text-slate-600">{it.code || it.analyte}</span>
                                  <span className={it.flag && it.flag !== 'normal' ? 'font-semibold text-red-700' : 'text-slate-900'}>
                                    {it.value} {it.unit || ''}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
              )}

              {canReadImagingOrders && (
              <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
                <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
                  <Scan className="w-4 h-4 text-teal-700" />
                  <span>Imaging Orders</span>
                </h3>
                {canOrderImaging && !isClosed && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap gap-2">
                      <select
                        value={selectedImagingId}
                        onChange={(e) => setSelectedImagingId(e.target.value)}
                        className="flex-1 min-w-[160px] px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
                      >
                        {imagingCatalog.map((im) => (
                          <option key={im.id} value={im.id}>
                            [{im.modality}] {im.name} ({cur()}{Number(im.price).toFixed(2)})
                          </option>
                        ))}
                      </select>
                      <select
                        value={imagingUrgency}
                        onChange={(e) => setImagingUrgency(e.target.value as UrgencyLevel)}
                        className="px-2 py-1.5 text-xs font-mono border border-slate-300 rounded bg-white"
                      >
                        <option value="routine">Routine</option>
                        <option value="urgent">Urgent</option>
                        <option value="STAT">STAT</option>
                      </select>
                      <button
                        onClick={handleOrderImaging}
                        className="px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap"
                      >
                        Order Scan
                      </button>
                    </div>
                    <input
                      value={imagingQuestion}
                      onChange={(e) => setImagingQuestion(e.target.value)}
                      placeholder="Clinical question (e.g. Rule out pneumonia)"
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded"
                    />
                  </div>
                )}
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-md text-xs">
                  {visitDetail.imagingOrders.length === 0 ? (
                    <div className="p-3 text-slate-500">No imaging exams ordered for this visit.</div>
                  ) : (
                    visitDetail.imagingOrders.map((io) => (
                      <div key={io.id} className="p-2.5 space-y-1">
                        <div className="flex justify-between items-center gap-2">
                          <span className="font-medium text-slate-900">
                            [{io.modality}] {io.exam_name}
                            {io.urgency && io.urgency !== 'routine' && (
                              <span className="ml-1.5 font-mono text-[11px] uppercase text-red-700 font-semibold">
                                {io.urgency}
                              </span>
                            )}
                          </span>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-mono text-slate-500">{io.status.replace('_', ' ')} · Bill {io.invoice_status || 'n/a'}</span>
                            {(io.attachment_count ?? 0) > 0 && (
                              <button
                                onClick={() => handleOpenScans(io)}
                                className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded"
                              >
                                <Eye className="w-3 h-3" />
                                <span>Scans ({io.attachment_count})</span>
                              </button>
                            )}
                            {io.status === 'reported_final' && (
                              <button
                                onClick={() => setPrintRequest({ type: 'imaging', orderId: io.id })}
                                className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded"
                              >
                                <Printer className="w-3 h-3" />
                                <span>Print</span>
                              </button>
                            )}
                            {(io.status === 'ordered' || io.status === 'scheduled') && !isClosed && canOrderImaging && (
                              <button
                                type="button"
                                onClick={() => {
                                  setCancelOrderReason('');
                                  setCancelOrderTarget({ type: 'imaging', id: io.id, label: `Imaging: ${io.exam_name}` });
                                }}
                                className="px-2 py-0.5 text-[11px] font-medium text-red-700 border border-red-200 hover:bg-red-50 rounded"
                              >
                                Cancel
                              </button>
                            )}
                          </div>
                        </div>
                        {io.impression && (
                          <div className="text-slate-700">Impression: <strong>{io.impression}</strong></div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
              )}

              {/* Nursing Procedures (NUR-INJ, NUR-NEB) */}
              {canSeeNursingSection && (
              <div className="md:col-span-2 bg-white border border-slate-200 rounded-lg p-5 space-y-3">
                <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
                  <Syringe className="w-4 h-4 text-teal-700" />
                  <span>Nursing Procedures &amp; Dressings</span>
                </h3>
                {canNursingOrder && !isClosed && nursingCatalog.length > 0 && (
                  <form onSubmit={handleOrderNursingProcedure} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                    <select
                      value={selectedNurseCode}
                      onChange={(e) => setSelectedNurseCode(e.target.value)}
                      className="sm:col-span-4 px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
                    >
                      {nursingCatalog.map((svc) => (
                        <option key={svc.id} value={svc.code}>
                          {svc.code} — {svc.name} ({cur()}{Number(svc.unit_price).toFixed(2)})
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      min={1}
                      value={nurseQty}
                      onChange={(e) => setNurseQty(e.target.value)}
                      placeholder="Qty"
                      className="sm:col-span-1 px-2 py-1.5 text-xs font-mono border border-slate-300 rounded"
                    />
                    <input
                      value={nurseNotes}
                      onChange={(e) => setNurseNotes(e.target.value)}
                      placeholder="Site / dressing / nebulizer dose notes..."
                      className="sm:col-span-4 px-2.5 py-1.5 text-xs border border-slate-300 rounded"
                    />
                    {canCompleteNursing && (
                      <label className="sm:col-span-2 inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={nursePerformNow}
                          onChange={(e) => setNursePerformNow(e.target.checked)}
                        />
                        <span>Performed now</span>
                      </label>
                    )}
                    <button
                      type="submit"
                      className="sm:col-span-1 px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap"
                    >
                      Bill
                    </button>
                  </form>
                )}
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-md text-xs">
                  {(!visitDetail.nursingProcedures || visitDetail.nursingProcedures.length === 0) ? (
                    <div className="p-3 text-slate-500">No nursing procedures recorded for this visit.</div>
                  ) : (
                    visitDetail.nursingProcedures.map((np) => (
                      <div key={np.id} className="p-2.5 flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-medium text-slate-900">
                            <span className="font-mono text-teal-800">{np.service_code}</span> — {np.service_name}
                          </div>
                          <div className="text-slate-500 font-mono">
                            {np.invoice_number || 'Direct'} · Bill {np.invoice_status || 'n/a'} · {np.status}
                            {np.performed_by_name && ` · By ${np.performed_by_name}`}
                          </div>
                          {np.notes && <div className="text-slate-600 mt-0.5">{np.notes}</div>}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {np.status === 'ordered' && canCompleteNursing && (
                            <button
                              onClick={() => handleCompleteNursingProcedure(np.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded"
                            >
                              <Check className="w-3 h-3" />
                              <span>Mark Performed</span>
                            </button>
                          )}
                          {np.status === 'ordered' && !isClosed && canNursingOrder && (
                            <button
                              type="button"
                              onClick={() => {
                                setCancelOrderReason('');
                                setCancelOrderTarget({ type: 'nursing', id: np.id, label: `Nursing: ${np.service_name}` });
                              }}
                              className="px-2 py-1 text-xs font-medium text-red-700 border border-red-200 hover:bg-red-50 rounded"
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
              )}

              {/* Specialist & Procedure Referrals */}
              {canUpdateVisit && (
                <div className="md:col-span-2 bg-white border border-slate-200 rounded-lg p-5 space-y-3 text-xs">
                  <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
                    <Send className="w-4 h-4 text-teal-700" />
                    <span>Specialist &amp; Procedure Referrals</span>
                  </h3>
                  {!isClosed && (
                    <form onSubmit={handleCreateReferral} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                      <select
                        value={referralForm.referral_type}
                        onChange={(e) => setReferralForm({ ...referralForm, referral_type: e.target.value })}
                        className="sm:col-span-2 px-2 py-1.5 border border-slate-300 rounded bg-white"
                      >
                        <option value="specialist">Specialist</option>
                        <option value="procedure">Procedure</option>
                      </select>
                      <input
                        required
                        value={referralForm.target_specialty}
                        onChange={(e) => setReferralForm({ ...referralForm, target_specialty: e.target.value })}
                        placeholder="Target specialty / unit (e.g. Cardiology)"
                        className="sm:col-span-3 px-2.5 py-1.5 border border-slate-300 rounded"
                      />
                      <select
                        value={referralForm.urgency}
                        onChange={(e) => setReferralForm({ ...referralForm, urgency: e.target.value as UrgencyLevel })}
                        className="sm:col-span-2 px-2 py-1.5 border border-slate-300 rounded bg-white font-mono"
                      >
                        <option value="routine">Routine</option>
                        <option value="urgent">Urgent</option>
                        <option value="STAT">STAT</option>
                      </select>
                      <input
                        required
                        value={referralForm.reason}
                        onChange={(e) => setReferralForm({ ...referralForm, reason: e.target.value })}
                        placeholder="Clinical reason for referral *"
                        className="sm:col-span-3 px-2.5 py-1.5 border border-slate-300 rounded"
                      />
                      <button
                        type="submit"
                        className="sm:col-span-2 px-3 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded whitespace-nowrap"
                      >
                        Send Referral
                      </button>
                    </form>
                  )}
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-md">
                    {(!visitDetail.referrals || visitDetail.referrals.length === 0) ? (
                      <div className="p-3 text-slate-500">No specialist or procedure referrals logged for this visit.</div>
                    ) : (
                      visitDetail.referrals.map((rf) => (
                        <div key={rf.id} className="p-2.5 flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="font-semibold text-slate-900">
                              [{rf.referral_type}] {rf.target_specialty}{' '}
                              {rf.urgency !== 'routine' && <span className="font-mono text-red-700 uppercase ml-1">{rf.urgency}</span>}
                            </div>
                            <div className="text-slate-600">{rf.reason}</div>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="font-mono capitalize text-slate-600">{rf.status}</span>
                            {rf.status === 'pending' && !isClosed && (
                              <button
                                type="button"
                                onClick={() => handleUpdateReferralStatus(rf.id, 'scheduled')}
                                className="px-2 py-0.5 text-[11px] font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded"
                              >
                                Mark Scheduled
                              </button>
                            )}
                            {rf.status !== 'completed' && rf.status !== 'cancelled' && !isClosed && (
                              <button
                                type="button"
                                onClick={() => handleUpdateReferralStatus(rf.id, 'completed')}
                                className="px-2 py-0.5 text-[11px] font-medium text-emerald-800 border border-emerald-200 hover:bg-emerald-50 rounded"
                              >
                                Complete
                              </button>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {/* Structured Multi-Item e-Prescriptions */}
              {canReadRx && (
              <div className="md:col-span-2 bg-white border border-slate-200 rounded-lg p-5 space-y-4">
                {canPrescribe && (
                  <StructuredRxBuilder
                    mode="opd"
                    visitId={v.id}
                    patientAllergies={v.allergies}
                    medCatalog={medCatalog}
                    editingRx={editingRx}
                    onCancelEdit={() => setEditingRx(null)}
                    onCreated={() => {
                      loadVisitDetail(v.id);
                      loadVisits();
                    }}
                    onNotify={onNotify}
                    disabled={isClosed}
                  />
                )}
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-md text-xs">
                  {visitDetail.prescriptions.length === 0 ? (
                    <div className="p-3 text-slate-500">No prescriptions issued for this visit.</div>
                  ) : (
                    visitDetail.prescriptions.map((pr) => (
                      <div key={pr.id} className="p-3 space-y-1">
                        <div className="flex flex-wrap justify-between items-center gap-2 font-mono text-slate-500">
                          <span>
                            <strong className="text-slate-900">{pr.prescription_number || `Rx #${pr.id}`}</strong> · {pr.prescription_type || 'OUTPATIENT'} ·{' '}
                            <span className={pr.status === 'cancelled' || pr.status === 'discontinued' ? 'text-red-700 font-semibold' : ''}>
                              {pr.status.replace(/_/g, ' ')}
                            </span>
                          </span>
                          <div className="flex flex-wrap items-center gap-2">
                            <span>Bill {pr.invoice_status || 'n/a'}</span>
                            <RxInlineActions
                              rx={pr}
                              canModify={canPrescribe && !isClosed}
                              onEdit={(rx) => setEditingRx(rx)}
                              onAction={(rx, action) => setRxActionTarget({ rx, action })}
                            />
                            <button
                              type="button"
                              onClick={() => setPrintRequest({ type: 'pharmacy_prescription', prescriptionId: pr.id, mode: 'original' })}
                              className="inline-flex items-center gap-1 px-2 py-0.5 font-sans text-[11px] font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded whitespace-nowrap"
                            >
                              <Printer className="w-3 h-3" />
                              <span>Print Rx</span>
                            </button>
                          </div>
                        </div>
                        {pr.items.map((it, idx) => (
                          <div key={idx} className="font-medium text-slate-900">
                            {it.generic_name} {it.strength} — {it.dosage} ({it.route || 'Oral'}), {it.frequency} × {it.duration_days}d (Qty {it.quantity}, Disp {it.dispensed_qty || 0})
                            {it.instructions ? <span className="font-normal text-slate-500"> · {it.instructions}</span> : null}
                          </div>
                        ))}
                        {(pr.cancel_reason || pr.discontinue_reason) && (
                          <div className="text-[11px] text-red-700">Reason: {pr.cancel_reason || pr.discontinue_reason}</div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
              )}
            </div>
            )}
          </>
        )}
      </div>

      {/* Admit Patient to Ward Modal */}
      {showAdmitModal && v && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Admit {v.first_name} {v.last_name}
              </h3>
              <button onClick={() => setShowAdmitModal(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleAdmitFromVisit} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Target Ward *</label>
                <select
                  required
                  value={admitWardId}
                  onChange={(e) => setAdmitWardId(e.target.value)}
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
                  value={admitDx}
                  onChange={(e) => setAdmitDx(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setShowAdmitModal(false)} className="px-4 py-2 text-xs border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md">
                  Submit Admission Order
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Scan Viewer Modal */}
      {scanViewerOrder && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-2xl w-full max-h-[90vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                [{scanViewerOrder.modality}] {scanViewerOrder.exam_name} — PACS Study Viewer
              </h3>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setScanInvert((v) => !v)}
                  className="px-2.5 py-1 text-xs border border-slate-300 rounded hover:bg-slate-50"
                >
                  {scanInvert ? 'Standard Polarity' : 'Invert Greyscale'}
                </button>
                <button onClick={() => setScanViewerOrder(null)} className="text-slate-400 hover:text-slate-700">
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>
            <div className="p-6 space-y-4">
              {scanAttachments.length === 0 ? (
                <div className="text-sm text-slate-500 text-center py-8">No diagnostic image attachments uploaded yet.</div>
              ) : (
                scanAttachments.map((att) => (
                  <div key={att.id} className="border border-slate-200 rounded-md overflow-hidden">
                    <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex justify-between text-xs">
                      <span className="font-mono font-medium text-slate-800">{att.file_name}</span>
                      <span className="text-slate-500">{att.uploaded_by_name || 'Radiology'} · {att.created_at}</span>
                    </div>
                    <div className="bg-slate-950 p-3 flex justify-center">
                      {att.mime_type === 'application/pdf' ? (
                        <iframe src={att.data_url} title={att.file_name} className="w-full h-96 bg-white rounded" />
                      ) : (
                        <img
                          src={att.data_url}
                          alt={att.caption || att.file_name}
                          className={`max-h-96 object-contain ${scanInvert ? 'invert' : ''}`}
                        />
                      )}
                    </div>
                    {att.caption && <div className="px-3 py-2 text-xs text-slate-700">{att.caption}</div>}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* 24h Vitals Amendment Modal */}
      {correctVitalTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-lg w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Amend Vitals Entry #{correctVitalTarget.id}
              </h3>
              <button onClick={() => setCorrectVitalTarget(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSubmitCorrectVital} className="p-6 space-y-3 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div>
                  <label className="block text-slate-600 mb-1">BP Sys</label>
                  <input type="number" value={correctVitalForm.bp_systolic} onChange={(e) => setCorrectVitalForm({ ...correctVitalForm, bp_systolic: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono" />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">BP Dia</label>
                  <input type="number" value={correctVitalForm.bp_diastolic} onChange={(e) => setCorrectVitalForm({ ...correctVitalForm, bp_diastolic: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono" />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Temp (°C)</label>
                  <input type="number" step="0.1" value={correctVitalForm.temperature} onChange={(e) => setCorrectVitalForm({ ...correctVitalForm, temperature: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono" />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">SpO2 (%)</label>
                  <input type="number" value={correctVitalForm.spo2} onChange={(e) => setCorrectVitalForm({ ...correctVitalForm, spo2: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono" />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Pulse</label>
                  <input type="number" value={correctVitalForm.pulse} onChange={(e) => setCorrectVitalForm({ ...correctVitalForm, pulse: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono" />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Resp Rate</label>
                  <input type="number" value={correctVitalForm.respiratory_rate} onChange={(e) => setCorrectVitalForm({ ...correctVitalForm, respiratory_rate: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono" />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Weight (kg)</label>
                  <input type="number" step="0.1" value={correctVitalForm.weight_kg} onChange={(e) => setCorrectVitalForm({ ...correctVitalForm, weight_kg: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono" />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Height (cm)</label>
                  <input type="number" step="0.1" value={correctVitalForm.height_cm} onChange={(e) => setCorrectVitalForm({ ...correctVitalForm, height_cm: e.target.value })} className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono" />
                </div>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Clinical Notes</label>
                <input
                  value={correctVitalForm.notes}
                  onChange={(e) => setCorrectVitalForm({ ...correctVitalForm, notes: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Mandatory Correction Reason * (min 5 chars)</label>
                <input
                  required
                  minLength={5}
                  value={correctVitalForm.correction_reason}
                  onChange={(e) => setCorrectVitalForm({ ...correctVitalForm, correction_reason: e.target.value })}
                  placeholder="e.g. Thermometer recalibrated, re-measured reading"
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                />
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setCorrectVitalTarget(null)} className="px-4 py-2 border border-slate-300 rounded-md">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md">
                  Save Vitals Amendment
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Order Cancellation Modal */}
      {cancelOrderTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Cancel Order · {cancelOrderTarget.label}
              </h3>
              <button onClick={() => setCancelOrderTarget(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCancelOrderSubmit} className="p-6 space-y-4 text-xs">
              <div className="p-3 bg-amber-50 border border-amber-200 rounded text-amber-900">
                Cancelling an unpaid order automatically voids its invoice and reverses its revenue accrual in the General Ledger.
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Cancellation Reason * (min 5 chars)</label>
                <textarea
                  required
                  minLength={5}
                  rows={2}
                  value={cancelOrderReason}
                  onChange={(e) => setCancelOrderReason(e.target.value)}
                  placeholder="e.g. Duplicate order or patient declined scan"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md"
                />
              </div>
              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setCancelOrderTarget(null)} className="px-4 py-2 border border-slate-300 rounded-md">
                  Keep Order
                </button>
                <button type="submit" className="px-4 py-2 font-medium text-white bg-red-700 hover:bg-red-800 rounded-md">
                  Confirm Cancel &amp; Void Bill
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
          if (rosterMode === 'ipd_roster' && selectedAdmId) loadAdmDetail(selectedAdmId);
          else if (selectedVisitId) loadVisitDetail(selectedVisitId);
          loadVisits();
          loadSectionData();
        }}
        onNotify={onNotify}
      />

      <PrintDocumentModal request={printRequest} onClose={() => setPrintRequest(null)} />
    </div>
  );
};
