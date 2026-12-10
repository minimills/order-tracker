// @live-exempt a profile form; user_profiles has no read policy (phones are private), so it is not published.
// @permission-scope settings.profile, admin.users
/* Drawn inside <Can permission="settings.profile"> (Settings → My Profile) and on Admin → Users (Profile). */
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import Avatar from '../Avatar'
import { buttonClass, Field, inputClass, secondaryButtonClass } from '../form'
import PhotoCropper from './PhotoCropper'
import { confirmAction } from '../../lib/confirm'
import { friendlyError } from '../../lib/format'
import { refreshPeople } from '../../lib/people'
import { loadProfile, removeProfilePhoto, saveProfile, saveProfilePhoto, type Profile, type ProfileFields } from '../../lib/profile'
import { supabase } from '../../lib/supabase'
import { useDepartments } from '../../lib/useDepartments'

const empty: Required<{ [K in keyof ProfileFields]: string }> = { first_name: '', last_name: '', job_title: '', work_phone: '', mobile: '' }

/**
 * A person's profile: photo (upload, crop to a circle, remove), first and
 * last name, job title, departments (changed only by administrators), work
 * phone and mobile. `email` empty = my own profile.
 */
export default function ProfileForm({ email, canEdit, onSaved }: { email: string | null; canEdit: boolean; onSaved?: (p: Profile) => void }) {
  const [profile, setProfile] = useState<Profile | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [f, setF] = useState(empty)
  const [depts, setDepts] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [photoFile, setPhotoFile] = useState<File | null>(null)
  const [progress, setProgress] = useState<number | null>(null)
  const [photoBusy, setPhotoBusy] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const { departments } = useDepartments()
  const id = (k: string) => `profile-${email ? 'other' : 'me'}-${k}`

  useEffect(() => {
    let alive = true
    loadProfile(email)
      .then((p) => {
        if (!alive) return
        setProfile(p)
        setF({ first_name: p.first_name ?? '', last_name: p.last_name ?? '', job_title: p.job_title ?? '', work_phone: p.work_phone ?? '', mobile: p.mobile ?? '' })
        setDepts(p.department_ids)
      })
      .catch((e) => alive && setError(friendlyError(e as Error)))
    return () => {
      alive = false
    }
  }, [email])

  if (error) return <p className="text-sm text-red-700">{error}</p>
  if (!profile) return <p className="text-sm text-slate-500">Loading…</p>

  const fullName = [f.first_name, f.last_name].map((x) => x.trim()).filter(Boolean).join(' ') || profile.email
  const changed =
    (Object.keys(empty) as (keyof ProfileFields)[]).some((k) => f[k].trim() !== (profile[k] ?? '')) ||
    (profile.can_edit_departments && [...depts].sort().join() !== [...profile.department_ids].sort().join())

  async function save(e: FormEvent) {
    e.preventDefault()
    if (!profile || !canEdit) return
    if (!f.first_name.trim()) return toast.error('Enter a first name.')
    setSaving(true)
    try {
      let saved = await saveProfile(profile.email, {
        first_name: f.first_name.trim(),
        last_name: f.last_name.trim() || null,
        job_title: f.job_title.trim() || null,
        work_phone: f.work_phone.trim() || null,
        mobile: f.mobile.trim() || null,
      })
      if (profile.can_edit_departments && supabase) {
        const add = depts.filter((d) => !profile.department_ids.includes(d))
        const drop = profile.department_ids.filter((d) => !depts.includes(d))
        if (add.length) {
          const { error: err } = await supabase.from('user_departments').insert(add.map((department_id) => ({ user_email: profile.email, department_id })))
          if (err) throw err
        }
        if (drop.length) {
          const { error: err } = await supabase.from('user_departments').delete().eq('user_email', profile.email).in('department_id', drop)
          if (err) throw err
        }
        if (add.length || drop.length) {
          saved = await loadProfile(email)
          void refreshPeople()
        }
      }
      setProfile({ ...saved, can_edit_departments: profile.can_edit_departments })
      setDepts(saved.department_ids ?? [])
      toast.success(email ? `Profile saved for ${fullName}.` : 'Your profile is saved.')
      onSaved?.(saved)
    } catch (err) {
      toast.error(friendlyError(err as Error))
    } finally {
      setSaving(false)
    }
  }

  async function savePhoto(crop: Parameters<typeof saveProfilePhoto>[2]) {
    if (!profile || !photoFile) return
    setPhotoBusy(true)
    setProgress(0)
    try {
      const saved = await saveProfilePhoto(profile, photoFile, crop, setProgress)
      setProfile({ ...profile, photo: saved.photo, photo_file_id: saved.photo_file_id })
      setPhotoFile(null)
      toast.success('Photo saved.')
    } catch (err) {
      toast.error(friendlyError(err as Error))
    } finally {
      setPhotoBusy(false)
      setProgress(null)
    }
  }

  async function removePhoto() {
    if (!profile || !(await confirmAction('Remove this profile photo? Initials are shown instead.', { confirmLabel: 'Remove Photo', danger: true }))) return
    try {
      const saved = await removeProfilePhoto(profile.email)
      setProfile({ ...profile, photo: saved.photo, photo_file_id: saved.photo_file_id })
      toast.success('Photo removed.')
    } catch (err) {
      toast.error(friendlyError(err as Error))
    }
  }

  const activeDepartments = departments.filter((d) => !d.archived || depts.includes(d.id))

  return (
    <form onSubmit={save} className="space-y-4 text-sm">
      <div className="flex flex-wrap items-start gap-4">
        {photoFile ? (
          <PhotoCropper file={photoFile} busy={photoBusy} progress={progress} onCancel={() => setPhotoFile(null)} onSave={savePhoto} />
        ) : (
          <>
            <Avatar email={profile.email} name={fullName} photo={profile.photo} size="xl" />
            <div className="min-w-0 flex-1 space-y-2">
              <div>
                <div className="text-base font-semibold break-words">{fullName}</div>
                {f.job_title.trim() && <div className="text-slate-600">{f.job_title.trim()}</div>}
                <div className="break-all text-slate-500">{profile.email}</div>
              </div>
              {canEdit && (
                <div className="flex flex-wrap gap-2">
                  <input
                    ref={fileInput}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    aria-label="Choose a profile photo"
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      e.target.value = ''
                      if (file) setPhotoFile(file)
                    }}
                  />
                  <button type="button" className={secondaryButtonClass} onClick={() => fileInput.current?.click()}>
                    {profile.photo ? 'Change Photo' : 'Upload Photo'}
                  </button>
                  {profile.photo && (
                    <button type="button" className={secondaryButtonClass} onClick={removePhoto}>
                      Remove Photo
                    </button>
                  )}
                </div>
              )}
              {!profile.photo && <p className="text-xs text-slate-500">Without a photo, your initials are shown.</p>}
            </div>
          </>
        )}
      </div>

      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
        <Field label="First name" htmlFor={id('first')}>
          <input id={id('first')} className={inputClass} maxLength={60} required disabled={!canEdit} value={f.first_name} onChange={(e) => setF({ ...f, first_name: e.target.value })} autoComplete="given-name" />
        </Field>
        <Field label="Last name" htmlFor={id('last')}>
          <input id={id('last')} className={inputClass} maxLength={60} disabled={!canEdit} value={f.last_name} onChange={(e) => setF({ ...f, last_name: e.target.value })} autoComplete="family-name" />
        </Field>
        <Field label="Job title" htmlFor={id('title')}>
          <input id={id('title')} className={inputClass} maxLength={120} disabled={!canEdit} value={f.job_title} onChange={(e) => setF({ ...f, job_title: e.target.value })} autoComplete="organization-title" />
        </Field>
        <Field label="Work phone" htmlFor={id('work')}>
          <input id={id('work')} type="tel" className={inputClass} maxLength={40} disabled={!canEdit} value={f.work_phone} onChange={(e) => setF({ ...f, work_phone: e.target.value })} autoComplete="work tel" />
        </Field>
        <Field label="Mobile" htmlFor={id('mobile')}>
          <input id={id('mobile')} type="tel" className={inputClass} maxLength={40} disabled={!canEdit} value={f.mobile} onChange={(e) => setF({ ...f, mobile: e.target.value })} autoComplete="mobile tel" />
        </Field>
      </div>

      <div>
        <div className="mb-1 font-medium text-slate-700">Department{profile.departments.length === 1 ? '' : 's'}</div>
        {profile.can_edit_departments && canEdit ? (
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {activeDepartments.map((d) => (
              <label key={d.id} className="flex items-center gap-1.5">
                <input type="checkbox" checked={depts.includes(d.id)} onChange={(e) => setDepts(e.target.checked ? [...depts, d.id] : depts.filter((x) => x !== d.id))} />
                {d.name}
              </label>
            ))}
            {!activeDepartments.length && <span className="text-slate-500">No departments yet (Admin → Departments).</span>}
          </div>
        ) : (
          <p className="text-slate-600">
            {profile.departments.length ? profile.departments.join(', ') : 'None yet.'}{' '}
            <span className="text-xs text-slate-500">Only an administrator can change departments.</span>
          </p>
        )}
      </div>

      {canEdit && (
        <div className="flex justify-end">
          <button type="submit" className={buttonClass} disabled={saving || !changed}>
            {saving ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      )}
    </form>
  )
}
