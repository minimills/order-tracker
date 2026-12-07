import { avatarColour, initialsOf, usePerson } from '../lib/people'

export type AvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl'

const SIZES: Record<AvatarSize, string> = {
  xs: 'h-5 w-5 text-[0.5625rem]',
  sm: 'h-6 w-6 text-[0.625rem]',
  md: 'h-8 w-8 text-xs',
  lg: 'h-12 w-12 text-base',
  xl: 'h-24 w-24 text-3xl',
}

/**
 * THE picture of a person: their profile photo (My Profile) in a circle, or
 * their initials on a colour of their own when there is no photo. Give the
 * email; the name is used for initials when the person is not (or no longer)
 * in the directory. `photo` shows a picture that is not saved yet (the crop
 * preview).
 */
/* @layout-helper */
export default function Avatar({
  email,
  name,
  size = 'sm',
  className = '',
  title,
  photo,
}: {
  email?: string | null
  name?: string | null
  size?: AvatarSize
  className?: string
  title?: string
  photo?: string | null
}) {
  const person = usePerson(email)
  const shownName = person?.name ?? name ?? email ?? ''
  const src = photo ?? person?.photo ?? null
  const label = title ?? shownName
  if (src)
    return <img src={src} alt={label} title={label} className={`keep-light inline-block shrink-0 rounded-full object-cover ${SIZES[size]} ${className}`} />
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={`inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white select-none ${SIZES[size]} ${className}`}
      style={{ backgroundColor: avatarColour(email || shownName || '?') }}
    >
      {initialsOf(shownName)}
    </span>
  )
}
