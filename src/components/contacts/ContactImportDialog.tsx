// @permission-scope contacts.import, contacts.type
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  draftProblems,
  duplicatesInFile,
  findMatch,
  foldAddresses,
  guessColumns,
  IMPORT_FIELDS,
  rowToDraft,
  type ContactDraft,
  type ImportField,
  type ParsedRow,
} from '../../lib/contactRules'
import type { Contact } from '../../lib/contacts'
import { friendlyError } from '../../lib/format'
import { cleanRichText, isRichText, plainToHtml } from '../../lib/richText'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import { buttonClass, Modal, narrowInputClass, secondaryButtonClass } from '../form'
import SearchSelect from '../SearchSelect'
import Can from '../Can'
import { usePermissions } from '../../lib/permissions'

type Sheet = { name: string; rows: string[][] }
type Action = 'create' | 'update' | 'skip'
type Line = ParsedRow & { action: Action; matchId: string | null; note: string | null; problems: string[] }
type Result = { created: number; updated: number; skipped: number; problems: { row: number; name: string; message: string }[]; applied: boolean }

/** Reads every sheet of an .xlsx / .xls / .csv file in the browser (never uploaded). */
async function readSheets(file: File): Promise<Sheet[]> {
  const XLSX = await import('xlsx')
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false })
  return wb.SheetNames.map((name) => ({
    name,
    rows: (XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: '' }) as unknown[][]).map((r) => r.map((c) => String(c ?? '').trim())),
  })).filter((s) => s.rows.some((r) => r.some(Boolean)))
}

const notesHtml = (n: string | undefined) => (!n ? undefined : isRichText(n) ? cleanRichText(n) : plainToHtml(n))

