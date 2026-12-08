// "<name> updated this – Review Changes": shown instead of replacing what someone
// is editing when another person changes the same data (see useLiveReload's
// `dirty` and useEditGuard).
import { toast } from 'sonner'
import { supabase } from '../supabase'
import { chooseAction } from '../confirm'
import { ACTION, LIVE } from '../wording'
import type { LiveChange } from './bus'

export type Changer = { email: string | null; name: string; at: string | null; /** Changed by the signed-in person. */ mine: boolean }

let myEmail: string | null = null
/** Set by LiveProvider so "You (in another window)" can be told apart. */
export function setLiveMe(email: string | null) {
  myEmail = email
}
export function liveMe() {
  return myEmail
}

/** Who last changed this record by hand (record_changes, migration 0072); null when not recorded. */
export async function whoChanged(table: string, id: string): Promise<Changer | null> {
  if (!supabase) return null
  const { data } = await supabase
    .from('record_changes')
    .select('changed_by, changed_by_name, changed_at')
    .eq('table_name', table)
    .eq('record_id', id)
    .maybeSingle()
  if (!data) return null
  const email = (data.changed_by as string | null) ?? null
  const mine = Boolean(email && myEmail && email.toLowerCase() === myEmail.toLowerCase())
  const name = mine ? LIVE.youElsewhere : ((data.changed_by_name as string | null) ?? email ?? LIVE.someone)
  return { email, name, at: (data.changed_at as string | null) ?? null, mine }
}

async function nameFor(changes: LiveChange[]): Promise<string> {
  const c = changes.find((x) => x.id && x.table !== '*')
  if (!c?.id) return LIVE.someone
  return (await whoChanged(c.table, c.id))?.name ?? LIVE.someone
}

/** The small notice with Review Changes; `onLoad` loads their version (after asking). */
export function showLiveNotice(changes: LiveChange[], what: string | undefined, onLoad: () => void) {
  void nameFor(changes).then((who) => showChangedNotice(who, what, onLoad))
}

/** "<who> updated this" with Review Changes → Keep Editing / Load Their Version. */
export function showChangedNotice(who: string, what: string | undefined, onLoad: () => void) {
  const id = `live-notice-${what ?? 'page'}`
  toast(LIVE.updatedThis(who), {
    id,
    duration: Infinity,
    description: what,
    action: {
      label: ACTION.reviewChanges,
      onClick: async () => {
        const pick = await chooseAction(
          LIVE.reviewQuestion(who),
          [
            { value: 'keep', label: ACTION.keepEditing },
            { value: 'load', label: ACTION.loadTheirVersion, primary: true },
          ],
          { title: LIVE.updatedThis(who) },
        )
        if (pick === 'load') onLoad()
      },
    },
  })
}
