-- Test of migration 0062 (one timer at a time, forgotten timers, correcting
-- paused time, weekly plans, budgets and subscriptions, report blocks and
-- their permissions, weekly summary emails, report templates).
-- NEVER run this on the live database: it adds test people, boards, an order
-- and payments. For a scratch copy of the database with every migration applied:
--   psql -d <scratch database> -f supabase/tests/timekeeping_test.sql
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values ('boss@test.ca','Boss Admin','admin'), ('pat@test.ca','Pat Shop','staff'),
  ('mia@test.ca','Mia Manager','staff'), ('lee@test.ca','Lee Other','staff'), ('fin@test.ca','Fin Money','staff');
insert into user_departments (user_email, department_id) select 'pat@test.ca', id from departments where name = 'Fabrication Shop';
insert into department_managers (department_id, user_email) select id, 'mia@test.ca' from departments where name = 'Fabrication Shop';
insert into employees (user_email, name, pay_type, department_id, start_date)
select 'pat@test.ca', 'Pat Shop', 'hourly', id, '2024-01-01' from departments where name = 'Fabrication Shop';
insert into user_permissions (user_email, perms) values
  ('pat@test.ca','{"boards":"view","boards.create":"edit","boards.manage":"edit","boards.card.open":"view","boards.card.create":"edit","boards.card.edit":"edit","boards.card.timing":"edit","boards.card.checklists":"edit","timers":"edit","settings":"view","settings.timers":"edit","plan":"view","plan.edit":"edit","settings.weekly_summary":"edit","reports.custom":"view","timesheets.mine":"view"}'),
  ('mia@test.ca','{"boards":"view","timers":"view","plan":"view"}'),
  ('lee@test.ca','{"boards":"view","timers":"edit","plan":"edit"}'),
  ('fin@test.ca','{"finance":"view","reports.custom":"view","settings":"view","settings.weekly_summary":"edit"}');
-- an order with a USD payment received today and a CAD payment due in a few days
insert into customers (id, name, company, country) values ('00000000-0000-0000-0000-00000000c001', 'Ann Farmer', 'Fibre Farm', 'Canada');
insert into orders (id, order_number, order_code, customer_id, stage, currency, order_total, order_date)
values ('00000000-0000-0000-0000-00000000a001', 9001, '9001', '00000000-0000-0000-0000-00000000c001', 'Confirmed', 'USD', 10000, current_date);
insert into payments (order_id, payment_type, amount, received_amount, received_date, due_date) values
  ('00000000-0000-0000-0000-00000000a001', 'Down payment', 1000, 1000, (now() at time zone 'America/Halifax')::date, (now() at time zone 'America/Halifax')::date),
  ('00000000-0000-0000-0000-00000000a001', 'Balance', 9000, 0, null, (now() at time zone 'America/Halifax')::date + 3);
insert into incoming_shipments (supplier, description, shipping_cost, received_on, currency, exchange_rate)
values ('Parts Co', 'Bearings', 250, (now() at time zone 'America/Halifax')::date, 'CAD', 1);
set session_replication_role = origin;
set role authenticated;

\echo == 1. One task at a time: starting B pauses A; resuming A pauses B
select set_config('request.jwt.claims','{"email":"pat@test.ca","role":"authenticated"}',false) \g /dev/null
select create_board('Pat jobs', null, '#2563eb', null, 'personal') as pb \gset
insert into board_stages (board_id, name, sort_order) values (:'pb', 'To do', 1);
select id as st from board_stages where board_id = :'pb' \gset
insert into board_cards (board_id, stage_id, title) values (:'pb', :'st', 'Weld frame') returning id as ca \gset
insert into board_cards (board_id, stage_id, title) values (:'pb', :'st', 'Paint guard') returning id as cb \gset
insert into board_cards (board_id, stage_id, title) values (:'pb', :'st', 'Old job') returning id as cc \gset
insert into board_checklists (card_id, title) values (:'ca', 'Steps') returning id as cl \gset
insert into board_checklist_items (checklist_id, item_text) values (:'cl', 'Cut tubes') returning id as it \gset
update board_cards set started_at = now() where id = :'ca';
select 'running after A', string_agg(card_title, ',') from my_running_timers();
update board_cards set started_at = now() where id = :'cb';
select 'running after B', string_agg(card_title, ',') from my_running_timers();
select 'warning', string_agg('Paused: ' || card_title, ', ') from my_auto_paused(60);
select resume_board_timer(:'ca');
select 'running after resuming A', string_agg(card_title, ',') from my_running_timers();
select 'B paused automatically', auto_reason, runner_email from board_time_pauses where card_id = :'cb' and resumed_at is null;

