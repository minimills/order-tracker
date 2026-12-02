-- Test of migration 0065 (Prototyping: R&D projects, hours, costs, progress log,
-- board, calendar, files, report). NEVER run this on the live database: it adds
-- test people, a project, hours and costs. For a scratch copy of the database
-- with every migration applied.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('owner@test.ca','Owner Admin','admin'), ('lead@test.ca','Lee Lead','staff'), ('mem@test.ca','Mia Member','staff'),
  ('see@test.ca','Sam Seer','staff'), ('pay@test.ca','Pat Payroll','staff'), ('nob@test.ca','Nora Nobody','staff')
  on conflict do nothing;
insert into user_permissions (user_email, perms) values
  ('lead@test.ca','{"prototyping":"edit","prototyping.create":"edit","prototyping.board":"edit","prototyping.report":"view","prototyping.materials":"edit","prototyping.log":"edit","prototyping.files":"edit","boards":"edit","boards.create":"edit","service.calendar":"view"}'),
  ('mem@test.ca','{"prototyping":"edit","prototyping.materials":"edit","prototyping.log":"edit","prototyping.report":"view","boards":"edit","service.calendar":"view"}'),
  ('see@test.ca','{"prototyping":"view","prototyping.all":"view","prototyping.log":"view"}'),
  ('pay@test.ca','{"prototyping":"view","prototyping.all":"view","prototyping.team_hours":"view","prototyping.report":"view","prototyping.labour_cost":"view","payroll.pay":"view","prototyping.materials":"view","prototyping.log":"view"}'),
  ('nob@test.ca','{"service.calendar":"view"}')
  on conflict (user_email) do update set perms = excluded.perms;
-- Mia is an hourly employee at $30 / hour.
insert into employees (name, user_email, pay_type, start_date) values ('Mia Member', 'mem@test.ca', 'hourly', '2020-01-01');
insert into employee_pay_rates (employee_id, effective_from, pay_type, hourly_rate)
select id, '2020-01-01', 'hourly', 30 from employees where user_email = 'mem@test.ca';
set session_replication_role = origin;
set role authenticated;

\echo == Lee creates a project (he leads it)
select set_config('request.jwt.claims','{"email":"lead@test.ca","role":"authenticated"}',false) \g /dev/null
select save_proto_project(jsonb_build_object('name','Faster carder drum','goal','<p>Card alpaca twice as fast.</p>',
  'uncertainty','<p>Will a <strong>split drum</strong> stay balanced at 600 rpm?</p>','programs', jsonb_build_array('SR&ED'),
  'start_date', (current_date - 30)::text, 'budget_cad', 20000)) as pid \gset
select 'project', code, status, lead_email, programs from proto_projects where id = :'pid';
select 'level lee', proto_project_level(:'pid');
select 'history', kind, text from proto_events where project_id = :'pid';
do $$ begin perform save_proto_project('{"name":"Bad","programs":["Not a program"]}'); raise exception 'should have failed';
  exception when sqlstate '22023' then raise notice 'unknown program refused'; end $$;

\echo == Who sees it: Nora none, Sam (all projects) can look, Mia not yet
select set_config('request.jwt.claims','{"email":"nob@test.ca","role":"authenticated"}',false) \g /dev/null
select 'nora sees', count(*) from proto_projects;
select set_config('request.jwt.claims','{"email":"see@test.ca","role":"authenticated"}',false) \g /dev/null
select 'sam sees', count(*), max(proto_project_level(id)) from proto_projects;
select set_config('request.jwt.claims','{"email":"mem@test.ca","role":"authenticated"}',false) \g /dev/null
select 'mia sees', count(*) from proto_projects;
select set_config('test.pid', :'pid', false) \g /dev/null
do $$ begin perform save_proto_time(jsonb_build_object('project_id', current_setting('test.pid'), 'work_date', current_date - 1, 'hours', 2, 'task_text','Drawings'));
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'Mia not on the team: hours refused'; end $$;

\echo == Lee adds Mia to the team; she is told
select set_config('request.jwt.claims','{"email":"lead@test.ca","role":"authenticated"}',false) \g /dev/null
select set_proto_members(:'pid', '[{"email":"mem@test.ca","role":"member"}]', null);
select 'team', string_agg(user_email || ':' || role, ', ' order by user_email) from proto_members where project_id = :'pid';
reset role;
select 'mia told', count(*) from notifications where user_email = 'mem@test.ca' and kind = 'proto_added';
set role authenticated;

