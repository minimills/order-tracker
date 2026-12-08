// @permission-scope contacts.merge
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import type { Contact } from '../../lib/contacts'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import { Modal, secondaryButtonClass } from '../form'
import { useLiveVersion } from '../../lib/live'

/** "Find Duplicates": pairs that share an email, or the same name, company and country. */
export default function DuplicatesDialog({ byId, onClose, onReview }: { byId: Map<string, Contact>; onClose: () => void; onReview: (pair: Contact[]) => void }) {
  const [pairs, setPairs] = useState<{ keep_id: string; other_id: string; reason: string }[] | null>(null)
  const liveVersion = useLiveVersion(['contact_duplicates'])
  useEffect(() => {
    supabase?.rpc('contact_duplicates').then(({ data, error }) => {
      if (error) {
        toast.error(friendlyError(error))
        setPairs([])
      } else setPairs((data as { keep_id: string; other_id: string; reason: string }[] | null) ?? [])
    })
  }, [liveVersion])
  const rows = (pairs ?? []).filter((p) => byId.has(p.keep_id) && byId.has(p.other_id))
  return (
    <Modal
      title="Possible Duplicates"
      onClose={onClose}
      wide
      footer={
        <button type="button" className={secondaryButtonClass} onClick={onClose}>
          {ACTION.close}
        </button>
      }
    >
      {pairs === null ? (
        <p className="text-sm text-slate-500">Looking for duplicates…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-slate-600">No possible duplicates were found.</p>
      ) : (
        <ul className="divide-y divide-slate-100 rounded-md border border-slate-200 text-sm">
          {rows.map((p) => {
            const a = byId.get(p.keep_id)!
            const b = byId.get(p.other_id)!
            return (
              <li key={`${p.keep_id}-${p.other_id}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                <span className="min-w-0 flex-1">
                  <span className="font-medium">{a.name}</span> and <span className="font-medium">{b.name}</span>
                  <span className="block text-xs text-slate-500">{p.reason}</span>
                </span>
                <button type="button" className={secondaryButtonClass} onClick={() => onReview([a, b])}>
                  Review and Merge
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </Modal>
  )
}
