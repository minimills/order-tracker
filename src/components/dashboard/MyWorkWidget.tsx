// @permission-scope dashboard.widget.my_work
/* Drawn only inside a widget frame that checked dashboard.widget.my_work (and boards). The timer buttons need boards.card.timing (edit) and edit access to the board; the database checks both again. */
import { useLiveReload } from '../../lib/live'
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../Can'
import Icon from '../Icon'
import { useAuth } from '../../lib/auth'
import { activeSeconds, formatDuration, openPause, pausesOf, type Pause } from '../../lib/boards'
import { askText } from '../../lib/confirm'
import type { DashData } from '../../lib/dashboardData'
import { showDate, todayISO } from '../../lib/dates'
import { friendlyError } from '../../lib/format'
import { usePermissions } from '../../lib/permissions'
import { warnAutoPaused } from '../../lib/timers'
import { supabase } from '../../lib/supabase'
import type { Widget } from '../../lib/widgets'
import { ACTION } from '../../lib/wording'

type WorkCard = {
  id: string
  title: string
  due_date: string | null
  board_id: string
  stage_id: string
  card_kind: string
  started_at: string | null
  finished_at: string | null
}
type WorkItem = {
  id: string
  checklist_id: string
  item_text: string
  sort_order: number
  started_at: string | null
  finished_at: string | null
  parent_id: string | null
  /** 0050: who does the task and by when. */
  assignee_email: string | null
  due_date: string | null
  /** 0073: build checklist items that need a sign-off, or have files to compare with, are finished on the card. */
  needs_signoff?: boolean
  template_files?: string[]
}
const ITEM_COLS = 'id, checklist_id, item_text, sort_order, started_at, finished_at, parent_id, assignee_email, due_date, needs_signoff, template_files'
type Work = {
  cards: WorkCard[]
  /** Open tasks per card (production cards: only the current stage's). */
  items: Map<string, WorkItem[]>
  pauses: Pause[]
  boards: Map<string, string>
  stages: Map<string, string>
  /** Boards where the person may press the buttons (edit level). */
  editable: Set<string>
  /** Cards assigned to me (the others are here only for tasks of mine). */
  assigned?: Set<string>
}

const now = () => new Date().toISOString()

/** Tables whose changes refresh this widget at once (row security decides what reaches each person). */
const LIVE = ['board_cards', 'board_checklist_items', 'board_time_pauses', 'board_card_assignees']

/**
 * My work: cards assigned to me (with their open tasks; production machine
 * cards only the current stage's) and cards with open tasks assigned to me
 * (only those tasks). Closed and archived boards are left out.
 */
