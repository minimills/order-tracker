/**
 * Contacts (see CLAUDE.md → CONTACTS): companies and people, read through the
 * secure view `contact_list` (emails, phones and addresses only with
 * "customer.contact"), written through save_contact / archive_contact.
 */
import { useLiveVersion } from './live'
import { useCallback, useEffect, useState } from 'react'
import { fetchAll } from './fetchAll'
import { supabase } from './supabase'
import type { Address, AddressKind, Phone } from './contactRules'

export type Contact = {
  id: string
  name: string
  is_company: boolean
  parent_id: string | null
  parent_name: string | null
  company: string | null
  job_title: string | null
  emails: string[]
  phones: Phone[]
  addresses: Partial<Record<AddressKind, Address>>
  website: string | null
  country: string | null
  state_province: string | null
  tax_region: string | null
  language: string | null
  tags: string[]
  notes: string | null
  external_ref: string | null
  merged_into: string | null
  archived: boolean
  archived_at: string | null
  created_at: string
  updated_at: string
  created_by_name: string | null
  people_count: number
  order_count: number
  follower_count: number
  following: boolean
  /** 0075 */
  first_name: string | null
  last_name: string | null
  shipping_same: boolean
  owner_email: string | null
  owner_name: string | null
  /** 0 without the Machines permission. */
  machine_count: number
}

export const CONTACT_COLUMNS =
  'id, name, is_company, parent_id, parent_name, company, job_title, emails, phones, addresses, website, country, state_province, tax_region, language, tags, notes, external_ref, merged_into, archived, archived_at, created_at, updated_at, created_by_name, people_count, order_count, follower_count, following, first_name, last_name, shipping_same, owner_email, owner_name, machine_count'

/** Every contact the person may see (archived ones too; screens filter). */
export async function loadContacts(): Promise<{ data: Contact[]; error: string | null }> {
  if (!supabase) return { data: [], error: 'The app is not connected to the database.' }
  const r = await fetchAll<Contact>(() => supabase!.from('contact_list').select(CONTACT_COLUMNS).order('name').order('id'))
  return { data: r.data, error: r.error?.message ?? null }
}

export async function loadContact(id: string): Promise<Contact | null> {
  if (!supabase) return null
  const { data } = await supabase.from('contact_list').select(CONTACT_COLUMNS).eq('id', id).maybeSingle()
  return (data as Contact | null) ?? null
}

/** The people of a company. */
export async function loadPeople(companyId: string): Promise<Contact[]> {
  if (!supabase) return []
  const { data } = await supabase.from('contact_list').select(CONTACT_COLUMNS).eq('parent_id', companyId).order('name')
  return (data as Contact[] | null) ?? []
}

/** Saves the keys given (new contact when there is no id). Returns the id or an error message. */
export async function saveContact(p: Record<string, unknown>): Promise<{ id?: string; error?: string }> {
  if (!supabase) return { error: 'The app is not connected to the database.' }
  const { data, error } = await supabase.rpc('save_contact', { p })
  return error ? { error: error.message } : { id: data as string }
}

/** Tags (Admin → Dropdown Lists → Contact tags) with their colours. */
export type Tag = { value: string; colour: string | null; archived: boolean }
export function useContactTags() {
  const [tags, setTags] = useState<Tag[]>([])
  const [tick, setTick] = useState(0)
  const liveVersion = useLiveVersion(['option_lists'])
  useEffect(() => {
    if (!supabase) return
    let live = true
    supabase
      .from('option_lists')
      .select('value, colour, archived')
      .eq('list_name', 'contact_tag')
      .order('sort_order')
      .order('value')
      .then(({ data }) => live && setTags((data as Tag[] | null) ?? []))
    return () => {
      live = false
    }
  }, [tick, liveVersion])
  const reload = useCallback(() => setTick((t) => t + 1), [])
  return { tags, reload }
}

