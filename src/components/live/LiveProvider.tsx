import { useEffect, type ReactNode } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import type { RealtimeChannel } from '@supabase/supabase-js'
import { useAuth } from '../../lib/auth'
import { supabase } from '../../lib/supabase'
import { emitCatchUp, emitLive, onLive, queryClient, setLiveStatus } from '../../lib/live'
import { setLiveMe } from '../../lib/live/notice'

/**
 * THE live connection (CLAUDE.md → LIVE UPDATES): one Supabase Realtime channel
 * for every change in the public schema (Realtime checks each row against the
 * person's Row Level Security, so only changes they may see arrive), handed to
 * the bus in src/lib/live. Also the shared TanStack Query cache.
 *
 * Reliability: the channel is rebuilt with a growing pause when it fails, and
 * everything on screen reloads once (catch-up) after a lost connection, after
 * the computer wakes from sleep, when the internet comes back and when the tab
 * becomes visible again after a while.
 */
export default function LiveProvider({ children }: { children: ReactNode }) {
  const { session, allowed } = useAuth()
  const email = session?.user.email ?? null
  const ready = Boolean(supabase && email && allowed)

  // Cached queries follow the changes.
  useEffect(
    () =>
      onLive(null, (changes) => {
        if (changes.some((c) => c.catchUp)) {
          void queryClient.invalidateQueries()
          return
        }
        const changed = new Set(changes.map((c) => c.table))
        void queryClient.invalidateQueries({
          predicate: (q) => ((q.meta?.tables as string[] | undefined) ?? []).some((t) => changed.has(t)),
        })
      }),
    [],
  )

  useEffect(() => {
    setLiveMe(email)
    if (!ready || !supabase) {
      setLiveStatus('off')
      return
    }
    const client = supabase
    let stopped = false
    let channel: RealtimeChannel | null = null
    let attempt = 0
    let retryTimer: number | undefined
    let lostTimer: number | undefined
    let lost = false
    let joinedOnce = false

    const markLost = () => {
      if (lost) return
      lost = true
      setLiveStatus(navigator.onLine === false ? 'offline' : 'connecting')
      // Only say "Reconnecting…" when it is really gone for a moment.
      window.clearTimeout(lostTimer)
      lostTimer = window.setTimeout(() => {
        if (lost && !stopped) setLiveStatus(navigator.onLine === false ? 'offline' : 'reconnecting')
      }, 3000)
    }

    const connect = () => {
      if (stopped) return
      const ch = client.channel(`live-${Math.random().toString(36).slice(2)}`)
      channel = ch
      ch.on('postgres_changes', { event: '*', schema: 'public' }, (p) => {
        const row = (p.new && Object.keys(p.new).length ? p.new : p.old) as Record<string, unknown> | null
        const id = row && typeof row.id === 'string' ? row.id : null
        emitLive({
          table: p.table,
          type: p.eventType as 'INSERT' | 'UPDATE' | 'DELETE',
          id,
          record: p.new && Object.keys(p.new).length ? (p.new as Record<string, unknown>) : null,
        })
      })
      ch.subscribe((state) => {
        if (stopped || ch !== channel) return
        if (state === 'SUBSCRIBED') {
          window.clearTimeout(lostTimer)
          const wasLost = lost || (joinedOnce && attempt > 0)
          lost = false
          attempt = 0
          setLiveStatus('live')
          // Anything missed while the connection was down.
          if (joinedOnce && wasLost) emitCatchUp()
          joinedOnce = true
        } else if (state === 'CHANNEL_ERROR' || state === 'TIMED_OUT' || state === 'CLOSED') {
          markLost()
          retry()
        }
      })
    }

    const retry = () => {
      if (stopped) return
      window.clearTimeout(retryTimer)
      const wait = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)) + Math.random() * 500
      attempt += 1
      retryTimer = window.setTimeout(() => {
        const old = channel
        channel = null
        if (old) void client.removeChannel(old)
        connect()
      }, wait)
    }

    const restartNow = () => {
      if (stopped) return
      attempt = 0
      window.clearTimeout(retryTimer)
      const old = channel
      channel = null
      if (old) void client.removeChannel(old)
      markLost()
      connect()
    }

    // Tab visible again after a while, internet back, computer awake: catch up (and reconnect when needed).
    let hiddenAt = document.hidden ? Date.now() : 0
    const onVisibility = () => {
      if (document.hidden) {
        hiddenAt = Date.now()
        return
      }
      const away = hiddenAt ? Date.now() - hiddenAt : 0
      hiddenAt = 0
      if (channel?.state !== 'joined') restartNow()
      else if (away > 5000) emitCatchUp()
    }
    const onOnline = () => {
      restartNow()
    }
    const onOffline = () => {
      markLost()
      setLiveStatus('offline')
    }
    // A long gap between two checks = the computer was asleep.
    let lastBeat = Date.now()
    const beat = window.setInterval(() => {
      const now = Date.now()
      const gap = now - lastBeat
      lastBeat = now
      if (gap > 45_000) {
        if (channel?.state === 'joined') emitCatchUp()
        else restartNow()
      }
    }, 15_000)

    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    document.addEventListener('visibilitychange', onVisibility)
    setLiveStatus('connecting')
    connect()

    return () => {
      stopped = true
      window.clearTimeout(retryTimer)
      window.clearTimeout(lostTimer)
      window.clearInterval(beat)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      document.removeEventListener('visibilitychange', onVisibility)
      if (channel) void client.removeChannel(channel)
      setLiveStatus('off')
    }
  }, [ready, email])

  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