/** Contacts from an Odoo export (or any spreadsheet): match columns, check duplicates, import. */
export default function ContactImportDialog({ existing, onClose, onDone }: { existing: Contact[]; onClose: () => void; onDone: () => void }) {
  const [step, setStep] = useState<'file' | 'columns' | 'preview'>('file')
  const [sheets, setSheets] = useState<Sheet[]>([])
  const [sheetIdx, setSheetIdx] = useState(0)
  const [columns, setColumns] = useState<ImportField[]>([])
  const [lines, setLines] = useState<Line[]>([])
  const [result, setResult] = useState<Result | null>(null)
  const [busy, setBusy] = useState(false)
  // Odoo's "Is a Company" column decides Person / Company, also for contacts already saved (0075).
  const canType = usePermissions().can('contacts.type', 'edit')
  const [typeFromFile, setTypeFromFile] = useState<boolean | null>(null)
  const sheet = sheets[sheetIdx]
  const headers = sheet?.rows[0] ?? []
  const data = useMemo(() => (sheet?.rows.slice(1) ?? []).filter((r) => r.some(Boolean)), [sheet])

  async function chooseFile(file: File | undefined) {
    if (!file) return
    try {
      const s = await readSheets(file)
      if (!s.length) return toast.error('This file has no rows.')
      setSheets(s)
      setSheetIdx(0)
      setColumns(guessColumns(s[0].rows[0] ?? []))
      setStep('columns')
    } catch {
      toast.error('This file could not be read. Save it as .xlsx or .csv and try again.')
    }
  }

  function buildPreview() {
    if (!columns.includes('name')) return toast.error('Match one column to Name.')
    const setType = canType && columns.includes('is_company') && typeFromFile !== false
    const parsed = foldAddresses(data.map((cells, i) => rowToDraft(cells, columns, i + 2)))
    const dups = duplicatesInFile(parsed.map((p) => p.draft))
    const lookup = existing.map((c) => ({ id: c.id, name: c.name, company: c.parent_name ?? c.company, emails: c.emails, is_company: c.is_company, archived: c.archived }))
    setLines(
      parsed.map((p, i) => {
        const problems = draftProblems(p.draft)
        const dupOf = dups.get(i)
        const match = findMatch(p.draft, lookup, setType)
        if (problems.length) return { ...p, action: 'skip', matchId: null, note: null, problems }
        if (dupOf !== undefined) return { ...p, action: 'skip', matchId: null, note: `Repeats row ${parsed[dupOf].row} of the file`, problems }
        return match ? { ...p, action: 'update', matchId: match.id, note: match.reason, problems } : { ...p, action: 'create', matchId: null, note: null, problems }
      }),
    )
    setResult(null)
    setStep('preview')
  }

  const payload = () =>
    lines.map((l) => {
      const d: ContactDraft = l.draft
      return { row: l.row, action: l.action, match_id: l.matchId, ...d, notes: notesHtml(d.notes), set_type: canType && columns.includes('is_company') && typeFromFile !== false }
    })

  async function run(apply: boolean) {
    if (!supabase) return
    setBusy(true)
    const { data: r, error } = await supabase.rpc('import_contacts', { p_rows: payload(), p_apply: apply })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    setResult(r as Result)
    if (apply) {
      toast.success(`Import finished: ${(r as Result).created} created, ${(r as Result).updated} updated.`)
      onDone()
    }
  }

  const counts = { create: lines.filter((l) => l.action === 'create').length, update: lines.filter((l) => l.action === 'update').length, skip: lines.filter((l) => l.action === 'skip').length }
  const byId = new Map(existing.map((c) => [c.id, c]))

  return (
    <Modal
      title="Import Contacts"
      onClose={onClose}
      busy={busy}
      wide
      footer={
        <>
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            {result?.applied ? ACTION.close : ACTION.cancel}
          </button>
          {step === 'columns' && (
            <button type="button" className={buttonClass} onClick={buildPreview}>
              Check the Rows
            </button>
          )}
          {step === 'preview' && !result?.applied && (
            <>
              <button type="button" className={secondaryButtonClass} onClick={() => setStep('columns')} disabled={busy}>
                ← Columns
              </button>
              <button type="button" className={secondaryButtonClass} onClick={() => run(false)} disabled={busy}>
                Check With the Database
              </button>
              <button type="button" className={buttonClass} onClick={() => run(true)} disabled={busy || counts.create + counts.update === 0}>
                {busy ? 'Importing…' : `Import ${counts.create + counts.update} Contacts`}
              </button>
            </>
          )}
        </>
      }
    >
      {step === 'file' && (
        <div className="space-y-3 text-sm">
          <p>
            In Odoo, open Contacts, switch to the list view, select the contacts (or all of them), then Action → Export. Choose “Export all data” or the fields you
            need (Name, Is a Company, Related Company, Job Position, Email, Phone, Mobile, Street, City, State, Zip, Country, Tags, Language, Fiscal Position,
            Website, Internal Notes, Address Type) and Export as .xlsx or .csv.
          </p>
          <p className="text-slate-600">The file is read here in the browser; it is not stored or uploaded.</p>
          <input type="file" accept=".xlsx,.xls,.csv" aria-label="Choose the exported file" onChange={(e) => chooseFile(e.target.files?.[0])} />
        </div>
      )}

      {step === 'columns' && sheet && (
        <div className="space-y-3 text-sm">
          {sheets.length > 1 && (
            <label className="flex items-center gap-2">
              <span>Sheet</span>
              <SearchSelect
                className={narrowInputClass}
                value={sheetIdx}
                onChange={(e) => {
                  const i = Number(e.target.value)
                  setSheetIdx(i)
                  setColumns(guessColumns(sheets[i].rows[0] ?? []))
                }}
              >
                {sheets.map((s, i) => (
                  <option key={s.name} value={i}>
                    {s.name}
                  </option>
                ))}
              </SearchSelect>
            </label>
          )}
          <p className="text-slate-600">
            {data.length} rows. Check what each column holds; columns set to “Do not import” are left out.
          </p>
          {columns.includes('is_company') && (
            <Can permission="contacts.type" level="edit">
              <label className="flex items-start gap-2 rounded-md border border-slate-200 bg-slate-50 p-2">
                <input type="checkbox" className="mt-1" checked={typeFromFile !== false} onChange={(e) => setTypeFromFile(e.target.checked)} />
                <span>
                  Set Person / Company from the file’s “Is a Company” column, also for contacts already saved (for example people imported earlier that are really companies).
                </span>
              </label>
            </Can>
          )}
          <div className="overflow-x-auto rounded-md border border-slate-200">
            <table className="w-full min-w-[36rem] text-left">
              <thead className="bg-slate-50 text-xs text-slate-500">
                <tr>
                  <th className="px-3 py-2 font-medium">Column in the file</th>
                  <th className="px-3 py-2 font-medium">Example</th>
                  <th className="px-3 py-2 font-medium">Import as</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {headers.map((h, i) => (
                  <tr key={i}>
                    <td className="px-3 py-1.5 font-medium">{h || `Column ${i + 1}`}</td>
                    <td className="max-w-[14rem] truncate px-3 py-1.5 text-slate-600">{data.find((r) => r[i])?.[i] ?? ''}</td>
                    <td className="px-3 py-1.5">
                      <SearchSelect
                        aria-label={`Import ${h || `column ${i + 1}`} as`}
                        className={`${narrowInputClass} py-1`}
                        value={columns[i] ?? 'ignore'}
                        onChange={(e) => setColumns(columns.map((c, j) => (j === i ? (e.target.value as ImportField) : c)))}
                      >
                        {IMPORT_FIELDS.map((f) => (
                          <option key={f.key} value={f.key}>
                            {f.label}
                          </option>
                        ))}
                      </SearchSelect>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {step === 'preview' && (
        <div className="space-y-3 text-sm">
          <p>
            <strong>{counts.create}</strong> new, <strong>{counts.update}</strong> to update (only empty fields are filled, nothing saved is replaced),{' '}
            <strong>{counts.skip}</strong> skipped. People are linked to their company by name; Odoo invoice and delivery addresses become the company’s
            billing and shipping addresses. New tags, tax regions and languages are added to their lists.
          </p>
          {result && (
            <div className={`rounded-md px-3 py-2 ${result.problems.length ? 'bg-amber-50 text-amber-900' : 'bg-green-50 text-green-800'}`} role="status">
              {result.applied ? 'Imported' : 'The database check found'}: {result.created} to create, {result.updated} to update, {result.skipped} skipped.
              {result.problems.length > 0 && (
                <ul className="mt-1 list-disc pl-5">
                  {result.problems.map((p, i) => (
                    <li key={i}>
                      Row {p.row} ({p.name || 'no name'}): {p.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="max-h-[50vh] overflow-auto rounded-md border border-slate-200">
            <table className="w-full min-w-[44rem] text-left">
              <thead className="sticky top-0 bg-slate-50 text-xs text-slate-500">
                <tr>
                  <th className="px-3 py-2 font-medium">Row</th>
                  <th className="px-3 py-2 font-medium">Name</th>
                  <th className="px-3 py-2 font-medium">Company / email</th>
                  <th className="px-3 py-2 font-medium">Check</th>
                  <th className="px-3 py-2 font-medium">What to do</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {lines.map((l, i) => (
                  <tr key={l.row} className={l.problems.length ? 'bg-red-50' : l.note ? 'bg-amber-50' : ''}>
                    <td className="px-3 py-1.5 tabular-nums">{l.row}</td>
                    <td className="px-3 py-1.5">
                      <span className="font-medium">{l.draft.name || '(no name)'}</span>
                      <span className="block text-xs text-slate-500">{l.draft.is_company ? 'Company' : 'Person'}</span>
                    </td>
                    <td className="max-w-[14rem] px-3 py-1.5 text-xs">
                      {l.draft.company_name && <span className="block truncate">{l.draft.company_name}</span>}
                      <span className="block truncate text-slate-600">{l.draft.emails.join(', ')}</span>
                    </td>
                    <td className="max-w-[16rem] px-3 py-1.5 text-xs">
                      {l.problems.length > 0 ? (
                        <span className="text-red-700">{l.problems.join('. ')}</span>
                      ) : l.note ? (
                        <span>
                          {l.note}
                          {l.matchId && byId.get(l.matchId) && <span className="block text-slate-600">Saved as: {byId.get(l.matchId)!.name}</span>}
                        </span>
                      ) : (
                        <span className="text-green-700">New</span>
                      )}
                    </td>
                    <td className="px-3 py-1.5">
                      <SearchSelect
                        aria-label={`What to do with row ${l.row}`}
                        className={`${narrowInputClass} py-1`}
                        value={l.action}
                        disabled={l.problems.length > 0 || Boolean(result?.applied)}
                        onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, action: e.target.value as Action } : x)))}
                      >
                        <option value="create">Create new</option>
                        {l.matchId && <option value="update">Update the saved contact</option>}
                        <option value="skip">Skip</option>
                      </SearchSelect>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Modal>
  )
}