/** A tag's chip colours: its own colour as a tint, else grey. */
export function tagStyle(colour: string | null | undefined) {
  if (!colour || !/^#[0-9a-f]{6}$/i.test(colour)) return undefined
  return { backgroundColor: `${colour}22`, borderColor: `${colour}66`, color: colour }
}

export type TimelineEvent = {
  at: string
  kind: 'created' | 'merged' | 'note' | 'email' | 'email_app' | 'order' | 'shipped' | 'service_call' | 'service_day' | 'certificate' | 'owner' | 'file'
  title: string
  body: string | null
  link: string | null
  who: string | null
  ref_id: string
  contact_id: string
}

export async function loadTimeline(id: string, limit = 200): Promise<{ data: TimelineEvent[]; error: string | null }> {
  if (!supabase) return { data: [], error: null }
  const { data, error } = await supabase.rpc('contact_timeline', { p_contact: id, p_limit: limit })
  return { data: (data as TimelineEvent[] | null) ?? [], error: error?.message ?? null }
}

export type Follower = { email: string; name: string; added_by_name: string | null; created_at: string }
export async function loadFollowers(id: string): Promise<Follower[]> {
  if (!supabase) return []
  const { data } = await supabase.rpc('contact_follower_list', { p_contact: id })
  return (data as Follower[] | null) ?? []
}

/** What a contact is linked to (each list read with the person's own permissions). */
export type Links = {
  orders: { id: string; order_code: string; stage: string; expected_ship_date: string | null; actual_ship_date: string | null; customer_name: string }[]
  machines: { machine_id: string; machine: string; serial: string | null; order_id: string | null; order_code: string | null; owned_now: boolean }[]
  calls: { card_id: string; call_code: string; title: string; stage_name: string; done: boolean; created_at: string }[]
  certificates: { id: string; kind: string; version: number; status: string; order_id: string | null; service_call_id: string | null; created_at: string }[]
  freight: { id: string; order_id: string | null; ship_date: string | null; freight_type: string | null; agent_name: string | null; breakdown_total_cad: number | null }[]
}

export async function loadLinks(contactId: string, can: (key: string) => boolean): Promise<Links> {
  const empty: Links = { orders: [], machines: [], calls: [], certificates: [], freight: [] }
  if (!supabase) return empty
  const { data: fam } = await supabase.rpc('contact_family', { p_contact: contactId })
  const ids = ((fam as string[] | null) ?? [contactId]).filter(Boolean)
  const [orders, machines, calls] = await Promise.all([
    can('order.page')
      ? supabase.from('order_summary').select('id, order_code, stage, expected_ship_date, actual_ship_date, customer_name').in('customer_id', ids).order('order_date', { ascending: false })
      : Promise.resolve({ data: [] }),
    can('machines') ? supabase.rpc('contact_machines', { p_contact: contactId }) : Promise.resolve({ data: [] }),
    can('service.calls')
      ? supabase.from('service_call_info').select('card_id, call_code, title, stage_name, done, created_at').in('customer_id', ids).order('created_at', { ascending: false })
      : Promise.resolve({ data: [] }),
  ])
  const o = (orders.data as Links['orders'] | null) ?? []
  const c = (calls.data as Links['calls'] | null) ?? []
  const orderIds = o.map((x) => x.id)
  const callIds = c.map((x) => x.card_id)
  const certFilter = [orderIds.length ? `order_id.in.(${orderIds.join(',')})` : '', callIds.length ? `service_call_id.in.(${callIds.join(',')})` : ''].filter(Boolean).join(',')
  const [certs, freight] = await Promise.all([
    can('service.certificate') && certFilter
      ? supabase.from('service_certificates').select('id, kind, version, status, order_id, service_call_id, created_at').or(certFilter).order('created_at', { ascending: false })
      : Promise.resolve({ data: [] }),
    can('freight.breakdowns') && orderIds.length
      ? supabase.from('freight_breakdowns').select('id, order_id, ship_date, freight_type, agent_name, breakdown_total_cad').in('order_id', orderIds).eq('archived', false).order('ship_date', { ascending: false })
      : Promise.resolve({ data: [] }),
  ])
  return {
    orders: o,
    machines: (machines.data as Links['machines'] | null) ?? [],
    calls: c,
    certificates: (certs.data as Links['certificates'] | null) ?? [],
    freight: (freight.data as Links['freight'] | null) ?? [],
  }
}
