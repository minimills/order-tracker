/**
 * Build checklists (migration 0073, see CLAUDE.md → BUILD CHECKLISTS UPGRADE):
 * pure rules shared by Admin → Build Checklists, the card window and the test
 * script (scripts/test-build-checklists.mjs). No browser or database calls.
 */

/** Labels of files on build checklist items and lists (files.tag). */
export const FILE_TAGS = [
  { value: 'reference', label: 'Should look like (reference picture)' },
  { value: 'drawing', label: 'Drawing or document' },
  { value: '3d', label: '3D model' },
] as const
/** The tag of the photo of a finished part (on the card copy). */
export const FINISHED_TAG = 'finished'

export const ITEM_KINDS = [
  { value: 'task', label: 'Task' },
  { value: 'part', label: 'Part' },
] as const

type FileLike = { name: string; tag: string | null; is_photo?: boolean; content_type?: string }

/** 3D formats: shown in the 3D viewer (STEP is converted in the browser first). */
export type ModelFormat = 'stl' | 'obj' | 'glb' | 'gltf' | 'step'
export function modelFormat(name: string): ModelFormat | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase()
  if (ext === 'stl' || ext === 'obj' || ext === 'glb' || ext === 'gltf') return ext
  if (ext === 'step' || ext === 'stp') return 'step'
  return null
}
export const isModelFile = (name: string) => modelFormat(name) !== null

export const isPicture = (f: FileLike) => Boolean(f.is_photo) || (f.content_type ?? '').startsWith('image/')
/** "Should look like" pictures: pictures labelled as references. */
export const isReference = (f: FileLike) => f.tag === 'reference' && isPicture(f)

/** 4 pcs, 2.5 m, 1 (no unit) — the quantity of a part or task. */
export function quantityText(quantity: number | string | null | undefined, unit: string | null | undefined): string {
  if (quantity === null || quantity === undefined || quantity === '') return ''
  const n = Number(quantity)
  if (!Number.isFinite(n)) return ''
  const shown = Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000)
  return unit?.trim() ? `${shown} ${unit.trim()}` : shown
}

type Done = { finished_at: string | null }
/**
 * An item's own percentage: the item and its sub-items, each counting once
 * (so a part with 3 sub-items done and itself open is 75 %).
 */
export function itemPercent(item: Done, subItems: Done[]): number {
  const all = [item, ...subItems]
  return Math.round((all.filter((x) => x.finished_at).length / all.length) * 100)
}

/** "2 working days after the card arrives" (template deadline). */
export function dueDaysText(days: number | null | undefined): string {
  if (days === null || days === undefined) return ''
  if (days === 0) return 'Due the day the card arrives in the stage'
  return `Due ${days} working day${days === 1 ? '' : 's'} after the card arrives in the stage`
}

export type ApplyResult = {
  checklists: number
  added: number
  updated: number
  removed: number
  kept_done: number
  kept_started: number
  applied: boolean
  cards: { card_id: string; card: string; board: string; order_code: string | null; added: number; updated: number; removed: number; kept_done: number; kept_started: number }[]
}

/** The words of an "Apply to Open Checklists" preview or result. */
export function applySummary(r: Pick<ApplyResult, 'checklists' | 'added' | 'updated' | 'removed' | 'kept_done' | 'kept_started'>): string {
  if (r.checklists === 0) return 'No open checklists use this list: nothing to change.'
  const parts = [
    r.added && `${r.added} item${r.added === 1 ? '' : 's'} added`,
    r.updated && `${r.updated} updated`,
    r.removed && `${r.removed} taken off (nobody had started them)`,
    r.kept_done && `${r.kept_done} already complete kept as they were`,
    r.kept_started && `${r.kept_started} started and no longer in the list kept`,
  ].filter(Boolean)
  const lists = `${r.checklists} open checklist${r.checklists === 1 ? '' : 's'}`
  return parts.length ? `${lists}: ${parts.join(', ')}.` : `${lists} already match this list.`
}
