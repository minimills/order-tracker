// Supabase Edge Function "files": photos and files in Cloudflare R2.
//
// The files live in a PRIVATE R2 bucket. This function never passes a file
// through itself: it checks (with the database, as the signed-in person) that
// they may add or see the file, then hands out a short-lived signed link that
// the browser uses to send the file to R2 or to show it.
//
// Actions (POST JSON, the person's own login):
//   { action: "begin", record_type, record_id, name, size, content_type, is_photo?, width?, height?, original_size?, machine_id?, tag? }
//        → { file_id, upload_url }            (upload link valid 15 minutes)
//   { action: "finish", file_id }               → { file }   (checks the file arrived and its real size)
//   { action: "cancel", file_id }
//   { action: "links", ids: [...], download? }  → { links: { id: url }, expires_in }  (links valid 5 minutes)
//   { action: "status" }   (Admin → System Status / File Storage) → { configured, reachable, error }
//   { action: "purge", ids: [...] }   (Admin → File Storage: permanently delete archived files)
//   { action: "cleanup" }             (Admin → File Storage: remove uploads that never finished)
//
// Secrets (Supabase → Edge Functions → Secrets): R2_ACCOUNT_ID, R2_ACCESS_KEY_ID,
// R2_SECRET_ACCESS_KEY, R2_BUCKET. Deploy with "Verify JWT" ON.
import { createClient } from 'npm:@supabase/supabase-js@2'

type Json = Record<string, unknown>
type Env = (key: string) => string | undefined
// deno-lint-ignore no-explicit-any
type Client = any
type Deps = { env: Env; makeClient: (url: string, key: string, options?: Json) => Client; fetch?: typeof fetch; now?: () => Date }

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const reply = (status: number, body: Json) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })

const UPLOAD_SECONDS = 15 * 60
const LINK_SECONDS = 5 * 60
const NOT_SET_UP = 'File storage is not set up yet. An administrator adds the Cloudflare R2 keys in Supabase (see Admin → File Storage).'

