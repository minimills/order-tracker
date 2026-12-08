// @live-exempt a preview worked out again for each number typed.
// @permission-scope order.action.change_number
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { friendlyError } from '../../lib/format'
import { parseOrderNumber } from '../../lib/orderNumbers'
import { supabase } from '../../lib/supabase'
import { buttonClass, Field, inputClass, Modal, narrowInputClass, secondaryButtonClass } from '../form'

type Preview = {
  old: string
  new: string
  certificates: number
  declarations: number
  production_board: string | null
  next_new_number: number
}

/**
 * Change an order's number. The new number must not be used by another order
 * that is not cancelled. Everything linked to the order follows, the production
 * board is renamed, documents show the new number, and the old number stays
 * searchable. Shows what changes before saving.
 */
export default function OrderNumberDialog({
  orderId,
  orderCode,
  onClose,
  onDone,
}: {
  orderId: string
  orderCode: string
  onClose: () => void
  onDone: () => void
}) {
  const [value, setValue] = useState(orderCode)
  const [reason, setReason] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.select()
  }, [])

  const parsed = parseOrderNumber(value)

  async function run(apply: boolean) {
    if (!supabase) return
    if (!parsed) return setError('Enter an order number such as 80, or a split part such as 80-2.')
    setBusy(true)
    setError(null)
    const { data, error: e } = await supabase.rpc('change_order_number', {
      p_order: orderId,
      p_number: parsed.number,
      p_split: parsed.split,
      p_reason: reason.trim() || null,
      p_apply: apply,
    })
    setBusy(false)
    if (e) {
      setPreview(null)
      return setError(friendlyError(e))
    }
    if (!apply) return setPreview(data as Preview)
    toast.success(`Order ${orderCode} is now order ${(data as Preview).new}.`)
    onDone()
  }

  return (
    <Modal
      title={`Change the Number of Order ${orderCode}`}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          {preview ? (
            <button type="button" className={buttonClass} onClick={() => run(true)} disabled={busy}>
              {busy ? 'Saving…' : `Confirm: Order ${preview.old} Becomes ${preview.new}`}
            </button>
          ) : (
            <button type="button" className={buttonClass} onClick={() => run(false)} disabled={busy || !parsed}>
              {busy ? 'Checking…' : 'Show Changes'}
            </button>
          )}
        </>
      }
    >
      <p className="text-sm text-slate-600">
        Payments, machines, boards, documents, emails and the history stay with the order. The old number is kept and can
        still be searched for.
      </p>
      <div className="mt-4 space-y-4">
        <Field label="New order number" htmlFor="order-number" hint="For example 80, or 80-2 for a part of a split shipment.">
          <input
            ref={inputRef}
            id="order-number"
            className={`${narrowInputClass} w-32`}
            inputMode="numeric"
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              setPreview(null)
            }}
            onKeyDown={(e) => e.key === 'Enter' && run(Boolean(preview))}
          />
        </Field>
        <Field label="Reason (optional, kept in the history)" htmlFor="order-number-reason">
          <input
            id="order-number-reason"
            className={inputClass}
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="For example: the customer's purchase order uses this number"
          />
        </Field>
      </div>
      {preview && (
        <div className="mt-4 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" role="status">
          <p className="font-medium">
            Order {preview.old} → <strong>{preview.new}</strong>
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {preview.production_board && <li>The production board is renamed “{preview.production_board}”.</li>}
            {preview.certificates > 0 && (
              <li>
                {preview.certificates} certificate{preview.certificates === 1 ? '' : 's'} or service report
                {preview.certificates === 1 ? '' : 's'} will show the new number.
              </li>
            )}
            {preview.declarations > 0 && (
              <li>
                {preview.declarations} declaration{preview.declarations === 1 ? '' : 's'} of conformity will show the new number.
              </li>
            )}
            <li>Searching for {preview.old} still finds this order.</li>
            <li>The next new order will be number {preview.next_new_number}.</li>
          </ul>
          <p className="mt-2">Emails already sent keep the old number. The customer may need to be told about the new one.</p>
        </div>
      )}
      {error && <p className="mt-4 text-sm font-medium text-red-600" role="alert">{error}</p>}
    </Modal>
  )
}
