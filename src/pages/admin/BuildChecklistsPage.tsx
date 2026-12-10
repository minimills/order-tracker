// @permission-scope admin.build_checklists
import { useCallback, useEffect, useMemo, useState, type DragEvent } from 'react'
import { toast } from 'sonner'
import AdminPageHeader from '../../components/admin/AdminPageHeader'
import { Field, Modal, buttonClass, inputClass, narrowInputClass, secondaryButtonClass } from '../../components/form'
import FilesPanel from '../../components/files/FilesPanel'
import { groupBySection } from '../../lib/checklists'
import { fetchAll } from '../../lib/fetchAll'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { askText } from '../../lib/confirm'
import SearchSelect from '../../components/SearchSelect'
import { useLiveReload } from '../../lib/live'
import { useRecordFiles, type StoredFile } from '../../lib/files'
import { applySummary, dueDaysText, FILE_TAGS, ITEM_KINDS, quantityText, type ApplyResult } from '../../lib/buildChecklists'
import { ACTION } from '../../lib/wording'

const BUILD_STEPS = [
  { step: 'fabrication', label: 'Fabrication' },
  { step: 'sandblasting', label: 'Sandblasting' },
  { step: 'powder_coating', label: 'Powder coating' },
  { step: 'assembly', label: 'Assembly' },
] as const

type TemplateItem = {
  id: string
  machine_type_id: string
  step: string
  section: string
  item_text: string
  sort_order: number
  archived: boolean
  parent_id: string | null
  kind: 'part' | 'task'
  quantity: number | null
  unit: string | null
  part_number: string | null
  material_notes: string | null
  due_days: number | null
  needs_signoff: boolean
}
const ITEM_COLUMNS = 'id, machine_type_id, step, section, item_text, sort_order, archived, parent_id, kind, quantity, unit, part_number, material_notes, due_days, needs_signoff'

const SUGGESTED_SECTIONS = ['Parts', 'Tasks', 'Frame', 'Electrical', 'Hardware']
const TAG_CHOICES = FILE_TAGS.map((t) => ({ value: t.value, label: t.label }))

/**
 * Build checklists: per machine type and step, the parts and tasks to build it
 * (with quantity, part number, material / finish, deadline, sign-off, sub-items,
 * reference pictures, drawings and 3D files). A machine's production card
 * copies the list of a stage when it arrives there; editing here never changes
 * cards already in that stage unless "Apply to Open Checklists" is used.
 */
