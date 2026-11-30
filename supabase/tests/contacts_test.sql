-- Test of migration 0061 (contacts): contacts without orders, contact details
-- hidden without permission, companies and people, tags, followers and their
-- notifications, timeline, duplicates and merge, Odoo import preview and import,
-- files on a contact.
-- NEVER run this on the live database: it adds test people, contacts and an order.
-- For a scratch copy of the database with every migration applied:
--   psql -d <scratch database> -f supabase/tests/contacts_test.sql
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values ('boss@test.ca','Boss Admin','admin'), ('olivia@test.ca','Olivia Office','staff'),
  ('sam@test.ca','Sam Shop','staff'), ('nora@test.ca','Nora None','staff');
insert into user_permissions (user_email, perms) values
  ('olivia@test.ca','{"contacts":"view","contacts.create":"edit","contacts.edit":"edit","customer.contact":"edit","contacts.notes":"edit","contacts.follow":"edit","contacts.followers":"edit","contacts.timeline.emails":"view","contacts.files":"edit","order.page":"view"}'),
  ('sam@test.ca','{"contacts":"view","contacts.notes":"view"}'),
  ('nora@test.ca','{"orders.list":"view"}');
set session_replication_role = origin;
set role authenticated;

\echo == 1. A company and a person, made without an order
select set_config('request.jwt.claims','{"email":"olivia@test.ca","role":"authenticated"}',false) \g /dev/null
select save_contact('{"name":"  Fibre Farm Ltd ","is_company":true,"country":"Canada","state_province":"PE","tags":["Customer"],"tax_region":"PEI (HST 15%)","addresses":{"billing":{"street":"1 Mill Rd","city":"Belfast","zip":"C0A 1A0","country":"Canada"}}}') as co \gset
select save_contact(jsonb_build_object('name','Ann Weaver','parent_id',:'co','job_title','Owner','emails',jsonb_build_array(' Ann@FibreFarm.ca ','ann@fibrefarm.ca'),
  'phones',jsonb_build_array(jsonb_build_object('label','Mobile','number','902 555 0100')),'language','English')) as ann \gset
select name = 'Fibre Farm Ltd' and is_company and people_count = 1 from contact_list where id = :'co';
select company = 'Fibre Farm Ltd' and emails = '{ann@fibrefarm.ca}' and phones -> 0 ->> 'number' = '902 555 0100' and parent_name = 'Fibre Farm Ltd' from contact_list where id = :'ann';
reset role;
select phone = '902 555 0100' from customers where id = :'ann';
set role authenticated;

\echo == 2. Contact details only with customer.contact; nothing without Contacts
select set_config('request.jwt.claims','{"email":"sam@test.ca","role":"authenticated"}',false) \g /dev/null
select emails = '{}' and phones = '[]' and addresses = '{}' and name = 'Ann Weaver' from contact_list where id = :'ann';
do $$ begin
  perform save_contact('{"name":"Sneaky"}');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'Sam cannot create contacts, as expected';
end $$;
do $$ begin
  update customers set job_title = 'Boss' where name = 'Ann Weaver';
  if found then raise exception 'should have been refused'; end if;
  raise notice 'no rows changed (RLS), as expected';
exception when insufficient_privilege then raise notice 'Sam cannot edit contacts, as expected';
end $$;
select set_config('request.jwt.claims','{"email":"nora@test.ca","role":"authenticated"}',false) \g /dev/null
select count(*) = 0 from contact_list;

