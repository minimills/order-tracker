import { useEffect, useState } from 'react'
import { supabase } from './supabase'
import { onLive } from './live'

/**
 * Everyone with a login, as their profile shows them (0068
 * `people_directory()`): name, job title, departments and the small round
 * photo. Loaded once per visit and shared by every avatar; call
 * `refreshPeople()` after a profile or photo changes.
 */
export type Person = {
  email: string
  name: string
  first_name: string | null
  last_name: string | null
  job_title: string | null
  departments: string[]
  photo: string | null
}

let cache: Map<string, Person> | null = null
let loading: Promise<Map<string, Person>> | null = null
const listeners = new Set<(m: Map<string, Person>) => void>()

async function load(): Promise<Map<string, Person>> {
  const map = new Map<string, Person>()
  if (!supabase) return map
  const { data, error } = await supabase.rpc('people_directory')
  if (!error) for (const p of (data ?? []) as Person[]) map.set(p.email.toLowerCase(), { ...p, departments: p.departments ?? [] })
  return map
}

function ensure(): Promise<Map<string, Person>> {
  if (cache) return Promise.resolve(cache)
  if (!loading) {
    loading = load().then((m) => {
      cache = m
      loading = null
      listeners.forEach((l) => l(m))
      return m
    })
  }
  return loading
}

/** Loads the directory again (after saving a profile or a photo). */
export async function refreshPeople() {
  cache = null
  loading = null
  await ensure()
}

/** email (lower case) → person. Empty until loaded; redraws when it arrives or changes. */
// Live: names, departments and photos (a new photo is a new file) changed by anyone.
let stopLive: (() => void) | null = null
let liveTimer: ReturnType<typeof setTimeout> | undefined
function startLive() {
  if (stopLive) return
  stopLive = onLive(['people_directory', 'files'], (changes) => {
    if (!changes.some((c) => c.table !== 'files' || c.catchUp || c.record?.record_type === 'profile' || c.type === 'UPDATE')) return
    clearTimeout(liveTimer)
    liveTimer = setTimeout(() => void refreshPeople(), 500)
  })
}

export function usePeople(): Map<string, Person> {
  const [map, setMap] = useState<Map<string, Person>>(() => cache ?? new Map())
  useEffect(() => {
    listeners.add(setMap)
    startLive()
    void ensure().then(setMap)
    return () => {
      listeners.delete(setMap)
      if (!listeners.size && stopLive) {
        stopLive()
        stopLive = null
      }
    }
  }, [])
  return map
}

/** One person (or undefined when unknown, for example someone who has left). */
export function usePerson(email: string | null | undefined): Person | undefined {
  const map = usePeople()
  return email ? map.get(email.toLowerCase()) : undefined
}

export { avatarColour, initialsOf } from './peopleRules'
