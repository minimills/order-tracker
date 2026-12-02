import { cleanRichText } from '../../lib/richText'
import type { SignatureLook } from '../../lib/emailSignatures'

/**
 * An email signature as it appears under an email: the text (formatting and
 * links kept) and the logo above or below it. Paper-white like an email.
 */
/* @layout-helper */
export default function SignatureView({ sig, empty = 'No signature.' }: { sig: Partial<SignatureLook> | null | undefined; empty?: string }) {
  const html = sig?.html && sig.html.replace(/<[^>]*>/g, '').trim() ? cleanRichText(sig.html) : ''
  const logo = sig?.logo ? <img src={sig.logo} alt="Signature logo" style={{ height: `${(sig.logo_height ?? 48) / 16}rem` }} className="my-1 block w-auto max-w-full" /> : null
  if (!html && !logo) return <p className="text-slate-500">{empty}</p>
  return (
    <div className="keep-light rounded-md border border-slate-200 bg-white p-3 font-[Arial,Helvetica,sans-serif] text-sm text-[#222222] [&_p]:m-0">
      {sig?.logo_position === 'above' && logo}
      {html && <div className="rich-text rich-text-readonly" dangerouslySetInnerHTML={{ __html: html }} />}
      {sig?.logo_position !== 'above' && logo}
    </div>
  )
}
