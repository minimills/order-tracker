-- Test of migration 0070 (customer order tracking).
-- NEVER run this on the live database: it adds test people and an order.
-- For a scratch copy of the database with every migration applied:
--   psql -d scratch -f supabase/tests/customer_tracking_test.sql
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('owner@test.ca','Olive Owner','admin'), ('track@test.ca','Tara Track','staff'), ('none@test.ca','Nora None','staff')
  on conflict do nothing;
set session_replication_role = origin;
select id as washer from machine_types where name = 'Washer' \gset
insert into user_permissions (user_email, perms) values
  ('track@test.ca','{"order.page":"view","order.tracking.code":"view","order.tracking.new_code":"edit","order.tracking.serials":"edit","order.section.customer_updates":"edit","customer.contact":"view"}'),
  ('none@test.ca','{"order.page":"view"}')
  on conflict (user_email) do update set perms = excluded.perms;
set role authenticated;
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null

\echo == a quote has no code
select (create_order(jsonb_build_object('new_customer', jsonb_build_object('name','Sam Shepherd','company','Hilltop Fibre','country','Canada','emails',jsonb_build_array('sam@hilltop.test')),
  'stage','Quote', 'crating', true, 'order_total', 48000, 'notes', 'Internal: customer is slow to pay',
  'machines', jsonb_build_array(jsonb_build_object('machine_type_id', :'washer', 'needs_crate', true), jsonb_build_object('machine_type_id', :'washer', 'needs_crate', true))))) ->> 'id' as o \gset
select 'quote state: ' || (order_tracking_info(:'o') ->> 'state');

\echo == confirming makes a code (BMM-XXXX-XXXX, no 0 O 1 I L)
select count(*) >= 0 from apply_board_change(:'o', 'Confirmed');
select order_tracking_info(:'o') ->> 'code' as code \gset
select 'code looks right: ' || (:'code' ~ '^BMM-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$');
select 'state: ' || (order_tracking_info(:'o') ->> 'state') || ', link ends with code: ' || ((order_tracking_info(:'o') ->> 'link') like '%#code=' || :'code');

\echo == the public lookup: only the service role may call it
do $$ begin
  perform tracking_lookup('x', 'y');
  raise exception 'should have failed';
exception when insufficient_privilege then raise notice 'signed-in people cannot call tracking_lookup';
end $$;
reset role;
select 'confirmed: ' || (d ->> 'ok') || ' · ' || (d ->> 'order_number') || ' · ' || (d ->> 'percent') || '% · current = ' || (d ->> 'current_step')
  from tracking_lookup(lower(replace(:'code', '-', ' ')), 'visitor-a') d;

\echo == nothing private in the answer (prices, payments, notes, staff names, emails)
select 'private words found: ' || count(*)
  from (select tracking_lookup(:'code', 'visitor-a')::text t) x,
       unnest(array['48000', 'order_total', 'payment', 'Internal', 'Olive', 'owner@test.ca', 'sam@hilltop.test', 'notes', 'created_by']) w
 where x.t ilike '%' || w || '%';
select 'serials hidden: ' || (select bool_and(m -> 'serial' = 'null'::jsonb) from jsonb_array_elements(tracking_lookup(:'code', 'visitor-a') -> 'machines') m);

\echo == in production: card in Assembly with half the checklist done
select count(*) >= 0 from apply_board_change(:'o', 'In production');
select c.id as card, c.board_id as board from board_cards c join order_machines m on m.id = c.machine_id
 where m.order_id = :'o' and c.card_kind = 'machine' order by m.serial_number limit 1 \gset
select id as asm from board_stages where board_id = :'board' and step = 'assembly' \gset
update board_cards set stage_id = :'asm' where id = :'card';
insert into board_checklists (card_id, stage_id, title) values (:'card', :'asm', 'Assembly') returning id as cl \gset
insert into board_checklist_items (checklist_id, item_text, sort_order, started_at, finished_at) values (:'cl', 'Frame', 1, now(), now()), (:'cl', 'Motor', 2, null, null);
select 'in production: ' || (d ->> 'percent') || '% · current = ' || (d ->> 'current_step') || ' · machines = '
       || (select string_agg((m ->> 'step_label') || ' ' || (m ->> 'percent') || '%', ', ') from jsonb_array_elements(d -> 'machines') m)
  from tracking_lookup(:'code', 'visitor-a') d;
