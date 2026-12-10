-- Test of migration 0069 (place in the shop queue, order number changes and history).
-- NEVER run this on the live database: it adds test people and orders.
-- For a scratch copy of the database with every migration applied.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('owner@test.ca','Olive Owner','admin'), ('queue@test.ca','Quinn Queue','staff'), ('none@test.ca','Nora None','staff')
  on conflict do nothing;
set session_replication_role = origin;
select id as washer from machine_types where name = 'Washer' \gset
insert into user_permissions (user_email, perms) values
  ('queue@test.ca','{"order.page":"view","order.action.queue_position":"edit","order.action.change_number":"edit"}'),
  ('none@test.ca','{"order.page":"view"}')
  on conflict (user_email) do update set perms = excluded.perms;
set role authenticated;
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null

\echo == four orders: three confirmed, one quote
select (create_order(jsonb_build_object('new_customer', jsonb_build_object('name','Farm A','country','Canada'), 'stage','Confirmed', 'crating', false,
  'machines', jsonb_build_array(jsonb_build_object('machine_type_id', :'washer'))))) ->> 'id' as a \gset
select (create_order(jsonb_build_object('new_customer', jsonb_build_object('name','Farm B','country','Canada'), 'stage','Confirmed', 'crating', false,
  'machines', jsonb_build_array(jsonb_build_object('machine_type_id', :'washer'))))) ->> 'id' as b \gset
select (create_order(jsonb_build_object('new_customer', jsonb_build_object('name','Farm Q','country','Canada'), 'stage','Quote', 'crating', false,
  'machines', jsonb_build_array(jsonb_build_object('machine_type_id', :'washer'))))) ->> 'id' as q \gset
select (create_order(jsonb_build_object('new_customer', jsonb_build_object('name','Farm D','country','Canada'), 'stage','Confirmed', 'crating', false,
  'machines', jsonb_build_array(jsonb_build_object('machine_type_id', :'washer'))))) ->> 'id' as d \gset
select o.order_code, o.stage, coalesce(o.board_position::text, 'none'), coalesce(m.serial_number, 'none')
  from order_summary o join order_machines m on m.order_id = o.id where o.id in (:'a', :'b', :'q', :'d') order by o.order_number;

\echo == the quote has no place in the queue and cannot get one
reset role;
do $$ begin
  update orders set board_position = 9 where stage = 'Quote';
  raise exception 'should have failed';
exception when check_violation then raise notice 'a quote cannot have a queue place';
end $$;
set role authenticated;

\echo == confirming the quote puts it at the end of the queue
select count(*) from apply_board_change(:'q', 'Confirmed');
select 'confirmed quote place', board_position from orders where id = :'q';
\echo == or where the person chose (above order A): preview only
select p ->> 'order', p ->> 'old', p ->> 'new' from jsonb_array_elements(
  (select preview_board_change(:'q', null, null, :'a', 'before') -> 'positions')) p order by (p ->> 'new')::int;

\echo == Nora has no permission to type a queue place
select set_config('request.jwt.claims','{"email":"none@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin perform set_queue_position((select id from orders where order_code = (select min(order_code) from orders)), 1, false);
  raise exception 'should have failed';
exception when insufficient_privilege then raise notice 'Nora cannot change the queue place'; end $$;

\echo == Quinn previews: order D to place 1 (nothing saved)
select set_config('request.jwt.claims','{"email":"queue@test.ca","role":"authenticated"}',false) \g /dev/null
select 'preview', r ->> 'old', r ->> 'new', r ->> 'count', jsonb_array_length(r -> 'positions'), jsonb_array_length(r -> 'serials')
  from (select set_queue_position(:'d', 1, false) r) x;
select 'still', board_position from orders where id = :'d';
\echo == Quinn saves it: D first, A, B and the old quote move down by one; serials follow
select 'saved', jsonb_array_length(set_queue_position(:'d', 1, true) -> 'positions');
select o.order_code, o.board_position, m.serial_number from orders o join order_machines m on m.order_id = o.id
 where o.board_position is not null order by o.board_position;
reset role;
select 'activity line', changes ->> 'action', jsonb_array_length(changes -> 'positions') from activity_log
 where order_id = :'d' and action = 'admin' order by at desc limit 1;
set role authenticated;
\echo == a place past the end goes last; a place below 1 is refused
select 'past end', set_queue_position(:'d', 99, false) ->> 'new';
do $$ begin perform set_queue_position((select id from orders where board_position = 1), 0, false);
  raise exception 'should have failed';
exception when invalid_parameter_value then raise notice 'place 0 refused'; end $$;

\echo == order numbers: Nora cannot, Quinn previews and changes B to 50
select order_code as b_old from orders where id = :'b' \gset
select set_config('request.jwt.claims','{"email":"none@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin perform change_order_number((select id from orders where board_position = 2), 50, null, null, true);
  raise exception 'should have failed';
exception when insufficient_privilege then raise notice 'Nora cannot change an order number'; end $$;
select set_config('request.jwt.claims','{"email":"queue@test.ca","role":"authenticated"}',false) \g /dev/null
select 'preview', r ->> 'old' = :'b_old', r ->> 'new', r ->> 'production_board' like 'Order 50%' from (select change_order_number(:'b', 50, null, 'Customer asked', false) r) x;
select 'not yet', order_code = :'b_old' from orders where id = :'b';
select 'apply', change_order_number(:'b', 50, null, 'Customer asked', true) ->> 'new';
select 'now', order_code from orders where id = :'b';
select 'board renamed', name like 'Order 50%' from boards where order_id = :'b' and purpose = 'production';
select 'history', old_code = :'b_old', new_code, reason, note, changed_by_name from order_number_history where order_id = :'b';
select 'old number searchable', old_numbers = :'b_old' from order_summary where id = :'b';
select 'find by old number', order_code from find_order_by_number(:'b_old');
reset role;
select 'activity', changes ->> 'action' like 'order number changed%', changes ->> 'reason' from activity_log
 where order_id = :'b' and action = 'admin' and changes ? 'order_numbers';
set role authenticated;

\echo == numbers in use are refused; split parts too
do $$ begin perform change_order_number((select id from orders where order_code = '50'),
    (select order_number from orders where id <> (select id from orders where order_code = '50') and cancelled_code is null order by order_number limit 1), null, null, true);
  raise exception 'should have failed';
exception when unique_violation then raise notice 'a number in use is refused'; end $$;
select 'split part allowed', change_order_number(:'b', 50, 2, null, true) ->> 'new';
do $$ begin perform change_order_number((select id from orders where board_position = 1), 50, null, null, false);
  raise exception 'should have failed';
exception when unique_violation then raise notice '50 next to 50-2 refused'; end $$;

\echo == cancelling order A gives its number back: history for A and every later order
select order_code as a_old from orders where id = :'a' \gset
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select count(*) >= 0 from apply_board_change(:'a', 'Cancelled');
select 'A', reason, old_code = :'a_old', new_code from order_number_history where order_id = :'a';
select 'renumbered orders', count(*) > 0 from order_number_history where reason = 'renumbered';
do $$ begin perform change_order_number((select id from orders where cancelled_code is not null limit 1), 500, null, null, false);
  raise exception 'should have failed';
exception when invalid_parameter_value then raise notice 'a cancelled order keeps its C- number'; end $$;
\echo == taken out of Cancelled: the next new number, remembered as restored
select count(*) >= 0 from apply_board_change(:'a', 'Confirmed');
select 'A again', reason, old_code, new_code = (select order_code from orders where id = :'a') from order_number_history where order_id = :'a' order by changed_at desc limit 1;
\echo == done
