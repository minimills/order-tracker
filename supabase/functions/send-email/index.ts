// Supabase Edge Function "send-email": sends notification emails through our
// cPanel mailbox (SMTP, port 465, SSL), saves a copy in the mailbox's Sent
// folder (IMAP, port 993), and sends phone push notifications.
//
// Secrets (Supabase → Edge Functions → Secrets), never in the app or the repo:
//   SMTP_HOST, SMTP_USER, SMTP_PASSWORD, SMTP_FROM_NAME   (required)
//   SMTP_PORT (default 465), IMAP_HOST (default SMTP_HOST), SMTP_SAVE_SENT ("false" to skip the Sent copy)
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY                    (phone push)
//   APP_URL (default https://order.minimills.net)
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
//
// Actions (POST JSON { action, … }):
//   dispatch    – send everything due (called every minute by the database scheduler with
//                 the x-dispatch-key header, or by an admin from Admin → Email)
//   status      – which settings are filled in; { check: true } also tests the mailbox login
//   test        – send a test email ({ to })                                  (admin.email)
//   resend      – send an email from the log again ({ id })                   (admin.email_log)
//   push_key    – the public key phones need to subscribe                     (anyone signed in)
//   test_push   – send a test push to my own devices                          (settings.push)
//   certificate_preview – who a signed commissioning certificate or service report goes to, and the email
//                 ({ certificate_id })                                     (service.certificate.email)
//   certificate_send    – email it with the PDF made by the app attached
//                 ({ certificate_id, to, cc, bcc, subject, pdf_base64, file_name }) (service.certificate.email)
//   freight_quote_send – email a freight quote request to a shipping agent
//                 ({ order_id, agent_id, agent_name, to, cc, bcc, subject, body })  (freight.quote)
//   reminder_send – a reminder to a customer about an order (payment due, overdue, ship date, custom)
//                 ({ order_id, payment_id, template, to, cc, bcc, subject, body })  (reminders.send)
//   tracking_send – the customer's order tracking code and link (plain email, kept on the order)
//                 ({ order_id, to, cc, bcc, subject, body })                (order.tracking.email)
//   welcome_send  – the welcome email for a person on the users list ({ email, subject, body })  (admin.users)
//   ce_preview  – suggested recipients, subject and message for CE / EU declarations of conformity
//                 ({ declaration_ids })                                    (ce.email)
//   ce_send     – email them with the PDFs made by the app attached
//                 ({ declaration_ids, to, cc, bcc, subject, message, combined,
//                    attachments: [{ file_name, pdf_base64 }] })            (ce.email)
//   sender_info – which address the caller's emails go out from (shown in every email preview)
//
// Attach Files (0075): every email a person sends (certificate_send, ce_send,
// freight_quote_send, reminder_send, contact_email_send, tracking_send,
// welcome_send) may carry extra_files: [{ name, content_type, base64 }] –
// files from the computer or already in the app (the app reads those with
// the person's own permission). Their total is limited by Admin → File
// Storage (email_attach_mb, 15 MB by default); the names go in the email log.
//   mailbox_test – send a test email through the caller's own mailbox (Settings → Email) (settings.mailbox)
//   signature_test – a sample email to the caller's own address, exactly as customers see it
//                 (normal email + the caller's signature)               (settings.email_signature)
//
// Two looks (0064): emails to people OUTSIDE the company (certificates, service
// reports, CE declarations, freight quotes, reminders, contact emails) look
// like a normal email from Gmail or Outlook: the message, then the sender's
// signature (email_signature_for: own signature or a template from Admin →
// Email Signatures), no letterhead, boxes or buttons (externalEmail()). The
// branded layout (layout()) is only for system emails to staff
// (notifications, digests, daily summaries, welcome emails, Admin tests).
// Emails to outside people go out only from an address on the allowed domains
// (Admin → Email → Sending Addresses, email_sending_check); others are refused.
//
// Who an email comes from: emails a person sends (reminders, certificates,
// service reports, CE declarations, freight quotes, welcome emails) go out
// from that person's own mailbox when they connected one in Settings → Email
// (password in Supabase Vault, read with mailbox_for_sending; copy saved in
// their own Sent folder). Otherwise they go from the office mailbox with the
// person's name as the sender name and Reply-To = their email. Automatic
// notifications and digests always come from the office mailbox.
//
// Channels: CHANNEL_SENDERS below has one sender per channel ("email", "push").
// A later SMS channel = a row in notification_channels + one more sender here.
//
// "Verify JWT" must be OFF for this function: the scheduler has no login, so
// the function checks every caller itself (dispatch key or the person's login).
import { createClient } from 'npm:@supabase/supabase-js@2'
import nodemailer from 'npm:nodemailer@6.9.16'
import MailComposer from 'npm:nodemailer@6.9.16/lib/mail-composer/index.js'
import { ImapFlow } from 'npm:imapflow@1.0.171'
import webpush from 'npm:web-push@3.6.7'
import sanitizeHtml from 'npm:sanitize-html@2.13.1'

