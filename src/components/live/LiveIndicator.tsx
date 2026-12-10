import { useLiveStatus } from '../../lib/live'
import { MESSAGE } from '../../lib/wording'

/** "Reconnecting…" in the top bar, shown only while the live connection is really lost. */
export default function LiveIndicator() {
  const status = useLiveStatus()
  if (status !== 'reconnecting' && status !== 'offline') return null
  return (
    <span
      role="status"
      title={status === 'offline' ? MESSAGE.offlineLive : undefined}
      className="flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs text-amber-900"
    >
      <span className="live-pulse inline-block h-2 w-2 rounded-full bg-amber-500" aria-hidden="true" />
      {status === 'offline' ? 'Offline' : MESSAGE.reconnecting}
    </span>
  )
}
