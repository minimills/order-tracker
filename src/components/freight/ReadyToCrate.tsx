// @permission-scope crating.ready
/* Shown only inside <Can permission="crating.ready">; ready_to_crate() and pick_crating_machine() check it again. */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../Can'
import SerialNumber from '../SerialNumber'
import { inputClass, secondaryButtonClass } from '../form'
import NewCratePlanDialog from './NewCratePlanDialog'
import { useAuth } from '../../lib/auth'
import { confirmAction } from '../../lib/confirm'
import { CRATE_STATUS, customerText, loadReady, type CrateStatus, type ReadyRow } from '../../lib/cratePlans'
import { showDate, todayISO } from '../../lib/dates'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { MESSAGE } from '../../lib/wording'
import SearchSelect from '../SearchSelect'
import { useLiveReload } from '../../lib/live'

/**
 * Freight → Ready to Crate: every machine of crated orders that is ready for
 * crating, with who is crating it and its status. People who crate pick a
 * machine; the pick puts them on the machine's production card.
 */
export default function ReadyToCrate() {
  const { session } = useAuth()
  const me = session?.user.email?.toLowerCase() ?? ''
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const [rows, setRows] = useState<ReadyRow[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [planFor, setPlanFor] = useState<ReadyRow | null>(null)
  const q = params.get('rq') ?? ''
  const status = (params.get('rstatus') ?? 'open') as CrateStatus | 'open' | 'all'
  const mine = params.get('rmine') === '1'
  const today = todayISO()
  const set = (k: string, v: string) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p)
        if (v) n.set(k, v)
        else n.delete(k)
        return n
      },
      { replace: true },
    )

  const load = useCallback(async () => {
    const r = await loadReady()
    if (r.error) toast.error(friendlyError(r.error))
    setRows(r.rows)
  }, [])
  useLiveReload(['ready_to_crate'], load)
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean)
    return (rows ?? []).filter(
      (r) =>
        (status === 'all' || (status === 'open' ? r.status !== 'done' : r.status === status)) &&
        (!mine || r.picked_email === me || (!r.picked_email && r.order_assignee_email === me)) &&
        words.every((w) =>
          [r.order_code, r.customer_name, r.customer_company, r.customer_country, r.machine_type, r.machine_code, r.serial_number, r.picked_name, r.order_assignee_name]
            .join(' ')
            .toLowerCase()
            .includes(w),
        ),
    )
  }, [rows, q, status, mine, me])
  const counts = useMemo(() => {
    const c: Record<CrateStatus, number> = { not_started: 0, in_progress: 0, done: 0 }
    for (const r of rows ?? []) c[r.status] += 1
    return c
  }, [rows])

  async function pick(r: ReadyRow, pickIt: boolean) {
    if (!supabase) return
    if (pickIt && r.picked_email && r.picked_email !== me) {
      if (!(await confirmAction(`${r.picked_name} has picked this machine. Take it over? They are told in the app.`, { confirmLabel: 'Take Over' }))) return
    }
    setBusy(r.machine_id)
    const { data, error } = await supabase.rpc('pick_crating_machine', { p_machine: r.machine_id, p_pick: pickIt })
    setBusy(null)
    if (error) return toast.error(friendlyError(error))
    const res = data as { linked?: boolean; card_id?: string | null } | null
    if (!pickIt) toast.success('Machine released. Someone else can pick it now.')
    else if (res?.linked) toast.success('Picked. You are on the machine’s production card.')
    else if (res?.card_id) toast.success('Picked. You cannot open its production board, so the card was not assigned to you.')
    else toast.success('Picked. This machine has no production card.')
    load()
  }

  function assigned(r: ReadyRow) {
    if (r.picked_name) return <span className="font-medium">{r.picked_email === me ? 'You' : r.picked_name}</span>
    if (r.order_assignee_name)
      return (
        <span className="text-slate-600" title="Assigned to crating the whole order">
          {r.order_assignee_email === me ? 'You' : r.order_assignee_name} <span className="text-xs">(order)</span>
        </span>
      )
    return <span className="text-slate-400">Nobody yet</span>
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">
        Every machine of crated orders that is ready for crating: built, final check complete, in the Crating stage, or on an order that is Ready or Ready to ship.
        Pick a machine to crate it; you are put on its production card.
      </p>

      <Can permission="crating.ready.filters">
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
            <span className="text-xs text-slate-600">Search</span>
            <input type="search" className={inputClass} placeholder="Order, customer, machine, serial number, person" value={q} onChange={(e) => set('rq', e.target.value)} />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-xs text-slate-600">Status</span>
            <SearchSelect className={inputClass} value={status} onChange={(e) => set('rstatus', e.target.value === 'open' ? '' : e.target.value)}>
              <option value="open">Not done ({counts.not_started + counts.in_progress})</option>
              <option value="not_started">Not started ({counts.not_started})</option>
              <option value="in_progress">In progress ({counts.in_progress})</option>
              <option value="done">Done ({counts.done})</option>
              <option value="all">All ({rows?.length ?? 0})</option>
            </SearchSelect>
          </label>
          <label className="flex items-center gap-2 pb-2">
            <input type="checkbox" checked={mine} onChange={(e) => set('rmine', e.target.checked ? '1' : '')} />
            Only mine
          </label>
          <button type="button" className={secondaryButtonClass} onClick={() => load()}>
            Refresh
          </button>
        </div>
      </Can>

      {rows === null ? (
        <p className="text-sm text-slate-500">{MESSAGE.loading}</p>
      ) : shown.length === 0 ? (
        <p className="rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-500">
          {rows.length === 0 ? 'No machines are ready for crating.' : 'No machines match these filters.'}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full min-w-[56rem] text-sm">
            <thead className="bg-slate-50 text-left text-xs text-slate-600">
              <tr>
                <th className="px-3 py-2 font-medium">Order</th>
                <th className="px-3 py-2 font-medium">Customer</th>
                <th className="px-3 py-2 font-medium">Machine</th>
                <th className="px-3 py-2 font-medium">Serial</th>
                <th className="px-3 py-2 font-medium">Ship date</th>
                <th className="px-3 py-2 font-medium">Assigned</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium print:hidden">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {shown.map((r) => {
                const late = r.expected_ship_date && r.expected_ship_date < today && r.status !== 'done'
                const st = CRATE_STATUS[r.status]
                const isMine = r.picked_email === me
                return (
                  <tr key={r.machine_id} className={isMine ? 'bg-blue-50/60' : ''}>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <Can permission="order.page" fallback={<span>{r.order_code}</span>}>
                        <Link to={`/orders/${r.order_id}`} className="text-blue-700 underline">
                          {r.order_code}
                        </Link>
                      </Can>
                    </td>
                    <td className="max-w-[14rem] px-3 py-2">
                      <div className="truncate" title={[r.customer_company, r.customer_name].filter(Boolean).join(' – ')}>
                        {customerText(r)}
                      </div>
                      {r.customer_country && <div className="text-xs text-slate-500">{r.customer_country}</div>}
                    </td>
                    <td className="px-3 py-2">
                      <div>{r.machine_type ?? '—'}</div>
                      {r.card_stage && <div className="text-xs text-slate-500">Production: {r.card_stage}</div>}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">{r.serial_number ? <SerialNumber serial={r.serial_number} /> : <span className="text-slate-400">No serial yet</span>}</td>
                    <td className={`px-3 py-2 whitespace-nowrap ${late ? 'font-medium text-red-700' : ''}`}>
                      {r.expected_ship_date ? showDate(r.expected_ship_date) : '—'}
                      {late && <div className="text-xs">Ship date passed</div>}
                    </td>
                    <td className="px-3 py-2">{assigned(r)}</td>
                    <td className="px-3 py-2">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${st.tone}`}>{st.label}</span>
                    </td>
                    <td className="px-3 py-2 print:hidden">
                      <div className="flex flex-wrap gap-1.5">
                        {r.status !== 'done' && (
                          <Can permission="crating.pick" level="edit">
                            {!r.picked_email ? (
                              <button type="button" className={secondaryButtonClass} disabled={busy === r.machine_id} onClick={() => pick(r, true)}>
                                Pick
                              </button>
                            ) : isMine ? (
                              <button type="button" className={secondaryButtonClass} disabled={busy === r.machine_id} onClick={() => pick(r, false)}>
                                Release
                              </button>
                            ) : (
                              <Can permission="crating.assign" level="edit">
                                <button type="button" className={secondaryButtonClass} disabled={busy === r.machine_id} onClick={() => pick(r, true)}>
                                  Take Over
                                </button>
                              </Can>
                            )}
                          </Can>
                        )}
                        {r.card_id && r.board_id && r.can_open_card && (
                          <Can permission="boards.card.open">
                            <Link to={`/boards/${r.board_id}?card=${r.card_id}`} className={secondaryButtonClass}>
                              Open Card
                            </Link>
                          </Can>
                        )}
                        {r.plan_id ? (
                          <Can permission="crating.plans">
                            <Link to={`/freight/plans/${r.plan_id}`} className={secondaryButtonClass}>
                              Open Plan
                            </Link>
                          </Can>
                        ) : (
                          r.status !== 'done' && (
                            <Can permission="crating.plans" level="edit">
                              <button type="button" className={secondaryButtonClass} onClick={() => setPlanFor(r)}>
                                Create Plan
                              </button>
                            </Can>
                          )
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {planFor && (
        <Can permission="crating.plans" level="edit">
          <NewCratePlanDialog
            orderId={planFor.order_id}
            orderCode={planFor.order_code}
            machineId={planFor.machine_id}
            onClose={() => setPlanFor(null)}
            onCreated={(id) => navigate(`/freight/plans/${id}`)}
          />
        </Can>
      )}
    </div>
  )
}
