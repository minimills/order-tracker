import { Children, Fragment, isValidElement, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { fold, matchOptions } from '../lib/searchSelect'

/**
 * THE dropdown of the app (replaces every <select>): a box people type in to
 * narrow the list, keyboard friendly (↑ ↓ Home End, Enter to choose, Escape
 * to close). It is written like a <select>, with <option> and <optgroup>
 * children, and calls onChange with { target: { value } }, so changing a
 * <select> into a <SearchSelect> needs nothing else.
 *
 * Only where adding a value makes sense, pass `onCreate`: a "Create “…”" row
 * then appears for typed text that is not in the list. Everywhere else people
 * must choose from the list.
 */

export type SearchSelectChange = { target: { value: string }; currentTarget: { value: string } }

type Opt = { value: string; label: string; disabled: boolean; group: string | null; search: string; hint: string; found: boolean }

export type SearchSelectProps = {
  value: string | number | null | undefined
  onChange?: (e: SearchSelectChange) => void
  children?: ReactNode
  className?: string
  id?: string
  disabled?: boolean
  title?: string
  placeholder?: string
  'aria-label'?: string
  'aria-describedby'?: string
  /** Not used (kept so a <select size> can be changed without edits). */
  size?: number
  /** Adds a "Create “typed text”" row; may return the value to choose (else the typed text is chosen). */
  onCreate?: (text: string) => void | string | null | undefined | Promise<void | string | null | undefined>
  /** Words before the typed text on the create row (default "Create"). */
  createLabel?: string
  /**
   * The list is searched by the caller (for example on the server): called
   * with the typed text on every change. Options marked data-found (what the
   * search returned) are shown as given; the others (fixed choices such as
   * "Not known", or the one already chosen) are narrowed here as usual.
   * Used by ContactPicker.
   */
  onSearch?: (text: string) => void
  /** With onSearch: the caller is still searching. */
  searching?: boolean
}

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children)
  return ''
}

/** The options shown for what was typed (found ones always, with a search of the caller's own). */
function narrow(options: Opt[], query: string, searched: boolean): Opt[] {
  if (!searched) return matchOptions(options, query)
  const local = new Set(matchOptions(options.filter((o) => !o.found), query))
  return options.filter((o) => o.found || local.has(o))
}

/** The <option>s inside (also inside <optgroup>s, fragments and lists). */
function readOptions(children: ReactNode, group: string | null = null, out: Opt[] = []): Opt[] {
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return
    const props = child.props as { value?: unknown; children?: ReactNode; disabled?: boolean; label?: string; 'data-search'?: string; 'data-hint'?: string; 'data-found'?: boolean }
    if (child.type === 'option') {
      const label = textOf(props.children)
      out.push({
        value: props.value === undefined ? label : String(props.value),
        label,
        disabled: !!props.disabled,
        group,
        // Extra words that find this option (data-search) and a grey second line (data-hint).
        search: props['data-search'] ?? '',
        hint: props['data-hint'] ?? '',
        // With onSearch: found by the caller's search, so shown as given (data-found).
        found: !!props['data-found'],
      })
    } else if (child.type === 'optgroup') readOptions(props.children, props.label ?? null, out)
    else if (child.type === Fragment) readOptions(props.children, group, out)
  })
  return out
}

const LIST_MAX = 18 * 16

