/**
 * Email signatures (migration 0064): each person's own signature, the
 * templates from Admin → Email Signatures, and the logo helper. The send-email
 * Edge Function adds the signature in use (email_signature_for) after the
 * message of every email to people outside the company.
 */
import { useEffect, useState } from 'react'
import { loadSender, type SenderInfo } from './sender'

export type SignatureLook = {
  html: string | null
  logo: string | null
  logo_position: 'above' | 'below'
  logo_height: number
}

export type CurrentSignature = SignatureLook & {
  /** mandatory = set by the office; given = an optional template given to the person; chosen = an optional template they picked; own; none. */
  source: 'mandatory' | 'given' | 'chosen' | 'own' | 'none'
  template_id: string | null
  template_name: string | null
  mandatory: boolean
  ends_at: string | null
}

export type SignatureTemplate = SignatureLook & {
  id: string
  name: string
  description: string | null
  body: string | null
  mandatory: boolean
  ends_at: string | null
  active: boolean
  archived: boolean
  people: number
  targets: { type: 'everyone' | 'user' | 'group' | 'department'; target: string | null; applied_at: string }[]
  updated_at: string
  updated_by_name: string | null
}

export type SendingCheck = { allowed: boolean; via: 'own' | 'office'; address: string; reason?: string }

export type MySignature = {
  own: { body: string | null; logo: string | null; logo_position: 'above' | 'below'; logo_height: number; job_title: string | null; phone: string | null; use_template: string | null }
  current: CurrentSignature
  templates: (SignatureLook & { id: string; name: string; description: string | null; ends_at: string | null })[]
  sending: SendingCheck
}

/** Words that are filled in with each person's details when the signature is used. */
export const SIGNATURE_PLACEHOLDERS: [string, string][] = [
  ['{name}', 'their name'],
  ['{job_title}', 'their job title (Settings → Email Signature)'],
  ['{phone}', 'their phone (Settings → Email Signature)'],
  ['{email}', 'their email'],
  ['{company_name}', 'company name'],
  ['{company_phone}', 'company phone'],
  ['{company_email}', 'company email'],
  ['{company_website}', 'company website'],
  ['{company_address}', 'company address'],
]

export const SOURCE_TEXT: Record<CurrentSignature['source'], string> = {
  mandatory: 'Set by the office (cannot be changed)',
  given: 'Given by the office (you may keep it or choose another)',
  chosen: 'A template you chose',
  own: 'Your own signature',
  none: 'No signature',
}

const MAX_LOGO_CHARS = 140_000

/**
 * A picture file → a small PNG data URL for a signature logo (at most 400 ×
 * 160 pixels and about 100 KB). Rejects files that stay too large.
 */
export function shrinkLogo(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) return reject(new Error('Choose a PNG, JPEG or GIF picture.'))
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      for (const maxW of [400, 300, 200]) {
        const scale = Math.min(1, maxW / img.width, (maxW * 0.4) / img.height)
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(img.width * scale))
        canvas.height = Math.max(1, Math.round(img.height * scale))
        canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
        const png = canvas.toDataURL('image/png')
        if (png.length <= MAX_LOGO_CHARS) return resolve(png)
        const jpg = canvas.toDataURL('image/jpeg', 0.85)
        if (jpg.length <= MAX_LOGO_CHARS) return resolve(jpg)
      }
      reject(new Error('The picture is too large even when made smaller. Use a simpler logo.'))
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('The picture could not be read.'))
    }
    img.src = url
  })
}

/** "Until Dec 31, 2026, 5:00 p.m." in Halifax time. */
export function untilText(iso: string | null) {
  if (!iso) return ''
  return `until ${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Halifax', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))}`
}

/** Halifax "YYYY-MM-DDTHH:mm" (for a datetime-local box) ↔ ISO time. */
export function toLocalInput(iso: string | null) {
  if (!iso) return ''
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Halifax', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(iso))
      .map((x) => [x.type, x.value]),
  )
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}

/** "YYYY-MM-DDTHH:mm" in Halifax time → ISO. */
export function fromLocalInput(v: string): string | null {
  if (!v) return null
  const guess = new Date(`${v}:00Z`)
  // Halifax is UTC−4 or UTC−3: find the offset at that moment.
  for (const h of [3, 4]) {
    const iso = new Date(guess.getTime() + h * 3600_000).toISOString()
    if (toLocalInput(iso) === v) return iso
  }
  return new Date(guess.getTime() + 4 * 3600_000).toISOString()
}

/** The signed-in person's sending address, whether they may email customers, and their signature (once per visit). */
export function useSender() {
  const [info, setInfo] = useState<SenderInfo | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    loadSender().then((i) => live && setInfo(i))
    return () => {
      live = false
    }
  }, [])
  return info
}
