// @permission-scope prototyping.report, prototyping.report.export, prototyping.labour_cost
/*
 * Project summary report: the project and team, hours by person, task and month
 * (with labour cost from pay rates where permitted), materials and costs, the
 * timeline and the progress log, for chosen dates. proto_report() builds it with
 * the person's own permissions; the same blocks as Custom Reports, so it prints
 * and exports (PDF, Excel, CSV) the same way.
 */
import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../Can'
import PrintButton from '../print/PrintButton'
import ReportView from '../reports/ReportView'
import { Field, narrowInputClass, secondaryButtonClass } from '../form'
import { useAuth } from '../../lib/auth'
import { useCompany } from '../../lib/company'
import { downloadCsv } from '../../lib/csv'
import { friendlyError } from '../../lib/format'
import { usePermissions } from '../../lib/permissions'
import { type Project } from '../../lib/prototyping'
import { downloadReportXlsx, periodText, reportCsvRows, type ReportBlock } from '../../lib/reports'
import { supabase } from '../../lib/supabase'
import { useLiveReload } from '../../lib/live'

export default function ProjectReport({ project }: { project: Project }) {
  const { session } = useAuth()
  const { can } = usePermissions()
  const company = useCompany()
  const [params, setParams] = useSearchParams()
  const from = params.get('rfrom') ?? ''
  const to = params.get('rto') ?? ''
  const [blocks, setBlocks] = useState<ReportBlock[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const set = (k: string, v: string | null) => {
    const next = new URLSearchParams(params)
    if (v) next.set(k, v)
    else next.delete(k)
    setParams(next, { replace: true })
  }
  const load = useCallback(async () => {
    if (!supabase) return
    const { data, error } = await supabase.rpc('proto_report', { p_project: project.id, p_from: from || null, p_to: to || null })
    if (error) {
      toast.error(friendlyError(error))
      setBlocks([])
      return
    }
    setBlocks((data as ReportBlock[] | null) ?? [])
  }, [project.id, from, to])
  useLiveReload(['proto_report'], load)
  useEffect(() => {
    load()
  }, [load])

  const period = blocks?.[0] ? periodText(blocks[0].from, blocks[0].to) : ''
  const title = `${project.code} ${project.name} – Project Summary`
  const fileBase = `${project.code} project summary ${blocks?.[0]?.from ?? ''} to ${blocks?.[0]?.to ?? ''}`

  async function pdf() {
    if (!blocks) return
    setBusy('pdf')
    try {
      const [{ buildReportPdf }, who] = await Promise.all([import('../../lib/reportPdf'), supabase!.rpc('current_user_name')])
      const bytes = await buildReportPdf({ title, period, printedBy: (who.data as string) || session?.user.email || '', company, blocks })
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `${fileBase}.pdf`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (e) {
      toast.error(friendlyError(e as Error))
    } finally {
      setBusy(null)
    }
  }
  async function excel() {
    if (!blocks) return
    setBusy('xlsx')
    try {
      await downloadReportXlsx(`${fileBase}.xlsx`, `${title} – ${period}`, blocks)
    } finally {
      setBusy(null)
    }
  }
  function csv() {
    if (!blocks) return
    downloadCsv(`${fileBase}.csv`, [title, period], reportCsvRows(blocks))
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="From" htmlFor="pr-from" hint="Empty = the project start.">
          <input id="pr-from" type="date" className={narrowInputClass} value={from} onChange={(e) => set('rfrom', e.target.value || null)} />
        </Field>
        <Field label="To" htmlFor="pr-to" hint="Empty = today or the end date.">
          <input id="pr-to" type="date" className={narrowInputClass} value={to} onChange={(e) => set('rto', e.target.value || null)} />
        </Field>
        <Can permission="prototyping.report.export">
          <div className="ml-auto flex flex-wrap gap-2">
            <PrintButton title={title} subtitle={period} />
            <button type="button" className={secondaryButtonClass} disabled={!blocks?.length || busy !== null} onClick={pdf}>
              {busy === 'pdf' ? 'Preparing…' : 'Download PDF'}
            </button>
            <button type="button" className={secondaryButtonClass} disabled={!blocks?.length || busy !== null} onClick={excel}>
              {busy === 'xlsx' ? 'Preparing…' : 'Download Excel'}
            </button>
            <button type="button" className={secondaryButtonClass} disabled={!blocks?.length} onClick={csv}>
              Download CSV
            </button>
          </div>
        </Can>
      </div>
      {!can('prototyping.labour_cost') && <p className="text-xs text-slate-500">Labour cost is shown only to people allowed to see pay rates and everyone’s project hours.</p>}
      {blocks === null ? <p className="text-sm text-slate-500">Loading…</p> : <ReportView blocks={blocks} />}
    </div>
  )
}
