/**
 * Subscriptions (software and services the company pays for). See CLAUDE.md →
 * SUBSCRIPTIONS. The app reads `subscription_list` (money left out without
 * subscriptions.costs) and writes only through the functions of migration 0066.
 */
import { supabase } from './supabase'
import { todayISO } from './dates'

export type Period = 'week' | 'month' | 'quarter' | 'year'
export type SubStatus = 'active' | 'cancel_pending' | 'cancelled'
export type Decision = 'keep' | 'cancel' | 'not_using'

export const PERIODS: { key: Period; label: string; every: string }[] = [
  { key: 'week', label: 'Weekly', every: 'a week' },
  { key: 'month', label: 'Monthly', every: 'a month' },
  { key: 'quarter', label: 'Every 3 months', every: 'every 3 months' },
  { key: 'year', label: 'Yearly', every: 'a year' },
]
export const periodOf = (p: string) => PERIODS.find((x) => x.key === p) ?? PERIODS[1]

export const SUB_STATUSES: { key: SubStatus; label: string; tone: string }[] = [
  { key: 'active', label: 'Active', tone: 'bg-green-100 text-green-800' },
  { key: 'cancel_pending', label: 'Cancel before renewal', tone: 'bg-amber-100 text-amber-800' },
  { key: 'cancelled', label: 'Cancelled', tone: 'bg-slate-100 text-slate-700' },
]
export const statusOf = (s: string) => SUB_STATUSES.find((x) => x.key === s) ?? SUB_STATUSES[0]

export const DECISIONS: { key: Decision; label: string; done: string }[] = [
  { key: 'keep', label: 'Keep', done: 'Keep' },
  { key: 'cancel', label: 'Cancel Before Renewal', done: 'Cancel before renewal' },
  { key: 'not_using', label: 'Not Using It', done: 'Asked the users whether they still use it' },
]

export type Person = { email: string; name: string }

export type SubscriptionRow = {
  id: string
  name: string
  vendor: string | null
  plan: string | null
  period: Period
  renewal_date: string | null
  status: SubStatus
  start_date: string
  end_date: string | null
  cancelled_on: string | null
  owner_email: string | null
  owner_name: string | null
  login_url: string | null
  notes: string | null
  remind_days: number[] | null
  notify_users: boolean
  notify_owner: boolean
  notify_admins: boolean
  archived: boolean
  created_at: string
  created_by_name: string | null
  updated_at: string
  updated_by_name: string | null
  /** Empty without permission to see costs. */
  amount: number | null
  currency: 'CAD' | 'USD' | null
  payment_method: string | null
  monthly_cad: number | null
  yearly_cad: number | null
  users_count: number
  monthly_per_user_cad: number | null
  users: Person[]
  i_use: boolean
  decision: { decision: Decision; by_name: string; at: string; note: string | null } | null
  open_checks: number
  my_open_check: string | null
  can_edit: boolean
  can_decide: boolean
}

export type Totals = {
  monthly_cad: number
  yearly_cad: number
  spent_this_year_cad: number
  spent_last_year_cad: number
  renewing_soon_cad: number
  horizon_days: number
  active: number
  exchange_rate: number
}

export type SubscriptionSettings = { remind_days: number[]; horizon_days: number; send_hour: number }

export async function loadSubscriptions(archived = false): Promise<SubscriptionRow[]> {
  if (!supabase) return []
  const { data } = await supabase.from('subscription_list').select('*').eq('archived', archived).order('name')
  return ((data as SubscriptionRow[] | null) ?? []).map(numbers)
}

export async function loadSubscription(id: string): Promise<SubscriptionRow | null> {
  if (!supabase) return null
  const { data } = await supabase.from('subscription_list').select('*').eq('id', id).maybeSingle()
  return data ? numbers(data as SubscriptionRow) : null
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))
function numbers(r: SubscriptionRow): SubscriptionRow {
  return { ...r, amount: num(r.amount), monthly_cad: num(r.monthly_cad), yearly_cad: num(r.yearly_cad), monthly_per_user_cad: num(r.monthly_per_user_cad) }
}

/** Days from today (Halifax) to a date; negative = passed. */
export function daysUntil(iso: string | null) {
  if (!iso) return null
  return Math.round((Date.parse(`${iso}T12:00:00Z`) - Date.parse(`${todayISO()}T12:00:00Z`)) / 86_400_000)
}
export function renewalText(iso: string | null) {
  const d = daysUntil(iso)
  if (d === null) return 'No renewal date'
  if (d < 0) return `${-d} day${d === -1 ? '' : 's'} ago`
  if (d === 0) return 'Today'
  if (d === 1) return 'Tomorrow'
  return `In ${d} days`
}

/** Payment method labels must not hold card numbers (the database checks the same). */
export const looksLikeCardNumber = (s: string) => /\d{7,}/.test(s.replace(/[\s.-]/g, ''))
