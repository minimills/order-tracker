import { supabase } from './supabase'
import { addDaysISO } from './dates'
import { useLiveQuery } from './live'

/** Service / Training work with no technician (0074, `service_unassigned_list()`). */
export type UnassignedKind = 'training' | 'travel' | 'call'
export type UnassignedItem = {
  kind: UnassignedKind
  ref_id: string
  order_id: string | null
  order_code: string | null
  call_number: number | null
  title: string
  customer_id: string | null
  customer: string | null
  country: string | null
  start_date: string | null
  end_date: string | null
  days: number | null
  link: string
}

export const UNASSIGNED_KINDS: { key: UnassignedKind; label: string; plural: string }[] = [
  { key: 'training', label: 'Training visit', plural: 'Training visits' },
  { key: 'travel', label: 'Travel days', plural: 'Travel days' },
  { key: 'call', label: 'Service call', plural: 'Service calls' },
]
export const unassignedKindLabel = (k: string) => UNASSIGNED_KINDS.find((x) => x.key === k)?.label ?? k

/** The tables the list reads, for live updates. */
export const UNASSIGNED_SOURCES = ['service_unassigned_list'] as const

export async function loadUnassigned(): Promise<UnassignedItem[]> {
  if (!supabase) return []
  const { data, error } = await supabase.rpc('service_unassigned_list')
  if (error) throw error
  return ((data as UnassignedItem[] | null) ?? []).map((r) => ({
    ...r,
    start_date: r.start_date ? String(r.start_date).slice(0, 10) : null,
    end_date: r.end_date ? String(r.end_date).slice(0, 10) : null,
    days: r.days == null ? null : Number(r.days),
  }))
}

/** Counts per type. */
export function unassignedCounts(items: UnassignedItem[]) {
  return UNASSIGNED_KINDS.map((k) => ({ ...k, count: items.filter((i) => i.kind === k.key).length }))
}

/** Days until the work starts (negative = started), null without dates. */
export function daysUntil(item: UnassignedItem, today: string) {
  if (!item.start_date) return null
  return Math.round((Date.parse(`${item.start_date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86400000)
}

/** "Today", "Tomorrow", "In 5 days", "Started 2 days ago", "No dates yet". */
export function whenText(item: UnassignedItem, today: string) {
  const d = daysUntil(item, today)
  if (d == null) return 'No dates yet'
  if (d === 0) return 'Today'
  if (d === 1) return 'Tomorrow'
  if (d > 1) return `In ${d} days`
  return `Started ${-d} day${d === -1 ? '' : 's'} ago`
}

/**
 * Suggested travel days around a training visit: half before the first
 * on-site day and half after the last (rounded up before), one range each.
 */
export function suggestTravel(start: string, end: string, travelDays: number) {
  const n = Math.max(0, Math.round(travelDays))
  if (!start || n === 0) return []
  const before = Math.ceil(n / 2)
  const after = n - before
  const out: { start_date: string; end_date: string }[] = [{ start_date: addDaysISO(start, -before), end_date: addDaysISO(start, -1) }]
  if (after > 0) out.push({ start_date: addDaysISO(end || start, 1), end_date: addDaysISO(end || start, after) })
  return out
}

export async function assignServiceWork(p: {
  kind: UnassignedKind
  id: string
  technician_email: string
  start_date: string
  end_date: string
  travel?: { start_date: string; end_date: string }[]
}) {
  if (!supabase) throw new Error('Not connected.')
  const { data, error } = await supabase.rpc('assign_service_work', { p })
  if (error) throw error
  return data as { kind: string; technician_email: string; travel_entries?: number }
}

/** The list of work without a technician, shared by the page and the widget (one load, live). */
export function useUnassigned() {
  return useLiveQuery(['service_unassigned_list'], UNASSIGNED_SOURCES, loadUnassigned)
}
