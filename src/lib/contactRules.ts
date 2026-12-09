/**
 * Pure rules for contacts (no browser or database calls): Odoo column
 * matching, turning a spreadsheet row into a contact, finding duplicates,
 * the export layout. Tested by scripts/test-contacts.mjs (part of `npm test`).
 */

export type Address = { street?: string; street2?: string; city?: string; state?: string; zip?: string; country?: string }
export type AddressKind = 'billing' | 'shipping' | 'site'
export const ADDRESS_KINDS: { key: AddressKind; label: string }[] = [
  { key: 'billing', label: 'Billing address' },
  { key: 'shipping', label: 'Shipping address' },
  { key: 'site', label: 'Site address' },
]
export type Phone = { label: string; number: string }

/** "Ann Marie Lee" → first "Ann Marie", last "Lee" (one word = a first name only). */
export function splitName(name: string): { first: string; last: string } {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean)
  if (words.length <= 1) return { first: words[0] ?? '', last: '' }
  return { first: words.slice(0, -1).join(' '), last: words[words.length - 1] }
}

/** What a contact holds (the payload of save_contact / import_contacts). */
export type ContactDraft = {
  name: string
  is_company: boolean
  company_name?: string
  job_title?: string
  emails: string[]
  phones: Phone[]
  addresses: Partial<Record<AddressKind, Address>>
  website?: string
  country?: string
  state_province?: string
  tax_region?: string
  language?: string
  tags: string[]
  notes?: string
  external_ref?: string
}

/** The fields a spreadsheet column can be matched to (the column-matching screen). */
export const IMPORT_FIELDS = [
  { key: 'ignore', label: 'Do not import' },
  { key: 'external_ref', label: 'ID in the other system' },
  { key: 'name', label: 'Name' },
  { key: 'is_company', label: 'Is a company (yes / no, or Company / Individual)' },
  { key: 'company_name', label: 'Company (the person works for)' },
  { key: 'job_title', label: 'Job title' },
  { key: 'email', label: 'Email (several allowed, separated by commas)' },
  { key: 'phone', label: 'Phone' },
  { key: 'mobile', label: 'Mobile' },
  { key: 'street', label: 'Street' },
  { key: 'street2', label: 'Street 2' },
  { key: 'city', label: 'City' },
  { key: 'state', label: 'State / province' },
  { key: 'zip', label: 'Postal code' },
  { key: 'country', label: 'Country' },
  { key: 'address_type', label: 'Address type (Invoice / Delivery / Other address)' },
  { key: 'tags', label: 'Tags (separated by commas)' },
  { key: 'language', label: 'Language' },
  { key: 'website', label: 'Website' },
  { key: 'tax_region', label: 'Tax region (fiscal position)' },
  { key: 'notes', label: 'Notes' },
] as const
export type ImportField = (typeof IMPORT_FIELDS)[number]['key']

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

/** Column headings of an Odoo contacts export (and common other spellings) → field. */
const GUESSES: [RegExp, ImportField][] = [
  [/^(id|external id|xml id)$/, 'external_ref'],
  [/^(name|display name|contact name|full name|contact)$/, 'name'],
  [/^(is a company|company type|is company|type of contact)$/, 'is_company'],
  [/^(related company|company|company name|parent|parent id|organisation|organization|parent name)$/, 'company_name'],
  [/^(job position|job title|function|title|position)$/, 'job_title'],
  [/^(email|e mail|email address|emails)$/, 'email'],
  [/^(phone|telephone|tel|phone number|work phone)$/, 'phone'],
  [/^(mobile|cell|cell phone|mobile phone)$/, 'mobile'],
  [/^(street|address|street address|address line 1)$/, 'street'],
  [/^(street2|street 2|address line 2)$/, 'street2'],
  [/^(city|town)$/, 'city'],
  [/^(state|province|state province|region|fed state)$/, 'state'],
  [/^(zip|postal code|postcode|zip code)$/, 'zip'],
  [/^(country|country name)$/, 'country'],
  [/^(address type|type)$/, 'address_type'],
  [/^(tags|categories|category|tag)$/, 'tags'],
  [/^(language|lang)$/, 'language'],
  [/^(website|web site|url|website link)$/, 'website'],
  [/^(fiscal position|tax region|tax)$/, 'tax_region'],
  [/^(notes|internal notes|comment|note)$/, 'notes'],
]

/** The best guess for each heading; a field is only guessed once (the first column wins). */
export function guessColumns(headers: string[]): ImportField[] {
  const used = new Set<ImportField>()
  return headers.map((h) => {
    const n = norm(h)
    const hit = GUESSES.find(([re]) => re.test(n))
    if (!hit || used.has(hit[1])) return 'ignore'
    used.add(hit[1])
    return hit[1]
  })
}

