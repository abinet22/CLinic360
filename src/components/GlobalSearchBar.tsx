import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Calendar, CreditCard, Search, User, X } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { UserContext } from '../types';

import { cur } from '../lib/currency';
export interface SearchPatientResult {
  id: number;
  mrn: string;
  full_name: string;
  phone: string;
  sex: string;
  patient_type: string;
  status: string;
}

export interface SearchAppointmentResult {
  id: number;
  patient_id: number;
  mrn: string;
  patient_name: string;
  phone: string;
  doctor_name: string;
  appointment_date: string;
  start_time: string;
  end_time: string;
  visit_type: string;
  status: string;
}

export interface SearchInvoiceResult {
  id: number;
  invoice_number: string;
  patient_id: number | null;
  mrn: string;
  patient_name: string;
  phone: string | null;
  total_amount: number;
  paid_amount: number;
  balance_due: number;
  status: string;
  payer_type: string;
  created_at: string;
}

interface GlobalSearchResponse {
  query: string;
  permissions: {
    patients: boolean;
    appointments: boolean;
    invoices: boolean;
  };
  isDoctorScoped?: boolean;
  patients: SearchPatientResult[];
  appointments: SearchAppointmentResult[];
  invoices: SearchInvoiceResult[];
}

export type GlobalSearchSelection =
  | { kind: 'patient'; item: SearchPatientResult }
  | { kind: 'appointment'; item: SearchAppointmentResult }
  | { kind: 'invoice'; item: SearchInvoiceResult };

interface GlobalSearchBarProps {
  user: UserContext;
  onSelectResult: (selection: GlobalSearchSelection) => void;
}

