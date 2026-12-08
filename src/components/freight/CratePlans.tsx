// @permission-scope crating.plans
/* Shown only inside <Can permission="crating.plans">; the tables' row security checks it again. */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../Can'
import { buttonClass, inputClass, Section } from '../form'
import NewCratePlanDialog from './NewCratePlanDialog'
import { compareText, customerText, planTitle, type PlanRow, type PlanTemplate } from '../../lib/cratePlans'
import { showDate } from '../../lib/dates'
import { fetchAll } from '../../lib/fetchAll'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { showNumber } from '../../lib/units'
import { ACTION, MESSAGE } from '../../lib/wording'
import SearchSelect from '../SearchSelect'
import { useLiveReload } from '../../lib/live'

type TemplateRow = Pick<PlanTemplate, 'id' | 'machine_type_id' | 'name' | 'planned_sheets' | 'planned_hours' | 'updated_at' | 'archived'> & {
  cut_list: unknown[]
  machine_types: { name: string } | null
}

/** Freight → Crate Plans: every plan with planned vs. actual once crated, and the templates per machine type. */
export default function CratePlans() {
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const [plans, setPlans] = useState<PlanRow[] | null>(null)
  const [templates, setTemplates] = useState<TemplateRow[] | null>(null)
  const [creating, setCreating] = useState(false)
  const q = params.get('pq') ?? ''
  const type = params.get('ptype') ?? ''
  const state = params.get('pstate') ?? ''
  const showArchived = params.get('parch') === '1'
  const set = (k: string, v: string) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p)
        if (v) n.set(k, v)
        else n.delete(k)
        return n
      },
      { replace: true },
    )

  const load = useCallback(async () => {
    if (!supabase) return
    const [p, t] = await Promise.all([
      fetchAll<PlanRow>(() => supabase!.from('crate_plan_list').select('*').order('created_at', { ascending: false }).order('id')),
      supabase.from('crate_plan_templates').select('id, machine_type_id, name, planned_sheets, planned_hours, updated_at, archived, cut_list, machine_types(name)').order('name'),
    ])
    if (p.error) toast.error(friendlyError(p.error))
    setPlans(p.data)
    setTemplates((t.data as unknown as TemplateRow[] | null) ?? [])
  }, [])
  useLiveReload(['crate_plan_list', 'crate_plan_templates'], load)
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  const types = useMemo(() => {
    const m = new Map<string, string>()
    for (const p of plans ?? []) if (p.machine_type_id && p.machine_type) m.set(p.machine_type_id, p.machine_type)
    for (const t of templates ?? []) if (t.machine_types) m.set(t.machine_type_id, t.machine_types.name)
    return [...m].sort((a, b) => a[1].localeCompare(b[1]))
  }, [plans, templates])

  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean)
    return (plans ?? []).filter(
      (p) =>
        (showArchived || !p.archived) &&
        (!type || p.machine_type_id === type) &&
        (!state || (state === 'done' ? p.done : !p.done)) &&
        words.every((w) => [p.order_code, p.title, p.customer_name, p.customer_company, p.machine_type, ...p.serials, p.notes].join(' ').toLowerCase().includes(w)),
    )
  }, [plans, q, type, state, showArchived])

  // Totals of the crated plans shown: how close the plans were.
  const totals = useMemo(() => {
    const done = shown.filter((p) => p.done)
    const withSheets = done.filter((p) => p.planned_sheets != null && p.actual_sheets != null)
    const withHours = done.filter((p) => p.planned_hours != null && p.actual_hours != null)
    return {
      count: done.length,
      plannedSheets: withSheets.reduce((a, p) => a + Number(p.planned_sheets), 0),
      actualSheets: withSheets.reduce((a, p) => a + Number(p.actual_sheets), 0),
      plannedHours: withHours.reduce((a, p) => a + Number(p.planned_hours), 0),
      actualHours: withHours.reduce((a, p) => a + Number(p.actual_hours), 0),
    }
  }, [shown])

  const shownTemplates = (templates ?? []).filter((t) => (showArchived || !t.archived) && (!type || t.machine_type_id === type))

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3 text-sm">
        <label className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
          <span className="text-xs text-slate-600">Search</span>
          <input type="search" className={inputClass} placeholder="Order, name, customer, machine, serial number, notes" value={q} onChange={(e) => set('pq', e.target.value)} />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-xs text-slate-600">Machine type</span>
          <SearchSelect className={inputClass} value={type} onChange={(e) => set('ptype', e.target.value)}>
            <option value="">All machine types</option>
            {types.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </SearchSelect>
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-xs text-slate-600">Crate</span>
          <SearchSelect className={inputClass} value={state} onChange={(e) => set('pstate', e.target.value)}>
            <option value="">All plans</option>
            <option value="open">Not crated yet</option>
            <option value="done">Crated (planned vs. actual)</option>
          </SearchSelect>
        </label>
        <label className="flex items-center gap-2 pb-2">
          <input type="checkbox" checked={showArchived} onChange={(e) => set('parch', e.target.checked ? '1' : '')} />
          {ACTION.showArchived}
        </label>
        <Can permission="crating.plans" level="edit">
          <button type="button" className={buttonClass} onClick={() => setCreating(true)}>
            Create Plan
          </button>
        </Can>
      </div>

      {totals.count > 0 && (
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr))]">
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="text-xs text-slate-600">Crated with a plan</div>
            <div className="text-xl font-semibold">{totals.count}</div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="text-xs text-slate-600">Plywood sheets: planned / actual</div>
            <div className="text-xl font-semibold">
              {showNumber(totals.plannedSheets)} / {showNumber(totals.actualSheets)}
            </div>
            <div className={`text-xs ${compareText(totals.plannedSheets, totals.actualSheets, 'sheet').tone}`}>{compareText(totals.plannedSheets, totals.actualSheets, 'sheet').text}</div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="text-xs text-slate-600">Hours: planned / actual</div>
            <div className="text-xl font-semibold">
              {showNumber(totals.plannedHours)} / {showNumber(totals.actualHours)}
            </div>
            <div className={`text-xs ${compareText(totals.plannedHours, totals.actualHours, 'h').tone}`}>{compareText(totals.plannedHours, totals.actualHours, 'h').text}</div>
          </div>
        </div>
      )}

      {plans === null ? (
        <p className="text-sm text-slate-500">{MESSAGE.loading}</p>
      ) : shown.length === 0 ? (
        <p className="rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-500">{plans.length === 0 ? 'No crate plans yet.' : 'No crate plans match these filters.'}</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full min-w-[52rem] text-sm">
            <thead className="bg-slate-50 text-left text-xs text-slate-600">
              <tr>
                <th className="px-3 py-2 font-medium">Plan</th>
                <th className="px-3 py-2 font-medium">Customer</th>
                <th className="px-3 py-2 font-medium">Machine type</th>
                <th className="px-3 py-2 text-right font-medium">Pieces</th>
                <th className="px-3 py-2 font-medium">Sheets: planned / actual</th>
                <th className="px-3 py-2 font-medium">Hours: planned / actual</th>
                <th className="px-3 py-2 font-medium">Crated</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {shown.map((p) => {
                const s = compareText(p.planned_sheets, p.actual_sheets, 'sheet')
                const h = compareText(p.planned_hours, p.actual_hours, 'h')
                return (
                  <tr key={p.id} className={p.archived ? 'text-slate-400' : ''}>
                    <td className="px-3 py-2">
                      <Link to={`/freight/plans/${p.id}`} className="text-blue-700 underline">
                        {planTitle(p)}
                      </Link>
                      {p.archived && <span className="ml-2 text-xs">Archived</span>}
                    </td>
                    <td className="max-w-[12rem] truncate px-3 py-2">{customerText(p)}</td>
                    <td className="px-3 py-2">{p.machine_type ?? '—'}</td>
                    <td className="px-3 py-2 text-right">{p.piece_total}</td>
                    <td className="px-3 py-2">
                      {showNumber(p.planned_sheets)} / {p.done ? showNumber(p.actual_sheets) : '—'}
                      {p.done && <div className={`text-xs ${s.tone}`}>{s.text}</div>}
                    </td>
                    <td className="px-3 py-2">
                      {showNumber(p.planned_hours)} / {p.done ? showNumber(p.actual_hours) : '—'}
                      {p.done && <div className={`text-xs ${h.tone}`}>{h.text}</div>}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">{p.done ? showDate(p.crated_on) : <span className="text-slate-500">Not yet</span>}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <Section title="Templates per Machine Type">
        <p className="mb-3 text-sm text-slate-600">
          A new plan starts from the newest plan or template for its machine type. Save a good plan as a template from its page.
        </p>
        {templates === null ? (
          <p className="text-sm text-slate-500">{MESSAGE.loading}</p>
        ) : shownTemplates.length === 0 ? (
          <p className="text-sm text-slate-500">No templates yet.</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {shownTemplates.map((t) => (
              <li key={t.id} className={`flex flex-wrap items-baseline justify-between gap-2 py-2 text-sm ${t.archived ? 'text-slate-400' : ''}`}>
                <Link to={`/freight/plan-templates/${t.id}`} className="text-blue-700 underline">
                  {t.name}
                </Link>
                <span className="text-slate-600">
                  {t.machine_types?.name ?? '—'} · {t.planned_sheets != null ? `${showNumber(t.planned_sheets)} sheets` : 'sheets not set'} ·{' '}
                  {t.planned_hours != null ? `${showNumber(t.planned_hours)} h` : 'hours not set'} · {t.cut_list.length} piece{t.cut_list.length === 1 ? '' : 's'}
                  {t.archived ? ' · Archived' : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {creating && (
        <Can permission="crating.plans" level="edit">
          <NewCratePlanDialog onClose={() => setCreating(false)} onCreated={(id) => navigate(`/freight/plans/${id}`)} />
        </Can>
      )}
    </div>
  )
}