export default function BuildChecklistsPage() {
  const [types, setTypes] = useState<{ id: string; name: string }[]>([])
  const [all, setAll] = useState<TemplateItem[]>([])
  const [list, setList] = useState<string>('') // machine type id
  const [step, setStep] = useState<string>('fabrication')
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [editing, setEditing] = useState<TemplateItem | null>(null)
  const [newSection, setNewSection] = useState('')
  const [newText, setNewText] = useState('')
  const [dragId, setDragId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [applying, setApplying] = useState(false)

  const load = useCallback(async () => {
    if (!supabase) return
    const [t, i] = await Promise.all([
      supabase.from('machine_types').select('id, name').eq('archived', false).order('name'),
      fetchAll<TemplateItem>(() => supabase!.from('build_checklist_items').select(ITEM_COLUMNS).order('sort_order').order('id')),
    ])
    if (t.error || i.error) toast.error(friendlyError(t.error ?? i.error))
    const ts = (t.data as { id: string; name: string }[]) ?? []
    setTypes(ts)
    setList((l) => l || ts[0]?.id || '')
    setAll(i.data)
    setLoading(false)
  }, [])
  useLiveReload(['build_checklist_items', 'machine_types'], load, { dirty: editing !== null })

  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  const typeId = list
  const typeName = types.find((t) => t.id === typeId)?.name ?? ''
  const stepLabel = BUILD_STEPS.find((s) => s.step === step)?.label ?? step
  const inList = useMemo(() => all.filter((i) => i.machine_type_id === typeId && i.step === step), [all, typeId, step])
  const tops = useMemo(() => inList.filter((i) => !i.parent_id), [inList])
  const kidsOf = useCallback((id: string) => inList.filter((i) => i.parent_id === id).sort((a, b) => a.sort_order - b.sort_order), [inList])
  const active = tops.filter((i) => !i.archived)
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const matches = (i: TemplateItem) => words.every((w) => `${i.section} ${i.item_text} ${i.part_number ?? ''} ${i.material_notes ?? ''}`.toLowerCase().includes(w))
  const visible = tops.filter((i) => (showArchived || !i.archived) && (matches(i) || kidsOf(i.id).some(matches)))
  const sections = groupBySection(visible)
  const sectionNames = [...new Set([...groupBySection(active).map((s) => s.section), ...SUGGESTED_SECTIONS])]
  const countFor = (id: string, st?: string) => all.filter((i) => i.machine_type_id === id && (!st || i.step === st) && !i.archived).length

  // Files of every item of this list, loaded once (counts on the rows, the editor's box).
  const itemFiles = useRecordFiles('build_checklist_item', inList.length ? inList.map((i) => i.id) : null)
  const filesOf = (id: string) => itemFiles.files.filter((f) => f.record_id === id)

  // ---- Saving -----------------------------------------------------------------
  async function saveOrder(ids: string[]) {
    if (!supabase) return
    const { error } = await supabase.rpc('reorder_build_checklist', { p_ids: ids })
    if (error) toast.error(friendlyError(error))
    load()
  }

  /** The whole list's order (sections in order, items in order, each item's sub-items after it). */
  function orderedIds(groups: { section: string; items: TemplateItem[] }[]) {
    return groups.flatMap((g) => g.items.flatMap((i) => [i.id, ...kidsOf(i.id).map((k) => k.id)]))
  }

  function moveItem(item: TemplateItem, dir: -1 | 1) {
    const groups = groupBySection(tops)
    if (item.parent_id) {
      const siblings = kidsOf(item.parent_id)
      const idx = siblings.findIndex((i) => i.id === item.id)
      const to = idx + dir
      if (to < 0 || to >= siblings.length) return
      ;[siblings[idx], siblings[to]] = [siblings[to], siblings[idx]]
      const order = groups.flatMap((g) => g.items.flatMap((i) => [i.id, ...(i.id === item.parent_id ? siblings : kidsOf(i.id)).map((k) => k.id)]))
      return saveOrder(order)
    }
    const g = groups.find((x) => x.section === item.section)!
    const idx = g.items.findIndex((i) => i.id === item.id)
    const to = idx + dir
    if (to < 0 || to >= g.items.length) return
    const items = [...g.items]
    ;[items[idx], items[to]] = [items[to], items[idx]]
    g.items = items
    saveOrder(orderedIds(groups))
  }

  function moveSection(section: string, dir: -1 | 1) {
    const groups = groupBySection(tops)
    const idx = groups.findIndex((g) => g.section === section)
    const to = idx + dir
    if (to < 0 || to >= groups.length) return
    ;[groups[idx], groups[to]] = [groups[to], groups[idx]]
    saveOrder(orderedIds(groups))
  }

  function dropOn(target: TemplateItem, e: DragEvent) {
    e.preventDefault()
    const dragged = tops.find((i) => i.id === dragId)
    setDragId(null)
    if (!dragged || dragged.id === target.id || dragged.section !== target.section) return
    const groups = groupBySection(tops)
    const g = groups.find((x) => x.section === target.section)!
    const without = g.items.filter((i) => i.id !== dragged.id)
    const at = without.findIndex((i) => i.id === target.id)
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const after = e.clientY > rect.top + rect.height / 2
    without.splice(after ? at + 1 : at, 0, dragged)
    g.items = without
    saveOrder(orderedIds(groups))
  }

  async function add() {
    if (!supabase || !typeId) return
    if (!newSection.trim()) return toast.error('Enter or select a section, for example Parts.')
    if (!newText.trim()) return toast.error('Type the item.')
    const max = Math.max(0, ...inList.map((i) => i.sort_order))
    const { data, error } = await supabase
      .from('build_checklist_items')
      .insert({ machine_type_id: typeId, step, section: newSection.trim(), item_text: newText.trim(), sort_order: max + 10 })
      .select(ITEM_COLUMNS)
      .single()
    if (error) return toast.error(friendlyError(error))
    setNewText('')
    toast.success('Item added. Use Edit to add its quantity, part number, pictures and files.')
    load()
    void data
  }

  async function addSubItem(parent: TemplateItem) {
    if (!supabase) return
    const text = await askText(`Add a sub-item to “${parent.item_text}”. It has its own completion on the card and counts in the item’s percentage.`, {
      label: 'Sub-item',
      confirmLabel: 'Add Sub-item',
    })
    if (!text?.trim()) return
    const max = Math.max(0, ...kidsOf(parent.id).map((k) => k.sort_order))
    const { error } = await supabase
      .from('build_checklist_items')
      .insert({ machine_type_id: parent.machine_type_id, step: parent.step, section: parent.section, item_text: text.trim(), parent_id: parent.id, sort_order: max + 10 })
    if (error) return toast.error(friendlyError(error))
    load()
  }

  async function setArchived(item: TemplateItem, archived: boolean) {
    if (!supabase) return
    const { error } = await supabase.from('build_checklist_items').update({ archived }).eq('id', item.id)
    if (error) return toast.error(friendlyError(error))
    toast.success(archived ? 'Archived. Cards arriving in this stage won’t include it.' : 'Restored.')
    load()
  }

  async function renameSection(section: string) {
    if (!supabase) return
    const name = await askText(`Enter a new name for the section “${section}”.`, { initial: section, label: 'Section name', confirmLabel: 'Rename Section' })
    if (!name || name === section) return
    const { error } = await supabase
      .from('build_checklist_items')
      .update({ section: name })
      .eq('section', section)
      .eq('machine_type_id', typeId)
      .eq('step', step)
      .is('parent_id', null)
    if (error) return toast.error(friendlyError(error))
    load()
  }

  const itemRow = (item: TemplateItem, index: number, siblings: TemplateItem[]) => {
    const sub = Boolean(item.parent_id)
    const kids = sub ? [] : kidsOf(item.id).filter((k) => showArchived || !k.archived)
    const qty = quantityText(item.quantity, item.unit)
    const nFiles = filesOf(item.id).length
    return (
      <li key={item.id}>
        <div
          draggable={!sub && !item.archived && !words.length}
          onDragStart={() => !sub && setDragId(item.id)}
          onDragEnd={() => setDragId(null)}
          onDragOver={(e) => dragId && !sub && e.preventDefault()}
          onDrop={(e) => !sub && dropOn(item, e)}
          className={`flex flex-wrap items-center gap-2 px-3 py-2 text-sm ${sub ? 'ml-6 border-l-2 border-slate-200' : ''} ${item.archived ? 'bg-slate-50 text-slate-400' : ''} ${dragId === item.id ? 'opacity-40' : ''}`}
        >
          {!sub && (
            <span className="cursor-grab text-slate-400 select-none" aria-hidden="true">
              ⠿
            </span>
          )}
          <span className="min-w-0 flex-1">
            {item.kind === 'part' && <span className="mr-1.5 rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-700">Part</span>}
            {item.item_text}
            {item.needs_signoff && <span className="ml-1.5 rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800 ring-1 ring-amber-200">Needs sign-off</span>}
            {(qty || item.part_number || item.material_notes || item.due_days !== null || nFiles > 0) && (
              <span className="block text-xs text-slate-500">
                {[
                  qty && `Quantity ${qty}`,
                  item.part_number && `Part number ${item.part_number}`,
                  item.material_notes && `Material / finish: ${item.material_notes}`,
                  item.due_days !== null && dueDaysText(item.due_days),
                  nFiles > 0 && `${nFiles} file${nFiles === 1 ? '' : 's'}`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
          </span>
          {item.archived ? (
            <button type="button" className="text-xs underline" onClick={() => setArchived(item, false)}>
              {ACTION.restore}
            </button>
          ) : (
            <span className="flex flex-wrap items-center gap-2 text-xs">
              <button type="button" className="rounded border border-slate-300 px-1.5" disabled={index === 0} onClick={() => moveItem(item, -1)} aria-label="Move up">
                ↑
              </button>
              <button type="button" className="rounded border border-slate-300 px-1.5" disabled={index === siblings.length - 1} onClick={() => moveItem(item, 1)} aria-label="Move down">
                ↓
              </button>
              <button type="button" className="underline" onClick={() => setEditing(item)}>
                Edit
              </button>
              {!sub && (
                <button type="button" className="underline" onClick={() => addSubItem(item)}>
                  Add Sub-item
                </button>
              )}
              <button type="button" className="text-red-700 underline" onClick={() => setArchived(item, true)}>
                {ACTION.archive}
              </button>
            </span>
          )}
        </div>
        {kids.length > 0 && <ul className="divide-y divide-slate-100">{kids.map((k, ki) => itemRow(k, ki, kids))}</ul>}
      </li>
    )
  }

  return (
    <div className="space-y-5">
      <AdminPageHeader title="Build Checklists">
        For each machine type and step, list the parts and tasks needed to build it: quantity, part number, material or finish, an
        optional deadline, sub-items, a sign-off where a check needs one, and “Should look like” pictures, drawings and 3D files. When a
        machine’s production card arrives in a stage, that step’s list is copied onto the card. Changes here only affect cards that arrive
        in the stage afterwards, unless you choose Apply to Open Checklists.
      </AdminPageHeader>

      <div className="grid gap-2 lg:grid-cols-[16rem_12rem_1fr_auto]">
        <SearchSelect aria-label="Machine type" className={inputClass} value={list} onChange={(e) => setList(e.target.value)}>
          {types.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} ({countFor(t.id)})
            </option>
          ))}
        </SearchSelect>
        <SearchSelect aria-label="Step" className={inputClass} value={step} onChange={(e) => setStep(e.target.value)}>
          {BUILD_STEPS.map((s) => (
            <option key={s.step} value={s.step}>
              {s.label} ({list ? countFor(list, s.step) : 0})
            </option>
          ))}
        </SearchSelect>
        <input type="search" aria-label="Search items" className={inputClass} placeholder="Search this list" value={query} onChange={(e) => setQuery(e.target.value)} />
        <label className="flex items-center gap-2 text-sm whitespace-nowrap text-slate-600">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
          Show archived
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white p-3 text-sm">
        <span className="text-slate-600">
          Checklists already on machine cards keep the version they were given. To bring open ones in line with this list, use Apply to Open
          Checklists (you see what changes first).
        </span>
        <button type="button" className={secondaryButtonClass} disabled={!typeId} onClick={() => setApplying(true)}>
          Apply to Open Checklists…
        </button>
      </div>

      {typeId && <WholeListPanel typeId={typeId} step={step} label={`${typeName} – ${stepLabel}`} />}

      {/* Add */}
      <section className="rounded-lg border border-slate-200 bg-white p-4">
        <h2 className="mb-2 font-semibold">Add an Item</h2>
        <div className="grid gap-2 md:grid-cols-[14rem_1fr_auto]">
          <input aria-label="Section" list="build-sections" className={inputClass} placeholder="Section, for example Parts" value={newSection} onChange={(e) => setNewSection(e.target.value)} />
          <datalist id="build-sections">
            {sectionNames.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
          <input
            aria-label="Item"
            className={inputClass}
            placeholder="Part or task, for example Weld main frame"
            value={newText}
            onChange={(e) => setNewText(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && add()}
          />
          <button type="button" className={buttonClass} onClick={add}>
            Add
          </button>
        </div>
      </section>

      {/* Sections */}
      <div className="flex items-center justify-between text-sm text-slate-600">
        <span>
          {active.length} item{active.length === 1 ? '' : 's'} in {groupBySection(active).length} section
          {groupBySection(active).length === 1 ? '' : 's'}. Drag ⠿ or use ↑ ↓ to change the order.
        </span>
        <span className="flex gap-3">
          <button type="button" className="underline" onClick={() => setCollapsed(new Set())}>
            Expand All
          </button>
          <button type="button" className="underline" onClick={() => setCollapsed(new Set(sections.map((s) => s.section)))}>
            Collapse All
          </button>
        </span>
      </div>

      {loading && <p className="text-center text-slate-500">Loading…</p>}
      {!loading && sections.length === 0 && (
        <p className="rounded-lg border border-dashed border-slate-300 bg-white p-6 text-center text-slate-500">
          {words.length ? 'No items match the search.' : 'There are no items for this machine type and step yet. Add the first one above.'}
        </p>
      )}

      {sections.map(({ section, items }, si) => {
        const closed = collapsed.has(section) && !words.length
        return (
          <section key={section} className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 px-3 py-2">
              <button
                type="button"
                className="font-semibold"
                aria-expanded={!closed}
                onClick={() =>
                  setCollapsed((s) => {
                    const n = new Set(s)
                    if (n.has(section)) n.delete(section)
                    else n.add(section)
                    return n
                  })
                }
              >
                <span className="mr-1 text-slate-400">{closed ? '▸' : '▾'}</span>
                {section} <span className="text-sm font-normal text-slate-500">({items.filter((i) => !i.archived).length})</span>
              </button>
              <span className="flex items-center gap-2 text-xs">
                <button type="button" className="rounded border border-slate-300 px-1.5" disabled={si === 0} onClick={() => moveSection(section, -1)} aria-label={`Move section ${section} up`}>
                  ↑
                </button>
                <button type="button" className="rounded border border-slate-300 px-1.5" disabled={si === sections.length - 1} onClick={() => moveSection(section, 1)} aria-label={`Move section ${section} down`}>
                  ↓
                </button>
                <button type="button" className="underline" onClick={() => renameSection(section)}>
                  Rename
                </button>
              </span>
            </div>
            {!closed && <ul className="divide-y divide-slate-100">{items.map((item, ii) => itemRow(item, ii, items))}</ul>}
          </section>
        )
      })}

      {editing && (
        <ItemEditor
          item={editing}
          sectionNames={sectionNames}
          files={filesOf(editing.id)}
          store={itemFiles}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            load()
          }}
        />
      )}
      {applying && typeId && <ApplyDialog typeId={typeId} step={step} label={`${typeName} – ${stepLabel}`} onClose={() => setApplying(false)} />}
    </div>
  )
}

/** Edit one item: words, part or task, quantity, part number, material, deadline, sign-off, files. */
function ItemEditor({
  item,
  sectionNames,
  store,
  onClose,
  onSaved,
}: {
  item: TemplateItem
  sectionNames: string[]
  files: StoredFile[]
  store: ReturnType<typeof useRecordFiles>
  onClose: () => void
  onSaved: () => void
}) {
  const [form, setForm] = useState({
    section: item.section,
    text: item.item_text,
    kind: item.kind,
    quantity: item.quantity === null ? '' : String(Number(item.quantity)),
    unit: item.unit ?? '',
    part: item.part_number ?? '',
    material: item.material_notes ?? '',
    due: item.due_days === null ? '' : String(item.due_days),
    signoff: item.needs_signoff,
  })
  const [busy, setBusy] = useState(false)
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }))
  const filter = useMemo(() => (f: StoredFile) => f.record_id === item.id, [item.id])

  async function save() {
    if (!supabase) return
    if (!form.text.trim() || !form.section.trim()) return toast.error('Section and item can’t be empty.')
    const quantity = form.quantity.trim() === '' ? null : Number(form.quantity)
    if (quantity !== null && !(quantity > 0)) return toast.error('Quantity must be a number above 0, or empty.')
    const due = form.due.trim() === '' ? null : Number(form.due)
    if (due !== null && !(Number.isInteger(due) && due >= 0 && due <= 365)) return toast.error('The deadline is a whole number of working days from 0 to 365, or empty.')
    setBusy(true)
    const { error } = await supabase
      .from('build_checklist_items')
      .update({
        section: form.section.trim(),
        item_text: form.text.trim(),
        kind: form.kind,
        quantity,
        unit: form.unit.trim() || null,
        part_number: form.part.trim() || null,
        material_notes: form.material.trim() || null,
        due_days: due,
        needs_signoff: form.signoff,
      })
      .eq('id', item.id)
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success('Item saved. Cards that arrive in this stage from now on get these details.')
    onSaved()
  }

  return (
    <Modal
      title={item.parent_id ? 'Edit Sub-item' : 'Edit Item'}
      onClose={onClose}
      busy={busy}
      wide
      footer={
        <>
          <button type="button" className={secondaryButtonClass} disabled={busy} onClick={onClose}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} disabled={busy} onClick={save}>
            Save Changes
          </button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {!item.parent_id && (
          <Field label="Section" htmlFor="bc-section">
            <input id="bc-section" list="build-sections-edit" className={inputClass} value={form.section} onChange={(e) => set('section', e.target.value)} />
            <datalist id="build-sections-edit">
              {sectionNames.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          </Field>
        )}
        <Field label="Part or task" htmlFor="bc-kind">
          <SearchSelect id="bc-kind" className={inputClass} value={form.kind} onChange={(e) => set('kind', e.target.value as 'part' | 'task')}>
            {ITEM_KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </SearchSelect>
        </Field>
        <Field label="Item" htmlFor="bc-text" className="sm:col-span-2">
          <input id="bc-text" className={inputClass} value={form.text} onChange={(e) => set('text', e.target.value)} />
        </Field>
        <div className="flex gap-2">
          <Field label="Quantity (optional)" htmlFor="bc-qty" className="flex-1">
            <input id="bc-qty" type="number" min="0" step="any" inputMode="decimal" className={inputClass} value={form.quantity} onChange={(e) => set('quantity', e.target.value)} />
          </Field>
          <Field label="Unit" htmlFor="bc-unit" className="flex-1">
            <input id="bc-unit" className={inputClass} maxLength={30} placeholder="for example pcs, m, kg" value={form.unit} onChange={(e) => set('unit', e.target.value)} />
          </Field>
        </div>
        <Field label="Part number (optional)" htmlFor="bc-part">
          <input id="bc-part" className={`${inputClass} font-mono`} maxLength={80} value={form.part} onChange={(e) => set('part', e.target.value)} />
        </Field>
        <Field label="Material or finish notes (optional)" htmlFor="bc-material" className="sm:col-span-2">
          <textarea id="bc-material" rows={2} maxLength={1000} className={inputClass} placeholder="for example 3/16 in mild steel, powder coat RAL 5010" value={form.material} onChange={(e) => set('material', e.target.value)} />
        </Field>
        <Field label="Deadline (optional)" htmlFor="bc-due" hint="Working days after the machine card arrives in this stage. Amber when close, red when late, and counted in Department Delays.">
          <input id="bc-due" type="number" min="0" max="365" step="1" className={narrowInputClass} value={form.due} onChange={(e) => set('due', e.target.value)} />
        </Field>
        <label className="flex items-start gap-2 self-center text-sm">
          <input type="checkbox" className="mt-0.5" checked={form.signoff} onChange={(e) => set('signoff', e.target.checked)} />
          <span>
            Needs a sign-off
            <span className="block text-xs text-slate-500">A final check: someone allowed to sign off enters their full name (the time is recorded) before it counts as done.</span>
          </span>
        </label>
      </div>
      <div className="mt-4 border-t border-slate-200 pt-3">
        <FilesPanel
          recordType="build_checklist_item"
          recordId={item.id}
          permission="admin.build_checklists"
          title="Pictures, Drawings and 3D Files"
          store={store}
          filter={filter}
          tagChoices={TAG_CHOICES}
          tagLabel="Kind of file"
          showTag
          emptyText="No files yet. Add a “Should look like” picture so people can compare the finished part, drawings or PDFs, and 3D files (STL, OBJ, GLB, GLTF or STEP)."
        />
        <p className="mt-1 text-xs text-slate-500">Files are saved at once. Cards that arrive in this stage from now on show them; open checklists get them with Apply to Open Checklists.</p>
      </div>
    </Modal>
  )
}

/** Notes and files of the whole list (for example a picture of the finished assembly). */
function WholeListPanel({ typeId, step, label }: { typeId: string; step: string; label: string }) {
  const [row, setRow] = useState<{ id: string; notes: string | null } | null | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const load = useCallback(async () => {
    if (!supabase) return
    const { data } = await supabase.from('build_checklists').select('id, notes').eq('machine_type_id', typeId).eq('step', step).maybeSingle()
    setRow((data as { id: string; notes: string | null } | null) ?? null)
  }, [typeId, step])
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect
    void load()
  }, [load])
  const [notes, setNotes] = useState<string | null>(null)
  useLiveReload(['build_checklists'], load, { dirty: notes !== null, what: 'the notes of this list' })
  const shown = notes ?? row?.notes ?? ''

  async function make() {
    if (!supabase) return
    const { error } = await supabase.rpc('build_checklist_list', { p_type: typeId, p_step: step })
    if (error) return toast.error(friendlyError(error))
    await load()
    setOpen(true)
  }
  async function saveNotes() {
    if (!supabase || !row) return
    const { error } = await supabase.from('build_checklists').update({ notes: shown.trim() || null, updated_at: new Date().toISOString() }).eq('id', row.id)
    if (error) return toast.error(friendlyError(error))
    toast.success('Notes saved.')
    setNotes(null)
    load()
  }

  return (
    <section className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Whole Checklist: {label}</h2>
        {row === null ? (
          <button type="button" className={secondaryButtonClass} onClick={make}>
            Add Notes and Files for the Whole List
          </button>
        ) : (
          row && (
            <button type="button" className="text-sm underline" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? 'Hide' : 'Show'} Notes and Files
            </button>
          )
        )}
      </div>
      <p className="text-xs text-slate-500">Shown at the top of the checklist on the card: for example a “Should look like” picture of the finished assembly to compare with.</p>
      {row && open && (
        <div className="mt-3 space-y-3">
          <Field label="Notes for the whole list (optional)" htmlFor="bc-list-notes">
            <textarea id="bc-list-notes" rows={2} maxLength={2000} className={inputClass} value={shown} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <button type="button" className={secondaryButtonClass} disabled={notes === null} onClick={saveNotes}>
            Save Changes
          </button>
          <FilesPanel
            recordType="build_checklist"
            recordId={row.id}
            permission="admin.build_checklists"
            title="Pictures, Drawings and 3D Files"
            tagChoices={TAG_CHOICES}
            tagLabel="Kind of file"
            showTag
            emptyText="No files for the whole list yet."
          />
        </div>
      )}
    </section>
  )
}

