// @permission-scope settings.weekly_summary
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import Can from '../Can'
import { narrowInputClass, secondaryButtonClass, Switch } from '../form'
import SearchSelect from '../SearchSelect'
import { useLiveReload } from '../../lib/live'

type Block = { key: string; title: string; description: string; allowed: boolean }
type Data = {
  settings: { enabled: boolean; weekday: number; send_time: string; blocks: string[]; money: boolean }
  blocks: Block[]
  money_allowed: boolean
  money_blocks: Block[]
}
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
const CHANNELS = [
  { key: 'email', label: 'Email', on: 'instant' },
  { key: 'app', label: 'In the app', on: 'on' },
  { key: 'push', label: 'Phone push', on: 'on' },
]

/** Settings → Weekly Summary: an email at the end of the week (day and time chosen), built only from what the person may see. */
export default function WeeklySummary() {
  const [d, setD] = useState<Data | null>(null)
  const [modes, setModes] = useState<Record<string, string>>({})
  const [me, setMe] = useState('')
  const [sending, setSending] = useState(false)

  const load = useCallback(async () => {
    if (!supabase) return
    const [a, k, m, u] = await Promise.all([
      supabase.rpc('my_weekly_summary'),
      supabase.from('notification_kinds').select('default_modes').eq('kind', 'weekly_summary').maybeSingle(),
      supabase.from('notification_settings').select('channel, mode').eq('kind', 'weekly_summary'),
      supabase.auth.getUser(),
    ])
    if (a.error) return toast.error(friendlyError(a.error))
    setD(a.data as Data)
    const out: Record<string, string> = {}
    for (const c of CHANNELS) out[c.key] = (k.data?.default_modes as Record<string, string> | undefined)?.[c.key] ?? 'off'
    for (const r of (m.data as { channel: string; mode: string }[] | null) ?? []) out[r.channel] = r.mode
    setModes(out)
    setMe(u.data.user?.email?.toLowerCase() ?? '')
  }, [])
  useLiveReload(['my_weekly_summary', 'notification_kinds', 'notification_settings'], load)
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  async function save(patch: Partial<Data['settings']>) {
    if (!supabase || !d) return
    setD({ ...d, settings: { ...d.settings, ...patch } })
    const { error } = await supabase.rpc('set_my_weekly_summary', { p: patch })
    if (error) {
      toast.error(friendlyError(error))
      load()
    }
  }
  async function setChannel(c: (typeof CHANNELS)[number], on: boolean) {
    if (!supabase) return
    const mode = on ? c.on : 'off'
    setModes({ ...modes, [c.key]: mode })
    const { error } = await supabase.from('notification_settings').upsert({ user_email: me, kind: 'weekly_summary', channel: c.key, mode })
    if (error) toast.error(friendlyError(error))
  }
  async function sample() {
    if (!supabase) return
    setSending(true)
    const { error } = await supabase.rpc('send_my_weekly_summary')
    setSending(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('A sample of this week is on its way by the ways you chose. In the app it is under Notifications.')
  }

  if (!d) return <p className="text-sm text-slate-500">Loading…</p>
  const s = d.settings
  const allowed = d.blocks.filter((b) => b.allowed)
  return (
    <div className="space-y-3 text-sm">
      <div className="flex items-start justify-between gap-3">
        <p className="text-slate-600">What you did this week, time spent, planned and actual hours, and what is coming next week. It only ever holds what you may see.</p>
        <Switch checked={s.enabled} label="Weekly summary" onChange={(on) => save({ enabled: on })} />
      </div>
      {s.enabled && (
        <>
          <div className="flex flex-wrap items-end gap-3">
            <label>
              <span className="mb-1 block text-slate-600">Day</span>
              <SearchSelect className={`${narrowInputClass} w-36`} value={s.weekday} onChange={(e) => save({ weekday: Number(e.target.value) })}>
                {DAYS.map((x, i) => (
                  <option key={x} value={i + 1}>
                    {x}
                  </option>
                ))}
              </SearchSelect>
            </label>
            <label>
              <span className="mb-1 block text-slate-600">Time (Halifax)</span>
              <input type="time" step={300} className={`${narrowInputClass} w-32`} value={s.send_time.slice(0, 5)} onChange={(e) => e.target.value && save({ send_time: e.target.value })} />
            </label>
          </div>
          <div className="grid gap-1 sm:grid-cols-2">
            {allowed.map((b) => (
              <label key={b.key} className="flex items-start gap-2" title={b.description}>
                <input type="checkbox" className="mt-1" checked={s.blocks.includes(b.key)} onChange={(e) => save({ blocks: e.target.checked ? [...s.blocks, b.key] : s.blocks.filter((x) => x !== b.key) })} />
                {b.title}
              </label>
            ))}
          </div>
          <Can permission="finance">
            {d.money_allowed && (
              <label className="flex items-start gap-2">
                <input type="checkbox" className="mt-1" checked={s.money} onChange={(e) => save({ money: e.target.checked })} />
                <span>
                  <span className="font-medium">Add the money section</span>
                  <span className="block text-slate-600">
                    {d.money_blocks.filter((b) => b.allowed).map((b) => b.title).join(', ')}: this week, next week, last week and the same week last year, against the
                    budgets.
                  </span>
                </span>
              </label>
            )}
          </Can>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="text-slate-600">Send it by</span>
            {CHANNELS.map((c) => (
              <label key={c.key} className="flex items-center gap-2">
                <input type="checkbox" checked={(modes[c.key] ?? 'off') !== 'off'} onChange={(e) => setChannel(c, e.target.checked)} />
                {c.label}
              </label>
            ))}
            <button type="button" className={`${secondaryButtonClass} ml-auto`} disabled={sending} onClick={sample}>
              {sending ? 'Sending…' : 'Send Me a Sample Now'}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
