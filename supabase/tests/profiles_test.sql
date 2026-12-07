-- Test of migration 0068 (My Profile, profile photos, person placeholders).
-- NEVER run this on the live database: it adds test people and a test file.
-- For a scratch copy of the database with every migration applied.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('boss@minimills.net','Bea Boss','admin'), ('ann@minimills.net','Ann Marie Office','staff'),
  ('sam@minimills.net','Sam','staff'), ('no@minimills.net','No Perms','staff') on conflict do nothing;
set session_replication_role = origin;
insert into user_profiles (user_email, first_name, last_name)
  select email, (profile_split_name(name)).first_name, (profile_split_name(name)).last_name from allowed_users
  on conflict (user_email) do update set first_name = excluded.first_name, last_name = excluded.last_name;
insert into user_permissions (user_email, perms) values
  ('ann@minimills.net','{"settings":"view","settings.profile":"edit","settings.email_signature":"edit"}'),
  ('sam@minimills.net','{"settings":"view","settings.profile":"view"}'),
  ('no@minimills.net','{}')
  on conflict (user_email) do update set perms = excluded.perms;
insert into departments (id, name, sort_order) values ('00000000-0000-0000-0000-0000000000d1', 'Profile Test Office', 99) on conflict do nothing;
insert into user_departments (user_email, department_id) values ('ann@minimills.net', '00000000-0000-0000-0000-0000000000d1') on conflict do nothing;
set role authenticated;

\echo == Profiles for every login; the name is split into first and last
reset role;
insert into allowed_users (email, name) values ('new@minimills.net', 'Nina New Person');
select 'new login', first_name, last_name from user_profiles where user_email = 'new@minimills.net';
set role authenticated;
select set_config('request.jwt.claims','{"email":"boss@minimills.net","role":"authenticated"}',false) \g /dev/null
select email, first_name, '|', coalesce(last_name, '-') from people_directory()
 where email in ('ann@minimills.net','sam@minimills.net') order by 1;

\echo == Ann edits her own profile; allowed_users.name follows
select set_config('request.jwt.claims','{"email":"ann@minimills.net","role":"authenticated"}',false) \g /dev/null
select p ->> 'first_name', p ->> 'last_name', p ->> 'job_title', p ->> 'mobile', p -> 'departments'
  from (select save_profile('ann@minimills.net', '{"first_name":"Ann","last_name":"Office-Smith","job_title":"Office Manager","work_phone":"902 555 0100","mobile":"902 555 0199"}') p) x;
reset role;
select 'name now', name from allowed_users where email = 'ann@minimills.net';
set role authenticated;
select 'my profile', my_profile() ->> 'job_title', my_profile() ->> 'can_edit_departments';
do $$ begin perform save_profile('ann@minimills.net', '{"first_name":" "}'); raise exception 'should have failed';
  exception when check_violation then raise notice 'empty first name refused'; end $$;

\echo == Ann cannot change the profile of Sam; Sam (view only) cannot change his own
do $$ begin perform save_profile('sam@minimills.net', '{"job_title":"Boss"}'); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'Ann cannot edit another profile'; end $$;
do $$ begin perform profile_of('sam@minimills.net'); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'Ann cannot read Sam''s phones'; end $$;
select set_config('request.jwt.claims','{"email":"sam@minimills.net","role":"authenticated"}',false) \g /dev/null
do $$ begin perform save_profile('sam@minimills.net', '{"job_title":"Welder"}'); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'Sam (view only) cannot edit'; end $$;
select set_config('request.jwt.claims','{"email":"no@minimills.net","role":"authenticated"}',false) \g /dev/null
do $$ begin perform my_profile(); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'without settings.profile no My Profile'; end $$;
select 'directory still works for everyone', count(*) > 3 from people_directory();
select 'phones not in the directory', not exists (select 1 from people_directory() d where d.job_title = '902 555 0100');
do $$ begin perform profile_placeholders('ann@minimills.net'); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'other people''s placeholder values are internal'; end $$;

\echo == An admin edits the profile of Sam (logged)
select set_config('request.jwt.claims','{"email":"boss@minimills.net","role":"authenticated"}',false) \g /dev/null
select p ->> 'first_name', p ->> 'last_name', p ->> 'job_title'
  from (select save_profile('sam@minimills.net', '{"first_name":"Sam","last_name":"Shop","job_title":"Welder"}') p) x;
