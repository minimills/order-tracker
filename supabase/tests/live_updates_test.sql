-- Test of migration 0072 (live updates).
-- NEVER run this on the live database: it adds test people and records.
-- For a scratch copy of the database with every migration applied:
--   psql -d scratch -f supabase/tests/live_updates_test.sql
-- Checks: the main tables are in the Realtime publication; every published table
-- has Row Level Security and a read policy (Realtime sends a change only to people
-- whose policies let them read the row); record_changes remembers who changed a
-- record by hand, not automatic changes, and shows that only to people who may
-- see the record.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on

\echo == publication
select 'main tables published: ' || bool_and(exists (
  select 1 from pg_publication_tables p where p.pubname = 'supabase_realtime' and p.schemaname = 'public' and p.tablename = t))
from unnest(array['customers','orders','order_machines','payments','boards','board_stages','board_cards',
  'board_checklist_items','board_time_pauses','notices','company_events','chat_messages','tech_calendar_entries',
  'service_entries','time_entries','time_off_requests','freight_breakdowns','crates','notifications',
  'app_settings','user_permissions','allowed_users']) t;
select 'published tables: ' || (count(*) > 100) from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public';
select 'every published table has Row Level Security: ' || coalesce(bool_and(c.relrowsecurity), true)
  from pg_publication_tables p join pg_class c on c.relname = p.tablename
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  where p.pubname = 'supabase_realtime' and p.schemaname = 'public';
select 'every published table has a read policy: ' || coalesce(bool_and(exists (
  select 1 from pg_policies x where x.schemaname = 'public' and x.tablename = p.tablename and x.cmd in ('SELECT','ALL'))), true)
  from pg_publication_tables p where p.pubname = 'supabase_realtime' and p.schemaname = 'public';
select 'secrets never published: ' || not exists (select 1 from pg_publication_tables
  where pubname = 'supabase_realtime' and tablename in ('user_mailboxes','order_tracking_codes','record_changes'));

\echo == who changed a record
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('lv-a@test.ca','Ann Office','staff'), ('lv-b@test.ca','Ben Office','staff'), ('lv-none@test.ca','Nell None','staff')
  on conflict do nothing;
set session_replication_role = origin;
insert into user_permissions (user_email, perms) values
  ('lv-a@test.ca','{"contacts":"edit","contacts.create":"edit","contacts.edit":"edit"}'),
  ('lv-b@test.ca','{"contacts":"edit","contacts.create":"edit","contacts.edit":"edit"}'),
  ('lv-none@test.ca','{}')
  on conflict (user_email) do update set perms = excluded.perms;

set role authenticated;
select set_config('request.jwt.claims','{"email":"lv-a@test.ca","role":"authenticated"}',false) \g /dev/null
select save_contact('{"name":"Live Test Mill","is_company":true,"country":"Canada"}'::jsonb) as c \gset
select 'made by Ann: ' || (select changed_by_name from record_changes where table_name = 'customers' and record_id = :'c');

select set_config('request.jwt.claims','{"email":"lv-b@test.ca","role":"authenticated"}',false) \g /dev/null
select 'Ben sees who changed it: ' || (select changed_by_name from record_changes where table_name = 'customers' and record_id = :'c');
select save_contact(jsonb_build_object('id', :'c', 'website', 'https://example.test')) \g /dev/null
select 'changed by Ben: ' || (select changed_by_name from record_changes where table_name = 'customers' and record_id = :'c');

select set_config('request.jwt.claims','{"email":"lv-outsider@test.ca","role":"authenticated"}',false) \g /dev/null
select 'someone not on the users list sees nothing: ' || not exists (select 1 from record_changes where record_id = :'c');
select 'the table cannot be written by people: ' || not has_table_privilege('authenticated', 'public.record_changes', 'insert');

reset role;
\echo == the line follows the Row Level Security of the record (payments need the payments permission)
set session_replication_role = replica;
insert into orders (customer_id) values (:'c') returning id as o \gset
insert into payments (order_id, payment_type, amount) values (:'o', 'Balance', 100) returning id as p \gset
set session_replication_role = origin;
update user_permissions set perms = perms || '{"payments":"edit"}' where user_email = 'lv-a@test.ca';
set role authenticated;
select set_config('request.jwt.claims','{"email":"lv-a@test.ca","role":"authenticated"}',false) \g /dev/null
update payments set notes = 'changed by Ann' where id = :'p';
select 'Ann changed the payment: ' || (select changed_by_name from record_changes where table_name = 'payments' and record_id = :'p');
select set_config('request.jwt.claims','{"email":"lv-none@test.ca","role":"authenticated"}',false) \g /dev/null
select 'without the payments permission the line is hidden: ' || not exists (select 1 from record_changes where record_id = :'p');
select 'and so is the payment (Realtime sends nothing either): ' || not exists (select 1 from payments where id = :'p');
reset role;

\echo == automatic changes are not someone
select changed_at as before from record_changes where table_name = 'customers' and record_id = :'c' \gset
select set_config('app.system_change', 'on', false) \g /dev/null
update customers set notes = 'system' where id = :'c';
select set_config('app.system_change', '', false) \g /dev/null
select 'system change leaves the line alone: ' || ((select changed_at from record_changes where table_name = 'customers' and record_id = :'c') = :'before'::timestamptz);

\echo == clean up
set session_replication_role = replica;
delete from record_changes where record_id in (:'c', :'p');
delete from payments where id = :'p';
delete from orders where id = :'o';
delete from customers where id = :'c';
delete from user_permissions where user_email like 'lv-%@test.ca';
delete from allowed_users where email like 'lv-%@test.ca';
set session_replication_role = origin;
