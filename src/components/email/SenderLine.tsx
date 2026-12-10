import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { customerSendProblem, loadSender, senderOutdated, type SenderInfo } from '../../lib/sender'
import { usePermissions } from '../../lib/permissions'
import SignatureView from './SignatureView'

/**
 * Shown in every email preview, right under the message: the signature that
 * is added after it (the person's own, or the company template that applies),
 * the address the email goes out from (the person's own mailbox, or the office
 * mailbox with their name and Reply-To), and whether a copy goes to a Sent
 * folder. Customer emails show in red why they cannot be sent (no company
 * address, or the email function in Supabase is older than the app).
 */
/* @layout-helper */
export default function SenderLine({ showLink = true, customer = true }: { showLink?: boolean; /** An email to people outside the company: company address only (0064). */ customer?: boolean }) {
  const { can } = usePermissions()
  const [info, setInfo] = useState<SenderInfo | null | undefined>(undefined)
  useEffect(() => {
    loadSender().then(setInfo)
  }, [])
  if (info === undefined) return <p className="text-xs text-slate-500">Checking which address this email comes from…</p>
  if (info === null) return <p className="text-xs text-slate-500">The sending address could not be checked. The email is sent from the office mailbox.</p>
  const problem = customer ? customerSendProblem(info) : senderOutdated(info) ? customerSendProblem(info) : null
  const sig = info.signature
  return (
    <div className="space-y-2 text-xs text-slate-700" data-testid="sender-line">
      {problem && (
        <p className="rounded border border-red-300 bg-red-50 px-2 py-1 font-medium text-red-800" role="alert">
          {problem}
        </p>
      )}
      {!senderOutdated(info) && (
        <div data-testid="signature-preview">
          <p className="mb-1 text-slate-600">
            {sig && sig.source !== 'none' ? 'Your signature, added after the message' : 'No signature is added after the message.'}
            {sig?.template_name ? ` (${sig.template_name})` : ''}
            {showLink && can('settings.email_signature') && (
              <>
                {' '}
                <Link to="/settings?find=email-signature" className="underline">
                  {sig && sig.source !== 'none' ? 'Change it' : 'Set up your signature'}
                </Link>
              </>
            )}
          </p>
          {sig && sig.source !== 'none' && <SignatureView sig={sig} />}
        </div>
      )}
      <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2">
        <p>
          <span className="font-medium">From:</span> {info.name} &lt;<span className="break-all">{info.address}</span>&gt;
          {info.via === 'own' ? ' (your own mailbox)' : ' (the office mailbox)'}
        </p>
        {info.reply_to && (
          <p>
            <span className="font-medium">Replies go to:</span> <span className="break-all">{info.reply_to}</span>
          </p>
        )}
        <p className="text-slate-500">
          {info.saves_sent ? (info.via === 'own' ? 'A copy is saved in your Sent folder.' : 'A copy is saved in the office Sent folder.') : 'No copy is saved in a Sent folder.'}
          {showLink && can('settings.mailbox') && (
            <>
              {' '}
              <Link to="/settings?find=my-email" className="underline">
                {info.via === 'own' ? 'Change in Settings → Email' : 'Send from your own address: Settings → Email'}
              </Link>
            </>
          )}
        </p>
      </div>
    </div>
  )
}
