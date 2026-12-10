/**
 * Photos and files (Cloudflare R2, see CLAUDE.md → FILE AND PHOTO STORAGE).
 *
 * - Photos are shrunk in the browser first (long side about 1600 px, about
 *   300 KB, location data removed), other files keep their size up to the
 *   limit set in Admin → File Storage.
 * - The Edge Function "files" checks permission with the database and hands
 *   out signed links: an upload link (the browser sends the file straight to
 *   R2, with a progress bar) and 5-minute view links.
 * - The database (table `files`) only holds the details.
 */
import { onLive } from './live'
import { useCallback, useEffect, useState } from 'react'
import { callFunction } from './edgeFunction'
import { supabase } from './supabase'
import { DEFAULT_FILE_SETTINGS, fitWithin, isShrinkablePhoto, photoName, QUALITY_STEPS, type FileSettings } from './fileRules'

export type StoredFile = {
  id: string
  record_type: string
  record_id: string
  machine_id: string | null
  tag: string | null
  name: string
  content_type: string
  size_bytes: number
  is_photo: boolean
  width: number | null
  height: number | null
  uploaded_by: string | null
  uploaded_by_name: string | null
  created_at: string
  archived: boolean
  archived_at: string | null
  archived_by: string | null
}

const FILE_COLUMNS =
  'id, record_type, record_id, machine_id, tag, name, content_type, size_bytes, is_photo, width, height, uploaded_by, uploaded_by_name, created_at, archived, archived_at, archived_by'

let settingsCache: Promise<FileSettings> | null = null
/** Upload limits (Admin → File Storage), loaded once per visit. */
export function loadFileSettings(fresh = false): Promise<FileSettings> {
  if (!supabase) return Promise.resolve(DEFAULT_FILE_SETTINGS)
  if (!settingsCache || fresh) {
    settingsCache = Promise.resolve(supabase.rpc('file_settings')).then(({ data, error }) =>
      error || !data ? DEFAULT_FILE_SETTINGS : { ...DEFAULT_FILE_SETTINGS, ...(data as Partial<FileSettings>) },
    )
  }
  return settingsCache
}

// ---------------------------------------------------------------------------
// Photos: shrink in the browser
// ---------------------------------------------------------------------------
export type Decoded = { source: CanvasImageSource; width: number; height: number; close: () => void }

export async function decodeImage(file: Blob): Promise<Decoded | null> {
  try {
    // imageOrientation: photos taken sideways on a phone come out the right way up.
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' })
    return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() }
  } catch {
    // Safari decodes HEIC through <img> but not always through createImageBitmap.
    const url = URL.createObjectURL(file)
    try {
      const img = new Image()
      img.decoding = 'async'
      img.src = url
      await img.decode()
      return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) }
    } catch {
      URL.revokeObjectURL(url)
      return null
    }
  }
}

function canvasBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', quality))
}

export type Prepared = {
  blob: Blob
  name: string
  type: string
  isPhoto: boolean
  width: number | null
  height: number | null
  originalSize: number
}

/**
 * A photo shrunk to about `photo_long_side` px and `photo_target_kb` KB as a
 * JPEG (EXIF location data is not copied). Anything that is not a photo, or a
 * picture the browser cannot read, is sent as it is.
 */
export async function prepareFile(file: File, settings: FileSettings): Promise<Prepared> {
  const asIs: Prepared = { blob: file, name: file.name, type: file.type || 'application/octet-stream', isPhoto: false, width: null, height: null, originalSize: file.size }
  if (!isShrinkablePhoto(file.type, file.name)) return asIs
  const img = await decodeImage(file)
  if (!img) return asIs
  try {
    const target = settings.photo_target_kb * 1024
    let size = fitWithin(img.width, img.height, settings.photo_long_side)
    let best: Blob | null = null
    // Lower the quality step by step; if even the lowest is too big, draw it a little smaller.
    for (let round = 0; round < 4; round++) {
      const canvas = document.createElement('canvas')
      canvas.width = size.width
      canvas.height = size.height
      const ctx = canvas.getContext('2d')
      if (!ctx) return asIs
      ctx.fillStyle = '#ffffff' // transparent PNGs get white paper, not black
      ctx.fillRect(0, 0, size.width, size.height)
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(img.source, 0, 0, size.width, size.height)
      for (const q of QUALITY_STEPS) {
        const b = await canvasBlob(canvas, q)
        if (!b) break
        best = b
        if (b.size <= target) break
      }
      canvas.width = 0
      if (best && best.size <= target) break
      size = { width: Math.round(size.width * 0.8), height: Math.round(size.height * 0.8) }
    }
    if (!best) return asIs
    // A small JPEG that was already fine: keep the original only if it is smaller and not too large.
    if (/jpe?g/i.test(file.type) && file.size <= best.size && img.width <= settings.photo_long_side && img.height <= settings.photo_long_side) {
      return { ...asIs, isPhoto: true, width: img.width, height: img.height }
    }
    return { blob: best, name: photoName(file.name), type: 'image/jpeg', isPhoto: true, width: size.width, height: size.height, originalSize: file.size }
  } finally {
    img.close()
  }
}

