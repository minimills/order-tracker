-- Test of migration 0064 (email signatures, signature templates, company sending domain).
-- NEVER run this on the live database: it adds test people, groups and templates.
-- For a scratch copy of the database with every migration applied.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('boss@minimills.net','Bea Boss','admin'), ('ann@minimills.net','Ann Office','staff'),
  ('sam@minimills.net','Sam Shop','staff'), ('gus@gmail.com','Gus Gmail','staff') on conflict do nothing;
insert into user_permissions (user_email, perms) values
  ('ann@minimills.net','{"settings":"view","settings.email_signature":"edit"}'),
  ('sam@minimills.net','{"settings":"view","settings.email_signature":"edit"}'),
  ('gus@gmail.com','{"settings":"view","settings.email_signature":"edit","settings.mailbox":"edit"}')
  on conflict (user_email) do update set perms = excluded.perms;
insert into user_groups (id, name) values ('00000000-0000-0000-0000-0000000000a1', 'Sales test group') on conflict do nothing;
insert into user_group_members (group_id, user_email) values ('00000000-0000-0000-0000-0000000000a1', 'ann@minimills.net') on conflict do nothing;
set session_replication_role = origin;
set role authenticated;

\echo == Sending: company addresses may email customers, a Gmail address may not
reset role;
select 'ann', email_sending_check('ann@minimills.net') ->> 'allowed', 'gus', email_sending_check('gus@gmail.com') ->> 'allowed',
       position('@minimills.net' in email_sending_check('gus@gmail.com') ->> 'reason') > 0;
set role authenticated;
select set_config('request.jwt.claims','{"email":"gus@gmail.com","role":"authenticated"}',false) \g /dev/null
do $$ begin perform email_sending_check('gus@gmail.com'); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'sending check is internal'; end $$;

\echo == Ann writes her own signature (with a placeholder); unsafe text is refused
select set_config('request.jwt.claims','{"email":"ann@minimills.net","role":"authenticated"}',false) \g /dev/null
select 'own', s -> 'current' ->> 'source', s -> 'current' ->> 'html'
  from (select save_my_email_signature('{"body":"<p><strong>{name}</strong></p><p>{job_title}</p>","job_title":"Office Manager","use":"own"}') s) x;
do $$ begin perform save_my_email_signature('{"body":"<p onclick=\"x()\">hi</p><script>bad()</script>","use":"own"}');
  raise exception 'should have failed'; exception when invalid_parameter_value then raise notice 'unsafe signature refused'; end $$;
do $$ begin perform email_signature_admin(); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'Ann cannot open Admin → Email Signatures'; end $$;

\echo == Admin: an optional template given to the Sales group
select set_config('request.jwt.claims','{"email":"boss@minimills.net","role":"authenticated"}',false) \g /dev/null
select save_email_signature_template(jsonb_build_object('name','Sales signature','body','<p>{name} – Sales</p>','mandatory',false,
  'targets', jsonb_build_array(jsonb_build_object('type','group','target','00000000-0000-0000-0000-0000000000a1')))) as opt \gset
reset role;
select 'ann now', email_signature_resolve('ann@minimills.net') ->> 'source', email_signature_resolve('ann@minimills.net') ->> 'html',
       'sam now', email_signature_resolve('sam@minimills.net') ->> 'source';
select 'ann told', count(*) from notifications where user_email = 'ann@minimills.net' and kind = 'email_signature_set';
set role authenticated;

\echo == Ann goes back to her own signature (optional: allowed)
select set_config('request.jwt.claims','{"email":"ann@minimills.net","role":"authenticated"}',false) \g /dev/null
select 'ann back', save_my_email_signature('{"body":"<p><strong>{name}</strong></p><p>{job_title}</p>","job_title":"Office Manager","use":"own"}') -> 'current' ->> 'source';
select set_config('request.jwt.claims','{"email":"sam@minimills.net","role":"authenticated"}',false) \g /dev/null
select 'sam chose', save_my_email_signature(jsonb_build_object('use', :'opt')) -> 'current' ->> 'source';

\echo == Admin: a mandatory holiday signature for everyone, ending in the future
select set_config('request.jwt.claims','{"email":"boss@minimills.net","role":"authenticated"}',false) \g /dev/null
select save_email_signature_template(jsonb_build_object('name','Holiday hours','body','<p>{name}</p><p>Closed Dec 24 – Jan 2</p>','mandatory',true,
  'ends_at', (now() + interval '1 day')::text, 'targets', jsonb_build_array(jsonb_build_object('type','everyone')))) as mand \gset
reset role;
select 'ann', email_signature_resolve('ann@minimills.net') ->> 'source', 'sam', email_signature_resolve('sam@minimills.net') ->> 'source',
       email_signature_resolve('sam@minimills.net') ->> 'html';
set role authenticated;
\echo == Ann cannot escape the mandatory one by saving
select set_config('request.jwt.claims','{"email":"ann@minimills.net","role":"authenticated"}',false) \g /dev/null
select 'ann after saving', save_my_email_signature('{"body":"<p>Ann</p>","use":"own"}') -> 'current' ->> 'source';

\echo == The end time passes: everyone gets their previous signature back
reset role;
update email_signature_templates set ends_at = now() - interval '1 minute' where id = :'mand';
select 'ann', email_signature_resolve('ann@minimills.net') ->> 'source', email_signature_resolve('ann@minimills.net') ->> 'html',
       'sam', email_signature_resolve('sam@minimills.net') ->> 'source', email_signature_resolve('sam@minimills.net') ->> 'template_name';

\echo == "Give again" overrides own choices; archiving the template gives them back
select set_config('request.jwt.claims','{"email":"boss@minimills.net","role":"authenticated"}',false) \g /dev/null
set role authenticated;
select save_email_signature_template(jsonb_build_object('id', :'opt', 'apply_again', true)) \g /dev/null
reset role;
select 'ann given again', email_signature_resolve('ann@minimills.net') ->> 'source';
set role authenticated;
select archive_email_signature_template(:'opt', true) \g /dev/null
reset role;
select 'ann after archive', email_signature_resolve('ann@minimills.net') ->> 'source', 'sam after archive', email_signature_resolve('sam@minimills.net') ->> 'source';

\echo == Admin overview and the sending domain setting
set role authenticated;
select 'overview people', jsonb_array_length(email_signature_admin() -> 'people') >= 4;
select 'domains', set_email_sending_settings('{"allowed_domains":["@MiniMills.net"," minimills.ca "]}') -> 'allowed_domains';
do $$ begin perform set_email_sending_settings('{"allowed_domains":[]}'); raise exception 'should have failed';
  exception when invalid_parameter_value then raise notice 'empty domain list refused'; end $$;
\echo == A mailbox outside the domain is refused
reset role;
do $$ begin insert into user_mailboxes (user_email, from_address, smtp_host, smtp_port, smtp_security, smtp_username)
  values ('gus@gmail.com', 'gus@gmail.com', 'smtp.gmail.com', 465, 'ssl', 'gus@gmail.com');
  raise exception 'should have failed'; exception when invalid_parameter_value then raise notice 'gmail mailbox refused: %', sqlerrm; end $$;
\echo == Done
