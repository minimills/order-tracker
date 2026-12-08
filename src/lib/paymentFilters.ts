/**
 * Payments page filters (0069): pure rules, kept apart from the page so
 * `scripts/test-payment-filters.mjs` can test them. Every filter lives in the
 * page address, so a filtered list can be bookmarked or shared.
 */
import { addDaysISO, mondayOf } from './dates'

/** The fields of a payment the filters look at (a PaymentRow has all of them). */
export type FilterablePayment = {
  currency: string
  customer_id: string
  customer_country: string | null
  remaining: number
  amount: number
  due_date: string | null
  received_date: string | null
}

export type DueWhen = '' | 'overdue' | 'this_week' | 'next_week' | 'this_month' | 'before' | 'after' | 'between'

export const DUE_WHEN: { value: DueWhen; label: string }[] = [
  { value: '', label: 'Any due date' },
  { value: 'overdue', label: 'Overdue' },
  { value: 'this_week', label: 'Due this week' },
  { value: 'next_week', label: 'Due next week' },
  { value: 'this_month', label: 'Due this month' },
  { value: 'before', label: 'Due before a date' },
  { value: 'after', label: 'Due after a date' },
  { value: 'between', label: 'Due between two dates' },
]

export type PaidFilter = 'unpaid' | 'paid' | 'all'

export type PaymentFilters = {
  when: DueWhen
  /** "before" / "after": the date; "between": the first date. */
  date: string
  /** "between": the last date. */
  date2: string
  /** "overdue": at least this many days late ('' = any). */
  overdueDays: string
  paid: PaidFilter
  currency: string
  customer: string
  country: string
  /** Totals of money expected by this date ('' = the end of the chosen period, else today + 30 days). */
  by: string
}

export const DEFAULT_FILTERS: PaymentFilters = {
  when: '',
  date: '',
  date2: '',
  overdueDays: '',
  paid: 'unpaid',
  currency: '',
  customer: '',
  country: '',
  by: '',
}

const KEYS = Object.keys(DEFAULT_FILTERS) as (keyof PaymentFilters)[]

export function readPaymentFilters(p: URLSearchParams): PaymentFilters {
  const f = { ...DEFAULT_FILTERS }
  for (const k of KEYS) {
    const v = p.get(k)
    if (v !== null) (f as Record<string, string>)[k] = v
  }
  if (!DUE_WHEN.some((w) => w.value === f.when)) f.when = ''
  if (!['unpaid', 'paid', 'all'].includes(f.paid)) f.paid = 'unpaid'
  return f
}

export function writePaymentFilters(f: PaymentFilters): URLSearchParams {
  const p = new URLSearchParams()
  for (const k of KEYS) if (f[k] !== DEFAULT_FILTERS[k]) p.set(k, f[k])
  return p
}

export function filtersOn(f: PaymentFilters) {
  return KEYS.some((k) => k !== 'by' && f[k] !== DEFAULT_FILTERS[k])
}

/** The due dates [from, to] a choice covers (either end may be empty = open). */
export function dueRange(f: PaymentFilters, today: string): [string, string] {
  switch (f.when) {
    case 'overdue': {
      const days = Math.max(0, Math.floor(Number(f.overdueDays) || 0))
      // Overdue = due before today; "at least N days" = due on or before today − N.
      return ['', addDaysISO(today, -Math.max(1, days))]
    }
    case 'this_week': {
      const mon = mondayOf(today)
      return [mon, addDaysISO(mon, 6)]
    }
    case 'next_week': {
      const mon = addDaysISO(mondayOf(today), 7)
      return [mon, addDaysISO(mon, 6)]
    }
    case 'this_month': {
      const first = `${today.slice(0, 7)}-01`
      const next = new Date(`${first}T12:00:00Z`)
      next.setUTCMonth(next.getUTCMonth() + 1)
      return [first, addDaysISO(next.toISOString().slice(0, 10), -1)]
    }
    case 'before':
      return ['', f.date ? addDaysISO(f.date, -1) : '']
    case 'after':
      return [f.date ? addDaysISO(f.date, 1) : '', '']
    case 'between': {
      const [a, b] = [f.date, f.date2].filter(Boolean).sort()
      return [a ?? '', b ?? a ?? '']
    }
    default:
      return ['', '']
  }
}

export const isPaid = (p: FilterablePayment) => Number(p.remaining) <= 0

/** How many days a payment is late today (0 when not late or paid). */
export function daysLate(p: FilterablePayment, today: string) {
  if (isPaid(p) || !p.due_date || p.due_date >= today) return 0
  return Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${p.due_date}T12:00:00Z`)) / 86400000)
}

export function filterPayments<T extends FilterablePayment>(rows: T[], f: PaymentFilters, today: string): T[] {
  const [from, to] = dueRange(f, today)
  const dated = f.when !== '' && (from !== '' || to !== '')
  return rows.filter((p) => {
    if (f.paid === 'unpaid' && isPaid(p)) return false
    if (f.paid === 'paid' && !isPaid(p)) return false
    // "Overdue" is about money still owed.
    if (f.when === 'overdue' && isPaid(p)) return false
    if (dated) {
      if (!p.due_date) return false
      if (from && p.due_date < from) return false
      if (to && p.due_date > to) return false
    }
    if (f.currency && p.currency !== f.currency) return false
    if (f.customer && p.customer_id !== f.customer) return false
    if (f.country && (p.customer_country ?? '') !== f.country) return false
    return true
  })
}

/** The date the "expected by" totals use. */
export function expectedBy(f: PaymentFilters, today: string) {
  if (f.by) return f.by
  const [, to] = dueRange(f, today)
  return to && to >= today ? to : addDaysISO(today, 30)
}

/**
 * Money still owed that is due on or before `by` (overdue money counts: it is
 * expected as soon as possible), per currency, never converted.
 */
export function expectedTotals(rows: FilterablePayment[], by: string): { currency: string; amount: number; count: number }[] {
  const sums = new Map<string, { amount: number; count: number }>()
  for (const p of rows) {
    if (isPaid(p) || !p.due_date || p.due_date > by) continue
    const s = sums.get(p.currency) ?? { amount: 0, count: 0 }
    s.amount += Number(p.remaining)
    s.count++
    sums.set(p.currency, s)
  }
  return [...sums.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, s]) => ({ currency, amount: Math.round(s.amount * 100) / 100, count: s.count }))
}
