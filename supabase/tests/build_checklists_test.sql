-- Test of migration 0073 (build checklists upgrade) with ONE machine.
-- NEVER run this on the live database: it adds test people, a machine type
-- list, an order and files. For a scratch copy with every migration applied.
\set ON_ERROR_STOP 0
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('owner@test.ca','Owner Admin','admin'), ('bw@test.ca','Bea Welder','staff'), ('bv@test.ca','Val Viewer','staff')
  on conflict do nothing;
insert into user_permissions (user_email, perms) values
  ('bw@test.ca','{"boards":"edit","boards.card.open":"view","boards.card.checklists":"edit","boards.card.timing":"edit","boards.task.details":"view","boards.task.files":"edit","boards.task.signoff":"edit","boards.task.due":"view","timers":"edit"}'),
  ('bv@test.ca','{"boards":"view","boards.card.open":"view","boards.card.checklists":"edit","boards.task.details":"view"}')
  on conflict (user_email) do update set perms = excluded.perms;
-- Both are in the department of the Fabrication stage, so they can open the production board.
insert into user_departments (user_email, department_id)
select e, department_id from production_stage_template, unnest(array['bw@test.ca','bv@test.ca']) e
 where step = 'fabrication' and department_id is not null
on conflict do nothing;
set session_replication_role = origin;
set role authenticated;

