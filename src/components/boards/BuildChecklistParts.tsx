// @permission-scope boards.task.files, boards.task.signoff
// @live-exempt the card window passes the data in (its board reloads live; comparisons reload with useLiveReload in CardDialog).
/**
 * Build checklist parts of the card window (migration 0073, see CLAUDE.md →
 * BUILD CHECKLISTS UPGRADE): an item's details (part or task, quantity, part
 * number, material / finish), its reference pictures, drawings and 3D files
 * from the template, its own photos and files, the side-by-side "Should look
 * like" comparison when finishing, and the sign-off window.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import Can from '../Can'
import Icon from '../Icon'
import { Field, Modal, buttonClass, inputClass, secondaryButtonClass } from '../form'
import FilesPanel from '../files/FilesPanel'
import ModelViewer from '../files/ModelViewer'
import { supabase } from '../../lib/supabase'
import { useAuth } from '../../lib/auth'
import { usePerson } from '../../lib/people'
import { friendlyError } from '../../lib/format'
import { fileLinks, loadFileSettings, openFile, prepareFile, uploadFile, type RecordFiles, type StoredFile } from '../../lib/files'
import { fileProblem, formatBytes } from '../../lib/fileRules'
import { FILE_TAGS, FINISHED_TAG, isModelFile, isPicture, isReference, quantityText } from '../../lib/buildChecklists'
import type { ChecklistItem } from '../../lib/boards'
import { ACTION } from '../../lib/wording'

export type PhotoCompare = {
  id: string
  checklist_item_id: string | null
  checklist_id: string | null
  reference_file_id: string | null
  photo_file_id: string
  note: string | null
  compared_by_name: string | null
  created_at: string
}

const when = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Halifax', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
export const signOffText = (it: Pick<ChecklistItem, 'signoff_name' | 'signoff_at'>) =>
  it.signoff_at ? `Signed off by ${it.signoff_name ?? 'unknown'} on ${when.format(new Date(it.signoff_at))}` : ''

/** Short links for pictures shown as thumbnails (renewed while the window is open). */
function usePictureLinks(ids: string[]) {
  const [links, setLinks] = useState<Record<string, string>>({})
  const key = ids.join(',')
  useEffect(() => {
    if (!key) return
    let live = true
    const load = () =>
      fileLinks(key.split(','))
        .then((l) => live && setLinks((old) => ({ ...old, ...l })))
        .catch(() => undefined)
    void load()
    const t = window.setInterval(load, 4 * 60_000)
    return () => {
      live = false
      window.clearInterval(t)
    }
  }, [key])
  return links
}

/** One line under an item: Part, 4 pcs, part number, material / finish. */
export function ItemDetailsLine({ item }: { item: ChecklistItem }) {
  const qty = quantityText(item.quantity, item.unit)
  if (!item.kind && !qty && !item.part_number && !item.material_notes) return null
  return (
    <Can permission="boards.task.details">
      <span className="block text-xs text-slate-600">
        {item.kind === 'part' && <span className="mr-1.5 rounded bg-slate-100 px-1.5 py-0.5 font-medium text-slate-700">Part</span>}
        {qty && <span className="mr-2">Quantity {qty}</span>}
        {item.part_number && <span className="mr-2">Part number <span className="font-mono">{item.part_number}</span></span>}
        {item.material_notes && <span className="whitespace-pre-line">Material / finish: {item.material_notes}</span>}
      </span>
    </Can>
  )
}

/**
 * Template files of an item or a whole checklist (read only): "Should look
 * like" pictures, drawings and 3D files.
 */
