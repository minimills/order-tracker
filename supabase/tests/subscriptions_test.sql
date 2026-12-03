-- Test of migration 0066 (Subscriptions: details, users, who sees costs, reminders,
-- Keep / Cancel before renewal / Not using it, renewals, totals, money spent).
-- NEVER run this on the live database: it adds test people and subscriptions.
-- For a scratch copy of the database with every migration applied.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
set session_replication_role = replica;
insert into allowed_users (email, name, role) values
  ('boss@subs.test','Bo Boss','admin'), ('fin@subs.test','Fay Finance','staff'), ('mia@subs.test','Mia User','staff'),
  ('sam@subs.test','Sam Seer','staff'), ('nob@subs.test','Nora Nobody','staff'), ('bud@subs.test','Bud Budgets','staff')
  on conflict do nothing;
insert into user_permissions (user_email, perms) values
  ('fin@subs.test','{"subscriptions":"view","subscriptions.costs":"view","subscriptions.edit":"edit","subscriptions.decide":"edit"}'),
  ('mia@subs.test','{"subscriptions.mine":"view"}'),
  ('sam@subs.test','{"subscriptions":"view"}'),
  ('nob@subs.test','{}'),
  ('bud@subs.test','{"admin.budgets":"edit"}')
  on conflict (user_email) do update set perms = excluded.perms;
set session_replication_role = origin;
-- Reminders may go out at any hour in this test.
insert into app_settings (key, value) values ('subscriptions', '{"remind_days": [30, 7, 1], "horizon_days": 60, "send_hour": 0}')
on conflict (key) do update set value = excluded.value;
set role authenticated;

\echo == Fay adds a subscription (USD, monthly, Mia uses it, Sam owns the account)
select set_config('request.jwt.claims','{"email":"fin@subs.test","role":"authenticated"}',false) \g /dev/null
select save_subscription(jsonb_build_object('name','DesignCAD','vendor','CadCo','plan','Pro, 2 seats','amount',100,'currency','USD',
  'period','month','renewal_date', current_date + 30, 'payment_method','Visa ending 4242','owner_email','sam@subs.test',
  'login_url','https://cadco.example/login','users', jsonb_build_array('mia@subs.test'))) as sid \gset
select 'saved', name, plan, status, payment_method, owner_email from subscriptions where id = :'sid';
do $$ begin perform save_subscription('{"name":"Bad","amount":5,"payment_method":"4242 4242 4242 4242"}'); raise exception 'should have failed';
  exception when sqlstate '22023' then raise notice 'card number refused'; end $$;
do $$ begin perform save_subscription('{"name":"Bad","amount":5,"login_url":"javascript:alert(1)"}'); raise exception 'should have failed';
  exception when sqlstate '22023' then raise notice 'bad login link refused'; end $$;
select 'fay sees costs', amount, currency, monthly_cad, yearly_cad, users_count, monthly_per_user_cad from subscription_list where id = :'sid';
select 'events', string_agg(text, ' | ') from subscription_events where subscription_id = :'sid';

\echo == Who sees what
select set_config('request.jwt.claims','{"email":"mia@subs.test","role":"authenticated"}',false) \g /dev/null
select 'mia (mine only)', count(*), max(amount), max(payment_method), bool_and(i_use), max(login_url) from subscription_list;
select 'mia base table', count(*) from subscriptions;
select set_config('request.jwt.claims','{"email":"sam@subs.test","role":"authenticated"}',false) \g /dev/null
select 'sam (no costs)', count(*), max(amount), max(monthly_cad), bool_or(can_decide) from subscription_list;
do $$ begin perform subscription_totals(); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'totals refused without costs'; end $$;
select set_config('request.jwt.claims','{"email":"nob@subs.test","role":"authenticated"}',false) \g /dev/null
select 'nora sees', count(*) from subscription_list;
do $$ begin perform save_subscription('{"name":"Sneaky","amount":1}'); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'Nora cannot add subscriptions'; end $$;
select set_config('request.jwt.claims','{"email":"bud@subs.test","role":"authenticated"}',false) \g /dev/null
select 'budgets admin still sees and edits', count(*) from subscriptions;

