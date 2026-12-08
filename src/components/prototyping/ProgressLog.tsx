// @permission-scope prototyping.log
/*
 * Progress log of an R&D project: dated entries for experiments, tests and
 * designs (what we expected, what we did, results, what worked, what did not,
 * next steps), with photos and files (record type proto_log_entry). Every earlier
 * wording of a changed entry is kept (proto_log_versions) and can be opened.
 * See with prototyping.log; write with it at the edit level on projects the person
 * is on; only the author or the project lead changes an entry.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import Can from '../Can'
import RichText from '../RichText'
import RichTextEditor from '../RichTextEditor'
import FilesPanel from '../files/FilesPanel'
import { buttonClass, Field, inputClass, Modal, narrowInputClass, secondaryButtonClass } from '../form'
import { useAuth } from '../../lib/auth'
import { confirmAction } from '../../lib/confirm'
import { showDate, todayISO } from '../../lib/dates'
import { useRecordFiles } from '../../lib/files'
import { friendlyError } from '../../lib/format'
import { LEVEL, LOG_PARTS, taskOptions, type LogEntry, type MyProject, type Project } from '../../lib/prototyping'
import { supabase } from '../../lib/supabase'
import { useOptionList } from '../../lib/useOptionList'
import { ACTION, confirmText } from '../../lib/wording'
import SearchSelect from '../SearchSelect'
import { useLiveReload } from '../../lib/live'

const COLUMNS =
  'id, project_id, entry_date, kind, title, card_id, hypothesis, work, results, worked, not_worked, next_steps, author_email, author_name, created_at, edited_at, edited_by_name, edit_count, archived'

type Version = { id: number; replaced_at: string; replaced_by: string | null; old: Record<string, string | null> }

export default function ProgressLog({ project, level, tasks }: { project: Project; level: number; tasks: MyProject['tasks'] }) {
  const { session } = useAuth()
  const me = session?.user.email?.toLowerCase() ?? ''
  const [rows, setRows] = useState<LogEntry[] | null>(null)
  const [kind, setKind] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [editing, setEditing] = useState<LogEntry | 'new' | null>(null)
  const [history, setHistory] = useState<LogEntry | null>(null)
  const canWrite = level >= LEVEL.work && !project.archived
  const { options: kinds } = useOptionList('proto_log_kind')

  const load = useCallback(async () => {
    if (!supabase) return
    let q = supabase.from('proto_log_entries').select(COLUMNS).eq('project_id', project.id).order('entry_date', { ascending: false }).order('created_at', { ascending: false })
    if (!showArchived) q = q.eq('archived', false)
    const { data } = await q
    setRows((data as LogEntry[] | null) ?? [])
  }, [project.id, showArchived])
  useLiveReload(['proto_log_entries'], load)
  useEffect(() => {
    load()
  }, [load])
  const ids = useMemo(() => (rows ?? []).map((r) => r.id), [rows])
  const files = useRecordFiles('proto_log_entry', ids)
  const shown = (rows ?? []).filter((r) => !kind || r.kind === kind)
  const taskName = (id: string | null) => tasks.find((t) => t.card_id === id)?.title

  async function archive(r: LogEntry) {
    if (!supabase) return
    if (!r.archived && !(await confirmAction(confirmText.archive(`the log entry “${r.title}”`), { confirmLabel: ACTION.archive }))) return
    const { error } = await supabase.rpc('archive_proto_log_entry', { p_id: r.id, p_archived: !r.archived })
    if (error) return toast.error(friendlyError(error))
    load()
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Kind" htmlFor="pl-kind">
          <SearchSelect id="pl-kind" className={narrowInputClass} value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">Every kind</option>
            {kinds.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </SearchSelect>
        </Field>
        <label className="flex items-center gap-2 pb-2 text-sm">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
          {ACTION.showArchived}
        </label>
        {canWrite && (
          <Can permission="prototyping.log" level="edit">
            <button type="button" className={`${buttonClass} ml-auto`} onClick={() => setEditing('new')}>
              Write Log Entry
            </button>
          </Can>
        )}
      </div>
      {rows === null ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-500">
          No log entries yet. Write one after each experiment, test or design step, on the day of the work: dated records made at the time carry the most weight in a claim.
        </p>
      ) : (
        <ol className="space-y-3">
          {shown.map((r) => {
            const mayChange = canWrite && !r.archived && (r.author_email === me || level >= LEVEL.manage)
            return (
              <li key={r.id}>
                <article data-print-section={`${showDate(r.entry_date)} ${r.title}`} className={`min-w-0 rounded-lg border border-slate-200 bg-white p-4 ${r.archived ? 'opacity-60' : ''}`}>
                  <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span className="text-sm font-medium text-slate-500">{showDate(r.entry_date, 'EEE, MMM d, yyyy')}</span>
                    {r.kind && <span className="rounded bg-slate-100 px-1.5 text-xs text-slate-700">{r.kind}</span>}
                    <h3 className="min-w-0 flex-1 font-semibold break-words">{r.title}</h3>
                    {r.archived && <span className="rounded bg-slate-100 px-1.5 text-xs">Archived</span>}
                  </header>
                  <p className="mt-1 text-xs text-slate-500">
                    Written by {r.author_name ?? '—'} on {showDate(r.created_at.slice(0, 10))}
                    {r.edit_count > 0 && ` · changed ${r.edit_count} time${r.edit_count === 1 ? '' : 's'}, last by ${r.edited_by_name ?? '—'} on ${showDate(r.edited_at?.slice(0, 10))}`}
                    {r.card_id && taskName(r.card_id) && ` · task: ${taskName(r.card_id)}`}
                  </p>
                  <dl className="mt-3 grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr))]">
                    {LOG_PARTS.filter((p) => r[p.key]).map((p) => (
                      <div key={p.key} className="min-w-0">
                        <dt className="text-xs font-medium text-slate-500">{p.label}</dt>
                        <dd>
                          <RichText value={r[p.key]} className="text-sm" />
                        </dd>
                      </div>
                    ))}
                  </dl>
                  <div className="mt-3">
                    <FilesPanel
                      recordType="proto_log_entry"
                      recordId={r.id}
                      permission="prototyping.log"
                      store={files}
                      filter={(f) => f.record_id === r.id}
                      canAdd={canWrite && !r.archived}
                      compact
                      emptyText="No photos or files."
                    />
                  </div>
                  <div className="mt-2 flex flex-wrap gap-3 text-xs">
                    {r.edit_count > 0 && (
                      <button type="button" className="text-blue-700 underline" onClick={() => setHistory(r)}>
                        Earlier Wordings
                      </button>
                    )}
                    {mayChange && (
                      <Can permission="prototyping.log" level="edit">
                        <button type="button" className="text-blue-700 underline" onClick={() => setEditing(r)}>
                          {ACTION.edit}
                        </button>
                      </Can>
                    )}
                    {canWrite && (r.author_email === me || level >= LEVEL.manage) && (
                      <Can permission="prototyping.log" level="edit">
                        <button type="button" className="text-slate-600 underline" onClick={() => archive(r)}>
                          {r.archived ? ACTION.restore : ACTION.archive}
                        </button>
                      </Can>
                    )}
                  </div>
                </article>
              </li>
            )
          })}
        </ol>
      )}
      {editing && (
        <LogDialog
          project={project}
          row={editing === 'new' ? null : editing}
          tasks={tasks}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            load()
          }}
        />
      )}
      {history && <HistoryDialog entry={history} onClose={() => setHistory(null)} />}
    </div>
  )
}

function LogDialog({ project, row, tasks, onClose, onSaved }: { project: Project; row: LogEntry | null; tasks: MyProject['tasks']; onClose: () => void; onSaved: () => void }) {
  const { options: kinds, create: createKind } = useOptionList('proto_log_kind', row?.kind)
  const [f, setF] = useState({
    entry_date: row?.entry_date ?? todayISO(),
    kind: row?.kind ?? 'Experiment',
    title: row?.title ?? '',
    card_id: row?.card_id ?? '',
    hypothesis: row?.hypothesis ?? '',
    work: row?.work ?? '',
    results: row?.results ?? '',
    worked: row?.worked ?? '',
    not_worked: row?.not_worked ?? '',
    next_steps: row?.next_steps ?? '',
  })
  const [saving, setSaving] = useState(false)
  async function save() {
    if (!supabase) return
    if (!f.title.trim()) return toast.error('Enter a title.')
    setSaving(true)
    const { error } = await supabase.rpc('save_proto_log_entry', {
      p: { ...(row ? { id: row.id } : { project_id: project.id }), ...f, title: f.title.trim(), kind: f.kind || null, card_id: f.card_id || null },
    })
    setSaving(false)
    if (error) return toast.error(friendlyError(error))
    toast.success(row ? 'Log entry saved. The earlier wording is kept.' : 'Log entry saved. Add photos or files to it on the page.')
    onSaved()
  }
  return (
    <Modal
      title={row ? 'Change Log Entry' : 'Write Log Entry'}
      onClose={onClose}
      busy={saving}
      wide
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={saving}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={save} disabled={saving}>
            {saving ? ACTION.saving : ACTION.save}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
          <Field label="Date of the work" htmlFor="le-date">
            <input id="le-date" type="date" max={todayISO()} className={inputClass} value={f.entry_date} onChange={(e) => setF({ ...f, entry_date: e.target.value })} />
          </Field>
          <Field label="Kind" htmlFor="le-kind">
            <SearchSelect id="le-kind" className={inputClass} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })} onCreate={createKind}>
              <option value="">No kind</option>
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </SearchSelect>
          </Field>
          <Field label="Task" htmlFor="le-task">
            <SearchSelect id="le-task" className={inputClass} value={f.card_id} onChange={(e) => setF({ ...f, card_id: e.target.value })}>
              <option value="">No task</option>
              {taskOptions(tasks)
                .filter((o) => o.value.startsWith('card:'))
                .map((o) => (
                  <option key={o.value} value={o.value.slice(5)}>
                    {o.label}
                  </option>
                ))}
            </SearchSelect>
          </Field>
        </div>
        <Field label="Title" htmlFor="le-title">
          <input id="le-title" className={inputClass} maxLength={200} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="For example Spin test of the split drum at 600 rpm" />
        </Field>
        {LOG_PARTS.map((p) => (
          <Field key={p.key} label={p.label} hint={p.hint || undefined}>
            <RichTextEditor label={p.label} value={f[p.key]} onChange={(html) => setF((x) => ({ ...x, [p.key]: html }))} minHeight="4rem" />
          </Field>
        ))}
      </div>
    </Modal>
  )
}

function HistoryDialog({ entry, onClose }: { entry: LogEntry; onClose: () => void }) {
  const [versions, setVersions] = useState<Version[] | null>(null)
  useEffect(() => {
    supabase
      ?.from('proto_log_versions')
      .select('id, replaced_at, replaced_by, old')
      .eq('entry_id', entry.id)
      .order('replaced_at', { ascending: false })
      .then(({ data }) => setVersions((data as Version[] | null) ?? []))
  }, [entry.id])
  return (
    <Modal
      title="Earlier Wordings"
      onClose={onClose}
      wide
      footer={
        <button type="button" className={secondaryButtonClass} onClick={onClose}>
          {ACTION.close}
        </button>
      }
    >
      {versions === null ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : (
        <ol className="space-y-4">
          {versions.map((v) => (
            <li key={v.id} className="rounded-md border border-slate-200 p-3">
              <p className="text-xs text-slate-500">
                Written by {v.old.written_by ?? '—'} on {showDate(v.old.written_at?.slice(0, 10))} · replaced by {v.replaced_by ?? '—'} on {showDate(v.replaced_at.slice(0, 10))}
              </p>
              <p className="mt-1 font-medium">
                {showDate(v.old.entry_date)} · {v.old.kind ? `${v.old.kind} · ` : ''}
                {v.old.title}
              </p>
              {LOG_PARTS.filter((p) => v.old[p.key]).map((p) => (
                <div key={p.key} className="mt-2">
                  <p className="text-xs font-medium text-slate-500">{p.label}</p>
                  <RichText value={v.old[p.key]} className="text-sm" />
                </div>
              ))}
            </li>
          ))}
        </ol>
      )}
    </Modal>
  )
}