const yes = (v: string) => /^(true|yes|y|1|company|x|oui|vrai)$/i.test(v.trim())
/** "English (US)" → "English", "Prince Edward Island (CA)" → "Prince Edward Island". */
export const stripCode = (v: string) => v.replace(/\s*\([^)]*\)\s*$/, '').trim()
export const splitList = (v: string) =>
  v
    .split(/[,;\n]+/)
    .map((x) => x.trim())
    .filter(Boolean)

/** Which address an Odoo "Address Type" means; "contact" = the row is a person. */
export function addressTypeOf(v: string | undefined): AddressKind | 'contact' {
  const t = (v ?? '').toLowerCase()
  if (t.includes('invoice') || t.includes('billing')) return 'billing'
  if (t.includes('delivery') || t.includes('shipping')) return 'shipping'
  if (t.includes('other') || t.includes('site') || t.includes('private')) return 'site'
  return 'contact'
}

export type ParsedRow = { row: number; draft: ContactDraft; addressOnly: AddressKind | null }

/** One spreadsheet row → a contact draft (using the matched columns). */
export function rowToDraft(cells: string[], columns: ImportField[], row: number): ParsedRow {
  const get = (f: ImportField) => {
    const vals = columns.map((c, i) => (c === f ? String(cells[i] ?? '').trim() : '')).filter(Boolean)
    return vals.join(f === 'email' || f === 'tags' ? ',' : ' ').trim()
  }
  const typeVal = get('is_company')
  const isCompany = typeVal ? yes(typeVal) : false
  const kind = addressTypeOf(get('address_type'))
  const address: Address = {}
  if (get('street')) address.street = get('street')
  if (get('street2')) address.street2 = get('street2')
  if (get('city')) address.city = get('city')
  if (get('state')) address.state = stripCode(get('state'))
  if (get('zip')) address.zip = get('zip')
  if (get('country')) address.country = get('country')
  const phones: Phone[] = []
  if (get('phone')) phones.push({ label: 'Phone', number: get('phone') })
  if (get('mobile')) phones.push({ label: 'Mobile', number: get('mobile') })
  const draft: ContactDraft = {
    name: get('name'),
    is_company: isCompany,
    company_name: isCompany ? undefined : get('company_name') || undefined,
    job_title: get('job_title') || undefined,
    emails: [...new Set(splitList(get('email')).map((e) => e.toLowerCase()))],
    phones,
    addresses: Object.keys(address).length ? { [kind === 'contact' ? 'billing' : kind]: address } : {},
    website: get('website') || undefined,
    country: get('country') || undefined,
    state_province: get('state') ? stripCode(get('state')) : undefined,
    tax_region: get('tax_region') || undefined,
    language: get('language') ? stripCode(get('language')) : undefined,
    tags: [...new Set(splitList(get('tags')))],
    notes: get('notes') || undefined,
    external_ref: get('external_ref') || undefined,
  }
  // An Odoo invoice / delivery address under a company is that company's address, not a person.
  const addressOnly = kind !== 'contact' && !isCompany && draft.company_name ? kind : null
  return { row, draft, addressOnly }
}

/**
 * Folds address rows (Odoo "Invoice Address" / "Delivery Address" under a
 * company) into their company's row when the company is in the same file.
 * Address rows whose company is not in the file stay as people.
 */
export function foldAddresses(rows: ParsedRow[]): ParsedRow[] {
  const companies = new Map(rows.filter((r) => r.draft.is_company).map((r) => [r.draft.name.toLowerCase(), r]))
  const out: ParsedRow[] = []
  for (const r of rows) {
    const parent = r.addressOnly && r.draft.company_name ? companies.get(r.draft.company_name.toLowerCase()) : undefined
    if (parent && r.addressOnly) {
      const addr = r.draft.addresses[r.addressOnly === 'billing' ? 'billing' : r.addressOnly] ?? Object.values(r.draft.addresses)[0]
      if (addr && !parent.draft.addresses[r.addressOnly]) parent.draft.addresses[r.addressOnly] = addr
      continue
    }
    out.push(r)
  }
  return out
}

/** The smallest facts needed to compare with saved contacts. */
export type Existing = { id: string; name: string; company: string | null; emails: string[]; is_company: boolean; archived: boolean }

export type Match = { id: string; reason: string } | null

