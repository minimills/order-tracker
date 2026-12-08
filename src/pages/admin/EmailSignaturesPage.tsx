// @permission-scope admin.email_signatures
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import AdminPageHeader from '../../components/admin/AdminPageHeader'
import TargetPicker, { type Target } from '../../components/boards/TargetPicker'
import SignatureFields from '../../components/email/SignatureFields'
import SignatureView from '../../components/email/SignatureView'
import { buttonClass, Field, inputClass, Modal, secondaryButtonClass } from '../../components/form'
import { confirmAction } from '../../lib/confirm'
import { fromLocalInput, SOURCE_TEXT, toLocalInput, untilText, type CurrentSignature, type SendingCheck, type SignatureLook, type SignatureTemplate } from '../../lib/emailSignatures'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { useTargets } from '../../lib/useTargets'
import { ACTION, confirmText, MESSAGE } from '../../lib/wording'
import { useLiveReload } from '../../lib/live'

type Person = { email: string; name: string; source: CurrentSignature['source']; template_name: string | null; ends_at: string | null; sending: SendingCheck }
type Draft = SignatureLook & { id?: string; name: string; description: string; mandatory: boolean; ends: string; targets: Target[] }

const card = 'rounded-lg border border-slate-200 bg-white p-4 text-sm'
const empty = (): Draft => ({ name: '', description: '', html: '', logo: null, logo_position: 'below', logo_height: 48, mandatory: false, ends: '', targets: [{ type: 'everyone', target: null }] })

/**
 * Admin → Email Signatures: signature templates given to everyone or to
 * chosen people, groups or departments. Mandatory = people cannot change it;
 * Optional = people may keep it or pick another. An end date and time gives
 * everyone their previous signature back automatically.
 */
