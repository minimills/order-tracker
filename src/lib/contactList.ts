/**
 * The Contacts list (migration 0075): filters, sorting, grouping and pages of
 * 50, all kept in the address so going back from a contact shows the same
 * page. Pure functions (no database), tested by scripts/test-attachments-contacts.mjs.
 */

export const PAGE_SIZE = 50

export type ContactRow = {
  id: string
  name: string
  is_company: boolean
  parent_id: string | null
  parent_name: string | null
  company: string | null
  job_title: string | null
  emails: string[]
  phones: { label?: string; number: string }[]
  country: string | null
  state_province: string | null
  tags: string[]
  archived: boolean
  created_at: string
  updated_at: string
  order_count: number
  machine_count?: number
  owner_email?: string | null
  owner_name?: string | null
  website?: string | null
  addresses?: Record<string, { city?: string } | undefined>
}

export type YesNo = '' | 'yes' | 'no'
export type SortKey = 'name' | 'created' | 'updated' | 'country' | 'orders'
export type GroupKey = '' | 'country' | 'company' | 'tag'

export type ListState = {
  q: string
  type: '' | 'company' | 'person'
  tags: string[]
  country: string
  state: string
  createdFrom: string
  createdTo: string
  updatedFrom: string
  updatedTo: string
  orders: YesNo
  machines: YesNo
  /** An email, or "none" = no owner. */
  owner: string
  archived: boolean
  /** "Probably companies": people whose name looks like a business. */
  likely: boolean
  sort: SortKey
  dir: 'asc' | 'desc'
  group: GroupKey
  page: number
}

export const EMPTY_STATE: ListState = {
  q: '',
  type: '',
  tags: [],
  country: '',
  state: '',
  createdFrom: '',
  createdTo: '',
  updatedFrom: '',
  updatedTo: '',
  orders: '',
  machines: '',
  owner: '',
  archived: false,
  likely: false,
  sort: 'name',
  dir: 'asc',
  group: '',
  page: 1,
}

export const SORTS: { value: SortKey; label: string }[] = [
  { value: 'name', label: 'Name' },
  { value: 'created', label: 'Created date' },
  { value: 'updated', label: 'Last updated' },
  { value: 'country', label: 'Country' },
  { value: 'orders', label: 'Number of orders' },
]
export const GROUPS: { value: GroupKey; label: string }[] = [
  { value: '', label: 'No grouping' },
  { value: 'country', label: 'Country' },
  { value: 'company', label: 'Company' },
  { value: 'tag', label: 'Tag' },
]

const DATE = /^\d{4}-\d{2}-\d{2}$/
const yesNo = (v: string | null): YesNo => (v === 'yes' || v === 'no' ? v : '')

/** Reads the list's state from the address (`?q=&type=&tag=a|b&page=2…`). */
export function readListState(p: URLSearchParams): ListState {
  const date = (k: string) => {
    const v = p.get(k) ?? ''
    return DATE.test(v) ? v : ''
  }
  const sort = p.get('sort') as SortKey | null
  const group = p.get('group') as GroupKey | null
  const page = Number(p.get('page'))
  return {
    q: p.get('q') ?? '',
    type: p.get('type') === 'company' || p.get('type') === 'person' ? (p.get('type') as 'company' | 'person') : '',
    tags: (p.get('tag') ?? '').split('|').filter(Boolean),
    country: p.get('country') ?? '',
    state: p.get('state') ?? '',
    createdFrom: date('cfrom'),
    createdTo: date('cto'),
    updatedFrom: date('ufrom'),
    updatedTo: date('uto'),
    orders: yesNo(p.get('orders')),
    machines: yesNo(p.get('machines')),
    owner: p.get('owner') ?? '',
    archived: p.get('archived') === '1',
    likely: p.get('likely') === '1',
    sort: SORTS.some((s) => s.value === sort) ? (sort as SortKey) : 'name',
    dir: p.get('dir') === 'desc' ? 'desc' : 'asc',
    group: GROUPS.some((g) => g.value === group) ? (group as GroupKey) : '',
    page: Number.isInteger(page) && page > 1 ? page : 1,
  }
}

