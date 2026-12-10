import { useCallback, useEffect, useMemo, useState, type DragEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../components/Can'
import { buttonClass, narrowInputClass, secondaryButtonClass, Section } from '../components/form'
import PrintButton from '../components/print/PrintButton'
import { useAuth } from '../lib/auth'
import { confirmAction } from '../lib/confirm'
import { addDaysISO, mondayOf, showDate, todayISO } from '../lib/dates'
import { friendlyError } from '../lib/format'
import { supabase } from '../lib/supabase'
import { hoursText } from '../lib/timers'
import { ACTION } from '../lib/wording'
import SearchSelect from '../components/SearchSelect'
import { useLiveReload } from '../lib/live'

type PlanItem = {
  id: string
  day: string | null
  card_id: string | null
  item_id: string | null
  title: string
  est_hours: number | null
  sort_order: number
  board_id: string | null
  board_name: string | null
  card_title: string | null
  task: string | null
  due_date: string | null
  done: boolean
  finished_at: string | null
  carried_from: string | null
  carried_to: string | null
  actual: number | null
}
type Plan = {
  week_start: string
  email: string
  name: string
  own: boolean
  items: PlanItem[]
  days: { date: string; planned: number; actual: number }[]
  unscheduled_planned: number
  other: {
    card_id: string
    item_id: string | null
    card_title: string
    task: string | null
    board_name: string
    hours: number
  }[]
}
type Candidate = {
  card_id: string
  item_id: string | null
  card_title: string
  task: string | null
  board_id: string
  board_name: string
  due_date: string | null
  started: boolean
  running: boolean
}
type Person = { email: string; name: string; own: boolean }
type Drag = { kind: 'candidate'; card_id: string; item_id: string | null } | { kind: 'item'; id: string }

const UNSCHEDULED = 'none'
const key = (c: { card_id: string | null; item_id: string | null }) => `${c.card_id}:${c.item_id ?? ''}`

/** A bar of planned against actual hours. */
/* @layout-helper */
function Bar({ planned, actual }: { planned: number; actual: number }) {
  const max = Math.max(planned, actual, 1)
  return (
    <div className="space-y-0.5" aria-hidden="true">
      <div className="h-1.5 rounded-full bg-slate-100">
        <div className="h-1.5 rounded-full bg-slate-400" style={{ width: `${(planned / max) * 100}%` }} />
      </div>
      <div className="h-1.5 rounded-full bg-slate-100">
        <div className={`h-1.5 rounded-full ${actual > planned && planned > 0 ? 'bg-amber-500' : 'bg-blue-600'}`} style={{ width: `${(actual / max) * 100}%` }} />
      </div>
    </div>
  )
}

/** Weekly Plan: drag your cards and tasks into days with estimated hours; planned against actual (timers) as the week goes; carry what is not finished. */
export default function WeekPlanPage() {
  const { session } = useAuth()
  const me = session?.user.email?.toLowerCase() ?? ''
  const [params, setParams] = useSearchParams()
  const week = mondayOf(params.get('week') || todayISO())
  const who = params.get('person') || me
  const [plan, setPlan] = useState<Plan | null>(null)
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [people, setPeople] = useState<Person[]>([])
  const [newTitle, setNewTitle] = useState('')
  const [drag, setDrag] = useState<Drag | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    if (!supabase || !who) return
    const [p, c, pp] = await Promise.all([
      supabase.rpc('week_plan', { p_week: week, p_email: who }),
      who === me ? supabase.rpc('plan_candidates') : Promise.resolve({ data: [] }),
      supabase.rpc('plan_people'),
    ])
    if (p.error) return toast.error(friendlyError(p.error))
    setPlan(p.data as Plan)
    setCandidates((c.data as Candidate[] | null) ?? [])
    setPeople((pp.data as Person[] | null) ?? [])
  }, [week, who, me])
  useLiveReload(['plan_candidates', 'plan_people', 'week_plan'], load)
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
    window.addEventListener('timers-changed', load)
    return () => window.removeEventListener('timers-changed', load)
  }, [load])

  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDaysISO(week, i)), [week])
  const own = plan?.own ?? who === me
  const items = plan?.items ?? []
  const planned = new Set(items.filter((i) => i.card_id).map(key))
  const toPlan = candidates.filter((c) => !planned.has(key(c)))
  const totalPlanned = items.reduce((s, i) => s + Number(i.est_hours ?? 0), 0)
  const totalActual = (plan?.days ?? []).reduce((s, d) => s + Number(d.actual), 0)
  const unfinished = items.filter((i) => !i.done && !i.carried_to)
  const setParam = (k: string, v: string | null) => {
    const n = new URLSearchParams(params)
    if (v) n.set(k, v)
    else n.delete(k)
    setParams(n, { replace: true })
  }

  async function call(fn: () => PromiseLike<{ error: { message: string } | null }>) {
    setBusy(true)
    const { error } = await fn()
    setBusy(false)
    if (error) {
      toast.error(friendlyError(error))
      return false
    }
    return true
  }
  const placeCandidate = (c: { card_id: string; item_id: string | null }, day: string | null) =>
    call(() =>
      supabase!.rpc('save_plan_item', {
        p: { card_id: c.card_id, item_id: c.item_id, day, week_start: week },
      }),
    ).then((ok) => void (ok && load()))
  const moveItem = (id: string, day: string | null) => call(() => supabase!.rpc('save_plan_item', { p: { id, day, week_start: week } }))
  const setEstimate = (it: PlanItem, value: string) => {
    const v = value.trim() === '' ? null : Number(value)
    if (v !== null && (Number.isNaN(v) || v < 0 || v > 24)) return toast.error('Estimated hours must be between 0 and 24.')
    if (v === (it.est_hours == null ? null : Number(it.est_hours))) return
    call(() => supabase!.rpc('save_plan_item', { p: { id: it.id, est_hours: v } })).then((ok) => void (ok && load()))
  }
  async function addOwn() {
    if (!newTitle.trim()) return
    if (
      await call(() =>
        supabase!.rpc('save_plan_item', {
          p: { title: newTitle.trim(), week_start: week, day: null },
        }),
      )
    ) {
      setNewTitle('')
      load()
    }
  }
  async function remove(it: PlanItem) {
    if (await call(() => supabase!.rpc('remove_plan_item', { p_id: it.id }))) load()
  }
  async function carry() {
    if (
      !(await confirmAction(
        `Carry the ${unfinished.length} unfinished item${unfinished.length === 1 ? '' : 's'} to the week of ${showDate(addDaysISO(week, 7), 'MMM d')}?`,
        { confirmLabel: 'Carry Over' },
      ))
    )
      return
    setBusy(true)
    const { data, error } = await supabase!.rpc('carry_week_plan', {
      p_week: week,
    })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success(`${data} item${data === 1 ? '' : 's'} carried to next week (Not Scheduled Yet).`)
    load()
  }

  async function drop(e: DragEvent, day: string | null, beforeId?: string) {
    e.preventDefault()
    e.stopPropagation()
    setOver(null)
    const d = drag
    setDrag(null)
    if (!d || !own) return
    if (d.kind === 'candidate') return placeCandidate(d, day)
    const it = items.find((x) => x.id === d.id)
    if (!it) return
    if (it.day !== day && !(await moveItem(it.id, day))) return load()
    const col = items.filter((x) => x.day === day && x.id !== it.id).map((x) => x.id)
    const at = beforeId ? col.indexOf(beforeId) : -1
    col.splice(at < 0 ? col.length : at, 0, it.id)
    await call(() => supabase!.rpc('reorder_plan_items', { p_ids: col }))
    load()
  }
  const dropZone = (id: string, day: string | null) =>
    own
      ? {
          onDragOver: (e: DragEvent) => {
            e.preventDefault()
            setOver(id)
          },
          onDragLeave: () => setOver((o) => (o === id ? null : o)),
          onDrop: (e: DragEvent) => drop(e, day),
        }
      : {}

  /* @rendered-inside-can */
  const itemCard = (it: PlanItem) => (
    <li
      key={it.id}
      draggable={own}
      onDragStart={() => setDrag({ kind: 'item', id: it.id })}
      onDragEnd={() => setDrag(null)}
      onDragOver={(e) => own && e.preventDefault()}
      onDrop={(e) => drop(e, it.day, it.id)}
      className={`space-y-1 rounded-md border bg-white p-2 text-sm shadow-sm ${it.done ? 'border-emerald-200' : 'border-slate-200'} ${own ? 'cursor-grab' : ''}`}
    >
      <div className="flex items-start gap-1.5">
        {!it.card_id && own ? (
          <Can permission="plan.edit" level="edit">
            <input
              type="checkbox"
              className="mt-1"
              aria-label={it.done ? ACTION.markIncomplete : ACTION.markComplete}
              checked={it.done}
              onChange={(e) =>
                call(() =>
                  supabase!.rpc('set_plan_item_done', {
                    p_id: it.id,
                    p_done: e.target.checked,
                  }),
                ).then((ok) => void (ok && load()))
              }
            />
          </Can>
        ) : (
          it.done && (
            <span className="mt-0.5 text-emerald-700" aria-label="Completed">
              ✓
            </span>
          )
        )}
        <div className="min-w-0 flex-1">
          {it.card_id && it.board_id ? (
            <Link to={`/boards/${it.board_id}?card=${it.card_id}`} className={`break-words hover:underline ${it.done ? 'text-slate-500 line-through' : 'font-medium'}`}>
              {it.task ?? it.title}
            </Link>
          ) : (
            <span className={`break-words ${it.done ? 'text-slate-500 line-through' : 'font-medium'}`}>{it.title}</span>
          )}
          {it.task && <span className="block truncate text-xs text-slate-500">{it.card_title}</span>}
          {it.board_name && <span className="block truncate text-xs text-slate-500">{it.board_name}</span>}
          {it.carried_from && <span className="block text-xs text-slate-500">Carried from last week</span>}
          {it.carried_to && <span className="block text-xs text-slate-500">Carried to next week</span>}
        </div>
        {own && (
          <Can permission="plan.edit" level="edit">
            <button type="button" aria-label={`Remove ${it.title} from the plan`} className="text-slate-400 hover:text-red-700" onClick={() => remove(it)}>
              ✕
            </button>
          </Can>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
        {own ? (
          <Can permission="plan.edit" level="edit">
            <label className="flex items-center gap-1">
              Estimate
              <input
                key={`${it.id}:${it.est_hours}`}
                type="number"
                min={0}
                max={24}
                step={0.25}
                defaultValue={it.est_hours ?? ''}
                className="w-16 rounded border border-slate-300 px-1 py-0.5"
                onBlur={(e) => setEstimate(it, e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              />
              h
            </label>
          </Can>
        ) : (
          <span>Estimate {hoursText(it.est_hours)}</span>
        )}
        {it.card_id && <span className={Number(it.actual) > Number(it.est_hours ?? Infinity) ? 'text-amber-700' : ''}>Actual {hoursText(it.actual ?? 0)}</span>}
        {it.due_date && <span>Due {showDate(it.due_date, 'MMM d')}</span>}
      </div>
      {own && (
        <Can permission="plan.edit" level="edit">
          <SearchSelect
            aria-label="Move to day"
            className="w-full rounded border border-slate-300 bg-white px-1 py-0.5 text-xs md:hidden"
            value={it.day ?? UNSCHEDULED}
            onChange={(e) => moveItem(it.id, e.target.value === UNSCHEDULED ? null : e.target.value).then(() => load())}
          >
            <option value={UNSCHEDULED}>Not scheduled yet</option>
            {days.map((d) => (
              <option key={d} value={d}>
                {showDate(d, 'EEEE, MMM d')}
              </option>
            ))}
          </SearchSelect>
        </Can>
      )}
    </li>
  )

  /* @rendered-inside-can */
  const column = (day: string | null) => {
    const id = day ?? UNSCHEDULED
    const list = items.filter((i) => i.day === day)
    const d = plan?.days.find((x) => x.date === day)
    const today = day === todayISO()
    return (
      <div
        key={id}
        {...dropZone(id, day)}
        data-print-section={day ? showDate(day, 'EEEE, MMM d') : 'Not Scheduled Yet'}
        className={`flex min-w-0 flex-col gap-2 rounded-lg border p-2 ${over === id ? 'border-blue-500 bg-blue-50' : today ? 'border-blue-300 bg-blue-50/40' : 'border-slate-200 bg-slate-50'}`}
      >
        <div>
          <p className="text-sm font-semibold">{day ? showDate(day, 'EEE, MMM d') : 'Not Scheduled Yet'}</p>
          {day && d ? (
            <>
              <p className="text-xs text-slate-600">
                Planned {hoursText(Number(d.planned))} · Actual {hoursText(Number(d.actual))}
              </p>
              <Bar planned={Number(d.planned)} actual={Number(d.actual)} />
            </>
          ) : (
            <p className="text-xs text-slate-600">Planned {hoursText(Number(plan?.unscheduled_planned ?? 0))}</p>
          )}
        </div>
        <ul className="flex min-h-12 flex-col gap-2">{list.map(itemCard)}</ul>
      </div>
    )
  }

  return (
    <Can permission="plan">
      <div className="space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h1 className="text-2xl font-semibold">{own ? 'Weekly Plan' : `Weekly Plan of ${plan?.name ?? who}`}</h1>
              <Can permission="plan.print">
                <PrintButton title={own ? 'Weekly Plan' : `Weekly Plan of ${plan?.name ?? who}`} subtitle={`Week of ${showDate(week)}`} />
              </Can>
            </div>
            <p className="mt-1 text-sm text-slate-600">
              {own
                ? 'Drag your cards and tasks into the days you plan to do them and give each an estimate. Actual hours come from your timers.'
                : 'Planned and actual hours of this person. Only they can change their plan.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {people.length > 1 && (
              <Can anyOf={['plan.team', 'plan.edit']}>
                <SearchSelect
                  aria-label="Whose plan"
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
            <Can anyOf={['plan.edit', 'plan.team']}>
              <button type="button" className={secondaryButtonClass} aria-label="Previous week" onClick={() => setParam('week', addDaysISO(week, -7))}>
                ←
              </button>
              <button type="button" className={secondaryButtonClass} onClick={() => setParam('week', null)}>
                This Week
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

        {!plan ? (
          <p className="text-sm text-slate-500">Loading…</p>
        ) : (
          <>
            <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr))]" data-print-section="Summary">
              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <p className="text-xs text-slate-500">Planned</p>
                <p className="text-xl font-semibold">{hoursText(totalPlanned)}</p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <p className="text-xs text-slate-500">Actual (timers)</p>
                <p className="text-xl font-semibold">{hoursText(totalActual)}</p>
                <Bar planned={totalPlanned} actual={totalActual} />
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <p className="text-xs text-slate-500">Completed</p>
                <p className="text-xl font-semibold">
                  {items.filter((i) => i.done).length} of {items.length}
                </p>
              </div>
              {own && unfinished.length > 0 && (
                <Can permission="plan.edit" level="edit">
                  <div className="flex items-center rounded-lg border border-slate-200 bg-white p-3">
                    <button type="button" className={buttonClass} disabled={busy} onClick={carry}>
                      Carry Unfinished to Next Week ({unfinished.length})
                    </button>
                  </div>
                </Can>
              )}
            </div>

            <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
              {own && (
                <Section title="To Plan">
                  <p className="mb-2 text-xs text-slate-500">Your open cards and tasks. Drag one into a day, or choose the day below it.</p>
                  {toPlan.length === 0 ? (
                    <p className="text-sm text-slate-500">Everything assigned to you is in this week’s plan.</p>
                  ) : (
                    <ul className="space-y-2">
                      {toPlan.map((c) => (
                        <li
                          key={key(c)}
                          draggable
                          onDragStart={() =>
                            setDrag({
                              kind: 'candidate',
                              card_id: c.card_id,
                              item_id: c.item_id,
                            })
                          }
                          onDragEnd={() => setDrag(null)}
                          className="cursor-grab space-y-1 rounded-md border border-slate-200 bg-white p-2 text-sm"
                        >
                          <p className="font-medium break-words">{c.task ?? c.card_title}</p>
                          <p className="truncate text-xs text-slate-500">
                            {c.task ? `${c.card_title} · ` : ''}
                            {c.board_name}
                            {c.due_date ? ` · due ${showDate(c.due_date, 'MMM d')}` : ''}
                            {c.running ? ' · running' : ''}
                          </p>
                          <Can permission="plan.edit" level="edit">
                            <SearchSelect
                              aria-label="Plan for"
                              className="w-full rounded border border-slate-300 bg-white px-1 py-0.5 text-xs"
                              value=""
                              onChange={(e) => e.target.value && placeCandidate(c, e.target.value === UNSCHEDULED ? null : e.target.value)}
                            >
                              <option value="">Plan for…</option>
                              <option value={UNSCHEDULED}>This week, no day yet</option>
                              {days.map((d) => (
                                <option key={d} value={d}>
                                  {showDate(d, 'EEEE, MMM d')}
                                </option>
                              ))}
                            </SearchSelect>
                          </Can>
                        </li>
                      ))}
                    </ul>
                  )}
                  <Can permission="plan.edit" level="edit">
                    <form
                      className="mt-3 flex gap-2"
                      onSubmit={(e) => {
                        e.preventDefault()
                        addOwn()
                      }}
                    >
                      <input
                        aria-label="Something else to plan"
                        placeholder="Something else, for example “Order steel”"
                        className={`${narrowInputClass} min-w-0 flex-1`}
                        maxLength={200}
                        value={newTitle}
                        onChange={(e) => setNewTitle(e.target.value)}
                      />
                      <button type="submit" className={secondaryButtonClass} disabled={busy || !newTitle.trim()}>
                        {ACTION.add}
                      </button>
                    </form>
                  </Can>
                </Section>
              )}
              <div className="grid min-w-0 gap-2 [grid-template-columns:repeat(auto-fill,minmax(min(100%,12rem),1fr))]" data-print-layout="wrap">
                {column(null)}
                {days.map((d) => column(d))}
              </div>
            </div>

            {plan.other.length > 0 && (
              <Section title="Other Time This Week">
                <p className="mb-2 text-xs text-slate-500">Time on timers that were not in the plan.</p>
                <ul className="divide-y divide-slate-100 text-sm">
                  {plan.other.map((o) => (
                    <li key={key(o)} className="flex items-center justify-between gap-3 py-1.5">
                      <span className="min-w-0">
                        <span className="font-medium">{o.task ?? o.card_title}</span>
                        <span className="block truncate text-xs text-slate-500">
                          {o.task ? `${o.card_title} · ` : ''}
                          {o.board_name}
                        </span>
                      </span>
                      <span className="tabular-nums">{hoursText(Number(o.hours))}</span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}
          </>
        )}
      </div>
    </Can>
  )
}