async function loadWork(email: string, data: DashData): Promise<Work> {
  const db = supabase!
  const empty: Work = { cards: [], items: new Map(), pauses: [], boards: new Map(), stages: new Map(), editable: new Set() }
  const [a, mine, running] = await Promise.all([
    db.from('board_card_assignees').select('card_id').eq('user_email', email),
    db.from('board_checklist_items').select(ITEM_COLS).eq('assignee_email', email).is('finished_at', null).order('sort_order').limit(300),
    // 0073: task timers I started that are still open count as my work too, even when nobody assigned them to me.
    db.from('board_checklist_items').select(ITEM_COLS).eq('started_by', email).not('started_at', 'is', null).is('finished_at', null).order('sort_order').limit(100),
  ])
  if (a.error) throw a.error
  const assigned = new Set(((a.data as { card_id: string }[] | null) ?? []).map((r) => r.card_id))
  const myItems = [...((mine.data as WorkItem[] | null) ?? [])]
  for (const r of (running.data as WorkItem[] | null) ?? []) if (!myItems.some((x) => x.id === r.id)) myItems.push(r)
  const myLists = myItems.length
    ? (((await db.from('board_checklists').select('id, card_id').in('id', [...new Set(myItems.map((i) => i.checklist_id))])).data as { id: string; card_id: string }[] | null) ?? [])
    : []
  const listOfMine = new Map(myLists.map((l) => [l.id, l.card_id]))
  const ids = [...new Set([...assigned, ...listOfMine.values()])].slice(0, 300)
  if (!ids.length) return empty
  const [c, boards] = await Promise.all([
    db.from('board_cards').select('id, title, due_date, board_id, stage_id, card_kind, started_at, finished_at').in('id', ids).eq('archived', false),
    data.boards(),
  ])
  if (c.error) throw c.error
  const names = new Map(boards.map((b) => [b.id, b.name]))
  // Closed boards (0050) can be opened but not worked on: leave them out.
  const cardRows = ((c.data as WorkCard[] | null) ?? []).filter((x) => names.has(x.board_id))
  const closed = cardRows.length
    ? new Set(((((await db.from('boards').select('id, closed_at').in('id', [...new Set(cardRows.map((x) => x.board_id))])).data as { id: string; closed_at: string | null }[] | null) ?? []).filter((b) => b.closed_at)).map((b) => b.id))
    : new Set<string>()
  const items = new Map<string, WorkItem[]>()
  const add = (card: string, it: WorkItem) => {
    const l = items.get(card) ?? []
    if (!l.some((x) => x.id === it.id)) items.set(card, [...l, it])
  }
  for (const it of myItems) {
    const card = listOfMine.get(it.checklist_id)
    if (card) add(card, it)
  }
  // A card counts when it is assigned to me and not finished, or when it holds open tasks of mine.
  const cards = cardRows
    .filter((x) => !closed.has(x.board_id) && ((assigned.has(x.id) && !x.finished_at) || items.has(x.id)))
    .sort((x, y) => (x.due_date ?? '9999').localeCompare(y.due_date ?? '9999') || x.title.localeCompare(y.title))
  if (!cards.length) return empty
  const cardIds = cards.map((x) => x.id)
  const boardIds = [...new Set(cards.map((x) => x.board_id))]
  const mineCards = cards.filter((x) => assigned.has(x.id))
  const [lists, pauses, stages, levels] = await Promise.all([
    mineCards.length ? db.from('board_checklists').select('id, card_id, stage_id').in('card_id', mineCards.map((x) => x.id)) : Promise.resolve({ data: [] }),
    db.from('board_time_pauses').select('*').in('card_id', cardIds).order('paused_at'),
    db.from('board_stages').select('id, name').in('id', [...new Set(cards.map((x) => x.stage_id))]),
    Promise.all(boardIds.map(async (b) => [b, ((await db.rpc('board_level', { p_board: b })).data as number | null) ?? 0] as const)),
  ])
  const byCard = new Map(cards.map((x) => [x.id, x]))
  // Cards assigned to me: every open task (production machine cards: only the stage the card is in).
  const current = ((lists.data as { id: string; card_id: string; stage_id: string | null }[] | null) ?? []).filter((l) => {
    const card = byCard.get(l.card_id)
    return card && (card.card_kind !== 'machine' || l.stage_id === card.stage_id)
  })
  const listCard = new Map(current.map((l) => [l.id, l.card_id]))
  if (current.length) {
    const it = await db.from('board_checklist_items').select(ITEM_COLS).in('checklist_id', current.map((l) => l.id)).is('finished_at', null).order('sort_order')
    for (const row of (it.data as WorkItem[] | null) ?? []) add(listCard.get(row.checklist_id)!, row)
  }
  for (const [k, l] of items) items.set(k, [...l].sort((x, y) => x.sort_order - y.sort_order))
  return {
    cards,
    items,
    pauses: (pauses.data as Pause[] | null) ?? [],
    boards: names,
    stages: new Map(((stages.data as { id: string; name: string }[] | null) ?? []).map((s) => [s.id, s.name])),
    editable: new Set(levels.filter(([, l]) => l >= 2).map(([b]) => b)),
    assigned,
  }
}

