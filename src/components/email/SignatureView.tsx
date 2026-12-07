import { cleanRichText } from '../../lib/richText'
import { PHOTO_TOKEN, type SignatureLook } from '../../lib/emailSignatures'
import { useAuth } from '../../lib/auth'
import { usePerson } from '../../lib/people'

const PHOTO_SRC = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/

/**
 * An email signature as it appears under an email: the text (formatting and
 * links kept) and the logo above or below it. Paper-white like an email.
 */
/* @layout-helper */
export default function SignatureView({ sig, empty = 'No signature.' }: { sig: (Partial<SignatureLook> & { photo?: string | null }) | null | undefined; empty?: string }) {
  // {profile_photo} (filled as a marker by the database) shows the round photo, as in the email.
  const { session } = useAuth()
  const me = usePerson(session?.user.email)
  const photo = sig?.photo ?? me?.photo ?? null
  const img = photo && PHOTO_SRC.test(photo) ? `<img src="${photo}" alt="" style="width:4rem;height:4rem;border-radius:50%;display:inline-block;margin:0.25rem 0">` : ''
  const html = sig?.html && sig.html.replace(/<[^>]*>/g, '').trim() ? cleanRichText(sig.html).split(PHOTO_TOKEN).join(img) : ''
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
