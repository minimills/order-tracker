/**
 * Customer order tracking (migration 0070, see CLAUDE.md → CUSTOMER ORDER
 * TRACKING): the code a customer types on the public page, the photos /
 * videos / links shared with them, and the downloadable public page.
 */
import { escapeHtml } from './richText'
import { fillTemplateHtml } from './emailTemplates'

export type TrackingInfo = {
  order_id: string
  order_number: string
  /** active = works now; no_code = confirmed but no code yet; quote / cancelled / archived / expired = does not work. */
  state: 'active' | 'no_code' | 'quote' | 'cancelled' | 'archived' | 'expired' | 'missing'
  enabled: boolean
  expires_on: string | null
  days_after_ship: number
  code: string | null
  link: string | null
  page_url: string
  created_at: string | null
  created_by_name: string | null
  last_used_at: string | null
  use_count: number
  show_serials: boolean
  show_serials_own: boolean | null
  show_serials_default: boolean
  customer_name: string | null
  customer_company: string | null
  customer_emails: string[]
  email_subject: string
  email_message: string
}

export type TrackingSettings = {
  enabled: boolean
  page_url: string
  days_after_ship: number
  show_serials: boolean
  max_tries_15min: number
  max_tries_day: number
  max_tries_hour_all: number
  email_subject: string
  email_message: string
}

export type CustomerUpdate = {
  id: string
  order_id: string
  kind: 'file' | 'link'
  url: string | null
  note: string | null
  shared: boolean
  shared_at: string | null
  created_at: string
  created_by_name: string | null
  archived: boolean
}

/** What the customer sees (tracking_preview: the same data as the public page, without storage keys). */
export type TrackingView = {
  order_number: string
  customer: string | null
  stage: 'in_progress' | 'ready_to_ship' | 'shipped'
  percent: number
  current_step: string
  steps: { key: string; label: string; state: 'done' | 'current' | 'upcoming'; date: string | null }[]
  machines: { name: string; serial: string | null; step_label: string; percent: number }[]
  expected_ship_date: string | null
  ship_date_revised: boolean
  actual_ship_date: string | null
  updates: { id: string; kind: 'photo' | 'video' | 'link'; note: string | null; url: string | null; date: string; file_id: string | null }[]
}

/** Placeholders of the tracking email (Admin → Customer Tracking). */
export const TRACKING_PLACEHOLDERS = '{customer_name}, {customer_company}, {order_number}, {code}, {link}, {company_name}'

export const STATE_TEXT: Record<TrackingInfo['state'], string> = {
  active: 'Active',
  no_code: 'No code yet',
  quote: 'Made when the order is confirmed',
  cancelled: 'Not active: the order is cancelled',
  archived: 'Not active: the order is archived',
  expired: 'Expired',
  missing: 'Not found',
}

/**
 * Fills the tracking email. {link} becomes a real link (added after the
 * message is cleaned, so the address is never dropped as "not a web
 * address"); every other value is escaped.
 */
export function fillTrackingMessage(template: string, values: Record<string, string>, link: string) {
  const safe = /^https:\/\/[^\s<>"]+$/.test(link) ? escapeHtml(link) : ''
  const anchor = safe ? `<a href="${safe}">${safe}</a>` : ''
  return fillTemplateHtml(template, values).replace(/\{link\}/g, anchor)
}
