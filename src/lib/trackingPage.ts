/**
 * The downloadable public tracking page (Admin → Customer Tracking): the file
 * src/tracker/tracker.html with this app's Edge Function address filled in.
 * Kept apart from customerTracking.ts so the page's text is only loaded on
 * the Admin page.
 */
import trackerPage from '../tracker/tracker.html?raw'

/** The Edge Function the public page asks (from the app's own Supabase address). */
export function orderStatusUrl(supabaseUrl = String(import.meta.env.VITE_SUPABASE_URL ?? '')) {
  const base = supabaseUrl.replace(/\/+$/, '')
  return base ? `${base}/functions/v1/order-status` : ''
}

/** The public page with the function address filled in, ready to upload as index.html. */
export function trackingPageHtml(functionUrl: string, template: string = trackerPage) {
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9/._-]*$/.test(functionUrl)) throw new Error('The function address must start with https://.')
  const origin = new URL(functionUrl).origin
  return template.replace(/__ORDER_STATUS_URL__/g, functionUrl).replace(/__CONNECT_SRC__/g, origin)
}

/** Downloads the public page as index.html. */
export function downloadTrackingPage(functionUrl: string) {
  const blob = new Blob([trackingPageHtml(functionUrl)], { type: 'text/html;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = 'index.html'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