// ---------------------------------------------------------------------------
// Upload: begin → send to R2 with progress → finish
// ---------------------------------------------------------------------------
export type UploadTarget = { recordType: string; recordId: string; machineId?: string | null; tag?: string | null }

function putWithProgress(url: string, blob: Blob, type: string, onProgress: (fraction: number) => void, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    xhr.setRequestHeader('Content-Type', type)
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total)
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`The storage service answered ${xhr.status}.`)))
    xhr.onerror = () =>
      reject(new Error('The file could not be sent. Check the internet connection. If this keeps happening, an administrator should check the bucket’s CORS policy (Admin → File Storage).'))
    xhr.onabort = () => reject(new Error('Upload cancelled.'))
    signal?.addEventListener('abort', () => xhr.abort())
    xhr.send(blob)
  })
}

/** Sends one prepared file. Returns the saved file, or throws with a message in plain words. */
export async function uploadFile(prepared: Prepared, target: UploadTarget, onProgress: (fraction: number) => void, signal?: AbortSignal): Promise<StoredFile> {
  const begin = await callFunction<{ file_id: string; upload_url: string }>('files', {
    action: 'begin',
    record_type: target.recordType,
    record_id: target.recordId,
    machine_id: target.machineId ?? null,
    tag: target.tag ?? null,
    name: prepared.name,
    size: prepared.blob.size,
    content_type: prepared.type,
    is_photo: prepared.isPhoto,
    width: prepared.width,
    height: prepared.height,
    original_size: prepared.originalSize,
  })
  if (!begin.ok) throw new Error(begin.message)
  try {
    await putWithProgress(begin.data.upload_url, prepared.blob, prepared.type, onProgress, signal)
  } catch (e) {
    void callFunction('files', { action: 'cancel', file_id: begin.data.file_id })
    throw e
  }
  const finish = await callFunction<{ file: StoredFile }>('files', { action: 'finish', file_id: begin.data.file_id })
  if (!finish.ok) throw new Error(finish.message)
  return finish.data.file
}

// ---------------------------------------------------------------------------
// Signed view links (5 minutes; reused until 1 minute before they end)
// ---------------------------------------------------------------------------
const linkCache = new Map<string, { url: string; until: number }>()

async function requestLinks(ids: string[], download: boolean): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (let i = 0; i < ids.length; i += 100) {
    const r = await callFunction<{ links: Record<string, string>; expires_in: number }>('files', { action: 'links', ids: ids.slice(i, i + 100), download })
    if (!r.ok) throw new Error(r.message)
    const until = Date.now() + (r.data.expires_in - 60) * 1000
    for (const [id, url] of Object.entries(r.data.links)) {
      out[id] = url
      if (!download) linkCache.set(id, { url, until })
    }
  }
  return out
}

// Boxes that ask within the same moment (a checklist with many items) share one request.
let batch: { ids: Set<string>; promise: Promise<Record<string, string>> } | null = null
function batchedLinks(ids: string[]): Promise<Record<string, string>> {
  if (!batch) {
    const current: { ids: Set<string>; promise: Promise<Record<string, string>> } = { ids: new Set(), promise: Promise.resolve({}) }
    current.promise = new Promise((resolve, reject) =>
      window.setTimeout(() => {
        batch = null
        requestLinks([...current.ids], false).then(resolve, reject)
      }, 30),
    )
    batch = current
  }
  ids.forEach((id) => batch!.ids.add(id))
  return batch.promise
}

