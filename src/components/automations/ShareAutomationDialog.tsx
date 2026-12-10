// @permission-scope automations.share
import { useState } from 'react'
import { toast } from 'sonner'
import { Modal, buttonClass, narrowInputClass, secondaryButtonClass } from '../form'
import { shareAutomation, type AutomationRow, type Choices, type Share } from '../../lib/automations'
import { friendlyError } from '../../lib/format'
import { ACTION } from '../../lib/wording'
import SearchSelect from '../SearchSelect'

/** Share with chosen people, groups or departments: they can see and use it, and edit it only if allowed. */
export default function ShareAutomationDialog({ automation, choices, onClose, onSaved }: { automation: AutomationRow; choices: Choices; onClose: () => void; onSaved: () => void }) {
  const [shares, setShares] = useState<Share[]>(automation.shares.map((s) => ({ type: s.type, target: s.target, can_edit: s.can_edit })))
  const [type, setType] = useState<Share['type']>('user')
  const [busy, setBusy] = useState(false)
  const options =
    type === 'user'
      ? choices.people.filter((p) => p.email !== automation.owner_email).map((p) => ({ id: p.email, name: p.name }))
      : type === 'group'
        ? choices.groups.filter((g) => g.can_message)
        : choices.departments.filter((d) => d.can_message)
  const nameOf = (s: Share) =>
    s.type === 'user'
      ? (choices.people.find((p) => p.email === s.target)?.name ?? s.target)
      : s.type === 'group'
        ? `Group: ${choices.groups.find((g) => g.id === s.target)?.name ?? 'removed group'}`
        : `Department: ${choices.departments.find((d) => d.id === s.target)?.name ?? 'removed department'}`

  async function save() {
    setBusy(true)
    try {
      await shareAutomation(automation.id, shares)
      toast.success('Sharing saved.')
      onSaved()
      onClose()
    } catch (e) {
      toast.error(friendlyError(e as { message?: string }))
    }
    setBusy(false)
  }

  return (
    <Modal
      title={`Share: ${automation.name}`}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose}>
            {ACTION.cancel}
          </button>
          <button type="button" className={buttonClass} disabled={busy} onClick={save}>
            {busy ? ACTION.saving : ACTION.save}
          </button>
        </>
      }
    >
      <p className="text-sm text-slate-600">
        People you share with can see this automation, test it and copy it. Allow editing only for people you trust: it keeps running with your
        permissions. You can share with people, groups and departments you are allowed to message.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <SearchSelect aria-label="Share with" className={`${narrowInputClass} w-40`} value={type} onChange={(e) => setType(e.target.value as Share['type'])}>
          <option value="user">A person</option>
          <option value="group">A group</option>
          <option value="department">A department</option>
        </SearchSelect>
        <SearchSelect
          aria-label="Which"
          className={`${narrowInputClass} min-w-48 flex-1`}
          value=""
          onChange={(e) => {
            const v = e.target.value
            if (v && !shares.some((s) => s.type === type && s.target === v)) setShares([...shares, { type, target: v, can_edit: false }])
          }}
        >
          <option value="">Select…</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </SearchSelect>
      </div>
      <ul className="mt-3 space-y-2">
        {shares.map((s, i) => (
          <li key={`${s.type}:${s.target}`} className="flex flex-wrap items-center gap-3 rounded-md border border-slate-200 px-3 py-2 text-sm">
            <span className="min-w-0 flex-1 break-words">{nameOf(s)}</span>
            <label className="flex items-center gap-1.5 text-slate-600">
              <input type="checkbox" checked={s.can_edit} onChange={(e) => setShares(shares.map((x, j) => (j === i ? { ...x, can_edit: e.target.checked } : x)))} /> Allowed to edit
            </label>
            <button type="button" aria-label={`Remove ${nameOf(s)}`} className="text-slate-500 hover:text-red-700" onClick={() => setShares(shares.filter((_, j) => j !== i))}>
              ✕
            </button>
          </li>
        ))}
        {shares.length === 0 && <li className="text-sm text-slate-500">Not shared with anyone.</li>}
      </ul>
    </Modal>
  )
}
