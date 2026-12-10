#!/usr/bin/env node
/**
 * Test of the customer order tracking page (runs in `npm test` and `npm run build`):
 *  1. The Edge Function supabase/functions/order-status/index.ts with a pretend
 *     database: refuses anything but POST, never sends the visitor's address
 *     (only a salted hash), passes the database's answer on, signs links only
 *     for shared photos / videos, never returns a storage key, drops unsafe
 *     links, answers 429 when the database says "rate_limited", leaves photos
 *     out when R2 is not set up.
 *  2. Its R2 link signing is the same code as the "files" function (tested
 *     against the AWS example by scripts/test-files.mjs).
 *  3. The public page src/tracker/tracker.html puts data on the page as text
 *     only, keeps the placeholders the Admin download fills in, and follows
 *     the wording rules.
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

const fnSource = readFileSync(join(root, 'supabase/functions/order-status/index.ts'), 'utf8')
const src = fnSource.replace(
  /import \{ createClient \} from 'npm:@supabase\/supabase-js@2'/,
  'const createClient = () => { throw new Error("not in tests") }',
)
const dir = mkdtempSync(join(tmpdir(), 'order-status-test-'))
const file = join(dir, 'fn.mjs')
writeFileSync(file, transformSync(src, { loader: 'ts', format: 'esm' }).code)
const fn = await import(pathToFileURL(file).href)
rmSync(dir, { recursive: true, force: true })

console.log('1. Edge Function with a pretend database')
const ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  R2_ACCOUNT_ID: 'acc',
  R2_ACCESS_KEY_ID: 'key',
  R2_SECRET_ACCESS_KEY: 'secret',
  R2_BUCKET: 'bmm-files',
}
let answer = null
const rpcCalls = []
const makeClient = (url, key) => {
  if (key !== 'service-key') throw new Error('the function must use the service role key')
  return {
    rpc: async (name, args) => {
      rpcCalls.push({ name, args })
      if (name === 'tracking_letterhead') return { data: { name: 'Belfast Mini Mills', phone: '902-555-0100' }, error: null }
      return { data: answer, error: null }
    },
  }
}
const post = (body, env = ENV, headers = {}) =>
  fn.handle(
    new Request('https://fn.test/order-status', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7, 10.0.0.1', ...headers } }),
    { env: (k) => env[k], makeClient, now: () => new Date('2026-12-08T12:00:00Z') },
  )

const get = await fn.handle(new Request('https://fn.test/order-status'), { env: (k) => ENV[k], makeClient })
check(get.status === 405, 'only POST is answered')
const pre = await fn.handle(new Request('https://fn.test/order-status', { method: 'OPTIONS' }), { env: (k) => ENV[k], makeClient })
check(pre.headers.get('access-control-allow-origin') === '*', 'any page may ask by default (the code is the key)')
const pre2 = await fn.handle(new Request('https://fn.test/order-status', { method: 'OPTIONS' }), { env: (k) => ({ ...ENV, TRACKING_ALLOWED_ORIGIN: 'https://myorder.minimills.net' })[k], makeClient })
check(pre2.headers.get('access-control-allow-origin') === 'https://myorder.minimills.net', 'TRACKING_ALLOWED_ORIGIN limits it to our page')

const lh = await (await post({ action: 'letterhead' })).json()
check(lh.ok && lh.company.name === 'Belfast Mini Mills', 'letterhead comes back before a code is typed')

answer = {
  ok: true,
  order_number: '86',
  percent: 42,
  steps: [{ key: 'confirmed', label: 'Confirmed', state: 'done', date: '2026-11-02' }],
  machines: [{ name: 'Carder - Large', serial: null, step_label: 'Assembly', percent: 55 }],
  updates: [
    { id: 'u1', kind: 'photo', note: 'Frame welded', date: '2026-12-01', file: { id: 'f1', storage_key: 'customer_update/u1/f1/frame.jpg', name: 'frame.jpg', content_type: 'image/jpeg', width: 1600, height: 1200 } },
    { id: 'u2', kind: 'video', note: 'First run', date: '2026-12-02', file: { id: 'f2', storage_key: 'customer_update/u2/f2/run.mp4', name: 'run.mp4', content_type: 'video/mp4', width: null, height: null } },
    { id: 'u3', kind: 'link', note: 'All photos', url: 'https://drive.google.com/drive/folders/abc', date: '2026-12-03' },
    { id: 'u4', kind: 'link', note: 'Bad', url: 'javascript:alert(1)', date: '2026-12-03' },
    { id: 'u5', kind: 'photo', note: 'Odd file', date: '2026-12-03', file: { id: 'f5', storage_key: 'customer_update/u5/f5/page.html', name: 'page.html', content_type: 'text/html' } },
  ],
  company: { name: 'Belfast Mini Mills' },
}
rpcCalls.length = 0
const res = await post({ action: 'lookup', code: 'bmm-7k4p-q9xd' })
const out = await res.json()
const call = rpcCalls.find((c) => c.name === 'tracking_lookup')
check(call && call.args.p_code === 'bmm-7k4p-q9xd', 'the code is passed to tracking_lookup as typed (the database tidies it)')
check(call && !String(call.args.p_ip).includes('203.0.113.7') && /^[0-9a-f]{40}$/.test(call.args.p_ip), 'only a hash of the visitor address reaches the database')
const again = await fn.addressHash('203.0.113.7', 'service-key')
check(call && call.args.p_ip === again, 'the same visitor gives the same hash (for the limits)')
check(res.headers.get('cache-control') === 'no-store', 'answers are never cached')
check(out.ok && out.order_number === '86' && out.percent === 42, 'the database answer is passed on')
const withoutLinks = JSON.stringify({ ...out, updates: out.updates.map(({ src: _src, ...u }) => u) })
check(!withoutLinks.includes('storage_key') && !withoutLinks.includes('customer_update/'), 'no storage keys leave the function (only inside the signed links)')
const photo = out.updates.find((u) => u.id === 'u1')
const video = out.updates.find((u) => u.id === 'u2')
check(photo?.src?.startsWith('https://acc.r2.cloudflarestorage.com/bmm-files/customer_update/u1/f1/frame.jpg?') && photo.src.includes('X-Amz-Expires=3600'), 'shared photos get a signed link (one hour)')
check(video?.src?.includes('response-content-type=video%2Fmp4'), 'videos are signed to play in the browser')
check(out.updates.some((u) => u.id === 'u3' && u.url.startsWith('https://drive.google.com')), 'shared links are passed on')
check(!out.updates.some((u) => u.id === 'u4'), 'a link that is not a web address is dropped')
check(!out.updates.some((u) => u.id === 'u5'), 'files that are not photos or videos are dropped')

const noR2 = await (await post({ action: 'lookup', code: 'BMM-7K4P-Q9XD' }, { SUPABASE_URL: ENV.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'service-key' })).json()
check(noR2.ok && noR2.updates.length === 1 && noR2.updates[0].kind === 'link', 'without R2 keys photos and videos are left out, links stay')

answer = { ok: false, error: 'rate_limited', retry_minutes: 15 }
const limited = await post({ action: 'lookup', code: 'BMM-2222-2222' })
check(limited.status === 429 && (await limited.json()).error === 'rate_limited', 'too many wrong codes = 429')
answer = { ok: false, error: 'not_found' }
const wrong = await (await post({ action: 'lookup', code: 'BMM-2222-2222' })).json()
check(wrong.ok === false && wrong.error === 'not_found' && Object.keys(wrong).length === 2, 'a wrong code says nothing else')
const big = await fn.handle(new Request('https://fn.test/order-status', { method: 'POST', body: 'x'.repeat(5000) }), { env: (k) => ENV[k], makeClient })
check(big.status === 400, 'large requests are refused')
const noKeys = await post({ action: 'lookup', code: 'x' }, {})
check(noKeys.status === 500, 'refuses when the Supabase settings are missing')

console.log('2. Same R2 signing code as the "files" function')
const block = (s) => s.slice(s.indexOf('// --- sigv4 start ---'), s.indexOf('// --- sigv4 end ---'))
check(block(fnSource) === block(readFileSync(join(root, 'supabase/functions/files/index.ts'), 'utf8')), 'the signing block is identical (copy it again when the files function changes)')
check(/Verify JWT" OFF/.test(fnSource), 'the deploy note says Verify JWT OFF (customers have no login)')

console.log('3. The public page')
const page = readFileSync(join(root, 'src/tracker/tracker.html'), 'utf8')
const script = page.slice(page.indexOf('<script>'), page.indexOf('</script>'))
check(page.includes("'__ORDER_STATUS_URL__'") && page.includes('__CONNECT_SRC__'), 'keeps the placeholders the Admin download fills in')
check(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(script), 'data is put on the page as text only')
check(page.includes('Content-Security-Policy') && page.includes("default-src 'none'"), 'has a strict content security policy')
check(page.includes('noopener noreferrer'), 'shared links open safely in a new tab')
check(page.includes('history.replaceState'), 'the code is taken out of the address bar')
const visible = page.replace(/<script>[\s\S]*?<\/script>/, '').replace(/<style>[\s\S]*?<\/style>/, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ')
const strings = [...script.matchAll(/'([^'\\]*(?:\\.[^'\\]*)*)'/g)].map((m) => m[1]).join(' ')
check(!/\btick(ed|s)?\b/i.test(visible + strings), 'never says "tick"')
check(!/[A-Za-z]!(\s|$)/.test(visible + ' ' + strings), 'no exclamation marks')
check(!/\p{Extended_Pictographic}/u.test(visible + strings), 'no emojis')
check(!/\b(Oops|Something went wrong)\b/i.test(visible + strings), 'calm error messages')
check(!/\d+px/.test(page.replace(/<style>[\s\S]*?<\/style>/, '')) && !/font-size:\s*\d+px/.test(page), 'sizes in rem (px only for borders and rings)')

if (failed) {
  console.error(`\n${failed} order tracking check(s) failed.`)
  process.exit(1)
}
console.log('\nOrder tracking checks passed.')
