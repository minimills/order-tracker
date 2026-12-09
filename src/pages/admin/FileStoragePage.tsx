// @permission-scope admin.files
import { useCallback, useEffect, useState, type ChangeEvent } from 'react'
import { toast } from 'sonner'
import AdminPageHeader from '../../components/admin/AdminPageHeader'
import Icon from '../../components/Icon'
import { buttonClass, cardGridClass, Field, inputClass, Modal, narrowInputClass, secondaryButtonClass, Switch } from '../../components/form'
import { callFunction } from '../../lib/edgeFunction'
import { DEFAULT_FILE_SETTINGS, formatBytes, RECORD_LABELS, type FileSettings } from '../../lib/fileRules'
import UsageBar, { type Usage } from '../../components/files/UsageBar'
import { loadFileSettings } from '../../lib/files'
import { friendlyError } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { ACTION } from '../../lib/wording'
import SearchSelect from '../../components/SearchSelect'
import { useLiveReload } from '../../lib/live'

type R2Status = { configured: boolean; reachable: boolean; error?: string; bucket?: string }
type Row = {
  id: string
  record_type: string
  name: string
  content_type: string
  size_bytes: number
  is_photo: boolean
  uploaded_by_name: string | null
  created_at: string
  archived: boolean
  archived_at: string | null
  archived_by: string | null
}

const APP_ORIGINS = ['https://order.minimills.net', 'http://localhost:5173']
/** The CORS policy the R2 bucket needs so browsers may send files straight to it. */
const CORS_POLICY = JSON.stringify(
  [{ AllowedOrigins: APP_ORIGINS, AllowedMethods: ['PUT', 'GET', 'HEAD'], AllowedHeaders: ['content-type'], ExposeHeaders: ['ETag'], MaxAgeSeconds: 3600 }],
  null,
  2,
)
const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Halifax', month: 'short', day: 'numeric', year: 'numeric' })