export default function EmailSignaturesPage() {
  const [templates, setTemplates] = useState<SignatureTemplate[] | null>(null)
  const [people, setPeople] = useState<Person[]>([])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [newTarget, setNewTarget] = useState<Target>({ type: 'user', target: null })
  const [preview, setPreview] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const { nameOf } = useTargets()

  const load = useCallback(async () => {
    if (!supabase) return
    const { data, error } = await supabase.rpc('email_signature_admin')
    if (error) return toast.error(friendlyError(error))
    const d = data as { templates: SignatureTemplate[]; people: Person[] }
    setTemplates(d.templates)
    setPeople(d.people)
  }, [])
  useLiveReload(['email_signature_admin'], load)
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  // The preview fills the placeholders with the signed-in person's details.
  useEffect(() => {
    if (!supabase || !draft) return
    const t = setTimeout(() => {
      supabase!.rpc('email_signature_preview', { p_html: draft.html ?? '' }).then(({ data }) => setPreview((data as string) ?? ''))
    }, 300)
    return () => clearTimeout(t)
  }, [draft])

  function edit(t: SignatureTemplate) {
    setDraft({
      id: t.id, name: t.name, description: t.description ?? '', html: t.body ?? '', logo: t.logo, logo_position: t.logo_position, logo_height: t.logo_height,
      mandatory: t.mandatory, ends: toLocalInput(t.ends_at), targets: t.targets.map((g) => ({ type: g.type, target: g.target })),
    })
  }

  async function save(applyAgain = false) {
    if (!supabase || !draft) return
    if (!draft.name.trim()) return toast.error('Give the template a name.')
    const ends = fromLocalInput(draft.ends)
    if (ends && new Date(ends) <= new Date() && !(await confirmAction('The end date and time has already passed, so this template is not used. Save it anyway?', { confirmLabel: ACTION.save }))) return
    setBusy(true)
    const { error } = await supabase.rpc('save_email_signature_template', {
      p: {
        id: draft.id ?? null, name: draft.name, description: draft.description, body: draft.html, logo: draft.logo,
        logo_position: draft.logo_position, logo_height: draft.logo_height, mandatory: draft.mandatory, ends_at: ends,
        targets: draft.targets, apply_again: applyAgain,
      },
    })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    toast.success(applyAgain ? 'Template saved and given to everyone it applies to again.' : 'Template saved.')
    setDraft(null)
    load()
  }

  async function archive(t: SignatureTemplate) {
    if (!supabase) return
    if (!t.archived && !(await confirmAction(`${confirmText.archive(`“${t.name}”`)} The people using it get their previous signature back.`, { confirmLabel: ACTION.archive }))) return
    const { error } = await supabase.rpc('archive_email_signature_template', { p_id: t.id, p_archived: !t.archived })
    if (error) return toast.error(friendlyError(error))
    toast.success(t.archived ? 'Template restored.' : 'Template archived.')
    load()
  }

  const shown = (templates ?? []).filter((t) => showArchived || !t.archived)
  const targetText = (t: { type: string; target: string | null }) => (t.type === 'everyone' ? 'Everyone' : nameOf(t.type, t.target))
  const blocked = useMemo(() => people.filter((p) => !p.sending?.allowed).length, [people])

  return (
    <div className="space-y-5">
      <AdminPageHeader title="Email Signatures">
        Signatures added after every email people send to customers. Give a template to everyone, or to chosen people, groups or
        departments. Mandatory templates cannot be changed by the people they are given to; optional ones can be kept or replaced. With
        an end date and time, everyone gets their previous signature back automatically.
      </AdminPageHeader>

      <section className={card}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Signature Templates</h2>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> {ACTION.showArchived}
            </label>
            <button type="button" className={buttonClass} onClick={() => setDraft(empty())}>
              Create Template
            </button>
          </div>
        </div>
        {templates === null ? (
          <p className="text-slate-500">{MESSAGE.loading}</p>
        ) : shown.length === 0 ? (
          <p className="text-slate-500">No signature templates yet. Everyone uses their own signature.</p>
        ) : (
          <ul className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,22rem),1fr))]">
            {shown.map((t) => (
              <li key={t.id} className={`space-y-2 rounded-md border border-slate-200 p-3 ${t.archived ? 'opacity-60' : ''}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{t.name}</span>
                  <span className={`rounded-full px-2 py-0.5 text-xs ${t.mandatory ? 'bg-red-100 text-red-800' : 'bg-blue-100 text-blue-800'}`}>{t.mandatory ? 'Mandatory' : 'Optional'}</span>
                  <span className={`rounded-full px-2 py-0.5 text-xs ${t.active ? 'bg-green-100 text-green-800' : 'bg-slate-100 text-slate-700'}`}>
                    {t.archived ? 'Archived' : t.active ? 'In use' : 'Ended'}
                  </span>
                </div>
                {t.description && <p className="text-xs text-slate-600">{t.description}</p>}
                <p className="text-xs text-slate-600">
                  Given to: {t.targets.length ? t.targets.map(targetText).join(', ') : 'nobody (people may choose it)'} · {t.people} {t.people === 1 ? 'person' : 'people'}
                  {t.ends_at && ` · ${untilText(t.ends_at)}`}
                </p>
                <SignatureView sig={{ html: t.body, logo: t.logo, logo_position: t.logo_position, logo_height: t.logo_height }} />
                <div className="flex flex-wrap gap-2">
                  {!t.archived && (
                    <button type="button" className={secondaryButtonClass} onClick={() => edit(t)}>
                      {ACTION.edit}
                    </button>
                  )}
                  <button type="button" className={secondaryButtonClass} onClick={() => archive(t)}>
                    {t.archived ? ACTION.restore : ACTION.archive}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={card}>
        <h2 className="mb-1 font-semibold">Who Uses Which Signature</h2>
        <p className="mb-3 text-slate-600">
          {blocked > 0
            ? `${blocked} ${blocked === 1 ? 'person has' : 'people have'} no company email address and cannot send emails to customers from the app.`
            : 'Everyone on the list can send emails to customers.'}
        </p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] text-left">
            <thead className="text-xs text-slate-600">
              <tr>
                <th className="py-1 pr-3 font-medium">Person</th>
                <th className="py-1 pr-3 font-medium">Signature in use</th>
                <th className="py-1 font-medium">Emails to customers</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {people.map((p) => (
                <tr key={p.email}>
                  <td className="py-1.5 pr-3">
                    {p.name}
                    <span className="block text-xs break-all text-slate-500">{p.email}</span>
                  </td>
                  <td className="py-1.5 pr-3">
                    {SOURCE_TEXT[p.source]}
                    {p.template_name && <span className="block text-xs text-slate-500">{p.template_name}{p.ends_at ? `, ${untilText(p.ends_at)}` : ''}</span>}
                  </td>
                  <td className="py-1.5">
                    {p.sending?.allowed ? (
                      <span className="text-green-700">Allowed, from {p.sending.address}</span>
                    ) : (
                      <span className="text-amber-800">Not permitted: no company address</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {draft && (
        <Modal
          wide
          title={draft.id ? `Edit Template: ${draft.name}` : 'Create Signature Template'}
          onClose={() => setDraft(null)}
          busy={busy}
          footer={
            <>
              <button type="button" className={secondaryButtonClass} onClick={() => setDraft(null)} disabled={busy}>
                {ACTION.cancel}
              </button>
              {draft.id && !draft.mandatory && (
                <button type="button" className={secondaryButtonClass} onClick={() => save(true)} disabled={busy} title="Everyone it is given to uses it again, even if they chose another signature since">
                  Save and Give Again
                </button>
              )}
              <button type="button" className={buttonClass} onClick={() => save(false)} disabled={busy}>
                {busy ? ACTION.saving : ACTION.save}
              </button>
            </>
          }
        >
          <div className="space-y-4 text-sm">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Name" htmlFor="sigt-name">
                <input id="sigt-name" className={inputClass} maxLength={120} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="For example Holiday signature" />
              </Field>
              <Field label="Description (optional)" htmlFor="sigt-desc">
                <input id="sigt-desc" className={inputClass} maxLength={500} value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
              </Field>
            </div>
            <SignatureFields idPrefix="sigt" value={draft} onChange={(v) => setDraft({ ...draft, ...v })} />
            <div>
              <span className="mb-1 block text-xs text-slate-600">Preview with your own details</span>
              <SignatureView sig={{ ...draft, html: preview || draft.html }} />
            </div>
            <fieldset className="space-y-1">
              <legend className="mb-1 font-medium">Can people change it?</legend>
              <label className="flex items-start gap-2">
                <input type="radio" name="sigt-mand" className="mt-1" checked={!draft.mandatory} onChange={() => setDraft({ ...draft, mandatory: false })} />
                <span>
                  Optional <span className="block text-xs text-slate-500">People it is given to may keep it, or go back to their own signature or another template. Anyone may choose it.</span>
                </span>
              </label>
              <label className="flex items-start gap-2">
                <input type="radio" name="sigt-mand" className="mt-1" checked={draft.mandatory} onChange={() => setDraft({ ...draft, mandatory: true })} />
                <span>
                  Mandatory <span className="block text-xs text-slate-500">People it is given to always use it and cannot change it.</span>
                </span>
              </label>
            </fieldset>
            <Field label="End date and time (optional, Halifax time)" htmlFor="sigt-ends" hint="After this moment the template stops and everyone gets their previous signature back.">
              <div className="flex flex-wrap gap-2">
                <input id="sigt-ends" type="datetime-local" className={`${inputClass} sm:w-60`} value={draft.ends} onChange={(e) => setDraft({ ...draft, ends: e.target.value })} />
                {draft.ends && (
                  <button type="button" className={secondaryButtonClass} onClick={() => setDraft({ ...draft, ends: '' })}>
                    No End Date
                  </button>
                )}
              </div>
            </Field>
            <div>
              <span className="mb-1 block font-medium">Given to</span>
              {draft.targets.length === 0 ? (
                <p className="text-xs text-slate-500">Nobody yet. Optional templates can still be chosen by anyone in Settings → Email Signature.</p>
              ) : (
                <ul className="mb-2 flex flex-wrap gap-1.5">
                  {draft.targets.map((t, i) => (
                    <li key={`${t.type}-${t.target}`} className="flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-xs">
                      {targetText(t)}
                      <button type="button" aria-label={`Remove ${targetText(t)}`} className="px-1" onClick={() => setDraft({ ...draft, targets: draft.targets.filter((_, j) => j !== i) })}>
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <TargetPicker value={newTarget} onChange={setNewTarget} />
                <button
                  type="button"
                  className={secondaryButtonClass}
                  disabled={newTarget.type !== 'everyone' && !newTarget.target}
                  onClick={() => {
                    const t = newTarget.type === 'everyone' ? { type: 'everyone' as const, target: null } : newTarget
                    if (!draft.targets.some((x) => x.type === t.type && x.target === t.target)) setDraft({ ...draft, targets: [...draft.targets, t] })
                  }}
                >
                  {ACTION.add}
                </button>
              </div>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
