import { showDate } from './dates'

/** The shape of report blocks and how their values are written (pure: also used by the PDF builder and its test). */
export type ColType = 'text' | 'number' | 'money' | 'hours' | 'date' | 'percent'
export type ReportTable = { title: string; columns: { label: string; type: ColType }[]; rows: unknown[][]; total: unknown[] | null; empty: string }
export type ReportBlock = {
  key: string
  title: string
  group: string
  from: string
  to: string
  denied?: boolean
  summary?: { label: string; value: unknown; type: ColType }[]
  tables?: ReportTable[]
  notes?: string[]
}
export const periodText = (from: string, to: string) => `${showDate(from)} – ${showDate(to)}`

const money = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', currencyDisplay: 'narrowSymbol' })
/** One value as text, by column type. */
export function cellText(v: unknown, type: ColType): string {
  if (v === null || v === undefined || v === '') return '–'
  const n = Number(v)
  switch (type) {
    case 'money': return Number.isNaN(n) ? String(v) : money.format(n)
    case 'hours': return Number.isNaN(n) ? String(v) : `${(Math.round(n * 10) / 10).toLocaleString('en-CA')} h`
    case 'percent': return Number.isNaN(n) ? String(v) : `${n.toLocaleString('en-CA', { maximumFractionDigits: 1 })}%`
    case 'number': return Number.isNaN(n) ? String(v) : n.toLocaleString('en-CA', { maximumFractionDigits: 1 })
    case 'date': return /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? showDate(String(v).slice(0, 10), 'EEE, MMM d, yyyy') : String(v)
    default: return String(v)
  }
}
/** The first cell of a total row is a label; the others follow the column type. */
export const totalText = (t: ReportTable, i: number) => (i === 0 ? String(t.total?.[0] ?? 'Total') : cellText(t.total?.[i], t.columns[i]?.type ?? 'text'))
export const isNumeric = (type: ColType) => type !== 'text' && type !== 'date'

