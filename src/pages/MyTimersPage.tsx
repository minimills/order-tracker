import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../components/Can'
import { buttonClass, Field, inputClass, Modal, narrowInputClass, secondaryButtonClass, Section } from '../components/form'
import PrintButton from '../components/print/PrintButton'
import { useAuth } from '../lib/auth'
import { addDaysISO, mondayOf, showDate, todayISO } from '../lib/dates'
import { friendlyError } from '../lib/format'
import { supabase } from '../lib/supabase'
import {
  AUTO_REASON_TEXT,
  clock,
  fromLocalInput,
  hfxTime,
  hoursText,
  REASON_TEXT,
  timerName,
  toLocalInput,
  type RunningTimer,
  type TimerCheck,
  type TimerPause,
} from '../lib/timers'
import { ACTION } from '../lib/wording'
import SearchSelect from '../components/SearchSelect'
import { useLiveReload } from '../lib/live'

type Person = { email: string; name: string; own: boolean }
type TimeRow = {
  day: string
  card_id: string
  item_id: string | null
  board_name: string
  card_title: string
  task: string | null
  hours: number
}
type Change = {
  id: string
  action: 'changed' | 'removed' | 'added'
  old_paused_at: string | null
  old_resumed_at: string | null
  new_paused_at: string | null
  new_resumed_at: string | null
  note: string
  changed_by_name: string | null
  changed_at: string
}

const span = (from: string, to: string | null) => `${showDate(toLocalInput(from).slice(0, 10), 'EEE, MMM d')} ${hfxTime(from)} – ${to ? hfxTime(to) : 'still paused'}`

