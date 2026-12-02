-- Test of migration 0063 (Ready to Crate, picks, crate plans, templates).
-- NEVER run this on the live database: it adds test people, orders, crates and
-- plans. For a scratch copy of the database with every migration applied.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('owner@test.ca','Owner Admin','admin'), ('cr@test.ca','Chris Crater','staff'),
  ('cr2@test.ca','Casey Crater','staff'), ('see@test.ca','Sid Seer','staff'), ('nob@test.ca','Nora Nobody','staff')
  on conflict do nothing;
insert into user_permissions (user_email, perms) values
  ('cr@test.ca','{"crating":"edit","crating.ready":"view","crating.pick":"edit","crating.plans":"edit","crating.templates":"edit"}'),
  ('cr2@test.ca','{"crating":"edit","crating.ready":"view","crating.pick":"edit","crating.plans":"view"}'),
  ('see@test.ca','{"crating":"view","crating.ready":"view","crating.plans":"view"}'),
  ('nob@test.ca','{"crating":"view"}')
  on conflict (user_email) do update set perms = excluded.perms;
-- Chris is in the department of the Crating stage, so he can open production boards.
insert into user_departments (user_email, department_id)
select 'cr@test.ca', department_id from production_stage_template where step = 'crating' and department_id is not null limit 1
on conflict do nothing;
set session_replication_role = origin;
set role authenticated;

\echo == Admin makes a crated order with two machines
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select (create_order(jsonb_build_object('new_customer', jsonb_build_object('name','Plan Farm','country','Canada'), 'stage','Confirmed', 'crating', true,
  'machines', jsonb_build_array(
     jsonb_build_object('machine_type_id', (select id from machine_types where not archived order by name limit 1), 'needs_crate', true),
     jsonb_build_object('machine_type_id', (select id from machine_types where not archived order by name limit 1), 'needs_crate', true))))) ->> 'id' as ord \gset
select id as m1 from order_machines where order_id = :'ord' order by serial_number limit 1 \gset
select id as m2 from order_machines where order_id = :'ord' order by serial_number offset 1 limit 1 \gset
select machine_type_id as mtype from order_machines where id = :'m1' \gset
select 'production card for m1', count(*) from board_cards where machine_id = :'m1' and card_kind = 'machine';

\echo == Nothing is ready yet (Confirmed, not built)
select set_config('request.jwt.claims','{"email":"cr@test.ca","role":"authenticated"}',false) \g /dev/null
select 'ready rows', count(*) from ready_to_crate() where order_id = :'ord';

\echo == Machine 1 is built: it shows as Not started
reset role;
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
update order_machines set ready = true where id = :'m1';
set role authenticated;
select 'm1', status, picked_name is null, card_id is not null from ready_to_crate() where machine_id = :'m1';

