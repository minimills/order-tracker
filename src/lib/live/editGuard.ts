// Edit forms (CLAUDE.md → LIVE UPDATES): never overwrite what someone is typing.
// - While the form has unsaved changes and another person saves the same record,
//   a small notice says who ("Ann Lee updated this – Review Changes") instead of
//   replacing the person's input.
// - Before saving, the last hand-made change of the record (record_changes,
//   server time) is compared with the one the form was loaded with; if someone
//   saved in between, the person chooses which version to keep.
import { useCallback, useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { formatDistanceToNowStrict } from 'date-fns'
import { chooseAction } from '../confirm'
import { ACTION, LIVE } from '../wording'
import { onLive } from './bus'
import { showChangedNotice, whoChanged } from './notice'

export type EditGuard = {
  /** Call first in the save function: true = go ahead; false = stop (cancelled, or their version was loaded). */
  beforeSave: () => Promise<boolean>
  /** Call after saving when the form does not load the record again. */
  saved: () => void
}

/**
 * `table` / `id`: the record being edited (a table with the record_changes
 * trigger of migration 0072). `loaded`: any value that changes when the form
 * loads the record again. `dirty`: the form has unsaved changes. `reload`:
 * loads their version into the form (when the person chooses it).
 */
export function useEditGuard(opts: {
  table: string
  id: string | null | undefined
  loaded: unknown
  dirty: boolean
  reload: () => unknown
  what?: string
}): EditGuard {
  const { table, id, loaded, what } = opts
  const baseline = useRef<string | null | undefined>(undefined)
  const reloadRef = useRef(opts.reload)
  const dirtyRef = useRef(opts.dirty)
  useEffect(() => {
    reloadRef.current = opts.reload
    dirtyRef.current = opts.dirty
  })
  const fetchBaseline = useCallback(async () => {
    if (!id) return
    baseline.current = (await whoChanged(table, id))?.at ?? null
  }, [table, id])
  useEffect(() => {
    if (loaded === undefined || loaded === null) return
    // The page may reload the record in the background while the person is typing
    // (the live list behind the form). That must not move the baseline, or the
    // other person's change would never be noticed: only a clean form takes the
    // new version as its starting point (their version is taken in reload / beforeSave).
    if (dirtyRef.current && baseline.current !== undefined) return
    void fetchBaseline()
  }, [loaded, fetchBaseline])

  // Someone else saved this record while it has unsaved changes here: the notice.
  useEffect(() => {
    if (!id) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = onLive([table], (changes) => {
      if (!changes.some((c) => !c.catchUp && c.table === table && c.id === id)) return
      clearTimeout(timer)
      // A moment later, so this window's own save (which refreshes the baseline) is not reported.
      timer = setTimeout(async () => {
        if (!dirtyRef.current) return
        const now = await whoChanged(table, id)
        if (!now?.at || now.at === baseline.current) return
        // This person's own changes (this window or another) are never reported as a conflict.
        if (now.mine) {
          baseline.current = now.at
          return
        }
        showChangedNotice(now.name, what, async () => {
          baseline.current = now.at
          await reloadRef.current()
        })
      }, 1200)
    })
    return () => {
      clearTimeout(timer)
      stop()
    }
  }, [table, id, what])

  const beforeSave = useCallback(async () => {
    if (!id || baseline.current === undefined) return true
    const now = await whoChanged(table, id)
    if (!now?.at || now.at === baseline.current) return true
    if (now.mine) {
      baseline.current = now.at
      return true
    }
    if (baseline.current && new Date(now.at) <= new Date(baseline.current)) return true
    const when = `${formatDistanceToNowStrict(new Date(now.at))} ago`
    const pick = await chooseAction(
      LIVE.conflictQuestion(now.name, when),
      [
        { value: 'theirs', label: ACTION.useTheirVersion },
        { value: 'mine', label: ACTION.keepMyChanges, primary: true },
      ],
      { title: LIVE.conflictTitle },
    )
    if (pick === 'mine') {
      baseline.current = now.at
      return true
    }
    if (pick === 'theirs') {
      baseline.current = now.at
      await reloadRef.current()
      toast.info(LIVE.loadedTheirs)
    }
    return false
  }, [table, id])

  const saved = useCallback(() => {
    void fetchBaseline()
  }, [fetchBaseline])
  return { beforeSave, saved }
}
