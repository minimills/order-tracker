#!/usr/bin/env node
/**
 * Test of THE contact picker (migration 0071, components/contacts/ContactPicker):
 * the wording rules in src/lib/contactPickerRules.ts, that the list shows what the
 * server found (also by email, phone and city), and that every screen that picks a
 * contact uses the shared picker instead of a list of its own loaded once.
 * The database half (create a contact, then find it at once) is
 * supabase/tests/contact_picker_test.sql.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const r = await import(pathToFileURL(join(root, 'src/lib/contactPickerRules.ts')).href)
const s = await import(pathToFileURL(join(root, 'src/lib/searchSelect.ts')).href)
let failed = 0
const check = (ok, what) => {
  if (ok) console.log(`  ✓ ${what}`)
  else {
    failed++
    console.error(`  ✗ ${what}`)
  }
}

const ann = { id: 'a', name: 'Ann Lee', company: 'Yarrow Mill', is_company: false, parent_id: 'y', parent_name: 'Yarrow Mill', job_title: 'Buyer', email: 'ann@yarrow.test', phone: '(902) 659-2430', city: 'Charlottetown', state_province: 'PE', country: 'Canada', archived: false, chosen: false }
const yarrow = { ...ann, id: 'y', name: 'Yarrow Mill', company: null, is_company: true, parent_id: null, parent_name: null, job_title: null, email: null, phone: null, city: null }
const zoe = { ...ann, id: 'z', name: 'Zoe Weaver', company: null, parent_id: null, parent_name: null, job_title: null, email: null, phone: null, city: null, state_province: null, country: null }

console.log('1. How a contact is shown')
check(r.contactLabel(ann) === 'Ann Lee (Yarrow Mill)', 'a person shows their company')
check(r.contactLabel(yarrow) === 'Yarrow Mill', 'a company shows its own name')
check(r.contactLabel({ ...zoe, name: '' }) === 'Unnamed contact', 'a contact without a name still shows')
check(r.contactHint(ann).startsWith('Person · Buyer · Charlottetown, PE, Canada · ann@yarrow.test'), 'a person: type, job title, place, email, phone')
check(r.contactHint(yarrow).startsWith('Company'), 'a company is marked as one')
check(r.contactHint({ ...zoe, archived: true }) === 'Person · Archived', 'an archived contact (already chosen) says so')
check(r.contactHint(zoe) === 'Person', 'a brand-new contact with only a name still shows its type')

console.log('2. Every contact the server found stays in the list')
const options = [ann, yarrow, zoe].map((c) => ({ label: r.contactLabel(c), search: r.contactSearchText(c) }))
const find = (q) => s.matchOptions(options, q).map((o) => o.label)
check(find('ann@yarrow').join() === 'Ann Lee (Yarrow Mill)', 'by email')
check(find('659-2430').join() === 'Ann Lee (Yarrow Mill)', 'by phone')
check(find('charlottetown').join() === 'Ann Lee (Yarrow Mill)', 'by city')
check(find('yarrow').length === 2, 'by company: the company and its people')
check(find('zoe').join() === 'Zoe Weaver', 'a contact with only a name (just made) is found by its name')

console.log('3. Create from what was typed')
check(r.draftFromTyped('New Person').name === 'New Person', 'a name')
check(r.draftFromTyped('Sam@Farm.test').email === 'sam@farm.test' && r.draftFromTyped('Sam@Farm.test').name === '', 'an email goes in the email box')
check(r.draftFromTyped('902 555 0101').phone === '902 555 0101', 'a phone number goes in the phone box')
check(r.draftFromTyped('Hill Farm', 'company').is_company === true, 'in a company picker it is a company')

console.log('4. Every picker uses the shared contact picker')
const pickers = [
  'src/components/machines/MachineDialogs.tsx',
  'src/components/order/CustomerPicker.tsx',
  'src/components/admin/EditDialogs.tsx',
  'src/components/boards/LinkPicker.tsx',
  'src/components/boards/CustomerLabelPicker.tsx',
  'src/components/service/ServiceCallHeader.tsx',
  'src/components/service/CalendarEntryDialog.tsx',
  'src/components/service/PhoneEventDialog.tsx',
  'src/pages/ContactPage.tsx',
]
for (const f of pickers) {
  const src = readFileSync(join(root, f), 'utf8')
  check(src.includes('<ContactPicker'), `${f} uses ContactPicker`)
  // A customer list loaded once (ordered by name, often capped) is what hid new contacts.
  check(!/from\('(customer_list|customers|contact_list)'\)[\s\S]{0,200}\.order\('name'/.test(src), `${f} loads no customer list of its own`)
}
const machine = readFileSync(join(root, 'src/components/machines/MachineDialogs.tsx'), 'utf8')
check(!/slice\(0,\s*60\)/.test(machine), 'the machine dialogs no longer cut the list at 60 names')
const picker = readFileSync(join(root, 'src/components/contacts/ContactPicker.tsx'), 'utf8')
check(picker.includes('searchContacts(') && picker.includes('onSearch='), 'the picker asks the server again as people type')

if (failed) {
  console.error(`\n${failed} contact picker check(s) failed.`)
  process.exit(1)
}
console.log('\nContact picker checks passed.')
