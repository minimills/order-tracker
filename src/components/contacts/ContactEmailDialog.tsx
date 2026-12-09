// @permission-scope contacts.email
import { useState } from 'react'
import { toast } from 'sonner'
import { callFunction } from '../../lib/edgeFunction'
import { isEmptyRichText } from '../../lib/richText'
import { ACTION } from '../../lib/wording'
import SenderLine from '../email/SenderLine'
import { useSender } from '../../lib/emailSignatures'
import { customerSendProblem } from '../../lib/sender'
import { buttonClass, Field, inputClass, Modal, secondaryButtonClass } from '../form'
import RichTextEditor from '../RichTextEditor'
import AttachFiles from '../email/AttachFiles'
import { prepareEmailAttachments, type EmailAttachment } from '../../lib/emailAttachments'

/**
 * "Send Email" on a contact's page: a plain email (no template) from the
 * person's own mailbox (or the office mailbox with their name), saved on the
 * contact's timeline by the send-email Edge Function.
 */
export default function ContactEmailDialog({
  contactId,
  contactName,
  emails,
  onClose,
  onSent,
}: {
  contactId: string
  contactName: string
  /** Addresses offered in To (the contact's, and for a company its people's). */
  emails: string[]
  onClose: () => void
  onSent: () => void
}) {
  const [to, setTo] = useState(emails[0] ?? '')
  const [cc, setCc] = useState('')
  const [bcc, setBcc] = useState('')
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [files, setFiles] = useState<EmailAttachment[]>([])
  // Emails to customers only from a company address (0064).
  const sender = useSender()
  const others = emails.filter((e) => !to.toLowerCase().includes(e))

  async function send() {
    if (!to.trim()) return toast.error('Enter at least one email address in To.')
    if (!subject.trim() || isEmptyRichText(body)) return toast.error('The email needs a subject and a message.')
    const extra = await prepareEmailAttachments(files, (m) => toast.error(m))
    if (extra === null) return
    setBusy(true)
    const r = await callFunction('send-email', { action: 'contact_email_send', contact_id: contactId, to, cc, bcc, subject, body, extra_files: extra })
    setBusy(false)
    if (!r.ok) return toast.error(r.message)
    toast.success(r.message)
    onSent()
  }

  return (
    <Modal
      title={`Email ${contactName}`}
      onClose={onClose}
      busy={busy}
      wide
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={send} disabled={busy || customerSendProblem(sender) !== null}>
            {busy ? 'Sending…' : 'Send Email'}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="To" htmlFor="ce-to" hint="Separate several addresses with commas.">
          <input id="ce-to" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} autoComplete="off" />
        </Field>
        {others.length > 0 && (
          <div className="flex flex-wrap gap-1.5 text-xs">
            <span className="text-slate-500">Add:</span>
            {others.map((e) => (
              <button key={e} type="button" className="rounded-full border border-slate-300 px-2 py-0.5 hover:bg-slate-50" onClick={() => setTo(to.trim() ? `${to.trim()}, ${e}` : e)}>
                {e}
              </button>
            ))}
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="CC" htmlFor="ce-cc">
            <input id="ce-cc" className={inputClass} value={cc} onChange={(e) => setCc(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="BCC" htmlFor="ce-bcc" hint="Not shown to the other people.">
            <input id="ce-bcc" className={inputClass} value={bcc} onChange={(e) => setBcc(e.target.value)} autoComplete="off" />
          </Field>
        </div>
        <Field label="Subject" htmlFor="ce-subject">
          <input id="ce-subject" className={inputClass} value={subject} onChange={(e) => setSubject(e.target.value)} />
        </Field>
        <RichTextEditor label="Message" minHeight="12rem" value={body} onChange={setBody} />
        <AttachFiles value={files} onChange={setFiles} contactId={contactId} />
        <SenderLine />
        <p className="text-xs text-slate-500">A copy is saved on this contact’s timeline.</p>
      </div>
    </Modal>
  )
}
