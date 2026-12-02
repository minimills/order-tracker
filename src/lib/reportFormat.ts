import { showDate } from './dates'

/** The shape of report blocks and how their values are written (pure: also used by the PDF builder and its test). */
export type ColType = 'text' | 'number' | 'money' | 'hours' | 'date' | 'percent'
export type ReportTable = { title: string; columns: { label: string; type: ColType }[]; rows: unknown[][]; total: unknown[] | null; empty: string }
/** Long texts (a project description, progress log entries): a heading, then labelled paragraphs. */
export type ReportText = { title: string; items: { label: string; text: string }[] }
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
  texts?: ReportText[]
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

/** Every table and text of the blocks as CSV rows (one file): a title line, the headings, the rows, a blank line. */
export function reportCsvRows(blocks: ReportBlock[]): (string | number | null)[][] {
  const out: (string | number | null)[][] = []
  for (const b of blocks) {
    if (b.denied) continue
    if (b.summary?.length) {
      out.push([`${b.title} – summary`])
      for (const s of b.summary) out.push([s.label, isNumeric(s.type) && s.value != null ? Number(s.value) : cellText(s.value, s.type)])
      out.push([])
    }
    for (const t of b.tables ?? []) {
      out.push([`${b.title} – ${t.title}`])
      out.push(t.columns.map((c) => c.label))
      for (const r of t.rows) out.push(r.map((v, i) => (v == null ? null : isNumeric(t.columns[i]?.type ?? 'text') ? Number(v) : t.columns[i]?.type === 'date' ? String(v).slice(0, 10) : String(v))))
      if (t.total) out.push(t.total.map((v, i) => (i === 0 ? String(v ?? 'Total') : v == null ? null : Number(v))))
      out.push([])
    }
    for (const x of b.texts ?? []) {
      out.push([`${b.title} – ${x.title}`])
      for (const i of x.items) out.push([i.label, i.text])
      out.push([])
    }
  }
  return out
}