/** My Timers: running timers, "Still working?" questions, time per day, pauses and their corrections (own, or of the people a manager looks after). */
export default function MyTimersPage() {
  const { session } = useAuth()
  const me = session?.user.email?.toLowerCase() ?? ''
  const [params, setParams] = useSearchParams()
  const week = mondayOf(params.get('week') || todayISO())
  const who = params.get('person') || me
  const own = who === me
  const [people, setPeople] = useState<Person[]>([])
  const [running, setRunning] = useState<RunningTimer[]>([])
  const [checks, setChecks] = useState<TimerCheck[]>([])
  const [time, setTime] = useState<TimeRow[] | null>(null)
  const [pauses, setPauses] = useState<TimerPause[]>([])
  const [history, setHistory] = useState<Change[]>([])
  const [correcting, setCorrecting] = useState<{
    pause: TimerPause
    from: string
    to: string
    note: string
    remove: boolean
  } | null>(null)
  const [adding, setAdding] = useState<{
    timer: string
    from: string
    to: string
    note: string
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [loadedAt, setLoadedAt] = useState(() => Date.now())
  const [now, setNow] = useState(() => Date.now())

  const load = useCallback(async () => {
    if (!supabase || !who) return
    const [p, r, c, t, z, h] = await Promise.all([
      supabase.rpc('timer_people'),
      own ? supabase.rpc('my_running_timers') : Promise.resolve({ data: [] }),
      own ? supabase.rpc('my_timer_checks') : Promise.resolve({ data: [] }),
      supabase.rpc('timer_time', {
        p_email: who,
        p_from: week,
        p_to: addDaysISO(week, 6),
      }),
      supabase.rpc('timer_pauses', {
        p_email: who,
        p_from: week,
        p_to: addDaysISO(week, 6),
      }),
      supabase.rpc('timer_pause_history', { p_email: who, p_limit: 50 }),
    ])
    if (t.error) return toast.error(friendlyError(t.error))
    setPeople((p.data as Person[] | null) ?? [])
    setRunning((r.data as RunningTimer[] | null) ?? [])
    setChecks((c.data as TimerCheck[] | null) ?? [])
    setTime((t.data as TimeRow[] | null) ?? [])
    setPauses((z.data as TimerPause[] | null) ?? [])
    setHistory((h.data as Change[] | null) ?? [])
    setLoadedAt(Date.now())
  }, [who, own, week])
  useLiveReload(['my_running_timers', 'my_timer_checks', 'timer_pause_history', 'timer_pauses', 'timer_people', 'timer_time'], load)
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
    const tick = window.setInterval(() => setNow(Date.now()), 1000)
    window.addEventListener('timers-changed', load)
    return () => {
      window.clearInterval(tick)
      window.removeEventListener('timers-changed', load)
    }
  }, [load])

  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDaysISO(week, i)), [week])
  const timers = useMemo(() => {
    const m = new Map<string, TimeRow & { total: number; byDay: Record<string, number> }>()
    for (const r of time ?? []) {
      const k = `${r.card_id}:${r.item_id ?? ''}`
      const x = m.get(k) ?? { ...r, total: 0, byDay: {} }
      x.total += Number(r.hours)
      x.byDay[r.day] = (x.byDay[r.day] ?? 0) + Number(r.hours)
      m.set(k, x)
    }
    return [...m.values()].sort((a, b) => b.total - a.total)
  }, [time])
  const dayTotal = (d: string) => (time ?? []).filter((r) => r.day === d).reduce((s, r) => s + Number(r.hours), 0)
  const weekTotal = (time ?? []).reduce((s, r) => s + Number(r.hours), 0)
  const setParam = (k: string, v: string | null) => {
    const n = new URLSearchParams(params)
    if (v) n.set(k, v)
    else n.delete(k)
    setParams(n, { replace: true })
  }

  async function answer(c: TimerCheck, kind: 'still_working' | 'paused', at?: string) {
    if (!supabase) return
    setBusy(true)
    const { error } = await supabase.rpc('answer_timer_check', {
      p_check: c.id,
      p_answer: kind,
      p_at: at ?? null,
    })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    window.dispatchEvent(new Event('timers-changed'))
  }
  async function saveCorrection() {
    if (!supabase || !correcting) return
    setBusy(true)
    const { error } = await supabase.rpc('correct_timer_pause', {
      p_pause: correcting.pause.id,
      p_paused_at: correcting.remove ? null : fromLocalInput(correcting.from),
      p_resumed_at: correcting.remove ? null : fromLocalInput(correcting.to),
      p_note: correcting.note,
      p_remove: correcting.remove,
    })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success(correcting.remove ? 'The pause is removed; that time counts as worked.' : 'The paused time is corrected.')
    setCorrecting(null)
    window.dispatchEvent(new Event('timers-changed'))
  }
  async function savePause() {
    if (!supabase || !adding) return
    const [card, item] = adding.timer.split(':')
    setBusy(true)
    const { error } = await supabase.rpc('add_timer_pause', {
      p_card: card,
      p_item: item || null,
      p_from: fromLocalInput(adding.from),
      p_to: fromLocalInput(adding.to),
      p_note: adding.note,
    })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('The pause is added; that time no longer counts as worked.')
    setAdding(null)
    window.dispatchEvent(new Event('timers-changed'))
  }

  const highlightCheck = params.get('check')
  const highlightPause = params.get('pause')
  const openChecks = checks.filter((c) => c.open)
  const recentAuto = checks.filter((c) => c.auto_paused_at)
  const elapsed = (now - loadedAt) / 1000
  const name = people.find((p) => p.email === who)?.name ?? who

  return (
    <Can permission="timers">
      <div className="space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h1 className="text-2xl font-semibold">{own ? 'My Timers' : `Timers of ${name}`}</h1>
              <Can permission="timers.print">
                <PrintButton title={own ? 'My Timers' : `Timers of ${name}`} subtitle={`Week of ${showDate(week)}`} />
              </Can>
            </div>
            <p className="mt-1 text-sm text-slate-600">
              Time on card and task timers. Only one timer runs at a time unless you are allowed more; starting another task pauses the one before.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {people.length > 1 && (
              <Can anyOf={['timers.team', 'timers.correct']}>
                <SearchSelect
                  aria-label="Whose timers"
                  className={`${narrowInputClass} w-48`}
                  value={who}
                  onChange={(e) => setParam('person', e.target.value === me ? null : e.target.value)}
                >
                  {people.map((p) => (
                    <option key={p.email} value={p.email}>
                      {p.own ? `${p.name} (me)` : p.name}
                    </option>
                  ))}
                </SearchSelect>
              </Can>
            )}
            <Can anyOf={['timers', 'timers.correct']}>
              <button type="button" className={secondaryButtonClass} aria-label="Previous week" onClick={() => setParam('week', addDaysISO(week, -7))}>
                ←
              </button>
              <input
                type="date"
                aria-label="Week"
                className={`${narrowInputClass} w-40`}
                value={week}
                onChange={(e) => e.target.value && setParam('week', mondayOf(e.target.value))}
              />
              <button type="button" className={secondaryButtonClass} aria-label="Next week" onClick={() => setParam('week', addDaysISO(week, 7))}>
                →
              </button>
            </Can>
          </div>
        </div>

        {own && openChecks.length > 0 && (
          <Section title="Still Working?">
            <ul className="space-y-3 text-sm">
              {openChecks.map((c) => (
                <li key={c.id} className={`rounded-md border p-3 ${highlightCheck === c.id ? 'border-amber-500 bg-amber-50' : 'border-amber-200'}`}>
                  <p className="font-medium">Still working on {c.task_text}?</p>
                  <p className="text-slate-600">
                    Running {REASON_TEXT[c.reason]} (since {hfxTime(c.reason_at)}); without an answer it pauses automatically at {hfxTime(c.answer_by)}</p>
                  <Can anyOf={['timers', 'timers.bar']}>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button type="button" className={buttonClass} disabled={busy} onClick={() => answer(c, 'still_working')}>
                        Yes, Still Working
                      </button>
                      <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => answer(c, 'paused')}>
                        Pause Now
                      </button>
                      <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => answer(c, 'paused', c.reason_at)}>
                        I Stopped at {hfxTime(c.reason_at)}
                      </button>
                    </div>
                  </Can>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {own && (
          <Section title="Running Now">
            {running.length === 0 ? (
              <p className="text-sm text-slate-500">No timer is running.</p>
            ) : (
              <ul className="divide-y divide-slate-100 text-sm">
                {running.map((t) => (
                  <li key={`${t.card_id}:${t.item_id ?? ''}`} className="flex flex-wrap items-center gap-3 py-2">
                    <span className="font-mono text-base tabular-nums">{clock(t.active_seconds + elapsed)}</span>
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">{timerName(t)}</p>
                      <p className="text-xs text-slate-500">
                        {t.board_name} · running since {hfxTime(t.running_since)}
                      </p>
                    </div>
                    <Link to={`/boards/${t.board_id}?card=${t.card_id}`} className="text-xs underline">
                      Open Card
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        )}

        <Section title={`Time, Week of ${showDate(week, 'MMM d')}`} aside={<span className="text-sm font-semibold">{hoursText(weekTotal)}</span>}>
          {time === null ? (
            <p className="text-sm text-slate-500">Loading…</p>
          ) : timers.length === 0 ? (
            <p className="text-sm text-slate-500">No time on timers this week.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[44rem] text-left text-sm">
                <thead className="text-xs text-slate-500">
                  <tr>
                    <th className="py-1 pr-3">Card or task</th>
                    {days.map((d) => (
                      <th key={d} className="py-1 pr-2 text-right">
                        {showDate(d, 'EEE d')}
                      </th>
                    ))}
                    <th className="py-1 text-right">Week</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {timers.map((t) => (
                    <tr key={`${t.card_id}:${t.item_id ?? ''}`}>
                      <td className="py-1.5 pr-3">
                        <span className="font-medium">{timerName(t)}</span>
                        <span className="block text-xs text-slate-500">{t.board_name}</span>
                      </td>
                      {days.map((d) => (
                        <td key={d} className="py-1.5 pr-2 text-right whitespace-nowrap tabular-nums">
                          {t.byDay[d] ? hoursText(t.byDay[d]) : ''}
                        </td>
                      ))}
                      <td className="py-1.5 text-right font-medium whitespace-nowrap tabular-nums">{hoursText(t.total)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t border-slate-300 font-semibold">
                  <tr>
                    <td className="py-1.5 pr-3">Total</td>
                    {days.map((d) => (
                      <td key={d} className="py-1.5 pr-2 text-right whitespace-nowrap tabular-nums">
                        {dayTotal(d) ? hoursText(dayTotal(d)) : ''}
                      </td>
                    ))}
                    <td className="py-1.5 text-right tabular-nums">{hoursText(weekTotal)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </Section>

        <Section
          title="Pauses"
          aside={
            timers.length > 0 && (
              <Can anyOf={['timers', 'timers.correct']} level="edit">
                <button
                  type="button"
                  className={secondaryButtonClass}
                  onClick={() =>
                    setAdding({
                      timer: `${timers[0].card_id}:${timers[0].item_id ?? ''}`,
                      from: '',
                      to: '',
                      note: '',
                    })
                  }
                >
                  Add a Pause
                </button>
              </Can>
            )
          }
        >
          {own && recentAuto.length > 0 && (
            <p className="mb-3 rounded-md bg-amber-50 p-2 text-sm text-amber-900">
              {recentAuto.length} timer
              {recentAuto.length === 1 ? ' was' : 's were'} paused automatically in the last week because nobody answered “Still working?”. If you were still working,
              correct the pause below.
            </p>
          )}
          {pauses.length === 0 ? (
            <p className="text-sm text-slate-500">No pauses this week.</p>
          ) : (
            <ul className="divide-y divide-slate-100 text-sm">
              {pauses.map((p) => (
                <li key={p.id} className={`flex flex-wrap items-start gap-3 py-2 ${highlightPause === p.id ? 'rounded-md bg-amber-50 px-2' : ''}`}>
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{span(p.paused_at, p.resumed_at)}</p>
                    <p className="text-slate-700">{timerName(p)}</p>
                    <p className="text-xs text-slate-500">
                      {p.auto_reason ? AUTO_REASON_TEXT[p.auto_reason] : `Paused by ${p.paused_by_name ?? 'someone'}`}
                      {p.note && ` · ${p.note}`}
                      {p.changes > 0 && ` · corrected ${p.changes} time${p.changes === 1 ? '' : 's'}`}
                    </p>
                  </div>
                  {p.can_correct && (
                    <Can anyOf={['timers', 'timers.correct']} level="edit">
                      <button
                        type="button"
                        className={secondaryButtonClass}
                        onClick={() =>
                          setCorrecting({
                            pause: p,
                            from: toLocalInput(p.paused_at),
                            to: toLocalInput(p.resumed_at),
                            note: '',
                            remove: false,
                          })
                        }
                      >
                        Correct
                      </button>
                    </Can>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>

        {history.length > 0 && (
          <Section title="Corrections">
            <ul className="space-y-1 text-sm">
              {history.map((h) => (
                <li key={h.id}>
                  <span className="text-slate-500">
                    {showDate(toLocalInput(h.changed_at).slice(0, 10), 'MMM d')}, {hfxTime(h.changed_at)}:
                  </span>{' '}
                  {h.changed_by_name ?? 'Someone'}{' '}
                  {h.action === 'removed'
                    ? `removed the pause ${span(h.old_paused_at!, h.old_resumed_at)}`
                    : h.action === 'added'
                      ? `added a pause ${span(h.new_paused_at!, h.new_resumed_at)}`
                      : `changed a pause from ${span(h.old_paused_at!, h.old_resumed_at)} to ${span(h.new_paused_at!, h.new_resumed_at)}`}
                  <span className="text-slate-500"> – {h.note}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {correcting && (
          <Can anyOf={['timers', 'timers.correct']} level="edit">
            <Modal
              title="Correct Paused Time"
              onClose={() => setCorrecting(null)}
              busy={busy}
              footer={
                <>
                  <button type="button" className={secondaryButtonClass} onClick={() => setCorrecting(null)}>
                    {ACTION.cancel}
                  </button>
                  <button type="button" className={buttonClass} disabled={busy || correcting.note.trim().length < 3} onClick={saveCorrection}>
                    {busy ? ACTION.saving : ACTION.save}
                  </button>
                </>
              }
            >
              <div className="space-y-3 text-sm">
                <p className="text-slate-600">{timerName(correcting.pause)}. Times are Halifax time. The note is kept with the change.</p>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={correcting.remove} onChange={(e) => setCorrecting({ ...correcting, remove: e.target.checked })} />
                  Remove this pause (the time counts as worked)
                </label>
                {!correcting.remove && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Paused at" htmlFor="pause-from">
                      <input
                        id="pause-from"
                        type="datetime-local"
                        className={inputClass}
                        value={correcting.from}
                        onChange={(e) => setCorrecting({ ...correcting, from: e.target.value })}
                      />
                    </Field>
                    <Field label="Work started again" htmlFor="pause-to" hint={correcting.pause.resumed_at ? undefined : 'Empty while the timer is still paused.'}>
                      <input
                        id="pause-to"
                        type="datetime-local"
                        className={inputClass}
                        value={correcting.to}
                        onChange={(e) => setCorrecting({ ...correcting, to: e.target.value })}
                      />
                    </Field>
                  </div>
                )}
                <Field label="Note" htmlFor="pause-note" hint="Required, for example “I was still welding until 5:15”.">
                  <input
                    id="pause-note"
                    className={inputClass}
                    maxLength={500}
                    value={correcting.note}
                    onChange={(e) => setCorrecting({ ...correcting, note: e.target.value })}
                  />
                </Field>
              </div>
            </Modal>
          </Can>
        )}

        {adding && (
          <Can anyOf={['timers', 'timers.correct']} level="edit">
            <Modal
              title="Add a Pause"
              onClose={() => setAdding(null)}
              busy={busy}
              footer={
                <>
                  <button type="button" className={secondaryButtonClass} onClick={() => setAdding(null)}>
                    {ACTION.cancel}
                  </button>
                  <button type="button" className={buttonClass} disabled={busy || !adding.from || !adding.to || adding.note.trim().length < 3} onClick={savePause}>
                    {ACTION.add}
                  </button>
                </>
              }
            >
              <div className="space-y-3 text-sm">
                <p className="text-slate-600">For time that was not worked while a timer ran, for example a lunch that was not paused. Times are Halifax time.</p>
                <Field label="Timer" htmlFor="add-timer">
                  <SearchSelect id="add-timer" className={inputClass} value={adding.timer} onChange={(e) => setAdding({ ...adding, timer: e.target.value })}>
                    {timers.map((t) => (
                      <option key={`${t.card_id}:${t.item_id ?? ''}`} value={`${t.card_id}:${t.item_id ?? ''}`}>
                        {timerName(t)}
                      </option>
                    ))}
                  </SearchSelect>
                </Field>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="From" htmlFor="add-from">
                    <input
                      id="add-from"
                      type="datetime-local"
                      className={inputClass}
                      value={adding.from}
                      onChange={(e) => setAdding({ ...adding, from: e.target.value })}
                    />
                  </Field>
                  <Field label="To" htmlFor="add-to">
                    <input id="add-to" type="datetime-local" className={inputClass} value={adding.to} onChange={(e) => setAdding({ ...adding, to: e.target.value })} />
                  </Field>
                </div>
                <Field label="Note" htmlFor="add-note" hint="Required.">
                  <input id="add-note" className={inputClass} maxLength={500} value={adding.note} onChange={(e) => setAdding({ ...adding, note: e.target.value })} />
                </Field>
              </div>
            </Modal>
          </Can>
        )}
      </div>
    </Can>
  )
}
