import { callFunction } from './edgeFunction'

/**
 * The send-email Edge Function version this app expects (SEND_EMAIL_VERSION in
 * supabase/functions/send-email/index.ts; npm test checks they are the same).
 * An older function in Supabase sends emails without the signature, so the
 * app warns and does not send customer emails until it is updated.
 */
export const SEND_EMAIL_VERSION = '2026-12-09'

export const OUTDATED_FUNCTION =
  'The email function in Supabase (send-email) is older than the app, so emails would go out without your signature. An administrator needs to update it: Supabase → Edge Functions → send-email, paste the latest code and deploy.'

// Which address the signed-in person's emails go out from (see the
// send-email Edge Function, action sender_info, and Settings → Email).
export type SenderInfo = {
  via: 'own' | 'office'; name: string; address: string; reply_to: string | null; saves_sent: boolean; ready: boolean
  /** The function's version (missing on functions older than the app). */
  version?: string
  /** May this person send emails to people outside the company (a company address, 0064)? */
  allowed?: boolean
  block_reason?: string | null
  /** The signature added after their emails to customers. */
  signature?: { html: string | null; logo: string | null; logo_position: 'above' | 'below'; logo_height: number; source: string; template_name: string | null } | null
}

let cached: Promise<SenderInfo | null> | null = null

/** Loaded once per visit (forgetSender() after the mailbox settings change). */
export function loadSender() {
  cached ??= callFunction<SenderInfo>('send-email', { action: 'sender_info' }).then((r) => (r.ok ? r.data : null))
  return cached
}

export function forgetSender() {
  cached = null
}

export type Mailbox = {
  from_address: string
  from_name: string | null
  smtp_host: string
  smtp_port: number
  smtp_security: 'ssl' | 'starttls'
  smtp_username: string
  has_password: boolean
  save_sent: boolean
  imap_host: string | null
  imap_port: number
  status: 'untested' | 'ok' | 'error'
  last_tested_at: string | null
  last_error: string | null
}

/** True when the function answered but is older than this app. */
export function senderOutdated(info: SenderInfo | null | undefined) {
  return Boolean(info) && info!.version !== SEND_EMAIL_VERSION
}

/**
 * Why this person cannot send a customer email from the app right now
 * (out-of-date function, or no company address), or null.
 */
export function customerSendProblem(info: SenderInfo | null | undefined): string | null {
  if (!info) return null
  if (senderOutdated(info)) return OUTDATED_FUNCTION
  if (info.allowed === false) return info.block_reason || 'You cannot send emails to customers from the app.'
  return null
}
