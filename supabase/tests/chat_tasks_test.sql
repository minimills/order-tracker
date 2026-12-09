-- Test of migration 0074 (task chats with separate channels, closing a task,
-- the floating chat preference).
-- NEVER run this on the live database: it adds test people and chats.
-- For a scratch copy of the database with every migration applied.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('ann@test.ca','Ann Lead','staff'), ('bob@test.ca','Bob Fab','staff'),
  ('cat@test.ca','Cat Paint','staff'), ('dan@test.ca','Dan Ship','staff'), ('eve@test.ca','Eve NoChat','staff') on conflict do nothing;
insert into user_permissions (user_email, perms) values
  ('ann@test.ca','{"chat":"view","chat.send":"edit","chat.tasks":"edit","chat.search":"view","chat.float":"view","order.page":"view"}'),
  ('bob@test.ca','{"chat":"view","chat.send":"edit","chat.tasks":"edit","chat.search":"view"}'),
  ('cat@test.ca','{"chat":"view","chat.send":"edit","chat.search":"view"}'),
  ('dan@test.ca','{"chat":"view","chat.send":"edit","chat.search":"view"}'),
  ('eve@test.ca','{"orders":"view"}')
  on conflict (user_email) do update set perms = excluded.perms;
insert into customers (id, name) values ('00000000-0000-0000-0000-00000000c074', 'Task Test Mill') on conflict do nothing;
insert into orders (id, order_number, customer_id, stage, currency) values
  ('00000000-0000-0000-0000-00000000a074', 974, '00000000-0000-0000-0000-00000000c074', 'Quote', 'CAD');
set session_replication_role = origin;
set role authenticated;

\echo == Ann makes Task 1 linked to an order, with a channel for her and Bob (Eve has no Chat and is left out)
select set_config('request.jwt.claims','{"email":"ann@test.ca","role":"authenticated"}',false) \g /dev/null
select create_chat_task('{"title":"Task 1","order_id":"00000000-0000-0000-0000-00000000a074","channel":"Ann and Bob","emails":["bob@test.ca","eve@test.ca"]}') as t \gset
select (:'t'::jsonb ->> 'task_id') as task, (:'t'::jsonb ->> 'conversation_id') as c1 \gset
select add_chat_task_channel(:'task', 'Team', array['bob@test.ca','cat@test.ca','dan@test.ca']) as c2 \gset
select add_chat_task_channel(:'task', 'Ann and Dan', array['dan@test.ca']) as c3 \gset
select 'members c1', string_agg(user_email, ',' order by user_email) from chat_members where conversation_id = :'c1';
select 'members c2', string_agg(user_email, ',' order by user_email) from chat_members where conversation_id = :'c2';
select 'ann list', string_agg(name, ' | ' order by name) from my_chat_conversations() where kind = 'task';
select 'ann info channels', jsonb_array_length(chat_task_info(:'task') -> 'channels'), chat_task_info(:'task') ->> 'order_code';
select post_chat_message(:'c1', '<p>Hello Bob about the frame</p>') \g /dev/null
select post_chat_message(:'c3', '<p>Dan, shipping date please</p>') \g /dev/null

\echo == Each person sees only the channels they are in
select set_config('request.jwt.claims','{"email":"bob@test.ca","role":"authenticated"}',false) \g /dev/null
select 'bob list', string_agg(name, ' | ' order by name) from my_chat_conversations() where kind = 'task';
select 'bob info channels', string_agg(c ->> 'name', ',' order by c ->> 'name') from jsonb_array_elements(chat_task_info(:'task') -> 'channels') c;
select 'bob order link hidden (no order.page)', coalesce(chat_task_info(:'task') ->> 'order_code', 'hidden');
select 'bob unread', unread from my_chat_conversations() where id = :'c1';
select set_config('request.jwt.claims','{"email":"dan@test.ca","role":"authenticated"}',false) \g /dev/null
select 'dan list', string_agg(name, ' | ' order by name) from my_chat_conversations() where kind = 'task';
select 'dan reads c1 messages', count(*) from chat_messages where conversation_id = :'c1';
select 'dan sees c1 row', count(*) from chat_conversations where id = :'c1';
select 'dan notification title', title from notifications where user_email = 'dan@test.ca' and kind like 'chat_%' order by created_at desc limit 1;
select set_config('request.jwt.claims','{"email":"cat@test.ca","role":"authenticated"}',false) \g /dev/null
select 'cat list', string_agg(name, ' | ' order by name) from my_chat_conversations() where kind = 'task';
do $$ begin perform add_chat_task_channel((select task_id from chat_conversations where kind = 'task' limit 1), 'Mine', '{}');
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'cat (no chat.tasks) add channel refused: %', sqlerrm; end $$;
select set_config('request.jwt.claims','{"email":"eve@test.ca","role":"authenticated"}',false) \g /dev/null
select 'eve tasks visible', count(*) from chat_tasks;

