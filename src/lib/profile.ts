import { decodeImage, uploadFile } from './files'
import { refreshPeople } from './people'
import { forgetMySenderValues } from './placeholders'
import { supabase } from './supabase'
import { cropSquare, type Crop } from './peopleRules'

/** A person's profile (0068): Settings → My Profile, Admin → Users → Profile. */
export type Profile = {
  email: string
  name: string | null
  profile_id: string | null
  first_name: string | null
  last_name: string | null
  job_title: string | null
  work_phone: string | null
  mobile: string | null
  photo: string | null
  photo_file_id: string | null
  department_ids: string[]
  departments: string[]
  can_edit_departments: boolean
}

export type ProfileFields = Pick<Profile, 'first_name' | 'last_name' | 'job_title' | 'work_phone' | 'mobile'>

/** My own profile, or someone else's (Admin → Users). */
export async function loadProfile(email: string | null): Promise<Profile> {
  if (!supabase) throw new Error('The database is not connected.')
  const { data, error } = email ? await supabase.rpc('profile_of', { p_email: email }) : await supabase.rpc('my_profile')
  if (error) throw error
  const p = data as Profile
  return { ...p, department_ids: p.department_ids ?? [], departments: p.departments ?? [] }
}

export async function saveProfile(email: string, fields: ProfileFields): Promise<Profile> {
  if (!supabase) throw new Error('The database is not connected.')
  const { data, error } = await supabase.rpc('save_profile', { p_email: email, p: fields })
  if (error) throw error
  void refreshPeople()
  forgetMySenderValues()
  return data as Profile
}

// ---------------------------------------------------------------------------
// The photo: cropped to a circle in the browser
// ---------------------------------------------------------------------------
export { cropSquare, type Crop } from './peopleRules'

/** Draws the cropped circle (white outside, for email programs) at `size` px. */
function drawCircle(source: CanvasImageSource, width: number, height: number, crop: Crop, size: number): HTMLCanvasElement {
  const { sx, sy, side } = cropSquare(width, height, crop)
  const c = document.createElement('canvas')
  c.width = size
  c.height = size
  const g = c.getContext('2d')!
  g.fillStyle = '#ffffff'
  g.fillRect(0, 0, size, size)
  g.save()
  g.beginPath()
  g.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2)
  g.clip()
  g.imageSmoothingQuality = 'high'
  g.drawImage(source, sx, sy, side, side, 0, 0, size, size)
  g.restore()
  return c
}

const toBlob = (c: HTMLCanvasElement, quality: number) =>
  new Promise<Blob>((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('The photo could not be prepared.'))), 'image/jpeg', quality))

/**
 * Makes the round photo (512 px JPEG, stored in R2 like every file) and its
 * small copy (128 px data URL, about 5 KB, shown in lists and put in emails),
 * uploads the first and saves both on the profile.
 */
export async function saveProfilePhoto(profile: Profile, file: Blob, crop: Crop, onProgress: (f: number) => void): Promise<Profile> {
  if (!supabase || !profile.profile_id) throw new Error('The database is not connected.')
  const img = await decodeImage(file)
  if (!img) throw new Error('This picture cannot be read. Choose a JPEG or PNG photo.')
  try {
    const big = await toBlob(drawCircle(img.source, img.width, img.height, crop, 512), 0.86)
    let thumb = drawCircle(img.source, img.width, img.height, crop, 128).toDataURL('image/jpeg', 0.82)
    if (thumb.length > 55000) thumb = drawCircle(img.source, img.width, img.height, crop, 96).toDataURL('image/jpeg', 0.7)
    const stored = await uploadFile(
      { blob: big, name: 'profile-photo.jpg', type: 'image/jpeg', isPhoto: true, width: 512, height: 512, originalSize: file.size },
      { recordType: 'profile', recordId: profile.profile_id },
      onProgress,
    )
    const { data, error } = await supabase.rpc('set_profile_photo', { p_email: profile.email, p_file: stored.id, p_thumb: thumb })
    if (error) throw error
    void refreshPeople()
    return data as Profile
  } finally {
    img.close()
  }
}

export async function removeProfilePhoto(email: string): Promise<Profile> {
  if (!supabase) throw new Error('The database is not connected.')
  const { data, error } = await supabase.rpc('remove_profile_photo', { p_email: email })
  if (error) throw error
  void refreshPeople()
  return data as Profile
}
