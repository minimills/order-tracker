// @permission-scope admin.customer_tracking
/*
 * Admin → Customer Tracking (migration 0070): the public order tracking page
 * (myorder.minimills.net): on / off, its address, how long codes work after
 * shipping, serial numbers, the limits on wrong codes, the email text, how
 * the page is used, and "Download the Tracking Page" (index.html with this
 * app's Edge Function address filled in, to upload to the web host).
 * set_customer_tracking_settings() checks admin.customer_tracking again.
 */
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import AdminPageHeader from '../../components/admin/AdminPageHeader'
import { buttonClass, cardGridClass, Field, inputClass, narrowInputClass, secondaryButtonClass, Switch } from '../../components/form'
import RichTextEditor from '../../components/RichTextEditor'
import PlaceholderChips from '../../components/email/PlaceholderChips'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import { chipsFrom, senderChips, usePlaceholderTargets } from '../../lib/placeholders'
import { TRACKING_PLACEHOLDERS, type TrackingSettings } from '../../lib/customerTracking'
import { downloadTrackingPage, orderStatusUrl } from '../../lib/trackingPage'
import { useLiveReload } from '../../lib/live'

const card = 'space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm'
const CHIPS = [
  { title: 'Order and customer', items: chipsFrom(TRACKING_PLACEHOLDERS, { code: 'Tracking code', link: 'Link to the tracking page' }) },
  senderChips(['company_name']),
]
type Stats = { codes_active: number; looked_up_7d: number; orders_viewed_7d: number; wrong_24h: number; wrong_1h: number; visitors_blocked_24h: number }

