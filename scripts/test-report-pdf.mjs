// Test: the Custom Reports PDF (src/lib/reportPdf.ts) holds every block title,
// summary value, table row and total, survives characters the PDF fonts do not
// have (− → ✓), breaks long tables over several pages, and says so for parts
// the person may not see.
//
//   npm test        (also runs in npm run build and in the deploy)
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(), 'report-test-'))
const out = join(dir, 'reportPdf.mjs')
let failures = 0
const check = (ok, what) => {
  if (ok) console.log(`  ✓ ${what}`)
  else {
    failures++
    console.log(`  ✗ ${what}`)
  }
}

try {
  await build({ entryPoints: ['src/lib/reportPdf.ts'], bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'error' })
  const { buildReportPdf } = await import(pathToFileURL(out).href)
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')

  const rows = Array.from({ length: 90 }, (_, i) => [`2026-11-${String((i % 28) + 1).padStart(2, '0')}`, `Board ${i}`, `Card number ${i}`, i + 0.5])
  const blocks = [
    {
      key: 'spending', title: 'Money Spent', group: 'Money', from: '2026-11-23', to: '2026-11-29',
      summary: [{ label: 'Spent (CAD)', value: 1234.5, type: 'money' }, { label: 'Margin', value: -12.5, type: 'percent' }],
      tables: [{
        title: 'By kind',
        columns: [{ label: 'Spending', type: 'text' }, { label: 'Over (+) or under (−) budget', type: 'money' }],
        rows: [['Freight → out', 250], ['Subscriptions ✓', -7]],
        total: ['Total', 243], empty: 'Nothing',
      }],
      notes: ['USD is converted at 1.35 (Admin → Freight Settings).'],
    },
    {
      key: 'time_spent', title: 'Time Spent', group: 'My Work', from: '2026-11-23', to: '2026-11-29',
      summary: [{ label: 'Hours on timers', value: 4, type: 'hours' }],
      tables: [{ title: 'By card', columns: [{ label: 'Date', type: 'date' }, { label: 'Board', type: 'text' }, { label: 'Card', type: 'text' }, { label: 'Hours', type: 'hours' }], rows, total: null, empty: 'None' }],
    },
    { key: 'payroll', title: 'Payroll', group: 'Money', from: '2026-11-23', to: '2026-11-29', denied: true },
    {
      key: 'log', title: 'Progress Log', group: 'Prototyping', from: '2026-11-01', to: '2026-11-29',
      texts: [{ title: 'Nov 12, 2026 · Experiment · Spin test (Mia Member)', items: [
        { label: 'What we expected', text: 'The split drum stays within 0.5 mm.' },
        { label: 'Results', text: `First line of results.\n${'Long result text that has to wrap over several lines of the page. '.repeat(8)}End of results.` },
      ] }],
    },
  ]
  const company = { name: 'Belfast Mini Mills Ltd.', address: '18 Gairloch Road\nBelfast, PE', phone: '902-659-2430', email: 'office@example.com', website: '', office_email: '', logo: null }
  const bytes = await buildReportPdf({ title: 'Weekly Money', period: 'Nov 23 – Nov 29, 2026', printedBy: 'Test Person', company, blocks })
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true }).promise
  let text = ''
  for (let p = 1; p <= doc.numPages; p++) {
    const c = await (await doc.getPage(p)).getTextContent()
    text += c.items.map((i) => i.str).join(' ') + '\n'
  }
  console.log('Custom report PDF')
  check(text.includes('Belfast Mini Mills Ltd.') && text.includes('Weekly Money') && text.includes('Test Person'), 'letterhead, title and who printed it')
  check(text.includes('Money Spent') && text.includes('$1,234.50') && text.includes('-12.5%'), 'block title and summary values')
  check(text.includes('Over (+) or under (-) budget') && text.includes('Freight -> out'), 'characters the fonts lack are replaced, not lost')
  check(text.includes('-$7.00') && text.includes('$243.00'), 'negative amounts and the total row')
  check(doc.numPages >= 2 && text.includes('Card number 89') && text.includes('Card number 0'), 'a long table continues on the next pages')
  check(text.includes('Payroll') && text.includes('You do not have access to this part.'), 'parts the person may not see say so')
  check(text.includes(`page ${doc.numPages} of ${doc.numPages}`), 'page numbers')
  check(text.includes('Spin test (Mia Member)') && text.includes('What we expected') && text.includes('First line of results.') && text.includes('End of results.'), 'long texts are written out in full, wrapped')
} catch (e) {
  failures++
  console.error(e)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
if (failures) {
  console.error(`✗ ${failures} report PDF check(s) failed`)
  process.exit(1)
}
console.log('✓ Report PDF test passed')
