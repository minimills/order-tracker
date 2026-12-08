// @permission-scope prototyping, prototyping.filters, prototyping.create, prototyping.all
/*
 * Prototyping (/prototyping): R&D projects kept for grant and tax-credit claims.
 * Tabs: Projects (cards, search and filters in the address) and My Hours (?tab=hours:
 * the person's own hours per day for one week, across every project they are on,
 * including time on task timers of the project boards).
 * The route is wrapped in <Page permission="prototyping">; the database decides
 * which projects each person sees (proto_project_list) and checks every change.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../components/Can'
import Icon from '../components/Icon'
import PrintButton from '../components/print/PrintButton'
import HoursDialog from '../components/prototyping/HoursDialog'
import { buttonClass, Field, inputClass, Modal, narrowInputClass, secondaryButtonClass } from '../components/form'
import { useAuth } from '../lib/auth'
import { addDaysISO, mondayOf, showDate, todayISO } from '../lib/dates'
import { friendlyError } from '../lib/format'
import { usePermissions } from '../lib/permissions'
import {
  hoursText,
  loadHours,
  loadMyProjects,
  PROTO_STATUSES,
  statusOf,
  sumHours,
  weekDays,
  type HoursRow,
  type MyProject,
  type ProjectListRow,
} from '../lib/prototyping'
import { supabase } from '../lib/supabase'
import { ACTION } from '../lib/wording'
import SearchSelect from '../components/SearchSelect'
import { useLiveReload } from '../lib/live'

export default function PrototypingPage() {
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab') === 'hours' ? 'hours' : 'projects'
  const set = (key: string, value: string | null) => {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next, { replace: true })
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">Prototyping</h1>
          <p className="mt-1 text-sm text-slate-600">
            R&amp;D projects with the records a grant or tax-credit claim (for example SR&amp;ED or IRAP) asks for: the technical uncertainty, hours per person and task, costs with receipts, and a dated progress log.
          </p>
        </div>
        <Can permission="prototyping.print">
          <PrintButton title={tab === 'hours' ? 'My R&D Hours' : 'R&D Projects'} />
        </Can>
      </div>
      <div className="flex gap-1 overflow-x-auto border-b border-slate-200" role="tablist" aria-label="Prototyping">
        {[
          { key: 'projects', label: 'Projects' },
          { key: 'hours', label: 'My Hours' },
        ].map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            className={`-mb-px border-b-2 px-3 py-2 text-sm whitespace-nowrap ${tab === t.key ? 'border-slate-900 font-semibold' : 'border-transparent text-slate-600'}`}
            onClick={() => set('tab', t.key === 'projects' ? null : t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'projects' ? <ProjectList params={params} set={set} /> : <MyHours params={params} set={set} />}
    </div>
  )
}

function ProjectList({ params, set }: { params: URLSearchParams; set: (k: string, v: string | null) => void }) {
  const { can } = usePermissions()
  const [rows, setRows] = useState<ProjectListRow[] | null>(null)
  const [creating, setCreating] = useState(false)
  const q = params.get('q') ?? ''
  const status = params.get('status') ?? 'open'
  const mineOnly = params.get('mine') === '1'
  const archived = params.get('archived') === '1'

  const load = useCallback(async () => {
    if (!supabase) return
    const { data, error } = await supabase.rpc('proto_project_list', { p_archived: archived })
    if (error) toast.error(friendlyError(error))
    setRows((data as ProjectListRow[] | null) ?? [])
  }, [archived])
  useLiveReload(['proto_project_list'], load)
  useEffect(() => {
    load()
  }, [load])

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return (rows ?? []).filter(
      (r) =>
        (!needle || `${r.code} ${r.name} ${r.lead_name ?? ''} ${r.programs.join(' ')}`.toLowerCase().includes(needle)) &&
        (status === 'all' || (status === 'open' ? ['planned', 'active', 'on_hold'].includes(r.status) : r.status === status)) &&
        (!mineOnly || r.mine),
    )
  }, [rows, q, status, mineOnly])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Can permission="prototyping.filters">
          <Field label="Search" htmlFor="pr-q">
            <input id="pr-q" className={`${narrowInputClass} w-56`} value={q} placeholder="Project, lead or program" onChange={(e) => set('q', e.target.value || null)} />
          </Field>
          <Field label="Status" htmlFor="pr-status">
            <SearchSelect id="pr-status" className={narrowInputClass} value={status} onChange={(e) => set('status', e.target.value === 'open' ? null : e.target.value)}>
              <option value="open">Planned, active and on hold</option>
              <option value="all">Every status</option>
              {PROTO_STATUSES.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </SearchSelect>
          </Field>
          {can('prototyping.all') && (
            <label className="flex items-center gap-2 pb-2 text-sm">
              <input type="checkbox" checked={mineOnly} onChange={(e) => set('mine', e.target.checked ? '1' : null)} />
              Only projects I am on
            </label>
          )}
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input type="checkbox" checked={archived} onChange={(e) => set('archived', e.target.checked ? '1' : null)} />
            Show archived
          </label>
        </Can>
        <Can permission="prototyping.create" level="edit">
          <button type="button" className={`${buttonClass} ml-auto`} onClick={() => setCreating(true)}>
            Create Project
          </button>
        </Can>
      </div>

      {rows === null ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-500">
          {rows.length === 0 ? 'No R&D projects yet. Projects you are on (or every project, with that permission) are listed here.' : 'No projects match the filters.'}
        </p>
      ) : (
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,20rem),1fr))]">
          {shown.map((r) => {
            const s = statusOf(r.status)
            return (
              <Link key={r.id} to={`/prototyping/${r.id}`} className="min-w-0 rounded-lg border border-slate-200 bg-white p-4 hover:border-slate-400">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-slate-500">{r.code}</p>
                    <h2 className="truncate font-semibold">{r.name}</h2>
                  </div>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${s.tone}`}>{s.label}</span>
                </div>
                <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
                  <dt className="text-slate-500">Lead</dt>
                  <dd className="truncate">{r.lead_name ?? '—'}</dd>
                  <dt className="text-slate-500">Dates</dt>
                  <dd>
                    {showDate(r.start_date, 'MMM d, yyyy')} – {r.end_date ? showDate(r.end_date, 'MMM d, yyyy') : 'open'}
                  </dd>
                  <dt className="text-slate-500">Team</dt>
                  <dd>
                    {r.team_count} {r.team_count === 1 ? 'person' : 'people'}
                    {r.mine ? ' · you are on it' : ''}
                  </dd>
                </dl>
                {r.programs.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1">
                    {r.programs.map((p) => (
                      <span key={p} className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-700">
                        {p}
                      </span>
                    ))}
                  </div>
                )}
                {r.locked_through && (
                  <p className="mt-2 flex items-center gap-1 text-xs text-slate-500">
                    <Icon name="lock" className="h-3.5 w-3.5" /> Records locked up to {showDate(r.locked_through)}
                  </p>
                )}
              </Link>
            )
          })}
        </div>
      )}
      {creating && <CreateProjectDialog onClose={() => setCreating(false)} />}
    </div>
  )
}

function CreateProjectDialog({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate()
  const [name, setName] = useState('')
  const [start, setStart] = useState(todayISO())
  const [end, setEnd] = useState('')
  const [saving, setSaving] = useState(false)
  async function save() {
    if (!supabase) return
    if (!name.trim()) return toast.error('Enter the project name.')
    setSaving(true)
    const { data, error } = await supabase.rpc('save_proto_project', { p: { name: name.trim(), start_date: start || null, end_date: end || null } })
    setSaving(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('Project created. Describe the goal and the technical uncertainty next.')
    navigate(`/prototyping/${data as string}`)
  }
  return (
    <Modal
      title="Create Project"
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={saving}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={save} disabled={saving}>
            {saving ? ACTION.saving : 'Create Project'}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Project name" htmlFor="np-name">
          <input id="np-name" className={inputClass} maxLength={200} value={name} onChange={(e) => setName(e.target.value)} placeholder="For example Faster carder drum" />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Start date" htmlFor="np-start">
            <input id="np-start" type="date" className={inputClass} value={start} onChange={(e) => setStart(e.target.value)} />
          </Field>
          <Field label="Planned end date" htmlFor="np-end" hint="Optional.">
            <input id="np-end" type="date" className={inputClass} value={end} onChange={(e) => setEnd(e.target.value)} />
          </Field>
        </div>
        <p className="text-xs text-slate-500">You will lead the project. Add the team, the goal and the technical uncertainty on the project page.</p>
      </div>
    </Modal>
  )
}

function MyHours({ params, set }: { params: URLSearchParams; set: (k: string, v: string | null) => void }) {
  const { session } = useAuth()
  const { can } = usePermissions()
  const me = session?.user.email?.toLowerCase() ?? ''
  const monday = mondayOf(params.get('week') ?? todayISO())
  const days = weekDays(monday)
  const [rows, setRows] = useState<HoursRow[] | null>(null)
  const [projects, setProjects] = useState<MyProject[]>([])
  const [dialog, setDialog] = useState<{ entry?: HoursRow; date?: string } | null>(null)

  const load = useCallback(async () => {
    const [h, p] = await Promise.all([loadHours(null, monday, addDaysISO(monday, 6), me), loadMyProjects()])
    setRows(h)
    setProjects(p)
  }, [monday, me])
  useLiveReload(['proto_hours', 'proto_my_projects'], load)
  useEffect(() => {
    load()
  }, [load])

  async function archive(r: HoursRow) {
    if (!supabase || !r.entry_id) return
    const { error } = await supabase.rpc('archive_proto_time', { p_id: r.entry_id })
    if (error) return toast.error(friendlyError(error))
    toast.success('Hours removed from the record (archived).')
    load()
  }

  const canLog = can('prototyping', 'edit') && projects.length > 0
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={secondaryButtonClass} onClick={() => set('week', addDaysISO(monday, -7))}>
          ← Previous
        </button>
        <button type="button" className={secondaryButtonClass} onClick={() => set('week', null)}>
          This Week
        </button>
        <button type="button" className={secondaryButtonClass} onClick={() => set('week', addDaysISO(monday, 7))}>
          Next →
        </button>
        <span className="text-sm font-medium">
          {showDate(monday, 'MMM d')} – {showDate(addDaysISO(monday, 6), 'MMM d, yyyy')}
        </span>
        {canLog && (
          <Can permission="prototyping" level="edit">
            <button type="button" className={`${buttonClass} ml-auto`} onClick={() => setDialog({})}>
              Log Hours
            </button>
          </Can>
        )}
      </div>
      {rows === null ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-slate-600">
            This week: <strong>{hoursText(sumHours(rows))}</strong> on R&amp;D projects ({hoursText(sumHours(rows.filter((r) => r.source === 'timer')))} from task timers).
          </p>
          {projects.length === 0 && <p className="text-sm text-slate-500">You are not on the team of an open project, so there is nothing to log hours on.</p>}
          {days.map((d) => {
            const dayRows = rows.filter((r) => r.work_date === d)
            return (
              <section key={d} data-print-section={showDate(d, 'EEEE, MMM d')} className="rounded-lg border border-slate-200 bg-white p-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold">
                    {showDate(d, 'EEEE, MMM d')} {d === todayISO() && <span className="ml-1 rounded bg-blue-100 px-1.5 text-xs font-medium text-blue-800">Today</span>}
                  </h2>
                  <div className="flex items-center gap-2">
                    <span className="text-sm tabular-nums text-slate-600">{hoursText(sumHours(dayRows))}</span>
                    {canLog && d <= todayISO() && (
                      <Can permission="prototyping" level="edit">
                        <button type="button" className="text-sm text-blue-700 underline" onClick={() => setDialog({ date: d })}>
                          Add
                        </button>
                      </Can>
                    )}
                  </div>
                </div>
                {dayRows.length > 0 && (
                  <ul className="mt-2 divide-y divide-slate-100 text-sm">
                    {dayRows.map((r, i) => (
                      <li key={r.entry_id ?? `t${i}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
                        <Link to={`/prototyping/${r.project_id}`} className="font-medium text-blue-700 hover:underline">
                          {r.project_code}
                        </Link>
                        <span className="min-w-0 flex-1 break-words">
                          {r.task ?? '—'}
                          {r.description && r.source === 'manual' && <span className="text-slate-500"> · {r.description}</span>}
                        </span>
                        {r.source === 'timer' && (
                          <span className="flex items-center gap-1 text-xs text-slate-500">
                            <Icon name="timer" className="h-3.5 w-3.5" /> Task timer
                          </span>
                        )}
                        <span className="tabular-nums">{hoursText(r.hours)}</span>
                        {r.editable && (
                          <Can permission="prototyping" level="edit">
                            <button type="button" className="text-xs text-blue-700 underline" onClick={() => setDialog({ entry: r })}>
                              {ACTION.edit}
                            </button>
                            <button type="button" className="text-xs text-red-700 underline" onClick={() => archive(r)}>
                              {ACTION.archive}
                            </button>
                          </Can>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )
          })}
        </div>
      )}
      {dialog && (
        <HoursDialog
          projects={dialog.entry ? projects.filter((p) => p.id === dialog.entry?.project_id) : projects}
          entry={dialog.entry}
          date={dialog.date}
          me={me}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null)
            load()
          }}
        />
      )}
    </div>
  )
}
