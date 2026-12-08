// Settings forms that are loaded once and saved with a button (CLAUDE.md → LIVE UPDATES).
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLiveReload } from './index'

/**
 * Loads a form's values, keeps a copy of what was loaded, and reloads it live
 * when someone else saves – silently while the form is unchanged, otherwise
 * with the notice "<name> updated this – Review Changes" (their version only
 * replaces the person's edits when they choose it).
 *
 *   const live = useLiveForm(['app_settings'], f, () => loadSetting(…), setF, 'Order defaults')
 *   …after saving: live.saved(f)
 */
export function useLiveForm<T>(
  sources: readonly string[],
  form: T | null | undefined,
  load: () => Promise<T | null | undefined>,
  setForm: (value: T) => void,
  what?: string,
) {
  const [loadedJson, setLoadedJson] = useState<string | null>(null)
  const loadRef = useRef(load)
  const setRef = useRef(setForm)
  useEffect(() => {
    loadRef.current = load
    setRef.current = setForm
  })
  const reload = useCallback(async () => {
    const v = await loadRef.current()
    if (v === null || v === undefined) return
    setLoadedJson(JSON.stringify(v))
    setRef.current(v)
  }, [])
  useEffect(() => {
    void reload()
  }, [reload])
  const dirty = loadedJson !== null && form !== null && form !== undefined && JSON.stringify(form) !== loadedJson
  useLiveReload(sources, reload, { dirty, what })
  return {
    dirty,
    reload,
    /** After saving: these values are now the saved ones (so the echo of this save is not a "change by someone"). */
    saved: (value: T) => setLoadedJson(JSON.stringify(value)),
  }
}
