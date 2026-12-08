// @permission-scope order.tracking.code, order.section.customer_updates
/*
 * Order page → Customer Updates (migration 0070, CLAUDE.md → CUSTOMER ORDER
 * TRACKING): the customer's tracking code and link (copy, email, make a new
 * code, serial numbers on or off), and the photos, short videos and links
 * shared with the customer on the public tracking page. Only updates marked
 * "Share with customer" are shown there. The database checks every change.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import Can from '../Can'
import Icon from '../Icon'
import { buttonClass, Field, inputClass, Modal, secondaryButtonClass, Section, Switch } from '../form'
import { friendlyError } from '../../lib/format'
import { showDate } from '../../lib/dates'
import { supabase } from '../../lib/supabase'
import { confirmAction } from '../../lib/confirm'
import { ACTION, confirmText } from '../../lib/wording'
import { fileProblem } from '../../lib/fileRules'
import { fileLinks, loadFileSettings, prepareFile, uploadFile } from '../../lib/files'
import { STATE_TEXT, type CustomerUpdate, type TrackingInfo } from '../../lib/customerTracking'
import TrackingEmailDialog from './TrackingEmailDialog'
import TrackingPreviewDialog from './TrackingPreviewDialog'
import { useLiveReload } from '../../lib/live'

type UpdateFile = { id: string; record_id: string; name: string; content_type: string; is_photo: boolean }

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-CA', { timeZone: 'America/Halifax', dateStyle: 'medium', timeStyle: 'short' }) : '')

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(`${what} copied.`)
  } catch {
    toast.error('The browser did not allow copying. Select the text and copy it instead.')
  }
}

export default function CustomerUpdatesSection({ orderId }: { orderId: string }) {
  const [info, setInfo] = useState<TrackingInfo | null>(null)
  const [updates, setUpdates] = useState<CustomerUpdate[]>([])
  const [files, setFiles] = useState<Map<string, UpdateFile>>(new Map())
  const [links, setLinks] = useState<Record<string, string>>({})
  const [showArchived, setShowArchived] = useState(false)
  const [dialog, setDialog] = useState<null | 'email' | 'preview' | 'file' | 'link'>(null)
  const [editing, setEditing] = useState<CustomerUpdate | null>(null)

  const load = useCallback(async () => {
    if (!supabase) return
    const { data: t } = await supabase.rpc('order_tracking_info', { p_order: orderId })
    setInfo((t as TrackingInfo | null) ?? null)
    const { data: rows } = await supabase
      .from('customer_updates')
      .select('id, order_id, kind, url, note, shared, shared_at, created_at, created_by_name, archived')
      .eq('order_id', orderId)
      .order('created_at', { ascending: false })
    const list = (rows as CustomerUpdate[] | null) ?? []
    setUpdates(list)
    const ids = list.filter((u) => u.kind === 'file').map((u) => u.id)
    if (!ids.length) return setFiles(new Map())
    const { data: f } = await supabase
      .from('files')
      .select('id, record_id, name, content_type, is_photo')
      .eq('record_type', 'customer_update')
      .in('record_id', ids)
      .eq('status', 'ready')
      .order('created_at', { ascending: false })
    const map = new Map<string, UpdateFile>()
    for (const x of (f as UpdateFile[] | null) ?? []) if (!map.has(x.record_id)) map.set(x.record_id, x)
    setFiles(map)
    const got = await fileLinks([...map.values()].map((x) => x.id)).catch(() => ({}))
    setLinks(got)
  }, [orderId])
  useLiveReload(['customer_updates', 'files', 'order_tracking_info'], load)

  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  async function newCode() {
    if (!supabase || !info) return
    const ok = await confirmAction(
      `Make a new tracking code for order ${info.order_number}? The current code stops working at once, so the customer needs the new one.`,
      { confirmLabel: 'Make New Code', danger: true },
    )
    if (!ok) return
    const { data, error } = await supabase.rpc('new_tracking_code', { p_order: orderId })
    if (error) return toast.error(friendlyError(error))
    setInfo(data as TrackingInfo)
    toast.success('New tracking code made. The old one no longer works.')
  }

  async function setSerials(show: boolean | null) {
    if (!supabase) return
    const { data, error } = await supabase.rpc('set_order_tracking_serials', { p_order: orderId, p_show: show })
    if (error) return toast.error(friendlyError(error))
    setInfo(data as TrackingInfo)
  }

  async function setShared(u: CustomerUpdate, shared: boolean) {
    if (!supabase) return
    const { error } = await supabase.rpc('save_customer_update', { p: { id: u.id, shared } })
    if (error) return toast.error(friendlyError(error))
    toast.success(shared ? 'Shared with the customer.' : 'No longer shared with the customer.')
    load()
  }

  async function archive(u: CustomerUpdate, archived: boolean) {
    if (!supabase) return
    if (archived && !(await confirmAction(confirmText.archive('this update'), { confirmLabel: ACTION.archive }))) return
    const { error } = await supabase.rpc('archive_customer_update', { p_id: u.id, p_archived: archived })
    if (error) return toast.error(friendlyError(error))
    load()
  }

  const shown = updates.filter((u) => showArchived || !u.archived)
  const archivedCount = updates.filter((u) => u.archived).length
  const sharedCount = updates.filter((u) => u.shared && !u.archived).length

  return (
    <Section
      title="Customer Updates"
      aside={
        <button type="button" className={secondaryButtonClass} onClick={() => setDialog('preview')}>
          Preview What the Customer Sees
        </button>
      }
    >
      <div className="space-y-5 text-sm">
        {/* ---------- The tracking code ---------- */}
        <Can permission="order.tracking.code">
          {info && (
            <div className="rounded-md border border-slate-200 p-3" data-print-section="Tracking Code">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-semibold">Tracking Code</h3>
                <span
                  className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                    info.state === 'active' ? 'bg-green-100 text-green-800' : info.state === 'expired' || info.state === 'cancelled' ? 'bg-red-50 text-red-800' : 'bg-slate-100 text-slate-700'
                  }`}
                >
                  {STATE_TEXT[info.state]}
                  {info.state === 'active' && info.expires_on ? ` until ${showDate(info.expires_on)}` : ''}
                  {info.state === 'expired' && info.expires_on ? ` on ${showDate(info.expires_on)}` : ''}
                </span>
              </div>
              {!info.enabled && <p className="mt-2 rounded bg-amber-50 p-2 text-amber-900">The tracking page is turned off in Admin → Customer Tracking.</p>}
              {info.code ? (
                <>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className="rounded bg-slate-100 px-2 py-1 font-mono text-base font-semibold tracking-wider">{info.code}</span>
                    <button type="button" className={secondaryButtonClass} onClick={() => copy(info.code!, 'Code')}>
                      Copy Code
                    </button>
                    {info.link && (
                      <button type="button" className={secondaryButtonClass} onClick={() => copy(info.link!, 'Link')}>
                        Copy Link
                      </button>
                    )}
                  </div>
                  {info.link && <p className="mt-1 break-all text-xs text-slate-500">{info.link}</p>}
                  <p className="mt-2 text-xs text-slate-600">
                    Made {when(info.created_at)}
                    {info.created_by_name ? ` by ${info.created_by_name}` : ''}.{' '}
                    {info.use_count > 0 ? `The customer has looked ${info.use_count} time${info.use_count === 1 ? '' : 's'}, last ${when(info.last_used_at)}.` : 'Not looked at yet.'}{' '}
                    Codes stop working {info.days_after_ship} days after the order ships.
                  </p>
                </>
              ) : (
                <p className="mt-2 text-slate-600">
                  {info.state === 'quote' ? 'A code is made automatically when the order is confirmed.' : 'This order has no working code.'}
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                {info.code && info.state === 'active' && (
                  <Can permission="order.tracking.email" level="edit">
                    <button type="button" className={buttonClass} onClick={() => setDialog('email')}>
                      <Icon name="mail" /> Email to Customer
                    </button>
                  </Can>
                )}
                {!['quote', 'cancelled', 'archived'].includes(info.state) && (
                  <Can permission="order.tracking.new_code" level="edit">
                    <button type="button" className={secondaryButtonClass} onClick={newCode}>
                      Make New Code
                    </button>
                  </Can>
                )}
              </div>
              <Can permission="order.tracking.serials" level="edit">
                <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-slate-100 pt-3">
                  <Switch
                    checked={info.show_serials}
                    onChange={(on) => setSerials(on === info.show_serials_default ? null : on)}
                    label="Show serial numbers to the customer"
                  />
                  <span>
                    Show serial numbers to the customer
                    <span className="block text-xs text-slate-500">
                      {info.show_serials_own === null ? 'As set for all orders in Admin → Customer Tracking.' : 'Set for this order only.'}
                    </span>
                  </span>
                </div>
              </Can>
            </div>
          )}
        </Can>

        {/* ---------- Photos, videos and links ---------- */}
        <Can permission="order.section.customer_updates">
          <div data-print-section="Photos, Videos and Links">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">Photos, Videos and Links</h3>
              <Can permission="order.section.customer_updates" level="edit">
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={secondaryButtonClass} onClick={() => setDialog('file')}>
                    <Icon name="image" /> Add Photo or Video
                  </button>
                  <button type="button" className={secondaryButtonClass} onClick={() => setDialog('link')}>
                    Add Link
                  </button>
                </div>
              </Can>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Only updates marked “Share with customer” appear on the tracking page ({sharedCount} shared now). Never share prices, payments or anything internal.
            </p>
            {shown.length === 0 ? (
              <p className="mt-3 text-slate-500">No photos, videos or links have been added yet.</p>
            ) : (
              <ul className="mt-3 grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,15rem),1fr))]">
                {shown.map((u) => {
                  const f = files.get(u.id)
                  const src = f ? links[f.id] : undefined
                  return (
                    <li key={u.id} className={`min-w-0 overflow-hidden rounded-md border ${u.archived ? 'border-dashed border-slate-300 opacity-70' : 'border-slate-200'} bg-white`}>
                      {u.kind === 'link' ? (
                        <div className="flex aspect-[4/3] flex-col justify-center gap-1 bg-slate-50 p-3">
                          <Icon name="link" />
                          <a href={u.url ?? undefined} target="_blank" rel="noopener noreferrer nofollow" className="break-all text-blue-700 underline">
                            {u.url}
                          </a>
                        </div>
                      ) : !f ? (
                        <div className="flex aspect-[4/3] items-center justify-center bg-slate-50 p-3 text-center text-xs text-slate-500">The file did not finish uploading.</div>
                      ) : f.content_type.startsWith('video/') ? (
                        <video src={src} controls preload="metadata" playsInline className="aspect-[4/3] w-full bg-slate-900 object-contain" aria-label={u.note ?? f.name} />
                      ) : src ? (
                        <a href={src} target="_blank" rel="noopener noreferrer">
                          <img src={src} alt={u.note ?? f.name} className="aspect-[4/3] w-full bg-slate-100 object-cover" loading="lazy" />
                        </a>
                      ) : (
                        <div className="flex aspect-[4/3] items-center justify-center bg-slate-50 text-xs text-slate-500">{f.name}</div>
                      )}
                      <div className="space-y-2 p-2">
                        {u.note ? <p className="break-words">{u.note}</p> : <p className="text-slate-400">No note</p>}
                        <p className="text-xs text-slate-500">
                          Added {showDate(u.created_at.slice(0, 10))}
                          {u.created_by_name ? ` by ${u.created_by_name}` : ''}
                          {u.archived ? ' · Archived' : ''}
                        </p>
                        <Can
                          permission="order.section.customer_updates"
                          level="edit"
                          fallback={<p className={`text-xs ${u.shared ? 'text-green-700' : 'text-slate-500'}`}>{u.shared ? 'Shared with the customer' : 'Not shared'}</p>}
                        >
                          {!u.archived && (
                            <label className="flex items-center gap-2 text-xs">
                              <Switch checked={u.shared} onChange={(on) => setShared(u, on)} label="Share with customer" />
                              Share with customer
                            </label>
                          )}
                          <div className="flex flex-wrap gap-3 text-xs">
                            {!u.archived && (
                              <button type="button" className="text-blue-700 underline" onClick={() => setEditing(u)}>
                                {ACTION.edit}
                              </button>
                            )}
                            <button type="button" className="text-blue-700 underline" onClick={() => archive(u, !u.archived)}>
                              {u.archived ? ACTION.restore : ACTION.archive}
                            </button>
                          </div>
                        </Can>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
            {archivedCount > 0 && (
              <label className="mt-3 flex items-center gap-2 text-xs text-slate-600">
                <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
                {ACTION.showArchived} ({archivedCount})
              </label>
            )}
          </div>
        </Can>
      </div>

      {dialog === 'email' && info && <TrackingEmailDialog info={info} onClose={() => setDialog(null)} onSent={load} />}
      {dialog === 'preview' && <TrackingPreviewDialog orderId={orderId} onClose={() => setDialog(null)} />}
      {(dialog === 'file' || dialog === 'link') && (
        <AddUpdateDialog orderId={orderId} kind={dialog} onClose={() => setDialog(null)} onDone={load} />
      )}
      {editing && <EditUpdateDialog update={editing} onClose={() => setEditing(null)} onDone={load} />}
    </Section>
  )
}

/** Add a photo / short video (uploaded to file storage) or a link, with a note. */
function AddUpdateDialog({ orderId, kind, onClose, onDone }: { orderId: string; kind: 'file' | 'link'; onClose: () => void; onDone: () => void }) {
  const [picked, setPicked] = useState<File[]>([])
  const [url, setUrl] = useState('')
  const [note, setNote] = useState('')
  const [shared, setShared] = useState(true)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const input = useRef<HTMLInputElement>(null)

  async function save() {
    if (!supabase) return
    if (kind === 'link') {
      if (!/^https?:\/\/\S+$/i.test(url.trim())) return toast.error('Type a web address starting with https://, for example a Google Drive folder link.')
      setBusy(true)
      const { error } = await supabase.rpc('save_customer_update', { p: { order_id: orderId, kind: 'link', url: url.trim(), note, shared } })
      setBusy(false)
      if (error) return toast.error(friendlyError(error))
      toast.success(shared ? 'Link added and shared with the customer.' : 'Link added.')
      onDone()
      return onClose()
    }
    if (!picked.length) return toast.error('Choose a photo or video first.')
    const settings = await loadFileSettings()
    for (const f of picked) {
      const problem = fileProblem(f.name, f.size, settings.max_file_mb)
      if (problem) return toast.error(`${problem} Shorten the video or share it as a link instead.`)
      if (!/^(image|video)\//.test(f.type)) return toast.error(`“${f.name}” is not a photo or video.`)
    }
    setBusy(true)
    let done = 0
    for (const f of picked) {
      setProgress(`Uploading ${done + 1} of ${picked.length}: ${f.name}`)
      const { data, error } = await supabase.rpc('save_customer_update', { p: { order_id: orderId, kind: 'file', note, shared } })
      if (error) {
        setBusy(false)
        return toast.error(friendlyError(error))
      }
      const id = (data as CustomerUpdate).id
      try {
        const prepared = await prepareFile(f, settings)
        await uploadFile(prepared, { recordType: 'customer_update', recordId: id }, (x) =>
          setProgress(`Uploading ${done + 1} of ${picked.length}: ${f.name} (${Math.round(x * 100)}%)`),
        )
        done++
      } catch (e) {
        // The empty update is archived so it never shows.
        await supabase.rpc('archive_customer_update', { p_id: id, p_archived: true })
        setBusy(false)
        setProgress('')
        onDone()
        return toast.error((e as Error).message)
      }
    }
    setBusy(false)
    toast.success(`${done} file${done === 1 ? '' : 's'} added${shared ? ' and shared with the customer' : ''}.`)
    onDone()
    onClose()
  }

  return (
    <Modal
      title={kind === 'file' ? 'Add Photo or Video' : 'Add Link'}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={save} disabled={busy}>
            {busy ? 'Uploading…' : kind === 'file' ? 'Add Files' : 'Add Link'}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        {kind === 'file' ? (
          <Field label="Photos or short videos" hint="Photos are made smaller before upload. Long videos are better shared as a link (for example a Google Drive folder).">
            <input
              ref={input}
              type="file"
              accept="image/*,video/*"
              multiple
              className="block w-full text-sm"
              onChange={(e) => setPicked([...(e.target.files ?? [])])}
              disabled={busy}
            />
          </Field>
        ) : (
          <Field label="Link" htmlFor="cu-url" hint="For example a Google Drive or Dropbox folder the customer can open.">
            <input id="cu-url" className={inputClass} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" disabled={busy} />
          </Field>
        )}
        <Field label="Short note for the customer (optional)" htmlFor="cu-note" hint="Shown under the photo, video or link. Plain text, up to 500 characters.">
          <textarea id="cu-note" className={inputClass} rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} disabled={busy} />
        </Field>
        <label className="flex items-center gap-2">
          <Switch checked={shared} onChange={setShared} label="Share with customer" disabled={busy} />
          Share with customer
        </label>
        {progress && <p className="text-slate-600" role="status">{progress}</p>}
      </div>
    </Modal>
  )
}

/** Change the note (and the address of a link). */
function EditUpdateDialog({ update, onClose, onDone }: { update: CustomerUpdate; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState(update.note ?? '')
  const [url, setUrl] = useState(update.url ?? '')
  const [busy, setBusy] = useState(false)
  async function save() {
    if (!supabase) return
    setBusy(true)
    const p: Record<string, unknown> = { id: update.id, note }
    if (update.kind === 'link') p.url = url
    const { error } = await supabase.rpc('save_customer_update', { p })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    onDone()
    onClose()
  }
  return (
    <Modal
      title="Edit Update"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={save} disabled={busy}>
            {busy ? ACTION.saving : ACTION.save}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        {update.kind === 'link' && (
          <Field label="Link" htmlFor="cu-edit-url">
            <input id="cu-edit-url" className={inputClass} value={url} onChange={(e) => setUrl(e.target.value)} />
          </Field>
        )}
        <Field label="Short note for the customer" htmlFor="cu-edit-note">
          <textarea id="cu-edit-note" className={inputClass} rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
    </Modal>
  )
}
