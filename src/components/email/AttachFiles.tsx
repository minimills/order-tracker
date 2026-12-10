// @live-exempt the app files are listed once when the list is opened; choosing files changes nothing saved.
// @permission-scope email.attachments
/**
 * "Attach Files" on every email the app sends for a person (0075): files from
 * the computer (button or drag and drop) or files already in the app (the
 * order's and the contact's files, read with the person's own permissions).
 * The list shows each file and the total against the limit; the window's
 * Send button calls prepareEmailAttachments() (src/lib/emailAttachments.ts),
 * which warns once before sending.
 */
import { useEffect, useRef, useState, type DragEvent } from 'react'
import Can from '../Can'
import Icon from '../Icon'
import { secondaryButtonClass } from '../form'
import { emailAttachLimit, loadAppFiles, MAX_EMAIL_FILES, totalBytes, type EmailAttachment } from '../../lib/emailAttachments'
import type { StoredFile } from '../../lib/files'
import { formatBytes } from '../../lib/fileRules'
import { ACTION } from '../../lib/wording'

let counter = 0
const newKey = () => `a${Date.now()}-${++counter}`

export default function AttachFiles({
  value,
  onChange,
  orderId,
  contactId,
}: {
  value: EmailAttachment[]
  onChange: (next: EmailAttachment[]) => void
  /** Offer the files of this order (and its customer). */
  orderId?: string | null
  /** Offer the files of this contact (and a company's people). */
  contactId?: string | null
}) {
  return (
    <Can permission="email.attachments" level="edit">
      <AttachFilesInner value={value} onChange={onChange} orderId={orderId} contactId={contactId} />
    </Can>
  )
}

/* @rendered-inside-can */
function AttachFilesInner({
  value,
  onChange,
  orderId,
  contactId,
}: {
  value: EmailAttachment[]
  onChange: (next: EmailAttachment[]) => void
  orderId?: string | null
  contactId?: string | null
}) {
  const input = useRef<HTMLInputElement>(null)
  const [limit, setLimit] = useState(15 * 1024 * 1024)
  const [appOpen, setAppOpen] = useState(false)
  const [appFiles, setAppFiles] = useState<(StoredFile & { where: string })[] | null>(null)
  const [over, setOver] = useState(false)
  const offersApp = Boolean(orderId || contactId)

  useEffect(() => {
    void emailAttachLimit().then(setLimit)
  }, [])
  useEffect(() => {
    if (!appOpen || appFiles) return
    let live = true
    void loadAppFiles({ orderId, contactId }).then((list) => live && setAppFiles(list))
    return () => {
      live = false
    }
  }, [appOpen, appFiles, orderId, contactId])

  const addComputer = (list: FileList | File[] | null) => {
    if (!list) return
    const added: EmailAttachment[] = [...list].map((f) => ({ key: newKey(), source: 'computer', name: f.name, size: f.size, type: f.type, file: f }))
    onChange([...value, ...added])
  }
  const toggleApp = (f: StoredFile & { where: string }, on: boolean) => {
    if (on) onChange([...value, { key: newKey(), source: 'app', name: f.name, size: f.size_bytes, type: f.content_type, fileId: f.id, where: f.where }])
    else onChange(value.filter((a) => !(a.source === 'app' && a.fileId === f.id)))
  }
  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setOver(false)
    addComputer(e.dataTransfer.files)
  }

  const total = totalBytes(value)
  const tooBig = total > limit || value.length > MAX_EMAIL_FILES
  const chosenApp = new Set(value.flatMap((a) => (a.source === 'app' ? [a.fileId] : [])))

  return (
    <div
      className={`rounded-md border border-dashed p-2 text-sm ${over ? 'border-blue-500 bg-blue-50' : 'border-slate-300'}`}
      onDragOver={(e) => {
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      data-print="hide"
    >
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={`${secondaryButtonClass} inline-flex items-center gap-1.5`} onClick={() => input.current?.click()}>
          <Icon name="paperclip" className="h-4 w-4" /> Attach Files
        </button>
        {offersApp && (
          <button type="button" className={secondaryButtonClass} aria-expanded={appOpen} onClick={() => setAppOpen(!appOpen)}>
            {appOpen ? '▾' : '▸'} Files in the App
          </button>
        )}
        <span className="hidden text-xs text-slate-500 sm:inline">or drag files here</span>
        <input
          ref={input}
          type="file"
          multiple
          className="hidden"
          aria-label="Attach files from this computer"
          onChange={(e) => {
            addComputer(e.target.files)
            e.target.value = ''
          }}
        />
      </div>

      {appOpen && (
        <div className="mt-2 max-h-56 overflow-y-auto rounded border border-slate-200 bg-white">
          {appFiles === null ? (
            <p className="p-2 text-xs text-slate-500">Loading…</p>
          ) : appFiles.length === 0 ? (
            <p className="p-2 text-xs text-slate-500">No files are saved on this order or contact.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {appFiles.map((f) => (
                <li key={f.id}>
                  <label className="flex items-center gap-2 px-2 py-1.5">
                    <input type="checkbox" checked={chosenApp.has(f.id)} onChange={(e) => toggleApp(f, e.target.checked)} />
                    <span className="min-w-0 flex-1 truncate">{f.name}</span>
                    <span className="shrink-0 text-xs text-slate-500">
                      {f.where} · {formatBytes(f.size_bytes)}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {value.length > 0 && (
        <ul className="mt-2 space-y-1">
          {value.map((a) => (
            <li key={a.key} className="flex items-center gap-2 rounded bg-slate-50 px-2 py-1">
              <Icon name="paperclip" className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              <span className="min-w-0 flex-1 truncate">{a.name}</span>
              <span className="shrink-0 text-xs text-slate-500">
                {a.source === 'app' ? `${a.where} · ` : ''}
                {formatBytes(a.size)}
              </span>
              <button type="button" className="px-1 text-slate-500" aria-label={`${ACTION.remove} ${a.name}`} onClick={() => onChange(value.filter((x) => x.key !== a.key))}>
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
      {value.length > 0 && (
        <p className={`mt-1 text-xs ${tooBig ? 'font-medium text-red-700' : 'text-slate-500'}`} role={tooBig ? 'alert' : undefined}>
          {value.length} {value.length === 1 ? 'file' : 'files'}, {formatBytes(total)} of {formatBytes(limit)} allowed per email
          {tooBig ? (value.length > MAX_EMAIL_FILES ? ` – attach at most ${MAX_EMAIL_FILES} files.` : ' – remove some files before sending.') : '.'}
        </p>
      )}
    </div>
  )
}
