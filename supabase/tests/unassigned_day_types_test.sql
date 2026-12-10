-- Test of migration 0074 (unassigned service work, timesheet day types, stat
-- holidays in the weekday fill, totals for any dates).
--
-- NEVER run this on the live database: it adds test people, a holiday,
-- employees, hours, an order and a service call. It is for a scratch copy of
-- the database (a local Postgres with every migration applied, or a separate
-- Supabase test project).
--
-- What it checks:
--   * a week with a stat holiday (Christmas, Fri Dec 25 2026): Fill Weekday
--     Hours for Everyone marks it Stat holiday for an eligible employee and
--     skips it for one employed fewer than 30 days; worked hours can still be
--     added on the holiday by hand; the weekly totals.
--   * day types: vacation (hours, off the balance), unpaid time off (no hours,
--     one unpaid day, nothing else that day), banked hours used (refused above
--     the balance with the hours available).
--   * totals for any dates = the weekly totals for whole weeks.
--   * unassigned service work: list, who sees it, the alert, Assign (order
--     technician, travel entries on the calendar, notification), service call.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('owner@test.ca','Owner Admin','admin'), ('office@test.ca','Olive Office','staff'),
  ('tech@test.ca','Terry Tech','staff'), ('nob@test.ca','Nora Nobody','staff') on conflict do nothing;
insert into auth.users (email) values ('office@test.ca'), ('nob@test.ca');
insert into user_permissions (user_email, perms) values
  ('office@test.ca','{"timesheets":"view","timesheets.enter":"edit","timesheets.fill_all":"edit","timesheets.reports":"view","timesheets.reports.range":"view","service":"view","service.calls":"view","service.unassigned":"view","service.unassigned.assign":"edit","alerts.bell":"view"}'),
  ('tech@test.ca','{"service":"view","service.calendar":"view"}'),
  ('nob@test.ca','{"service":"view","alerts.bell":"view","timesheets":"view"}')
  on conflict (user_email) do update set perms = excluded.perms;
insert into company_holidays (name, start_date, end_date, kind, day_off) values ('Christmas Day','2026-12-25','2026-12-25','statutory',true);
set session_replication_role = origin;
set role authenticated;

\echo == Owner sets up Hank (since 2024) and Nina (started Dec 1, 2026)
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select save_employee(jsonb_build_object('name','Hank Hourly','pay_type','hourly','start_date','2024-01-08')) as hank \gset
select save_employee(jsonb_build_object('name','Nina New','pay_type','hourly','start_date','2026-12-01')) as nina \gset

\echo == The stat days of the Christmas week: Hank is eligible, Nina is not yet
select 'stat days', e.name, s.day, s.hours, s.source, s.holiday
  from timesheet_stat_days('2026-12-21','2026-12-27') s join employees e on e.id = s.employee_id order by e.name;

\echo == Fill Weekday Hours for Everyone: preview, then apply
select set_config('request.jwt.claims','{"email":"office@test.ca","role":"authenticated"}',false) \g /dev/null
select 'preview stat', x ->> 'employee', x ->> 'date', x ->> 'holiday' from jsonb_array_elements(fill_week_for_everyone('2026-12-21', false) -> 'stat') x;
select 'preview skipped', x ->> 'employee', x ->> 'date', x ->> 'reason' from jsonb_array_elements(fill_week_for_everyone('2026-12-21', false) -> 'skipped') x;
select 'nothing saved by preview', count(*) from time_entries;
select 'applied', jsonb_array_length(fill_week_for_everyone('2026-12-21', true) -> 'filled');
select 'entries', e.name, t.work_date, t.kind, t.hours from time_entries t join employees e on e.id = t.employee_id
 where t.work_date = '2026-12-25' or (t.work_date = '2026-12-24') order by e.name, t.work_date;
select 'week Hank', worked, stat, stat_days, regular, paid_regular, overtime from timesheet_week_rows('2026-12-21','2026-12-21', :'hank');
select 'week Nina', worked, stat, stat_days from timesheet_week_rows('2026-12-21','2026-12-21', :'nina');

\echo == Hank worked 4 hours on Christmas: added by hand, the stat holiday stays
select save_timesheet_week(:'hank', '2026-12-21',
  (select jsonb_agg(jsonb_build_object('id', t.id, 'work_date', t.work_date, 'kind', t.kind, 'start_time', t.start_time, 'end_time', t.end_time,
                                       'break_minutes', t.break_minutes, 'hours', t.hours))
     from time_entries t where t.employee_id = :'hank' and t.work_date between '2026-12-21' and '2026-12-27')
  || '[{"work_date":"2026-12-25","kind":"work","start_time":"09:00","end_time":"13:00"}]') ->> 'worked' as worked_with_holiday;
select 'week Hank again', worked, stat, stat_days, paid_regular from timesheet_week_rows('2026-12-21','2026-12-21', :'hank');

\echo == Day types in the week of Dec 14: vacation, unpaid time off, banked hours used
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select adjust_banked_hours(:'hank', 6, 'Opening balance for the test');
select set_config('request.jwt.claims','{"email":"office@test.ca","role":"authenticated"}',false) \g /dev/null
select 'bank balance', ts_bank_balance(:'hank');
select save_timesheet_week(:'hank', '2026-12-14', '[
  {"work_date":"2026-12-14","kind":"vacation","hours":8},
  {"work_date":"2026-12-15","kind":"unpaid","hours":8,"start_time":"08:00","end_time":"16:30"},
  {"work_date":"2026-12-16","kind":"banked","hours":6},
  {"work_date":"2026-12-17","kind":"work","start_time":"08:00","end_time":"16:30","break_minutes":30},
  {"work_date":"2026-12-18","kind":"work","start_time":"08:00","end_time":"16:30","break_minutes":30}]') is not null as saved;
