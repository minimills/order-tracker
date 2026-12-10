// Test of the send-email Edge Function's email looks and the sending rule (0064).
// Runs the real handler with a fake database and a fake mailbox (nothing is sent):
//   SEND_EMAIL_NO_SERVE=1 deno run --node-modules-dir=auto --allow-all supabase/tests/send_email_test.ts [folder for .eml copies]
// (needs Deno; in a folder with deno.json {"nodeModulesDir": "auto"} the npm packages are fetched.)
import { externalEmail, handle, layout, SEND_EMAIL_VERSION, type Mail } from '../functions/send-email/index.ts'
import MailComposer from 'npm:nodemailer@6.9.16/lib/mail-composer/index.js'

// A 1×1 PNG as the signature logo.
const LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const SIGNATURE = {
  source: 'mandatory', template_name: 'Company signature', logo: LOGO, logo_position: 'below', logo_height: 40,
  html: '<p><strong>Ankit Luthra</strong></p><p>Office Manager, Belfast Mini Mills</p><p><a href="https://minimills.net">minimills.net</a></p>',
}
const PEOPLE: Record<string, { name: string; allowed: boolean }> = {
  'ankit@minimills.net': { name: 'Ankit Luthra', allowed: true },
  'someone@gmail.com': { name: 'Sam Gmail', allowed: false },
}

let failures = 0
const ok = (cond: unknown, what: string) => {
  console.log(`${cond ? '✓' : '✗'} ${what}`)
  if (!cond) failures++
}

/** A tiny stand-in for the Supabase client: answers the queries the function makes. */
function fakeDb(caller: string | null) {
  const rpc = async (fn: string, args: Record<string, unknown> = {}) => {
    const email = String(args.p_email ?? caller ?? '')
    switch (fn) {
      case 'has_perm': case 'can_admin': case 'is_allowed_user': return { data: true }
      case 'email_sending_check':
        return { data: PEOPLE[email]?.allowed
          ? { allowed: true, via: 'office', address: email }
          : { allowed: false, via: 'office', address: email, reason: 'Emails to customers can only be sent by people with a company email address (@minimills.net).' } }
      case 'mailbox_for_sending': return { data: null }
      case 'email_signature_for': return { data: email === 'ankit@minimills.net' ? SIGNATURE : null }
      default: return { data: null }
    }
  }
  const from = (table: string) => {
    const q: Record<string, unknown> = { table, filters: {} }
    const row = () => {
      if (table === 'app_settings') return { value: q.key === 'company' ? { name: 'Belfast Mini Mills', email: 'office@minimills.net', logo: LOGO } : {} }
      if (table === 'allowed_users') return PEOPLE[String(q.email)] ? { email: q.email, name: PEOPLE[String(q.email)].name } : null
      if (table === 'orders') return { id: 'o1', order_code: '86' }
      if (table === 'email_log') return { id: 'log1' }
      if (table === 'contact_list') return { id: 'c1', name: 'Jane' }
      return null
    }
    const b: Record<string, unknown> = {
      select: () => b, order: () => b, limit: () => b, in: () => b, update: () => b,
      eq: (col: string, v: unknown) => { q[col] = v; return b },
      insert: () => b,
      maybeSingle: async () => ({ data: row() }),
      single: async () => ({ data: row() }),
      then: (res: (v: unknown) => unknown) => res({ data: [], error: null }),
    }
    return b
  }
  return {
    rpc, from,
    auth: { getUser: async () => ({ data: caller ? { user: { email: caller } } : null, error: caller ? null : { message: 'no' } }) },
  }
}

