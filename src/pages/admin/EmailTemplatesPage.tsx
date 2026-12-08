// @permission-scope admin.email_templates
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import AdminPageHeader from '../../components/admin/AdminPageHeader'
import { buttonClass, Field, inputClass, secondaryButtonClass } from '../../components/form'
import RichTextEditor from '../../components/RichTextEditor'
import { EMAIL_TEMPLATE_DEFAULTS, loadEmailTemplates, REMINDER_KEYS, REMINDER_PLACEHOLDERS, WELCOME_PLACEHOLDERS, type EmailTemplates } from '../../lib/emailTemplates'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import PlaceholderChips from '../../components/email/PlaceholderChips'
import { chipsFrom, senderChips, usePlaceholderTargets } from '../../lib/placeholders'
import { useLiveVersion } from '../../lib/live'

const PLACEHOLDERS = '{customer_company}, {customer_name}, {order_number}, {title}, {company_name}'
const REMINDER_CHIPS = [{ title: 'Order and customer', items: chipsFrom(REMINDER_PLACEHOLDERS) }, senderChips()]
// {name} and {email} in the welcome email are the new person's.
const WELCOME_CHIPS = [{ title: 'The new user', items: chipsFrom(WELCOME_PLACEHOLDERS, { portal_url: 'Address of the app', features: 'Pages they may use' }) }, senderChips(['email', 'company_name'])]
const DOC_CHIPS = [{ title: 'Subject', items: chipsFrom(PLACEHOLDERS) }]
const card = 'space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm'

const DOCS: { key: 'certificate' | 'service_report'; title: string; text: string }[] = [
  { key: 'certificate', title: 'Commissioning Certificate', text: 'Used when a signed commissioning certificate is emailed from its page.' },
  { key: 'service_report', title: 'Service Report', text: 'Used when a signed service report (from a service call) is emailed from its page.' },
]

/**
 * Admin → Email Templates: who customer emails come from and where replies go,
 * the customer reminders, the welcome email for new users, and the subject and
 * CC of the certificate and service report emails.
 */