const key = (s: string | null | undefined) => (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ')

/** A saved contact this draft is probably the same as: a shared email, or the same name and company. */
export function findMatch(d: ContactDraft, existing: Existing[], typeFromFile = false): Match {
  const live = existing.filter((e) => !e.archived)
  // With the type taken from the file, a saved person may become a company (Odoo imports came in as people).
  const changes = (e: Existing) => (typeFromFile && e.is_company !== d.is_company ? `; it becomes a ${d.is_company ? 'company' : 'person'}` : '')
  for (const email of d.emails) {
    const hit = live.find((e) => e.emails.includes(email))
    if (hit) return { id: hit.id, reason: `Same email as “${hit.name}” (${email})${changes(hit)}` }
  }
  const sameType = (e: Existing) => e.is_company === d.is_company && (d.is_company || key(e.company) === key(d.company_name))
  const eitherType = (e: Existing) => sameType(e) || (e.is_company !== d.is_company && (d.is_company || e.is_company || key(e.company) === key(d.company_name)))
  const hit = live.find((e) => key(e.name) === key(d.name) && sameType(e)) ?? (typeFromFile ? live.find((e) => key(e.name) === key(d.name) && eitherType(e)) : undefined)
  return hit ? { id: hit.id, reason: `Same name${d.company_name ? ' and company' : ''} as a saved contact${changes(hit)}` } : null
}

/** Rows further down the file that repeat an earlier row (same email, or same name and company). */
export function duplicatesInFile(drafts: ContactDraft[]): Map<number, number> {
  const seen = new Map<string, number>()
  const dup = new Map<number, number>()
  drafts.forEach((d, i) => {
    const keys = [...d.emails.map((e) => `e:${e}`), `n:${key(d.name)}|${key(d.company_name)}|${d.is_company}`]
    const first = keys.map((k) => seen.get(k)).find((x) => x !== undefined)
    if (first !== undefined) dup.set(i, first)
    else keys.forEach((k) => seen.set(k, i))
  })
  return dup
}

/** Problems that stop a row from being imported. */
export function draftProblems(d: ContactDraft): string[] {
  const p: string[] = []
  if (!d.name.trim()) p.push('No name')
  for (const e of d.emails) if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) p.push(`“${e}” is not a complete email address`)
  return p
}

/** Export layout: Odoo-style headings, so a file exported here can be imported again (here or in Odoo). */
export const EXPORT_HEADER = [
  'External ID',
  'Name',
  'Is a Company',
  'Related Company',
  'Job Position',
  'Email',
  'Phone',
  'Mobile',
  'Street',
  'Street2',
  'City',
  'State',
  'Zip',
  'Country',
  'Tags',
  'Language',
  'Website',
  'Fiscal Position',
  'Shipping Address',
  'Site Address',
]

export type ExportContact = {
  external_ref: string | null
  name: string
  is_company: boolean
  parent_name: string | null
  company: string | null
  job_title: string | null
  emails: string[]
  phones: Phone[]
  addresses: Partial<Record<AddressKind, Address>>
  country: string | null
  state_province: string | null
  tags: string[]
  language: string | null
  website: string | null
  tax_region: string | null
}

/** One line of an address ("1 Mill Rd, Belfast, PE C0A 1A0, Canada"). */
export function addressLine(a: Address | undefined | null): string {
  if (!a) return ''
  const place = [a.city, [a.state, a.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ')
  return [a.street, a.street2, place, a.country].filter((x) => x && String(x).trim()).join(', ')
}

export function exportRow(c: ExportContact): string[] {
  const b = c.addresses.billing ?? {}
  const mobile = c.phones.find((p) => /mobile|cell/i.test(p.label))
  const phone = c.phones.find((p) => p !== mobile)
  return [
    c.external_ref ?? '',
    c.name,
    c.is_company ? 'True' : 'False',
    c.is_company ? '' : (c.parent_name ?? c.company ?? ''),
    c.job_title ?? '',
    c.emails.join(', '),
    phone?.number ?? '',
    mobile?.number ?? '',
    b.street ?? '',
    b.street2 ?? '',
    b.city ?? '',
    b.state ?? c.state_province ?? '',
    b.zip ?? '',
    b.country ?? c.country ?? '',
    c.tags.join(', '),
    c.language ?? '',
    c.website ?? '',
    c.tax_region ?? '',
    addressLine(c.addresses.shipping),
    addressLine(c.addresses.site),
  ]
}

/** "Fibre Farm Ltd" → "FF", "Ann Weaver" → "AW" (the round badge on cards). */
export function initials(name: string): string {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(Boolean)
  return ((words[0]?.[0] ?? '?') + (words.length > 1 ? words[words.length - 1][0] : (words[0]?.[1] ?? ''))).toUpperCase()
}

/** Search text: name, company, job title, emails, phones, country, tags, city. */
export function matchesSearch(
  c: { name: string; company: string | null; parent_name?: string | null; job_title: string | null; emails: string[]; phones: Phone[]; country: string | null; tags: string[]; addresses?: Partial<Record<AddressKind, Address>> },
  q: string,
): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const hay = [
    c.name,
    c.company,
    c.parent_name,
    c.job_title,
    ...c.emails,
    ...c.phones.map((p) => p.number),
    ...c.phones.map((p) => p.number.replace(/\D/g, '')),
    c.country,
    ...c.tags,
    ...Object.values(c.addresses ?? {}).map((a) => a?.city ?? ''),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return words.every((w) => hay.includes(w))
}
