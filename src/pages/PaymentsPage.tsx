import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../components/Can'
import { buttonClass, Field, secondaryButtonClass } from '../components/form'
import SearchSelect from '../components/SearchSelect'
import { dueText } from '../components/payments/dueText'
import PaymentStatus from '../components/payments/PaymentStatus'
import ReceivePaymentDialog from '../components/payments/ReceivePaymentDialog'
import ReminderDialog from '../components/reminders/ReminderDialog'
import { countryFlag } from '../lib/country'
import { showDate, todayISO } from '../lib/dates'
import { downloadCsv } from '../lib/csv'
import { fetchAll } from '../lib/fetchAll'
import { formatMoney, friendlyError } from '../lib/format'
import { supabase } from '../lib/supabase'
import { CURRENCIES, type PaymentRow } from '../lib/types'
import {
  DEFAULT_FILTERS,
  DUE_WHEN,
  daysLate,
  expectedBy,
  expectedTotals,
  filterPayments,
  filtersOn,
  isPaid,
  readPaymentFilters,
  writePaymentFilters,
  type DueWhen,
  type PaidFilter,
  type PaymentFilters,
} from '../lib/paymentFilters'
import PrintButton from '../components/print/PrintButton'
import { liveNewClass, useLiveReload } from '../lib/live'

type GroupKey = 'overdue' | 'week' | 'later' | 'paid'

const GROUPS: { key: GroupKey; title: string; tone: string }[] = [
  { key: 'overdue', title: 'Overdue', tone: 'border-red-300 bg-red-50 text-red-900' },
  { key: 'week', title: 'Due within 7 days', tone: 'border-amber-300 bg-amber-50 text-amber-900' },
  { key: 'later', title: 'Later', tone: 'border-slate-200 bg-white text-slate-900' },
  { key: 'paid', title: 'Paid', tone: 'border-green-300 bg-green-50 text-green-900' },
]

function groupOf(p: PaymentRow): GroupKey {
  if (isPaid(p)) return 'paid'
  if (p.days_until_due === null) return 'later'
  if (p.days_until_due < 0) return 'overdue'
  if (p.days_until_due <= 7) return 'week'
  return 'later'
}

/** {CAD: 1200, USD: 300} -> "CAD 1,200.00 · USD 300.00" */
function totalsText(rows: PaymentRow[], field: 'remaining' | 'amount' = 'remaining') {
  const sums: Record<string, number> = {}
  for (const p of rows) sums[p.currency] = (sums[p.currency] ?? 0) + Number(p[field])
  const parts = Object.entries(sums)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cur, n]) => formatMoney(n, cur))
  return parts.length ? parts.join(' · ') : '—'
}

const smallInputClass =
  'w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm focus:border-slate-500 focus:outline-none'

