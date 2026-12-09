import LiveIndicator from './live/LiveIndicator'
import { useEffect, useRef, useState } from 'react'
import { Link, Outlet, useLocation } from 'react-router-dom'
import { useAuth } from '../lib/auth'
import { useChatUnread } from '../lib/chat'
import { useNoticeUnread } from '../lib/notices'
import { usePermissions } from '../lib/permissions'
import { activeNavItem, isNavGroup, NAV_MENU, type NavEntry, type NavGroup, type NavItem } from '../lib/permissions/nav'
import { usePreferences } from '../lib/preferences'
import { useStageLabels } from '../lib/stages'
import { isSupabaseConfigured } from '../lib/supabase'
import { ACTION } from '../lib/wording'
import Breadcrumbs from './Breadcrumbs'
import Avatar from './Avatar'
import { usePerson } from '../lib/people'
import Icon from './Icon'
import NotificationsBell from './NotificationsBell'
import AlertsBell from './alerts/AlertsBell'
import AlertsProvider from './alerts/AlertsProvider'
import NotificationPrompt from './alerts/NotificationPrompt'
import UrgentBanner from './notices/UrgentBanner'
import ClosureBanner from './notices/ClosureBanner'
import NewOrderBanner from './NewOrderBanner'
import TimerBar from './timers/TimerBar'
import FloatingChat from './chat/FloatingChat'

/**
 * Jumps to a setting found with the settings search: ?find=<id> scrolls to the
 * element with data-setting="<id>" (or that id) and highlights it briefly.
 */
function useFindTarget() {
  const location = useLocation()
  useEffect(() => {
    const id = new URLSearchParams(location.search).get('find')
    if (!id) return
    let tries = 0
    const t = window.setInterval(() => {
      const el = document.querySelector<HTMLElement>(`[data-setting="${CSS.escape(id)}"]`) ?? document.getElementById(id)
      if (el || ++tries > 30) window.clearInterval(t)
      if (!el) return
      el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      el.classList.remove('setting-flash')
      void el.offsetWidth
      el.classList.add('setting-flash')
      const field = el.matches('input, select, textarea, button') ? el : el.querySelector<HTMLElement>('input, select, textarea, button')
      field?.focus({ preventScroll: true })
    }, 150)
    return () => window.clearInterval(t)
  }, [location.key, location.search])
}

