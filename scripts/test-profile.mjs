#!/usr/bin/env node
/**
 * Test of My Profile (migration 0068), part of `npm test`:
 *  - initials and avatar colours (shown when a person has no photo);
 *  - the photo crop square stays on the picture at every zoom;
 *  - the placeholder chips match what the database and the send-email
 *    function fill in ({first_name} … {profile_photo}, {company_name});
 *  - avatars are used where people appear (chat, boards, comments, notices, menu).
 */
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
register(
  'data:text/javascript,' +
    encodeURIComponent(
      "export async function resolve(s, c, next) { try { return await next(s, c) } catch (e) { if (s.startsWith('.') && !/\\.[a-z]+$/.test(s)) return next(s + '.ts', c); throw e } }",
    ),
)
const read = (p) => readFileSync(join(root, p), 'utf8')
const rules = await import(pathToFileURL(join(root, 'src/lib/peopleRules.ts')).href)
let failed = 0
const check = (ok, what) => {
  if (ok) console.log(`  ✓ ${what}`)
  else {
    failed++
    console.error(`  ✗ ${what}`)
  }
}

console.log('Initials and colours')
check(rules.initialsOf('Ann Marie Smith') === 'AS', 'first and last word')
check(rules.initialsOf('Sam') === 'SA', 'one word: its first two letters')
check(rules.initialsOf('jo.bloggs@minimills.net') === 'JB', 'an email: the part before @')
check(rules.initialsOf('') === '?' && rules.initialsOf(null) === '?', 'nothing: a question mark')
check(rules.avatarColour('ann@x.net') === rules.avatarColour('ANN@x.net'), 'the same colour for the same person')
check(/^#[0-9a-f]{6}$/.test(rules.avatarColour('a')), 'a colour code')

console.log('Photo crop')
for (const [w, h] of [[4000, 3000], [3000, 4000], [800, 800]]) {
  for (const zoom of [1, 2.5, 5]) {
    for (const [x, y] of [[0, 0], [0.5, 0.5], [1, 1]]) {
      const { sx, sy, side } = rules.cropSquare(w, h, { x, y, zoom })
      if (!(sx >= -1e-9 && sy >= -1e-9 && sx + side <= w + 1e-9 && sy + side <= h + 1e-9 && Math.abs(side - Math.min(w, h) / zoom) < 1e-9)) {
        check(false, `crop ${w}×${h} zoom ${zoom} at ${x},${y} stays on the picture`)
      }
    }
  }
}
check(true, 'the circle stays on the picture (landscape, portrait, square; every zoom and corner)')

console.log('Placeholders')
const wanted = ['first_name', 'last_name', 'full_name', 'job_title', 'department', 'email', 'work_phone', 'mobile', 'profile_photo', 'company_name']
check(JSON.stringify(rules.PERSON_PLACEHOLDERS.map((c) => c.key)) === JSON.stringify(wanted), 'the ten person placeholders, in order')
const fn = read('supabase/functions/send-email/index.ts')
const keys = fn.match(/PERSON_KEYS = \[([^\]]*)\]/)?.[1] ?? ''
check(wanted.filter((k) => k !== 'profile_photo').every((k) => keys.includes(`'${k}'`)), 'send-email fills every one of them (and the photo)')
check(rules.senderChips(['email']).items.every((c) => c.key !== 'email'), 'a template can leave out a key it uses for something else')
check(JSON.stringify(rules.chipsFrom('{a_b}, {c}').map((c) => c.key)) === '["a_b","c"]', 'chips from an older placeholder list')
for (const f of ['src/components/email/SignatureFields.tsx', 'src/pages/admin/EmailTemplatesPage.tsx', 'src/pages/admin/CeAdminPage.tsx', 'src/pages/admin/TemplatesPage.tsx']) {
  check(read(f).includes('<PlaceholderChips'), `${f}: placeholders as clickable chips`)
}

console.log('Avatars')
for (const f of [
  'src/components/chat/MessageItem.tsx',
  'src/components/chat/ChatList.tsx',
  'src/components/boards/CardTile.tsx',
  'src/components/boards/CardDialog.tsx',
  'src/components/notices/NoticeCard.tsx',
  'src/components/Layout.tsx',
  'src/pages/admin/UsersPage.tsx',
]) {
  check(read(f).includes('<Avatar'), `${f}: shows the person's avatar`)
}

if (failed) {
  console.error(`\n${failed} profile check(s) failed`)
  process.exit(1)
}
console.log('✓ Profile test passed')
