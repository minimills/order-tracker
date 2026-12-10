import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../components/Can'
import ContactEmailDialog from '../components/contacts/ContactEmailDialog'
import FollowersDialog from '../components/contacts/FollowersDialog'
import FilesPanel from '../components/files/FilesPanel'
import Icon, { type IconName } from '../components/Icon'
import PrintButton from '../components/print/PrintButton'
import RichText from '../components/RichText'
import RichTextEditor from '../components/RichTextEditor'
import SerialNumber from '../components/SerialNumber'
import { buttonClass, Field, inputClass, narrowInputClass, secondaryButtonClass } from '../components/form'
import { ContactAvatar } from './ContactsPage'
import { useBreadcrumbs } from '../lib/breadcrumbs'
import { confirmAction } from '../lib/confirm'
import { ADDRESS_KINDS, addressLine, type Address, type AddressKind, type Phone } from '../lib/contactRules'
import { loadContact, loadLinks, loadPeople, loadTimeline, saveContact, tagStyle, useContactTags, type Contact, type Links, type TimelineEvent } from '../lib/contacts'
import { countryFlag } from '../lib/country'
import { showDate } from '../lib/dates'
import { formatMoney, friendlyError } from '../lib/format'
import { usePermissions } from '../lib/permissions'
import { isEmptyRichText } from '../lib/richText'
import { useStageLabels } from '../lib/stages'
import { supabase } from '../lib/supabase'
import { useOptionList } from '../lib/useOptionList'
import { ACTION, confirmText } from '../lib/wording'
import AddPersonDialog from '../components/contacts/AddPersonDialog'
import SearchSelect from '../components/SearchSelect'
import ContactPicker from '../components/contacts/ContactPicker'
import ChangeTypeDialog from '../components/contacts/ChangeTypeDialog'
import { splitName } from '../lib/contactRules'
import { useEditGuard, useLiveReload } from '../lib/live'

type Draft = {
  name: string
  first_name: string
  last_name: string
  is_company: boolean
  parent_id: string
  job_title: string
  emails: string[]
  phones: Phone[]
  addresses: Partial<Record<AddressKind, Address>>
  website: string
  country: string
  state_province: string
  tax_region: string
  language: string
  tags: string[]
  notes: string
  shipping_same: boolean
  owner_email: string
}

const toDraft = (c: Contact | null, companyId = ''): Draft => {
  // People saved before first / last names existed: split the full name.
  const split = c && !c.is_company && !c.first_name && !c.last_name ? splitName(c.name) : null
  return {
  name: c?.name ?? '',
  first_name: split ? split.first : (c?.first_name ?? ''),
  last_name: split ? split.last : (c?.last_name ?? ''),
  is_company: c?.is_company ?? false,
  parent_id: c?.parent_id ?? companyId,
  job_title: c?.job_title ?? '',
  emails: c?.emails ?? [],
  phones: c?.phones ?? [],
  addresses: c?.addresses ?? {},
  website: c?.website ?? '',
  country: c?.country ?? '',
  state_province: c?.state_province ?? '',
  tax_region: c?.tax_region ?? '',
  language: c?.language ?? '',
  tags: c?.tags ?? [],
  notes: c?.notes ?? '',
  shipping_same: c?.shipping_same ?? false,
  owner_email: c?.owner_email ?? '',
  }
}

const card = 'rounded-lg border border-slate-200 bg-white p-4 text-sm'
const timeFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Halifax', hour: 'numeric', minute: '2-digit' })
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Halifax', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
const KIND_ICON: Record<TimelineEvent['kind'], IconName> = {
  created: 'plus',
  merged: 'split',
  note: 'note',
  email: 'mail',
  email_app: 'mail',
  order: 'receipt',
  shipped: 'truck',
  service_call: 'wrench',
  service_day: 'calendar',
  certificate: 'template',
  owner: 'hash',
  file: 'paperclip',
}
const webLink = (w: string) => (/^https?:\/\//i.test(w) ? w : `https://${w}`)

/* @rendered-inside-can */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(6rem,9rem)_1fr] gap-2 py-1">
      <dt className="text-slate-500">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  )
}