\echo == Mia logs her own hours; the rules
select set_config('request.jwt.claims','{"email":"mem@test.ca","role":"authenticated"}',false) \g /dev/null
select 'level mia', proto_project_level(:'pid');
select save_proto_time(jsonb_build_object('project_id', :'pid', 'work_date', current_date - 1, 'hours', 3, 'task_text', 'Balance test rig', 'description', 'Built the rig')) as t1 \gset
select 'same client id saves once', save_proto_time(jsonb_build_object('client_id', '11111111-1111-1111-1111-111111111111', 'project_id', :'pid', 'work_date', current_date - 2, 'hours', 1.5, 'task_text', 'Reading'))
     = save_proto_time(jsonb_build_object('client_id', '11111111-1111-1111-1111-111111111111', 'project_id', :'pid', 'work_date', current_date - 2, 'hours', 2, 'task_text', 'Reading'));
select 'mia entries', count(*), sum(hours) from proto_time_entries where project_id = :'pid';
do $$ begin perform save_proto_time(jsonb_build_object('project_id', current_setting('test.pid'), 'work_date', current_date + 1, 'hours', 1, 'task_text','x'));
  raise exception 'should have failed'; exception when sqlstate '22023' then raise notice 'future day refused: %', sqlerrm; end $$;
do $$ begin perform save_proto_time(jsonb_build_object('project_id', current_setting('test.pid'), 'work_date', current_date - 1, 'hours', 22, 'task_text','x'));
  raise exception 'should have failed'; exception when sqlstate '22023' then raise notice 'over 24 hours refused: %', sqlerrm; end $$;
do $$ begin perform save_proto_time(jsonb_build_object('project_id', current_setting('test.pid'), 'work_date', current_date - 1, 'hours', 1));
  raise exception 'should have failed'; exception when sqlstate '22023' then raise notice 'no task refused'; end $$;
do $$ begin perform save_proto_time(jsonb_build_object('project_id', current_setting('test.pid'), 'user_email', 'lead@test.ca', 'work_date', current_date - 1, 'hours', 1, 'task_text','x'));
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'Mia cannot log Lee''s hours'; end $$;

\echo == Lee (lead) logs his own and corrects the hours of Mia
select set_config('request.jwt.claims','{"email":"lead@test.ca","role":"authenticated"}',false) \g /dev/null
select save_proto_time(jsonb_build_object('project_id', :'pid', 'work_date', current_date - 1, 'hours', 4, 'task_text', 'Design review')) is not null as lee_logged;
select save_proto_time(jsonb_build_object('id', :'t1', 'hours', 3.5)) = :'t1' as lee_corrected_mia;
select 'mia entry now', hours, created_by_name, updated_by_name from proto_time_entries where id = :'t1';

\echo == The project board; a task timer counts by itself
select create_proto_board(:'pid') as bid \gset
select 'board', purpose, name from boards where id = :'bid';
select 'shares', string_agg(target || ':' || level, ', ' order by target) from board_shares where board_id = :'bid';
select 'stages', string_agg(name, ' > ' order by sort_order) from board_stages where board_id = :'bid';
do $$ begin perform create_proto_board(current_setting('test.pid')::uuid); raise exception 'should have failed';
  exception when sqlstate '22023' then raise notice 'second board refused'; end $$;
reset role;
set session_replication_role = replica;
insert into board_cards (board_id, stage_id, title, card_kind, started_at, started_by, finished_at, finished_by, finished_by_name, sort_order)
select :'bid', (select id from board_stages where board_id = :'bid' order by sort_order limit 1), 'Spin test at 600 rpm', 'task',
       now() - interval '2 hours', 'mem@test.ca', now() - interval '30 minutes', 'mem@test.ca', 'Mia Member', 1
returning id as card \gset
set session_replication_role = origin;
set role authenticated;
select set_config('request.jwt.claims','{"email":"mem@test.ca","role":"authenticated"}',false) \g /dev/null
select 'mia hours by source', source, round(sum(hours), 1) from proto_hours(:'pid', current_date - 30, current_date) group by source order by source;
select 'mia sees lee', count(*) from proto_hours(:'pid', current_date - 30, current_date) where user_email = 'lead@test.ca';
select save_proto_time(jsonb_build_object('project_id', :'pid', 'work_date', current_date - 1, 'hours', 1, 'card_id', :'card')) is not null as logged_on_task;
select 'task choices', jsonb_array_length(proto_task_choices(:'pid'));
select 'my projects', (proto_my_projects() -> 0 ->> 'code') like 'RD-%';
select set_config('request.jwt.claims','{"email":"pay@test.ca","role":"authenticated"}',false) \g /dev/null
select 'pat sees everyone', count(distinct user_email) from proto_hours(:'pid', current_date - 30, current_date);