/** Short-lived links for these files (only those the person may see come back). */
export async function fileLinks(ids: string[], download = false): Promise<Record<string, string>> {
  if (download) return requestLinks(ids, true)
  const now = Date.now()
  const out: Record<string, string> = {}
  const missing: string[] = []
  for (const id of ids) {
    const hit = linkCache.get(id)
    if (hit && hit.until > now) out[id] = hit.url
    else missing.push(id)
  }
  if (missing.length) {
    const got = await batchedLinks(missing)
    for (const id of missing) if (got[id]) out[id] = got[id]
  }
  return out
}

/** Opens a file in a new tab, or downloads it. */
export async function openFile(id: string, download = false): Promise<void> {
  // Open the tab first (a tab opened after waiting is blocked as a pop-up on phones).
  const tab = download ? null : window.open('', '_blank')
  try {
    const url = (await fileLinks([id], download))[id]
    if (!url) throw new Error('This file is no longer available.')
    if (tab) tab.location.href = url
    else window.location.href = url
  } catch (e) {
    tab?.close()
    throw e
  }
}

export async function archiveFile(id: string, archived = true): Promise<string | null> {
  if (!supabase) return 'The app is not connected to the database.'
  const { error } = await supabase.rpc('archive_file', { p_id: id, p_archived: archived })
  return error ? error.message : null
}

// ---------------------------------------------------------------------------
// Files of one record
// ---------------------------------------------------------------------------
export type RecordFiles = {
  files: StoredFile[]
  loading: boolean
  error: string | null
  reload: () => void
  add: (f: StoredFile) => void
}

/**
 * The files of one record, or of several records of one kind loaded at once
 * (for example every item of a final check; each box then filters its own).
 */
export function useRecordFiles(recordType: string, recordId: string | string[] | null | undefined, withArchived = false): RecordFiles {
  const key = Array.isArray(recordId) ? recordId.join(',') : (recordId ?? '')
  const [files, setFiles] = useState<StoredFile[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!supabase || !key) return
    let live = true
    const ids = key.split(',')
    let q = supabase.from('files').select(FILE_COLUMNS).eq('record_type', recordType)
    q = ids.length === 1 ? q.eq('record_id', ids[0]) : q.in('record_id', ids)
    if (!withArchived) q = q.eq('archived', false)
    q.order('created_at').then(({ data, error: e }) => {
      if (!live) return
      setFiles((data as StoredFile[] | null) ?? [])
      setError(e ? e.message : null)
      setLoading(false)
    })
    return () => {
      live = false
    }
  }, [recordType, key, withArchived, tick])
  // Live: files added or archived by someone else on this record (or these records).
  useEffect(() => {
    if (!key) return
    const ids = new Set(key.split(','))
    let t: ReturnType<typeof setTimeout> | undefined
    const stop = onLive(['files'], (changes) => {
      const mine = changes.some(
        (c) => c.catchUp || !c.record || (c.record.record_type === recordType && ids.has(String(c.record.record_id))),
      )
      if (!mine) return
      clearTimeout(t)
      t = setTimeout(() => setTick((n) => n + 1), 300)
    })
    return () => {
      clearTimeout(t)
      stop()
    }
  }, [recordType, key])
  const reload = useCallback(() => setTick((t) => t + 1), [])
  const add = useCallback((f: StoredFile) => setFiles((list) => (list.some((x) => x.id === f.id) ? list : [...list, f])), [])
  return { files, loading, error, reload, add }
}

/**
 * Files picked by id (0073: the reference pictures, drawings and 3D files a
 * card checklist got from its build checklist template). Archived files stay
 * readable so a checklist in progress keeps what it was given.
 */
export function useFilesByIds(ids: string[]): RecordFiles {
  const key = [...new Set(ids)].sort().join(',')
  const [files, setFiles] = useState<StoredFile[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!supabase || !key) {
      setFiles([])
      setLoading(false)
      return
    }
    let live = true
    supabase
      .from('files')
      .select(FILE_COLUMNS)
      .in('id', key.split(','))
      .order('created_at')
      .then(({ data, error: e }) => {
        if (!live) return
        setFiles((data as StoredFile[] | null) ?? [])
        setError(e ? e.message : null)
        setLoading(false)
      })
    return () => {
      live = false
    }
  }, [key, tick])
  const reload = useCallback(() => setTick((t) => t + 1), [])
  const add = useCallback((f: StoredFile) => setFiles((list) => (list.some((x) => x.id === f.id) ? list : [...list, f])), [])
  return { files, loading, error, reload, add }
}
