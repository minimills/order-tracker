// @permission-scope subscriptions.edit
/*
 * Add or change a subscription. Opened only with subscriptions.edit (or Admin →
 * Budgets); save_subscription() checks again. The cost fields are shown only to
 * people who may see costs; for others they are left as they are.
 */
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { buttonClass, Field, inputClass, Modal, secondaryButtonClass, Switch } from '../form'
import { todayISO } from '../../lib/dates'
import { friendlyError } from '../../lib/format'
import { usePermissions } from '../../lib/permissions'
import { looksLikeCardNumber, PERIODS, SUB_STATUSES, type Period, type Person, type SubStatus, type SubscriptionRow } from '../../lib/subscriptions'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import SearchSelect from '../SearchSelect'
import { useEditGuard, useLiveVersion } from '../../lib/live'

export default function SubscriptionDialog({ row, onClose, onSaved }: { row: SubscriptionRow | null; onClose: () => void; onSaved: (id: string) => void }) {
  const { can } = usePermissions()
  const costs = can('subscriptions.costs') || can('admin.budgets', 'edit') || can('finance')
  const [people, setPeople] = useState<Person[]>([])
  const [notifyPeople, setNotifyPeople] = useState<string[]>([])
  const [f, setF] = useState({
    name: row?.name ?? '',
    vendor: row?.vendor ?? '',
    plan: row?.plan ?? '',
    amount: row?.amount != null ? String(row.amount) : '',
    currency: row?.currency ?? 'CAD',
    period: (row?.period ?? 'month') as Period,
    start_date: row?.start_date ?? todayISO(),
    renewal_date: row?.renewal_date ?? '',
    payment_method: row?.payment_method ?? '',
    owner_email: row?.owner_email ?? '',
    login_url: row?.login_url ?? '',
    notes: row?.notes ?? '',
    status: (row?.status ?? 'active') as SubStatus,
    custom_days: !!row?.remind_days,
    remind_days: (row?.remind_days ?? [30, 7, 1]).join(', '),
    notify_users: row?.notify_users ?? true,
    notify_owner: row?.notify_owner ?? true,
    notify_admins: row?.notify_admins ?? false,
    users: (row?.users ?? []).map((u) => u.email),
  })
  const [addUser, setAddUser] = useState('')
  const [addNotify, setAddNotify] = useState('')
  const [saving, setSaving] = useState(false)

  const liveVersion = useLiveVersion(['subscription_notify_people', 'subscription_people'])
  useEffect(() => {
    if (!supabase) return
    supabase.rpc('subscription_people').then(({ data }) => setPeople((data as Person[] | null) ?? []))
    if (row) {
      supabase
        .from('subscription_notify_people')
        .select('user_email')
        .eq('subscription_id', row.id)
        .then(({ data }) => setNotifyPeople(((data as { user_email: string }[] | null) ?? []).map((x) => x.user_email)))
    }
  }, [row, liveVersion])
  const nameOf = (e: string) => people.find((p) => p.email === e)?.name ?? e

  // Someone else saves this while the window is open: a notice, and a choice before saving over it
  // ("Use Their Version" closes the window; the page behind it already shows their version).
  const guard = useEditGuard({ table: 'subscriptions', id: row?.id, loaded: row?.id, dirty: true, what: row?.name, reload: onClose })

  async function save() {
    if (!supabase) return
    if (!f.name.trim()) return toast.error('Enter the name of the subscription.')
    if (!(await guard.beforeSave())) return
    if (f.payment_method && looksLikeCardNumber(f.payment_method)) {
      return toast.error('Enter only a label for the payment method, for example “Visa ending 4242”. Never enter a card number.')
    }
    const days = f.custom_days
      ? f.remind_days
          .split(/[,\s]+/)
          .filter(Boolean)
          .map(Number)
      : null
    if (days && days.some((d) => !Number.isInteger(d) || d < 0 || d > 365)) return toast.error('Reminder days are whole numbers from 0 to 365, for example 30, 7, 1.')
    setSaving(true)
    const { data, error } = await supabase.rpc('save_subscription', {
      p: {
        ...(row ? { id: row.id } : {}),
        name: f.name.trim(),
        vendor: f.vendor,
        plan: f.plan,
        ...(costs ? { amount: f.amount === '' ? 0 : Number(f.amount), currency: f.currency, payment_method: f.payment_method } : {}),
        period: f.period,
        start_date: f.start_date,
        renewal_date: f.renewal_date || null,
        owner_email: f.owner_email || null,
        login_url: f.login_url,
        notes: f.notes,
        status: f.status,
        remind_days: days,
        notify_users: f.notify_users,
        notify_owner: f.notify_owner,
        notify_admins: f.notify_admins,
        users: f.users,
        notify_people: notifyPeople,
      },
    })
    setSaving(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('Subscription saved.')
    onSaved(data as string)
  }

  return (
    <Modal
      title={row ? 'Edit Subscription' : 'Add Subscription'}
      onClose={onClose}
      busy={saving}
      wide
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={saving}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={save} disabled={saving}>
            {saving ? ACTION.saving : ACTION.save}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr))]">
          <Field label="Name" htmlFor="sd-name">
            <input id="sd-name" className={inputClass} maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="For example Microsoft 365" />
          </Field>
          <Field label="Vendor" htmlFor="sd-vendor">
            <input id="sd-vendor" className={inputClass} maxLength={120} value={f.vendor} onChange={(e) => setF({ ...f, vendor: e.target.value })} />
          </Field>
          <Field label="Plan" htmlFor="sd-plan" hint="For example Business Standard, 5 seats.">
            <input id="sd-plan" className={inputClass} maxLength={120} value={f.plan} onChange={(e) => setF({ ...f, plan: e.target.value })} />
          </Field>
          {costs && (
            <>
              <Field label="Cost per billing" htmlFor="sd-amount">
                <input id="sd-amount" type="number" min="0" step="0.01" className={inputClass} value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
              </Field>
              <Field label="Currency" htmlFor="sd-currency">
                <SearchSelect id="sd-currency" className={inputClass} value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value as 'CAD' | 'USD' })}>
                  <option value="CAD">CAD</option>
                  <option value="USD">USD</option>
                </SearchSelect>
              </Field>
            </>
          )}
          <Field label="Billing cycle" htmlFor="sd-period">
            <SearchSelect id="sd-period" className={inputClass} value={f.period} onChange={(e) => setF({ ...f, period: e.target.value as Period })}>
              {PERIODS.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </SearchSelect>
          </Field>
          <Field label="Started on" htmlFor="sd-start">
            <input id="sd-start" type="date" className={inputClass} value={f.start_date} onChange={(e) => setF({ ...f, start_date: e.target.value })} />
          </Field>
          <Field label="Next renewal date" htmlFor="sd-renewal" hint="Moves on by one billing cycle by itself once it passes.">
            <input id="sd-renewal" type="date" className={inputClass} value={f.renewal_date} onChange={(e) => setF({ ...f, renewal_date: e.target.value })} />
          </Field>
          {costs && (
            <Field label="Payment method" htmlFor="sd-pay" hint="A label only, for example “Visa ending 4242”. Never a card number.">
              <input id="sd-pay" className={inputClass} maxLength={80} autoComplete="off" value={f.payment_method} onChange={(e) => setF({ ...f, payment_method: e.target.value })} />
            </Field>
          )}
          <Field label="Account owner" htmlFor="sd-owner" hint="The person who holds the login and can cancel it.">
            <SearchSelect id="sd-owner" className={inputClass} value={f.owner_email} onChange={(e) => setF({ ...f, owner_email: e.target.value })}>
              <option value="">Nobody</option>
              {people.map((p) => (
                <option key={p.email} value={p.email}>
                  {p.name}
                </option>
              ))}
            </SearchSelect>
          </Field>
          <Field label="Status" htmlFor="sd-status">
            <SearchSelect id="sd-status" className={inputClass} value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as SubStatus })}>
              {SUB_STATUSES.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </SearchSelect>
          </Field>
          <Field label="Login page" htmlFor="sd-url" className="[grid-column:1/-1]">
            <input id="sd-url" type="url" className={inputClass} maxLength={500} value={f.login_url} onChange={(e) => setF({ ...f, login_url: e.target.value })} placeholder="https://" />
          </Field>
        </div>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-slate-700">Users</legend>
          <div className="flex flex-wrap gap-1.5">
            {f.users.length === 0 && <span className="text-sm text-slate-500">Nobody yet.</span>}
            {f.users.map((e) => (
              <span key={e} className="flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-sm">
                {nameOf(e)}
                <button type="button" aria-label={`Remove ${nameOf(e)}`} className="text-slate-500 hover:text-red-700" onClick={() => setF({ ...f, users: f.users.filter((x) => x !== e) })}>
                  ✕
                </button>
              </span>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <SearchSelect aria-label="Add a user" className={`${inputClass} max-w-xs`} value={addUser} onChange={(e) => setAddUser(e.target.value)}>
              <option value="">Choose a person…</option>
              {people
                .filter((p) => !f.users.includes(p.email))
                .map((p) => (
                  <option key={p.email} value={p.email}>
                    {p.name}
                  </option>
                ))}
            </SearchSelect>
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={!addUser}
              onClick={() => {
                setF({ ...f, users: [...f.users, addUser] })
                setAddUser('')
              }}
            >
              Add User
            </button>
          </div>
          <p className="text-xs text-slate-500">The cost per user divides the cost by the people listed here.</p>
        </fieldset>

        <fieldset className="space-y-2 rounded-md border border-slate-200 p-3">
          <legend className="px-1 text-sm font-medium text-slate-700">Reminders before renewal</legend>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
            <label className="flex items-center gap-2">
              <Switch checked={f.notify_users} onChange={(v) => setF({ ...f, notify_users: v })} label="Remind the users" /> The users
            </label>
            <label className="flex items-center gap-2">
              <Switch checked={f.notify_owner} onChange={(v) => setF({ ...f, notify_owner: v })} label="Remind the account owner" /> The account owner
            </label>
            <label className="flex items-center gap-2">
              <Switch checked={f.notify_admins} onChange={(v) => setF({ ...f, notify_admins: v })} label="Remind the administrators" /> Administrators
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {notifyPeople.map((e) => (
              <span key={e} className="flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-sm">
                {nameOf(e)}
                <button type="button" aria-label={`Remove ${nameOf(e)}`} className="text-slate-500 hover:text-red-700" onClick={() => setNotifyPeople(notifyPeople.filter((x) => x !== e))}>
                  ✕
                </button>
              </span>
            ))}
            <SearchSelect aria-label="Also remind" className={`${inputClass} max-w-xs`} value={addNotify} onChange={(e) => setAddNotify(e.target.value)}>
              <option value="">Also remind…</option>
              {people
                .filter((p) => !notifyPeople.includes(p.email))
                .map((p) => (
                  <option key={p.email} value={p.email}>
                    {p.name}
                  </option>
                ))}
            </SearchSelect>
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={!addNotify}
              onClick={() => {
                setNotifyPeople([...notifyPeople, addNotify])
                setAddNotify('')
              }}
            >
              {ACTION.add}
            </button>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={f.custom_days} onChange={(e) => setF({ ...f, custom_days: e.target.checked })} />
            Own reminder days for this subscription (otherwise the days of Admin → Subscriptions)
          </label>
          {f.custom_days && (
            <Field label="Days before renewal" htmlFor="sd-days" hint="Separated by commas, for example 60, 30, 7, 1.">
              <input id="sd-days" className={`${inputClass} max-w-xs`} value={f.remind_days} onChange={(e) => setF({ ...f, remind_days: e.target.value })} />
            </Field>
          )}
          <p className="text-xs text-slate-500">Only people who may open Subscriptions (or their own subscriptions) are reminded.</p>
        </fieldset>

        <Field label="Notes" htmlFor="sd-notes">
          <textarea id="sd-notes" rows={3} maxLength={2000} className={inputClass} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
        </Field>
      </div>
    </Modal>
  )
}
