// @permission-scope chat.attachments
// @live-exempt the files come from useRecordFiles (src/lib/files.ts), which reloads live; this only signs view links and uploads.
/**
 * Photos and files in chat (migration 0075).
 *
 * - `useChatUploads(conversation)` (src/lib/chatUploads.ts): files chosen with the paperclip, the phone
 *   camera, drag and drop or a pasted screenshot are sent to storage at once
 *   (record type `chat_conversation`, photos shrunk first); the message then
 *   carries their ids (`post_chat_message(…, p_files)`).
 * - `PendingFiles`: the list above the message box (progress, ✕ to remove).
 * - `MessageFiles`: what a message carries: pictures as previews, other files
 *   as cards. Only members of the conversation get view links (`file_access`).
 */
import { useEffect, useState } from 'react'
import Can from '../Can'
import Icon from '../Icon'
import { fileLinks, openFile, type StoredFile } from '../../lib/files'
import { formatBytes } from '../../lib/fileRules'
import type { PendingUpload } from '../../lib/chatUploads'

/** Files waiting to go with the message. */
export function PendingFiles({ list, onRemove }: { list: PendingUpload[]; onRemove: (key: string) => void }) {
  if (list.length === 0) return null
  return (
    <ul className="mb-1 flex flex-wrap gap-2" aria-label="Files to send">
      {list.map((p) => (
        <li key={p.key} className="relative flex w-40 min-w-0 items-center gap-2 rounded-md border border-slate-200 bg-white p-1.5 text-xs">
          {p.preview ? (
            <img src={p.preview} alt="" className="h-10 w-10 shrink-0 rounded object-cover" />
          ) : (
            <Icon name="file" className="h-6 w-6 shrink-0 text-slate-500" />
          )}
          <span className="min-w-0 flex-1">
            <span className="block truncate" title={p.name}>
              {p.name}
            </span>
            {p.error ? (
              <span className="block text-red-700">{p.error}</span>
            ) : p.fileId ? (
              <span className="block text-green-700">Ready</span>
            ) : (
              <span className="mt-0.5 block h-1 overflow-hidden rounded bg-slate-200">
                <span className="block h-full bg-blue-600" style={{ width: `${Math.round(p.progress * 100)}%` }} />
              </span>
            )}
          </span>
          <Can permission="chat.attachments" level="edit">
            <button type="button" aria-label={`Remove ${p.name}`} className="shrink-0 px-1 text-slate-500 hover:text-slate-900" onClick={() => onRemove(p.key)}>
              ✕
            </button>
          </Can>
        </li>
      ))}
    </ul>
  )
}

/** Pictures and file cards of one message. */
export function MessageFiles({ files }: { files: StoredFile[] }) {
  const photos = files.filter((f) => f.is_photo || f.content_type.startsWith('image/'))
  const others = files.filter((f) => !photos.includes(f))
  const [links, setLinks] = useState<Record<string, string>>({})
  const key = photos.map((f) => f.id).join(',')
  useEffect(() => {
    if (!key) return
    let live = true
    fileLinks(key.split(','))
      .then((l) => live && setLinks(l))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [key])
  if (files.length === 0) return null
  return (
    <Can permission="chat.attachments">
      <div className="mt-1 space-y-1" onClick={(e) => e.stopPropagation()}>
        {photos.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {photos.map((f) => (
              <button
                key={f.id}
                type="button"
                className="overflow-hidden rounded-md border border-slate-200 bg-slate-50"
                title={`${f.name} – open full size`}
                onClick={() => void openFile(f.id)}
              >
                {links[f.id] ? (
                  <img src={links[f.id]} alt={f.name} loading="lazy" className="block max-h-56 max-w-[min(18rem,70vw)] object-contain" />
                ) : (
                  <span className="flex h-24 w-32 items-center justify-center text-slate-400">
                    <Icon name="image" />
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        {others.map((f) => (
          <div key={f.id} className="flex w-full max-w-sm items-center gap-2 rounded-md border border-slate-200 bg-white p-2 text-sm">
            <Icon name="file" className="h-6 w-6 shrink-0 text-slate-500" />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium" title={f.name}>
                {f.name}
              </span>
              <span className="block text-xs text-slate-500">{formatBytes(f.size_bytes)}</span>
            </span>
            <button type="button" className="rounded px-2 py-1 text-xs text-blue-700 hover:bg-slate-50" onClick={() => void openFile(f.id)}>
              Open
            </button>
            <button type="button" aria-label={`Download ${f.name}`} className="rounded px-1 py-1 text-slate-600 hover:bg-slate-50" onClick={() => void openFile(f.id, true)}>
              <Icon name="download" />
            </button>
          </div>
        ))}
      </div>
    </Can>
  )
}
