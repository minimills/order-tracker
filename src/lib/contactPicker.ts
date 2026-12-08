/**
 * THE way to pick a contact (person or company) anywhere in the app: see
 * components/contacts/ContactPicker and CLAUDE.md → CONTACTS → "Picking a contact".
 * The search runs on the server each time (contact_search(), migration 0071), so a
 * contact made a moment ago is found at once; nothing is loaded once and kept.
 * The wording helpers are in contactPickerRules.ts (tested by scripts/test-contact-picker.mjs).
 */
import { supabase } from './supabase'

import type { ContactHit, ContactKind } from './contactPickerRules'
export type { ContactHit, ContactKind } from './contactPickerRules'
export { contactHint, contactLabel, contactSearchText, draftFromTyped } from './contactPickerRules'

/** Every active contact matching every typed word (empty = the latest added or changed). */
export async function searchContacts(
  query: string,
  opts: { kind?: ContactKind | null; ids?: string[]; limit?: number } = {},
): Promise<{ data: ContactHit[]; error: string | null }> {
  if (!supabase) return { data: [], error: null }
  const ids = (opts.ids ?? []).filter((x) => /^[0-9a-f-]{36}$/i.test(x))
  const { data, error } = await supabase.rpc('contact_search', {
    p_query: query.trim().slice(0, 200),
    p_limit: opts.limit ?? 30,
    p_ids: ids.length ? ids : null,
    p_kind: opts.kind ?? null,
  })
  return { data: (data as ContactHit[] | null) ?? [], error: error ? error.message : null }
}

