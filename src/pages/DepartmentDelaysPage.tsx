import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../components/Can'
import { inputClass } from '../components/form'
import { showDate, todayISO } from '../lib/dates'
import { fetchAll } from '../lib/fetchAll'
import { friendlyError } from '../lib/format'
import { addDays, STEP_LABEL, STEPS, type StepKey } from '../lib/schedule'
import { supabase } from '../lib/supabase'
import { BOARD_STAGES, type OrderSummaryRow } from '../lib/types'
import PrintButton from '../components/print/PrintButton'
import SearchSelect from '../components/SearchSelect'
import { useLiveVersion } from '../lib/live'
import { usePermissions } from '../lib/permissions'

type Dept = StepKey | 'shipping'
const DEPTS: Dept[] = [...STEPS.map((s) => s.key), 'shipping']
type Result = { dept: Dept; due_on: string; done_on: string; days_late: number }
type Open = { order_id: string; machine_id: string; step: StepKey; due_on: string }
type Done = { machine_id: string; step: StepKey }
type Ship = Pick<OrderSummaryRow, 'id' | 'stage' | 'archived' | 'expected_ship_date' | 'actual_ship_date' | 'delay_days'>

const PERIODS = [
  { value: '3', label: 'Last 3 months' },
  { value: '6', label: 'Last 6 months' },
  { value: '12', label: 'Last 12 months' },
  { value: 'all', label: 'All time' },
]

function summarize(rows: Result[]) {
  const late = rows.filter((r) => r.days_late > 0)
  return {
    count: rows.length,
    onTime: rows.length ? Math.round(((rows.length - late.length) / rows.length) * 100) : null,
    avgLate: late.length ? Math.round((late.reduce((a, r) => a + r.days_late, 0) / late.length) * 10) / 10 : null,
  }
}

