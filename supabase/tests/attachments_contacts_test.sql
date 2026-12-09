-- Test of migration 0075 (attachments in chat, notices, events and emails;
-- contact type changes, first / last name, shipping same as billing, owner,
-- machine count, saved filters, import that sets the type).
--
-- NEVER run this on the live database: it adds test people, a group chat,
-- a notice, an event, contacts and files. It is for a scratch copy of the
-- database (a local Postgres with every migration applied, or a separate
-- Supabase test project):
--   psql -d <scratch database> -f supabase/tests/attachments_contacts_test.sql
-- Every check prints t; any f (or an error) is a failure.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('boss@test.ca','Boss Admin','admin'), ('ann@test.ca','Ann Office','staff'),
  ('bob@test.ca','Bob Shop','staff'), ('cat@test.ca','Cat Outside','staff') on conflict do nothing;
insert into user_permissions (user_email, perms) values
  ('ann@test.ca','{"chat":"view","chat.send":"edit","chat.attachments":"edit","notices":"view","notices.attachments":"edit","notices.events":"view","contacts":"view","contacts.create":"edit","contacts.edit":"edit","contacts.filters":"view","contacts.type":"edit","contacts.owner":"edit","contacts.favourites":"edit","contacts.import":"edit","customer.contact":"edit"}'),
  ('bob@test.ca','{"chat":"view","chat.send":"edit","chat.attachments":"view","notices":"view","notices.attachments":"view","notices.events":"view","contacts":"view"}'),
  ('cat@test.ca','{"chat":"view","chat.send":"edit","chat.attachments":"edit","notices":"view","notices.attachments":"view"}');
insert into chat_conversations (id, kind, name, created_by) values ('00000000-0000-0000-0000-00000000c001', 'group', 'Shop talk', 'ann@test.ca');
insert into chat_members (conversation_id, user_email) values
  ('00000000-0000-0000-0000-00000000c001', 'ann@test.ca'), ('00000000-0000-0000-0000-00000000c001', 'bob@test.ca');
insert into notices (id, title, author_email, author_name, audience_everyone)
values ('00000000-0000-0000-0000-00000000a001', 'Office notice', 'ann@test.ca', 'Ann Office', false);
insert into notice_audience (notice_id, target_type, target) values ('00000000-0000-0000-0000-00000000a001', 'user', 'bob@test.ca');
insert into company_events (id, title, organizer_email, organizer_name, all_day, start_date, end_date)
values ('00000000-0000-0000-0000-00000000e001', 'Open house', 'ann@test.ca', 'Ann Office', true, halifax_today() + 3, halifax_today() + 3);
-- Two chat files sent by Ann, one by Bob, one notice file, one event file.
insert into files (id, record_type, record_id, name, content_type, size_bytes, is_photo, storage_key, status, uploaded_by, uploaded_by_name) values
  ('00000000-0000-0000-0000-00000000f001', 'chat_conversation', '00000000-0000-0000-0000-00000000c001', 'screenshot.png', 'image/png', 1000, true, 'k1', 'ready', 'ann@test.ca', 'Ann Office'),
  ('00000000-0000-0000-0000-00000000f002', 'chat_conversation', '00000000-0000-0000-0000-00000000c001', 'quote.pdf', 'application/pdf', 2000, false, 'k2', 'ready', 'ann@test.ca', 'Ann Office'),
  ('00000000-0000-0000-0000-00000000f003', 'chat_conversation', '00000000-0000-0000-0000-00000000c001', 'bob.jpg', 'image/jpeg', 3000, true, 'k3', 'ready', 'bob@test.ca', 'Bob Shop'),
  ('00000000-0000-0000-0000-00000000f004', 'notice', '00000000-0000-0000-0000-00000000a001', 'schedule.pdf', 'application/pdf', 4000, false, 'k4', 'ready', 'ann@test.ca', 'Ann Office'),
  ('00000000-0000-0000-0000-00000000f005', 'company_event', '00000000-0000-0000-0000-00000000e001', 'map.pdf', 'application/pdf', 5000, false, 'k5', 'ready', 'ann@test.ca', 'Ann Office');
set session_replication_role = origin;
set role authenticated;

\echo == 1. Chat files: members only, adding needs the attachments permission
select set_config('request.jwt.claims','{"email":"ann@test.ca","role":"authenticated"}',false) \g /dev/null
select file_access('chat_conversation', '00000000-0000-0000-0000-00000000c001') = 2;
select count(*) = 3 from files where record_type = 'chat_conversation';
select set_config('request.jwt.claims','{"email":"bob@test.ca","role":"authenticated"}',false) \g /dev/null
select file_access('chat_conversation', '00000000-0000-0000-0000-00000000c001') = 1;
select set_config('request.jwt.claims','{"email":"cat@test.ca","role":"authenticated"}',false) \g /dev/null
select file_access('chat_conversation', '00000000-0000-0000-0000-00000000c001') = 0;
select count(*) = 0 from files where record_type = 'chat_conversation';
select count(*) = 0 from file_links_check(array['00000000-0000-0000-0000-00000000f001'::uuid]);

