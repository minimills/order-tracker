import Highlight from '@tiptap/extension-highlight'
import TaskItem from '@tiptap/extension-task-item'
import TaskList from '@tiptap/extension-task-list'
import { EditorContent, useEditor, useEditorState } from '@tiptap/react'
import { Color, FontFamily, FontSize, TextStyle } from '@tiptap/extension-text-style'
import StarterKit from '@tiptap/starter-kit'
import { useEffect, useId, useRef, useState } from 'react'
import { normalizeHex } from '../lib/colour'
import { askText } from '../lib/confirm'
import { cleanRichText, FONT_FAMILIES, FONT_SIZES, HIGHLIGHT_COLOURS, isEmptyRichText, safeLink, TEXT_COLOURS } from '../lib/richText'
import { CustomColourButton } from './colour/CustomColour'
import type { RichTextEditorProps } from './RichTextEditor'
import SearchSelect from './SearchSelect'

const toolbarButton = (active: boolean) =>
  `min-w-8 rounded px-2 py-1 text-sm ${active ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'} disabled:opacity-50`

/**
 * THE editor for every longer piece of text in the app (loaded only when a
 * note box is shown): bold, italic, underline, strikethrough, font, size,
 * text colour, highlight, headings, bullet / numbered / checkbox lists,
 * links and Clear Formatting. Everything it gives back is
 * cleaned by cleanRichText (src/lib/richText.ts).
 */
