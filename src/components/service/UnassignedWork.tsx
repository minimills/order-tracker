// @permission-scope service.unassigned
/* Drawn only inside <Can permission="service.unassigned"> (Service / Training page, dashboard widget); service_unassigned_list checks it again. */
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../Can'
import SearchSelect from '../SearchSelect'
import { buttonClass, Modal, narrowInputClass, secondaryButtonClass } from '../form'
import { DEFAULT_THRESHOLDS, type AlertThresholds } from '../../lib/alerts'
import { countryFlag } from '../../lib/country'
import { showDate, todayISO } from '../../lib/dates'
import { friendlyError } from '../../lib/format'
import { refreshLive, useLiveQuery, useLiveVersion } from '../../lib/live'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import {
  assignServiceWork,
  daysUntil,
  suggestTravel,
  unassignedCounts,
  unassignedKindLabel,
  useUnassigned,
  whenText,
  type UnassignedItem,
} from '../../lib/serviceUnassigned'

const dateRange = (a: string | null, b: string | null) => (!a ? '' : !b || b === a ? showDate(a, 'EEE MMM d, yyyy') : `${showDate(a, 'MMM d')} – ${showDate(b, 'MMM d, yyyy')}`)


/**
 * Unassigned work: counts per type and the list sorted by date, with Assign.
 * `limit` shows only the first rows (with a link to the full list); `compact`
 * is the dashboard widget.
 */
export default function UnassignedWork({ limit, compact = false }: { limit?: number; compact?: boolean }) {
  const { data, isLoading, error } = useUnassigned()
  // The alert setting (Admin → Alerts): unassigned work closer than this is shown in red.
  const { data: alertDays = DEFAULT_THRESHOLDS.service_unassigned_days } = useLiveQuery(['alert_settings', 'service_unassigned_days'], ['app_settings'], async () => {
    const { data: row } = await supabase!.from('app_settings').select('value').eq('key', 'alerts').maybeSingle()
    return Number((row?.value as Partial<AlertThresholds> | null)?.service_unassigned_days) || DEFAULT_THRESHOLDS.service_unassigned_days
  })
  const [assign, setAssign] = useState<UnassignedItem | null>(null)
  const today = todayISO()
  const items = data ?? []
  const shown = limit ? items.slice(0, limit) : items
  const soon = items.filter((i) => {
    const d = daysUntil(i, today)
    return d != null && d < alertDays && (i.end_date ?? i.start_date)! >= today
  }).length

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2" role="list" aria-label="Unassigned work by type">
        {unassignedCounts(items).map((c) => (
          <div key={c.key} role="listitem" className={`min-w-[8rem] flex-1 rounded-md border px-3 py-2 ${c.count ? 'border-amber-300 bg-amber-50' : 'border-slate-200 bg-slate-50'}`}>
            <p className="text-xs text-slate-600">{c.plural}</p>
            <p className="text-xl font-semibold tabular-nums">{c.count}</p>
          </div>
        ))}
      </div>
      {soon > 0 && (
        <p className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900" role="status">
          {soon} {soon === 1 ? 'piece of work starts' : 'pieces of work start'} in less than {alertDays} days without a technician.
        </p>
      )}
      {error ? (
        <p className="text-sm text-red-700">{friendlyError(error)}</p>
      ) : isLoading ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-slate-500">Every service call, training visit and travel day has a technician.</p>
      ) : (
        <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
          {shown.map((i) => {
            const d = daysUntil(i, today)
            const urgent = d != null && d < alertDays && (i.end_date ?? i.start_date)! >= today
            return (
              <li key={`${i.kind}-${i.ref_id}`} className={`flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm ${urgent ? 'bg-red-50' : ''}`}>
                <span className={`w-28 shrink-0 text-xs ${urgent ? 'font-medium text-red-800' : 'text-slate-600'}`}>{whenText(i, today)}</span>
                <div className="min-w-0 flex-1">
                  <Link to={i.link} className="font-medium hover:underline">
                    {i.title}
                  </Link>
                  <p className="text-xs text-slate-600">
                    {unassignedKindLabel(i.kind)}
                    {i.start_date ? ` · ${dateRange(i.start_date, i.end_date)}` : ''}
                    {i.days ? ` · ${i.days} day${i.days === 1 ? '' : 's'}` : ''}
                    {i.country && !compact ? ` · ${countryFlag(i.country)} ${i.country}` : ''}
                  </p>
                </div>
                <Can permission="service.unassigned.assign" level="edit">
                  <button type="button" className={secondaryButtonClass} onClick={() => setAssign(i)}>
                    Assign
                  </button>
                </Can>
              </li>
            )
          })}
        </ul>
      )}
      {limit && items.length > limit && (
        <Link to="/service?unassigned=all" className="text-sm text-blue-700 underline">
          Show All Unassigned Work ({items.length})
        </Link>
      )}
      {assign && <AssignDialog item={assign} items={items} onClose={() => setAssign(null)} />}
    </div>
  )
}