export default function Layout() {
  const [menuOpen, setMenuOpen] = useState(false)
  const [tip, setTip] = useState<{ text: string; top: number; left: number } | null>(null)
  const { session, role, signOut } = useAuth()
  const me = usePerson(session?.user.email)
  const myName = me?.name ?? session?.user.email ?? ''
  const { can, canAny } = usePermissions()
  const { sidebarCollapsed: collapsed, setLook, menuOpen: savedOpen } = usePreferences()
  // Loads the stage names an admin may have renamed (Admin → Stage names).
  useStageLabels()
  useFindTarget()
  const chatUnread = useChatUnread(can('chat'))
  const noticesUnread = useNoticeUnread(can('notices'))
  const location = useLocation()
  // The menu is built from permissions: pages someone can't see are not in it, and empty groups disappear.
  const allowed = (i: NavItem) => (!i.permission || can(i.permission, i.level)) && (!i.anyOf || canAny(i.anyOf, i.level))
  const entries: NavEntry[] = NAV_MENU.flatMap((e): NavEntry[] => {
    if (!isNavGroup(e)) return allowed(e) ? [e] : []
    const children = e.children.filter(allowed)
    if (!children.length) return []
    // A group with one page left shows that page on its own.
    return children.length === 1 ? [children[0]] : [{ ...e, children }]
  })
  const flat = entries.flatMap((e) => (isNavGroup(e) ? e.children : [e]))
  const active = activeNavItem(flat, location.pathname, location.search)
  const activeGroup = entries.find((e): e is NavGroup => isNavGroup(e) && e.children.includes(active as NavItem))?.id ?? null
  // Open groups: the person's saved choice, else the group of the page they are on.
  const openGroups = savedOpen ?? (activeGroup ? [activeGroup] : [])
  const toggleGroup = (id: string) => void setLook({ menuOpen: openGroups.includes(id) ? openGroups.filter((g) => g !== id) : [...openGroups, id] })
  // The small menu beside a group's icon when the menu is collapsed.
  const [flyout, setFlyout] = useState<{ id: string; top: number; left: number } | null>(null)
  const flyoutRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    setFlyout(null)
  }, [location.pathname, location.search, collapsed])
  useEffect(() => {
    if (!flyout) return
    const close = (e: MouseEvent) => {
      const t = e.target as Element
      if (!flyoutRef.current?.contains(t) && !t.closest?.(`[data-group-button="${flyout.id}"]`)) setFlyout(null)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      document.querySelector<HTMLElement>(`[data-group-button="${flyout.id}"]`)?.focus()
      setFlyout(null)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', key)
    }
  }, [flyout])
  useEffect(() => {
    if (flyout) flyoutRef.current?.querySelector<HTMLElement>('a')?.focus()
  }, [flyout])
  const openFlyout = (id: string) => (e: { currentTarget: HTMLElement }) => {
    setTip(null)
    if (flyout?.id === id) return setFlyout(null)
    const r = e.currentTarget.getBoundingClientRect()
    setFlyout({ id, top: r.top, left: r.right + 8 })
  }
  const flyoutGroup = flyout ? (entries.find((e) => isNavGroup(e) && e.id === flyout.id) as NavGroup | undefined) : undefined

  const badgeCount = (item: NavItem) => (item.badge === 'chat' ? chatUnread : item.badge === 'notices' ? noticesUnread : 0)
  const itemClass = (isActive: boolean, sub = false) =>
    `relative flex items-center rounded-md py-2 text-sm font-medium ${collapsed ? 'justify-center px-2' : `gap-3 ${sub ? 'pl-9 pr-3' : 'px-3'}`} ${
      isActive ? 'bg-slate-700 text-white' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
    }`
  const renderItem = (item: NavItem, sub = false) => {
    const count = badgeCount(item)
    const isActive = item === active
    return (
      <Link
        key={item.to}
        to={item.to}
        onClick={() => setMenuOpen(false)}
        aria-current={isActive ? 'page' : undefined}
        aria-label={collapsed ? `${item.label}${count ? ` (${count} new)` : ''}` : undefined}
        {...tipProps(item.label)}
        className={itemClass(isActive, sub)}
      >
        {!sub && <Icon name={item.icon} className={`${collapsed ? 'h-5 w-5' : 'h-4 w-4'} opacity-80`} />}
        {!collapsed && <span className="truncate">{item.label}</span>}
        {count > 0 &&
          (collapsed ? (
            <span className={`absolute right-1 top-1 h-2.5 w-2.5 rounded-full ${item.badge === 'chat' ? 'bg-blue-500' : 'bg-red-500'}`} aria-hidden="true" />
          ) : item.badge === 'chat' ? (
            <span className="ml-auto rounded-full bg-blue-600 px-1.5 text-[0.6875rem] font-semibold text-white" aria-label={`${count} unread`}>
              {count}
            </span>
          ) : (
            <span className="ml-auto h-2.5 w-2.5 rounded-full bg-red-500" aria-label={`${count} new ${count === 1 ? 'notice' : 'notices'}`} title={`${count} new`} />
          ))}
      </Link>
    )
  }
  const renderGroup = (group: NavGroup) => {
    const hasActive = group.id === activeGroup
    if (collapsed) {
      return (
        <button
          key={group.id}
          type="button"
          data-group-button={group.id}
          onClick={openFlyout(group.id)}
          aria-label={group.label}
          aria-haspopup="menu"
          aria-expanded={flyout?.id === group.id}
          {...tipProps(group.label)}
          className={`relative flex w-full items-center justify-center rounded-md px-2 py-2 ${
            hasActive || flyout?.id === group.id ? 'bg-slate-700 text-white' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
          }`}
        >
          <Icon name={group.icon} className="h-5 w-5 opacity-80" />
          <span className="absolute right-0.5 bottom-0.5 text-[0.5rem] leading-none opacity-70" aria-hidden="true">
            ▸
          </span>
        </button>
      )
    }
    const open = openGroups.includes(group.id)
    return (
      <div key={group.id}>
        <button
          type="button"
          onClick={() => toggleGroup(group.id)}
          aria-expanded={open}
          aria-controls={`menu-group-${group.id}`}
          className={`flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm font-medium hover:bg-slate-800 hover:text-white ${
            hasActive && !open ? 'bg-slate-800 text-white' : hasActive ? 'text-white' : 'text-slate-300'
          }`}
        >
          <Icon name={group.icon} className="h-4 w-4 opacity-80" />
          <span className="flex-1 truncate">{group.label}</span>
          <span className="text-xs opacity-70" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
        </button>
        {open && (
          <div id={`menu-group-${group.id}`} className="mt-1 space-y-1">
            {group.children.map((c) => renderItem(c, true))}
          </div>
        )}
      </div>
    )
  }

  // Tooltips beside the icons when the menu is collapsed (fixed, so the scrolling menu doesn't cut them off).
  const showTip = (text: string) => (e: { currentTarget: HTMLElement }) => {
    if (!collapsed) return
    const r = e.currentTarget.getBoundingClientRect()
    setTip({ text, top: r.top + r.height / 2, left: r.right + 8 })
  }
  const tipProps = (text: string) => ({ onMouseEnter: showTip(text), onFocus: showTip(text), onMouseLeave: () => setTip(null), onBlur: () => setTip(null) })
  const toggle = () => {
    setTip(null)
    setMenuOpen(false)
    void setLook({ sidebarCollapsed: !collapsed })
  }

  const page = (
    <div className="flex h-full">
      {/* Dark backdrop behind the open menu on phones */}
      {menuOpen && !collapsed && <div className="fixed inset-0 z-20 bg-black/40 md:hidden" onClick={() => setMenuOpen(false)} aria-hidden="true" />}

      <aside
        className={`app-sidebar keep-dark fixed inset-y-0 left-0 z-30 flex flex-col bg-slate-900 text-slate-100 transition-[width,transform] md:static md:translate-x-0 ${
          collapsed ? 'w-14 translate-x-0' : `w-60 ${menuOpen ? 'translate-x-0' : '-translate-x-full'}`
        }`}
        aria-label="Main menu"
      >
        <div className={`flex items-center gap-2 py-4 ${collapsed ? 'justify-center px-2' : 'px-5'}`}>
          {!collapsed && (
            <div className="min-w-0 flex-1">
              <div className="truncate text-lg font-semibold">Belfast Mini Mills</div>
              <div className="text-sm text-slate-400">Order Tracker</div>
            </div>
          )}
          <button
            type="button"
            onClick={toggle}
            className="rounded-md p-2 text-slate-300 hover:bg-slate-800 hover:text-white"
            aria-label={collapsed ? 'Expand Menu' : 'Collapse Menu'}
            aria-expanded={!collapsed}
            {...tipProps('Expand Menu')}
          >
            <Icon name="panel" className="h-5 w-5" />
          </button>
        </div>
        <nav className={`flex-1 space-y-1 overflow-y-auto ${collapsed ? 'px-2' : 'px-3'}`}>
          {entries.map((e) => (isNavGroup(e) ? renderGroup(e) : renderItem(e)))}
        </nav>
        {session && (
          <div className={`border-t border-slate-800 py-4 text-sm ${collapsed ? 'flex justify-center px-2' : 'px-5'}`}>
            {collapsed ? (
              <div className="flex flex-col items-center gap-2">
              {can('settings.profile') ? (
                <Link to="/settings?find=my-profile" className="rounded-full" aria-label={`My Profile (${myName})`} {...tipProps(`My Profile (${myName})`)}>
                  <Avatar email={session.user.email} size="md" className="ring-2 ring-slate-700" />
                </Link>
              ) : (
                <Avatar email={session.user.email} size="md" className="ring-2 ring-slate-700" />
              )}
              <button type="button" onClick={signOut} className="rounded-md p-2 text-slate-300 hover:bg-slate-800 hover:text-white" aria-label={ACTION.signOut} {...tipProps(`${ACTION.signOut} (${session.user.email})`)}>
                <Icon name="signOut" className="h-5 w-5" />
              </button>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-3">
                  {can('settings.profile') ? (
                    <Link to="/settings?find=my-profile" className="shrink-0 rounded-full" aria-label="My Profile" title="My Profile">
                      <Avatar email={session.user.email} size="md" className="ring-2 ring-slate-700" />
                    </Link>
                  ) : (
                    <Avatar email={session.user.email} size="md" className="ring-2 ring-slate-700" />
                  )}
                  <div className="min-w-0">
                    <div className="truncate font-medium text-slate-200">{myName}</div>
                    {me?.job_title && <div className="truncate text-xs text-slate-400">{me.job_title}</div>}
                    <div className="truncate text-xs text-slate-400" title={session.user.email}>
                      {session.user.email}
                    </div>
                  </div>
                </div>
                {role && <div className="text-xs text-slate-500">{role === 'admin' ? 'Admin (full access)' : 'User'}</div>}
                <button type="button" onClick={signOut} className="mt-2 text-slate-300 underline hover:text-white">
                  {ACTION.signOut}
                </button>
              </>
            )}
          </div>
        )}
      </aside>
      {tip && (
        <div role="tooltip" className="pointer-events-none fixed z-50 -translate-y-1/2 whitespace-nowrap rounded bg-slate-800 px-2 py-1 text-xs font-medium text-white shadow-lg" style={{ top: tip.top, left: tip.left }}>
          {tip.text}
        </div>
      )}

      {flyout && flyoutGroup && (
        <div
          ref={flyoutRef}
          role="menu"
          aria-label={flyoutGroup.label}
          className="app-sidebar keep-dark fixed z-50 w-56 rounded-md border border-slate-700 bg-slate-900 p-2 text-slate-100 shadow-xl"
          style={{ top: Math.max(8, Math.min(flyout.top, window.innerHeight - 40 * flyoutGroup.children.length - 64)), left: flyout.left }}
        >
          <div className="px-3 pt-1 pb-2 text-xs font-semibold tracking-wide text-slate-400 uppercase">{flyoutGroup.label}</div>
          <div className="space-y-1">
            {flyoutGroup.children.map((c) => {
              const isActive = c === active
              const count = badgeCount(c)
              return (
                <Link
                  key={c.to}
                  to={c.to}
                  role="menuitem"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => setFlyout(null)}
                  className={`flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium ${isActive ? 'bg-slate-700 text-white' : 'text-slate-300 hover:bg-slate-800 hover:text-white'}`}
                >
                  <Icon name={c.icon} className="h-4 w-4 opacity-80" />
                  <span className="truncate">{c.label}</span>
                  {count > 0 && <span className="ml-auto h-2.5 w-2.5 rounded-full bg-blue-500" aria-hidden="true" />}
                </Link>
              )
            })}
          </div>
        </div>
      )}

      {/* With the collapsed menu always showing on phones, the page starts after it. */}
      <div className={`flex min-w-0 flex-1 flex-col ${collapsed ? 'pl-14 md:pl-0' : ''}`}>
        {/* Top bar: menu button (phones, expanded menu) and the bells */}
        <header className="app-topbar flex items-center gap-3 border-b border-slate-200 bg-white px-4 py-2 md:px-8">
          {!collapsed && (
            <button type="button" onClick={() => setMenuOpen(true)} className="rounded-md border border-slate-300 px-3 py-1 text-sm md:hidden">
              <span className="flex items-center gap-1.5">
                <Icon name="menu" /> Menu
              </span>
            </button>
          )}
          <span className="truncate font-semibold md:hidden">Belfast Mini Mills</span>
          <div className="ml-auto flex items-center gap-2">
            {isSupabaseConfigured && <LiveIndicator />}
            {isSupabaseConfigured && can('timers') && <TimerBar />}
            {isSupabaseConfigured && can('notifications.bell') && <NotificationsBell />}
            {isSupabaseConfigured && can('alerts.bell') && <AlertsBell />}
          </div>
        </header>
        {isSupabaseConfigured && canAny(['notices.closures', 'notices.closures.post']) && <ClosureBanner />}
        {isSupabaseConfigured && can('notices.banner') && <UrgentBanner />}
        {isSupabaseConfigured && can('orders.board.new_order_banner') && <NewOrderBanner />}
        {isSupabaseConfigured && can('alerts.popups') && <NotificationPrompt />}

        {!isSupabaseConfigured && (
          <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900">
            The app is not connected to the database. Copy <code>.env.example</code> to <code>.env.local</code> and enter your Supabase details (see the
            README).
          </div>
        )}

        <main className="min-w-0 flex-1 overflow-y-auto p-4 md:p-8">
          <Breadcrumbs />
          <Outlet />
        </main>
      </div>
      {isSupabaseConfigured && can('chat.float') && <FloatingChat />}
    </div>
  )
  // Alerts need the database; without it the app still opens and shows a warning.
  return isSupabaseConfigured ? <AlertsProvider>{page}</AlertsProvider> : page
}