export const GlobalSearchBar: React.FC<GlobalSearchBarProps> = ({ user, onSelectResult }) => {
  const canReadPatients = user.permissions.includes('patient.read');
  const canReadAppointments = user.permissions.includes('appointment.read');
  const canReadInvoices = user.permissions.includes('billing.invoice.read');
  const hasAnySearchPerm = canReadPatients || canReadAppointments || canReadInvoices;

  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<GlobalSearchResponse | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);

  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const placeholder = useMemo(() => {
    const scopes: string[] = [];
    if (canReadPatients) scopes.push('patients');
    if (canReadAppointments) scopes.push('appointments');
    if (canReadInvoices) scopes.push('invoices');
    if (scopes.length === 0) return 'Search unavailable';
    return `Search ${scopes.join(', ')} by ID, name, phone...`;
  }, [canReadPatients, canReadAppointments, canReadInvoices]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      setResults(null);
      setError(null);
      setLoading(false);
      return;
    }
    const stripped = trimmed.startsWith('#') ? trimmed.slice(1).trim() : trimmed;
    const isNumericId = /^\d{1,10}$/.test(stripped);
    if (stripped.length < 2 && !isNumericId) {
      setDebouncedQuery('');
      setResults(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [query]);

  const runSearch = useCallback(
    async (q: string, signal?: AbortSignal) => {
      if (!hasAnySearchPerm || !q) return;
      setLoading(true);
      setError(null);
      try {
        const res = await apiFetch<GlobalSearchResponse>(
          `/api/search?q=${encodeURIComponent(q)}&limit=6`,
          { signal }
        );
        if (!signal?.aborted) {
          setResults(res);
          setActiveIndex(-1);
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError' || signal?.aborted) return;
        setError((err as Error).message || 'Search failed. Please retry.');
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [hasAnySearchPerm]
  );

  useEffect(() => {
    if (!debouncedQuery || !hasAnySearchPerm) return;
    const controller = new AbortController();
    void runSearch(debouncedQuery, controller.signal);
    return () => controller.abort();
  }, [debouncedQuery, hasAnySearchPerm, runSearch]);

  useEffect(() => {
    if (!hasAnySearchPerm) return;
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        setOpen(true);
      }
    };
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [hasAnySearchPerm]);

  const flatItems = useMemo<GlobalSearchSelection[]>(() => {
    if (!results) return [];
    const items: GlobalSearchSelection[] = [];
    for (const p of results.patients || []) items.push({ kind: 'patient', item: p });
    for (const a of results.appointments || []) items.push({ kind: 'appointment', item: a });
    for (const i of results.invoices || []) items.push({ kind: 'invoice', item: i });
    return items;
  }, [results]);

  if (!hasAnySearchPerm) return null;

  const trimmedQuery = query.trim();
  const strippedQuery = trimmedQuery.startsWith('#') ? trimmedQuery.slice(1).trim() : trimmedQuery;
  const queryTooShort =
    trimmedQuery.length > 0 && strippedQuery.length < 2 && !/^\d{1,10}$/.test(strippedQuery);
  const showDropdown = open && trimmedQuery.length > 0;

  function chooseItem(selection: GlobalSearchSelection) {
    setOpen(false);
    setActiveIndex(-1);
    onSelectResult(selection);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Escape') {
      setOpen(false);
      setActiveIndex(-1);
      inputRef.current?.blur();
      return;
    }
    if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      setOpen(true);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (flatItems.length > 0) {
        setActiveIndex((prev) => (prev + 1) % flatItems.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (flatItems.length > 0) {
        setActiveIndex((prev) => (prev <= 0 ? flatItems.length - 1 : prev - 1));
      }
    } else if (e.key === 'Enter' && open) {
      if (activeIndex >= 0 && flatItems[activeIndex]) {
        e.preventDefault();
        chooseItem(flatItems[activeIndex]);
      } else if (flatItems.length > 0) {
        e.preventDefault();
        chooseItem(flatItems[0]);
      }
    }
  }

  const patientOffset = 0;
  const appointmentOffset = results?.patients.length || 0;
  const invoiceOffset = appointmentOffset + (results?.appointments.length || 0);

  return (
    <div ref={containerRef} className="relative flex-1 max-w-md min-w-[180px]">
      <div className="relative flex items-center">
        <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 pointer-events-none" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-label="Global clinic search"
          role="combobox"
          aria-expanded={showDropdown}
          aria-controls="clinic-global-search-listbox"
          aria-autocomplete="list"
          className="w-full h-9 pl-8 pr-16 text-xs text-slate-900 placeholder:text-slate-400 bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:bg-white focus:border-teal-600 focus:ring-1 focus:ring-teal-600 transition-colors"
        />
        <div className="absolute right-2 flex items-center gap-1">
          {query ? (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setDebouncedQuery('');
                setResults(null);
                setError(null);
                setActiveIndex(-1);
                inputRef.current?.focus();
              }}
              aria-label="Clear search"
              className="p-0.5 text-slate-400 hover:text-slate-700 rounded"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          ) : (
            <kbd className="hidden sm:inline-block font-mono text-[10px] text-slate-400 bg-white border border-slate-200 rounded px-1.5 py-0.5 whitespace-nowrap">
              Ctrl K
            </kbd>
          )}
        </div>
      </div>

      {showDropdown && (
        <div
          id="clinic-global-search-listbox"
          role="listbox"
          className="absolute left-0 right-0 sm:w-[460px] top-11 z-50 bg-white border border-slate-200 rounded-lg shadow-lg overflow-hidden"
        >
          {queryTooShort ? (
            <div className="px-4 py-3 text-xs text-slate-500">
              Type at least 2 characters to search by name, MRN, invoice #, or phone, or enter a numeric ID.
            </div>
          ) : loading ? (
            <div className="p-3 space-y-2" aria-busy="true">
              <div className="h-3 w-24 bg-slate-100 rounded animate-pulse" />
              <div className="h-10 bg-slate-100 rounded animate-pulse" />
              <div className="h-10 bg-slate-100 rounded animate-pulse" />
              <div className="h-10 bg-slate-100 rounded animate-pulse" />
            </div>
          ) : error ? (
            <div className="px-4 py-3 flex items-center justify-between gap-3 text-xs text-red-700 bg-red-50/70">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => void runSearch(debouncedQuery || trimmedQuery)}
                className="px-2 py-1 font-medium text-red-800 border border-red-200 bg-white hover:bg-red-50 rounded whitespace-nowrap"
              >
                Retry
              </button>
            </div>
          ) : flatItems.length === 0 ? (
            <div className="px-4 py-5 text-center">
              <div className="text-xs font-medium text-slate-800">
                No matching records for &ldquo;{trimmedQuery}&rdquo;
              </div>
              <div className="text-[11px] text-slate-500 mt-1">
                Try a patient ID, MRN (e.g. C360-), invoice #, full name, or phone number.
              </div>
            </div>
          ) : (
            <div className="max-h-[420px] overflow-y-auto divide-y divide-slate-100">
              {results && results.patients.length > 0 && (
                <div>
                  <div className="px-3.5 py-1.5 bg-slate-50 border-b border-slate-100 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    <span className="inline-flex items-center gap-1.5">
                      <User className="w-3 h-3 text-teal-700" />
                      Patients
                    </span>
                    <span className="font-mono tabular-nums">{results.patients.length}</span>
                  </div>
                  <div className="divide-y divide-slate-100">
                    {results.patients.map((p, idx) => {
                      const flatIdx = patientOffset + idx;
                      const active = flatIdx === activeIndex;
                      return (
                        <button
                          key={`pat-${p.id}`}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onMouseEnter={() => setActiveIndex(flatIdx)}
                          onClick={() => chooseItem({ kind: 'patient', item: p })}
                          className={`w-full text-left px-3.5 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                            active ? 'bg-teal-50/80' : 'hover:bg-slate-50'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-slate-900 truncate">
                              {p.full_name}
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono tabular-nums truncate mt-0.5">
                              #{p.id} · {p.mrn} · {p.phone}
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div className="text-[11px] font-medium text-slate-700 capitalize">
                              {p.patient_type}
                            </div>
                            <div className="text-[11px] text-slate-400">{p.sex}</div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {results && results.appointments.length > 0 && (
                <div>
                  <div className="px-3.5 py-1.5 bg-slate-50 border-b border-slate-100 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    <span className="inline-flex items-center gap-1.5">
                      <Calendar className="w-3 h-3 text-teal-700" />
                      Appointments
                    </span>
                    <span className="font-mono tabular-nums">{results.appointments.length}</span>
                  </div>
                  <div className="divide-y divide-slate-100">
                    {results.appointments.map((a, idx) => {
                      const flatIdx = appointmentOffset + idx;
                      const active = flatIdx === activeIndex;
                      const statusColor =
                        a.status === 'checked_in'
                          ? 'text-emerald-700'
                          : a.status === 'cancelled' || a.status === 'no_show'
                            ? 'text-red-700'
                            : 'text-slate-700';
                      return (
                        <button
                          key={`appt-${a.id}`}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onMouseEnter={() => setActiveIndex(flatIdx)}
                          onClick={() => chooseItem({ kind: 'appointment', item: a })}
                          className={`w-full text-left px-3.5 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                            active ? 'bg-teal-50/80' : 'hover:bg-slate-50'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-slate-900 truncate">
                              {a.patient_name}{' '}
                              <span className="font-normal text-slate-500">· {a.doctor_name}</span>
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono tabular-nums truncate mt-0.5">
                              #{a.id} · {a.appointment_date} {a.start_time} · {a.mrn} · {a.phone}
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div className={`text-[11px] font-semibold capitalize ${statusColor}`}>
                              {a.status.replace('_', ' ')}
                            </div>
                            <div className="text-[11px] text-slate-400 capitalize">{a.visit_type}</div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {results && results.invoices.length > 0 && (
                <div>
                  <div className="px-3.5 py-1.5 bg-slate-50 border-b border-slate-100 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    <span className="inline-flex items-center gap-1.5">
                      <CreditCard className="w-3 h-3 text-teal-700" />
                      Invoices
                    </span>
                    <span className="font-mono tabular-nums">{results.invoices.length}</span>
                  </div>
                  <div className="divide-y divide-slate-100">
                    {results.invoices.map((inv, idx) => {
                      const flatIdx = invoiceOffset + idx;
                      const active = flatIdx === activeIndex;
                      const statusColor =
                        inv.status === 'paid'
                          ? 'text-emerald-700'
                          : inv.status === 'refunded' || inv.status === 'voided'
                            ? 'text-red-700'
                            : 'text-amber-700';
                      return (
                        <button
                          key={`inv-${inv.id}`}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onMouseEnter={() => setActiveIndex(flatIdx)}
                          onClick={() => chooseItem({ kind: 'invoice', item: inv })}
                          className={`w-full text-left px-3.5 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                            active ? 'bg-teal-50/80' : 'hover:bg-slate-50'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-slate-900 truncate">
                              <span className="font-mono tabular-nums">{inv.invoice_number}</span>{' '}
                              <span className="font-medium text-slate-700">· {inv.patient_name}</span>
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono tabular-nums truncate mt-0.5">
                              #{inv.id} · {inv.mrn}
                              {inv.phone ? ` · ${inv.phone}` : ''}
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div className="text-xs font-mono font-semibold text-slate-900 tabular-nums">
                              {cur()}{inv.total_amount.toFixed(2)}
                            </div>
                            <div className={`text-[11px] font-medium capitalize ${statusColor}`}>
                              {inv.status.replace('_', ' ')}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
