import { formatBytes, usageState } from '../../lib/fileRules'

/** Photo and file storage used (Cloudflare R2), from file_storage_usage(). */
export type Usage = {
  used_bytes: number
  limit_bytes: number
  percent: number
  warn_percent: number
  stop_at_limit: boolean
  files: number
  photos: number
  archived_files: number
  archived_bytes: number
  pending_stale: number
  uploads_this_month: number
  by_type: Record<string, { files: number; bytes: number }>
  last_upload_at: string | null
}

/** The storage bar: green, amber from the warning level, red when full. */
/* @rendered-inside-can */
export default function UsageBar({ usage }: { usage: Usage }) {
  const state = usageState(usage.percent, usage.warn_percent)
  return (
    <div>
      <div className="flex flex-wrap justify-between gap-2">
        <span>Photos and files (Cloudflare R2)</span>
        <span className="text-slate-600">
          {formatBytes(usage.used_bytes)} of {formatBytes(usage.limit_bytes)} ({usage.percent}%)
        </span>
      </div>
      <div
        className="mt-1 h-2.5 overflow-hidden rounded-full bg-slate-200"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={usage.limit_bytes}
        aria-valuenow={usage.used_bytes}
        aria-label={`${usage.percent}% of the free limit used`}
      >
        <div
          className={`h-full rounded-full ${state === 'full' ? 'bg-red-600' : state === 'warn' ? 'bg-amber-500' : 'bg-green-600'}`}
          style={{ width: `${Math.max(Math.min(usage.percent, 100), 1)}%` }}
        />
      </div>
      {state !== 'ok' && (
        <p className={`mt-2 rounded-md px-3 py-2 text-xs ${state === 'full' ? 'bg-red-50 text-red-800' : 'bg-amber-50 text-amber-900'}`} role="status">
          {state === 'full'
            ? usage.stop_at_limit
              ? 'The free storage limit is reached: new photos and files are refused until old ones are archived and permanently deleted (Admin → File Storage).'
              : 'The free storage limit is passed: Cloudflare charges for the extra storage. Permanently delete archived files in Admin → File Storage.'
            : `More than ${usage.warn_percent}% of the free storage is used. Archive files nobody needs and permanently delete them in Admin → File Storage.`}
        </p>
      )}
    </div>
  )
}

