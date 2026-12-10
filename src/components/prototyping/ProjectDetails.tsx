// @permission-scope prototyping, prototyping.manage, prototyping.archive, prototyping.files
/*
 * Details tab of an R&D project: the description a claim asks for (goal,
 * technical uncertainty, approach, what was learned), status and dates,
 * programs, budget, record lock, the team, project documents and the history.
 * Changing anything needs level 3 (project lead or Prototyping → manage);
 * save_proto_project() / set_proto_members() check again.
 */
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import Can from '../Can'
import RichText from '../RichText'
import RichTextEditor from '../RichTextEditor'
import FilesPanel from '../files/FilesPanel'
import { buttonClass, Field, inputClass, narrowInputClass, secondaryButtonClass, Section } from '../form'
import { confirmAction } from '../../lib/confirm'
import { showDate } from '../../lib/dates'
import { friendlyError } from '../../lib/format'
import { usePermissions } from '../../lib/permissions'
import { LEVEL, PROTO_STATUSES, statusOf, type Project, type ProtoStatus, type TeamMember } from '../../lib/prototyping'
import { supabase } from '../../lib/supabase'
import { useOptionList } from '../../lib/useOptionList'
import { ACTION, confirmText } from '../../lib/wording'
import SearchSelect from '../SearchSelect'
import { useLiveVersion } from '../../lib/live'

const TEXTS: { key: 'goal' | 'uncertainty' | 'approach' | 'advancement'; label: string; hint: string }[] = [
  { key: 'goal', label: 'Goal', hint: 'What the project is meant to achieve, in plain words.' },
  { key: 'uncertainty', label: 'Technical uncertainty', hint: 'What we are trying to find out: what could not be known or done with existing knowledge at the start.' },
  { key: 'approach', label: 'How we are finding out', hint: 'The approach: hypotheses, experiments and tests planned.' },
  { key: 'advancement', label: 'What we learned', hint: 'The technological advancement or knowledge gained, also when the result was negative.' },
]

type Event = { id: number; at: string; by_name: string | null; text: string }

