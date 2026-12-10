/**
 * Pure rules for files and photos (no browser or database calls), shared by
 * the upload component, Admin → File Storage, System Status and the test
 * script (scripts/test-files.mjs).
 */

/** Where files can be added (record_type in the database → words people see). */
export const RECORD_LABELS: Record<string, string> = {
  checklist_item: 'Final check item',
  checklist: 'Final check',
  board_card: 'Board card',
  service_order: 'Service / Training',
  service_call: 'Service call',
  machine: 'Machine',
  refurb_job: 'Refurbishment',
  contact: 'Contact',
  crate_plan: 'Crate plan',
  crate_plan_template: 'Crate plan template',
  proto_project: 'R&D project',
  proto_material: 'R&D cost receipt',
  proto_log_entry: 'R&D progress log',
  profile: 'Profile photo',
  customer_update: 'Customer update',
  build_checklist_item: 'Build checklist item',
  build_checklist: 'Build checklist',
  board_checklist_item: 'Card checklist item',
  board_checklist: 'Card checklist',
  chat_conversation: 'Chat',
  notice: 'Notice',
  company_event: 'Event',
}

export type FileSettings = {
  max_file_mb: number
  photo_long_side: number
  photo_target_kb: number
  free_limit_gb: number
  warn_percent: number
  stop_at_limit: boolean
  /** The largest total of files attached to one email (0075). */
  email_attach_mb: number
}

export const DEFAULT_FILE_SETTINGS: FileSettings = {
  max_file_mb: 25,
  photo_long_side: 1600,
  photo_target_kb: 300,
  free_limit_gb: 10,
  warn_percent: 80,
  stop_at_limit: true,
  email_attach_mb: 15,
}

/** Pictures the browser can shrink (GIFs keep their animation, SVGs are drawings: both kept as they are). */
export function isShrinkablePhoto(type: string, name: string): boolean {
  if (/^image\/(jpeg|jpg|pjpeg|png|webp|heic|heif|avif|bmp)$/i.test(type)) return true
  return !type && /\.(jpe?g|png|webp|heic|heif|avif|bmp)$/i.test(name)
}

/** The size a photo is drawn at: the long side at most `longSide` pixels, never enlarged. */
export function fitWithin(width: number, height: number, longSide: number): { width: number; height: number } {
  const long = Math.max(width, height)
  if (!(long > longSide)) return { width: Math.round(width), height: Math.round(height) }
  const scale = longSide / long
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** JPEG qualities tried in turn until the photo is small enough. */
export const QUALITY_STEPS = [0.85, 0.78, 0.7, 0.62, 0.55, 0.48, 0.4]

/** "IMG_0042.HEIC" → "IMG_0042.jpg" (a shrunk photo is always a JPEG). */
export function photoName(name: string): string {
  const base = name.replace(/\.[^./\\]+$/, '') || 'photo'
  return `${base}.jpg`
}

/** 2048 → "2 KB", 3_500_000 → "3.3 MB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '–'
  if (bytes < 1024) return `${bytes} bytes`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

/** Storage used against the free limit: ok, warn (at the warning level, 80 % by default) or full. */
export function usageState(percent: number, warnPercent: number): 'ok' | 'warn' | 'full' {
  if (percent >= 100) return 'full'
  if (percent >= warnPercent) return 'warn'
  return 'ok'
}

/** Why a file can't be added before it is sent (null = fine). */
export function fileProblem(name: string, size: number, maxMb: number): string | null {
  if (size <= 0) return `“${name}” is empty.`
  if (size > maxMb * 1024 * 1024) return `“${name}” is ${formatBytes(size)}; the largest file allowed is ${maxMb} MB.`
  return null
}
