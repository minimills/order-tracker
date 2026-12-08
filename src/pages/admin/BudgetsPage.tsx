// @permission-scope admin.budgets
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import AdminPageHeader from '../../components/admin/AdminPageHeader'
import { buttonClass, Field, inputClass, Modal, narrowInputClass, secondaryButtonClass } from '../../components/form'
import { confirmAction } from '../../lib/confirm'
import { showDate, todayISO } from '../../lib/dates'
import { formatMoney, friendlyError } from '../../lib/format'
import { parseMoney } from '../../lib/money'
import { supabase } from '../../lib/supabase'
import { ACTION, confirmText } from '../../lib/wording'
import SearchSelect from '../../components/SearchSelect'
import { useLiveReload } from '../../lib/live'

const card = 'space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm'
type Category = { key: string; label: string }
type Budget = { year: number; category: string; amount_cad: number; notes: string | null; updated_by_name: string | null }
type Subscription = {
  id: string
  name: string
  vendor: string | null
  amount: number
  currency: 'CAD' | 'USD'
  period: 'week' | 'month' | 'quarter' | 'year'
  start_date: string
  end_date: string | null
  notes: string | null
  archived: boolean
}
const PERIODS: { key: Subscription['period']; label: string; perYear: number }[] = [
  { key: 'week', label: 'Every week', perYear: 52 },
  { key: 'month', label: 'Every month', perYear: 12 },
  { key: 'quarter', label: 'Every 3 months', perYear: 4 },
  { key: 'year', label: 'Every year', perYear: 1 },
]
const NEW_SUB = { id: '', name: '', vendor: '', amount: '', currency: 'CAD', period: 'month', start_date: todayISO(), end_date: '', notes: '' }

