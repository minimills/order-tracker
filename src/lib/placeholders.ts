import { useMemo, useRef } from 'react'
import type { EditorApi } from '../components/RichTextEditor'
import { supabase } from './supabase'
import { PERSON_PLACEHOLDERS } from './peopleRules'

/**
 * Placeholders shown as clickable chips in the signature and template
 * editors (0068). Person placeholders are filled with the profile of the
 * person sending (Settings → My Profile) when the email is sent.
 */
export { chipsFrom, PERSON_PLACEHOLDERS, senderChips, SIGNATURE_CHIPS, type Chip, type ChipGroup } from './peopleRules'

let mine: Promise<Record<string, string>> | null = null
/**
 * My own values for the person placeholders (filled into templates in the
 * app). {profile_photo} is left out on purpose: it stays as written and the
 * send-email function puts the photo there.
 */
export function mySenderValues(): Promise<Record<string, string>> {
  if (!mine) {
    mine = (async () => {
      if (!supabase) return {}
      const { data } = await supabase.rpc('my_placeholder_values')
      const v = { ...((data as Record<string, string> | null) ?? {}) }
      delete v.profile_photo
      delete v.photo
      return Object.fromEntries(PERSON_PLACEHOLDERS.filter((c) => c.key in v).map((c) => [c.key, String(v[c.key] ?? '')]))
    })()
  }
  return mine
}
/** After saving my profile. */
export function forgetMySenderValues() {
  mine = null
}

// ---------------------------------------------------------------------------
// Where a chip goes: the last box (input or editor) the person was in
// ---------------------------------------------------------------------------
type Target = (text: string) => void

function insertIntoInput(el: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const start = el.selectionStart ?? el.value.length
  const end = el.selectionEnd ?? el.value.length
  const value = el.value.slice(0, start) + text + el.value.slice(end)
  // Through the native setter so React sees the change (controlled inputs).
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.focus()
  el.setSelectionRange(start + text.length, start + text.length)
}

export type PlaceholderTargets = {
  /** For <RichTextEditor onReady={…}>; the editor is the target once focused (or as the default). */
  editor: (id: string) => (api: EditorApi) => void
  /** For <input ref={…}> / <textarea ref={…}>. */
  input: (id: string) => (el: HTMLInputElement | HTMLTextAreaElement | null) => void
  /** For the element around a box: remembers it as the last one used. */
  track: (id: string) => { onFocusCapture: () => void }
  /** Puts `{key}` into the last box used, else into `fallback`. */
  insert: (text: string, fallback?: string) => boolean
}

/** One set per page or dialog with chips. */
export function usePlaceholderTargets(): PlaceholderTargets {
  const targets = useRef(new Map<string, Target>())
  const last = useRef<string | null>(null)
  const editors = useRef(new Map<string, (api: EditorApi) => void>())
  const inputs = useRef(new Map<string, (el: HTMLInputElement | HTMLTextAreaElement | null) => void>())
  return useMemo<PlaceholderTargets>(
    () => ({
      editor: (id) => {
        let f = editors.current.get(id)
        if (!f) {
          f = (api) => targets.current.set(id, (t) => api.insertText(t))
          editors.current.set(id, f)
        }
        return f
      },
      input: (id) => {
        let f = inputs.current.get(id)
        if (!f) {
          f = (el) => {
            if (el) targets.current.set(id, (t) => insertIntoInput(el, t))
            else targets.current.delete(id)
          }
          inputs.current.set(id, f)
        }
        return f
      },
      track: (id) => ({ onFocusCapture: () => (last.current = id) }),
      insert: (text, fallback) => {
        const id = (last.current && targets.current.has(last.current) ? last.current : null) ?? (fallback && targets.current.has(fallback) ? fallback : null)
        const t = id ? targets.current.get(id) : undefined
        if (!t) return false
        t(text)
        return true
      },
    }),
    [],
  )
}
