// @permission-scope contacts.type
// @live-exempt only previews and saves; the lists that open it reload live.
/**
 * Person ↔ Company for one contact or many (migration 0075,
 * `change_contact_type`). It first asks the database how many will change,
 * shows that, and when companies with people become people asks what happens
 * to those people (stay without a company, or move to another company).
 * History, orders, machines and files stay on the same record.
 */
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import Can from '../Can'
import { buttonClass, Modal, secondaryButtonClass } from '../form'
import ContactPicker from './ContactPicker'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'

type Preview = { change: number; already: number; people: number; companies_with_people: number }

export default function ChangeTypeDialog({
  ids,
  toCompany,
  onClose,
  onDone,
}: {
  ids: string[]
  toCompany: boolean
  onClose: () => void
  onDone: (changed: number) => void
}) {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [people, setPeople] = useState<'unlink' | 'move'>('unlink')
  const [moveTo, setMoveTo] = useState('')
  const [busy, setBusy] = useState(false)
  const target = toCompany ? 'company' : 'person'
  const targets = toCompany ? 'companies' : 'people'

  useEffect(() => {
    if (!supabase) return
    let live = true
    supabase
      .rpc('change_contact_type', { p_ids: ids, p_is_company: toCompany, p_apply: false })
      .then(({ data, error: e }) => {
        if (!live) return
        if (e) setError(friendlyError(e))
        else setPreview(data as Preview)
      })
    return () => {
      live = false
    }
  }, [ids, toCompany])

  async function apply() {
    if (!supabase || !preview) return
    setBusy(true)
    const withPeople = preview.people > 0
    const { data, error: e } = await supabase.rpc('change_contact_type', {
      p_ids: ids,
      p_is_company: toCompany,
      p_people: withPeople ? people : null,
      p_move_to: withPeople && people === 'move' ? moveTo || null : null,
      p_apply: true,
    })
    setBusy(false)
    if (e) return setError(friendlyError(e))
    const changed = (data as Preview).change
    toast.success(changed === 1 ? `1 contact is now a ${target}.` : `${changed} contacts are now ${targets}.`)
    onDone(changed)
  }

  const needsCompany = !!preview && preview.people > 0 && people === 'move' && !moveTo
  return (
    <Modal
      title={toCompany ? 'Change Type to Company' : 'Change Type to Person'}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            {ACTION.cancel}
          </button>
          <Can permission="contacts.type" level="edit">
            <button type="button" className={buttonClass} onClick={apply} disabled={busy || !preview || preview.change === 0 || needsCompany}>
              {busy ? 'Changing…' : preview && preview.change > 0 ? `Change ${preview.change} ${preview.change === 1 ? 'Contact' : 'Contacts'}` : ACTION.confirm}
            </button>
          </Can>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        {!preview && !error && <p className="text-slate-500">Checking the selected contacts…</p>}
        {preview && (
          <>
            <p>
              {preview.change === 0
                ? `Every selected contact is already a ${target}. Nothing will change.`
                : `${preview.change} ${preview.change === 1 ? 'contact' : 'contacts'} will become ${preview.change === 1 ? `a ${target}` : targets}.`}
              {preview.already > 0 && preview.change > 0 && ` ${preview.already} already ${preview.already === 1 ? 'is a' : 'are'} ${preview.already === 1 ? target : targets} and will not change.`}
            </p>
            {preview.change > 0 && (
              <p className="text-slate-600">
                Their history, notes, orders, machines, service calls and files stay with them.
                {toCompany ? ' A company has no job title and does not belong to another company.' : ' A person can then be linked to a company.'}
              </p>
            )}
            {preview.people > 0 && (
              <fieldset className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3">
                <legend className="px-1 font-medium">
                  {preview.people} {preview.people === 1 ? 'person is' : 'people are'} linked to {preview.companies_with_people === 1 ? 'this company' : 'these companies'}
                </legend>
                <label className="flex items-start gap-2">
                  <input type="radio" name="people" className="mt-1" checked={people === 'unlink'} onChange={() => setPeople('unlink')} />
                  <span>Keep them without a company (their company name stays as text)</span>
                </label>
                <label className="flex items-start gap-2">
                  <input type="radio" name="people" className="mt-1" checked={people === 'move'} onChange={() => setPeople('move')} />
                  <span>Move them to another company</span>
                </label>
                {people === 'move' && (
                  <ContactPicker aria-label="Company the people move to" kind="company" value={moveTo} onChange={(id) => setMoveTo(id)} create={false} placeholder="Type the company’s name" />
                )}
              </fieldset>
            )}
          </>
        )}
        {error && <p className="font-medium text-red-700">{error}</p>}
      </div>
    </Modal>
  )
}
