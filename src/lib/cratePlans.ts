/**
 * Freight → Ready to Crate, crate plans and crate plan templates (migration
 * 0063). Sizes are always stored in cm; the screens show each person's units.
 */
import { supabase } from './supabase'
import { lengthFromCm, lengthUnit, showNumber, type Units } from './units'

export type CrateStatus = 'not_started' | 'in_progress' | 'done'

export const CRATE_STATUS: Record<CrateStatus, { label: string; tone: string }> = {
  not_started: { label: 'Not started', tone: 'bg-slate-100 text-slate-700' },
  in_progress: { label: 'In progress', tone: 'bg-amber-100 text-amber-800' },
  done: { label: 'Done', tone: 'bg-green-100 text-green-800' },
}

/** One row of ready_to_crate(): a machine of a crated order that is ready for crating. */
export type ReadyRow = {
  machine_id: string
  order_id: string
  order_code: string
  order_number: number
  stage: string
  expected_ship_date: string | null
  customer_name: string | null
  customer_company: string | null
  customer_country: string | null
  machine_type_id: string | null
  machine_type: string | null
  machine_code: string | null
  serial_number: string | null
  built: boolean
  checklist_done: boolean
  picked_email: string | null
  picked_name: string | null
  picked_at: string | null
  order_assignee_email: string | null
  order_assignee_name: string | null
  card_id: string | null
  board_id: string | null
  card_stage: string | null
  card_step: string | null
  can_open_card: boolean
  plan_id: string | null
  crate_count: number
  status: CrateStatus
}

/** One piece of a cut list (sizes in cm). */
export type CutPiece = {
  id: string
  piece: string
  length_cm: number | null
  width_cm: number | null
  quantity: number
  sheet: number | null
}

/** One row of the crate_plan_list view. */
export type PlanRow = {
  id: string
  order_id: string
  order_code: string
  order_number: number
  stage: string
  expected_ship_date: string | null
  customer_name: string | null
  customer_company: string | null
  customer_country: string | null
  machine_type_id: string | null
  machine_type: string | null
  title: string | null
  planned_sheets: number | null
  planned_hours: number | null
  piece_count: number
  piece_total: number
  notes: string | null
  source_plan_id: string | null
  template_id: string | null
  machine_ids: string[]
  serials: string[]
  machine_types: string[]
  crate_id: string | null
  crated_on: string | null
  actual_sheets: number | null
  actual_hours: number | null
  done: boolean
  sheets_difference: number | null
  hours_difference: number | null
  created_by_name: string | null
  created_at: string
  updated_at: string
  updated_by_name: string | null
  archived: boolean
}

export type PlanTemplate = {
  id: string
  machine_type_id: string
  name: string
  planned_sheets: number | null
  planned_hours: number | null
  cut_list: CutPiece[]
  notes: string | null
  source_plan_id: string | null
  created_by_name: string | null
  created_at: string
  updated_at: string
  updated_by_name: string | null
  archived: boolean
}

/** A place a new plan can start from (crate_plan_starts()). */
export type PlanStart = {
  kind: 'plan' | 'template'
  id: string
  label: string
  created_at: string
  planned_sheets: number | null
  planned_hours: number | null
  piece_count: number
}

export async function loadReady(): Promise<{ rows: ReadyRow[]; error: { message?: string } | null }> {
  if (!supabase) return { rows: [], error: null }
  const { data, error } = await supabase.rpc('ready_to_crate')
  return { rows: (data as ReadyRow[] | null) ?? [], error }
}

export async function loadPlanStarts(machineTypeId: string): Promise<PlanStart[]> {
  if (!supabase || !machineTypeId) return []
  const { data } = await supabase.rpc('crate_plan_starts', { p_machine_type: machineTypeId })
  return (data as PlanStart[] | null) ?? []
}

/** A new empty piece for the cut list editor. */
export function newPiece(sheet: number | null = 1): CutPiece {
  return { id: crypto.randomUUID(), piece: '', length_cm: null, width_cm: null, quantity: 1, sheet }
}

/** "96 × 48 in", or "—" when no size was entered. */
export function pieceSize(p: Pick<CutPiece, 'length_cm' | 'width_cm'>, units: Units) {
  if (p.length_cm == null && p.width_cm == null) return '—'
  const part = (cm: number | null) => (cm == null ? '?' : showNumber(lengthFromCm(cm, units), 1))
  return `${part(p.length_cm)} × ${part(p.width_cm)} ${lengthUnit(units)}`
}

/** Pieces grouped by the sheet they are cut from (no sheet last). */
export function piecesBySheet(list: CutPiece[]): { sheet: number | null; pieces: CutPiece[] }[] {
  const map = new Map<number | null, CutPiece[]>()
  for (const p of list) map.set(p.sheet ?? null, [...(map.get(p.sheet ?? null) ?? []), p])
  return [...map]
    .sort(([a], [b]) => (a == null ? 1 : b == null ? -1 : a - b))
    .map(([sheet, pieces]) => ({ sheet, pieces }))
}

/** The highest sheet number used in the cut list (0 when none). */
export function sheetsUsed(list: CutPiece[]) {
  return list.reduce((m, p) => Math.max(m, p.sheet ?? 0), 0)
}

/**
 * Planned against actual: "+1 sheet more than planned", "0.5 h less than
 * planned", "As planned"; tone red when over, green when at or under.
 */
export function compareText(planned: number | null, actual: number | null, unit: 'sheet' | 'h') {
  if (planned == null || actual == null) return { text: actual == null ? 'Not entered yet' : 'No plan', tone: 'text-slate-500' }
  const diff = Math.round((actual - planned) * 100) / 100
  if (diff === 0) return { text: 'As planned', tone: 'text-green-700' }
  const amount = Math.abs(diff)
  const what = unit === 'sheet' ? `${showNumber(amount)} sheet${amount === 1 ? '' : 's'}` : `${showNumber(amount)} h`
  return diff > 0 ? { text: `${what} more than planned`, tone: 'text-red-700' } : { text: `${what} less than planned`, tone: 'text-green-700' }
}

/** "Order 86 – Main crate" or "Order 86 – Carder - Large LCR-2073". */
export function planTitle(p: Pick<PlanRow, 'order_code' | 'title' | 'machine_types' | 'serials'>) {
  const what = p.title || [p.machine_types[0], p.serials.join(', ')].filter(Boolean).join(' ') || 'Crate plan'
  return `Order ${p.order_code} – ${what}`
}

/** Customer as shown in the lists: company, else the person's name. */
export function customerText(r: { customer_company: string | null; customer_name: string | null }) {
  return r.customer_company || r.customer_name || '—'
}
