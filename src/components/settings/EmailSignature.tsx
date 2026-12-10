// @permission-scope settings.email_signature
/* Shown only inside <Can permission="settings.email_signature">; my_email_signature() / save_my_email_signature() check it again. */
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import Can from '../Can'
import SignatureFields from '../email/SignatureFields'
import SignatureView from '../email/SignatureView'
import { buttonClass, secondaryButtonClass } from '../form'
import { callFunction } from '../../lib/edgeFunction'
import { SOURCE_TEXT, untilText, type MySignature, type SignatureLook } from '../../lib/emailSignatures'
import { friendlyError } from '../../lib/format'
import { forgetSender } from '../../lib/sender'
import { supabase } from '../../lib/supabase'
import { ACTION, MESSAGE } from '../../lib/wording'
import { useLiveReload } from '../../lib/live'

/**
 * Settings → Email Signature: the signature added after every email the
 * person sends to customers. Their own signature, or an optional template
 * from the office; a mandatory template from the office cannot be changed.
 */
export default function EmailSignature() {
  const [data, setData] = useState<MySignature | null>(null)
  const [own, setOwn] = useState<SignatureLook & { job_title: string; phone: string }>({ html: '', logo: null, logo_position: 'below', logo_height: 48, job_title: '', phone: '' })
  const [use, setUse] = useState<string>('own')
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  // The result of Send Me a Sample Email, shown next to the button (a toast alone was easy to miss).
  const [sampleState, setSampleState] = useState<{ sending: boolean; ok?: boolean; text?: string }>({ sending: false })

  const [ownSaved, setOwnSaved] = useState('')
  const load = useCallback(async () => {
    if (!supabase) return
    const { data: d, error } = await supabase.rpc('my_email_signature')
    if (error) return toast.error(friendlyError(error))
    const s = d as MySignature
    setData(s)
    const mine = {
      html: s.own.body ?? '', logo: s.own.logo, logo_position: s.own.logo_position ?? 'below', logo_height: s.own.logo_height ?? 48,
      job_title: s.own.job_title ?? '', phone: s.own.phone ?? '',
    } as typeof own
    setOwn(mine)
    setOwnSaved(JSON.stringify(mine))
    setUse(s.current.source === 'given' || s.current.source === 'chosen' ? (s.current.template_id ?? 'own') : (s.own.use_template ?? 'own'))
  }, [])
  // A signature being written is never replaced by a change made elsewhere (a notice instead).
  useLiveReload(['my_email_signature', 'email_signature_templates', 'email_signature_template_targets'], load, {
    dirty: ownSaved !== '' && JSON.stringify(own) !== ownSaved,
    what: 'Email signature',
  })
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  async function save() {
    if (!supabase) return
    setBusy(true)
    const { error } = await supabase.rpc('save_my_email_signature', {
      p: { body: own.html, logo: own.logo, logo_position: own.logo_position, logo_height: own.logo_height, job_title: own.job_title, phone: own.phone, use },
    })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    forgetSender()
    toast.success('Email signature saved.')
    setEditing(false)
    load()
  }

  async function sample() {
    setSampleState({ sending: true })
    const r = await callFunction('send-email', { action: 'signature_test' })
    const text = r.ok ? r.message || 'Sample email sent to your own address. Check your inbox.' : r.message || 'The sample email could not be sent. Try again in a moment.'
    setSampleState({ sending: false, ok: r.ok, text })
    if (r.ok) toast.success(text)
    else toast.error(text)
  }

  if (!data) return <p className="text-slate-500">{MESSAGE.loading}</p>
  const cur = data.current
  const locked = cur.source === 'mandatory'

  return (
    <div className="space-y-3">
      <p className="text-slate-600">Added after every email you send to customers and other people outside the company.</p>

      {!data.sending.allowed && (
        <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-amber-900" role="status">
          {data.sending.reason}
        </p>
      )}

      <div>
        <p className="mb-1 text-xs text-slate-600">
          In use now: <span className="font-medium text-slate-800">{SOURCE_TEXT[cur.source]}</span>
          {cur.template_name && ` – ${cur.template_name}`}
          {cur.ends_at && `, ${untilText(cur.ends_at)}; then your previous signature comes back`}
        </p>
        <SignatureView sig={cur} empty="No signature yet. Your emails end with the message." />
      </div>

      {locked && <p className="text-xs text-slate-600">The office set this signature for everyone it applies to. You can still prepare your own signature below; it is used again when the office signature ends.</p>}

      {editing ? (
        <div className="space-y-3 border-t border-slate-100 pt-3">
          {data.templates.length > 0 && (
            <fieldset className="space-y-1">
              <legend className="mb-1 font-medium">Signature to use</legend>
              <label className="flex items-center gap-2">
                <input type="radio" name="sig-use" checked={use === 'own'} onChange={() => setUse('own')} /> My own signature
              </label>
              {data.templates.map((t) => (
                <label key={t.id} className="flex items-start gap-2">
                  <input type="radio" name="sig-use" className="mt-1" checked={use === t.id} onChange={() => setUse(t.id)} />
                  <span>
                    Template: {t.name}
                    {t.ends_at && <span className="text-xs text-slate-500"> ({untilText(t.ends_at)})</span>}
                    {t.description && <span className="block text-xs text-slate-500">{t.description}</span>}
                    {use === t.id && (
                      <span className="mt-1 block">
                        <SignatureView sig={t} />
                      </span>
                    )}
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          <p className="text-xs text-slate-600">
            Your name, job title, department, phones and photo in a signature come from <strong>My Profile</strong> (at the top of Settings).
          </p>
          {use === 'own' && <SignatureFields idPrefix="my-sig" value={own} onChange={(v) => setOwn({ ...own, ...v })} />}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonClass} onClick={save} disabled={busy}>
              {busy ? ACTION.saving : ACTION.save}
            </button>
            <button type="button" className={secondaryButtonClass} onClick={() => { setEditing(false); load() }} disabled={busy}>
              {ACTION.cancel}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Can permission="settings.email_signature" level="edit">
            <button type="button" className={buttonClass} onClick={() => setEditing(true)}>
              {locked ? 'Prepare My Own Signature' : 'Change Signature'}
            </button>
          </Can>
          <button type="button" className={secondaryButtonClass} onClick={sample} disabled={busy || sampleState.sending} title="Sends an example to your own address, as customers see it">
            {sampleState.sending ? 'Sending…' : 'Send Me a Sample Email'}
          </button>
        </div>
      )}
      {sampleState.text && (
        <p role="status" data-testid="sample-result" className={`rounded-md border p-2 ${sampleState.ok ? 'border-green-300 bg-green-50 text-green-800' : 'border-red-300 bg-red-50 text-red-800'}`}>
          {sampleState.text}
        </p>
      )}
    </div>
  )
}