\echo == Nora (no Ready to Crate) is refused; Sid may see but not pick
select set_config('request.jwt.claims','{"email":"nob@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin perform ready_to_crate(); raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'list refused for Nora'; end $$;
select set_config('request.jwt.claims','{"email":"see@test.ca","role":"authenticated"}',false) \g /dev/null
select set_config('test.m1', :'m1', false) \g /dev/null
do $$ begin perform pick_crating_machine(current_setting('test.m1')::uuid, true); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'pick refused for Sid'; end $$;

\echo == Chris picks machine 1: linked to its production card, he is on the card
select set_config('request.jwt.claims','{"email":"cr@test.ca","role":"authenticated"}',false) \g /dev/null
select 'pick', r ->> 'picked', r ->> 'linked', (r ->> 'card_id') is not null from (select pick_crating_machine(:'m1', true) r) x;
select 'listed as', picked_name, status from ready_to_crate() where machine_id = :'m1';
reset role;
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select 'card assignee', a.user_email, a.auto from board_card_assignees a join board_cards c on c.id = a.card_id
 where c.machine_id = :'m1' and c.card_kind = 'machine' and a.user_email = 'cr@test.ca';
set role authenticated;

\echo == Casey cannot take it over (no crating.assign) nor release it
select set_config('request.jwt.claims','{"email":"cr2@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin perform pick_crating_machine(current_setting('test.m1')::uuid, true); raise exception 'should have failed';
  exception when object_not_in_prerequisite_state then raise notice 'take-over refused: %', sqlerrm; end $$;
do $$ begin perform pick_crating_machine(current_setting('test.m1')::uuid, false); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'release refused: %', sqlerrm; end $$;

\echo == The card enters the Crating stage: its crating tasks go to Chris
reset role;
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select s.id as crating_stage, c.id as card1 from board_cards c join board_stages s on s.board_id = c.board_id and s.step = 'crating'
 where c.machine_id = :'m1' and c.card_kind = 'machine' \gset
insert into board_checklists (card_id, title, stage_id) values (:'card1', 'Crating', :'crating_stage') returning id as cl \gset
insert into board_checklist_items (checklist_id, item_text) values (:'cl', 'Build the base'), (:'cl', 'Close the lid');
update board_cards set stage_id = :'crating_stage' where id = :'card1';
select 'crating tasks for chris', count(*) from board_checklist_items where checklist_id = :'cl' and assignee_email = 'cr@test.ca';
set role authenticated;

\echo == Chris makes a crate plan (cut list in cm): In progress
select set_config('request.jwt.claims','{"email":"cr@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin perform save_crate_plan('{"order_id":"00000000-0000-0000-0000-000000000000","machine_ids":[]}');
  raise exception 'should have failed'; exception when invalid_parameter_value then raise notice 'plan without order refused: %', sqlerrm; end $$;
select set_config('test.ord', :'ord', false) \g /dev/null
do $$ begin perform save_crate_plan(jsonb_build_object('order_id', current_setting('test.ord'), 'machine_ids', jsonb_build_array(current_setting('test.m1')),
  'cut_list', '[{"piece":"Side","length_cm":-4}]'::jsonb));
  raise exception 'should have failed'; exception when invalid_parameter_value then raise notice 'bad cut list refused: %', sqlerrm; end $$;
select save_crate_plan(jsonb_build_object('order_id', :'ord', 'machine_ids', jsonb_build_array(:'m1'), 'title', 'Main crate',
  'planned_sheets', 4, 'planned_hours', 3,
  'cut_list', '[{"piece":"Base","length_cm":243.84,"width_cm":121.92,"quantity":1,"sheet":1},{"piece":"Side","length_cm":200,"width_cm":120,"quantity":2,"sheet":2},{"piece":"","length_cm":null}]'::jsonb,
  'notes', 'Skids under the base')) as plan1 \gset
select 'plan', piece_count, piece_total, done from crate_plan_list where id = :'plan1';
select 'm1 status', status, plan_id = :'plan1' from ready_to_crate() where machine_id = :'m1';
select 'files on plan (chris, nora)', file_access('crate_plan', :'plan1');
select set_config('request.jwt.claims','{"email":"nob@test.ca","role":"authenticated"}',false) \g /dev/null
select 'files for nora', file_access('crate_plan', :'plan1');
select 'nora sees plans', count(*) from crate_plan_list;
select set_config('request.jwt.claims','{"email":"see@test.ca","role":"authenticated"}',false) \g /dev/null
select 'sid sees plan, files level', count(*), file_access('crate_plan', :'plan1') from crate_plan_list where id = :'plan1';
do $$ begin perform archive_crate_plan((select id from crate_plans limit 1)); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'Sid cannot change plans'; end $$;

\echo == The crate is saved: the plan links to it, planned vs. actual, Done
select set_config('request.jwt.claims','{"email":"cr@test.ca","role":"authenticated"}',false) \g /dev/null
select save_crate(jsonb_build_object('order_id', :'ord', 'machine_ids', jsonb_build_array(:'m1'),
  'length_cm', 250, 'width_cm', 130, 'height_cm', 150, 'weight_kg', 600, 'plywood_sheets', 5, 'build_hours', 2.5, 'crated_by', 'Chris')) as crate1 \gset
select 'compare', crate_id = :'crate1', done, planned_sheets, actual_sheets, sheets_difference, planned_hours, actual_hours, hours_difference
  from crate_plan_list where id = :'plan1';
select 'm1 status', status from ready_to_crate() where machine_id = :'m1';

\echo == Save as template, then the next plan for this type starts from it
select save_crate_plan_template(jsonb_build_object('from_plan_id', :'plan1', 'name', 'Standard crate')) as tpl \gset
select 'template', name, jsonb_array_length(cut_list), planned_sheets from crate_plan_templates where id = :'tpl';
select 'files on template', file_access('crate_plan_template', :'tpl');
select 'starts', string_agg(kind || ':' || label, ' | ' order by created_at desc) from crate_plan_starts(:'mtype');
reset role;
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
update order_machines set ready = true where id = :'m2';
set role authenticated;
select save_crate_plan(jsonb_build_object('order_id', :'ord', 'machine_ids', jsonb_build_array(:'m2'), 'start_from', jsonb_build_object('template_id', :'tpl'))) as plan2 \gset
select 'plan 2 copied', planned_sheets, piece_count, template_id = :'tpl', source_plan_id = :'plan1' from crate_plan_list where id = :'plan2';
select save_crate_plan(jsonb_build_object('order_id', :'ord', 'machine_ids', jsonb_build_array(:'m2'), 'start_from', jsonb_build_object('plan_id', :'plan1'))) as plan3 \gset
select 'plan 3 from last plan', planned_hours, piece_count, source_plan_id = :'plan1' from crate_plan_list where id = :'plan3';
\echo == Casey (no template edit) cannot make templates
select set_config('request.jwt.claims','{"email":"cr2@test.ca","role":"authenticated"}',false) \g /dev/null
select set_config('test.plan1', :'plan1', false) \g /dev/null
do $$ begin perform save_crate_plan_template(jsonb_build_object('from_plan_id', current_setting('test.plan1')));
  raise exception 'should have failed'; exception when insufficient_privilege then raise notice 'template refused for Casey'; end $$;

\echo == Releasing: Chris releases; archiving the crate frees the plan again
select set_config('request.jwt.claims','{"email":"cr@test.ca","role":"authenticated"}',false) \g /dev/null
select 'release', pick_crating_machine(:'m1', false) ->> 'picked';
select 'm1 picked by', coalesce(picked_name, '(nobody)') from ready_to_crate() where machine_id = :'m1';
reset role;
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
update crates set archived = true where id = :'crate1';
select 'plan after crate archived', crate_id is null from crate_plans where id = :'plan1';
\echo == Done