reset role;
select 'logged', count(*) > 0 from activity_log where table_name = 'user_profiles' and record_id = 'sam@minimills.net';
select 'name now', name from allowed_users where email = 'sam@minimills.net';
\echo == A name changed in Admin → Users is copied into the profile
update allowed_users set name = 'Samuel Shop' where email = 'sam@minimills.net';
select 'profile', first_name, last_name from user_profiles where user_email = 'sam@minimills.net';

\echo == Photo: Ann uploads one (the file must be hers and ready); the old one is archived
insert into files (id, record_type, record_id, name, content_type, size_bytes, is_photo, storage_key, status, uploaded_by)
select '00000000-0000-0000-0000-00000000f001', 'profile', id, 'photo.jpg', 'image/jpeg', 1000, true, 'profile/test/1/photo.jpg', 'ready', 'ann@minimills.net'
  from user_profiles where user_email = 'ann@minimills.net';
insert into files (id, record_type, record_id, name, content_type, size_bytes, is_photo, storage_key, status, uploaded_by)
select '00000000-0000-0000-0000-00000000f002', 'profile', id, 'photo2.jpg', 'image/jpeg', 1000, true, 'profile/test/2/photo.jpg', 'ready', 'ann@minimills.net'
  from user_profiles where user_email = 'ann@minimills.net';
insert into files (id, record_type, record_id, name, content_type, size_bytes, is_photo, storage_key, status, uploaded_by)
select '00000000-0000-0000-0000-00000000f003', 'profile', id, 'photo3.jpg', 'image/jpeg', 1000, true, 'profile/test/3/photo.jpg', 'ready', 'sam@minimills.net'
  from user_profiles where user_email = 'sam@minimills.net';
select id as ann_profile from user_profiles where user_email = 'ann@minimills.net' \gset
select id as sam_profile from user_profiles where user_email = 'sam@minimills.net' \gset
set role authenticated;
select set_config('request.jwt.claims','{"email":"ann@minimills.net","role":"authenticated"}',false) \g /dev/null
select 'file access own / Sam''s', file_access('profile', :'ann_profile'), file_access('profile', :'sam_profile');
select 'photo set', (set_profile_photo('ann@minimills.net', '00000000-0000-0000-0000-00000000f001', 'data:image/jpeg;base64,AAAA') ->> 'photo') is not null;
select 'replaced', (set_profile_photo('ann@minimills.net', '00000000-0000-0000-0000-00000000f002', 'data:image/jpeg;base64,BBBB') ->> 'photo');
do $$ begin perform set_profile_photo('ann@minimills.net', '00000000-0000-0000-0000-00000000f003', 'data:image/jpeg;base64,CCCC'); raise exception 'should have failed';
  exception when no_data_found then raise notice 'someone else''s file refused'; end $$;
do $$ begin perform set_profile_photo('ann@minimills.net', '00000000-0000-0000-0000-00000000f002', '<svg onload=x>'); raise exception 'should have failed';
  exception when invalid_parameter_value then raise notice 'a thumbnail that is not a picture is refused'; end $$;
reset role;
select 'first photo archived', archived from files where id = '00000000-0000-0000-0000-00000000f001';
set role authenticated;
select set_config('request.jwt.claims','{"email":"sam@minimills.net","role":"authenticated"}',false) \g /dev/null
select 'Sam sees the avatar of Ann', photo from people_directory() where email = 'ann@minimills.net';
select 'Sam may see the photo file, not add one', file_access('profile', :'ann_profile');

\echo == Placeholders: signature and message values
select set_config('request.jwt.claims','{"email":"ann@minimills.net","role":"authenticated"}',false) \g /dev/null
select v ->> 'first_name', v ->> 'last_name', v ->> 'full_name', v ->> 'job_title', v ->> 'department', v ->> 'work_phone', v ->> 'mobile', v ->> 'profile_photo', v ->> 'company_name'
  from (select my_placeholder_values() v) x;
select 'signature', s -> 'current' ->> 'html'
  from (select save_my_email_signature('{"body":"<p>{full_name} – {job_title}</p><p>{department}</p><p>{work_phone} / {mobile}</p><p>{profile_photo}</p><p>{email}</p>","use":"own"}') s) x;
reset role;
select 'for send-email', s ->> 'photo', s -> 'profile' ->> 'first_name' from (select email_signature_for('ann@minimills.net') s) x;
select 'no photo, no marker', profile_placeholders('sam@minimills.net') ->> 'profile_photo' = '';
select 'Ann removes her photo';
set role authenticated;
select 'removed', remove_profile_photo('ann@minimills.net') ->> 'photo' is null;
reset role;
select 'archived too', archived from files where id = '00000000-0000-0000-0000-00000000f002';
\echo == done