// --- sigv4 start ---
// AWS Signature Version 4 query signing (R2 speaks the S3 protocol). Tested
// against the AWS documentation example by scripts/test-files.mjs.
const enc = new TextEncoder()
const toHex = (buf: ArrayBuffer | Uint8Array) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)))
}
const sha256Hex = async (data: string) => toHex(await crypto.subtle.digest('SHA-256', enc.encode(data)))
/** RFC 3986 encoding as S3 expects it (slashes kept in paths). */
export function s3Encode(s: string, keepSlash = false): string {
  const e = encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return keepSlash ? e.replace(/%2F/g, '/') : e
}
export async function presign(o: {
  method: string
  host: string
  /** Already encoded path, starting with "/". */
  path: string
  query?: Record<string, string>
  accessKey: string
  secretKey: string
  region: string
  expires: number
  now: Date
  service?: string
}): Promise<string> {
  const service = o.service ?? 's3'
  const amzDate = o.now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const day = amzDate.slice(0, 8)
  const scope = `${day}/${o.region}/${service}/aws4_request`
  const params: Record<string, string> = {
    ...(o.query ?? {}),
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${o.accessKey}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(o.expires),
    'X-Amz-SignedHeaders': 'host',
  }
  const query = Object.keys(params)
    .map((k) => [s3Encode(k), s3Encode(params[k])] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  const canonical = [o.method, o.path, query, `host:${o.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n')
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonical)].join('\n')
  let key = await hmac(enc.encode(`AWS4${o.secretKey}`), day)
  key = await hmac(key, o.region)
  key = await hmac(key, service)
  key = await hmac(key, 'aws4_request')
  return `https://${o.host}${o.path}?${query}&X-Amz-Signature=${toHex(await hmac(key, toSign))}`
}
// --- sigv4 end ---

/** Shown in the browser (inline) or downloaded: risky types are always downloaded. */
export function disposition(name: string, contentType: string, download: boolean): string {
  const inline = !download && /^(image\/(jpeg|png|gif|webp|avif|heic|heif)|application\/pdf|video\/(mp4|webm|quicktime)|audio\/|text\/plain$)/i.test(contentType)
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${s3Encode(name)}`
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return reply(405, { error: 'Use POST.' })
  const { env, makeClient } = deps
  const doFetch = deps.fetch ?? fetch
  const now = deps.now ?? (() => new Date())

  const url = env('SUPABASE_URL')
  const anonKey = env('SUPABASE_ANON_KEY')
  if (!url || !anonKey) return reply(500, { error: 'The function is missing its Supabase settings.' })
  const authHeader = req.headers.get('Authorization') ?? ''
  if (!authHeader.startsWith('Bearer ')) return reply(401, { error: 'Please sign in again.' })
  // Everything in the database is done AS THE PERSON: their permissions decide.
  const caller = makeClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: authHeader } },
  })
  const { data: who, error: whoError } = await caller.auth.getUser(authHeader.slice(7))
  if (whoError || !who?.user) return reply(401, { error: 'Please sign in again.' })

  let body: Json
  try {
    body = await req.json()
  } catch {
    return reply(400, { error: 'Bad request.' })
  }

  const r2 = {
    account: (env('R2_ACCOUNT_ID') ?? '').trim(),
    accessKey: (env('R2_ACCESS_KEY_ID') ?? '').trim(),
    secretKey: (env('R2_SECRET_ACCESS_KEY') ?? '').trim(),
    bucket: (env('R2_BUCKET') ?? '').trim(),
  }
  const configured = Boolean(r2.account && r2.accessKey && r2.secretKey && r2.bucket)
  const host = `${r2.account}.r2.cloudflarestorage.com`
  const sign = (method: string, key: string, expires: number, query?: Record<string, string>) =>
    presign({
      method,
      host,
      path: `/${s3Encode(r2.bucket)}/${s3Encode(key, true)}`,
      query,
      accessKey: r2.accessKey,
      secretKey: r2.secretKey,
      region: 'auto',
      expires,
      now: now(),
    })
  const removeObject = async (key: string) => {
    const res = await doFetch(await sign('DELETE', key, 60), { method: 'DELETE' })
    // 204 = deleted, 404 = already gone: both fine.
    if (!res.ok && res.status !== 404) throw new Error(`Cloudflare R2 answered ${res.status}`)
  }
  const dbError = (error: { message?: string; code?: string } | null) =>
    reply(error?.code === '42501' ? 403 : 400, { error: error?.message ?? 'The database refused the request.' })

  const action = String(body.action ?? '')
  if (action === 'status') {
    const { data: a } = await caller.rpc('can_admin', { p_area: 'status' })
    const { data: b } = await caller.rpc('can_admin', { p_area: 'files' })
    if (a !== true && b !== true) return reply(403, { error: 'Only administrators can check file storage.' })
    if (!configured) return reply(200, { configured: false, reachable: false, error: NOT_SET_UP })
    try {
      const res = await doFetch(
        await presign({ method: 'GET', host, path: `/${s3Encode(r2.bucket)}`, query: { 'list-type': '2', 'max-keys': '1' }, accessKey: r2.accessKey, secretKey: r2.secretKey, region: 'auto', expires: 60, now: now() }),
      )
      if (res.ok) return reply(200, { configured: true, reachable: true, bucket: r2.bucket })
      const text = await res.text()
      const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1]
      const why =
        res.status === 403 || code === 'AccessDenied' || code === 'InvalidAccessKeyId' || code === 'SignatureDoesNotMatch'
          ? 'Cloudflare refused the keys. Check R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, and that the API token may read and write this bucket.'
          : res.status === 404 || code === 'NoSuchBucket'
            ? `The bucket “${r2.bucket}” was not found. Check R2_BUCKET and R2_ACCOUNT_ID.`
            : `Cloudflare R2 answered ${res.status}${code ? ` (${code})` : ''}.`
      return reply(200, { configured: true, reachable: false, error: why })
    } catch (e) {
      return reply(200, { configured: true, reachable: false, error: `Cloudflare R2 could not be reached: ${(e as Error).message}` })
    }
  }

  if (!configured) return reply(503, { error: NOT_SET_UP })

  switch (action) {
    case 'begin': {
      const { data, error } = await caller.rpc('file_begin_upload', {
        p: {
          record_type: body.record_type,
          record_id: body.record_id,
          name: body.name,
          size: body.size,
          content_type: body.content_type,
          is_photo: body.is_photo === true,
          width: body.width ?? null,
          height: body.height ?? null,
          original_size: body.original_size ?? null,
          machine_id: body.machine_id ?? null,
          tag: body.tag ?? null,
        },
      })
      if (error) return dbError(error)
      const row = data as { id: string; storage_key: string }
      return reply(200, { file_id: row.id, upload_url: await sign('PUT', row.storage_key, UPLOAD_SECONDS) })
    }
    case 'finish': {
      const id = String(body.file_id ?? '')
      const { data: pending, error } = await caller.rpc('file_pending', { p_id: id })
      if (error) return dbError(error)
      if (!pending) return reply(404, { error: 'This upload was not found. Add the file again.' })
      const p = pending as { storage_key: string; size: number; name: string }
      const head = await doFetch(await sign('HEAD', p.storage_key, 60), { method: 'HEAD' })
      if (!head.ok) {
        await caller.rpc('file_cancel_upload', { p_id: id })
        return reply(400, { error: `“${p.name}” did not arrive in storage. Check the connection and add it again.` })
      }
      const size = Number(head.headers.get('content-length') ?? p.size)
      // Someone sending a larger file than they announced: refuse and remove it.
      const { data: settings } = await caller.rpc('file_settings')
      const max = Number((settings as { max_file_mb?: number } | null)?.max_file_mb ?? 25) * 1024 * 1024
      if (size > max || size > p.size * 1.05 + 1024) {
        await removeObject(p.storage_key).catch(() => undefined)
        await caller.rpc('file_cancel_upload', { p_id: id })
        return reply(400, { error: `“${p.name}” is larger than allowed and was not kept.` })
      }
      const { data: file, error: finishError } = await caller.rpc('file_finish_upload', { p_id: id, p_size: size })
      if (finishError) return dbError(finishError)
      return reply(200, { file })
    }
    case 'cancel': {
      const id = String(body.file_id ?? '')
      const { data: pending } = await caller.rpc('file_pending', { p_id: id })
      if (pending) await removeObject((pending as { storage_key: string }).storage_key).catch(() => undefined)
      await caller.rpc('file_cancel_upload', { p_id: id })
      return reply(200, { ok: true })
    }
    case 'links': {
      const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 200) : []
      if (ids.length === 0) return reply(200, { links: {}, expires_in: LINK_SECONDS })
      // Only files this person may see come back from the database.
      const { data, error } = await caller.rpc('file_links_check', { p_ids: ids })
      if (error) return dbError(error)
      const links: Record<string, string> = {}
      for (const f of (data ?? []) as { id: string; storage_key: string; name: string; content_type: string }[]) {
        links[f.id] = await sign('GET', f.storage_key, LINK_SECONDS, {
          'response-content-disposition': disposition(f.name, f.content_type, body.download === true),
          'response-content-type': f.content_type || 'application/octet-stream',
          'response-cache-control': 'private, max-age=300',
        })
      }
      return reply(200, { links, expires_in: LINK_SECONDS })
    }
    case 'purge': {
      const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 200) : []
      let done = 0
      const problems: string[] = []
      for (const id of ids) {
        const { data: key, error } = await caller.rpc('admin_file_for_purge', { p_id: id })
        if (error) {
          if (error.code === '42501') return dbError(error)
          problems.push(error.message)
          continue
        }
        try {
          await removeObject(String(key))
          const { error: e2 } = await caller.rpc('admin_file_purged', { p_id: id })
          if (e2) problems.push(e2.message)
          else done++
        } catch (e) {
          problems.push((e as Error).message)
        }
      }
      return reply(200, { deleted: done, problems })
    }
    case 'cleanup': {
      const { data, error } = await caller.rpc('admin_stale_uploads')
      if (error) return dbError(error)
      let done = 0
      for (const f of (data ?? []) as { id: string; storage_key: string }[]) {
        try {
          await removeObject(f.storage_key)
          await caller.rpc('admin_file_purged', { p_id: f.id })
          done++
        } catch {
          /* tried again next time */
        }
      }
      return reply(200, { removed: done })
    }
    default:
      return reply(400, { error: 'Unknown action.' })
  }
}

// deno-lint-ignore no-explicit-any
const D = (globalThis as any).Deno
if (D?.serve) D.serve((req: Request) => handle(req, { env: (k) => D.env.get(k), makeClient: createClient }))
