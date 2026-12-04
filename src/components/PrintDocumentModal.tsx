import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Lock, Printer, X } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type {
  IpdStatement,
  LabPanelResultItem,
  PharmacyDispenseRecord,
  PharmacySale,
  PharmacySaleItem,
} from '../types';

import { cur } from '../lib/currency';
export type PrintDocRequest =
  | { type: 'lab'; orderId: number }
  | { type: 'imaging'; orderId: number }
  | { type: 'ipd_statement'; admissionId: number }
  | { type: 'consultation_summary'; visitId: number }
  | { type: 'pharmacy_prescription'; prescriptionId: number; mode?: 'original' | 'dispense' }
  | { type: 'pharmacy_receipt'; saleId: number }
  | {
      type: 'prescription';
      data: {
        prescriptionId: number;
        prescriptionType?: string;
        visitNumber: string;
        mrn: string;
        patientName: string;
        sex?: string;
        dob?: string;
        allergies?: string | null;
        doctorName?: string | null;
        wardName?: string | null;
        bedNumber?: string | null;
        createdAt?: string;
        status: string;
        items: Array<{
          generic_name: string;
          strength: string;
          dosage: string;
          route?: string | null;
          frequency: string;
          duration_days?: number;
          quantity: number;
          selected_qty?: number | null;
          external_qty?: number | null;
          dispensed_qty?: number;
          instructions?: string | null;
        }>;
      };
    };

interface PharmacyPrintClinic {
  name?: string;
  legalName?: string;
  address?: string;
  phone?: string;
  email?: string;
  taxId?: string;
  header?: string;
  tagline?: string;
  defaultPaperSize?: 'A4' | 'A5';
  currencySymbol?: string;
  footerNote?: string;
}

interface ConsultationPrintPayload {
  clinic: PharmacyPrintClinic;
  visit: {
    id: number;
    visit_number: string;
    visit_type: string | null;
    specialty: string | null;
    triage_priority: string;
    chief_complaint: string | null;
    history_notes: string | null;
    exam_notes: string | null;
    diagnosis_code: string | null;
    diagnosis_text: string | null;
    treatment_plan: string | null;
    clinical_goals: string | null;
    follow_up_date: string | null;
    note_status: string | null;
    signed_at: string | null;
    signed_by_name: string | null;
    status: string;
    created_at: string;
    mrn: string;
    first_name: string;
    last_name: string;
    sex: string;
    date_of_birth: string;
    phone: string | null;
    address: string | null;
    blood_group: string | null;
    allergies: string | null;
    chronic_conditions: string | null;
    patient_type: string;
    doctor_name: string | null;
    doctor_specialty: string | null;
    doctor_department: string | null;
    doctor_license: string | null;
  };
  vitals: Array<{
    id: number;
    bp_systolic: number | null;
    bp_diastolic: number | null;
    temperature: number | null;
    pulse: number | null;
    respiratory_rate: number | null;
    spo2: number | null;
    weight_kg: number | null;
    height_cm: number | null;
    bmi: number | null;
    recorded_at: string;
  }>;
  diagnoses: Array<{
    id: number;
    icd_code: string | null;
    description: string;
    diagnosis_type: string;
  }>;
  addenda: Array<{
    id: number;
    addendum_text: string;
    reason: string;
    author_name: string | null;
    created_at: string;
  }>;
  labOrders: Array<{
    id: number;
    test_code: string;
    test_name: string;
    urgency?: string;
    status: string;
    result_value: string | null;
    unit: string | null;
    abnormal_flag: string | null;
  }>;
  imagingOrders: Array<{
    id: number;
    exam_code: string;
    exam_name: string;
    modality: string;
    urgency?: string;
    status: string;
    impression: string | null;
  }>;
  prescriptions: Array<{
    id: number;
    prescription_number: string | null;
    prescription_type: string;
    status: string;
    items?: Array<{
      id: number;
      generic_name: string;
      strength: string;
      dosage: string;
      route: string | null;
      frequency: string;
      duration_days: number;
      quantity: number;
    }>;
  }>;
  referrals: Array<{
    id: number;
    referral_type: string;
    target_specialty: string;
    urgency: string;
    reason: string;
    status: string;
  }>;
}

interface PharmacyPrescriptionPrintPayload {
  clinic: PharmacyPrintClinic;
  prescription: {
    id: number;
    prescription_number: string;
    prescription_type?: string | null;
    visit_number: string | null;
    admission_number?: string | null;
    ward_name?: string | null;
    room_number?: string | null;
    bed_number?: string | null;
    mrn: string;
    first_name: string;
    last_name: string;
    sex: string;
    date_of_birth: string;
    phone: string | null;
    address: string | null;
    allergies: string | null;
    patient_type: string;
    payer_name: string | null;
    diagnosis_code: string | null;
    diagnosis_text: string | null;
    invoice_number: string | null;
    invoice_status: string | null;
    total_amount: number | null;
    paid_amount: number | null;
    status: string;
    cancel_reason?: string | null;
    discontinue_reason?: string | null;
    expiry_date: string | null;
    notes: string | null;
    created_at: string;
    prescribing_doctor_name: string;
    prescribing_doctor_department: string;
    prescribing_doctor_license: string;
  };
  items: Array<{
    id: number;
    code: string;
    medicine_name: string;
    generic_name: string;
    brand_name: string | null;
    strength: string;
    form: string;
    unit_of_measure: string;
    dosage: string;
    route: string | null;
    frequency: string;
    duration_days: number | null;
    quantity: number;
    prescribed_qty: number;
    dispensed_qty: number;
    remaining_qty: number;
    batch_number: string | null;
    expiry_date: string | null;
    instructions: string | null;
    start_at?: string | null;
    prn_condition?: string | null;
    stop_review_at?: string | null;
  }>;
  dispenseRecords: PharmacyDispenseRecord[];
  sales: PharmacySale[];
}

interface PharmacyReceiptPrintPayload {
  clinic: PharmacyPrintClinic;
  sale: PharmacySale & {
    customer_display: string;
    sex?: string | null;
    date_of_birth?: string | null;
    patient_phone?: string | null;
    prescribing_doctor_name?: string | null;
    prescribing_doctor_department?: string | null;
    prescribing_doctor_license?: string | null;
  };
  items: PharmacySaleItem[];
  dispenseRecords: PharmacyDispenseRecord[];
}

interface PrintableLabPayload {
  id: number;
  visit_number: string;
  mrn: string;
  first_name: string;
  last_name: string;
  sex: string;
  date_of_birth: string;
  phone: string;
  test_code: string;
  test_name: string;
  sample_type: string;
  sample_barcode: string | null;
  unit: string | null;
  reference_range: string | null;
  result_value: string | null;
  previous_result_value: string | null;
  abnormal_flag: string | null;
  result_notes: string | null;
  panel_results_json?: string | null;
  amend_reason: string | null;
  status: string;
  ordered_by_name: string | null;
  entered_by_name: string | null;
  verified_by_name: string | null;
  verified_at: string | null;
  created_at: string;
}

interface PrintableImagingPayload {
  id: number;
  visit_number: string;
  mrn: string;
  first_name: string;
  last_name: string;
  sex: string;
  date_of_birth: string;
  exam_code: string;
  exam_name: string;
  modality: string;
  body_region: string;
  clinical_question: string | null;
  pregnancy_checked: number;
  exam_notes: string | null;
  findings: string | null;
  impression: string | null;
  addendum: string | null;
  status: string;
  ordered_by_name: string | null;
  performed_by_name: string | null;
  reported_by_name: string | null;
  finalised_at: string | null;
  created_at: string;
}

interface PrintDocumentModalProps {
  request: PrintDocRequest | null;
  onClose: () => void;
}