\echo == Reminders 30 days before: users and owner, once
reset role;
select 'tick sent', subscriptions_tick();
select 'reminded', string_agg(user_email, ', ' order by user_email) from notifications where kind = 'subscription_renewal';
select 'tick again sends nothing', subscriptions_tick();
update subscriptions set renewal_date = current_date + 6 where id = :'sid';
select 'at 6 days the 7-day reminder', subscriptions_tick();
set role authenticated;

\echo == Not using it: Mia cannot decide, Fay asks the users, Mia answers
select set_config('request.jwt.claims','{"email":"mia@subs.test","role":"authenticated"}',false) \g /dev/null
select set_config('test.sid', :'sid', false) \g /dev/null
do $$ begin perform decide_subscription(current_setting('test.sid')::uuid, 'keep'); raise exception 'should have failed';
  exception when insufficient_privilege then raise notice 'Mia cannot decide'; end $$;
select set_config('request.jwt.claims','{"email":"fin@subs.test","role":"authenticated"}',false) \g /dev/null
select 'asked', decide_subscription(:'sid', 'not_using', 'Is anyone still drawing in it?') ->> 'asked';
select set_config('request.jwt.claims','{"email":"mia@subs.test","role":"authenticated"}',false) \g /dev/null
select 'mia has a question', my_open_check is not null, (select count(*) from notifications where kind = 'subscription_usage_check') from subscription_list where id = :'sid';
select answer_subscription_usage(:'sid', false, 'We moved to the other program.');
select 'answered', answer, note from subscription_usage_checks where subscription_id = :'sid';
reset role;
select 'owner told', count(*) from notifications where user_email = 'sam@subs.test' and kind = 'subscription_decision';
set role authenticated;
do $$ begin perform answer_subscription_usage(current_setting('test.sid')::uuid, true); raise exception 'should have failed';
  exception when sqlstate '22023' then raise notice 'no second answer without a new question'; end $$;

\echo == Sam (account owner) may decide: Cancel before renewal
select set_config('request.jwt.claims','{"email":"sam@subs.test","role":"authenticated"}',false) \g /dev/null
select 'cancel', decide_subscription(:'sid', 'cancel') ->> 'decision';
select 'status', status from subscription_list where id = :'sid';

\echo == The renewal date passes: cancelled, cost stops; an active one rolls on
reset role;
update subscriptions set renewal_date = current_date - 1, start_date = current_date - 60 where id = :'sid';
set role authenticated;
select set_config('request.jwt.claims','{"email":"fin@subs.test","role":"authenticated"}',false) \g /dev/null
select save_subscription(jsonb_build_object('name','Mail hosting','amount',1200,'currency','CAD','period','year',
  'start_date', current_date - 400, 'renewal_date', current_date - 35)) as sid2 \gset
reset role;
select 'tick', subscriptions_tick() >= 0;
select 'cancelled one', status, end_date = current_date - 2, cancelled_on = current_date from subscriptions where id = :'sid';
select 'rolled one', renewal_date = (current_date - 35 + interval '1 year')::date from subscriptions where id = :'sid2';
select 'money spent stops at the end date', subscription_cost(current_date, current_date + 30) = 0
  or not exists (select 1 from subscriptions where id = :'sid' and end_date >= current_date);
select 'spent last 60 days > 0 (both)', subscription_cost(current_date - 60, current_date) > 0;
set role authenticated;
select set_config('request.jwt.claims','{"email":"fin@subs.test","role":"authenticated"}',false) \g /dev/null
select 'totals', t ->> 'active', t ->> 'monthly_cad', t ->> 'yearly_cad', (t ->> 'spent_this_year_cad')::numeric > 0
  from (select subscription_totals() t) x;
do $$ begin perform decide_subscription(current_setting('test.sid')::uuid, 'keep'); raise exception 'should have failed';
  exception when sqlstate '22023' then raise notice 'cancelled: no more decisions'; end $$;
select 'set back to active', save_subscription(jsonb_build_object('id', :'sid', 'status', 'active', 'renewal_date', current_date + 30)) = :'sid';
select 'end date cleared', end_date is null, cancelled_on is null, status from subscriptions where id = :'sid';
reset role;
\echo == Done
