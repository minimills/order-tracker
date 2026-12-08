/**
 * Pure wording rules of THE contact picker (no imports, so scripts/test-contact-picker.mjs
 * can load them in Node). The search itself is in contactPicker.ts.
 */
export type ContactHit = {
  id: string
  name: string
  company: string | null
  is_company: boolean
  parent_id: string | null
  parent_name: string | null
  job_title: string | null
  /** First email, phone and city: only with the customer.contact permission. */
  email: string | null
  phone: string | null
  city: string | null
  state_province: string | null
  country: string | null
  archived: boolean
  /** Returned only because its id was asked for (the contact already chosen), not because it matched. */
  chosen: boolean
}

export type ContactKind = 'person' | 'company'

/** The contact's own name, with its company for a person ("Ann Lee (Yarrow Mill)"). */
export function contactLabel(c: Pick<ContactHit, 'name' | 'company' | 'is_company' | 'parent_name'>): string {
  const name = c.name?.trim() || c.company?.trim() || 'Unnamed contact'
  const company = c.is_company ? null : (c.parent_name || c.company || '').trim()
  return company && company.toLowerCase() !== name.toLowerCase() ? `${name} (${company})` : name
}

/** The grey line under a contact in the list: type, job title, city / province / country, email, phone. */
export function contactHint(c: ContactHit): string {
  const place = [c.city, c.state_province, c.country].filter((x) => x && x.trim()).join(', ')
  return [
    c.is_company ? 'Company' : 'Person',
    c.archived ? 'Archived' : null,
    !c.is_company && c.job_title ? c.job_title : null,
    place || null,
    c.email,
    c.phone,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Everything a contact can be found by in the list (also what the server searched). */
export function contactSearchText(c: ContactHit): string {
  return [c.name, c.company, c.parent_name, c.job_title, c.city, c.state_province, c.country, c.email, c.phone].filter(Boolean).join(' ')
}

/** Splits "Ann Lee" typed in the picker into a new contact's fields. */
export function draftFromTyped(text: string, kind?: ContactKind | null): { name: string; is_company: boolean; email: string; phone: string } {
  const t = text.trim()
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) return { name: '', is_company: kind === 'company', email: t.toLowerCase(), phone: '' }
  if (/^[0-9()+\-. ]{7,}$/.test(t)) return { name: '', is_company: kind === 'company', email: '', phone: t }
  return { name: t, is_company: kind === 'company', email: '', phone: '' }
}
