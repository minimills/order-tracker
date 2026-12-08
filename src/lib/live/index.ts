// Live updates: the shared data layer every page uses (CLAUDE.md → LIVE UPDATES).
//
//   useLiveReload(['order_summary', 'payments'], load)       reload a page's own load() in the background
//   useLiveReload([...], load, { dirty })                     …but never over unsaved edits (shows a notice)
//   const v = useLiveVersion(['notices'])                     a number that changes; put it in an effect's deps
//   useLiveQuery(['option_lists', name], ['option_lists'], fn) TanStack Query, shared cache, refreshed live
//   liveNewClass('customers', id)                              soft glow on a newly arrived row
//   useLiveStatus()                                            'live' | 'connecting' | 'reconnecting' | 'offline'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { keepPreviousData, QueryClient, useQuery, type QueryKey } from '@tanstack/react-query'
import { isFresh, onLive, tablesFor, type LiveChange } from './bus'
import { showLiveNotice } from './notice'

export { emitLive, emitCatchUp, emitLocal, isFresh, markFresh, onLive, tablesFor } from './bus'
export type { LiveChange } from './bus'
export { useEditGuard, type EditGuard } from './editGuard'
export { useLiveForm } from './form'
export { whoChanged } from './notice'

/** THE query cache. Queries carry meta.tables (the live tables they depend on); LiveProvider refreshes them. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Live changes refresh the cache; no need to re-ask on every mount or focus.
      staleTime: 5 * 60_000,
      gcTime: 30 * 60_000,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      placeholderData: keepPreviousData,
      retry: 1,
    },
  },
})

// While Realtime is down nothing reloads on its own; LiveProvider catches up once it is back.
let hidden = typeof document !== 'undefined' ? document.hidden : false
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => (hidden = document.hidden))

/**
 * Runs `load` again (in the background, a moment after the last change) whenever
 * a table it depends on changes. `sources` = the tables, views and database
 * functions the page reads (resolved to live tables by the generated map).
 * The page's own state (scroll, filters, selection, open windows) is untouched:
 * load() only replaces the data once the answer is there.
 *
 * `dirty`: true while the person has unsaved edits that load() would overwrite.
 * Then nothing is replaced; a small notice says who changed it, with Review
 * Changes (load their version) – the reload waits until then or until the edits
 * are saved / dropped (dirty false).
 */
export function useLiveReload(
  sources: readonly string[],
  load: () => unknown,
  options: {
    dirty?: boolean
    enabled?: boolean
    what?: string
    delay?: number
    /** The record being edited: while dirty, only a change to THIS record shows the notice (others wait quietly). */
    record?: { table: string; id: string | null | undefined }
  } = {},
) {
  const { dirty = false, enabled = true, what, delay = 300 } = options
  const recordRef = useRef(options.record)
  const loadRef = useRef(load)
  const dirtyRef = useRef(dirty)
  const pendingWhileDirty = useRef<LiveChange[] | null>(null)
  useEffect(() => {
    loadRef.current = load
    dirtyRef.current = dirty
    recordRef.current = options.record
  })
  const key = sources.join('|')
  useEffect(() => {
    if (!enabled) return
    let timer: number | undefined
    let first = 0
    let batch: LiveChange[] = []
    const run = () => {
      timer = undefined
      first = 0
      const changes = batch
      batch = []
      // Checked after the short pause, so the echo of this window's own save (which
      // marks the form as saved a moment later) is not taken for someone else's change.
      if (dirtyRef.current) {
        const had = pendingWhileDirty.current
        pendingWhileDirty.current = [...(had ?? []), ...changes]
        const rec = recordRef.current
        const mine = changes.filter((c) => !c.catchUp && (!rec || (c.table === rec.table && (!c.id || c.id === rec.id))))
        if (mine.length)
          showLiveNotice(mine, what, () => {
            pendingWhileDirty.current = null
            runLive(loadRef.current)
          })
        return
      }
      runLive(loadRef.current)
    }
    const stop = onLive(key.split('|').filter(Boolean), (changes) => {
      batch.push(...changes)
      const now = Date.now()
      if (!first) first = now
      window.clearTimeout(timer)
      // Trailing reload, but never more than ~1.5 s after the first change of a burst.
      timer = window.setTimeout(run, dirtyRef.current ? Math.max(delay, 1200) : now - first > 1200 ? 0 : delay)
    })
    return () => {
      stop()
      window.clearTimeout(timer)
    }
  }, [key, enabled, what, delay])
  // Edits saved or dropped: apply what came in meanwhile.
  useEffect(() => {
    if (!dirty && pendingWhileDirty.current) {
      pendingWhileDirty.current = null
      runLive(loadRef.current)
    }
  }, [dirty])
}

let liveRun = false
function runLive(fn: () => unknown) {
  liveRun = true
  try {
    void fn()
  } finally {
    liveRun = false
  }
}
/**
 * True while a load() runs because of a live change (only during its first,
 * synchronous part): pages skip their "Loading…" state then, so nothing flickers.
 *   if (!isLiveReload()) setLoading(true)
 */
export function isLiveReload() {
  return liveRun
}

/** A number that changes (a moment after) whenever one of the sources changes: add it to an effect's dependencies. */
export function useLiveVersion(sources: readonly string[], options: Parameters<typeof useLiveReload>[2] = {}) {
  const [v, setV] = useState(0)
  useLiveReload(sources, () => setV((n) => n + 1), options)
  return v
}

/**
 * TanStack Query with live refresh: the result is shared by every component
 * asking with the same key, and refreshed in the background when one of the
 * sources changes. The previous data stays on screen while it refreshes.
 */
export function useLiveQuery<T>(
  key: QueryKey,
  sources: readonly string[],
  fn: () => Promise<T>,
  options: { enabled?: boolean; staleTime?: number } = {},
) {
  return useQuery({
    queryKey: key,
    queryFn: fn,
    enabled: options.enabled ?? true,
    staleTime: options.staleTime,
    meta: { tables: [...tablesFor(sources)] },
  })
}

/** Refresh every cached query that depends on these tables now (after this window saved something). */
export function refreshLive(tables: readonly string[]) {
  const set = tablesFor(tables)
  return queryClient.invalidateQueries({
    predicate: (q) => ((q.meta?.tables as string[] | undefined) ?? []).some((t) => set.has(t)),
  })
}

/** The class that gives a row that just arrived a soft glow (see .live-new in index.css). */
export function liveNewClass(table: string, id: string | null | undefined): string {
  return isFresh(table, id) ? 'live-new' : ''
}

// ---------------------------------------------------------------------------
// Connection status (set by LiveProvider)
// ---------------------------------------------------------------------------
export type LiveStatus = 'off' | 'connecting' | 'live' | 'reconnecting' | 'offline'
let status: LiveStatus = 'off'
const statusListeners = new Set<() => void>()
export function setLiveStatus(s: LiveStatus) {
  if (s === status) return
  status = s
  statusListeners.forEach((l) => l())
}
export function getLiveStatus() {
  return status
}
export function useLiveStatus(): LiveStatus {
  return useSyncExternalStore(
    (l) => {
      statusListeners.add(l)
      return () => statusListeners.delete(l)
    },
    () => status,
    () => status,
  )
}

/** True while the tab is hidden (changes are caught up when it comes back). */
export function liveHidden() {
  return hidden
}
