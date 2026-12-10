// @permission-scope admin.timesheet_rules
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import AdminPageHeader from '../../components/admin/AdminPageHeader'
import { buttonClass, cardGridClass, Field, narrowInputClass, secondaryButtonClass, Switch } from '../../components/form'
import { confirmAction } from '../../lib/confirm'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { hfxTime, type TimesheetRules } from '../../lib/timers'
import { ACTION } from '../../lib/wording'
import SearchSelect from '../../components/SearchSelect'
import { useLiveReload } from '../../lib/live'

const card = 'space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm'
type PersonRule = {
  user_email: string
  shift_end: string | null
  lunch_start: string | null
  lunch_end: string | null
  idle_minutes: number | null
  exempt: boolean
  notes: string | null
  updated_by_name: string | null
}
type Person = { email: string; name: string }
type Status = { pg_cron: boolean; on: boolean; last_run: string | null }
const hm = (t: string | null) => (t ? t.slice(0, 5) : '')
const EMPTY = { user_email: '', shift_end: '', lunch_start: '', lunch_end: '', idle_minutes: '', exempt: false, notes: '' }

/** Admin → Timesheet Rules: when a running timer asks "Still working on …?" and pauses itself if nobody answers. */
export default function TimesheetRulesPage() {
  const [rules, setRules] = useState<TimesheetRules | null>(null)
  const [saved, setSaved] = useState('')
  const [people, setPeople] = useState<PersonRule[]>([])
  const [choices, setChoices] = useState<Person[]>([])
  const [status, setStatus] = useState<Status | null>(null)
  const [draft, setDraft] = useState(EMPTY)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    if (!supabase) return
    const [r, p, c, s] = await Promise.all([
      supabase.rpc('timesheet_rules'),
      supabase.from('timer_rule_people').select('*').order('user_email'),
      supabase.rpc('people_choices'),
      supabase.rpc('timekeeping_schedule_status'),
    ])
    if (r.error) return toast.error(friendlyError(r.error))
    setRules(r.data as TimesheetRules)
    setSaved(JSON.stringify(r.data))
    setPeople((p.data as PersonRule[] | null) ?? [])
    setChoices((c.data as Person[] | null) ?? [])
    setStatus((s.data as Status | null) ?? null)
  }, [])
  useLiveReload(['people_choices', 'timekeeping_schedule_status', 'timer_rule_people', 'timesheet_rules'], load, {
    dirty: saved !== '' && JSON.stringify(rules) !== saved,
    what: 'Timesheet rules',
  })
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  async function save() {
    if (!supabase || !rules) return
    setBusy(true)
    const { data, error } = await supabase.rpc('set_timesheet_rules', { p: rules })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    setRules(data as TimesheetRules)
    setSaved(JSON.stringify(data))
    toast.success('Timesheet rules saved.')
  }
  async function savePerson() {
    if (!supabase || !draft.user_email) return
    setBusy(true)
    const { error } = await supabase.rpc('set_timer_rule_person', { p_email: draft.user_email, p: draft })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    setDraft(EMPTY)
    load()
  }
  async function removePerson(email: string) {
    if (!supabase || !(await confirmAction('Use the company times for this person again?', { confirmLabel: ACTION.remove }))) return
    const { error } = await supabase.rpc('remove_timer_rule_person', { p_email: email })
    if (error) return toast.error(friendlyError(error))
    load()
  }
  async function schedule(on: boolean) {
    if (!supabase) return
    setBusy(true)
    const { data, error } = await supabase.rpc(on ? 'start_timekeeping_schedule' : 'stop_timekeeping_schedule')
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    setStatus(data as Status)
  }

  if (!rules) return <p className="text-sm text-slate-500">Loading…</p>
  const set = (patch: Partial<TimesheetRules>) => setRules({ ...rules, ...patch })
  const nameOf = (email: string) => choices.find((c) => c.email === email)?.name ?? email

  return (
    <div className={cardGridClass}>
      <AdminPageHeader title="Timesheet Rules">
        Card and task timers can be forgotten. When a timer is still running after the end of a shift, through lunch, or while the app has not been used for a while,
        the person is asked “Still working on …?” in the app and on their phone. Without an answer, the timer pauses automatically from that moment. People and their
        managers can correct paused time afterwards on My Timers, with a note.
      </AdminPageHeader>

      <section className={card} data-setting="timer-rules">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">Forgotten Timers</h2>
            <p className="text-slate-600">Times are Halifax time.</p>
          </div>
          <Switch checked={rules.checks_enabled} label="Ask about forgotten timers" onChange={(on) => set({ checks_enabled: on })} />
        </div>
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <Switch checked={rules.shift_check} label="End of shift" onChange={(on) => set({ shift_check: on })} />
            <label className="flex items-center gap-2">
              End of the shift
              <input type="time" className={`${narrowInputClass} w-32`} value={rules.shift_end} onChange={(e) => e.target.value && set({ shift_end: e.target.value })} />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Switch checked={rules.lunch_check} label="Lunch" onChange={(on) => set({ lunch_check: on })} />
            <label className="flex items-center gap-2">
              Lunch from
              <input type="time" className={`${narrowInputClass} w-32`} value={rules.lunch_start} onChange={(e) => e.target.value && set({ lunch_start: e.target.value })} />
            </label>
            <label className="flex items-center gap-2">
              to
              <input type="time" className={`${narrowInputClass} w-32`} value={rules.lunch_end} onChange={(e) => e.target.value && set({ lunch_end: e.target.value })} />
            </label>
            <span className="text-xs text-slate-500">Working days only.</span>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Switch checked={rules.idle_check} label="No activity in the app" onChange={(on) => set({ idle_check: on })} />
            <label className="flex items-center gap-2">
              No activity in the app for
              <input type="number" min={15} max={720} className={`${narrowInputClass} w-24`} value={rules.idle_minutes} onChange={(e) => set({ idle_minutes: Number(e.target.value) })} />
              minutes
            </label>
          </div>
          <label className="flex flex-wrap items-center gap-2">
            Pause automatically when there is no answer within
            <input type="number" min={5} max={120} className={`${narrowInputClass} w-24`} value={rules.answer_minutes} onChange={(e) => set({ answer_minutes: Number(e.target.value) })} />
            minutes
          </label>
        </div>
        <button type="button" className={buttonClass} onClick={save} disabled={busy || JSON.stringify(rules) === saved}>
          {busy ? ACTION.saving : ACTION.save}
        </button>
      </section>

      <section className={card} data-setting="timer-schedule">
        <h2 className="text-base font-semibold">Automatic Checks</h2>
        <p className="text-slate-600">
          A database job checks running timers every minute and sends the weekly summary emails. It needs the pg_cron extension (Supabase → Database → Extensions).
        </p>
        {status && (
          <p>
            Status:{' '}
            <strong>{!status.pg_cron ? 'pg_cron is not turned on' : status.on ? 'On' : 'Off'}</strong>
            {status.last_run && <span className="text-slate-500"> · last run {hfxTime(status.last_run)}</span>}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass} disabled={busy || !status?.pg_cron || status.on} onClick={() => schedule(true)}>
            Turn On Automatic Checks
          </button>
          <button type="button" className={secondaryButtonClass} disabled={busy || !status?.on} onClick={() => schedule(false)}>
            Turn Off
          </button>
        </div>
      </section>

      <section className={`${card} [column-span:all]`} data-setting="timer-people">
        <h2 className="text-base font-semibold">Different Times for Some People</h2>
        <p className="text-slate-600">For example someone on an early shift, or someone whose timers should never be checked. Empty boxes use the company times.</p>
        {people.length === 0 ? (
          <p className="text-slate-500">Everyone uses the company times.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[40rem] text-left">
              <thead className="text-xs text-slate-500">
                <tr>
                  <th className="py-1 pr-3">Person</th>
                  <th className="py-1 pr-3">End of shift</th>
                  <th className="py-1 pr-3">Lunch</th>
                  <th className="py-1 pr-3">No activity</th>
                  <th className="py-1 pr-3">Notes</th>
                  <th />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {people.map((p) => (
                  <tr key={p.user_email}>
                    <td className="py-1.5 pr-3 font-medium">{nameOf(p.user_email)}</td>
                    {p.exempt ? (
                      <td className="py-1.5 pr-3 text-slate-600" colSpan={3}>
                        Timers are never checked
                      </td>
                    ) : (
                      <>
                        <td className="py-1.5 pr-3">{hm(p.shift_end) || '–'}</td>
                        <td className="py-1.5 pr-3">{p.lunch_start ? `${hm(p.lunch_start)} – ${hm(p.lunch_end)}` : '–'}</td>
                        <td className="py-1.5 pr-3">{p.idle_minutes ? `${p.idle_minutes} min` : '–'}</td>
                      </>
                    )}
                    <td className="py-1.5 pr-3 text-slate-600">{p.notes}</td>
                    <td className="py-1.5 text-right whitespace-nowrap">
                      <button
                        type="button"
                        className="mr-3 text-xs underline"
                        onClick={() =>
                          setDraft({
                            user_email: p.user_email, shift_end: hm(p.shift_end), lunch_start: hm(p.lunch_start), lunch_end: hm(p.lunch_end),
                            idle_minutes: p.idle_minutes ? String(p.idle_minutes) : '', exempt: p.exempt, notes: p.notes ?? '',
                          })
                        }
                      >
                        {ACTION.edit}
                      </button>
                      <button type="button" className="text-xs text-red-700 underline" onClick={() => removePerson(p.user_email)}>
                        {ACTION.remove}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex flex-wrap items-end gap-3 rounded-md border border-slate-200 p-3">
          <Field label="Person" className="min-w-48 flex-1">
            <SearchSelect className={`${narrowInputClass} w-full`} value={draft.user_email} onChange={(e) => setDraft({ ...draft, user_email: e.target.value })}>
              <option value="">Select…</option>
              {choices.map((c) => (
                <option key={c.email} value={c.email}>
                  {c.name}
                </option>
              ))}
            </SearchSelect>
          </Field>
          <label className="flex items-center gap-2 pb-2">
            <input type="checkbox" checked={draft.exempt} onChange={(e) => setDraft({ ...draft, exempt: e.target.checked })} />
            Never check their timers
          </label>
          {!draft.exempt && (
            <>
              <Field label="End of shift">
                <input type="time" className={`${narrowInputClass} w-32`} value={draft.shift_end} onChange={(e) => setDraft({ ...draft, shift_end: e.target.value })} />
              </Field>
              <Field label="Lunch from">
                <input type="time" className={`${narrowInputClass} w-32`} value={draft.lunch_start} onChange={(e) => setDraft({ ...draft, lunch_start: e.target.value })} />
              </Field>
              <Field label="Lunch to">
                <input type="time" className={`${narrowInputClass} w-32`} value={draft.lunch_end} onChange={(e) => setDraft({ ...draft, lunch_end: e.target.value })} />
              </Field>
              <Field label="No activity (minutes)">
                <input type="number" min={15} max={720} className={`${narrowInputClass} w-28`} value={draft.idle_minutes} onChange={(e) => setDraft({ ...draft, idle_minutes: e.target.value })} />
              </Field>
            </>
          )}
          <Field label="Notes" className="min-w-48 flex-1">
            <input className={`${narrowInputClass} w-full`} maxLength={300} value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} />
          </Field>
          <button type="button" className={secondaryButtonClass} disabled={busy || !draft.user_email} onClick={savePerson}>
            {ACTION.save}
          </button>
        </div>
      </section>
    </div>
  )
}