export default function ProjectDetails({ project, level, team, reload }: { project: Project; level: number; team: TeamMember[]; reload: () => void }) {
  const { can } = usePermissions()
  const manage = level >= LEVEL.manage
  const [draft, setDraft] = useState(project)
  const [saving, setSaving] = useState(false)
  const [events, setEvents] = useState<Event[]>([])
  const { options: programs } = useOptionList('proto_program')
  useEffect(() => setDraft(project), [project])
  const liveVersion = useLiveVersion(['proto_events'])
  useEffect(() => {
    supabase
      ?.from('proto_events')
      .select('id, at, by_name, text')
      .eq('project_id', project.id)
      .order('at', { ascending: false })
      .limit(200)
      .then(({ data }) => setEvents((data as Event[] | null) ?? []))
  }, [project, liveVersion])

  const dirty = JSON.stringify(draft) !== JSON.stringify(project)
  async function save() {
    if (!supabase) return
    setSaving(true)
    const { error } = await supabase.rpc('save_proto_project', {
      p: {
        id: project.id,
        name: draft.name,
        status: draft.status,
        start_date: draft.start_date || null,
        end_date: draft.end_date || null,
        programs: draft.programs,
        budget_cad: draft.budget_cad ?? null,
        lead_email: draft.lead_email,
        locked_through: draft.locked_through || null,
        goal: draft.goal ?? '',
        uncertainty: draft.uncertainty ?? '',
        approach: draft.approach ?? '',
        advancement: draft.advancement ?? '',
      },
    })
    setSaving(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('Project saved.')
    reload()
  }
  async function archive() {
    if (!supabase) return
    if (!project.archived && !(await confirmAction(confirmText.archive(`the project ${project.code}`), { confirmLabel: ACTION.archive }))) return
    const { error } = await supabase.rpc('archive_proto_project', { p_project: project.id, p_archived: !project.archived })
    if (error) return toast.error(friendlyError(error))
    reload()
  }

  return (
    <div className="space-y-4">
      <Section
        title="Project"
        aside={
          manage && (
            <Can permission="prototyping.archive" level="edit">
              <button type="button" className="text-sm text-slate-600 underline" onClick={archive}>
                {project.archived ? ACTION.restore : ACTION.archive}
              </button>
            </Can>
          )
        }
      >
        {manage ? (
          <div className="space-y-4">
            <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr))]">
              <Field label="Name" htmlFor="pd-name" className="[grid-column:1/-1]">
                <input id="pd-name" className={inputClass} maxLength={200} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </Field>
              <Field label="Status" htmlFor="pd-status">
                <SearchSelect id="pd-status" className={inputClass} value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as ProtoStatus })}>
                  {PROTO_STATUSES.map((s) => (
                    <option key={s.key} value={s.key}>
                      {s.label}
                    </option>
                  ))}
                </SearchSelect>
              </Field>
              <Field label="Start date" htmlFor="pd-start">
                <input id="pd-start" type="date" className={inputClass} value={draft.start_date ?? ''} onChange={(e) => setDraft({ ...draft, start_date: e.target.value || null })} />
              </Field>
              <Field label="End date" htmlFor="pd-end" hint="Planned, or the actual end once completed.">
                <input id="pd-end" type="date" className={inputClass} value={draft.end_date ?? ''} onChange={(e) => setDraft({ ...draft, end_date: e.target.value || null })} />
              </Field>
              <Field label="Project lead" htmlFor="pd-lead">
                <SearchSelect id="pd-lead" className={inputClass} value={draft.lead_email ?? ''} onChange={(e) => setDraft({ ...draft, lead_email: e.target.value || null })}>
                  <option value="">Nobody</option>
                  {team.map((m) => (
                    <option key={m.user_email} value={m.user_email}>
                      {m.name}
                    </option>
                  ))}
                </SearchSelect>
              </Field>
              <Field label="Budget (CAD)" htmlFor="pd-budget" hint="Optional.">
                <input
                  id="pd-budget"
                  type="number"
                  min="0"
                  step="100"
                  className={inputClass}
                  value={draft.budget_cad ?? ''}
                  onChange={(e) => setDraft({ ...draft, budget_cad: e.target.value === '' ? null : Number(e.target.value) })}
                />
              </Field>
              <Field
                label="Records locked up to"
                htmlFor="pd-lock"
                hint={can('prototyping.manage', 'edit') ? 'Hours, costs and log entries up to this date can no longer be changed (for example once a claim is sent).' : 'Once set, only someone who manages every project can move it back or remove it.'}
              >
                <input id="pd-lock" type="date" className={inputClass} value={draft.locked_through ?? ''} onChange={(e) => setDraft({ ...draft, locked_through: e.target.value || null })} />
              </Field>
            </div>
            <fieldset>
              <legend className="mb-1 text-sm font-medium text-slate-700">Programs this project may be claimed under</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {[...new Set([...programs, ...draft.programs])].map((o) => (
                    <label key={o} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={draft.programs.includes(o)}
                        onChange={(e) => setDraft({ ...draft, programs: e.target.checked ? [...draft.programs, o] : draft.programs.filter((x) => x !== o) })}
                      />
                      {o}
                    </label>
                  ))}
              </div>
            </fieldset>
            {TEXTS.map((t) => (
              <Field key={t.key} label={t.label} hint={t.hint}>
                <RichTextEditor label={t.label} value={draft[t.key]} onChange={(html) => setDraft({ ...draft, [t.key]: html || null })} minHeight="5rem" />
              </Field>
            ))}
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className={buttonClass} disabled={!dirty || saving} onClick={save}>
                {saving ? ACTION.saving : ACTION.save}
              </button>
              {dirty && (
                <button type="button" className={secondaryButtonClass} onClick={() => setDraft(project)}>
                  {ACTION.cancel}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <dl className="grid gap-3 text-sm [grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr))]">
              <div>
                <dt className="text-slate-500">Status</dt>
                <dd>{statusOf(project.status).label}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Dates</dt>
                <dd>
                  {showDate(project.start_date)} – {project.end_date ? showDate(project.end_date) : 'open'}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Lead</dt>
                <dd>{team.find((m) => m.user_email === project.lead_email)?.name ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Programs</dt>
                <dd>{project.programs.join(', ') || '—'}</dd>
              </div>
              {project.locked_through && (
                <div>
                  <dt className="text-slate-500">Records locked up to</dt>
                  <dd>{showDate(project.locked_through)}</dd>
                </div>
              )}
            </dl>
            {TEXTS.map((t) => (
              <div key={t.key}>
                <h3 className="text-sm font-medium text-slate-700">{t.label}</h3>
                {project[t.key] ? <RichText value={project[t.key]} className="text-sm" /> : <p className="text-sm text-slate-500">Nothing written yet.</p>}
              </div>
            ))}
          </div>
        )}
        <p className="mt-4 text-xs text-slate-500">
          Created by {project.created_by_name ?? '—'} on {showDate(project.created_at.slice(0, 10))}
          {project.updated_by_name ? ` · last changed by ${project.updated_by_name} on ${showDate(project.updated_at.slice(0, 10))}` : ''}
        </p>
      </Section>

      <TeamSection project={project} manage={manage} team={team} reload={reload} />

      <Can permission="prototyping.files">
        <Section title="Project Documents">
          <FilesPanel
            recordType="proto_project"
            recordId={project.id}
            permission="prototyping.files"
            canAdd={level >= LEVEL.work}
            lockedNote="Only people on the team can add documents."
            emptyText="No documents yet: add drawings, specifications, quotes or the grant application."
          />
        </Section>
      </Can>

      <Section title="History">
        {events.length === 0 ? (
          <p className="text-sm text-slate-500">Nothing yet.</p>
        ) : (
          <ul className="divide-y divide-slate-100 text-sm">
            {events.map((e) => (
              <li key={e.id} className="flex flex-wrap gap-x-3 py-1.5">
                <span className="w-32 shrink-0 text-slate-500">{showDate(e.at.slice(0, 10))}</span>
                <span className="min-w-0 flex-1">{e.text}</span>
                <span className="text-slate-500">{e.by_name}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  )
}

function TeamSection({ project, manage, team, reload }: { project: Project; manage: boolean; team: TeamMember[]; reload: () => void }) {
  const [people, setPeople] = useState<{ email: string; name: string }[]>([])
  const [add, setAdd] = useState('')
  const liveVersion2 = useLiveVersion(['proto_people'])
  useEffect(() => {
    if (manage) supabase?.rpc('proto_people').then(({ data }) => setPeople((data as { email: string; name: string }[] | null) ?? []))
  }, [manage, liveVersion2])
  async function change(addList: { email: string; role: string }[], remove: string[]) {
    if (!supabase) return
    const { error } = await supabase.rpc('set_proto_members', { p_project: project.id, p_add: addList, p_remove: remove })
    if (error) return toast.error(friendlyError(error))
    setAdd('')
    reload()
  }
  async function removePerson(m: TeamMember) {
    if (!(await confirmAction(`Take ${m.name} off the team? The hours, costs and log entries they wrote stay on the project.`, { confirmLabel: ACTION.remove, danger: true }))) return
    change([], [m.user_email])
  }
  const choices = people.filter((p) => !team.some((m) => m.user_email === p.email))
  return (
    <Section title="Team">
      <ul className="divide-y divide-slate-100 text-sm">
        {team.map((m) => (
          <li key={m.user_email} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
            <span className="min-w-0 flex-1 font-medium">{m.name}</span>
            <span className="text-slate-500">On the team since {showDate(m.added_at.slice(0, 10))}</span>
            {manage ? (
              <>
                <SearchSelect
                  aria-label={`Role of ${m.name}`}
                  className={`${narrowInputClass} py-1`}
                  value={m.role}
                  onChange={(e) => change([{ email: m.user_email, role: e.target.value }], [])}
                >
                  <option value="lead">Lead</option>
                  <option value="member">Member</option>
                </SearchSelect>
                <button type="button" className="text-xs text-red-700 underline" onClick={() => removePerson(m)}>
                  {ACTION.remove}
                </button>
              </>
            ) : (
              <span className="rounded bg-slate-100 px-1.5 text-xs">{m.role === 'lead' ? 'Lead' : 'Member'}</span>
            )}
          </li>
        ))}
      </ul>
      {manage && (
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <Field label="Add a person" htmlFor="pt-add" hint="People who may open Prototyping. They are told in the app.">
            <SearchSelect id="pt-add" className={`${narrowInputClass} w-64 max-w-full`} value={add} onChange={(e) => setAdd(e.target.value)}>
              <option value="">Choose a person…</option>
              {choices.map((p) => (
                <option key={p.email} value={p.email}>
                  {p.name}
                </option>
              ))}
            </SearchSelect>
          </Field>
          <button type="button" className={secondaryButtonClass} disabled={!add} onClick={() => change([{ email: add, role: 'member' }], [])}>
            Add to Team
          </button>
        </div>
      )}
    </Section>
  )
}
