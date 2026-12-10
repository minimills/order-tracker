/** Shared parts of the payroll hours reports (Weekly Payroll, date range, dashboard widget). */

/** The numbers columns of the payroll report, in order. */
export const PAY_COLS = [
  ['worked', 'Worked'],
  ['banked_used', 'Banked used'],
  ['stat', 'Stat holiday'],
  ['vacation', 'Vacation'],
  ['sick', 'Sick'],
  ['unpaid_days', 'Unpaid days off'],
  ['total', 'Total paid hours'],
  ['overtime', 'Overtime'],
  ['banked_earned', 'Banked earned'],
] as const

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const t = document.createElement('textarea')
    t.value = text
    t.style.position = 'fixed'
    t.style.opacity = '0'
    document.body.appendChild(t)
    t.select()
    document.execCommand('copy')
    t.remove()
  }
}
