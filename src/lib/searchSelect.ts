// Matching for the type-to-search dropdown (components/SearchSelect). Pure, tested by scripts/test-search-select.mjs.

/** Lower case without accents, so "e" also finds "é". */
export const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

export function matchOptions<T extends { label: string; group?: string | null; search?: string }>(options: T[], query: string): T[] {
  const words = fold(query).split(/\s+/).filter(Boolean)
  if (!words.length) return options
  return options.filter((o) => {
    const text = fold(`${o.label} ${o.group ?? ''} ${o.search ?? ''}`)
    return words.every((w) => text.includes(w))
  })
}

