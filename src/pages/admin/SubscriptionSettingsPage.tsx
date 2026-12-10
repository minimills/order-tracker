// @permission-scope admin.subscriptions
/*
 * Admin → Subscriptions: default reminder days before a renewal, how far ahead
 * "Upcoming renewals" looks, the hour reminders go out (Halifax), and the hourly
 * job that sends them and moves renewal dates on. set_subscription_settings() and
 * the schedule functions check admin.subscriptions again.
 */
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import AdminPageHeader from '../../components/admin/AdminPageHeader'
import { buttonClass, cardGridClass, Field, narrowInputClass, secondaryButtonClass } from '../../components/form'
import { friendlyError } from '../../lib/format'
import type { SubscriptionSettings } from '../../lib/subscriptions'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import { useLiveReload } from '../../lib/live'

const card = 'space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm'
type Status = { pg_cron: boolean; on: boolean; last_run: string | null }

export default function SubscriptionSettingsPage() {
  const [days, setDays] = useState('')
  const [horizon, setHorizon] = useState('60')
  const [hour, setHour] = useState('8')
  const [status, setStatus] = useState<Status | null>(null)
  const [busy, setBusy] = useState(false)
  const [savedJson, setSavedJson] = useState('')

  const load = useCallback(async () => {
    if (!supabase) return
    const [s, j] = await Promise.all([supabase.rpc('subscription_settings'), supabase.rpc('subscription_schedule_status')])
    const v = s.data as SubscriptionSettings | null
    if (v) {
      setDays(v.remind_days.join(', '))
      setHorizon(String(v.horizon_days))
      setHour(String(v.send_hour))
      setSavedJson(JSON.stringify([v.remind_days.join(', '), String(v.horizon_days), String(v.send_hour)]))
    }
    setStatus((j.data as Status | null) ?? null)
  }, [])
  useLiveReload(['subscription_schedule_status', 'subscription_settings'], load, {
    dirty: savedJson !== '' && JSON.stringify([days, horizon, hour]) !== savedJson,
    what: 'Subscription settings',
  })
  useEffect(() => {
    load()
  }, [load])

  async function save() {
    if (!supabase) return
    const list = days.split(/[,\s]+/).filter(Boolean).map(Number)
    if (list.some((d) => !Number.isInteger(d) || d < 0 || d > 365)) return toast.error('Reminder days are whole numbers from 0 to 365, for example 30, 7, 1.')
    setBusy(true)
    const { error } = await supabase.rpc('set_subscription_settings', { p: { remind_days: list, horizon_days: Number(horizon), send_hour: Number(hour) } })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('Subscription settings saved.')
    load()
  }
  async function schedule(on: boolean) {
    if (!supabase) return
    const { data, error } = await supabase.rpc(on ? 'start_subscription_schedule' : 'stop_subscription_schedule')
    if (error) return toast.error(friendlyError(error))
    setStatus(data as Status)
  }

  return (
    <div className="space-y-5">
      <AdminPageHeader title="Subscriptions">
        <p className="text-sm text-slate-600">Reminders before subscriptions renew. Each subscription can also have its own days and people.</p>
      </AdminPageHeader>
      <div className={cardGridClass}>
        <section className={card} data-setting="subscription-reminders">
          <h2 className="text-base font-semibold">Reminders</h2>
          <Field label="Days before renewal" htmlFor="ss-days" hint="Separated by commas, for example 30, 7, 1. Each reminder goes out once.">
            <input id="ss-days" className={`${narrowInputClass} w-48`} value={days} onChange={(e) => setDays(e.target.value)} />
          </Field>
          <Field label="Send from (hour, Halifax time)" htmlFor="ss-hour" hint="Reminders wait until this hour of the day.">
            <input id="ss-hour" type="number" min="0" max="23" className={`${narrowInputClass} w-24`} value={hour} onChange={(e) => setHour(e.target.value)} />
          </Field>
          <Field label="“Upcoming renewals” looks ahead (days)" htmlFor="ss-horizon">
            <input id="ss-horizon" type="number" min="7" max="365" className={`${narrowInputClass} w-24`} value={horizon} onChange={(e) => setHorizon(e.target.value)} />
          </Field>
          <button type="button" className={buttonClass} disabled={busy} onClick={save}>
            {busy ? ACTION.saving : ACTION.save}
          </button>
        </section>
        <section className={card} data-setting="subscription-schedule">
          <h2 className="text-base font-semibold">Automatic Reminders</h2>
          <p className="text-slate-600">
            Every hour the app sends the reminders that are due, moves renewal dates that have passed on by one billing cycle, and marks subscriptions chosen for “Cancel before renewal” as cancelled on their renewal date.
          </p>
          {status === null ? (
            <p className="text-slate-500">Loading…</p>
          ) : !status.pg_cron ? (
            <p className="text-amber-700">Turn on the pg_cron extension first (Supabase → Database → Extensions).</p>
          ) : (
            <>
              <p className={status.on ? 'text-green-700' : 'text-amber-700'}>
                {status.on ? 'Enabled' : 'Disabled'}
                {status.last_run ? ` · last run ${new Date(status.last_run).toLocaleString('en-CA', { timeZone: 'America/Halifax' })}` : ''}
              </p>
              <button type="button" className={secondaryButtonClass} onClick={() => schedule(!status.on)}>
                {status.on ? 'Turn Off Automatic Reminders' : 'Turn On Automatic Reminders'}
              </button>
            </>
          )}
          <p className="text-slate-500">
            The subscriptions themselves are on the <Link to="/subscriptions" className="text-blue-700 underline">Subscriptions</Link> page.
          </p>
        </section>
      </div>
    </div>
  )
}