/** "My Work": the cards assigned to me and their open tasks, with Start / Pause / Resume / Finish and pause notes. */
export default function MyWorkWidget({ widget, data, print }: { widget: Widget; data: DashData; print?: boolean }) {
  const { session } = useAuth()
  const { can } = usePermissions()
  const me = session?.user.email?.toLowerCase() ?? ''
  const [work, setWork] = useState<Work | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [, setTick] = useState(0)

  const reload = useCallback(async () => {
    if (!supabase || !me) return
    try {
      setWork(await loadWork(me, data))
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [me, data])

  useEffect(() => {
    // reload() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    reload()
  }, [reload])

  // Live: any change to cards, tasks, pauses or assignments reloads this widget within a second (shared connection).
  useLiveReload(LIVE, reload, { enabled: !print, delay: 700 })
  useEffect(() => {
    if (print) return
    // Running timers count up on the screen.
    const every = window.setInterval(() => setTick((n) => n + 1), 30000)
    return () => {
      window.clearInterval(every)
    }
  }, [print])

  if (failed) return <p className="py-3 text-sm text-slate-500">This could not be loaded. It will try again at the next refresh.</p>
  if (!work) return <p className="py-3 text-sm text-slate-500">Loading…</p>
  const board = widget.filters?.board
  const cards = work.cards.filter((c) => !board || c.board_id === board).slice(0, widget.limit ?? 8)
  if (!cards.length) return <p className="py-3 text-sm text-slate-500">No open cards or tasks are assigned to you.</p>
  const today = todayISO()

  async function run(key: string, fn: () => PromiseLike<{ error: unknown }>, ok?: string, warn = false) {
    setBusy(key)
    const { error } = await fn()
    setBusy(null)
    if (error) return toast.error(friendlyError(error as Error))
    if (ok) toast.success(ok)
    reload()
    if (warn) warnAutoPaused()
  }
  const setCard = (c: WorkCard, patch: Partial<WorkCard>, ok?: string) =>
    run(c.id, () => supabase!.from('board_cards').update(patch).eq('id', c.id), ok, Boolean(patch.started_at && !patch.finished_at))
  const setItem = (it: WorkItem, patch: Partial<WorkItem>, ok?: string) =>
    run(it.id, () => supabase!.from('board_checklist_items').update(patch).eq('id', it.id), ok, Boolean(patch.started_at && !patch.finished_at))
  async function pause(c: WorkCard, it: WorkItem | null) {
    const note = await askText('Pause the timer. Add a note if you like, for example “waiting for parts”.', { label: 'Note (optional)', confirmLabel: ACTION.pause })
    if (note === null) return
    run(it?.id ?? c.id, () => supabase!.rpc('pause_board_timer', { p_card: c.id, p_item: it?.id ?? null, p_note: note.trim() || null }))
  }
  const resume = (c: WorkCard, it: WorkItem | null) => run(it?.id ?? c.id, () => supabase!.rpc('resume_board_timer', { p_card: c.id, p_item: it?.id ?? null }), undefined, true)

  const small = 'rounded border border-slate-300 bg-white px-2 py-0.5 text-xs hover:bg-slate-50 disabled:opacity-50'
  /** Status words and the buttons of one timer (a card's own or one task's). */
  const timerControls = (c: WorkCard, it: WorkItem | null) => {
    const started = it ? it.started_at : c.started_at
    const finished = it ? it.finished_at : c.finished_at
    const ps = pausesOf(work.pauses, c.id, it?.id ?? null)
    const paused = openPause(work.pauses, c.id, it?.id ?? null, started, finished)
    const machine = c.card_kind === 'machine' && !it
    const mayPress = !print && work.editable.has(c.board_id)
    const disabled = busy === (it?.id ?? c.id)
    const status = !started ? 'Not started' : paused ? `Paused at ${formatDuration(activeSeconds(started, finished, ps))}` : `Running for ${formatDuration(activeSeconds(started, finished, ps))}`
    return (
      <Can permission="boards.card.timing">
        <span className={`text-xs ${paused ? 'font-medium text-amber-800' : started ? 'text-green-800' : 'text-slate-500'}`}>
          {started && <Icon name="timer" className="mr-0.5 inline h-3.5 w-3.5" />}
          {status}
          {paused?.note && <span className="text-slate-700"> · {paused.note}</span>}
        </span>
        {mayPress && (
          <Can permission="boards.card.timing" level="edit">
            <span className="flex flex-wrap gap-1">
              {!started && (
                <button type="button" className={small} disabled={disabled} onClick={() => (it ? setItem(it, { started_at: now() }) : setCard(c, { started_at: now() }))}>
                  {machine ? 'Start Stage' : ACTION.start}
                </button>
              )}
              {started &&
                (paused ? (
                  <button type="button" className={small} disabled={disabled} onClick={() => resume(c, it)}>
                    {ACTION.resume}
                  </button>
                ) : (
                  <button type="button" className={small} disabled={disabled} onClick={() => pause(c, it)}>
                    {ACTION.pause}
                  </button>
                ))}
              {started && it && (it.needs_signoff || (it.template_files?.length && can('boards.task.files', 'edit'))) ? (
                <Can permission="boards.card.open">
                  <Link to={`/boards/${c.board_id}?card=${c.id}`} className={small} title="Sign off, or compare the finished part with its reference picture, on the card">
                    {it.needs_signoff ? 'Sign Off on the Card' : 'Finish on the Card'}
                  </Link>
                </Can>
              ) : (
                started && (
                  <button
                    type="button"
                    className={small}
                    disabled={disabled}
                    onClick={() => (it ? setItem(it, { finished_at: now() }, 'Task completed.') : setCard(c, { finished_at: now() }, machine ? 'Stage finished.' : 'Card finished.'))}
                  >
                    {machine ? 'Finish Stage' : ACTION.finish}
                  </button>
                )
              )}
            </span>
          </Can>
        )}
      </Can>
    )
  }

  return (
    <ul className="divide-y divide-slate-100 text-sm">
      {cards.map((c) => {
        const open = can('boards.card.open')
        const tasks = work.items.get(c.id) ?? []
        const late = c.due_date && c.due_date < today
        return (
          <li key={c.id} className="py-2">
            <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
              <span className="min-w-0 flex-1">
                {open ? (
                  <Link to={`/boards/${c.board_id}?card=${c.id}`} className="block truncate font-medium hover:underline">
                    {c.title}
                  </Link>
                ) : (
                  <span className="block truncate font-medium">{c.title}</span>
                )}
                <span className="block truncate text-xs text-slate-500">
                  {work.boards.get(c.board_id)}
                  {work.stages.get(c.stage_id) && ` · ${work.stages.get(c.stage_id)}`}
                </span>
              </span>
              <span className={`shrink-0 text-xs ${late ? 'font-semibold text-red-700' : 'text-slate-600'}`}>{c.due_date ? `Due ${showDate(c.due_date, 'MMM d')}` : 'No due date'}</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              {work.assigned?.has(c.id) && !c.finished_at ? timerControls(c, null) : <span className="text-xs text-slate-500">Tasks assigned to you on this card</span>}
              {open && !print && (
                <Link to={`/boards/${c.board_id}?card=${c.id}`} className="text-xs text-blue-700 underline">
                  Open Card
                </Link>
              )}
            </div>
            {tasks.length > 0 && (
              <Can permission="boards.card.checklists">
                <ul className="mt-1.5 space-y-1 border-l-2 border-slate-200 pl-2">
                  {tasks.slice(0, 6).map((it) => (
                    <li key={it.id} className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${it.parent_id ? 'pl-4' : ''}`}>
                      <span className="min-w-[8rem] flex-1 text-slate-800 [overflow-wrap:anywhere]">
                        {it.item_text}
                        {(it.assignee_email === me || it.due_date) && (
                          <span className="block text-xs text-slate-500">
                            {it.assignee_email === me && 'Assigned to you'}
                            {it.assignee_email === me && it.due_date && ' · '}
                            {it.due_date && <span className={it.due_date < today ? 'font-semibold text-red-700' : ''}>Due {showDate(it.due_date, 'MMM d')}</span>}
                          </span>
                        )}
                      </span>
                      {timerControls(c, it)}
                    </li>
                  ))}
                  {tasks.length > 6 && (
                    <li className="text-xs text-slate-500">
                      {tasks.length - 6} more open task{tasks.length - 6 === 1 ? '' : 's'}
                      {open && (
                        <>
                          {' · '}
                          <Link to={`/boards/${c.board_id}?card=${c.id}`} className="underline">
                            Open Card
                          </Link>
                        </>
                      )}
                    </li>
                  )}
                </ul>
              </Can>
            )}
          </li>
        )
      })}
    </ul>
  )
}
