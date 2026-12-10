// @permission-scope prototyping.materials, prototyping.report.export
/*
 * Materials and costs of an R&D project: item, supplier, quantity, cost, date,
 * category, and the receipt (files on the cost line, record type proto_material).
 * See with prototyping.materials; add / change / archive with it at the edit level
 * on projects the person is on (save_proto_material() checks again, also the record lock).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import Can from '../Can'
import FilesPanel from '../files/FilesPanel'
import { buttonClass, Field, inputClass, Modal, secondaryButtonClass, Section } from '../form'
import { confirmAction } from '../../lib/confirm'
import { downloadCsv } from '../../lib/csv'
import { showDate, todayISO } from '../../lib/dates'
import { formatMoney, friendlyError } from '../../lib/format'
import { LEVEL, taskOptions, type Material, type MyProject, type Project } from '../../lib/prototyping'
import { supabase } from '../../lib/supabase'
import { useOptionList } from '../../lib/useOptionList'
import { useRecordFiles } from '../../lib/files'
import { ACTION, confirmText } from '../../lib/wording'
import SearchSelect from '../SearchSelect'
import { useLiveReload } from '../../lib/live'

const COLUMNS =
  'id, project_id, purchased_on, item, supplier, quantity, unit, unit_cost, cost, currency, exchange_rate, cost_cad, category, card_id, notes, created_by_name, created_at, updated_by_name, archived'

export default function ProjectCosts({ project, level, tasks }: { project: Project; level: number; tasks: MyProject['tasks'] }) {
  const [rows, setRows] = useState<Material[] | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  const [editing, setEditing] = useState<Material | 'new' | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const canEdit = level >= LEVEL.work && !project.archived
  const load = useCallback(async () => {
    if (!supabase) return
    let q = supabase.from('proto_materials').select(COLUMNS).eq('project_id', project.id).order('purchased_on', { ascending: false })
    if (!showArchived) q = q.eq('archived', false)
    const { data } = await q
    setRows(((data as Material[] | null) ?? []).map((m) => ({ ...m, cost: Number(m.cost), cost_cad: Number(m.cost_cad), quantity: Number(m.quantity) })))
  }, [project.id, showArchived])
  useLiveReload(['proto_materials'], load)
  useEffect(() => {
    load()
  }, [load])
  const ids = useMemo(() => (rows ?? []).map((r) => r.id), [rows])
  const files = useRecordFiles('proto_material', ids)

  const active = (rows ?? []).filter((r) => !r.archived)
  const total = active.reduce((a, r) => a + r.cost_cad, 0)
  const byCategory = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of active) m.set(r.category ?? '(No category)', (m.get(r.category ?? '(No category)') ?? 0) + r.cost_cad)
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [active])
  const receipts = (id: string) => files.files.filter((f) => f.record_id === id).length

  async function archive(r: Material) {
    if (!supabase) return
    if (!r.archived && !(await confirmAction(confirmText.archive(`the cost line “${r.item}”`), { confirmLabel: ACTION.archive }))) return
    const { error } = await supabase.rpc('archive_proto_material', { p_id: r.id, p_archived: !r.archived })
    if (error) return toast.error(friendlyError(error))
    load()
  }
  function exportCsv() {
    downloadCsv(
      `${project.code} costs.csv`,
      ['Date', 'Item', 'Supplier', 'Quantity', 'Unit', 'Unit cost', 'Cost', 'Currency', 'Exchange rate', 'Cost (CAD)', 'Category', 'Receipts', 'Notes', 'Entered by', 'Entered on'],
      active.map((r) => [r.purchased_on, r.item, r.supplier, r.quantity, r.unit, r.unit_cost, r.cost, r.currency, r.exchange_rate, r.cost_cad, r.category, receipts(r.id), r.notes, r.created_by_name, r.created_at.slice(0, 10)]),
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
          {ACTION.showArchived}
        </label>
        <div className="ml-auto flex flex-wrap gap-2">
          <Can permission="prototyping.report.export">
            <button type="button" className={secondaryButtonClass} disabled={!active.length} onClick={exportCsv}>
              Export CSV
            </button>
          </Can>
          {canEdit && (
            <Can permission="prototyping.materials" level="edit">
              <button type="button" className={buttonClass} onClick={() => setEditing('new')}>
                Add Cost
              </button>
            </Can>
          )}
        </div>
      </div>
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr))]">
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <p className="text-xs text-slate-500">Total (CAD)</p>
          <p className="text-lg font-semibold tabular-nums">{formatMoney(total, 'CAD')}</p>
        </div>
        {byCategory.map(([c, v]) => (
          <div key={c} className="rounded-lg border border-slate-200 bg-white p-3">
            <p className="truncate text-xs text-slate-500">{c}</p>
            <p className="text-lg font-semibold tabular-nums">{formatMoney(v, 'CAD')}</p>
          </div>
        ))}
        {project.budget_cad != null && (
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <p className="text-xs text-slate-500">Budget (CAD, labour included)</p>
            <p className="text-lg font-semibold tabular-nums">{formatMoney(project.budget_cad, 'CAD')}</p>
          </div>
        )}
      </div>
      <Section title="Cost Lines">
        {rows === null ? (
          <p className="text-sm text-slate-500">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-slate-500">No costs yet. Add materials, parts, equipment and outside services with their receipts.</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {rows.map((r) => {
              const n = receipts(r.id)
              return (
                <li key={r.id} className={`py-2 ${r.archived ? 'opacity-60' : ''}`}>
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
                    <span className="w-24 shrink-0 text-slate-500">{showDate(r.purchased_on)}</span>
                    <span className="min-w-0 flex-1 font-medium break-words">
                      {r.item}
                      {r.supplier && <span className="font-normal text-slate-500"> · {r.supplier}</span>}
                      {r.archived && <span className="ml-2 rounded bg-slate-100 px-1.5 text-xs font-normal">Archived</span>}
                    </span>
                    <span className="text-slate-600">
                      {r.quantity.toLocaleString('en-CA')}
                      {r.unit ? ` ${r.unit}` : ''}
                      {r.unit_cost != null ? ` × ${formatMoney(Number(r.unit_cost), r.currency)}` : ''}
                    </span>
                    <span className="font-medium tabular-nums">
                      {formatMoney(r.cost, r.currency)}
                      {r.currency !== 'CAD' && <span className="ml-1 text-xs font-normal text-slate-500">({formatMoney(r.cost_cad, 'CAD')})</span>}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                    {r.category && <span className="rounded bg-slate-100 px-1.5 text-slate-700">{r.category}</span>}
                    <span className={n ? '' : 'text-amber-700'}>{n ? `${n} receipt${n === 1 ? '' : 's'}` : 'No receipt yet'}</span>
                    <span>Entered by {r.created_by_name ?? '—'}</span>
                    <button type="button" className="text-blue-700 underline" onClick={() => setOpen(open === r.id ? null : r.id)}>
                      {open === r.id ? 'Hide Receipts' : 'Receipts'}
                    </button>
                    {canEdit && (
                      <Can permission="prototyping.materials" level="edit">
                        {!r.archived && (
                          <button type="button" className="text-blue-700 underline" onClick={() => setEditing(r)}>
                            {ACTION.edit}
                          </button>
                        )}
                        <button type="button" className="text-slate-600 underline" onClick={() => archive(r)}>
                          {r.archived ? ACTION.restore : ACTION.archive}
                        </button>
                      </Can>
                    )}
                  </div>
                  {r.notes && <p className="mt-1 text-xs text-slate-600">{r.notes}</p>}
                  {open === r.id && (
                    <div className="mt-2">
                      <FilesPanel
                        recordType="proto_material"
                        recordId={r.id}
                        permission="prototyping.materials"
                        store={files}
                        filter={(f) => f.record_id === r.id}
                        canAdd={canEdit && !r.archived}
                        compact
                        emptyText="No receipt yet: take a photo of it or choose the PDF."
                      />
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </Section>
      {editing && (
        <CostDialog
          project={project}
          row={editing === 'new' ? null : editing}
          tasks={tasks}
          onClose={() => setEditing(null)}
          onSaved={(id) => {
            setEditing(null)
            setOpen(id)
            load()
          }}
        />
      )}
    </div>
  )
}

function CostDialog({ project, row, tasks, onClose, onSaved }: { project: Project; row: Material | null; tasks: MyProject['tasks']; onClose: () => void; onSaved: (id: string) => void }) {
  const { options: categories, create: createCategory } = useOptionList('proto_cost_category', row?.category)
  const [f, setF] = useState({
    purchased_on: row?.purchased_on ?? todayISO(),
    item: row?.item ?? '',
    supplier: row?.supplier ?? '',
    quantity: row ? String(row.quantity) : '1',
    unit: row?.unit ?? '',
    unit_cost: row?.unit_cost != null ? String(row.unit_cost) : '',
    cost: row ? String(row.cost) : '',
    currency: row?.currency ?? 'CAD',
    exchange_rate: row ? String(row.exchange_rate) : '1',
    category: row?.category ?? '',
    card_id: row?.card_id ?? '',
    notes: row?.notes ?? '',
  })
  const [saving, setSaving] = useState(false)
  const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(',', '.')))
  const computed = num(f.quantity) != null && num(f.unit_cost) != null ? Math.round((num(f.quantity) ?? 0) * (num(f.unit_cost) ?? 0) * 100) / 100 : null

  async function save() {
    if (!supabase) return
    if (!f.item.trim()) return toast.error('Enter the item.')
    if (num(f.cost) == null && computed == null) return toast.error('Enter the cost (or the quantity and unit cost).')
    setSaving(true)
    const { data, error } = await supabase.rpc('save_proto_material', {
      p: {
        ...(row ? { id: row.id } : { project_id: project.id }),
        purchased_on: f.purchased_on,
        item: f.item.trim(),
        supplier: f.supplier.trim() || null,
        quantity: num(f.quantity) ?? 1,
        unit: f.unit.trim() || null,
        unit_cost: num(f.unit_cost),
        cost: num(f.cost) ?? computed,
        currency: f.currency,
        exchange_rate: f.currency === 'CAD' ? 1 : num(f.exchange_rate) ?? 1,
        category: f.category || null,
        card_id: f.card_id || null,
        notes: f.notes.trim() || null,
      },
    })
    setSaving(false)
    if (error) return toast.error(friendlyError(error))
    toast.success(row ? 'Cost saved.' : 'Cost added. Add the receipt next.')
    onSaved(data as string)
  }

  return (
    <Modal
      title={row ? 'Change Cost' : 'Add Cost'}
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={saving}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={save} disabled={saving}>
            {saving ? ACTION.saving : ACTION.save}
          </button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Item" htmlFor="pc-item" className="sm:col-span-2">
          <input id="pc-item" className={inputClass} maxLength={200} value={f.item} onChange={(e) => setF({ ...f, item: e.target.value })} placeholder="For example Bearings 6204" />
        </Field>
        <Field label="Supplier" htmlFor="pc-supplier">
          <input id="pc-supplier" className={inputClass} maxLength={200} value={f.supplier} onChange={(e) => setF({ ...f, supplier: e.target.value })} />
        </Field>
        <Field label="Date of purchase" htmlFor="pc-date">
          <input id="pc-date" type="date" className={inputClass} value={f.purchased_on} onChange={(e) => setF({ ...f, purchased_on: e.target.value })} />
        </Field>
        <Field label="Quantity" htmlFor="pc-qty">
          <input id="pc-qty" type="number" min="0" step="any" className={inputClass} value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value })} />
        </Field>
        <Field label="Unit" htmlFor="pc-unit" hint="Optional, for example m or kg.">
          <input id="pc-unit" className={inputClass} maxLength={30} value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })} />
        </Field>
        <Field label="Unit cost" htmlFor="pc-unit-cost" hint="Optional.">
          <input id="pc-unit-cost" type="number" min="0" step="0.01" className={inputClass} value={f.unit_cost} onChange={(e) => setF({ ...f, unit_cost: e.target.value })} />
        </Field>
        <Field label="Cost" htmlFor="pc-cost" hint={computed != null ? `Leave empty to use ${computed.toFixed(2)} (quantity × unit cost). Taxes you get back should be left out.` : 'The amount paid, without taxes you get back.'}>
          <input id="pc-cost" type="number" min="0" step="0.01" className={inputClass} value={f.cost} onChange={(e) => setF({ ...f, cost: e.target.value })} />
        </Field>
        <Field label="Currency" htmlFor="pc-currency">
          <SearchSelect id="pc-currency" className={inputClass} value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value as 'CAD' | 'USD' })}>
            <option value="CAD">CAD</option>
            <option value="USD">USD</option>
          </SearchSelect>
        </Field>
        {f.currency === 'USD' && (
          <Field label="Exchange rate (USD to CAD)" htmlFor="pc-rate" hint="The rate on the day of the purchase, or the rate on the card statement.">
            <input id="pc-rate" type="number" min="0" step="0.0001" className={inputClass} value={f.exchange_rate} onChange={(e) => setF({ ...f, exchange_rate: e.target.value })} />
          </Field>
        )}
        <Field label="Category" htmlFor="pc-category">
          <SearchSelect id="pc-category" className={inputClass} value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} onCreate={createCategory}>
            <option value="">No category</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </SearchSelect>
        </Field>
        <Field label="Task" htmlFor="pc-task" hint="Optional: the board task it was bought for.">
          <SearchSelect id="pc-task" className={inputClass} value={f.card_id} onChange={(e) => setF({ ...f, card_id: e.target.value })}>
            <option value="">No task</option>
            {taskOptions(tasks)
              .filter((o) => o.value.startsWith('card:'))
              .map((o) => (
                <option key={o.value} value={o.value.slice(5)}>
                  {o.label}
                </option>
              ))}
          </SearchSelect>
        </Field>
        <Field label="Notes" htmlFor="pc-notes" className="sm:col-span-2">
          <textarea id="pc-notes" rows={2} maxLength={2000} className={inputClass} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
        </Field>
      </div>
    </Modal>
  )
}
