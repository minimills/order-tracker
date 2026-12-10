#!/usr/bin/env node
/**
 * Test of LIVE UPDATES (migration 0072, src/lib/live, components/live):
 *  1. the dependency map src/lib/live/liveDeps.generated.ts is up to date
 *     (node scripts/gen-live-deps.mjs writes it);
 *  2. every screen that reads data in an effect is wired into live updates
 *     (useLiveReload / useLiveVersion / useLiveQuery / useLiveForm / onLive /
 *     useEditGuard) or says why not with a `// @live-exempt <reason>` line;
 *  3. every table made by a migration after 0072 is added to the Realtime
 *     publication (or listed in NOT_LIVE below with the reason);
 *  4. the bus: changes reach only the listeners of those tables, quick changes
 *     arrive as one batch, a catch-up reaches everyone, new rows glow.
 * The database half (publication, RLS, who changed a record) is
 * supabase/tests/live_updates_test.sql.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
let failed = 0
const check = (ok, what) => {
  if (ok) console.log(`  ✓ ${what}`)
  else {
    failed++
    console.error(`  ✗ ${what}`)
  }
}

console.log('1. Dependency map')
try {
  execFileSync(process.execPath, [join(root, 'scripts/gen-live-deps.mjs'), '--check'], { stdio: 'pipe' })
  check(true, 'liveDeps.generated.ts is up to date')
} catch (e) {
  check(false, `liveDeps.generated.ts is out of date: run node scripts/gen-live-deps.mjs\n${e.stdout ?? ''}${e.stderr ?? ''}`)
}

console.log('2. Every screen that reads data updates live')
const walk = (dir) =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? walk(p) : /\.(tsx?)$/.test(n) ? [p] : []
  })
const LIVE = /useLive(Reload|Version|Query|Form)\(|onLive\(|useEditGuard\(/
const missing = []
for (const f of walk(join(root, 'src'))) {
  const s = readFileSync(f, 'utf8')
  if (!/useEffect\(/.test(s) || !/\.(from|rpc)\('/.test(s)) continue
  if (LIVE.test(s)) continue
  const exempt = s.match(/\/\/ @live-exempt (.+)/)
  if (exempt && exempt[1].trim().length > 5) continue
  missing.push(relative(root, f))
}
check(missing.length === 0, missing.length ? `not wired into live updates (use useLiveReload, or add "// @live-exempt <reason>"):\n      ${missing.join('\n      ')}` : 'every data-reading screen uses the live layer or gives a reason')

console.log('3. New tables are published')
/** Tables made after 0072 that are deliberately not live, and why. */
const NOT_LIVE = {}
const migDir = join(root, 'supabase/migrations')
const migs = readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort()
const strip = (s) => s.replace(/--[^\n]*/g, '')
const published = new Set()
for (const f of migs) {
  const sql = strip(readFileSync(join(migDir, f), 'utf8'))
  for (const m of sql.matchAll(/alter\s+publication\s+supabase_realtime\s+add\s+table\s+([^;]+);/gi))
    for (const n of m[1].split(',')) published.add(n.trim().replace(/^public\./, '').toLowerCase())
  const w = sql.match(/wanted\s+text\[\]\s*:=\s*array\[([\s\S]*?)\];/i)
  if (w && /supabase_realtime/.test(sql)) for (const m of w[1].matchAll(/'([a-z_][a-z0-9_]*)'/g)) published.add(m[1])
}
const unpublished = []
for (const f of migs.filter((f) => Number(f.slice(0, 4)) > 72)) {
  const sql = strip(readFileSync(join(migDir, f), 'utf8'))
  for (const m of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/gi)) {
    const t = m[1].toLowerCase()
    if (!published.has(t) && !NOT_LIVE[t]) unpublished.push(`${t} (${f})`)
  }
}
check(unpublished.length === 0, unpublished.length ? `tables not in the Realtime publication: ${unpublished.join(', ')}` : 'every table made after 0072 is published')
const zeroSevenTwo = readFileSync(join(migDir, migs.find((f) => f.startsWith('0072'))), 'utf8')
for (const t of ['customers', 'orders', 'order_machines', 'payments', 'boards', 'board_stages', 'board_cards', 'board_checklist_items', 'board_time_pauses', 'notices', 'company_events', 'chat_messages', 'tech_calendar_entries', 'service_entries', 'time_entries', 'time_off_requests', 'freight_breakdowns', 'crates', 'notifications', 'app_settings', 'user_permissions', 'allowed_users'])
  check(published.has(t), `${t} is published`)
check(/relrowsecurity/.test(zeroSevenTwo) && /pg_policies/.test(zeroSevenTwo), '0072 publishes only tables with Row Level Security and a read policy')

console.log('4. The bus')
// bus.ts imports the generated map without an extension (Vite style); copy both
// into a scratch folder with the extension so Node can load them.
const dir = mkdtempSync(join(tmpdir(), 'live-bus-'))
writeFileSync(join(dir, 'liveDeps.generated.ts'), readFileSync(join(root, 'src/lib/live/liveDeps.generated.ts'), 'utf8'))
writeFileSync(join(dir, 'bus.ts'), readFileSync(join(root, 'src/lib/live/bus.ts'), 'utf8').replace("from './liveDeps.generated'", "from './liveDeps.generated.ts'"))
const bus = await import(pathToFileURL(join(dir, 'bus.ts')).href)
const tick = () => new Promise((r) => setTimeout(r, 5))

check(bus.tablesFor(['order_summary']).has('orders') && bus.tablesFor(['order_summary']).has('payments'), 'order_summary depends on orders and payments')
check(bus.tablesFor(['contact_search']).has('customers'), 'the contact picker search depends on customers')
check(bus.tablesFor(['my_permissions']).has('user_permissions'), 'my permissions depend on user_permissions')

const got = { orders: [], cards: [], all: [] }
const stops = [
  bus.onLive(['order_summary'], (c) => got.orders.push(c)),
  bus.onLive(['board_cards'], (c) => got.cards.push(c)),
  bus.onLive(null, (c) => got.all.push(c)),
]
bus.emitLive({ table: 'orders', type: 'UPDATE', id: 'o1', record: null })
bus.emitLive({ table: 'payments', type: 'INSERT', id: 'p1', record: null })
bus.emitLive({ table: 'orders', type: 'UPDATE', id: 'o2', record: null })
await tick()
check(got.orders.length === 1 && got.orders[0].length === 3, 'three quick changes reach the orders list as one batch')
check(got.cards.length === 0, 'a board does not reload for an order change')
check(got.all.length === 1, 'a listener for everything gets the batch')
check(bus.isFresh('payments', 'p1') && !bus.isFresh('orders', 'o1'), 'a new row glows, a changed one does not')
bus.forgetFresh('payments', 'p1')
check(!bus.isFresh('payments', 'p1'), 'no glow for your own new row')

bus.emitCatchUp()
await tick()
check(got.cards.length === 1 && got.cards[0][0].catchUp, 'a catch-up (reconnected, tab back) reaches every listener')
for (const s of stops) s()
bus.emitLive({ table: 'orders', type: 'UPDATE', id: 'o3', record: null })
await tick()
check(got.orders.length === 2, 'stopped listeners get nothing more')

if (failed) {
  console.error(`\n${failed} live update check(s) failed.`)
  process.exit(1)
}
console.log('\nLive update checks passed.')
