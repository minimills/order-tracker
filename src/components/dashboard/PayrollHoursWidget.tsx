// @permission-scope dashboard.widget.payroll_hours
/* Drawn only inside a widget frame that checked dashboard.widget.payroll_hours (and timesheets.reports); timesheet_week_rows shows only employees the person may see. */
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../Can'
import Icon from '../Icon'
import { addDaysISO, todayISO } from '../../lib/dates'
import { friendlyError } from '../../lib/format'
import { useLiveVersion } from '../../lib/live'
import { loadWeekRows, showHours, usePayrollSettings, weekLabel, weekStartOf, type WeekRow } from '../../lib/timesheets'
import { copyText } from '../../lib/payrollReport'

const r2 = (n: number) => Math.round(n * 100) / 100
/** Total paid hours, the same as the Weekly Payroll report. */
const totalPaid = (r: WeekRow) => r2(r.paid_regular + r.paid_overtime + r.stat + r.vacation + r.sick)

/** Last week's total paid hours per employee, with the week number and a link to the report. */
export default function PayrollHoursWidget({ limit = 20, print = false }: { limit?: number; print?: boolean }) {
  const settings = usePayrollSettings()
  const ws = weekStartOf(addDaysISO(todayISO(), -7), settings.week_start)
  const [rows, setRows] = useState<WeekRow[] | null>(null)
  const version = useLiveVersion(['timesheet_week_rows'])
  useEffect(() => {
    let gone = false
    loadWeekRows(ws, ws)
      .then((r) => !gone && setRows(r.filter((x) => x.entries > 0 || totalPaid(x) > 0).sort((a, b) => a.employee_name.localeCompare(b.employee_name))))
      .catch((e) => !gone && toast.error(friendlyError(e)))
    return () => {
      gone = true
    }
  }, [ws, version])

  const total = r2((rows ?? []).reduce((n, r) => n + totalPaid(r), 0))
  const open = (rows ?? []).filter((r) => r.status !== 'approved').length
  const shown = (rows ?? []).slice(0, limit)

  return (
    <div className="space-y-2 text-sm">
      <p className="font-medium">{weekLabel(ws)}</p>
      {rows === null ? (
        <p className="text-slate-500">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-slate-500">No hours were entered last week.</p>
      ) : (
        <table className="w-full">
          <thead className="text-xs text-slate-500">
            <tr>
              <th className="py-1 text-left font-medium">Employee</th>
              <th className="py-1 text-right font-medium">Total paid hours</th>
              <th className="py-1 text-right font-medium">Overtime</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.employee_id} className="border-t border-slate-100">
                <td className="py-1">
                  {r.employee_name}
                  {r.status !== 'approved' && <span className="ml-1 rounded bg-amber-100 px-1 text-xs text-amber-900">Not approved</span>}
                </td>
                <td className="py-1 text-right tabular-nums">
                  <span className="inline-flex items-center gap-1">
                    {showHours(totalPaid(r))}
                    {!print && (
                      <Can permission="timesheets.reports.copy">
                        <button
                          type="button"
                          className="rounded p-0.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                          aria-label={`Copy ${r.employee_name}'s total paid hours`}
                          title="Copy"
                          onClick={() => copyText(showHours(totalPaid(r))).then(() => toast.success(`${r.employee_name}'s total copied.`))}
                        >
                          <Icon name="copy" className="h-3.5 w-3.5" />
                        </button>
                      </Can>
                    )}
                  </span>
                </td>
                <td className={`py-1 text-right tabular-nums ${r.overtime ? '' : 'text-slate-400'}`}>{showHours(r.overtime)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-slate-300 font-semibold">
              <td className="py-1">Total</td>
              <td className="py-1 text-right tabular-nums">{showHours(total)}</td>
              <td className="py-1 text-right tabular-nums">{showHours(r2(rows.reduce((n, r) => n + r.overtime, 0)))}</td>
            </tr>
          </tfoot>
        </table>
      )}
      {rows && rows.length > shown.length && <p className="text-xs text-slate-500">and {rows.length - shown.length} more</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-slate-600">{open ? `${open} week${open === 1 ? '' : 's'} not approved` : rows?.length ? 'Every week is approved' : ''}</span>
        {!print && (
          <Can permission="timesheets.reports">
            <Link to={`/timesheets?tab=reports&week=${ws}`} className="text-blue-700 underline">
              Open the Payroll Report
            </Link>
          </Can>
        )}
      </div>
    </div>
  )
}
