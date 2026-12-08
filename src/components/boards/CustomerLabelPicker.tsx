// @permission-scope boards.card.customer_label
import { useState } from 'react'
import { customerLabelText, type Card } from '../../lib/boards'
import ContactPicker from '../contacts/ContactPicker'
import Can from '../Can'
import Icon from '../Icon'
import { inputClass } from '../form'

/**
 * The customer label on a card: "Company (or the person's name) – State, Country".
 * Pick a contact (the shared ContactPicker; it fills in the text) or type any text.
 */
export default function CustomerLabelPicker({ card, editable, busy, onSave }: { card: Card; editable: boolean; busy: boolean; onSave: (text: string | null) => void }) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(card.customer_label ?? '')

  if (!editing)
    return (
      <div className="space-y-1.5">
        {card.customer_label ? (
          <span className="inline-flex max-w-full items-center gap-1 rounded bg-violet-100 px-2 py-0.5 text-xs font-medium text-violet-900">
            <Icon name="user" className="h-3 w-3 shrink-0" />
            <span className="break-words">{card.customer_label}</span>
          </span>
        ) : (
          <p className="text-xs text-slate-500">No customer label.</p>
        )}
        {editable && (
          <Can permission="boards.card.customer_label" level="edit">
            <div className="flex gap-3 text-xs">
              <button
                type="button"
                className="text-slate-600 underline"
                onClick={() => {
                  setText(card.customer_label ?? '')
                  setEditing(true)
                }}
              >
                {card.customer_label ? 'Change' : 'Add Customer Label'}
              </button>
              {card.customer_label && (
                <button type="button" className="text-red-700 underline" disabled={busy} onClick={() => onSave(null)}>
                  Remove
                </button>
              )}
            </div>
          </Can>
        )}
      </div>
    )

  return (
    <Can permission="boards.card.customer_label" level="edit">
      <div className="space-y-1.5">
        <ContactPicker
          aria-label="Choose a contact for the label"
          className={`${inputClass} py-1`}
          placeholder="Find a contact: name, company, email, phone or city"
          value=""
          create={false}
          onChange={(_id, c) => {
            if (!c) return
            onSave(customerLabelText({ name: c.name, company: c.is_company ? null : c.parent_name || c.company, state_province: c.state_province, country: c.country }))
            setEditing(false)
          }}
        />
        <input
          aria-label="Customer label"
          className={`${inputClass} py-1`}
          placeholder="Or type any label"
          value={text}
          maxLength={200}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setEditing(false)
            if (e.key === 'Enter' && text.trim()) {
              onSave(text.trim())
              setEditing(false)
            }
          }}
        />
        <div className="flex gap-2">
          <button
            type="button"
            className="rounded bg-slate-900 px-2 py-1 text-xs font-medium text-white disabled:opacity-50"
            disabled={busy || !text.trim()}
            onClick={() => {
              onSave(text.trim())
              setEditing(false)
            }}
          >
            Save Changes
          </button>
          <button type="button" className="rounded border border-slate-300 px-2 py-1 text-xs" onClick={() => setEditing(false)}>
            Cancel
          </button>
        </div>
      </div>
    </Can>
  )
}
