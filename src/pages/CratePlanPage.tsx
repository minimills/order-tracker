// @permission-scope crating.plans, crating.templates
/*
 * One crate plan (/freight/plans/:id) or crate plan template
 * (/freight/plan-templates/:id). The route is wrapped in <Page permission="crating.plans">;
 * changes need crating.plans (plans) or crating.templates (templates) at the edit level,
 * checked again by save_crate_plan() / save_crate_plan_template().
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { toast } from 'sonner'
import Can from '../components/Can'
import SerialNumber from '../components/SerialNumber'
import FilesPanel from '../components/files/FilesPanel'
import UnitsSwitch from '../components/crating/UnitsSwitch'
import PrintButton from '../components/print/PrintButton'
import { buttonClass, Field, inputClass, narrowInputClass, secondaryButtonClass, Section } from '../components/form'
import { useBreadcrumbs } from '../lib/breadcrumbs'
import { askText, confirmAction } from '../lib/confirm'
import { compareText, customerText, newPiece, pieceSize, piecesBySheet, planTitle, sheetsUsed, type CutPiece, type PlanRow, type PlanTemplate } from '../lib/cratePlans'
import { contentsWithSerials, loadCrates, type NumberedCrate } from '../lib/crates'
import { showDate } from '../lib/dates'
import { friendlyError } from '../lib/format'
import { usePermissions } from '../lib/permissions'
import { usePreferences } from '../lib/preferences'
import { supabase } from '../lib/supabase'
import { lengthInput, lengthToCm, lengthUnit, showNumber } from '../lib/units'
import { ACTION, confirmText, MESSAGE } from '../lib/wording'
import SearchSelect from '../components/SearchSelect'
import { useEditGuard, useLiveReload } from '../lib/live'

type Draft = {
  title: string
  planned_sheets: string
  planned_hours: string
  notes: string
  cut_list: CutPiece[]
}

type TemplateData = PlanTemplate & { machine_types: { name: string } | null }

const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(',', '.')))

export default function CratePlanPage({ kind }: { kind: 'plan' | 'template' }) {
  const { id = '' } = useParams()
  const navigate = useNavigate()
  const { can } = usePermissions()
  const { units } = usePreferences()
  const canEdit = kind === 'plan' ? can('crating.plans', 'edit') : can('crating.templates', 'edit')
  const [plan, setPlan] = useState<PlanRow | null>(null)
  const [cutList, setCutList] = useState<CutPiece[]>([])
  const [template, setTemplate] = useState<TemplateData | null>(null)
  const [missing, setMissing] = useState(false)
  const [crates, setCrates] = useState<NumberedCrate[]>([])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    if (!supabase || !id) return
    if (kind === 'plan') {
      const [{ data: row }, { data: raw }] = await Promise.all([
        supabase.from('crate_plan_list').select('*').eq('id', id).maybeSingle(),
        supabase.from('crate_plans').select('cut_list').eq('id', id).maybeSingle(),
      ])
      if (!row) return setMissing(true)
      const p = row as PlanRow
      setPlan(p)
      setCutList(((raw as { cut_list: CutPiece[] } | null)?.cut_list ?? []) as CutPiece[])
      const { byOrder } = await loadCrates([p.order_id])
      setCrates(byOrder.get(p.order_id) ?? [])
    } else {
      const { data } = await supabase.from('crate_plan_templates').select('*, machine_types(name)').eq('id', id).maybeSingle()
      if (!data) return setMissing(true)
      const t = data as unknown as TemplateData
      setTemplate(t)
      setCutList(t.cut_list ?? [])
    }
  }, [id, kind])
  useLiveReload(['crate_plan_list', 'crate_plan_templates', 'crate_plans', 'crate_report'], load)
  // Someone else saves this plan while it is being edited here: a notice, and a choice before saving over it.
  const guard = useEditGuard({
    table: 'crate_plans',
    id: kind === 'plan' ? id : null,
    loaded: kind === 'plan' ? plan : null,
    dirty: draft !== null,
    what: plan?.title ?? undefined,
    reload: async () => {
      await load()
      setDraft(null)
    },
  })
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  const name = kind === 'plan' ? (plan ? planTitle(plan) : 'Crate Plan') : (template?.name ?? 'Crate Plan Template')
  useBreadcrumbs([{ label: 'Freight', to: '/freight' }, { label: 'Crate Plans', to: '/freight?tab=plans' }, { label: name }])

  const base = kind === 'plan' ? plan : template
  const archived = base?.archived ?? false

  function startEditing() {
    if (!base) return
    setDraft({
      title: kind === 'plan' ? (plan?.title ?? '') : (template?.name ?? ''),
      planned_sheets: base.planned_sheets == null ? '' : String(base.planned_sheets),
      planned_hours: base.planned_hours == null ? '' : String(base.planned_hours),
      notes: base.notes ?? '',
      cut_list: cutList.length ? cutList : [newPiece()],
    })
  }

  async function save() {
    if (!supabase || !draft) return
    if (!(await guard.beforeSave())) return
    const sheets = num(draft.planned_sheets)
    const hours = num(draft.planned_hours)
    if ((sheets != null && !(sheets >= 0)) || (hours != null && !(hours >= 0))) return toast.error('Planned sheets and hours must be numbers of 0 or more.')
    const payload = {
      id,
      planned_sheets: sheets,
      planned_hours: hours,
      notes: draft.notes,
      cut_list: draft.cut_list,
      ...(kind === 'plan' ? { title: draft.title } : { name: draft.title }),
    }
    setBusy(true)
    const { error } = await supabase.rpc(kind === 'plan' ? 'save_crate_plan' : 'save_crate_plan_template', { p: payload })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success(kind === 'plan' ? 'Crate plan saved.' : 'Template saved.')
    setDraft(null)
    load()
  }

  async function archive() {
    if (!supabase || !base) return
    if (!archived && !(await confirmAction(confirmText.archive(kind === 'plan' ? 'this crate plan' : 'this template'), { confirmLabel: ACTION.archive }))) return
    const { error } = await supabase.rpc(kind === 'plan' ? 'archive_crate_plan' : 'archive_crate_plan_template', { p_id: id, p_archived: !archived })
    if (error) return toast.error(friendlyError(error))
    toast.success(archived ? 'Restored.' : 'Archived.')
    load()
  }

  async function linkCrate(crateId: string) {
    if (!supabase) return
    const { error } = await supabase.rpc('save_crate_plan', { p: { id, crate_id: crateId || null } })
    if (error) return toast.error(friendlyError(error))
    toast.success(crateId ? 'Linked to the crate.' : 'Link removed.')
    load()
  }

  async function saveAsTemplate() {
    if (!supabase || !plan) return
    const n = await askText('Name of the template (it is offered first for the next crate of this machine type).', {
      initial: `${plan.machine_type ?? 'Crate'} crate`,
      label: 'Template name',
      confirmLabel: 'Save as Template',
    })
    if (!n) return
    const { data, error } = await supabase.rpc('save_crate_plan_template', { p: { from_plan_id: plan.id, name: n } })
    if (error) return toast.error(friendlyError(error))
    toast.success('Template saved.')
    navigate(`/freight/plan-templates/${data as string}`)
  }

  // Crates of the order that hold one of the plan's machines (to link by hand).
  const crateChoices = useMemo(
    () => (plan ? crates.filter((c) => c.machine_ids.some((m) => plan.machine_ids.includes(m)) || c.id === plan.crate_id) : []),
    [crates, plan],
  )

  if (missing) return <p className="text-sm text-slate-600">This crate plan could not be found, or you do not have access to it.</p>
  if (!base) return <p className="text-sm text-slate-500">{MESSAGE.loading}</p>

  const list = draft?.cut_list ?? cutList
  const pieceTotal = list.reduce((a, p) => a + (p.quantity || 0), 0)
  const linkedCrate = plan?.crate_id ? crates.find((c) => c.id === plan.crate_id) : null

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="text-2xl font-semibold">{name}</h1>
            {archived && <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs">Archived</span>}
            <Can permission="crating.plans.print">
              <PrintButton title={name} subtitle={kind === 'plan' ? 'Crate plan' : 'Crate plan template'} />
            </Can>
          </div>
          <p className="text-sm text-slate-600">
            {kind === 'plan' && plan
              ? `${customerText(plan)}${plan.customer_country ? `, ${plan.customer_country}` : ''} · ${plan.machine_type ?? 'Machine'} · made by ${plan.created_by_name ?? 'someone'} on ${showDate(plan.created_at.slice(0, 10))}`
              : `Template for ${template?.machine_types?.name ?? 'a machine type'} · made by ${template?.created_by_name ?? 'someone'}`}
            {base.updated_by_name && ` · last changed by ${base.updated_by_name}`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 print:hidden">
          <Can permission="crating.units">
            <UnitsSwitch />
          </Can>
          {canEdit && !draft && !archived && (
            <button type="button" className={buttonClass} onClick={startEditing}>
              {ACTION.edit}
            </button>
          )}
          {kind === 'plan' && !archived && (
            <Can permission="crating.templates" level="edit">
              <button type="button" className={secondaryButtonClass} onClick={saveAsTemplate}>
                Save as Template
              </button>
            </Can>
          )}
          {canEdit && !draft && (
            <button type="button" className={secondaryButtonClass} onClick={archive}>
              {archived ? ACTION.restore : ACTION.archive}
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-4">
          <Section title="Plan">
            {draft ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={kind === 'plan' ? 'Name (optional)' : 'Template name'} htmlFor="cp-title" className="sm:col-span-2">
                  <input id="cp-title" className={inputClass} maxLength={120} value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
                </Field>
                <Field label="Planned plywood sheets" htmlFor="cp-sheets" hint={sheetsUsed(draft.cut_list) ? `The cut list uses ${sheetsUsed(draft.cut_list)} sheet${sheetsUsed(draft.cut_list) === 1 ? '' : 's'}.` : undefined}>
                  <input id="cp-sheets" inputMode="decimal" className={inputClass} value={draft.planned_sheets} onChange={(e) => setDraft({ ...draft, planned_sheets: e.target.value })} />
                </Field>
                <Field label="Planned hours" htmlFor="cp-hours">
                  <input id="cp-hours" inputMode="decimal" className={inputClass} value={draft.planned_hours} onChange={(e) => setDraft({ ...draft, planned_hours: e.target.value })} />
                </Field>
                <Field label="Notes" htmlFor="cp-notes" className="sm:col-span-2">
                  <textarea id="cp-notes" rows={4} maxLength={5000} className={inputClass} value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} />
                </Field>
              </div>
            ) : (
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-xs text-slate-600">Planned plywood sheets</dt>
                  <dd className="text-lg font-semibold">{showNumber(base.planned_sheets)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-600">Planned hours</dt>
                  <dd className="text-lg font-semibold">{base.planned_hours == null ? '—' : `${showNumber(base.planned_hours)} h`}</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-xs text-slate-600">Notes</dt>
                  <dd className="whitespace-pre-wrap">{base.notes || <span className="text-slate-500">No notes.</span>}</dd>
                </div>
              </dl>
            )}
          </Section>

          <Section
            title="Cut List"
            aside={
              <span className="text-xs text-slate-600">
                {pieceTotal} piece{pieceTotal === 1 ? '' : 's'} from {sheetsUsed(list)} sheet{sheetsUsed(list) === 1 ? '' : 's'} · sizes in {lengthUnit(units)}
              </span>
            }
          >
            {draft ? (
              <CutListEditor list={draft.cut_list} onChange={(cut_list) => setDraft({ ...draft, cut_list })} units={units} />
            ) : list.length === 0 ? (
              <p className="text-sm text-slate-500">No pieces in the cut list.</p>
            ) : (
              <div className="space-y-3">
                {piecesBySheet(list).map((g) => (
                  <div key={g.sheet ?? 'none'}>
                    <h3 className="mb-1 text-sm font-semibold">{g.sheet == null ? 'Sheet not chosen' : `Sheet ${g.sheet}`}</h3>
                    <div className="overflow-x-auto">
                      <table className="w-full table-fixed text-sm">
                        <thead className="text-left text-xs text-slate-600">
                          <tr>
                            <th className="w-[45%] py-1 pr-3 font-medium">Piece</th>
                            <th className="w-[40%] py-1 pr-3 font-medium">Size (length × width)</th>
                            <th className="py-1 text-right font-medium">Quantity</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {g.pieces.map((p) => (
                            <tr key={p.id}>
                              <td className="py-1 pr-3 break-words">{p.piece}</td>
                              <td className="py-1 pr-3 whitespace-nowrap">{pieceSize(p, units)}</td>
                              <td className="py-1 text-right">{p.quantity}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Section>

          {draft && (
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className={secondaryButtonClass} onClick={() => setDraft(null)} disabled={busy}>
                {ACTION.cancel}
              </button>
              <button type="button" className={buttonClass} onClick={save} disabled={busy}>
                {busy ? ACTION.saving : ACTION.save}
              </button>
            </div>
          )}
        </div>

        <div className="min-w-0 space-y-4 empty:hidden">
          {kind === 'plan' && plan && (
            <Section title="Order and Machines">
              <div className="space-y-2 text-sm">
                <div>
                  <Can permission="order.page" fallback={<span>Order {plan.order_code}</span>}>
                    <Link to={`/orders/${plan.order_id}`} className="text-blue-700 underline">
                      Order {plan.order_code}
                    </Link>
                  </Can>
                  {plan.expected_ship_date && <span className="text-slate-600"> · ships {showDate(plan.expected_ship_date)}</span>}
                </div>
                <ul className="space-y-1">
                  {plan.machine_types.map((t, i) => (
                    <li key={`${t}-${i}`} className="flex flex-wrap items-center gap-2">
                      <span>{t}</span>
                      {plan.serials[i] && <SerialNumber serial={plan.serials[i]} />}
                    </li>
                  ))}
                </ul>
              </div>
            </Section>
          )}

          {kind === 'plan' && plan && (
            <Section title="Planned and Actual">
              {plan.done ? (
                <div className="space-y-3 text-sm">
                  <p className="text-slate-600">
                    Crated on {showDate(plan.crated_on)}
                    {linkedCrate ? ` · Crate ${linkedCrate.number}: ${contentsWithSerials(linkedCrate)}` : ''}
                  </p>
                  <Compare label="Plywood sheets" planned={plan.planned_sheets} actual={plan.actual_sheets} unit="sheet" />
                  <Compare label="Hours" planned={plan.planned_hours} actual={plan.actual_hours} unit="h" />
                </div>
              ) : (
                <p className="text-sm text-slate-600">
                  Not crated yet. When a crate is saved with one of these machines, it is linked here and the planned sheets and hours are compared with the actual ones.
                </p>
              )}
              {canEdit && !archived && crateChoices.length > 0 && (
                <Field label="Linked crate" htmlFor="cp-crate" className="mt-3">
                  <SearchSelect id="cp-crate" className={inputClass} value={plan.crate_id ?? ''} onChange={(e) => linkCrate(e.target.value)}>
                    <option value="">No crate linked</option>
                    {crateChoices.map((c) => (
                      <option key={c.id} value={c.id}>
                        Crate {c.number}: {contentsWithSerials(c)}
                      </option>
                    ))}
                  </SearchSelect>
                </Field>
              )}
            </Section>
          )}

          <Section title="Drawings and Photos">
            {kind === 'plan' ? (
              <FilesPanel recordType="crate_plan" recordId={id} permission="crating.plans" canAdd={!archived} emptyText="No drawings or photos yet." />
            ) : (
              <FilesPanel recordType="crate_plan_template" recordId={id} permission="crating.templates" canAdd={!archived} emptyText="No drawings or photos yet." />
            )}
            {kind === 'plan' && plan?.template_id && (
              <div className="mt-4 border-t border-slate-100 pt-3">
                <h3 className="mb-2 text-sm font-semibold">From the template it started from</h3>
                <FilesPanel recordType="crate_plan_template" recordId={plan.template_id} permission="crating.plans" canAdd={false} emptyText="The template has no drawings or photos." />
              </div>
            )}
            {kind === 'plan' && plan && !plan.template_id && plan.source_plan_id && (
              <div className="mt-4 border-t border-slate-100 pt-3">
                <h3 className="mb-2 text-sm font-semibold">
                  From the plan it started from (
                  <Link to={`/freight/plans/${plan.source_plan_id}`} className="text-blue-700 underline">
                    open it
                  </Link>
                  )
                </h3>
                <FilesPanel recordType="crate_plan" recordId={plan.source_plan_id} permission="crating.plans" canAdd={false} emptyText="That plan has no drawings or photos." />
              </div>
            )}
            {kind === 'template' && template?.source_plan_id && (
              <p className="mt-3 text-sm">
                Made from{' '}
                <Link to={`/freight/plans/${template.source_plan_id}`} className="text-blue-700 underline">
                  this crate plan
                </Link>
                .
              </p>
            )}
          </Section>
        </div>
      </div>
    </div>
  )
}

/* @rendered-inside-can */
function Compare({ label, planned, actual, unit }: { label: string; planned: number | null; actual: number | null; unit: 'sheet' | 'h' }) {
  const c = compareText(planned, actual, unit)
  return (
    <div className="rounded-md border border-slate-200 p-3">
      <div className="text-xs text-slate-600">{label}</div>
      <div className="flex flex-wrap items-baseline gap-x-4">
        <span>
          Planned <strong>{showNumber(planned)}</strong>
        </span>
        <span>
          Actual <strong>{showNumber(actual)}</strong>
        </span>
      </div>
      <div className={`text-sm font-medium ${c.tone}`}>{c.text}</div>
    </div>
  )
}

