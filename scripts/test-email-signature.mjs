#!/usr/bin/env node
/**
 * Email signature checks (bugs fixed in December 2026), part of `npm test`:
 *  1. The app and the send-email function have the same SEND_EMAIL_VERSION.
 *     (The bug: the app was updated but the function in Supabase was not, so
 *     emails went out without signatures and "Send Me a Sample Email" got
 *     "Unknown action". The app now compares the versions and says so.)
 *  2. Every action that sends an email written by a person adds that person's
 *     signature: customer emails through externalFrom(), the welcome email
 *     through layout({ signature }).
 *  3. Every email preview in the app shows the signature (SenderLine, which
 *     draws it) and blocks Send when the function is out of date.
 * The full behaviour (real handler, fake database) is in
 * supabase/tests/send_email_test.ts (Deno).
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (p) => readFileSync(root + p, 'utf8')
let failures = 0
const ok = (cond, what) => {
  console.log(`${cond ? '✓' : '✗'} ${what}`)
  if (!cond) failures++
}

const fn = read('supabase/functions/send-email/index.ts')
const sender = read('src/lib/sender.ts')
const v = (src) => src.match(/SEND_EMAIL_VERSION = '([^']+)'/)?.[1]
ok(v(fn) && v(fn) === v(sender), `app and send-email function expect the same version (${v(sender)} / ${v(fn)})`)
ok(/case 'sender_info'[\s\S]*?version: SEND_EMAIL_VERSION/.test(fn), 'sender_info tells the app its version')
ok(/case 'status'[\s\S]*?version: SEND_EMAIL_VERSION/.test(fn), 'status (Admin → Email) tells its version')
ok(/default:[\s\S]{0,120}Unknown action[\s\S]{0,80}version: SEND_EMAIL_VERSION/.test(fn), 'an unknown action answers with the version')

// Each person-written email action, cut out of the switch.
const action = (name) => {
  const start = fn.indexOf(`case '${name}':`)
  if (start < 0) return ''
  const next = fn.indexOf('\n    case \'', start + 10)
  return fn.slice(start, next < 0 ? undefined : next)
}
for (const a of ['certificate_send', 'ce_send', 'freight_quote_send', 'reminder_send', 'contact_email_send', 'mailbox_test', 'signature_test']) {
  const body = a === 'certificate_send' ? action('certificate_preview') + action('certificate_send') : a === 'ce_send' ? action('ce_preview') + action('ce_send') : action(a)
  ok(body.includes('externalFrom(') && /attachments/.test(body), `${a}: message + the sender's signature (and its logo)`)
}
ok(/signature = await signatureOf\(callerEmail\)[\s\S]*layout\(\{[^}]*signature[\s\S]*signatureLogoAttachment\(signature\)/.test(action('welcome_send')), 'welcome_send: the admin\'s signature follows the message')

// Previews in the app.
const dialogs = {
  'src/components/reminders/ReminderDialog.tsx': true,
  'src/components/ce/CeEmailDialog.tsx': true,
  'src/components/contacts/ContactEmailDialog.tsx': true,
  'src/pages/FreightQuotePage.tsx': true,
  'src/pages/CertificatePage.tsx': true,
  'src/components/admin/WelcomeEmailDialog.tsx': false,
}
const line = read('src/components/email/SenderLine.tsx')
ok(line.includes('<SignatureView sig={sig} />') && line.includes('customerSendProblem'), 'SenderLine shows the signature and the reason an email cannot be sent')
for (const [f, customer] of Object.entries(dialogs)) {
  const src = read(f)
  ok(src.includes('<SenderLine'), `${f}: the preview shows the signature (SenderLine)`)
  ok(customer ? src.includes('customerSendProblem(sender) !== null') : src.includes('senderOutdated(sender)'), `${f}: Send is disabled when the function is out of date`)
}
const sig = read('src/components/settings/EmailSignature.tsx')
ok(sig.includes("action: 'signature_test'") && sig.includes('data-testid="sample-result"') && sig.includes("'Sending…'"), 'Send Me a Sample Email shows Sending… and the result next to the button')
const edge = read('src/lib/edgeFunction.ts')
ok(/Unknown action[\s\S]*older than the app/.test(edge), 'an old function answering "Unknown action" is explained in plain words')

if (failures) {
  console.error(`\n${failures} email signature check(s) failed`)
  process.exit(1)
}
console.log('✓ Email signature test passed')
