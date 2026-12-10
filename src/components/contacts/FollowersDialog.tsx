// @permission-scope contacts.followers
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { loadFollowers, type Follower } from '../../lib/contacts'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import Can from '../Can'
import { Modal, narrowInputClass, secondaryButtonClass } from '../form'
import SearchSelect from '../SearchSelect'
import { useLiveVersion } from '../../lib/live'

/** Who follows a contact; add or remove teammates (each new follower is told). */
export default function FollowersDialog({ contactId, contactName, onClose }: { contactId: string; contactName: string; onClose: () => void }) {
  const [list, setList] = useState<Follower[]>([])
  const [choices, setChoices] = useState<{ email: string; name: string }[]>([])
  const [pick, setPick] = useState('')
  const [busy, setBusy] = useState(false)
  const [tick, setTick] = useState(0)

  const liveVersion = useLiveVersion(['contact_follower_list'])
  useEffect(() => {
    let live = true
    loadFollowers(contactId).then((f) => live && setList(f))
    return () => {
      live = false
    }
  }, [contactId, tick, liveVersion])
  const liveVersion2 = useLiveVersion(['contact_follower_choices'])
  useEffect(() => {
    supabase?.rpc('contact_follower_choices').then(({ data }) => setChoices((data as { email: string; name: string }[] | null) ?? []))
  }, [liveVersion2])

  async function change(add: string[], remove: string[]) {
    if (!supabase) return
    setBusy(true)
    const { error } = await supabase.rpc('set_contact_followers', { p_contact: contactId, p_add: add, p_remove: remove })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    setPick('')
    setTick((t) => t + 1)
  }

  const following = new Set(list.map((f) => f.email))
  return (
    <Modal
      title={`Followers of ${contactName}`}
      onClose={onClose}
      busy={busy}
      footer={
        <button type="button" className={secondaryButtonClass} onClick={onClose}>
          {ACTION.close}
        </button>
      }
    >
      <p className="mb-3 text-sm text-slate-600">Followers are told about new notes, emails, orders, service calls and files on this contact.</p>
      {list.length === 0 ? (
        <p className="text-sm text-slate-500">Nobody follows this contact yet.</p>
      ) : (
        <ul className="divide-y divide-slate-100 rounded-md border border-slate-200 text-sm">
          {list.map((f) => (
            <li key={f.email} className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="min-w-0">
                <span className="font-medium">{f.name}</span>
                {f.added_by_name && <span className="block text-xs text-slate-500">Added by {f.added_by_name}</span>}
              </span>
              <Can permission="contacts.followers" level="edit">
                <button type="button" className="text-xs text-red-700 underline" disabled={busy} onClick={() => change([], [f.email])}>
                  {ACTION.remove}
                </button>
              </Can>
            </li>
          ))}
        </ul>
      )}
      <Can permission="contacts.followers" level="edit">
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <SearchSelect aria-label="Teammate to add" className={`${narrowInputClass} min-w-0 flex-1`} value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Choose a teammate…</option>
            {choices
              .filter((c) => !following.has(c.email))
              .map((c) => (
                <option key={c.email} value={c.email}>
                  {c.name}
                </option>
              ))}
          </SearchSelect>
          <button type="button" className={secondaryButtonClass} disabled={!pick || busy} onClick={() => change([pick], [])}>
            Add Follower
          </button>
        </div>
      </Can>
    </Modal>
  )
}
