// Supabase Edge Function "order-status": the public order tracking page
// (myorder.minimills.net) asks it for the progress of one order.
//
// The page has no login. It sends the order code the customer typed; this
// function hashes the visitor's address (for the limits on wrong codes, the
// address itself is never stored), asks the database with tracking_lookup()
// (service role only), which checks the code, the limits and the 90-day rule
// and returns ONLY what a customer may see, and signs short-lived links for the
// shared photos and videos in the private R2 bucket. Never prices, payments,
// notes, other customers or staff names: the database leaves them out.
//
// Actions (POST JSON, no login):
//   { action: "letterhead" }          → { company }       (shown before a code is typed)
//   { action: "lookup", code }        → { ok: true, order_number, percent, steps, machines, updates, company, … }
//                                     | { ok: false, error: "not_found" | "expired" | "rate_limited" | "off", retry_minutes? }
//
// Secrets: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (Supabase gives them to
// every function), the R2 secrets of the "files" function (R2_ACCOUNT_ID,
// R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET; without them photos and
// videos are left out), optional TRACKING_ALLOWED_ORIGIN (for example
// https://myorder.minimills.net; default any page). Deploy with "Verify JWT" OFF.
import { createClient } from 'npm:@supabase/supabase-js@2'

type Json = Record<string, unknown>
type Env = (key: string) => string | undefined
// deno-lint-ignore no-explicit-any
type Client = any
type Deps = { env: Env; makeClient: (url: string, key: string, options?: Json) => Client; now?: () => Date }

/** Links to shared photos and videos last one hour (long enough to watch a video). */
const LINK_SECONDS = 60 * 60
const MAX_BODY = 2000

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

/** The visitor's address as the proxy saw it (Supabase puts it first in x-forwarded-for). */
export function visitorAddress(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return forwarded || req.headers.get('cf-connecting-ip') || req.headers.get('x-real-ip') || 'unknown'
}

/** Only a hash of the address is stored (salted with a secret, so it cannot be looked up). */
export async function addressHash(address: string, salt: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(`${salt}|${address}`))).slice(0, 40)
}

type Update = { id: string; kind: 'photo' | 'video' | 'link'; note: string | null; url: string | null; date: string; file?: { storage_key: string; name: string; content_type: string; width: number | null; height: number | null } | null }

export async function handle(req: Request, deps: Deps): Promise<Response> {
  const { env, makeClient } = deps
  const now = deps.now ?? (() => new Date())
  const origin = (env('TRACKING_ALLOWED_ORIGIN') ?? '').trim() || '*'
  const headers = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  }
  const reply = (status: number, body: Json) => new Response(JSON.stringify(body), { status, headers })
  if (req.method === 'OPTIONS') return new Response('ok', { headers })
  if (req.method !== 'POST') return reply(405, { ok: false, error: 'bad_request' })

  const url = env('SUPABASE_URL')
  const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !serviceKey) return reply(500, { ok: false, error: 'not_set_up' })

  let body: Json
  try {
    const text = await req.text()
    if (text.length > MAX_BODY) return reply(400, { ok: false, error: 'bad_request' })
    body = JSON.parse(text)
  } catch {
    return reply(400, { ok: false, error: 'bad_request' })
  }
  const db = makeClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } })

  if (body.action === 'letterhead') {
    const { data, error } = await db.rpc('tracking_letterhead')
    if (error) return reply(500, { ok: false, error: 'unavailable' })
    return reply(200, { ok: true, company: data })
  }
  if (body.action !== 'lookup') return reply(400, { ok: false, error: 'bad_request' })

  const code = String(body.code ?? '').slice(0, 40)
  const salt = env('TRACKING_SALT') || serviceKey
  const ip = await addressHash(visitorAddress(req), salt)
  const { data, error } = await db.rpc('tracking_lookup', { p_code: code, p_ip: ip })
  if (error || !data) return reply(500, { ok: false, error: 'unavailable' })
  const result = data as Json & { ok: boolean; updates?: Update[] }
  if (!result.ok) return reply(result.error === 'rate_limited' ? 429 : 200, result)

  // Shared photos and videos: a signed link each; the storage key never leaves this function.
  const r2 = {
    account: (env('R2_ACCOUNT_ID') ?? '').trim(),
    accessKey: (env('R2_ACCESS_KEY_ID') ?? '').trim(),
    secretKey: (env('R2_SECRET_ACCESS_KEY') ?? '').trim(),
    bucket: (env('R2_BUCKET') ?? '').trim(),
  }
  const configured = Boolean(r2.account && r2.accessKey && r2.secretKey && r2.bucket)
  const updates: Json[] = []
  for (const u of result.updates ?? []) {
    if (u.kind === 'link') {
      if (u.url && /^https?:\/\//i.test(u.url)) updates.push({ id: u.id, kind: 'link', note: u.note, url: u.url, date: u.date })
      continue
    }
    if (!configured || !u.file) continue
    const type = u.file.content_type || 'application/octet-stream'
    if (!/^(image|video)\//i.test(type)) continue
    const src = await presign({
      method: 'GET',
      host: `${r2.account}.r2.cloudflarestorage.com`,
      path: `/${s3Encode(r2.bucket)}/${s3Encode(u.file.storage_key, true)}`,
      query: {
        'response-content-disposition': 'inline',
        'response-content-type': type,
        'response-cache-control': 'private, max-age=3600',
      },
      accessKey: r2.accessKey,
      secretKey: r2.secretKey,
      region: 'auto',
      expires: LINK_SECONDS,
      now: now(),
    })
    updates.push({ id: u.id, kind: u.kind, note: u.note, date: u.date, src, content_type: type, width: u.file.width, height: u.file.height })
  }
  return reply(200, { ...result, updates })
}

// deno-lint-ignore no-explicit-any
const D = (globalThis as any).Deno
if (D?.serve) D.serve((req: Request) => handle(req, { env: (k) => D.env.get(k), makeClient: createClient }))
