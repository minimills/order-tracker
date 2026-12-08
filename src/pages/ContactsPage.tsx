import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../components/Can'
import ContactImportDialog from '../components/contacts/ContactImportDialog'
import DuplicatesDialog from '../components/contacts/DuplicatesDialog'
import MergeDialog from '../components/contacts/MergeDialog'
import Icon from '../components/Icon'
import PrintButton from '../components/print/PrintButton'
import { buttonClass, inputClass, narrowInputClass, secondaryButtonClass } from '../components/form'
import { confirmAction } from '../lib/confirm'
import { EXPORT_HEADER, exportRow, initials, matchesSearch } from '../lib/contactRules'
import { loadContacts, tagStyle, useContactTags, type Contact } from '../lib/contacts'
import { countryFlag } from '../lib/country'
import { downloadCsv, downloadXlsx } from '../lib/csv'
import { todayISO } from '../lib/dates'
import { friendlyError } from '../lib/format'
import { supabase } from '../lib/supabase'
import { ACTION } from '../lib/wording'
import SearchSelect from '../components/SearchSelect'
import { liveNewClass, useLiveReload } from '../lib/live'

const VIEW_KEY = 'bmm.contacts.view'
const PAGE = 120

function readView(): 'cards' | 'list' {
  try {
    return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'cards'
  } catch {
    return 'cards'
  }
}

/** The round badge: a building for companies, initials for people. */
/* @rendered-inside-can */
export function ContactAvatar({ c, size = 'md' }: { c: Pick<Contact, 'name' | 'is_company'>; size?: 'md' | 'lg' }) {
  const box = size === 'lg' ? 'h-16 w-16 text-xl' : 'h-11 w-11 text-sm'
  return (
    <span
      className={`flex shrink-0 items-center justify-center rounded-full font-semibold ${box} ${c.is_company ? 'bg-slate-200 text-slate-700' : 'bg-blue-100 text-blue-800'}`}
      aria-hidden="true"
    >
      {c.is_company ? <Icon name="building" className={size === 'lg' ? 'h-7 w-7' : 'h-5 w-5'} /> : initials(c.name)}
    </span>
  )
}

