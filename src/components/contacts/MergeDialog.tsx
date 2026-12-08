// @live-exempt a preview of one merge, worked out when it opens.
// @permission-scope contacts.merge
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { addressLine } from '../../lib/contactRules'
import type { Contact } from '../../lib/contacts'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import { buttonClass, Modal, secondaryButtonClass } from '../form'

/** Words for the records that move (merge_contacts counts by table.column). */
const MOVED: Record<string, string> = {
  'orders.customer_id': 'orders',
  'machine_owners.customer_id': 'machine owner records',
  'service_calls.customer_id': 'service calls',
  'board_cards.customer_id': 'board cards',
  'tech_calendar_entries.customer_id': 'calendar entries',
  'tech_phone_events.customer_id': 'phone calendar entries',
  'customers.parent_id': 'people of the company',
  'contact_notes.contact_id': 'notes',
  'contact_emails.contact_id': 'emails',
  'contact_followers.contact_id': 'followers',
  files: 'files',
}

/**
 * Merge two or more contacts: choose the one to keep, see what moves, confirm.
 * Everything linked to the others moves to the one kept; they are archived.
 */
export default function MergeDialog({ contacts, onClose, onMerged }: { contacts: Contact[]; onClose: () => void; onMerged: (keepId: string) => void }) {
  const [keep, setKeep] = useState(() => [...contacts].sort((a, b) => b.order_count - a.order_count || a.created_at.localeCompare(b.created_at))[0]?.id ?? '')
  const [preview, setPreview] = useState<{ counts: Record<string, number> } | null>(null)
  const [busy, setBusy] = useState(false)
  const others = contacts.filter((c) => c.id !== keep)

  useEffect(() => {
    if (!supabase || !keep) return
    let live = true
    supabase.rpc('merge_contacts', { p_keep: keep, p_merge: others.map((c) => c.id), p_apply: false }).then(({ data, error }) => {
      if (!live) return
      if (error) toast.error(friendlyError(error))
      else setPreview(data as { counts: Record<string, number> })
    })
    return () => {
      live = false
    }
    // others is derived from keep and contacts
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [keep, contacts])

  async function merge() {
    if (!supabase) return
    setBusy(true)
    const { error } = await supabase.rpc('merge_contacts', { p_keep: keep, p_merge: others.map((c) => c.id), p_apply: true })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success(`${others.length} ${others.length === 1 ? 'contact was' : 'contacts were'} merged.`)
    onMerged(keep)
  }

  const counts = Object.entries(preview?.counts ?? {})
  return (
    <Modal
      title="Merge Contacts"
      onClose={onClose}
      busy={busy}
      wide
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={merge} disabled={busy || !keep || others.length === 0}>
            {busy ? 'Merging…' : 'Merge Contacts'}
          </button>
        </>
      }
    >
      <p className="mb-3 text-sm text-slate-600">Choose the contact to keep. Empty fields are filled from the others; emails, phones and tags are combined.</p>
      <div className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr))]">
        {contacts.map((c) => (
          <label key={c.id} className={`cursor-pointer rounded-lg border p-3 text-sm ${c.id === keep ? 'border-blue-500 bg-blue-50' : 'border-slate-200'}`}>
            <span className="flex items-center gap-2">
              <input type="radio" name="keep" checked={c.id === keep} onChange={() => setKeep(c.id)} />
              <span className="font-semibold">{c.name}</span>
            </span>
            <span className="mt-1 block text-xs text-slate-600">
              {c.is_company ? 'Company' : [c.job_title, c.parent_name ?? c.company].filter(Boolean).join(', ') || 'Person'}
            </span>
            {c.emails.length > 0 && <span className="block truncate text-xs text-slate-600">{c.emails.join(', ')}</span>}
            {addressLine(c.addresses.billing) && <span className="block truncate text-xs text-slate-600">{addressLine(c.addresses.billing)}</span>}
            <span className="block text-xs text-slate-500">
              {c.order_count} {c.order_count === 1 ? 'order' : 'orders'} · added {c.created_at.slice(0, 10)}
            </span>
          </label>
        ))}
      </div>
      <div className="mt-4 rounded-md bg-slate-50 p-3 text-sm">
        <p className="font-medium">What moves to the contact kept</p>
        {!preview ? (
          <p className="text-slate-500">Checking…</p>
        ) : counts.length === 0 ? (
          <p className="text-slate-600">Nothing is linked to the other {others.length === 1 ? 'contact' : 'contacts'}.</p>
        ) : (
          <ul className="mt-1 list-disc pl-5">
            {counts.map(([k, n]) => (
              <li key={k}>
                {n} {MOVED[k] ?? k}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-xs text-slate-500">The other {others.length === 1 ? 'contact is' : 'contacts are'} archived and marked as merged. This is recorded in Admin → Activity.</p>
      </div>
    </Modal>
  )
}
