// @permission-scope settings.email_signature, admin.email_signatures
/* Used only inside <Can permission="settings.email_signature" level="edit"> (Settings) and on Admin → Email Signatures. */
import { useRef } from 'react'
import { toast } from 'sonner'
import RichTextEditor from '../RichTextEditor'
import { narrowInputClass, secondaryButtonClass } from '../form'
import { useCompany } from '../../lib/company'
import { shrinkLogo, type SignatureLook } from '../../lib/emailSignatures'
import { SIGNATURE_CHIPS, usePlaceholderTargets } from '../../lib/placeholders'
import PlaceholderChips from './PlaceholderChips'
import SearchSelect from '../SearchSelect'

/** The parts of a signature: text (rich text), logo (upload, company logo, remove), where the logo goes and its height. */
export default function SignatureFields({ value, onChange, idPrefix }: { value: SignatureLook; onChange: (v: SignatureLook) => void; idPrefix: string }) {
  const file = useRef<HTMLInputElement>(null)
  const company = useCompany()
  const targets = usePlaceholderTargets()
  const companyLogo = company?.logo && /^data:image\/(png|jpeg|gif);base64,/.test(company.logo) ? company.logo : null

  async function pick(f: File | undefined) {
    if (!f) return
    try {
      onChange({ ...value, logo: await shrinkLogo(f) })
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  return (
    <div className="space-y-3">
      <div>
        <span className="mb-1 block text-sm font-medium text-slate-700">Signature text</span>
        <RichTextEditor
          value={value.html}
          onChange={(html) => onChange({ ...value, html })}
          onReady={targets.editor('text')}
          label="Signature text"
          minHeight="6rem"
          placeholder="Your name, title, phone, company and website"
        />
        <div className="mt-2">
          <PlaceholderChips
            groups={SIGNATURE_CHIPS}
            targets={targets}
            fallback="text"
            note="Select a placeholder to add it where the cursor is. It is filled in with each person’s profile (Settings → My Profile) when an email is sent; {profile_photo} becomes their round photo."
          />
        </div>
      </div>
      <div>
        <span className="mb-1 block text-sm font-medium text-slate-700">Logo (optional)</span>
        <div className="flex flex-wrap items-center gap-2">
          {value.logo && <img src={value.logo} alt="Logo" className="keep-light h-10 w-auto rounded border border-slate-200 bg-white p-0.5" />}
          <input ref={file} type="file" accept="image/png,image/jpeg,image/gif" className="hidden" onChange={(e) => pick(e.target.files?.[0])} aria-label="Choose a logo picture" />
          <button type="button" className={secondaryButtonClass} onClick={() => file.current?.click()}>
            {value.logo ? 'Replace Logo' : 'Add a Logo'}
          </button>
          {companyLogo && value.logo !== companyLogo && (
            <button type="button" className={secondaryButtonClass} onClick={() => onChange({ ...value, logo: companyLogo })}>
              Use the Company Logo
            </button>
          )}
          {value.logo && (
            <button type="button" className={secondaryButtonClass} onClick={() => onChange({ ...value, logo: null })}>
              Remove Logo
            </button>
          )}
        </div>
        {value.logo && (
          <div className="mt-2 flex flex-wrap gap-3 text-sm">
            <label className="flex items-center gap-2">
              Place
              <SearchSelect id={`${idPrefix}-logo-pos`} className={`${narrowInputClass} w-36`} value={value.logo_position} onChange={(e) => onChange({ ...value, logo_position: e.target.value as 'above' | 'below' })}>
                <option value="below">Below the text</option>
                <option value="above">Above the text</option>
              </SearchSelect>
            </label>
            <label className="flex items-center gap-2">
              Height
              <SearchSelect id={`${idPrefix}-logo-h`} className={`${narrowInputClass} w-28`} value={value.logo_height} onChange={(e) => onChange({ ...value, logo_height: Number(e.target.value) })}>
                {[24, 32, 40, 48, 64, 80, 100].map((h) => (
                  <option key={h} value={h}>
                    {h} pixels
                  </option>
                ))}
              </SearchSelect>
            </label>
          </div>
        )}
      </div>
    </div>
  )
}
