import React, { useCallback, useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { apiFetch } from '../../lib/api';

interface DepositRule {
  id: number;
  name: string;
  rule_type: 'percent' | 'fixed';
  value: number;
  description: string | null;
  active: number;
}

interface DepositRulesPanelProps {
  canManage: boolean;
  currency: string;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

const emptyForm = { name: '', rule_type: 'percent' as 'percent' | 'fixed', value: '', description: '', active: true };

export const DepositRulesPanel: React.FC<DepositRulesPanelProps> = ({ canManage, currency, onNotify }) => {
  const [rules, setRules] = useState<DepositRule[]>([]);
  const [editingId, setEditingId] = useState<number | 'new' | null>(null);
  const [form, setForm] = useState(emptyForm);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<{ rules: DepositRule[] }>('/api/ipd/deposit-rules?all=1');
      setRules(res.rules);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }, [onNotify]);

  useEffect(() => {
    load();
  }, [load]);

  function startEdit(rule?: DepositRule) {
    if (rule) {
      setEditingId(rule.id);
      setForm({ name: rule.name, rule_type: rule.rule_type, value: String(rule.value), description: rule.description || '', active: rule.active === 1 });
    } else {
      setEditingId('new');
      setForm(emptyForm);
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const body = JSON.stringify({ ...form, value: Number(form.value) });
    try {
      if (editingId === 'new') {
        await apiFetch('/api/admin/deposit-rules', { method: 'POST', body });
      } else {
        await apiFetch(`/api/admin/deposit-rules/${editingId}`, { method: 'PUT', body });
      }
      onNotify('Deposit rule saved', 'success');
      setEditingId(null);
      load();
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  }

  const describe = (r: DepositRule) => (r.rule_type === 'percent' ? `${Number(r.value)}% of the estimate` : `${Number(r.value).toFixed(2)} ${currency} fixed`);

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-display text-sm font-semibold text-slate-900">Inpatient advance payment rules</h3>
          <p className="text-slate-500 mt-0.5 max-w-2xl">
            Set how much a patient pays in advance for each procedure or admission type, as a percentage of the cost estimate or a fixed amount.
            Ward and cashier staff pick the rule on the admission and can still edit the amount it suggests.
          </p>
        </div>
        {canManage && editingId === null && (
          <button onClick={() => startEdit()} className="inline-flex items-center gap-1.5 px-3.5 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md">
            <Plus className="w-3.5 h-3.5" /> Add rule
          </button>
        )}
      </div>

      {editingId !== null && (
        <form onSubmit={save} className="border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-end gap-2.5">
          <label className="flex flex-col gap-1 flex-1 min-w-[200px]">
            <span className="text-slate-600">Procedure or admission type</span>
            <input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Caesarean section" className="px-2.5 py-1.5 border border-slate-300 rounded-md" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-slate-600">Rule</span>
            <select value={form.rule_type} onChange={(e) => setForm({ ...form, rule_type: e.target.value as 'percent' | 'fixed' })} className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white">
              <option value="percent">Percentage of estimate</option>
              <option value="fixed">Fixed amount ({currency})</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-slate-600">{form.rule_type === 'percent' ? 'Percent' : `Amount (${currency})`}</span>
            <input
              required
              type="number"
              min={0.01}
              max={form.rule_type === 'percent' ? 100 : undefined}
              step="0.01"
              value={form.value}
              onChange={(e) => setForm({ ...form, value: e.target.value })}
              className="w-28 px-2.5 py-1.5 border border-slate-300 rounded-md text-right"
            />
          </label>
          <label className="flex flex-col gap-1 flex-1 min-w-[180px]">
            <span className="text-slate-600">Note</span>
            <input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Optional" className="px-2.5 py-1.5 border border-slate-300 rounded-md" />
          </label>
          <label className="flex items-center gap-1.5 pb-2">
            <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} />
            <span>Active</span>
          </label>
          <button type="button" onClick={() => setEditingId(null)} className="px-3.5 py-1.5 border border-slate-300 rounded-md">
            Cancel
          </button>
          <button type="submit" className="px-3.5 py-1.5 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md">
            Save
          </button>
        </form>
      )}

      <div className="border border-slate-200 rounded-lg overflow-x-auto">
        <table className="w-full">
          <thead className="bg-slate-50 text-slate-500 uppercase tracking-wide text-[10px]">
            <tr>
              <th className="text-left py-2 px-3">Procedure / admission type</th>
              <th className="text-left py-2 px-3">Advance payment</th>
              <th className="text-left py-2 px-3">Note</th>
              <th className="text-left py-2 px-3">Status</th>
              <th className="py-2 px-3" />
            </tr>
          </thead>
          <tbody>
            {rules.length === 0 && (
              <tr>
                <td colSpan={5} className="py-5 text-center text-slate-500">
                  No rules yet. Until you add one, staff type the deposit amount for each admission.
                </td>
              </tr>
            )}
            {rules.map((r) => (
              <tr key={r.id} className="border-t border-slate-100">
                <td className="py-2 px-3 font-medium text-slate-900">{r.name}</td>
                <td className="py-2 px-3 tabular-nums">{describe(r)}</td>
                <td className="py-2 px-3 text-slate-600">{r.description || '—'}</td>
                <td className="py-2 px-3">{r.active ? <span className="text-emerald-700">active</span> : <span className="text-slate-400">inactive</span>}</td>
                <td className="py-2 px-3 text-right">
                  {canManage && (
                    <button onClick={() => startEdit(r)} className="px-2.5 py-1 border border-slate-200 rounded hover:bg-slate-50">
                      Edit
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