export default function EmailTemplatesPage() {
  const [t, setT] = useState<EmailTemplates | null>(null)
  const [saved, setSaved] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const targets = usePlaceholderTargets()

  // Live: saved by someone else → reloaded, or a notice while these templates have unsaved changes.
  const liveVersion = useLiveVersion(['app_settings'], { dirty: saved !== '' && JSON.stringify(t) !== saved, what: 'Email templates' })
  useEffect(() => {
    loadEmailTemplates().then((v) => {
      setT(v)
      setSaved(JSON.stringify(v))
    })
  }, [liveVersion])

  async function save() {
    if (!supabase || !t) return
    setBusy(true)
    const { error } = await supabase.rpc('set_email_templates', { p: t })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    setSaved(JSON.stringify(t))
    toast.success('Email templates saved.')
  }

  if (!t) return <p className="text-sm text-slate-500">Loading…</p>
  const dirty = JSON.stringify(t) !== saved
  const setReminder = (k: string, patch: Partial<{ name: string; subject: string; body: string }>) =>
    setT((x) => (x ? { ...x, reminders: { ...x.reminders, [k]: { ...x.reminders[k], ...patch } } } : x))

  return (
    <div className="space-y-4">
      <AdminPageHeader title="Email Templates">
        The wording of emails the app sends to customers and to new users. The person sending can still change the text, the recipients and the subject before sending.
      </AdminPageHeader>
      <div className="max-w-3xl space-y-4">
        <section className={card} data-setting="et-sender">
          <div>
            <h2 className="text-base font-semibold">Office Sending Address</h2>
            <p className="text-slate-600">
              Emails a person sends (reminders, certificates, quotes and so on) come from their own mailbox when they connected one in Settings → Email. Otherwise they come from
              this office address with that person’s name as the sender, and replies go to that person’s email. Leave it empty to use the mailbox that sends the app’s emails.
            </p>
          </div>
          <Field label="Office from address" htmlFor="et-from-address" hint="Only an address your mailbox is allowed to send as; otherwise the email may be refused or land in spam.">
            <input id="et-from-address" type="email" className={inputClass} value={t.from_address} onChange={(e) => setT({ ...t, from_address: e.target.value })} />
          </Field>
        </section>

        <section className={card} data-setting="et-reminders">
          <div>
            <h2 className="text-base font-semibold">Customer Reminders</h2>
            <p className="text-slate-600">
              Used by “Send Reminder” on an order and on the Payments page. Open a reminder to see the placeholders it may use.
            </p>
          </div>
          {REMINDER_KEYS.filter((k) => t.reminders[k]).map((k) => (
            <div key={k} className="rounded-md border border-slate-200">
              <button type="button" className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left font-medium" aria-expanded={open === k} onClick={() => setOpen(open === k ? null : k)}>
                <span>
                  {open === k ? '▾' : '▸'} {t.reminders[k].name}
                </span>
                <span className="truncate text-xs font-normal text-slate-500">{t.reminders[k].subject}</span>
              </button>
              {open === k && (
                <div className="space-y-3 border-t border-slate-200 p-3">
                  <Field label="Name in the list" htmlFor={`et-r-${k}-name`}>
                    <input id={`et-r-${k}-name`} className={inputClass} maxLength={60} value={t.reminders[k].name} onChange={(e) => setReminder(k, { name: e.target.value })} />
                  </Field>
                  <Field label="Subject" htmlFor={`et-r-${k}-subject`}>
                    <input
                      id={`et-r-${k}-subject`}
                      ref={targets.input(`r-${k}-subject`)}
                      {...targets.track(`r-${k}-subject`)}
                      className={inputClass}
                      maxLength={300}
                      value={t.reminders[k].subject}
                      onChange={(e) => setReminder(k, { subject: e.target.value })}
                    />
                  </Field>
                  <Field label="Message">
                    <div {...targets.track(`r-${k}-body`)}>
                      <RichTextEditor
                        label={`${t.reminders[k].name} message`}
                        minHeight="10rem"
                        value={t.reminders[k].body}
                        onChange={(body) => setReminder(k, { body })}
                        onReady={targets.editor(`r-${k}-body`)}
                      />
                    </div>
                  </Field>
                  <PlaceholderChips groups={REMINDER_CHIPS} targets={targets} fallback={`r-${k}-body`} />
                </div>
              )}
            </div>
          ))}
        </section>

        <section className={card} data-setting="et-welcome">
          <div>
            <h2 className="text-base font-semibold">Welcome Email for New Users</h2>
            <p className="text-slate-600">
              Sent when a user is added in Admin → Users, and with “Welcome Email” there (with a preview). {'{features}'} becomes the list of pages that person is allowed to
              use.
            </p>
          </div>
          <Field label="Subject" htmlFor="et-welcome-subject">
            <input
              id="et-welcome-subject"
              ref={targets.input('welcome-subject')}
              {...targets.track('welcome-subject')}
              className={inputClass}
              maxLength={300}
              value={t.welcome.subject}
              onChange={(e) => setT({ ...t, welcome: { ...t.welcome, subject: e.target.value } })}
            />
          </Field>
          <Field label="Message">
            <div {...targets.track('welcome-body')}>
              <RichTextEditor
                label="Welcome message"
                minHeight="14rem"
                value={t.welcome.body}
                onChange={(body) => setT((x) => (x ? { ...x, welcome: { ...x.welcome, body } } : x))}
                onReady={targets.editor('welcome-body')}
              />
            </div>
          </Field>
          <PlaceholderChips groups={WELCOME_CHIPS} targets={targets} fallback="welcome-body" />
        </section>

        {DOCS.map((d) => (
          <section key={d.key} className={card} data-setting={`et-${d.key}`}>
            <div>
              <h2 className="text-base font-semibold">{d.title}</h2>
              <p className="text-slate-600">{d.text}</p>
            </div>
            <Field label="Subject" htmlFor={`et-${d.key}-subject`} hint="{customer_company} is the customer’s company, or their name when there is none.">
              <input id={`et-${d.key}-subject`} ref={targets.input(`${d.key}-subject`)} {...targets.track(`${d.key}-subject`)} className={inputClass} maxLength={300} value={t[`${d.key}_subject`]} onChange={(e) => setT({ ...t, [`${d.key}_subject`]: e.target.value })} />
            </Field>
            <PlaceholderChips groups={DOC_CHIPS} targets={targets} fallback={`${d.key}-subject`} note="Select a placeholder to add it to the subject." />
            <Field label="Default CC" htmlFor={`et-${d.key}-cc`} hint="Separate several addresses with commas. {office_email} = the office email from Admin → Company Details. Leave empty for no CC.">
              <input id={`et-${d.key}-cc`} className={inputClass} value={t[`${d.key}_cc`]} onChange={(e) => setT({ ...t, [`${d.key}_cc`]: e.target.value })} />
            </Field>
            <button
              type="button"
              className={secondaryButtonClass}
              onClick={() => setT({ ...t, [`${d.key}_subject`]: EMAIL_TEMPLATE_DEFAULTS[`${d.key}_subject`], [`${d.key}_cc`]: EMAIL_TEMPLATE_DEFAULTS[`${d.key}_cc`] })}
            >
              Use the Standard Wording
            </button>
          </section>
        ))}

        <button type="button" className={buttonClass} onClick={save} disabled={busy || !dirty}>
          {busy ? 'Saving…' : ACTION.save}
        </button>
      </div>
    </div>
  )
}