select 'unpaid entry', kind, hours, start_time is null from time_entries where employee_id = :'hank' and work_date = '2026-12-15';
select 'week Dec 14', worked, vacation, banked_used, unpaid, unpaid_days, stat from timesheet_week_rows('2026-12-14','2026-12-14', :'hank');
select 'balances', b -> 'vacation' ->> 'used_hours', b ->> 'unpaid_days', b -> 'banked' ->> 'balance' from (select employee_balances(:'hank', 2026) b) x;
select set_config('test.hank', :'hank', false) \g /dev/null
do $$ begin
  perform save_timesheet_week(current_setting('test.hank')::uuid, '2026-12-14', '[
    {"work_date":"2026-12-15","kind":"unpaid"},
    {"work_date":"2026-12-15","kind":"work","hours":3}]');
  raise exception 'should have failed';
exception when invalid_parameter_value then raise notice 'unpaid day with hours refused: %', sqlerrm; end $$;
do $$ begin
  perform save_timesheet_week(current_setting('test.hank')::uuid, '2026-12-14', '[
    {"work_date":"2026-12-16","kind":"banked","hours":9}]');
  raise exception 'should have failed';
exception when invalid_parameter_value then raise notice 'banked above the balance refused: %', sqlerrm; end $$;

\echo == Totals for any dates: two whole weeks = the two weekly rows
select 'weeks summed', sum(worked), sum(stat), sum(vacation), sum(banked_used), sum(unpaid_days),
       sum(paid_regular + paid_overtime + stat + vacation + sick)
  from timesheet_week_rows('2026-12-14','2026-12-21', :'hank');
select 'range', worked, stat, vacation, banked_used, unpaid_days, total_paid, weeks
  from timesheet_range_totals('2026-12-14','2026-12-27', :'hank');
select 'range Christmas only', worked, stat, stat_days, total_paid from timesheet_range_totals('2026-12-25','2026-12-25', :'hank');
select 'range everyone', employee_name, total_paid from timesheet_range_totals('2026-12-14','2026-12-27') order by 2;

\echo == Unassigned service work: a training order with travel days, a service call
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select (create_order(jsonb_build_object('new_customer', jsonb_build_object('name','Ohio Farm','company','Ohio Fibre Co','country','United States'), 'stage','Confirmed', 'crating', false,
  'machines', jsonb_build_array(jsonb_build_object('machine_type_id', (select id from machine_types where not archived limit 1)))))) ->> 'id' as ord \gset
update orders set training_needed = true, training_days = 3, travel_days = 2,
       service_start = current_date + 6, service_end = current_date + 8 where id = :'ord';
select create_service_call('Carder makes a noise', (select customer_id from orders where id = :'ord')) as call \gset
reset role;
update service_calls set planned_start = current_date + 20 where card_id = :'call';
set role authenticated;
select set_config('request.jwt.claims','{"email":"office@test.ca","role":"authenticated"}',false) \g /dev/null
select 'unassigned', kind, title, start_date - current_date, days from service_unassigned_list();
select 'office alerts', kind, severity, payment_type, days, title, link from my_alerts where kind = 'service_unassigned';
select set_config('request.jwt.claims','{"email":"nob@test.ca","role":"authenticated"}',false) \g /dev/null
select 'nobody sees', count(*) from service_unassigned_list();
select 'nobody alerts', count(*) from my_alerts where kind = 'service_unassigned';
select set_config('test.ord', :'ord', false) \g /dev/null
do $$ begin perform assign_service_work(jsonb_build_object('kind','training','id',current_setting('test.ord'),'technician_email','tech@test.ca','start_date',current_date + 6));
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'assign without permission refused'; end $$;

\echo == Office assigns Terry: training dates and the two travel days
select set_config('request.jwt.claims','{"email":"office@test.ca","role":"authenticated"}',false) \g /dev/null
select 'assigned', r ->> 'travel_entries' from (select assign_service_work(jsonb_build_object('kind','travel','id',:'ord','technician_email','tech@test.ca',
  'start_date', current_date + 6, 'end_date', current_date + 8,
  'travel', jsonb_build_array(jsonb_build_object('start_date', current_date + 5), jsonb_build_object('start_date', current_date + 9)))) r) x;
reset role;
select 'order', technician_email, service_start - current_date, service_end - current_date from orders where id = :'ord';
select 'calendar', source, kind, start_date - current_date, title from calendar_rows('tech@test.ca', current_date, current_date + 30, false) order by start_date, source;
select 'shared with team', count(*) from calendar_entry_shares s join tech_calendar_entries t on t.id = s.entry_id where t.order_id = :'ord';
select 'terry told', kind, title from notifications where user_email = 'tech@test.ca' and kind = 'service_assigned';
set role authenticated;
select set_config('request.jwt.claims','{"email":"office@test.ca","role":"authenticated"}',false) \g /dev/null
select 'still unassigned', kind, title from service_unassigned_list();
select 'assigned call', r ->> 'technician_email' from (select assign_service_work(jsonb_build_object('kind','call','id',:'call','technician_email','tech@test.ca',
  'start_date', current_date + 20, 'end_date', current_date + 21)) r) x;
select 'left', count(*) from service_unassigned_list();
reset role;
select 'call', technician_email, planned_end - planned_start, (select due_date - current_date from board_cards where id = :'call') from service_calls where card_id = :'call';
\echo == done
