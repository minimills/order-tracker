-- Test of migration 0071 (THE contact picker: contact_search()).
-- NEVER run this on the live database: it adds test people and contacts.
-- For a scratch copy of the database with every migration applied:
--   psql -d scratch -f supabase/tests/contact_picker_test.sql
-- The bug it guards against: two contacts made in Contacts could not be found in
-- Machines → Add Existing Machine, because that picker showed only the first 60
-- names of a list loaded once. The picker now asks contact_search() each time.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('cp-staff@test.ca','Sid Staff','staff'), ('cp-plain@test.ca','Pat Plain','staff'), ('cp-none@test.ca','Nell None','staff')
  on conflict do nothing;
set session_replication_role = origin;
insert into user_permissions (user_email, perms) values
  ('cp-staff@test.ca','{"contacts":"edit","contacts.create":"edit","contacts.edit":"edit","contacts.archive":"edit","machines":"view","machines.add_existing":"edit","customer.contact":"edit"}'),
  ('cp-plain@test.ca','{"machines":"view","machines.add_existing":"edit"}'),
  ('cp-none@test.ca','{}')
  on conflict (user_email) do update set perms = excluded.perms;
-- 80 older customers (from orders) whose names sort before the new contacts.
insert into customers (name, company, country)
  select 'Aaa Customer ' || lpad(g::text, 3, '0'), 'Aaa Farm ' || lpad(g::text, 3, '0'), 'Canada' from generate_series(1, 80) g;

set role authenticated;
select set_config('request.jwt.claims','{"email":"cp-staff@test.ca","role":"authenticated"}',false) \g /dev/null

\echo == create two contacts, then find them at once in the machine owner picker
select save_contact('{"name":"Zoe Weaver","is_company":false,"emails":["zoe@weaver.test"],"country":"Canada"}'::jsonb) as zoe \gset
select save_contact('{"name":"Yarrow Mill","is_company":true,"country":"USA"}'::jsonb) as yarrow \gset
select 'found Zoe by name: ' || exists (select 1 from contact_search('zoe') where id = :'zoe');
select 'found Yarrow Mill by name: ' || exists (select 1 from contact_search('yarrow') where id = :'yarrow');
select 'newest first with nothing typed: ' || ((select array_agg(id) from contact_search('', 2)) @> array[:'zoe', :'yarrow']::uuid[]);
select 'type shown: ' || string_agg(name || '=' || case when is_company then 'Company' else 'Person' end, ', ' order by name)
  from contact_search('', 2);

\echo == a person at the company: by email, phone, city, company and two words
select save_contact(jsonb_build_object('name','Ann Lee','parent_id',:'yarrow','emails',jsonb_build_array('ann@yarrow.test'),
  'phones',jsonb_build_array(jsonb_build_object('label','Work','number','(902) 659-2430')),
  'addresses',jsonb_build_object('billing',jsonb_build_object('city','Charlottetown')))) as ann \gset
select 'email: ' || coalesce((select string_agg(name, ',') from contact_search('ann@yarrow')), '-');
select 'phone typed another way: ' || coalesce((select string_agg(name, ',') from contact_search('902-659-2430')), '-');
select 'city: ' || coalesce((select string_agg(name, ',') from contact_search('charlottetown')), '-');
select 'two words: ' || coalesce((select string_agg(name, ',') from contact_search('ann charlotte')), '-');
select 'company finds it and its people: ' || (select string_agg(name, ',' order by name) from contact_search('yarrow'));
select 'company name on the person: ' || (select parent_name from contact_search('ann') where id = :'ann');
select 'companies only: ' || (select string_agg(name, ',') from contact_search('yarrow', 30, null, 'company'));
select 'people only: ' || (select string_agg(name, ',') from contact_search('yarrow', 30, null, 'person'));
select 'percent sign is plain text: ' || (select count(*) from contact_search('%'));

\echo == archived contacts are left out, unless already chosen
select archive_contact(:'zoe', true) \g /dev/null
select 'archived left out: ' || not exists (select 1 from contact_search('zoe') where id = :'zoe');
select 'archived but chosen: ' || (select chosen and archived from contact_search('zoe', 30, array[:'zoe']::uuid[]) where id = :'zoe');
select archive_contact(:'zoe', false) \g /dev/null
select 'chosen and also typed: found as a match: ' || (select not chosen from contact_search('zoe', 30, array[:'zoe']::uuid[]) where id = :'zoe');
select 'chosen but not typed: kept, marked chosen: ' || (select chosen from contact_search('yarrow', 30, array[:'zoe']::uuid[]) where id = :'zoe');

\echo == without contact details: found by name, never by email, and no email shown
select set_config('request.jwt.claims','{"email":"cp-plain@test.ca","role":"authenticated"}',false) \g /dev/null
select 'by name: ' || exists (select 1 from contact_search('ann lee') where id = :'ann');
select 'by email: ' || exists (select 1 from contact_search('ann@yarrow') where id = :'ann');
select 'details hidden: ' || (select email is null and phone is null and city is null from contact_search('ann lee') where id = :'ann');

\echo == the same contacts can be chosen as a machine owner
select set_config('request.jwt.claims','{"email":"cp-staff@test.ca","role":"authenticated"}',false) \g /dev/null
select id as washer from machine_types where name = 'Washer' \gset
select 'machine added with them: ' || ((add_existing_machine(jsonb_build_object('machine_type_id', :'washer', 'serial_number', 'WSH-0901',
  'original_customer_id', :'zoe', 'current', :'yarrow'))) is not null);
select 'owner now: ' || (select name from customers where id = machine_owner_id((select id from order_machines where serial_number = 'WSH-0901')));

\echo == someone who is not on the users list
select set_config('request.jwt.claims','{"email":"nobody@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform contact_search('ann');
  raise exception 'should have failed';
exception when insufficient_privilege then raise notice 'refused for people who are not allowed users';
end $$;
reset role;
