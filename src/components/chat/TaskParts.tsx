// @permission-scope chat.tasks
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../Can'
import { buttonClass, Field, inputClass, Modal, secondaryButtonClass } from '../form'
import SearchSelect from '../SearchSelect'
import { ChatOpenLink, useChatNav } from '../../lib/chatNav'
import { taskLink, type ConversationRow, type Person, type TaskInfo } from '../../lib/chat'
import { confirmAction } from '../../lib/confirm'
import { activityTime } from '../../lib/activity'
import { friendlyError } from '../../lib/format'
import { useLiveReload } from '../../lib/live'
import { supabase } from '../../lib/supabase'

export type TaskLinkKind = '' | 'order' | 'card' | 'machine'
export type TaskLinkValue = { kind: TaskLinkKind; id: string }
const LINK_KINDS: { value: TaskLinkKind; label: string }[] = [
  { value: '', label: 'Not linked' },
  { value: 'order', label: 'An order' },
  { value: 'card', label: 'A board card' },
  { value: 'machine', label: 'A machine' },
]

/** The task's link as the database expects it. */
export function linkPayload(v: TaskLinkValue) {
  return {
    order_id: v.kind === 'order' ? v.id || null : null,
    card_id: v.kind === 'card' ? v.id || null : null,
    machine_id: v.kind === 'machine' ? v.id || null : null,
  }
}

/** Choose what a task is about: nothing, an order, a board card or a machine (searched as people type). */
export function TaskLinkPicker({ value, onChange, idPrefix }: { value: TaskLinkValue; onChange: (v: TaskLinkValue) => void; idPrefix: string }) {
  type Choice = { id: string; label: string; hint: string | null }
  const [choices, setChoices] = useState<Choice[]>([])
  const [text, setText] = useState('')
  const [searching, setSearching] = useState(false)

  useEffect(() => {
    if (!supabase || !value.kind) return
    const t = window.setTimeout(async () => {
      setSearching(true)
      const { data } = await supabase!.rpc('chat_task_link_choices', { p_kind: value.kind, p_query: text || null })
      setSearching(false)
      setChoices((data as Choice[] | null) ?? [])
    }, 250)
    return () => window.clearTimeout(t)
  }, [value.kind, text])

  return (
    <div className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
      <Field label="Linked to" htmlFor={`${idPrefix}-kind`}>
        <SearchSelect id={`${idPrefix}-kind`} className={inputClass} value={value.kind} onChange={(e) => onChange({ kind: e.target.value as TaskLinkKind, id: '' })}>
          {LINK_KINDS.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </SearchSelect>
      </Field>
      {value.kind && (
        <Field label={LINK_KINDS.find((k) => k.value === value.kind)?.label.replace(/^An? /, '') ?? 'Choice'} htmlFor={`${idPrefix}-id`}>
          <SearchSelect
            id={`${idPrefix}-id`}
            className={inputClass}
            value={value.id}
            onChange={(e) => onChange({ ...value, id: e.target.value })}
            onSearch={setText}
            searching={searching}
          >
            <option value="">Choose…</option>
            {choices.map((c) => (
              <option key={c.id} value={c.id} data-found data-hint={c.hint ?? undefined}>
                {c.label}
              </option>
            ))}
          </SearchSelect>
        </Field>
      )}
    </div>
  )
}

/** Pick people for a task channel (checkboxes with a search box). */
export function PeoplePicker({ people, picked, onChange }: { people: Person[]; picked: Set<string>; onChange: (s: Set<string>) => void }) {
  const [q, setQ] = useState('')
  const shown = people.filter((p) => `${p.name} ${p.email}`.toLowerCase().includes(q.trim().toLowerCase()))
  return (
    <div className="space-y-2">
      <input type="search" aria-label="Find a person" className={inputClass} placeholder="Find a person" value={q} onChange={(e) => setQ(e.target.value)} />
      <ul className="max-h-56 divide-y divide-slate-100 overflow-y-auto rounded-md border border-slate-200 text-sm">
        {shown.length === 0 && <li className="p-3 text-slate-500">No one matches.</li>}
        {shown.map((p) => (
          <li key={p.email}>
            <label className="flex items-center gap-2 px-3 py-2">
              <input
                type="checkbox"
                checked={picked.has(p.email)}
                onChange={() => {
                  const n = new Set(picked)
                  if (n.has(p.email)) n.delete(p.email)
                  else n.add(p.email)
                  onChange(n)
                }}
              />
              {p.name} <span className="text-xs text-slate-500">{p.email}</span>
            </label>
          </li>
        ))}
      </ul>
      <p className="text-xs text-slate-500">{picked.size} selected. Only the people in a chat can see it.</p>
    </div>
  )
}

/** One task (chat_task_info), reloaded when tasks or channels change. */
export function useTaskInfo(taskId: string | null | undefined) {
  const [info, setInfo] = useState<TaskInfo | null>(null)
  const load = useCallback(async () => {
    if (!supabase || !taskId) return
    const { data } = await supabase.rpc('chat_task_info', { p_task: taskId })
    setInfo((data as TaskInfo | null) ?? null)
  }, [taskId])
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    void load()
  }, [load])
  useLiveReload(['chat_task_info'], load, { enabled: !!taskId })
  return { info, reload: load }
}