\echo == Materials and costs
select set_config('request.jwt.claims','{"email":"mem@test.ca","role":"authenticated"}',false) \g /dev/null
select save_proto_material(jsonb_build_object('project_id', :'pid', 'purchased_on', current_date - 3, 'item', 'Bearings 6204',
  'supplier', 'Acme Bearings', 'quantity', 4, 'unit_cost', 12.5, 'currency', 'USD', 'exchange_rate', 1.35, 'category', 'Materials consumed')) as mat \gset
select 'material', cost, currency, cost_cad, created_by_name from proto_materials where id = :'mat';
do $$ begin perform save_proto_material(jsonb_build_object('project_id', current_setting('test.pid'), 'purchased_on', current_date, 'item', 'x', 'cost', 1, 'category', 'Snacks'));
  raise exception 'should have failed'; exception when sqlstate '22023' then raise notice 'unknown category refused'; end $$;
select 'mia receipt access', file_access('proto_material', :'mat');
select set_config('request.jwt.claims','{"email":"see@test.ca","role":"authenticated"}',false) \g /dev/null
select 'sam sees costs', count(*) from proto_materials;
select 'sam receipt access', file_access('proto_material', :'mat');
select set_config('test.mat', :'mat', false) \g /dev/null
do $$ begin perform archive_proto_material(current_setting('test.mat')::uuid, true); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'Sam cannot archive costs'; end $$;

\echo == Progress log: every earlier wording is kept
select set_config('request.jwt.claims','{"email":"mem@test.ca","role":"authenticated"}',false) \g /dev/null
select save_proto_log_entry(jsonb_build_object('project_id', :'pid', 'entry_date', current_date - 1, 'kind', 'Experiment', 'title', 'Spin test',
  'hypothesis', '<p>The split drum stays within 0.5 mm.</p>', 'results', '<p>1.2 mm at 600 rpm.</p>', 'not_worked', '<p>Bolted joint flexes.</p>',
  'next_steps', '<ul><li>Try a pinned joint</li></ul>', 'card_id', :'card')) as log1 \gset
select save_proto_log_entry(jsonb_build_object('id', :'log1', 'results', '<p>1.2 mm at 600 rpm, 0.4 mm at 400 rpm.</p>')) = :'log1' as changed;
select 'log entry', edit_count, edited_by_name is not null from proto_log_entries where id = :'log1';
select 'versions', count(*), max(old ->> 'results') from proto_log_versions where entry_id = :'log1';
do $$ begin perform save_proto_log_entry(jsonb_build_object('project_id', current_setting('test.pid'), 'entry_date', current_date + 3, 'title', 'Later', 'work', 'x'));
  raise exception 'should have failed'; exception when sqlstate '22023' then raise notice 'future log entry refused'; end $$;
do $$ begin perform save_proto_log_entry(jsonb_build_object('project_id', current_setting('test.pid'), 'title', 'Bad', 'work', '<p><a href="javascript:alert(1)">x</a></p>'));
  raise exception 'should have failed'; exception when sqlstate '22023' then raise notice 'unsafe text refused'; end $$;
select set_config('request.jwt.claims','{"email":"see@test.ca","role":"authenticated"}',false) \g /dev/null
select 'sam reads log and history', (select count(*) from proto_log_entries), (select count(*) from proto_log_versions);
select set_config('test.log1', :'log1', false) \g /dev/null
do $$ begin perform save_proto_log_entry(jsonb_build_object('id', current_setting('test.log1'), 'title', 'Sam was here'));
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'Sam cannot change log entries'; end $$;

\echo == Calendar entry for the project
select set_config('request.jwt.claims','{"email":"mem@test.ca","role":"authenticated"}',false) \g /dev/null
select save_calendar_entry(jsonb_build_object('title', 'Spin test with the supplier', 'start_date', current_date + 2, 'end_date', current_date + 2,
  'project_id', :'pid')) as cal \gset
select 'schedule', jsonb_array_length(s -> 'calendar'), jsonb_array_length(s -> 'tasks'), s -> 'board' ->> 'can_open'
  from (select proto_schedule(:'pid') s) x;