\echo == 2. A message with only files; its notification names the file
select set_config('request.jwt.claims','{"email":"ann@test.ca","role":"authenticated"}',false) \g /dev/null
select post_chat_message('00000000-0000-0000-0000-00000000c001', '', null, '[]', array['00000000-0000-0000-0000-00000000f001'::uuid]) as m1 \gset
select files = array['00000000-0000-0000-0000-00000000f001'::uuid] and body_text = 'Attached: screenshot.png' from chat_messages where id = :'m1';
reset role;
select count(*) = 1 from notifications where user_email = 'bob@test.ca' and dedupe_key = 'chat:' || :'m1' and body like 'Ann Office: sent a file: screenshot.png%';
set role authenticated;
select set_config('request.jwt.claims','{"email":"ann@test.ca","role":"authenticated"}',false) \g /dev/null
-- The same file cannot be sent twice; Bob's file cannot be sent by Ann.
do $$ begin
  perform post_chat_message('00000000-0000-0000-0000-00000000c001', 'again', null, '[]', array['00000000-0000-0000-0000-00000000f001'::uuid]);
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'refused as expected';
end $$;
do $$ begin
  perform post_chat_message('00000000-0000-0000-0000-00000000c001', 'mine?', null, '[]', array['00000000-0000-0000-0000-00000000f003'::uuid]);
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'refused as expected';
end $$;
-- Text and a file together.
select post_chat_message('00000000-0000-0000-0000-00000000c001', '<p>Here is the quote</p>', null, '[]', array['00000000-0000-0000-0000-00000000f002'::uuid]) as m2 \gset
select body_text = E'Here is the quote\nAttached: quote.pdf' from chat_messages where id = :'m2';
-- Editing a files-only message to no text is allowed.
select edit_chat_message(:'m1', '', '[]') \g /dev/null
select edited_at is not null and body_text = 'Attached: screenshot.png' from chat_messages where id = :'m1';

