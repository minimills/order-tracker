// @permission-scope chat.float
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../Can'
import Icon from '../Icon'
import ChatList from './ChatList'
import Conversation from './Conversation'
import { useAuth } from '../../lib/auth'
import { refreshChatUnread, useChatUnread, usePresence, type ConversationRow } from '../../lib/chat'
import { ChatNavProvider, type ChatNav } from '../../lib/chatNav'
import { friendlyError } from '../../lib/format'
import { useLiveReload, useLiveVersion } from '../../lib/live'
import { CHAT_FLOAT_DEFAULT, usePreferences, type ChatFloat } from '../../lib/preferences'
import { supabase } from '../../lib/supabase'

/** Size of the round button (px, for keeping it on screen while dragging). */
const BUTTON = 56
const MARGIN = 8

/** Keep the button inside the window (x / y = distance from the right / bottom edge). */
function clampPos(x: number, y: number) {
  const maxX = Math.max(MARGIN, window.innerWidth - BUTTON - MARGIN)
  const maxY = Math.max(MARGIN, window.innerHeight - BUTTON - MARGIN)
  return { x: Math.round(Math.min(Math.max(x, MARGIN), maxX)), y: Math.round(Math.min(Math.max(y, MARGIN), maxY)) }
}

const isPhone = () => typeof window !== 'undefined' && !window.matchMedia('(min-width: 48rem)').matches

/**
 * The floating chat: a round button with the unread count on every page
 * (drag it anywhere; the place is remembered per person) that opens a small
 * chat window over the page: the conversation list, or one conversation.
 * Expand opens the full Chat page. On phones the window fills the screen.
 */
export default function FloatingChat() {
  const { chatFloat, setLook, loaded: prefsLoaded } = usePreferences()
  const location = useLocation()
  const onChatPage = location.pathname === '/chat' || location.pathname.startsWith('/chat/')
  if (!chatFloat.enabled || onChatPage || !prefsLoaded) return null
  return <FloatingChatInner state={chatFloat} save={(p) => void setLook({ chatFloat: p })} />
}

function FloatingChatInner({ state, save }: { state: ChatFloat; save: (p: ChatFloat) => void }) {
  const navigate = useNavigate()
  const { session } = useAuth()
  const me = session?.user.email?.toLowerCase() ?? ''
  const unread = useChatUnread(true)
  const [pos, setPos] = useState(() => (typeof window === 'undefined' ? { x: state.x, y: state.y } : clampPos(state.x, state.y)))
  const [focus, setFocus] = useState<string | null>(null)
  const drag = useRef<{ startX: number; startY: number; baseX: number; baseY: number; moved: boolean; id: number } | null>(null)
  const latest = useRef(state)
  useEffect(() => {
    latest.current = state
  }, [state])
  const update = useCallback((patch: Partial<ChatFloat>) => save({ ...CHAT_FLOAT_DEFAULT, ...latest.current, ...patch }), [save])

  // Follow a change made in another window.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect
    setPos(clampPos(state.x, state.y))
  }, [state.x, state.y])
  // Keep the button on screen when the window gets smaller.
  useEffect(() => {
    const onResize = () => setPos((p) => clampPos(p.x, p.y))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return
    drag.current = { startX: e.clientX, startY: e.clientY, baseX: pos.x, baseY: pos.y, moved: false, id: e.pointerId }
  }
  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY
    if (!d.moved && Math.hypot(dx, dy) < 5) return
    if (!d.moved) e.currentTarget.setPointerCapture(e.pointerId)
    d.moved = true
    setPos(clampPos(d.baseX - dx, d.baseY - dy))
  }
  const onPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = drag.current
    drag.current = null
    if (!d || d.id !== e.pointerId) return
    if (d.moved) {
      const p = clampPos(d.baseX - (e.clientX - d.startX), d.baseY - (e.clientY - d.startY))
      setPos(p)
      update(p)
    } else {
      update({ open: !latest.current.open })
    }
  }
  const onKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    // Move the button with the arrow keys (keyboard users).
    const step = e.shiftKey ? 48 : 16
    const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }
    const m = moves[e.key]
    if (!m) return
    e.preventDefault()
    const p = clampPos(pos.x + m[0], pos.y + m[1])
    setPos(p)
    update(p)
  }

  const nav: ChatNav = useMemo(
    () => ({
      mode: 'float',
      focus,
      open: (id, message) => {
        setFocus(message ?? null)
        update({ conversation: id, open: true })
      },
    }),
    [focus, update],
  )

  const open = state.open
  // The window sits above the button, on the side of the screen the button is on.
  const phone = isPhone()
  const onRight = pos.x + BUTTON / 2 < window.innerWidth / 2
  const fromBottom = Math.min(pos.y + BUTTON + MARGIN, Math.max(MARGIN, window.innerHeight - 320))
  const windowStyle: React.CSSProperties = phone
    ? {}
    : {
        bottom: fromBottom,
        maxHeight: `calc(100dvh - ${fromBottom + MARGIN}px)`,
        ...(onRight ? { right: Math.max(MARGIN, pos.x) } : { left: Math.max(MARGIN, window.innerWidth - pos.x - BUTTON) }),
      }

  return (
    <Can permission="chat.float">
      {open && (
        <ChatNavProvider value={nav}>
          <ChatWindow
            phone={phone}
            style={windowStyle}
            me={me}
            conversation={state.conversation ?? null}
            onClose={() => update({ open: false })}
            onHide={() => update({ enabled: false, open: false })}
            onExpand={() => {
              const id = state.conversation
              update({ open: false })
              navigate(id ? `/chat/${id}` : '/chat')
            }}
          />
        </ChatNavProvider>
      )}
      {!(open && phone) && (
        <button
          type="button"
          className="fixed z-40 flex touch-none items-center justify-center rounded-full bg-blue-700 text-white shadow-lg ring-2 ring-white hover:bg-blue-800 focus-visible:ring-4 focus-visible:ring-blue-300 print:hidden"
          style={{ right: pos.x, bottom: pos.y, width: BUTTON, height: BUTTON }}
          aria-label={`${open ? 'Close' : 'Open'} chat${unread ? `, ${unread} unread` : ''}. Drag or use the arrow keys to move it.`}
          aria-expanded={open}
          title="Chat (drag to move)"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => (drag.current = null)}
          onKeyDown={onKeyDown}
          onClick={(e) => {
            // Keyboard (Enter / Space) arrives as a click without a pointer press.
            if (e.detail === 0) update({ open: !latest.current.open })
          }}
        >
          <Icon name="chat" className="h-6 w-6" />
          {unread > 0 && (
            <span className="absolute -top-1 -right-1 min-w-5 rounded-full bg-red-600 px-1.5 text-center text-xs leading-5 font-semibold text-white ring-2 ring-white">
              {unread > 99 ? '99+' : unread}
            </span>
          )}
        </button>
      )}
    </Can>
  )
}

