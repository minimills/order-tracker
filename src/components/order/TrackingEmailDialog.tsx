// @permission-scope order.tracking.email
/*
 * Email the tracking code and link to the customer: a plain email (no
 * letterhead), written from the template in Admin → Customer Tracking,
 * editable before sending, from the person's own address with their
 * signature (send-email action tracking_send). Every email is kept on the order.
 */
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { useCompany } from '../../lib/company'
import { callFunction } from '../../lib/edgeFunction'
import { fillTemplate, splitEmails } from '../../lib/emailTemplates'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import { confirmAction } from '../../lib/confirm'
import Can from '../Can'
import { buttonClass, Field, inputClass, Modal, secondaryButtonClass } from '../form'
import RichTextEditor from '../RichTextEditor'
import SenderLine from '../email/SenderLine'
import AttachFiles from '../email/AttachFiles'
import { prepareEmailAttachments, type EmailAttachment } from '../../lib/emailAttachments'
import { useSender } from '../../lib/emailSignatures'
import { customerSendProblem } from '../../lib/sender'
import { isEmptyRichText } from '../../lib/richText'
import { mySenderValues } from '../../lib/placeholders'
import { fillTrackingMessage, type TrackingInfo } from '../../lib/customerTracking'
import { useLiveVersion } from '../../lib/live'

type Sent = { id: string; to_emails: string[]; subject: string; status: 'sent' | 'failed'; sent_by_name: string | null; sent_at: string }

export default function TrackingEmailDialog({ info, onClose, onSent }: { info: TrackingInfo; onClose: () => void; onSent: () => void }) {
  const company = useCompany()
  const sender = useSender()
  const [mine, setMine] = useState<Record<string, string> | null>(null)
  const [to, setTo] = useState(info.customer_emails.join(', '))
  const [cc, setCc] = useState('')
  const [bcc, setBcc] = useState('')
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [version, setVersion] = useState(0)
  const [sent, setSent] = useState<Sent[]>([])
  const [busy, setBusy] = useState(false)
  const [files, setFiles] = useState<EmailAttachment[]>([])

  const liveVersion = useLiveVersion(['my_placeholder_values', 'order_tracking_sends'])
  useEffect(() => {
    void mySenderValues().then(setMine)
    supabase
      ?.from('order_tracking_sends')
      .select('id, to_emails, subject, status, sent_by_name, sent_at')
      .eq('order_id', info.order_id)
      .order('sent_at', { ascending: false })
      .limit(5)
      .then(({ data }) => setSent((data as Sent[] | null) ?? []))
  }, [info.order_id, liveVersion])

  const values = useMemo(
    () => ({
      ...(mine ?? {}),
      customer_name: info.customer_name ?? '',
      customer_company: info.customer_company || info.customer_name || '',
      order_number: info.order_number,
      code: info.code ?? '',
      company_name: company.name || 'Belfast Mini Mills',
    }),
    [mine, info, company.name],
  )

  // Written once the sender's own values are known (the template may use {first_name} …).
  useEffect(() => {
    if (mine === null) return
    // Filling the form from the template is the point of this effect.
    // oxlint-disable-next-line react/set-state-in-effect
    setSubject(fillTemplate(info.email_subject || 'Follow the progress of your order {order_number}', { ...values, link: info.link ?? '' }))
    // oxlint-disable-next-line react/set-state-in-effect
    setBody(fillTrackingMessage(info.email_message || '<p>{link}</p><p>Your order code: {code}</p>', values, info.link ?? ''))
    // oxlint-disable-next-line react/set-state-in-effect
    setVersion((n) => n + 1)
  }, [mine, values, info])

  async function send() {
    if (!splitEmails(to).length) return toast.error('Enter at least one email address in To.')
    if (!subject.trim() || isEmptyRichText(body)) return toast.error('The email needs a subject and a message.')
    if (info.code && !body.includes(info.code) && !(info.link && body.includes(info.link))) {
      const ok = await confirmAction('The message no longer contains the code or the link, so the customer cannot open the page from it. Send it anyway?', {
        confirmLabel: 'Send Anyway',
      })
      if (!ok) return
    }
    const extra = await prepareEmailAttachments(files, (m) => toast.error(m))
    if (extra === null) return
    setBusy(true)
    const r = await callFunction<{ message?: string }>('send-email', {
      extra_files: extra,
      action: 'tracking_send', order_id: info.order_id, to: splitEmails(to), cc: splitEmails(cc), bcc: splitEmails(bcc), subject: subject.trim(), body,
    })
    setBusy(false)
    if (!r.ok) return toast.error(r.message)
    toast.success(r.message || 'Tracking code emailed.')
    onSent()
    onClose()
  }

  return (
    <Modal
      title={`Email Tracking Code – Order ${info.order_number}`}
      onClose={onClose}
      busy={busy}
      wide
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={send} disabled={busy || mine === null || customerSendProblem(sender) !== null}>
            {busy ? 'Sending…' : 'Send Email'}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        {!info.customer_emails.length && <p className="rounded bg-amber-50 p-2 text-amber-900">No email address is saved for this customer. Type it in To.</p>}
        <Field label="To" htmlFor="te-to" hint="Separate several addresses with commas.">
          <input id="te-to" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="CC" htmlFor="te-cc">
            <input id="te-cc" className={inputClass} value={cc} onChange={(e) => setCc(e.target.value)} />
          </Field>
          <Field label="BCC" htmlFor="te-bcc">
            <input id="te-bcc" className={inputClass} value={bcc} onChange={(e) => setBcc(e.target.value)} />
          </Field>
        </div>
        <Field label="Subject" htmlFor="te-subject">
          <input id="te-subject" className={inputClass} maxLength={300} value={subject} onChange={(e) => setSubject(e.target.value)} />
        </Field>
        <Field label="Message" hint="A plain email, like one from your own mailbox, with your signature added below. Change anything before sending.">
          {mine === null ? <p className="text-slate-500">Loading…</p> : <RichTextEditor key={version} label="Message" minHeight="12rem" value={body} onChange={setBody} />}
        </Field>
        <AttachFiles value={files} onChange={setFiles} orderId={info.order_id} />
        <SenderLine />
        {sent.length > 0 && (
          <Can permission="order.tracking.code">
            <div className="rounded border border-slate-200 p-2">
              <p className="mb-1 font-medium">Sent Before</p>
              <ul className="space-y-0.5 text-xs text-slate-700">
                {sent.map((s) => (
                  <li key={s.id}>
                    <span className={s.status === 'sent' ? '' : 'text-red-700'}>{s.status === 'sent' ? 'Sent' : 'Not sent'}</span>{' '}
                    {new Date(s.sent_at).toLocaleDateString('en-CA', { timeZone: 'America/Halifax', dateStyle: 'medium' })} to {s.to_emails.join(', ')}
                    {s.sent_by_name ? ` (${s.sent_by_name})` : ''}
                  </li>
                ))}
              </ul>
            </div>
          </Can>
        )}
      </div>
    </Modal>
  )
}
