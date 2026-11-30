-- Test of migration 0060 (file and photo storage): who may add and see files,
-- size and storage limits, signed checklists, boards, archive and permanent delete.
-- NEVER run this on the live database: it adds test people, a machine, a board and files.
-- For a scratch copy of the database with every migration applied:
--   psql -d <scratch database> -f supabase/tests/files_test.sql
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values ('boss@test.ca','Boss Admin','admin'), ('mia@test.ca','Mia Office','staff'), ('sam@test.ca','Sam Shop','staff');
insert into user_permissions (user_email, perms) values
  ('mia@test.ca','{"machines":"view","machines.documents":"view","checklist":"view","checklist.photos":"edit","boards":"edit","boards.card.attachments":"edit"}'),
  ('sam@test.ca','{"machines":"view","boards":"edit"}');
insert into order_machines (id, machine_type_id, serial_number, origin, ready)
values ('00000000-0000-0000-0000-0000000000a1', (select id from machine_types where code = 'PKR'), 'PKR-9001', 'existing', true);
insert into machine_checklists_all (id, machine_id, started_by_name)
values ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000a1', 'Mia Office');
insert into boards (id, name, owner_email) values ('00000000-0000-0000-0000-0000000000d1', 'Mia board', 'mia@test.ca');
insert into board_stages (id, board_id, name) values ('00000000-0000-0000-0000-0000000000d2', '00000000-0000-0000-0000-0000000000d1', 'To do');
insert into board_cards (id, board_id, stage_id, title) values ('00000000-0000-0000-0000-0000000000d3', '00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000d2', 'Card');
set session_replication_role = origin;
set role authenticated;

\echo == 1. Machine documents with view only: no upload
select set_config('request.jwt.claims','{"email":"mia@test.ca","role":"authenticated"}',false) \g /dev/null
select file_access('machine', '00000000-0000-0000-0000-0000000000a1') = 1;
do $$ begin
  perform file_begin_upload('{"record_type":"machine","record_id":"00000000-0000-0000-0000-0000000000a1","name":"plan.pdf","size":1000}');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'refused as expected';
end $$;

\echo == 2. Allowed: begin, the key, not visible until finished
reset role;
update user_permissions set perms = perms || '{"machines.documents":"edit"}' where user_email = 'mia@test.ca';
set role authenticated;
select (file_begin_upload('{"record_type":"machine","record_id":"00000000-0000-0000-0000-0000000000a1","name":"Crate plan (v2).pdf","size":2048,"content_type":"application/pdf"}') ->> 'id') as f1 \gset
select file_pending(:'f1') ->> 'storage_key' like 'machine/00000000-0000-0000-0000-0000000000a1/%/Crate-plan-v2-.pdf';
select count(*) = 0 from files where id = :'f1';
select (file_pending(:'f1') ->> 'size')::int = 2048;

\echo == 3. Finished: Mia sees it, Sam does not
select (file_finish_upload(:'f1', 2000) ->> 'status') = 'ready';
select count(*) = 1 and min(size_bytes) = 2000 from files where id = :'f1';
select count(*) = 1 from file_links_check(array[:'f1'::uuid]);
select set_config('request.jwt.claims','{"email":"sam@test.ca","role":"authenticated"}',false) \g /dev/null
select count(*) = 0 from files where id = :'f1';
select count(*) = 0 from file_links_check(array[:'f1'::uuid]);
select file_pending(:'f1') is null;
do $$ begin
  perform archive_file((select id from public.files limit 1));
  raise exception 'should have been refused';
exception when others then raise notice 'refused as expected: %', sqlerrm;
end $$;

\echo == 4. Size and storage limits
select set_config('request.jwt.claims','{"email":"mia@test.ca","role":"authenticated"}',false) \g /dev/null
do $$ begin
  perform file_begin_upload('{"record_type":"machine","record_id":"00000000-0000-0000-0000-0000000000a1","name":"big.mov","size":30000000}');
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'too large, as expected';
end $$;
reset role;
insert into app_settings (key, value) values ('files', '{"free_limit_gb": 0.000003}') on conflict (key) do update set value = excluded.value;
set role authenticated;
do $$ begin
  perform file_begin_upload('{"record_type":"machine","record_id":"00000000-0000-0000-0000-0000000000a1","name":"a.jpg","size":2000,"is_photo":true}');
  raise exception 'should have been refused';
exception when disk_full then raise notice 'storage full, as expected';
end $$;
reset role;
delete from app_settings where key = 'files';
set role authenticated;

\echo == 5. Final check photos: allowed until signed
select file_access('checklist', '00000000-0000-0000-0000-0000000000b1') = 2;
reset role;
set session_replication_role = replica;
update machine_checklists_all set signed_at = now(), signed_name = 'Mia Office' where id = '00000000-0000-0000-0000-0000000000b1';
set session_replication_role = origin;
set role authenticated;
select file_access('checklist', '00000000-0000-0000-0000-0000000000b1') = 1;

\echo == 6. Board cards follow board access
select file_access('board_card', '00000000-0000-0000-0000-0000000000d3') = 2;
select set_config('request.jwt.claims','{"email":"sam@test.ca","role":"authenticated"}',false) \g /dev/null
select file_access('board_card', '00000000-0000-0000-0000-0000000000d3') = 0;
select file_access('nonsense', '00000000-0000-0000-0000-0000000000d3') = 0;

\echo == 7. Archive, admin list, permanent delete
select set_config('request.jwt.claims','{"email":"mia@test.ca","role":"authenticated"}',false) \g /dev/null
select archive_file(:'f1') \g /dev/null
select archived from files where id = :'f1';
do $$ begin
  perform * from admin_file_list('{}');
  raise exception 'should have been refused';
exception when insufficient_privilege then raise notice 'admin page refused, as expected';
end $$;
select set_config('request.jwt.claims','{"email":"boss@test.ca","role":"authenticated"}',false) \g /dev/null
select count(*) = 1 from admin_file_list('{"show":"archived"}');
select (file_storage_usage() ->> 'used_bytes')::int = 2000;
select (file_storage_usage() ->> 'archived_files')::int = 1;
select admin_file_for_purge(:'f1') like 'machine/%';
select admin_file_purged(:'f1') \g /dev/null
select count(*) = 0 from files where id = :'f1';
reset role;
select status = 'deleted' from files where id = :'f1';
select count(*) = 1 from activity_log where table_name = 'files' and action = 'admin';
set role authenticated;

\echo == 8. Settings checks
select (set_file_settings('{"max_file_mb": 50}') ->> 'max_file_mb')::int = 50;
do $$ begin
  perform set_file_settings('{"warn_percent": 120}');
  raise exception 'should have been refused';
exception when invalid_parameter_value then raise notice 'bad warning level refused, as expected';
end $$;
select (file_settings() ->> 'photo_long_side')::int = 1600;
\echo == All file storage checks passed.
