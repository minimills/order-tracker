// @permission-scope settings.timers
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import type { TimesheetRules } from '../../lib/timers'
import Can from '../Can'
import { Switch } from '../form'
import { useLiveVersion } from '../../lib/live'

type Mine = { multi_timers: boolean; multi_allowed: boolean; rules: TimesheetRules & { exempt?: boolean } }

/** Settings → Timers: one task at a time (or more, when allowed), and the times the forgotten-timer checks use for this person. */
export default function TimerSettings() {
  const [s, setS] = useState<Mine | null>(null)
  const liveVersion = useLiveVersion(['my_timer_settings', 'timer_settings', 'timer_rule_people', 'app_settings'])
  useEffect(() => {
    supabase?.rpc('my_timer_settings').then(({ data }) => data && setS(data as Mine))
  }, [liveVersion])
  async function setMulti(on: boolean) {
    if (!supabase || !s) return
    setS({ ...s, multi_timers: on })
    const { error } = await supabase.rpc('set_my_timer_settings', { p: { multi_timers: on } })
    if (error) {
      toast.error(friendlyError(error))
      setS({ ...s })
    }
  }
  if (!s) return <p className="text-sm text-slate-500">Loading…</p>
  const r = s.rules
  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-600">Starting a timer on a card or task pauses your other running timer, with a warning, so time is never counted twice.</p>
      <Can permission="timers.multiple" level="edit">
        <div className="flex items-start justify-between gap-3">
          <span>
            <span className="font-medium">Run more than one timer at once</span>
            <span className="block text-slate-600">For example a machine test running while you assemble another one.</span>
          </span>
          <Switch checked={s.multi_timers} label="Run more than one timer at once" onChange={setMulti} />
        </div>
      </Can>
      <p className="text-slate-600">
        {r.exempt || !r.checks_enabled
          ? 'Your timers are not checked for being forgotten.'
          : `A running timer asks “Still working?” ${[r.shift_check && `after ${r.shift_end}`, r.lunch_check && `at lunch (${r.lunch_start})`, r.idle_check && `after ${r.idle_minutes} minutes without using the app`].filter(Boolean).join(', ')}, and pauses after ${r.answer_minutes} minutes without an answer.`}
      </p>
    </div>
  )
}