/* @layout-helper */
export default function RichTextEditorImpl({ value, onChange, onBlur, disabled = false, placeholder, minHeight = '6rem', label, onSubmit, onReady }: RichTextEditorProps) {
  // The latest "send" action (the editor is made once, so it reads it through a ref).
  const submitRef = useRef(onSubmit)
  const changeRef = useRef(onChange)
  const blurRef = useRef(onBlur)
  useEffect(() => {
    submitRef.current = onSubmit
    changeRef.current = onChange
    blurRef.current = onBlur
  }, [onSubmit, onChange, onBlur])
  // The formatting toolbar is hidden until the person asks for it (small "Aa" button), so note boxes stay compact.
  const [showTools, setShowTools] = useState(false)
  const toolbarId = useId()
  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [2, 3] },
        codeBlock: false,
        code: false,
        blockquote: false,
        horizontalRule: false,
        link: {
          openOnClick: false,
          autolink: true,
          defaultProtocol: 'https',
          protocols: ['http', 'https', 'mailto', 'tel'],
          isAllowedUri: (url) => safeLink(url) !== null,
          HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' },
        },
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      TextStyle,
      FontFamily,
      FontSize,
      Color,
      Highlight.configure({ multicolor: true }),
    ],
    content: cleanRichText(value),
    editable: !disabled,
    editorProps: {
      attributes: {
        class: `rich-text min-w-0 py-2 pl-3 text-sm focus:outline-none ${disabled ? 'pr-3' : 'pr-10'}`,
        style: `min-height: ${minHeight}`,
        'aria-label': label ?? 'Notes',
        'aria-multiline': 'true',
      },
      handleKeyDown: (_view, event) => {
        if (submitRef.current && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          submitRef.current()
          return true
        }
        return false
      },
    },
    onUpdate: ({ editor: e }) => {
      const html = e.getHTML()
      changeRef.current(isEmptyRichText(html) ? '' : cleanRichText(html))
    },
    onBlur: () => blurRef.current?.(),
  })

  useEffect(() => {
    if (!editor || !onReady) return
    onReady({
      replaceBeforeCursor: (remove, text) => {
        const to = editor.state.selection.from
        editor.chain().focus().deleteRange({ from: Math.max(1, to - remove), to }).insertContent(text).run()
      },
      setContent: (html) => editor.commands.setContent(cleanRichText(html)),
      focus: () => editor.commands.focus('end'),
      insertText: (text) => {
        editor.chain().focus().insertContent(text).run()
      },
    })
  }, [editor, onReady])

  useEffect(() => {
    editor?.setEditable(!disabled)
  }, [editor, disabled])

  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e?.isActive('bold') ?? false,
      italic: e?.isActive('italic') ?? false,
      underline: e?.isActive('underline') ?? false,
      strike: e?.isActive('strike') ?? false,
      link: e?.isActive('link') ?? false,
      bullet: e?.isActive('bulletList') ?? false,
      ordered: e?.isActive('orderedList') ?? false,
      task: e?.isActive('taskList') ?? false,
      h2: e?.isActive('heading', { level: 2 }) ?? false,
      h3: e?.isActive('heading', { level: 3 }) ?? false,
      empty: e?.isEmpty ?? true,
      font: ((e?.getAttributes('textStyle').fontFamily as string | undefined) ?? '').replace(/["']/g, ''),
      size: (e?.getAttributes('textStyle').fontSize as string | undefined) ?? '',
      colour: (e?.getAttributes('textStyle').color as string | undefined) ?? '',
      highlight: e?.isActive('highlight') ? ((e.getAttributes('highlight').color as string | undefined) ?? '#fef08a') : '',
    }),
  })

  if (!editor) return null
  const fontValue = FONT_FAMILIES.find((f) => f.value && f.value.toLowerCase().replace(/\s/g, '') === (state?.font ?? '').toLowerCase().replace(/\s/g, ''))?.value ?? ''
  const setFont = (v: string) => (v ? editor.chain().focus().setFontFamily(v).run() : editor.chain().focus().unsetFontFamily().run())
  const setSize = (v: string) => (v ? editor.chain().focus().setFontSize(v).run() : editor.chain().focus().unsetFontSize().run())
  const setColour = (hex: string | null) => (hex ? editor.chain().focus().setColor(hex).run() : editor.chain().focus().unsetColor().run())
  const setHighlight = (hex: string | null) => (hex ? editor.chain().focus().setHighlight({ color: hex }).run() : editor.chain().focus().unsetHighlight().run())
  const clearFormatting = () => editor.chain().focus().unsetAllMarks().clearNodes().run()
  // Mouse: act on mouse down so the text keeps its selection. Keyboard (Enter / Space
  // on a focused button, detail 0): act on click.
  const run = (fn: () => void) => pressProps(fn)
  const editLink = async () => {
    const current = (editor.getAttributes('link').href as string | undefined) ?? ''
    const typed = await askText('Link address (leave empty to remove the link)', { initial: current, label: 'Link address', confirmLabel: current ? 'Save Changes' : 'Add Link' })
    const chain = editor.chain().focus().extendMarkRange('link')
    if (!typed) {
      chain.unsetLink().run()
      return
    }
    const href = safeLink(/^[a-z]+:/i.test(typed) || typed.startsWith('#') ? typed : typed.includes('@') && !typed.includes('/') ? `mailto:${typed}` : `https://${typed}`)
    if (!href) return
    if (editor.state.selection.empty && !current) chain.insertContent({ type: 'text', text: typed, marks: [{ type: 'link', attrs: { href } }] }).run()
    else chain.setLink({ href }).run()
  }
  const sep = <span className="mx-0.5 w-px self-stretch bg-slate-200" aria-hidden="true" />

  return (
    <div className={`relative rounded-md border border-slate-300 bg-white focus-within:border-slate-500 ${disabled ? 'bg-slate-50' : ''}`}>
      {!disabled && (
        <button
          type="button"
          title={showTools ? 'Hide formatting' : 'Show formatting'}
          aria-label={showTools ? 'Hide formatting' : 'Show formatting'}
          aria-expanded={showTools}
          aria-controls={toolbarId}
          className={`absolute top-1 right-1 z-10 rounded px-1.5 py-0.5 text-xs font-semibold print:hidden ${showTools ? 'bg-slate-900 text-white' : 'text-slate-500 hover:bg-slate-100 hover:text-slate-800'}`}
          {...pressProps((byKey) => {
            // Opened from the keyboard: move to the first toolbar control so the person can carry on with Tab.
            if (byKey && !showTools) requestAnimationFrame(() => document.getElementById(toolbarId)?.querySelector<HTMLElement>('button, input')?.focus())
            setShowTools((v) => !v)
          })}
        >
          Aa
        </button>
      )}
      {!disabled && showTools && (
        <div id={toolbarId} className="flex flex-wrap gap-1 border-b border-slate-200 py-1 pr-10 pl-1" role="toolbar" aria-label="Formatting">
          <button type="button" title="Bold (Ctrl+B)" aria-label="Bold" aria-pressed={state?.bold} className={`${toolbarButton(!!state?.bold)} font-bold`} {...run(() => editor.chain().focus().toggleBold().run())}>
            B
          </button>
          <button type="button" title="Italic (Ctrl+I)" aria-label="Italic" aria-pressed={state?.italic} className={`${toolbarButton(!!state?.italic)} italic`} {...run(() => editor.chain().focus().toggleItalic().run())}>
            I
          </button>
          <button type="button" title="Underline (Ctrl+U)" aria-label="Underline" aria-pressed={state?.underline} className={`${toolbarButton(!!state?.underline)} underline`} {...run(() => editor.chain().focus().toggleUnderline().run())}>
            U
          </button>
          <button type="button" title="Strikethrough (Ctrl+Shift+S)" aria-label="Strikethrough" aria-pressed={state?.strike} className={`${toolbarButton(!!state?.strike)} line-through`} {...run(() => editor.chain().focus().toggleStrike().run())}>
            S
          </button>
          {sep}
          <SearchSelect aria-label="Font" title="Font" className="w-36 rounded border border-slate-200 bg-white px-2 py-1 text-sm" value={fontValue} onChange={(e) => setFont(e.target.value)}>
            {FONT_FAMILIES.map((f) => (
              <option key={f.label} value={f.value}>
                {f.label}
              </option>
            ))}
          </SearchSelect>
          <SearchSelect aria-label="Text size" title="Text size" className="w-28 rounded border border-slate-200 bg-white px-2 py-1 text-sm" value={state?.size ?? ''} onChange={(e) => setSize(e.target.value)}>
            {FONT_SIZES.map((f) => (
              <option key={f.label} value={f.value}>
                {f.label}
              </option>
            ))}
          </SearchSelect>
          <ColourMenu kind="text" value={state?.colour ?? ''} presets={TEXT_COLOURS} onPick={setColour} />
          <ColourMenu kind="highlight" value={state?.highlight ?? ''} presets={HIGHLIGHT_COLOURS} onPick={setHighlight} />
          {sep}
          <button type="button" title="Heading" aria-pressed={state?.h2} className={`${toolbarButton(!!state?.h2)} font-semibold`} {...run(() => editor.chain().focus().toggleHeading({ level: 2 }).run())}>
            Heading
          </button>
          <button type="button" title="Subheading" aria-pressed={state?.h3} className={toolbarButton(!!state?.h3)} {...run(() => editor.chain().focus().toggleHeading({ level: 3 }).run())}>
            Subheading
          </button>
          {sep}
          <button type="button" title="Bullet list" aria-pressed={state?.bullet} className={toolbarButton(!!state?.bullet)} {...run(() => editor.chain().focus().toggleBulletList().run())}>
            Bullets
          </button>
          <button type="button" title="Numbered list" aria-pressed={state?.ordered} className={toolbarButton(!!state?.ordered)} {...run(() => editor.chain().focus().toggleOrderedList().run())}>
            Numbers
          </button>
          <button type="button" title="Checkbox list" aria-pressed={state?.task} className={toolbarButton(!!state?.task)} {...run(() => editor.chain().focus().toggleTaskList().run())}>
            Checklist
          </button>
          {sep}
          <button type="button" title="Add or change a link" aria-pressed={state?.link} className={toolbarButton(!!state?.link)} {...run(() => void editLink())}>
            Link
          </button>
          {sep}
          <button type="button" title="Clear formatting (keeps the text)" className={toolbarButton(false)} {...run(clearFormatting)}>
            Clear Formatting
          </button>
        </div>
      )}
      <div className="relative">
        {state?.empty && placeholder && (
          <div className="pointer-events-none absolute top-2 left-3 text-sm text-slate-400">{placeholder}</div>
        )}
        <EditorContent editor={editor} />
      </div>
    </div>
  )
}

