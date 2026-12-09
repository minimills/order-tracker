#!/usr/bin/env node
/**
 * Test of the floating chat and task chats (migration 0074), part of `npm test`:
 * the database pieces exist, the permissions are in the catalog, the floating
 * chat is on every page, and every chat link stays inside the floating window
 * (ChatOpenLink / useChatNav instead of plain links to /chat).
 * The database rules themselves are tested by supabase/tests/chat_tasks_test.sql.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (f) => readFileSync(join(root, f), 'utf8')
let failed = 0
const check = (ok, what) => {
  if (ok) console.log(`  ✓ ${what}`)
  else {
    failed++
    console.error(`  ✗ ${what}`)
  }
}

console.log('Floating chat and task chats')
const sql = read('supabase/migrations/0074_chat_float_tasks.sql')
for (const fn of [
  'create_chat_task',
  'add_chat_task_channel',
  'update_chat_task_channel',
  'update_chat_task',
  'close_chat_task',
  'chat_task_info',
  'chat_task_link_choices',
  'my_chat_conversations',
  'chat_unread_total',
  'set_my_preferences',
])
  check(new RegExp(`function public\\.${fn}\\(`).test(sql), `0074 defines ${fn}()`)
check(/alter publication supabase_realtime add table public\.chat_tasks;/.test(sql), 'chat_tasks is live (published)')
check(/'task'\)\)/.test(sql) && /chat_conversations_task_check/.test(sql), "conversations accept kind 'task' tied to a task")
check(/chat_task_closed_guard/.test(sql) && /not public\.chat_conv_task_closed\(p_conv\)/.test(sql), 'a closed task refuses new messages, edits and reactions')
check(/revoke execute on function public\.admin_auth_user_id/.test(sql), 'ends with the full access lockdown block')

const catalog = read('src/lib/permissions/catalog.ts')
check(/key: 'chat\.tasks'.*db: true/.test(catalog), 'catalog has chat.tasks (enforced by the database)')
check(/key: 'chat\.float'.*db: true/.test(catalog), 'catalog has chat.float')

const layout = read('src/components/Layout.tsx')
check(/can\('chat\.float'\) && <FloatingChat \/>/.test(layout), 'the floating chat is mounted on every page')
const float = read('src/components/chat/FloatingChat.tsx')
check(/onChatPage/.test(float) && /return null/.test(float), 'it is not shown on the Chat page itself')
check(/useChatUnread\(true\)/.test(float), 'the button shows the unread count')
check(/setLook\(\{ chatFloat/.test(float) && /update\(p\)/.test(float), 'its place and open / closed state are saved per person')
check(/phone \? 'inset-0'/.test(float), 'on phones the window fills the screen')
check(/ChatNavProvider value=\{nav\}/.test(float) && /mode: 'float'/.test(float), 'links inside the window open inside it')
check(/navigate\(id \? `\/chat\/\$\{id\}` : '\/chat'\)/.test(float), 'Expand opens the full Chat page')
const page = read('src/pages/ChatPage.tsx')
check(/Minimise/.test(page) && /enabled: true, open: true/.test(page), 'the Chat page has Minimise')
const prefs = read('src/lib/preferences.ts')
check(/chat_float/.test(prefs) && /bmm\.chatfloat/.test(prefs), 'preferences remember chat_float (database + this browser)')

for (const f of ['ChatList.tsx', 'Conversation.tsx', 'ConversationInfo.tsx', 'NewChatDialog.tsx', 'TaskParts.tsx']) {
  const src = read(`src/components/chat/${f}`)
  check(!/<Link\s+to=\{?[`'"]\/chat/.test(src) && !/navigate\([`'"]\/chat/.test(src), `${f} has no plain link to /chat (uses ChatOpenLink / useChatNav)`)
}
const dialog = read('src/components/chat/NewChatDialog.tsx')
check(/Direct Message/.test(dialog) && /Group Chat/.test(dialog) && />\s*Task\s*</.test(dialog), 'New Chat offers Direct Message, Group Chat and Task')
check(/create_chat_task/.test(dialog) && /TaskLinkPicker/.test(dialog), 'a task can be linked to an order, card or machine')
const info = read('src/components/chat/ConversationInfo.tsx')
check(/TaskPanel/.test(info) && /update_chat_task_channel/.test(info), 'task chats: rename, add and remove people from Details')
const parts = read('src/components/chat/TaskParts.tsx')
check(/add_chat_task_channel/.test(parts) && /close_chat_task/.test(parts), 'tasks: Add a Chat, Close Task, Reopen Task')
const list = read('src/components/chat/ChatList.tsx')
check(/TaskGroups/.test(list) && /Closed/.test(list), 'the list groups task chats under their task and marks closed tasks')

for (const f of ['src/components/chat/FloatingChat.tsx', 'src/components/chat/TaskParts.tsx', 'src/lib/chatNav.tsx']) {
  const src = read(f)
  check(!/\btick/i.test(src.replace(/\/\/.*$/gm, '')), `${f}: no "tick" wording`)
  check(!/window\.(confirm|prompt|alert)\(/.test(src), `${f}: no browser confirm / prompt boxes`)
}

if (failed) {
  console.error(`\n${failed} check(s) failed.`)
  process.exit(1)
}
console.log('\nAll floating chat and task chat checks passed.')
