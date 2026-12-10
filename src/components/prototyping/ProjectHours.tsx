// @permission-scope prototyping, prototyping.team_hours, prototyping.report.export
/*
 * Hours tab of an R&D project: totals per person, task and month, and every entry
 * (logged by hand or from task timers of the project board) for chosen dates.
 * Own hours always; everyone's with prototyping.team_hours or as the project lead
 * (proto_hours() decides). Logging needs Prototyping at the edit level and a
 * place on the team; the lead may log and correct hours for the team.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../Can'
import Icon from '../Icon'
import HoursDialog from './HoursDialog'
import { buttonClass, Field, narrowInputClass, secondaryButtonClass, Section } from '../form'
import { useAuth } from '../../lib/auth'
import { confirmAction } from '../../lib/confirm'
import { downloadCsv } from '../../lib/csv'
import { showDate, todayISO } from '../../lib/dates'
import { friendlyError } from '../../lib/format'
import { usePermissions } from '../../lib/permissions'
import { hoursText, LEVEL, loadHours, sumHours, totalsBy, type HoursRow, type MyProject, type Project, type TeamMember } from '../../lib/prototyping'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import SearchSelect from '../SearchSelect'
import { useLiveReload } from '../../lib/live'

export default function ProjectHours({ project, level, team, tasks }: { project: Project; level: number; team: TeamMember[]; tasks: MyProject['tasks'] }) {
  const { session } = useAuth()
  const { can } = usePermissions()
  const me = session?.user.email?.toLowerCase() ?? ''
  const [params, setParams] = useSearchParams()
  const from = params.get('hfrom') ?? project.start_date ?? todayISO()
  const to = params.get('hto') ?? todayISO()
  const person = params.get('hperson') ?? ''
  const [rows, setRows] = useState<HoursRow[] | null>(null)
  const [dialog, setDialog] = useState<{ entry?: HoursRow } | null>(null)
  const set = (k: string, v: string | null) => {
    const next = new URLSearchParams(params)
    if (v) next.set(k, v)
    else next.delete(k)
    setParams(next, { replace: true })
  }

  const load = useCallback(async () => setRows(await loadHours(project.id, from, to, person || null)), [project.id, from, to, person])
  useLiveReload(['proto_hours'], load)
  useEffect(() => {
    load()
  }, [load])

  const seesTeam = level >= LEVEL.manage || can('prototyping.team_hours')
  const onTeam = team.some((m) => m.user_email === me)
  const myProject: MyProject = { id: project.id, code: project.code, name: project.name, status: project.status, tasks }
  const byPerson = useMemo(() => totalsBy(rows ?? [], (r) => r.user_name ?? r.user_email ?? '—'), [rows])
  const byTask = useMemo(() => totalsBy(rows ?? [], (r) => r.task ?? '(No task)'), [rows])
  const byMonth = useMemo(
    () => totalsBy(rows ?? [], (r) => r.work_date.slice(0, 7)).sort((a, b) => a.label.localeCompare(b.label)).map((x) => ({ ...x, label: showDate(`${x.label}-01`, 'MMM yyyy') })),
    [rows],
  )

  async function archive(r: HoursRow) {
    if (!supabase || !r.entry_id) return
    if (!(await confirmAction(`Archive ${hoursText(r.hours)} of ${r.user_name ?? 'hours'} on ${showDate(r.work_date)}? It no longer counts on the project.`, { confirmLabel: ACTION.archive }))) return
    const { error } = await supabase.rpc('archive_proto_time', { p_id: r.entry_id })
    if (error) return toast.error(friendlyError(error))
    load()
  }
  function exportCsv() {
    downloadCsv(
      `${project.code} hours ${from} to ${to}.csv`,
      ['Date', 'Person', 'Task', 'How', 'Hours', 'Description', 'Logged on', 'Logged by'],
      (rows ?? []).map((r) => [r.work_date, r.user_name, r.task, r.source === 'timer' ? 'Task timer' : 'Logged', r.hours, r.description, r.logged_at?.slice(0, 10) ?? '', r.logged_by]),
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="From" htmlFor="ph-from">
          <input id="ph-from" type="date" className={narrowInputClass} value={from} onChange={(e) => set('hfrom', e.target.value || null)} />
        </Field>
        <Field label="To" htmlFor="ph-to">
          <input id="ph-to" type="date" className={narrowInputClass} value={to} onChange={(e) => set('hto', e.target.value || null)} />
        </Field>
        {seesTeam && (
          <Can permission="prototyping.team_hours">
            <Field label="Person" htmlFor="ph-person">
              <SearchSelect id="ph-person" className={narrowInputClass} value={person} onChange={(e) => set('hperson', e.target.value || null)}>
                <option value="">Everyone</option>
                {team.map((m) => (
                  <option key={m.user_email} value={m.user_email}>
                    {m.name}
                  </option>
                ))}
              </SearchSelect>
            </Field>
          </Can>
        )}
        <div className="ml-auto flex flex-wrap gap-2">
          <Can permission="prototyping.report.export">
            <button type="button" className={secondaryButtonClass} disabled={!rows?.length} onClick={exportCsv}>
              Export CSV
            </button>
          </Can>
          {onTeam && level >= LEVEL.work && !project.archived && (
            <Can permission="prototyping" level="edit">
              <button type="button" className={buttonClass} onClick={() => setDialog({})}>
                Log Hours
              </button>
            </Can>
          )}
        </div>
      </div>
      {!seesTeam && <p className="text-sm text-slate-500">Only your own hours are shown.</p>}
      {rows === null ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : (
        <>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr))]">
            {[
              { label: 'Total hours', value: sumHours(rows) },
              { label: 'Logged by hand', value: sumHours(rows.filter((r) => r.source === 'manual')) },
              { label: 'From task timers', value: sumHours(rows.filter((r) => r.source === 'timer')) },
            ].map((b) => (
              <div key={b.label} className="rounded-lg border border-slate-200 bg-white p-3">
                <p className="text-xs text-slate-500">{b.label}</p>
                <p className="text-lg font-semibold tabular-nums">{hoursText(b.value)}</p>
              </div>
            ))}
          </div>
          <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr))]">
            {[
              { title: 'By Person', items: byPerson },
              { title: 'By Task', items: byTask },
              { title: 'By Month', items: byMonth },
            ].map((t) => (
              <Section key={t.title} title={t.title}>
                {t.items.length === 0 ? (
                  <p className="text-sm text-slate-500">No hours in these dates.</p>
                ) : (
                  <table className="w-full text-sm">
                    <tbody className="divide-y divide-slate-100">
                      {t.items.map((i) => (
                        <tr key={i.label}>
                          <td className="py-1 pr-2 break-words">{i.label}</td>
                          <td className="py-1 text-right tabular-nums">{hoursText(i.hours)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Section>
            ))}
          </div>
          <Section title="Every Entry">
            {rows.length === 0 ? (
              <p className="text-sm text-slate-500">No hours in these dates.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[40rem] text-left text-sm">
                  <thead className="text-xs text-slate-500">
                    <tr>
                      <th className="py-1 pr-2 font-medium">Date</th>
                      <th className="py-1 pr-2 font-medium">Person</th>
                      <th className="py-1 pr-2 font-medium">Task</th>
                      <th className="py-1 pr-2 text-right font-medium">Hours</th>
                      <th className="py-1 pr-2 font-medium">Logged</th>
                      <th className="py-1" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.map((r, i) => (
                      <tr key={r.entry_id ?? `t${i}`} className="align-top">
                        <td className="py-1.5 pr-2 whitespace-nowrap">{showDate(r.work_date, 'EEE, MMM d')}</td>
                        <td className="py-1.5 pr-2">{r.user_name}</td>
                        <td className="py-1.5 pr-2">
                          {r.task ?? '—'}
                          {r.description && r.source === 'manual' && <p className="text-xs text-slate-500">{r.description}</p>}
                        </td>
                        <td className="py-1.5 pr-2 text-right tabular-nums">{hoursText(r.hours)}</td>
                        <td className="py-1.5 pr-2 text-xs text-slate-500">
                          {r.source === 'timer' ? (
                            <span className="flex items-center gap-1">
                              <Icon name="timer" className="h-3.5 w-3.5" /> Task timer
                            </span>
                          ) : (
                            `${showDate(r.logged_at?.slice(0, 10))}${r.logged_by && r.logged_by !== r.user_name ? ` by ${r.logged_by}` : ''}`
                          )}
                        </td>
                        <td className="py-1.5 text-right whitespace-nowrap">
                          {r.editable && (
                            <Can permission="prototyping" level="edit">
                              <button type="button" className="mr-2 text-xs text-blue-700 underline" onClick={() => setDialog({ entry: r })}>
                                {ACTION.edit}
                              </button>
                              <button type="button" className="text-xs text-red-700 underline" onClick={() => archive(r)}>
                                {ACTION.archive}
                              </button>
                            </Can>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
        </>
      )}
      {dialog && (
        <HoursDialog
          projects={[myProject]}
          entry={dialog.entry}
          team={level >= LEVEL.manage ? team : null}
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
