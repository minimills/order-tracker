// @permission-scope chat
// @live-exempt only passes the open conversation around; reads no data
import { createContext, useContext, type ReactNode } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'

/**
 * Where chat links go. On the Chat page they change the address (/chat/<id>);
 * in the floating chat window they open the conversation inside the window and
 * leave the page underneath alone.
 */
export type ChatNav = {
  mode: 'page' | 'float'
  /** Open a conversation (null = the list), optionally scrolled to one message. */
  open: (id: string | null, message?: string | null) => void
  /** The message to scroll to (float mode; the page uses ?m= in the address). */
  focus: string | null
}

const Ctx = createContext<ChatNav | null>(null)

export function ChatNavProvider({ value, children }: { value: ChatNav; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

/** The chat navigation of the window this is in (the page by default). */
export function useChatNav(): ChatNav {
  const ctx = useContext(Ctx)
  const navigate = useNavigate()
  const [params] = useSearchParams()
  if (ctx) return ctx
  return {
    mode: 'page',
    open: (id, message) => navigate(id ? `/chat/${id}${message ? `?m=${message}` : ''}` : '/chat'),
    focus: params.get('m'),
  }
}

/** A link to a conversation that stays inside the floating window when it is in one. */
export function ChatOpenLink({
  conversation,
  message,
  className,
  onClick,
  children,
  ...rest
}: {
  conversation: string | null
  message?: string | null
  className?: string
  onClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void
  children: ReactNode
} & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'onClick'>) {
  const nav = useChatNav()
  const to = conversation ? `/chat/${conversation}${message ? `?m=${message}` : ''}` : '/chat'
  return (
    <Link
      {...rest}
      to={to}
      className={className}
      onClick={(e) => {
        onClick?.(e)
        if (nav.mode === 'float' && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
          e.preventDefault()
          nav.open(conversation, message ?? null)
        }
      }}
    >
      {children}
    </Link>
  )
}
