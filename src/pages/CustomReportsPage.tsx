import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../components/Can'
import { buttonClass, Field, inputClass, narrowInputClass, secondaryButtonClass, Section } from '../components/form'
import PrintButton from '../components/print/PrintButton'
import ReportView from '../components/reports/ReportView'
import { useAuth } from '../lib/auth'
import { useCompany } from '../lib/company'
import { confirmAction } from '../lib/confirm'
import { friendlyError } from '../lib/format'
import { loadCatalog, periodText, rangeDates, RANGES, downloadReportXlsx, type BlockDef, type RangeKind, type ReportBlock } from '../lib/reports'
import { supabase } from '../lib/supabase'
import { ACTION, confirmText } from '../lib/wording'
import SearchSelect from '../components/SearchSelect'
import { useLiveReload } from '../lib/live'

type Template = {
  id: string
  owner_email: string
  owner_name: string | null
  name: string
  description: string | null
  blocks: string[]
  range_kind: RangeKind
  from_date: string | null
  to_date: string | null
  shared: boolean
  archived: boolean
}

/** Reports → Custom Reports: pick building blocks and dates, run, save as a template, print, PDF or Excel. */
export default function CustomReportsPage() {
  const { session } = useAuth()
  const me = session?.user.email?.toLowerCase() ?? ''
  const company = useCompany()
  const [params, setParams] = useSearchParams()
  const [catalog, setCatalog] = useState<BlockDef[]>([])
  const [templates, setTemplates] = useState<Template[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [chosen, setChosen] = useState<string[]>([])
  const [range, setRange] = useState<RangeKind>('last_month')
  const [custom, setCustom] = useState(() => rangeDates('last_30'))
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [shared, setShared] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [result, setResult] = useState<{
    blocks: ReportBlock[]
    from: string
    to: string
    title: string
  } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const allowed = useMemo(() => catalog.filter((b) => b.allowed), [catalog])
  const groups = useMemo(() => [...new Set(allowed.map((b) => b.group))], [allowed])
  const dates = range === 'custom' ? custom : rangeDates(range)

  const loadTemplates = useCallback(async () => {
    if (!supabase) return
    const { data } = await supabase.from('report_templates').select('*').order('name')
    setTemplates((data as Template[] | null) ?? [])
  }, [])
  useLiveReload(['report_templates'], loadTemplates)
  useEffect(() => {
    loadCatalog().then(setCatalog)
    // loadTemplates() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    loadTemplates()
  }, [loadTemplates])

  const run = useCallback(async (blocks: string[], from: string, to: string, title: string) => {
    if (!supabase || !blocks.length) return
    setBusy('run')
    const { data, error } = await supabase.rpc('run_report', {
      p_blocks: blocks,
      p_from: from,
      p_to: to,
    })
    setBusy(null)
    if (error) return toast.error(friendlyError(error))
    setResult({ blocks: (data as ReportBlock[]) ?? [], from, to, title })
  }, [])

  const applyTemplate = useCallback(
    (t: Template, andRun: boolean) => {
      const own = t.owner_email === me
      setChosen(t.blocks.filter((k) => catalog.some((c) => c.key === k && c.allowed)))
      setRange(t.range_kind)
      if (t.range_kind === 'custom' && t.from_date && t.to_date) setCustom({ from: t.from_date, to: t.to_date })
      setName(own ? t.name : `${t.name} (copy)`)
      setDescription(t.description ?? '')
      setShared(own && t.shared)
      setEditingId(own ? t.id : null)
      if (andRun) {
        const d = t.range_kind === 'custom' ? { from: t.from_date!, to: t.to_date! } : rangeDates(t.range_kind)
        run(t.blocks, d.from, d.to, t.name)
      }
    },
    [catalog, me, run],
  )
  // ?template=<id> opens and runs a saved template.
  const fromLink = params.get('template')
  useEffect(() => {
    const t = templates.find((x) => x.id === fromLink)
    if (!t || !catalog.length) return
    // Applying a template sets the form once the templates and catalog are loaded.
    // oxlint-disable-next-line react/set-state-in-effect
    applyTemplate(t, true)
    setParams({}, { replace: true })
  }, [fromLink, templates, catalog, applyTemplate, setParams])

  const toggle = (key: string, on: boolean) => setChosen(on ? [...chosen, key] : chosen.filter((k) => k !== key))
  const moveBlock = (i: number, d: -1 | 1) => {
    const n = [...chosen]
    ;[n[i], n[i + d]] = [n[i + d], n[i]]
    setChosen(n)
  }

  async function save(asNew: boolean) {
    if (!supabase) return
    if (!name.trim()) return toast.error('Enter a name for the template.')
    setBusy('save')
    const { data, error } = await supabase.rpc('save_report_template', {
      p: {
        id: asNew ? null : editingId,
        name: name.trim(),
        description,
        blocks: chosen,
        range_kind: range,
        from_date: range === 'custom' ? custom.from : null,
        to_date: range === 'custom' ? custom.to : null,
        shared,
      },
    })
    setBusy(null)
    if (error) return toast.error(friendlyError(error))
    setEditingId(data as string)
    toast.success('Template saved.')
    loadTemplates()
  }
  async function archive(t: Template, archived: boolean) {
    if (!supabase) return
    if (
      archived &&
      !(await confirmAction(confirmText.archive(`the template “${t.name}”`), {
        confirmLabel: ACTION.archive,
      }))
    )
      return
    const { error } = await supabase.rpc('archive_report_template', {
      p_id: t.id,
      p_archived: archived,
    })
    if (error) return toast.error(friendlyError(error))
    if (archived && editingId === t.id) setEditingId(null)
    loadTemplates()
  }
  async function pdf() {
    if (!result) return
    setBusy('pdf')
    try {
      const [{ buildReportPdf }, who] = await Promise.all([import('../lib/reportPdf'), supabase!.rpc('current_user_name')])
      const bytes = await buildReportPdf({
        title: result.title,
        period: periodText(result.from, result.to),
        printedBy: (who.data as string) || me,
        company,
        blocks: result.blocks,
      })
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `${result.title} ${result.from} to ${result.to}.pdf`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (e) {
      toast.error(friendlyError(e as Error))
    } finally {
      setBusy(null)
    }
  }
  async function excel() {
    if (!result) return
    setBusy('xlsx')
    try {
      await downloadReportXlsx(`${result.title} ${result.from} to ${result.to}.xlsx`, `${result.title} – ${periodText(result.from, result.to)}`, result.blocks)
    } finally {
      setBusy(null)
    }
  }

  const visibleTemplates = templates.filter((t) => showArchived || !t.archived)
  const title = name.trim() || 'Custom Report'

  return (
    <Can permission="reports.custom">
      <div className="space-y-5">
        <div>
          <h1 className="text-2xl font-semibold">Custom Reports</h1>
          <p className="mt-1 text-sm text-slate-600">
            Build a report from the same parts as the weekly summary email, for any dates. Only the parts you are allowed to see are offered, and each part only holds
            what you may see.
          </p>
        </div>

        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
          <Section title="Saved Templates">
            {visibleTemplates.length === 0 ? (
              <p className="text-sm text-slate-500">No templates yet. Choose parts and dates, then Save as Template.</p>
            ) : (
              <ul className="space-y-2 text-sm">
                {visibleTemplates.map((t) => (
                  <li
                    key={t.id}
                    className={`rounded-md border p-2 ${editingId === t.id ? 'border-blue-400 bg-blue-50' : 'border-slate-200'} ${t.archived ? 'opacity-60' : ''}`}
                  >
                    <p className="font-medium break-words">{t.name}</p>
                    <p className="text-xs text-slate-500">
                      {RANGES.find((r) => r.key === t.range_kind)?.label} · {t.blocks.length} part{t.blocks.length === 1 ? '' : 's'}
                      {t.owner_email !== me ? ` · shared by ${t.owner_name ?? t.owner_email}` : t.shared ? ' · shared' : ''}
                    </p>
                    {t.description && <p className="text-xs text-slate-600">{t.description}</p>}
                    <Can permission="reports.custom.run">
                      <div className="mt-1 flex flex-wrap gap-x-3 text-xs">
                        {!t.archived && (
                          <button type="button" className="underline" onClick={() => applyTemplate(t, true)}>
                            Run
                          </button>
                        )}
                        {!t.archived && (
                          <button type="button" className="underline" onClick={() => applyTemplate(t, false)}>
                            {t.owner_email === me ? ACTION.edit : 'Copy'}
                          </button>
                        )}
                        {t.owner_email === me && (
                          <Can permission="reports.custom.save" level="edit">
                            <button type="button" className="underline" onClick={() => archive(t, !t.archived)}>
                              {t.archived ? ACTION.restore : ACTION.archive}
                            </button>
                          </Can>
                        )}
                      </div>
                    </Can>
                  </li>
                ))}
              </ul>
            )}
            <Can permission="reports.custom.save" level="edit">
              <label className="mt-3 flex items-center gap-2 text-sm">
                <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
                {ACTION.showArchived}
              </label>
            </Can>
          </Section>

          <Section title="Build a Report">
            <div className="space-y-4 text-sm">
              <Can permission="reports.custom.run">
                <div className="flex flex-wrap items-end gap-3">
                  <Field label="Dates" htmlFor="report-range">
                    <SearchSelect id="report-range" className={`${narrowInputClass} w-48`} value={range} onChange={(e) => setRange(e.target.value as RangeKind)}>
                      {RANGES.map((r) => (
                        <option key={r.key} value={r.key}>
                          {r.label}
                        </option>
                      ))}
                    </SearchSelect>
                  </Field>
                  {range === 'custom' ? (
                    <>
                      <Field label="From" htmlFor="report-from">
                        <input
                          id="report-from"
                          type="date"
                          className={`${narrowInputClass} w-40`}
                          value={custom.from}
                          onChange={(e) => e.target.value && setCustom({ ...custom, from: e.target.value })}
                        />
                      </Field>
                      <Field label="To" htmlFor="report-to">
                        <input
                          id="report-to"
                          type="date"
                          className={`${narrowInputClass} w-40`}
                          value={custom.to}
                          onChange={(e) => e.target.value && setCustom({ ...custom, to: e.target.value })}
                        />
                      </Field>
                    </>
                  ) : (
                    <p className="pb-2 text-slate-600">{periodText(dates.from, dates.to)}</p>
                  )}
                </div>
              </Can>

              {allowed.length === 0 ? (
                <p className="text-slate-500">{catalog.length ? 'You are not allowed any report parts yet. Ask an administrator.' : 'Loading…'}</p>
              ) : (
                <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr))]">
                  {groups.map((g) => (
                    <fieldset key={g} className="min-w-0 rounded-md border border-slate-200 p-2">
                      <legend className="px-1 text-xs font-semibold text-slate-600">{g}</legend>
                      <Can permission="reports.custom.run">
                        {allowed
                          .filter((b) => b.group === g)
                          .map((b) => (
                            <label key={b.key} className="flex items-start gap-2 py-0.5" title={b.description}>
                              <input type="checkbox" className="mt-1" checked={chosen.includes(b.key)} onChange={(e) => toggle(b.key, e.target.checked)} />
                              <span>
                                {b.title}
                                <span className="block text-xs text-slate-500">{b.description}</span>
                              </span>
                            </label>
                          ))}
                      </Can>
                    </fieldset>
                  ))}
                </div>
              )}

              {chosen.length > 1 && (
                <div>
                  <p className="mb-1 text-xs font-semibold text-slate-600">Order in the report</p>
                  <ol className="space-y-1">
                    {chosen.map((k, i) => (
                      <li key={k} className="flex items-center gap-2">
                        <span className="w-5 text-right text-xs text-slate-500">{i + 1}.</span>
                        <span className="min-w-0 flex-1">{catalog.find((c) => c.key === k)?.title ?? k}</span>
                        <Can permission="reports.custom.run">
                          <button
                            type="button"
                            className="rounded border border-slate-300 px-1.5 disabled:opacity-40"
                            aria-label="Move up"
                            disabled={i === 0}
                            onClick={() => moveBlock(i, -1)}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className="rounded border border-slate-300 px-1.5 disabled:opacity-40"
                            aria-label="Move down"
                            disabled={i === chosen.length - 1}
                            onClick={() => moveBlock(i, 1)}
                          >
                            ↓
                          </button>
                        </Can>
                      </li>
                    ))}
                  </ol>
                </div>
              )}

              <Can permission="reports.custom.save" level="edit">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Name" htmlFor="report-name">
                    <input
                      id="report-name"
                      className={inputClass}
                      maxLength={120}
                      placeholder="For example “Monthly Money”"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </Field>
                  <Field label="Description (optional)" htmlFor="report-description">
                    <input id="report-description" className={inputClass} maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} />
                  </Field>
                </div>
              </Can>

              <div className="flex flex-wrap items-center gap-2">
                <Can permission="reports.custom.run">
                  <button type="button" className={buttonClass} disabled={!chosen.length || busy !== null} onClick={() => run(chosen, dates.from, dates.to, title)}>
                    {busy === 'run' ? 'Working…' : 'Run Report'}
                  </button>
                </Can>
                <Can permission="reports.custom.save" level="edit">
                  <button type="button" className={secondaryButtonClass} disabled={!chosen.length || !name.trim() || busy !== null} onClick={() => save(!editingId)}>
                    {editingId ? ACTION.save : 'Save as Template'}
                  </button>
                  {editingId && (
                    <button type="button" className={secondaryButtonClass} disabled={!chosen.length || !name.trim() || busy !== null} onClick={() => save(true)}>
                      Save as a New Template
                    </button>
                  )}
                </Can>
                <Can permission="reports.custom.share" level="edit">
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
                    Share with everyone who has Custom Reports
                  </label>
                </Can>
              </div>
            </div>
          </Section>
        </div>

        {result && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-xl font-semibold">{result.title}</h2>
                <p className="text-sm text-slate-600">{periodText(result.from, result.to)}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Can permission="reports.custom.print">
                  <PrintButton title={result.title} subtitle={periodText(result.from, result.to)} />
                </Can>
                <Can permission="reports.custom.export">
                  <button type="button" className={secondaryButtonClass} disabled={busy !== null} onClick={pdf}>
                    {busy === 'pdf' ? 'Preparing…' : 'Download PDF'}
                  </button>
                  <button type="button" className={secondaryButtonClass} disabled={busy !== null} onClick={excel}>
                    {busy === 'xlsx' ? 'Preparing…' : 'Download Excel'}
                  </button>
                </Can>
              </div>
            </div>
            <ReportView blocks={result.blocks} />
          </div>
        )}
      </div>
    </Can>
  )
}