type Json = Record<string, unknown>
// deno-lint-ignore no-explicit-any
type Any = any
type Env = (key: string) => string | undefined
export type Mail = { from: string; replyTo?: string; to: string; cc?: string; bcc?: string; subject: string; html: string; text: string; attachments?: Json[] }
/** A person's own sending mailbox (Settings → Email). Without one, the office mailbox (secrets) is used. */
export type Account = {
  host: string; port: number; secure: boolean; user: string; pass: string; envelopeFrom: string
  saveSent: boolean; imapHost: string; imapPort: number
}
/** Who an email comes from (see senderFor). */
export type Sender = {
  email: string | null; via: 'own' | 'office'; name: string; address: string; from: string; replyTo?: string; account?: Account; savesSent?: boolean
  /** May this person send emails to people outside the company (address on an allowed domain)? */
  allowed: boolean; blockReason?: string
}
/** The sender's email signature (rich text, optional logo as a data URL). */
export type Signature = {
  html?: string | null
  logo?: string | null
  logo_position?: 'above' | 'below'
  logo_height?: number
  source?: string
  template_name?: string | null
  /** The sender's round profile photo (small JPEG data URL, migration 0068). */
  photo?: string | null
  /** The sender's placeholder values (first_name, last_name, full_name, job_title, department, email, work_phone, mobile, company_name …). */
  profile?: Record<string, string> | null
}
export type Deps = {
  env: Env
  makeClient: (url: string, key: string, options?: Json) => Any
  /** Sends the message (through `account`, else the office mailbox); returns the raw message (for the Sent copy). */
  sendMail: (mail: Mail, account?: Account) => Promise<{ raw: Uint8Array | string }>
  /** Saves the raw message in that mailbox's Sent folder. */
  saveSent: (raw: Uint8Array | string, account?: Account) => Promise<void>
  /** Checks the mailbox login. */
  verifyMail: (account?: Account) => Promise<void>
  /** Sends one push message; throws { statusCode } on failure. */
  sendPush: (sub: { endpoint: string; p256dh: string; auth: string }, payload: string) => Promise<void>
  now?: () => Date
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-dispatch-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const reply = (status: number, body: Json) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const MAX_ATTEMPTS = 5
const LOGO_CID = 'logo@order-tracker'
/**
 * The version of this function. The app expects the same number
 * (SEND_EMAIL_VERSION in src/lib/sender.ts; checked by npm test): when the
 * function in Supabase is older than the app, the app says so instead of
 * sending emails without signatures (the cause of the December 2026 "no signature" bug).
 */
export const SEND_EMAIL_VERSION = '2026-12-10'
/** The most files one email may carry from Attach Files. */
export const MAX_EXTRA_FILES = 20
/** Kinds of email a person sends: these carry the files from Attach Files. */
export const PERSON_EMAIL_KINDS = new Set(['certificate', 'ce_declaration', 'freight_quote', 'reminder', 'contact', 'tracking', 'welcome'])

/**
 * The files a person attached (Attach Files, 0075), checked: at most
 * MAX_EXTRA_FILES, real base64, total at most `maxBytes`. Returns nodemailer
 * attachments and their names, or a message in plain words.
 */
export function readExtraFiles(raw: unknown, maxBytes: number): { list: Json[]; names: string[]; bytes: number; error?: string } {
  const items = Array.isArray(raw) ? raw : []
  if (!items.length) return { list: [], names: [], bytes: 0 }
  if (items.length > MAX_EXTRA_FILES) return { list: [], names: [], bytes: 0, error: `Attach at most ${MAX_EXTRA_FILES} files to one email.` }
  const list: Json[] = []
  const names: string[] = []
  let bytes = 0
  for (const it of items as Json[]) {
    const b64 = String(it?.base64 ?? '').replace(/\s+/g, '')
    if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return { list: [], names: [], bytes: 0, error: 'An attached file could not be read. Remove it and attach it again.' }
    const size = Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0)
    bytes += size
    const name = String(it?.name ?? 'file').replace(/[\\/:*?"<>|\r\n]+/g, '-').trim().slice(0, 150) || 'file'
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(String(it?.content_type ?? '')) ? String(it.content_type) : 'application/octet-stream'
    list.push({ filename: name, content: b64, encoding: 'base64', contentType: type })
    names.push(name)
  }
  if (bytes > maxBytes) {
    const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`
    return { list: [], names: [], bytes, error: `The attachments are ${mb(bytes)}; one email may carry at most ${mb(maxBytes)}. Remove some files, or send them in a second email.` }
  }
  return { list, names, bytes }
}
const SIGNATURE_LOGO_CID = 'signature-logo@order-tracker'
const PROFILE_PHOTO_CID = 'profile-photo@order-tracker'
/** Where {profile_photo} was in a signature or message (0068); becomes the sender's round photo. */
export const PHOTO_TOKEN = '[[profile_photo]]'
/** Placeholders about the person sending, filled when the email is sent (0068). */
export const PERSON_KEYS = ['first_name', 'last_name', 'full_name', 'job_title', 'department', 'email', 'work_phone', 'mobile', 'company_name']

// ---------------------------------------------------------------------------
// The email layout: letterhead, heading, the updates, a button, footer.
// ---------------------------------------------------------------------------
type Company = { name?: string; address?: string; phone?: string; email?: string; website?: string; logo?: string; office_email?: string }
type Note = { id: string; kind: string; title: string; body: string | null; link: string | null; created_at: string }

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const halifax = (iso: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Halifax', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))

/**
 * A message typed in the app's editor (HTML: formatting, lists, links) or an
 * older plain-text one, as safe email HTML plus the plain-text part.
 */
const MESSAGE_TAGS = ['h2', 'h3', 'p', 'br', 'strong', 'em', 'b', 'i', 'u', 's', 'a', 'ul', 'ol', 'li', 'label', 'input', 'div', 'span']
const MESSAGE_COLOUR = [/^#[0-9a-f]{3,8}$/i, /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+)\s*)?\)$/i]
const MESSAGE_STYLES = {
  color: MESSAGE_COLOUR,
  'background-color': MESSAGE_COLOUR,
  'font-family': [/^[a-z0-9 ,"'-]{1,80}$/i],
  'font-size': [/^(12|18|24|32)px$/],
}
export function isHtmlMessage(text: string) {
  return /^\s*<(p|ul|ol|div|h2|h3)[\s>]/i.test(text)
}
export function messageParts(message: string): { html: string; text: string } {
  const body = String(message ?? '').trimEnd()
  if (!isHtmlMessage(body)) return { html: esc(body).replace(/\n/g, '<br>'), text: body }
  const clean = sanitizeHtml(body, {
    allowedTags: MESSAGE_TAGS,
    allowedAttributes: { a: ['href'], input: ['type', 'checked'], li: ['data-type', 'data-checked'], ul: ['data-type'], span: ['style'] },
    // Font, size, text colour and highlight from the editor (migration 0067); nothing else.
    allowedStyles: { span: MESSAGE_STYLES },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    allowedSchemesAppliedToAttributes: ['href'],
    transformTags: { a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer' }), mark: 'span' },
    exclusiveFilter: (frame: Any) => frame.tag === 'input' && frame.attribs?.type !== 'checkbox',
  })
  // Email programs: checkbox lists as [x] / [ ], paragraphs with small gaps, link colour.
  const html = clean
    .replace(/<li data-type="taskItem" data-checked="true">/g, '<li style="list-style:none">&#9745; ')
    .replace(/<li data-type="taskItem"( data-checked="false")?>/g, '<li style="list-style:none">&#9744; ')
    .replace(/<label>\s*<input[^>]*>\s*<span><\/span>\s*<\/label>/g, '')
    .replace(/<p>/g, '<p style="margin:0 0 8px">')
    .replace(/<h2>/g, '<h2 style="font-size:16px;margin:12px 0 6px;color:#0f172a">')
    .replace(/<h3>/g, '<h3 style="font-size:14px;margin:10px 0 4px;color:#0f172a">')
    .replace(/<a /g, '<a style="color:#1d4ed8" ')
  return { html, text: htmlToText(clean) }
}
/** Plain text of an email message (lines, "- " for list items, link addresses after the text). */
export function htmlToText(html: string) {
  return html
    .replace(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, (_m, href: string, label: string) => {
      const t = label.replace(/<[^>]+>/g, '')
      const h = href.replace(/^mailto:/, '')
      return h && h !== t ? `${t} (${h})` : t
    })
    .replace(/<\/p>\s*<\/li>/gi, '</li>')
    .replace(/<li[^>]*data-checked="true"[^>]*>/gi, '[x] ')
    .replace(/<li[^>]*data-type="taskItem"[^>]*>/gi, '[ ] ')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<(br|\/p|\/li|\/h[1-6]|\/div)[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function buttonLabel(link: string | null) {
  if (!link) return 'Open the Order Tracker'
  if (link.includes('card=')) return 'Open the Card'
  if (link.startsWith('/boards/')) return 'Open the Board'
  if (link.startsWith('/orders/')) return 'Open the Order'
  if (link.startsWith('/chat/')) return 'Open the Conversation'
  return 'Open the Order Tracker'
}

export function layout(o: { company: Company; appUrl: string; heading: string; intro?: string; message?: string; notes: Note[]; link: string | null; footerNote: string; button?: boolean; signature?: Signature | null }) {
  // `message` = a letter typed in the app (formatted or plain); `intro` = one plain sentence.
  // A letter from a person (the welcome email): their placeholders are filled; {email} there is the new person's.
  const msg = o.message != null ? messageParts(o.signature ? personalize(o.message, o.signature, ['email']) : o.message) : null
  const button = o.button ?? true
  const c = o.company
  const name = c.name || 'Belfast Mini Mills'
  const url = o.link ? `${o.appUrl}/#${o.link}` : o.appUrl
  const logo = c.logo?.startsWith('data:image/') ? `<img src="cid:${LOGO_CID}" alt="${esc(name)}" style="max-height:56px;display:block;margin-bottom:8px" />` : ''
  const contact = [c.address, c.phone, c.email, c.website].filter(Boolean).map(esc).join(' · ')
  const items = o.notes
    .map(
      (n) => `<tr><td style="padding:10px 0;border-top:1px solid #e2e8f0">
        <div style="font-weight:600;color:#0f172a">${esc(n.title)}</div>
        ${n.body ? `<div style="color:#334155;margin-top:2px;white-space:pre-line">${esc(n.body)}</div>` : ''}
        <div style="color:#64748b;font-size:12px;margin-top:2px">${esc(halifax(n.created_at))}</div>
      </td></tr>`,
    )
    .join('')
  const html = `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.45">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 12px"><tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px">
    <tr><td style="padding:20px 24px;border-bottom:4px solid #0f172a">${logo}<div style="font-size:18px;font-weight:700;color:#0f172a">${esc(name)}</div>
      ${contact ? `<div style="color:#64748b;font-size:12px;margin-top:2px">${contact}</div>` : ''}</td></tr>
    <tr><td style="padding:20px 24px">
      <h1 style="font-size:18px;margin:0 0 8px;color:#0f172a">${esc(o.heading)}</h1>
      ${o.intro ? `<p style="margin:0 0 8px;color:#334155">${esc(o.intro).replace(/\n/g, '<br>')}</p>` : ''}
      ${msg ? `<div style="color:#334155">${msg.html}</div>` : ''}
      ${o.signature ? signatureBlock(o.signature).html : ''}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${items}</table>
      ${button ? '' : '<!--'}<p style="margin:20px 0 4px"><a href="${esc(url)}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600">${esc(buttonLabel(o.link))}</a></p>${button ? '' : '-->'}
    </td></tr>
    <tr><td style="padding:14px 24px;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px">${esc(o.footerNote)}</td></tr>
  </table></td></tr></table></body></html>`
  const text = [
    name,
    contact.replace(/&amp;/g, '&'),
    '',
    o.heading,
    o.intro ?? '',
    msg?.text ?? '',
    o.signature && signatureBlock(o.signature).text ? `\n-- \n${signatureBlock(o.signature).text}` : '',
    '',
    ...o.notes.flatMap((n) => [`- ${n.title}${n.body ? `: ${n.body}` : ''} (${halifax(n.created_at)})`]),
    '',
    button ? `${buttonLabel(o.link)}: ${url}` : '',
    '',
    o.footerNote,
  ].join('\n')
  return placePhoto(html, text, o.signature)
}

const FOOTER = 'You receive this email because of your notification settings in the Order Tracker (Settings → Notifications).'

/**
 * Fills the person placeholders still in a message with the sender's values
 * (0068): {first_name} {last_name} {full_name} {job_title} {department}
 * {email} {work_phone} {mobile} {company_name}, and {profile_photo} with the
 * photo marker. Values are escaped in formatted messages. Keys in `skip` stay
 * as written (the welcome email's {email} is the new person's).
 */
export function personalize(message: string, sig?: Signature | null, skip: string[] = []): string {
  const profile = sig?.profile
  if (!profile) return message
  const html = isHtmlMessage(message)
  return String(message ?? '').replace(/\{(\w+)\}/g, (m, k: string) => {
    if (skip.includes(k)) return m
    if (k === 'profile_photo') return sig?.photo ? PHOTO_TOKEN : ''
    if (!PERSON_KEYS.includes(k) || !(k in profile)) return m
    return html ? esc(profile[k]) : String(profile[k] ?? '')
  })
}

/** The round photo where the marker is (HTML), or nothing when there is no photo; the text part loses the marker. */
export function placePhoto(html: string, text: string, sig?: Signature | null): { html: string; text: string; used: boolean } {
  const has = !!photoAttachment(sig).length
  const img = has
    ? `<img src="cid:${PROFILE_PHOTO_CID}" alt="" width="64" height="64" style="width:64px;height:64px;border-radius:50%;border:0;display:inline-block;margin:4px 0">`
    : ''
  const used = has && html.includes(PHOTO_TOKEN)
  return { html: html.split(PHOTO_TOKEN).join(img), text: text.split(PHOTO_TOKEN).join('').replace(/\n{3,}/g, '\n\n'), used }
}

/** The sender's profile photo as an inline attachment. */
export function photoAttachment(sig?: Signature | null): Json[] {
  const m = sig?.photo?.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/)
  if (!m) return []
  return [{ filename: `photo.${m[1] === 'image/jpeg' ? 'jpg' : m[1].slice(6)}`, content: m[2], encoding: 'base64', contentType: m[1], cid: PROFILE_PHOTO_CID }]
}

/** Every inline picture an email with this signature needs (logo, and the photo when the HTML shows it). */
export function signatureAttachments(sig: Signature | null | undefined, html: string): Json[] {
  return [...signatureLogoAttachment(sig), ...(html.includes(`cid:${PROFILE_PHOTO_CID}`) ? photoAttachment(sig) : [])]
}

/** The signature's logo as an inline attachment (data URL → cid:). */
export function signatureLogoAttachment(sig?: Signature | null): Json[] {
  const m = sig?.logo?.match(/^data:(image\/(?:png|jpeg|gif));base64,([A-Za-z0-9+/=]+)$/)
  if (!m) return []
  const ext = m[1] === 'image/jpeg' ? 'jpg' : m[1].slice(6)
  return [{ filename: `logo.${ext}`, content: m[2], encoding: 'base64', contentType: m[1], cid: SIGNATURE_LOGO_CID }]
}

/**
 * An email to someone outside the company, like one written in Gmail or
 * Outlook: the message in a plain font, a blank line, then the sender's
 * signature (text and logo). No letterhead, coloured boxes or buttons.
 * Returns the HTML, the plain-text part and the logo attachment.
 */
export function signatureBlock(sig?: Signature | null): { html: string; text: string } {
  const sigParts = sig?.html && sig.html.replace(/<[^>]*>/g, '').trim() ? messageParts(sig.html) : null
  const hasLogo = signatureLogoAttachment(sig).length > 0
  const height = Math.min(160, Math.max(16, Number(sig?.logo_height) || 48))
  const logo = hasLogo ? `<div><img src="cid:${SIGNATURE_LOGO_CID}" alt="" height="${height}" style="height:${height}px;width:auto;border:0;display:block;margin:4px 0"></div>` : ''
  if (!sigParts && !logo) return { html: '', text: '' }
  const inner = (sigParts?.html ?? '').replace(/margin:0 0 8px/g, 'margin:0')
  return {
    html: `<br><div class="signature" style="color:#222222">${sig?.logo_position === 'above' ? logo : ''}${inner}${sig?.logo_position === 'above' ? '' : logo}</div>`,
    text: sigParts?.text ?? '',
  }
}

export function externalEmail(o: { message: string; signature?: Signature | null }) {
  const message = personalize(o.message, o.signature)
  const msg = messageParts(message)
  const sig = signatureBlock(o.signature)
  // Plain messages keep their line breaks and spacing (for example a freight quote's cargo lines).
  const body = isHtmlMessage(message) ? msg.html : `<div style="white-space:pre-wrap">${esc(String(message ?? '').trimEnd())}</div>`
  const placed = placePhoto(
    `<!doctype html><html><body><div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.45;color:#222222">${body}${sig.html}</div></body></html>`,
    [msg.text, sig.text ? `\n-- \n${sig.text}` : ''].join('\n').trim(),
    o.signature,
  )
  return { html: placed.html, text: placed.text.trim(), attachments: signatureAttachments(o.signature, placed.html) }
}

function logoAttachment(company: Company) {
  const m = company.logo?.match(/^data:(image\/[a-z+]+);base64,(.+)$/)
  return m ? [{ filename: 'logo.png', content: m[2], encoding: 'base64', contentType: m[1], cid: LOGO_CID }] : []
}

// ---------------------------------------------------------------------------
// The handler
// ---------------------------------------------------------------------------
export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return reply(405, { error: 'Use POST.' })
  const { env, makeClient } = deps
  const now = deps.now ?? (() => new Date())
  const url = env('SUPABASE_URL')
  const anonKey = env('SUPABASE_ANON_KEY')
  const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !anonKey || !serviceKey) return reply(500, { error: 'The function is missing its Supabase settings.' })
  const noSession = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }
  const db = makeClient(url, serviceKey, noSession)
  const appUrl = (env('APP_URL') || 'https://order.minimills.net').replace(/\/+$/, '')

  let body: Json = {}
  try {
    body = await req.json()
  } catch {
    return reply(400, { error: 'Bad request.' })
  }
  const action = String(body.action ?? '')

  // Who is calling: the database scheduler (dispatch key) or a signed-in person.
  const dispatchKey = req.headers.get('x-dispatch-key')
  let scheduler = false
  if (dispatchKey) {
    const { data } = await db.rpc('check_dispatch_key', { p_key: dispatchKey })
    scheduler = data === true
    if (!scheduler) return reply(401, { error: 'Unknown dispatch key.' })
  }
  const authHeader = req.headers.get('Authorization') ?? ''
  let caller: Any = null
  let callerEmail: string | null = null
  if (!scheduler) {
    if (!authHeader.startsWith('Bearer ')) return reply(401, { error: 'Please sign in again.' })
    caller = makeClient(url, anonKey, { ...noSession, global: { headers: { Authorization: authHeader } } })
    const { data: who, error } = await caller.auth.getUser(authHeader.slice(7))
    if (error || !who?.user?.email) return reply(401, { error: 'Please sign in again.' })
    callerEmail = String(who.user.email).toLowerCase()
  }

  const callerCan = async (fn: string, args: Json) => {
    if (!caller) return false
    const { data } = await caller.rpc(fn, args)
    return data === true
  }

  // Files the person attached with Attach Files (only emails a person sends carry them).
  let extra: { list: Json[]; names: string[] } = { list: [], names: [] }
  if (Array.isArray(body.extra_files) && body.extra_files.length) {
    if (!(await callerCan('has_perm', { p_key: 'email.attachments', p_level: 'edit' }))) {
      return reply(403, { error: 'You do not have permission to attach files to emails.' })
    }
    const { data: fileSettings } = await db.rpc('file_settings')
    const maxMb = Number((fileSettings as Json | null)?.email_attach_mb) || 15
    const r = readExtraFiles(body.extra_files, maxMb * 1024 * 1024)
    if (r.error) return reply(400, { error: r.error })
    extra = r
  }

  // Mail settings (secrets)
  const smtpUser = env('SMTP_USER') ?? ''
  const fromName = env('SMTP_FROM_NAME') || 'Belfast Mini Mills'
  const from = `"${fromName.replace(/"/g, '')}" <${smtpUser}>`
  const mailReady = Boolean(env('SMTP_HOST') && smtpUser && env('SMTP_PASSWORD'))
  const pushReady = Boolean(env('VAPID_PUBLIC_KEY') && env('VAPID_PRIVATE_KEY'))
  const saveCopy = (env('SMTP_SAVE_SENT') ?? 'true').toLowerCase() !== 'false'

  const loadCompany = async (): Promise<Company> => {
    const { data } = await db.from('app_settings').select('value').eq('key', 'company').maybeSingle()
    return (data?.value as Company) ?? {}
  }
  const loadEmailSettings = async () => {
    const { data } = await db.from('app_settings').select('value').eq('key', 'email').maybeSingle()
    return { digest_hour: 7, ...((data?.value as Json) ?? {}) } as { digest_hour: number }
  }

  /**
   * Who an email sent by `email` comes from: their own mailbox (Settings →
   * Email), else the office mailbox with their name and Reply-To = their email.
   */
  const senderFor = async (email: string | null): Promise<Sender> => {
    const { data: tplRow } = await db.from('app_settings').select('value').eq('key', 'email_templates').maybeSingle()
    const tpl = (tplRow?.value as Json) ?? {}
    const officeAddress = EMAIL.test(String(tpl.from_address ?? '').trim()) ? String(tpl.from_address).trim() : smtpUser
    const clean = (n: string) => n.replace(/["<>\r\n]/g, '').trim()
    if (!email) return { email: null, via: 'office', name: fromName, address: officeAddress, from: `"${clean(fromName)}" <${officeAddress}>`, allowed: false, blockReason: 'No sender.' }
    // Emails to people outside the company: only from an address on the allowed domains.
    const { data: check } = await db.rpc('email_sending_check', { p_email: email })
    const allowed = check?.allowed === true
    const blockReason = allowed ? undefined : String(check?.reason || 'Emails to customers can only be sent from a company email address.')
    const { data: own } = await db.rpc('mailbox_for_sending', { p_email: email })
    if (own && own.password) {
      const address = String(own.from_address)
      const name = clean(String(own.from_name || address))
      return {
        email, via: 'own', name, address, from: `"${name}" <${address}>`, savesSent: own.save_sent !== false, allowed, blockReason,
        account: {
          host: String(own.smtp_host), port: Number(own.smtp_port || 465), secure: own.smtp_security !== 'starttls',
          user: String(own.smtp_username), pass: String(own.password), envelopeFrom: address,
          saveSent: own.save_sent !== false, imapHost: String(own.imap_host || own.smtp_host), imapPort: Number(own.imap_port || 993),
        },
      }
    }
    const { data: person } = await db.from('allowed_users').select('name').eq('email', email).maybeSingle()
    const name = clean(String(person?.name || '').trim() || email)
    return { email, via: 'office', name, address: officeAddress, from: `"${name}" <${officeAddress}>`, replyTo: email, savesSent: saveCopy, allowed, blockReason }
  }

  /** The sender's signature (own, or a template from Admin → Email Signatures). */
  const signatureOf = async (email: string | null): Promise<Signature | null> => {
    if (!email) return null
    const { data } = await db.rpc('email_signature_for', { p_email: email })
    return (data as Signature | null) ?? null
  }
  /** A normal-looking email from this sender to someone outside the company. */
  const externalFrom = async (sender: Sender, message: string) => externalEmail({ message, signature: await signatureOf(sender.email) })
  const refused = (sender: Sender) => reply(403, { error: sender.blockReason ?? 'You cannot send emails to customers from the app.', code: 'sender_not_allowed' })

  /** Sends one email, saves the Sent copy, writes the email log. */
  const deliver = async (o: { from?: string; replyTo?: string; to: string; cc?: string; bcc?: string; subject: string; html: string; text: string; kind: string; notificationIds?: string[]; resendOf?: string; company: Company; attachments?: Json[]; sender?: Sender; brand?: boolean }) => {
    let status: 'sent' | 'failed' = 'sent'
    let error: string | null = null
    let saved: boolean | null = null
    const account = o.sender?.account
    try {
      if (!account && !mailReady) throw new Error('The mailbox settings (SMTP_HOST, SMTP_USER, SMTP_PASSWORD) are not set in Supabase.')
      const { raw } = await deps.sendMail(
        { from: o.sender?.from || o.from || from, replyTo: o.sender?.replyTo || o.replyTo || undefined, to: o.to, cc: o.cc || undefined, bcc: o.bcc || undefined, subject: o.subject, html: o.html, text: o.text, attachments: [...(o.brand === false ? [] : logoAttachment(o.company)), ...(o.attachments ?? []), ...(PERSON_EMAIL_KINDS.has(o.kind) ? extra.list : [])] },
        account,
      )
      if (account ? account.saveSent : saveCopy) {
        try {
          await deps.saveSent(raw, account)
          saved = true
        } catch {
          saved = false // the email went out; only the Sent copy failed
        }
      }
      if (account) await db.rpc('set_mailbox_status', { p_email: o.sender!.email, p_ok: true, p_error: null })
    } catch (e) {
      status = 'failed'
      error = (e as Error).message ?? String(e)
      if (account) {
        await db.rpc('set_mailbox_status', { p_email: o.sender!.email, p_ok: false, p_error: error })
        error = `Your own mailbox (${account.envelopeFrom}) could not send it: ${error}. Check Settings → Email, or disconnect your mailbox to send from the office address.`
      }
    }
    const { data: log } = await db
      .from('email_log')
      .insert({
        to_email: o.to, from_email: o.sender?.address ?? (smtpUser || null), subject: o.subject, html: o.html, body_text: o.text, kind: o.kind, status, error,
        saved_to_sent: saved, notification_ids: o.notificationIds ?? [], resend_of: o.resendOf ?? null,
        ...(PERSON_EMAIL_KINDS.has(o.kind) && extra.names.length ? { attachment_names: extra.names } : {}),
        created_by: callerEmail ?? 'automatic',
      })
      .select('id')
      .single()
    return { status, error, saved, logId: (log?.id as string) ?? null }
  }

  const markDeliveries = async (ids: string[], ok: boolean, error: string | null, logId: string | null, attempts: number) => {
    if (!ids.length) return
    if (ok) {
      await db.from('notification_deliveries').update({ status: 'sent', sent_at: now().toISOString(), email_log_id: logId, last_error: null }).in('id', ids)
    } else {
      const giveUp = attempts + 1 >= MAX_ATTEMPTS
      await db
        .from('notification_deliveries')
        .update({
          status: giveUp ? 'failed' : 'pending',
          attempts: attempts + 1,
          last_error: error,
          not_before: new Date(now().getTime() + (attempts + 1) * 5 * 60_000).toISOString(),
        })
        .in('id', ids)
    }
  }

  type Row = { id: string; user_email: string; group_key: string; attempts: number; notifications: Note | null }
  const pending = async (channel: string, mode: string, filters: (q: Any) => Any, limit = 500): Promise<Row[]> => {
    const q = db
      .from('notification_deliveries')
      .select('id, user_email, group_key, attempts, notifications(id, kind, title, body, link, created_at)')
      .eq('channel', channel)
      .eq('mode', mode)
      .eq('status', 'pending')
    const { data } = await filters(q).order('created_at').limit(limit)
    return ((data ?? []) as Row[]).filter((r) => r.notifications)
  }

  // ---------- Channel senders ----------
  const CHANNEL_SENDERS: Record<string, () => Promise<Json>> = {
    /** Instant emails, grouped per person + card; daily digests at the set hour. */
    email: async () => {
      const company = await loadCompany()
      let sent = 0
      let failed = 0
      // Groups with something due now; each group's other waiting updates go in the same email.
      const due = await pending('email', 'instant', (q) => q.lte('not_before', now().toISOString()), 200)
      const groups = [...new Set(due.map((d) => d.group_key))].slice(0, 50)
      for (const g of groups) {
        const rows = await pending('email', 'instant', (q) => q.eq('group_key', g), 50)
        if (!rows.length) continue
        const notes = rows.map((r) => r.notifications!) as Note[]
        const latest = notes[notes.length - 1]
        const subject = notes.length === 1 ? latest.title : `${notes.length} updates: ${latest.body ?? latest.title}`
        const { html, text } = layout({
          company, appUrl, heading: notes.length === 1 ? latest.title : `${notes.length} updates`,
          intro: notes.length > 1 ? 'Here is everything that changed in the last few minutes.' : undefined,
          notes, link: latest.link, footerNote: FOOTER,
        })
        const r = await deliver({ to: rows[0].user_email, subject, html, text, kind: 'notification', notificationIds: notes.map((n) => n.id), company })
        await markDeliveries(rows.map((x) => x.id), r.status === 'sent', r.error, r.logId, Math.max(...rows.map((x) => x.attempts)))
        if (r.status === 'sent') sent++
        else failed++
      }
      // Daily digest
      const settings = await loadEmailSettings()
      const hour = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Halifax', hour: 'numeric', hourCycle: 'h23' }).format(now()))
      let digests = 0
      if (hour >= Number(settings.digest_hour ?? 7)) {
        // Midnight today in Halifax (follows daylight saving time).
        const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Halifax', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now())
        const offset = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Halifax', timeZoneName: 'longOffset' })
          .formatToParts(now())
          .find((p) => p.type === 'timeZoneName')!
          .value.replace('GMT', '') || '+00:00'
        const todayStart = new Date(`${day}T00:00:00${offset}`)
        const rows = await pending('email', 'digest', (q) => q, 2000)
        const people = [...new Set(rows.map((r) => r.user_email))]
        for (const person of people) {
          const { count } = await db
            .from('email_log')
            .select('id', { count: 'exact', head: true })
            .eq('to_email', person)
            .eq('kind', 'digest')
            .eq('status', 'sent')
            .gte('created_at', todayStart.toISOString())
          if ((count ?? 0) > 0) continue
          const mine = rows.filter((r) => r.user_email === person)
          const notes = mine.map((r) => r.notifications!) as Note[]
          const { html, text } = layout({
            company, appUrl, heading: 'Your daily summary', intro: `${notes.length} update${notes.length === 1 ? '' : 's'} since your last summary.`,
            notes, link: '/boards', footerNote: FOOTER,
          })
          const r = await deliver({ to: person, subject: `Daily summary: ${notes.length} update${notes.length === 1 ? '' : 's'}`, html, text, kind: 'digest', notificationIds: notes.map((n) => n.id), company })
          await markDeliveries(mine.map((x) => x.id), r.status === 'sent', r.error, r.logId, Math.max(...mine.map((x) => x.attempts)))
          if (r.status === 'sent') digests++
          else failed++
        }
      }
      return { sent, digests, failed }
    },

    /** Phone push: every device of the person; devices that are gone are removed. */
    push: async () => {
      if (!pushReady) return { skipped: 'push keys not set' }
      const rows = await pending('push', 'instant', (q) => q.lte('not_before', now().toISOString()), 200)
      let sent = 0
      for (const r of rows) {
        const { data: subs } = await db.from('push_subscriptions').select('id, endpoint, p256dh, auth').eq('user_email', r.user_email)
        if (!subs?.length) {
          await db.from('notification_deliveries').update({ status: 'skipped', last_error: 'No phone or browser has push turned on.' }).eq('id', r.id)
          continue
        }
        const n = r.notifications!
        const payload = JSON.stringify({ title: n.title, body: n.body ?? '', url: n.link ? `/#${n.link}` : '/', tag: r.group_key })
        let ok = 0
        let lastError: string | null = null
        for (const s of subs) {
          try {
            await deps.sendPush(s, payload)
            ok++
            await db.from('push_subscriptions').update({ last_used_at: now().toISOString(), failed_count: 0 }).eq('id', s.id)
          } catch (e) {
            const code = (e as { statusCode?: number }).statusCode
            lastError = (e as Error).message ?? String(e)
            if (code === 404 || code === 410) await db.from('push_subscriptions').delete().eq('id', s.id)
          }
        }
        await markDeliveries([r.id], ok > 0, lastError, null, r.attempts)
        if (ok) sent++
      }
      return { sent }
    },
  }

  // ---------- Actions ----------
  switch (action) {
    case 'dispatch': {
      if (!scheduler && !(await callerCan('can_admin', { p_area: 'email' }))) return reply(403, { error: 'Only admins can do this.' })
      const out: Json = {}
      const { data: channels } = await db.from('notification_channels').select('channel').eq('enabled', true)
      for (const { channel } of (channels ?? []) as { channel: string }[]) {
        if (channel === 'app') continue
        const sender = CHANNEL_SENDERS[channel]
        out[channel] = sender ? await sender() : { skipped: 'no sender for this channel yet' }
      }
      return reply(200, { ok: true, ...out })
    }
    case 'status': {
      if (!(await callerCan('can_admin', { p_area: 'email' }))) return reply(403, { error: 'Only admins can do this.' })
      let mailbox: string | null = null
      if (body.check && mailReady) {
        try {
          await deps.verifyMail()
          mailbox = 'ok'
        } catch (e) {
          mailbox = (e as Error).message ?? String(e)
        }
      }
      return reply(200, {
        ok: true,
        smtp_host: Boolean(env('SMTP_HOST')), smtp_user: Boolean(smtpUser), smtp_password: Boolean(env('SMTP_PASSWORD')),
        from_name: Boolean(env('SMTP_FROM_NAME')), save_sent: saveCopy, push: pushReady, app_url: appUrl, mailbox, version: SEND_EMAIL_VERSION,
      })
    }
    case 'test': {
      if (!(await callerCan('can_admin', { p_area: 'email' }))) return reply(403, { error: 'Only admins can send test emails.' })
      const to = String(body.to ?? callerEmail ?? '').trim().toLowerCase()
      if (!EMAIL.test(to)) return reply(400, { error: 'Enter a full email address.' })
      const company = await loadCompany()
      const { html, text } = layout({
        company, appUrl, heading: 'Test email', intro: 'This is a test email from the Order Tracker. Email sending is set up correctly.',
        notes: [{ id: 'test', kind: 'test', title: 'Everything is working', body: `Sent through ${env('SMTP_HOST') ?? 'the mailbox'} as ${smtpUser}.`, link: null, created_at: now().toISOString() }],
        link: '/dashboard', footerNote: 'Sent from Admin → Email in the Order Tracker.',
      })
      const r = await deliver({ to, subject: 'Test email from the Order Tracker', html, text, kind: 'test', company })
      return r.status === 'sent'
        ? reply(200, { ok: true, message: `Test email sent to ${to}.${r.saved === false ? ' The copy could not be saved in the Sent folder.' : r.saved ? ' A copy was saved in the Sent folder.' : ''}` })
        : reply(502, { error: `The test email could not be sent: ${r.error}` })
    }
    case 'resend': {
      if (!(await callerCan('can_admin', { p_area: 'email_log' }))) return reply(403, { error: 'Only admins can resend emails.' })
      const { data: old } = await db.from('email_log').select('*').eq('id', String(body.id ?? '')).maybeSingle()
      if (!old) return reply(404, { error: 'That email was not found in the log.' })
      const company = await loadCompany()
      const oldHtml = String(old.html ?? '')
      // External emails (0064) have no letterhead; their signature logo comes from the original sender.
      const extra =
        oldHtml.includes(`cid:${SIGNATURE_LOGO_CID}`) || oldHtml.includes(`cid:${PROFILE_PHOTO_CID}`)
          ? signatureAttachments(await signatureOf(old.created_by && old.created_by !== 'automatic' ? String(old.created_by) : null), oldHtml)
          : []
      const r = await deliver({ to: old.to_email, subject: old.subject, html: oldHtml, text: old.body_text ?? '', kind: 'resend', resendOf: old.id, notificationIds: old.notification_ids, company, brand: oldHtml.includes(`cid:${LOGO_CID}`), attachments: extra })
      return r.status === 'sent' ? reply(200, { ok: true, message: `Email sent again to ${old.to_email}.` }) : reply(502, { error: `The email could not be sent: ${r.error}` })
    }
    case 'certificate_preview':
    case 'certificate_send': {
      if (!(await callerCan('has_perm', { p_key: 'service.certificate.email', p_level: 'edit' }))) {
        return reply(403, { error: 'You do not have permission to email certificates.' })
      }
      const id = String(body.certificate_id ?? '')
      const { data: cert } = await db
        .from('service_certificates')
        .select('id, order_id, service_call_id, kind, version, status, title, tech_email, tech_name, customer_name, customer_title, locked_at, info')
        .eq('id', id)
        .maybeSingle()
      if (!cert) return reply(404, { error: 'That certificate was not found.' })
      const what = cert.kind === 'service_report' ? 'service report' : 'certificate'
      if (cert.status !== 'signed') return reply(409, { error: `The ${what} can be emailed once both the technician and the customer have signed.` })
      // An order (commissioning certificate) or a service call (service report): its customer gets it.
      const { data: order } = cert.order_id
        ? await db.from('orders').select('order_code, customers(name, company, emails)').eq('id', cert.order_id).maybeSingle()
        : await db.from('service_calls').select('call_number, customers(name, company, emails)').eq('card_id', cert.service_call_id).maybeSingle()
      const company = await loadCompany()
      const { data: tplRow } = await db.from('app_settings').select('value').eq('key', 'email_templates').maybeSingle()
      const tpl = (tplRow?.value as Json) ?? {}
      const report = cert.kind === 'service_report'
      const office = (company.office_email || company.email || '').trim().toLowerCase()
      const customerEmails: string[] = ((order?.customers?.emails as string[] | null) ?? []).map((e) => e.trim().toLowerCase())
      const tech = String(cert.tech_email ?? '').trim().toLowerCase()
      const code = String(order?.order_code ?? (order?.call_number ? `S-${order.call_number}` : '')) || String(cert.info?.order_number ?? '')
      const ref = cert.order_id ? `Order ${code}` : `Service call ${code}`
      const customer = String(order?.customers?.name ?? cert.info?.customer_name ?? '')
      const customerCompany = String(order?.customers?.company || customer)
      const values: Record<string, string> = {
        customer_company: customerCompany, customer_name: customer, order_number: code, title: String(cert.title ?? ''),
        company_name: String(company.name || 'Belfast Mini Mills'), office_email: office,
      }
      const fill = (t: string) => t.replace(/\{(\w+)\}/g, (m, k) => (k in values ? values[k] : m)).replace(/\s+–\s*$/, '').trim()
      const list = (v: unknown) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(/[,;\s]+/)).map((e) => String(e).trim().toLowerCase()).filter(Boolean))]
      const defaultSubject = report ? 'Service Report Belfast Mini Mills – {customer_company}' : 'Commissioning Certificate Belfast Mini Mills – {customer_company}'
      const fileName = String(body.file_name || `${cert.title} - ${ref}.pdf`).replace(/[\\/:*?"<>|]+/g, '-')
      // A normal email from the person sending it, followed by their signature.
      const sender = await senderFor(callerEmail)
      const signedBy = [cert.tech_name ? `${cert.tech_name} (technician)` : '', cert.customer_name ? `${cert.customer_name}${cert.customer_title ? `, ${cert.customer_title}` : ''}` : ''].filter(Boolean).join(' and ')
      const letter = [
        customer ? `Hello ${customer},` : 'Hello,',
        '',
        `Please find attached the signed ${String(cert.title).toLowerCase()} for ${cert.order_id ? `order ${code}` : `service call ${code}`}${signedBy ? `, signed by ${signedBy}` : ''}.`,
        '',
        'Please keep it with your machine records.',
      ].join('\n')
      const { html, text, attachments: sigAtt } = await externalFrom(sender, letter)
      if (action === 'certificate_preview') {
        // To: the customer and the technician; CC: from Admin → Email Templates (the office email by default).
        const to = [...new Set([...customerEmails, tech].filter((e) => EMAIL.test(e)))]
        const ccTemplate = String(tpl[report ? 'service_report_cc' : 'certificate_cc'] ?? '{office_email}')
        const cc = list(ccTemplate.replace(/\{office_email\}/g, office)).filter((e) => EMAIL.test(e) && !to.includes(e))
        const warnings = [
          !EMAIL.test(tech) ? `No technician email: assign a technician on the ${cert.order_id ? 'order' : 'service call'}.` : '',
          !EMAIL.test(office) ? 'No office email: add it in Admin → Company Details.' : '',
          !customerEmails.some((e) => EMAIL.test(e)) ? `The customer on this ${cert.order_id ? 'order' : 'service call'} has no email address. Add the recipients below.` : '',
        ].filter(Boolean)
        const subject = fill(String(tpl[report ? 'service_report_subject' : 'certificate_subject'] || defaultSubject))
        if (!sender.allowed) warnings.unshift(sender.blockReason!)
        return reply(200, { ok: true, to, cc, bcc: [], subject, html, text, warnings, file_name: fileName, allowed: sender.allowed })
      }
      if (!sender.allowed) return refused(sender)
      const to = list(body.to)
      const cc = list(body.cc)
      const bcc = list(body.bcc)
      const bad = [...to, ...cc, ...bcc].filter((e) => !EMAIL.test(e))
      if (bad.length) return reply(400, { error: `Check these email addresses: ${bad.join(', ')}` })
      if (!to.length) return reply(400, { error: 'Enter at least one email address in To.' })
      const subject = String(body.subject ?? '').trim().slice(0, 300) || fill(defaultSubject)
      const pdf = String(body.pdf_base64 ?? '')
      if (!pdf.startsWith('JVBER') || pdf.length > 7_000_000) return reply(400, { error: 'The PDF could not be attached. Download it to check it, then try again.' })
      const r = await deliver({
        to: to.join(', '), cc: cc.join(', '), bcc: bcc.join(', '), subject, html, text, kind: 'certificate', company, sender, brand: false,
        attachments: [...sigAtt, { filename: fileName, content: pdf, encoding: 'base64', contentType: 'application/pdf' }],
      })
      await db.from('certificate_sends').insert({
        certificate_id: cert.id, to_emails: to, cc_emails: cc, bcc_emails: bcc, subject,
        status: r.status, error: r.error, email_log_id: r.logId, sent_by: callerEmail,
      })
      return r.status === 'sent'
        ? reply(200, { ok: true, to, message: `${what === 'certificate' ? 'Certificate' : 'Service report'} sent to ${[...to, ...cc].join(', ')}${bcc.length ? ` (and ${bcc.length} in BCC)` : ''}.` })
        : reply(502, { error: `The ${what} could not be sent: ${r.error}` })
    }
    case 'ce_preview':
    case 'ce_send': {
      if (!(await callerCan('has_perm', { p_key: 'ce.email', p_level: 'edit' }))) {
        return reply(403, { error: 'You do not have permission to email declarations of conformity.' })
      }
      const ids = (Array.isArray(body.declaration_ids) ? body.declaration_ids : []).map(String).slice(0, 50)
      if (!ids.length) return reply(400, { error: 'Choose at least one declaration.' })
      const { data: decls } = await db.from('ce_declarations').select('id, order_id, number, status, data').in('id', ids)
      if (!decls?.length || decls.length !== ids.length) return reply(404, { error: 'A declaration was not found.' })
      const orderIds = [...new Set(decls.map((d: Any) => d.order_id))]
      if (orderIds.length > 1) return reply(400, { error: 'Email the declarations of one order at a time.' })
      const { data: order } = await db.from('orders').select('order_code, customers(name, company, emails)').eq('id', orderIds[0]).maybeSingle()
      const company = await loadCompany()
      const { data: setRow } = await db.from('app_settings').select('value').eq('key', 'ce').maybeSingle()
      const settings = (setRow?.value as Json) ?? {}
      const { data: me } = await db.from('allowed_users').select('name').eq('email', callerEmail).maybeSingle()
      const first = decls[0].data as Any
      const machines = decls.map((d: Any) => `${d.data.machine.model} ${d.data.machine.serial}`).join(', ')
      const machinesLong = decls.map((d: Any) => `${d.data.machine.product} ${d.data.machine.model} ${d.data.machine.serial}`).join(', ')
      const values: Record<string, string> = {
        title: String(first.title ?? 'EC Declaration of Conformity'),
        customer_company: String(order?.customers?.company || order?.customers?.name || ''),
        customer_name: String(order?.customers?.name ?? ''),
        machines, machines_long: machinesLong,
        model: String(first.machine?.model ?? ''), serial: String(first.machine?.serial ?? ''),
        order_number: String(order?.order_code ?? ''),
        sender_name: String(me?.name ?? callerEmail ?? ''),
        company_name: String(company.name || 'Belfast Mini Mills'),
      }
      // The sender's own placeholders ({first_name}, {job_title} …, 0068); the declaration's values win.
      // {profile_photo} stays as written in the preview and becomes the photo when sent.
      const mySig = await signatureOf(callerEmail)
      for (const k of PERSON_KEYS) if (!(k in values) && mySig?.profile && k in mySig.profile) values[k] = String(mySig.profile[k] ?? '')
      const fill = (t: string) => t.replace(/\{(\w+)\}/g, (m, k) => (k in values ? values[k] : m))
      const office = (company.office_email || company.email || '').trim().toLowerCase()
      const customerEmails: string[] = ((order?.customers?.emails as string[] | null) ?? []).map((e) => e.trim().toLowerCase()).filter((e) => EMAIL.test(e))
      const sender = await senderFor(callerEmail)
      if (action === 'ce_preview') {
        return reply(200, {
          ok: true, allowed: sender.allowed,
          to: customerEmails,
          cc: EMAIL.test(office) ? [office] : [],
          subject: fill(String(settings.email_subject || '{title} – Belfast Mini Mills – {customer_company} – {machines}')),
          // A formatted message (Admin → Declaration of Conformity) gets its values escaped.
          message: ((t: string) => (isHtmlMessage(t) ? t.replace(/\{(\w+)\}/g, (m, k) => (k in values ? esc(values[k]) : m)) : fill(t)))(
            String(settings.email_message || 'Please find attached the {title} for {machines_long}.'),
          ),
          warnings: [
            sender.allowed ? '' : sender.blockReason!,
            !customerEmails.length ? 'The customer on this order has no email address. Add the recipients below.' : '',
            !EMAIL.test(office) ? 'No office email: add it in Admin → Company Details.' : '',
            decls.some((d: Any) => d.status !== 'issued') ? 'One of these declarations has been replaced by a newer version.' : '',
          ].filter(Boolean),
        })
      }
      if (!sender.allowed) return refused(sender)
      const list = (v: unknown) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(/[,;\s]+/)).map((e) => String(e).trim().toLowerCase()).filter(Boolean))]
      const to = list(body.to)
      const cc = list(body.cc)
      const bcc = list(body.bcc)
      const bad = [...to, ...cc, ...bcc].filter((e) => !EMAIL.test(e))
      if (bad.length) return reply(400, { error: `Check these email addresses: ${bad.join(', ')}` })
      if (!to.length) return reply(400, { error: 'Enter at least one email address in To.' })
      const subject = String(body.subject ?? '').trim().slice(0, 300)
      if (!subject) return reply(400, { error: 'Enter a subject.' })
      const message = String(body.message ?? '').slice(0, 40000)
      const files = (Array.isArray(body.attachments) ? body.attachments : []) as { file_name?: string; pdf_base64?: string }[]
      if (!files.length || files.some((f) => !String(f.pdf_base64 ?? '').startsWith('JVBER'))) {
        return reply(400, { error: 'The PDFs could not be attached. Download them to check them, then try again.' })
      }
      if (files.reduce((n, f) => n + String(f.pdf_base64).length, 0) > 14_000_000) return reply(400, { error: 'The attachments are too large for one email. Send fewer machines at a time.' })
      const { html, text, attachments: sigAtt } = await externalFrom(sender, message)
      const r = await deliver({
        to: to.join(', '), cc: cc.join(', '), bcc: bcc.join(', '), subject, html, text, kind: 'ce_declaration', company, sender, brand: false,
        attachments: [...sigAtt, ...files.map((f) => ({ filename: String(f.file_name || 'Declaration of Conformity.pdf').replace(/[\\/:*?"<>|]+/g, '-'), content: String(f.pdf_base64), encoding: 'base64', contentType: 'application/pdf' }))],
      })
      await db.from('ce_declaration_sends').insert({
        order_id: orderIds[0], declaration_ids: ids, to_emails: to, cc_emails: cc, bcc_emails: bcc, subject, combined: body.combined === true,
        status: r.status, error: r.error, email_log_id: r.logId, sent_by: callerEmail,
      })
      // One line in the order's activity.
      await db.from('activity_log').insert({
        user_email: callerEmail, table_name: 'ce_declaration_sends', record_id: ids.join(','), order_id: orderIds[0], action: 'insert',
        changes: { numbers: decls.map((d: Any) => d.number), to, cc, bcc_count: bcc.length, status: r.status, error: r.error },
      })
      return r.status === 'sent'
        ? reply(200, { ok: true, message: `Sent to ${[...to, ...cc].join(', ')}${bcc.length ? ` (and ${bcc.length} in BCC)` : ''}.` })
        : reply(502, { error: `The email could not be sent: ${r.error}` })
    }
    case 'freight_quote_send': {
      if (!(await callerCan('has_perm', { p_key: 'freight.quote', p_level: 'edit' }))) {
        return reply(403, { error: 'You do not have permission to send freight quote requests.' })
      }
      const list = (v: unknown) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(/[,;\s]+/)).map((e) => String(e).trim().toLowerCase()).filter(Boolean))]
      const to = list(body.to)
      const cc = list(body.cc)
      const bcc = list(body.bcc)
      const bad = [...to, ...cc, ...bcc].filter((e) => !EMAIL.test(e))
      if (bad.length) return reply(400, { error: `Check these email addresses: ${bad.join(', ')}` })
      if (!to.length) return reply(400, { error: 'Enter at least one email address in To.' })
      const subject = String(body.subject ?? '').trim().slice(0, 300)
      const message = String(body.body ?? '').slice(0, 40000)
      if (!subject || !message.trim()) return reply(400, { error: 'The email needs a subject and a message.' })
      const orderId = body.order_id ? String(body.order_id) : null
      const company = await loadCompany()
      const sender = await senderFor(callerEmail)
      if (!sender.allowed) return refused(sender)
      // A plain letter: the message exactly as previewed in the app, then the sender's signature.
      const { html, text, attachments } = await externalFrom(sender, message)
      const r = await deliver({ to: to.join(', '), cc: cc.join(', '), bcc: bcc.join(', '), subject, html, text, kind: 'freight_quote', company, sender, brand: false, attachments })
      await db.from('freight_quote_requests').insert({
        order_id: orderId, agent_id: body.agent_id ? String(body.agent_id) : null, agent_name: body.agent_name ? String(body.agent_name).slice(0, 80) : null,
        to_emails: to, cc_emails: cc, bcc_emails: bcc, subject, body: message, status: r.status, error: r.error, email_log_id: r.logId, sent_by: callerEmail,
      })
      if (orderId) {
        await db.from('activity_log').insert({
          user_email: callerEmail, table_name: 'freight_quote_requests', record_id: orderId, order_id: orderId, action: 'insert',
          changes: { to, agent: body.agent_name ?? null, subject, status: r.status, error: r.error },
        })
      }
      return r.status === 'sent'
        ? reply(200, { ok: true, message: `Quote request sent to ${[...to, ...cc].join(', ')}.` })
        : reply(502, { error: `The quote request could not be sent: ${r.error}` })
    }
    case 'reminder_send': {
      // A reminder to a customer about an order: the text was previewed and edited in the app.
      if (!(await callerCan('has_perm', { p_key: 'reminders.send', p_level: 'edit' }))) {
        return reply(403, { error: 'You do not have permission to send reminders to customers.' })
      }
      const list = (v: unknown) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(/[,;\s]+/)).map((e) => String(e).trim().toLowerCase()).filter(Boolean))]
      const to = list(body.to)
      const cc = list(body.cc)
      const bcc = list(body.bcc)
      const bad = [...to, ...cc, ...bcc].filter((e) => !EMAIL.test(e))
      if (bad.length) return reply(400, { error: `Check these email addresses: ${bad.join(', ')}` })
      if (!to.length) return reply(400, { error: 'Enter at least one email address in To.' })
      const subject = String(body.subject ?? '').trim().slice(0, 300)
      const message = String(body.body ?? '').slice(0, 40000)
      if (!subject || !message.trim()) return reply(400, { error: 'The email needs a subject and a message.' })
      const orderId = String(body.order_id ?? '')
      const { data: order } = await db.from('orders').select('id, order_code').eq('id', orderId).maybeSingle()
      if (!order) return reply(404, { error: 'That order could not be found.' })
      const company = await loadCompany()
      // From the person's own mailbox, else the office mailbox with their name and Reply-To (senderFor).
      const sender = await senderFor(callerEmail)
      if (!sender.allowed) return refused(sender)
      const { data: me } = await db.from('allowed_users').select('name').eq('email', callerEmail).maybeSingle()
      const { html, text, attachments } = await externalFrom(sender, message)
      const r = await deliver({ sender, to: to.join(', '), cc: cc.join(', '), bcc: bcc.join(', '), subject, html, text, kind: 'reminder', company, brand: false, attachments })
      await db.from('order_reminders').insert({
        order_id: order.id, payment_id: body.payment_id ? String(body.payment_id) : null, template: String(body.template ?? 'custom').slice(0, 60),
        to_emails: to, cc_emails: cc, bcc_emails: bcc, subject, body: message, status: r.status, error: r.error, email_log_id: r.logId,
        sent_by: callerEmail, sent_by_name: (me?.name as string | null) ?? null,
      })
      await db.from('activity_log').insert({
        user_email: callerEmail, table_name: 'order_reminders', record_id: order.id, order_id: order.id, action: 'insert',
        changes: { to, cc, bcc_count: bcc.length, subject, template: String(body.template ?? 'custom'), status: r.status, error: r.error },
      })
      return r.status === 'sent'
        ? reply(200, { ok: true, message: `Reminder sent to ${[...to, ...cc].join(', ')}${bcc.length ? ` (and ${bcc.length} in BCC)` : ''}.` })
        : reply(502, { error: `The reminder could not be sent: ${r.error}` })
    }
    case 'contact_email_send': {
      // A plain email to a contact, written on the contact's page; saved on its timeline.
      if (!(await callerCan('has_perm', { p_key: 'contacts.email', p_level: 'edit' }))) {
        return reply(403, { error: 'You do not have permission to email contacts.' })
      }
      const list = (v: unknown) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(/[,;\s]+/)).map((e) => String(e).trim().toLowerCase()).filter(Boolean))]
      const to = list(body.to)
      const cc = list(body.cc)
      const bcc = list(body.bcc)
      const bad = [...to, ...cc, ...bcc].filter((e) => !EMAIL.test(e))
      if (bad.length) return reply(400, { error: `Check these email addresses: ${bad.join(', ')}` })
      if (!to.length) return reply(400, { error: 'Enter at least one email address in To.' })
      if (to.length + cc.length + bcc.length > 30) return reply(400, { error: 'Send to at most 30 addresses at once.' })
      const subject = String(body.subject ?? '').trim().slice(0, 300)
      const message = String(body.body ?? '').slice(0, 40000)
      if (!subject || !message.trim()) return reply(400, { error: 'The email needs a subject and a message.' })
      const contactId = String(body.contact_id ?? '')
      // The caller must be able to open this contact (read as the caller, through the secure view).
      const { data: contact } = await caller.from('contact_list').select('id, name').eq('id', contactId).maybeSingle()
      if (!contact) return reply(404, { error: 'That contact could not be found.' })
      const company = await loadCompany()
      const sender = await senderFor(callerEmail)
      if (!sender.allowed) return refused(sender)
      const { data: me } = await db.from('allowed_users').select('name').eq('email', callerEmail).maybeSingle()
      const { html, text, attachments } = await externalFrom(sender, message)
      const r = await deliver({ sender, to: to.join(', '), cc: cc.join(', '), bcc: bcc.join(', '), subject, html, text, kind: 'contact', company, brand: false, attachments })
      const { error: saveError } = await db.from('contact_emails').insert({
        contact_id: contact.id, to_emails: to, cc_emails: cc, bcc_emails: bcc, subject, body: message, from_email: sender.address,
        status: r.status, error: r.error, email_log_id: r.logId, sent_by: callerEmail, sent_by_name: (me?.name as string | null) ?? null,
      })
      if (saveError) console.error('contact_emails', saveError.message)
      return r.status === 'sent'
        ? reply(200, { ok: true, message: `Email sent to ${[...to, ...cc].join(', ')}${bcc.length ? ` (and ${bcc.length} in BCC)` : ''}. It is on the contact's timeline.` })
        : reply(502, { error: `The email could not be sent: ${r.error}` })
    }
    case 'tracking_send': {
      // The customer's order tracking code and link (0070): a plain email from the person, kept on the order.
      if (!(await callerCan('has_perm', { p_key: 'order.tracking.email', p_level: 'edit' }))) {
        return reply(403, { error: 'You do not have permission to email tracking codes to customers.' })
      }
      const list = (v: unknown) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(/[,;\s]+/)).map((e) => String(e).trim().toLowerCase()).filter(Boolean))]
      const to = list(body.to)
      const cc = list(body.cc)
      const bcc = list(body.bcc)
      const bad = [...to, ...cc, ...bcc].filter((e) => !EMAIL.test(e))
      if (bad.length) return reply(400, { error: `Check these email addresses: ${bad.join(', ')}` })
      if (!to.length) return reply(400, { error: 'Enter at least one email address in To.' })
      if (to.length + cc.length + bcc.length > 30) return reply(400, { error: 'Send to at most 30 addresses at once.' })
      const subject = String(body.subject ?? '').trim().slice(0, 300)
      const message = String(body.body ?? '').slice(0, 40000)
      if (!subject || !message.trim()) return reply(400, { error: 'The email needs a subject and a message.' })
      const orderId = String(body.order_id ?? '')
      // Read as the caller: order_tracking_info checks their permission and says whether the code works.
      const { data: info, error: infoError } = await caller.rpc('order_tracking_info', { p_order: orderId })
      if (infoError || !info) return reply(404, { error: 'That order could not be found.' })
      const t = info as { state: string; code: string | null }
      if (t.state !== 'active' || !t.code) return reply(400, { error: 'This order has no working tracking code, so there is nothing to send.' })
      const company = await loadCompany()
      const sender = await senderFor(callerEmail)
      if (!sender.allowed) return refused(sender)
      const { data: me } = await db.from('allowed_users').select('name').eq('email', callerEmail).maybeSingle()
      const { html, text, attachments } = await externalFrom(sender, message)
      const r = await deliver({ sender, to: to.join(', '), cc: cc.join(', '), bcc: bcc.join(', '), subject, html, text, kind: 'tracking', company, brand: false, attachments })
      await db.from('order_tracking_sends').insert({
        order_id: orderId, to_emails: to, cc_emails: cc, bcc_emails: bcc, subject, body: message, status: r.status, error: r.error,
        email_log_id: r.logId, sent_by: callerEmail, sent_by_name: (me?.name as string | null) ?? null,
      })
      await db.from('activity_log').insert({
        user_email: callerEmail, table_name: 'order_tracking', record_id: orderId, order_id: orderId, action: 'insert',
        changes: { event: 'emailed', to, cc, bcc_count: bcc.length, subject, status: r.status, error: r.error },
      })
      return r.status === 'sent'
        ? reply(200, { ok: true, message: `Tracking code sent to ${[...to, ...cc].join(', ')}${bcc.length ? ` (and ${bcc.length} in BCC)` : ''}.` })
        : reply(502, { error: `The email could not be sent: ${r.error}` })
    }
    case 'welcome_send': {
      // The welcome email for a person on the users list (text made and previewed in the app).
      if (!(await callerCan('can_admin', { p_area: 'users' }))) return reply(403, { error: 'Only admins can send the welcome email (Admin → Users).' })
      const to = String(body.email ?? '').trim().toLowerCase()
      const { data: person } = await db.from('allowed_users').select('email, name').eq('email', to).maybeSingle()
      if (!person) return reply(404, { error: `${to || 'That email'} is not on the users list.` })
      const subject = String(body.subject ?? '').trim().slice(0, 300)
      const message = String(body.body ?? '').slice(0, 40000)
      if (!subject || !message.trim()) return reply(400, { error: 'The email needs a subject and a message.' })
      const company = await loadCompany()
      // Sent by a person: their signature follows the message (December 2026 fix).
      const signature = await signatureOf(callerEmail)
      const { html, text } = layout({
        company, appUrl, heading: subject, button: true, message, notes: [], link: '/', signature,
        footerNote: `Sent by ${company.name || 'Belfast Mini Mills'}.`,
      })
      const r = await deliver({ to, subject, html, text, kind: 'welcome', company, sender: await senderFor(callerEmail), attachments: signatureAttachments(signature, html) })
      return r.status === 'sent' ? reply(200, { ok: true, message: `Welcome email sent to ${to}.` }) : reply(502, { error: `The welcome email could not be sent: ${r.error}` })
    }
    case 'sender_info': {
      // Shown in every email preview: which address the caller's emails go out from.
      if (!(await callerCan('is_allowed_user', {}))) return reply(403, { error: 'Please sign in again.' })
      const sd = await senderFor(callerEmail)
      return reply(200, {
        ok: true, via: sd.via, name: sd.name, address: sd.address, reply_to: sd.replyTo ?? null,
        saves_sent: sd.via === 'own' ? sd.account!.saveSent : saveCopy && mailReady,
        ready: sd.via === 'own' || mailReady,
        allowed: sd.allowed, block_reason: sd.blockReason ?? null, version: SEND_EMAIL_VERSION,
        signature: await signatureOf(callerEmail),
      })
    }
    case 'mailbox_test': {
      // Settings → Email → Send Test Email: through the caller's own mailbox only.
      if (!(await callerCan('has_perm', { p_key: 'settings.mailbox', p_level: 'edit' }))) return reply(403, { error: 'You do not have permission to connect a mailbox.' })
      const sd = await senderFor(callerEmail)
      if (sd.via !== 'own') return reply(409, { error: 'Connect your mailbox first (save the settings above), then send the test email.' })
      const to = String(body.to ?? callerEmail ?? '').trim().toLowerCase()
      if (!EMAIL.test(to)) return reply(400, { error: 'Enter a full email address.' })
      const company = await loadCompany()
      const { html, text, attachments } = await externalFrom(sd, [
        'Hello,',
        '',
        'This is a test email from the Order Tracker. Your mailbox is connected: emails you send from the app (reminders, certificates, quotes and so on) now come from this address and look like this one, followed by your signature.',
        '',
        `Sent through ${sd.account!.host} as ${sd.address}.`,
      ].join('\n'))
      const r = await deliver({ to, subject: 'Test email from the Order Tracker', html, text, kind: 'test', company, sender: sd, brand: false, attachments })
      return r.status === 'sent'
        ? reply(200, { ok: true, message: `Test email sent to ${to} from ${sd.address}.${r.saved === false ? ' The copy could not be saved in your Sent folder: check the incoming mail server settings.' : r.saved ? ' A copy was saved in your Sent folder.' : ''}` })
        : reply(502, { error: `The test email could not be sent. ${r.error}` })
    }
    case 'signature_test': {
      // Settings → Email Signature → Send Me a Sample Email: to the caller's own
      // address only, exactly as a customer would see an email from them.
      if (!(await callerCan('has_perm', { p_key: 'settings.email_signature', p_level: 'view' }))) return reply(403, { error: 'You do not have permission to use email signatures.' })
      const sd = await senderFor(callerEmail)
      const company = await loadCompany()
      const sample = [
        'Hello,',
        '',
        'This is a sample of how your emails to customers look when you send them from the Order Tracker: a normal email, followed by your signature.',
        '',
        sd.allowed
          ? `Emails to customers go out from ${sd.address}${sd.replyTo ? `, and replies come back to ${sd.replyTo}` : ''}.`
          : `Note: you cannot send emails to customers from the app yet. ${sd.blockReason}`,
      ].join('\n')
      const { html, text, attachments } = await externalFrom(sd, sample)
      const r = await deliver({ to: callerEmail!, subject: 'Sample email with your signature', html, text, kind: 'test', company, sender: sd, brand: false, attachments })
      return r.status === 'sent'
        ? reply(200, { ok: true, message: `Sample email sent to ${callerEmail}. Check your inbox.` })
        : reply(502, { error: `The sample email could not be sent: ${r.error}` })
    }
    case 'push_key': {
      if (!(await callerCan('is_allowed_user', {}))) return reply(403, { error: 'Please sign in again.' })
      if (!pushReady) return reply(503, { error: 'Phone notifications are not set up yet. Ask an administrator (Admin → Email).' })
      return reply(200, { ok: true, key: env('VAPID_PUBLIC_KEY') })
    }
    case 'test_push': {
      if (!(await callerCan('has_perm', { p_key: 'settings.push', p_level: 'edit' }))) return reply(403, { error: 'You do not have permission for this action.' })
      if (!pushReady) return reply(503, { error: 'Phone notifications are not set up yet. Ask an administrator (Admin → Email).' })
      const { data: subs } = await db.from('push_subscriptions').select('id, endpoint, p256dh, auth').eq('user_email', callerEmail)
      if (!subs?.length) return reply(404, { error: 'No phone or browser has notifications turned on for your account yet.' })
      let ok = 0
      for (const s of subs) {
        try {
          await deps.sendPush(s, JSON.stringify({ title: 'Test notification', body: 'Phone notifications are working.', url: '/#/settings', tag: 'test' }))
          ok++
        } catch (e) {
          const code = (e as { statusCode?: number }).statusCode
          if (code === 404 || code === 410) await db.from('push_subscriptions').delete().eq('id', s.id)
        }
      }
      return ok ? reply(200, { ok: true, message: `Test notification sent to ${ok} device${ok === 1 ? '' : 's'}.` }) : reply(502, { error: 'The test notification could not be delivered. Turn notifications off and on again on this device.' })
    }
    default:
      return reply(400, { error: `Unknown action “${action}”.`, version: SEND_EMAIL_VERSION })
  }
}

