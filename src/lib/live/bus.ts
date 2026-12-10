// The live-update bus: ONE place where database changes arrive (from the single
// Realtime channel in components/live/LiveProvider) and are handed to every
// list, record, picker, badge and widget that depends on them. See CLAUDE.md →
// LIVE UPDATES.
import { LIVE_DEPS } from './liveDeps.generated'

export type LiveChange = {
  table: string
  type: 'INSERT' | 'UPDATE' | 'DELETE' | '*'
  /** The changed row's id when it has one (DELETE events carry only the key). */
  id: string | null
  /** The new row as Realtime sent it (columns the person may not read are left out). */
  record: Record<string, unknown> | null
  /** True for a catch-up after a lost connection / a tab coming back: everything may have changed. */
  catchUp: boolean
}

type Listener = { tables: Set<string> | null; fn: (changes: LiveChange[]) => void }
const listeners = new Set<Listener>()

/** The live tables a table / view / database function depends on (from the generated map). */
export function tablesFor(sources: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const s of sources) for (const t of LIVE_DEPS[s] ?? [s]) out.add(t)
  return out
}

/** Listen for changes to these tables / views / functions (null = every change). Returns the stop function. */
export function onLive(sources: readonly string[] | null, fn: (changes: LiveChange[]) => void): () => void {
  const l: Listener = { tables: sources ? tablesFor(sources) : null, fn }
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

// Changes are passed on in small batches (one per animation frame at most), so
// ten quick changes make one reload, not ten.
let pending: LiveChange[] = []
let scheduled = false
function flush() {
  scheduled = false
  const batch = pending
  pending = []
  if (!batch.length) return
  const catchUp = batch.some((c) => c.catchUp)
  for (const l of [...listeners]) {
    const mine = catchUp || !l.tables ? batch : batch.filter((c) => l.tables!.has(c.table))
    if (!mine.length) continue
    try {
      l.fn(mine)
    } catch (e) {
      console.error('Live update listener failed', e)
    }
  }
}

/** Called by the LiveProvider for every change Realtime delivers (and by tests). */
export function emitLive(change: Omit<LiveChange, 'catchUp'> & { catchUp?: boolean }) {
  const c: LiveChange = { ...change, catchUp: change.catchUp ?? false }
  if (c.type === 'INSERT' && c.id) markFresh(c.table, c.id)
  pending.push(c)
  if (!scheduled) {
    scheduled = true
    if (typeof requestAnimationFrame === 'function' && typeof document !== 'undefined' && !document.hidden) requestAnimationFrame(flush)
    else setTimeout(flush, 0)
  }
}

/** Everything may have changed (reconnected, tab visible again, back online): every live view reloads once. */
export function emitCatchUp() {
  emitLive({ table: '*', type: '*', id: null, record: null, catchUp: true })
}

/** Local change made by this window (after saving), so other parts of the same page update at once. */
export function emitLocal(table: string, id: string | null = null) {
  emitLive({ table, type: 'UPDATE', id, record: null })
}

// ---------------------------------------------------------------------------
// Newly arrived items (a soft glow for a few seconds)
// ---------------------------------------------------------------------------
const FRESH_MS = 8000
const fresh = new Map<string, number>()
export function markFresh(table: string, id: string) {
  fresh.set(`${table}:${id}`, Date.now())
}
/** True when this row arrived from someone else in the last few seconds. */
export function isFresh(table: string, id: string | null | undefined): boolean {
  if (!id) return false
  const at = fresh.get(`${table}:${id}`)
  if (!at) return false
  if (Date.now() - at > FRESH_MS) {
    fresh.delete(`${table}:${id}`)
    return false
  }
  return true
}
/** Ignore the next INSERT echo of a row this window made itself (no glow for your own new item). */
export function forgetFresh(table: string, id: string) {
  fresh.delete(`${table}:${id}`)
}