/** "Apply to Open Checklists": preview of every open card checklist that changes, then apply. */
function ApplyDialog({ typeId, step, label, onClose }: { typeId: string; step: string; label: string; onClose: () => void }) {
  const [preview, setPreview] = useState<ApplyResult | null>(null)
  const [done, setDone] = useState<ApplyResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!supabase) return
    supabase.rpc('apply_build_checklist_to_open', { p_type: typeId, p_step: step, p_apply: false }).then(({ data, error: e }) => {
      if (e) setError(friendlyError(e))
      else setPreview(data as ApplyResult)
    })
  }, [typeId, step])
  async function apply() {
    if (!supabase) return
    setBusy(true)
    const { data, error: e } = await supabase.rpc('apply_build_checklist_to_open', { p_type: typeId, p_step: step, p_apply: true })
    setBusy(false)
    if (e) return toast.error(friendlyError(e))
    setDone(data as ApplyResult)
    toast.success('Applied to the open checklists.')
  }
  const shown = done ?? preview
  const changed = shown?.cards.filter((c) => c.added || c.updated || c.removed) ?? []
  return (
    <Modal
      title={`Apply to Open Checklists: ${label}`}
      onClose={onClose}
      busy={busy}
      wide
      footer={
        done ? (
          <button type="button" className={buttonClass} onClick={onClose}>
            {ACTION.close}
          </button>
        ) : (
          <>
            <button type="button" className={secondaryButtonClass} disabled={busy} onClick={onClose}>
              {ACTION.cancel}
            </button>
            <button type="button" className={buttonClass} disabled={busy || !preview || changed.length === 0} onClick={apply}>
              {busy ? 'Applying…' : 'Confirm and Apply'}
            </button>
          </>
        )
      }
    >
      <p className="text-sm text-slate-600">
        Machine cards on open production boards that already have this list get the current version: new items are added, items nobody
        has started are updated or taken off, and completed items stay exactly as they are. Timers, people and comments are kept.
      </p>
      {error && <p className="mt-3 text-sm text-red-700">{error}</p>}
      {!shown && !error && <p className="mt-3 text-sm text-slate-500">Working out what would change…</p>}
      {shown && (
        <>
          <p className="mt-3 text-sm font-medium">{done ? 'Done. ' : 'If you apply: '}{applySummary(shown)}</p>
          {changed.length > 0 && (
            <div className="mt-2 max-h-[40vh] overflow-auto rounded-md border border-slate-200">
              <table className="min-w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs text-slate-500">
                  <tr>
                    <th className="px-3 py-1.5 font-normal">Card</th>
                    <th className="px-3 py-1.5 font-normal">Order</th>
                    <th className="px-3 py-1.5 text-right font-normal">Added</th>
                    <th className="px-3 py-1.5 text-right font-normal">Updated</th>
                    <th className="px-3 py-1.5 text-right font-normal">Taken off</th>
                    <th className="px-3 py-1.5 text-right font-normal">Complete, kept</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {changed.map((c) => (
                    <tr key={c.card_id}>
                      <td className="px-3 py-1.5">{c.card}</td>
                      <td className="px-3 py-1.5">{c.order_code ? `Order ${c.order_code}` : c.board}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{c.added}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{c.updated}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{c.removed}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{c.kept_done}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Modal>
  )
}
