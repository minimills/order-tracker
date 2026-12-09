/**
 * "Attach Files" on emails the app sends for a person (0075; see CLAUDE.md →
 * ATTACHMENTS IN CHAT, NOTICES AND EMAILS): files from the computer or already
 * in the app (the order's or contact's files). The browser reads each file
 * (app files through the person's own view links, so only files they may open)
 * and sends them to send-email as base64 (`extra_files`); nothing is stored.
 * The total is limited by Admin → File Storage (email_attach_mb, 15 MB).
 */
import { confirmAction } from './confirm'
import { fileLinks, loadFileSettings, type StoredFile } from './files'
import { formatBytes } from './fileRules'
import { supabase } from './supabase'
import { RECORD_LABELS } from './fileRules'

export type EmailAttachment =
  | { key: string; source: 'computer'; name: string; size: number; type: string; file: File }
  | { key: string; source: 'app'; name: string; size: number; type: string; fileId: string; where: string }

export type ExtraFile = { name: string; content_type: string; base64: string }

/** At most this many files on one email (the same limit as send-email's MAX_EXTRA_FILES). */
export const MAX_EMAIL_FILES = 20

export const totalBytes = (list: EmailAttachment[]) => list.reduce((n, a) => n + a.size, 0)

/** The limit for one email, in bytes (Admin → File Storage). */
export async function emailAttachLimit(): Promise<number> {
  const s = await loadFileSettings()
  return (Number(s.email_attach_mb) || 15) * 1024 * 1024
}

/** Why these attachments cannot be sent (null = fine). */
export function attachProblem(list: EmailAttachment[], limit: number): string | null {
  if (list.length > MAX_EMAIL_FILES) return `Attach at most ${MAX_EMAIL_FILES} files to one email.`
  const total = totalBytes(list)
  if (total > limit) return `The attachments are ${formatBytes(total)}; one email may carry at most ${formatBytes(limit)}. Remove some files, or send them in a second email.`
  return null
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''))
    r.onerror = () => reject(new Error('A file could not be read.'))
    r.readAsDataURL(blob)
  })
}

/**
 * Checks the limit, asks once ("This email will carry …"), then reads the
 * files. Returns what send-email expects, [] when nothing is attached, or
 * null when the person cancelled or a file could not be read (a message is
 * shown by the caller through `onProblem`).
 */
export async function prepareEmailAttachments(list: EmailAttachment[], onProblem: (message: string) => void): Promise<ExtraFile[] | null> {
  if (!list.length) return []
  const limit = await emailAttachLimit()
  const problem = attachProblem(list, limit)
  if (problem) {
    onProblem(problem)
    return null
  }
  const names = list.map((a) => a.name)
  const shown = names.length > 6 ? `${names.slice(0, 6).join(', ')} and ${names.length - 6} more` : names.join(', ')
  const ok = await confirmAction(
    `This email will carry ${list.length} ${list.length === 1 ? 'attachment' : 'attachments'} (${formatBytes(totalBytes(list))}): ${shown}. Check that each one is meant for these recipients before sending.`,
    { confirmLabel: 'Send With Attachments' },
  )
  if (!ok) return null
  try {
    const appIds = list.flatMap((a) => (a.source === 'app' ? [a.fileId] : []))
    const links = appIds.length ? await fileLinks(appIds) : {}
    const out: ExtraFile[] = []
    for (const a of list) {
      let blob: Blob
      if (a.source === 'computer') blob = a.file
      else {
        const url = links[a.fileId]
        if (!url) throw new Error(`“${a.name}” is no longer available to you.`)
        const res = await fetch(url)
        if (!res.ok) throw new Error(`“${a.name}” could not be read from the file storage.`)
        blob = await res.blob()
      }
      out.push({ name: a.name, content_type: a.type || blob.type || 'application/octet-stream', base64: await blobToBase64(blob) })
    }
    return out
  } catch (e) {
    onProblem((e as Error).message || 'A file could not be read.')
    return null
  }
}

/**
 * Files already in the app that may go with an email about this order and / or
 * contact: the order's customer updates, service / training files and machine
 * documents, and the contact's (or the order customer's) files. Each list is
 * read with the person's own permissions (row security on `files`).
 */
export async function loadAppFiles(where: { orderId?: string | null; contactId?: string | null }): Promise<(StoredFile & { where: string })[]> {
  if (!supabase) return []
  const db = supabase
  const groups: { type: string; ids: string[] }[] = []
  let contactId = where.contactId ?? null
  if (where.orderId) {
    const [updates, machines, order] = await Promise.all([
      db.from('customer_updates').select('id').eq('order_id', where.orderId),
      db.from('order_machines').select('id').eq('order_id', where.orderId),
      db.from('order_summary').select('customer_id').eq('id', where.orderId).maybeSingle(),
    ])
    groups.push({ type: 'service_order', ids: [where.orderId] })
    groups.push({ type: 'customer_update', ids: ((updates.data as { id: string }[] | null) ?? []).map((x) => x.id) })
    groups.push({ type: 'machine', ids: ((machines.data as { id: string }[] | null) ?? []).map((x) => x.id) })
    contactId = contactId ?? ((order.data as { customer_id: string | null } | null)?.customer_id ?? null)
  }
  if (contactId) {
    const { data: fam } = await db.rpc('contact_family', { p_contact: contactId })
    groups.push({ type: 'contact', ids: ((fam as string[] | null) ?? [contactId]).filter(Boolean) })
  }
  const lists = await Promise.all(
    groups
      .filter((g) => g.ids.length)
      .map((g) =>
        db
          .from('files')
          .select('id, record_type, record_id, machine_id, tag, name, content_type, size_bytes, is_photo, width, height, uploaded_by, uploaded_by_name, created_at, archived, archived_at, archived_by')
          .eq('record_type', g.type)
          .in('record_id', g.ids)
          .eq('archived', false)
          .order('created_at', { ascending: false })
          .limit(200),
      ),
  )
  return lists.flatMap((r) => ((r.data as StoredFile[] | null) ?? []).map((f) => ({ ...f, where: RECORD_LABELS[f.record_type] ?? 'File' })))
}