/**
 * Text colour or highlight: a button showing the current colour that opens a
 * small panel with preset colours, "+" for any colour (the shared colour
 * picker) and "Default" / "No Highlight".
 */
/* @layout-helper */
function ColourMenu({ kind, value, presets, onPick }: { kind: 'text' | 'highlight'; value: string; presets: string[]; onPick: (hex: string | null) => void }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const label = kind === 'text' ? 'Text colour' : 'Highlight colour'
  const current = value ? normalizeHex(value) : null
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => {
      // The colour picker window is outside this panel; it closes the panel itself after a choice.
      if (!ref.current?.contains(e.target as Node) && !(e.target as Element).closest?.('[data-colour-picker]')) setOpen(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[data-colour-picker]')) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', key)
    }
  }, [open])
  const pick = (hex: string | null) => {
    onPick(hex)
    setOpen(false)
  }
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        title={label}
        aria-label={label}
        aria-haspopup="true"
        aria-expanded={open}
        className={`${toolbarButton(open)} flex items-center gap-1`}
        {...pressProps(() => setOpen((o) => !o))}
      >
        <span className={kind === 'text' ? 'font-semibold' : 'rounded px-0.5'} style={kind === 'text' ? { color: current ?? undefined } : { backgroundColor: current ?? '#fef08a' }}>
          A
        </span>
        <span className="h-1 w-3 rounded-sm border border-slate-300" style={{ backgroundColor: current ?? (kind === 'text' ? '#0f172a' : 'transparent') }} aria-hidden="true" />
      </button>
      {open && (
        <div className="absolute top-full left-0 z-30 mt-1 w-56 rounded-md border border-slate-200 bg-white p-2 shadow-lg" role="group" aria-label={label}>
          <div className="flex flex-wrap items-center gap-1.5">
            {presets.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`${label} ${c}`}
                aria-pressed={current === normalizeHex(c)}
                title={c}
                className={`h-7 w-7 rounded-full border border-slate-300 ${current === normalizeHex(c) ? 'ring-2 ring-slate-900 ring-offset-2' : ''}`}
                style={{ backgroundColor: c }}
                {...pressProps(() => pick(c))}
              />
            ))}
            <CustomColourButton value={current} presets={presets} label={label} onChange={(hex) => pick(hex)} />
          </div>
          <button type="button" className="mt-2 w-full rounded px-2 py-1 text-left text-sm hover:bg-slate-100" {...pressProps(() => pick(null))}>
            {kind === 'text' ? 'Default Colour' : 'No Highlight'}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * Button handlers that work with the mouse and the keyboard: the mouse acts on
 * mouse down (so the editor keeps its text selection), the keyboard (Enter /
 * Space, which only fire a click) acts on click. `byKey` tells which one.
 */
function pressProps(fn: (byKey: boolean) => void) {
  return {
    onMouseDown: (ev: React.MouseEvent) => {
      ev.preventDefault()
      fn(false)
    },
    onClick: (ev: React.MouseEvent) => {
      if (ev.detail === 0) fn(true)
    },
  }
}
