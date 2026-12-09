/**
 * Files for the chat message being written (migration 0075): sent to storage
 * at once (record type `chat_conversation`, photos shrunk first); the message
 * then carries their ids (`post_chat_message(…, p_files)`).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { archiveFile, loadFileSettings, prepareFile, uploadFile } from './files'
import { fileProblem } from './fileRules'

export const MAX_CHAT_FILES = 10

export type PendingUpload = {
  key: string
  name: string
  progress: number
  fileId: string | null
  error: string | null
  preview: string | null
}

let counter = 0

/** Uploads for the message being written in one conversation. */
export function useChatUploads(conversationId: string) {
  const [list, setList] = useState<PendingUpload[]>([])
  const listRef = useRef(list)
  useEffect(() => {
    listRef.current = list
  }, [list])

  // Another conversation: forget the files not sent (archive them).
  useEffect(() => {
    return () => {
      for (const p of listRef.current) {
        if (p.fileId) void archiveFile(p.fileId)
        if (p.preview) URL.revokeObjectURL(p.preview)
      }
      setList([])
    }
  }, [conversationId])

  const patch = useCallback((key: string, change: Partial<PendingUpload>) => {
    setList((l) => l.map((p) => (p.key === key ? { ...p, ...change } : p)))
  }, [])

  const add = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return
      const room = MAX_CHAT_FILES - listRef.current.length
      if (room <= 0) return toast.error(`A message can carry at most ${MAX_CHAT_FILES} files.`)
      if (files.length > room) toast.error(`Only ${room} more file${room === 1 ? '' : 's'} can go on this message.`)
      const settings = await loadFileSettings()
      for (const file of files.slice(0, room)) {
        const problem = fileProblem(file.name || 'Pasted picture', file.size, settings.max_file_mb)
        if (problem) {
          toast.error(problem)
          continue
        }
        const key = `up-${++counter}`
        const name = file.name || `Screenshot ${new Date().toLocaleTimeString('en-CA')}.png`
        const named = file.name ? file : new File([file], name, { type: file.type || 'image/png' })
        const preview = named.type.startsWith('image/') ? URL.createObjectURL(named) : null
        setList((l) => [...l, { key, name, progress: 0, fileId: null, error: null, preview }])
        try {
          const prepared = await prepareFile(named, settings)
          const saved = await uploadFile(prepared, { recordType: 'chat_conversation', recordId: conversationId }, (f) => patch(key, { progress: f }))
          // Removed while it was being sent: archive it again.
          if (!listRef.current.some((p) => p.key === key)) void archiveFile(saved.id)
          else patch(key, { fileId: saved.id, progress: 1 })
        } catch (e) {
          patch(key, { error: e instanceof Error ? e.message : 'The file could not be sent.' })
        }
      }
    },
    [conversationId, patch],
  )

  const remove = useCallback((key: string) => {
    const p = listRef.current.find((x) => x.key === key)
    if (p?.fileId) void archiveFile(p.fileId)
    if (p?.preview) URL.revokeObjectURL(p.preview)
    setList((l) => l.filter((x) => x.key !== key))
  }, [])

  /** After sending: the files now belong to the message. */
  const clear = useCallback(() => {
    for (const p of listRef.current) if (p.preview) URL.revokeObjectURL(p.preview)
    setList([])
  }, [])

  const ready = list.filter((p) => p.fileId).map((p) => p.fileId as string)
  const busy = list.some((p) => !p.fileId && !p.error)
  return { list, add, remove, clear, ready, busy }
}

/** Files dropped or pasted: only real files (pasted text stays text). */
export function filesFrom(data: DataTransfer | null): File[] {
  if (!data) return []
  const out: File[] = []
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === 'file') {
      const f = item.getAsFile()
      if (f) out.push(f)
    }
  }
  if (out.length === 0 && data.files) out.push(...Array.from(data.files))
  return out
}
