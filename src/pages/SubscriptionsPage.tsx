// @permission-scope subscriptions, subscriptions.mine, subscriptions.costs, subscriptions.filters, subscriptions.edit, subscriptions.export, subscriptions.print
/*
 * Subscriptions (/subscriptions): totals per month and year, spent this year (the
 * same figure as the money-spent reports), upcoming renewals, and every
 * subscription with its cost per user. People with only "subscriptions.mine" see
 * the subscriptions they use or own, without costs. The route needs
 * subscriptions or subscriptions.mine; the database decides the rest.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import Can from '../components/Can'
import PrintButton from '../components/print/PrintButton'
import SubscriptionDialog from '../components/subscriptions/SubscriptionDialog'
import { buttonClass, Field, narrowInputClass, secondaryButtonClass, Section } from '../components/form'
import { downloadCsv } from '../lib/csv'
import { showDate } from '../lib/dates'
import { formatMoney } from '../lib/format'
import { usePermissions } from '../lib/permissions'
import { daysUntil, loadSubscriptions, periodOf, PERIODS, renewalText, statusOf, SUB_STATUSES, type SubscriptionRow, type Totals } from '../lib/subscriptions'
import { supabase } from '../lib/supabase'
import { ACTION } from '../lib/wording'
import SearchSelect from '../components/SearchSelect'
import { useLiveReload } from '../lib/live'

const cad = (n: number | null | undefined) => (n == null ? '—' : formatMoney(n, 'CAD'))

export default function SubscriptionsPage() {
  const { can } = usePermissions()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const [rows, setRows] = useState<SubscriptionRow[] | null>(null)
  const [totals, setTotals] = useState<Totals | null>(null)
  const [adding, setAdding] = useState(false)
  const q = params.get('q') ?? ''
  const status = params.get('status') ?? 'open'
  const period = params.get('period') ?? ''
  const mine = params.get('mine') === '1'
  const archived = params.get('archived') === '1'
  const costs = can('subscriptions.costs')
  const set = (k: string, v: string | null) => {
    const next = new URLSearchParams(params)
    if (v) next.set(k, v)
    else next.delete(k)
    setParams(next, { replace: true })
  }

  const load = useCallback(async () => {
    setRows(await loadSubscriptions(archived))
    if (costs && supabase) {
      const { data } = await supabase.rpc('subscription_totals')
      setTotals((data as Totals | null) ?? null)
    }
  }, [archived, costs])
  useLiveReload(['subscription_list', 'subscription_totals'], load)
  useEffect(() => {
    load()
  }, [load])

  const shown = useMemo(() => {
    const n = q.trim().toLowerCase()
    return (rows ?? []).filter(
      (r) =>
        (!n || `${r.name} ${r.vendor ?? ''} ${r.plan ?? ''} ${r.owner_name ?? ''} ${r.users.map((u) => u.name).join(' ')}`.toLowerCase().includes(n)) &&
        (status === 'all' || (status === 'open' ? r.status !== 'cancelled' : r.status === status)) &&
        (!period || r.period === period) &&
        (!mine || r.i_use),
    )
  }, [rows, q, status, period, mine])
  const horizon = totals?.horizon_days ?? 60
  const upcoming = useMemo(
    () =>
      (rows ?? [])
        .filter((r) => r.status !== 'cancelled' && r.renewal_date && (daysUntil(r.renewal_date) ?? 999) >= 0 && (daysUntil(r.renewal_date) ?? 999) <= horizon)
        .sort((a, b) => (a.renewal_date ?? '').localeCompare(b.renewal_date ?? '')),
    [rows, horizon],
  )

  function exportCsv() {
    downloadCsv(
      'subscriptions.csv',
      ['Name', 'Vendor', 'Plan', 'Status', 'Billing cycle', 'Next renewal', 'Account owner', 'Users', ...(costs ? ['Cost', 'Currency', 'Per month (CAD)', 'Per year (CAD)', 'Per user per month (CAD)', 'Payment method'] : []), 'Login page'],
      shown.map((r) => [
        r.name,
        r.vendor,
        r.plan,
        statusOf(r.status).label,
        periodOf(r.period).label,
        r.renewal_date,
        r.owner_name,
        r.users.map((u) => u.name).join('; '),
        ...(costs ? [r.amount, r.currency, r.monthly_cad, r.yearly_cad, r.monthly_per_user_cad, r.payment_method] : []),
        r.login_url,
      ]),
    )
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">Subscriptions</h1>
          <p className="mt-1 text-sm text-slate-600">
            Software and services the company pays for, who uses them, and reminders before each renewal to keep or cancel them.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Can permission="subscriptions.print">
            <PrintButton title="Subscriptions" />
          </Can>
          <Can permission="subscriptions.export">
            <button type="button" className={secondaryButtonClass} disabled={!shown.length} onClick={exportCsv}>
              Export CSV
            </button>
          </Can>
          <Can permission="subscriptions.edit" level="edit">
            <button type="button" className={buttonClass} onClick={() => setAdding(true)}>
              Add Subscription
            </button>
          </Can>
        </div>
      </div>

      <Can permission="subscriptions.costs">
        {totals && (
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr))]" data-print-section="Totals">
            {[
              { label: 'Per month (CAD)', value: cad(totals.monthly_cad) },
              { label: 'Per year (CAD)', value: cad(totals.yearly_cad) },
              { label: `Spent so far in ${new Date().getFullYear()}`, value: cad(totals.spent_this_year_cad) },
              { label: `Spent in ${new Date().getFullYear() - 1}`, value: cad(totals.spent_last_year_cad) },
              { label: `Renewing in the next ${totals.horizon_days} days`, value: cad(totals.renewing_soon_cad) },
              { label: 'Active subscriptions', value: String(totals.active) },
            ].map((b) => (
              <div key={b.label} className="rounded-lg border border-slate-200 bg-white p-3">
                <p className="text-xs text-slate-500">{b.label}</p>
                <p className="text-lg font-semibold tabular-nums">{b.value}</p>
              </div>
            ))}
          </div>
        )}
        {totals?.exchange_rate && <p className="text-xs text-slate-500">USD is counted at {totals.exchange_rate} (Admin → Freight Settings), as in the money-spent reports.</p>}
      </Can>

      <Section title="Upcoming Renewals">
        {rows === null ? (
          <p className="text-sm text-slate-500">Loading…</p>
        ) : upcoming.length === 0 ? (
          <p className="text-sm text-slate-500">No renewals in the next {horizon} days.</p>
        ) : (
          <ul className="divide-y divide-slate-100 text-sm">
            {upcoming.map((r) => {
              const d = daysUntil(r.renewal_date) ?? 0
              return (
                <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <span className={`w-28 shrink-0 font-medium ${d <= 7 ? 'text-red-700' : d <= 30 ? 'text-amber-700' : 'text-slate-600'}`}>{renewalText(r.renewal_date)}</span>
                  <Link to={`/subscriptions/${r.id}`} className="min-w-0 flex-1 font-medium text-blue-700 hover:underline">
                    {r.name}
                  </Link>
                  <span className="text-slate-500">{showDate(r.renewal_date)}</span>
                  {costs && r.amount != null && <span className="tabular-nums">{formatMoney(r.amount, r.currency ?? 'CAD')}</span>}
                  <span className={`rounded-full px-2 py-0.5 text-xs ${r.decision ? 'bg-slate-100 text-slate-700' : 'bg-amber-50 text-amber-800'}`}>
                    {r.decision ? `Decided: ${r.decision.decision === 'keep' ? 'Keep' : r.decision.decision === 'cancel' ? 'Cancel' : 'Asking the users'}` : 'No decision yet'}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </Section>

      <div className="flex flex-wrap items-end gap-3">
        <Can permission="subscriptions.filters">
          <Field label="Search" htmlFor="sp-q">
            <input id="sp-q" className={`${narrowInputClass} w-56`} value={q} placeholder="Name, vendor, plan or person" onChange={(e) => set('q', e.target.value || null)} />
          </Field>
          <Field label="Status" htmlFor="sp-status">
            <SearchSelect id="sp-status" className={narrowInputClass} value={status} onChange={(e) => set('status', e.target.value === 'open' ? null : e.target.value)}>
              <option value="open">Active and to be cancelled</option>
              <option value="all">Every status</option>
              {SUB_STATUSES.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </SearchSelect>
          </Field>
          <Field label="Billing cycle" htmlFor="sp-period">
            <SearchSelect id="sp-period" className={narrowInputClass} value={period} onChange={(e) => set('period', e.target.value || null)}>
              <option value="">Every cycle</option>
              {PERIODS.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </SearchSelect>
          </Field>
          {can('subscriptions') && (
            <label className="flex items-center gap-2 pb-2 text-sm">
              <input type="checkbox" checked={mine} onChange={(e) => set('mine', e.target.checked ? '1' : null)} />
              Only ones I use
            </label>
          )}
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input type="checkbox" checked={archived} onChange={(e) => set('archived', e.target.checked ? '1' : null)} />
            {ACTION.showArchived}
          </label>
        </Can>
      </div>

      <Section title={can('subscriptions') ? 'All Subscriptions' : 'My Subscriptions'}>
        {rows === null ? (
          <p className="text-sm text-slate-500">Loading…</p>
        ) : shown.length === 0 ? (
          <p className="text-sm text-slate-500">{rows.length ? 'No subscriptions match the filters.' : 'No subscriptions yet.'}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[44rem] text-left text-sm">
              <thead className="text-xs text-slate-500">
                <tr>
                  <th className="py-1 pr-3 font-medium">Subscription</th>
                  <th className="py-1 pr-3 font-medium">Billing</th>
                  <th className="py-1 pr-3 font-medium">Next renewal</th>
                  <th className="py-1 pr-3 font-medium">Users</th>
                  {costs && <th className="py-1 pr-3 text-right font-medium">Per month (CAD)</th>}
                  {costs && <th className="py-1 pr-3 text-right font-medium">Per user per month</th>}
                  <th className="py-1 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {shown.map((r) => (
                  <tr key={r.id} className="cursor-pointer align-top hover:bg-slate-50" onClick={() => navigate(`/subscriptions/${r.id}`)}>
                    <td className="py-2 pr-3">
                      <Link to={`/subscriptions/${r.id}`} className="font-medium text-blue-700 hover:underline" onClick={(e) => e.stopPropagation()}>
                        {r.name}
                      </Link>
                      <p className="text-xs text-slate-500">{[r.vendor, r.plan].filter(Boolean).join(' · ') || '—'}</p>
                    </td>
                    <td className="py-2 pr-3">
                      {costs && r.amount != null ? `${formatMoney(r.amount, r.currency ?? 'CAD')} ${periodOf(r.period).every}` : periodOf(r.period).label}
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap">
                      {r.renewal_date ? showDate(r.renewal_date) : '—'}
                      {r.renewal_date && r.status !== 'cancelled' && <p className="text-xs text-slate-500">{renewalText(r.renewal_date)}</p>}
                    </td>
                    <td className="py-2 pr-3">{r.users_count ? r.users.map((u) => u.name).join(', ') : '—'}</td>
                    {costs && <td className="py-2 pr-3 text-right tabular-nums">{cad(r.monthly_cad)}</td>}
                    {costs && <td className="py-2 pr-3 text-right tabular-nums">{cad(r.monthly_per_user_cad)}</td>}
                    <td className="py-2">
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${statusOf(r.status).tone}`}>{statusOf(r.status).label}</span>
                      {r.my_open_check && <p className="mt-1 text-xs font-medium text-amber-700">Question for you</p>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      {adding && (
        <SubscriptionDialog
          row={null}
          onClose={() => setAdding(false)}
          onSaved={(id) => {
            setAdding(false)
            navigate(`/subscriptions/${id}`)
          }}
        />
      )}
    </div>
  )
}
