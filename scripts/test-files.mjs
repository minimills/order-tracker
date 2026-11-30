#!/usr/bin/env node
/**
 * Test of file storage (runs in `npm test` and `npm run build`):
 *  1. The R2 link signing in supabase/functions/files/index.ts gives exactly
 *     the signature of the AWS documentation example (presigned GET).
 *  2. The Edge Function, with a pretend database and a pretend R2, refuses
 *     when not set up, asks the database as the person, signs upload and view
 *     links only for files the database allowed, and refuses oversize uploads.
 *  3. The pure rules in src/lib/fileRules.ts (photo size, names, warnings).
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transformSync } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
let failed = 0
const check = (ok, what) => {
  if (ok) console.log(`  ✓ ${what}`)
  else {
    failed++
    console.error(`  ✗ ${what}`)
  }
}

// Load the Edge Function without Deno (the Supabase client import is replaced).
const src = readFileSync(join(root, 'supabase/functions/files/index.ts'), 'utf8').replace(
  /import \{ createClient \} from 'npm:@supabase\/supabase-js@2'/,
  'const createClient = () => { throw new Error("not in tests") }',
)
const dir = mkdtempSync(join(tmpdir(), 'files-test-'))
const file = join(dir, 'files.mjs')
writeFileSync(file, transformSync(src, { loader: 'ts', format: 'esm' }).code)
const fn = await import(pathToFileURL(file).href)
rmSync(dir, { recursive: true, force: true })

console.log('1. Link signing (AWS documentation example)')
const url = await fn.presign({
  method: 'GET',
  host: 'examplebucket.s3.amazonaws.com',
  path: '/test.txt',
  accessKey: 'AKIAIOSFODNN7EXAMPLE',
  secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
  expires: 86400,
  now: new Date('2013-05-24T00:00:00Z'),
})
check(url.endsWith('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'), 'signature matches the AWS example')
check(url.includes('X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request'), 'credential scope is encoded')
check(fn.s3Encode("a b/c(1)'.pdf", true) === 'a%20b/c%281%29%27.pdf', 'paths are encoded the way S3 expects')
check(fn.disposition('plan.pdf', 'application/pdf', false).startsWith('inline;'), 'PDFs open in the browser')
check(fn.disposition('page.html', 'text/html', false).startsWith('attachment;'), 'web pages are always downloaded, never opened')
check(fn.disposition('Café.jpg', 'image/jpeg', true).includes("filename*=UTF-8''Caf%C3%A9.jpg"), 'download names keep accents')

console.log('2. Edge Function with a pretend database and R2')
const calls = []
let headSize = 2000
function makeClient() {
  return {
    auth: { getUser: async (t) => (t === 'good' ? { data: { user: { id: 'u1' } }, error: null } : { data: null, error: { message: 'bad' } }) },
    rpc: async (name, args) => {
      calls.push([name, args])
      switch (name) {
        case 'can_admin':
          return { data: args.p_area === 'files', error: null }
        case 'file_begin_upload':
          if (args.p.record_id === 'not-mine') return { data: null, error: { code: '42501', message: 'You do not have permission to add files here.' } }
          return { data: { id: 'f1', storage_key: 'machine/m1/f1/plan.pdf' }, error: null }
        case 'file_pending':
          return { data: { storage_key: 'machine/m1/f1/plan.pdf', size: 2000, name: 'plan.pdf' }, error: null }
        case 'file_settings':
          return { data: { max_file_mb: 25 }, error: null }
        case 'file_finish_upload':
          return { data: { id: 'f1', status: 'ready', size_bytes: args.p_size }, error: null }
        case 'file_links_check':
          // The database only returns the files the person may see.
          return { data: args.p_ids.filter((i) => i === 'f1').map((id) => ({ id, storage_key: 'machine/m1/f1/plan.pdf', name: 'plan.pdf', content_type: 'application/pdf' })), error: null }
        default:
          return { data: null, error: null }
      }
    },
  }
}
const r2Calls = []
const fakeFetch = async (u, init = {}) => {
  r2Calls.push([init.method ?? 'GET', u])
  if ((init.method ?? 'GET') === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(headSize) } })
  if ((init.method ?? 'GET') === 'GET') return new Response('<ListBucketResult/>', { status: 200 })
  return new Response(null, { status: 204 })
}
const env = (withR2) => (k) =>
  ({ SUPABASE_URL: 'https://x.supabase.co', SUPABASE_ANON_KEY: 'anon', ...(withR2 ? { R2_ACCOUNT_ID: 'acc', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret', R2_BUCKET: 'bmm-files' } : {}) })[k]
const call = async (body, withR2 = true, token = 'good') => {
  const res = await fn.handle(
    new Request('https://x/functions/v1/files', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }),
    { env: env(withR2), makeClient, fetch: fakeFetch, now: () => new Date('2026-11-30T12:00:00Z') },
  )
  return { status: res.status, body: await res.json() }
}

let r = await call({ action: 'begin' }, true, 'bad')
check(r.status === 401, 'refuses without a valid login')
r = await call({ action: 'begin', record_type: 'machine', record_id: 'm1', name: 'plan.pdf', size: 2000 }, false)
check(r.status === 503 && /not set up/.test(r.body.error), 'explains when the R2 keys are missing')
r = await call({ action: 'begin', record_type: 'machine', record_id: 'not-mine', name: 'plan.pdf', size: 2000 })
check(r.status === 403, 'passes on the database refusal (no permission)')
r = await call({ action: 'begin', record_type: 'machine', record_id: 'm1', name: 'plan.pdf', size: 2000 })
check(r.status === 200 && r.body.upload_url.startsWith('https://acc.r2.cloudflarestorage.com/bmm-files/machine/m1/f1/plan.pdf?'), 'upload link points at the private bucket')
check(r.body.upload_url.includes('X-Amz-Expires=900'), 'upload link lasts 15 minutes')
check(calls.some(([n]) => n === 'file_begin_upload'), 'the database is asked first, as the person')
r = await call({ action: 'finish', file_id: 'f1' })
check(r.status === 200 && r.body.file.status === 'ready' && r2Calls.some(([m]) => m === 'HEAD'), 'finish checks the file arrived')
headSize = 50 * 1024 * 1024
r = await call({ action: 'finish', file_id: 'f1' })
check(r.status === 400 && r2Calls.some(([m]) => m === 'DELETE'), 'a file larger than announced is removed')
r = await call({ action: 'links', ids: ['f1', 'f2'] })
check(Object.keys(r.body.links).join() === 'f1', 'links only for files the database allowed')
check(r.body.links.f1.includes('X-Amz-Expires=300') && r.body.links.f1.includes('response-content-disposition=inline'), 'view links last 5 minutes and open in the browser')
r = await call({ action: 'status' })
check(r.status === 200 && r.body.reachable === true, 'status checks the bucket can be reached')

console.log('3. Photo and file rules')
const rules = await import(pathToFileURL(join(root, 'src/lib/fileRules.ts')).href)
const fit = rules.fitWithin(4032, 3024, 1600)
check(fit.width === 1600 && fit.height === 1200, 'a 4032×3024 phone photo becomes 1600×1200')
check(rules.fitWithin(800, 600, 1600).width === 800, 'small photos are never enlarged')
check(rules.fitWithin(3024, 4032, 1600).height === 1600, 'portrait photos keep their long side at 1600')
check(rules.isShrinkablePhoto('image/heic', 'IMG_1.HEIC') && !rules.isShrinkablePhoto('image/gif', 'a.gif'), 'HEIC photos are shrunk, GIFs kept')
check(rules.photoName('IMG_0042.HEIC') === 'IMG_0042.jpg', 'shrunk photos are named .jpg')
check(rules.usageState(79.9, 80) === 'ok' && rules.usageState(80, 80) === 'warn' && rules.usageState(100, 80) === 'full', 'warning at 80 %, full at 100 %')
check(rules.fileProblem('a.mov', 30 * 1024 * 1024, 25) !== null && rules.fileProblem('a.pdf', 1000, 25) === null, 'the size limit is checked before sending')

if (failed) {
  console.error(`✗ File storage test failed (${failed}).`)
  process.exit(1)
}
console.log('✓ File storage test passed.')