\echo == Admin writes the Fabrication list of one machine type
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select id as mtype from machine_types where not archived order by name limit 1 \gset
insert into build_checklist_items (machine_type_id, step, section, item_text, kind, quantity, unit, part_number, material_notes, due_days, sort_order)
values (:'mtype', 'fabrication', 'Frame', 'Side plates', 'part', 4, 'pcs', 'BMM-101', '3/16 in mild steel, powder coat RAL 5010', 2, 10)
returning id as item_a \gset
insert into build_checklist_items (machine_type_id, step, section, item_text, parent_id, sort_order)
values (:'mtype', 'fabrication', 'ignored', 'Cut plates', :'item_a', 1) returning id as sub1 \gset
insert into build_checklist_items (machine_type_id, step, section, item_text, parent_id, sort_order)
values (:'mtype', 'fabrication', 'Frame', 'Drill holes', :'item_a', 2) returning id as sub2 \gset
insert into build_checklist_items (machine_type_id, step, section, item_text, needs_signoff, sort_order)
values (:'mtype', 'fabrication', 'Final check', 'Weld inspection', true, 20) returning id as item_b \gset
select 'sub-item takes the section of its item|' || section from build_checklist_items where id = :'sub1';
\echo -- a sub-item of a sub-item is refused:
insert into build_checklist_items (machine_type_id, step, item_text, parent_id) values (:'mtype', 'fabrication', 'Too deep', :'sub1');
select build_checklist_list(:'mtype', 'fabrication') as list_tpl \gset
update build_checklists set notes = 'Compare the finished frame with the photo.' where id = :'list_tpl';
-- Files (the R2 upload is the Edge Function's job; here the rows are made directly).
reset role;
insert into files (record_type, record_id, name, content_type, size_bytes, is_photo, storage_key, status, uploaded_by)
values ('build_checklist_item', :'item_a', 'side-plate.jpg', 'image/jpeg', 1000, true, 'test/side-plate.jpg', 'ready', 'owner@test.ca')
returning id as ref_a \gset
update files set tag = 'reference' where id = :'ref_a';
insert into files (record_type, record_id, name, content_type, size_bytes, storage_key, status, uploaded_by, tag)
values ('build_checklist_item', :'item_a', 'side-plate.stl', 'model/stl', 5000, 'test/side-plate.stl', 'ready', 'owner@test.ca', '3d');
insert into files (record_type, record_id, name, content_type, size_bytes, is_photo, storage_key, status, uploaded_by, tag)
values ('build_checklist', :'list_tpl', 'frame.jpg', 'image/jpeg', 1000, true, 'test/frame.jpg', 'ready', 'owner@test.ca', 'reference');
set role authenticated;

\echo == The order is confirmed: the machine card enters Fabrication and gets the list
select (create_order(jsonb_build_object('new_customer', jsonb_build_object('name','Checklist Farm','country','Canada'), 'stage','Confirmed',
  'machines', jsonb_build_array(jsonb_build_object('machine_type_id', :'mtype'))))) ->> 'id' as ord \gset
select c.id as card, b.id as board from board_cards c join boards b on b.id = c.board_id
 where b.order_id = :'ord' and c.card_kind = 'machine' \gset
select l.id as list from board_checklists l where l.card_id = :'card' and l.stage_id is not null \gset
select 'items copied (2 items + 2 sub-items)|' || count(*) from board_checklist_items where checklist_id = :'list';
select 'item A details|' || item_text || ' · ' || kind || ' · ' || quantity || ' ' || unit || ' · ' || part_number || ' · ' || material_notes
  from board_checklist_items where template_item_id = :'item_a';
select 'item A deadline = 2 working days|' || (due_date = build_due_on((now() at time zone 'America/Halifax')::date, 2))
  from board_checklist_items where template_item_id = :'item_a';
select 'item A has its 2 template files|' || cardinality(template_files) from board_checklist_items where template_item_id = :'item_a';
select 'sub-items under item A|' || count(*) from board_checklist_items s join board_checklist_items p on p.id = s.parent_id
 where p.template_item_id = :'item_a';
select 'item B needs a sign-off|' || needs_signoff from board_checklist_items where template_item_id = :'item_b';
select 'whole checklist reference + notes|' || cardinality(template_files) || ' · ' || template_notes from board_checklists where id = :'list';
select id as ci_a from board_checklist_items where template_item_id = :'item_a' and checklist_id = :'list' \gset
select id as ci_b from board_checklist_items where template_item_id = :'item_b' and checklist_id = :'list' \gset

\echo == Files: who may see and add
select set_config('request.jwt.claims','{"email":"bw@test.ca","role":"authenticated"}',false) \g /dev/null
select 'Bea: template item files (see)|' || file_access('build_checklist_item', :'item_a');
select 'Bea: card item files (add)|' || file_access('board_checklist_item', :'ci_a');
select 'Bea reads the reference through RLS|' || count(*) from files where id = :'ref_a';
select set_config('request.jwt.claims','{"email":"bv@test.ca","role":"authenticated"}',false) \g /dev/null
select 'Val (no files permission): card item files|' || file_access('board_checklist_item', :'ci_a');

\echo == Bea runs the item timer: Start, Pause with a note, Resume, Finish
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
-- the admin moves the deadline into the past, to see the report
update board_checklist_items set due_date = (now() at time zone 'America/Halifax')::date - 3 where id = :'ci_a';
update board_checklist_items set due_date = (now() at time zone 'America/Halifax')::date - 1 where id = :'ci_b';
select set_config('request.jwt.claims','{"email":"bw@test.ca","role":"authenticated"}',false) \g /dev/null
update board_checklist_items set started_at = now() where id = :'ci_a';
select pause_board_timer(:'card', :'ci_a', 'waiting for steel') is not null as paused \g /dev/null
select 'pause note saved|' || note from board_time_pauses where item_id = :'ci_a';
select resume_board_timer(:'card', :'ci_a') \g /dev/null
select 'item timer is a running timer of Bea|' || count(*) from my_running_timers() where item_id = :'ci_a';
\echo -- the photo of the finished part, compared with the reference
reset role;
insert into files (record_type, record_id, name, content_type, size_bytes, is_photo, storage_key, status, uploaded_by, tag)
values ('board_checklist_item', :'ci_a', 'finished.jpg', 'image/jpeg', 900, true, 'test/finished.jpg', 'ready', 'bw@test.ca', 'finished')
returning id as photo \gset
set role authenticated;
select 'comparison saved|' || (save_photo_compare(jsonb_build_object('item_id', :'ci_a', 'reference_file_id', :'ref_a', 'photo_file_id', :'photo')) is not null);
\echo -- a reference that is not one of the item references is refused:
select save_photo_compare(jsonb_build_object('item_id', :'ci_a', 'reference_file_id', :'photo', 'photo_file_id', :'photo'));
update board_checklist_items set finished_at = now() where id = :'ci_a';
select 'item A complete by Bea|' || finished_by_name from board_checklist_items where id = :'ci_a';
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select 'Department Delays: 3 days late in fabrication|' || step || ' ' || days_late from checklist_item_results where item_id = :'ci_a';
select 'Build times: item A has active time|' || (seconds >= 0) from production_task_times where id = :'ci_a';
select set_config('request.jwt.claims','{"email":"bw@test.ca","role":"authenticated"}',false) \g /dev/null

\echo == Sign-off
\echo -- marking B complete without a sign-off is refused:
update board_checklist_items set finished_at = now() where id = :'ci_b';
select set_config('request.jwt.claims','{"email":"bv@test.ca","role":"authenticated"}',false) \g /dev/null
\echo -- Val has no sign-off permission:
select sign_off_checklist_item(:'ci_b', 'Val Viewer');
select set_config('request.jwt.claims','{"email":"bw@test.ca","role":"authenticated"}',false) \g /dev/null
select sign_off_checklist_item(:'ci_b', 'Bea Welder') \g /dev/null
select 'B signed and complete|' || signoff_name || ' · ' || (signoff_at is not null) || ' · ' || (finished_at is not null) from board_checklist_items where id = :'ci_b';
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select 'overdue items now (B is done)|' || coalesce((select items from checklist_items_overdue() where step = 'fabrication'), 0);
select set_config('request.jwt.claims','{"email":"bw@test.ca","role":"authenticated"}',false) \g /dev/null
update board_checklist_items set finished_at = null where id = :'ci_b';
select 'reopening B clears the sign-off|' || (signoff_at is null) from board_checklist_items where id = :'ci_b';
select set_config('request.jwt.claims','{"email":"owner@test.ca","role":"authenticated"}',false) \g /dev/null
select 'overdue items now (B is open)|' || (select items from checklist_items_overdue() where step = 'fabrication');

\echo == The template changes; the card keeps its copy until "Apply to Open Checklists"
update build_checklist_items set quantity = 6 where id = :'item_a';
update build_checklist_items set item_text = 'Weld inspection (all seams)' where id = :'item_b';
update build_checklist_items set archived = true where id = :'sub2';
insert into build_checklist_items (machine_type_id, step, section, item_text, sort_order) values (:'mtype', 'fabrication', 'Frame', 'Deburr edges', 30);
select 'card unchanged|' || (select item_text from board_checklist_items where id = :'ci_b') || ' · ' || (select count(*) from board_checklist_items where checklist_id = :'list');
select 'preview|' || (apply_build_checklist_to_open(:'mtype', 'fabrication', false) - 'cards')::text;
select 'still unchanged after the preview|' || (select item_text from board_checklist_items where id = :'ci_b') || ' · ' || (select count(*) from board_checklist_items where checklist_id = :'list');
select 'apply|' || (apply_build_checklist_to_open(:'mtype', 'fabrication', true) - 'cards')::text;
select 'after apply|' || string_agg(item_text || coalesce(' ×' || quantity, ''), ', ' order by sort_order) from board_checklist_items where checklist_id = :'list';
reset role;
select 'apply is logged|' || count(*) from activity_log where action = 'admin' and changes ? 'apply_to_open';
set role authenticated;
select set_config('request.jwt.claims','{"email":"bw@test.ca","role":"authenticated"}',false) \g /dev/null
\echo -- only Admin → Build Checklists may apply:
select apply_build_checklist_to_open(:'mtype', 'fabrication', false);
\echo == done