\echo == 3. Tags come from the list; renaming a tag renames it on contacts
select set_config('request.jwt.claims','{"email":"olivia@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform save_contact(jsonb_build_object('id',(select id from customers where name='Ann Weaver'),'tags','["Nonsense"]'::jsonb));
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'unknown tag refused, as expected';
end $$;
do $$ begin
  perform add_contact_tag('Wholesale');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'adding tags needs contacts.tags.create, as expected';
end $$;
select set_config('request.jwt.claims','{"email":"boss@test.ca","role":"authenticated"}',false) \g /dev/null
select add_contact_tag('Wholesale') = 'Wholesale';
select save_contact(jsonb_build_object('id',:'ann','tags','["Wholesale","Customer"]'::jsonb)) = :'ann';
update option_lists set value = 'Wholesale buyer' where list_name = 'contact_tag' and value = 'Wholesale';
select tags @> '{"Wholesale buyer"}' from contact_list where id = :'ann';

\echo == 4. Followers and notifications
select set_config('request.jwt.claims','{"email":"olivia@test.ca","role":"authenticated"}',false) \g /dev/null
select follow_contact(:'co', true) \g /dev/null
select set_contact_followers(:'co', array['sam@test.ca'], '{}') \g /dev/null
do $$ begin
  perform set_contact_followers((select id from customers where name='Fibre Farm Ltd'), array['nora@test.ca'], '{}');
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'Nora cannot open Contacts, so she cannot follow, as expected';
end $$;
select count(*) = 2 from contact_follower_list(:'co');
select following and follower_count = 2 from contact_list where id = :'co';
reset role;
select count(*) = 1 from notifications where user_email = 'sam@test.ca' and kind = 'contact_followed';
set role authenticated;
-- A note on the person reaches the followers of the company, never its writer.
select set_config('request.jwt.claims','{"email":"boss@test.ca","role":"authenticated"}',false) \g /dev/null
select save_contact_note(:'ann', '<p>Wants a <strong>second carder</strong> in spring.</p>') as note \gset
reset role;
select count(*) = 2 from notifications where kind = 'contact_activity' and user_email in ('olivia@test.ca','sam@test.ca');
select count(*) = 0 from notifications where kind = 'contact_activity' and user_email = 'boss@test.ca';
-- An order for the person is activity too.
insert into orders (id, order_number, customer_id, stage) values ('00000000-0000-0000-0000-0000000000f1', 9001, :'ann', 'Quote');
select count(*) = 2 from notifications where kind = 'contact_activity' and title like 'New order%';
set role authenticated;

\echo == 5. Timeline of the company covers its people
select set_config('request.jwt.claims','{"email":"olivia@test.ca","role":"authenticated"}',false) \g /dev/null
select string_agg(distinct kind, ',' order by kind) from contact_timeline(:'co', 50);
select set_config('request.jwt.claims','{"email":"sam@test.ca","role":"authenticated"}',false) \g /dev/null
select count(*) = 0 from contact_timeline(:'co', 50) where kind = 'order';

\echo == 6. Duplicates and merge
select set_config('request.jwt.claims','{"email":"boss@test.ca","role":"authenticated"}',false) \g /dev/null
select save_contact('{"name":"Ann Weaver","emails":["ann@fibrefarm.ca","ann.w@gmail.com"],"website":"fibrefarm.ca"}') as dup \gset
select set_config('request.jwt.claims','{"email":"olivia@test.ca","role":"authenticated"}',false) \g /dev/null
select follow_contact(:'dup', true) \g /dev/null
reset role;
insert into orders (id, order_number, customer_id, stage) values ('00000000-0000-0000-0000-0000000000f2', 9002, :'dup', 'Quote');
set role authenticated;
select set_config('request.jwt.claims','{"email":"boss@test.ca","role":"authenticated"}',false) \g /dev/null
select count(*) >= 1 from contact_duplicates() where (keep_id, other_id) = (:'ann'::uuid, :'dup'::uuid);
select (merge_contacts(:'ann', array[:'dup'::uuid], false) -> 'counts' ->> 'orders.customer_id')::int = 1;
select count(*) = 1 from orders where customer_id = :'dup';
select merge_contacts(:'ann', array[:'dup'::uuid], true) ->> 'applied';
select count(*) = 2 from orders where customer_id = :'ann';
select emails = '{ann.w@gmail.com,ann@fibrefarm.ca}' and website = 'fibrefarm.ca' from contact_list where id = :'ann';
select archived and merged_into = :'ann' from contact_list where id = :'dup';
select count(*) = 1 from contact_followers where contact_id = :'ann' and user_email = 'olivia@test.ca';
select count(*) = 1 from contact_timeline(:'ann', 50) where kind = 'merged';
select set_config('request.jwt.claims','{"email":"olivia@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform merge_contacts((select id from customers where name='Fibre Farm Ltd'), array[(select id from customers where name='Ann Weaver' and not archived)], true);
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'merging needs contacts.merge, as expected';
end $$;

\echo == 7. Import from an Odoo export: preview changes nothing, then import
select set_config('request.jwt.claims','{"email":"boss@test.ca","role":"authenticated"}',false) \g /dev/null
\set rows '[{"row":2,"action":"create","is_company":true,"name":"Alpaca Co-op","country":"United States","tags":["Dealer","Odoo tag"],"language":"Spanish","external_ref":"__export__.res_partner_7"},{"row":3,"action":"create","name":"Bea Shearer","company_name":"Alpaca Co-op","emails":["bea@alpaca.coop"],"tax_region":"Oregon (no sales tax)"},{"row":4,"action":"update","match_id":"MATCH","name":"Ann Weaver","job_title":"Should not replace","phones":[{"label":"Work","number":"902 555 0199"}]},{"row":5,"action":"skip","name":"Skip me"},{"row":6,"action":"create","name":"","emails":["x@y.ca"]}]'
select replace(:'rows', 'MATCH', :'ann') as rows \gset
select import_contacts(:'rows'::jsonb, false) ->> 'created' = '2';
select count(*) = 0 from customers where name in ('Alpaca Co-op', 'Bea Shearer');
select count(*) = 0 from option_lists where value = 'Odoo tag';
select import_contacts(:'rows'::jsonb, true) as res \gset
select (:'res'::jsonb ->> 'created')::int = 2 and (:'res'::jsonb ->> 'updated')::int = 1 and (:'res'::jsonb ->> 'skipped')::int = 2
   and jsonb_array_length(:'res'::jsonb -> 'problems') = 1;
select parent_name = 'Alpaca Co-op' and tax_region = 'Oregon (no sales tax)' from contact_list where name = 'Bea Shearer';
select tags @> '{"Odoo tag"}' and external_ref = '__export__.res_partner_7' from contact_list where name = 'Alpaca Co-op';
select job_title = 'Owner' and jsonb_array_length(phones) = 2 from contact_list where id = :'ann';

\echo == 8. Files on a contact
select set_config('request.jwt.claims','{"email":"olivia@test.ca","role":"authenticated"}',false) \g /dev/null
select file_access('contact', :'co') = 2;
select set_config('request.jwt.claims','{"email":"sam@test.ca","role":"authenticated"}',false) \g /dev/null
select file_access('contact', :'co') = 0;

\echo == 9. Archive needs contacts.archive
select set_config('request.jwt.claims','{"email":"olivia@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform archive_contact((select id from customers where name='Bea Shearer'));
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'archiving needs contacts.archive, as expected';
end $$;
select set_config('request.jwt.claims','{"email":"boss@test.ca","role":"authenticated"}',false) \g /dev/null
select archive_contact((select id from customers where name='Bea Shearer')) \g /dev/null
select archived from contact_list where name = 'Bea Shearer';
\echo == All contacts checks passed.