select 'timeline: ' || string_agg((s ->> 'label') || '=' || (s ->> 'state'), ', ')
  from jsonb_array_elements(tracking_lookup(:'code', 'visitor-a') -> 'steps') s;

\echo == staff with permission: serials shown, new code, updates
set role authenticated;
select set_config('request.jwt.claims','{"email":"track@test.ca","role":"authenticated"}',false) \g /dev/null
select 'serials setting: ' || (set_order_tracking_serials(:'o', true) ->> 'show_serials');
select (save_customer_update(jsonb_build_object('order_id', :'o', 'kind', 'link', 'url', 'https://drive.google.com/drive/folders/abc', 'note', 'Photos of the frame', 'shared', true))).id as link \gset
select (save_customer_update(jsonb_build_object('order_id', :'o', 'kind', 'link', 'url', 'https://example.com/internal', 'note', 'Not for the customer'))).id as hidden \gset
do $$ begin
  perform save_customer_update(jsonb_build_object('order_id', current_setting('x.o', true), 'kind', 'link', 'url', 'javascript:alert(1)'));
  raise exception 'should have failed';
exception when invalid_parameter_value then raise notice 'a javascript: link is refused';
end $$;
select new_tracking_code(:'o') ->> 'code' as code2 \gset
select 'new code differs: ' || (:'code2' <> :'code');

\echo == someone without the permissions
select set_config('request.jwt.claims','{"email":"none@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform new_tracking_code((select id from orders order by created_at desc limit 1));
  raise exception 'should have failed';
exception when insufficient_privilege then raise notice 'no new code without order.tracking.new_code';
end $$;
select 'updates visible without permission: ' || count(*) from customer_updates;
do $$ begin
  perform order_tracking_info((select id from orders order by created_at desc limit 1));
  raise exception 'should have failed';
exception when insufficient_privilege then raise notice 'no code without order.tracking.code';
end $$;

reset role;
\echo == the old code stops working, the new one shows the shared link only, with serials
select 'old code: ' || (tracking_lookup(:'code', 'visitor-b') ->> 'error');
select 'new code: ' || (d ->> 'ok') || ' · updates = ' || jsonb_array_length(d -> 'updates') || ' · first note = ' || (d -> 'updates' -> 0 ->> 'note')
       || ' · serials shown: ' || (select bool_and(m ->> 'serial' is not null) from jsonb_array_elements(d -> 'machines') m)
  from tracking_lookup(:'code2', 'visitor-b') d;

\echo == wrong codes are limited per visitor (10 in 15 minutes)
select count(*) from (select tracking_lookup('BMM-2222-2222', 'guesser') from generate_series(1, 10)) x;
select 'after 10 wrong codes: ' || (tracking_lookup(:'code2', 'guesser') ->> 'error');
select 'another visitor still works: ' || (tracking_lookup(:'code2', 'visitor-c') ->> 'ok');

\echo == shipped: 100 %, then the code expires 90 days after shipping
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select count(*) >= 0 from apply_board_change_override(:'o', 'Shipped', 'test: final checks not signed');
update orders set actual_ship_date = halifax_today() - 10 where id = :'o';
select 'shipped: ' || (d ->> 'percent') || '% · stage ' || (d ->> 'stage') || ' · expires ' || (d ->> 'expires_on' = (halifax_today() + 80)::text)
  from tracking_lookup(:'code2', 'visitor-c') d;
update orders set actual_ship_date = halifax_today() - 91 where id = :'o';
select 'after 91 days: ' || (tracking_lookup(:'code2', 'visitor-c') ->> 'error');

\echo == cancelled orders: the code stops working
update orders set actual_ship_date = halifax_today() where id = :'o';
select count(*) >= 0 from apply_board_change(:'o', 'Cancelled');
select 'cancelled: ' || (tracking_lookup(:'code2', 'visitor-d') ->> 'error');

\echo == activity lines on the order
select string_agg(changes ->> 'event', ', ' order by id) from activity_log where table_name = 'order_tracking' and order_id = :'o';