/** Choose the technician and the dates; the work goes on the technician's calendar. */
function AssignDialog({ item, items, onClose }: { item: UnassignedItem; items: UnassignedItem[]; onClose: () => void }) {
  const isOrder = item.kind !== 'call'
  // The order's travel days (training + travel are assigned together).
  const travel = isOrder ? items.find((x) => x.kind === 'travel' && x.order_id === item.order_id) : undefined
  const [people, setPeople] = useState<{ email: string; name: string }[]>([])
  const [tech, setTech] = useState('')
  const [start, setStart] = useState(item.start_date ?? '')
  const [end, setEnd] = useState(item.end_date ?? item.start_date ?? '')
  const [trips, setTrips] = useState(() => (travel && item.start_date ? suggestTravel(item.start_date, item.end_date ?? item.start_date, travel.days ?? 0) : []))
  const [busy, setBusy] = useState(false)

  const version = useLiveVersion(['technician_choices'])
  useEffect(() => {
    supabase?.rpc('technician_choices').then(({ data }) => setPeople((data as { email: string; name: string }[] | null) ?? []))
  }, [version])

  async function save() {
    if (!tech) return toast.error('Choose the technician.')
    if (!start) return toast.error('Enter the dates, so the work is on the technician’s calendar.')
    setBusy(true)
    try {
      await assignServiceWork({
        kind: item.kind,
        id: item.kind === 'call' ? item.ref_id : item.order_id!,
        technician_email: tech,
        start_date: start,
        end_date: end || start,
        travel: trips.filter((t) => t.start_date),
      })
      const name = people.find((p) => p.email === tech)?.name ?? tech
      toast.success(`Assigned to ${name} and added to their calendar.`)
      refreshLive(['orders', 'service_calls', 'tech_calendar_entries'])
      onClose()
    } catch (e) {
      toast.error(friendlyError(e as Error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="Assign a Technician"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={save} disabled={busy}>
            {busy ? ACTION.saving : 'Assign'}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="font-medium">{item.title}</p>
        {isOrder && (
          <p className="text-slate-600">
            The technician is set on the order, so the training visit{travel ? ' and its travel days' : ''} are assigned together.
          </p>
        )}
        <label className="flex flex-col gap-1">
          <span className="text-xs text-slate-600">Technician</span>
          <SearchSelect aria-label="Technician" className={narrowInputClass} value={tech} onChange={(e) => setTech(e.target.value)}>
            <option value="">Choose a technician</option>
            {people.map((p) => (
              <option key={p.email} value={p.email}>
                {p.name}
              </option>
            ))}
          </SearchSelect>
        </label>
        <div className="flex flex-wrap gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-xs text-slate-600">{isOrder ? 'First on-site day' : 'Planned start'}</span>
            <input type="date" className={narrowInputClass} value={start} onChange={(e) => {
              setStart(e.target.value)
              if (!end || end < e.target.value) setEnd(e.target.value)
            }} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-slate-600">{isOrder ? 'Last on-site day' : 'Planned end'}</span>
            <input type="date" className={narrowInputClass} value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} />
          </label>
        </div>
        {travel && (
          <fieldset className="space-y-2 rounded-md border border-slate-200 p-2">
            <legend className="px-1 text-xs text-slate-600">
              Travel days ({travel.days ?? 0} planned on the order)
            </legend>
            {trips.length === 0 && <p className="text-xs text-slate-500">No travel days will be added to the calendar.</p>}
            {trips.map((t, n) => (
              <div key={n} className="flex flex-wrap items-end gap-2">
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-slate-600">From</span>
                  <input type="date" className={narrowInputClass} value={t.start_date} onChange={(e) => setTrips((l) => l.map((x, i) => (i === n ? { start_date: e.target.value, end_date: x.end_date < e.target.value ? e.target.value : x.end_date } : x)))} />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-slate-600">To</span>
                  <input type="date" className={narrowInputClass} value={t.end_date} min={t.start_date} onChange={(e) => setTrips((l) => l.map((x, i) => (i === n ? { ...x, end_date: e.target.value } : x)))} />
                </label>
                <button type="button" className="pb-2 text-slate-500 hover:text-red-700" aria-label="Remove these travel days" onClick={() => setTrips((l) => l.filter((_, i) => i !== n))}>
                  ✕
                </button>
              </div>
            ))}
            <div className="flex flex-wrap gap-3">
              <button type="button" className="text-xs text-blue-700 underline" onClick={() => setTrips((l) => [...l, { start_date: start, end_date: start }])}>
                + Add Travel Days
              </button>
              {start && (
                <button type="button" className="text-xs text-blue-700 underline" onClick={() => setTrips(suggestTravel(start, end || start, travel.days ?? 0))}>
                  Suggest Around the Visit
                </button>
              )}
            </div>
          </fieldset>
        )}
        <p className="text-xs text-slate-500">The technician is told, and the work is added to their calendar{isOrder ? ' (travel days shared with the Service / Training team)' : ''}.</p>
      </div>
    </Modal>
  )
}
