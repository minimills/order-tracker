#!/usr/bin/env node
/**
 * Test of the menu groups, the type-to-search dropdowns and the editor's
 * styles (runs in `npm test` and `npm run build`, migration 0067):
 *  - every menu page is in exactly one place, the highlighted item matches the address;
 *  - no plain <select> is left in the app (every dropdown is <SearchSelect>);
 *  - typing narrows the list (several words, accents, group names);
 *  - only the editor's own styles (font, size, colour, highlight) are kept.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { register } from 'node:module'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
// The app imports its own files without ".ts" (Vite adds it); do the same here.
register(
  'data:text/javascript,' +
    encodeURIComponent(
      "export async function resolve(s, c, next) { try { return await next(s, c) } catch (e) { if (s.startsWith('.') && !/\\.[a-z]+$/.test(s)) return next(s + '.ts', c); throw e } }",
    ),
)
const load = (p) => import(pathToFileURL(join(root, p)).href)
const nav = await load('src/lib/permissions/nav.ts')
const search = await load('src/lib/searchSelect.ts')
const rich = await load('src/lib/richText.ts')
let failed = 0
const check = (ok, what) => {
  if (ok) console.log(`  ✓ ${what}`)
  else {
    failed++
    console.error(`  ✗ ${what}`)
  }
}

console.log('Menu')
const all = nav.NAV_MENU.flatMap((e) => (nav.isNavGroup(e) ? e.children : [e]))
const addresses = all.map((i) => i.to)
check(new Set(addresses).size === addresses.length, 'every page is in the menu once')
const groups = nav.NAV_MENU.filter(nav.isNavGroup)
check(groups.every((g) => /^[a-z_]{1,30}$/.test(g.id)), 'group ids are what the database accepts')
check(
  ['Orders', 'Machines', 'Schedule', 'Timesheets', 'Office', 'Reports'].every((l) => groups.some((g) => g.label === l)),
  'the six groups are there',
)
const at = (path, search = '') => nav.activeNavItem(all, path, search)?.to ?? null
check(at('/orders') === '/orders', 'Order List on /orders')
check(at('/orders/new') === '/orders/new', 'New Order on /orders/new')
check(at('/orders/123') === null, 'an order page highlights nothing of the list (end match)')
check(at('/machines') === '/machines', 'Machines on /machines')
check(at('/machines', '?tab=stock') === '/machines?tab=stock', 'Stock on /machines?tab=stock')
check(at('/machines/abc') === '/machines', 'Machines on a machine page')
check(at('/reports/machines') === '/reports/machines', 'Machine Reports on /reports/machines')
check(at('/admin/users') === '/admin', 'Admin on an admin page')
check(!nav.NAV_ITEMS.some((i) => i.to.includes('?')), 'start pages are plain addresses')

console.log('Dropdowns')
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (name.endsWith('.tsx')) out.push(p)
  }
  return out
}
const plain = walk(join(root, 'src')).filter((f) => /<select[\s>]/.test(readFileSync(f, 'utf8')) && !f.endsWith('SearchSelect.tsx'))
check(plain.length === 0, `no plain <select> left${plain.length ? `: ${plain.map((f) => relative(root, f)).join(', ')}` : ''}`)
const opts = [
  { label: 'Belfast Mini Mills', group: null },
  { label: 'Montréal Fibre Co', group: 'Canada' },
  { label: 'Texas Wool', group: 'United States' },
]
check(search.matchOptions(opts, '').length === 3, 'empty search shows everything')
check(search.matchOptions(opts, 'mini belf').length === 1, 'several words in any order')
check(search.matchOptions(opts, 'montreal')[0]?.label === 'Montréal Fibre Co', 'accents are ignored')
check(search.matchOptions(opts, 'united')[0]?.label === 'Texas Wool', 'group names are searched too')
check(search.matchOptions(opts, 'zzz').length === 0, 'no match gives nothing')

console.log('Editor styles')
check(rich.cleanStyle('font-family: "Times New Roman", Times, serif; font-size: 18px; color: #b91c1c') === 'font-family: Times New Roman, Times, serif; font-size: 18px; color: #b91c1c', 'font, size and colour are kept')
check(rich.cleanStyle('background-color: rgb(254, 240, 138)') === 'background-color: rgb(254, 240, 138)', 'highlight colour is kept')
check(rich.cleanStyle('font-family: Comic Sans MS') === '', 'fonts not in the list are dropped')
check(rich.cleanStyle('font-size: 99px') === '', 'sizes not in the list are dropped')
check(rich.cleanStyle('background: url(https://x.test/a.png); position: fixed') === '', 'other styles are dropped')
check(rich.cleanStyle('color: expression(alert(1))') === '', 'unsafe values are dropped')
check(rich.FONT_SIZES.filter((s) => s.value).every((s) => /^(12|18|24|32)px$/.test(s.value)), 'sizes match the email function (send-email MESSAGE_STYLES)')
const fn = readFileSync(join(root, 'supabase/functions/send-email/index.ts'), 'utf8')
check(fn.includes("'font-size': [/^(12|18|24|32)px$/]"), 'the email function keeps the same sizes')

if (failed) {
  console.error(`\n${failed} check(s) failed.`)
  process.exit(1)
}
console.log('\n✓ Menu, dropdown and editor checks passed.')
