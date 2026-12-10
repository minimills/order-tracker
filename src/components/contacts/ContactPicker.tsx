/*
 * THE contact picker (migration 0071, CLAUDE.md → CONTACTS → "Picking a contact").
 * Every place that chooses a customer, owner or company uses it: a type-to-search
 * box (SearchSelect) whose list comes from contact_search() on the server each
 * time people type, so EVERY active contact (people and companies) can be found
 * by name, company, email, phone or city, and one made a moment ago is found at
 * once. Each row shows the type (Person / Company) and where it is. "Create
 * contact" is offered inline (contacts.create), or the caller's own create step.
 *
 * It is a control: wrap it in the <Can> of the field it fills in.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import SearchSelect from '../SearchSelect'
import { buttonClass, Field, inputClass, secondaryButtonClass } from '../form'
import { usePermissions } from '../../lib/permissions'
import { saveContact } from '../../lib/contacts'
import { friendlyError } from '../../lib/format'
import { ACTION } from '../../lib/wording'
import { contactHint, contactLabel, contactSearchText, draftFromTyped, searchContacts, type ContactHit, type ContactKind } from '../../lib/contactPicker'

export type ContactPickerProps = {
  id?: string
  /** The chosen contact's id ('' = none, or one of `extra`'s values). */
  value: string
  onChange: (id: string, contact: ContactHit | null) => void
  'aria-label'?: string
  /** Only people or only companies. */
  kind?: ContactKind | null
  /** A contact that may not be chosen (for example the current owner). */
  exclude?: string | null
  /** Choices above the contacts, for example "Not known" or "Company stock". */
  extra?: { value: string; label: string }[]
  placeholder?: string
  className?: string
  disabled?: boolean
  /**
   * Creating from the typed text: 'dialog' (default) = the small Create Contact
   * window (needs contacts.create); a function = the caller's own step (it may
   * return the new contact's id); false = no create row.
   */
  create?: 'dialog' | false | ((text: string) => void | string | null | undefined | Promise<void | string | null | undefined>)
}

/* @rendered-inside-can */
export default function ContactPicker({
  id,
  value,
  onChange,
  'aria-label': ariaLabel,
  kind = null,
  exclude,
  extra = [],
  placeholder = 'Type a name, company, email, phone or city',
  className = inputClass,
  disabled,
  create = 'dialog',
}: ContactPickerProps) {
  const { can } = usePermissions()
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<ContactHit[]>([])
  const [searching, setSearching] = useState(false)
  const [known, setKnown] = useState<Record<string, ContactHit>>({})
  const [creating, setCreating] = useState<{ text: string; resolve: (id: string | null) => void } | null>(null)
  const seq = useRef(0)

  const isContact = /^[0-9a-f-]{36}$/i.test(value)

  // Searched again on every change (short pause between keys); never cached.
  const run = useCallback(
    (q: string, delay: number) => {
      const n = ++seq.current
      setSearching(true)
      const t = setTimeout(async () => {
        const r = await searchContacts(q, { kind, ids: isContact ? [value] : [] })
        if (n !== seq.current) return
        setHits(r.data)
        setKnown((k) => {
          const next = { ...k }
          for (const h of r.data) next[h.id] = h
          return next
        })
        setSearching(false)
      }, delay)
      return () => clearTimeout(t)
    },
    [kind, value, isContact],
  )

  useEffect(() => run(query, query ? 200 : 0), [run, query])

  // The chosen contact is always an option (so its name shows in the box); it stays
  // in the open list only when the search found it or it matches what was typed.
  const chosen = isContact ? (known[value] ?? null) : null
  const found = new Set(hits.filter((h) => !h.chosen).map((h) => h.id))
  const rows = hits.filter((h) => h.id !== value || !chosen)
  const list = chosen ? [chosen, ...rows] : rows

  const createFn =
    create === false
      ? undefined
      : typeof create === 'function'
        ? create
        : can('contacts.create', 'edit')
          ? (text: string) => new Promise<string | null>((resolve) => setCreating({ text, resolve }))
          : undefined

  return (
    <>
      <SearchSelect
        id={id}
        aria-label={ariaLabel}
        className={className}
        disabled={disabled}
        placeholder={placeholder}
        value={value}
        searching={searching}
        onSearch={setQuery}
        onChange={(e) => {
          const v = e.target.value
          onChange(v, known[v] ?? null)
        }}
        onCreate={createFn}
        createLabel={kind === 'company' ? 'Create company' : 'Create contact'}
      >
        {/* An empty first row: with nothing chosen the box shows the placeholder, not the first contact. */}
        {!extra.some((x) => x.value === '') && <option value="">No contact chosen</option>}
        {extra.map((x) => (
          <option key={`x-${x.value}`} value={x.value}>
            {x.label}
          </option>
        ))}
        {list.map((h) => (
          <option key={h.id} value={h.id} disabled={h.id === exclude} data-hint={contactHint(h)} data-search={contactSearchText(h)} data-found={found.has(h.id) || undefined}>
            {contactLabel(h)}
          </option>
        ))}
      </SearchSelect>
      {creating && (
        <CreateContactWindow
          text={creating.text}
          kind={kind}
          onClose={(made) => {
            creating.resolve(made?.id ?? null)
            setCreating(null)
            if (made) {
              setKnown((k) => ({ ...k, [made.id]: made }))
              onChange(made.id, made)
            }
          }}
        />
      )}
    </>
  )
}