export const PrintDocumentModal: React.FC<PrintDocumentModalProps> = ({ request, onClose }) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [labReport, setLabReport] = useState<PrintableLabPayload | null>(null);
  const [imagingReport, setImagingReport] = useState<PrintableImagingPayload | null>(null);
  const [ipdStatement, setIpdStatement] = useState<IpdStatement | null>(null);
  const [consultSummary, setConsultSummary] = useState<ConsultationPrintPayload | null>(null);
  const [pharmacyRx, setPharmacyRx] = useState<PharmacyPrescriptionPrintPayload | null>(null);
  const [pharmacyReceipt, setPharmacyReceipt] = useState<PharmacyReceiptPrintPayload | null>(null);
  const [paperSize, setPaperSize] = useState<'A4' | 'A5'>('A4');
  const [rxMode, setRxMode] = useState<'original' | 'dispense'>('original');

  useEffect(() => {
    if (!request) return;
    document.body.classList.add('has-print-modal');
    return () => {
      document.body.classList.remove('has-print-modal');
    };
  }, [request]);

  useEffect(() => {
    if (!request) return;
    setError(null);
    setLabReport(null);
    setImagingReport(null);
    setIpdStatement(null);
    setConsultSummary(null);
    setPharmacyRx(null);
    setPharmacyReceipt(null);

    if (request.type === 'prescription') {
      setPaperSize('A4');
      return;
    }

    setLoading(true);
    if (request.type === 'lab') {
      setPaperSize('A4');
      apiFetch<{ report: PrintableLabPayload }>(`/api/lab/orders/${request.orderId}/report`)
        .then((res) => setLabReport(res.report))
        .catch((err: Error) => setError(err.message))
        .finally(() => setLoading(false));
    } else if (request.type === 'imaging') {
      setPaperSize('A4');
      apiFetch<{ report: PrintableImagingPayload }>(`/api/imaging/orders/${request.orderId}/report`)
        .then((res) => setImagingReport(res.report))
        .catch((err: Error) => setError(err.message))
        .finally(() => setLoading(false));
    } else if (request.type === 'ipd_statement') {
      setPaperSize('A4');
      apiFetch<IpdStatement>(`/api/ipd/admissions/${request.admissionId}/statement`)
        .then((res) => setIpdStatement(res))
        .catch((err: Error) => setError(err.message))
        .finally(() => setLoading(false));
    } else if (request.type === 'consultation_summary') {
      setPaperSize('A4');
      apiFetch<ConsultationPrintPayload>(`/api/visits/${request.visitId}/print`)
        .then((res) => setConsultSummary(res))
        .catch((err: Error) => setError(err.message))
        .finally(() => setLoading(false));
    } else if (request.type === 'pharmacy_prescription') {
      setRxMode(request.mode || 'original');
      apiFetch<PharmacyPrescriptionPrintPayload>(`/api/pharmacy/prescriptions/${request.prescriptionId}/print`)
        .then((res) => {
          setPharmacyRx(res);
          setPaperSize(res.clinic?.defaultPaperSize === 'A5' ? 'A5' : 'A4');
        })
        .catch((err: Error) => setError(err.message))
        .finally(() => setLoading(false));
    } else if (request.type === 'pharmacy_receipt') {
      apiFetch<PharmacyReceiptPrintPayload>(`/api/pharmacy/sales/${request.saleId}/receipt`)
        .then((res) => {
          setPharmacyReceipt(res);
          setPaperSize(res.clinic?.defaultPaperSize === 'A5' ? 'A5' : 'A4');
        })
        .catch((err: Error) => setError(err.message))
        .finally(() => setLoading(false));
    }
  }, [request]);

  if (!request) return null;

  const isPharmacyPrint = request.type === 'pharmacy_prescription' || request.type === 'pharmacy_receipt';
  const clinicMeta: PharmacyPrintClinic | undefined =
    consultSummary?.clinic || pharmacyRx?.clinic || pharmacyReceipt?.clinic || ipdStatement?.clinic;
  const clinicTitle = clinicMeta?.name || 'Clinic360 Central Medical';
  const currency = clinicMeta?.currencySymbol || 'Br';

  const docTitle =
    request.type === 'lab'
      ? 'Verified Laboratory Report'
      : request.type === 'imaging'
        ? 'Diagnostic Imaging Report'
        : request.type === 'consultation_summary'
          ? 'Clinical Consultation Summary'
          : request.type === 'prescription'
            ? `${request.data.prescriptionType || 'Outpatient'} Prescription Sheet`
            : request.type === 'pharmacy_prescription'
              ? rxMode === 'dispense'
                ? 'Pharmacy Dispensing Record'
                : `Official ${pharmacyRx?.prescription?.prescription_type || 'Medical'} Prescription`
              : request.type === 'pharmacy_receipt'
                ? 'Official Pharmacy Sales Receipt'
                : 'Inpatient Running Statement & Discharge Summary';

  const paperCardClass = isPharmacyPrint
    ? paperSize === 'A5'
      ? 'print-paper-a5 max-w-xl'
      : 'print-paper-a4 max-w-3xl'
    : 'max-w-3xl';

  return createPortal(
    <div className="print-modal-backdrop fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
      {isPharmacyPrint && (
        <style>{`@media print { @page { size: ${paperSize} portrait; margin: ${paperSize === 'A5' ? '8mm' : '10mm'}; } }`}</style>
      )}
      <div
        className={`print-modal-card bg-white border border-slate-200 rounded-lg w-full max-h-[90vh] overflow-y-auto p-6 sm:p-8 space-y-5 ${paperCardClass}`}
      >
        {/* Header Bar */}
        <div className="flex flex-wrap items-start justify-between gap-3 border-b-2 border-slate-900 pb-4">
          <div>
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded bg-teal-700 text-white flex items-center justify-center font-display font-bold text-xs">
                C3
              </div>
              <span className="font-display font-bold text-lg text-slate-900">{clinicTitle}</span>
            </div>
            {clinicMeta && (clinicMeta.address || clinicMeta.phone || clinicMeta.taxId) && (
              <div className="text-[11px] text-slate-500 mt-1 space-x-2">
                {clinicMeta.address && <span>{clinicMeta.address}</span>}
                {clinicMeta.phone && <span>· Tel: {clinicMeta.phone}</span>}
                {clinicMeta.taxId && <span className="font-mono">· Tax ID: {clinicMeta.taxId}</span>}
              </div>
            )}
            <div className="text-xs font-semibold uppercase tracking-wider text-teal-800 mt-1">{docTitle}</div>
            {clinicMeta?.tagline && <div className="text-[11px] text-slate-500">{clinicMeta.tagline}</div>}
          </div>
          <div className="flex flex-wrap items-center gap-2 no-print">
            {request.type === 'pharmacy_prescription' && (
              <div className="inline-flex border border-slate-300 rounded-md overflow-hidden text-xs">
                <button
                  type="button"
                  onClick={() => setRxMode('original')}
                  className={`px-2.5 py-1.5 font-medium ${
                    rxMode === 'original' ? 'bg-slate-900 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  Original Rx
                </button>
                <button
                  type="button"
                  onClick={() => setRxMode('dispense')}
                  className={`px-2.5 py-1.5 font-medium ${
                    rxMode === 'dispense' ? 'bg-slate-900 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  Dispensing Record
                </button>
              </div>
            )}
            {isPharmacyPrint && (
              <div className="inline-flex border border-slate-300 rounded-md overflow-hidden text-xs font-mono">
                <button
                  type="button"
                  onClick={() => setPaperSize('A4')}
                  className={`px-2.5 py-1.5 font-semibold ${
                    paperSize === 'A4' ? 'bg-teal-700 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  A4
                </button>
                <button
                  type="button"
                  onClick={() => setPaperSize('A5')}
                  className={`px-2.5 py-1.5 font-semibold ${
                    paperSize === 'A5' ? 'bg-teal-700 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  A5
                </button>
              </div>
            )}
            <button
              onClick={() => window.print()}
              disabled={loading || Boolean(error)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md disabled:opacity-40"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print ({paperSize})</span>
            </button>
            <button onClick={onClose} className="p-1.5 text-slate-400 hover:text-slate-700">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {loading && <div className="py-12 text-center text-sm text-slate-500">Loading official document...</div>}
        {error && <div className="p-4 bg-red-50 border border-red-200 rounded text-xs text-red-800">{error}</div>}

        {/* LAB REPORT */}
        {labReport && (
          <div className="space-y-5 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 border border-slate-200 rounded p-3.5">
              <div>
                <div className="text-slate-500">Patient Name</div>
                <div className="font-semibold text-slate-900 mt-0.5">{labReport.first_name} {labReport.last_name}</div>
              </div>
              <div>
                <div className="text-slate-500">MRN / Demographics</div>
                <div className="font-mono text-slate-900 mt-0.5">{labReport.mrn} · {labReport.sex} · {labReport.date_of_birth}</div>
              </div>
              <div>
                <div className="text-slate-500">Visit / Order</div>
                <div className="font-mono text-slate-900 mt-0.5">{labReport.visit_number} · Lab #{labReport.id}</div>
              </div>
              <div>
                <div className="text-slate-500">Specimen Barcode</div>
                <div className="font-mono text-slate-900 mt-0.5">{labReport.sample_barcode || labReport.sample_type}</div>
              </div>
            </div>

            <table className="w-full text-left border-collapse border border-slate-200">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="py-2.5 px-3">Test Code &amp; Assay</th>
                  <th className="py-2.5 px-3">Result</th>
                  <th className="py-2.5 px-3">Unit</th>
                  <th className="py-2.5 px-3">Reference Range</th>
                  <th className="py-2.5 px-3">Flag</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-b border-slate-200">
                  <td className="py-3 px-3">
                    <div className="font-semibold text-slate-900">{labReport.test_name}</div>
                    <div className="font-mono text-slate-500">{labReport.test_code} ({labReport.sample_type})</div>
                  </td>
                  <td className={`py-3 px-3 font-mono text-sm font-bold ${labReport.abnormal_flag === 'critical' ? 'text-red-700' : 'text-slate-900'}`}>
                    {labReport.result_value || 'Pending'}
                  </td>
                  <td className="py-3 px-3 font-mono text-slate-600">{labReport.unit || '—'}</td>
                  <td className="py-3 px-3 font-mono text-slate-600">{labReport.reference_range || '—'}</td>
                  <td className={`py-3 px-3 uppercase font-semibold ${labReport.abnormal_flag === 'critical' ? 'text-red-700' : labReport.abnormal_flag !== 'normal' ? 'text-amber-700' : 'text-emerald-700'}`}>
                    {labReport.abnormal_flag || 'normal'}
                  </td>
                </tr>
              </tbody>
            </table>

            {(() => {
              let panelItems: LabPanelResultItem[] = [];
              if (labReport.panel_results_json) {
                try {
                  const parsed = JSON.parse(labReport.panel_results_json);
                  if (Array.isArray(parsed)) panelItems = parsed;
                } catch {
                  panelItems = [];
                }
              }
              if (panelItems.length === 0) return null;
              return (
                <div>
                  <div className="font-semibold text-slate-800 mb-1.5">Multi-Analyte Panel Breakdown</div>
                  <table className="w-full text-left border-collapse border border-slate-200">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <th className="py-2 px-3">Analyte</th>
                        <th className="py-2 px-3">Value</th>
                        <th className="py-2 px-3">Unit</th>
                        <th className="py-2 px-3">Reference Range</th>
                        <th className="py-2 px-3">Flag</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {panelItems.map((it, idx) => (
                        <tr key={idx}>
                          <td className="py-2 px-3 font-medium text-slate-900">
                            {it.code ? <span className="font-mono text-slate-500 mr-1.5">{it.code}</span> : null}
                            {it.analyte}
                          </td>
                          <td className="py-2 px-3 font-mono font-semibold text-slate-900">{it.value}</td>
                          <td className="py-2 px-3 font-mono text-slate-600">{it.unit || '—'}</td>
                          <td className="py-2 px-3 font-mono text-slate-600">{it.refRange || '—'}</td>
                          <td className={`py-2 px-3 uppercase font-semibold ${it.flag === 'critical' ? 'text-red-700' : it.flag && it.flag !== 'normal' ? 'text-amber-700' : 'text-emerald-700'}`}>
                            {it.flag || 'normal'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            })()}

            {labReport.previous_result_value && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded text-amber-900">
                <strong>Post-Release Amendment Notice:</strong> Original value was{' '}
                <span className="font-mono">{labReport.previous_result_value}</span>. Reason: {labReport.amend_reason}
              </div>
            )}

            {labReport.result_notes && (
              <div>
                <div className="font-semibold text-slate-700">Laboratory Notes</div>
                <div className="mt-1 text-slate-700">{labReport.result_notes}</div>
              </div>
            )}

            <div className="pt-4 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-3 gap-3 text-slate-600">
              <div>
                <div className="text-slate-400">Ordered By</div>
                <div className="font-medium text-slate-900">{labReport.ordered_by_name || 'Clinician'}</div>
              </div>
              <div>
                <div className="text-slate-400">Analysed By</div>
                <div className="font-medium text-slate-900">{labReport.entered_by_name || 'Lab Technician'}</div>
              </div>
              <div>
                <div className="text-slate-400">2-Person Senior Verification</div>
                <div className="font-medium text-slate-900">
                  {labReport.verified_by_name || 'Pending'}
                  {labReport.verified_at && ` · ${labReport.verified_at}`}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* IMAGING REPORT */}
        {imagingReport && (
          <div className="space-y-5 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 border border-slate-200 rounded p-3.5">
              <div>
                <div className="text-slate-500">Patient Name</div>
                <div className="font-semibold text-slate-900 mt-0.5">{imagingReport.first_name} {imagingReport.last_name}</div>
              </div>
              <div>
                <div className="text-slate-500">MRN / Demographics</div>
                <div className="font-mono text-slate-900 mt-0.5">{imagingReport.mrn} · {imagingReport.sex} · {imagingReport.date_of_birth}</div>
              </div>
              <div>
                <div className="text-slate-500">Modality &amp; Region</div>
                <div className="font-mono text-slate-900 mt-0.5">{imagingReport.modality} · {imagingReport.body_region}</div>
              </div>
              <div>
                <div className="text-slate-500">Study / Visit</div>
                <div className="font-mono text-slate-900 mt-0.5">{imagingReport.visit_number} · #{imagingReport.id}</div>
              </div>
            </div>

            <div className="space-y-3">
              <div>
                <div className="font-semibold text-slate-700">Examination</div>
                <div className="text-sm font-semibold text-slate-900 mt-0.5">
                  [{imagingReport.exam_code}] {imagingReport.exam_name}
                </div>
                {imagingReport.clinical_question && (
                  <div className="text-slate-600 mt-1">Clinical Indication: {imagingReport.clinical_question}</div>
                )}
              </div>

              {imagingReport.exam_notes && (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                  <span className="font-semibold text-slate-700">Technical Acquisition: </span>
                  <span className="text-slate-700">{imagingReport.exam_notes}</span>
                  {imagingReport.pregnancy_checked === 1 && ' · Radiation pregnancy check verified.'}
                </div>
              )}

              <div>
                <div className="font-semibold text-slate-700 uppercase tracking-wide">Findings</div>
                <div className="mt-1 p-3.5 border border-slate-200 rounded bg-white text-slate-800 whitespace-pre-wrap leading-relaxed">
                  {imagingReport.findings || 'Findings pending'}
                </div>
              </div>

              <div>
                <div className="font-semibold text-slate-700 uppercase tracking-wide">Impression / Conclusion</div>
                <div className="mt-1 p-3.5 border border-slate-300 rounded bg-slate-50 font-semibold text-slate-900 whitespace-pre-wrap">
                  {imagingReport.impression || 'Impression pending'}
                </div>
              </div>

              {imagingReport.addendum && (
                <div className="p-3.5 border border-teal-200 bg-teal-50/50 rounded">
                  <div className="font-semibold text-teal-900">Signed Addendum</div>
                  <div className="mt-1 text-slate-800 whitespace-pre-wrap">{imagingReport.addendum}</div>
                </div>
              )}
            </div>

            <div className="pt-4 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-3 gap-3 text-slate-600">
              <div>
                <div className="text-slate-400">Referring Clinician</div>
                <div className="font-medium text-slate-900">{imagingReport.ordered_by_name || 'Clinician'}</div>
              </div>
              <div>
                <div className="text-slate-400">Radiographer</div>
                <div className="font-medium text-slate-900">{imagingReport.performed_by_name || 'Radiology Tech'}</div>
              </div>
              <div>
                <div className="text-slate-400">Finalised By</div>
                <div className="font-medium text-slate-900">
                  {imagingReport.reported_by_name || 'Radiologist'}
                  {imagingReport.finalised_at && ` · ${imagingReport.finalised_at}`}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* CONSULTATION SUMMARY (OPD A4) */}
        {consultSummary && (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 border border-slate-200 rounded p-3.5">
              <div>
                <div className="text-slate-500">Patient Name</div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {consultSummary.visit.first_name} {consultSummary.visit.last_name}
                </div>
                <div className="font-mono text-slate-600">{consultSummary.visit.mrn}</div>
              </div>
              <div>
                <div className="text-slate-500">Demographics</div>
                <div className="font-mono text-slate-900 mt-0.5">
                  {consultSummary.visit.sex} · {consultSummary.visit.date_of_birth}
                </div>
                <div className="text-slate-600">
                  {consultSummary.visit.blood_group ? `Blood: ${consultSummary.visit.blood_group} · ` : ''}
                  {consultSummary.visit.patient_type}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Visit &amp; Encounter</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">{consultSummary.visit.visit_number}</div>
                <div className="text-slate-600 capitalize">
                  {consultSummary.visit.visit_type || 'Consultation'} · {consultSummary.visit.triage_priority}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Allergies &amp; Note State</div>
                <div className={`font-semibold mt-0.5 ${consultSummary.visit.allergies && consultSummary.visit.allergies !== 'None known' ? 'text-red-700' : 'text-slate-900'}`}>
                  {consultSummary.visit.allergies || 'None known'}
                </div>
                <div className="font-mono uppercase text-[11px] text-slate-600">
                  {consultSummary.visit.note_status === 'signed' ? 'Signed & Locked' : 'Draft Clinical Note'}
                </div>
              </div>
            </div>

            {consultSummary.visit.chronic_conditions && (
              <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded">
                <strong className="text-slate-700">Chronic Conditions: </strong>
                <span className="text-slate-900">{consultSummary.visit.chronic_conditions}</span>
              </div>
            )}

            {consultSummary.vitals.length > 0 && (
              <div className="p-3 border border-slate-200 rounded">
                <div className="font-semibold text-slate-700 mb-1">Recorded Vitals</div>
                <div className="font-mono tabular-nums text-slate-900">
                  BP {consultSummary.vitals[0].bp_systolic ?? '-'}/{consultSummary.vitals[0].bp_diastolic ?? '-'} mmHg ·{' '}
                  Temp {consultSummary.vitals[0].temperature ?? '-'}°C ·{' '}
                  Pulse {consultSummary.vitals[0].pulse ?? '-'} bpm ·{' '}
                  RR {consultSummary.vitals[0].respiratory_rate ?? '-'} ·{' '}
                  SpO2 {consultSummary.vitals[0].spo2 ?? '-'}%
                  {consultSummary.vitals[0].weight_kg ? ` · Wt ${consultSummary.vitals[0].weight_kg} kg` : ''}
                  {consultSummary.vitals[0].bmi ? ` · BMI ${consultSummary.vitals[0].bmi}` : ''}
                </div>
              </div>
            )}

            <div className="border border-slate-200 rounded p-3.5 space-y-2.5">
              <div>
                <span className="font-semibold text-slate-700">Chief Complaint: </span>
                <span className="text-slate-900">{consultSummary.visit.chief_complaint || '—'}</span>
              </div>
              {consultSummary.visit.history_notes && (
                <div>
                  <div className="font-semibold text-slate-700">History of Present Illness</div>
                  <div className="text-slate-800 whitespace-pre-wrap mt-0.5">{consultSummary.visit.history_notes}</div>
                </div>
              )}
              {consultSummary.visit.exam_notes && (
                <div>
                  <div className="font-semibold text-slate-700">Physical Examination</div>
                  <div className="text-slate-800 whitespace-pre-wrap mt-0.5">{consultSummary.visit.exam_notes}</div>
                </div>
              )}
              <div>
                <div className="font-semibold text-slate-700 mb-1">Assessment &amp; ICD-10 Diagnoses</div>
                {consultSummary.diagnoses.length > 0 ? (
                  <ul className="space-y-1">
                    {consultSummary.diagnoses.map((d) => (
                      <li key={d.id} className="text-slate-900">
                        <span className="uppercase font-semibold text-teal-800 mr-1.5">[{d.diagnosis_type}]</span>
                        {d.icd_code && <span className="font-mono mr-1.5">{d.icd_code}</span>}
                        {d.description}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="text-slate-900">
                    {consultSummary.visit.diagnosis_code && <span className="font-mono mr-1.5">{consultSummary.visit.diagnosis_code}</span>}
                    {consultSummary.visit.diagnosis_text || 'Working assessment not documented'}
                  </div>
                )}
              </div>
              {consultSummary.visit.treatment_plan && (
                <div>
                  <div className="font-semibold text-slate-700">Treatment Plan</div>
                  <div className="text-slate-800 whitespace-pre-wrap mt-0.5">{consultSummary.visit.treatment_plan}</div>
                </div>
              )}
              {consultSummary.visit.clinical_goals && (
                <div>
                  <span className="font-semibold text-slate-700">Clinical Goals: </span>
                  <span className="text-slate-800">{consultSummary.visit.clinical_goals}</span>
                </div>
              )}
              {consultSummary.visit.follow_up_date && (
                <div>
                  <span className="font-semibold text-slate-700">Follow-up Date: </span>
                  <span className="font-mono text-slate-900">{consultSummary.visit.follow_up_date}</span>
                </div>
              )}
            </div>

            {consultSummary.prescriptions.length > 0 && (
              <div>
                <div className="font-semibold text-slate-800 mb-1">Prescribed Medications</div>
                <div className="border border-slate-200 rounded divide-y divide-slate-100">
                  {consultSummary.prescriptions.map((pr) => (
                    <div key={pr.id} className="p-2.5 space-y-1">
                      <div className="flex justify-between font-mono text-[11px] text-slate-600">
                        <span className="font-semibold text-slate-900">
                          {pr.prescription_number || `RX-#${pr.id}`} ({pr.prescription_type})
                        </span>
                        <span className="capitalize">{pr.status.replace(/_/g, ' ')}</span>
                      </div>
                      {(pr.items || []).map((it) => (
                        <div key={it.id} className="text-slate-800">
                          • <strong>{it.generic_name} {it.strength}</strong> — {it.dosage} {it.route ? `(${it.route}) ` : ''}· {it.frequency} × {it.duration_days}d (Qty {it.quantity})
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {(consultSummary.labOrders.length > 0 || consultSummary.imagingOrders.length > 0 || consultSummary.referrals.length > 0) && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {(consultSummary.labOrders.length > 0 || consultSummary.imagingOrders.length > 0) && (
                  <div className="border border-slate-200 rounded p-3 space-y-1">
                    <div className="font-semibold text-slate-800">Diagnostic Orders</div>
                    {consultSummary.labOrders.map((l) => (
                      <div key={`l-${l.id}`} className="text-slate-700">
                        • [LAB{l.urgency && l.urgency !== 'routine' ? ` ${l.urgency}` : ''}] {l.test_name}: <span className="font-mono">{l.result_value ? `${l.result_value} ${l.unit || ''}` : l.status}</span>
                      </div>
                    ))}
                    {consultSummary.imagingOrders.map((i) => (
                      <div key={`i-${i.id}`} className="text-slate-700">
                        • [{i.modality}{i.urgency && i.urgency !== 'routine' ? ` ${i.urgency}` : ''}] {i.exam_name}: <span className="font-mono">{i.impression || i.status}</span>
                      </div>
                    ))}
                  </div>
                )}
                {consultSummary.referrals.length > 0 && (
                  <div className="border border-slate-200 rounded p-3 space-y-1">
                    <div className="font-semibold text-slate-800">Specialist &amp; Procedure Referrals</div>
                    {consultSummary.referrals.map((r) => (
                      <div key={r.id} className="text-slate-700">
                        • [{r.urgency}] {r.target_specialty} ({r.referral_type}) — {r.reason}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {consultSummary.addenda.length > 0 && (
              <div className="border border-slate-200 rounded p-3 space-y-1.5 bg-slate-50">
                <div className="font-semibold text-slate-800">Post-Sign Clinical Addenda</div>
                {consultSummary.addenda.map((ad) => (
                  <div key={ad.id} className="text-slate-700 border-t border-slate-200 pt-1.5 first:border-t-0 first:pt-0">
                    <div className="font-mono text-[11px] text-slate-500">
                      {ad.author_name || 'Clinician'} · {ad.created_at} · Reason: {ad.reason}
                    </div>
                    <div className="mt-0.5 text-slate-900">{ad.addendum_text}</div>
                  </div>
                ))}
              </div>
            )}

            <div className="pt-4 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-2 gap-4 text-slate-700">
              <div className="border-t border-dashed border-slate-300 pt-2">
                <div className="text-[11px] text-slate-400 uppercase">Attending Physician</div>
                <div className="font-semibold text-slate-900">{consultSummary.visit.doctor_name || 'Clinician'}</div>
                <div className="text-[11px] text-slate-600">
                  {consultSummary.visit.doctor_department || 'Outpatient Department'}
                  {consultSummary.visit.doctor_license ? ` · Lic ${consultSummary.visit.doctor_license}` : ''}
                </div>
              </div>
              <div className="border-t border-dashed border-slate-300 pt-2">
                <div className="text-[11px] text-slate-400 uppercase">Electronic Signature</div>
                <div className="font-semibold text-slate-900">
                  {consultSummary.visit.signed_by_name || consultSummary.visit.doctor_name || 'Pending Sign-Off'}
                </div>
                <div className="font-mono text-[11px] text-slate-600">
                  {consultSummary.visit.signed_at ? `Signed ${consultSummary.visit.signed_at}` : 'Unsigned Draft'}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* OUTPATIENT PRESCRIPTION */}
        {request.type === 'prescription' && (
          <div className="space-y-5 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 border border-slate-200 rounded p-3.5">
              <div>
                <div className="text-slate-500">Patient Name</div>
                <div className="font-semibold text-slate-900 mt-0.5">{request.data.patientName}</div>
              </div>
              <div>
                <div className="text-slate-500">MRN</div>
                <div className="font-mono text-slate-900 mt-0.5">{request.data.mrn}</div>
              </div>
              <div>
                <div className="text-slate-500">Visit / Rx No</div>
                <div className="font-mono text-slate-900 mt-0.5">{request.data.visitNumber} · Rx #{request.data.prescriptionId}</div>
                {request.data.wardName && (
                  <div className="text-[11px] text-teal-800">{request.data.wardName} {request.data.bedNumber || ''}</div>
                )}
              </div>
              <div>
                <div className="text-slate-500">Allergy Alert</div>
                <div className={`font-semibold mt-0.5 ${request.data.allergies && request.data.allergies !== 'None known' ? 'text-red-700' : 'text-slate-900'}`}>
                  {request.data.allergies || 'None known'}
                </div>
              </div>
            </div>

            <div className="border border-slate-200 rounded overflow-hidden">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2.5 px-3">Medication</th>
                    <th className="py-2.5 px-3">Dosage &amp; Instructions</th>
                    <th className="py-2.5 px-3 text-right">Prescribed</th>
                    <th className="py-2.5 px-3 text-right">Dispensed On-Site</th>
                    <th className="py-2.5 px-3 text-right">Purchase Externally</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {request.data.items.map((it, i) => {
                    const dispensedOnSite = Number(it.dispensed_qty ?? 0);
                    const externalQty =
                      it.external_qty !== undefined && it.external_qty !== null
                        ? Number(it.external_qty)
                        : Math.max(0, Number(it.quantity) - Math.max(dispensedOnSite, Number(it.selected_qty ?? dispensedOnSite)));
                    return (
                      <tr key={i}>
                        <td className="py-3 px-3 font-semibold text-slate-900">
                          <div>{it.generic_name} {it.strength}</div>
                          <div className="text-[11px] font-normal text-slate-500 mt-0.5">
                            {externalQty > 0 && dispensedOnSite === 0
                              ? 'External Pharmacy Only'
                              : externalQty > 0
                                ? 'Partial On-Site + External'
                                : dispensedOnSite >= it.quantity
                                  ? 'Dispensed On-Site'
                                  : 'Pending Fulfilment'}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-slate-700">
                          <div>
                            {it.dosage} {it.route ? `(${it.route}) ` : ''}, {it.frequency}
                            {it.duration_days ? ` × ${it.duration_days} days` : ''}
                          </div>
                          {it.instructions && (
                            <div className="text-[11px] text-slate-500 mt-0.5">{it.instructions}</div>
                          )}
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums">{it.quantity}</td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums font-semibold text-emerald-700">
                          {dispensedOnSite}
                        </td>
                        <td className={`py-3 px-3 text-right font-mono tabular-nums font-semibold ${externalQty > 0 ? 'text-amber-700' : 'text-slate-400'}`}>
                          {externalQty}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="p-3 bg-slate-50 border border-slate-200 rounded text-[11px] text-slate-600">
              Items marked under <strong>Purchase Externally</strong> were either out of stock at the clinic dispensary or deferred by patient choice and may be filled at any licensed retail pharmacy using this signed prescription.
            </div>

            <div className="pt-4 border-t border-slate-200 flex items-center justify-between text-slate-600">
              <div>
                <span className="text-slate-400">Prescriber: </span>
                <strong className="text-slate-900">{request.data.doctorName || 'Attending Clinician'}</strong>
              </div>
              <div className="font-mono capitalize">Status: {request.data.status.replace(/_/g, ' ')}</div>
            </div>
          </div>
        )}

        {/* PHARMACY PRESCRIPTION / DISPENSING RECORD (A4 & A5) */}
        {pharmacyRx && (
          <div className="space-y-4 text-xs">
            {(pharmacyRx.prescription.status === 'cancelled' || pharmacyRx.prescription.status === 'discontinued') && (
              <div className="p-3 bg-red-50 border border-red-300 rounded text-red-900 font-semibold">
                {pharmacyRx.prescription.status === 'cancelled' ? 'CANCELLED PRESCRIPTION' : 'DISCONTINUED ORDER'} —{' '}
                {pharmacyRx.prescription.discontinue_reason || pharmacyRx.prescription.cancel_reason || 'Do not dispense'}
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 border border-slate-200 rounded p-3.5">
              <div>
                <div className="text-slate-500">Patient Name</div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {pharmacyRx.prescription.first_name} {pharmacyRx.prescription.last_name}
                </div>
                <div className="font-mono text-[11px] text-slate-600">{pharmacyRx.prescription.mrn}</div>
              </div>
              <div>
                <div className="text-slate-500">Demographics &amp; Contact</div>
                <div className="font-mono text-slate-900 mt-0.5">
                  {pharmacyRx.prescription.sex} · {pharmacyRx.prescription.date_of_birth}
                </div>
                {pharmacyRx.prescription.phone && (
                  <div className="font-mono text-[11px] text-slate-600">{pharmacyRx.prescription.phone}</div>
                )}
              </div>
              <div>
                <div className="text-slate-500">Prescription / Context</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">
                  {pharmacyRx.prescription.prescription_number}
                </div>
                <div className="font-mono text-[11px] text-slate-600">
                  <span className="font-semibold text-teal-800 uppercase">
                    {pharmacyRx.prescription.prescription_type || 'OUTPATIENT'}
                  </span>{' '}
                  · {pharmacyRx.prescription.visit_number || pharmacyRx.prescription.admission_number || `Rx #${pharmacyRx.prescription.id}`} ·{' '}
                  {pharmacyRx.prescription.created_at?.slice(0, 10)}
                </div>
                {pharmacyRx.prescription.ward_name && (
                  <div className="text-[11px] text-teal-800 font-medium">
                    {pharmacyRx.prescription.ward_name}
                    {pharmacyRx.prescription.room_number ? ` · Rm ${pharmacyRx.prescription.room_number}` : ''}
                    {pharmacyRx.prescription.bed_number ? ` · Bed ${pharmacyRx.prescription.bed_number}` : ''}
                  </div>
                )}
              </div>
              <div>
                <div className="text-slate-500">Allergy Alert &amp; Expiry</div>
                <div
                  className={`font-semibold mt-0.5 ${
                    pharmacyRx.prescription.allergies && pharmacyRx.prescription.allergies !== 'None known'
                      ? 'text-red-700'
                      : 'text-slate-900'
                  }`}
                >
                  {pharmacyRx.prescription.allergies || 'None known'}
                </div>
                <div className="font-mono text-[11px] text-slate-500">
                  Valid Until: {pharmacyRx.prescription.expiry_date || '—'}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 border border-slate-200 rounded p-3 bg-white">
              <div>
                <div className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold">
                  Prescribing Physician
                </div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {pharmacyRx.prescription.prescribing_doctor_name}
                </div>
                <div className="text-slate-600">
                  Department: {pharmacyRx.prescription.prescribing_doctor_department || 'Outpatient Clinic'}
                </div>
                <div className="font-mono text-[11px] text-slate-700">
                  License No: {pharmacyRx.prescription.prescribing_doctor_license || 'Pending'}
                </div>
              </div>
              <div>
                <div className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold">
                  Clinical &amp; Billing Context
                </div>
                <div className="text-slate-800 mt-0.5">
                  Diagnosis:{' '}
                  {pharmacyRx.prescription.diagnosis_code ? (
                    <span className="font-mono">{pharmacyRx.prescription.diagnosis_code} </span>
                  ) : null}
                  {pharmacyRx.prescription.diagnosis_text || 'Not specified'}
                </div>
                <div className="font-mono text-[11px] text-slate-600 mt-0.5">
                  Payer: {pharmacyRx.prescription.payer_name || pharmacyRx.prescription.patient_type} ·{' '}
                  {pharmacyRx.prescription.invoice_number
                    ? `${pharmacyRx.prescription.invoice_number} (${pharmacyRx.prescription.invoice_status})`
                    : 'Not yet billed'}
                </div>
                <div className="font-mono text-[11px] text-slate-600 capitalize">
                  Rx Status: {pharmacyRx.prescription.status.replace(/_/g, ' ')}
                </div>
              </div>
            </div>

            {pharmacyRx.clinic.header && (
              <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded text-[11px] text-slate-700">
                {pharmacyRx.clinic.header}
              </div>
            )}

            <div className="border border-slate-200 rounded overflow-hidden">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2 px-2.5">No.</th>
                    <th className="py-2 px-2.5">Medication</th>
                    <th className="py-2 px-2.5">Dosage &amp; Regimen</th>
                    <th className="py-2 px-2.5 text-right">Prescribed</th>
                    {rxMode === 'dispense' && (
                      <>
                        <th className="py-2 px-2.5 text-right">Dispensed</th>
                        <th className="py-2 px-2.5 text-right">Remaining</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {pharmacyRx.items.map((it, idx) => (
                    <tr key={it.id}>
                      <td className="py-2.5 px-2.5 font-mono text-slate-500">{idx + 1}</td>
                      <td className="py-2.5 px-2.5">
                        <div className="font-semibold text-slate-900">
                          {it.medicine_name || it.generic_name} {it.strength}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {it.generic_name} · {it.form} ({it.unit_of_measure})
                        </div>
                      </td>
                      <td className="py-2.5 px-2.5 text-slate-700">
                        <div>
                          {it.dosage} {it.route ? `(${it.route}) ` : ''}· {it.frequency}
                          {it.duration_days ? ` × ${it.duration_days}d` : ''}
                        </div>
                        {(it.start_at || it.prn_condition || it.stop_review_at) && (
                          <div className="font-mono text-[11px] text-teal-800 mt-0.5">
                            {it.start_at ? `Start ${it.start_at}` : ''}
                            {it.prn_condition ? ` · PRN: ${it.prn_condition}` : ''}
                            {it.stop_review_at ? ` · Stop/Review: ${it.stop_review_at}` : ''}
                          </div>
                        )}
                        {it.instructions && <div className="text-[11px] text-slate-500 mt-0.5">{it.instructions}</div>}
                      </td>
                      <td className="py-2.5 px-2.5 text-right font-mono tabular-nums font-semibold">
                        {it.prescribed_qty}
                      </td>
                      {rxMode === 'dispense' && (
                        <>
                          <td className="py-2.5 px-2.5 text-right font-mono tabular-nums font-semibold text-emerald-700">
                            {it.dispensed_qty}
                          </td>
                          <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-amber-700">
                            {it.remaining_qty}
                          </td>
                        </>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {rxMode === 'dispense' && (
              <div className="space-y-2">
                <div className="font-semibold text-slate-800">FEFO Dispensing History &amp; Batch Traceability</div>
                {pharmacyRx.dispenseRecords.length === 0 ? (
                  <div className="p-3 border border-slate-200 rounded text-slate-500">
                    No pharmacy dispensing rounds completed yet for this prescription.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {pharmacyRx.dispenseRecords.map((dr) => (
                      <div key={dr.id} className="border border-slate-200 rounded p-2.5 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 border-b border-slate-100 pb-1.5">
                          <span className="font-mono font-semibold text-slate-900">{dr.dispense_number}</span>
                          <span>
                            Dispensed By: <strong className="text-slate-900">{dr.dispensed_by_name}</strong> ·{' '}
                            <span className="font-mono">{dr.dispensed_at}</span>
                          </span>
                        </div>
                        <table className="w-full text-left text-[11px]">
                          <thead>
                            <tr className="text-slate-500">
                              <th className="py-1">Medicine</th>
                              <th className="py-1">Batch / Expiry</th>
                              <th className="py-1 text-right">Dispensed Now</th>
                              <th className="py-1 text-right">Remaining</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {(dr.items || []).map((di) => (
                              <tr key={di.id}>
                                <td className="py-1 font-medium text-slate-900">{di.medicine_name}</td>
                                <td className="py-1 font-mono text-slate-600">
                                  {di.batch_number || '—'} · Exp {di.expiry_date || '—'}
                                </td>
                                <td className="py-1 text-right font-mono tabular-nums font-semibold text-emerald-700">
                                  {di.dispensed_now_qty}
                                </td>
                                <td className="py-1 text-right font-mono tabular-nums">{di.remaining_qty}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {pharmacyRx.prescription.notes && (
              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded text-[11px] text-slate-700">
                <strong>Clinical Notes:</strong> {pharmacyRx.prescription.notes}
              </div>
            )}

            <div className="pt-4 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-2 gap-4 text-slate-700">
              <div className="border-t border-dashed border-slate-300 pt-2">
                <div className="text-[11px] text-slate-400 uppercase">Prescribing Physician</div>
                <div className="font-semibold text-slate-900">{pharmacyRx.prescription.prescribing_doctor_name}</div>
                <div className="text-[11px] text-slate-600">
                  {pharmacyRx.prescription.prescribing_doctor_department} · License{' '}
                  <span className="font-mono">{pharmacyRx.prescription.prescribing_doctor_license}</span>
                </div>
              </div>
              <div className="border-t border-dashed border-slate-300 pt-2">
                <div className="text-[11px] text-slate-400 uppercase">Dispensing Pharmacist</div>
                <div className="font-semibold text-slate-900">
                  {pharmacyRx.dispenseRecords.length > 0
                    ? pharmacyRx.dispenseRecords[pharmacyRx.dispenseRecords.length - 1].dispensed_by_name
                    : 'Pending Dispensary Sign-Off'}
                </div>
                <div className="text-[11px] text-slate-600">
                  {pharmacyRx.dispenseRecords.length > 0
                    ? `Last Dispense: ${pharmacyRx.dispenseRecords[pharmacyRx.dispenseRecords.length - 1].dispensed_at}`
                    : 'Verify patient identity, allergies & FEFO batch before release'}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* PHARMACY RECEIPT (A4 & A5) */}
        {pharmacyReceipt && (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 border border-slate-200 rounded p-3.5">
              <div>
                <div className="text-slate-500">Customer / Patient</div>
                <div className="font-semibold text-slate-900 mt-0.5">{pharmacyReceipt.sale.customer_display}</div>
                <div className="font-mono text-[11px] text-slate-600">
                  {pharmacyReceipt.sale.mrn || pharmacyReceipt.sale.customer_phone || 'Walk-In OTC'}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Sale / Receipt No</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">
                  {pharmacyReceipt.sale.sale_number}
                </div>
                <div className="font-mono text-[11px] text-slate-600">
                  {pharmacyReceipt.sale.receipt_number || pharmacyReceipt.sale.invoice_number || 'Unreceipted'}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Payment &amp; Status</div>
                <div className="uppercase font-semibold text-slate-900 mt-0.5">
                  {(pharmacyReceipt.sale.payment_method || 'pending').replace(/_/g, ' ')} ·{' '}
                  {pharmacyReceipt.sale.payment_status.replace(/_/g, ' ')}
                </div>
                <div className="font-mono text-[11px] text-slate-600 capitalize">
                  Dispense: {pharmacyReceipt.sale.dispense_status.replace(/_/g, ' ')}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Staff Attribution</div>
                <div className="text-slate-900 mt-0.5">
                  Cashier: <span className="font-medium">{pharmacyReceipt.sale.cashier_name || 'Pending'}</span>
                </div>
                <div className="text-[11px] text-slate-600">
                  Dispensed: {pharmacyReceipt.sale.dispensed_by_name || 'Pending'}
                </div>
              </div>
            </div>

            {pharmacyReceipt.sale.prescribing_doctor_name && (
              <div className="p-3 bg-white border border-slate-200 rounded flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="text-slate-500">Prescribing Physician: </span>
                  <strong className="text-slate-900">{pharmacyReceipt.sale.prescribing_doctor_name}</strong>
                  {pharmacyReceipt.sale.prescribing_doctor_department && (
                    <span className="text-slate-600"> · {pharmacyReceipt.sale.prescribing_doctor_department}</span>
                  )}
                </div>
                <div className="font-mono text-[11px] text-slate-700">
                  Rx: {pharmacyReceipt.sale.prescription_number || `#${pharmacyReceipt.sale.prescription_id}`} · Lic:{' '}
                  {pharmacyReceipt.sale.prescribing_doctor_license || '—'}
                </div>
              </div>
            )}

            <div className="border border-slate-200 rounded overflow-hidden">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2 px-2.5">Medicine</th>
                    <th className="py-2 px-2.5">Batch / Expiry</th>
                    <th className="py-2 px-2.5 text-right">Qty</th>
                    <th className="py-2 px-2.5 text-right">Dispensed</th>
                    <th className="py-2 px-2.5 text-right">Unit Price</th>
                    <th className="py-2 px-2.5 text-right">Line Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {pharmacyReceipt.items.map((it) => (
                    <tr key={it.id}>
                      <td className="py-2 px-2.5">
                        <div className="font-semibold text-slate-900">{it.medicine_name}</div>
                        <div className="font-mono text-[11px] text-slate-500">
                          {it.code} · {it.generic_name}
                        </div>
                      </td>
                      <td className="py-2 px-2.5 font-mono text-[11px] text-slate-600">
                        {it.batch_number ? `${it.batch_number} · Exp ${it.expiry_date || '—'}` : 'Assigned on dispense'}
                      </td>
                      <td className="py-2 px-2.5 text-right font-mono tabular-nums">{it.quantity}</td>
                      <td className="py-2 px-2.5 text-right font-mono tabular-nums text-emerald-700">
                        {it.dispensed_qty}
                      </td>
                      <td className="py-2 px-2.5 text-right font-mono tabular-nums">
                        {currency}
                        {Number(it.unit_price).toFixed(2)}
                      </td>
                      <td className="py-2 px-2.5 text-right font-mono tabular-nums font-semibold text-slate-900">
                        {currency}
                        {Number(it.line_total).toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-col sm:flex-row justify-between gap-4 border border-slate-200 rounded p-3.5 bg-slate-50">
              <div className="text-[11px] text-slate-600 space-y-1">
                <div>
                  Sale Timestamp: <span className="font-mono">{pharmacyReceipt.sale.created_at}</span>
                </div>
                {pharmacyReceipt.sale.paid_at && (
                  <div>
                    Payment Timestamp: <span className="font-mono">{pharmacyReceipt.sale.paid_at}</span>
                  </div>
                )}
                {pharmacyReceipt.clinic.footerNote && (
                  <div className="pt-1 text-slate-500">{pharmacyReceipt.clinic.footerNote}</div>
                )}
              </div>
              <div className="w-full sm:w-64 space-y-1 font-mono tabular-nums">
                <div className="flex justify-between text-slate-600">
                  <span>Subtotal</span>
                  <span>
                    {currency}
                    {Number(pharmacyReceipt.sale.subtotal).toFixed(2)}
                  </span>
                </div>
                {Number(pharmacyReceipt.sale.discount_amount) > 0 && (
                  <div className="flex justify-between text-amber-700">
                    <span>Discount</span>
                    <span>
                      -{currency}
                      {Number(pharmacyReceipt.sale.discount_amount).toFixed(2)}
                    </span>
                  </div>
                )}
                {Number(pharmacyReceipt.sale.tax_amount) > 0 && (
                  <div className="flex justify-between text-slate-600">
                    <span>Tax</span>
                    <span>
                      {currency}
                      {Number(pharmacyReceipt.sale.tax_amount).toFixed(2)}
                    </span>
                  </div>
                )}
                <div className="flex justify-between border-t border-slate-300 pt-1 text-sm font-bold text-slate-900">
                  <span>Total</span>
                  <span>
                    {currency}
                    {Number(pharmacyReceipt.sale.total_amount).toFixed(2)}
                  </span>
                </div>
                <div className="flex justify-between text-emerald-700 font-semibold">
                  <span>Paid</span>
                  <span>
                    {currency}
                    {Number(pharmacyReceipt.sale.paid_amount).toFixed(2)}
                  </span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* IPD RUNNING STATEMENT & DISCHARGE SUMMARY */}
        {ipdStatement && (
          <div className="space-y-5 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 border border-slate-200 rounded p-3.5">
              <div>
                <div className="text-slate-500">Inpatient</div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {ipdStatement.admission.first_name} {ipdStatement.admission.last_name}
                </div>
                <div className="font-mono text-slate-500">
                  {ipdStatement.admission.mrn} · {ipdStatement.admission.sex}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Admission / Ward</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">{ipdStatement.admission.admission_number}</div>
                <div className="text-slate-600">
                  {ipdStatement.admission.ward_name}
                  {ipdStatement.admission.room_number ? ` · Rm ${ipdStatement.admission.room_number}` : ''}
                  {` · ${ipdStatement.admission.bed_number || 'Unassigned'}`}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Attending &amp; Stay</div>
                <div className="font-medium text-slate-900 mt-0.5">
                  {ipdStatement.admission.attending_doctor_name || ipdStatement.admission.doctor_name}
                </div>
                <div className="font-mono text-slate-500">
                  Billed Days: {ipdStatement.admission.bed_days_billed ?? 0} · {cur()}{Number(ipdStatement.admission.daily_tariff || 0).toFixed(2)}/d
                </div>
              </div>
              <div>
                <div className="text-slate-500">Status &amp; Acuity</div>
                <div className="font-semibold text-slate-900 capitalize mt-0.5">
                  {ipdStatement.admission.status.replace('_', ' ')} ({ipdStatement.admission.acuity_level || 'stable'})
                </div>
                <div className="font-mono text-slate-500">{ipdStatement.admission.admitted_at}</div>
              </div>
            </div>

            <div className="p-3.5 border border-slate-200 rounded space-y-2">
              <div>
                <span className="font-semibold text-slate-700">Admission Diagnosis: </span>
                <span className="text-slate-900">{ipdStatement.admission.admission_diagnosis}</span>
              </div>
              {ipdStatement.diagnoses && ipdStatement.diagnoses.length > 0 && (
                <div>
                  <span className="font-semibold text-slate-700">Structured Diagnoses: </span>
                  <span className="text-slate-900">
                    {ipdStatement.diagnoses
                      .map((d) => `${d.icd_code ? `${d.icd_code} ` : ''}${d.description} (${d.diagnosis_type})`)
                      .join('; ')}
                  </span>
                </div>
              )}
              {ipdStatement.admission.discharge_summary && (
                <div className="pt-1.5 border-t border-slate-100 space-y-1">
                  <div>
                    <span className="font-semibold text-slate-700">Clinical Discharge Summary: </span>
                    <span className="text-slate-900">{ipdStatement.admission.discharge_summary}</span>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-600">
                    {ipdStatement.admission.discharge_condition && (
                      <span>Condition: <strong className="text-slate-900">{ipdStatement.admission.discharge_condition}</strong></span>
                    )}
                    {ipdStatement.admission.follow_up_date && (
                      <span>Follow-up: <strong className="font-mono text-slate-900">{ipdStatement.admission.follow_up_date}</strong></span>
                    )}
                    {ipdStatement.admission.discharge_signed_by_name && (
                      <span>Signed by: <strong className="text-slate-900">{ipdStatement.admission.discharge_signed_by_name}</strong> ({ipdStatement.admission.discharge_signed_at})</span>
                    )}
                  </div>
                  {ipdStatement.admission.discharge_instructions && (
                    <div className="text-slate-800">
                      <strong>Instructions: </strong>{ipdStatement.admission.discharge_instructions}
                    </div>
                  )}
                  {ipdStatement.admission.discharge_medications_note && (
                    <div className="text-slate-800">
                      <strong>Discharge Medication Reconciliation: </strong>{ipdStatement.admission.discharge_medications_note}
                    </div>
                  )}
                </div>
              )}
              {ipdStatement.addenda && ipdStatement.addenda.length > 0 && (
                <div className="pt-1.5 border-t border-slate-100 space-y-1">
                  <div className="font-semibold text-slate-700">Clinical &amp; Post-Discharge Addenda</div>
                  {ipdStatement.addenda.map((ad) => (
                    <div key={ad.id} className="text-[11px] text-slate-700">
                      <span className="font-mono text-slate-500">[{ad.entity_type}] {ad.author_name || 'Clinician'} ({ad.created_at}):</span>{' '}
                      {ad.addendum_text} <span className="text-slate-500">({ad.reason})</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {ipdStatement.wardRounds && ipdStatement.wardRounds.length > 0 && (
              <div>
                <h4 className="font-semibold text-slate-900 mb-1.5">Recent Ward Rounds</h4>
                <div className="border border-slate-200 rounded divide-y divide-slate-100">
                  {ipdStatement.wardRounds.slice(0, 6).map((wr) => (
                    <div key={wr.id} className="p-2.5 space-y-0.5">
                      <div className="flex justify-between font-mono text-[11px] text-slate-500">
                        <span className="font-semibold text-slate-800">
                          {wr.doctor_name || 'Attending'} · {wr.round_type || 'daily'}
                          {wr.condition_status ? ` (${wr.condition_status})` : ''}
                        </span>
                        <span>{wr.note_status === 'signed' ? 'Signed' : 'Draft'} · {wr.recorded_at}</span>
                      </div>
                      <div><strong>A:</strong> {wr.assessment} · <strong>P:</strong> {wr.plan}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {ipdStatement.prescriptions && ipdStatement.prescriptions.length > 0 && (
              <div>
                <h4 className="font-semibold text-slate-900 mb-1.5">Inpatient &amp; Discharge Prescriptions</h4>
                <div className="border border-slate-200 rounded divide-y divide-slate-100">
                  {ipdStatement.prescriptions.map((pr) => (
                    <div key={pr.id} className="p-2.5 space-y-1">
                      <div className="flex justify-between font-mono text-[11px] text-slate-600">
                        <span className="font-semibold text-slate-900">
                          {pr.prescription_number || `RX-#${pr.id}`} [{pr.prescription_type || 'INPATIENT'}]
                        </span>
                        <span className="capitalize">{pr.status.replace(/_/g, ' ')}</span>
                      </div>
                      {(pr.items || []).map((it) => (
                        <div key={it.id} className="text-slate-800">
                          • <strong>{it.generic_name} {it.strength}</strong> — {it.dosage} {it.route ? `(${it.route}) ` : ''}· {it.frequency} × {it.duration_days}d (Qty {it.quantity})
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Invoices Breakdown */}
            <div>
              <h4 className="font-semibold text-slate-900 mb-2">Billing Ledger &amp; Bed Charges</h4>
              <table className="w-full text-left border-collapse border border-slate-200">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2 px-3">Invoice</th>
                    <th className="py-2 px-3">Line Items</th>
                    <th className="py-2 px-3 text-right">Total</th>
                    <th className="py-2 px-3 text-right">Paid</th>
                    <th className="py-2 px-3">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {ipdStatement.invoices.map((inv) => (
                    <tr key={inv.id}>
                      <td className="py-2 px-3 font-mono font-medium">{inv.invoice_number}</td>
                      <td className="py-2 px-3 text-slate-700">
                        {inv.items?.map((it) => `${it.description} × ${it.quantity}`).join(', ') || inv.notes || 'Clinical charge'}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{cur()}{Number(inv.total_amount).toFixed(2)}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{cur()}{Number(inv.paid_amount).toFixed(2)}</td>
                      <td className="py-2 px-3 capitalize">{inv.status.replace('_', ' ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Advance Deposits */}
            {ipdStatement.deposits.length > 0 && (
              <div>
                <h4 className="font-semibold text-slate-900 mb-2">Advance Patient Deposits</h4>
                <table className="w-full text-left border-collapse border border-slate-200">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <th className="py-2 px-3">Deposit No</th>
                      <th className="py-2 px-3">Method</th>
                      <th className="py-2 px-3 text-right">Deposited</th>
                      <th className="py-2 px-3 text-right">Remaining Credit</th>
                      <th className="py-2 px-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {ipdStatement.deposits.map((d) => (
                      <tr key={d.id}>
                        <td className="py-2 px-3 font-mono font-medium">{d.deposit_number}</td>
                        <td className="py-2 px-3 uppercase">{d.payment_method.replace('_', ' ')}</td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums">{cur()}{Number(d.amount).toFixed(2)}</td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums">{cur()}{Number(d.remaining_amount).toFixed(2)}</td>
                        <td className="py-2 px-3 capitalize">{d.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Totals Strip */}
            {(() => {
              const nonVoid = ipdStatement.invoices.filter((i) => i.status !== 'voided');
              const totalBilled = nonVoid.reduce((s, i) => s + Number(i.total_amount), 0);
              const totalPaid = nonVoid.reduce((s, i) => s + Number(i.paid_amount), 0);
              const outstanding = Math.max(0, totalBilled - totalPaid);
              const depositAvail = ipdStatement.deposits
                .filter((d) => d.status === 'active')
                .reduce((s, d) => s + Number(d.remaining_amount), 0);
              return (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3.5 bg-slate-50 border border-slate-200 rounded font-mono tabular-nums">
                  <div>
                    <div className="text-slate-500">Total Billed</div>
                    <div className="text-sm font-bold text-slate-900">{cur()}{totalBilled.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-slate-500">Total Paid / Applied</div>
                    <div className="text-sm font-bold text-emerald-700">{cur()}{totalPaid.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-slate-500">Deposit Credit Held</div>
                    <div className="text-sm font-bold text-teal-800">{cur()}{depositAvail.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-slate-500">Unpaid Balance</div>
                    <div className={`text-sm font-bold ${outstanding > 0 ? 'text-red-700' : 'text-emerald-700'}`}>
                      {cur()}{outstanding.toFixed(2)}
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>
        )}

        <div className="pt-3 border-t border-slate-200 text-[11px] text-slate-500 flex items-center justify-between">
          <span className="inline-flex items-center gap-1">
            <Lock className="w-3 h-3" />
            <span>Clinic360 Audited Electronic Medical &amp; Financial Record</span>
          </span>
          <span className="font-mono">Printed {new Date().toISOString().slice(0, 16).replace('T', ' ')}</span>
        </div>
      </div>
    </div>,
    document.body
  );
};
