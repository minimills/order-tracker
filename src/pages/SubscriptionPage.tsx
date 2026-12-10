// @permission-scope subscriptions, subscriptions.mine, subscriptions.costs, subscriptions.edit, subscriptions.decide, subscriptions.print
/*
 * One subscription (/subscriptions/:id): details, Log In, the renewal with
 * Keep / Cancel Before Renewal / Not Using It (subscriptions.decide or the
 * account owner; decide_subscription() checks), the "Do you still use it?"
 * question for the signed-in person (?answer=1 from the notification), the
 * answers, decisions and history. Reminder notifications link here.
 */
import { useCallback, useEffect, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../components/Can'
import PrintButton from '../components/print/PrintButton'
import SubscriptionDialog from '../components/subscriptions/SubscriptionDialog'
import { buttonClass, inputClass, secondaryButtonClass, Section } from '../components/form'
import { useBreadcrumbs } from '../lib/breadcrumbs'
import { confirmAction } from '../lib/confirm'
import { showDate } from '../lib/dates'
import { formatMoney, friendlyError } from '../lib/format'
import { DECISIONS, loadSubscription, periodOf, renewalText, statusOf, type Decision, type SubscriptionRow } from '../lib/subscriptions'
import { supabase } from '../lib/supabase'
import { ACTION, confirmText } from '../lib/wording'
import { useLiveReload } from '../lib/live'

type DecisionRow = { id: string; renewal_date: string | null; decision: Decision; note: string | null; by_name: string | null; at: string }
type Check = { id: string; user_email: string; renewal_date: string | null; asked_at: string; asked_by_name: string | null; answer: 'using' | 'not_using' | null; answered_at: string | null; note: string | null }
type Event = { id: number; at: string; by_name: string | null; text: string }

export default function SubscriptionPage() {
  const { id = '' } = useParams()
  const [params] = useSearchParams()
  const [row, setRow] = useState<SubscriptionRow | null>(null)
  const [missing, setMissing] = useState(false)
  const [decisions, setDecisions] = useState<DecisionRow[]>([])
  const [checks, setChecks] = useState<Check[]>([])
  const [events, setEvents] = useState<Event[]>([])
  const [note, setNote] = useState('')
  const [answerNote, setAnswerNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)

  const load = useCallback(async () => {
    if (!supabase || !id) return
    const r = await loadSubscription(id)
    if (!r) return setMissing(true)
    setRow(r)
    const [d, c, e] = await Promise.all([
      supabase.from('subscription_decisions').select('id, renewal_date, decision, note, by_name, at').eq('subscription_id', id).order('at', { ascending: false }),
      supabase.from('subscription_usage_checks').select('id, user_email, renewal_date, asked_at, asked_by_name, answer, answered_at, note').eq('subscription_id', id).order('asked_at', { ascending: false }),
      supabase.from('subscription_events').select('id, at, by_name, text').eq('subscription_id', id).order('at', { ascending: false }).limit(100),
    ])
    setDecisions((d.data as DecisionRow[] | null) ?? [])
    setChecks((c.data as Check[] | null) ?? [])
    setEvents((e.data as Event[] | null) ?? [])
  }, [id])
  useLiveReload(['subscription_decisions', 'subscription_events', 'subscription_list', 'subscription_usage_checks'], load)
  useEffect(() => {
    load()
  }, [load])
  useBreadcrumbs(row && [{ label: 'Subscriptions', to: '/subscriptions' }, { label: row.name }])

  async function decide(decision: Decision) {
    if (!supabase || !row) return
    if (decision === 'cancel' && !(await confirmAction(`Cancel ${row.name} before it renews${row.renewal_date ? ` on ${showDate(row.renewal_date)}` : ''}? Cancel it with the vendor too; on the renewal date the app marks it as cancelled and its cost stops.`, { confirmLabel: 'Cancel Before Renewal' }))) return
    if (decision === 'not_using' && !(await confirmAction(`Ask the ${row.users_count} user${row.users_count === 1 ? '' : 's'} whether they still use ${row.name}? Each is told in the app and answers here.`, { confirmLabel: 'Ask the Users' }))) return
    setBusy(true)
    const { data, error } = await supabase.rpc('decide_subscription', { p_id: row.id, p_decision: decision, p_note: note.trim() || null })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success(decision === 'not_using' ? `Asked ${(data as { asked: number }).asked} people.` : 'Decision saved.')
    setNote('')
    load()
  }
  async function answer(using: boolean) {
    if (!supabase || !row) return
    setBusy(true)
    const { error } = await supabase.rpc('answer_subscription_usage', { p_id: row.id, p_using: using, p_note: answerNote.trim() || null })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('Thank you. Your answer was saved.')
    load()
  }
  async function archive() {
    if (!supabase || !row) return
    if (!row.archived && !(await confirmAction(confirmText.archive(`the subscription ${row.name}`), { confirmLabel: ACTION.archive }))) return
    const { error } = await supabase.rpc('archive_subscription', { p_id: row.id, p_archived: !row.archived })
    if (error) return toast.error(friendlyError(error))
    load()
  }

  if (missing) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-slate-600">This subscription could not be found, or you may not see it.</p>
        <Link to="/subscriptions" className="text-sm text-blue-700 underline">
          Back to Subscriptions
        </Link>
      </div>
    )
  }
  if (!row) return <p className="text-sm text-slate-500">Loading…</p>
  const st = statusOf(row.status)
  const nameOf = (email: string) => row.users.find((u) => u.email === email)?.name ?? email
  const open = row.status !== 'cancelled' && !row.archived
  const currentDecision = row.decision

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold break-words">{row.name}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-slate-600">
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${st.tone}`}>{st.label}</span>
            {[row.vendor, row.plan].filter(Boolean).join(' · ')}
            {row.archived && <span className="rounded bg-slate-100 px-1.5 text-xs">Archived</span>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {row.login_url && (
            <a href={row.login_url} target="_blank" rel="noopener noreferrer nofollow" className={buttonClass}>
              Log In
            </a>
          )}
          <Can permission="subscriptions.print">
            <PrintButton title={row.name} subtitle="Subscription" />
          </Can>
          {row.can_edit && (
            <Can permission="subscriptions.edit" level="edit">
              <button type="button" className={secondaryButtonClass} onClick={() => setEditing(true)}>
                {ACTION.edit}
              </button>
              <button type="button" className={secondaryButtonClass} onClick={archive}>
                {row.archived ? ACTION.restore : ACTION.archive}
              </button>
            </Can>
          )}
        </div>
      </div>

      {row.my_open_check && (
        <section data-print="hide" className={`rounded-lg border p-4 ${params.get('answer') ? 'border-amber-400 bg-amber-50' : 'border-amber-200 bg-amber-50/60'}`}>
          <h2 className="font-semibold">Do you still use {row.name}?</h2>
          <p className="mt-1 text-sm text-slate-700">
            {checks.find((c) => c.id === row.my_open_check)?.asked_by_name ?? 'Someone'} asks before it renews{row.renewal_date ? ` on ${showDate(row.renewal_date)}` : ''}.
          </p>
          <input aria-label="Note with your answer" className={`${inputClass} mt-3 max-w-xl`} maxLength={500} value={answerNote} onChange={(e) => setAnswerNote(e.target.value)} placeholder="Optional note, for example what you use instead" />
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className={buttonClass} disabled={busy} onClick={() => answer(true)}>
              I Still Use It
            </button>
            <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => answer(false)}>
              I No Longer Use It
            </button>
          </div>
        </section>
      )}

      <Section title="Renewal">
        <div className="space-y-3 text-sm">
          <p>
            {row.renewal_date ? (
              <>
                Next renewal <strong>{showDate(row.renewal_date, 'EEEE, MMM d, yyyy')}</strong>
                {open && <span className="text-slate-500"> ({renewalText(row.renewal_date).toLowerCase()})</span>}
              </>
            ) : (
              'No renewal date entered.'
            )}
            {row.status === 'cancelled' && row.end_date && <> · Ended {showDate(row.end_date)}</>}
          </p>
          {currentDecision && (
            <p className="text-slate-700">
              Decision for this renewal: <strong>{DECISIONS.find((d) => d.key === currentDecision.decision)?.done}</strong> by {currentDecision.by_name} on {showDate(currentDecision.at.slice(0, 10))}
              {currentDecision.note && <span className="text-slate-500"> · {currentDecision.note}</span>}
            </p>
          )}
          {open && row.can_decide && (
            <div className="space-y-2" data-print="hide">
              <input aria-label="Note with the decision" className={`${inputClass} max-w-xl`} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional note" />
              <div className="flex flex-wrap gap-2">
                {DECISIONS.map((d) => (
                  <button key={d.key} type="button" disabled={busy} className={d.key === 'keep' ? buttonClass : secondaryButtonClass} onClick={() => decide(d.key)}>
                    {d.label}
                  </button>
                ))}
              </div>
              <p className="text-xs text-slate-500">“Not Using It” asks every user whether they still use it; their answers appear below.</p>
            </div>
          )}
        </div>
      </Section>

      <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,22rem),1fr))]">
        <Section title="Details">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
            <Can permission="subscriptions.costs">
              <dt className="text-slate-500">Cost</dt>
              <dd>{row.amount != null ? `${formatMoney(row.amount, row.currency ?? 'CAD')} ${periodOf(row.period).every}` : '—'}</dd>
              <dt className="text-slate-500">Per month / year (CAD)</dt>
              <dd>
                {row.monthly_cad != null ? `${formatMoney(row.monthly_cad, 'CAD')} / ${formatMoney(row.yearly_cad ?? 0, 'CAD')}` : '—'}
              </dd>
              <dt className="text-slate-500">Per user per month</dt>
              <dd>{row.monthly_per_user_cad != null ? formatMoney(row.monthly_per_user_cad, 'CAD') : '—'}</dd>
              <dt className="text-slate-500">Payment method</dt>
              <dd>{row.payment_method ?? '—'}</dd>
            </Can>
            <dt className="text-slate-500">Billing cycle</dt>
            <dd>{periodOf(row.period).label}</dd>
            <dt className="text-slate-500">Started</dt>
            <dd>{showDate(row.start_date)}</dd>
            <dt className="text-slate-500">Account owner</dt>
            <dd>{row.owner_name ?? '—'}</dd>
            <dt className="text-slate-500">Login page</dt>
            <dd className="min-w-0 break-all">
              {row.login_url ? (
                <a href={row.login_url} target="_blank" rel="noopener noreferrer nofollow" className="text-blue-700 underline">
                  {row.login_url}
                </a>
              ) : (
                '—'
              )}
            </dd>
            <dt className="text-slate-500">Reminders</dt>
            <dd>
              {(row.remind_days ? row.remind_days.join(', ') + ' days before' : 'Default days (Admin → Subscriptions)') +
                ' to ' +
                ([row.notify_users && 'the users', row.notify_owner && 'the account owner', row.notify_admins && 'administrators'].filter(Boolean).join(', ') || 'chosen people only')}
            </dd>
          </dl>
          {row.notes && <p className="mt-3 text-sm whitespace-pre-line text-slate-700">{row.notes}</p>}
        </Section>

        <Section title={`Users (${row.users_count})`}>
          {row.users.length === 0 ? (
            <p className="text-sm text-slate-500">Nobody is listed as using it.</p>
          ) : (
            <ul className="divide-y divide-slate-100 text-sm">
              {row.users.map((u) => {
                const c = checks.find((x) => x.user_email === u.email)
                return (
                  <li key={u.email} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                    <span>{u.name}</span>
                    {c && (
                      <span className={`text-xs ${c.answer === 'not_using' ? 'font-medium text-red-700' : c.answer === 'using' ? 'text-green-700' : 'text-amber-700'}`}>
                        {c.answer === 'using' ? 'Still uses it' : c.answer === 'not_using' ? 'No longer uses it' : 'Asked, no answer yet'}
                        {c.answered_at && ` · ${showDate(c.answered_at.slice(0, 10))}`}
                      </span>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </Section>
      </div>

      {checks.length > 0 && (
        <Section title="Answers to “Do You Still Use It?”">
          <ul className="divide-y divide-slate-100 text-sm">
            {checks.map((c) => (
              <li key={c.id} className="flex flex-wrap gap-x-3 py-1.5">
                <span className="w-32 shrink-0 text-slate-500">{showDate(c.asked_at.slice(0, 10))}</span>
                <span className="min-w-0 flex-1">
                  {nameOf(c.user_email)}: {c.answer === 'using' ? 'still uses it' : c.answer === 'not_using' ? 'no longer uses it' : 'no answer yet'}
                  {c.note && <span className="text-slate-500"> · {c.note}</span>}
                </span>
                <span className="text-slate-500">asked by {c.asked_by_name}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title="Decisions and History">
        {decisions.length + events.length === 0 ? (
          <p className="text-sm text-slate-500">Nothing yet.</p>
        ) : (
          <ul className="divide-y divide-slate-100 text-sm">
            {[
              ...decisions.map((d) => ({ key: `d${d.id}`, at: d.at, who: d.by_name, text: `Decision: ${DECISIONS.find((x) => x.key === d.decision)?.done}${d.renewal_date ? ` (renewal ${showDate(d.renewal_date)})` : ''}${d.note ? ` · ${d.note}` : ''}` })),
              ...events.filter((e) => !e.text.startsWith('Keep:') && !e.text.startsWith('Cancel before renewal') && !e.text.startsWith('Asked ')).map((e) => ({ key: `e${e.id}`, at: e.at, who: e.by_name, text: e.text })),
            ]
              .sort((a, b) => b.at.localeCompare(a.at))
              .map((x) => (
                <li key={x.key} className="flex flex-wrap gap-x-3 py-1.5">
                  <span className="w-32 shrink-0 text-slate-500">{showDate(x.at.slice(0, 10))}</span>
                  <span className="min-w-0 flex-1">{x.text}</span>
                  <span className="text-slate-500">{x.who}</span>
                </li>
              ))}
          </ul>
        )}
        <p className="mt-3 text-xs text-slate-500">
          Added by {row.created_by_name ?? '—'} on {showDate(row.created_at.slice(0, 10))}
          {row.updated_by_name ? ` · last changed by ${row.updated_by_name} on ${showDate(row.updated_at.slice(0, 10))}` : ''}
        </p>
      </Section>
      {editing && (
        <SubscriptionDialog
          row={row}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false)
            load()
          }}
        />
      )}
    </div>
  )
}