const sent: Mail[] = []
async function call(caller: string, body: Record<string, unknown>) {
  sent.length = 0
  const env: Record<string, string> = {
    SUPABASE_URL: 'https://x.supabase.co', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'service',
    SMTP_HOST: 'mail.minimills.net', SMTP_USER: 'office@minimills.net', SMTP_PASSWORD: 'x', SMTP_FROM_NAME: 'Belfast Mini Mills', SMTP_SAVE_SENT: 'false',
  }
  const res = await handle(
    new Request('https://x/functions/v1/send-email', { method: 'POST', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    {
      env: (k) => env[k],
      makeClient: (_u: string, key: string) => fakeDb(key === 'service' ? null : caller),
      sendMail: async (mail) => { sent.push(mail); return { raw: '' } },
      saveSent: async () => {},
      verifyMail: async () => {},
      sendPush: async () => {},
    },
  )
  return { status: res.status, json: await res.json() }
}

const out = Deno.args[0]
async function saveEml(name: string, mail: Mail) {
  if (!out) return
  const raw: Uint8Array = await new Promise((resolve, reject) =>
    new MailComposer(mail).compile().build((e: Error | null, m: Uint8Array) => (e ? reject(e) : resolve(m))))
  await Deno.writeFile(`${out}/${name}.eml`, raw)
  await Deno.writeTextFile(`${out}/${name}.html`, mail.html)
}

// 1. A reminder from someone with a company address: a normal email + signature.
const r1 = await call('ankit@minimills.net', {
  action: 'reminder_send', order_id: 'o1', to: 'customer@example.com', subject: 'Balance due for order 86',
  body: '<p>Hello Jane,</p><p>This is a reminder that the balance for order 86 is due on <strong>December 15</strong>.</p><ul><li>Balance: CAD 12,500.00</li></ul><p>Thank you.</p>',
})
ok(r1.status === 200, 'reminder from a company address is sent')
const m1 = sent[0]
ok(m1 && !m1.html.includes('border-bottom:4px') && !m1.html.includes('display:inline-block;background:#0f172a'), 'no letterhead bar or button')
ok(m1 && !/background:#f1f5f9|border-radius:8px/.test(m1.html), 'no coloured boxes')
ok(m1 && m1.html.includes('Ankit Luthra') && m1.html.includes('cid:signature-logo@order-tracker'), 'signature text and logo follow the message')
ok(m1 && m1.html.indexOf('Thank you.') < m1.html.indexOf('Ankit Luthra'), 'signature comes after the message')
ok(m1 && m1.attachments?.length === 1 && (m1.attachments[0] as { cid?: string }).cid === 'signature-logo@order-tracker', 'only the signature logo is attached (no company letterhead logo)')
ok(m1 && m1.text.includes('\n-- \nAnkit Luthra') && m1.text.includes('- Balance: CAD 12,500.00'), 'plain-text part has the list and the "-- " signature line')
ok(m1 && m1.from === '"Ankit Luthra" <office@minimills.net>' && m1.replyTo === 'ankit@minimills.net', 'From the office mailbox with the person\'s name, replies to them')
if (m1) await saveEml('reminder-normal-email', m1)

// 2. The same from someone without a company address: refused, nothing sent.
const r2 = await call('someone@gmail.com', { action: 'reminder_send', order_id: 'o1', to: 'customer@example.com', subject: 'x', body: 'Hello' })
ok(r2.status === 403 && r2.json.code === 'sender_not_allowed' && sent.length === 0, 'reminder from a non-company address is refused')
ok(String(r2.json.error).includes('@minimills.net'), 'the refusal explains the company address rule')
for (const a of ['contact_email_send', 'freight_quote_send']) {
  const r = await call('someone@gmail.com', { action: a, contact_id: 'c1', to: 'x@example.com', subject: 's', body: 'b' })
  ok(r.status === 403 && sent.length === 0, `${a} is refused for a non-company address`)
}

// 3. A freight quote (plain text) keeps its line spacing.
const r3 = await call('ankit@minimills.net', { action: 'freight_quote_send', to: 'agent@example.com', subject: 'Quote request', body: 'Hello Pat,\n\nCrate 1:  244 × 122 × 150 cm   640 kg\n\nThank you.' })
ok(r3.status === 200 && sent[0].html.includes('white-space:pre-wrap') && sent[0].html.includes('Crate 1:  244'), 'plain-text letters keep their spacing')

// 4. sender_info tells the app whether sending is allowed and shows the signature.
const r4 = await call('someone@gmail.com', { action: 'sender_info' })
ok(r4.json.allowed === false && String(r4.json.block_reason).includes('company email'), 'sender_info: not allowed, with the reason')
const r5 = await call('ankit@minimills.net', { action: 'sender_info' })
ok(r5.json.allowed === true && r5.json.signature?.template_name === 'Company signature', 'sender_info: allowed, with the signature in use')

// 5. Sample email to my own address.
const r6 = await call('ankit@minimills.net', { action: 'signature_test' })
ok(r6.status === 200 && sent[0]?.to === 'ankit@minimills.net' && sent[0].html.includes('Ankit Luthra'), 'sample email goes to my own address with my signature')
if (sent[0]) await saveEml('sample-to-myself', sent[0])

// 5b. (December 2026 fix) The app compares versions; the welcome email carries the admin's signature; unknown actions say the version.
ok(r5.json.version === SEND_EMAIL_VERSION, 'sender_info tells the app the function version')
const r7 = await call('ankit@minimills.net', { action: 'welcome_send', email: 'ankit@minimills.net', subject: 'Welcome', body: '<p>Welcome to the Order Tracker.</p>' })
ok(r7.status === 200 && sent[0]?.html.includes('Ankit Luthra') && sent[0].html.includes('cid:signature-logo@order-tracker')
  && sent[0].attachments!.some((a) => (a as { cid?: string }).cid === 'signature-logo@order-tracker'), 'welcome email ends with the sender\'s signature and its logo')
ok(sent[0]?.html.indexOf('Welcome to the Order Tracker') < sent[0]?.html.indexOf('Ankit Luthra'), 'welcome email: signature after the message')
const r8 = await call('ankit@minimills.net', { action: 'no_such_action' })
ok(r8.status === 400 && r8.json.version === SEND_EMAIL_VERSION, 'an unknown action answers with the version')
// Every person-written customer email ends with the signature.
for (const [a, extra] of [
  ['contact_email_send', { contact_id: 'c1' }], ['reminder_send', { order_id: 'o1' }], ['freight_quote_send', {}],
] as [string, Record<string, unknown>][]) {
  const r = await call('ankit@minimills.net', { action: a, to: 'x@example.com', subject: 's', body: '<p>Message text</p>', ...extra })
  ok(r.status === 200 && sent[0]?.html.includes('class="signature"') && sent[0].text.includes('-- \nAnkit Luthra'), `${a}: the email ends with the signature (HTML and text)`)
}

// 6. Staff notifications keep the branded layout.
const branded = layout({ company: { name: 'Belfast Mini Mills' }, appUrl: 'https://order.minimills.net', heading: 'Card moved', notes: [], link: '/boards/1', footerNote: 'f' })
ok(branded.html.includes('Open the Board') && branded.html.includes('border-bottom:4px'), 'notifications to staff keep the letterhead and button')

// 7. No signature: just the message.
const bare = externalEmail({ message: 'Hello', signature: null })
ok(!bare.html.includes('signature') && bare.attachments.length === 0 && bare.text === 'Hello', 'without a signature only the message is sent')

console.log(failures ? `\n${failures} check(s) failed` : '\n✓ send-email test passed')
if (failures) Deno.exit(1)