/** Contacts: companies and people, as cards or a list (laid out like Odoo's Contacts app). */
export default function ContactsPage() {
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const [all, setAll] = useState<Contact[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [view, setViewState] = useState<'cards' | 'list'>(() => (params.get('view') === 'list' ? 'list' : params.get('view') === 'cards' ? 'cards' : readView()))
  const [shown, setShown] = useState(PAGE)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [dialog, setDialog] = useState<null | 'import' | 'duplicates' | { merge: Contact[] }>(null)
  const { tags } = useContactTags()
  const tagColour = useMemo(() => new Map(tags.map((t) => [t.value, t.colour])), [tags])

  const q = params.get('q') ?? ''
  const type = params.get('type') ?? ''
  const tag = params.get('tag') ?? ''
  const country = params.get('country') ?? ''
  const archived = params.get('archived') === '1'
  const setParam = (k: string, v: string) => {
    const p = new URLSearchParams(params)
    if (v) p.set(k, v)
    else p.delete(k)
    setParams(p, { replace: true })
    setShown(PAGE)
  }
  const setView = (v: 'cards' | 'list') => {
    setViewState(v)
    try {
      localStorage.setItem(VIEW_KEY, v)
    } catch {
      /* private window */
    }
    setParam('view', v)
  }

  const load = useCallback(async () => {
    const r = await loadContacts()
    setAll(r.data)
    setError(r.error)
    setLoading(false)
  }, [])
  useLiveReload(['contact_list'], load)
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    void load()
  }, [load])

  const countries = useMemo(() => [...new Set(all.map((c) => c.country).filter((c): c is string => Boolean(c)))].sort(), [all])
  const rows = useMemo(
    () =>
      all.filter(
        (c) =>
          c.archived === archived &&
          (!type || (type === 'company' ? c.is_company : !c.is_company)) &&
          (!tag || c.tags.includes(tag)) &&
          (!country || c.country === country) &&
          matchesSearch(c, q),
      )
      // A contact someone else just added shows at the top while it glows (liveNewClass).
      .sort((a, b) => Number(Boolean(liveNewClass('customers', b.id))) - Number(Boolean(liveNewClass('customers', a.id)))),
    [all, archived, type, tag, country, q],
  )
  const byId = useMemo(() => new Map(all.map((c) => [c.id, c])), [all])
  const chosen = rows.filter((r) => selected.has(r.id))

  async function exportRows(kind: 'csv' | 'xlsx') {
    const list = chosen.length ? chosen : rows
    const data = list.map((c) => exportRow(c))
    const name = `contacts-${todayISO()}`
    if (kind === 'csv') downloadCsv(`${name}.csv`, EXPORT_HEADER, data)
    else await downloadXlsx(`${name}.xlsx`, 'Contacts', EXPORT_HEADER, data)
  }

  async function archiveSelected(on: boolean) {
    if (!supabase || chosen.length === 0) return
    if (on && !(await confirmAction(`Archive ${chosen.length} ${chosen.length === 1 ? 'contact' : 'contacts'}? They can be restored later.`, { confirmLabel: ACTION.archive, danger: true }))) return
    for (const c of chosen) {
      const { error: e } = await supabase.rpc('archive_contact', { p_id: c.id, p_archived: on })
      if (e) return toast.error(friendlyError(e))
    }
    toast.success(on ? 'Contacts archived.' : 'Contacts restored.')
    setSelected(new Set())
    void load()
  }

  const toggle = (id: string, on: boolean) => {
    const next = new Set(selected)
    if (on) next.add(id)
    else next.delete(id)
    setSelected(next)
  }

  return (
    <Can permission="contacts">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="text-2xl font-semibold">Contacts</h1>
          <Can permission="contacts.print">
            <PrintButton title="Contacts" subtitle={`${rows.length} contacts`} />
          </Can>
          <div className="ml-auto flex flex-wrap gap-2">
            <Can permission="contacts.create" level="edit">
              <Link to="/contacts/new" className={`${buttonClass} inline-flex items-center gap-1.5`}>
                <Icon name="plus" className="h-4 w-4" /> Create
              </Link>
            </Can>
            <Can permission="contacts.import" level="edit">
              <button type="button" className={secondaryButtonClass} onClick={() => setDialog('import')}>
                Import
              </button>
            </Can>
            <Can permission="contacts.merge" level="edit">
              <button type="button" className={secondaryButtonClass} onClick={() => setDialog('duplicates')}>
                Find Duplicates
              </button>
            </Can>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <Can permission="contacts.filters">
            <input
              type="search"
              aria-label="Search contacts"
              placeholder="Search name, company, email, phone, city, tag…"
              className={`${inputClass} min-w-0 flex-1 basis-60`}
              value={q}
              onChange={(e) => setParam('q', e.target.value)}
            />
            <SearchSelect aria-label="Companies or people" className={narrowInputClass} value={type} onChange={(e) => setParam('type', e.target.value)}>
              <option value="">Companies and people</option>
              <option value="company">Companies</option>
              <option value="person">People</option>
            </SearchSelect>
            <SearchSelect aria-label="Tag" className={narrowInputClass} value={tag} onChange={(e) => setParam('tag', e.target.value)}>
              <option value="">Every tag</option>
              {tags
                .filter((t) => !t.archived || t.value === tag)
                .map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.value}
                  </option>
                ))}
            </SearchSelect>
            <SearchSelect aria-label="Country" className={narrowInputClass} value={country} onChange={(e) => setParam('country', e.target.value)}>
              <option value="">Every country</option>
              {countries.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </SearchSelect>
            <label className="flex items-center gap-1.5 text-sm">
              <input type="checkbox" checked={archived} onChange={(e) => setParam('archived', e.target.checked ? '1' : '')} />
              {ACTION.showArchived}
            </label>
          </Can>
          <div className="ml-auto flex overflow-hidden rounded-md border border-slate-300" role="group" aria-label="View">
            <Can permission="contacts.views">
              <button type="button" aria-pressed={view === 'cards'} className={`px-3 py-1.5 text-sm ${view === 'cards' ? 'bg-slate-900 text-white' : 'bg-white'}`} onClick={() => setView('cards')}>
                Cards
              </button>
              <button type="button" aria-pressed={view === 'list'} className={`px-3 py-1.5 text-sm ${view === 'list' ? 'bg-slate-900 text-white' : 'bg-white'}`} onClick={() => setView('list')}>
                List
              </button>
            </Can>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-sm print:hidden">
          <span className="text-slate-600">
            {loading ? 'Loading…' : `${rows.length} ${rows.length === 1 ? 'contact' : 'contacts'}`}
            {chosen.length > 0 && ` · ${chosen.length} selected`}
          </span>
          {chosen.length > 0 && (
            <Can anyOf={['contacts.merge', 'contacts.archive', 'contacts.export']} level="view">
              <button type="button" className="text-xs underline" onClick={() => setSelected(new Set())}>
                {ACTION.clearSelection}
              </button>
            </Can>
          )}
          <span className="ml-auto flex flex-wrap gap-2">
            <Can permission="contacts.merge" level="edit">
              {chosen.length >= 2 && (
                <button type="button" className={secondaryButtonClass} onClick={() => setDialog({ merge: chosen })}>
                  Merge Selected
                </button>
              )}
            </Can>
            <Can permission="contacts.archive" level="edit">
              {chosen.length > 0 && (
                <button type="button" className={secondaryButtonClass} onClick={() => archiveSelected(!archived)}>
                  {archived ? ACTION.restore : ACTION.archive} Selected
                </button>
              )}
            </Can>
            <Can permission="contacts.export">
              <button type="button" className={secondaryButtonClass} onClick={() => exportRows('csv')} disabled={rows.length === 0}>
                Export CSV{chosen.length ? ` (${chosen.length})` : ''}
              </button>
              <button type="button" className={secondaryButtonClass} onClick={() => exportRows('xlsx')} disabled={rows.length === 0}>
                Export Excel{chosen.length ? ` (${chosen.length})` : ''}
              </button>
            </Can>
          </span>
        </div>

        {error && <p className="text-sm text-red-700">The contacts could not be loaded: {error}</p>}
        {!loading && rows.length === 0 && (
          <p className="rounded-lg border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
            {all.length === 0 ? 'No contacts yet.' : 'No contacts match these filters.'}
          </p>
        )}

        {view === 'cards' ? (
          <ul className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,17rem),1fr))]">
            {rows.slice(0, shown).map((c) => (
              <li key={c.id} className={`relative min-w-0 rounded-lg ${liveNewClass('customers', c.id)}`}>
                <Link to={`/contacts/${c.id}`} className="flex h-full gap-3 rounded-lg border border-slate-200 bg-white p-3 hover:border-slate-400">
                  <ContactAvatar c={c} />
                  <span className="min-w-0 flex-1 text-sm">
                    <span className="block truncate font-semibold">{c.name}</span>
                    {!c.is_company && (c.job_title || c.parent_name || c.company) && (
                      <span className="block truncate text-slate-600">{[c.job_title, c.parent_name ?? c.company].filter(Boolean).join(' at ')}</span>
                    )}
                    {c.is_company && c.people_count > 0 && <span className="block text-slate-600">{c.people_count} {c.people_count === 1 ? 'person' : 'people'}</span>}
                    {c.emails[0] && <span className="block truncate text-slate-600">{c.emails[0]}</span>}
                    {c.phones[0] && <span className="block truncate text-slate-600">{c.phones[0].number}</span>}
                    {c.country && (
                      <span className="block truncate text-slate-600">
                        {countryFlag(c.country)} {[c.state_province, c.country].filter(Boolean).join(', ')}
                      </span>
                    )}
                    {c.tags.length > 0 && (
                      <span className="mt-1 flex flex-wrap gap-1">
                        {c.tags.map((t) => (
                          <span key={t} className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[0.6875rem]" style={tagStyle(tagColour.get(t))}>
                            {t}
                          </span>
                        ))}
                      </span>
                    )}
                  </span>
                </Link>
                <Can anyOf={['contacts.merge', 'contacts.archive', 'contacts.export']} level="view">
                  <input
                    type="checkbox"
                    className="absolute top-2 right-2 print:hidden"
                    aria-label={`${ACTION.select} ${c.name}`}
                    checked={selected.has(c.id)}
                    onChange={(e) => toggle(c.id, e.target.checked)}
                  />
                </Can>
              </li>
            ))}
          </ul>
        ) : (
          rows.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
              <table className="w-full min-w-[52rem] text-left text-sm">
                <thead className="text-xs text-slate-500">
                  <tr>
                    <th className="px-3 py-2">
                      <Can anyOf={['contacts.merge', 'contacts.archive', 'contacts.export']} level="view">
                        <input
                          type="checkbox"
                          aria-label={ACTION.selectAll}
                          checked={rows.length > 0 && rows.every((r) => selected.has(r.id))}
                          onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())}
                        />
                      </Can>
                    </th>
                    <th className="px-3 py-2 font-medium">Name</th>
                    <th className="px-3 py-2 font-medium">Company</th>
                    <th className="px-3 py-2 font-medium">Job title</th>
                    <th className="px-3 py-2 font-medium">Email</th>
                    <th className="px-3 py-2 font-medium">Phone</th>
                    <th className="px-3 py-2 font-medium">Country</th>
                    <th className="px-3 py-2 font-medium">Tags</th>
                    <th className="px-3 py-2 text-right font-medium">Orders</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rows.slice(0, shown).map((c) => (
                    <tr key={c.id} className={`cursor-pointer hover:bg-slate-50 ${liveNewClass('customers', c.id)}`} onClick={() => navigate(`/contacts/${c.id}`)}>
                      <td className="px-3 py-1.5" onClick={(e) => e.stopPropagation()}>
                        <Can anyOf={['contacts.merge', 'contacts.archive', 'contacts.export']} level="view">
                          <input type="checkbox" aria-label={`${ACTION.select} ${c.name}`} checked={selected.has(c.id)} onChange={(e) => toggle(c.id, e.target.checked)} />
                        </Can>
                      </td>
                      <td className="px-3 py-1.5 font-medium">
                        {c.is_company && <Icon name="building" className="mr-1 inline h-3.5 w-3.5 align-[-0.125em] text-slate-500" />}
                        <Link to={`/contacts/${c.id}`} onClick={(e) => e.stopPropagation()}>
                          {c.name}
                        </Link>
                      </td>
                      <td className="px-3 py-1.5">{c.is_company ? '' : (c.parent_name ?? c.company ?? '')}</td>
                      <td className="px-3 py-1.5">{c.job_title}</td>
                      <td className="max-w-[14rem] truncate px-3 py-1.5">{c.emails.join(', ')}</td>
                      <td className="whitespace-nowrap px-3 py-1.5">{c.phones[0]?.number}</td>
                      <td className="px-3 py-1.5">
                        {countryFlag(c.country)} {c.country}
                      </td>
                      <td className="px-3 py-1.5">
                        <span className="flex flex-wrap gap-1">
                          {c.tags.map((t) => (
                            <span key={t} className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[0.6875rem]" style={tagStyle(tagColour.get(t))}>
                              {t}
                            </span>
                          ))}
                        </span>
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{c.order_count || ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}
        {rows.length > shown && (
          <Can permission="contacts.views">
            <button type="button" className={`${secondaryButtonClass} w-full print:hidden`} onClick={() => setShown(shown + PAGE)}>
              Show More ({rows.length - shown} more)
            </button>
          </Can>
        )}

        {dialog === 'import' && (
          <ContactImportDialog
            existing={all}
            onClose={() => setDialog(null)}
            onDone={() => {
              void load()
            }}
          />
        )}
        {dialog === 'duplicates' && <DuplicatesDialog byId={byId} onClose={() => setDialog(null)} onReview={(pair) => setDialog({ merge: pair })} />}
        {dialog && typeof dialog === 'object' && (
          <MergeDialog
            contacts={dialog.merge}
            onClose={() => setDialog(null)}
            onMerged={(keep) => {
              setDialog(null)
              setSelected(new Set())
              navigate(`/contacts/${keep}`)
            }}
          />
        )}
      </div>
    </Can>
  )
}