\echo == 2. More than one at once needs the permission and the setting
do $$ begin
  perform set_my_timer_settings('{"multi_timers": true}');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'timers.multiple is needed, as expected';
end $$;
reset role;
update user_permissions set perms = perms || '{"timers.multiple":"edit"}' where user_email = 'pat@test.ca';
set role authenticated;
select 'multi allowed', set_my_timer_settings('{"multi_timers": true}') ->> 'multi_timers';
update board_checklist_items set started_at = now() where id = :'it';
select 'running with multi on', count(*) from my_running_timers();

\echo == 3. Time per person: an older timer with a one-hour pause = 4 hours
reset role;
set session_replication_role = replica;
update board_cards set started_at = now() - interval '5 hours', started_by = 'pat@test.ca' where id = :'cc';
update board_cards set started_at = now() - interval '2 hours' where id = :'ca';
update board_time_pauses set paused_at = now() - interval '90 minutes', resumed_at = now() - interval '80 minutes' where card_id = :'ca';
set session_replication_role = origin;
insert into board_time_pauses (card_id, paused_at, resumed_at, paused_by, resumed_by, runner_email)
values (:'cc', now() - interval '4 hours', now() - interval '3 hours', 'pat@test.ca', 'pat@test.ca', 'pat@test.ca');
set role authenticated;
select 'Old job hours', round(sum(hours), 1) from timer_time('pat@test.ca', (now() at time zone 'America/Halifax')::date - 1, (now() at time zone 'America/Halifax')::date) where card_title = 'Old job';
select set_config('request.jwt.claims','{"email":"lee@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform * from timer_time('pat@test.ca', current_date - 1, current_date);
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'Lee cannot see Pat''s time, as expected';
end $$;
select set_config('request.jwt.claims','{"email":"mia@test.ca","role":"authenticated"}',false) \g /dev/null
select 'manager sees Pat''s time', count(*) > 0 from timer_time('pat@test.ca', (now() at time zone 'America/Halifax')::date - 1, (now() at time zone 'America/Halifax')::date);

\echo == 4. Forgotten timers: the shift ended a minute ago
reset role;
insert into app_settings (key, value) values ('timesheet_rules', jsonb_build_object('lunch_check', false, 'idle_check', false,
  'shift_end', to_char((now() at time zone 'America/Halifax') - interval '1 minute', 'HH24:MI')))
on conflict (key) do update set value = excluded.value;
select 'tick', timer_watch_tick() ->> 'asked';
select 'questions', count(*), min(reason) from timer_checks where user_email = 'pat@test.ca';
select 'notification', count(*) from notifications where user_email = 'pat@test.ca' and kind = 'timer_check';
select id as qc from timer_checks where card_id = :'cc' \gset
select id as qa from timer_checks where card_id = :'ca' and item_id is null \gset
set role authenticated;
select set_config('request.jwt.claims','{"email":"pat@test.ca","role":"authenticated"}',false) \g /dev/null
select 'open questions for Pat', count(*) from my_timer_checks() where open;
select 'answer', answer_timer_check(:'qc', 'still_working') ->> 'answer';
reset role;
update timer_checks set answer_by = now() - interval '1 second' where id = :'qa';
select 'tick pauses A', timer_watch_tick() ->> 'paused';
select 'A paused from the shift end', p.auto_reason, p.paused_at = c.reason_at from board_time_pauses p join timer_checks c on c.id = p.check_id where c.id = :'qa';
select 'Pat told', count(*) from notifications where user_email = 'pat@test.ca' and kind = 'timer_auto_paused';
select 'no second question for the same shift end', count(*) from timer_checks where card_id = :'cc';

\echo == 5. Forgotten timers: no activity in the app
update app_settings set value = value || '{"shift_check": false, "idle_check": true, "idle_minutes": 15}' where key = 'timesheet_rules';
insert into user_activity (user_email, last_active_at) values ('pat@test.ca', now() - interval '1 hour')
on conflict (user_email) do update set last_active_at = excluded.last_active_at;
select 'tick idle', (timer_watch_tick() ->> 'asked')::int > 0;
select id as qi from timer_checks where card_id = :'cc' and reason = 'idle' \gset
set role authenticated;
select 'Pat stopped 30 minutes ago', answer_timer_check(:'qi', 'paused', now() - interval '30 minutes') ->> 'answer';
select 'pause from 30 minutes ago', round(extract(epoch from now() - paused_at) / 60) from board_time_pauses where card_id = :'cc' and resumed_at is null;

\echo == 6. Correcting paused time: the person, the manager, nobody else; a note is needed
select id as pz from board_time_pauses where check_id = :'qa' \gset
select id as pi from board_time_pauses where check_id = :'qi' \gset
do $$ begin
  perform correct_timer_pause((select id from board_time_pauses where auto_reason = 'shift_end' limit 1), now() - interval '10 minutes', null, '');
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'a note is needed, as expected';
end $$;
select correct_timer_pause(:'pz', null, null, 'I was still welding', true);
select 'pause removed', count(*) from board_time_pauses where id = :'pz';
select 'history', action, note from timer_pause_changes where pause_id = :'pz';
select add_timer_pause(:'cc', null, now() - interval '4 hours 50 minutes', now() - interval '4 hours 20 minutes', 'Lunch I forgot to pause') is not null as added;
do $$ begin
  perform add_timer_pause((select id from board_cards where title = 'Old job'), null, now() - interval '4 hours 30 minutes', now() - interval '4 hours 10 minutes', 'Overlaps');
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'overlapping pause refused, as expected';
end $$;
select set_config('request.jwt.claims','{"email":"lee@test.ca","role":"authenticated"}',false) \g /dev/null
select set_config('test.pi', :'pi', false) \g /dev/null
do $$ begin
  perform correct_timer_pause(current_setting('test.pi')::uuid, now() - interval '20 minutes', null, 'Not mine');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'Lee cannot correct Pat''s timers, as expected';
end $$;
select set_config('request.jwt.claims','{"email":"mia@test.ca","role":"authenticated"}',false) \g /dev/null
select correct_timer_pause(:'pi', now() - interval '20 minutes', null, 'Pat told me 20 minutes');
select 'manager sees the pauses', count(*) > 0 from timer_pauses('pat@test.ca', (now() at time zone 'America/Halifax')::date - 1, (now() at time zone 'America/Halifax')::date);

\echo == 7. Weekly plan
reset role;
select 'Pat told about the correction', count(*) from notifications where kind = 'timer_corrected' and user_email = 'pat@test.ca';
insert into board_card_assignees (card_id, user_email) values (:'ca', 'pat@test.ca'), (:'cb', 'pat@test.ca');
set role authenticated;
select set_config('request.jwt.claims','{"email":"pat@test.ca","role":"authenticated"}',false) \g /dev/null
select 'candidates', count(*) from plan_candidates();
select save_plan_item(jsonb_build_object('card_id', :'ca', 'day', (now() at time zone 'America/Halifax')::date, 'est_hours', 2)) as p1 \gset
select save_plan_item(jsonb_build_object('card_id', :'cb', 'week_start', (now() at time zone 'America/Halifax')::date, 'est_hours', 3)) as p2 \gset
select save_plan_item(jsonb_build_object('title', 'Clean the shop', 'day', (now() at time zone 'America/Halifax')::date, 'est_hours', 1)) as p3 \gset
do $$ begin
  perform save_plan_item(jsonb_build_object('card_id', (select id from board_cards where title = 'Weld frame'), 'day', (now() at time zone 'America/Halifax')::date));
  raise exception 'should have been refused';
exception when unique_violation then raise notice 'already planned for that day, as expected';
end $$;
select set_plan_item_done(:'p3', true);
select 'plan', jsonb_array_length(w -> 'items'), (select sum((d ->> 'planned')::numeric) from jsonb_array_elements(w -> 'days') d),
       (w -> 'items' -> 0 ->> 'actual') is not null
  from (select week_plan((now() at time zone 'America/Halifax')::date) as w) x;
select 'time on things not planned', jsonb_array_length(week_plan((now() at time zone 'America/Halifax')::date) -> 'other') > 0;
select 'carried', carry_week_plan((now() at time zone 'America/Halifax')::date);
select 'next week', count(*) from week_plan_items where user_email = 'pat@test.ca' and week_start = monday_of((now() at time zone 'America/Halifax')::date) + 7;
select 'carry twice adds nothing', carry_week_plan((now() at time zone 'America/Halifax')::date);
select set_config('request.jwt.claims','{"email":"mia@test.ca","role":"authenticated"}',false) \g /dev/null
select 'manager sees Pat''s plan', jsonb_array_length(week_plan((now() at time zone 'America/Halifax')::date, 'pat@test.ca') -> 'items');
select set_config('request.jwt.claims','{"email":"lee@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform week_plan(current_date, 'pat@test.ca');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'Lee cannot see Pat''s plan, as expected';
end $$;
select 'Lee reads no plan rows', count(*) from week_plan_items;

\echo == 8. Budgets and subscriptions
select set_config('request.jwt.claims','{"email":"boss@test.ca","role":"authenticated"}',false) \g /dev/null
select save_budget(extract(year from now())::int, 'payroll', 520000);
select save_budget(extract(year from now())::int, 'subscriptions', 3650);
select save_subscription(jsonb_build_object('name', 'Accounting software', 'amount', 365, 'currency', 'CAD', 'period', 'year', 'start_date', '2025-01-01')) is not null as sub;
select set_config('request.jwt.claims','{"email":"pat@test.ca","role":"authenticated"}',false) \g /dev/null
select 'Pat reads budgets', count(*) from budgets;
do $$ begin
  perform save_budget(2026, 'freight', 1);
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'Pat cannot set budgets, as expected';
end $$;
select set_config('request.jwt.claims','{"email":"fin@test.ca","role":"authenticated"}',false) \g /dev/null
select 'Fin reads budgets', count(*) from budgets;

\echo == 9. Report blocks follow permissions
select set_config('request.jwt.claims','{"email":"pat@test.ca","role":"authenticated"}',false) \g /dev/null
select 'Pat', b ->> 'key', coalesce(b ->> 'denied', 'shown') from jsonb_array_elements(
  run_report(array['work_done','time_spent','spending','payroll'], (now() at time zone 'America/Halifax')::date - 6, (now() at time zone 'America/Halifax')::date)) b;
select 'Pat time spent', (b -> 'summary' -> 0 ->> 'value')::numeric >= 4 from jsonb_array_elements(
  run_report(array['time_spent'], (now() at time zone 'America/Halifax')::date - 6, (now() at time zone 'America/Halifax')::date)) b;
select set_config('request.jwt.claims','{"email":"fin@test.ca","role":"authenticated"}',false) \g /dev/null
select 'Fin', b ->> 'key', coalesce(b ->> 'denied', 'shown') from jsonb_array_elements(
  run_report(array['payments_received','spending','payroll','profit_loss'], (now() at time zone 'America/Halifax')::date - 6, (now() at time zone 'America/Halifax')::date)) b;
select 'received in CAD', b -> 'summary' -> 0 ->> 'value' from jsonb_array_elements(
  run_report(array['payments_received'], (now() at time zone 'America/Halifax')::date - 6, (now() at time zone 'America/Halifax')::date)) b;
select 'expected', b -> 'summary' -> 1 ->> 'value' from jsonb_array_elements(
  run_report(array['payments_expected'], (now() at time zone 'America/Halifax')::date - 6, (now() at time zone 'America/Halifax')::date)) b;
select 'spent (incoming freight + subscription)', b -> 'summary' -> 0 ->> 'value' from jsonb_array_elements(
  run_report(array['spending'], (now() at time zone 'America/Halifax')::date - 6, (now() at time zone 'America/Halifax')::date)) b;
select report_text(b) from jsonb_array_elements(run_report(array['profit_loss'], (now() at time zone 'America/Halifax')::date - 6, (now() at time zone 'America/Halifax')::date)) b;
select set_config('request.jwt.claims','{"email":"lee@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform run_report(array['work_done'], current_date - 6, current_date);
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'Lee has no Custom Reports page, as expected';
end $$;
do $$ begin
  perform rpt_block('spending', current_date - 6, current_date);
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'the blocks cannot be called without their check, as expected';
end $$;

\echo == 10. Weekly summary
select set_config('request.jwt.claims','{"email":"pat@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform set_my_weekly_summary('{"money": true}');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'the money section needs finance, as expected';
end $$;
select set_my_weekly_summary(jsonb_build_object('enabled', true, 'blocks', jsonb_build_array('work_done', 'time_spent', 'plan_vs_actual', 'coming_up', 'team_time'),
  'weekday', extract(isodow from (now() at time zone 'America/Halifax'))::int,
  'send_time', to_char((now() at time zone 'America/Halifax') - interval '1 minute', 'HH24:MI')));
select 'blocks kept (team_time not allowed)', array_to_string(blocks, ',') from weekly_summary_settings;
select send_my_weekly_summary();
select 'sample', title like 'Weekly Summary%', body like '%TIME SPENT%', body like '%PLANNED AND ACTUAL HOURS%' from notifications where kind = 'weekly_summary';
select set_config('request.jwt.claims','{"email":"fin@test.ca","role":"authenticated"}',false) \g /dev/null
select set_my_weekly_summary(jsonb_build_object('enabled', true, 'money', true, 'blocks', '[]'::jsonb,
  'weekday', extract(isodow from (now() at time zone 'America/Halifax'))::int,
  'send_time', to_char((now() at time zone 'America/Halifax') - interval '1 minute', 'HH24:MI')));
reset role;
select set_config('request.jwt.claims', '', false) \g /dev/null
select 'tick sends', weekly_summary_tick();
select 'tick again sends nothing', weekly_summary_tick();
select 'Fin money', body like '%MONEY%' and body like '%PAYMENTS RECEIVED%' and body not like '%PAYROLL%' from notifications where kind = 'weekly_summary' and user_email = 'fin@test.ca';
select 'minute job', timekeeping_tick() ? 'timers';

\echo == 11. Report templates
set role authenticated;
select set_config('request.jwt.claims','{"email":"pat@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform save_report_template('{"name": "My week", "blocks": ["work_done"]}');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'saving templates needs reports.custom.save, as expected';
end $$;
reset role;
update user_permissions set perms = perms || '{"reports.custom.save":"edit"}' where user_email = 'pat@test.ca';
set role authenticated;
select save_report_template('{"name": "My week", "blocks": ["work_done", "time_spent", "nonsense"], "range_kind": "last_week"}') as tpl \gset
select 'template', name, array_to_string(blocks, ','), shared from report_templates where id = :'tpl';
do $$ begin
  perform save_report_template('{"name": "Shared", "blocks": ["work_done"], "shared": true}');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'sharing needs reports.custom.share, as expected';
end $$;
select set_config('request.jwt.claims','{"email":"fin@test.ca","role":"authenticated"}',false) \g /dev/null
select 'Fin sees Pat''s private template', count(*) from report_templates;
reset role;
\echo == done
