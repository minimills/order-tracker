// @permission-scope order.action.queue_position
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import ChangeList, { queuePlaceText, type PositionChange, type SerialChange } from '../admin/ChangeList'
import { buttonClass, Field, Modal, narrowInputClass, secondaryButtonClass } from '../form'
import { useLiveVersion } from '../../lib/live'

type Preview = { positions: PositionChange[]; serials: SerialChange[]; old: number; new: number; count: number }

/**
 * Type a new place in the shop queue for one order (1 = built next). Every order
 * from that place down moves one place further down, and serials of machines not
 * yet built follow the queue. Shows every change before saving.
 */
export default function QueuePlaceDialog({
  orderId,
  orderCode,
  place,
  onClose,
  onDone,
}: {
  orderId: string
  orderCode: string
  place: number
  onClose: () => void
  onDone: () => void
}) {
  const [value, setValue] = useState(String(place))
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const [queueSize, setQueueSize] = useState<number | null>(null)

  const liveVersion = useLiveVersion(['order_summary'])
  useEffect(() => {
    inputRef.current?.select()
    if (!supabase) return
    supabase
      .from('order_summary')
      .select('id', { count: 'exact', head: true })
      .not('board_position', 'is', null)
      .then(({ count }) => setQueueSize(count ?? null))
  }, [liveVersion])

  const wanted = Number(value)
  const valid = Number.isInteger(wanted) && wanted >= 1

  async function run(apply: boolean) {
    if (!supabase || !valid) return
    setBusy(true)
    setError(null)
    const { data, error: e } = await supabase.rpc('set_queue_position', { p_order: orderId, p_position: wanted, p_apply: apply })
    setBusy(false)
    if (e) return setError(friendlyError(e))
    if (!apply) return setPreview(data as Preview)
    toast.success(`Order ${orderCode} is now ${queuePlaceText((data as Preview).new)}.`)
    onDone()
  }

  const unchanged = preview !== null && preview.new === preview.old

  return (
    <Modal
      title={`Order ${orderCode}: Place in the Shop Queue`}
      onClose={onClose}
      busy={busy}
      wide={(preview?.serials.length ?? 0) > 0}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          {preview && !unchanged ? (
            <button type="button" className={buttonClass} onClick={() => run(true)} disabled={busy}>
              {busy ? 'Saving…' : 'Confirm Move'}
            </button>
          ) : (
            <button type="button" className={buttonClass} onClick={() => run(false)} disabled={busy || !valid}>
              {busy ? 'Checking…' : 'Show Changes'}
            </button>
          )}
        </>
      }
    >
      <p className="text-sm text-slate-600">
        This order is {queuePlaceText(place)}{queueSize ? ` (of ${queueSize})` : ''}. Place 1 is the order the shop builds next. Every order from the
        new place down moves one place further down, and serial numbers of machines not yet built follow the queue. Built
        machines keep their serials.
      </p>
      <div className="mt-4">
        <Field label="New place in the queue" htmlFor="queue-place" hint={queueSize ? `From 1 to ${queueSize}.` : undefined}>
          <input
            ref={inputRef}
            id="queue-place"
            type="number"
            min={1}
            max={queueSize ?? undefined}
            step={1}
            inputMode="numeric"
            className={`${narrowInputClass} w-28`}
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              setPreview(null)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') run(preview && !unchanged ? true : false)
            }}
          />
        </Field>
      </div>
      {preview && (
        <div className="mt-4">
          {unchanged ? (
            <p className="text-sm text-slate-600">The order is already in that place. Nothing changes.</p>
          ) : (
            <ChangeList positions={preview.positions} serials={preview.serials} />
          )}
        </div>
      )}
      {error && <p className="mt-4 text-sm font-medium text-red-600" role="alert">{error}</p>}
    </Modal>
  )
}