/**
 * "Create contact" from the picker: name, person or company, the company a
 * person belongs to, and (with contact details) email, phone and city. Its own
 * overlay above the window it was opened from: Escape closes only this one.
 */
/* @rendered-inside-can */
function CreateContactWindow({ text, kind, onClose }: { text: string; kind: ContactKind | null; onClose: (made: ContactHit | null) => void }) {
  const { can } = usePermissions()
  const details = can('customer.contact', 'edit')
  const start = draftFromTyped(text, kind)
  const [f, setF] = useState({ ...start, parent_id: '', country: '', city: '' })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopImmediatePropagation()
      if (!busy) onClose(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [busy, onClose])

  async function save() {
    const name = f.name.trim()
    if (!name) return setError(f.is_company ? 'Enter the company name.' : 'Enter the person’s name.')
    if (f.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.trim())) return setError('This doesn’t look like an email address.')
    setBusy(true)
    const p: Record<string, unknown> = {
      name,
      is_company: f.is_company,
      parent_id: f.is_company ? null : f.parent_id || null,
      country: f.country.trim() || null,
    }
    if (details) {
      if (f.email.trim()) p.emails = [f.email.trim().toLowerCase()]
      if (f.phone.trim()) p.phones = [{ label: 'Work', number: f.phone.trim() }]
      if (f.city.trim()) p.addresses = { billing: { city: f.city.trim(), country: f.country.trim() || '' } }
    }
    const r = await saveContact(p)
    if (r.error || !r.id) {
      setBusy(false)
      return setError(friendlyError({ message: r.error ?? 'The contact was not saved.' }))
    }
    const found = await searchContacts('', { ids: [r.id], limit: 1 })
    setBusy(false)
    const made = found.data.find((h) => h.id === r.id) ?? {
      id: r.id, name, company: null, is_company: f.is_company, parent_id: null, parent_name: null, job_title: null,
      email: null, phone: null, city: null, state_province: null, country: f.country.trim() || null, archived: false, chosen: true,
    }
    onClose(made)
  }

  return (
    <div className="glass-backdrop fixed inset-0 z-[90] flex items-end justify-center bg-black/40 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label="Create Contact">
      <div className="glass-panel max-h-[90vh] w-full overflow-y-auto rounded-t-lg bg-white p-5 shadow-xl sm:max-w-lg sm:rounded-lg">
        <h2 className="text-lg font-semibold">{kind === 'company' ? 'Create Company' : 'Create Contact'}</h2>
        <div className="mt-4 space-y-3 text-sm">
          {!kind && (
            <div className="flex gap-4" role="radiogroup" aria-label="Type of contact">
              <label className="flex items-center gap-2">
                <input type="radio" name="cc-type" checked={!f.is_company} onChange={() => setF({ ...f, is_company: false })} /> Person
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="cc-type" checked={f.is_company} onChange={() => setF({ ...f, is_company: true, parent_id: '' })} /> Company
              </label>
            </div>
          )}
          <Field label={f.is_company ? 'Company name' : 'Full name'} htmlFor="cc-name">
            <input id="cc-name" autoFocus className={inputClass} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          </Field>
          {!f.is_company && (
            <Field label="Company" htmlFor="cc-company" hint="Optional. The company this person works for.">
              <ContactPicker id="cc-company" aria-label="Company" kind="company" create={false} value={f.parent_id} onChange={(v) => setF({ ...f, parent_id: v })} />
            </Field>
          )}
          {details && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Email" htmlFor="cc-email">
                <input id="cc-email" type="email" className={inputClass} value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
              </Field>
              <Field label="Phone" htmlFor="cc-phone">
                <input id="cc-phone" type="tel" className={inputClass} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
              </Field>
              <Field label="City" htmlFor="cc-city">
                <input id="cc-city" className={inputClass} value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} />
              </Field>
              <Field label="Country" htmlFor="cc-country">
                <input id="cc-country" className={inputClass} value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })} />
              </Field>
            </div>
          )}
          {!details && (
            <Field label="Country" htmlFor="cc-country">
              <input id="cc-country" className={inputClass} value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })} />
            </Field>
          )}
          <p className="text-xs text-slate-500">More details can be added later on the contact’s page in Contacts.</p>
          {error && <p className="rounded bg-red-50 p-2 text-red-800">{error}</p>}
        </div>
        <div className="mt-6 flex flex-wrap justify-end gap-3">
          <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => onClose(null)}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} disabled={busy} onClick={save}>
            {busy ? 'Creating…' : f.is_company ? 'Create Company' : 'Create Contact'}
          </button>
        </div>
      </div>
    </div>
  )
}
