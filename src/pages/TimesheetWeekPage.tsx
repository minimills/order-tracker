// @permission-scope timesheets
import { Fragment, useCallback, useEffect, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../components/Can'
import { buttonClass, Field, inputClass, Modal, narrowInputClass, secondaryButtonClass } from '../components/form'
import { useBreadcrumbs } from '../lib/breadcrumbs'
import { askText, confirmAction } from '../lib/confirm'
import { addDaysISO, showDate, todayISO } from '../lib/dates'
import { friendlyError } from '../lib/format'
import { usePermissions } from '../lib/permissions'
import { supabase } from '../lib/supabase'
import {
  hoursFrom,
  isoDow,
  KINDS,
  kindLabel,
  loadBalances,
  loadStatDays,
  loadWeekRows,
  previewWeek,
  showHours,
  clockText,
  usePayrollSettings,
  weekDays,
  weekStartOf,
  type Balances,
  type Employee,
  type StatDay,
  type WeekRow,
} from '../lib/timesheets'
import { ACTION } from '../lib/wording'
import PrintButton from '../components/print/PrintButton'
import SearchSelect from '../components/SearchSelect'
import { useLiveReload } from '../lib/live'

type Draft = {
  key: string
  id?: string
  work_date: string
  kind: string
  start_time: string
  end_time: string
  break_minutes: string
  hours: string
  notes: string
  source?: string
  needs_review?: boolean
  review_note?: string | null
}
type Banked = { id: string; work_date: string; source: string; hours: number; credited: number; note: string | null; created_by_name: string | null; needs_review: boolean }
type Event = { id: string; action: string; detail: Record<string, unknown>; note: string | null; by_name: string | null; at: string }

let seq = 0
const newKey = () => `n${++seq}`
const cell = 'px-2 py-1'
const small = `${narrowInputClass} px-2 py-1`

const EVENT_WORDS: Record<string, string> = {
  entered: 'Hours saved',
  approved: 'Approved and locked',
  unlocked: 'Unlocked',
  ot_choice: 'Hours over the threshold',
  banked: 'Hours banked',
  bank_removed: 'Banked hours removed',
  reviewed: 'Imported hours reviewed',
  imported: 'Imported',
  time_off: 'Approved time off added',
}

function eventText(e: Event) {
  const d = e.detail ?? {}
  if (e.action === 'ot_choice') {
    return `${showHours(Number(d.total))} hours (${showHours(Number(d.worked))} worked + ${showHours(Number(d.banked))} banked): ${
      d.choice === 'regular' ? 'all paid as regular pay' : `${showHours(Number(d.overtime))} hours paid as overtime`
    }`
  }
  if (e.action === 'banked') return `${showHours(Number(d.hours))} ${d.source} hours on ${showDate(String(d.day), 'EEE MMM d')} (bank +${showHours(Number(d.credited))})`
  if (e.action === 'entered') return `${showHours(Number(d.worked))} worked, ${showHours(Number(d.overtime))} overtime`
  if (e.action === 'time_off') return `${kindLabel(String(d.kind))} ${showHours(Number(d.hours))} hours on ${showDate(String(d.day), 'EEE MMM d')}`
  if (e.action === 'imported') return String(d.file ?? '')
  return ''
}

/** One employee's pay week: hours per day (start, end, unpaid break or a total), banked hours, approval and history. */
export default function TimesheetWeekPage() {
  const { id = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const settings = usePayrollSettings()
  const { can } = usePermissions()
  const ws = weekStartOf(params.get('week') || todayISO(), settings.week_start)
  const days = weekDays(ws)
  const [emp, setEmp] = useState<Employee | null>(null)
  const [week, setWeek] = useState<WeekRow | null>(null)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [loadedJson, setLoadedJson] = useState('[]')
  const [banked, setBanked] = useState<Banked[]>([])
  const [events, setEvents] = useState<Event[]>([])
  const [balances, setBalances] = useState<Balances | null>(null)
  /** Days with stat holiday pay this week (0074) and the company days off. */
  const [statDays, setStatDays] = useState<StatDay[]>([])
  const [daysOff, setDaysOff] = useState<Map<string, string>>(new Map())
  const [busy, setBusy] = useState(false)
  const [banking, setBanking] = useState(false)
  const [choosing, setChoosing] = useState<{ total: number; worked: number; banked: number; extra: number; resolve: (c: 'overtime' | 'regular' | null) => void } | null>(null)
  useBreadcrumbs(emp && [{ label: 'Timesheets', to: `/timesheets?week=${ws}` }, { label: emp.name }])

  const load = useCallback(async () => {
    if (!supabase || !id) return
    const [e, entries, rows, b] = await Promise.all([
      supabase.from('employees').select('id, user_email, name, pay_type, department_id, start_date, end_date, hours_per_day, import_names, notes, archived').eq('id', id).maybeSingle(),
      supabase.from('time_entries').select('id, work_date, kind, start_time, end_time, break_minutes, hours, notes, source, needs_review, review_note').eq('employee_id', id).gte('work_date', ws).lte('work_date', addDaysISO(ws, 6)).order('work_date').order('start_time'),
      loadWeekRows(ws, ws, id).catch(() => [] as WeekRow[]),
      supabase.from('banked_hours').select('id, work_date, source, hours, credited, note, created_by_name, needs_review').eq('employee_id', id).neq('kind', 'adjust').gte('work_date', ws).lte('work_date', addDaysISO(ws, 6)).order('work_date'),
    ])
    setEmp((e.data as Employee | null) ?? null)
    const d: Draft[] = ((entries.data as Record<string, unknown>[]) ?? []).map((r) => ({
      key: String(r.id),
      id: String(r.id),
      work_date: String(r.work_date),
      kind: String(r.kind),
      start_time: r.start_time ? String(r.start_time).slice(0, 5) : '',
      end_time: r.end_time ? String(r.end_time).slice(0, 5) : '',
      break_minutes: r.break_minutes ? String(r.break_minutes) : '',
      hours: showHours(Number(r.hours)),
      notes: (r.notes as string) ?? '',
      source: String(r.source),
      needs_review: Boolean(r.needs_review),
      review_note: (r.review_note as string | null) ?? null,
    }))
    setDrafts(d)
    setLoadedJson(JSON.stringify(d))
    const w = rows.find((r) => r.week_start === ws) ?? null
    setWeek(w)
    setBanked(((b.data as Banked[]) ?? []).map((x) => ({ ...x, hours: Number(x.hours), credited: Number(x.credited) })))
    if (w?.week_id) {
      const ev = await supabase.from('timesheet_week_events').select('id, action, detail, note, by_name, at').eq('week_id', w.week_id).order('at', { ascending: false })
      setEvents((ev.data as Event[]) ?? [])
    } else setEvents([])
    setBalances(await loadBalances(id, Number(ws.slice(0, 4))))
    setStatDays(await loadStatDays(ws, addDaysISO(ws, 6), id).catch(() => [] as StatDay[]))
    const off = await supabase.rpc('holiday_off_dates', { p_from: ws, p_to: addDaysISO(ws, 6) })
    setDaysOff(new Map(((off.data as { day: string; name: string }[]) ?? []).map((h) => [String(h.day).slice(0, 10), h.name])))
  }, [id, ws])
  // Hours being typed are never replaced by a change made elsewhere (a notice instead).
  useLiveReload(['banked_hours', 'employee_balances', 'employees', 'time_entries', 'timesheet_weeks', 'timesheet_week_events', 'timesheet_week_rows', 'timesheet_stat_days', 'holiday_off_dates'], load, {
    dirty: JSON.stringify(drafts) !== loadedJson,
    what: 'Timesheet week',
  })

  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  const locked = week?.status === 'approved'
  const editable = can('timesheets.enter', 'edit') && !locked
  const dirty = JSON.stringify(drafts) !== loadedJson
  const rowHours = (r: Draft) => {
    if (r.kind === 'unpaid') return 0
    const h = r.kind === 'work' ? hoursFrom(r.start_time, r.end_time, Number(r.break_minutes) || 0) : null
    return h ?? (Number(r.hours) || 0)
  }
  const preview = previewWeek(drafts.map((r) => ({ kind: r.kind, hours: rowHours(r), work_date: r.work_date })), settings.overtime_weekly_hours, emp?.pay_type ?? 'hourly', week?.ot_choice ?? null)
  const hpd = String(emp?.hours_per_day ?? settings.hours_per_day)
  /** Paid company holidays the employee is eligible for, by day (paid automatically unless the day is marked otherwise). */
  const autoStat = new Map(statDays.filter((d) => d.source === 'holiday').map((d) => [d.day, d]))
  // Stat holiday hours shown before saving: days marked Stat holiday + eligible holidays not marked.
  const statPreview = preview.stat + [...autoStat.values()].filter((d) => !drafts.some((r) => r.work_date === d.day && r.kind === 'stat')).reduce((n, d) => n + d.hours, 0)
  // Banked hours: the saved balance already takes off what this week used when it was loaded.
  const savedBankedThisWeek = (JSON.parse(loadedJson) as Draft[]).filter((r) => r.kind === 'banked').reduce((n, r) => n + (Number(r.hours) || 0), 0)
  const bankAvailable = (balances?.banked.balance ?? 0) + savedBankedThisWeek
  const bankedTyped = drafts.filter((r) => r.kind === 'banked').reduce((n, r) => n + (Number(r.hours) || 0), 0)
  const availableFor = (key: string) =>
    Math.max(0, Math.round((bankAvailable - drafts.filter((r) => r.kind === 'banked' && r.key !== key).reduce((n, r) => n + (Number(r.hours) || 0), 0)) * 100) / 100)
  const bankOver = bankedTyped > bankAvailable + 0.001
  /** The type of a day: its one non-work type, else Worked when it has worked rows, else none. */
  const dayType = (day: string) => {
    const rows = drafts.filter((r) => r.work_date === day)
    return rows.find((r) => r.kind !== 'work')?.kind ?? (rows.length ? 'work' : '')
  }

  const setRow = (key: string, patch: Partial<Draft>) => setDrafts((list) => list.map((r) => (r.key === key ? { ...r, ...patch } : r)))
  const blank = (day: string, kind: string): Draft => ({
    key: newKey(),
    work_date: day,
    kind,
    start_time: '',
    end_time: '',
    break_minutes: '',
    // Vacation, sick and stat holiday start at the employee's hours per day; banked hours used starts empty (the box shows what is available).
    hours: ['vacation', 'sick', 'stat'].includes(kind) ? hpd : '',
    notes: '',
  })
  const addRow = (day: string) => setDrafts((list) => [...list, blank(day, 'work')])
  /** Change the type of a day: the day's main entry is replaced; worked hours added to a non-work day stay (not with unpaid time off). */
  const setDayType = (day: string, kind: string) =>
    setDrafts((list) => {
      const prev = list.filter((r) => r.work_date === day)
      const prevType = prev.find((r) => r.kind !== 'work')?.kind ?? (prev.length ? 'work' : '')
      const others = list.filter((r) => r.work_date !== day)
      if (!kind) return others
      if (kind === 'work') {
        const work = prev.filter((r) => r.kind === 'work')
        return [...others, ...(work.length ? work : [blank(day, 'work')])]
      }
      const keepWork = kind !== 'unpaid' && prevType !== 'work' && prevType !== '' ? prev.filter((r) => r.kind === 'work') : []
      const old = prev.find((r) => r.kind === prevType && r.kind !== 'work')
      // Keep the saved row (its id) when only the type changes.
      const main: Draft = old ? { ...old, kind, start_time: '', end_time: '', break_minutes: '', hours: ['vacation', 'sick', 'stat'].includes(kind) ? (Number(old.hours) > 0 ? old.hours : hpd) : kind === 'unpaid' ? '0' : '' } : blank(day, kind)
      return [...others, main, ...keepWork]
    })
  /** Fill Weekdays: the fill hours on empty working weekdays; a paid stat holiday is marked Stat holiday instead; other company days off are left empty. */
  const fillWeek = () =>
    setDrafts((list) => [
      ...list,
      ...days
        .filter((d) => isoDow(d) <= 5 && !list.some((r) => r.work_date === d) && (autoStat.has(d) || !daysOff.has(d)))
        .map((d) =>
          autoStat.has(d)
            ? { ...blank(d, 'stat'), hours: String(autoStat.get(d)!.hours) }
            : { ...blank(d, 'work'), start_time: settings.fill_start ?? '08:00', end_time: settings.fill_end ?? '16:30', break_minutes: String(settings.fill_break_minutes ?? 30) },
        ),
    ])

  function askChoice(total: number, worked: number, bankedUsed: number, extra: number) {
    return new Promise<'overtime' | 'regular' | null>((resolve) => setChoosing({ total, worked, banked: bankedUsed, extra, resolve }))
  }

  async function save() {
    if (!supabase || !emp) return
    if (bankOver) return toast.error(`Only ${showHours(bankAvailable)} banked hours are available. Lower the banked hours used.`, { duration: 10000 })
    const loaded = previewWeek(
      (JSON.parse(loadedJson) as Draft[]).map((r) => ({ kind: r.kind, hours: rowHours(r) })),
      settings.overtime_weekly_hours,
      emp.pay_type,
      week?.ot_choice ?? null,
    )
    let choice: 'overtime' | 'regular' | null = null
    if (preview.extra > 0 && (week?.ot_choice == null || loaded.total !== preview.total || loaded.banked !== preview.banked)) {
      const go = await confirmAction(
        `This week will be ${showHours(preview.total)} hours: ${showHours(preview.worked)} worked + ${showHours(preview.banked)} banked. That is more than ${showHours(settings.overtime_weekly_hours)} hours.`,
        { confirmLabel: 'Continue' },
      )
      if (!go) return
      choice = await askChoice(preview.total, preview.worked, preview.banked, preview.extra)
      if (!choice) return
    }
    setBusy(true)
    const payload = drafts.map((r) => {
      const timed = r.kind === 'work' || (r.start_time && r.end_time && r.kind !== 'unpaid' && r.kind !== 'stat')
      return {
        id: r.id ?? null,
        work_date: r.work_date,
        kind: r.kind,
        start_time: timed ? r.start_time || null : null,
        end_time: timed ? r.end_time || null : null,
        break_minutes: timed ? Number(r.break_minutes) || 0 : 0,
        hours: r.kind === 'unpaid' ? 0 : timed && r.start_time && r.end_time ? null : Number(r.hours) || 0,
        notes: r.notes,
      }
    })
    const { error } = await supabase.rpc('save_timesheet_week', { p_employee: emp.id, p_week_start: ws, p_entries: payload, p_ot_choice: choice })
    setBusy(false)
    if (error) return toast.error(friendlyError(error), { duration: 10000 })
    toast.success('Hours saved.')
    load()
  }

  async function rpc(name: string, args: Record<string, unknown>, ok: string) {
    if (!supabase) return
    setBusy(true)
    const { error } = await supabase.rpc(name, args)
    setBusy(false)
    if (error) return toast.error(friendlyError(error), { duration: 10000 })
    toast.success(ok)
    load()
  }
  async function approve() {
    if (dirty) return toast.error('Save the changes first.')
    if (!(await confirmAction(`Approve the week of ${showDate(ws)} for ${emp?.name}? The week is locked once approved.`, { confirmLabel: 'Approve Week' }))) return
    rpc('approve_timesheet_week', { p_employee: id, p_week_start: ws, p_note: null }, 'Week approved and locked.')
  }
  async function unlock() {
    const reason = await askText('Why does this week need to change?', { label: 'Reason', confirmLabel: 'Unlock Week' })
    if (reason) rpc('unlock_timesheet_week', { p_employee: id, p_week_start: ws, p_reason: reason }, 'Week unlocked.')
  }
  async function removeBanked(b: Banked) {
    if (!(await confirmAction(`Remove the ${showHours(b.hours)} banked hours of ${showDate(b.work_date, 'EEE MMM d')}?`, { danger: true, confirmLabel: ACTION.remove }))) return
    rpc('remove_banked_hours', { p_id: b.id }, 'Banked hours removed.')
  }

  if (!emp) return <p className="text-sm text-slate-500">Loading…</p>
  const needsReview = drafts.some((r) => r.needs_review) || banked.some((b) => b.needs_review)
  const go = (d: string) => setParams({ week: d }, { replace: true })

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="text-2xl font-semibold">{emp.name}</h1>
            <Can permission="timesheets.print">
              <PrintButton title={`Timesheet – ${emp.name}`} subtitle={`Week of ${showDate(ws, 'MMMM d, yyyy')}`} />
            </Can>
          </div>
          <p className="text-sm text-slate-600">
            {emp.pay_type === 'hourly' ? 'Hourly' : 'Salaried'} · week of {showDate(ws, 'EEE MMM d')} to {showDate(addDaysISO(ws, 6), 'EEE MMM d, yyyy')}
            {locked && ` · Approved by ${week?.approved_by_name ?? '—'}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={secondaryButtonClass} onClick={() => go(addDaysISO(ws, -7))} aria-label="Previous week">
            ←
          </button>
          <input type="date" aria-label="Choose a week" className={narrowInputClass} value={ws} onChange={(e) => e.target.value && go(e.target.value)} />
          <button type="button" className={secondaryButtonClass} onClick={() => go(addDaysISO(ws, 7))} aria-label="Next week">
            →
          </button>
        </div>
      </div>

      {locked && <p className="rounded-md border border-green-200 bg-green-50 p-3 text-sm text-green-900">This week is approved and locked.</p>}
      {needsReview && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          <span>Some hours were imported and need review (marked below). Check them, correct them if needed, then mark them as reviewed.</span>
          <Can permission="timesheets.enter" level="edit">
            {!locked && (
              <button type="button" className={secondaryButtonClass} disabled={busy || dirty} onClick={() => rpc('review_timesheet_week', { p_employee: id, p_week_start: ws, p_note: null }, 'Marked as reviewed.')}>
                Mark as Reviewed
              </button>
            )}
          </Can>
        </div>
      )}

      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <div className="min-w-0 flex-1 space-y-4">
          <section className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">Hours</h2>
              <Can permission="timesheets.enter" level="edit">
                {editable && (
                  <button type="button" className={secondaryButtonClass} onClick={fillWeek}>
                    Fill Weekdays ({clockText(settings.fill_start ?? '08:00')} to {clockText(settings.fill_end ?? '16:30')})
                  </button>
                )}
              </Can>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[46rem] text-sm">
                <thead className="text-left text-xs text-slate-500">
                  <tr>
                    <th className={cell}>Day</th>
                    <th className={cell}>Type</th>
                    <th className={cell}>Start</th>
                    <th className={cell}>End</th>
                    <th className={cell}>Unpaid break (min)</th>
                    <th className={cell}>Hours</th>
                    <th className={cell}>Notes</th>
                    <th className={cell} />
                  </tr>
                </thead>
                <tbody>
                  {days.map((day) => {
                    const rows = drafts.filter((r) => r.work_date === day)
                    const total = rows.reduce((n, r) => n + rowHours(r), 0)
                    const type = dayType(day)
                    const main = rows.find((r) => r.kind !== 'work') ?? rows[0]
                    const ordered = main ? [main, ...rows.filter((r) => r !== main)] : []
                    const holiday = autoStat.get(day)?.holiday ?? daysOff.get(day)
                    const dayCell = (
                      <td className={`${cell} whitespace-nowrap align-top`}>
                        {showDate(day, 'EEE MMM d')}
                        {holiday && <p className="text-xs text-slate-500">{holiday}</p>}
                      </td>
                    )
                    const typeSelect = (
                      <SearchSelect aria-label={`Type of day, ${showDate(day, 'EEE MMM d')}`} className={small} disabled={!editable} value={type} onChange={(e) => setDayType(day, e.target.value)}>
                        <option value="">No hours</option>
                        {KINDS.map((k) => (
                          <option key={k.key} value={k.key}>
                            {k.label}
                          </option>
                        ))}
                      </SearchSelect>
                    )
                    return (
                      <Fragment key={day}>
                        {ordered.length === 0 && (
                          <tr className="border-t border-slate-100">
                            {dayCell}
                            <td className={cell}>{typeSelect}</td>
                            <td className={`${cell} text-xs text-slate-400`} colSpan={6}>
                              {autoStat.has(day) ? `Stat holiday pay ${showHours(autoStat.get(day)!.hours)} hours (paid automatically).` : 'No hours.'}
                            </td>
                          </tr>
                        )}
                        {ordered.map((r, i) => {
                          const isWork = r.kind === 'work'
                          const timed = isWork
                          const auto = timed ? hoursFrom(r.start_time, r.end_time, Number(r.break_minutes) || 0) : null
                          const over = r.kind === 'banked' && (Number(r.hours) || 0) > availableFor(r.key) + 0.001
                          return (
                            <tr key={r.key} className={`${i === 0 ? 'border-t border-slate-100' : ''} ${r.needs_review ? 'bg-amber-50' : ''}`}>
                              {i === 0 ? dayCell : <td className={cell} />}
                              <td className={cell}>{i === 0 ? typeSelect : <span className="text-xs text-slate-600">Hours worked</span>}</td>
                              <td className={cell}>
                                <input type="time" aria-label="Start" className={`${small} w-28`} disabled={!editable || !timed} value={timed ? r.start_time : ''} onChange={(e) => setRow(r.key, { start_time: e.target.value })} />
                              </td>
                              <td className={cell}>
                                <input type="time" aria-label="End" className={`${small} w-28`} disabled={!editable || !timed} value={timed ? r.end_time : ''} onChange={(e) => setRow(r.key, { end_time: e.target.value })} />
                              </td>
                              <td className={cell}>
                                <input inputMode="numeric" aria-label="Unpaid break in minutes" className={`${small} w-20`} disabled={!editable || !timed} value={timed ? r.break_minutes : ''} onChange={(e) => setRow(r.key, { break_minutes: e.target.value.replace(/[^0-9]/g, '') })} />
                              </td>
                              <td className={cell}>
                                {r.kind === 'unpaid' ? (
                                  <span className="text-xs text-slate-600">One unpaid day off</span>
                                ) : auto != null ? (
                                  <span className="tabular-nums" title="Worked out from the start, end and break">
                                    {showHours(auto)}
                                  </span>
                                ) : (
                                  <>
                                    <input
                                      inputMode="decimal"
                                      aria-label={r.kind === 'banked' ? 'Banked hours used' : 'Hours'}
                                      aria-invalid={over || undefined}
                                      className={`${small} ${r.kind === 'banked' ? 'w-40' : 'w-20'} ${over ? 'border-red-500' : ''}`}
                                      disabled={!editable}
                                      placeholder={r.kind === 'banked' ? `${showHours(availableFor(r.key))} hours available` : undefined}
                                      value={r.hours}
                                      onChange={(e) => {
                                        const v = e.target.value.replace(/[^0-9.]/g, '')
                                        setRow(r.key, { hours: v })
                                      }}
                                    />
                                    {over && <p className="mt-0.5 text-xs text-red-700">Only {showHours(availableFor(r.key))} hours are available.</p>}
                                  </>
                                )}
                              </td>
                              <td className={cell}>
                                <input aria-label="Notes" className={`${small} w-full min-w-40`} disabled={!editable} value={r.notes} onChange={(e) => setRow(r.key, { notes: e.target.value })} />
                                {r.needs_review && <p className="mt-0.5 text-xs text-amber-800">Imported – needs review{r.review_note ? `: ${r.review_note}` : ''}</p>}
                              </td>
                              <td className={cell}>
                                {editable && (i > 0 || rows.length === 1) && (
                                  <button type="button" className="text-slate-500 hover:text-red-700" aria-label="Remove this row" onClick={() => setDrafts((l) => l.filter((x) => x.key !== r.key))}>
                                    ✕
                                  </button>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                        {ordered.length > 0 && (
                          <tr>
                            <td className={cell} />
                            <td className={cell} colSpan={7}>
                              {editable && type !== 'unpaid' && (
                                <button type="button" className="text-xs text-blue-700 underline" onClick={() => addRow(day)}>
                                  {type === 'work' ? '+ Add Another Time' : '+ Add Hours Worked'}
                                </button>
                              )}
                              <span className="float-right text-xs text-slate-500">{type === 'unpaid' ? 'Unpaid day off' : `Day total ${showHours(total)}`}</span>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <Can permission="timesheets.enter" level="edit">
              {editable && (
                <div className="mt-3 flex flex-wrap justify-end gap-2">
                  <button type="button" className={secondaryButtonClass} disabled={!dirty || busy} onClick={() => load()}>
                    {ACTION.cancel}
                  </button>
                  <button type="button" className={buttonClass} disabled={!dirty || busy} onClick={save}>
                    {busy ? ACTION.saving : ACTION.save}
                  </button>
                </div>
              )}
            </Can>
          </section>

          <section className="rounded-lg border border-slate-200 bg-white p-3 text-sm">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">Banked This Week</h2>
              <Can permission="timesheets.enter" level="edit">
                {editable && (
                  <button type="button" className={secondaryButtonClass} disabled={dirty} title={dirty ? 'Save the hours first' : undefined} onClick={() => setBanking(true)}>
                    Bank Hours
                  </button>
                )}
              </Can>
            </div>
            {banked.length === 0 ? (
              <p className="text-slate-500">No hours banked this week.</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {banked.map((b) => (
                  <li key={b.id} className="flex flex-wrap items-center gap-2 py-1.5">
                    <span className="w-24">{showDate(b.work_date, 'EEE MMM d')}</span>
                    <span>
                      {showHours(b.hours)} {b.source} hours → bank +{showHours(b.credited)}
                    </span>
                    {b.note && <span className="text-slate-500">· {b.note}</span>}
                    {b.needs_review && <span className="rounded bg-amber-100 px-1.5 text-xs text-amber-900">Imported – needs review</span>}
                    <Can permission="timesheets.enter" level="edit">
                      {editable && (
                        <button type="button" className="ml-auto text-xs text-red-700 underline" onClick={() => removeBanked(b)}>
                          {ACTION.remove}
                        </button>
                      )}
                    </Can>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <Can permission="timesheets.history">
            <section className="rounded-lg border border-slate-200 bg-white p-3 text-sm">
              <h2 className="mb-2 font-semibold">Week History</h2>
              {events.length === 0 ? (
                <p className="text-slate-500">Nothing recorded for this week yet.</p>
              ) : (
                <ul className="space-y-1.5">
                  {events.map((e) => (
                    <li key={e.id}>
                      <span className="font-medium">{EVENT_WORDS[e.action] ?? e.action}</span>
                      {eventText(e) && <span>: {eventText(e)}</span>}
                      {e.note && <span className="text-slate-600"> – “{e.note}”</span>}
                      <span className="text-xs text-slate-500">
                        {' '}
                        · {e.by_name ?? '—'}, {showDate(e.at.slice(0, 10), 'MMM d')} {new Date(e.at).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Halifax' })}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </Can>
        </div>

        <aside className="w-full space-y-4 lg:w-80">
          <section className="rounded-lg border border-slate-200 bg-white p-3 text-sm">
            <h2 className="mb-2 font-semibold">Week Totals</h2>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
              <dt>Worked</dt>
              <dd className="text-right tabular-nums">{showHours(preview.worked)}</dd>
              <dt>Banked hours used</dt>
              <dd className={`text-right tabular-nums ${bankOver ? 'text-red-700' : ''}`}>{showHours(preview.banked)}</dd>
              <dt className="font-medium">Counted for overtime</dt>
              <dd className="text-right font-medium tabular-nums">{showHours(preview.total)}</dd>
              <dt>Regular</dt>
              <dd className="text-right tabular-nums">{showHours(preview.regular)}</dd>
              <dt>Overtime</dt>
              <dd className="text-right tabular-nums">{showHours(preview.overtime)}</dd>
              <dt>Vacation</dt>
              <dd className="text-right tabular-nums">{showHours(preview.vacation)}</dd>
              <dt>Sick</dt>
              <dd className="text-right tabular-nums">{showHours(preview.sick)}</dd>
              <dt>Stat holiday</dt>
              <dd className="text-right tabular-nums">{showHours(statPreview)}</dd>
              <dt>Unpaid time off</dt>
              <dd className="text-right tabular-nums">{preview.unpaidDays === 1 ? '1 day' : `${preview.unpaidDays} days`}</dd>
              <dt>Banked this week (not paid now)</dt>
              <dd className="text-right tabular-nums">{showHours((week?.earned_regular ?? 0) + (week?.earned_overtime ?? 0))}</dd>
            </dl>
            <p className="mt-2 text-xs text-slate-500">
              Overtime: hours over {showHours(settings.overtime_weekly_hours)} a week{emp.pay_type === 'salaried' ? ' (not for salaried employees)' : ''}.
              {week?.ot_choice && preview.extra > 0 && (
                <> Hours over the threshold because of banked time: {week.ot_choice === 'regular' ? 'paid as regular pay' : 'paid as overtime'} ({week.ot_choice_by_name}).</>
              )}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {!locked && (
                <button type="button" className={buttonClass} disabled={busy} onClick={approve}>
                  Approve Week
                </button>
              )}
              <Can permission="timesheets.unlock" level="edit">
                {locked && (
                  <button type="button" className={secondaryButtonClass} disabled={busy} onClick={unlock}>
                    Unlock Week
                  </button>
                )}
              </Can>
            </div>
            {!locked && <p className="mt-1 text-xs text-slate-500">Approval is for the employee’s department manager (or people allowed to approve timesheets).</p>}
          </section>

          {balances && (
            <section className="rounded-lg border border-slate-200 bg-white p-3 text-sm">
              <h2 className="mb-2 font-semibold">Balances {balances.year}</h2>
              <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
                <dt>Banked hours balance</dt>
                <dd className="text-right tabular-nums">{showHours(balances.banked.balance)}</dd>
                <dt>Vacation days left</dt>
                <dd className="text-right tabular-nums">
                  {showHours(balances.vacation.left)} of {showHours(balances.vacation.entitlement)}
                </dd>
                <dt>Sick days left</dt>
                <dd className="text-right tabular-nums">
                  {showHours(balances.sick.left)} of {showHours(balances.sick.entitlement)}
                </dd>
              </dl>
              <Link to={`/timesheets?tab=reports&employee=${emp.id}`} className="mt-2 inline-block text-xs text-blue-700 underline">
                Open the reports for {emp.name}
              </Link>
            </section>
          )}
        </aside>
      </div>

      {banking && (
        <BankDialog
          days={days}
          onClose={() => setBanking(false)}
          credit={settings.banked_overtime_credit}
          maxOvertime={Math.max(0, (week?.overtime ?? 0) - (week?.earned_overtime ?? 0))}
          maxRegular={Math.max(0, (week?.regular ?? 0) - (week?.banked_used ?? 0) - (week?.earned_regular ?? 0))}
          onSave={async (day, hours, source, note) => {
            await rpc('bank_hours', { p_employee: id, p_day: day, p_hours: hours, p_source: source, p_note: note }, 'Hours banked.')
            setBanking(false)
          }}
        />
      )}
      {choosing && (
        <Modal title="How Should the Extra Hours Be Paid?" onClose={() => (choosing.resolve(null), setChoosing(null))} footer={null}>
          <p className="text-sm">
            This week will be {showHours(choosing.total)} hours: {showHours(choosing.worked)} worked + {showHours(choosing.banked)} banked. Choose how to pay the{' '}
            {showHours(choosing.extra)} hours over {showHours(settings.overtime_weekly_hours)} that the banked time adds.
          </p>
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            <button type="button" className={buttonClass} onClick={() => (choosing.resolve('overtime'), setChoosing(null))}>
              Overtime
            </button>
            <button type="button" className={secondaryButtonClass} onClick={() => (choosing.resolve('regular'), setChoosing(null))}>
              Regular Pay
            </button>
          </div>
          <p className="mt-3 text-xs text-slate-500">
            Overtime puts the extra hours in overtime. Regular pay puts all {showHours(choosing.total)} hours in regular hours. The choice and who made it are saved in the week’s history and shown in the payroll reports.
          </p>
          <div className="mt-3 text-right">
            <button type="button" className={secondaryButtonClass} onClick={() => (choosing.resolve(null), setChoosing(null))}>
              {ACTION.cancel}
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}

function BankDialog({
  days,
  credit,
  maxOvertime,
  maxRegular,
  onClose,
  onSave,
}: {
  days: string[]
  credit: number
  maxOvertime: number
  maxRegular: number
  onClose: () => void
  onSave: (day: string, hours: number, source: 'regular' | 'overtime', note: string) => Promise<void>
}) {
  const [day, setDay] = useState(days[0])
  const [hours, setHours] = useState('')
  const [source, setSource] = useState<'regular' | 'overtime'>(maxOvertime > 0 ? 'overtime' : 'regular')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const h = Number(hours) || 0
  return (
    <Modal
      title="Bank Hours"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose}>
            {ACTION.cancel}
          </button>
          <button
            type="button"
            className={buttonClass}
            disabled={busy || h <= 0}
            onClick={async () => {
              setBusy(true)
              await onSave(day, h, source, note)
              setBusy(false)
            }}
          >
            Bank Hours
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">The employee keeps these hours in the bank instead of being paid for them now, and uses them later for a full day or some hours.</p>
        <Field label="Day" htmlFor="bank-day">
          <SearchSelect id="bank-day" className={inputClass} value={day} onChange={(e) => setDay(e.target.value)}>
            {days.map((d) => (
              <option key={d} value={d}>
                {showDate(d, 'EEEE MMM d')}
              </option>
            ))}
          </SearchSelect>
        </Field>
        <Field label="Hours" htmlFor="bank-hours" hint="A full day or part of a day.">
          <input id="bank-hours" inputMode="decimal" className={inputClass} value={hours} onChange={(e) => setHours(e.target.value.replace(/[^0-9.]/g, ''))} />
        </Field>
        <fieldset>
          <legend className="mb-1 font-medium">From</legend>
          <label className="flex items-center gap-2">
            <input type="radio" name="bank-source" checked={source === 'regular'} onChange={() => setSource('regular')} />
            Regular hours (up to {showHours(maxRegular)} this week; the bank gets the same hours)
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="bank-source" checked={source === 'overtime'} disabled={maxOvertime <= 0} onChange={() => setSource('overtime')} />
            Overtime hours (up to {showHours(maxOvertime)} this week; the bank gets {credit}× the hours)
          </label>
        </fieldset>
        {h > 0 && <p>The bank balance goes up by {showHours(source === 'overtime' ? h * credit : h)} hours.</p>}
        <Field label="Note (optional)" htmlFor="bank-note">
          <input id="bank-note" className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
    </Modal>
  )
}