/** The small chat window: the list, or one conversation. */
function ChatWindow({
  phone,
  style,
  me,
  conversation,
  onClose,
  onHide,
  onExpand,
}: {
  phone: boolean
  style: React.CSSProperties
  me: string
  conversation: string | null
  onClose: () => void
  onHide: () => void
  onExpand: () => void
}) {
  const [rows, setRows] = useState<ConversationRow[]>([])
  const [loaded, setLoaded] = useState(false)
  const [hidden, setHidden] = useState(false)

  const load = useCallback(async () => {
    if (!supabase) return
    const { data, error } = await supabase.rpc('my_chat_conversations')
    if (error) {
      if (navigator.onLine) toast.error(friendlyError(error))
      return
    }
    setRows((data as ConversationRow[] | null) ?? [])
    setLoaded(true)
    void refreshChatUnread()
  }, [])
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    void load()
  }, [load])
  useLiveReload(['my_chat_conversations'], load)
  const settingsVersion = useLiveVersion(['chat_settings'])
  useEffect(() => {
    supabase
      ?.from('chat_settings')
      .select('hide_status')
      .maybeSingle()
      .then(({ data }) => setHidden(Boolean(data?.hide_status)))
  }, [settingsVersion])
  const presence = usePresence(true, me, hidden)

  // Escape closes the window (not when a dialog or a list inside it is open).
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
      if (box.current?.contains(document.activeElement)) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const current = rows.find((r) => r.id === conversation) ?? null
  const showConversation = !!conversation && (!!current || !loaded)

  return (
    <div
      ref={box}
      role="dialog"
      aria-label="Chat"
      className={`fixed z-40 flex flex-col overflow-hidden bg-white print:hidden ${
        phone ? 'inset-0' : 'h-[36rem] w-[min(24rem,calc(100vw-1rem))] rounded-xl border border-slate-200 shadow-2xl'
      }`}
      style={style}
    >
      <div className="flex items-center gap-1 border-b border-slate-200 bg-slate-50 px-2 py-1.5" style={phone ? { paddingTop: 'max(0.375rem, env(safe-area-inset-top))' } : undefined}>
        <span className="flex min-w-0 flex-1 items-center gap-1.5 px-1 text-sm font-semibold">
          <Icon name="chat" /> Chat
        </span>
        <Can permission="chat">
          <button type="button" className="rounded px-2 py-1 text-xs hover:bg-slate-200" onClick={onExpand} title="Open the full Chat page">
            Expand
          </button>
        </Can>
        <Can permission="chat.float">
          <button type="button" className="rounded px-2 py-1 text-xs hover:bg-slate-200" onClick={onHide} title="Remove the floating chat button from every page">
            Hide Button
          </button>
        </Can>
        <Can permission="chat.float">
          <button type="button" aria-label="Minimise chat" className="rounded px-2 py-0.5 text-lg leading-none hover:bg-slate-200" onClick={onClose}>
            ×
          </button>
        </Can>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {showConversation ? (
          <Conversation key={conversation} id={conversation!} row={current} me={me} presence={presence} onChanged={load} compact />
        ) : (
          <ChatList rows={rows} loaded={loaded} activeId={null} presence={presence} onChanged={load} compact />
        )}
      </div>
    </div>
  )
}
