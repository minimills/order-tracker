// @permission-scope timesheets.reports.range
/* Drawn only inside <Can permission="timesheets.reports.range"> on the Timesheets Reports tab; timesheet_range_totals checks it again. */
import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../Can'
import Icon from '../Icon'
import PrintButton from '../print/PrintButton'
import { narrowInputClass, secondaryButtonClass } from '../form'
import { downloadCsv, downloadXlsx } from '../../lib/csv'
import { addDaysISO, showDate, todayISO } from '../../lib/dates'
import { friendlyError } from '../../lib/format'
import { loadRangeTotals, showHours, usePayrollSettings, weekStartOf, type RangeRow } from '../../lib/timesheets'
import { useLiveVersion } from '../../lib/live'
import { copyText, PAY_COLS } from '../../lib/payrollReport'

type ColKey = (typeof PAY_COLS)[number][0]
type Row = Record<ColKey, number> & { row: RangeRow; name: string; flags: { key: string; text: string; tone: string }[] }

const r2 = (n: number) => Math.round(n * 100) / 100
const th = 'px-2 py-1.5 text-left font-medium'
const td = 'px-2 py-1.5'
const num = `${td} text-right tabular-nums`

/**
 * Payroll hours for any dates (0074): total hours per employee from `from` to
 * `to` with the same breakdown as the weekly report, copy buttons, export and
 * print. Overtime is counted in the dates its pay week ends in.
 */
