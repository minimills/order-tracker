/** Order numbers typed by people: "80" or "80-2" (a part of a split shipment). */
export function parseOrderNumber(text: string): { number: number; split: number | null } | null {
  const m = text.trim().match(/^(\d{1,6})(?:\s*-\s*(\d{1,2}))?$/)
  if (!m) return null
  const number = Number(m[1])
  const split = m[2] === undefined ? null : Number(m[2])
  if (number < 1 || (split !== null && split < 1)) return null
  return { number, split }
}

/** "76, 75" -> ["76", "75"]: the numbers an order had before (order_summary.old_numbers). */
export function oldNumbers(list: string | null | undefined): string[] {
  return [...new Set((list ?? '').split(',').map((s) => s.trim()).filter(Boolean))]
}

/** "Previously order 76" / "Previously orders 76 and 75" / "Previously orders 76, 75 and 74". */
export function previousNumbersText(list: string | null | undefined): string {
  const nums = oldNumbers(list)
  if (nums.length === 0) return ''
  if (nums.length === 1) return `Previously order ${nums[0]}`
  return `Previously orders ${nums.slice(0, -1).join(', ')} and ${nums[nums.length - 1]}`
}
