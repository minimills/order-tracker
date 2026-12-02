import { addDaysISO, mondayOf, todayISO } from './dates'
import { cellText, isNumeric, type ReportBlock } from './reportFormat'
import { supabase } from './supabase'

export * from './reportFormat'

/**
 * Report building blocks: the SAME blocks make the weekly summary email
 * (worked out in the database) and Custom Reports. The database decides
 * which blocks a person may see (`report_catalog()`) and works each one out
 * with that person's own permissions (`run_report()`).
 */
export type BlockDef = { key: string; title: string; group: string; description: string; perms: string[]; allowed: boolean }

export type RangeKind =
  | 'this_week' | 'last_week' | 'this_month' | 'last_month' | 'this_quarter' | 'last_quarter'
  | 'this_year' | 'last_year' | 'last_7' | 'last_30' | 'last_90' | 'custom'
export const RANGES: { key: RangeKind; label: string }[] = [
  { key: 'this_week', label: 'This week' },
  { key: 'last_week', label: 'Last week' },
  { key: 'this_month', label: 'This month' },
  { key: 'last_month', label: 'Last month' },
  { key: 'this_quarter', label: 'This quarter' },
  { key: 'last_quarter', label: 'Last quarter' },
  { key: 'this_year', label: 'This year' },
  { key: 'last_year', label: 'Last year' },
  { key: 'last_7', label: 'Last 7 days' },
  { key: 'last_30', label: 'Last 30 days' },
  { key: 'last_90', label: 'Last 90 days' },
  { key: 'custom', label: 'Choose dates' },
]

const ymd = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10)

/** The dates of a range, worked out from today (Halifax). */
export function rangeDates(kind: RangeKind, from?: string | null, to?: string | null): { from: string; to: string } {
  const today = todayISO()
  const y = Number(today.slice(0, 4))
  const m = Number(today.slice(5, 7)) - 1
  const q = Math.floor(m / 3) * 3
  switch (kind) {
    case 'this_week': return { from: mondayOf(today), to: addDaysISO(mondayOf(today), 6) }
    case 'last_week': return { from: addDaysISO(mondayOf(today), -7), to: addDaysISO(mondayOf(today), -1) }
    case 'this_month': return { from: ymd(y, m, 1), to: ymd(y, m + 1, 0) }
    case 'last_month': return { from: ymd(y, m - 1, 1), to: ymd(y, m, 0) }
    case 'this_quarter': return { from: ymd(y, q, 1), to: ymd(y, q + 3, 0) }
    case 'last_quarter': return { from: ymd(y, q - 3, 1), to: ymd(y, q, 0) }
    case 'this_year': return { from: ymd(y, 0, 1), to: ymd(y, 11, 31) }
    case 'last_year': return { from: ymd(y - 1, 0, 1), to: ymd(y - 1, 11, 31) }
    case 'last_7': return { from: addDaysISO(today, -6), to: today }
    case 'last_30': return { from: addDaysISO(today, -29), to: today }
    case 'last_90': return { from: addDaysISO(today, -89), to: today }
    default: return { from: from || addDaysISO(today, -29), to: to || today }
  }
}


export async function loadCatalog(): Promise<BlockDef[]> {
  if (!supabase) return []
  const { data } = await supabase.rpc('report_catalog')
  return (data as BlockDef[] | null) ?? []
}

/** Excel: a sheet with the summaries, then one sheet per table (in the person's own data only). */
export async function downloadReportXlsx(filename: string, title: string, blocks: ReportBlock[]) {
  const XLSX = await import('xlsx')
  const wb = XLSX.utils.book_new()
  const names = new Set<string>()
  const sheetName = (s: string) => {
    let base = s.replace(/[[\]*?/\\:]/g, ' ').slice(0, 28)
    let n = base
    for (let i = 2; names.has(n); i++) n = `${base.slice(0, 26)} ${i}`
    names.add(n)
    base = n
    return base
  }
  const summary: unknown[][] = [[title], []]
  for (const b of blocks) {
    summary.push([b.title, b.denied ? 'You do not have access to this part.' : ''])
    for (const s of b.summary ?? []) summary.push([s.label, isNumeric(s.type) && s.value != null ? Number(s.value) : cellText(s.value, s.type)])
    for (const n of b.notes ?? []) summary.push([n])
    summary.push([])
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), sheetName('Summary'))
  for (const b of blocks) {
    if (!b.texts?.length) continue
    const rows: unknown[][] = [['Heading', 'Part', 'Text']]
    for (const x of b.texts) for (const i of x.items) rows.push([x.title, i.label, i.text])
    const ws = XLSX.utils.aoa_to_sheet(rows)
    ws['!cols'] = [{ wch: 50 }, { wch: 30 }, { wch: 100 }]
    XLSX.utils.book_append_sheet(wb, ws, sheetName(`${b.title} text`))
  }
  for (const b of blocks) {
    for (const t of b.tables ?? []) {
      if (!t.rows.length) continue
      const rows = [
        t.columns.map((c) => c.label),
        ...t.rows.map((r) => r.map((v, i) => (v == null ? null : isNumeric(t.columns[i]?.type ?? 'text') ? Number(v) : t.columns[i]?.type === 'date' ? String(v).slice(0, 10) : v))),
      ]
      if (t.total) rows.push(t.total.map((v, i) => (i === 0 ? v ?? 'Total' : v == null ? null : Number(v))))
      const ws = XLSX.utils.aoa_to_sheet(rows)
      ws['!cols'] = t.columns.map((c, i) => ({ wch: Math.min(50, Math.max(c.label.length, ...t.rows.map((r) => String(r[i] ?? '').length)) + 2) }))
      XLSX.utils.book_append_sheet(wb, ws, sheetName(`${b.title} ${t.title}`))
    }
  }
  XLSX.writeFile(wb, filename)
}
