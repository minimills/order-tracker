/**
 * Prototyping (R&D projects kept for grant and tax-credit claims such as SR&ED
 * and IRAP). See CLAUDE.md → PROTOTYPING. Every read and write goes through the
 * database functions of migration 0065, which check the permissions again.
 */
import { supabase } from './supabase'
import { addDaysISO } from './dates'

export type ProtoStatus = 'planned' | 'active' | 'on_hold' | 'completed' | 'cancelled'

export const PROTO_STATUSES: { key: ProtoStatus; label: string; tone: string }[] = [
  { key: 'planned', label: 'Planned', tone: 'bg-slate-100 text-slate-700' },
  { key: 'active', label: 'Active', tone: 'bg-green-100 text-green-800' },
  { key: 'on_hold', label: 'On hold', tone: 'bg-amber-100 text-amber-800' },
  { key: 'completed', label: 'Completed', tone: 'bg-blue-100 text-blue-800' },
  { key: 'cancelled', label: 'Cancelled', tone: 'bg-red-100 text-red-800' },
]
export const statusOf = (s: string) => PROTO_STATUSES.find((x) => x.key === s) ?? PROTO_STATUSES[0]

/** What the signed-in person may do on a project (proto_project_level). */
export const LEVEL = { none: 0, view: 1, work: 2, manage: 3 } as const

export type ProjectListRow = {
  id: string
  code: string
  project_number: number
  name: string
  status: ProtoStatus
  start_date: string | null
  end_date: string | null
  programs: string[]
  lead_email: string | null
  lead_name: string | null
  team_count: number
  mine: boolean
  level: number
  board_id: string | null
  locked_through: string | null
  archived: boolean
  updated_at: string
}

export type Project = {
  id: string
  code: string
  project_number: number
  name: string
  goal: string | null
  uncertainty: string | null
  approach: string | null
  advancement: string | null
  status: ProtoStatus
  start_date: string | null
  end_date: string | null
  programs: string[]
  budget_cad: number | null
  lead_email: string | null
  board_id: string | null
  locked_through: string | null
  created_by_name: string | null
  created_at: string
  updated_at: string
  updated_by_name: string | null
  archived: boolean
}
export const PROJECT_COLUMNS =
  'id, code, project_number, name, goal, uncertainty, approach, advancement, status, start_date, end_date, programs, budget_cad, lead_email, board_id, locked_through, created_by_name, created_at, updated_at, updated_by_name, archived'

export type TeamMember = { user_email: string; name: string; role: 'lead' | 'member'; added_at: string }

export type HoursRow = {
  project_id: string
  project_code: string
  project_name: string
  source: 'manual' | 'timer'
  entry_id: string | null
  work_date: string
  user_email: string | null
  user_name: string | null
  card_id: string | null
  item_id: string | null
  task: string | null
  description: string | null
  hours: number
  logged_at: string | null
  logged_by: string | null
  editable: boolean
}

export type Material = {
  id: string
  project_id: string
  purchased_on: string
  item: string
  supplier: string | null
  quantity: number
  unit: string | null
  unit_cost: number | null
  cost: number
  currency: 'CAD' | 'USD'
  exchange_rate: number
  cost_cad: number
  category: string | null
  card_id: string | null
  notes: string | null
  created_by_name: string | null
  created_at: string
  updated_by_name: string | null
  archived: boolean
}

export type LogEntry = {
  id: string
  project_id: string
  entry_date: string
  kind: string | null
  title: string
  card_id: string | null
  hypothesis: string | null
  work: string | null
  results: string | null
  worked: string | null
  not_worked: string | null
  next_steps: string | null
  author_email: string | null
  author_name: string | null
  created_at: string
  edited_at: string | null
  edited_by_name: string | null
  edit_count: number
  archived: boolean
}

/** The parts of a progress log entry, in the order they are written and shown. */
export const LOG_PARTS: { key: 'hypothesis' | 'work' | 'results' | 'worked' | 'not_worked' | 'next_steps'; label: string; hint: string }[] = [
  { key: 'hypothesis', label: 'What we expected', hint: 'The hypothesis or question this work was meant to answer.' },
  { key: 'work', label: 'What we did', hint: 'The experiment, test, design or build, with settings and measurements.' },
  { key: 'results', label: 'Results', hint: 'What happened, with numbers where possible.' },
  { key: 'worked', label: 'What worked', hint: '' },
  { key: 'not_worked', label: 'What did not work', hint: 'Failures are evidence of technical uncertainty: write them down.' },
  { key: 'next_steps', label: 'Next steps', hint: '' },
]

export type TaskChoice = { card_id: string; title: string; done: boolean; items: { item_id: string; text: string; done: boolean }[] }
export type MyProject = { id: string; code: string; name: string; status: ProtoStatus; tasks: TaskChoice[] }

/** Task picker values: "card:<id>" or "item:<id>". */
export function taskOptions(tasks: TaskChoice[]) {
  const out: { value: string; label: string }[] = []
  for (const t of tasks) {
    out.push({ value: `card:${t.card_id}`, label: t.title + (t.done ? ' (finished)' : '') })
    for (const i of t.items) out.push({ value: `item:${i.item_id}`, label: `${t.title}: ${i.text}${i.done ? ' (finished)' : ''}` })
  }
  return out
}
export function taskValue(cardId: string | null, itemId: string | null) {
  return itemId ? `item:${itemId}` : cardId ? `card:${cardId}` : ''
}
export function parseTask(value: string): { card_id: string | null; item_id: string | null } {
  if (value.startsWith('item:')) return { card_id: null, item_id: value.slice(5) }
  if (value.startsWith('card:')) return { card_id: value.slice(5), item_id: null }
  return { card_id: null, item_id: null }
}

export const sumHours = (rows: { hours: number | string }[]) => Math.round(rows.reduce((a, r) => a + Number(r.hours || 0), 0) * 100) / 100
export const hoursText = (h: number) => `${(Math.round(h * 100) / 100).toLocaleString('en-CA', { maximumFractionDigits: 2 })} h`

/** Totals of hours rows by a key (person, task, month), largest first. */
export function totalsBy(rows: HoursRow[], key: (r: HoursRow) => string) {
  const m = new Map<string, number>()
  for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + Number(r.hours))
  return [...m.entries()].map(([label, hours]) => ({ label, hours: Math.round(hours * 100) / 100 })).sort((a, b) => b.hours - a.hours)
}

/** The seven days of the week starting on a Monday. */
export const weekDays = (monday: string) => Array.from({ length: 7 }, (_, i) => addDaysISO(monday, i))

export async function loadHours(project: string | null, from: string, to: string, email?: string | null): Promise<HoursRow[]> {
  if (!supabase) return []
  const { data } = await supabase.rpc('proto_hours', { p_project: project, p_from: from, p_to: to, p_email: email ?? null })
  return ((data as HoursRow[] | null) ?? []).map((r) => ({ ...r, hours: Number(r.hours) }))
}

export async function loadMyProjects(): Promise<MyProject[]> {
  if (!supabase) return []
  const { data } = await supabase.rpc('proto_my_projects')
  return (data as MyProject[] | null) ?? []
}

export async function loadLevel(project: string): Promise<number> {
  if (!supabase) return 0
  const { data } = await supabase.rpc('proto_project_level', { p_project: project })
  return Number(data ?? 0)
}