/** Reports → Department delays: on-time %, average days late, by month. */
export default function DepartmentDelaysPage() {
  const [params, setParams] = useSearchParams()
  const period = PERIODS.some((p) => p.value === params.get('months')) ? params.get('months')! : '12'
  const [results, setResults] = useState<Result[]>([])
  const [overdue, setOverdue] = useState<Open[]>([])
  // 0073: deadlines of build checklist items (and any task with a due date on a production board).
  const [itemResults, setItemResults] = useState<Result[]>([])
  const [itemOverdue, setItemOverdue] = useState<Map<string, number>>(new Map())
  const { can } = usePermissions()
  const itemsVersion = useLiveVersion(['checklist_item_results', 'board_checklist_items'])
  useEffect(() => {
    if (!supabase || !can('reports.department_delays.items')) return
    Promise.all([
      fetchAll<Omit<Result, 'dept'> & { step: StepKey }>(() => supabase!.from('checklist_item_results').select('step, due_on, done_on, days_late').order('item_id')),
      supabase.rpc('checklist_items_overdue'),
    ]).then(([r, o]) => {
      if (r.error) toast.error(friendlyError(r.error))
      setItemResults(r.data.map((x) => ({ ...x, dept: x.step as Dept })))
      setItemOverdue(new Map(((o.data as { step: string; items: number }[] | null) ?? []).map((x) => [x.step, x.items])))
    })
  }, [itemsVersion, can])
  const [loading, setLoading] = useState(true)
  const today = todayISO()

  const liveVersion = useLiveVersion(['deadline_results', 'machine_steps', 'order_deadlines', 'order_summary'])
  useEffect(() => {
    if (!supabase) return
    Promise.all([
      fetchAll<Omit<Result, 'dept'> & { step: StepKey }>(() => supabase!.from('deadline_results').select('step, due_on, done_on, days_late').order('machine_id').order('step')),
      fetchAll<Ship>(() =>
        supabase!.from('order_summary').select('id, stage, archived, expected_ship_date, actual_ship_date, delay_days').eq('archived', false).order('id'),
      ),
      fetchAll<Open>(() => supabase!.from('order_deadlines').select('order_id, machine_id, step, due_on').lt('due_on', today).order('machine_id').order('step')),
      fetchAll<Done>(() => supabase!.from('machine_steps').select('machine_id, step').order('machine_id').order('step')),
    ]).then(([r, o, d, done]) => {
      const err = r.error ?? o.error ?? d.error ?? done.error
      if (err) toast.error(friendlyError(err))
      const ships: Result[] = o.data
        .filter((x) => x.actual_ship_date && x.expected_ship_date && x.delay_days !== null)
        .map((x) => ({ dept: 'shipping', due_on: x.expected_ship_date!, done_on: x.actual_ship_date!, days_late: x.delay_days! }))
      setResults([...r.data.map((x) => ({ ...x, dept: x.step as Dept })), ...ships])
      const onBoard = new Set(o.data.filter((x) => BOARD_STAGES.includes(x.stage)).map((x) => x.id))
      const doneSet = new Set(done.data.map((x) => `${x.machine_id}:${x.step}`))
      setOverdue(d.data.filter((x) => onBoard.has(x.order_id) && !doneSet.has(`${x.machine_id}:${x.step}`)))
      setLoading(false)
    })
  }, [today, liveVersion])

  const from = period === 'all' ? '' : addDays(today, -Math.round(Number(period) * 30.44))
  const shown = useMemo(() => results.filter((r) => r.done_on >= from), [results, from])
  const itemsShown = useMemo(() => itemResults.filter((r) => r.done_on >= from), [itemResults, from])
  const months = useMemo(() => [...new Set(shown.map((r) => r.done_on.slice(0, 7)))].sort().reverse(), [shown])

  // Summary boxes: the whole period, plus the worst department this month.
  const summary = useMemo(() => {
    const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null)
    const early = shown.filter((r) => r.days_late < 0).map((r) => -r.days_late)
    const late = shown.filter((r) => r.days_late > 0).map((r) => r.days_late)
    const thisMonth = today.slice(0, 7)
    const worst = DEPTS.map((d) => ({ dept: d, ...summarize(results.filter((r) => r.dept === d && r.done_on.startsWith(thisMonth))) }))
      .filter((x) => x.onTime !== null)
      .sort((a, b) => a.onTime! - b.onTime! || (b.avgLate ?? 0) - (a.avgLate ?? 0))[0]
    return {
      onTime: shown.length ? Math.round(((shown.length - late.length) / shown.length) * 100) : null,
      avgEarly: avg(early),
      avgLate: avg(late),
      earlyCount: early.length,
      lateCount: late.length,
      worst: worst && worst.onTime! < 100 ? worst : null,
      allOnTimeThisMonth: Boolean(worst && worst.onTime === 100),
    }
  }, [shown, results, today])

  return (
    <Can permission="reports.department_delays">
      <div className="mx-auto max-w-5xl space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h1 className="text-2xl font-semibold">Department Delays</h1>
              <Can permission="reports.department_delays.print">
                <PrintButton title="Department Delays" />
              </Can>
            </div>
            <p className="text-sm text-slate-600">
              How often each department finishes by its deadline. A step counts when it is marked complete on the Order page;
              Shipping compares the actual ship date with the expected one.
            </p>
          </div>
          <Can permission="reports.department_delays.period">
            <SearchSelect
              aria-label="Period"
              className={`${inputClass} w-44`}
              value={period}
              onChange={(e) => setParams((p) => {
                p.set('months', e.target.value)
                return p
              }, { replace: true })}
            >
              {PERIODS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </SearchSelect>
          </Can>
        </div>

        {loading ? (
          <p className="text-center text-slate-500">Loading…</p>
        ) : (
          <>
            <Can permission="reports.department_delays.summary">
              <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr))]">
                <SummaryBox label="On time" value={summary.onTime === null ? '—' : `${summary.onTime}%`} hint={`${shown.length} finished in this period`} tone={summary.onTime !== null && summary.onTime < 80 ? 'bad' : 'good'} />
                <SummaryBox
                  label="Average days early"
                  value={summary.avgEarly === null ? '—' : String(summary.avgEarly)}
                  hint={summary.earlyCount ? `${summary.earlyCount} finished early` : 'Nothing finished early'}
                />
                <SummaryBox
                  label="Average days late"
                  value={summary.avgLate === null ? '—' : String(summary.avgLate)}
                  hint={summary.lateCount ? `${summary.lateCount} finished late` : 'Nothing finished late'}
                  tone={summary.lateCount ? 'bad' : undefined}
                />
                <SummaryBox
                  label="Worst department this month"
                  value={summary.worst ? STEP_LABEL[summary.worst.dept] : '—'}
                  hint={
                    summary.worst
                      ? `${summary.worst.onTime}% on time (${summary.worst.count} finished)`
                      : summary.allOnTimeThisMonth
                        ? 'Every department was on time this month.'
                        : 'No work finished this month yet.'
                  }
                  tone={summary.worst ? 'bad' : undefined}
                />
              </div>
            </Can>
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
              <table className="min-w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs text-slate-500">
                  <tr>
                    <th className="px-3 py-2 font-normal">Department</th>
                    <th className="px-3 py-2 text-right font-normal">Finished</th>
                    <th className="px-3 py-2 text-right font-normal">On time</th>
                    <th className="px-3 py-2 text-right font-normal">Average days late (when late)</th>
                    <th className="px-3 py-2 text-right font-normal">Overdue now</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {DEPTS.map((d) => {
                    const sum = summarize(shown.filter((r) => r.dept === d))
                    const open = d === 'shipping' ? 0 : overdue.filter((o) => o.step === d).length
                    return (
                      <tr key={d}>
                        <td className="px-3 py-2 font-medium">{STEP_LABEL[d]}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{sum.count}</td>
                        <td className={`px-3 py-2 text-right tabular-nums ${sum.onTime !== null && sum.onTime < 80 ? 'font-medium text-red-700' : ''}`}>
                          {sum.onTime === null ? '—' : `${sum.onTime}%`}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums">{sum.avgLate === null ? '—' : sum.avgLate}</td>
                        <td className={`px-3 py-2 text-right tabular-nums ${open ? 'font-medium text-red-700' : 'text-slate-400'}`}>{d === 'shipping' ? '' : open}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-slate-500">
              Days are calendar days. “Overdue now” means deadlines that have passed on orders in the shop queue and are
              not yet marked complete. {from && `Showing work finished since ${showDate(from)}.`}
            </p>

            <Can permission="reports.department_delays.items">
              <section className="rounded-lg border border-slate-200 bg-white p-4" data-print-section="Checklist Item Deadlines">
                <h2 className="font-semibold">Checklist Item Deadlines</h2>
                <p className="mb-2 text-xs text-slate-500">
                  Parts and tasks on production cards that have their own deadline (from Admin → Build Checklists or set on the card), by the
                  department of the stage they belong to.
                </p>
                <div className="overflow-x-auto">
                  <table className="min-w-full text-sm">
                    <thead className="text-left text-xs text-slate-500">
                      <tr>
                        <th className="py-1 pr-3 font-normal">Department</th>
                        <th className="px-2 py-1 text-right font-normal">Finished</th>
                        <th className="px-2 py-1 text-right font-normal">On time</th>
                        <th className="px-2 py-1 text-right font-normal">Average days late (when late)</th>
                        <th className="px-2 py-1 text-right font-normal">Overdue now</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {STEPS.map(({ key }) => {
                        const sum = summarize(itemsShown.filter((r) => r.dept === key))
                        const open = itemOverdue.get(key) ?? 0
                        return (
                          <tr key={key}>
                            <td className="py-1.5 pr-3 font-medium">{STEP_LABEL[key]}</td>
                            <td className="px-2 py-1.5 text-right tabular-nums">{sum.count}</td>
                            <td className={`px-2 py-1.5 text-right tabular-nums ${sum.onTime !== null && sum.onTime < 80 ? 'font-medium text-red-700' : ''}`}>
                              {sum.onTime === null ? '—' : `${sum.onTime}%`}
                            </td>
                            <td className="px-2 py-1.5 text-right tabular-nums">{sum.avgLate === null ? '—' : sum.avgLate}</td>
                            <td className={`px-2 py-1.5 text-right tabular-nums ${open ? 'font-medium text-red-700' : 'text-slate-400'}`}>{open}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            </Can>

            <Can permission="reports.department_delays.by_month">
              <section className="rounded-lg border border-slate-200 bg-white p-4">
                <h2 className="mb-2 font-semibold">By Month (On-Time %, Number Finished)</h2>
                {months.length === 0 ? (
                  <p className="text-sm text-slate-500">No work was finished in this period.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="min-w-full text-sm">
                      <thead className="text-left text-xs text-slate-500">
                        <tr>
                          <th className="py-1 pr-3 font-normal">Month</th>
                          {DEPTS.map((d) => (
                            <th key={d} className="px-2 py-1 text-right font-normal">
                              {STEP_LABEL[d]}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {months.map((m) => (
                          <tr key={m}>
                            <td className="py-1.5 pr-3">{showDate(`${m}-01`, 'MMM yyyy')}</td>
                            {DEPTS.map((d) => {
                              const sum = summarize(shown.filter((r) => r.dept === d && r.done_on.startsWith(m)))
                              return (
                                <td key={d} className="px-2 py-1.5 text-right tabular-nums">
                                  {sum.onTime === null ? (
                                    <span className="text-slate-300">—</span>
                                  ) : (
                                    <span title={sum.avgLate !== null ? `Average ${sum.avgLate} days late when late` : 'All on time'}>
                                      <span className={sum.onTime < 80 ? 'font-medium text-red-700' : ''}>{sum.onTime}%</span>
                                      <span className="text-xs text-slate-500"> ({sum.count})</span>
                                    </span>
                                  )}
                                </td>
                              )
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </Can>
          </>
        )}
      </div>
    </Can>
  )
}

/** One summary box at the top of the report. */
/* @layout-helper */
function SummaryBox({ label, value, hint, tone }: { label: string; value: string; hint: string; tone?: 'good' | 'bad' }) {
  return (
    <div className="min-w-0 rounded-lg border border-slate-200 bg-white p-3">
      <div className="text-xs text-slate-500">{label}</div>
      <div className={`mt-0.5 truncate text-2xl font-semibold tabular-nums ${tone === 'bad' ? 'text-red-700' : tone === 'good' ? 'text-green-700' : ''}`}>{value}</div>
      <div className="text-xs text-slate-500">{hint}</div>
    </div>
  )
}