export function TemplateFiles({ ids, store, title }: { ids: string[]; store: RecordFiles; title?: string }) {
  const files = useMemo(() => store.files.filter((f) => ids.includes(f.id)), [store.files, ids])
  const pictures = files.filter((f) => isPicture(f))
  const others = files.filter((f) => !isPicture(f))
  const links = usePictureLinks(pictures.map((p) => p.id))
  const [big, setBig] = useState<StoredFile | null>(null)
  const [model, setModel] = useState<StoredFile | null>(null)
  if (files.length === 0) return null
  const tagLabel = (f: StoredFile) => FILE_TAGS.find((t) => t.value === f.tag)?.label.replace(/ \(.*\)$/, '') ?? ''
  return (
    <Can permission="boards.task.files">
      <div className="space-y-1.5">
        {title && <p className="text-xs font-medium text-slate-600">{title}</p>}
        {pictures.length > 0 && (
          <ul className="flex flex-wrap gap-2">
            {pictures.map((p) => (
              <li key={p.id} className="w-20">
                <button type="button" className="block aspect-square w-full overflow-hidden rounded-md border border-slate-200 bg-slate-100" onClick={() => setBig(p)} aria-label={`Open picture ${p.name}`} data-print="keep">
                  {links[p.id] ? <img src={links[p.id]} alt={p.name} className="h-full w-full object-cover" loading="lazy" /> : <Icon name="image" className="m-auto h-5 w-5 text-slate-400" />}
                </button>
                <span className="block truncate text-[0.6875rem] text-slate-500">{isReference(p) ? 'Should look like' : tagLabel(p) || p.name}</span>
              </li>
            ))}
          </ul>
        )}
        {others.length > 0 && (
          <ul className="space-y-1 text-xs">
            {others.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center gap-x-2">
                <Icon name="file" className="h-3.5 w-3.5 text-slate-500" />
                <span className="min-w-0 truncate font-medium">{f.name}</span>
                <span className="text-slate-500">{formatBytes(f.size_bytes)}</span>
                {isModelFile(f.name) && (
                  <button type="button" className="underline" onClick={() => setModel(f)}>
                    View in 3D
                  </button>
                )}
                {!isModelFile(f.name) && (
                  <button type="button" className="underline" onClick={() => openFile(f.id).catch((e: Error) => toast.error(e.message))}>
                    Open
                  </button>
                )}
                <button type="button" className="underline" onClick={() => openFile(f.id, true).catch((e: Error) => toast.error(e.message))}>
                  Download
                </button>
              </li>
            ))}
          </ul>
        )}
        {big && (
          <Modal
            title={big.name}
            onClose={() => setBig(null)}
            wide
            footer={
              <button type="button" className={secondaryButtonClass} onClick={() => setBig(null)}>
                {ACTION.close}
              </button>
            }
          >
            <div className="flex min-h-[40vh] items-center justify-center rounded-md bg-slate-900">
              {links[big.id] ? <img src={links[big.id]} alt={big.name} className="max-h-[65vh] max-w-full object-contain" /> : <span className="text-sm text-slate-300">Loading…</span>}
            </div>
          </Modal>
        )}
        {model && <ModelViewer fileId={model.id} name={model.name} size={model.size_bytes} onClose={() => setModel(null)} />}
      </div>
    </Can>
  )
}

/** Saved "Should look like" comparisons: the reference and the finished part side by side. */
export function Comparisons({ list, refStore, ownStore }: { list: PhotoCompare[]; refStore: RecordFiles; ownStore: RecordFiles }) {
  const ids = list.flatMap((c) => [c.photo_file_id, c.reference_file_id].filter(Boolean) as string[])
  const links = usePictureLinks(ids)
  if (list.length === 0) return null
  const nameOf = (id: string | null) => (id ? ([...refStore.files, ...ownStore.files].find((f) => f.id === id)?.name ?? 'picture') : '')
  return (
    <Can permission="boards.task.files">
      <ul className="space-y-2">
        {list.map((c) => (
          <li key={c.id} className="rounded-md border border-slate-200 p-2 text-xs">
            <div className="grid grid-cols-2 gap-2">
              {[
                { id: c.reference_file_id, label: 'Should look like' },
                { id: c.photo_file_id, label: 'Finished part' },
              ].map((s) => (
                <figure key={s.label} className="min-w-0">
                  <div className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded bg-slate-100" data-print="keep">
                    {s.id && links[s.id] ? <img src={links[s.id]} alt={`${s.label}: ${nameOf(s.id)}`} className="h-full w-full object-contain" loading="lazy" /> : <span className="text-slate-400">{s.id ? 'Loading…' : 'No reference'}</span>}
                  </div>
                  <figcaption className="mt-0.5 text-slate-500">{s.label}</figcaption>
                </figure>
              ))}
            </div>
            <p className="mt-1 text-slate-500">
              Compared by {c.compared_by_name ?? 'unknown'} on {when.format(new Date(c.created_at))}
              {c.note && ` · ${c.note}`}
            </p>
          </li>
        ))}
      </ul>
    </Can>
  )
}

/** The signed-in person's name (for the sign-off box). */
function useMyName() {
  const { session } = useAuth()
  const email = session?.user.email ?? null
  return usePerson(email)?.name ?? ''
}

type Target = { kind: 'item'; item: ChecklistItem } | { kind: 'list'; id: string; title: string }

