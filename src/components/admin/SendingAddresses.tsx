// @permission-scope admin.email
/* Shown only on Admin → Email (Page admin.email); set_email_sending_settings() checks it again. */
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { buttonClass, Field, inputClass } from '../form'
import { friendlyError } from '../../lib/format'
import { forgetSender } from '../../lib/sender'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import { useLiveReload } from '../../lib/live'

type Row = { email: string; name: string; allowed: boolean; address: string; via: 'own' | 'office'; reason: string | null }

/** Admin → Email → Sending Addresses: which domains emails to customers may come from, and who can send them. */
export default function SendingAddresses() {
  const [domains, setDomains] = useState('')
  const [people, setPeople] = useState<Row[]>([])
  const [busy, setBusy] = useState(false)
  const [savedDomains, setSavedDomains] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!supabase) return
    const [s, p] = await Promise.all([supabase.rpc('email_sending_settings'), supabase.rpc('email_sending_people')])
    const text = (((s.data as { allowed_domains?: string[] } | null)?.allowed_domains) ?? []).join(', ')
    setDomains(text)
    setSavedDomains(text)
    setPeople((p.data as Row[] | null) ?? [])
  }, [])
  useLiveReload(['email_sending_people', 'email_sending_settings'], load, { dirty: savedDomains !== null && domains !== savedDomains, what: 'Sending addresses' })
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  async function save() {
    if (!supabase) return
    setBusy(true)
    const { error } = await supabase.rpc('set_email_sending_settings', { p: { allowed_domains: domains.split(/[,;\s]+/).filter(Boolean) } })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    forgetSender()
    setSavedDomains(domains)
    toast.success('Sending addresses saved.')
    load()
  }

  const blocked = people.filter((p) => !p.allowed)
  return (
    <div className="space-y-3">
      <p className="text-slate-600">
        Emails to customers, shipping agents and other people outside the company go out only from these domains: from the person’s own
        connected mailbox, or from the office mailbox when their sign-in email is on the domain. Notifications to staff are not affected.
      </p>
      <Field label="Allowed domains" htmlFor="sending-domains" hint="For example minimills.net. Separate several with commas.">
        <input id="sending-domains" className={inputClass} value={domains} onChange={(e) => setDomains(e.target.value)} />
      </Field>
      <button type="button" className={buttonClass} onClick={save} disabled={busy}>
        {busy ? ACTION.saving : ACTION.save}
      </button>
      <div>
        <h3 className="mt-2 font-medium">Not permitted to email customers ({blocked.length})</h3>
        {blocked.length === 0 ? (
          <p className="text-slate-500">Everyone has a company address.</p>
        ) : (
          <ul className="mt-1 space-y-0.5">
            {blocked.map((p) => (
              <li key={p.email}>
                {p.name} <span className="break-all text-slate-500">({p.address})</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