/** Admin → File Storage: set-up check, limits, storage used, archived files. */
export default function FileStoragePage() {
  const [usage, setUsage] = useState<Usage | null>(null)
  const [r2, setR2] = useState<R2Status | null>(null)
  const [checking, setChecking] = useState(false)
  const [settings, setSettings] = useState<FileSettings>(DEFAULT_FILE_SETTINGS)
  const [form, setForm] = useState<Record<keyof FileSettings, string>>({
    max_file_mb: '25',
    photo_long_side: '1600',
    photo_target_kb: '300',
    free_limit_gb: '10',
    warn_percent: '80',
    stop_at_limit: 'true',
    email_attach_mb: '15',
  })
  const [rows, setRows] = useState<Row[]>([])
  const [show, setShow] = useState<'archived' | 'largest'>('archived')
  const [q, setQ] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [deleting, setDeleting] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)

  const loadUsage = useCallback(async () => {
    if (!supabase) return
    const { data, error } = await supabase.rpc('file_storage_usage')
    if (error) toast.error(friendlyError(error))
    else setUsage(data as Usage)
  }, [])
  useLiveReload(['file_storage_usage'], loadUsage)
  const checkR2 = useCallback(async () => {
    setChecking(true)
    const r = await callFunction<R2Status>('files', { action: 'status' })
    setR2(r.ok ? r.data : { configured: false, reachable: false, error: r.message })
    setChecking(false)
  }, [])
  const loadRows = useCallback(async () => {
    if (!supabase) return
    const { data, error } = await supabase.rpc('admin_file_list', { p: { show, q } })
    if (error) return toast.error(friendlyError(error))
    setRows((data as Row[] | null) ?? [])
    setSelected(new Set())
  }, [show, q])
  useLiveReload(['admin_file_list'], loadRows)

  useEffect(() => {
    // Each loader only sets state after the answer arrives.
    // oxlint-disable-next-line react/set-state-in-effect
    void loadUsage()
    void checkR2()
    loadFileSettings(true).then((s) => {
      setSettings(s)
      setForm(Object.fromEntries(Object.entries(s).map(([k, v]) => [k, String(v)])) as Record<keyof FileSettings, string>)
    })
  }, [loadUsage, checkR2])
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect
    void loadRows()
  }, [loadRows])

  async function saveSettings() {
    if (!supabase) return
    setBusy(true)
    const p = {
      max_file_mb: Number(form.max_file_mb),
      photo_long_side: Number(form.photo_long_side),
      photo_target_kb: Number(form.photo_target_kb),
      free_limit_gb: Number(form.free_limit_gb),
      warn_percent: Number(form.warn_percent),
      stop_at_limit: form.stop_at_limit === 'true',
      email_attach_mb: Number(form.email_attach_mb),
    }
    const { data, error } = await supabase.rpc('set_file_settings', { p })
    setBusy(false)
    if (error) return toast.error(friendlyError(error))
    setSettings(data as FileSettings)
    void loadFileSettings(true)
    toast.success('File storage settings saved.')
    void loadUsage()
  }

  async function purge() {
    setBusy(true)
    const r = await callFunction<{ deleted: number; problems: string[] }>('files', { action: 'purge', ids: [...selected] })
    setBusy(false)
    if (!r.ok) return toast.error(r.message)
    setDeleting(false)
    setTyped('')
    if (r.data.problems.length) toast.error(`${r.data.deleted} deleted. Not deleted: ${r.data.problems.join(' ')}`)
    else toast.success(`${r.data.deleted} ${r.data.deleted === 1 ? 'file was' : 'files were'} permanently deleted.`)
    void loadRows()
    void loadUsage()
  }

  async function cleanup() {
    setBusy(true)
    const r = await callFunction<{ removed: number }>('files', { action: 'cleanup' })
    setBusy(false)
    if (!r.ok) return toast.error(r.message)
    toast.success(`${r.data.removed} unfinished ${r.data.removed === 1 ? 'upload was' : 'uploads were'} removed.`)
    void loadUsage()
  }

  const ready = r2?.configured && r2.reachable
  const setNum = (k: keyof FileSettings) => (e: ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value })
  const selectedBytes = rows.filter((r) => selected.has(r.id)).reduce((a, r) => a + r.size_bytes, 0)

  return (
    <div className="space-y-5">
      <AdminPageHeader title="File Storage">
        Photos and files are kept in a private Cloudflare R2 bucket, not in Supabase. People only reach a file through a link that lasts 5 minutes, made after the
        app checks they may see the record it belongs to.
      </AdminPageHeader>

      <div className={cardGridClass}>
        <section className="rounded-lg border border-slate-200 bg-white p-4 text-sm" data-setting="files-setup">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold">Set-Up</h2>
            <button type="button" className={secondaryButtonClass} onClick={() => void checkR2()} disabled={checking}>
              {checking ? 'Checking…' : 'Check Again'}
            </button>
          </div>
          {!r2 ? (
            <p className="text-slate-500">Checking…</p>
          ) : (
            <ul className="space-y-2">
              <li className="flex items-start gap-2">
                <Icon name={r2.configured ? 'check' : 'alert'} className={`mt-0.5 h-4 w-4 shrink-0 ${r2.configured ? 'text-green-700' : 'text-amber-700'}`} />
                <span>
                  {r2.configured
                    ? 'The Cloudflare R2 keys are saved in Supabase.'
                    : 'The Cloudflare R2 keys are not saved yet: add R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET in Supabase → Edge Functions → Secrets, and deploy the “files” Edge Function.'}
                </span>
              </li>
              {r2.configured && (
                <li className="flex items-start gap-2">
                  <Icon name={r2.reachable ? 'check' : 'alert'} className={`mt-0.5 h-4 w-4 shrink-0 ${r2.reachable ? 'text-green-700' : 'text-red-700'}`} />
                  <span>{r2.reachable ? `The bucket “${r2.bucket}” answers.` : r2.error}</span>
                </li>
              )}
              {!r2.configured && r2.error && !/not set up/i.test(r2.error) && <li className="text-red-700">{r2.error}</li>}
            </ul>
          )}
          <details className="mt-3">
            <summary className="cursor-pointer text-slate-700">CORS policy for the bucket (needed for uploads from the browser)</summary>
            <p className="mt-2 text-xs text-slate-600">In Cloudflare → R2 → your bucket → Settings → CORS Policy → Add CORS policy, paste this and save:</p>
            <pre className="mt-2 overflow-x-auto rounded-md bg-slate-50 p-2 text-xs">{CORS_POLICY}</pre>
            <button
              type="button"
              className={`${secondaryButtonClass} mt-2`}
              onClick={() => navigator.clipboard.writeText(CORS_POLICY).then(() => toast.success('Copied.'))}
            >
              {ACTION.copy}
            </button>
          </details>
          {ready && <p className="mt-3 text-xs text-slate-500">If uploads fail with “could not be sent” while this says the bucket answers, the CORS policy is missing or does not list this address.</p>}
        </section>

        <section className="rounded-lg border border-slate-200 bg-white p-4 text-sm">
          <h2 className="mb-3 font-semibold">Storage Used</h2>
          {!usage ? (
            <p className="text-slate-500">Loading…</p>
          ) : (
            <div className="space-y-3">
              <UsageBar usage={usage} />
              <dl className="grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
                {(
                  [
                    ['Files', usage.files],
                    ['Photos', usage.photos],
                    ['Archived', usage.archived_files],
                    ['Added this month', usage.uploads_this_month],
                  ] as const
                ).map(([label, n]) => (
                  <div key={label} className="rounded-md bg-slate-50 px-2 py-2">
                    <dt className="text-xs text-slate-500">{label}</dt>
                    <dd className="text-lg font-semibold">{n.toLocaleString('en-CA')}</dd>
                  </div>
                ))}
              </dl>
              {Object.keys(usage.by_type).length > 0 && (
                <ul className="divide-y divide-slate-100">
                  {Object.entries(usage.by_type).map(([t, v]) => (
                    <li key={t} className="flex justify-between py-1">
                      <span>{RECORD_LABELS[t] ?? t}</span>
                      <span className="text-slate-600">
                        {v.files} · {formatBytes(v.bytes)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {usage.pending_stale > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-slate-50 px-3 py-2">
                  <span>{usage.pending_stale} uploads were started but never finished.</span>
                  <button type="button" className={secondaryButtonClass} onClick={cleanup} disabled={busy || !ready}>
                    Clean Up Unfinished Uploads
                  </button>
                </div>
              )}
              <p className="text-xs text-slate-500">
                The Cloudflare R2 free plan includes 10 GB of storage, 1 million uploads and 10 million views a month, and no charge for downloads. Archived files
                still use space until they are permanently deleted.
              </p>
            </div>
          )}
        </section>

        <section className="rounded-lg border border-slate-200 bg-white p-4 text-sm" data-setting="files-limits">
          <h2 className="mb-3 font-semibold">Upload Limits</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Largest file (MB)" htmlFor="fs-max" hint="Files other than photos keep their size up to this.">
              <input id="fs-max" inputMode="decimal" className={`${narrowInputClass} w-28`} value={form.max_file_mb} onChange={setNum('max_file_mb')} />
            </Field>
            <Field label="Photo long side (pixels)" htmlFor="fs-long" hint="Photos are made this size in the browser before sending.">
              <input id="fs-long" inputMode="numeric" className={`${narrowInputClass} w-28`} value={form.photo_long_side} onChange={setNum('photo_long_side')} />
            </Field>
            <Field label="Photo file size (KB)" htmlFor="fs-kb" hint="About this size after compression.">
              <input id="fs-kb" inputMode="numeric" className={`${narrowInputClass} w-28`} value={form.photo_target_kb} onChange={setNum('photo_target_kb')} />
            </Field>
            <Field label="Free storage limit (GB)" htmlFor="fs-limit" hint="10 GB on the Cloudflare R2 free plan.">
              <input id="fs-limit" inputMode="decimal" className={`${narrowInputClass} w-28`} value={form.free_limit_gb} onChange={setNum('free_limit_gb')} />
            </Field>
            <Field label="Email attachments, total per email (MB)" htmlFor="fs-email" hint="Attach Files on emails sent from the app. Most mail servers refuse emails over 20–25 MB.">
              <input id="fs-email" inputMode="decimal" className={`${narrowInputClass} w-28`} value={form.email_attach_mb} onChange={setNum('email_attach_mb')} />
            </Field>
            <Field label="Warn at (% used)" htmlFor="fs-warn" hint="Shown on System Status and here.">
              <input id="fs-warn" inputMode="numeric" className={`${narrowInputClass} w-28`} value={form.warn_percent} onChange={setNum('warn_percent')} />
            </Field>
            <div>
              <span className="mb-1 block text-sm font-medium text-slate-700">Refuse uploads when full</span>
              <div className="flex items-center gap-2">
                <Switch
                  checked={form.stop_at_limit === 'true'}
                  onChange={(on) => setForm({ ...form, stop_at_limit: on ? 'true' : 'false' })}
                  label="Refuse uploads when the free limit is reached"
                />
                <span className="text-xs text-slate-500">{form.stop_at_limit === 'true' ? 'Enabled: storage never costs money' : 'Disabled: Cloudflare may charge'}</span>
              </div>
            </div>
          </div>
          <button type="button" className={`${buttonClass} mt-4`} onClick={saveSettings} disabled={busy}>
            {ACTION.save}
          </button>
          <p className="mt-2 text-xs text-slate-500">
            Now: files up to {settings.max_file_mb} MB, photos {settings.photo_long_side} px / about {settings.photo_target_kb} KB.
          </p>
        </section>
      </div>

      <section className="rounded-lg border border-slate-200 bg-white text-sm" data-setting="files-archived" aria-label="Files">
        <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 px-4 py-3">
          <h2 className="font-semibold">{show === 'archived' ? 'Archived Files' : 'Largest Files'}</h2>
          <SearchSelect aria-label="Which files" className={`${narrowInputClass} py-1`} value={show} onChange={(e) => setShow(e.target.value as 'archived' | 'largest')}>
            <option value="archived">Archived files</option>
            <option value="largest">Largest files</option>
          </SearchSelect>
          <input aria-label="Search by name or person" className={`${inputClass} max-w-xs py-1`} placeholder="Search by name or person" value={q} onChange={(e) => setQ(e.target.value)} />
          {show === 'archived' && selected.size > 0 && (
            <button type="button" className={`${secondaryButtonClass} ml-auto text-red-700`} onClick={() => setDeleting(true)} disabled={!ready}>
              {ACTION.permanentlyDelete} ({selected.size})
            </button>
          )}
        </div>
        {show === 'archived' && <p className="px-4 pt-2 text-xs text-slate-500">Files are archived from the record they belong to. Only archived files can be permanently deleted here.</p>}
        {rows.length === 0 ? (
          <p className="px-4 py-6 text-center text-slate-500">{show === 'archived' ? 'No archived files.' : 'No files yet.'}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[40rem] text-left">
              <thead className="text-xs text-slate-500">
                <tr>
                  {show === 'archived' && (
                    <th className="px-4 py-2">
                      <input
                        type="checkbox"
                        aria-label={ACTION.selectAll}
                        checked={selected.size === rows.length}
                        onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())}
                      />
                    </th>
                  )}
                  <th className="px-4 py-2 font-medium">File</th>
                  <th className="px-4 py-2 font-medium">Belongs to</th>
                  <th className="px-4 py-2 text-right font-medium">Size</th>
                  <th className="px-4 py-2 font-medium">Added</th>
                  {show === 'archived' && <th className="px-4 py-2 font-medium">Archived</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((r) => (
                  <tr key={r.id}>
                    {show === 'archived' && (
                      <td className="px-4 py-1.5">
                        <input
                          type="checkbox"
                          aria-label={`${ACTION.select} ${r.name}`}
                          checked={selected.has(r.id)}
                          onChange={(e) => {
                            const next = new Set(selected)
                            if (e.target.checked) next.add(r.id)
                            else next.delete(r.id)
                            setSelected(next)
                          }}
                        />
                      </td>
                    )}
                    <td className="max-w-[16rem] truncate px-4 py-1.5">
                      <Icon name={r.is_photo ? 'image' : 'file'} className="mr-1 inline h-3.5 w-3.5 align-[-0.125em] text-slate-500" />
                      {r.name}
                    </td>
                    <td className="px-4 py-1.5">{RECORD_LABELS[r.record_type] ?? r.record_type}</td>
                    <td className="px-4 py-1.5 text-right tabular-nums">{formatBytes(r.size_bytes)}</td>
                    <td className="px-4 py-1.5">
                      {dateFmt.format(new Date(r.created_at))}
                      {r.uploaded_by_name ? `, ${r.uploaded_by_name}` : ''}
                    </td>
                    {show === 'archived' && (
                      <td className="px-4 py-1.5">
                        {r.archived_at ? dateFmt.format(new Date(r.archived_at)) : ''}
                        {r.archived_by ? `, ${r.archived_by}` : ''}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {deleting && (
        <Modal
          title="Permanently Delete Files"
          onClose={() => setDeleting(false)}
          busy={busy}
          footer={
            <>
              <button type="button" className={secondaryButtonClass} onClick={() => setDeleting(false)} disabled={busy}>
                {ACTION.cancel}
              </button>
              <button type="button" className={`${buttonClass} bg-red-700 hover:bg-red-600`} onClick={purge} disabled={busy || typed !== 'DELETE'}>
                {busy ? ACTION.deleting : ACTION.permanentlyDelete}
              </button>
            </>
          }
        >
          <p className="text-sm">
            Permanently delete {selected.size} {selected.size === 1 ? 'file' : 'files'} ({formatBytes(selectedBytes)})? They are removed from Cloudflare R2 and cannot
            be restored.
          </p>
          <Field label="Enter DELETE to confirm" htmlFor="fs-confirm" className="mt-4">
            <input id="fs-confirm" className={inputClass} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </Field>
        </Modal>
      )}
    </div>
  )
}
