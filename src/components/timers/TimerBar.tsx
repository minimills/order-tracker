// @permission-scope timers, timers.bar
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import { askText } from '../../lib/confirm'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { clock, hfxTime, REASON_TEXT, timerName, touchActivity, type RunningTimer, type TimerCheck } from '../../lib/timers'
import { ACTION } from '../../lib/wording'
import Can from '../Can'
import Icon from '../Icon'
import { useLiveReload } from '../../lib/live'

/**
 * Top bar: the person's running timer(s) and any "Still working on …?"
 * question, answered here. Also tells the database the app is in use
 * (for the "no activity in the app" check).
 */
export default function TimerBar() {
  const [timers, setTimers] = useState<RunningTimer[]>([])
  const [checks, setChecks] = useState<TimerCheck[]>([])
  const [loadedAt, setLoadedAt] = useState(() => Date.now())
  const [now, setNow] = useState(() => Date.now())
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    if (!supabase) return
    const [t, c] = await Promise.all([supabase.rpc('my_running_timers'), supabase.rpc('my_timer_checks')])
    setTimers((t.data as RunningTimer[] | null) ?? [])
    setChecks(((c.data as TimerCheck[] | null) ?? []).filter((x) => x.open))
    setLoadedAt(Date.now())
  }, [])
  useLiveReload(['my_running_timers', 'my_timer_checks'], load)

  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
    const poll = window.setInterval(load, 60_000)
    const tick = window.setInterval(() => setNow(Date.now()), 1000)
    const active = () => touchActivity()
    const onFocus = () => {
      touchActivity()
      load()
    }
    window.addEventListener('pointerdown', active)
    window.addEventListener('keydown', active)
    window.addEventListener('focus', onFocus)
    window.addEventListener('timers-changed', load)
    touchActivity()
    return () => {
      window.clearInterval(poll)
      window.clearInterval(tick)
      window.removeEventListener('pointerdown', active)
      window.removeEventListener('keydown', active)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('timers-changed', load)
    }
  }, [load])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  async function answer(c: TimerCheck, kind: 'still_working' | 'paused', at?: string) {
    if (!supabase) return
    setBusy(true)
    const { error } = await supabase.rpc('answer_timer_check', { p_check: c.id, p_answer: kind, p_at: at ?? null })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success(kind === 'still_working' ? 'The timer keeps running.' : 'The timer is paused.')
    load()
  }
  async function pause(t: RunningTimer) {
    if (!supabase) return
    const note = await askText('Pause the timer. Add a note if you like, for example “waiting for parts”.', { label: 'Note (optional)', confirmLabel: ACTION.pause })
    if (note === null) return
    setBusy(true)
    const { error } = await supabase.rpc('pause_board_timer', { p_card: t.card_id, p_item: t.item_id, p_note: note.trim() || null })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    load()
  }

  if (!timers.length && !checks.length) return null
  const elapsed = (now - loadedAt) / 1000
  const main = timers[0]

  return (
    <Can permission="timers.bar">
      <div className="relative" ref={box}>
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className={`relative flex max-w-[11rem] items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm leading-none sm:max-w-[16rem] ${
            checks.length ? 'border-amber-400 bg-amber-50 text-amber-900' : 'border-emerald-300 bg-emerald-50 text-emerald-900'
          }`}
          title={main ? timerName(main) : 'Still working?'}
        >
          <Icon name="timer" />
          {main ? (
            <>
              <span className="font-mono tabular-nums">{clock(main.active_seconds + elapsed)}</span>
              <span className="hidden min-w-0 truncate sm:inline">{timers.length > 1 ? `${timers.length} timers` : timerName(main)}</span>
            </>
          ) : (
            <span>Still working?</span>
          )}
          {checks.length > 0 && (
            <span className="absolute -top-2 -right-2 min-w-5 rounded-full bg-amber-500 px-1.5 py-0.5 text-center text-xs font-bold text-white">{checks.length}</span>
          )}
        </button>
        {open && (
          <div className="absolute right-0 z-30 mt-2 w-[min(24rem,calc(100vw-1.5rem))] overflow-hidden rounded-lg border border-slate-200 bg-white text-sm shadow-xl">
            {checks.map((c) => {
              const left = Math.max(0, Math.round((new Date(c.answer_by).getTime() - now) / 60000))
              return (
                <div key={c.id} className="space-y-2 border-b border-amber-200 bg-amber-50 p-3">
                  <p className="font-semibold">Still working on {c.task_text}?</p>
                  <p className="text-slate-700">
                    The timer is running {REASON_TEXT[c.reason]} (since {hfxTime(c.reason_at)}). Without an answer it pauses automatically in {left} minute
                    {left === 1 ? '' : 's'} (counted as paused from {hfxTime(c.reason_at)})
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" disabled={busy} className="rounded-md bg-slate-900 px-3 py-1.5 text-white disabled:opacity-60" onClick={() => answer(c, 'still_working')}>
                      Yes, Still Working
                    </button>
                    <button type="button" disabled={busy} className="rounded-md border border-slate-300 bg-white px-3 py-1.5 disabled:opacity-60" onClick={() => answer(c, 'paused')}>
                      Pause Now
                    </button>
                    <button type="button" disabled={busy} className="rounded-md border border-slate-300 bg-white px-3 py-1.5 disabled:opacity-60" onClick={() => answer(c, 'paused', c.reason_at)}>
                      I Stopped at {hfxTime(c.reason_at)}
                    </button>
                  </div>
                </div>
              )
            })}
            {timers.length > 0 && (
              <ul className="divide-y divide-slate-100">
                {timers.map((t) => (
                  <li key={`${t.card_id}:${t.item_id ?? ''}`} className="flex items-center gap-2 p-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{timerName(t)}</p>
                      <p className="truncate text-xs text-slate-500">
                        {t.board_name} · <span className="font-mono tabular-nums">{clock(t.active_seconds + elapsed)}</span>
                      </p>
                    </div>
                    <Link to={`/boards/${t.board_id}?card=${t.card_id}`} className="text-xs underline" onClick={() => setOpen(false)}>
                      Open Card
                    </Link>
                    <Can permission="boards.card.timing" level="edit">
                      <button type="button" disabled={busy} className="rounded-md border border-slate-300 px-2 py-1 text-xs disabled:opacity-60" onClick={() => pause(t)}>
                        {ACTION.pause}
                      </button>
                    </Can>
                  </li>
                ))}
              </ul>
            )}
            <Link to="/timers" className="block border-t border-slate-200 bg-slate-50 px-3 py-2 text-center text-xs underline" onClick={() => setOpen(false)}>
              Open My Timers
            </Link>
          </div>
        )}
      </div>
    </Can>
  )
}