export default function RangePayroll({ dept, employee }: { dept: string; employee: string }) {
  const [params, setParams] = useSearchParams()
  const settings = usePayrollSettings()
  const today = todayISO()
  // Default: the start of the current month up to today.
  const from = params.get('pfrom') || `${today.slice(0, 7)}-01`
  const to = params.get('pto') || today
  const [rows, setRows] = useState<RangeRow[] | null>(null)

  const setDates = (f: string, t: string) => setParams({ ...Object.fromEntries(params), pfrom: f, pto: t }, { replace: true })

  const version = useLiveVersion(['timesheet_range_totals'])
  useEffect(() => {
    if (from > to) return
    let gone = false
    loadRangeTotals(from, to)
      .then((r) => !gone && setRows(r))
      .catch((e) => !gone && toast.error(friendlyError(e)))
    return () => {
      gone = true
    }
  }, [from, to, version])

  const list: Row[] = (from > to ? [] : (rows ?? []))
    .filter((r) => (!dept || r.department_id === dept) && (!employee || r.employee_id === employee))
    .map((r) => {
      const flags: Row['flags'] = []
      if (r.weeks_open > 0) flags.push({ key: 'open', text: `${r.weeks_open} week${r.weeks_open === 1 ? '' : 's'} not approved`, tone: 'bg-amber-100 text-amber-900' })
      if (r.needs_review) flags.push({ key: 'review', text: 'Needs review', tone: 'bg-amber-100 text-amber-900' })
      return {
        row: r,
        name: r.employee_name,
        flags,
        worked: r.worked,
        banked_used: r.banked_used,
        stat: r.stat,
        vacation: r.vacation,
        sick: r.sick,
        unpaid_days: r.unpaid_days,
        total: r.total_paid,
        overtime: r.overtime,
        banked_earned: r2(r.earned_regular + r.earned_overtime),
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))

  const totals = Object.fromEntries(PAY_COLS.map(([k]) => [k, r2(list.reduce((s, p) => s + p[k], 0))])) as Record<ColKey, number>
  const label = `${showDate(from, 'MMM d, yyyy')} to ${showDate(to, 'MMM d, yyyy')}`
  const show = (k: ColKey, v: number) => (k === 'unpaid_days' ? String(v) : showHours(v))

  async function copy(text: string, what: string) {
    await copyText(text)
    toast.success(`${what} copied.`)
  }
  const header = ['Employee', ...PAY_COLS.map(([, l]) => l), 'Check']
  const exportRows = () => [...list.map((p) => [p.name, ...PAY_COLS.map(([k]) => p[k]), p.flags.map((f) => f.text).join('; ')]), ['Total', ...PAY_COLS.map(([k]) => totals[k]), '']]
  const fileName = `payroll-hours-${from}-to-${to}`
  const lastWeek = weekStartOf(addDaysISO(today, -7), settings.week_start)
  const quick: [string, string, string][] = [
    ['Last Week', lastWeek, addDaysISO(lastWeek, 6)],
    ['This Month', `${today.slice(0, 7)}-01`, today],
    ['Last Month', `${addDaysISO(`${today.slice(0, 7)}-01`, -1).slice(0, 7)}-01`, addDaysISO(`${today.slice(0, 7)}-01`, -1)],
    ['This Year', `${today.slice(0, 4)}-01-01`, today],
  ]

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <h2 className="w-full min-w-0 text-lg font-semibold" aria-live="polite">
          {label}
        </h2>
        <label className="flex flex-col text-sm">
          <span className="text-xs text-slate-600">From</span>
          <input type="date" className={`${narrowInputClass} py-1`} value={from} onChange={(e) => e.target.value && setDates(e.target.value, to)} />
        </label>
        <label className="flex flex-col text-sm">
          <span className="text-xs text-slate-600">To</span>
          <input type="date" className={`${narrowInputClass} py-1`} value={to} onChange={(e) => e.target.value && setDates(from, e.target.value)} />
        </label>
        {quick.map(([l, f, t]) => (
          <button key={l} type="button" className={secondaryButtonClass} onClick={() => setDates(f, t)}>
            {l}
          </button>
        ))}
      </div>
      {from > to && <p className="text-sm text-red-700">The From date is after the To date.</p>}

      <div className="flex flex-wrap items-center gap-2" data-print="hide">
        <Can permission="timesheets.reports.copy">
          <button type="button" className={secondaryButtonClass} disabled={list.length === 0} onClick={() => copy(list.map((p) => `${p.name}\t${showHours(p.total)}`).join('\n'), 'All totals')}>
            <Icon name="copy" /> Copy All Totals
          </button>
        </Can>
        <Can permission="timesheets.reports.export">
          <button type="button" className={secondaryButtonClass} disabled={list.length === 0} onClick={() => downloadCsv(`${fileName}.csv`, header, exportRows())}>
            Export CSV
          </button>
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={list.length === 0}
            onClick={() => downloadXlsx(`${fileName}.xlsx`, 'Payroll hours', header, exportRows()).catch((e) => toast.error(friendlyError(e)))}
          >
            Export Excel
          </button>
        </Can>
        <Can permission="timesheets.print">
          <PrintButton title="Payroll Hours" subtitle={label} />
        </Can>
        <span className="text-sm text-slate-600">{rows === null ? 'Loading…' : `${list.length} employee${list.length === 1 ? '' : 's'}`}</span>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white" data-print-section="Payroll hours">
        <table className="w-full min-w-[56rem] text-sm">
          <thead className="bg-slate-50 text-xs text-slate-600">
            <tr>
              <th className={th}>Employee</th>
              {PAY_COLS.map(([k, l]) => (
                <th key={k} className={`${th} text-right ${k === 'total' ? 'bg-blue-50 text-slate-800' : ''}`}>
                  {l}
                </th>
              ))}
              <th className={th}>Check</th>
            </tr>
          </thead>
          <tbody>
            {rows !== null && list.length === 0 && (
              <tr>
                <td className={`${td} text-slate-500`} colSpan={PAY_COLS.length + 2}>
                  No employees with hours in these dates.
                </td>
              </tr>
            )}
            {list.map((p) => (
              <tr key={p.row.employee_id} className="border-t border-slate-100 hover:bg-slate-50">
                <td className={`${td} font-medium`}>
                  {p.name}
                  {p.row.pay_type === 'salaried' && <span className="ml-1 rounded bg-slate-100 px-1 text-xs font-normal text-slate-600">Salaried</span>}
                </td>
                {PAY_COLS.map(([k]) =>
                  k === 'total' ? (
                    <td key={k} className={`${num} bg-blue-50 font-semibold`}>
                      <span className="inline-flex items-center justify-end gap-1">
                        {showHours(p.total)}
                        <Can permission="timesheets.reports.copy">
                          <button
                            type="button"
                            className="rounded p-0.5 text-slate-500 hover:bg-white hover:text-slate-900"
                            aria-label={`Copy ${p.name}'s total paid hours`}
                            title="Copy"
                            onClick={() => copy(showHours(p.total), `${p.name}'s total`)}
                          >
                            <Icon name="copy" className="h-3.5 w-3.5" />
                          </button>
                        </Can>
                      </span>
                    </td>
                  ) : (
                    <td key={k} className={`${num} ${p[k] === 0 ? 'text-slate-400' : ''}`}>
                      {show(k, p[k])}
                    </td>
                  ),
                )}
                <td className={`${td} text-xs`}>
                  <span className="flex flex-wrap gap-1">
                    {p.flags.length === 0 ? (
                      <span className="text-green-800">
                        <Icon name="check" className="h-3.5 w-3.5" /> Ready
                      </span>
                    ) : (
                      p.flags.map((f) => (
                        <span key={f.key} className={`whitespace-nowrap rounded px-1.5 py-0.5 ${f.tone}`}>
                          {f.text}
                        </span>
                      ))
                    )}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
          {list.length > 0 && (
            <tfoot>
              <tr className="border-t-2 border-slate-300 font-semibold">
                <td className={td}>Total</td>
                {PAY_COLS.map(([k]) => (
                  <td key={k} className={`${num} ${k === 'total' ? 'bg-blue-50' : ''}`}>
                    {show(k, totals[k])}
                  </td>
                ))}
                <td className={td} />
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      <p className="text-xs text-slate-500">
        Hours of every day from the From date to the To date, with the same breakdown as the weekly report. Overtime is worked out per pay week and counted in these dates when its pay week
        ends in them. Unpaid time off is counted in days and is not paid.
      </p>
    </div>
  )
}