\echo == 3. Bob (view only) cannot send files; nobody archives someone else''s chat file
select set_config('request.jwt.claims','{"email":"bob@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform post_chat_message('00000000-0000-0000-0000-00000000c001', 'photo', null, '[]', array['00000000-0000-0000-0000-00000000f003'::uuid]);
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'refused as expected';
end $$;
do $$ begin
  perform archive_file('00000000-0000-0000-0000-00000000f002');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'refused as expected';
end $$;

\echo == 4. Deleting a message archives its files
select set_config('request.jwt.claims','{"email":"ann@test.ca","role":"authenticated"}',false) \g /dev/null
select delete_chat_message(:'m2') \g /dev/null
select archived from files where id = '00000000-0000-0000-0000-00000000f002';
select files = '{}' from chat_messages where id = :'m2';

\echo == 5. Notice and event files: only their audience; the poster adds
select file_access('notice', '00000000-0000-0000-0000-00000000a001') = 2;
select file_access('company_event', '00000000-0000-0000-0000-00000000e001') = 2;
select set_config('request.jwt.claims','{"email":"bob@test.ca","role":"authenticated"}',false) \g /dev/null
select file_access('notice', '00000000-0000-0000-0000-00000000a001') = 1;
select count(*) = 1 from files where id = '00000000-0000-0000-0000-00000000f004';
select set_config('request.jwt.claims','{"email":"cat@test.ca","role":"authenticated"}',false) \g /dev/null
select file_access('notice', '00000000-0000-0000-0000-00000000a001') = 0;
select count(*) = 0 from files where id = '00000000-0000-0000-0000-00000000f004';

\echo == 6. Admin → File Storage hides chat file names
reset role;
select set_config('request.jwt.claims','{"email":"boss@test.ca","role":"authenticated"}',false) \g /dev/null
set role authenticated;
select count(*) = 0 from admin_file_list('{"show":"all","q":"quote"}') where record_type = 'chat_conversation';
select bool_and(name = 'Chat attachment') from admin_file_list('{"show":"all"}') where record_type = 'chat_conversation';

\echo == 7. Email attachment limit
select (file_settings() ->> 'email_attach_mb')::int = 15;
do $$ begin
  perform set_file_settings('{"email_attach_mb": 40}');
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'refused as expected';
end $$;
select (set_file_settings('{"email_attach_mb": 10}') ->> 'email_attach_mb')::int = 10;

\echo == 8. First / last name, shipping same as billing, owner
select set_config('request.jwt.claims','{"email":"ann@test.ca","role":"authenticated"}',false) \g /dev/null
select save_contact('{"name":"x","first_name":" Jane ","last_name":"Loom","shipping_same":true,"addresses":{"billing":{"street":"5 Wool Rd","city":"Truro"}}}') as jane \gset
select name = 'Jane Loom' and first_name = 'Jane' and owner_email = 'ann@test.ca' and owner_name = 'Ann Office'
   and addresses -> 'shipping' ->> 'city' = 'Truro' from contact_list where id = :'jane';
select save_contact(jsonb_build_object('id', :'jane', 'addresses', '{"billing":{"street":"7 Mill Lane","city":"Halifax"}}'::jsonb)) is not null;
select addresses -> 'shipping' ->> 'street' = '7 Mill Lane' from contact_list where id = :'jane';
select save_contact(jsonb_build_object('id', :'jane', 'owner_email', 'bob@test.ca')) is not null;
select owner_email = 'bob@test.ca' from contact_list where id = :'jane';
do $$ begin
  perform save_contact(jsonb_build_object('id', (select id from public.customers where name = 'Jane Loom'), 'owner_email', 'nobody@else.ca'));
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'refused as expected';
end $$;

\echo == 9. Type switch: person → company clears job title and company; company with people → person asks first
select save_contact('{"name":"Sunny Acres Farm","job_title":"Owner"}') as farm \gset
select change_contact_type(array[:'farm'::uuid], true) ->> 'change' = '1';
select is_company and job_title is null and first_name is null from contact_list where id = :'farm';
select save_contact(jsonb_build_object('name', 'Pat Shepherd', 'parent_id', :'farm')) as pat \gset
select save_contact('{"name":"Other Mill Co","is_company":true}') as other \gset
-- Preview counts, then refusal without a choice, then moving the people.
select (change_contact_type(array[:'farm'::uuid], false, null, null, false) ->> 'people')::int = 1;
do $$ begin
  perform change_contact_type(array[(select id from public.customers where name = 'Sunny Acres Farm')], false);
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'refused as expected: %', sqlerrm;
end $$;
do $$ begin
  perform save_contact(jsonb_build_object('id', (select id from public.customers where name = 'Sunny Acres Farm'), 'is_company', false));
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'the form is refused too, as expected';
end $$;
select change_contact_type(array[:'farm'::uuid], false, 'move', :'other'::uuid) ->> 'change' = '1';
select parent_id = :'other'::uuid and company = 'Other Mill Co' from contact_list where id = :'pat';
select not is_company from contact_list where id = :'farm';
-- Bulk: two people become companies; one is already a company.
select (change_contact_type(array[:'farm'::uuid, :'jane'::uuid, :'other'::uuid], true, null, null, false) ->> 'change')::int = 2;
select (change_contact_type(array[:'farm'::uuid, :'jane'::uuid, :'other'::uuid], true) ->> 'already')::int = 1;
select count(*) = 3 from contact_list where id in (:'farm', :'jane', :'other') and is_company;
-- Unlink: the company becomes a person, its people keep their company line as text.
select change_contact_type(array[:'other'::uuid], false, 'unlink') ->> 'change' = '1';
select parent_id is null and company = 'Other Mill Co' from contact_list where id = :'pat';
-- Without contacts.edit: refused.
select set_config('request.jwt.claims','{"email":"bob@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform change_contact_type(array[(select id from public.customers where name = 'Pat Shepherd')], true);
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'refused as expected';
end $$;

\echo == 10. Import: the file sets the type when asked (Odoo "Is a Company")
select set_config('request.jwt.claims','{"email":"ann@test.ca","role":"authenticated"}',false) \g /dev/null
select save_contact('{"name":"Woolly Mill Ltd"}') as woolly \gset
select (import_contacts(jsonb_build_array(jsonb_build_object('row', 2, 'action', 'update', 'match_id', :'woolly', 'name', 'Woolly Mill Ltd',
          'is_company', true, 'set_type', true, 'emails', '[]'::jsonb, 'phones', '[]'::jsonb, 'addresses', '{}'::jsonb, 'tags', '[]'::jsonb)), true) ->> 'updated')::int = 1;
select is_company from contact_list where id = :'woolly';
-- Without set_type the old rule stays (never turned back into a person).
select (import_contacts(jsonb_build_array(jsonb_build_object('row', 2, 'action', 'update', 'match_id', :'woolly', 'name', 'Woolly Mill Ltd',
          'is_company', false, 'emails', '[]'::jsonb, 'phones', '[]'::jsonb, 'addresses', '{}'::jsonb, 'tags', '[]'::jsonb)), true) ->> 'updated')::int = 1;
select is_company from contact_list where id = :'woolly';

\echo == 11. Saved favourite filters: own rows only
insert into contact_saved_filters (user_email, name, params) values ('ann@test.ca', 'Companies in Canada', 'type=company&country=Canada');
select count(*) = 1 from contact_saved_filters;
select set_config('request.jwt.claims','{"email":"bob@test.ca","role":"authenticated"}',false) \g /dev/null
select count(*) = 0 from contact_saved_filters;
do $$ begin
  insert into public.contact_saved_filters (user_email, name, params) values ('ann@test.ca', 'Sneaky', '');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'refused as expected';
end $$;

\echo == 12. Machine count needs the Machines permission
select machine_count = 0 from contact_list where id = :'woolly';
reset role;
\echo == done
