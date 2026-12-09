// @live-exempt the files come from useRecordFiles (src/lib/files.ts), which reloads live; this only signs view links.
/**
 * THE photo and file box, used everywhere files are allowed (see CLAUDE.md →
 * FILE AND PHOTO STORAGE): drag and drop, Take Photo on a phone, several files
 * at once with a progress bar each, photos shrunk in the browser first, a
 * gallery of photos, a list of other files, a photo viewer, Archive.
 *
 * Everything is inside <Can permission={permission}>: view = see the files,
 * edit = add files and archive any of them (people can always archive their own).
 * The database checks the same permission for the record again.
 */
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { toast } from 'sonner'
import Can from '../Can'
import Icon from '../Icon'
import { Modal, narrowInputClass, secondaryButtonClass } from '../form'
import { useAuth } from '../../lib/auth'
import { usePermissions } from '../../lib/permissions'
import { confirmAction } from '../../lib/confirm'
import { ACTION, confirmText } from '../../lib/wording'
import { fileProblem, formatBytes } from '../../lib/fileRules'
import { showDate } from '../../lib/dates'
import { archiveFile, fileLinks, loadFileSettings, openFile, prepareFile, uploadFile, useRecordFiles, type RecordFiles, type StoredFile } from '../../lib/files'
import SearchSelect from '../SearchSelect'
import ModelViewer from './ModelViewer'
import { isModelFile, modelFormat } from '../../lib/buildChecklists'

type Choice = { value: string; label: string }

type Props = {
  recordType: string
  recordId: string
  /** Catalog key: view = see, edit = add and archive. */
  permission: string
  title?: string
  /** False = only show (for example a signed final check). */
  canAdd?: boolean
  /** Why adding is not possible right now (shown instead of the add buttons). */
  lockedNote?: string
  /** Files loaded once by the page and shared by several boxes (with `filter`). */
  store?: RecordFiles
  filter?: (f: StoredFile) => boolean
  /** Saved with new files. */
  machineId?: string | null
  tag?: string | null
  /** Let the person choose the tag (for example a refurbishment stage, before or after). */
  tagChoices?: Choice[]
  tagLabel?: string
  /** Let the person choose the machine (service log). */
  machineChoices?: Choice[]
  /** Show each file's tag / machine under it (when one box shows several). */
  showTag?: boolean
  machineNames?: Map<string, string>
  /** Small: one row of buttons and thumbnails (checklist items). */
  compact?: boolean
  emptyText?: string
}

type Job = { key: string; name: string; phase: 'waiting' | 'preparing' | 'sending' | 'checking' | 'done' | 'failed'; progress: number; error?: string }

const PHASE_TEXT: Record<Job['phase'], string> = {
  waiting: 'Waiting',
  preparing: 'Making the photo smaller',
  sending: 'Sending',
  checking: 'Checking',
  done: 'Added',
  failed: 'Not added',
}
const timeFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Halifax', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })

export default function FilesPanel(props: Props) {
  const { permission } = props
  return (
    <Can permission={permission}>
      <FilesPanelInner {...props} />
    </Can>
  )
}