/** One contact (laid out like an Odoo contact form): details, links, people, timeline. */
export default function ContactPage() {
  const { id: routeId } = useParams()
  const isNew = !routeId
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const { can } = usePermissions()
  const labelOf = useStageLabels()
  const [contact, setContact] = useState<Contact | null>(null)
  const [loading, setLoading] = useState(!isNew)
  const [editing, setEditing] = useState(isNew)
  const [draft, setDraft] = useState<Draft>(() => toDraft(null, params.get('company') ?? ''))
  const editingRef = useRef(editing)
  useEffect(() => {
    editingRef.current = editing
  })
  const [saving, setSaving] = useState(false)
  const [people, setPeople] = useState<Contact[]>([])
  const [links, setLinks] = useState<Links | null>(null)
  const [openList, setOpenList] = useState<keyof Links | 'people' | null>(null)
  const [timeline, setTimeline] = useState<TimelineEvent[]>([])
  const [note, setNote] = useState('')
  const [noteOpen, setNoteOpen] = useState(false)
  const [dialog, setDialog] = useState<null | 'email' | 'followers'>(null)
  // "Add Person" on a company: a pop-up form (it used to link to /contacts/new, which kept the company page open).
  const [addingPerson, setAddingPerson] = useState(false)
  // Saving a change of Person / Company first goes through the Change Type window (it asks about linked people).
  const [typeChange, setTypeChange] = useState<boolean | null>(null)
  const [owners, setOwners] = useState<{ email: string; name: string }[]>([])
  const { tags, reload: reloadTags } = useContactTags()
  const tagColour = useMemo(() => new Map(tags.map((t) => [t.value, t.colour])), [tags])
  const { options: taxRegions, create: createTaxRegion } = useOptionList('tax_region', draft.tax_region)
  const { options: languages, create: createLanguage } = useOptionList('contact_language', draft.language)
  const canEdit = can('contacts.edit', 'edit')
  const canContact = can('customer.contact', 'edit')
  const canOwner = can('contacts.owner', 'edit')
  useEffect(() => {
    if (!supabase || !editing || !canOwner) return
    supabase.rpc('contact_owner_choices').then(({ data }) => setOwners((data as { email: string; name: string }[] | null) ?? []))
  }, [editing, canOwner])

  useBreadcrumbs(isNew ? [{ label: 'Contacts', to: '/contacts' }, { label: 'New Contact' }] : contact && [{ label: 'Contacts', to: '/contacts' }, { label: contact.name }])

  const load = useCallback(async () => {
    if (!routeId) return
    const c = await loadContact(routeId)
    setContact(c)
    setLoading(false)
    if (!c) return
    // Never replace what someone is typing: the form follows the record only while it is not being edited.
    if (!editingRef.current) setDraft(toDraft(c))
    const [p, l, t] = await Promise.all([c.is_company ? loadPeople(c.id) : Promise.resolve([]), loadLinks(c.id, (k) => can(k)), loadTimeline(c.id)])
    setPeople(p)
    setLinks(l)
    setTimeline(t.data)
    if (t.error) toast.error(t.error)
    // can() is stable for a visit
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [routeId])
  useLiveReload(['contact_family', 'contact_list', 'contact_machines', 'contact_timeline', 'freight_breakdowns', 'order_summary', 'service_call_info', 'service_certificates'], load)
  // Someone else saves this contact while it is being edited: a notice, and a choice before saving over it.
  const guard = useEditGuard({
    table: 'customers',
    id: isNew ? null : routeId,
    loaded: contact,
    dirty: editing,
    what: contact?.name,
    reload: async () => {
      if (!routeId) return
      const c = await loadContact(routeId)
      if (!c) return
      setContact(c)
      setDraft(toDraft(c))
    },
  })
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    void load()
  }, [load])
  const reloadTimeline = useCallback(async () => {
    if (!routeId) return
    const t = await loadTimeline(routeId)
    setTimeline(t.data)
  }, [routeId])

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }))
  const setAddress = (k: AddressKind, f: keyof Address, v: string) => setDraft((d) => ({ ...d, addresses: { ...d.addresses, [k]: { ...(d.addresses[k] ?? {}), [f]: v } } }))

  // The form as it was when Edit was pressed: saving sends only what this person changed,
  // so a field someone else changed meanwhile is not put back (CLAUDE.md → LIVE UPDATES).
  const startDraft = useRef<Draft | null>(null)
  useEffect(() => {
    if (editing && !startDraft.current) startDraft.current = draft
    if (!editing) startDraft.current = null
  }, [editing, draft])

  function payloadOf(d: Draft): Record<string, unknown> {
    const p: Record<string, unknown> = {}
    if (isNew || canEdit) {
      const full = d.is_company ? d.name : [d.first_name.trim(), d.last_name.trim()].filter(Boolean).join(' ') || d.name
      Object.assign(p, {
        name: full,
        first_name: d.is_company ? null : d.first_name.trim() || null,
        last_name: d.is_company ? null : d.last_name.trim() || null,
        is_company: d.is_company,
        parent_id: d.is_company ? null : d.parent_id || null,
        job_title: d.is_company ? null : d.job_title,
        website: d.website,
        country: d.country,
        state_province: d.state_province,
        tax_region: d.tax_region || null,
        language: d.language || null,
        tags: d.tags,
        notes: isEmptyRichText(d.notes) ? '' : d.notes,
      })
    }
    if (canContact) {
      // Empty address parts are left out.
      const addresses = Object.fromEntries(
        Object.entries(d.addresses)
          .map(([k, a]) => [k, Object.fromEntries(Object.entries(a ?? {}).filter(([, v]) => String(v ?? '').trim()))])
          .filter(([, a]) => Object.keys(a as object).length),
      )
      Object.assign(p, {
        shipping_same: d.shipping_same,
        emails: d.emails.map((e) => e.trim()).filter(Boolean),
        phones: d.phones.filter((x) => x.number.trim()),
        addresses,
      })
    }
    if (canOwner) p.owner_email = d.owner_email || null
    return p
  }

  async function save() {
    const named = draft.is_company ? draft.name.trim() : (draft.first_name + draft.last_name).trim() || draft.name.trim()
    if (!named) return toast.error('Enter a name.')
    if (!isNew && !(await guard.beforeSave())) return
    // Person ↔ Company on a saved contact: the Change Type window first, then the other changes.
    if (!isNew && contact && draft.is_company !== contact.is_company) return setTypeChange(draft.is_company)
    await saveRest()
  }

  async function saveRest() {
    setSaving(true)
    const all = payloadOf(draft)
    const before = !isNew && startDraft.current ? payloadOf(startDraft.current) : null
    const p: Record<string, unknown> = { id: routeId ?? null }
    for (const [k, v] of Object.entries(all)) if (!before || JSON.stringify(before[k]) !== JSON.stringify(v)) p[k] = v
    // The type itself was changed by change_contact_type (or not at all).
    if (!isNew) delete p.is_company
    const r = await saveContact(p)
    setSaving(false)
    if (r.error) return toast.error(r.error)
    toast.success(isNew ? 'Contact created.' : 'Changes saved.')
    editingRef.current = false
    setEditing(false)
    if (isNew) navigate(`/contacts/${r.id}`, { replace: true })
    else void load()
  }

  /** Person ↔ Company in the form: the fields change; nothing is lost until saving. */
  function switchType(company: boolean) {
    setDraft((d) => {
      if (d.is_company === company) return d
      if (company) {
        const full = [d.first_name.trim(), d.last_name.trim()].filter(Boolean).join(' ') || d.name
        return { ...d, is_company: true, name: full }
      }
      const split = splitName(d.name)
      return { ...d, is_company: false, first_name: d.first_name || split.first, last_name: d.last_name || split.last }
    })
  }

  /** "Create “…”" in the tag box: a new tag (Admin → Dropdown Lists → Contact tags). */
  async function createTag(name: string) {
    if (!supabase) return
    const { data, error } = await supabase.rpc('add_contact_tag', { p_name: name })
    if (error) {
      toast.error(friendlyError(error))
      return
    }
    reloadTags()
    return data as string
  }

  /** "Create “…”" in the company box: a new company contact with that name. */
  async function createCompany(name: string) {
    const r = await saveContact({ is_company: true, name, country: draft.country || null, state_province: draft.state_province || null })
    if (r.error || !r.id) {
      toast.error(r.error ?? 'The company could not be created.')
      return
    }
    toast.success(`Company ${name} created.`)
    return r.id
  }

  async function archive(on: boolean) {
    if (!supabase || !contact) return
    if (on && !(await confirmAction(confirmText.archive(contact.name), { confirmLabel: ACTION.archive, danger: true }))) return
    const { error } = await supabase.rpc('archive_contact', { p_id: contact.id, p_archived: on })
    if (error) return toast.error(friendlyError(error))
    toast.success(on ? 'Contact archived.' : 'Contact restored.')
    void load()
  }

  async function follow(on: boolean) {
    if (!supabase || !contact) return
    const { error } = await supabase.rpc('follow_contact', { p_contact: contact.id, p_follow: on })
    if (error) return toast.error(friendlyError(error))
    toast.success(on ? 'You now follow this contact.' : 'You no longer follow this contact.')
    void load()
  }

  async function logNote() {
    if (!supabase || !contact || isEmptyRichText(note)) return
    const { error } = await supabase.rpc('save_contact_note', { p_contact: contact.id, p_body: note })
    if (error) return toast.error(friendlyError(error))
    setNote('')
    setNoteOpen(false)
    void reloadTimeline()
  }

  async function archiveNote(id: string) {
    if (!supabase) return
    if (!(await confirmAction(confirmText.archive('this note'), { confirmLabel: ACTION.archive, danger: true }))) return
    const { error } = await supabase.rpc('archive_contact_note', { p_id: id })
    if (error) return toast.error(friendlyError(error))
    void reloadTimeline()
  }

  if (loading)
    return (
      <Can permission="contacts">
        <p className="p-8 text-center text-slate-500">Loading…</p>
      </Can>
    )
  if (!isNew && !contact)
    return (
      <Can permission="contacts">
        <p className="p-8 text-center text-slate-700">This contact was not found, or you do not have access to it.</p>
      </Can>
    )

  const c = contact
  const emailsForDialog = [...new Set([...(c?.emails ?? []), ...people.flatMap((p) => p.emails)])]
  const smart: { key: keyof Links | 'people'; label: string; icon: IconName; n: number; perm: string }[] = [
    { key: 'people', label: 'People', icon: 'users', n: people.length, perm: 'contacts' },
    { key: 'orders', label: 'Orders', icon: 'receipt', n: links?.orders.length ?? 0, perm: 'order.page' },
    { key: 'machines', label: 'Machines', icon: 'hash', n: links?.machines.length ?? 0, perm: 'machines' },
    { key: 'calls', label: 'Service Calls', icon: 'wrench', n: links?.calls.length ?? 0, perm: 'service.calls' },
    { key: 'certificates', label: 'Certificates', icon: 'template', n: links?.certificates.length ?? 0, perm: 'service.certificate' },
    { key: 'freight', label: 'Freight', icon: 'truck', n: links?.freight.length ?? 0, perm: 'freight.breakdowns' },
  ]
  const days = timeline.reduce<{ day: string; items: TimelineEvent[] }[]>((acc, e) => {
    const day = dayFmt.format(new Date(e.at))
    if (acc.at(-1)?.day === day) acc.at(-1)!.items.push(e)
    else acc.push({ day, items: [e] })
    return acc
  }, [])

  return (
    <Can permission="contacts">
      <div className="space-y-4">
        {/* ---------- Title and actions ---------- */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Link to="/contacts" className="text-sm text-slate-600 underline print:hidden">
            ← Contacts
          </Link>
          <h1 className="min-w-0 truncate text-2xl font-semibold">{isNew ? 'New Contact' : c!.name}</h1>
          {c?.archived && <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs">{c.merged_into ? 'Merged' : 'Archived'}</span>}
          {c && (
            <Can permission="contacts.print">
              <PrintButton title={c.name} subtitle={c.is_company ? 'Company' : [c.job_title, c.parent_name].filter(Boolean).join(', ')} />
            </Can>
          )}
          <div className="ml-auto flex flex-wrap gap-2 print:hidden">
            {editing ? (
              <Can anyOf={['contacts.edit', 'contacts.create', 'customer.contact']} level="edit">
                <button type="button" className={buttonClass} onClick={save} disabled={saving}>
                  {saving ? ACTION.saving : isNew ? 'Create Contact' : ACTION.save}
                </button>
                <button
                  type="button"
                  className={secondaryButtonClass}
                  onClick={() => {
                    if (isNew) navigate('/contacts')
                    else {
                      setDraft(toDraft(c))
                      setEditing(false)
                    }
                  }}
                >
                  {ACTION.cancel}
                </button>
              </Can>
            ) : (
              <>
                <Can anyOf={['contacts.edit', 'customer.contact']} level="edit">
                  {!c?.archived && (
                    <button type="button" className={buttonClass} onClick={() => setEditing(true)}>
                      {ACTION.edit}
                    </button>
                  )}
                </Can>
                <Can permission="contacts.follow" level="edit">
                  {c && (
                    <button type="button" className={secondaryButtonClass} aria-pressed={c.following} onClick={() => follow(!c.following)}>
                      {c.following ? 'Following' : 'Follow'}
                    </button>
                  )}
                </Can>
                <Can permission="contacts.merge" level="edit">
                  {c && c.merged_into && (
                    <Link to={`/contacts/${c.merged_into}`} className={secondaryButtonClass}>
                      Open the Contact Kept
                    </Link>
                  )}
                </Can>
                <Can permission="contacts.archive" level="edit">
                  {c && !c.merged_into && (
                    <button type="button" className={secondaryButtonClass} onClick={() => archive(!c.archived)}>
                      {c.archived ? ACTION.restore : ACTION.archive}
                    </button>
                  )}
                </Can>
              </>
            )}
          </div>
        </div>

        {/* ---------- Smart buttons ---------- */}
        {c && links && (
          <Can permission="contacts.links">
            <div className="flex flex-wrap gap-2 print:hidden">
              {smart
                .filter((s) => can(s.perm) && (s.key !== 'people' || c.is_company))
                .map((s) => (
                  <button
                    key={s.key}
                    type="button"
                    aria-pressed={openList === s.key}
                    onClick={() => setOpenList(openList === s.key ? null : s.key)}
                    className={`flex items-center gap-2 rounded-md border px-3 py-2 text-sm ${openList === s.key ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white hover:bg-slate-50'}`}
                  >
                    <Icon name={s.icon} className="h-4 w-4" />
                    <span className="text-left leading-tight">
                      <span className="block font-semibold tabular-nums">{s.n}</span>
                      <span className="block text-xs">{s.label}</span>
                    </span>
                  </button>
                ))}
            </div>
          </Can>
        )}

        <div className="flex flex-col gap-4 xl:flex-row xl:items-start">
          {/* ---------- The sheet ---------- */}
          <div className="flex min-w-0 flex-1 flex-col gap-4">
            <section className={card} data-print-section="Details">
              {editing && (
                <Can permission={isNew ? 'contacts.create' : 'contacts.type'} level="edit">
                  <div className="mb-3 inline-flex overflow-hidden rounded-md border border-slate-300" role="radiogroup" aria-label="Kind of contact">
                    {([false, true] as const).map((company) => (
                      <button
                        key={String(company)}
                        type="button"
                        role="radio"
                        aria-checked={draft.is_company === company}
                        className={`px-4 py-1.5 text-sm ${draft.is_company === company ? 'bg-slate-900 text-white' : 'bg-white hover:bg-slate-50'}`}
                        onClick={() => switchType(company)}
                      >
                        <Icon name={company ? 'building' : 'user'} className="mr-1.5 h-4 w-4" />
                        {company ? 'Company' : 'Person'}
                      </button>
                    ))}
                  </div>
                  {!isNew && contact && draft.is_company !== contact.is_company && (
                    <p className="mb-3 text-xs text-amber-800">
                      This contact becomes a {draft.is_company ? 'company' : 'person'} when you save. Its history, orders, machines and files stay with it.
                    </p>
                  )}
                </Can>
              )}
              <div className="flex items-start gap-4">
                <ContactAvatar c={{ name: draft.name || '?', is_company: draft.is_company }} size="lg" />
                <div className="min-w-0 flex-1 space-y-2">
                  {editing && (isNew || canEdit) ? (
                    <Can anyOf={['contacts.edit', 'contacts.create']} level="edit">
                      {draft.is_company ? (
                        <input
                          aria-label="Company name"
                          className={`${inputClass} text-lg font-semibold`}
                          placeholder="Company name"
                          value={draft.name}
                          onChange={(e) => set('name', e.target.value)}
                          autoFocus={isNew}
                        />
                      ) : (
                        <div className="grid gap-2 sm:grid-cols-2">
                          <input
                            aria-label="First name"
                            className={`${inputClass} text-lg font-semibold`}
                            placeholder="First name"
                            value={draft.first_name}
                            onChange={(e) => set('first_name', e.target.value)}
                            autoFocus={isNew}
                          />
                          <input aria-label="Last name" className={`${inputClass} text-lg font-semibold`} placeholder="Last name" value={draft.last_name} onChange={(e) => set('last_name', e.target.value)} />
                        </div>
                      )}
                      {!draft.is_company && (
                        <div className="grid gap-2 sm:grid-cols-2">
                          <ContactPicker
                            aria-label="Company"
                            kind="company"
                            value={draft.parent_id}
                            exclude={routeId ?? null}
                            extra={[{ value: '', label: 'No company' }]}
                            onChange={(v) => set('parent_id', v)}
                            create={can('contacts.create', 'edit') ? createCompany : false}
                            placeholder="Company: type to search"
                          />
                          <input aria-label="Job title" className={inputClass} placeholder="Job title" value={draft.job_title} onChange={(e) => set('job_title', e.target.value)} />
                        </div>
                      )}
                    </Can>
                  ) : (
                    <>
                      <p className="text-lg font-semibold">{c?.name}</p>
                      {c && !c.is_company && (c.job_title || c.parent_id || c.company) && (
                        <p className="text-slate-600">
                          {c.job_title}
                          {c.job_title && (c.parent_id || c.company) ? ' at ' : ''}
                          {c.parent_id ? <Link to={`/contacts/${c.parent_id}`} className="underline">{c.parent_name}</Link> : c.company}
                        </p>
                      )}
                      {c?.is_company && <p className="text-slate-600">Company</p>}
                    </>
                  )}
                  {/* Tags */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {draft.tags.map((t) => (
                      <span key={t} className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-xs" style={tagStyle(tagColour.get(t))}>
                        {t}
                        {editing && (isNew || canEdit) && (
                          <Can anyOf={['contacts.edit', 'contacts.create']} level="edit">
                            <button type="button" aria-label={`${ACTION.remove} tag ${t}`} onClick={() => set('tags', draft.tags.filter((x) => x !== t))}>
                              ×
                            </button>
                          </Can>
                        )}
                      </span>
                    ))}
                    {editing && (isNew || canEdit) && (
                      <Can anyOf={['contacts.edit', 'contacts.create']} level="edit">
                        <SearchSelect
                          aria-label="Add a tag"
                          className={`${narrowInputClass} py-0.5 text-xs`}
                          value=""
                          onChange={(e) => e.target.value && !draft.tags.includes(e.target.value) && set('tags', [...draft.tags, e.target.value])}
                          onCreate={can('contacts.tags.create', 'edit') ? createTag : undefined}
                        >
                          <option value="">Add a tag…</option>
                          {tags
                            .filter((t) => !t.archived && !draft.tags.includes(t.value))
                            .map((t) => (
                              <option key={t.value} value={t.value}>
                                {t.value}
                              </option>
                            ))}
                        </SearchSelect>
                      </Can>
                    )}
                  </div>
                </div>
              </div>

              <div className="mt-4 grid gap-x-8 gap-y-4 lg:grid-cols-2">
                {/* Left: addresses */}
                <Can permission="customer.contact" fallback={<p className="text-xs text-slate-500">Addresses, emails and phones are hidden (contact details are not allowed for you).</p>}>
                  <div className="space-y-3">
                    {ADDRESS_KINDS.map(({ key, label }) =>
                      key === 'shipping' && (editing && canContact ? draft.shipping_same : c?.shipping_same) ? (
                        <div key={key}>
                          {editing && canContact && (
                            <label className="flex items-center gap-2">
                              <input type="checkbox" checked onChange={() => set('shipping_same', false)} />
                              Shipping address same as billing
                            </label>
                          )}
                          {!editing && (
                            <>
                              <p className="text-xs font-medium text-slate-500">{label}</p>
                              <p>Same as billing</p>
                            </>
                          )}
                        </div>
                      ) : editing && canContact ? (
                        <fieldset key={key} className="rounded-md border border-slate-200 p-3">
                          <legend className="px-1 text-xs font-medium text-slate-600">{label}</legend>
                          {key === 'shipping' && (
                            <label className="mb-2 flex items-center gap-2">
                              <input type="checkbox" checked={false} onChange={() => set('shipping_same', true)} />
                              Shipping address same as billing
                            </label>
                          )}
                          <div className="grid gap-2 sm:grid-cols-2">
                            {(
                              [
                                ['street', 'Street', 'sm:col-span-2'],
                                ['street2', 'Street 2', 'sm:col-span-2'],
                                ['city', 'City', ''],
                                ['state', 'State / province', ''],
                                ['zip', 'Postal code', ''],
                                ['country', 'Country', ''],
                              ] as [keyof Address, string, string][]
                            ).map(([f, l, span]) => (
                              <input key={f} aria-label={`${label}: ${l}`} placeholder={l} className={`${inputClass} ${span}`} value={draft.addresses[key]?.[f] ?? ''} onChange={(e) => setAddress(key, f, e.target.value)} />
                            ))}
                          </div>
                        </fieldset>
                      ) : (
                        addressLine(c?.addresses[key]) && (
                          <div key={key}>
                            <p className="text-xs font-medium text-slate-500">{label}</p>
                            <p>{addressLine(c?.addresses[key])}</p>
                          </div>
                        )
                      ),
                    )}
                    {!editing && c && !ADDRESS_KINDS.some((a) => addressLine(c.addresses[a.key])) && <p className="text-slate-500">No address yet.</p>}
                  </div>
                </Can>

                {/* Right: phones, emails, other details */}
                <dl>
                  <Can permission="customer.contact">
                    {editing && canContact ? (
                      <div className="space-y-3 pb-3">
                        <Field label="Emails">
                          <div className="space-y-1.5">
                            {draft.emails.map((e, i) => (
                              <div key={i} className="flex gap-2">
                                <input aria-label={`Email ${i + 1}`} type="email" className={inputClass} value={e} onChange={(ev) => set('emails', draft.emails.map((x, j) => (j === i ? ev.target.value : x)))} />
                                <button type="button" className="px-2 text-slate-500" aria-label={`${ACTION.remove} email ${i + 1}`} onClick={() => set('emails', draft.emails.filter((_, j) => j !== i))}>
                                  ✕
                                </button>
                              </div>
                            ))}
                            <button type="button" className="text-xs underline" onClick={() => set('emails', [...draft.emails, ''])}>
                              Add Email
                            </button>
                          </div>
                        </Field>
                        <Field label="Phones">
                          <div className="space-y-1.5">
                            {draft.phones.map((p, i) => (
                              <div key={i} className="flex gap-2">
                                <input aria-label={`Phone ${i + 1} label`} list="phone-labels" className={`${narrowInputClass} w-28`} value={p.label} onChange={(ev) => set('phones', draft.phones.map((x, j) => (j === i ? { ...x, label: ev.target.value } : x)))} />
                                <input aria-label={`Phone ${i + 1} number`} type="tel" className={`${inputClass} min-w-0`} value={p.number} onChange={(ev) => set('phones', draft.phones.map((x, j) => (j === i ? { ...x, number: ev.target.value } : x)))} />
                                <button type="button" className="px-2 text-slate-500" aria-label={`${ACTION.remove} phone ${i + 1}`} onClick={() => set('phones', draft.phones.filter((_, j) => j !== i))}>
                                  ✕
                                </button>
                              </div>
                            ))}
                            <datalist id="phone-labels">
                              <option value="Work" />
                              <option value="Mobile" />
                              <option value="Home" />
                              <option value="Fax" />
                            </datalist>
                            <button type="button" className="text-xs underline" onClick={() => set('phones', [...draft.phones, { label: draft.phones.length ? 'Mobile' : 'Work', number: '' }])}>
                              Add Phone
                            </button>
                          </div>
                        </Field>
                      </div>
                    ) : (
                      c && (
                        <>
                          <Row label="Email">
                            {c.emails.length ? (
                              c.emails.map((e) => (
                                <a key={e} href={`mailto:${e}`} className="block underline">
                                  {e}
                                </a>
                              ))
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </Row>
                          {c.phones.length ? (
                            c.phones.map((p, i) => (
                              <Row key={i} label={p.label}>
                                <a href={`tel:${p.number.replace(/[^\d+]/g, '')}`} className="underline">
                                  {p.number}
                                </a>
                              </Row>
                            ))
                          ) : (
                            <Row label="Phone">
                              <span className="text-slate-400">—</span>
                            </Row>
                          )}
                        </>
                      )
                    )}
                  </Can>
                  {editing && (isNew || canEdit) ? (
                    <Can anyOf={['contacts.edit', 'contacts.create']} level="edit">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label="Website" htmlFor="ct-web" className="sm:col-span-2">
                        <input id="ct-web" className={inputClass} value={draft.website} onChange={(e) => set('website', e.target.value)} placeholder="for example minimills.com" />
                      </Field>
                      <Field label="Country" htmlFor="ct-country">
                        <input id="ct-country" className={inputClass} value={draft.country} onChange={(e) => set('country', e.target.value)} />
                      </Field>
                      <Field label="State / province" htmlFor="ct-state">
                        <input id="ct-state" className={inputClass} value={draft.state_province} onChange={(e) => set('state_province', e.target.value)} />
                      </Field>
                      <Field label="Tax region" htmlFor="ct-tax">
                        <SearchSelect id="ct-tax" className={inputClass} value={draft.tax_region} onChange={(e) => set('tax_region', e.target.value)} onCreate={createTaxRegion}>
                          <option value="">Not set</option>
                          {taxRegions.map((t) => (
                            <option key={t} value={t}>
                              {t}
                            </option>
                          ))}
                        </SearchSelect>
                      </Field>
                      <Can permission="contacts.owner" level="edit">
                        <Field label="Owner" htmlFor="ct-owner" className="sm:col-span-2">
                          <SearchSelect id="ct-owner" className={inputClass} value={draft.owner_email} onChange={(e) => set('owner_email', e.target.value)}>
                            <option value="">No owner</option>
                            {draft.owner_email && !owners.some((o) => o.email === draft.owner_email) && <option value={draft.owner_email}>{c?.owner_name ?? draft.owner_email}</option>}
                            {owners.map((o) => (
                              <option key={o.email} value={o.email}>
                                {o.name}
                              </option>
                            ))}
                          </SearchSelect>
                        </Field>
                      </Can>
                      <Field label="Preferred language" htmlFor="ct-lang">
                        <SearchSelect id="ct-lang" className={inputClass} value={draft.language} onChange={(e) => set('language', e.target.value)} onCreate={createLanguage}>
                          <option value="">Not set</option>
                          {languages.map((t) => (
                            <option key={t} value={t}>
                              {t}
                            </option>
                          ))}
                        </SearchSelect>
                      </Field>
                    </div>
                    </Can>
                  ) : (
                    c && (
                      <>
                        <Row label="Website">{c.website ? <a href={webLink(c.website)} target="_blank" rel="noopener noreferrer nofollow" className="underline">{c.website}</a> : <span className="text-slate-400">—</span>}</Row>
                        <Row label="Country">
                          {c.country ? `${countryFlag(c.country)} ${[c.state_province, c.country].filter(Boolean).join(', ')}` : <span className="text-slate-400">—</span>}
                        </Row>
                        <Row label="Tax region">{c.tax_region ?? <span className="text-slate-400">—</span>}</Row>
                        <Row label="Language">{c.language ?? <span className="text-slate-400">—</span>}</Row>
                        <Can permission="contacts.owner">
                          <Row label="Owner">{c.owner_name ?? <span className="text-slate-400">—</span>}</Row>
                        </Can>
                        {c.external_ref && <Row label="Imported ID">{c.external_ref}</Row>}
                        <Row label="Added">
                          {showDate(c.created_at.slice(0, 10))}
                          {c.created_by_name ? ` by ${c.created_by_name}` : ''}
                        </Row>
                      </>
                    )
                  )}
                </dl>
              </div>
            </section>

            {/* ---------- Internal notes ---------- */}
            <section className={card} data-print-section="Internal Notes">
              <h2 className="mb-2 font-semibold">Internal Notes</h2>
              {editing && (isNew || canEdit) ? (
                <Can anyOf={['contacts.edit', 'contacts.create']} level="edit">
                  <RichTextEditor label="Internal notes" minHeight="6rem" value={draft.notes} onChange={(v) => set('notes', v)} />
                </Can>
              ) : (
                <RichText value={c?.notes} className="text-slate-700" />
              )}
            </section>

            {/* ---------- People of a company ---------- */}
            {c?.is_company && (openList === 'people' || openList === null) && (
              <section className={card} data-print-section="People">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="font-semibold">People</h2>
                  <Can permission="contacts.create" level="edit">
                    <button type="button" className={secondaryButtonClass} onClick={() => setAddingPerson(true)}>
                      Add Person
                    </button>
                  </Can>
                </div>
                {people.length === 0 ? (
                  <p className="text-slate-500">No people at this company yet.</p>
                ) : (
                  <ul className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(min(100%,14rem),1fr))]">
                    {people.map((p) => (
                      <li key={p.id} className="min-w-0">
                        <Link to={`/contacts/${p.id}`} className="flex gap-2 rounded-md border border-slate-200 p-2 hover:border-slate-400">
                          <ContactAvatar c={p} />
                          <span className="min-w-0">
                            <span className="block truncate font-medium">{p.name}</span>
                            {p.job_title && <span className="block truncate text-xs text-slate-600">{p.job_title}</span>}
                            {p.emails[0] && <span className="block truncate text-xs text-slate-600">{p.emails[0]}</span>}
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            {/* ---------- Linked records ---------- */}
            {c && links && openList && openList !== 'people' && (
              <Can permission="contacts.links">
                <section className={card} data-print-section="Linked Records">
                  <h2 className="mb-2 font-semibold">{smart.find((s) => s.key === openList)?.label}</h2>
                  <LinkedList kind={openList} links={links} labelOf={labelOf} />
                </section>
              </Can>
            )}
          </div>

          {/* ---------- Timeline ---------- */}
          {c && (
            <aside className="flex w-full min-w-0 flex-col gap-3 xl:w-[28rem] xl:shrink-0" aria-label="Timeline">
              <div className="flex flex-wrap items-center gap-2 print:hidden">
                <Can permission="contacts.email" level="edit">
                  <button type="button" className={buttonClass} onClick={() => setDialog('email')} disabled={c.archived}>
                    Send Email
                  </button>
                </Can>
                <Can permission="contacts.notes" level="edit">
                  <button type="button" className={secondaryButtonClass} aria-pressed={noteOpen} onClick={() => setNoteOpen(!noteOpen)}>
                    Log Note
                  </button>
                </Can>
                <Can permission="contacts.followers">
                  <button type="button" className={`${secondaryButtonClass} ml-auto inline-flex items-center gap-1.5`} onClick={() => setDialog('followers')} title="Followers">
                    <Icon name="users" className="h-4 w-4" /> {c.follower_count} {c.follower_count === 1 ? 'Follower' : 'Followers'}
                  </button>
                </Can>
              </div>
              {noteOpen && (
                <Can permission="contacts.notes" level="edit">
                  <div className={`${card} space-y-2`}>
                    <RichTextEditor label="Note" minHeight="5rem" value={note} onChange={setNote} onSubmit={logNote} placeholder="Write a note for the team (not sent to the contact)" />
                    <div className="flex justify-end gap-2">
                      <button type="button" className={secondaryButtonClass} onClick={() => setNoteOpen(false)}>
                        {ACTION.cancel}
                      </button>
                      <button type="button" className={buttonClass} onClick={logNote} disabled={isEmptyRichText(note)}>
                        Log Note
                      </button>
                    </div>
                  </div>
                </Can>
              )}

              <Can permission="contacts.files">
                <section className={card} data-print-section="Files">
                  <h2 className="mb-2 font-semibold">Files</h2>
                  <FilesPanel recordType="contact" recordId={c.id} permission="contacts.files" compact emptyText="No files yet." />
                </section>
              </Can>

              <section className={card} data-print-section="Timeline">
                <h2 className="mb-2 font-semibold">Timeline</h2>
                {days.length === 0 ? (
                  <p className="text-slate-500">Nothing on the timeline yet.</p>
                ) : (
                  <ol className="space-y-4">
                    {days.map((d) => (
                      <li key={d.day}>
                        <p className="mb-2 text-xs font-semibold text-slate-500 uppercase">{d.day}</p>
                        <ul className="space-y-3">
                          {d.items.map((e) => (
                            <li key={`${e.kind}-${e.ref_id}-${e.at}`} className="flex gap-2">
                              <span className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${e.kind === 'note' ? 'bg-amber-100 text-amber-800' : e.kind.startsWith('email') ? 'bg-blue-100 text-blue-800' : 'bg-slate-100 text-slate-600'}`}>
                                <Icon name={KIND_ICON[e.kind] ?? 'info'} className="h-3.5 w-3.5" />
                              </span>
                              <div className="min-w-0 flex-1">
                                <p className="flex flex-wrap items-baseline gap-x-2">
                                  {e.link ? (
                                    <Link to={e.link} className="font-medium underline">
                                      {e.title}
                                    </Link>
                                  ) : (
                                    <span className="font-medium">{e.title}</span>
                                  )}
                                  <span className="text-xs text-slate-500">
                                    {timeFmt.format(new Date(e.at))}
                                    {e.who ? ` · ${e.who}` : ''}
                                    {c.is_company && e.contact_id !== c.id && people.find((p) => p.id === e.contact_id) ? ` · ${people.find((p) => p.id === e.contact_id)!.name}` : ''}
                                  </span>
                                </p>
                                {e.kind === 'note' && e.body ? (
                                  <div className="mt-1 rounded-md bg-amber-50 px-2 py-1">
                                    <RichText value={e.body} className="text-slate-800" />
                                  </div>
                                ) : e.kind === 'email' || e.kind === 'email_app' ? (
                                  <Can permission="contacts.timeline.emails">
                                    {e.body && <p className="mt-0.5 line-clamp-6 whitespace-pre-line text-slate-600">{e.body}</p>}
                                  </Can>
                                ) : (
                                  e.body && <p className="mt-0.5 line-clamp-6 whitespace-pre-line text-slate-600">{e.body}</p>
                                )}
                                {e.kind === 'note' && (
                                  <Can permission="contacts.notes" level="edit">
                                    <button type="button" className="text-xs text-slate-500 underline print:hidden" onClick={() => archiveNote(e.ref_id)}>
                                      {ACTION.archive}
                                    </button>
                                  </Can>
                                )}
                              </div>
                            </li>
                          ))}
                        </ul>
                      </li>
                    ))}
                  </ol>
                )}
              </section>
            </aside>
          )}
        </div>

        {c && dialog === 'email' && (
          <ContactEmailDialog
            contactId={c.id}
            contactName={c.name}
            emails={emailsForDialog}
            onClose={() => setDialog(null)}
            onSent={() => {
              setDialog(null)
              void reloadTimeline()
            }}
          />
        )}
        {c && dialog === 'followers' && (
          <FollowersDialog
            contactId={c.id}
            contactName={c.name}
            onClose={() => {
              setDialog(null)
              void load()
            }}
          />
        )}
        {typeChange !== null && routeId && (
          <ChangeTypeDialog
            ids={[routeId]}
            toCompany={typeChange}
            onClose={() => setTypeChange(null)}
            onDone={() => {
              setTypeChange(null)
              void saveRest()
            }}
          />
        )}
        {c?.is_company && addingPerson && (
          <Can permission="contacts.create" level="edit">
            <AddPersonDialog
              company={c}
              onClose={() => setAddingPerson(false)}
              onCreated={() => {
                setAddingPerson(false)
                void load()
              }}
            />
          </Can>
        )}
      </div>
    </Can>
  )
}

/** The list behind a smart button. */
/* @rendered-inside-can */
function LinkedList({ kind, links, labelOf }: { kind: keyof Links; links: Links; labelOf: (s: string) => string }) {
  const empty = <p className="text-slate-500">Nothing here yet.</p>
  if (kind === 'orders')
    return links.orders.length === 0 ? (
      empty
    ) : (
      <ul className="divide-y divide-slate-100">
        {links.orders.map((o) => (
          <li key={o.id} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
            <Link to={`/orders/${o.id}`} className="font-medium underline">
              Order {o.order_code}
            </Link>
            <span className="text-xs text-slate-600">
              {labelOf(o.stage)}
              {o.actual_ship_date ? ` · shipped ${showDate(o.actual_ship_date)}` : o.expected_ship_date ? ` · ship by ${showDate(o.expected_ship_date)}` : ''}
              {o.customer_name ? ` · ${o.customer_name}` : ''}
            </span>
          </li>
        ))}
      </ul>
    )
  if (kind === 'machines')
    return links.machines.length === 0 ? (
      empty
    ) : (
      <ul className="divide-y divide-slate-100">
        {links.machines.map((m) => (
          <li key={m.machine_id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
            <span>
              <Link to={`/machines/${m.machine_id}`} className="font-medium underline">
                {m.machine}
              </Link>{' '}
              {m.serial && <SerialNumber serial={m.serial} className="text-xs" />}
            </span>
            <span className="text-xs text-slate-600">
              {m.order_code ? `Order ${m.order_code}` : 'No order'} · {m.owned_now ? 'Owned now' : 'Owned before'}
            </span>
          </li>
        ))}
      </ul>
    )
  if (kind === 'calls')
    return links.calls.length === 0 ? (
      empty
    ) : (
      <ul className="divide-y divide-slate-100">
        {links.calls.map((s) => (
          <li key={s.card_id} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
            <Link to={`/service/calls/${s.card_id}`} className="font-medium underline">
              {s.call_code}: {s.title}
            </Link>
            <span className="text-xs text-slate-600">
              {s.stage_name} · {showDate(s.created_at.slice(0, 10))}
            </span>
          </li>
        ))}
      </ul>
    )
  if (kind === 'certificates')
    return links.certificates.length === 0 ? (
      empty
    ) : (
      <ul className="divide-y divide-slate-100">
        {links.certificates.map((x) => (
          <li key={x.id} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
            <Link to={`/service/certificates/${x.id}`} className="font-medium underline">
              {x.kind === 'service_report' ? 'Service report' : 'Commissioning certificate'} v{x.version}
            </Link>
            <span className="text-xs text-slate-600">
              {x.status === 'signed' ? 'Signed' : x.status === 'superseded' ? 'Replaced' : 'Draft'} · {showDate(x.created_at.slice(0, 10))}
            </span>
          </li>
        ))}
      </ul>
    )
  return links.freight.length === 0 ? (
    empty
  ) : (
    <ul className="divide-y divide-slate-100">
      {links.freight.map((f) => (
        <li key={f.id} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
          <Link to={`/freight/breakdowns/${f.id}`} className="font-medium underline">
            {f.freight_type ?? 'Shipment'}
            {f.agent_name ? ` with ${f.agent_name}` : ''}
          </Link>
          <span className="text-xs text-slate-600">
            {f.ship_date ? showDate(f.ship_date) : 'No ship date'}
            {f.breakdown_total_cad != null ? ` · ${formatMoney(f.breakdown_total_cad, 'CAD')}` : ''}
          </span>
        </li>
      ))}
    </ul>
  )
}