/** The address for a state (only what differs from the defaults; other keys such as `view` are kept). */
export function writeListState(s: ListState, base?: URLSearchParams): URLSearchParams {
  const p = new URLSearchParams(base)
  const set = (k: string, v: string) => (v ? p.set(k, v) : p.delete(k))
  set('q', s.q)
  set('type', s.type)
  set('tag', s.tags.join('|'))
  set('country', s.country)
  set('state', s.state)
  set('cfrom', s.createdFrom)
  set('cto', s.createdTo)
  set('ufrom', s.updatedFrom)
  set('uto', s.updatedTo)
  set('orders', s.orders)
  set('machines', s.machines)
  set('owner', s.owner)
  set('archived', s.archived ? '1' : '')
  set('likely', s.likely ? '1' : '')
  set('sort', s.sort === 'name' ? '' : s.sort)
  set('dir', s.dir === 'asc' ? '' : s.dir)
  set('group', s.group)
  set('page', s.page > 1 ? String(s.page) : '')
  return p
}

/** The filter part only (what a saved favourite keeps). */
export const FILTER_KEYS = ['q', 'type', 'tag', 'country', 'state', 'cfrom', 'cto', 'ufrom', 'uto', 'orders', 'machines', 'owner', 'archived', 'likely', 'sort', 'dir', 'group']
export function filterParams(p: URLSearchParams): string {
  const out = new URLSearchParams()
  for (const k of FILTER_KEYS) {
    const v = p.get(k)
    if (v) out.set(k, v)
  }
  return out.toString()
}

/** Number of filters in use (for the "Filters (3)" button). */
export function activeFilterCount(s: ListState): number {
  return [
    s.type,
    s.tags.length ? 'x' : '',
    s.country,
    s.state,
    s.createdFrom || s.createdTo ? 'x' : '',
    s.updatedFrom || s.updatedTo ? 'x' : '',
    s.orders,
    s.machines,
    s.owner,
    s.archived ? 'x' : '',
    s.likely ? 'x' : '',
  ].filter(Boolean).length
}

// ---------------------------------------------------------------------------
// "Probably companies"
// ---------------------------------------------------------------------------
/** Words that make a name look like a business (whole words; accents and case ignored). */
export const BUSINESS_WORDS = [
  'inc',
  'incorporated',
  'ltd',
  'limited',
  'llc',
  'llp',
  'corp',
  'corporation',
  'co',
  'company',
  'farm',
  'farms',
  'mill',
  'mills',
  'fibre',
  'fibres',
  'fiber',
  'fibers',
  'studio',
  'studios',
  'ranch',
  'wool',
  'woollen',
  'woolen',
  'yarns',
  'enterprises',
  'industries',
  'cooperative',
  'coop',
]
const BUSINESS = new Set(BUSINESS_WORDS)

export function normaliseName(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9&]+/g, ' ')
    .trim()
}

/** The words of a name that make it look like a business ("Inc", "Farm"…), else []. */
export function businessWordsIn(name: string): string[] {
  return normaliseName(name)
    .split(' ')
    .filter((w) => BUSINESS.has(w))
}

/**
 * Company names used by contacts: each other contact's company line, the name
 * of each company contact, mapped to the ids that use it (so a person whose
 * own company line is their own name does not count by itself).
 */
export function companyNameIndex(list: ContactRow[]): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>()
  const add = (name: string | null | undefined, id: string) => {
    const k = normaliseName(name)
    if (!k) return
    if (!m.has(k)) m.set(k, new Set())
    m.get(k)!.add(id)
  }
  for (const c of list) {
    if (c.archived) continue
    if (c.is_company) add(c.name, c.id)
    else {
      add(c.company, c.id)
      add(c.parent_name, c.id)
    }
  }
  return m
}

/** Why a person probably is a company (null = it does not look like one). */
export function likelyCompanyReason(c: ContactRow, index: Map<string, Set<string>>): string | null {
  if (c.is_company) return null
  const words = businessWordsIn(c.name)
  if (words.length) return `The name contains “${words[0]}”.`
  const users = index.get(normaliseName(c.name))
  if (users && [...users].some((id) => id !== c.id)) return 'Other contacts use this name as their company.'
  return null
}

// ---------------------------------------------------------------------------
// Filtering, sorting, grouping, pages
// ---------------------------------------------------------------------------
const day = (iso: string) => (iso ?? '').slice(0, 10)

export function matchesText(c: ContactRow, q: string): boolean {
  const words = normaliseName(q).split(' ').filter(Boolean)
  if (words.length === 0) return true
  const hay = normaliseName(
    [
      c.name,
      c.company,
      c.parent_name,
      c.job_title,
      c.country,
      c.state_province,
      c.website,
      c.owner_name,
      ...c.emails,
      ...c.phones.map((p) => `${p.number} ${p.number.replace(/\D/g, '')}`),
      ...c.tags,
      ...Object.values(c.addresses ?? {}).map((a) => a?.city ?? ''),
    ]
      .filter(Boolean)
      .join(' '),
  )
  return words.every((w) => hay.includes(w))
}

