#!/usr/bin/env node
/**
 * Test of the contact rules in src/lib/contactRules.ts (runs in `npm test` and
 * `npm run build`): Odoo column matching, rows → contacts, Odoo address rows
 * folded into their company, duplicate checks, the export layout.
 */
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const r = await import(pathToFileURL(join(root, 'src/lib/contactRules.ts')).href)
let failed = 0
const check = (ok, what) => {
  if (ok) console.log(`  ✓ ${what}`)
  else {
    failed++
    console.error(`  ✗ ${what}`)
  }
}

console.log('1. Odoo export columns')
const headers = ['ID', 'Name', 'Is a Company', 'Related Company', 'Job Position', 'Email', 'Phone', 'Mobile', 'Street', 'Street2', 'City', 'State', 'Zip', 'Country', 'Address Type', 'Tags', 'Language', 'Fiscal Position', 'Website', 'Internal Notes', 'Salesperson']
const cols = r.guessColumns(headers)
check(cols[0] === 'external_ref' && cols[1] === 'name' && cols[2] === 'is_company' && cols[3] === 'company_name', 'ID, name, company type and related company found')
check(cols[11] === 'state' && cols[14] === 'address_type' && cols[17] === 'tax_region' && cols[19] === 'notes', 'state, address type, fiscal position and notes found')
check(cols[20] === 'ignore', 'unknown columns are not imported')
check(r.guessColumns(['Company', 'Company Name']).join() === 'company_name,ignore', 'a field is only guessed once')

console.log('2. Rows → contacts')
const rows = [
  ['__export__.res_partner_7', 'Fibre Farm Ltd', 'True', '', '', 'office@fibrefarm.ca', '902 555 0100', '', '1 Mill Rd', '', 'Belfast', 'Prince Edward Island (CA)', 'C0A 1A0', 'Canada', 'Contact', 'Customer, Dealer', 'English (US)', 'PEI (HST 15%)', 'fibrefarm.ca', '<p>Good customer</p>', 'Mia'],
  ['', 'Ann Weaver', 'False', 'Fibre Farm Ltd', 'Owner', 'Ann@FibreFarm.ca; ann.w@gmail.com', '', '902 555 0101', '', '', '', '', '', 'Canada', 'Contact', 'Customer', 'French (CA)', '', '', '', ''],
  ['', 'Fibre Farm Ltd, Shipping', 'False', 'Fibre Farm Ltd', '', '', '', '', '20 Wharf St', '', 'Montague', 'Prince Edward Island (CA)', 'C0A 1R0', 'Canada', 'Delivery Address', '', '', '', '', '', ''],
  ['', '', 'False', '', '', 'broken@', '', '', '', '', '', '', '', '', '', '', '', '', '', '', ''],
]
const parsed = rows.map((cells, i) => r.rowToDraft(cells, cols, i + 2))
const co = parsed[0].draft
check(co.is_company && co.name === 'Fibre Farm Ltd' && co.external_ref === '__export__.res_partner_7', 'the company row')
check(co.addresses.billing?.city === 'Belfast' && co.addresses.billing?.state === 'Prince Edward Island' && co.state_province === 'Prince Edward Island', 'its address (state code removed)')
check(co.tags.join() === 'Customer,Dealer' && co.language === 'English' && co.tax_region === 'PEI (HST 15%)', 'tags, language and tax region')
const ann = parsed[1].draft
check(ann.company_name === 'Fibre Farm Ltd' && ann.job_title === 'Owner' && ann.emails.join() === 'ann@fibrefarm.ca,ann.w@gmail.com', 'the person: company, job title, both emails in lower case')
check(ann.phones.length === 1 && ann.phones[0].label === 'Mobile', 'mobile phone kept with its label')
check(parsed[2].addressOnly === 'shipping', 'an Odoo delivery address is recognised')
const folded = r.foldAddresses(parsed)
check(folded.length === 3 && folded[0].draft.addresses.shipping?.city === 'Montague', 'it becomes the company’s shipping address, not a person')
check(r.draftProblems(parsed[3].draft).length === 2, 'a row without a name and with a broken email has two problems')

console.log('3. Duplicates')
const existing = [
  { id: 'a', name: 'Ann Weaver', company: 'Fibre Farm Ltd', emails: ['ann.w@gmail.com'], is_company: false, archived: false },
  { id: 'b', name: 'Fibre Farm Ltd', company: null, emails: [], is_company: true, archived: false },
  { id: 'c', name: 'Old Co', company: null, emails: ['old@co.ca'], is_company: true, archived: true },
]
check(r.findMatch(ann, existing)?.id === 'a', 'same email finds the saved person')
check(r.findMatch(co, existing)?.id === 'b', 'same company name finds the saved company')
check(r.findMatch({ ...co, name: 'Old Co', emails: ['old@co.ca'] }, existing) === null, 'archived contacts are not matched')
const d = r.duplicatesInFile([ann, co, { ...ann, name: 'A. Weaver', emails: ['ANN@fibrefarm.ca'.toLowerCase()] }])
check(d.get(2) === 0 && !d.has(1), 'a repeated email further down the file is flagged')

console.log('4. Export and search')
const row = r.exportRow({ external_ref: null, name: 'Ann Weaver', is_company: false, parent_name: 'Fibre Farm Ltd', company: 'Fibre Farm Ltd', job_title: 'Owner',
  emails: ['ann@fibrefarm.ca'], phones: [{ label: 'Work', number: '1' }, { label: 'Mobile', number: '2' }], addresses: { shipping: { street: '20 Wharf St', city: 'Montague' } },
  country: 'Canada', state_province: 'PE', tags: ['Customer'], language: 'English', website: null, tax_region: null })
check(row.length === r.EXPORT_HEADER.length && row[3] === 'Fibre Farm Ltd' && row[6] === '1' && row[7] === '2' && row[18] === '20 Wharf St, Montague', 'export row matches the headings')
const back = r.rowToDraft(row, r.guessColumns(r.EXPORT_HEADER), 2).draft
check(back.name === 'Ann Weaver' && back.company_name === 'Fibre Farm Ltd' && back.phones.length === 2, 'an exported file imports again')
check(r.initials('Fibre Farm Ltd') === 'FL' && r.initials('Ann') === 'AN', 'initials for the round badge')
check(r.matchesSearch({ name: 'Ann Weaver', company: 'Fibre Farm', job_title: null, emails: [], phones: [{ label: 'Mobile', number: '(902) 555-0101' }], country: 'Canada', tags: [] }, 'ann 9025550101'), 'search by name and phone digits')

if (failed) {
  console.error(`✗ Contacts test failed (${failed}).`)
  process.exit(1)
}
console.log('✓ Contacts test passed.')
