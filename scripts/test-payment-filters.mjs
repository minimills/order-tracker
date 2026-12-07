#!/usr/bin/env node
/**
 * Test of the Payments page filters (migration 0069), part of `npm test`:
 * due date ranges (this week / next week / this month / before / after /
 * between / overdue by at least N days), paid or unpaid, currency, customer,
 * country, the "expected by" totals per currency, and that the page's CSV
 * export uses the filtered rows.
 */
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
register(
  'data:text/javascript,' +
    encodeURIComponent(
      "export async function resolve(s, c, next) { try { return await next(s, c) } catch (e) { if (s.startsWith('.') && !/\\.[a-z]+$/.test(s)) return next(s + '.ts', c); throw e } }",
    ),
)
const f = await import(pathToFileURL(join(root, 'src/lib/paymentFilters.ts')).href)
const nums = await import(pathToFileURL(join(root, 'src/lib/orderNumbers.ts')).href)
let failed = 0
const check = (ok, what) => {
  if (ok) console.log(`  ✓ ${what}`)
  else {
    failed++
    console.error(`  ✗ ${what}`)
  }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// Today is Wednesday, December 9, 2026.
const today = '2026-12-09'
const pay = (id, due, remaining, currency = 'CAD', customer = 'c1', country = 'Canada') => ({
  id, due_date: due, remaining, amount: 1000, currency, customer_id: customer, customer_country: country, received_date: remaining > 0 ? null : '2026-12-01',
})
const rows = [
  pay('late20', '2026-11-19', 500),
  pay('late3', '2026-12-06', 300, 'USD', 'c2', 'United States'),
  pay('mon', '2026-12-07', 100),
  pay('sun', '2026-12-13', 200, 'USD', 'c2', 'United States'),
  pay('nextwk', '2026-12-16', 400),
  pay('jan', '2027-01-05', 700),
  pay('nodate', null, 50),
  pay('paid', '2026-12-10', 0),
]
const ids = (filters) => f.filterPayments(rows, { ...f.DEFAULT_FILTERS, ...filters }, today).map((p) => p.id)

console.log('Due dates')
check(eq(f.dueRange({ ...f.DEFAULT_FILTERS, when: 'this_week' }, today), ['2026-12-07', '2026-12-13']), 'this week = Monday to Sunday')
check(eq(f.dueRange({ ...f.DEFAULT_FILTERS, when: 'next_week' }, today), ['2026-12-14', '2026-12-20']), 'next week')
check(eq(f.dueRange({ ...f.DEFAULT_FILTERS, when: 'this_month' }, today), ['2026-12-01', '2026-12-31']), 'this month')
check(eq(f.dueRange({ ...f.DEFAULT_FILTERS, when: 'this_month' }, '2027-02-10'), ['2027-02-01', '2027-02-28']), 'February has 28 days')
check(eq(ids({ when: 'this_week' }), ['mon', 'sun']), 'unpaid payments due this week, Monday to Sunday (overdue ones of this week too)')
check(eq(ids({ when: 'next_week' }), ['nextwk']), 'next week')
check(eq(ids({ when: 'overdue' }), ['late20', 'late3', 'mon']), 'overdue = due before today, still owed')
check(eq(ids({ when: 'overdue', overdueDays: '10' }), ['late20']), 'overdue by at least 10 days')
check(eq(ids({ when: 'before', date: '2026-12-07' }), ['late20', 'late3']), 'due before a date (not on it)')
check(eq(ids({ when: 'after', date: '2026-12-16' }), ['jan']), 'due after a date (not on it)')
check(eq(ids({ when: 'between', date: '2026-12-13', date2: '2026-12-07' }), ['mon', 'sun']), 'between two dates, in any order, both included')
check(ids({}).includes('nodate') && !ids({ when: 'this_month' }).includes('nodate'), 'no due date: only when no date filter is set')

console.log('Paid, currency, customer, country')
check(!ids({}).includes('paid'), 'unpaid by default')
check(eq(ids({ paid: 'paid' }), ['paid']), 'paid only')
check(ids({ paid: 'all' }).length === rows.length, 'paid and unpaid')
check(eq(ids({ currency: 'USD' }), ['late3', 'sun']), 'currency')
check(eq(ids({ customer: 'c2' }), ['late3', 'sun']), 'customer')
check(eq(ids({ country: 'Canada', when: 'this_week' }), ['mon']), 'country with a date filter')

console.log('Expected by a date, per currency')
const unpaid = f.filterPayments(rows, f.DEFAULT_FILTERS, today)
check(eq(f.expectedTotals(unpaid, '2026-12-13'), [{ currency: 'CAD', amount: 600, count: 2 }, { currency: 'USD', amount: 500, count: 2 }]), 'overdue money counts; currencies kept apart')
check(f.expectedBy({ ...f.DEFAULT_FILTERS, when: 'next_week' }, today) === '2026-12-20', 'default = the end of the chosen period')
check(f.expectedBy(f.DEFAULT_FILTERS, today) === '2027-01-08', 'no period: 30 days from today')
check(f.expectedBy({ ...f.DEFAULT_FILTERS, by: '2027-03-01' }, today) === '2027-03-01', 'a date typed by the person wins')

console.log('Address')
const fl = { ...f.DEFAULT_FILTERS, when: 'overdue', overdueDays: '5', currency: 'USD' }
check(eq(f.readPaymentFilters(f.writePaymentFilters(fl)), fl), 'filters survive the address')
check(f.writePaymentFilters(f.DEFAULT_FILTERS).toString() === '', 'no filters: a clean address')

console.log('Order numbers')
check(eq(nums.parseOrderNumber(' 80 '), { number: 80, split: null }), '80')
check(eq(nums.parseOrderNumber('80-2'), { number: 80, split: 2 }), '80-2')
check(nums.parseOrderNumber('C-56') === null && nums.parseOrderNumber('0') === null && nums.parseOrderNumber('80-') === null, 'refuses C-56, 0 and 80-')
check(nums.previousNumbersText('76, 75') === 'Previously orders 76 and 75', 'previous numbers in words, oldest first')
check(nums.previousNumbersText('76') === 'Previously order 76' && nums.previousNumbersText(null) === '', 'one previous number, or none')

console.log('Payments page')
const page = readFileSync(join(root, 'src/pages/PaymentsPage.tsx'), 'utf8')
check(/const rows = useMemo\(\(\) => filterPayments\(all, filters/.test(page) && /function exportCsv[\s\S]*?rows\.map/.test(page), 'Export CSV writes the filtered rows')
check(page.includes('payments.filters') && page.includes('payments.export'), 'filters and export have their own permissions')

if (failed) {
  console.error(`\n${failed} check(s) failed.`)
  process.exit(1)
}
console.log('\nPayment filters and order numbers: all checks passed.')
