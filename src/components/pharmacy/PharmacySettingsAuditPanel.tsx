import React, { useCallback, useEffect, useState } from 'react';
import { Save, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../../lib/api';
import type { AuditLog, PharmacySettingsConfig, UserContext } from '../../types';

interface PharmacySettingsAuditPanelProps {
  user: UserContext;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

const DEFAULT_SETTINGS: PharmacySettingsConfig = {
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

export const PharmacySettingsAuditPanel: React.FC<PharmacySettingsAuditPanelProps> = ({ user, onNotify }) => {
  const [settings, setSettings] = useState<PharmacySettingsConfig>(DEFAULT_SETTINGS);
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const canManageSettings =
    user.permissions.includes('pharmacy.settings.manage') || user.permissions.includes('admin.role.manage');

  const loadData = useCallback(async () => {
    try {
      const [cfgRes, logRes] = await Promise.all([
        apiFetch<{ settings: PharmacySettingsConfig }>('/api/pharmacy/settings'),
        apiFetch<{ logs: AuditLog[] }>('/api/pharmacy/audit-logs'),
      ]);
      if (cfgRes?.settings) setSettings(cfgRes.settings);
      setLogs(logRes.logs || []);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!canManageSettings) return;
    setSaving(true);
    try {
      const res = await apiFetch<{ settings: PharmacySettingsConfig }>('/api/pharmacy/settings', {
        method: 'PUT',
        body: JSON.stringify(settings),
      });
      setSettings(res.settings);
      onNotify('Pharmacy configuration updated and recorded to audit trail.', 'success');
      loadData();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-sm text-slate-500">
        Loading pharmacy settings &amp; audit log...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Pharmacy Policy & Print Configuration */}
      <form onSubmit={handleSaveSettings} className="bg-white border border-slate-200 rounded-lg overflow-hidden text-xs">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-display text-sm font-semibold text-slate-900">Pharmacy Operational &amp; Regulatory Settings</h3>
            <p className="text-slate-500 mt-0.5">
              Controls tax rates, discount ceilings, OTC/Rx-only enforcement, return restocking rules, and default A4/A5 print formats.
            </p>
          </div>
          {canManageSettings && (
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md disabled:opacity-40"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? 'Saving...' : 'Save Settings'}</span>
            </button>
          )}
        </div>

        <div className="p-5 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Tax Rate (%)</label>
              <input
                type="number"
                step="0.1"
                min={0}
                max={50}
                disabled={!canManageSettings}
                value={settings.taxRatePercent}
                onChange={(e) => setSettings({ ...settings, taxRatePercent: Number(e.target.value) })}
                className="w-full px-3 py-1.5 border border-slate-300 rounded font-mono disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Max Discount Ceiling (%)</label>
              <input
                type="number"
                step="0.5"
                min={0}
                max={100}
                disabled={!canManageSettings}
                value={settings.maxDiscountPercent}
                onChange={(e) => setSettings({ ...settings, maxDiscountPercent: Number(e.target.value) })}
                className="w-full px-3 py-1.5 border border-slate-300 rounded font-mono disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Expiry Alert Threshold (Days)</label>
              <input
                type="number"
                min={7}
                max={365}
                disabled={!canManageSettings}
                value={settings.expiryAlertDays}
                onChange={(e) => setSettings({ ...settings, expiryAlertDays: Number(e.target.value) })}
                className="w-full px-3 py-1.5 border border-slate-300 rounded font-mono disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Rx Validity Period (Days)</label>
              <input
                type="number"
                min={1}
                max={365}
                disabled={!canManageSettings}
                value={settings.prescriptionValidityDays}
                onChange={(e) => setSettings({ ...settings, prescriptionValidityDays: Number(e.target.value) })}
                className="w-full px-3 py-1.5 border border-slate-300 rounded font-mono disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Default Print Paper Size</label>
              <select
                disabled={!canManageSettings}
                value={settings.defaultPaperSize}
                onChange={(e) => setSettings({ ...settings, defaultPaperSize: e.target.value as 'A4' | 'A5' })}
                className="w-full px-3 py-1.5 border border-slate-300 rounded bg-white disabled:bg-slate-50"
              >
                <option value="A4">A4 Portrait (Standard Prescription &amp; Receipt)</option>
                <option value="A5">A5 Portrait (Compact Counter Slip)</option>
              </select>
            </div>
            <div className="sm:col-span-3">
              <label className="block font-medium text-slate-700 mb-1">Pharmacy Header Tagline (Printed Documents)</label>
              <input
                disabled={!canManageSettings}
                value={settings.clinicTagline}
                onChange={(e) => setSettings({ ...settings, clinicTagline: e.target.value })}
                className="w-full px-3 py-1.5 border border-slate-300 rounded disabled:bg-slate-50"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 pt-3 border-t border-slate-200">
            {[
              {
                key: 'allowWalkInOtcSales',
                label: 'Allow Walk-In OTC Counter Sales',
              },
              {
                key: 'requirePrescriptionForRxOnly',
                label: 'Block Walk-In Sales of Rx-Only / Controlled Drugs',
              },
              {
                key: 'allowPartialDispensing',
                label: 'Enable Multi-Round & Partial Quantity Dispensing',
              },
              {
                key: 'allowReturnRestockOnlyIfGood',
                label: 'Restock Returned Medicines Only When Condition = Good',
              },
              {
                key: 'autoSendWalkInToCashier',
                label: 'Auto-Route Walk-In Bills to Cashier Queue',
              },
              {
                key: 'allowManualPriceOverride',
                label: 'Allow Manual Price Override on Counter',
              },
            ].map((flag) => (
              <label
                key={flag.key}
                className="flex items-start gap-2 p-2.5 border border-slate-200 rounded bg-slate-50/50 cursor-pointer"
              >
                <input
                  type="checkbox"
                  disabled={!canManageSettings}
                  checked={Boolean(settings[flag.key as keyof PharmacySettingsConfig])}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      [flag.key]: e.target.checked,
                    })
                  }
                  className="mt-0.5"
                />
                <span className="text-slate-800 font-medium">{flag.label}</span>
              </label>
            ))}
          </div>
        </div>
      </form>

      {/* Scoped Pharmacy Audit Logs */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between text-xs">
          <div className="flex items-center gap-2 font-semibold text-slate-900">
            <ShieldCheck className="w-4 h-4 text-teal-700" />
            <span>Immutable Pharmacy &amp; Dispensing Audit Trail</span>
          </div>
          <span className="font-mono text-slate-500">Latest {logs.length} event(s)</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                <th className="py-2.5 px-4">Timestamp</th>
                <th className="py-2.5 px-4">User / Role</th>
                <th className="py-2.5 px-4">Action</th>
                <th className="py-2.5 px-4">Entity</th>
                <th className="py-2.5 px-4">Details / Reason</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {logs.map((log) => (
                <tr key={log.id} className="hover:bg-slate-50/70">
                  <td className="py-2.5 px-4 font-mono text-slate-500 whitespace-nowrap">{log.occurred_at.slice(0, 19)}</td>
                  <td className="py-2.5 px-4">
                    <span className="font-medium text-slate-900">{log.user_name}</span>
                    <span className="font-mono text-slate-400 ml-1.5">({log.role_at_time})</span>
                  </td>
                  <td className="py-2.5 px-4 font-mono font-semibold text-teal-800">{log.action}</td>
                  <td className="py-2.5 px-4 font-mono text-slate-600">
                    {log.entity_type} #{log.entity_id || '—'}
                  </td>
                  <td className="py-2.5 px-4 text-slate-600 max-w-md truncate">
                    {log.reason || log.after_json || '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
