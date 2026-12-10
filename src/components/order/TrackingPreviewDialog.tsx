// @permission-scope order.tracking.code, order.section.customer_updates
/*
 * "Preview What the Customer Sees": the same data the public tracking page
 * shows for this order (tracking_preview(), made by the same database
 * function as the page), drawn in the app. Nothing private is in it.
 */
import { useEffect, useState } from 'react'
import { Modal, secondaryButtonClass } from '../form'
import { friendlyError } from '../../lib/format'
import { showDate } from '../../lib/dates'
import { supabase } from '../../lib/supabase'
import { fileLinks } from '../../lib/files'
import { ACTION } from '../../lib/wording'
import type { TrackingView } from '../../lib/customerTracking'
import { useLiveVersion } from '../../lib/live'

const long = (iso: string | null) => (iso ? showDate(iso, 'MMMM d, yyyy') : '')

export default function TrackingPreviewDialog({ orderId, onClose }: { orderId: string; onClose: () => void }) {
  const [view, setView] = useState<TrackingView | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [links, setLinks] = useState<Record<string, string>>({})

  const liveVersion = useLiveVersion(['tracking_preview'])
  useEffect(() => {
    supabase?.rpc('tracking_preview', { p_order: orderId }).then(async ({ data, error }) => {
      if (error) return setProblem(friendlyError(error))
      const v = data as TrackingView
      setView(v)
      const ids = v.updates.map((u) => u.file_id).filter((x): x is string => Boolean(x))
      if (ids.length) setLinks(await fileLinks(ids).catch(() => ({})))
    })
  }, [orderId, liveVersion])

  return (
    <Modal
      title="What the Customer Sees"
      onClose={onClose}
      wide
      footer={
        <button type="button" className={secondaryButtonClass} onClick={onClose}>
          {ACTION.close}
        </button>
      }
    >
      {problem ? (
        <p className="rounded bg-red-50 p-3 text-sm text-red-800">{problem}</p>
      ) : !view ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : (
        <div className="space-y-4 text-sm">
          <p className="rounded bg-blue-50 p-2 text-blue-900">
            This is what the tracking page shows for this order right now, under the company letterhead. Prices, payments, notes and staff names are never shown.
          </p>
          <div>
            <p className="text-lg font-semibold">Order {view.order_number}</p>
            {view.customer && <p className="text-slate-500">Prepared for {view.customer}</p>}
            <div className="mt-2 flex items-end justify-between gap-2">
              <span className="text-2xl font-bold">{view.percent}%</span>
              <span>{view.stage === 'shipped' ? 'Shipped' : view.stage === 'ready_to_ship' ? 'Ready to ship' : `Now: ${view.current_step}`}</span>
            </div>
            <div className="mt-1 h-3 overflow-hidden rounded-full bg-slate-200" role="progressbar" aria-valuenow={view.percent} aria-valuemin={0} aria-valuemax={100} aria-label="Overall progress">
              <div className="h-full rounded-full bg-blue-600" style={{ width: `${view.percent}%` }} />
            </div>
          </div>
          <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr))]">
            <ol className="space-y-2">
              {view.steps.map((s) => (
                <li key={s.key} className="flex items-start gap-2">
                  <span
                    className={`mt-0.5 inline-block h-4 w-4 shrink-0 rounded-full border-2 ${
                      s.state === 'done' ? 'border-blue-600 bg-blue-600' : s.state === 'current' ? 'border-blue-600 bg-white ring-4 ring-blue-100' : 'border-slate-300 bg-white'
                    }`}
                    aria-hidden="true"
                  />
                  <span>
                    <span className={s.state === 'upcoming' ? 'text-slate-500' : 'font-medium'}>{s.label}</span>
                    <span className="block text-xs text-slate-500">
                      {s.state === 'done' ? (s.date ? `Completed ${long(s.date)}` : 'Completed') : s.state === 'current' ? (s.key === 'confirmed' ? 'Waiting for production to start' : 'In progress') : ''}
                    </span>
                  </span>
                </li>
              ))}
            </ol>
            <div className="space-y-3">
              <div>
                <p className="text-xs text-slate-500">
                  {view.stage === 'shipped' ? 'Shipped on' : view.ship_date_revised ? 'Expected ship date (revised)' : 'Expected ship date'}
                </p>
                <p className="font-medium">
                  {view.stage === 'shipped' ? long(view.actual_ship_date) || 'Shipped' : long(view.expected_ship_date) || 'To be confirmed'}
                </p>
              </div>
              <ul className="divide-y divide-slate-100">
                {view.machines.map((m, i) => (
                  <li key={i} className="py-1.5">
                    <div className="flex justify-between gap-2">
                      <span className="font-medium">{m.name}</span>
                      <span className="text-xs text-slate-500">{m.step_label}</span>
                    </div>
                    {m.serial && <span className="font-mono text-xs text-slate-500">Serial number {m.serial}</span>}
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <div>
            <p className="font-medium">Photos, Videos and Updates</p>
            {view.updates.length === 0 ? (
              <p className="text-slate-500">Nothing is shared with the customer yet.</p>
            ) : (
              <ul className="mt-2 grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(min(100%,10rem),1fr))]">
                {view.updates.map((u) => (
                  <li key={u.id} className="min-w-0 overflow-hidden rounded border border-slate-200">
                    {u.kind === 'link' ? (
                      <a href={u.url ?? undefined} target="_blank" rel="noopener noreferrer nofollow" className="block break-all p-2 text-blue-700 underline">
                        {u.note || u.url}
                      </a>
                    ) : u.file_id && links[u.file_id] ? (
                      u.kind === 'video' ? (
                        <video src={links[u.file_id]} controls preload="metadata" playsInline className="aspect-[4/3] w-full bg-slate-900" aria-label={u.note ?? 'Video'} />
                      ) : (
                        <img src={links[u.file_id]} alt={u.note ?? 'Photo'} className="aspect-[4/3] w-full object-cover" />
                      )
                    ) : (
                      <div className="aspect-[4/3] bg-slate-100" />
                    )}
                    {u.kind !== 'link' && u.note && <p className="p-2 text-xs">{u.note}</p>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Modal>
  )
}
