// @permission-scope prototyping.schedule, prototyping.board, boards, service.calendar
/*
 * Schedule tab of an R&D project: its board (tasks with stage, due date, people,
 * start / finish and hours) and its calendar entries. The board is an ordinary
 * board (purpose 'prototype') shared with the team; it is made with
 * create_proto_board() (prototyping.board, project lead or manager). Calendar
 * entries are made with the normal calendar window and belong to the project.
 */
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../Can'
import CalendarEntryDialog from '../service/CalendarEntryDialog'
import { buttonClass, secondaryButtonClass, Section } from '../form'
import { useAuth } from '../../lib/auth'
import { showDate, todayISO } from '../../lib/dates'
import { friendlyError } from '../../lib/format'
import { usePermissions } from '../../lib/permissions'
import { hoursText, LEVEL, type Project } from '../../lib/prototyping'
import { supabase } from '../../lib/supabase'
import { useLiveReload } from '../../lib/live'

type Schedule = {
  board: { id: string; name: string; closed: boolean; archived: boolean; can_open: boolean } | null
  tasks: { card_id: string; title: string; stage: string; due_date: string | null; started_at: string | null; finished_at: string | null; people: string[]; hours: number | null }[]
  calendar: { id: string; title: string; start_date: string; end_date: string; all_day: boolean; starts_at: string | null; owner_name: string; done: boolean; visibility: string }[]
}

export default function ProjectSchedule({ project, level, reload }: { project: Project; level: number; reload: () => void }) {
  const { session } = useAuth()
  const { can } = usePermissions()
  const me = session?.user.email?.toLowerCase() ?? ''
  const [data, setData] = useState<Schedule | null>(null)
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    if (!supabase) return
    const { data: s, error } = await supabase.rpc('proto_schedule', { p_project: project.id })
    if (error) toast.error(friendlyError(error))
    setData((s as Schedule | null) ?? { board: null, tasks: [], calendar: [] })
  }, [project.id])
  useLiveReload(['proto_schedule'], load)
  useEffect(() => {
    load()
  }, [load])

  async function createBoard() {
    if (!supabase) return
    setBusy(true)
    const { error } = await supabase.rpc('create_proto_board', { p_project: project.id, p_template: null })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('Project board created and shared with the team.')
    reload()
    load()
  }

  const today = todayISO()
  return (
    <div className="space-y-4">
      <Section
        title="Tasks"
        aside={
          data?.board?.can_open ? (
            <Can permission="boards">
              <Link to={`/boards/${data.board.id}`} className={secondaryButtonClass}>
                Open the Board
              </Link>
            </Can>
          ) : null
        }
      >
        {data === null ? (
          <p className="text-sm text-slate-500">Loading…</p>
        ) : !data.board ? (
          <div className="space-y-2 text-sm text-slate-600">
            <p>This project has no board yet. The board holds the tasks and their due dates; time on its task timers counts as project hours by itself.</p>
            {level >= LEVEL.manage && !project.archived && can('boards.create', 'edit') && (
              <Can permission="prototyping.board" level="edit">
                <button type="button" className={buttonClass} disabled={busy} onClick={createBoard}>
                  Create Project Board
                </button>
                <p className="text-xs text-slate-500">Its stages and labels come from the board template “R&amp;D Project” (Admin → Board Templates).</p>
              </Can>
            )}
          </div>
        ) : data.tasks.length === 0 ? (
          <p className="text-sm text-slate-500">No tasks on the board yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[40rem] text-left text-sm">
              <thead className="text-xs text-slate-500">
                <tr>
                  <th className="py-1 pr-2 font-medium">Task</th>
                  <th className="py-1 pr-2 font-medium">Stage</th>
                  <th className="py-1 pr-2 font-medium">Due</th>
                  <th className="py-1 pr-2 font-medium">People</th>
                  <th className="py-1 pr-2 font-medium">Started – finished</th>
                  <th className="py-1 text-right font-medium">Hours</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.tasks.map((t) => {
                  const late = t.due_date && !t.finished_at && t.due_date < today
                  return (
                    <tr key={t.card_id}>
                      <td className="py-1.5 pr-2">
                        {data.board?.can_open ? (
                          <Link to={`/boards/${data.board.id}?card=${t.card_id}`} className="text-blue-700 hover:underline">
                            {t.title}
                          </Link>
                        ) : (
                          t.title
                        )}
                      </td>
                      <td className="py-1.5 pr-2">{t.stage}</td>
                      <td className={`py-1.5 pr-2 whitespace-nowrap ${late ? 'font-medium text-red-700' : ''}`}>{t.due_date ? showDate(t.due_date) : '—'}</td>
                      <td className="py-1.5 pr-2">{t.people.join(', ') || '—'}</td>
                      <td className="py-1.5 pr-2 whitespace-nowrap">
                        {t.started_at ? showDate(t.started_at.slice(0, 10), 'MMM d') : '—'} – {t.finished_at ? showDate(t.finished_at.slice(0, 10), 'MMM d') : t.started_at ? 'in progress' : '—'}
                      </td>
                      <td className="py-1.5 text-right tabular-nums">{t.hours ? hoursText(Number(t.hours)) : '—'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        {data?.board && !data.board.can_open && <p className="mt-2 text-xs text-slate-500">You cannot open the project board: ask the project lead to add you to the team.</p>}
      </Section>

      <Can permission="service.calendar">
        <Section
          title="Calendar"
          aside={
            !project.archived && level >= LEVEL.view ? (
              <button type="button" className={secondaryButtonClass} onClick={() => setAdding(true)}>
                Add Calendar Entry
              </button>
            ) : null
          }
        >
          {data && data.calendar.length === 0 ? (
            <p className="text-sm text-slate-500">No calendar entries for this project that you can see.</p>
          ) : (
            <ul className="divide-y divide-slate-100 text-sm">
              {(data?.calendar ?? []).map((c) => (
                <li key={c.id} className="flex flex-wrap items-baseline gap-x-3 py-1.5">
                  <span className="w-40 shrink-0 text-slate-500">
                    {showDate(c.start_date, 'EEE, MMM d')}
                    {c.end_date !== c.start_date ? ` – ${showDate(c.end_date, 'MMM d')}` : ''}
                  </span>
                  <Link to={`/calendar?view=day&date=${c.start_date}`} className={`min-w-0 flex-1 text-blue-700 hover:underline ${c.done ? 'line-through' : ''}`}>
                    {c.title}
                  </Link>
                  <span className="text-slate-500">
                    {c.owner_name}
                    {c.visibility === 'private' ? ' · private' : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </Can>
      {adding && (
        <CalendarEntryDialog
          entry={null}
          people={[]}
          defaultTech={me}
          project={{ id: project.id, name: `${project.code} ${project.name}` }}
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false)
            load()
          }}
        />
      )}
    </div>
  )
}