// ---------------------------------------------------------------------------
// Real mail, Sent folder and push (Deno on Supabase)
// ---------------------------------------------------------------------------
/** The real mail, Sent folder and push senders (also used by the tests with a local test mailbox). */
export function realSenders(env: Env): Omit<Deps, 'env' | 'makeClient' | 'now'> {
  // The office mailbox (secrets), or a person's own mailbox (Settings → Email).
  const smtp = (a?: Account) =>
    a
      ? nodemailer.createTransport({ host: a.host, port: a.port, secure: a.secure, requireTLS: !a.secure, auth: { user: a.user, pass: a.pass }, connectionTimeout: 20_000 })
      : nodemailer.createTransport({
          host: env('SMTP_HOST'),
          port: Number(env('SMTP_PORT') || 465),
          secure: true,
          auth: { user: env('SMTP_USER'), pass: env('SMTP_PASSWORD') },
        })
  return {
    sendMail: async (mail, account) => {
      const raw = await new MailComposer(mail).compile().build()
      // Every recipient is in the envelope; the Bcc addresses are not written into the message itself.
      const all = [mail.to, mail.cc, mail.bcc].filter(Boolean).join(', ')
      await smtp(account).sendMail({ envelope: { from: account ? account.envelopeFrom : env('SMTP_USER'), to: all }, raw })
      return { raw }
    },
    verifyMail: async (account) => {
      await smtp(account).verify()
    },
    saveSent: async (raw, account) => {
      const client = new ImapFlow({
        host: account ? account.imapHost : env('IMAP_HOST') || env('SMTP_HOST'),
        port: account ? account.imapPort : Number(env('IMAP_PORT') || 993),
        secure: true,
        auth: account ? { user: account.user, pass: account.pass } : { user: env('SMTP_USER'), pass: env('SMTP_PASSWORD') },
        logger: false,
      })
      await client.connect()
      try {
        const boxes = await client.list()
        const sent =
          boxes.find((b: Any) => b.specialUse === '\\Sent') ??
          boxes.find((b: Any) => /^(inbox[./])?sent( items| messages)?$/i.test(b.path))
        await client.append(sent?.path ?? 'INBOX.Sent', raw, ['\\Seen'])
      } finally {
        await client.logout()
      }
    },
    sendPush: async (sub, payload) => {
      webpush.setVapidDetails(`mailto:${env('SMTP_USER') || 'office@minimills.net'}`, env('VAPID_PUBLIC_KEY')!, env('VAPID_PRIVATE_KEY')!)
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, { TTL: 3600 })
    },
  }
}

// deno-lint-ignore no-explicit-any
const D = (globalThis as any).Deno
// SEND_EMAIL_NO_SERVE=1: loaded by supabase/tests/send_email_test.ts, not serving.
if (D?.serve && D.env.get('SEND_EMAIL_NO_SERVE') !== '1') {
  const env: Env = (k) => D.env.get(k)
  D.serve((req: Request) => handle(req, { env, makeClient: createClient, ...realSenders(env) }))
}