/* @rendered-inside-can */
function CutListEditor({ list, onChange, units }: { list: CutPiece[]; onChange: (l: CutPiece[]) => void; units: 'imperial' | 'metric' }) {
  const set = (i: number, p: Partial<CutPiece>) => onChange(list.map((x, j) => (j === i ? { ...x, ...p } : x)))
  const len = (s: string) => {
    const n = num(s)
    return n == null || !Number.isFinite(n) ? null : lengthToCm(n, units)
  }
  const move = (i: number, d: number) => {
    const j = i + d
    if (j < 0 || j >= list.length) return
    const next = [...list]
    ;[next[i], next[j]] = [next[j], next[i]]
    onChange(next)
  }
  return (
    <div className="space-y-2">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[36rem] text-sm">
          <thead className="text-left text-xs text-slate-600">
            <tr>
              <th className="py-1 pr-2 font-medium">Piece</th>
              <th className="py-1 pr-2 font-medium">Length ({lengthUnit(units)})</th>
              <th className="py-1 pr-2 font-medium">Width ({lengthUnit(units)})</th>
              <th className="py-1 pr-2 font-medium">Quantity</th>
              <th className="py-1 pr-2 font-medium">From sheet</th>
              <th className="py-1 font-medium" aria-label="Order and remove" />
            </tr>
          </thead>
          <tbody>
            {list.map((p, i) => (
              <tr key={p.id}>
                <td className="py-1 pr-2">
                  <input aria-label="Piece name" className={inputClass} maxLength={80} placeholder="For example Side panel" value={p.piece} onChange={(e) => set(i, { piece: e.target.value })} />
                </td>
                <td className="py-1 pr-2">
                  <LengthInput cm={p.length_cm} units={units} label="Length" onChange={(v) => set(i, { length_cm: len(v) })} />
                </td>
                <td className="py-1 pr-2">
                  <LengthInput cm={p.width_cm} units={units} label="Width" onChange={(v) => set(i, { width_cm: len(v) })} />
                </td>
                <td className="py-1 pr-2">
                  <input
                    aria-label="Quantity"
                    type="number"
                    min={1}
                    max={999}
                    className={`${narrowInputClass} w-20`}
                    value={p.quantity}
                    onChange={(e) => set(i, { quantity: Math.max(1, Math.round(Number(e.target.value) || 1)) })}
                  />
                </td>
                <td className="py-1 pr-2">
                  <input
                    aria-label="Sheet number"
                    type="number"
                    min={1}
                    max={999}
                    className={`${narrowInputClass} w-20`}
                    value={p.sheet ?? ''}
                    onChange={(e) => set(i, { sheet: e.target.value === '' ? null : Math.max(1, Math.round(Number(e.target.value) || 1)) })}
                  />
                </td>
                <td className="py-1 whitespace-nowrap">
                  <button type="button" className="px-1.5 text-slate-600" aria-label="Move up" onClick={() => move(i, -1)} disabled={i === 0}>
                    ↑
                  </button>
                  <button type="button" className="px-1.5 text-slate-600" aria-label="Move down" onClick={() => move(i, 1)} disabled={i === list.length - 1}>
                    ↓
                  </button>
                  <button type="button" className="px-1.5 text-slate-600" aria-label="Remove piece" onClick={() => onChange(list.filter((_, j) => j !== i))}>
                    ✕
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button type="button" className={secondaryButtonClass} onClick={() => onChange([...list, newPiece(list.at(-1)?.sheet ?? 1)])}>
        Add Piece
      </button>
    </div>
  )
}

/** A length typed in the person's units; keeps what they type until they leave the box. */
/* @rendered-inside-can */
function LengthInput({ cm, units, label, onChange }: { cm: number | null; units: 'imperial' | 'metric'; label: string; onChange: (v: string) => void }) {
  const [text, setText] = useState<string | null>(null)
  return (
    <input
      aria-label={label}
      inputMode="decimal"
      className={`${narrowInputClass} w-24`}
      value={text ?? lengthInput(cm, units)}
      onChange={(e) => {
        setText(e.target.value)
        onChange(e.target.value)
      }}
      onBlur={() => setText(null)}
    />
  )
}