export function filterContacts(list: ContactRow[], s: ListState, index?: Map<string, Set<string>>): ContactRow[] {
  const idx = s.likely ? (index ?? companyNameIndex(list)) : null
  return list.filter((c) => {
    if (c.archived !== s.archived) return false
    if (s.type && (s.type === 'company') !== c.is_company) return false
    if (s.tags.length && !s.tags.every((t) => c.tags.includes(t))) return false
    if (s.country && (c.country ?? '') !== s.country) return false
    if (s.state && (c.state_province ?? '') !== s.state) return false
    if (s.createdFrom && day(c.created_at) < s.createdFrom) return false
    if (s.createdTo && day(c.created_at) > s.createdTo) return false
    if (s.updatedFrom && day(c.updated_at) < s.updatedFrom) return false
    if (s.updatedTo && day(c.updated_at) > s.updatedTo) return false
    if (s.orders && (c.order_count > 0) !== (s.orders === 'yes')) return false
    if (s.machines && ((c.machine_count ?? 0) > 0) !== (s.machines === 'yes')) return false
    if (s.owner === 'none' ? Boolean(c.owner_email) : s.owner && c.owner_email !== s.owner) return false
    if (idx && !likelyCompanyReason(c, idx)) return false
    return matchesText(c, s.q)
  })
}

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true })

export function sortContacts(list: ContactRow[], sort: SortKey, dir: 'asc' | 'desc'): ContactRow[] {
  const sign = dir === 'desc' ? -1 : 1
  const byName = (a: ContactRow, b: ContactRow) => collator.compare(a.name, b.name) || a.id.localeCompare(b.id)
  const key = (c: ContactRow): string | number => {
    switch (sort) {
      case 'created':
        return c.created_at
      case 'updated':
        return c.updated_at
      case 'country':
        return c.country ?? ''
      case 'orders':
        return c.order_count
      default:
        return ''
    }
  }
  return [...list].sort((a, b) => {
    if (sort === 'name') return sign * byName(a, b)
    const ka = key(a)
    const kb = key(b)
    // Empty countries go last whichever way.
    if (sort === 'country' && (ka === '') !== (kb === '')) return ka === '' ? 1 : -1
    const c = typeof ka === 'number' && typeof kb === 'number' ? ka - kb : collator.compare(String(ka), String(kb))
    return sign * c || byName(a, b)
  })
}

export type Group = { key: string; label: string; rows: ContactRow[] }

/** Groups in name order ("No …" last). With tags a contact can be in several groups. */
export function groupContacts(list: ContactRow[], group: GroupKey): Group[] {
  if (!group) return [{ key: '', label: '', rows: list }]
  const m = new Map<string, ContactRow[]>()
  const put = (k: string, c: ContactRow) => {
    if (!m.has(k)) m.set(k, [])
    m.get(k)!.push(c)
  }
  for (const c of list) {
    if (group === 'country') put(c.country ?? '', c)
    else if (group === 'company') put(c.is_company ? c.name : (c.parent_name ?? c.company ?? ''), c)
    else if (c.tags.length === 0) put('', c)
    else for (const t of c.tags) put(t, c)
  }
  const none = group === 'country' ? 'No country' : group === 'company' ? 'No company' : 'No tag'
  return [...m.entries()]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : collator.compare(a, b)))
    .map(([k, rows]) => ({ key: k, label: k || none, rows }))
}

export type PageInfo = { page: number; pages: number; from: number; to: number; total: number }

/** Which rows a page shows (a page past the end shows the last one). */
export function pageInfo(total: number, page: number, size = PAGE_SIZE): PageInfo {
  const pages = Math.max(1, Math.ceil(total / size))
  const p = Math.min(Math.max(1, Math.floor(page) || 1), pages)
  const from = total === 0 ? 0 : (p - 1) * size + 1
  const to = Math.min(total, p * size)
  return { page: p, pages, from, to, total }
}

/** "1–50 of 812" (en dash, like Odoo). */
export function pageText(i: PageInfo): string {
  if (i.total === 0) return '0 of 0'
  return `${i.from}–${i.to} of ${i.total}`
}

export function pageRows<T>(rows: T[], i: PageInfo): T[] {
  return i.total === 0 ? [] : rows.slice(i.from - 1, i.to)
}