/**
 * Finishing with the reference next to the camera: the reference picture on
 * one side, the photo of the finished part on the other, both saved. For an
 * item that needs a sign-off the same window asks for the name.
 */
export function CompareDialog({
  target,
  references,
  then,
  onClose,
  onSaved,
}: {
  target: Target
  references: StoredFile[]
  /** What happens after saving: finish the item, sign it off, or only save the photo. */
  then: 'finish' | 'signoff' | 'save'
  onClose: () => void
  /** Called after everything is saved (the card reloads). */
  onSaved: () => void
}) {
  const meName = useMyName()
  const [refId, setRefId] = useState(references[0]?.id ?? '')
  const [photo, setPhoto] = useState<File | null>(null)
  const [preview, setPreview] = useState('')
  const [note, setNote] = useState('')
  // The person's own name until something else is typed.
  const [typedName, setName] = useState<string | null>(null)
  const name = typedName ?? meName
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(0)
  const camera = useRef<HTMLInputElement>(null)
  const chooser = useRef<HTMLInputElement>(null)
  const links = usePictureLinks(references.map((r) => r.id))
  useEffect(() => {
    if (!photo) return setPreview('')
    const url = URL.createObjectURL(photo)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [photo])

  const label = target.kind === 'item' ? target.item.item_text : target.title
  const finishWord = then === 'signoff' ? 'Sign Off' : then === 'finish' ? 'Finish' : ''

  async function complete() {
    if (!supabase || target.kind !== 'item') return true
    if (then === 'signoff') {
      const { error } = await supabase.rpc('sign_off_checklist_item', { p_item: target.item.id, p_name: name.trim() })
      if (error) {
        toast.error(friendlyError(error))
        return false
      }
    } else if (then === 'finish') {
      const { error } = await supabase.from('board_checklist_items').update({ finished_at: new Date().toISOString() }).eq('id', target.item.id)
      if (error) {
        toast.error(friendlyError(error))
        return false
      }
    }
    return true
  }

  async function save(withPhoto: boolean) {
    if (!supabase) return
    if (then === 'signoff' && !name.trim()) return toast.error('Enter the full name of the person signing off.')
    if (withPhoto && !photo) return toast.error('Take or choose the photo of the finished part first.')
    if (!navigator.onLine) return toast.error('Photos need an internet connection. Try again when the connection is back.')
    setBusy(true)
    try {
      if (withPhoto && photo) {
        const settings = await loadFileSettings()
        const prepared = await prepareFile(photo, settings)
        const problem = fileProblem(photo.name, prepared.blob.size, settings.max_file_mb)
        if (problem) throw new Error(problem)
        const saved = await uploadFile(
          prepared,
          { recordType: target.kind === 'item' ? 'board_checklist_item' : 'board_checklist', recordId: target.kind === 'item' ? target.item.id : target.id, tag: FINISHED_TAG },
          (p) => setProgress(Math.round(p * 100)),
        )
        const { error } = await supabase.rpc('save_photo_compare', {
          p: { [target.kind === 'item' ? 'item_id' : 'checklist_id']: target.kind === 'item' ? target.item.id : target.id, reference_file_id: refId || null, photo_file_id: saved.id, note },
        })
        if (error) throw new Error(friendlyError(error))
      }
      if (await complete()) {
        toast.success(withPhoto ? 'Photo saved next to its reference.' : then === 'signoff' ? 'Signed off.' : 'Marked complete.')
        onSaved()
        onClose()
      }
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const reference = references.find((r) => r.id === refId)
  return (
    <Modal
      title={`${finishWord ? `${finishWord}: ` : 'Compare With the Reference: '}${label}`}
      onClose={onClose}
      busy={busy}
      wide
      footer={
        <>
          <button type="button" className={secondaryButtonClass} disabled={busy} onClick={onClose}>
            {ACTION.cancel}
          </button>
          {then !== 'save' && (
            <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => save(false)}>
              {finishWord} Without a Photo
            </button>
          )}
          <button type="button" className={buttonClass} disabled={busy || !photo} onClick={() => save(true)}>
            {busy ? (progress ? `Saving ${progress}%` : 'Saving…') : then === 'save' ? 'Save Photo' : `Save Photo and ${finishWord}`}
          </button>
        </>
      }
    >
      <p className="mb-3 text-sm text-slate-600">Photograph the finished part from the same side as the reference, then compare them side by side. Both are kept on the card.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <figure className="min-w-0">
          <figcaption className="mb-1 text-sm font-medium">Should look like</figcaption>
          <div className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded-md border border-slate-200 bg-slate-100" data-print="keep">
            {reference && links[reference.id] ? <img src={links[reference.id]} alt={`Reference: ${reference.name}`} className="h-full w-full object-contain" /> : <span className="text-sm text-slate-400">{references.length ? 'Loading…' : 'No reference picture'}</span>}
          </div>
          {references.length > 1 && (
            <div className="mt-1 flex flex-wrap gap-1.5" role="group" aria-label="Reference pictures">
              {references.map((r, i) => (
                <button key={r.id} type="button" aria-pressed={r.id === refId} className={`rounded border px-2 py-0.5 text-xs ${r.id === refId ? 'border-blue-600 bg-blue-50' : 'border-slate-300'}`} onClick={() => setRefId(r.id)}>
                  Reference {i + 1}
                </button>
              ))}
            </div>
          )}
        </figure>
        <figure className="min-w-0">
          <figcaption className="mb-1 text-sm font-medium">Finished part</figcaption>
          <div className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded-md border-2 border-dashed border-slate-300 bg-white">
            {preview ? <img src={preview} alt="Photo of the finished part" className="h-full w-full object-contain" /> : <span className="px-3 text-center text-sm text-slate-500">Take a photo or choose one.</span>}
          </div>
          <div className="mt-1 flex flex-wrap gap-2">
            <button type="button" className={`${secondaryButtonClass} inline-flex items-center gap-1.5`} disabled={busy} onClick={() => camera.current?.click()}>
              <Icon name="camera" className="h-4 w-4" /> {photo ? 'Take Again' : 'Take Photo'}
            </button>
            <button type="button" className={`${secondaryButtonClass} inline-flex items-center gap-1.5`} disabled={busy} onClick={() => chooser.current?.click()}>
              <Icon name="upload" className="h-4 w-4" /> Choose Photo
            </button>
            <input ref={camera} type="file" accept="image/*" capture="environment" className="hidden" aria-label="Take a photo of the finished part" onChange={(e) => { setPhoto(e.target.files?.[0] ?? null); e.target.value = '' }} />
            <input ref={chooser} type="file" accept="image/*" className="hidden" aria-label="Choose a photo of the finished part" onChange={(e) => { setPhoto(e.target.files?.[0] ?? null); e.target.value = '' }} />
          </div>
        </figure>
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field label="Note (optional)">
          <input className={inputClass} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="For example: weld seam ground smooth" />
        </Field>
        {then === 'signoff' && (
          <Field label="Full name of the person signing off">
            <input className={inputClass} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        )}
      </div>
      {then === 'signoff' && <p className="mt-1 text-xs text-slate-500">The time is recorded when you sign off.</p>}
    </Modal>
  )
}

/** Sign-off for an item without reference pictures: full name, the time is recorded. */
export function SignOffDialog({ item, onClose, onSaved }: { item: ChecklistItem; onClose: () => void; onSaved: () => void }) {
  const meName = useMyName()
  const [typedName, setName] = useState<string | null>(null)
  const name = typedName ?? meName
  const [busy, setBusy] = useState(false)
  async function sign() {
    if (!supabase) return
    if (!name.trim()) return toast.error('Enter the full name of the person signing off.')
    setBusy(true)
    const { error } = await supabase.rpc('sign_off_checklist_item', { p_item: item.id, p_name: name.trim() })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('Signed off.')
    onSaved()
    onClose()
  }
  return (
    <Modal
      title={`Sign Off: ${item.item_text}`}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} disabled={busy} onClick={onClose}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} disabled={busy} onClick={sign}>
            Sign Off
          </button>
        </>
      }
    >
      <p className="mb-3 text-sm text-slate-600">This check counts as done only once someone signs it off. The time is recorded when you sign off.</p>
      <Field label="Full name of the person signing off">
        <input className={inputClass} maxLength={120} value={name} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && sign()} />
      </Field>
    </Modal>
  )
}

/** The item's own photos and files (for example extra photos of the finished part). */
export function ItemOwnFiles({ itemId, store, canAdd }: { itemId: string; store: RecordFiles; canAdd: boolean }) {
  const filter = useMemo(() => (f: StoredFile) => f.record_id === itemId, [itemId])
  return (
    <FilesPanel
      recordType="board_checklist_item"
      recordId={itemId}
      permission="boards.task.files"
      store={store}
      filter={filter}
      compact
      canAdd={canAdd}
      lockedNote="This board is closed or you cannot change its cards."
    />
  )
}