export default function SearchSelect({
  value,
  onChange,
  children,
  className = '',
  id,
  disabled,
  title,
  placeholder,
  onCreate,
  createLabel = 'Create',
  onSearch,
  searching,
  'aria-label': ariaLabel,
  'aria-describedby': describedBy,
}: SearchSelectProps) {
  const options = useMemo(() => readOptions(children), [children])
  const current = String(value ?? '')
  // Like a <select>: a value that is not in the list shows the first option.
  const selected = options.find((o) => o.value === current) ?? options[0] ?? null
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [busy, setBusy] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxHeight: number; above: boolean } | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const listId = useId()

  const shown = useMemo(() => narrow(options, open ? query : '', !!onSearch), [options, query, open, onSearch])
  const typed = query.trim()
  const canCreate = !!onCreate && typed !== '' && !options.some((o) => fold(o.label.trim()) === fold(typed))
  const rows = shown.length + (canCreate ? 1 : 0)

  const place = () => {
    const el = inputRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const below = window.innerHeight - r.bottom - 8
    const aboveSpace = r.top - 8
    const above = below < 160 && aboveSpace > below
    const maxHeight = Math.max(120, Math.min(LIST_MAX, above ? aboveSpace : below))
    const width = Math.min(Math.max(r.width, 192), window.innerWidth - 16)
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8))
    setPos({ top: above ? r.top - 4 : r.bottom + 4, left, width, maxHeight, above })
  }

  useLayoutEffect(() => {
    if (!open) return
    place()
    const onMove = () => place()
    window.addEventListener('resize', onMove)
    window.addEventListener('scroll', onMove, true)
    return () => {
      window.removeEventListener('resize', onMove)
      window.removeEventListener('scroll', onMove, true)
    }
  }, [open])

  // Keep the highlighted row in view.
  useEffect(() => {
    if (!open) return
    listRef.current?.querySelector<HTMLElement>(`[data-row="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active, open])

  const firstEnabled = (list: Opt[], from = 0, step = 1) => {
    for (let i = from; i >= 0 && i < list.length; i += step) if (!list[i].disabled) return i
    return -1
  }

  function openList() {
    if (disabled || open) return
    setQuery('')
    onSearch?.('')
    const i = options.findIndex((o) => o === selected)
    setActive(i >= 0 ? i : Math.max(0, firstEnabled(options)))
    setOpen(true)
  }

  function close() {
    setOpen(false)
    setQuery('')
  }

  function choose(v: string) {
    close()
    if (v !== current) onChange?.({ target: { value: v }, currentTarget: { value: v } })
  }

  async function create() {
    if (!onCreate || !typed || busy) return
    setBusy(true)
    try {
      const made = await onCreate(typed)
      close()
      if (made !== undefined && made !== null && String(made) !== current) {
        const v = String(made)
        onChange?.({ target: { value: v }, currentTarget: { value: v } })
      }
    } finally {
      setBusy(false)
    }
  }

  function pick(index: number) {
    if (index < shown.length) {
      const o = shown[index]
      if (o && !o.disabled) choose(o.value)
    } else if (canCreate) void create()
  }

  function move(step: number, fromEdge?: 'start' | 'end') {
    if (!rows) return
    let i = fromEdge === 'start' ? -1 : fromEdge === 'end' ? rows : active
    for (let n = 0; n < rows; n++) {
      i = (i + step + rows) % rows
      if (i >= shown.length || !shown[i].disabled) break
    }
    setActive(i)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (disabled) return
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || (e.key === 'Enter' && e.altKey)) {
        e.preventDefault()
        openList()
      }
      return
    }
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        move(1)
        break
      case 'ArrowUp':
        e.preventDefault()
        move(-1)
        break
      case 'Home':
        if (!query) {
          e.preventDefault()
          move(1, 'start')
        }
        break
      case 'End':
        if (!query) {
          e.preventDefault()
          move(-1, 'end')
        }
        break
      case 'Enter':
        e.preventDefault()
        pick(active)
        break
      case 'Escape':
        // Closes the list only, not the window the box is in.
        e.preventDefault()
        e.stopPropagation()
        e.nativeEvent.stopImmediatePropagation()
        close()
        break
      case 'Tab':
        close()
        break
    }
  }

  const showsPlaceholder = !open && (!selected || selected.value === '')
  const inputValue = open ? query : showsPlaceholder ? '' : (selected?.label ?? '')
  const activeId = open && rows ? `${listId}-${active}` : undefined

  return (
    <>
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        aria-busy={busy || undefined}
        autoComplete="off"
        spellCheck={false}
        title={title ?? (selected && !open ? selected.label : undefined)}
        disabled={disabled}
        className={`search-select ${className}`}
        value={inputValue}
        placeholder={open ? (selected?.label || 'Type to search…') : showsPlaceholder ? (selected?.label ?? placeholder ?? '') : placeholder}
        onChange={(e) => {
          if (!open) openList()
          setQuery(e.target.value)
          onSearch?.(e.target.value)
          setActive(Math.max(0, firstEnabled(narrow(options, e.target.value, !!onSearch))))
        }}
        onMouseDown={() => !open && openList()}
        onKeyDown={onKeyDown}
        onBlur={close}
      />
      {open &&
        pos &&
        createPortal(
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label={ariaLabel}
            className="search-select-list fixed z-[80] overflow-y-auto rounded-md border border-slate-300 bg-white py-1 text-sm text-slate-900 shadow-lg"
            style={{ left: pos.left, width: pos.width, maxHeight: pos.maxHeight, ...(pos.above ? { bottom: window.innerHeight - pos.top } : { top: pos.top }) }}
            // Keeps the focus in the box while choosing with the mouse.
            onMouseDown={(e) => e.preventDefault()}
          >
            {shown.map((o, i) => {
              const header = o.group && o.group !== shown[i - 1]?.group ? o.group : null
              return (
                <Fragment key={`${o.group ?? ''}|${o.value}|${i}`}>
                  {header && (
                    <li role="presentation" className="px-3 pt-2 pb-1 text-xs font-semibold text-slate-500">
                      {header}
                    </li>
                  )}
                  <li
                    id={`${listId}-${i}`}
                    data-row={i}
                    role="option"
                    aria-selected={o.value === selected?.value}
                    aria-disabled={o.disabled || undefined}
                    onMouseEnter={() => !o.disabled && setActive(i)}
                    onClick={() => pick(i)}
                    className={`cursor-pointer px-3 py-1.5 ${o.group ? 'pl-5' : ''} ${o.disabled ? 'cursor-default text-slate-400' : ''} ${
                      i === active ? 'bg-slate-100' : ''
                    } ${o.value === selected?.value ? 'font-semibold' : ''} ${o.value === '' ? 'text-slate-500' : ''}`}
                  >
                    {o.label || ' '}
                    {o.hint && <span className="block text-xs font-normal text-slate-500">{o.hint}</span>}
                  </li>
                </Fragment>
              )
            })}
            {!shown.length && !canCreate && (
              <li role="presentation" className="px-3 py-1.5 text-slate-500">
                {searching ? 'Searching…' : 'No matches.'}
              </li>
            )}
            {canCreate && (
              <li
                id={`${listId}-${shown.length}`}
                data-row={shown.length}
                role="option"
                aria-selected={false}
                onMouseEnter={() => setActive(shown.length)}
                onClick={() => pick(shown.length)}
                className={`cursor-pointer border-t border-slate-100 px-3 py-1.5 text-blue-700 ${active === shown.length ? 'bg-slate-100' : ''}`}
              >
                {busy ? 'Creating…' : `${createLabel} “${typed}”`}
              </li>
            )}
          </ul>,
          document.body,
        )}
    </>
  )
}