\echo == Rename, add and remove members
select set_config('request.jwt.claims','{"email":"bob@test.ca","role":"authenticated"}',false) \g /dev/null
select update_chat_task_channel(:'c2', 'Fabrication team', array['ann@test.ca'], null) \g /dev/null
select set_config('test.c2', :'c2', false) \g /dev/null
do $$ begin perform update_chat_task_channel(current_setting('test.c2')::uuid, null, null, array['cat@test.ca']);
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'bob remove refused: %', sqlerrm; end $$;
select set_config('request.jwt.claims','{"email":"ann@test.ca","role":"authenticated"}',false) \g /dev/null
select update_chat_task_channel(:'c2', null, null, array['cat@test.ca']) \g /dev/null
select 'c2 now', (select name from chat_conversations where id = :'c2'), string_agg(user_email, ',' order by user_email) from chat_members where conversation_id = :'c2';

\echo == Close the task: read-only, still searchable
select close_chat_task(:'task', true) \g /dev/null
select 'can post after close', can_post, task_closed from my_chat_conversations() where id = :'c1';
select set_config('test.c1', :'c1', false) \g /dev/null
do $$ begin perform post_chat_message(current_setting('test.c1')::uuid, '<p>late</p>');
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'post refused: %', sqlerrm; end $$;
do $$ begin perform toggle_chat_reaction((select id from chat_messages where conversation_id = current_setting('test.c1')::uuid limit 1), (select r from unnest(array['👍']) r));
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'reaction refused: %', sqlerrm; end $$;
do $$ begin perform add_chat_task_channel((select task_id from chat_conversations where id = current_setting('test.c1')::uuid), 'More', '{}');
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'add channel refused: %', sqlerrm; end $$;
select 'search finds closed', count(*) from search_chat('frame');
select 'search by task name', count(*) from search_chat('Task 1');
select set_config('request.jwt.claims','{"email":"bob@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin perform close_chat_task((select task_id from chat_conversations where id = current_setting('test.c1')::uuid), false);
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'bob reopen refused: %', sqlerrm; end $$;
select set_config('request.jwt.claims','{"email":"ann@test.ca","role":"authenticated"}',false) \g /dev/null
select close_chat_task(:'task', false) \g /dev/null
select 'can post after reopen', can_post from my_chat_conversations() where id = :'c1';

\echo == Leaving a task channel
select set_config('request.jwt.claims','{"email":"dan@test.ca","role":"authenticated"}',false) \g /dev/null
select leave_chat(:'c3') \g /dev/null
select 'dan list after leaving', string_agg(name, ' | ' order by name) from my_chat_conversations() where kind = 'task';

\echo == Floating chat preference
select set_config('request.jwt.claims','{"email":"ann@test.ca","role":"authenticated"}',false) \g /dev/null
select set_my_preferences(jsonb_build_object('chat_float', jsonb_build_object('enabled', true, 'open', true, 'x', 40, 'y', 99999, 'conversation', :'c1', 'junk', 1))) \g /dev/null
select 'ann float', chat_float from user_preferences where user_email = 'ann@test.ca';
select set_config('request.jwt.claims','{"email":"bob@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin perform set_my_preferences('{"chat_float":{"enabled":true}}');
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'bob (no chat.float) refused: %', sqlerrm; end $$;
reset role;
