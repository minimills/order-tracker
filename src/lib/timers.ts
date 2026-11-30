import { toast } from 'sonner'
import { supabase } from './supabase'

/** A running timer of the signed-in person (`my_running_timers()`). */
export type RunningTimer = {
  card_id: string
  item_id: string | null
  running_since: string
  started_at: string
  card_title: string
  task: string | null
  board_id: string
  board_name: string
  active_seconds: number
}

/** A "Still working on …?" question (`my_timer_checks()`). */
export type TimerCheck = {
  id: string
  card_id: string
  item_id: string | null
  reason: 'shift_end' | 'lunch' | 'idle'
  reason_at: string
  task_text: string
  asked_at: string
  answer_by: string
  answered_at: string | null
  answer: 'still_working' | 'paused' | null
  auto_paused_at: string | null
  pause_id: string | null
  open: boolean
}

/** A pause of one person's timer (`timer_pauses()`). */
export type TimerPause = {
  id: string
  card_id: string
  item_id: string | null
  board_id: string
  board_name: string
  card_title: string
  task: string | null
  paused_at: string
  resumed_at: string | null
  note: string | null
  auto_reason: 'other_timer' | 'shift_end' | 'lunch' | 'idle' | 'answered' | 'added' | null
  paused_by_name: string | null
  resumed_by_name: string | null
  timer_started_at: string
  timer_finished_at: string | null
  changes: number
  can_correct: boolean
}

/** Company timer rules (Admin → Timesheet Rules, `timesheet_rules()`). */
export type TimesheetRules = {
  checks_enabled: boolean
  shift_check: boolean
  shift_end: string
  lunch_check: boolean
  lunch_start: string
  lunch_end: string
  idle_check: boolean
  idle_minutes: number
  answer_minutes: number
}

export const REASON_TEXT: Record<TimerCheck['reason'], string> = {
  shift_end: 'after the end of the shift',
  lunch: 'through lunch',
  idle: 'without activity in the app',
}

export const AUTO_REASON_TEXT: Record<NonNullable<TimerPause['auto_reason']>, string> = {
  other_timer: 'Another task was started',
  shift_end: 'No answer after the shift ended',
  lunch: 'No answer at lunch',
  idle: 'No answer after no activity',
  answered: 'Paused after “Still working?”',
  added: 'Added afterwards',
}

/** "Weld frame" or "Cut tubes (Weld frame)". */
export const timerName = (t: { card_title: string; task: string | null }) => (t.task ? `${t.task} (${t.card_title})` : t.card_title)

/** 1:05:12 style clock for a running timer. */
export function clock(seconds: number) {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/** Hours with one decimal: "2.5 h". */
export const hoursText = (h: number | null | undefined) => (h == null ? '–' : `${(Math.round(h * 10) / 10).toLocaleString('en-CA')} h`)

/** Time in Halifax: "4:30 p.m." */
export function hfxTime(iso: string) {
  return new Date(iso).toLocaleTimeString('en-CA', { timeZone: 'America/Halifax', hour: 'numeric', minute: '2-digit' })
}

/** Halifax date + time as the value of a <input type="datetime-local">. */
export function toLocalInput(iso: string | null) {
  if (!iso) return ''
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Halifax', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso))
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '00'
  return `${g('year')}-${g('month')}-${g('day')}T${g('hour')}:${g('minute')}`
}

/** A <input type="datetime-local"> value read as Halifax time → ISO. */
export function fromLocalInput(value: string) {
  if (!value) return null
  // Try the two possible offsets of Halifax (−3 / −4) and keep the one that reads back the same.
  for (const off of ['-03:00', '-04:00']) {
    const iso = new Date(`${value}:00${off}`).toISOString()
    if (toLocalInput(iso) === value) return iso
  }
  return new Date(`${value}:00-04:00`).toISOString()
}

/**
 * After a Start or Resume: the database pauses the person's other running
 * timers (one task at a time). Shows "Paused: <task>" for each.
 */
export async function warnAutoPaused() {
  if (!supabase) return
  window.dispatchEvent(new Event('timers-changed'))
  const { data } = await supabase.rpc('my_auto_paused', { p_seconds: 30 })
  for (const p of (data as { card_title: string; task: string | null }[] | null) ?? []) {
    toast.warning(`Paused: ${timerName(p)}`, { description: 'Only one timer runs at a time. Resume it when you go back to it.' })
  }
}

let lastTouch = 0
/** Tells the database the person is using the app (for "no activity in the app"); at most every 2 minutes. */
export function touchActivity() {
  if (!supabase || Date.now() - lastTouch < 120_000) return
  lastTouch = Date.now()
  supabase.rpc('touch_activity').then(() => undefined)
}