select 'entry project', calendar_entry_details(:'cal') ->> 'project_name' like 'RD-%';
select set_config('request.jwt.claims','{"email":"nob@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin perform save_calendar_entry(jsonb_build_object('title', 'x', 'start_date', current_date, 'end_date', current_date, 'project_id', current_setting('test.pid')));
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'Nora cannot link the project'; end $$;

\echo == The report: Pat gets labour cost, Mia only her own hours
select set_config('request.jwt.claims','{"email":"pay@test.ca","role":"authenticated"}',false) \g /dev/null
select 'pat blocks', string_agg(b ->> 'key', ',') from jsonb_array_elements(proto_report(:'pid')) b;
select 'pat project summary', s ->> 'label', s ->> 'value' from jsonb_array_elements(proto_report(:'pid')) b, jsonb_array_elements(b -> 'summary') s
 where b ->> 'key' = 'project' and s ->> 'label' in ('Labour cost', 'Materials and costs', 'Total cost', 'Budget') order by 2;
select 'pat by person', t -> 'rows' from jsonb_array_elements(proto_report(:'pid')) b, jsonb_array_elements(b -> 'tables') t
 where b ->> 'key' = 'hours' and t ->> 'title' = 'Hours by person';
select 'pat missing rate note', n from jsonb_array_elements(proto_report(:'pid')) b, jsonb_array_elements_text(b -> 'notes') n
 where b ->> 'key' = 'hours' and n like 'No pay rate%';
select 'log texts', jsonb_array_length(b -> 'texts'), b -> 'texts' -> 0 -> 'items' -> 0 ->> 'label'
  from jsonb_array_elements(proto_report(:'pid')) b where b ->> 'key' = 'log';
select 'description texts', i ->> 'label', i ->> 'text' from jsonb_array_elements(proto_report(:'pid')) b, jsonb_array_elements(b -> 'texts' -> 0 -> 'items') i
 where b ->> 'key' = 'project';
select 'timeline rows', jsonb_array_length(b -> 'tables' -> 0 -> 'rows') > 3 from jsonb_array_elements(proto_report(:'pid')) b where b ->> 'key' = 'timeline';
select set_config('request.jwt.claims','{"email":"mem@test.ca","role":"authenticated"}',false) \g /dev/null
select 'mia blocks', string_agg(b ->> 'key', ',') from jsonb_array_elements(proto_report(:'pid')) b;
select 'mia labour cost shown', count(*) from jsonb_array_elements(proto_report(:'pid')) b, jsonb_array_elements(b -> 'summary') s where s ->> 'label' = 'Labour cost';
select 'mia note', n from jsonb_array_elements(proto_report(:'pid')) b, jsonb_array_elements_text(b -> 'notes') n where n like 'Only your own%';
select set_config('request.jwt.claims','{"email":"see@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin perform proto_report(current_setting('test.pid')::uuid); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'Sam has no report permission'; end $$;

\echo == Locking records for a claim
select set_config('request.jwt.claims','{"email":"lead@test.ca","role":"authenticated"}',false) \g /dev/null
select save_proto_project(jsonb_build_object('id', :'pid', 'locked_through', current_date - 1)) = :'pid' as locked;
select set_config('request.jwt.claims','{"email":"mem@test.ca","role":"authenticated"}',false) \g /dev/null
select set_config('test.t1', :'t1', false) \g /dev/null
do $$ begin perform archive_proto_time(current_setting('test.t1')::uuid); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'locked hours: %', sqlerrm; end $$;
select save_proto_time(jsonb_build_object('project_id', :'pid', 'work_date', current_date, 'hours', 1, 'task_text', 'Today is open')) is not null as today_open;
select set_config('request.jwt.claims','{"email":"lead@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin perform save_proto_project(jsonb_build_object('id', current_setting('test.pid'), 'locked_through', null)); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'Lee cannot unlock'; end $$;
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select save_proto_project(jsonb_build_object('id', :'pid', 'locked_through', null)) = :'pid' as admin_unlocked;
select 'lock history', count(*) from proto_events where project_id = :'pid' and kind = 'lock';

\echo == Archiving needs prototyping.archive
select set_config('request.jwt.claims','{"email":"lead@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin perform archive_proto_project(current_setting('test.pid')::uuid, true); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'Lee cannot archive without the permission'; end $$;

\echo == Access of Mia is removed: her hours stay with her name
reset role;
delete from allowed_users where email = 'mem@test.ca';
select 'kept', count(*), max(user_name), bool_and(user_email is null), bool_and(employee_id is not null) from proto_time_entries where user_name = 'Mia Member';
set role authenticated;
select set_config('request.jwt.claims','{"email":"pay@test.ca","role":"authenticated"}',false) \g /dev/null
select 'pat still sees her hours', round(sum(hours), 1) from proto_hours(:'pid', current_date - 30, current_date) where user_name = 'Mia Member' and source = 'manual';
select 'her timer hours keep her name', count(*) from proto_hours(:'pid', current_date - 30, current_date) where user_name = 'Mia Member' and source = 'timer';
select 'report still one row for her, with cost', t -> 'rows' from jsonb_array_elements(proto_report(:'pid')) b, jsonb_array_elements(b -> 'tables') t
 where b ->> 'key' = 'hours' and t ->> 'title' = 'Hours by person';
reset role;
\echo == Done
