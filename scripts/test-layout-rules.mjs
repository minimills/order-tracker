#!/usr/bin/env node
/**
 * Checks for the December 2026 layout and contact fixes (part of `npm test`):
 *  3. Contacts → "Add Person" on a company opens a pop-up (AddPersonDialog)
 *     that saves the person linked to the company. The bug: it linked to
 *     /contacts/new, which React drew with the SAME page instance as the
 *     company, so the form never appeared. Both contact routes are keyed now.
 *  4. Settings and Admin card areas are masonry (CSS columns), not a grid
 *     whose rows are as tall as their tallest card (the empty gaps).
 *  5. Cards and panels side by side are only as tall as their own content
 *     (the align-self rule in src/index.css).
 *  6. Themed scrollbars: on any device with a mouse or trackpad, a visible
 *     rounded track and thumb for light, dark, glass and the menu, a Firefox
 *     fallback, and nothing in the app turning them off.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (p) => readFileSync(root + p, 'utf8')
let failures = 0
const ok = (cond, what) => {
  console.log(`${cond ? '✓' : '✗'} ${what}`)
  if (!cond) failures++
}
const walk = (dir) =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? walk(p) : [p]
  })

// 3. Add Person
const app = read('src/App.tsx')
const contact = read('src/pages/ContactPage.tsx')
const dialog = read('src/components/contacts/AddPersonDialog.tsx')
ok(/path="contacts\/new"[^\n]*<ContactPage key="new" \/>/.test(app) && /path="contacts\/:id"[^\n]*<KeyedContactPage \/>/.test(app) && /<ContactPage key=\{id\} \/>/.test(app),
  'contact routes are keyed: /contacts/new and each /contacts/:id get their own page')
ok(!contact.includes('/contacts/new?company='), 'the company page does not send "Add Person" to /contacts/new')
ok(/onClick=\{\(\) => setAddingPerson\(true\)\}[\s\S]{0,80}Add Person/.test(contact) && contact.includes('<AddPersonDialog'), '"Add Person" opens the pop-up form')
ok(/parent_id: company\.id/.test(dialog) && /is_company: false/.test(dialog) && dialog.includes('saveContact('), 'the pop-up saves a person linked to the company')
ok(/onCreated=\{\(\) => \{[\s\S]{0,80}void load\(\)/.test(contact), 'after saving, the company page reloads its People list')

// 4. Settings / Admin masonry
const settings = read('src/pages/SettingsPage.tsx')
const form = read('src/components/form.tsx')
ok(/className="columns-\[21rem\] gap-4 \[&>\*\]:mb-4 \[&>\*\]:break-inside-avoid"/.test(settings), 'Settings cards are in a masonry layout')
ok(!/grid-column|grid-template-columns/.test(settings), 'Settings has no grid rows or column spans left (the source of the gaps)')
ok(/cardGridClass = 'columns-\[26rem\][^']*break-inside-avoid/.test(form), 'Admin card areas (cardGridClass) are masonry too')
for (const f of walk(root + 'src').filter((p) => p.endsWith('.tsx'))) {
  const src = readFileSync(f, 'utf8')
  if (src.includes('cardGridClass') && /\[grid-column:/.test(src)) ok(false, `${f.slice(root.length)}: uses [grid-column:…] inside a masonry card area (use [column-span:all])`)
}

// 5. Card heights
const css = read('src/index.css')
const heightRule = css.match(/:is\(\.grid, \.flex:not\(\.flex-col\)\):not\(\[class\*='items-'\]\)\s*>\s*:is\([^)]*\)\.border:is\(\.rounded-md, \.rounded-lg, \.rounded-xl\):not\(([^)]*)\)\s*\{\s*align-self: start;/)
ok(Boolean(heightRule), 'side-by-side bordered cards and panels keep their own height (align-self: start)')
ok(heightRule && /\.h-full/.test(heightRule[1]) && /min-h-/.test(heightRule[1]) && /\.flex-1/.test(heightRule[1]), 'boxes with a set height (board columns, chat panes, h-full) are left alone')

// 6. Scrollbars
const sb = css.slice(css.indexOf('Scrollbars ('))
ok(/@media \(any-pointer: fine\)/.test(sb), 'scrollbars styled on every device with a mouse or trackpad (phones keep the system scrollbar)')
for (const sel of [':root', 'html.dark', 'html.glass', 'html.glass.dark', '.keep-dark', '.keep-light']) {
  const block = sb.match(new RegExp(sel.replace(/\./g, '\\.') + '[^{]*\\{([^}]*)\\}'))
  ok(block && /--sb-track/.test(block[1]) && /--sb-thumb:/.test(block[1]) && /--sb-thumb-hover/.test(block[1]), `scrollbar colours for ${sel}`)
}
ok(/::-webkit-scrollbar-track \{[^}]*background-color: var\(--sb-track\)[^}]*border-radius: 9999px/.test(sb), 'a visible rounded track')
ok(/::-webkit-scrollbar-thumb \{[^}]*border-radius: 9999px[^}]*background-color: var\(--sb-thumb\)/.test(sb), 'a rounded themed thumb')
ok(/::-webkit-scrollbar-thumb:hover[^{]*\{[^}]*border-width: 1px/.test(sb), 'the thumb widens under the pointer (easy to grab)')
ok(/@supports not selector\(::-webkit-scrollbar\)[\s\S]*scrollbar-color: var\(--sb-thumb\) var\(--sb-track\)/.test(sb), 'Firefox gets the same colours')
const offenders = walk(root + 'src')
  .filter((p) => /\.(tsx|ts|css)$/.test(p) && !p.endsWith('index.css'))
  .filter((p) => /scrollbar-width|scrollbar-color|::-webkit-scrollbar|scrollbar-none|no-scrollbar/.test(readFileSync(p, 'utf8')))
ok(offenders.length === 0, `nothing else in the app turns the themed scrollbars off${offenders.length ? ': ' + offenders.map((p) => p.slice(root.length)).join(', ') : ''}`)
ok(!/scrollbar-width|scrollbar-color/.test(css.slice(0, css.indexOf('Scrollbars ('))), 'no standard scrollbar properties before the block (in Chrome they would switch the rounded style off)')

if (failures) {
  console.error(`\n${failures} layout check(s) failed`)
  process.exit(1)
}
console.log('✓ Layout and contact test passed')