/** Add another chat to a task, with its own people. */
function AddChannelDialog({ task, people, onClose, onDone }: { task: TaskInfo; people: Person[]; onClose: () => void; onDone: () => void }) {
  const nav = useChatNav()
  const [name, setName] = useState('')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  async function save() {
    if (!supabase) return
    if (!name.trim()) return toast.error('Give the chat a name.')
    setBusy(true)
    const { data, error } = await supabase.rpc('add_chat_task_channel', { p_task: task.id, p_name: name.trim(), p_emails: [...picked] })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    onDone()
    nav.open(data as string)
  }
  return (
    <Modal
      title={`Add a Chat to ${task.title}`}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className={buttonClass} onClick={save} disabled={busy}>
            Create Chat
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Chat name" htmlFor="tc-name">
          <input id="tc-name" className={inputClass} value={name} placeholder="For example Paint shop" onChange={(e) => setName(e.target.value)} />
        </Field>
        <p className="text-xs text-slate-500">You are always in the chats you add. Choose who else is in this one.</p>
        <PeoplePicker people={people} picked={picked} onChange={setPicked} />
      </div>
    </Modal>
  )
}

/** Change a task's name, description and link (the person who made it). */
function EditTaskDialog({ task, onClose, onDone }: { task: TaskInfo; onClose: () => void; onDone: () => void }) {
  const [title, setTitle] = useState(task.title)
  const [description, setDescription] = useState(task.description ?? '')
  const [link, setLink] = useState<TaskLinkValue>(
    task.order_id ? { kind: 'order', id: task.order_id } : task.card_id ? { kind: 'card', id: task.card_id } : task.machine_id ? { kind: 'machine', id: task.machine_id } : { kind: '', id: '' },
  )
  const [busy, setBusy] = useState(false)
  async function save() {
    if (!supabase) return
    setBusy(true)
    const { error } = await supabase.rpc('update_chat_task', { p_task: task.id, p: { title, description, ...linkPayload(link) } })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('Task saved.')
    onDone()
  }
  return (
    <Modal
      title="Edit Task"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className={buttonClass} onClick={save} disabled={busy}>
            Save Changes
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Task name" htmlFor="et-title">
          <input id="et-title" className={inputClass} value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Description (optional)" htmlFor="et-desc">
          <textarea id="et-desc" className={inputClass} rows={3} maxLength={2000} value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <TaskLinkPicker value={link} onChange={setLink} idPrefix="et" />
      </div>
    </Modal>
  )
}

/** The task of a task chat: what it is about, my chats in it, add a chat, close or reopen. */
export function TaskPanel({ row, info, people, onChanged }: { row: ConversationRow; info: TaskInfo | null; people: Person[]; onChanged: () => void }) {
  const [dialog, setDialog] = useState<'channel' | 'edit' | null>(null)
  if (!info) return <p className="text-xs text-slate-500">Loading the task…</p>
  const link = taskLink(info)
  const closed = !!info.closed_at

  async function setClosed(close: boolean) {
    if (!supabase) return
    if (
      close &&
      !(await confirmAction(`Close “${info!.title}”? Every chat in it becomes read-only for everyone. It can still be searched, and you can reopen it later.`, {
        confirmLabel: 'Close Task',
      }))
    )
      return
    const { error } = await supabase.rpc('close_chat_task', { p_task: info!.id, p_closed: close })
    if (error) return toast.error(friendlyError(error))
    toast.success(close ? 'Task closed.' : 'Task reopened.')
    onChanged()
  }

  return (
    <div className="space-y-2 rounded-md border border-slate-200 p-2">
      <div>
        <p className="font-medium">
          {info.title} <span className="text-xs font-normal text-slate-500">{info.code}</span>
        </p>
        {info.description && <p className="text-xs whitespace-pre-line text-slate-600">{info.description}</p>}
        {link && (
          <p className="text-xs">
            Linked to{' '}
            <Link to={link.to} className="text-blue-700 underline">
              {link.text}
            </Link>
          </p>
        )}
        <p className="text-xs text-slate-500">
          Made by {info.created_by_name ?? 'someone'} · {activityTime.format(new Date(info.created_at))}
          {closed && ` · closed by ${info.closed_by_name ?? 'someone'} ${activityTime.format(new Date(info.closed_at!))}`}
        </p>
      </div>
      <div>
        <h5 className="text-xs font-semibold text-slate-500 uppercase">My chats in this task</h5>
        <ul className="mt-1 space-y-0.5">
          {info.channels.map((c) => (
            <li key={c.id} className="flex justify-between gap-2">
              <ChatOpenLink conversation={c.id} className={`truncate underline ${c.id === row.id ? 'font-semibold' : 'text-blue-700'}`}>
                {c.name}
              </ChatOpenLink>
              <span className="shrink-0 text-xs text-slate-500">{c.members} people</span>
            </li>
          ))}
        </ul>
        <p className="mt-1 text-xs text-slate-500">Other chats in this task are shown only to their own members.</p>
      </div>
      <Can permission="chat.tasks" level="edit">
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {!closed && (
            <button type="button" className="underline" onClick={() => setDialog('channel')}>
              Add a Chat
            </button>
          )}
          {info.can_manage && !closed && (
            <button type="button" className="underline" onClick={() => setDialog('edit')}>
              Edit Task
            </button>
          )}
          {info.can_manage && (
            <button type="button" className={closed ? 'underline' : 'text-red-700 underline'} onClick={() => void setClosed(!closed)}>
              {closed ? 'Reopen Task' : 'Close Task'}
            </button>
          )}
        </div>
      </Can>
      {dialog === 'channel' && (
        <AddChannelDialog
          task={info}
          people={people}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null)
            onChanged()
          }}
        />
      )}
      {dialog === 'edit' && (
        <EditTaskDialog
          task={info}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null)
            onChanged()
          }}
        />
      )}
    </div>
  )
}
