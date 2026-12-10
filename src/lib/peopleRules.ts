// Pure rules for people and profiles (no database, no React): initials,
// avatar colours, the photo crop square and the placeholder chips. Tested by
// scripts/test-profile.mjs.

/** "Ann Marie Smith" → "AS"; one word → its first two letters; an email → its first letter. */
export function initialsOf(name: string | null | undefined): string {
  const words = String(name ?? '')
    .replace(/@.*$/, '')
    .split(/[\s._-]+/)
    .filter(Boolean)
  if (!words.length) return '?'
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return (words[0][0] + words[words.length - 1][0]).toUpperCase()
}

// Background colours for initials: dark enough for white text (WCAG AA), told apart by more than hue alone.
const AVATAR_COLOURS = ['#1d4ed8', '#047857', '#b45309', '#7e22ce', '#be123c', '#0f766e', '#4338ca', '#a16207', '#334155', '#9d174d']

/** The same colour for the same person every time. */
export function avatarColour(key: string): string {
  let h = 0
  for (const c of key.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return AVATAR_COLOURS[h % AVATAR_COLOURS.length]
}

// ---------------------------------------------------------------------------
// The photo crop
// ---------------------------------------------------------------------------
/** Where the circle sits on the picture: the centre (0–1 of width / height) and the zoom (1 = the circle touches the short side). */
export type Crop = { x: number; y: number; zoom: number }

/** The square around the circle, in pixels of the original picture. */
export function cropSquare(width: number, height: number, crop: Crop) {
  const side = Math.min(width, height) / Math.max(1, crop.zoom)
  const cx = Math.min(width - side / 2, Math.max(side / 2, crop.x * width))
  const cy = Math.min(height - side / 2, Math.max(side / 2, crop.y * height))
  return { sx: cx - side / 2, sy: cy - side / 2, side }
}

// ---------------------------------------------------------------------------
// Placeholder chips (0068)
// ---------------------------------------------------------------------------
export type Chip = { key: string; label: string }
export type ChipGroup = { title: string; items: Chip[] }

export const PERSON_PLACEHOLDERS: Chip[] = [
  { key: 'first_name', label: 'First name' },
  { key: 'last_name', label: 'Last name' },
  { key: 'full_name', label: 'Full name' },
  { key: 'job_title', label: 'Job title' },
  { key: 'department', label: 'Department' },
  { key: 'email', label: 'Email' },
  { key: 'work_phone', label: 'Work phone' },
  { key: 'mobile', label: 'Mobile' },
  { key: 'profile_photo', label: 'Profile photo' },
  { key: 'company_name', label: 'Company name' },
]

const COMPANY_PLACEHOLDERS: Chip[] = [
  { key: 'company_phone', label: 'Company phone' },
  { key: 'company_email', label: 'Company email' },
  { key: 'company_website', label: 'Company website' },
  { key: 'company_address', label: 'Company address' },
]

/** Signatures: the person using the signature, and the company (Admin → Company Details). */
export const SIGNATURE_CHIPS: ChipGroup[] = [
  { title: 'The person (from their profile)', items: PERSON_PLACEHOLDERS },
  { title: 'The company', items: COMPANY_PLACEHOLDERS },
]

/** Templates: the person sending the email. `skip` = keys the template already uses for something else. */
export function senderChips(skip: string[] = []): ChipGroup {
  return { title: 'You, the sender (from your profile)', items: PERSON_PLACEHOLDERS.filter((c) => !skip.includes(c.key)) }
}

/** "{a}, {b}" text (the older hints) → chips. */
export function chipsFrom(list: string, labels: Record<string, string> = {}): Chip[] {
  return [...list.matchAll(/\{(\w+)\}/g)].map((m) => ({ key: m[1], label: labels[m[1]] ?? m[1].replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) }))
}
