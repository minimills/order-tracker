// @permission-scope prototyping, prototyping.materials, prototyping.log, prototyping.schedule, prototyping.report, prototyping.print
/*
 * One R&D project (/prototyping/:id). Tabs (?tab=): Details (description, team,
 * documents, history), Hours, Costs (prototyping.materials), Progress Log
 * (prototyping.log), Schedule (prototyping.schedule), Report (prototyping.report).
 * The route is wrapped in <Page permission="prototyping">; what the person may do
 * on this project comes from proto_project_level() (1 see, 2 on the team, 3 lead
 * or manager), and the database checks every change again.
 */
import { useCallback, useEffect, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import Can from '../components/Can'
import Icon from '../components/Icon'
import PrintButton from '../components/print/PrintButton'
import ProgressLog from '../components/prototyping/ProgressLog'
import ProjectCosts from '../components/prototyping/ProjectCosts'
import ProjectDetails from '../components/prototyping/ProjectDetails'
import ProjectHours from '../components/prototyping/ProjectHours'
import ProjectReport from '../components/prototyping/ProjectReport'
import ProjectSchedule from '../components/prototyping/ProjectSchedule'
import { useBreadcrumbs } from '../lib/breadcrumbs'
import { showDate } from '../lib/dates'
import { usePermissions } from '../lib/permissions'
import { loadLevel, PROJECT_COLUMNS, statusOf, type MyProject, type Project, type TeamMember } from '../lib/prototyping'
import { supabase } from '../lib/supabase'
import { useLiveReload } from '../lib/live'

const TABS: { key: string; label: string; permission: string }[] = [
  { key: 'details', label: 'Details', permission: 'prototyping' },
  { key: 'hours', label: 'Hours', permission: 'prototyping' },
  { key: 'costs', label: 'Materials and Costs', permission: 'prototyping.materials' },
  { key: 'log', label: 'Progress Log', permission: 'prototyping.log' },
  { key: 'schedule', label: 'Schedule', permission: 'prototyping.schedule' },
  { key: 'report', label: 'Report', permission: 'prototyping.report' },
]

export default function PrototypeProjectPage() {
  const { id = '' } = useParams()
  const { can } = usePermissions()
  const [params, setParams] = useSearchParams()
  const [project, setProject] = useState<Project | null>(null)
  const [missing, setMissing] = useState(false)
  const [level, setLevel] = useState(0)
  const [team, setTeam] = useState<TeamMember[]>([])
  const [tasks, setTasks] = useState<MyProject['tasks']>([])

  const load = useCallback(async () => {
    if (!supabase || !id) return
    const [{ data }, lv, t, tc] = await Promise.all([
      supabase.from('proto_projects').select(PROJECT_COLUMNS).eq('id', id).maybeSingle(),
      loadLevel(id),
      supabase.rpc('proto_team', { p_project: id }),
      supabase.rpc('proto_task_choices', { p_project: id }),
    ])
    if (!data) {
      setMissing(true)
      return
    }
    setProject({ ...(data as Project), budget_cad: (data as Project).budget_cad == null ? null : Number((data as Project).budget_cad) })
    setLevel(lv)
    setTeam((t.data as TeamMember[] | null) ?? [])
    setTasks((tc.data as MyProject['tasks'] | null) ?? [])
  }, [id])
  useLiveReload(['proto_project_level', 'proto_projects', 'proto_task_choices', 'proto_team'], load)
  useEffect(() => {
    load()
  }, [load])
  useBreadcrumbs(project && [{ label: 'Prototyping', to: '/prototyping' }, { label: `${project.code} ${project.name}` }])

  const tabs = TABS.filter((t) => can(t.permission))
  const tab = tabs.find((t) => t.key === params.get('tab'))?.key ?? 'details'

  if (missing) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-slate-600">This project could not be found, or you are not on its team.</p>
        <Link to="/prototyping" className="text-sm text-blue-700 underline">
          Back to Prototyping
        </Link>
      </div>
    )
  }
  if (!project) return <p className="text-sm text-slate-500">Loading…</p>
  const s = statusOf(project.status)

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-slate-500">{project.code}</p>
          <h1 className="text-2xl font-semibold break-words">{project.name}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-slate-600">
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${s.tone}`}>{s.label}</span>
            <span>
              {showDate(project.start_date)} – {project.end_date ? showDate(project.end_date) : 'open'}
            </span>
            {project.programs.length > 0 && <span>· {project.programs.join(', ')}</span>}
            {project.archived && <span className="rounded bg-slate-100 px-1.5 text-xs">Archived</span>}
            {project.locked_through && (
              <span className="flex items-center gap-1 text-xs">
                <Icon name="lock" className="h-3.5 w-3.5" /> Records locked up to {showDate(project.locked_through)}
              </span>
            )}
          </div>
          {level < 2 && <p className="mt-1 text-xs text-slate-500">You can look at this project. Only people on its team log hours, costs and progress.</p>}
        </div>
        <Can permission="prototyping.print">
          <PrintButton title={`${project.code} ${project.name}`} subtitle={tabs.find((t) => t.key === tab)?.label} />
        </Can>
      </div>
      <div className="flex gap-1 overflow-x-auto border-b border-slate-200" role="tablist" aria-label="Project">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            className={`-mb-px border-b-2 px-3 py-2 text-sm whitespace-nowrap ${tab === t.key ? 'border-slate-900 font-semibold' : 'border-transparent text-slate-600'}`}
            onClick={() => setParams(t.key === 'details' ? {} : { tab: t.key }, { replace: true })}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'details' && <ProjectDetails project={project} level={level} team={team} reload={load} />}
      {tab === 'hours' && <ProjectHours project={project} level={level} team={team} tasks={tasks} />}
      {tab === 'costs' && <ProjectCosts project={project} level={level} tasks={tasks} />}
      {tab === 'log' && <ProgressLog project={project} level={level} tasks={tasks} />}
      {tab === 'schedule' && <ProjectSchedule project={project} level={level} reload={load} />}
      {tab === 'report' && <ProjectReport project={project} />}
    </div>
  )
}