/** Every payment still owed (or, with the filters, paid ones too), across all orders, soonest first. */
export default function PaymentsPage() {
  const [params, setParams] = useSearchParams()
  const filters = useMemo(() => readPaymentFilters(params), [params])
  const setFilter = (patch: Partial<PaymentFilters>) =>
    setParams(writePaymentFilters({ ...filters, ...patch }), { replace: true })
  const today = todayISO()
  const [all, setAll] = useState<PaymentRow[]>([])
  const [loading, setLoading] = useState(true)
  const [receiving, setReceiving] = useState<PaymentRow | null>(null)
  const [reminding, setReminding] = useState<PaymentRow | null>(null)

  const load = useCallback(async () => {
    if (!supabase) return
    const { data, error } = await fetchAll<PaymentRow>(() =>
      supabase!
        .from('payment_overview')
        .select('*')
        .eq('order_archived', false)
        .neq('stage', 'Cancelled')
        .order('due_date', { nullsFirst: false })
        .order('order_number')
        .order('id'),
    )
    if (error) toast.error(friendlyError(error))
    setAll(data)
    setLoading(false)
  }, [])
  useLiveReload(['payment_overview'], load)

  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  const rows = useMemo(() => filterPayments(all, filters, today), [all, filters, today])
  const by = expectedBy(filters, today)
  const expected = useMemo(() => expectedTotals(rows, by), [rows, by])
  const customers = useMemo(() => {
    const m = new Map<string, string>()
    for (const p of all) m.set(p.customer_id, [p.customer_company, p.customer_name].filter(Boolean).join(' – ') || p.customer_name)
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [all])
  const countries = useMemo(
    () => [...new Set(all.map((p) => p.customer_country).filter((c): c is string => Boolean(c)))].sort(),
    [all],
  )

  function exportCsv() {
    downloadCsv(
      `payments-${today}.csv`,
      ['Order', 'Stage', 'Customer', 'Company', 'Country', 'Payment', 'Currency', 'Amount', 'Received', 'Still owed', 'Due date', 'Days late', 'Received on', 'Status'],
      rows.map((p) => [
        p.order_code,
        p.stage,
        p.customer_name,
        p.customer_company,
        p.customer_country,
        p.payment_type,
        p.currency,
        Number(p.amount),
        Number(p.received_amount ?? 0),
        Number(p.remaining),
        p.due_date,
        daysLate(p, today) || '',
        p.received_date,
        p.status,
      ]),
    )
  }

  const grouped = useMemo(() => {
    const g: Record<GroupKey, PaymentRow[]> = { overdue: [], week: [], later: [], paid: [] }
    for (const p of rows) g[groupOf(p)].push(p)
    return g
  }, [rows])

  return (
    <Can permission="payments.page">
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="text-2xl font-semibold">Payments</h1>
            <Can permission="payments.print">
              <PrintButton title="Payments" />
            </Can>
          </div>
          <p className="text-sm text-slate-600">
            {filters.paid === 'unpaid' ? 'Every outstanding payment' : filters.paid === 'paid' ? 'Paid payments' : 'Paid and unpaid payments'}
            , soonest first. Cancelled and archived orders are not included.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Can permission="payments.export">
            <button type="button" className={secondaryButtonClass} onClick={exportCsv} disabled={rows.length === 0}>
              Export CSV
            </button>
          </Can>
          <Can permission="payments.page.refresh">
            <button type="button" className={secondaryButtonClass} onClick={load}>
              Refresh
            </button>
          </Can>
        </div>
      </div>

      <Can permission="payments.filters">
        <section className="rounded-lg border border-slate-200 bg-white p-4" data-print-section="Filters" aria-label="Filters">
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
            <Field label="Due" htmlFor="pf-when">
              <SearchSelect
                id="pf-when"
                className={smallInputClass}
                value={filters.when}
                onChange={(e) => setFilter({ when: e.target.value as DueWhen })}
              >
                {DUE_WHEN.map((w) => (
                  <option key={w.value} value={w.value}>
                    {w.label}
                  </option>
                ))}
              </SearchSelect>
            </Field>
            {filters.when === 'overdue' && (
              <Field label="Late by at least (days)" htmlFor="pf-late">
                <input
                  id="pf-late"
                  type="number"
                  min={0}
                  inputMode="numeric"
                  className={smallInputClass}
                  value={filters.overdueDays}
                  placeholder="Any"
                  onChange={(e) => setFilter({ overdueDays: e.target.value })}
                />
              </Field>
            )}
            {(filters.when === 'before' || filters.when === 'after' || filters.when === 'between') && (
              <Field label={filters.when === 'between' ? 'From' : filters.when === 'before' ? 'Due before' : 'Due after'} htmlFor="pf-date">
                <input id="pf-date" type="date" className={smallInputClass} value={filters.date} onChange={(e) => setFilter({ date: e.target.value })} />
              </Field>
            )}
            {filters.when === 'between' && (
              <Field label="To" htmlFor="pf-date2">
                <input id="pf-date2" type="date" className={smallInputClass} value={filters.date2} onChange={(e) => setFilter({ date2: e.target.value })} />
              </Field>
            )}
            <Field label="Paid or unpaid" htmlFor="pf-paid">
              <SearchSelect id="pf-paid" className={smallInputClass} value={filters.paid} onChange={(e) => setFilter({ paid: e.target.value as PaidFilter })}>
                <option value="unpaid">Unpaid</option>
                <option value="paid">Paid</option>
                <option value="all">Paid and unpaid</option>
              </SearchSelect>
            </Field>
            <Field label="Currency" htmlFor="pf-currency">
              <SearchSelect id="pf-currency" className={smallInputClass} value={filters.currency} onChange={(e) => setFilter({ currency: e.target.value })}>
                <option value="">Every currency</option>
                {CURRENCIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </SearchSelect>
            </Field>
            <Field label="Customer" htmlFor="pf-customer">
              <SearchSelect id="pf-customer" className={smallInputClass} value={filters.customer} onChange={(e) => setFilter({ customer: e.target.value })}>
                <option value="">Every customer</option>
                {customers.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </SearchSelect>
            </Field>
            <Field label="Country" htmlFor="pf-country">
              <SearchSelect id="pf-country" className={smallInputClass} value={filters.country} onChange={(e) => setFilter({ country: e.target.value })}>
                <option value="">Every country</option>
                {countries.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </SearchSelect>
            </Field>
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm text-slate-600">
            <span>
              Showing {rows.length} of {all.length} payment{all.length === 1 ? '' : 's'} (paid and unpaid).
            </span>
            {filtersOn(filters) && (
              <button type="button" className="text-blue-700 underline" onClick={() => setParams(writePaymentFilters({ ...DEFAULT_FILTERS, by: filters.by }), { replace: true })}>
                Clear Filters
              </button>
            )}
          </div>
        </section>

        <section className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-blue-950" data-print-section="Money expected" aria-label="Money expected">
          <div className="flex flex-wrap items-end gap-3">
            <h2 className="text-base font-semibold">Money Expected By</h2>
            <input
              type="date"
              aria-label="Money expected by"
              className="rounded-md border border-blue-300 bg-white px-3 py-1.5 text-sm"
              value={by}
              onChange={(e) => setFilter({ by: e.target.value })}
            />
            {filters.by && (
              <button type="button" className="text-sm text-blue-800 underline" onClick={() => setFilter({ by: '' })}>
                Use the Default Date
              </button>
            )}
          </div>
          {expected.length === 0 ? (
            <p className="mt-2 text-sm">No money from the payments shown is due by {showDate(by)}.</p>
          ) : (
            <ul className="mt-2 flex flex-wrap gap-x-8 gap-y-1">
              {expected.map((t) => (
                <li key={t.currency} className="text-lg font-semibold tabular-nums">
                  {formatMoney(t.amount, t.currency)}{' '}
                  <span className="text-sm font-normal">
                    ({t.count} payment{t.count === 1 ? '' : 's'})
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-1 text-xs text-blue-900/80">
            Money still owed on the payments shown that is due on or before this date, overdue payments included. Currencies
            are not converted.
          </p>
        </section>
      </Can>

      {/* Totals at a glance */}
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr))]">
        {GROUPS.filter((g) => g.key !== 'paid' || grouped.paid.length > 0).map((g) => (
          <a key={g.key} href={`#group-${g.key}`} onClick={(e) => {
            e.preventDefault()
            document.getElementById(`group-${g.key}`)?.scrollIntoView({ behavior: 'smooth' })
          }} className={`rounded-lg border p-4 ${g.tone}`}>
            <div className="text-sm font-medium">
              {g.title} <span className="font-normal opacity-70">({grouped[g.key].length})</span>
            </div>
            <div className="mt-1 text-lg font-semibold tabular-nums">{totalsText(grouped[g.key], g.key === 'paid' ? 'amount' : 'remaining')}</div>
          </a>
        ))}
      </div>
      <p className="text-sm text-slate-600">
        Total still owed{filtersOn(filters) ? ' (payments shown)' : ''}: <strong>{totalsText(rows)}</strong>
      </p>

      {loading && <p className="text-center text-slate-500">Loading…</p>}
      {!loading && rows.length === 0 && (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white p-8 text-center text-slate-500">
          {filtersOn(filters) ? 'No payments match these filters.' : 'No payments are outstanding.'}
        </div>
      )}

      {!loading &&
        GROUPS.map((g) =>
          grouped[g.key].length === 0 ? null : (
            <section key={g.key} id={`group-${g.key}`} className="scroll-mt-4">
              <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-lg font-semibold">
                  {g.title} <span className="text-sm font-normal text-slate-500">({grouped[g.key].length})</span>
                </h2>
                <span className="text-sm font-medium tabular-nums">{totalsText(grouped[g.key], g.key === 'paid' ? 'amount' : 'remaining')}</span>
              </div>
              <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-white">
                {grouped[g.key].map((p) => (
                  <li
                    key={p.id}
                    className={`${liveNewClass('payments', p.id)} grid gap-x-4 gap-y-2 px-4 py-3 text-sm lg:grid-cols-[8.5rem_minmax(0,1fr)_auto_auto_auto] lg:items-center`}
                  >
                    <div>
                      <div className="font-medium">{showDate(p.due_date)}</div>
                      <div className="text-xs text-slate-500">
                        {isPaid(p) ? `Received ${showDate(p.received_date)}` : p.due_date ? dueText(p) : 'No due date'}
                      </div>
                    </div>
                    <div className="min-w-0">
                      <Can permission="order.page" fallback={<span className="font-medium">Order {p.order_code}</span>}>
                        <Link to={`/orders/${p.order_id}`} className="font-medium hover:underline">
                          Order {p.order_code}
                        </Link>
                      </Can>{' '}
                      <span className="text-slate-500">· {p.payment_type}</span>
                      <div className="truncate text-slate-600">
                        {p.customer_name}
                        {p.customer_company && <> · {p.customer_company}</>}
                        {p.customer_country && (
                          <span className="text-slate-500">
                            {' '}
                            · {countryFlag(p.customer_country)} {p.customer_country}
                          </span>
                        )}
                      </div>
                      {p.stage === 'Quote' && <div className="text-xs text-slate-500">Order is still a quote</div>}
                    </div>
                    <div className="tabular-nums lg:text-right">
                      <div className="font-semibold">{formatMoney(isPaid(p) ? p.amount : p.remaining, p.currency)}</div>
                      {p.received_amount > 0 && (
                        <div className="text-xs text-slate-500">
                          of {formatMoney(p.amount, p.currency)} ({formatMoney(p.received_amount, p.currency)} received)
                        </div>
                      )}
                    </div>
                    <div>
                      <PaymentStatus payment={p} />
                    </div>
                    <div className="lg:text-right">
                      <div className="flex flex-wrap gap-2 lg:justify-end">
                        <Can permission="reminders.send" level="edit">
                          {!isPaid(p) && (
                            <button type="button" className={secondaryButtonClass} onClick={() => setReminding(p)}>
                              Send Reminder
                            </button>
                          )}
                        </Can>
                        <Can permission="payments.action.mark_received" level="edit">
                          {!isPaid(p) && (
                            <button type="button" className={buttonClass} onClick={() => setReceiving(p)}>
                              Mark as Received
                            </button>
                          )}
                        </Can>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ),
        )}

      {reminding && (
        <Can permission="reminders.send" level="edit">
          <ReminderDialog orderId={reminding.order_id} paymentId={reminding.id} onClose={() => setReminding(null)} />
        </Can>
      )}
      {receiving && (
        <ReceivePaymentDialog
          payment={receiving}
          onClose={() => setReceiving(null)}
          onDone={() => {
            toast.success(`Order ${receiving.order_code}: ${receiving.payment_type} marked as received.`)
            setReceiving(null)
            load()
          }}
        />
      )}
    </div>
    </Can>
  )
}
