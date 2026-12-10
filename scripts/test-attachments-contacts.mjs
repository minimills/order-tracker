#!/usr/bin/env node
/**
 * Test of migration 0075's app side (runs in `npm test` and `npm run build`):
 * - send-email's check of the files from "Attach Files" (count, base64, total size),
 * - every email window that a person sends from has Attach Files,
 * - chat sends its files with the message, notices and events show theirs,
 * - the Contacts list: "Probably companies", filters, sorting, grouping,
 *   pages of 50 ("1–50 of 812") and the address that keeps them,
 * - names split into first / last, and import matching with the type from the file.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (p) => readFileSync(join(root, p), 'utf8')
let failed = 0
const check = (ok, what) => {
  if (ok) console.log(`  ✓ ${what}`)
  else {
    failed++
    console.error(`  ✗ ${what}`)
  }
}

// ---------------------------------------------------------------------------
console.log('1. send-email: files from Attach Files')
const fn = read('supabase/functions/send-email/index.ts')
const start = fn.indexOf('export function readExtraFiles')
const end = fn.indexOf('\nconst SIGNATURE_LOGO_CID')
check(start > 0 && end > start, 'readExtraFiles is in send-email')
const dir = mkdtempSync(join(tmpdir(), 'bmm-attach-'))
const maxMatch = /export const MAX_EXTRA_FILES = (\d+)/.exec(fn)
check(!!maxMatch, 'MAX_EXTRA_FILES is set')
writeFileSync(join(dir, 'extra.ts'), `type Json = any\nconst MAX_EXTRA_FILES = ${maxMatch?.[1] ?? 20}\n${fn.slice(start, end)}\n`)
const { readExtraFiles } = await import(pathToFileURL(join(dir, 'extra.ts')).href)
rmSync(dir, { recursive: true, force: true })
const b64 = (s) => Buffer.from(s).toString('base64')
const ok = readExtraFiles([{ name: 'quote.pdf', content_type: 'application/pdf', base64: b64('hello world') }], 1024)
check(!ok.error && ok.list.length === 1 && ok.bytes === 11, 'one small file is accepted with its real size')
check(ok.list[0].filename === 'quote.pdf' && ok.list[0].contentType === 'application/pdf' && ok.list[0].encoding === 'base64', 'sent as a base64 attachment with its type')
check(readExtraFiles([{ name: 'a', base64: b64('x'.repeat(2000)) }], 1024).error?.includes('at most'), 'over the limit is refused in plain words')
check(readExtraFiles([{ name: 'a', base64: 'not base64!' }], 1024).error?.includes('could not be read'), 'a damaged file is refused')
check(readExtraFiles(Array.from({ length: 21 }, () => ({ name: 'a', base64: b64('x') })), 1e9).error?.includes('at most 20'), 'more than 20 files are refused')
check(readExtraFiles([{ name: '../../etc/passwd\r\n', base64: b64('x') }], 1024).names[0] === '..-..-etc-passwd-', 'file names cannot carry paths or line breaks')
check(readExtraFiles([{ name: 'x.bin', content_type: 'text/html; x', base64: b64('x') }], 1024).list[0].contentType === 'application/octet-stream', 'odd content types become a plain download')
check(/has_perm', \{ p_key: 'email\.attachments'/.test(fn), 'send-email checks the email.attachments permission')
check(/attachment_names/.test(fn), 'the email log records the attachment names')

console.log('2. Email windows offer Attach Files')
for (const f of [
  'src/components/contacts/ContactEmailDialog.tsx',
  'src/components/reminders/ReminderDialog.tsx',
  'src/components/order/TrackingEmailDialog.tsx',
  'src/components/ce/CeEmailDialog.tsx',
  'src/pages/CertificatePage.tsx',
  'src/pages/FreightQuotePage.tsx',
  'src/components/admin/WelcomeEmailDialog.tsx',
]) {
  const s = read(f)
  check(s.includes('<AttachFiles') && s.includes('prepareEmailAttachments') && (s.includes('extra_files') || s.includes('sendWelcome(')), `${f.split('/').pop()}: Attach Files, warning before sending, files sent`)
}
check(read('src/lib/welcome.ts').includes('extra_files'), 'the welcome email sends the attached files')
check(read('src/lib/emailAttachments.ts').includes('confirmAction'), 'a warning is shown before sending attachments')

console.log('3. Chat, notices and events')
const conv = read('src/components/chat/Conversation.tsx')
check(conv.includes('p_files') && conv.includes('onPasteCapture') && conv.includes('onDrop') && conv.includes('capture="environment"'), 'chat: paperclip, camera, drag and drop, paste, files sent with the message')
check(!conv.includes('available in a future update'), 'the chat placeholder is gone')
check(read('src/components/chat/ChatFiles.tsx').includes('MessageFiles'), 'chat messages show pictures and file cards')
check(read('src/components/notices/NoticeDialog.tsx').includes('recordType="notice"'), 'notices take attachments')
check(read('src/components/notices/EventDialog.tsx').includes('recordType="company_event"'), 'events take attachments')
check(read('src/components/notices/NoticeCard.tsx').includes('FilesPanel'), 'notice cards show their attachments')
const mig = read('supabase/migrations/0075_attachments_contacts_upgrade.sql')
check(/chat_is_member\(p_id\)/.test(mig) && /notice_visible\(p_id\)/.test(mig) && /event_visible\(p_id\)/.test(mig), 'file_access: members only for chat, the audience for notices and events')

// ---------------------------------------------------------------------------
console.log('4. Contacts list')
const L = await import(pathToFileURL(join(root, 'src/lib/contactList.ts')).href)
const mk = (id, name, extra = {}) => ({
  id,
  name,
  is_company: false,
  parent_id: null,
  parent_name: null,
  company: null,
  job_title: null,
  emails: [],
  phones: [],
  country: null,
  state_province: null,
  tags: [],
  archived: false,
  created_at: '2026-01-01T12:00:00Z',
  updated_at: '2026-01-01T12:00:00Z',
  order_count: 0,
  machine_count: 0,
  owner_email: null,
  ...extra,
})
const list = [
  mk('1', 'Ann Lee', { company: 'Yarrow Mill', country: 'Canada', state_province: 'PE', tags: ['Customer'], order_count: 2, owner_email: 'bo@x.ca' }),
  mk('2', 'Yarrow Mill', { country: 'Canada', state_province: 'NS' }),
  mk('3', 'Sunny Acres Farm LLC', { country: 'United States', tags: ['Lead'], machine_count: 1, created_at: '2026-05-02T12:00:00Z', updated_at: '2026-06-01T12:00:00Z' }),
  mk('4', 'Fibre Co.', { is_company: true, country: 'Canada' }),
  mk('5', 'Bob Smith', { emails: ['bob@ex.com'], phones: [{ label: 'Phone', number: '902-555-0101' }] }),
  mk('6', 'Studio Nord', { archived: true }),
  mk('7', 'Mary Farmer'),
  mk('8', 'Coco Chanel'),
]
const idx = L.companyNameIndex(list)
const likely = list.filter((c) => L.likelyCompanyReason(c, idx)).map((c) => c.id)
check(likely.includes('2'), 'a person named like another contact’s company is probably a company')
check(likely.includes('3'), '“Farm”, “LLC” make a name look like a business')
check(!likely.includes('4'), 'companies are never listed')
check(!likely.includes('7') && !likely.includes('8'), '“Farmer” and “Coco” are not business words (whole words only)')
check(!likely.includes('1') && !likely.includes('5'), 'ordinary names are not listed')
check(L.businessWordsIn('Ste-Anne Fibres Inc.').join() === 'fibres,inc', 'business words found with punctuation and plurals')

const st = (p) => L.readListState(new URLSearchParams(p))
const f = (p) => L.filterContacts(list, st(p)).map((c) => c.id).join()
check(f('') === '1,2,3,4,5,7,8', 'archived contacts are left out by default')
check(f('archived=1') === '6', 'Show archived lists only archived ones')
check(f('type=company') === '4', 'companies only')
check(f('likely=1') === '2,3', '“Probably companies”')
check(f('country=Canada&state=PE') === '1', 'country and province / state')
check(f('tag=Customer') === '1' && f('tag=Customer|Lead') === '', 'tags (every chosen tag must be there)')
check(f('orders=yes') === '1' && f('machines=yes') === '3' && f('orders=no&machines=no').split(',').length === 5, 'has orders, has machines')
check(f('owner=bo@x.ca') === '1' && !f('owner=none').includes('1'), 'owner, and no owner')
check(f('cfrom=2026-05-01') === '3' && f('uto=2026-02-01').split(',').length === 6, 'created and updated dates')
check(f('q=9025550101') === '5' && f('q=yarrow') === '1,2', 'search covers phone digits and company')

const sorted = L.sortContacts(list.slice(0, 5), 'orders', 'desc').map((c) => c.id)
check(sorted[0] === '1', 'sorting by orders, most first')
check(L.sortContacts(list.slice(0, 5), 'name', 'asc').map((c) => c.name)[0] === 'Ann Lee', 'sorting by name')
check(L.sortContacts([list[4], list[0]], 'country', 'asc')[1].id === '5', 'contacts without a country go last')

const g = L.groupContacts(list.slice(0, 5), 'company')
check(g.at(-1).label === 'No company' && g.some((x) => x.key === 'Yarrow Mill' && x.rows.length === 1), 'group by company (“No company” last)')
const gt = L.groupContacts(list.slice(0, 5), 'tag')
check(gt.map((x) => x.label).join() === 'Customer,Lead,No tag', 'group by tag')
check(L.groupContacts(list, 'country')[0].label === 'Canada', 'group by country')

const pi = L.pageInfo(812, 1)
check(L.pageText(pi) === '1–50 of 812' && pi.pages === 17, '“1–50 of 812” and 17 pages')
check(L.pageText(L.pageInfo(812, 17)) === '801–812 of 812', 'the last page')
check(L.pageInfo(812, 99).page === 17 && L.pageInfo(0, 3).page === 1 && L.pageText(L.pageInfo(0, 1)) === '0 of 0', 'a page past the end shows the last one')
check(L.pageRows(Array.from({ length: 120 }, (_, i) => i), L.pageInfo(120, 3)).join() === '100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115,116,117,118,119', 'rows of a page')

const state = { ...L.EMPTY_STATE, q: 'mill', tags: ['A', 'B'], country: 'Canada', orders: 'yes', likely: true, sort: 'updated', dir: 'desc', group: 'tag', page: 3 }
const back = L.readListState(L.writeListState(state, new URLSearchParams('view=list')))
check(JSON.stringify(back) === JSON.stringify(state), 'filters, sorting, grouping and the page survive the address (going back from a contact)')
check(L.writeListState(state, new URLSearchParams('view=list')).get('view') === 'list', 'other address keys are kept')
check(L.readListState(new URLSearchParams('page=-4&sort=evil&cfrom=yesterday')).page === 1, 'bad values in the address are ignored')
check(!L.filterParams(new URLSearchParams('q=a&page=4&view=list')).includes('page'), 'a saved favourite keeps the filters, not the page')
check(L.activeFilterCount(state) === 4, 'filters in use are counted')

console.log('5. Names, import and the contact page')
const R = await import(pathToFileURL(join(root, 'src/lib/contactRules.ts')).href)
check(JSON.stringify(R.splitName('Ann Marie Lee')) === '{"first":"Ann Marie","last":"Lee"}' && R.splitName('Cher').last === '', 'names split into first and last')
const saved = [{ id: 'p1', name: 'Yarrow Mill', company: null, emails: [], is_company: false, archived: false }]
const draft = { name: 'Yarrow Mill', is_company: true, emails: [], phones: [], addresses: {}, tags: [] }
check(R.findMatch(draft, saved) === null, 'without the type from the file a company does not match a saved person')
const m = R.findMatch(draft, saved, true)
check(m?.id === 'p1' && m.reason.includes('becomes a company'), 'with “Is a Company” from the file the saved person is updated and becomes a company')
const page = read('src/pages/ContactPage.tsx')
check(page.includes('ChangeTypeDialog') && page.includes('shipping_same') && page.includes('first_name') && page.includes('owner_email'), 'contact page: Person / Company switch, first / last name, shipping same as billing, owner')
check(read('src/pages/ContactsPage.tsx').includes('Select All Matching the Filter') && !read('src/pages/ContactsPage.tsx').includes('Show More'), 'contacts list: pages instead of Show More, select all matching the filter')
check(read('src/components/contacts/ContactImportDialog.tsx').includes('set_type'), 'import: type from the file')

if (failed) {
  console.error(`\n✗ ${failed} attachment / contacts check(s) failed.`)
  process.exit(1)
}
console.log('\n✓ Attachments and contacts checks passed.')
