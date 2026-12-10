// @permission-scope crating.plans
/* Opened only inside <Can permission="crating.plans" level="edit">; save_crate_plan() checks it again. */
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { buttonClass, Field, inputClass, Modal, secondaryButtonClass } from '../form'
import { loadPlanStarts, type PlanStart } from '../../lib/cratePlans'
import { showDate } from '../../lib/dates'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { ACTION, MESSAGE } from '../../lib/wording'
import { showNumber } from '../../lib/units'
import SearchSelect from '../SearchSelect'
import { useLiveVersion } from '../../lib/live'

type OrderChoice = { id: string; order_code: string; order_number: number }
type MachineChoice = { id: string; serial_number: string | null; machine_type_id: string | null; needs_crate: boolean; type_name: string }

/**
 * Create a crate plan: the order, which machines go in the crate, and where
 * it starts from (the last plan for that machine type by default, a template,
 * or an empty plan).
 */
export default function NewCratePlanDialog({
  orderId,
  orderCode,
  machineId,
  onClose,
  onCreated,
}: {
  orderId?: string
  orderCode?: string
  machineId?: string
  onClose: () => void
  onCreated: (id: string) => void
}) {
  const [orders, setOrders] = useState<OrderChoice[] | null>(null)
  const [order, setOrder] = useState(orderId ?? '')
  const [machines, setMachines] = useState<MachineChoice[] | null>(null)
  const [chosen, setChosen] = useState<string[]>(machineId ? [machineId] : [])
  const [title, setTitle] = useState('')
  const [starts, setStarts] = useState<PlanStart[] | null>(null)
  const [start, setStart] = useState<string>('')
  const [busy, setBusy] = useState(false)

  // Orders to choose from (only when the dialog was not opened for one order):
  // crated orders in the queue.
  const liveVersion = useLiveVersion(['orders'])
  useEffect(() => {
    if (orderId || !supabase) return
    supabase
      .from('orders')
      .select('id, order_code, order_number')
      .eq('archived', false)
      .eq('crating', true)
      .is('cancelled_code', null)
      .in('stage', ['Confirmed', 'In production', 'Ready', 'Ready to ship'])
      .order('order_number')
      .then(({ data }) => setOrders((data as OrderChoice[] | null) ?? []))
  }, [orderId, liveVersion])

  const liveVersion2 = useLiveVersion(['order_machines'])
  useEffect(() => {
    if (!order || !supabase) return
    supabase
      .from('order_machines')
      .select('id, serial_number, machine_type_id, needs_crate, machine_types(name)')
      .eq('order_id', order)
      .eq('archived', false)
      .order('serial_number')
      .then(({ data }) => {
        const list = ((data ?? []) as unknown as (Omit<MachineChoice, 'type_name'> & { machine_types: { name: string } | null })[]).map((m) => ({
          ...m,
          type_name: m.machine_types?.name ?? 'Machine',
        }))
        setMachines(list.filter((m) => m.needs_crate || m.id === machineId))
      })
  }, [order, machineId, liveVersion2])

  const typeId = useMemo(() => machines?.find((m) => m.id === chosen[0])?.machine_type_id ?? '', [machines, chosen])
  useEffect(() => {
    let live = true
    if (!typeId) return
    loadPlanStarts(typeId).then((s) => {
      if (!live) return
      setStarts(s)
      // The next crate for the same machine starts from the last plan.
      setStart(s[0] ? `${s[0].kind}:${s[0].id}` : '')
    })
    return () => {
      live = false
    }
  }, [typeId])

  async function create() {
    if (!supabase || !order || chosen.length === 0) return
    setBusy(true)
    const [kind, id] = start.split(':')
    const { data, error } = await supabase.rpc('save_crate_plan', {
      p: {
        order_id: order,
        machine_ids: chosen,
        title: title.trim() || null,
        start_from: kind === 'plan' ? { plan_id: id } : kind === 'template' ? { template_id: id } : null,
      },
    })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('Crate plan created.')
    onCreated(data as string)
  }

  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]))

  return (
    <Modal
      title={orderCode ? `New Crate Plan – Order ${orderCode}` : 'New Crate Plan'}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={create} disabled={busy || !order || chosen.length === 0}>
            {busy ? ACTION.saving : 'Create Plan'}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        {!orderId && (
          <Field label="Order" htmlFor="plan-order" hint="Crated orders in the queue.">
            <SearchSelect
              id="plan-order"
              className={inputClass}
              value={order}
              onChange={(e) => {
                setOrder(e.target.value)
                setChosen([])
                setMachines(null)
                setStarts(null)
              }}
            >
              <option value="">{orders === null ? MESSAGE.loading : 'Select an order'}</option>
              {(orders ?? []).map((o) => (
                <option key={o.id} value={o.id}>
                  Order {o.order_code}
                </option>
              ))}
            </SearchSelect>
          </Field>
        )}

        {order && (
          <fieldset>
            <legend className="mb-1 text-sm font-medium text-slate-700">Machines in this crate</legend>
            {machines === null ? (
              <p className="text-sm text-slate-500">{MESSAGE.loading}</p>
            ) : machines.length === 0 ? (
              <p className="text-sm text-slate-500">No machines on this order need a crate.</p>
            ) : (
              <div className="space-y-1">
                {machines.map((m) => (
                  <label key={m.id} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={chosen.includes(m.id)} onChange={() => toggle(m.id)} />
                    <span>
                      {m.type_name} <span className="font-mono text-slate-600">{m.serial_number ?? 'no serial yet'}</span>
                    </span>
                  </label>
                ))}
              </div>
            )}
            <p className="mt-1 text-xs text-slate-500">A crate can hold several machines of the same order.</p>
          </fieldset>
        )}

        <Field label="Name (optional)" htmlFor="plan-title" hint="For example “Main crate” or “Parts crate”.">
          <input id="plan-title" className={inputClass} maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>

        {typeId && (
          <Field label="Start from" htmlFor="plan-start" hint="The newest plan or template for this machine type is chosen first.">
            <SearchSelect id="plan-start" className={inputClass} value={start} onChange={(e) => setStart(e.target.value)}>
              {starts === null && <option value="">{MESSAGE.loading}</option>}
              {(starts ?? []).map((s) => (
                <option key={`${s.kind}:${s.id}`} value={`${s.kind}:${s.id}`}>
                  {s.kind === 'plan' ? 'Last plan: ' : 'Template: '}
                  {s.label} · {showDate(s.created_at.slice(0, 10))}
                  {s.planned_sheets != null ? ` · ${showNumber(s.planned_sheets)} sheets` : ''}
                  {` · ${s.piece_count} piece${s.piece_count === 1 ? '' : 's'}`}
                </option>
              ))}
              <option value="">Empty plan</option>
            </SearchSelect>
          </Field>
        )}
      </div>
    </Modal>
  )
}
