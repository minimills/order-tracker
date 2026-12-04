// @permission-scope contacts.create
/* Opened only inside <Can permission="contacts.create" level="edit">; save_contact() checks it again. */
import { useState } from 'react'
import { toast } from 'sonner'
import { buttonClass, Field, inputClass, Modal, secondaryButtonClass } from '../form'
import { saveContact } from '../../lib/contacts'
import { usePermissions } from '../../lib/permissions'
import { ACTION } from '../../lib/wording'

/**
 * Contacts → a company → "Add Person": a pop-up form for a person who works
 * at the company. The person is saved already linked to it (parent_id), so
 * they appear in the company's People list straight away.
 */
export default function AddPersonDialog({ company, onClose, onCreated }: { company: { id: string; name: string; country?: string | null; state_province?: string | null }; onClose: () => void; onCreated: (id: string) => void }) {
  const { can } = usePermissions()
  const canContact = can('customer.contact', 'edit')
  const [name, setName] = useState('')
  const [jobTitle, setJobTitle] = useState('')
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [busy, setBusy] = useState(false)

  async function create() {
    if (!name.trim()) return toast.error('Enter the person’s name.')
    setBusy(true)
    const p: Record<string, unknown> = {
      name: name.trim(),
      is_company: false,
      parent_id: company.id,
      job_title: jobTitle.trim() || null,
      country: company.country ?? null,
      state_province: company.state_province ?? null,
    }
    if (canContact) {
      p.emails = email.trim() ? [email.trim()] : []
      p.phones = phone.trim() ? [{ label: 'Work', number: phone.trim() }] : []
    }
    const r = await saveContact(p)
    setBusy(false)
    if (r.error || !r.id) return toast.error(r.error ?? 'The person could not be added. Try again.')
    toast.success(`${name.trim()} added to ${company.name}.`)
    onCreated(r.id)
  }

  return (
    <Modal
      title={`Add a Person to ${company.name}`}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} onClick={create} disabled={busy}>
            {busy ? ACTION.saving : 'Add Person'}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">The person is linked to {company.name}. More details can be added on their own page later.</p>
        <Field label="Name" htmlFor="ap-name">
          <input id="ap-name" className={inputClass} value={name} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} />
        </Field>
        <Field label="Job title (optional)" htmlFor="ap-title">
          <input id="ap-title" className={inputClass} value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} />
        </Field>
        {canContact && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Email (optional)" htmlFor="ap-email">
              <input id="ap-email" type="email" className={inputClass} value={email} onChange={(e) => setEmail(e.target.value)} />
            </Field>
            <Field label="Phone (optional)" htmlFor="ap-phone">
              <input id="ap-phone" type="tel" className={inputClass} value={phone} onChange={(e) => setPhone(e.target.value)} />
            </Field>
          </div>
        )}
      </div>
    </Modal>
  )
}