/* @rendered-inside-can */
function FilesPanelInner({
  recordType,
  recordId,
  permission,
  title,
  canAdd = true,
  lockedNote,
  store,
  filter,
  machineId = null,
  tag = null,
  tagChoices,
  tagLabel = 'Label',
  machineChoices,
  showTag = false,
  machineNames,
  compact = false,
  emptyText,
}: Props) {
  const own = useRecordFiles(recordType, store ? null : recordId)
  const data = store ?? own
  const files = useMemo(() => (filter ? data.files.filter(filter) : data.files), [data.files, filter])
  const photos = files.filter((f) => f.is_photo || f.content_type.startsWith('image/'))
  const others = files.filter((f) => !photos.includes(f))
  const { can } = usePermissions()
  const { session } = useAuth()
  const me = session?.user.email?.toLowerCase() ?? ''
  const canEdit = can(permission, 'edit')

  // ---- view links for the photos shown ----
  const [links, setLinks] = useState<Record<string, string>>({})
  const photoIds = photos.map((p) => p.id).join(',')
  useEffect(() => {
    if (!photoIds) return
    let live = true
    const load = () =>
      fileLinks(photoIds.split(','))
        .then((l) => live && setLinks((old) => ({ ...old, ...l })))
        .catch(() => undefined)
    void load()
    // Links last 5 minutes: renew them while the page stays open.
    const t = window.setInterval(load, 4 * 60_000)
    return () => {
      live = false
      window.clearInterval(t)
    }
  }, [photoIds])

  // ---- adding ----
  const [jobs, setJobs] = useState<Job[]>([])
  const [dragging, setDragging] = useState(false)
  const [pickedTag, setPickedTag] = useState(tagChoices?.[0]?.value ?? '')
  const [pickedMachine, setPickedMachine] = useState('')
  const busy = jobs.some((j) => j.phase !== 'done' && j.phase !== 'failed')
  const photoInput = useRef<HTMLInputElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const inputId = `files-${recordType}-${recordId}-${tag ?? ''}-${machineId ?? ''}`

  const setJob = (key: string, patch: Partial<Job>) => setJobs((list) => list.map((j) => (j.key === key ? { ...j, ...patch } : j)))

  async function addFiles(list: FileList | File[] | null) {
    const chosen = Array.from(list ?? [])
    if (chosen.length === 0) return
    if (!navigator.onLine) return toast.error('Photos and files need an internet connection. Try again when the connection is back.')
    const settings = await loadFileSettings()
    const queued: { job: Job; file: File }[] = chosen.map((file, i) => ({ file, job: { key: `${Date.now()}-${i}-${file.name}`, name: file.name, phase: 'waiting', progress: 0 } }))
    setJobs((old) => [...old.filter((j) => j.phase !== 'done'), ...queued.map((q) => q.job)])
    const target = {
      recordType,
      recordId,
      machineId: machineChoices ? pickedMachine || null : machineId,
      tag: tagChoices ? pickedTag || null : tag,
    }
    // Two at a time: quick on a computer, gentle on a phone connection.
    let next = 0
    const worker = async () => {
      while (next < queued.length) {
        const { file, job } = queued[next++]
        try {
          setJob(job.key, { phase: 'preparing' })
          const prepared = await prepareFile(file, settings)
          const problem = fileProblem(file.name, prepared.blob.size, settings.max_file_mb)
          if (problem) throw new Error(problem)
          setJob(job.key, { phase: 'sending', name: prepared.name })
          const saved = await uploadFile(prepared, target, (p) => {
            setJob(job.key, { progress: Math.round(p * 100) })
            if (p >= 1) setJob(job.key, { phase: 'checking' })
          })
          data.add(saved)
          setJob(job.key, { phase: 'done', progress: 100 })
        } catch (e) {
          setJob(job.key, { phase: 'failed', error: (e as Error).message })
        }
      }
    }
    await Promise.all([worker(), worker()])
    data.reload()
  }

  function onDrop(e: DragEvent) {
    e.preventDefault()
    setDragging(false)
    if (canAdd && canEdit) void addFiles(e.dataTransfer.files)
  }

  // ---- viewer and archive ----
  const [viewing, setViewing] = useState<number | null>(null)
  // 0073: STL / OBJ / GLB / GLTF / STEP files open in the 3D viewer.
  const [model, setModel] = useState<StoredFile | null>(null)
  async function archive(f: StoredFile) {
    if (!(await confirmAction(confirmText.archive(`“${f.name}”`), { confirmLabel: ACTION.archive, danger: true }))) return
    const problem = await archiveFile(f.id)
    if (problem) return toast.error(problem)
    toast.success('File archived.')
    setViewing(null)
    data.reload()
  }
  const mayArchive = (f: StoredFile) => canEdit || (f.uploaded_by ?? '') === me
  const open = (f: StoredFile, download = false) => openFile(f.id, download).catch((e: Error) => toast.error(e.message))
  const caption = (f: StoredFile) =>
    [showTag && f.tag ? (tagChoices?.find((c) => c.value === f.tag)?.label ?? (/^\d{4}-\d{2}-\d{2}$/.test(f.tag) ? showDate(f.tag) : f.tag)) : null, showTag && f.machine_id ? machineNames?.get(f.machine_id) : null]
      .filter(Boolean)
      .join(' · ')

  const addControls = (
    <Can permission={permission} level="edit">
      {canAdd ? (
        <div className={compact ? 'flex flex-wrap items-center gap-2' : 'space-y-2'}>
          {!compact && (tagChoices || machineChoices) && (
            <div className="flex flex-wrap gap-3">
              {tagChoices && (
                <label className="flex items-center gap-2 text-sm">
                  <span className="text-slate-600">{tagLabel}</span>
                  <SearchSelect className={`${narrowInputClass} py-1`} value={pickedTag} onChange={(e) => setPickedTag(e.target.value)}>
                    {tagChoices.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </SearchSelect>
                </label>
              )}
              {machineChoices && machineChoices.length > 0 && (
                <label className="flex items-center gap-2 text-sm">
                  <span className="text-slate-600">Machine</span>
                  <SearchSelect className={`${narrowInputClass} py-1`} value={pickedMachine} onChange={(e) => setPickedMachine(e.target.value)}>
                    <option value="">No particular machine</option>
                    {machineChoices.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </SearchSelect>
                </label>
              )}
            </div>
          )}
          <div
            className={
              compact
                ? 'flex flex-wrap gap-2'
                : `flex flex-col items-center gap-2 rounded-lg border-2 border-dashed px-3 py-4 text-center text-sm sm:flex-row sm:justify-center ${dragging ? 'border-blue-500 bg-blue-50' : 'border-slate-300'}`
            }
            onDragOver={(e) => {
              e.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            {!compact && <span className="hidden text-slate-500 sm:inline">Drag photos or files here, or</span>}
            <button type="button" className={`${secondaryButtonClass} inline-flex items-center gap-1.5 ${compact ? 'px-2 py-1 text-xs' : ''}`} onClick={() => photoInput.current?.click()} disabled={busy}>
              <Icon name="camera" className="h-4 w-4" /> Take Photo
            </button>
            <button type="button" className={`${secondaryButtonClass} inline-flex items-center gap-1.5 ${compact ? 'px-2 py-1 text-xs' : ''}`} onClick={() => fileInput.current?.click()} disabled={busy}>
              <Icon name="upload" className="h-4 w-4" /> Choose Files
            </button>
            <input
              ref={photoInput}
              id={`${inputId}-photo`}
              type="file"
              accept="image/*"
              capture="environment"
              multiple
              className="hidden"
              aria-label="Take a photo"
              onChange={(e) => {
                void addFiles(e.target.files)
                e.target.value = ''
              }}
            />
            <input
              ref={fileInput}
              id={`${inputId}-file`}
              type="file"
              multiple
              className="hidden"
              aria-label="Choose photos or files"
              onChange={(e) => {
                void addFiles(e.target.files)
                e.target.value = ''
              }}
            />
          </div>
        </div>
      ) : (
        lockedNote && <p className="text-xs text-slate-500">{lockedNote}</p>
      )}
    </Can>
  )

  return (
    <div className={compact ? 'mt-1 space-y-1.5' : 'space-y-3'} data-print-section={title}>
      {title && <h3 className="text-sm font-semibold">{title}</h3>}
      {addControls}

      {jobs.length > 0 && (
        <ul className="space-y-1.5" aria-live="polite">
          {jobs.map((j) => (
            <li key={j.key} className="rounded-md bg-slate-50 px-2 py-1.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate font-medium">{j.name}</span>
                <span className={`shrink-0 ${j.phase === 'failed' ? 'text-red-700' : j.phase === 'done' ? 'text-green-700' : 'text-slate-500'}`}>
                  {PHASE_TEXT[j.phase]}
                  {j.phase === 'sending' ? ` ${j.progress}%` : ''}
                </span>
              </div>
              {j.phase !== 'failed' && j.phase !== 'done' && (
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-200" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={j.progress} aria-label={`${j.name}: ${PHASE_TEXT[j.phase]}`}>
                  <div className="h-full rounded-full bg-blue-600 transition-[width]" style={{ width: `${j.phase === 'preparing' || j.phase === 'waiting' ? 3 : Math.max(j.progress, 3)}%` }} />
                </div>
              )}
              {j.error && <p className="mt-0.5 text-red-700">{j.error}</p>}
            </li>
          ))}
          {!busy && (
            <li>
              <button type="button" className="text-xs text-slate-500 underline" onClick={() => setJobs([])}>
                Clear This List
              </button>
            </li>
          )}
        </ul>
      )}

      {data.error && <p className="text-xs text-red-700">The files could not be loaded: {data.error}</p>}
      {!data.loading && files.length === 0 && !compact && <p className="text-sm text-slate-500">{emptyText ?? 'No photos or files yet.'}</p>}

      {photos.length > 0 && (
        <ul className={`grid gap-2 ${compact ? '[grid-template-columns:repeat(auto-fill,minmax(3.5rem,1fr))]' : '[grid-template-columns:repeat(auto-fill,minmax(min(100%,5.5rem),1fr))]'}`}>
          {photos.map((p, i) => (
            <li key={p.id} className="min-w-0">
              <button
                type="button"
                className="block aspect-square w-full overflow-hidden rounded-md border border-slate-200 bg-slate-100"
                onClick={() => setViewing(i)}
                aria-label={`Open photo ${p.name}`}
                data-print="keep"
              >
                {links[p.id] ? (
                  <img src={links[p.id]} alt={p.name} loading="lazy" className="h-full w-full object-cover" />
                ) : (
                  <span className="flex h-full items-center justify-center text-slate-400">
                    <Icon name="image" className="h-5 w-5" />
                  </span>
                )}
              </button>
              {!compact && caption(p) && <p className="mt-0.5 truncate text-[0.6875rem] text-slate-500">{caption(p)}</p>}
            </li>
          ))}
        </ul>
      )}

      {others.length > 0 && (
        <ul className="divide-y divide-slate-100 rounded-md border border-slate-200 text-sm">
          {others.map((f) => (
            <li key={f.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <Icon name="file" className="h-4 w-4 shrink-0 text-slate-500" />
              <button type="button" className="min-w-0 flex-1 truncate text-left font-medium underline" onClick={() => open(f)}>
                {f.name}
              </button>
              <span className="text-xs text-slate-500">
                {formatBytes(f.size_bytes)} · {f.uploaded_by_name ?? 'unknown'} · {timeFmt.format(new Date(f.created_at))}
                {caption(f) && ` · ${caption(f)}`}
              </span>
              <span className="flex gap-3 text-xs print:hidden">
                {isModelFile(f.name) && (
                  <button type="button" className="underline" onClick={() => setModel(f)} title={modelFormat(f.name) === 'step' ? 'STEP files are converted in the browser first' : undefined}>
                    View in 3D
                  </button>
                )}
                <button type="button" className="underline" onClick={() => open(f, true)}>
                  Download
                </button>
                {mayArchive(f) && (
                  <button type="button" className="text-red-700 underline" onClick={() => archive(f)}>
                    {ACTION.archive}
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {model && <ModelViewer fileId={model.id} name={model.name} size={model.size_bytes} onClose={() => setModel(null)} />}

      {viewing !== null && photos[viewing] && (
        <PhotoViewer
          photos={photos}
          index={viewing}
          links={links}
          onIndex={setViewing}
          onClose={() => setViewing(null)}
          onOpen={open}
          onArchive={archive}
          mayArchive={mayArchive}
          caption={caption}
        />
      )}
    </div>
  )
}

/* @rendered-inside-can */
function PhotoViewer({
  photos,
  index,
  links,
  onIndex,
  onClose,
  onOpen,
  onArchive,
  mayArchive,
  caption,
}: {
  photos: StoredFile[]
  index: number
  links: Record<string, string>
  onIndex: (i: number) => void
  onClose: () => void
  onOpen: (f: StoredFile, download?: boolean) => void
  onArchive: (f: StoredFile) => void
  mayArchive: (f: StoredFile) => boolean
  caption: (f: StoredFile) => string
}) {
  const p = photos[index]
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft' && index > 0) onIndex(index - 1)
      if (e.key === 'ArrowRight' && index < photos.length - 1) onIndex(index + 1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [index, photos.length, onIndex])
  return (
    <Modal
      title={p.name}
      onClose={onClose}
      wide
      footer={
        <>
          {mayArchive(p) && (
            <button type="button" className={`${secondaryButtonClass} text-red-700`} onClick={() => onArchive(p)}>
              {ACTION.archive}
            </button>
          )}
          <button type="button" className={secondaryButtonClass} onClick={() => onOpen(p, true)}>
            Download
          </button>
          <button type="button" className={secondaryButtonClass} onClick={onClose}>
            {ACTION.close}
          </button>
        </>
      }
    >
      <div className="flex items-center gap-2">
        <button type="button" className={`${secondaryButtonClass} px-2`} disabled={index === 0} onClick={() => onIndex(index - 1)} aria-label="Previous photo">
          ←
        </button>
        <div className="flex min-h-[40vh] min-w-0 flex-1 items-center justify-center rounded-md bg-slate-900">
          {links[p.id] ? <img src={links[p.id]} alt={p.name} className="max-h-[65vh] max-w-full object-contain" /> : <span className="text-sm text-slate-300">Loading…</span>}
        </div>
        <button type="button" className={`${secondaryButtonClass} px-2`} disabled={index >= photos.length - 1} onClick={() => onIndex(index + 1)} aria-label="Next photo">
          →
        </button>
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Photo {index + 1} of {photos.length} · {formatBytes(p.size_bytes)}
        {p.width && p.height ? ` · ${p.width} × ${p.height}` : ''} · added by {p.uploaded_by_name ?? 'unknown'} on {timeFmt.format(new Date(p.created_at))}
        {caption(p) && ` · ${caption(p)}`}
      </p>
    </Modal>
  )
}
