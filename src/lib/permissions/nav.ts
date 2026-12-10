import type { IconName } from '../../components/Icon'
import { ADMIN_KEYS, FREIGHT_KEYS, TIMESHEET_KEYS, type Level } from './catalog'

/** One page in the left menu. It shows only when its permission is allowed. */
export type NavItem = {
  to: string
  label: string
  icon: IconName
  permission?: string
  anyOf?: string[]
  level?: Level
  /** Only highlighted on exactly this address (not on the pages under it). */
  end?: boolean
  /** Shows a live count next to the item (unread chat messages) or a dot (new notices). */
  badge?: 'chat' | 'notices'
}

/** A menu group with sub-pages that opens and closes. Empty groups are left out. */
export type NavGroup = {
  id: string
  label: string
  icon: IconName
  children: NavItem[]
}

export type NavEntry = NavItem | NavGroup

export const isNavGroup = (e: NavEntry): e is NavGroup => 'children' in e

/**
 * THE left menu, in order. Groups open and close (each person's open groups
 * are remembered in user_preferences.menu_open); with the menu collapsed a
 * group opens as a small menu beside its icon.
 */
export const NAV_MENU: NavEntry[] = [
  { to: '/dashboard', label: 'Dashboard', icon: 'home', permission: 'dashboard' },
  {
    id: 'orders',
    label: 'Orders',
    icon: 'queue',
    children: [
      { to: '/board', label: 'Order Board', icon: 'queue', permission: 'orders.board' },
      { to: '/orders', label: 'Order List', icon: 'list', permission: 'orders.list', end: true },
      { to: '/orders/new', label: 'New Order', icon: 'plus', permission: 'orders.new', level: 'edit' },
      { to: '/shop-board', label: 'Shop Board', icon: 'printer', permission: 'shop_board' },
    ],
  },
  { to: '/contacts', label: 'Contacts', icon: 'users', permission: 'contacts' },
  {
    id: 'machines',
    label: 'Machines',
    icon: 'hash',
    children: [
      { to: '/machines', label: 'Machines', icon: 'hash', permission: 'machines' },
      { to: '/machines?tab=stock', label: 'Stock', icon: 'box', permission: 'machines.stock' },
      { to: '/reports/machines', label: 'Machine Reports', icon: 'records', permission: 'reports.machines' },
    ],
  },
  { to: '/boards', label: 'Boards', icon: 'boards', permission: 'boards' },
  { to: '/notices', label: 'Notice Board', icon: 'pin', permission: 'notices', badge: 'notices' },
  { to: '/chat', label: 'Chat', icon: 'chat', permission: 'chat', badge: 'chat' },
  {
    id: 'schedule',
    label: 'Schedule',
    icon: 'calendar',
    children: [
      { to: '/calendar', label: 'Calendar', icon: 'calendar', permission: 'service.calendar' },
      { to: '/service', label: 'Service / Training', icon: 'cog', permission: 'service' },
      { to: '/timers', label: 'My Timers', icon: 'timer', permission: 'timers' },
      { to: '/plan', label: 'Weekly Plan', icon: 'checklist', permission: 'plan' },
    ],
  },
  {
    id: 'timesheets',
    label: 'Timesheets',
    icon: 'clock',
    children: [
      { to: '/timesheets', label: 'Timesheets', icon: 'timer', anyOf: TIMESHEET_KEYS },
      { to: '/my-timesheet', label: 'My Timesheet', icon: 'clock', permission: 'timesheets.mine' },
      { to: '/time-off', label: 'Time Off', icon: 'calendar', permission: 'timesheets.time_off' },
    ],
  },
  {
    id: 'office',
    label: 'Office',
    icon: 'building',
    children: [
      { to: '/prototyping', label: 'Prototyping', icon: 'flask', permission: 'prototyping' },
      { to: '/subscriptions', label: 'Subscriptions', icon: 'receipt', anyOf: ['subscriptions', 'subscriptions.mine'] },
      { to: '/payments', label: 'Payments', icon: 'money', permission: 'payments.page' },
    ],
  },
  { to: '/freight', label: 'Freight', icon: 'truck', anyOf: FREIGHT_KEYS },
  {
    id: 'reports',
    label: 'Reports',
    icon: 'records',
    children: [
      { to: '/reports/department-delays', label: 'Department Delays', icon: 'clock', permission: 'reports.department_delays' },
      { to: '/reports/custom', label: 'Custom Reports', icon: 'records', permission: 'reports.custom' },
      { to: '/reports/build-times', label: 'Build Times', icon: 'clock', permission: 'reports.build_times' },
    ],
  },
  { to: '/automations', label: 'Automations', icon: 'bolt', permission: 'automations' },
  { to: '/agent', label: 'Agent', icon: 'chat', permission: 'agent' },
  { to: '/settings', label: 'Settings', icon: 'settings', permission: 'settings' },
  { to: '/admin', label: 'Admin', icon: 'wrench', anyOf: ADMIN_KEYS },
]

/** Every page of the menu as one flat list (start pages, the welcome email, breadcrumbs). */
export const NAV_ITEMS: NavItem[] = NAV_MENU.flatMap((e) => (isNavGroup(e) ? e.children : [e])).filter((i) => !i.to.includes('?'))

/** Pages someone can land on after signing in, in order of preference. */
export const START_PAGES: NavItem[] = NAV_ITEMS

/** The pages a start page can be (the same addresses the database accepts). */
export function startPageChoices(allowed: (p: NavItem) => boolean) {
  return START_PAGES.filter(allowed)
}

/**
 * The one menu item that matches the address best (only that one is
 * highlighted): the longest matching path, items with ?tab=… only when the
 * address has that tab.
 */
export function activeNavItem(items: NavItem[], pathname: string, search: string): NavItem | null {
  const params = new URLSearchParams(search)
  let best: NavItem | null = null
  let bestScore = -1
  for (const item of items) {
    const [path, query] = item.to.split('?')
    const pathOk = item.end ? pathname === path : pathname === path || pathname.startsWith(`${path}/`)
    if (!pathOk) continue
    const wanted = new URLSearchParams(query ?? '')
    let ok = true
    wanted.forEach((v, k) => {
      if (params.get(k) !== v) ok = false
    })
    if (!ok) continue
    const score = path.length * 10 + [...wanted.keys()].length
    if (score > bestScore) {
      best = item
      bestScore = score
    }
  }
  return best
}