export default function CustomerTrackingPage() {
  const [s, setS] = useState<TrackingSettings | null>(null)
  const [stats, setStats] = useState<Stats | null>(null)
  const [busy, setBusy] = useState(false)
  const [version, setVersion] = useState(0)
  const [savedJson, setSavedJson] = useState('')
  const targets = usePlaceholderTargets()
  const fnUrl = orderStatusUrl()

  const load = useCallback(async () => {
    if (!supabase) return
    const [a, b] = await Promise.all([supabase.rpc('customer_tracking_settings'), supabase.rpc('customer_tracking_stats')])
    if (a.data) {
      setS(a.data as TrackingSettings)
      setSavedJson(JSON.stringify(a.data))
      setVersion((n) => n + 1)
    }
    setStats((b.data as Stats | null) ?? null)
  }, [])
  useLiveReload(['customer_tracking_settings', 'customer_tracking_stats'], load, {
    dirty: !!s && savedJson !== '' && JSON.stringify(s) !== savedJson,
    what: 'Customer tracking settings',
  })
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  async function save() {
    if (!supabase || !s) return
    setBusy(true)
    const { data, error } = await supabase.rpc('set_customer_tracking_settings', { p: s })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    setS(data as TrackingSettings)
    setSavedJson(JSON.stringify(data))
    toast.success('Customer tracking settings saved.')
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      toast.success('Copied.')
    } catch {
      toast.error('The browser did not allow copying. Select the text and copy it instead.')
    }
  }

  if (!s) return <p className="text-sm text-slate-500">Loading…</p>
  const num = (k: keyof TrackingSettings) => (e: React.ChangeEvent<HTMLInputElement>) => setS({ ...s, [k]: Number(e.target.value) })

  return (
    <div className="space-y-5">
      <AdminPageHeader title="Customer Tracking">
        <p className="text-sm text-slate-600">
          A public page where customers type the order code we send them and see the progress of their order, without logging in. They never see prices, payments, notes or staff names.
        </p>
      </AdminPageHeader>
      <div className={cardGridClass}>
        <section className={card} data-setting="customer-tracking-page">
          <h2 className="text-base font-semibold">Tracking Page</h2>
          <label className="flex items-center gap-2">
            <Switch checked={s.enabled} onChange={(on) => setS({ ...s, enabled: on })} label="Tracking page enabled" />
            {s.enabled ? 'Enabled: codes work on the page' : 'Disabled: the page says tracking is turned off'}
          </label>
          <Field label="Address of the page" htmlFor="ct-url" hint="Used in the link emailed to customers.">
            <input id="ct-url" className={inputClass} value={s.page_url} onChange={(e) => setS({ ...s, page_url: e.target.value })} />
          </Field>
          <Field label="Codes stop working this many days after the order ships" htmlFor="ct-days" hint="Counted from the actual ship date. A cancelled or archived order stops at once.">
            <input id="ct-days" type="number" min="1" max="3650" className={`${narrowInputClass} w-28`} value={s.days_after_ship} onChange={num('days_after_ship')} />
          </Field>
          <label className="flex items-start gap-2">
            <Switch checked={s.show_serials} onChange={(on) => setS({ ...s, show_serials: on })} label="Show serial numbers to customers" />
            <span>
              Show serial numbers to customers
              <span className="block text-xs text-slate-500">For every order, unless an order says otherwise (Order page → Customer Updates).</span>
            </span>
          </label>
          <button type="button" className={buttonClass} disabled={busy} onClick={save}>
            {busy ? ACTION.saving : ACTION.save}
          </button>
        </section>

        <section className={card} data-setting="customer-tracking-limits">
          <h2 className="text-base font-semibold">Limits for Wrong Codes</h2>
          <p className="text-slate-600">
            Codes are hard to guess (nearly a trillion possible codes). These limits stop anyone from trying codes one after another. Only wrong codes count; customers typing their own code are never limited.
          </p>
          <Field label="Wrong codes per visitor in 15 minutes" htmlFor="ct-15">
            <input id="ct-15" type="number" min="3" max="100" className={`${narrowInputClass} w-28`} value={s.max_tries_15min} onChange={num('max_tries_15min')} />
          </Field>
          <Field label="Wrong codes per visitor in one day" htmlFor="ct-day">
            <input id="ct-day" type="number" min="5" max="1000" className={`${narrowInputClass} w-28`} value={s.max_tries_day} onChange={num('max_tries_day')} />
          </Field>
          <Field label="Wrong codes from everyone together in one hour" htmlFor="ct-all" hint="When reached, the page asks everyone to try again later. It protects against many computers guessing at once.">
            <input id="ct-all" type="number" min="50" max="100000" className={`${narrowInputClass} w-28`} value={s.max_tries_hour_all} onChange={num('max_tries_hour_all')} />
          </Field>
          <button type="button" className={buttonClass} disabled={busy} onClick={save}>
            {busy ? ACTION.saving : ACTION.save}
          </button>
          {stats && (
            <dl className="grid grid-cols-2 gap-2 border-t border-slate-100 pt-3 text-xs">
              <div>
                <dt className="text-slate-500">Orders with a working code</dt>
                <dd className="text-base font-semibold">{stats.codes_active}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Orders viewed in the last 7 days</dt>
                <dd className="text-base font-semibold">{stats.orders_viewed_7d}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Wrong codes in the last 24 hours</dt>
                <dd className="text-base font-semibold">{stats.wrong_24h}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Visitors stopped in the last 24 hours</dt>
                <dd className="text-base font-semibold">{stats.visitors_blocked_24h}</dd>
              </div>
            </dl>
          )}
        </section>

        <section className={card} data-setting="customer-tracking-email">
          <h2 className="text-base font-semibold">Email to the Customer</h2>
          <p className="text-slate-600">Used by “Email to Customer” on the Order page. People can change it before sending. Their signature is added below it.</p>
          <Field label="Subject" htmlFor="ct-subject">
            <input
              id="ct-subject"
              ref={targets.input('ct-subject')}
              {...targets.track('ct-subject')}
              className={inputClass}
              maxLength={300}
              value={s.email_subject}
              onChange={(e) => setS({ ...s, email_subject: e.target.value })}
            />
          </Field>
          <Field label="Message">
            <div {...targets.track('ct-body')}>
              <RichTextEditor
                key={version}
                label="Tracking email message"
                minHeight="10rem"
                value={s.email_message}
                onChange={(email_message) => setS((x) => (x ? { ...x, email_message } : x))}
                onReady={targets.editor('ct-body')}
              />
            </div>
          </Field>
          <PlaceholderChips groups={CHIPS} targets={targets} fallback="ct-body" />
          <button type="button" className={buttonClass} disabled={busy} onClick={save}>
            {busy ? ACTION.saving : ACTION.save}
          </button>
        </section>

        <section className={card} data-setting="customer-tracking-setup">
          <h2 className="text-base font-semibold">Set Up the Page</h2>
          <ol className="list-decimal space-y-1.5 pl-5 text-slate-700">
            <li>
              In Supabase → Edge Functions, create the function <span className="font-mono">order-status</span> with the code from the project (supabase/functions/order-status/index.ts) and turn “Verify JWT” off. It uses the same Cloudflare R2 secrets as the files function.
            </li>
            <li>Download the page below. It already knows this app’s function address.</li>
            <li>
              In HostGator cPanel, create the subdomain <span className="font-mono">myorder.minimills.net</span>, upload the file as <span className="font-mono">index.html</span> into its folder, and run AutoSSL. The README has every step.
            </li>
            <li>Open the page, type the code of a confirmed order and check what it shows.</li>
          </ol>
          {fnUrl ? (
            <>
              <p className="break-all text-xs text-slate-500">Function address: {fnUrl}</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={buttonClass} onClick={() => downloadTrackingPage(fnUrl)}>
                  Download the Tracking Page
                </button>
                <button type="button" className={secondaryButtonClass} onClick={() => copy(fnUrl)}>
                  Copy Function Address
                </button>
              </div>
            </>
          ) : (
            <p className="text-amber-700">This copy of the app has no Supabase address, so the page cannot be made here.</p>
          )}
          <p className="text-xs text-slate-500">Download and upload the page again only when the app tells you the page changed. The letterhead comes from Company Details each time a customer opens it.</p>
        </section>
      </div>
    </div>
  )
}
