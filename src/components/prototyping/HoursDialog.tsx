// @permission-scope prototyping
/*
 * Log hours on an R&D project (new or a change). Opened only from places shown
 * with Prototyping at the edit level; save_proto_time() checks again (own hours
 * on projects the person is on; other people's only for the project lead or
 * Prototyping → manage), at most 24 hours a day, no future days.
 */
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { buttonClass, Field, inputClass, Modal, secondaryButtonClass } from '../form'
import { todayISO } from '../../lib/dates'
import { friendlyError } from '../../lib/format'
import { parseTask, taskOptions, taskValue, type HoursRow, type MyProject, type TeamMember } from '../../lib/prototyping'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import SearchSelect from '../SearchSelect'

export default function HoursDialog({
  projects,
  entry,
  date,
  team,
  me,
  onClose,
  onSaved,
}: {
  /** Projects to choose from (one = fixed). */
  projects: MyProject[]
  entry?: HoursRow | null
  date?: string
  /** Given when the person may log hours for others on this project (project lead or manager). */
  team?: TeamMember[] | null
  me: string
  onClose: () => void
  onSaved: () => void
}) {
  const [projectId, setProjectId] = useState(entry?.project_id ?? projects[0]?.id ?? '')
  const [who, setWho] = useState(entry?.user_email ?? me)
  const [day, setDay] = useState(entry?.work_date ?? date ?? todayISO())
  const [hours, setHours] = useState(entry ? String(entry.hours) : '')
  const [task, setTask] = useState(entry ? taskValue(entry.card_id, entry.item_id) : '')
  const [taskText, setTaskText] = useState(entry && !entry.card_id ? (entry.task ?? '') : '')
  const [description, setDescription] = useState(entry?.description ?? '')
  const [saving, setSaving] = useState(false)
  const project = projects.find((p) => p.id === projectId)
  const options = useMemo(() => taskOptions(project?.tasks ?? []), [project])

  async function save() {
    if (!supabase) return
    const h = Number(hours.replace(',', '.'))
    if (!projectId) return toast.error('Choose the project.')
    if (!h || h <= 0 || h > 24) return toast.error('Enter the hours (more than 0, at most 24).')
    if (!task && !taskText.trim()) return toast.error('Choose the task, or describe what it was.')
    setSaving(true)
    const { error } = await supabase.rpc('save_proto_time', {
      p: {
        ...(entry?.entry_id ? { id: entry.entry_id } : { client_id: crypto.randomUUID(), project_id: projectId }),
        user_email: who,
        work_date: day,
        hours: h,
        ...parseTask(task),
        task_text: task ? null : taskText.trim(),
        description: description.trim() || null,
      },
    })
    setSaving(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('Hours saved.')
    onSaved()
  }

  return (
    <Modal
      title={entry ? 'Change Hours' : 'Log Hours'}
      onClose={onClose}
      busy={saving}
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
        {projects.length > 1 && !entry && (
          <Field label="Project" htmlFor="ph-project">
            <SearchSelect id="ph-project" className={inputClass} value={projectId} onChange={(e) => { setProjectId(e.target.value); setTask('') }}>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} {p.name}
                </option>
              ))}
            </SearchSelect>
          </Field>
        )}
        {team && team.length > 0 && (
          <Field label="Whose hours" htmlFor="ph-who">
            <SearchSelect id="ph-who" className={inputClass} value={who} onChange={(e) => setWho(e.target.value)}>
              {team.map((m) => (
                <option key={m.user_email} value={m.user_email}>
                  {m.name}
                </option>
              ))}
            </SearchSelect>
          </Field>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Date" htmlFor="ph-date">
            <input id="ph-date" type="date" className={inputClass} max={todayISO()} value={day} onChange={(e) => setDay(e.target.value)} />
          </Field>
          <Field label="Hours" htmlFor="ph-hours" hint="For example 1.5 for an hour and a half.">
            <input id="ph-hours" type="number" min="0.25" max="24" step="0.25" inputMode="decimal" className={inputClass} value={hours} onChange={(e) => setHours(e.target.value)} />
          </Field>
        </div>
        <Field label="Task" htmlFor="ph-task" hint={options.length ? 'A task from the project board, or describe it below.' : 'This project has no board tasks yet: describe the task below.'}>
          <SearchSelect id="ph-task" className={inputClass} value={task} onChange={(e) => setTask(e.target.value)}>
            <option value="">Another task (describe it below)</option>
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </SearchSelect>
        </Field>
        {!task && (
          <Field label="Task description" htmlFor="ph-task-text">
            <input id="ph-task-text" className={inputClass} maxLength={200} value={taskText} onChange={(e) => setTaskText(e.target.value)} placeholder="For example Drawings of the test rig" />
          </Field>
        )}
        <Field label="What was done" htmlFor="ph-desc" hint="Optional. A short note helps when the claim is reviewed.">
          <textarea id="ph-desc" rows={3} maxLength={2000} className={inputClass} value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <p className="text-xs text-slate-500">Time on task timers of the project board counts by itself: log by hand only time that was not on a timer.</p>
      </div>
    </Modal>
  )
}