/** Admin → Budgets: yearly budgets per kind of money (used by weekly summaries and Custom Reports) and the subscriptions the company pays. */
export default function BudgetsPage() {
  const thisYear = Number(todayISO().slice(0, 4))
  const [year, setYear] = useState(thisYear)
  const [categories, setCategories] = useState<Category[]>([])
  const [budgets, setBudgets] = useState<Budget[]>([])
  const [drafts, setDrafts] = useState<Record<string, { amount: string; notes: string }>>({})
  const [subs, setSubs] = useState<Subscription[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [editing, setEditing] = useState<typeof NEW_SUB | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    if (!supabase) return
    const [c, b, s] = await Promise.all([
      supabase.rpc('budget_categories'),
      supabase.from('budgets').select('*').eq('year', year),
      supabase.from('subscriptions').select('*').order('name'),
    ])
    const cats = (c.data as Category[] | null) ?? []
    const rows = (b.data as Budget[] | null) ?? []
    setCategories(cats)
    setBudgets(rows)
    setDrafts(Object.fromEntries(cats.map((x) => {
      const r = rows.find((y) => y.category === x.key)
      return [x.key, { amount: r ? String(r.amount_cad) : '', notes: r?.notes ?? '' }]
    })))
    setSubs((s.data as Subscription[] | null) ?? [])
  }, [year])
  // Typed amounts are never replaced: while any differ from the saved ones, changes by others wait (with a notice).
  const budgetsDirty = categories.some((x) => {
    const r = budgets.find((y) => y.category === x.key)
    const d = drafts[x.key]
    return !!d && (d.amount !== (r ? String(r.amount_cad) : '') || d.notes !== (r?.notes ?? ''))
  })
  useLiveReload(['budget_categories', 'budgets', 'subscriptions'], load, { dirty: budgetsDirty, what: 'Budgets' })
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  async function saveBudgets() {
    if (!supabase) return
    setBusy(true)
    for (const c of categories) {
      const d = drafts[c.key]
      const old = budgets.find((b) => b.category === c.key)
      const amount = d.amount.trim() === '' ? null : parseMoney(d.amount)
      if (d.amount.trim() !== '' && (amount === null || Number.isNaN(amount))) {
        setBusy(false)
        return toast.error(`Enter the ${c.label.toLowerCase()} budget as an amount, for example 120000.`)
      }
      if (amount === (old ? Number(old.amount_cad) : null) && (d.notes || '') === (old?.notes ?? '')) continue
      const { error } = await supabase.rpc('save_budget', { p_year: year, p_category: c.key, p_amount: amount, p_notes: d.notes || null })
      if (error) {
        setBusy(false)
        return toast.error(friendlyError(error))
      }
    }
    setBusy(false)
    toast.success(`Budgets for ${year} saved.`)
    load()
  }

  async function saveSub() {
    if (!supabase || !editing) return
    const amount = parseMoney(editing.amount)
    if (amount === null || Number.isNaN(amount)) return toast.error('Enter the amount, for example 49.99.')
    setBusy(true)
    const { error } = await supabase.rpc('save_subscription', { p: { ...editing, id: editing.id || null, amount } })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    setEditing(null)
    load()
  }
  async function archiveSub(s: Subscription, archived: boolean) {
    if (!supabase) return
    if (archived && !(await confirmAction(confirmText.archive(`“${s.name}”`), { confirmLabel: ACTION.archive }))) return
    const { error } = await supabase.rpc('archive_subscription', { p_id: s.id, p_archived: archived })
    if (error) return toast.error(friendlyError(error))
    load()
  }

  const total = categories.filter((c) => c.key !== 'revenue').reduce((sum, c) => sum + (parseMoney(drafts[c.key]?.amount ?? '') || 0), 0)
  const perYear = (s: Subscription) => Number(s.amount) * (PERIODS.find((p) => p.key === s.period)?.perYear ?? 12)
  const shown = subs.filter((s) => showArchived || !s.archived)

  return (
    <div className="space-y-4">
      <AdminPageHeader title="Budgets">
        Yearly budgets in Canadian dollars. Weekly summaries and Custom Reports compare what was received and spent with the share of each budget for the same days.
        Only people allowed “Money in summaries and reports” see them.
      </AdminPageHeader>

      <section className={`${card} max-w-3xl`} data-setting="budgets">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold">Budgets for {year}</h2>
          <div className="flex items-center gap-2">
            <button type="button" className={secondaryButtonClass} aria-label="Previous year" onClick={() => setYear(year - 1)}>
              ←
            </button>
            <SearchSelect aria-label="Year" className={`${narrowInputClass} w-28`} value={year} onChange={(e) => setYear(Number(e.target.value))}>
              {Array.from({ length: 8 }, (_, i) => thisYear - 4 + i).map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </SearchSelect>
            <button type="button" className={secondaryButtonClass} aria-label="Next year" onClick={() => setYear(year + 1)}>
              →
            </button>
          </div>
        </div>
        <div className="space-y-2">
          {categories.map((c) => (
            <div key={c.key} className="grid items-center gap-2 sm:grid-cols-[minmax(0,14rem)_9rem_minmax(0,1fr)]">
              <label htmlFor={`budget-${c.key}`} className="font-medium">
                {c.label}
              </label>
              <input
                id={`budget-${c.key}`}
                inputMode="decimal"
                placeholder="No budget"
                className={inputClass}
                value={drafts[c.key]?.amount ?? ''}
                onChange={(e) => setDrafts({ ...drafts, [c.key]: { ...drafts[c.key], amount: e.target.value } })}
              />
              <input
                aria-label={`${c.label}: notes`}
                placeholder="Notes (optional)"
                className={inputClass}
                maxLength={300}
                value={drafts[c.key]?.notes ?? ''}
                onChange={(e) => setDrafts({ ...drafts, [c.key]: { ...drafts[c.key], notes: e.target.value } })}
              />
            </div>
          ))}
        </div>
        <p className="text-slate-600">
          Spending budgets together: <strong>{formatMoney(total, 'CAD')}</strong> a year, about {formatMoney(total / 52, 'CAD')} a week. An empty box means no budget.
        </p>
        <button type="button" className={buttonClass} disabled={busy} onClick={saveBudgets}>
          {busy ? ACTION.saving : ACTION.save}
        </button>
      </section>

      <section className={card} data-setting="subscriptions">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">Subscriptions</h2>
            <p className="text-slate-600">Software and services paid regularly. Their cost is spread over the days they run, in Canadian dollars. Users, renewal dates, reminders and decisions are on the <Link to="/subscriptions" className="text-blue-700 underline">Subscriptions</Link> page.</p>
          </div>
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
              {ACTION.showArchived}
            </label>
            <button type="button" className={buttonClass} onClick={() => setEditing({ ...NEW_SUB })}>
              Add Subscription
            </button>
          </div>
        </div>
        {shown.length === 0 ? (
          <p className="text-slate-500">No subscriptions yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[44rem] text-left">
              <thead className="text-xs text-slate-500">
                <tr>
                  <th className="py-1 pr-3">Name</th>
                  <th className="py-1 pr-3">Amount</th>
                  <th className="py-1 pr-3">How often</th>
                  <th className="py-1 pr-3">A year</th>
                  <th className="py-1 pr-3">From – to</th>
                  <th />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {shown.map((s) => (
                  <tr key={s.id} className={s.archived ? 'text-slate-400' : ''}>
                    <td className="py-1.5 pr-3">
                      <span className="font-medium">{s.name}</span>
                      {s.vendor && <span className="block text-xs text-slate-500">{s.vendor}</span>}
                    </td>
                    <td className="py-1.5 pr-3">{formatMoney(Number(s.amount), s.currency)}</td>
                    <td className="py-1.5 pr-3">{PERIODS.find((p) => p.key === s.period)?.label}</td>
                    <td className="py-1.5 pr-3">{formatMoney(perYear(s), s.currency)}</td>
                    <td className="py-1.5 pr-3">
                      {showDate(s.start_date)} – {s.end_date ? showDate(s.end_date) : 'ongoing'}
                    </td>
                    <td className="py-1.5 text-right whitespace-nowrap">
                      {!s.archived && (
                        <button
                          type="button"
                          className="mr-3 text-xs underline"
                          onClick={() =>
                            setEditing({ id: s.id, name: s.name, vendor: s.vendor ?? '', amount: String(s.amount), currency: s.currency, period: s.period,
                              start_date: s.start_date, end_date: s.end_date ?? '', notes: s.notes ?? '' })
                          }
                        >
                          {ACTION.edit}
                        </button>
                      )}
                      <button type="button" className="text-xs underline" onClick={() => archiveSub(s, !s.archived)}>
                        {s.archived ? ACTION.restore : ACTION.archive}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {editing && (
        <Modal
          title={editing.id ? 'Edit Subscription' : 'Add Subscription'}
          onClose={() => setEditing(null)}
          busy={busy}
          footer={
            <>
              <button type="button" className={secondaryButtonClass} onClick={() => setEditing(null)}>
                {ACTION.cancel}
              </button>
              <button type="button" className={buttonClass} disabled={busy || !editing.name.trim()} onClick={saveSub}>
                {busy ? ACTION.saving : ACTION.save}
              </button>
            </>
          }
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" htmlFor="sub-name" className="sm:col-span-2">
              <input id="sub-name" className={inputClass} maxLength={120} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
            </Field>
            <Field label="Company (optional)" htmlFor="sub-vendor" className="sm:col-span-2">
              <input id="sub-vendor" className={inputClass} maxLength={120} value={editing.vendor} onChange={(e) => setEditing({ ...editing, vendor: e.target.value })} />
            </Field>
            <Field label="Amount" htmlFor="sub-amount">
              <input id="sub-amount" inputMode="decimal" className={inputClass} value={editing.amount} onChange={(e) => setEditing({ ...editing, amount: e.target.value })} />
            </Field>
            <Field label="Currency" htmlFor="sub-currency">
              <SearchSelect id="sub-currency" className={inputClass} value={editing.currency} onChange={(e) => setEditing({ ...editing, currency: e.target.value })}>
                <option value="CAD">CAD</option>
                <option value="USD">USD</option>
              </SearchSelect>
            </Field>
            <Field label="How often" htmlFor="sub-period">
              <SearchSelect id="sub-period" className={inputClass} value={editing.period} onChange={(e) => setEditing({ ...editing, period: e.target.value })}>
                {PERIODS.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
              </SearchSelect>
            </Field>
            <Field label="Started" htmlFor="sub-start">
              <input id="sub-start" type="date" className={inputClass} value={editing.start_date} onChange={(e) => setEditing({ ...editing, start_date: e.target.value })} />
            </Field>
            <Field label="Ended (optional)" htmlFor="sub-end">
              <input id="sub-end" type="date" className={inputClass} value={editing.end_date} onChange={(e) => setEditing({ ...editing, end_date: e.target.value })} />
            </Field>
            <Field label="Notes (optional)" htmlFor="sub-notes" className="sm:col-span-2">
              <input id="sub-notes" className={inputClass} maxLength={500} value={editing.notes} onChange={(e) => setEditing({ ...editing, notes: e.target.value })} />
            </Field>
          </div>
        </Modal>
      )}
    </div>
  )
}
