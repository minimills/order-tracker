-- 0062 Timekeeping: one timer at a time, forgotten timers, weekly plans,
-- weekly summary emails, budgets and custom reports.
--
-- Sections (run this whole file once in the Supabase SQL Editor):
--   1. Settings: Timesheet Rules (Admin), per-person timer setting, rules per person, app activity
--   2. Who runs a timer, running timers, time per person (timer_segments)
--   3. One task at a time (other timers pause automatically)
--   4. Forgotten timers ("Still working on …?", automatic pause)
--   5. Correcting paused time (the person or a manager, with a note)
--   6. Weekly plan
--   7. Budgets and subscriptions (Admin → Budgets)
--   8. Report building blocks, run_report, report templates
--   9. Weekly summary email
--  10. The minute job (timer checks + weekly summaries), start pages, notification kinds
--  11. Access lockdown

-- ===========================================================================
-- 1. Settings
-- ===========================================================================
-- Admin → Timesheet Rules: app_settings key `timesheet_rules`.
create or replace function public.timesheet_rules()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
           'checks_enabled', true,
           'shift_check', true,
           'shift_end', coalesce(public.payroll_settings() ->> 'fill_end', '16:30'),
           'lunch_check', true,
           'lunch_start', '12:00',
           'lunch_end', '12:30',
           'idle_check', true,
           'idle_minutes', 120,
           'answer_minutes', 15)
         || coalesce((select value from public.app_settings where key = 'timesheet_rules'), '{}'::jsonb);
$$;

create or replace function public.rule_time_ok(p text)
returns boolean
language sql
immutable
as $$
  select p ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$';
$$;

create or replace function public.set_timesheet_rules(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb := public.timesheet_rules();
  v_new jsonb;
  k text;
begin
  perform public.require_admin_area('timesheet_rules');
  v_new := v_old;
  foreach k in array array['checks_enabled', 'shift_check', 'lunch_check', 'idle_check'] loop
    if p ? k then v_new := v_new || jsonb_build_object(k, coalesce((p ->> k)::boolean, false)); end if;
  end loop;
  foreach k in array array['shift_end', 'lunch_start', 'lunch_end'] loop
    if p ? k then
      if not public.rule_time_ok(p ->> k) then
        raise exception 'Enter the time as hours and minutes, for example 16:30.' using errcode = '22023';
      end if;
      v_new := v_new || jsonb_build_object(k, p ->> k);
    end if;
  end loop;
  if p ? 'idle_minutes' then
    if (p ->> 'idle_minutes')::int not between 15 and 720 then
      raise exception 'The time without activity must be between 15 and 720 minutes.' using errcode = '22023';
    end if;
    v_new := v_new || jsonb_build_object('idle_minutes', (p ->> 'idle_minutes')::int);
  end if;
  if p ? 'answer_minutes' then
    if (p ->> 'answer_minutes')::int not between 5 and 120 then
      raise exception 'The time to answer must be between 5 and 120 minutes.' using errcode = '22023';
    end if;
    v_new := v_new || jsonb_build_object('answer_minutes', (p ->> 'answer_minutes')::int);
  end if;
  if (v_new ->> 'lunch_end') <= (v_new ->> 'lunch_start') then
    raise exception 'Lunch must end after it starts.' using errcode = '22023';
  end if;
  insert into public.app_settings (key, value) values ('timesheet_rules', v_new)
  on conflict (key) do update set value = excluded.value, updated_at = now();
  perform public.log_admin_action('app_settings', 'timesheet_rules', null, jsonb_build_object('old', v_old, 'new', v_new));
  return v_new;
end;
$$;

-- Times that differ for one person (a different shift, or no checks at all).
create table public.timer_rule_people (
  user_email   text primary key references public.allowed_users (email) on update cascade on delete cascade,
  shift_end    time,
  lunch_start  time,
  lunch_end    time,
  idle_minutes integer check (idle_minutes is null or idle_minutes between 15 and 720),
  exempt       boolean not null default false,
  notes        text check (notes is null or char_length(notes) <= 300),
  updated_by_name text,
  updated_at   timestamptz not null default now(),
  check (lunch_start is null or lunch_end is null or lunch_end > lunch_start)
);
alter table public.timer_rule_people enable row level security;
create policy "Own or timesheet rules admins" on public.timer_rule_people for select to authenticated
  using (user_email = (select public.current_user_email()) or (select public.can_admin('timesheet_rules')));
revoke insert, update, delete on public.timer_rule_people from authenticated;
revoke all on public.timer_rule_people from anon;

create or replace function public.set_timer_rule_person(p_email text, p jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('timesheet_rules');
  if not exists (select 1 from public.allowed_users where email = lower(p_email)) then
    raise exception 'That person is not on the users list.' using errcode = '22023';
  end if;
  insert into public.timer_rule_people (user_email, shift_end, lunch_start, lunch_end, idle_minutes, exempt, notes, updated_by_name)
  values (lower(p_email), nullif(p ->> 'shift_end', '')::time, nullif(p ->> 'lunch_start', '')::time, nullif(p ->> 'lunch_end', '')::time,
          nullif(p ->> 'idle_minutes', '')::int, coalesce((p ->> 'exempt')::boolean, false), nullif(btrim(coalesce(p ->> 'notes', '')), ''),
          public.current_user_name())
  on conflict (user_email) do update set shift_end = excluded.shift_end, lunch_start = excluded.lunch_start, lunch_end = excluded.lunch_end,
    idle_minutes = excluded.idle_minutes, exempt = excluded.exempt, notes = excluded.notes,
    updated_by_name = excluded.updated_by_name, updated_at = now();
  perform public.log_admin_action('timer_rule_people', lower(p_email), null, p);
end;
$$;

create or replace function public.remove_timer_rule_person(p_email text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('timesheet_rules');
  delete from public.timer_rule_people where user_email = lower(p_email);
  perform public.log_admin_action('timer_rule_people', lower(p_email), null, jsonb_build_object('removed', true));
end;
$$;

-- The rules that apply to one person (company rules + their own times).
create or replace function public.timer_rules_for(p_email text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select r || coalesce((select jsonb_strip_nulls(jsonb_build_object(
                 'shift_end', to_char(x.shift_end, 'HH24:MI'), 'lunch_start', to_char(x.lunch_start, 'HH24:MI'),
                 'lunch_end', to_char(x.lunch_end, 'HH24:MI'), 'idle_minutes', x.idle_minutes)) || jsonb_build_object('exempt', x.exempt)
               from public.timer_rule_people x where x.user_email = p_email), '{"exempt": false}'::jsonb)
    from (select public.timesheet_rules() as r) s;
$$;

-- Each person's own timer setting (Settings → Timers).
create table public.timer_settings (
  user_email   text primary key references public.allowed_users (email) on update cascade on delete cascade,
  multi_timers boolean not null default false,
  updated_at   timestamptz not null default now()
);
alter table public.timer_settings enable row level security;
create policy "Own timer settings" on public.timer_settings for select to authenticated
  using (user_email = (select public.current_user_email()));
revoke insert, update, delete on public.timer_settings from authenticated;
revoke all on public.timer_settings from anon;

-- More than one timer at once needs the permission AND the person's own setting.
create or replace function public.timer_multi_allowed(p_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.perm_of(p_email, 'timers.multiple', 'edit')
     and coalesce((select multi_timers from public.timer_settings where user_email = p_email), false);
$$;

create or replace function public.set_my_timer_settings(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me text := public.current_user_email();
begin
  perform public.require_perm('settings.timers', 'edit');
  if coalesce((p ->> 'multi_timers')::boolean, false) then
    perform public.require_perm('timers.multiple', 'edit');
  end if;
  insert into public.timer_settings (user_email, multi_timers) values (v_me, coalesce((p ->> 'multi_timers')::boolean, false))
  on conflict (user_email) do update set multi_timers = excluded.multi_timers, updated_at = now();
  return jsonb_build_object('multi_timers', public.timer_multi_allowed(v_me));
end;
$$;

create or replace function public.my_timer_settings()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'multi_timers', coalesce((select multi_timers from public.timer_settings where user_email = public.current_user_email()), false),
    'multi_allowed', public.has_perm('timers.multiple', 'edit'),
    'rules', public.timer_rules_for(public.current_user_email()));
$$;

-- Last time each person used the app (for "no activity in the app").
create table public.user_activity (
  user_email     text primary key references public.allowed_users (email) on update cascade on delete cascade,
  last_active_at timestamptz not null default now()
);
alter table public.user_activity enable row level security;
create policy "Own activity" on public.user_activity for select to authenticated
  using (user_email = (select public.current_user_email()));
revoke insert, update, delete on public.user_activity from authenticated;
revoke all on public.user_activity from anon;

create or replace function public.touch_activity()
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.user_activity (user_email, last_active_at)
  select public.current_user_email(), now()
   where public.current_user_email() is not null
     and exists (select 1 from public.allowed_users where email = public.current_user_email())
  on conflict (user_email) do update set last_active_at = now()
   where public.user_activity.last_active_at < now() - interval '30 seconds';
$$;

-- ===========================================================================
-- 2. Who runs a timer, running timers, time per person
-- ===========================================================================
-- A timer = a card's Start (item null) or a checklist task's Start.
-- The person running it = whoever last resumed it, else whoever started it.
alter table public.board_time_pauses
  add column runner_email text references public.allowed_users (email) on update cascade on delete set null,
  add column resumed_by   text,
  add column auto_reason  text check (auto_reason is null or auto_reason in ('other_timer', 'shift_end', 'lunch', 'idle', 'answered', 'added')),
  add column check_id     uuid;
create index board_time_pauses_runner_idx on public.board_time_pauses (runner_email, paused_at);

-- Fill the old pauses' runner from the timer's starter.
update public.board_time_pauses p set runner_email = c.started_by
  from public.board_cards c
 where p.item_id is null and c.id = p.card_id and p.runner_email is null
   and exists (select 1 from public.allowed_users a where a.email = c.started_by);
update public.board_time_pauses p set runner_email = i.started_by
  from public.board_checklist_items i
 where i.id = p.item_id and p.runner_email is null
   and exists (select 1 from public.allowed_users a where a.email = i.started_by);

-- The timer's state (card or task).
create or replace function public.timer_state(p_card uuid, p_item uuid)
returns table (started_at timestamptz, started_by text, finished_at timestamptz, card_title text, task text, board_id uuid)
language sql
stable
security definer
set search_path = public
as $$
  select c.started_at, c.started_by, c.finished_at, c.title, null::text, c.board_id
    from public.board_cards c where p_item is null and c.id = p_card
  union all
  select i.started_at, i.started_by, i.finished_at, c.title, i.item_text, c.board_id
    from public.board_checklist_items i
    join public.board_checklists l on l.id = i.checklist_id
    join public.board_cards c on c.id = l.card_id
   where p_item is not null and i.id = p_item and c.id = p_card;
$$;

create or replace function public.timer_runner(p_card uuid, p_item uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select p.resumed_by from public.board_time_pauses p
      where p.card_id = p_card and p.item_id is not distinct from p_item and p.resumed_at is not null
        and p.resumed_by is not null and p.paused_at >= t.started_at
      order by p.resumed_at desc limit 1),
    t.started_by)
    from public.timer_state(p_card, p_item) t;
$$;

create or replace function public.board_time_pauses_fill()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if new.runner_email is null then
      new.runner_email := public.timer_runner(new.card_id, new.item_id);
      if not exists (select 1 from public.allowed_users where email = new.runner_email) then new.runner_email := null; end if;
    end if;
    if new.resumed_at is not null and new.resumed_by is null then new.resumed_by := new.runner_email; end if;
  elsif old.resumed_at is null and new.resumed_at is not null and new.resumed_by is null then
    new.resumed_by := coalesce(public.current_user_email(), new.runner_email);
  end if;
  return new;
end;
$$;
create trigger board_time_pauses_fill before insert or update on public.board_time_pauses
  for each row execute function public.board_time_pauses_fill();

-- Running timers (not finished, not paused, on open boards), optionally of one person.
create or replace function public.timers_running(p_email text default null)
returns table (card_id uuid, item_id uuid, runner text, running_since timestamptz, started_at timestamptz,
               card_title text, task text, board_id uuid, board_name text)
language sql
stable
security definer
set search_path = public
as $$
  with t as (
    select c.id as card_id, null::uuid as item_id, c.started_at, c.started_by, c.title as card_title, null::text as task, c.board_id
      from public.board_cards c
     where c.started_at is not null and c.finished_at is null and not c.archived
    union all
    select l.card_id, i.id, i.started_at, i.started_by, c.title, i.item_text, c.board_id
      from public.board_checklist_items i
      join public.board_checklists l on l.id = i.checklist_id
      join public.board_cards c on c.id = l.card_id and not c.archived
     where i.started_at is not null and i.finished_at is null
  )
  select t.card_id, t.item_id, coalesce(r.resumed_by, t.started_by), coalesce(r.resumed_at, t.started_at), t.started_at,
         t.card_title, t.task, t.board_id, b.name
    from t
    join public.boards b on b.id = t.board_id and not b.archived and b.closed_at is null
    left join lateral (
      select p.resumed_by, p.resumed_at from public.board_time_pauses p
       where p.card_id = t.card_id and p.item_id is not distinct from t.item_id and p.resumed_at is not null
         and p.paused_at >= t.started_at
       order by p.resumed_at desc limit 1) r on true
   where not exists (select 1 from public.board_time_pauses o
                      where o.card_id = t.card_id and o.item_id is not distinct from t.item_id and o.resumed_at is null)
     and (p_email is null or coalesce(r.resumed_by, t.started_by) = p_email);
$$;

-- Running stretches of every timer between two moments, with the person running each.
-- Every "time spent" in the app (plans, summaries, reports) comes from here.
create or replace function public.timer_segments(p_from timestamptz, p_to timestamptz, p_email text default null)
returns table (card_id uuid, item_id uuid, runner text, seg_from timestamptz, seg_to timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  with t as (
    select c.id as card_id, null::uuid as item_id, c.started_at, coalesce(c.finished_at, now()) as ended, c.started_by
      from public.board_cards c
     where c.started_at is not null and c.started_at < p_to and coalesce(c.finished_at, now()) > p_from
    union all
    select l.card_id, i.id, i.started_at, coalesce(i.finished_at, now()), i.started_by
      from public.board_checklist_items i
      join public.board_checklists l on l.id = i.checklist_id
     where i.started_at is not null and i.started_at < p_to and coalesce(i.finished_at, now()) > p_from
  ), p as (
    select t.card_id, t.item_id, t.started_by, t.ended, z.paused_at, z.resumed_at, z.resumed_by,
           lead(z.paused_at) over (partition by t.card_id, t.item_id order by z.paused_at) as next_pause
      from t
      join public.board_time_pauses z on z.card_id = t.card_id and z.item_id is not distinct from t.item_id
                                     and z.paused_at >= t.started_at
  ), segs as (
    select t.card_id, t.item_id, t.started_by as runner, t.started_at as s,
           least(t.ended, coalesce((select min(p.paused_at) from p where p.card_id = t.card_id and p.item_id is not distinct from t.item_id), t.ended)) as e
      from t
    union all
    select p.card_id, p.item_id, coalesce(p.resumed_by, p.started_by), p.resumed_at, least(p.ended, coalesce(p.next_pause, p.ended))
      from p where p.resumed_at is not null
  )
  select card_id, item_id, runner, greatest(s, p_from), least(e, p_to)
    from segs
   where least(e, p_to) > greatest(s, p_from)
     and (p_email is null or runner = p_email);
$$;

-- Hours per Halifax day, timer and person.
create or replace function public.timer_hours_by_day(p_from date, p_to date, p_email text default null)
returns table (day date, card_id uuid, item_id uuid, runner text, hours numeric)
language sql
stable
security definer
set search_path = public
as $$
  select d::date, s.card_id, s.item_id, s.runner,
         round(sum(extract(epoch from least(s.seg_to, ((d::date + 1)::timestamp at time zone 'America/Halifax'))
                                  - greatest(s.seg_from, (d::date::timestamp at time zone 'America/Halifax')))) / 3600.0, 2)
    from public.timer_segments((p_from::timestamp at time zone 'America/Halifax'), ((p_to + 1)::timestamp at time zone 'America/Halifax'), p_email) s
    cross join generate_series(p_from, p_to, interval '1 day') d
   where s.seg_from < ((d::date + 1)::timestamp at time zone 'America/Halifax')
     and s.seg_to > (d::date::timestamp at time zone 'America/Halifax')
   group by 1, 2, 3, 4;
$$;

-- My running timers (the top bar and My Timers page).
create or replace function public.my_running_timers()
returns table (card_id uuid, item_id uuid, running_since timestamptz, started_at timestamptz, card_title text, task text,
               board_id uuid, board_name text, active_seconds bigint)
language sql
stable
security definer
set search_path = public
as $$
  select r.card_id, r.item_id, r.running_since, r.started_at, r.card_title, r.task, r.board_id, r.board_name,
         (extract(epoch from now() - r.started_at) - public.board_paused_seconds(r.card_id, r.item_id, r.started_at, now()))::bigint
    from public.timers_running(public.current_user_email()) r
   where public.has_perm('timers', 'view') and public.board_level(r.board_id) >= 1
   order by r.running_since desc;
$$;

-- ===========================================================================
-- 3. One task at a time
-- ===========================================================================
-- Starting or resuming a timer pauses the person's other running timers,
-- unless they may (permission timers.multiple) and chose to (Settings → Timers).
create or replace function public.timer_pause_others(p_email text, p_card uuid, p_item uuid, p_label text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_n integer := 0;
  v_note text := left('Paused automatically: "' || coalesce(p_label, 'another task') || '" was started.', 500);
begin
  if p_email is null or public.timer_multi_allowed(p_email) then
    return 0;
  end if;
  for r in select * from public.timers_running(p_email) t
            where not (t.card_id = p_card and t.item_id is not distinct from p_item) loop
    insert into public.board_time_pauses (card_id, item_id, paused_by, paused_by_name, note, runner_email, auto_reason)
    values (r.card_id, r.item_id, p_email, (select name from public.allowed_users where email = p_email), v_note, p_email, 'other_timer')
    on conflict do nothing;
    perform public.board_event(r.card_id, 'paused', jsonb_build_object('task', r.task, 'note', v_note));
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;

create or replace function public.board_cards_one_timer()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.started_at is null and new.started_at is not null and new.finished_at is null then
    perform public.timer_pause_others(new.started_by, new.id, null, new.title);
  end if;
  return null;
end;
$$;
create trigger board_cards_zzzzzz_one_timer after update of started_at on public.board_cards
  for each row execute function public.board_cards_one_timer();

create or replace function public.board_items_one_timer()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_card uuid;
begin
  if old.started_at is null and new.started_at is not null and new.finished_at is null then
    select card_id into v_card from public.board_checklists where id = new.checklist_id;
    perform public.timer_pause_others(new.started_by, v_card, new.id, new.item_text);
  end if;
  return null;
end;
$$;
create trigger board_items_zz_one_timer after update of started_at on public.board_checklist_items
  for each row execute function public.board_items_one_timer();

-- Pause / Resume (0038) now record who runs the timer; Resume pauses the others.
create or replace function public.pause_board_timer(p_card uuid, p_item uuid default null, p_note text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_started  timestamptz;
  v_finished timestamptz;
  v_task     text;
begin
  perform public.require_board(public.board_of_card(p_card), 'edit');
  perform public.require_perm('boards.card.timing');
  if p_item is null then
    select started_at, finished_at, title into v_started, v_finished, v_task from public.board_cards where id = p_card and not archived;
  else
    select i.started_at, i.finished_at, i.item_text into v_started, v_finished, v_task
      from public.board_checklist_items i join public.board_checklists l on l.id = i.checklist_id
     where i.id = p_item and l.card_id = p_card;
  end if;
  if v_task is null then
    raise exception 'That card or task could not be found.';
  end if;
  if v_started is null then
    raise exception 'Press Start before Pause.' using errcode = '22023';
  end if;
  if v_finished is not null then
    raise exception 'This is already finished, so it cannot be paused.' using errcode = '22023';
  end if;
  if exists (select 1 from public.board_time_pauses where card_id = p_card and item_id is not distinct from p_item and resumed_at is null) then
    raise exception 'This timer is already paused.' using errcode = '22023';
  end if;
  insert into public.board_time_pauses (card_id, item_id, paused_by, paused_by_name, note)
  values (p_card, p_item, public.current_user_email(), public.current_user_name(), nullif(btrim(coalesce(p_note, '')), ''));
  perform public.board_event(p_card, 'paused', jsonb_build_object('task', case when p_item is null then null else v_task end,
                                                                  'note', nullif(btrim(coalesce(p_note, '')), '')));
  -- an open "Still working?" question about this timer is answered by pausing it
  update public.timer_checks set closed_at = now()
   where card_id = p_card and item_id is not distinct from p_item and answered_at is null and auto_paused_at is null and closed_at is null;
end;
$$;

create or replace function public.resume_board_timer(p_card uuid, p_item uuid default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pause public.board_time_pauses;
  v_task  text;
  v_card  text;
begin
  perform public.require_board(public.board_of_card(p_card), 'edit');
  perform public.require_perm('boards.card.timing');
  update public.board_time_pauses
     set resumed_at = now(), resumed_by_name = public.current_user_name(), resumed_by = public.current_user_email()
   where card_id = p_card and item_id is not distinct from p_item and resumed_at is null
  returning * into v_pause;
  if v_pause.id is null then
    raise exception 'This timer is not paused.' using errcode = '22023';
  end if;
  if p_item is not null then
    select item_text into v_task from public.board_checklist_items where id = p_item;
  end if;
  select title into v_card from public.board_cards where id = p_card;
  perform public.board_event(p_card, 'resumed', jsonb_build_object('task', v_task,
    'seconds', extract(epoch from v_pause.resumed_at - v_pause.paused_at)::bigint));
  perform public.timer_pause_others(public.current_user_email(), p_card, p_item, coalesce(v_task, v_card));
end;
$$;

-- What was paused automatically for me just now (the "Paused: …" warning).
create or replace function public.my_auto_paused(p_seconds integer default 30)
returns table (card_id uuid, item_id uuid, card_title text, task text, paused_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select p.card_id, p.item_id, c.title, i.item_text, p.paused_at
    from public.board_time_pauses p
    join public.board_cards c on c.id = p.card_id
    left join public.board_checklist_items i on i.id = p.item_id
   where p.runner_email = public.current_user_email() and p.auto_reason = 'other_timer'
     and p.paused_at >= now() - make_interval(secs => least(greatest(p_seconds, 1), 600))
   order by p.paused_at desc;
$$;

-- ===========================================================================
-- 4. Forgotten timers
-- ===========================================================================
create table public.timer_checks (
  id             uuid primary key default gen_random_uuid(),
  user_email     text not null references public.allowed_users (email) on update cascade on delete cascade,
  card_id        uuid not null references public.board_cards (id) on delete cascade,
  item_id        uuid references public.board_checklist_items (id) on delete cascade,
  reason         text not null check (reason in ('shift_end', 'lunch', 'idle')),
  reason_at      timestamptz not null,
  task_text      text not null,
  asked_at       timestamptz not null default now(),
  answer_by      timestamptz not null,
  answered_at    timestamptz,
  answer         text check (answer is null or answer in ('still_working', 'paused')),
  auto_paused_at timestamptz,
  pause_id       uuid references public.board_time_pauses (id) on delete set null,
  closed_at      timestamptz
);
create unique index timer_checks_open_idx on public.timer_checks (card_id, coalesce(item_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where answered_at is null and auto_paused_at is null and closed_at is null;
create index timer_checks_user_idx on public.timer_checks (user_email, asked_at desc);
create index timer_checks_timer_idx on public.timer_checks (card_id, item_id, reason, reason_at);
alter table public.timer_checks enable row level security;
create policy "Own timer checks" on public.timer_checks for select to authenticated
  using (user_email = (select public.current_user_email()));
revoke insert, update, delete on public.timer_checks from authenticated;
revoke all on public.timer_checks from anon;
alter table public.board_time_pauses add constraint board_time_pauses_check_fk
  foreign key (check_id) references public.timer_checks (id) on delete set null;

create or replace function public.hfx_at(p_day date, p_time text)
returns timestamptz
language sql
immutable
as $$
  select (p_day + p_time::time) at time zone 'America/Halifax';
$$;

create or replace function public.hfx_clock(p timestamptz)
returns text
language sql
immutable
as $$
  select ltrim(to_char(p at time zone 'America/Halifax', 'HH12:MI'), '0')
      || case when to_char(p at time zone 'America/Halifax', 'AM') = 'AM' then ' a.m.' else ' p.m.' end;
$$;

-- Runs every minute (job `timekeeping`): asks, pauses, and closes questions.
create or replace function public.timer_watch_tick()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rules  jsonb := public.timesheet_rules();
  v_now    timestamptz := now();
  v_day    date := (now() at time zone 'America/Halifax')::date;
  v_asked  integer := 0;
  v_paused integer := 0;
  v_closed integer := 0;
  k        public.timer_checks;
  r        record;
  rr       jsonb;
  v_reason text;
  v_at     timestamptz;
  v_cand   timestamptz;
  v_last   timestamptz;
  v_pause  uuid;
  v_since  timestamptz;
  v_check  uuid;
  v_text   text;
  v_note   text;
begin
  if not coalesce((v_rules ->> 'checks_enabled')::boolean, true) then
    return jsonb_build_object('enabled', false);
  end if;

  create temporary table if not exists tk_running on commit drop as select * from public.timers_running(null) limit 0;
  truncate tk_running;
  insert into tk_running select * from public.timers_running(null);

  -- 1. Questions about timers that are no longer running are closed.
  update public.timer_checks c set closed_at = v_now
   where c.answered_at is null and c.auto_paused_at is null and c.closed_at is null
     and not exists (select 1 from tk_running t where t.card_id = c.card_id and t.item_id is not distinct from c.item_id);
  get diagnostics v_closed = row_count;

  -- 2. No answer in time: pause from the moment the question was about.
  for k in select * from public.timer_checks c
            where c.answered_at is null and c.auto_paused_at is null and c.closed_at is null and c.answer_by <= v_now loop
    v_since := null; v_pause := null;
    select running_since into v_since from tk_running t where t.card_id = k.card_id and t.item_id is not distinct from k.item_id;
    v_at := least(greatest(k.reason_at, v_since), v_now);
    v_note := left('Paused automatically: no answer to "Still working on ' || k.task_text || '?" ('
              || case k.reason when 'shift_end' then 'the shift ended at ' || public.hfx_clock(k.reason_at)
                               when 'lunch' then 'lunch started at ' || public.hfx_clock(k.reason_at)
                               else 'no activity in the app since ' || public.hfx_clock(k.reason_at) end || ').', 500);
    insert into public.board_time_pauses (card_id, item_id, paused_at, paused_by, paused_by_name, note, runner_email, auto_reason, check_id)
    values (k.card_id, k.item_id, v_at, null, 'Automatic check', v_note, k.user_email, k.reason, k.id)
    on conflict do nothing
    returning id into v_pause;
    update public.timer_checks set auto_paused_at = v_now, pause_id = v_pause where id = k.id;
    if v_pause is not null then
      perform public.board_event(k.card_id, 'paused', jsonb_build_object('task', (select item_text from public.board_checklist_items where id = k.item_id), 'note', v_note));
      insert into public.notifications (user_email, kind, title, body, link, card_id, dedupe_key)
      values (k.user_email, 'timer_auto_paused', 'Timer paused: ' || left(k.task_text, 120),
              'Your timer was paused automatically from ' || public.hfx_clock(v_at) || ' because nobody answered "Still working?". '
              || 'If you were still working, correct the paused time on My Timers.',
              '/timers?pause=' || v_pause, k.card_id, 'timer_paused:' || k.id)
      on conflict do nothing;
      update public.notifications set read_at = coalesce(read_at, v_now) where dedupe_key = 'timer_check:' || k.id;
      v_paused := v_paused + 1;
    end if;
  end loop;

  -- 3. New questions.
  for r in select t.* from tk_running t
            where t.runner is not null
              and not exists (select 1 from public.timer_checks c where c.card_id = t.card_id and c.item_id is not distinct from t.item_id
                                 and c.answered_at is null and c.auto_paused_at is null and c.closed_at is null)
              -- paused a moment ago by the step above
              and not exists (select 1 from public.board_time_pauses o where o.card_id = t.card_id and o.item_id is not distinct from t.item_id and o.resumed_at is null) loop
    rr := public.timer_rules_for(r.runner);
    continue when coalesce((rr ->> 'exempt')::boolean, false);
    continue when not exists (select 1 from public.allowed_users where email = r.runner);
    v_reason := null;

    -- the shift ended while it was running (today's end, or yesterday's before today's)
    if coalesce((rr ->> 'shift_check')::boolean, true) then
      v_cand := public.hfx_at(v_day, rr ->> 'shift_end');
      if v_now < v_cand then v_cand := public.hfx_at(v_day - 1, rr ->> 'shift_end'); end if;
      if r.running_since < v_cand and not exists (
           select 1 from public.timer_checks c where c.card_id = r.card_id and c.item_id is not distinct from r.item_id
              and c.reason = 'shift_end' and c.reason_at = v_cand) then
        v_reason := 'shift_end'; v_at := v_cand;
      end if;
    end if;

    -- running through lunch (working days only)
    if v_reason is null and coalesce((rr ->> 'lunch_check')::boolean, true) and public.is_working_day(v_day) then
      v_cand := public.hfx_at(v_day, rr ->> 'lunch_start');
      if v_now >= v_cand and v_now < public.hfx_at(v_day, rr ->> 'lunch_end') and r.running_since < v_cand
         and not exists (select 1 from public.timer_checks c where c.card_id = r.card_id and c.item_id is not distinct from r.item_id
                            and c.reason = 'lunch' and c.reason_at = v_cand) then
        v_reason := 'lunch'; v_at := v_cand;
      end if;
    end if;

    -- no activity in the app for a while
    if v_reason is null and coalesce((rr ->> 'idle_check')::boolean, true) then
      select last_active_at into v_last from public.user_activity where user_email = r.runner;
      v_cand := greatest(coalesce(v_last, r.running_since), r.running_since);
      if v_now - v_cand >= make_interval(mins => coalesce((rr ->> 'idle_minutes')::int, 120))
         and not exists (select 1 from public.timer_checks c where c.card_id = r.card_id and c.item_id is not distinct from r.item_id
                            and c.reason = 'idle' and c.reason_at >= v_cand) then
        v_reason := 'idle'; v_at := v_cand;
      end if;
    end if;

    continue when v_reason is null;
    v_check := null;
    v_text := coalesce(r.task || ' (' || r.card_title || ')', r.card_title);
    insert into public.timer_checks (user_email, card_id, item_id, reason, reason_at, task_text, answer_by)
    values (r.runner, r.card_id, r.item_id, v_reason, v_at, left(v_text, 300),
            v_now + make_interval(mins => coalesce((rr ->> 'answer_minutes')::int, 15)))
    on conflict do nothing
    returning id into v_check;
    continue when v_check is null;
    insert into public.notifications (user_email, kind, title, body, link, card_id, dedupe_key)
    values (r.runner, 'timer_check', 'Still working on ' || left(v_text, 120) || '?',
            case v_reason when 'shift_end' then 'Your timer is still running after the end of your shift (' || public.hfx_clock(v_at) || ').'
                          when 'lunch' then 'Your timer is running through lunch (from ' || public.hfx_clock(v_at) || ').'
                          else 'Your timer is running without activity in the app (since ' || public.hfx_clock(v_at) || ').' end
            || ' If you do not answer within ' || coalesce((rr ->> 'answer_minutes')::int, 15)
            || ' minutes, it will be paused automatically (from ' || public.hfx_clock(v_at) || ').',
            '/timers?check=' || v_check, r.card_id, 'timer_check:' || v_check)
    on conflict do nothing;
    v_asked := v_asked + 1;
  end loop;

  return jsonb_build_object('asked', v_asked, 'paused', v_paused, 'closed', v_closed);
end;
$$;

-- The person answers "Still working on …?".
create or replace function public.answer_timer_check(p_check uuid, p_answer text, p_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  k       public.timer_checks;
  v_since timestamptz;
  v_at    timestamptz;
  v_pause uuid;
begin
  perform public.require_perm('timers', 'view');
  select * into k from public.timer_checks where id = p_check and user_email = public.current_user_email() for update;
  if k.id is null then
    raise exception 'That question could not be found.' using errcode = 'P0002';
  end if;
  update public.notifications set read_at = coalesce(read_at, now()) where dedupe_key = 'timer_check:' || k.id and user_email = k.user_email;
  if k.auto_paused_at is not null then
    raise exception 'This timer was already paused automatically. If you were still working, correct the paused time below.' using errcode = '55000';
  end if;
  if k.answered_at is not null or k.closed_at is not null then
    return jsonb_build_object('answer', coalesce(k.answer, 'closed'));
  end if;
  perform public.touch_activity();
  if p_answer = 'still_working' then
    update public.timer_checks set answered_at = now(), answer = 'still_working' where id = k.id;
    return jsonb_build_object('answer', 'still_working');
  elsif p_answer = 'paused' then
    select running_since into v_since from public.timers_running(k.user_email) t where t.card_id = k.card_id and t.item_id is not distinct from k.item_id;
    if v_since is null then
      update public.timer_checks set closed_at = now() where id = k.id;
      return jsonb_build_object('answer', 'closed');
    end if;
    v_at := coalesce(p_at, now());
    if v_at < v_since or v_at > now() then
      raise exception 'Choose a time between % and now.', public.hfx_clock(v_since) using errcode = '22023';
    end if;
    insert into public.board_time_pauses (card_id, item_id, paused_at, paused_by, paused_by_name, note, runner_email, auto_reason, check_id)
    values (k.card_id, k.item_id, v_at, k.user_email, public.current_user_name(),
            'Paused after "Still working?"' || case when p_at is null then '' else ' (stopped at ' || public.hfx_clock(v_at) || ')' end,
            k.user_email, 'answered', k.id)
    returning id into v_pause;
    perform public.board_event(k.card_id, 'paused', jsonb_build_object('task', (select item_text from public.board_checklist_items where id = k.item_id),
                                                                       'note', 'Paused after "Still working?"'));
    update public.timer_checks set answered_at = now(), answer = 'paused', pause_id = v_pause where id = k.id;
    return jsonb_build_object('answer', 'paused', 'pause_id', v_pause);
  end if;
  raise exception 'Unknown answer.' using errcode = '22023';
end;
$$;

-- Open questions and the last day's automatic pauses, for the top bar and My Timers.
create or replace function public.my_timer_checks()
returns table (id uuid, card_id uuid, item_id uuid, reason text, reason_at timestamptz, task_text text, asked_at timestamptz,
               answer_by timestamptz, answered_at timestamptz, answer text, auto_paused_at timestamptz, pause_id uuid, open boolean)
language sql
stable
security definer
set search_path = public
as $$
  select c.id, c.card_id, c.item_id, c.reason, c.reason_at, c.task_text, c.asked_at, c.answer_by, c.answered_at, c.answer,
         c.auto_paused_at, c.pause_id, (c.answered_at is null and c.auto_paused_at is null and c.closed_at is null)
    from public.timer_checks c
   where c.user_email = public.current_user_email() and public.has_perm('timers', 'view')
     and ((c.answered_at is null and c.auto_paused_at is null and c.closed_at is null) or c.asked_at > now() - interval '7 days')
   order by c.asked_at desc
   limit 50;
$$;

-- ===========================================================================
-- 5. Correcting paused time
-- ===========================================================================
create table public.timer_pause_changes (
  id              uuid primary key default gen_random_uuid(),
  pause_id        uuid,
  card_id         uuid not null references public.board_cards (id) on delete cascade,
  item_id         uuid references public.board_checklist_items (id) on delete cascade,
  runner_email    text references public.allowed_users (email) on update cascade on delete set null,
  action          text not null check (action in ('changed', 'removed', 'added')),
  old_paused_at   timestamptz,
  old_resumed_at  timestamptz,
  new_paused_at   timestamptz,
  new_resumed_at  timestamptz,
  note            text not null check (char_length(btrim(note)) between 3 and 500),
  changed_by      text,
  changed_by_name text,
  changed_at      timestamptz not null default now()
);
create index timer_pause_changes_runner_idx on public.timer_pause_changes (runner_email, changed_at desc);
alter table public.timer_pause_changes enable row level security;
revoke insert, update, delete on public.timer_pause_changes from authenticated;
revoke all on public.timer_pause_changes from anon;

-- May the signed-in person correct someone else's timers? (`timers.correct`, or their manager)
create or replace function public.timer_can_manage(p_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select p_email is not null and (
         public.has_perm('timers.correct', 'edit')
      or exists (select 1 from public.employees e where e.user_email = p_email and not e.archived and public.ts_is_manager_of(e.id)));
$$;

-- May the signed-in person see someone else's timers? (`timers.team`, or correct them)
create or replace function public.timer_can_see(p_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select p_email = public.current_user_email() or public.has_perm('timers.team', 'view') or public.timer_can_manage(p_email);
$$;

create or replace function public.timer_can_correct(p_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select (p_email = public.current_user_email() and public.has_perm('timers', 'edit')) or public.timer_can_manage(p_email);
$$;

create policy "Own or managed timer changes" on public.timer_pause_changes for select to authenticated
  using ((select public.timer_can_see(runner_email)));

-- People whose timers I may see and correct (me first).
create or replace function public.timer_people()
returns table (email text, name text, own boolean)
language sql
stable
security definer
set search_path = public
as $$
  select a.email, a.name, a.email = public.current_user_email()
    from public.allowed_users a
   where public.has_perm('timers', 'view')
     and public.timer_can_see(a.email)
   order by a.email <> public.current_user_email(), a.name;
$$;

-- Pauses of one person's timers in a date range (Halifax dates).
create or replace function public.timer_pauses(p_email text, p_from date, p_to date)
returns table (id uuid, card_id uuid, item_id uuid, board_id uuid, board_name text, card_title text, task text,
               paused_at timestamptz, resumed_at timestamptz, note text, auto_reason text, paused_by_name text,
               resumed_by_name text, timer_started_at timestamptz, timer_finished_at timestamptz, changes integer, can_correct boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.require_perm('timers', 'view');
  if not public.timer_can_see(p_email) then
    raise exception 'You can only see your own timers or those of people you manage.' using errcode = '42501';
  end if;
  return query
  select p.id, p.card_id, p.item_id, c.board_id, b.name, c.title, i.item_text, p.paused_at, p.resumed_at, p.note, p.auto_reason,
         p.paused_by_name, p.resumed_by_name, s.started_at, s.finished_at,
         (select count(*)::int from public.timer_pause_changes x where x.pause_id = p.id),
         public.timer_can_correct(p_email)
    from public.board_time_pauses p
    join public.board_cards c on c.id = p.card_id
    join public.boards b on b.id = c.board_id
    left join public.board_checklist_items i on i.id = p.item_id
    cross join lateral public.timer_state(p.card_id, p.item_id) s
   where p.runner_email = p_email
     and p.paused_at < ((p_to + 1)::timestamp at time zone 'America/Halifax')
     and coalesce(p.resumed_at, now()) > (p_from::timestamp at time zone 'America/Halifax')
     and p.paused_at >= s.started_at
   order by p.paused_at desc;
end;
$$;

-- Daily time of one person, per timer (My Timers, "Time This Week").
create or replace function public.timer_time(p_email text, p_from date, p_to date)
returns table (day date, card_id uuid, item_id uuid, board_name text, card_title text, task text, hours numeric)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.require_perm('timers', 'view');
  if not public.timer_can_see(p_email) then
    raise exception 'You can only see your own timers or those of people you manage.' using errcode = '42501';
  end if;
  return query
  select h.day, h.card_id, h.item_id, b.name, c.title, i.item_text, h.hours
    from public.timer_hours_by_day(p_from, p_to, p_email) h
    join public.board_cards c on c.id = h.card_id
    join public.boards b on b.id = c.board_id
    left join public.board_checklist_items i on i.id = h.item_id
   where h.hours > 0
   order by h.day, b.name, c.title;
end;
$$;

create or replace function public.timer_pause_overlaps(p_card uuid, p_item uuid, p_from timestamptz, p_to timestamptz, p_except uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.board_time_pauses z
                  where z.card_id = p_card and z.item_id is not distinct from p_item and z.id is distinct from p_except
                    and z.paused_at < coalesce(p_to, 'infinity'::timestamptz) and coalesce(z.resumed_at, 'infinity'::timestamptz) > p_from);
$$;

create or replace function public.timer_correction_notify(p_runner text, p_card uuid, p_text text)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.notifications (user_email, kind, title, body, link, card_id)
  select p_runner, 'timer_corrected', 'Paused time corrected', p_text, '/timers', p_card
   where p_runner is not null and p_runner is distinct from public.current_user_email();
$$;

-- Change or remove a pause. Times are checked against the timer and the other pauses.
create or replace function public.correct_timer_pause(p_pause uuid, p_paused_at timestamptz, p_resumed_at timestamptz,
                                                      p_note text, p_remove boolean default false)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  z  public.board_time_pauses;
  s  record;
  v_note text := btrim(coalesce(p_note, ''));
begin
  perform public.require_perm('timers', 'view');
  select * into z from public.board_time_pauses where id = p_pause for update;
  if z.id is null then
    raise exception 'That pause could not be found.' using errcode = 'P0002';
  end if;
  if not public.timer_can_correct(z.runner_email) then
    raise exception 'You can correct only your own timers, or those of people you manage.' using errcode = '42501';
  end if;
  if char_length(v_note) < 3 then
    raise exception 'Add a note that says why the paused time is corrected.' using errcode = '22023';
  end if;
  select * into s from public.timer_state(z.card_id, z.item_id);
  if coalesce(p_remove, false) then
    delete from public.board_time_pauses where id = z.id;
    insert into public.timer_pause_changes (pause_id, card_id, item_id, runner_email, action, old_paused_at, old_resumed_at, note, changed_by, changed_by_name)
    values (z.id, z.card_id, z.item_id, z.runner_email, 'removed', z.paused_at, z.resumed_at, left(v_note, 500), public.current_user_email(), public.current_user_name());
    perform public.board_event(z.card_id, 'pause_corrected', jsonb_build_object('task', s.task, 'removed', true, 'note', left(v_note, 500)));
    perform public.timer_correction_notify(z.runner_email, z.card_id,
      public.current_user_name() || ' removed a pause of ' || coalesce(s.task, s.card_title) || ' (' || public.hfx_clock(z.paused_at) || '). Note: ' || left(v_note, 300));
    return;
  end if;
  if p_paused_at is null or p_paused_at < s.started_at then
    raise exception 'The pause cannot start before the timer was started (%).', public.hfx_clock(s.started_at) using errcode = '22023';
  end if;
  if p_paused_at > now() then
    raise exception 'The pause cannot start in the future.' using errcode = '22023';
  end if;
  if p_resumed_at is null and z.resumed_at is not null then
    raise exception 'Enter when the work started again.' using errcode = '22023';
  end if;
  if p_resumed_at is not null and (p_resumed_at <= p_paused_at or p_resumed_at > coalesce(s.finished_at, now())) then
    raise exception 'The work must start again after the pause and before %.',
      case when s.finished_at is null then 'now' else 'the timer finished (' || public.hfx_clock(s.finished_at) || ')' end using errcode = '22023';
  end if;
  if public.timer_pause_overlaps(z.card_id, z.item_id, p_paused_at, p_resumed_at, z.id) then
    raise exception 'These times overlap another pause of the same timer.' using errcode = '22023';
  end if;
  update public.board_time_pauses set paused_at = p_paused_at, resumed_at = p_resumed_at,
         resumed_by_name = case when p_resumed_at is null then null else coalesce(resumed_by_name, public.current_user_name()) end
   where id = z.id;
  insert into public.timer_pause_changes (pause_id, card_id, item_id, runner_email, action, old_paused_at, old_resumed_at,
                                          new_paused_at, new_resumed_at, note, changed_by, changed_by_name)
  values (z.id, z.card_id, z.item_id, z.runner_email, 'changed', z.paused_at, z.resumed_at, p_paused_at, p_resumed_at,
          left(v_note, 500), public.current_user_email(), public.current_user_name());
  perform public.board_event(z.card_id, 'pause_corrected', jsonb_build_object('task', s.task, 'note', left(v_note, 500)));
  perform public.timer_correction_notify(z.runner_email, z.card_id,
    public.current_user_name() || ' corrected a pause of ' || coalesce(s.task, s.card_title) || ' to ' || public.hfx_clock(p_paused_at)
    || coalesce(' – ' || public.hfx_clock(p_resumed_at), ' (still paused)') || '; note: ' || left(v_note, 300));
end;
$$;

-- Add a pause afterwards ("I forgot to pause from 12:00 to 12:30").
create or replace function public.add_timer_pause(p_card uuid, p_item uuid, p_from timestamptz, p_to timestamptz, p_note text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  s  record;
  v_runner text;
  v_id uuid;
  v_note text := btrim(coalesce(p_note, ''));
begin
  perform public.require_perm('timers', 'view');
  select * into s from public.timer_state(p_card, p_item);
  if s.started_at is null then
    raise exception 'That timer was never started.' using errcode = '22023';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'The pause must end after it starts.' using errcode = '22023';
  end if;
  if p_from < s.started_at or p_to > coalesce(s.finished_at, now()) then
    raise exception 'The pause must be within the time the timer ran.' using errcode = '22023';
  end if;
  select g.runner into v_runner from public.timer_segments(p_from, p_to) g
   where g.card_id = p_card and g.item_id is not distinct from p_item and g.seg_from <= p_from and g.seg_to >= p_to limit 1;
  if v_runner is null then
    raise exception 'The timer was not running for that whole time (it overlaps a pause).' using errcode = '22023';
  end if;
  if not public.timer_can_correct(v_runner) then
    raise exception 'You can correct only your own timers, or those of people you manage.' using errcode = '42501';
  end if;
  if char_length(v_note) < 3 then
    raise exception 'Add a note that says why the pause is added.' using errcode = '22023';
  end if;
  insert into public.board_time_pauses (card_id, item_id, paused_at, paused_by, paused_by_name, note, runner_email, auto_reason,
                                        resumed_at, resumed_by, resumed_by_name)
  values (p_card, p_item, p_from, public.current_user_email(), public.current_user_name(), left(v_note, 500), v_runner, 'added',
          p_to, v_runner, public.current_user_name())
  returning id into v_id;
  insert into public.timer_pause_changes (pause_id, card_id, item_id, runner_email, action, new_paused_at, new_resumed_at, note, changed_by, changed_by_name)
  values (v_id, p_card, p_item, v_runner, 'added', p_from, p_to, left(v_note, 500), public.current_user_email(), public.current_user_name());
  perform public.board_event(p_card, 'pause_corrected', jsonb_build_object('task', s.task, 'added', true, 'note', left(v_note, 500)));
  perform public.timer_correction_notify(v_runner, p_card,
    public.current_user_name() || ' added a pause to ' || coalesce(s.task, s.card_title) || ' (' || public.hfx_clock(p_from) || ' – '
    || public.hfx_clock(p_to) || '). Note: ' || left(v_note, 300));
  return v_id;
end;
$$;

create or replace function public.timer_pause_history(p_email text, p_limit integer default 100)
returns setof public.timer_pause_changes
language sql
stable
security definer
set search_path = public
as $$
  select * from public.timer_pause_changes
   where runner_email = p_email and public.timer_can_see(p_email)
     and public.has_perm('timers', 'view')
   order by changed_at desc limit least(greatest(p_limit, 1), 500);
$$;

-- ===========================================================================
-- 6. Weekly plan
-- ===========================================================================
create or replace function public.monday_of(p date)
returns date
language sql
immutable
as $$
  select p - (extract(isodow from p)::int - 1);
$$;

create table public.week_plan_items (
  id           uuid primary key default gen_random_uuid(),
  user_email   text not null references public.allowed_users (email) on update cascade on delete cascade,
  week_start   date not null check (extract(isodow from week_start) = 1),
  day          date,
  card_id      uuid references public.board_cards (id) on delete cascade,
  item_id      uuid references public.board_checklist_items (id) on delete cascade,
  title        text not null check (char_length(btrim(title)) between 1 and 200),
  est_hours    numeric(5,2) check (est_hours is null or est_hours between 0 and 24),
  sort_order   integer not null default 0,
  done_at      timestamptz,
  carried_from uuid references public.week_plan_items (id) on delete set null,
  carried_to   uuid,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check (day is null or day between week_start and week_start + 6),
  check (item_id is null or card_id is not null)
);
create unique index week_plan_items_one_place on public.week_plan_items
  (user_email, week_start, coalesce(day, '1900-01-01'::date), card_id, coalesce(item_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where card_id is not null;
create index week_plan_items_week_idx on public.week_plan_items (user_email, week_start);
alter table public.week_plan_items enable row level security;

-- May the signed-in person see this person's plan? (own with `plan`; `plan.team`; or their manager)
create or replace function public.plan_can_see(p_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.has_perm('plan', 'view') and (
         p_email = public.current_user_email()
      or public.has_perm('plan.team', 'view')
      or exists (select 1 from public.employees e where e.user_email = p_email and not e.archived and public.ts_is_manager_of(e.id)));
$$;
create policy "Own plan, team plans" on public.week_plan_items for select to authenticated
  using ((select public.plan_can_see(user_email)));
revoke insert, update, delete on public.week_plan_items from authenticated;
revoke all on public.week_plan_items from anon;

-- People whose plans I may open (me first).
create or replace function public.plan_people()
returns table (email text, name text, own boolean)
language sql
stable
security definer
set search_path = public
as $$
  select a.email, a.name, a.email = public.current_user_email()
    from public.allowed_users a
   where public.plan_can_see(a.email)
   order by a.email <> public.current_user_email(), a.name;
$$;

-- My open cards and tasks to plan: cards I am on, tasks given to me.
create or replace function public.plan_candidates()
returns table (card_id uuid, item_id uuid, card_title text, task text, board_id uuid, board_name text, due_date date,
               started boolean, running boolean)
language sql
stable
security definer
set search_path = public
as $$
  with me as (select public.current_user_email() as e)
  select c.id, null::uuid, c.title, null::text, b.id, b.name, c.due_date, c.started_at is not null,
         exists (select 1 from public.timers_running(me.e) r where r.card_id = c.id and r.item_id is null)
    from me
    join public.board_card_assignees a on a.user_email = me.e
    join public.board_cards c on c.id = a.card_id and not c.archived and c.finished_at is null
    join public.boards b on b.id = c.board_id and not b.archived and b.closed_at is null
   where public.has_perm('plan', 'view') and public.board_access_of(b.id, me.e) >= 1
  union all
  select c.id, i.id, c.title, i.item_text, b.id, b.name, i.due_date, i.started_at is not null,
         exists (select 1 from public.timers_running(me.e) r where r.card_id = c.id and r.item_id = i.id)
    from me
    join public.board_checklist_items i on i.assignee_email = me.e and i.finished_at is null
    join public.board_checklists l on l.id = i.checklist_id
    join public.board_cards c on c.id = l.card_id and not c.archived
    join public.boards b on b.id = c.board_id and not b.archived and b.closed_at is null
   where public.has_perm('plan', 'view') and public.board_access_of(b.id, me.e) >= 1;
$$;

create or replace function public.save_plan_item(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me    text := public.current_user_email();
  v_id    uuid := nullif(p ->> 'id', '')::uuid;
  v_old   public.week_plan_items;
  v_day   date;
  v_week  date;
  v_card  uuid;
  v_item  uuid;
  v_title text;
  v_est   numeric;
  v_board uuid;
begin
  perform public.require_perm('plan.edit', 'edit');
  if v_id is not null then
    select * into v_old from public.week_plan_items where id = v_id and user_email = v_me for update;
    if v_old.id is null then
      raise exception 'That plan item could not be found.' using errcode = 'P0002';
    end if;
  end if;
  v_day  := case when p ? 'day' then nullif(p ->> 'day', '')::date else v_old.day end;
  v_week := public.monday_of(coalesce(v_day, nullif(p ->> 'week_start', '')::date, v_old.week_start));
  if v_week is null then
    raise exception 'Choose the week.' using errcode = '22023';
  end if;
  v_card := case when v_id is null then nullif(p ->> 'card_id', '')::uuid else v_old.card_id end;
  v_item := case when v_id is null then nullif(p ->> 'item_id', '')::uuid else v_old.item_id end;
  v_est  := case when p ? 'est_hours' then nullif(p ->> 'est_hours', '')::numeric else v_old.est_hours end;
  if v_est is not null and (v_est < 0 or v_est > 24) then
    raise exception 'Estimated hours must be between 0 and 24.' using errcode = '22023';
  end if;
  if v_card is not null then
    v_board := public.board_of_card(v_card);
    if v_board is null or public.board_access_of(v_board, v_me) < 1 then
      raise exception 'You cannot open that card.' using errcode = '42501';
    end if;
    if v_item is not null and not exists (select 1 from public.board_checklist_items i join public.board_checklists l on l.id = i.checklist_id
                                           where i.id = v_item and l.card_id = v_card) then
      raise exception 'That task is not on the card.' using errcode = '22023';
    end if;
  end if;
  v_title := btrim(coalesce(nullif(p ->> 'title', ''), v_old.title,
             (select item_text from public.board_checklist_items where id = v_item),
             (select title from public.board_cards where id = v_card), ''));
  if v_title = '' then
    raise exception 'Enter what you plan to do.' using errcode = '22023';
  end if;
  begin
    if v_id is null then
      insert into public.week_plan_items (user_email, week_start, day, card_id, item_id, title, est_hours, sort_order)
      values (v_me, v_week, v_day, v_card, v_item, left(v_title, 200), v_est,
              coalesce((p ->> 'sort_order')::int,
                       (select coalesce(max(sort_order), 0) + 1 from public.week_plan_items
                         where user_email = v_me and week_start = v_week and day is not distinct from v_day)))
      returning id into v_id;
    else
      update public.week_plan_items set week_start = v_week, day = v_day, title = left(v_title, 200), est_hours = v_est,
             sort_order = coalesce((p ->> 'sort_order')::int, sort_order), updated_at = now()
       where id = v_id;
    end if;
  exception when unique_violation then
    raise exception 'This is already planned for that day.' using errcode = '23505';
  end;
  return v_id;
end;
$$;

create or replace function public.remove_plan_item(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('plan.edit', 'edit');
  delete from public.week_plan_items where id = p_id and user_email = public.current_user_email();
end;
$$;

create or replace function public.reorder_plan_items(p_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('plan.edit', 'edit');
  update public.week_plan_items w set sort_order = x.n, updated_at = now()
    from unnest(p_ids) with ordinality as x(id, n)
   where w.id = x.id and w.user_email = public.current_user_email();
end;
$$;

-- Items without a card are marked done by hand; card items follow their card / task.
create or replace function public.set_plan_item_done(p_id uuid, p_done boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('plan.edit', 'edit');
  update public.week_plan_items set done_at = case when p_done then now() else null end, updated_at = now()
   where id = p_id and user_email = public.current_user_email() and card_id is null;
end;
$$;

-- The plan of one week: items with their hours, days planned / actual, and time on things not planned.
create or replace function public.week_plan(p_week date, p_email text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_email text := coalesce(lower(nullif(p_email, '')), public.current_user_email());
  v_mon   date := public.monday_of(p_week);
  v_out   jsonb;
begin
  if not public.plan_can_see(v_email) then
    raise exception 'You can see only your own plan, or the plans of people you manage.' using errcode = '42501';
  end if;
  with h as (
    select * from public.timer_hours_by_day(v_mon, v_mon + 6, v_email)
  ), it as (
    select w.*, c.board_id, b.name as board_name, c.title as card_title, i.item_text as task,
           coalesce(i.due_date, case when w.item_id is null then c.due_date end) as due_date,
           case when w.card_id is null then w.done_at is not null
                when w.item_id is null then c.finished_at is not null else i.finished_at is not null end as done,
           case when w.card_id is null then w.done_at when w.item_id is null then c.finished_at else i.finished_at end as finished_at,
           (c.id is not null and public.board_level(c.board_id) >= 1) as can_open
      from public.week_plan_items w
      left join public.board_cards c on c.id = w.card_id
      left join public.boards b on b.id = c.board_id
      left join public.board_checklist_items i on i.id = w.item_id
     where w.user_email = v_email and w.week_start = v_mon
  ), it2 as (
    select it.*,
           case when it.card_id is null then null
                when it.day is not null then coalesce((select sum(h.hours) from h where h.day = it.day and h.card_id = it.card_id and h.item_id is not distinct from it.item_id), 0)
                else coalesce((select sum(h.hours) from h where h.card_id = it.card_id and h.item_id is not distinct from it.item_id
                                  and not exists (select 1 from it o where o.day = h.day and o.card_id = it.card_id and o.item_id is not distinct from it.item_id)), 0)
           end as actual
      from it
  )
  select jsonb_build_object(
    'week_start', v_mon,
    'email', v_email,
    'name', (select name from public.allowed_users where email = v_email),
    'own', v_email = public.current_user_email(),
    'items', coalesce((select jsonb_agg(jsonb_build_object(
               'id', id, 'day', day, 'card_id', card_id, 'item_id', item_id, 'title', title, 'est_hours', est_hours,
               'sort_order', sort_order, 'board_id', case when can_open then board_id end, 'board_name', case when can_open then board_name end,
               'card_title', case when can_open then card_title end, 'task', case when can_open then task end, 'due_date', due_date,
               'done', done, 'finished_at', finished_at, 'carried_from', carried_from, 'carried_to', carried_to, 'actual', actual)
               order by day nulls first, sort_order, created_at) from it2), '[]'::jsonb),
    'days', (select jsonb_agg(jsonb_build_object(
               'date', d::date,
               'planned', coalesce((select sum(est_hours) from it where it.day = d::date), 0),
               'actual', coalesce((select sum(hours) from h where h.day = d::date), 0)) order by d)
               from generate_series(v_mon, v_mon + 6, interval '1 day') d),
    'unscheduled_planned', coalesce((select sum(est_hours) from it where day is null), 0),
    'other', coalesce((select jsonb_agg(jsonb_build_object('card_id', x.card_id, 'item_id', x.item_id, 'card_title', x.card_title,
               'task', x.task, 'board_name', x.board_name, 'hours', x.hours) order by x.hours desc)
               from (select h.card_id, h.item_id, c.title as card_title, i.item_text as task, b.name as board_name, sum(h.hours) as hours
                       from h
                       join public.board_cards c on c.id = h.card_id
                       join public.boards b on b.id = c.board_id and public.board_level(b.id) >= 1
                       left join public.board_checklist_items i on i.id = h.item_id
                      where not exists (select 1 from it where it.card_id = h.card_id and it.item_id is not distinct from h.item_id)
                      group by 1, 2, 3, 4, 5) x where x.hours > 0), '[]'::jsonb)
  ) into v_out;
  return v_out;
end;
$$;

-- Carry the unfinished items of a week into the next week ("Not Scheduled Yet").
create or replace function public.carry_week_plan(p_week date)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me   text := public.current_user_email();
  v_mon  date := public.monday_of(p_week);
  v_plan jsonb;
  r      jsonb;
  v_new  uuid;
  v_n    integer := 0;
  v_est  numeric;
begin
  perform public.require_perm('plan.edit', 'edit');
  v_plan := public.week_plan(v_mon, v_me);
  for r in select x from jsonb_array_elements(v_plan -> 'items') x
            where not (x ->> 'done')::boolean and x ->> 'carried_to' is null loop
    -- a card item whose card is gone or closed is not carried
    continue when r ->> 'card_id' is not null and r ->> 'card_title' is null;
    v_est := case when r ->> 'est_hours' is null then null
                  else nullif(greatest(round((r ->> 'est_hours')::numeric - coalesce((r ->> 'actual')::numeric, 0), 2), 0), 0) end;
    v_new := null;
    insert into public.week_plan_items (user_email, week_start, day, card_id, item_id, title, est_hours, sort_order, carried_from)
    values (v_me, v_mon + 7, null, nullif(r ->> 'card_id', '')::uuid, nullif(r ->> 'item_id', '')::uuid, r ->> 'title',
            coalesce(v_est, case when r ->> 'actual' is null or (r ->> 'actual')::numeric = 0 then (r ->> 'est_hours')::numeric end),
            v_n, (r ->> 'id')::uuid)
    on conflict do nothing
    returning id into v_new;
    if v_new is not null then
      update public.week_plan_items set carried_to = v_new, updated_at = now() where id = (r ->> 'id')::uuid;
      v_n := v_n + 1;
    end if;
  end loop;
  return v_n;
end;
$$;

-- ===========================================================================
-- 7. Budgets and subscriptions (Admin → Budgets)
-- ===========================================================================
create or replace function public.budget_categories()
returns jsonb
language sql
immutable
as $$
  select '[{"key": "revenue", "label": "Payments received (revenue)"},
           {"key": "freight", "label": "Shipping costs (freight out)"},
           {"key": "incoming_freight", "label": "Incoming freight"},
           {"key": "subscriptions", "label": "Subscriptions"},
           {"key": "payroll", "label": "Payroll"}]'::jsonb;
$$;

create table public.budgets (
  year            integer not null check (year between 2000 and 2100),
  category        text not null check (category in ('revenue', 'freight', 'incoming_freight', 'subscriptions', 'payroll')),
  amount_cad      numeric(14,2) not null check (amount_cad >= 0),
  notes           text check (notes is null or char_length(notes) <= 300),
  updated_by_name text,
  updated_at      timestamptz not null default now(),
  primary key (year, category)
);
alter table public.budgets enable row level security;
create policy "Finance and budget admins" on public.budgets for select to authenticated
  using ((select public.can_admin('budgets')) or (select public.has_perm('finance', 'view')));
revoke insert, update, delete on public.budgets from authenticated;
revoke all on public.budgets from anon;

create or replace function public.save_budget(p_year integer, p_category text, p_amount numeric, p_notes text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old numeric;
begin
  perform public.require_admin_area('budgets');
  if not exists (select 1 from jsonb_array_elements(public.budget_categories()) c where c ->> 'key' = p_category) then
    raise exception 'Unknown budget.' using errcode = '22023';
  end if;
  select amount_cad into v_old from public.budgets where year = p_year and category = p_category;
  if p_amount is null then
    delete from public.budgets where year = p_year and category = p_category;
  else
    if p_amount < 0 then
      raise exception 'A budget cannot be negative.' using errcode = '22023';
    end if;
    insert into public.budgets (year, category, amount_cad, notes, updated_by_name)
    values (p_year, p_category, round(p_amount, 2), nullif(btrim(coalesce(p_notes, '')), ''), public.current_user_name())
    on conflict (year, category) do update set amount_cad = excluded.amount_cad, notes = excluded.notes,
      updated_by_name = excluded.updated_by_name, updated_at = now();
  end if;
  perform public.log_admin_action('budgets', p_year || ':' || p_category, null,
    jsonb_build_object('year', p_year, 'category', p_category, 'old', v_old, 'new', p_amount));
end;
$$;

create table public.subscriptions (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(btrim(name)) between 1 and 120),
  vendor      text check (vendor is null or char_length(vendor) <= 120),
  amount      numeric(12,2) not null check (amount >= 0),
  currency    text not null default 'CAD' check (currency in ('CAD', 'USD')),
  period      text not null default 'month' check (period in ('week', 'month', 'quarter', 'year')),
  start_date  date not null,
  end_date    date,
  notes       text check (notes is null or char_length(notes) <= 500),
  archived    boolean not null default false,
  archived_at timestamptz,
  archived_by text,
  created_by_name text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check (end_date is null or end_date >= start_date)
);
create trigger subscriptions_archived before insert or update of archived on public.subscriptions
  for each row execute function public.set_archived_info();
alter table public.subscriptions enable row level security;
create policy "Finance and budget admins" on public.subscriptions for select to authenticated
  using ((select public.can_admin('budgets')) or (select public.has_perm('finance', 'view')));
revoke insert, update, delete on public.subscriptions from authenticated;
revoke all on public.subscriptions from anon;

create or replace function public.save_subscription(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid := nullif(p ->> 'id', '')::uuid;
begin
  perform public.require_admin_area('budgets');
  if btrim(coalesce(p ->> 'name', '')) = '' then
    raise exception 'Enter the name of the subscription.' using errcode = '22023';
  end if;
  if nullif(p ->> 'start_date', '') is null then
    raise exception 'Enter the date the subscription started.' using errcode = '22023';
  end if;
  if v_id is null then
    insert into public.subscriptions (name, vendor, amount, currency, period, start_date, end_date, notes, created_by_name)
    values (btrim(p ->> 'name'), nullif(btrim(coalesce(p ->> 'vendor', '')), ''), coalesce((p ->> 'amount')::numeric, 0),
            coalesce(nullif(p ->> 'currency', ''), 'CAD'), coalesce(nullif(p ->> 'period', ''), 'month'),
            (p ->> 'start_date')::date, nullif(p ->> 'end_date', '')::date, nullif(btrim(coalesce(p ->> 'notes', '')), ''),
            public.current_user_name())
    returning id into v_id;
  else
    update public.subscriptions set name = btrim(p ->> 'name'), vendor = nullif(btrim(coalesce(p ->> 'vendor', '')), ''),
           amount = coalesce((p ->> 'amount')::numeric, 0), currency = coalesce(nullif(p ->> 'currency', ''), 'CAD'),
           period = coalesce(nullif(p ->> 'period', ''), 'month'), start_date = (p ->> 'start_date')::date,
           end_date = nullif(p ->> 'end_date', '')::date, notes = nullif(btrim(coalesce(p ->> 'notes', '')), ''), updated_at = now()
     where id = v_id;
    if not found then
      raise exception 'That subscription could not be found.' using errcode = 'P0002';
    end if;
  end if;
  perform public.log_admin_action('subscriptions', v_id::text, null, p);
  return v_id;
end;
$$;

create or replace function public.archive_subscription(p_id uuid, p_archived boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('budgets');
  update public.subscriptions set archived = p_archived, updated_at = now() where id = p_id;
  perform public.log_admin_action('subscriptions', p_id::text, null, jsonb_build_object('archived', p_archived));
end;
$$;

-- USD → CAD with the rate of Admin → Freight Settings.
create or replace function public.rpt_rate()
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(nullif(public.freight_settings() ->> 'exchange_rate', '')::numeric, 1.35);
$$;

create or replace function public.rpt_cad(p_amount numeric, p_currency text)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select round(coalesce(p_amount, 0) * case when p_currency = 'USD' then public.rpt_rate() else 1 end, 2);
$$;

-- Subscriptions spread over the days they run (CAD).
create or replace function public.subscription_cost(p_from date, p_to date)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(round(sum(public.rpt_cad(s.amount, s.currency)
            / case s.period when 'week' then 7.0 when 'month' then 365.0 / 12 when 'quarter' then 365.0 / 4 else 365.0 end
            * greatest(least(p_to, coalesce(s.end_date, p_to)) - greatest(p_from, s.start_date) + 1, 0)), 2), 0)
    from public.subscriptions s
   where not s.archived and s.start_date <= p_to and coalesce(s.end_date, p_to) >= p_from;
$$;

-- The share of the yearly budgets that falls in a period (null when no budget is set).
create or replace function public.budget_for(p_category text, p_from date, p_to date)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select round(sum(b.amount_cad * (least(p_to, make_date(b.year, 12, 31)) - greatest(p_from, make_date(b.year, 1, 1)) + 1)
                   / (make_date(b.year, 12, 31) - make_date(b.year, 1, 1) + 1)::numeric), 2)
    from public.budgets b
   where b.category = p_category and b.year between extract(year from p_from)::int and extract(year from p_to)::int;
$$;

-- ===========================================================================
-- 8. Report building blocks (weekly summary and custom reports use the same ones)
-- ===========================================================================
-- Every block is worked out AS THE SIGNED-IN PERSON (has_perm, board access,
-- timesheet visibility), so it never holds something they may not see.
create or replace function public.report_block_defs()
returns jsonb
language sql
immutable
as $$
  select '[
    {"key": "work_done", "title": "Work Completed", "group": "My Work", "perms": ["boards"],
     "description": "Cards and tasks you finished."},
    {"key": "time_spent", "title": "Time Spent", "group": "My Work", "perms": ["boards.card.timing"],
     "description": "Hours on your card and task timers, by day and by card."},
    {"key": "plan_vs_actual", "title": "Planned and Actual Hours", "group": "My Work", "perms": ["plan"],
     "description": "Your weekly plan against the hours on your timers, and what is not finished."},
    {"key": "coming_up", "title": "Coming Up", "group": "My Work", "perms": ["boards"],
     "description": "The 7 days after the period: your cards and tasks due, your plan, ship dates, holidays and events."},
    {"key": "my_hours", "title": "My Timesheet Hours", "group": "My Work", "perms": ["timesheets.mine"],
     "description": "Your hours from the timesheet, week by week."},
    {"key": "team_time", "title": "Time by Person", "group": "Team", "perms": ["timers.team"],
     "description": "Hours on card and task timers per person, and what each finished."},
    {"key": "orders_new", "title": "New Orders", "group": "Orders", "perms": ["orders.list"],
     "description": "Orders created in the period."},
    {"key": "orders_shipped", "title": "Orders Shipped", "group": "Orders", "perms": ["orders.list"],
     "description": "Orders shipped in the period, with days late or early against the first promised date."},
    {"key": "crating", "title": "Crating", "group": "Orders", "perms": ["reports.crating"],
     "description": "Crates made, plywood sheets and crating hours."},
    {"key": "payments_received", "title": "Payments Received", "group": "Money", "perms": ["finance"],
     "description": "Payments received, in each currency and in CAD, compared with earlier periods."},
    {"key": "payments_expected", "title": "Payments Expected", "group": "Money", "perms": ["finance"],
     "description": "Payments due in the period and in the period after it, and what is overdue now."},
    {"key": "spending", "title": "Money Spent", "group": "Money", "perms": ["finance"],
     "description": "Freight, incoming freight, subscriptions and payroll, against earlier periods and the budgets."},
    {"key": "payroll", "title": "Payroll", "group": "Money", "perms": ["finance", "payroll.pay"],
     "description": "Paid hours and labour cost by department, against the payroll budget."},
    {"key": "profit_loss", "title": "Profit and Loss", "group": "Money", "perms": ["finance"],
     "description": "Payments received less money spent, with the margin, against earlier periods."},
    {"key": "budget", "title": "Budgets This Year", "group": "Money", "perms": ["finance"],
     "description": "Each budget for the year, what was planned to date and what was received or spent."}
  ]'::jsonb;
$$;

create or replace function public.report_block_allowed(p_key text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select bool_and(public.has_perm(k, 'view'))
                     from jsonb_array_elements(public.report_block_defs()) d, jsonb_array_elements_text(d -> 'perms') k
                    where d ->> 'key' = p_key), false);
$$;

create or replace function public.report_catalog()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(d || jsonb_build_object('allowed', public.report_block_allowed(d ->> 'key'))), '[]'::jsonb)
    from jsonb_array_elements(public.report_block_defs()) d;
$$;

-- Small helpers for building blocks.
create or replace function public.rpt_cols(variadic p text[])
returns jsonb
language sql
immutable
as $$
  select coalesce(jsonb_agg(jsonb_build_object('label', split_part(x, ':', 1), 'type', coalesce(nullif(split_part(x, ':', 2), ''), 'text')) order by n), '[]'::jsonb)
    from unnest(p) with ordinality as t(x, n);
$$;

create or replace function public.rpt_table(p_title text, p_cols jsonb, p_rows jsonb, p_total jsonb default null, p_empty text default 'Nothing in this period.')
returns jsonb
language sql
immutable
as $$
  select jsonb_build_object('title', p_title, 'columns', p_cols, 'rows', coalesce(p_rows, '[]'::jsonb), 'total', p_total, 'empty', p_empty);
$$;

create or replace function public.rpt_val(p_label text, p_value anyelement, p_type text default 'number')
returns jsonb
language sql
immutable
as $$
  select jsonb_build_object('label', p_label, 'value', to_jsonb(p_value), 'type', p_type);
$$;

create or replace function public.rpt_ts(p date)
returns timestamptz
language sql
immutable
as $$
  select p::timestamp at time zone 'America/Halifax';
$$;

create or replace function public.rpt_customer(p_customer uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(nullif(btrim(company), ''), name) from public.customers where id = p_customer;
$$;

create or replace function public.rpt_stage(p_stage text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select value ->> p_stage from public.app_settings where key = 'stage_labels'), p_stage);
$$;

-- The period before, and the same period a year earlier (same weekdays when whole weeks).
create or replace function public.rpt_prev(p_from date, p_to date)
returns daterange
language sql
immutable
as $$
  select daterange(p_from - (p_to - p_from + 1), p_from - 1, '[]');
$$;

create or replace function public.rpt_last_year(p_from date, p_to date)
returns daterange
language sql
immutable
as $$
  select case when (p_to - p_from + 1) % 7 = 0 then daterange(p_from - 364, p_to - 364, '[]')
              else daterange((p_from - interval '1 year')::date, (p_to - interval '1 year')::date, '[]') end;
$$;

-- Money figures of a period, in CAD. Payroll only with payroll.pay (else null).
create or replace function public.rpt_money(p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_payroll numeric;
begin
  if public.has_perm('payroll.pay', 'view') then
    select coalesce(round(sum(cost_total), 2), 0) into v_payroll from public.labour_cost_weeks(p_from, p_to);
  end if;
  return jsonb_build_object(
    'revenue', (select coalesce(sum(public.rpt_cad(p.received_amount, o.currency)), 0)
                  from public.payments p join public.orders o on o.id = p.order_id and not o.archived
                 where p.received_date between p_from and p_to and coalesce(p.received_amount, 0) > 0),
    'freight', (select coalesce(sum(freight_subtotal_cad), 0) from public.freight_breakdowns
                 where not archived and ship_date between p_from and p_to),
    'incoming_freight', (select coalesce(sum(freight_cad), 0) from public.incoming_shipments
                          where not archived and received_on between p_from and p_to),
    'subscriptions', public.subscription_cost(p_from, p_to),
    'payroll', v_payroll);
end;
$$;

create or replace function public.rpt_spent(p jsonb)
returns numeric
language sql
immutable
as $$
  select coalesce((p ->> 'freight')::numeric, 0) + coalesce((p ->> 'incoming_freight')::numeric, 0)
       + coalesce((p ->> 'subscriptions')::numeric, 0) + coalesce((p ->> 'payroll')::numeric, 0);
$$;

create or replace function public.rpt_block(p_key text, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me    text := public.current_user_email();
  f       timestamptz := public.rpt_ts(p_from);
  t       timestamptz := public.rpt_ts(p_to + 1);
  v_len   integer := p_to - p_from + 1;
  v_prev  daterange := public.rpt_prev(p_from, p_to);
  v_ly    daterange := public.rpt_last_year(p_from, p_to);
  v_n1    date := p_to + 1;
  v_n2    date := p_to + 7;
  v_m     jsonb; v_mp jsonb; v_ml jsonb;
  v_rows  jsonb; v_rows2 jsonb; v_rows3 jsonb; v_rows4 jsonb; v_rows5 jsonb;
  v_sum   jsonb := '[]'::jsonb;
  v_tabs  jsonb := '[]'::jsonb;
  v_notes jsonb := '[]'::jsonb;
  v_a numeric; v_b numeric; v_c numeric; v_d numeric;
  v_i integer; v_j integer;
  v_emp uuid;
begin
  case p_key
  when 'work_done' then
    with x as (
      select c.finished_at, b.name as board, c.title as card, null::text as task
        from public.board_cards c join public.boards b on b.id = c.board_id
       where c.finished_by = v_me and c.finished_at >= f and c.finished_at < t and not c.archived and public.board_level(b.id) >= 1
      union all
      select i.finished_at, b.name, c.title, i.item_text
        from public.board_checklist_items i
        join public.board_checklists l on l.id = i.checklist_id
        join public.board_cards c on c.id = l.card_id and not c.archived
        join public.boards b on b.id = c.board_id
       where i.finished_by = v_me and i.finished_at >= f and i.finished_at < t and public.board_level(b.id) >= 1)
    select count(*) filter (where task is null), count(*) filter (where task is not null),
           (select jsonb_agg(jsonb_build_array((y.finished_at at time zone 'America/Halifax')::date, y.board, y.card, y.task) order by y.finished_at)
              from (select * from x order by finished_at limit 200) y)
      into v_i, v_j, v_rows from x;
    v_sum := jsonb_build_array(public.rpt_val('Cards completed', v_i), public.rpt_val('Tasks completed', v_j));
    v_tabs := jsonb_build_array(public.rpt_table('Completed', public.rpt_cols('Date:date', 'Board', 'Card', 'Task'), v_rows, null,
                                                 'Nothing was completed in this period.'));

  when 'time_spent' then
    with h as (
      select h.*, b.name as board, c.title as card, i.item_text as task
        from public.timer_hours_by_day(p_from, p_to, v_me) h
        join public.board_cards c on c.id = h.card_id
        join public.boards b on b.id = c.board_id and public.board_level(b.id) >= 1
        left join public.board_checklist_items i on i.id = h.item_id)
    select coalesce(sum(hours), 0),
           (select jsonb_agg(jsonb_build_array(d, hrs) order by d) from (select day as d, sum(hours) as hrs from h group by day having sum(hours) > 0) z),
           (select jsonb_agg(jsonb_build_array(board, card, task, hrs) order by hrs desc)
              from (select board, card, task, sum(hours) as hrs from h group by board, card, task having sum(hours) > 0 order by 4 desc limit 50) z)
      into v_a, v_rows, v_rows2 from h;
    v_sum := jsonb_build_array(public.rpt_val('Hours on timers', v_a, 'hours'));
    v_tabs := jsonb_build_array(
      public.rpt_table('By day', public.rpt_cols('Date:date', 'Hours:hours'), v_rows, jsonb_build_array('Total', v_a), 'No time on timers in this period.'),
      public.rpt_table('By card', public.rpt_cols('Board', 'Card', 'Task', 'Hours:hours'), v_rows2, null, 'No time on timers in this period.'));

  when 'plan_vs_actual' then
    with h as (select day, sum(hours) as hrs from public.timer_hours_by_day(p_from, p_to, v_me) group by day),
         w as (select * from public.week_plan_items where user_email = v_me
                  and week_start between public.monday_of(p_from) and p_to)
    select (select jsonb_agg(jsonb_build_array(d::date, pl, ac, ac - pl) order by d)
              from (select d, coalesce((select sum(est_hours) from w where w.day = d::date), 0) as pl,
                           coalesce((select hrs from h where h.day = d::date), 0) as ac
                      from generate_series(p_from, p_to, interval '1 day') d) z where pl > 0 or ac > 0),
           coalesce((select sum(est_hours) from w where w.day between p_from and p_to or (w.day is null and w.week_start >= public.monday_of(p_from))), 0),
           coalesce((select sum(hrs) from h), 0)
      into v_rows, v_a, v_b;
    with w as (select w.*, case when w.card_id is null then w.done_at is not null
                                 when w.item_id is null then c.finished_at is not null else i.finished_at is not null end as done
                 from public.week_plan_items w
                 left join public.board_cards c on c.id = w.card_id
                 left join public.board_checklist_items i on i.id = w.item_id
                where w.user_email = v_me and w.week_start between public.monday_of(p_from) and p_to
                  and (w.day is null or w.day between p_from and p_to))
    select count(*) filter (where done), count(*),
           (select jsonb_agg(jsonb_build_array(z.week_start, z.day, z.title, z.est_hours) order by z.week_start, z.day nulls first)
              from (select * from w where not done and carried_to is null limit 100) z)
      into v_i, v_j, v_rows2 from w;
    v_sum := jsonb_build_array(public.rpt_val('Planned', v_a, 'hours'), public.rpt_val('Actual (timers)', v_b, 'hours'),
                               public.rpt_val('Plan items completed', v_i || ' of ' || v_j, 'text'));
    v_tabs := jsonb_build_array(
      public.rpt_table('By day', public.rpt_cols('Date:date', 'Planned:hours', 'Actual:hours', 'Difference:hours'), v_rows,
                       jsonb_build_array('Total', (select coalesce(sum((r ->> 1)::numeric), 0) from jsonb_array_elements(coalesce(v_rows, '[]')) r), v_b,
                                         v_b - (select coalesce(sum((r ->> 1)::numeric), 0) from jsonb_array_elements(coalesce(v_rows, '[]')) r)),
                       'Nothing was planned or timed in this period.'),
      public.rpt_table('Not finished', public.rpt_cols('Week of:date', 'Day:date', 'Item', 'Estimated:hours'), v_rows2, null,
                       'Every planned item is finished or carried to the next week.'));

  when 'coming_up' then
    select jsonb_agg(jsonb_build_array(z.due, z.board, z.card, z.task) order by z.due, z.card) into v_rows from (
      select c.due_date as due, b.name as board, c.title as card, null::text as task
        from public.board_card_assignees a
        join public.board_cards c on c.id = a.card_id and not c.archived and c.finished_at is null and c.due_date between v_n1 and v_n2
        join public.boards b on b.id = c.board_id and not b.archived and b.closed_at is null
       where a.user_email = v_me and public.board_level(b.id) >= 1
      union all
      select i.due_date, b.name, c.title, i.item_text
        from public.board_checklist_items i
        join public.board_checklists l on l.id = i.checklist_id
        join public.board_cards c on c.id = l.card_id and not c.archived
        join public.boards b on b.id = c.board_id and not b.archived and b.closed_at is null
       where i.assignee_email = v_me and i.finished_at is null and i.due_date between v_n1 and v_n2 and public.board_level(b.id) >= 1
      limit 100) z;
    v_tabs := jsonb_build_array(public.rpt_table('Cards and tasks due', public.rpt_cols('Due:date', 'Board', 'Card', 'Task'), v_rows, null,
                                                 'Nothing of yours is due.'));
    if public.has_perm('plan', 'view') then
      select jsonb_agg(jsonb_build_array(w.day, w.title, w.est_hours) order by w.day nulls first, w.sort_order) into v_rows2
        from public.week_plan_items w
       where w.user_email = v_me and w.week_start between public.monday_of(v_n1) and v_n2
         and (w.day between v_n1 and v_n2 or w.day is null);
      v_tabs := v_tabs || jsonb_build_array(public.rpt_table('My plan', public.rpt_cols('Day:date', 'Item', 'Estimated:hours'), v_rows2, null,
                                                             'Nothing is planned yet.'));
    end if;
    if public.has_perm('orders.list', 'view') then
      select jsonb_agg(jsonb_build_array(o.expected_ship_date, o.order_code, public.rpt_customer(o.customer_id), public.rpt_stage(o.stage))
                       order by o.expected_ship_date, o.order_number) into v_rows3
        from public.orders o
       where not o.archived and o.expected_ship_date between v_n1 and v_n2 and o.actual_ship_date is null
         and o.stage not in ('Shipped', 'Cancelled', 'Quote');
      v_tabs := v_tabs || jsonb_build_array(public.rpt_table('Orders expected to ship', public.rpt_cols('Ship date:date', 'Order', 'Customer', 'Stage'),
                                                             v_rows3, null, 'No orders are expected to ship.'));
    end if;
    select jsonb_agg(jsonb_build_array(h.start_date, h.name) order by h.start_date) into v_rows4
      from public.company_holidays h where not h.hidden and h.start_date <= v_n2 and h.end_date >= v_n1;
    if v_rows4 is not null then
      v_tabs := v_tabs || jsonb_build_array(public.rpt_table('Company holidays', public.rpt_cols('Date:date', 'Holiday'), v_rows4));
    end if;
    if public.has_perm('notices.events', 'view') then
      select jsonb_agg(jsonb_build_array(e.start_date, e.title, e.location) order by e.start_date, e.starts_at) into v_rows5
        from public.company_events e
       where not e.archived and e.start_date <= v_n2 and coalesce(e.end_date, e.start_date) >= v_n1 and public.event_is_for(e.id, v_me);
      if v_rows5 is not null then
        v_tabs := v_tabs || jsonb_build_array(public.rpt_table('Events', public.rpt_cols('Date:date', 'Event', 'Location'), v_rows5));
      end if;
    end if;
    v_notes := jsonb_build_array('For ' || to_char(v_n1, 'Dy, Mon FMDD') || ' – ' || to_char(v_n2, 'Dy, Mon FMDD') || '.');

  when 'my_hours' then
    v_emp := public.my_employee_id();
    if v_emp is null then
      v_notes := jsonb_build_array('You are not set up as an employee, so there are no timesheet hours.');
    else
      select jsonb_agg(jsonb_build_array(r.week_start, r.worked, r.overtime, r.banked_used, r.vacation, r.sick, r.stat,
                                         case r.status when 'approved' then 'Approved' else 'Not approved' end) order by r.week_start),
             coalesce(sum(r.worked), 0)
        into v_rows, v_a
        from public.timesheet_week_rows(p_from, p_to, v_emp) r;
      v_sum := jsonb_build_array(public.rpt_val('Hours worked', v_a, 'hours'));
      v_tabs := jsonb_build_array(public.rpt_table('By pay week', public.rpt_cols('Week of:date', 'Worked:hours', 'Overtime:hours', 'Banked used:hours',
                                  'Vacation:hours', 'Sick:hours', 'Stat holiday:hours', 'Status'), v_rows, null, 'No hours entered for these weeks.'));
    end if;

  when 'team_time' then
    with h as (select runner, sum(hours) as hrs from public.timer_hours_by_day(p_from, p_to, null) where runner is not null group by runner),
         d as (select finished_by as who, count(*) as n from public.board_cards where finished_at >= f and finished_at < t and not archived group by 1
               union all
               select finished_by, count(*) from public.board_checklist_items where finished_at >= f and finished_at < t group by 1)
    select jsonb_agg(jsonb_build_array(a.name, coalesce(h.hrs, 0), coalesce((select sum(n) from d where d.who = a.email), 0)) order by coalesce(h.hrs, 0) desc, a.name),
           coalesce(sum(h.hrs), 0)
      into v_rows, v_a
      from public.allowed_users a left join h on h.runner = a.email
     where coalesce(h.hrs, 0) > 0 or exists (select 1 from d where d.who = a.email);
    v_sum := jsonb_build_array(public.rpt_val('Hours on timers', v_a, 'hours'));
    v_tabs := jsonb_build_array(public.rpt_table('By person', public.rpt_cols('Person', 'Hours:hours', 'Cards and tasks completed:number'), v_rows,
                                                 jsonb_build_array('Total', v_a, null), 'No time on timers in this period.'));

  when 'orders_new' then
    select count(*), jsonb_agg(jsonb_build_array((o.created_at at time zone 'America/Halifax')::date, o.order_code, public.rpt_customer(o.customer_id),
                                                 public.rpt_stage(o.stage),
                                                 (select count(*) from public.order_machines m where m.order_id = o.id and not m.archived),
                                                 o.expected_ship_date) order by o.created_at)
      into v_i, v_rows
      from public.orders o where not o.archived and o.created_at >= f and o.created_at < t;
    select count(*) into v_j from public.orders o where not o.archived and o.created_at >= public.rpt_ts(lower(v_prev)) and o.created_at < public.rpt_ts(upper(v_prev));
    v_sum := jsonb_build_array(public.rpt_val('New orders', v_i), public.rpt_val('Previous period', v_j));
    v_tabs := jsonb_build_array(public.rpt_table('Orders', public.rpt_cols('Created:date', 'Order', 'Customer', 'Stage', 'Machines:number', 'Expected ship:date'),
                                                 v_rows, null, 'No new orders in this period.'));

  when 'orders_shipped' then
    select count(*), count(*) filter (where o.actual_ship_date <= coalesce(o.original_ship_date, o.expected_ship_date)),
           round(avg(o.actual_ship_date - coalesce(o.original_ship_date, o.expected_ship_date)), 1),
           jsonb_agg(jsonb_build_array(o.actual_ship_date, o.order_code, public.rpt_customer(o.customer_id),
                                       coalesce(o.original_ship_date, o.expected_ship_date),
                                       o.actual_ship_date - coalesce(o.original_ship_date, o.expected_ship_date)) order by o.actual_ship_date)
      into v_i, v_j, v_a, v_rows
      from public.orders o where not o.archived and o.actual_ship_date between p_from and p_to;
    v_sum := jsonb_build_array(public.rpt_val('Orders shipped', v_i), public.rpt_val('On time or early', v_j),
                               public.rpt_val('Average days late (negative = early)', v_a));
    v_tabs := jsonb_build_array(public.rpt_table('Shipped', public.rpt_cols('Shipped:date', 'Order', 'Customer', 'First promised:date', 'Days late:number'),
                                                 v_rows, null, 'No orders shipped in this period.'));

  when 'crating' then
    select count(*), coalesce(sum(plywood_sheets), 0), coalesce(sum(build_hours), 0) into v_i, v_a, v_b
      from public.crate_report where crated_on between p_from and p_to;
    select jsonb_agg(jsonb_build_array(z.order_code, z.customer, z.n, z.sheets, z.hrs) order by z.order_number) into v_rows
      from (select order_code, order_number, coalesce(nullif(customer_company, ''), customer_name) as customer, count(*) as n,
                   coalesce(sum(plywood_sheets), 0) as sheets, coalesce(sum(build_hours), 0) as hrs
              from public.crate_report where crated_on between p_from and p_to group by 1, 2, 3) z;
    v_sum := jsonb_build_array(public.rpt_val('Crates made', v_i), public.rpt_val('Plywood sheets', v_a), public.rpt_val('Crating hours', v_b, 'hours'));
    v_tabs := jsonb_build_array(public.rpt_table('By order', public.rpt_cols('Order', 'Customer', 'Crates:number', 'Plywood sheets:number', 'Hours:hours'),
                                                 v_rows, jsonb_build_array('Total', null, v_i, v_a, v_b), 'No crates were made in this period.'));

  when 'payments_received' then
    v_m := public.rpt_money(p_from, p_to); v_mp := public.rpt_money(lower(v_prev), upper(v_prev) - 1); v_ml := public.rpt_money(lower(v_ly), upper(v_ly) - 1);
    select jsonb_agg(jsonb_build_array(p.received_date, o.order_code, public.rpt_customer(o.customer_id), p.payment_type, p.received_amount, o.currency,
                                       public.rpt_cad(p.received_amount, o.currency)) order by p.received_date, o.order_number),
           count(*)
      into v_rows, v_i
      from public.payments p join public.orders o on o.id = p.order_id and not o.archived
     where p.received_date between p_from and p_to and coalesce(p.received_amount, 0) > 0;
    select jsonb_agg(jsonb_build_array(cur, amt) order by cur) into v_rows2
      from (select o.currency as cur, sum(p.received_amount) as amt from public.payments p join public.orders o on o.id = p.order_id and not o.archived
             where p.received_date between p_from and p_to and coalesce(p.received_amount, 0) > 0 group by 1) z;
    v_sum := jsonb_build_array(public.rpt_val('Received (CAD)', (v_m ->> 'revenue')::numeric, 'money'), public.rpt_val('Payments', v_i),
                               public.rpt_val('Previous period (CAD)', (v_mp ->> 'revenue')::numeric, 'money'),
                               public.rpt_val('Same period last year (CAD)', (v_ml ->> 'revenue')::numeric, 'money'));
    v_tabs := jsonb_build_array(
      public.rpt_table('Payments', public.rpt_cols('Received:date', 'Order', 'Customer', 'Payment', 'Amount:money', 'Currency', 'In CAD:money'), v_rows,
                       jsonb_build_array('Total', null, null, null, null, null, (v_m ->> 'revenue')::numeric), 'No payments were received in this period.'),
      public.rpt_table('By currency', public.rpt_cols('Currency', 'Amount:money'), v_rows2, null, 'No payments were received in this period.'));
    v_notes := jsonb_build_array('USD is converted at ' || public.rpt_rate() || ' (Admin → Freight Settings). Part payments count on the date of the last payment received.');

  when 'payments_expected' then
    select jsonb_agg(jsonb_build_array(p.due_date, o.order_code, public.rpt_customer(o.customer_id), p.payment_type,
                                       greatest(p.amount - coalesce(p.received_amount, 0), 0), o.currency,
                                       public.rpt_cad(greatest(p.amount - coalesce(p.received_amount, 0), 0), o.currency)) order by p.due_date, o.order_number),
           coalesce(sum(public.rpt_cad(greatest(p.amount - coalesce(p.received_amount, 0), 0), o.currency)), 0)
      into v_rows, v_a
      from public.payments p join public.orders o on o.id = p.order_id and not o.archived and o.stage <> 'Cancelled'
     where p.due_date between p_from and p_to and p.amount - coalesce(p.received_amount, 0) > 0;
    select jsonb_agg(jsonb_build_array(p.due_date, o.order_code, public.rpt_customer(o.customer_id), p.payment_type,
                                       greatest(p.amount - coalesce(p.received_amount, 0), 0), o.currency,
                                       public.rpt_cad(greatest(p.amount - coalesce(p.received_amount, 0), 0), o.currency)) order by p.due_date, o.order_number),
           coalesce(sum(public.rpt_cad(greatest(p.amount - coalesce(p.received_amount, 0), 0), o.currency)), 0)
      into v_rows2, v_b
      from public.payments p join public.orders o on o.id = p.order_id and not o.archived and o.stage <> 'Cancelled'
     where p.due_date between p_to + 1 and p_to + v_len and p.amount - coalesce(p.received_amount, 0) > 0;
    select coalesce(sum(public.rpt_cad(greatest(p.amount - coalesce(p.received_amount, 0), 0), o.currency)), 0), count(*) into v_c, v_i
      from public.payments p join public.orders o on o.id = p.order_id and not o.archived and o.stage <> 'Cancelled'
     where p.due_date < (now() at time zone 'America/Halifax')::date and p.amount - coalesce(p.received_amount, 0) > 0;
    v_sum := jsonb_build_array(public.rpt_val('Due in this period (CAD)', v_a, 'money'),
                               public.rpt_val('Due in the next ' || v_len || ' days (CAD)', v_b, 'money'),
                               public.rpt_val('Overdue now (CAD)', v_c, 'money'), public.rpt_val('Overdue payments', v_i));
    v_tabs := jsonb_build_array(
      public.rpt_table('Due in this period', public.rpt_cols('Due:date', 'Order', 'Customer', 'Payment', 'Remaining:money', 'Currency', 'In CAD:money'),
                       v_rows, jsonb_build_array('Total', null, null, null, null, null, v_a), 'No payments are due in this period.'),
      public.rpt_table('Due in the next ' || v_len || ' days', public.rpt_cols('Due:date', 'Order', 'Customer', 'Payment', 'Remaining:money', 'Currency', 'In CAD:money'),
                       v_rows2, jsonb_build_array('Total', null, null, null, null, null, v_b), 'No payments are due in the next period.'));
    v_notes := jsonb_build_array('USD is converted at ' || public.rpt_rate() || ' (Admin → Freight Settings).');

  when 'spending' then
    v_m := public.rpt_money(p_from, p_to); v_mp := public.rpt_money(lower(v_prev), upper(v_prev) - 1); v_ml := public.rpt_money(lower(v_ly), upper(v_ly) - 1);
    select jsonb_agg(jsonb_build_array(c ->> 'label', (v_m ->> (c ->> 'key'))::numeric, (v_mp ->> (c ->> 'key'))::numeric, (v_ml ->> (c ->> 'key'))::numeric,
                                       public.budget_for(c ->> 'key', p_from, p_to),
                                       (v_m ->> (c ->> 'key'))::numeric - public.budget_for(c ->> 'key', p_from, p_to)) order by n)
      into v_rows
      from jsonb_array_elements(public.budget_categories()) with ordinality as x(c, n)
     where c ->> 'key' <> 'revenue' and v_m ->> (c ->> 'key') is not null;
    v_a := public.rpt_spent(v_m);
    v_sum := jsonb_build_array(public.rpt_val('Spent (CAD)', v_a, 'money'), public.rpt_val('Previous period (CAD)', public.rpt_spent(v_mp), 'money'),
                               public.rpt_val('Same period last year (CAD)', public.rpt_spent(v_ml), 'money'));
    select sum(public.budget_for(c ->> 'key', p_from, p_to)) into v_b
      from jsonb_array_elements(public.budget_categories()) c where c ->> 'key' <> 'revenue' and v_m ->> (c ->> 'key') is not null;
    v_tabs := jsonb_build_array(public.rpt_table('By kind', public.rpt_cols('Spending', 'This period:money', 'Previous period:money', 'Same period last year:money',
                                                                             'Budget:money', 'Over (+) or under (−) budget:money'), v_rows,
                                                 jsonb_build_array('Total', v_a, public.rpt_spent(v_mp), public.rpt_spent(v_ml), v_b, case when v_b is null then null else v_a - v_b end)));
    v_notes := jsonb_build_array('Freight out = cost breakdowns by ship date (freight, insurance, broker and handling). Incoming freight = shipping, broker, taxes and customs of incoming shipments. Subscriptions are spread over the days they run.')
            || case when v_m ->> 'payroll' is null then jsonb_build_array('Payroll is left out: it needs the permission to see pay rates and labour cost.') else '[]'::jsonb end;

  when 'payroll' then
    select coalesce(round(sum(cost_total), 2), 0), coalesce(sum(paid_regular + paid_overtime + vacation + sick + stat), 0),
           coalesce(sum(paid_overtime), 0), count(distinct employee_id)
      into v_a, v_b, v_c, v_i
      from public.labour_cost_weeks(p_from, p_to);
    select jsonb_agg(jsonb_build_array(z.dept, z.people, z.hrs, z.ot, z.cost) order by z.dept) into v_rows
      from (select coalesce(department_name, 'No department') as dept, count(distinct employee_id) as people,
                   sum(paid_regular + paid_overtime + vacation + sick + stat) as hrs, sum(paid_overtime) as ot, round(sum(cost_total), 2) as cost
              from public.labour_cost_weeks(p_from, p_to) group by 1) z;
    select coalesce(round(sum(cost_total), 2), 0) into v_c from public.labour_cost_weeks(lower(v_prev), upper(v_prev) - 1);
    select coalesce(round(sum(cost_total), 2), 0) into v_d from public.labour_cost_weeks(lower(v_ly), upper(v_ly) - 1);
    v_sum := jsonb_build_array(public.rpt_val('Labour cost (CAD)', v_a, 'money'), public.rpt_val('Paid hours', v_b, 'hours'),
                               public.rpt_val('People', v_i), public.rpt_val('Previous period (CAD)', v_c, 'money'),
                               public.rpt_val('Same period last year (CAD)', v_d, 'money'),
                               public.rpt_val('Payroll budget for the period (CAD)', public.budget_for('payroll', p_from, p_to), 'money'));
    v_tabs := jsonb_build_array(public.rpt_table('By department', public.rpt_cols('Department', 'People:number', 'Paid hours:hours', 'Overtime:hours', 'Cost:money'),
                                                 v_rows, jsonb_build_array('Total', v_i, v_b, (select coalesce(sum((r ->> 3)::numeric), 0) from jsonb_array_elements(coalesce(v_rows, '[]')) r), v_a),
                                                 'No timesheet weeks in this period.'));
    v_notes := jsonb_build_array('Pay weeks count in the period they start in. Includes vacation, sick and stat holiday pay and the employer cost set in Admin → Payroll Settings.');

  when 'profit_loss' then
    v_m := public.rpt_money(p_from, p_to); v_mp := public.rpt_money(lower(v_prev), upper(v_prev) - 1); v_ml := public.rpt_money(lower(v_ly), upper(v_ly) - 1);
    select jsonb_agg(jsonb_build_array(lbl, rev, sp, rev - sp, case when rev > 0 then round((rev - sp) / rev * 100, 1) end) order by n) into v_rows
      from (values ('This period', (v_m ->> 'revenue')::numeric, public.rpt_spent(v_m), 1),
                   ('Previous period', (v_mp ->> 'revenue')::numeric, public.rpt_spent(v_mp), 2),
                   ('Same period last year', (v_ml ->> 'revenue')::numeric, public.rpt_spent(v_ml), 3)) v(lbl, rev, sp, n);
    v_a := (v_m ->> 'revenue')::numeric - public.rpt_spent(v_m);
    v_sum := jsonb_build_array(public.rpt_val(case when v_a < 0 then 'Loss (CAD)' else 'Profit (CAD)' end, v_a, 'money'),
                               public.rpt_val('Margin', case when (v_m ->> 'revenue')::numeric > 0 then round(v_a / (v_m ->> 'revenue')::numeric * 100, 1) end, 'percent'));
    v_tabs := jsonb_build_array(public.rpt_table('Compared', public.rpt_cols('Period', 'Received:money', 'Spent:money', 'Profit or loss:money', 'Margin:percent'), v_rows));
    v_notes := jsonb_build_array('Worked out from the data in the app: payments received less freight out, incoming freight, subscriptions'
                                 || case when v_m ->> 'payroll' is null then ' (payroll left out: it needs the permission to see pay rates)' else ' and payroll' end
                                 || '. Machine parts and other costs are not in the app, so this is not a full accounting profit.');

  when 'budget' then
    v_i := extract(year from p_to)::int;
    v_m := public.rpt_money(make_date(v_i, 1, 1), p_to);
    select jsonb_agg(jsonb_build_array(c ->> 'label', b.amount_cad, public.budget_for(b.category, make_date(v_i, 1, 1), p_to),
                                       (v_m ->> b.category)::numeric, (v_m ->> b.category)::numeric - public.budget_for(b.category, make_date(v_i, 1, 1), p_to),
                                       case when b.amount_cad > 0 then round((v_m ->> b.category)::numeric / b.amount_cad * 100, 1) end) order by n)
      into v_rows
      from jsonb_array_elements(public.budget_categories()) with ordinality as x(c, n)
      join public.budgets b on b.year = v_i and b.category = c ->> 'key'
     where v_m ->> b.category is not null;
    v_tabs := jsonb_build_array(public.rpt_table(v_i || ' up to ' || to_char(p_to, 'Mon FMDD'),
                                                 public.rpt_cols('Budget', 'For the year:money', 'Planned to date:money', 'Actual to date:money',
                                                                 'Difference:money', 'Used of the year:percent'), v_rows, null,
                                                 'No budgets are set for ' || v_i || ' (Admin → Budgets).'));
  else
    return null;
  end case;
  return jsonb_build_object('summary', v_sum, 'tables', v_tabs, 'notes', v_notes);
end;
$$;

-- One block for the signed-in person (or "denied" when they may not see it).
create or replace function public.report_block(p_key text, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  d jsonb;
  b jsonb;
begin
  select x into d from jsonb_array_elements(public.report_block_defs()) x where x ->> 'key' = p_key;
  if d is null then
    return null;
  end if;
  d := jsonb_build_object('key', p_key, 'title', d ->> 'title', 'group', d ->> 'group', 'from', p_from, 'to', p_to);
  if not public.report_block_allowed(p_key) then
    return d || jsonb_build_object('denied', true);
  end if;
  b := public.rpt_block(p_key, p_from, p_to);
  return d || coalesce(b, '{}'::jsonb);
end;
$$;

create or replace function public.report_build(p_blocks text[], p_from date, p_to date)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(public.report_block(k, p_from, p_to) order by n) filter (where public.report_block(k, p_from, p_to) is not null), '[]'::jsonb)
    from unnest(p_blocks) with ordinality as x(k, n);
$$;

-- Custom reports (Reports → Custom Reports).
create or replace function public.run_report(p_blocks text[], p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.require_perm('reports.custom', 'view');
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'Choose a start date on or before the end date.' using errcode = '22023';
  end if;
  if p_to - p_from > 3700 then
    raise exception 'Choose a period of at most ten years.' using errcode = '22023';
  end if;
  if coalesce(array_length(p_blocks, 1), 0) = 0 then
    raise exception 'Choose at least one part for the report.' using errcode = '22023';
  end if;
  return public.report_build(p_blocks[1:30], p_from, p_to);
end;
$$;

-- Plain text of a block (summary emails).
create or replace function public.rpt_fmt(v jsonb, p_type text)
returns text
language sql
immutable
as $$
  select case
    when v is null or v = 'null'::jsonb then '–'
    when p_type = 'money' then case when (v #>> '{}')::numeric < 0 then '-' else '' end
                               || to_char(abs((v #>> '{}')::numeric), 'FM$999,999,999,990.00')
    when p_type = 'hours' then trim(to_char((v #>> '{}')::numeric, 'FM999,990.0')) || ' h'
    when p_type = 'percent' then trim(to_char((v #>> '{}')::numeric, 'FM9,990.0')) || '%'
    when p_type = 'date' then to_char((v #>> '{}')::date, 'Dy, Mon FMDD')
    else v #>> '{}' end;
$$;

create or replace function public.report_text(b jsonb)
returns text
language plpgsql
immutable
as $$
declare
  v_out text;
  s jsonb; tb jsonb; r jsonb;
  v_line text;
  i integer;
  v_n integer;
begin
  v_out := upper(b ->> 'title');
  if coalesce((b ->> 'denied')::boolean, false) then
    return v_out || E'\n  You do not have access to this part.';
  end if;
  for s in select x from jsonb_array_elements(coalesce(b -> 'summary', '[]')) x loop
    v_out := v_out || E'\n  ' || (s ->> 'label') || ': ' || public.rpt_fmt(s -> 'value', s ->> 'type');
  end loop;
  for tb in select x from jsonb_array_elements(coalesce(b -> 'tables', '[]')) x loop
    v_n := jsonb_array_length(coalesce(tb -> 'rows', '[]'));
    v_out := v_out || E'\n  ' || (tb ->> 'title') || ':';
    if v_n = 0 then
      v_out := v_out || E'\n    ' || coalesce(tb ->> 'empty', 'Nothing in this period.');
      continue;
    end if;
    for r in select x from jsonb_array_elements(tb -> 'rows') x limit 25 loop
      v_line := null;
      for i in 0 .. jsonb_array_length(r) - 1 loop
        continue when r -> i is null or r -> i = 'null'::jsonb or r ->> i = '';
        v_line := coalesce(v_line || ' · ', '') || public.rpt_fmt(r -> i, tb -> 'columns' -> i ->> 'type');
      end loop;
      v_out := v_out || E'\n    - ' || coalesce(v_line, '');
    end loop;
    if v_n > 25 then
      v_out := v_out || E'\n    … and ' || (v_n - 25) || ' more (open the app for everything).';
    end if;
    if tb -> 'total' is not null and tb -> 'total' <> 'null'::jsonb then
      v_line := null;
      for i in 0 .. jsonb_array_length(tb -> 'total') - 1 loop
        continue when tb -> 'total' -> i is null or tb -> 'total' -> i = 'null'::jsonb;
        v_line := coalesce(v_line || ' · ', '') || case when i = 0 then tb -> 'total' ->> 0
                                                        else public.rpt_fmt(tb -> 'total' -> i, tb -> 'columns' -> i ->> 'type') end;
      end loop;
      v_out := v_out || E'\n    ' || coalesce(v_line, '');
    end if;
  end loop;
  for s in select x from jsonb_array_elements(coalesce(b -> 'notes', '[]')) x loop
    v_out := v_out || E'\n  ' || (s #>> '{}');
  end loop;
  return v_out;
end;
$$;

-- Saved report templates.
create table public.report_templates (
  id          uuid primary key default gen_random_uuid(),
  owner_email text not null references public.allowed_users (email) on update cascade on delete cascade,
  owner_name  text,
  name        text not null check (char_length(btrim(name)) between 1 and 120),
  description text check (description is null or char_length(description) <= 500),
  blocks      text[] not null check (cardinality(blocks) between 1 and 30),
  range_kind  text not null default 'last_month'
              check (range_kind in ('this_week', 'last_week', 'this_month', 'last_month', 'this_quarter', 'last_quarter',
                                    'this_year', 'last_year', 'last_7', 'last_30', 'last_90', 'custom')),
  from_date   date,
  to_date     date,
  shared      boolean not null default false,
  archived    boolean not null default false,
  archived_at timestamptz,
  archived_by text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check (range_kind <> 'custom' or (from_date is not null and to_date is not null and to_date >= from_date))
);
create trigger report_templates_archived before insert or update of archived on public.report_templates
  for each row execute function public.set_archived_info();
alter table public.report_templates enable row level security;
create policy "Own or shared templates" on public.report_templates for select to authenticated
  using ((select public.has_perm('reports.custom', 'view'))
         and (owner_email = (select public.current_user_email()) or (shared and not archived)));
revoke insert, update, delete on public.report_templates from authenticated;
revoke all on public.report_templates from anon;

create or replace function public.save_report_template(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me  text := public.current_user_email();
  v_id  uuid := nullif(p ->> 'id', '')::uuid;
  v_blocks text[];
  v_shared boolean := coalesce((p ->> 'shared')::boolean, false);
begin
  perform public.require_perm('reports.custom.save', 'edit');
  if v_shared then
    perform public.require_perm('reports.custom.share', 'edit');
  end if;
  select array_agg(x) into v_blocks from jsonb_array_elements_text(coalesce(p -> 'blocks', '[]')) x
   where exists (select 1 from jsonb_array_elements(public.report_block_defs()) d where d ->> 'key' = x);
  if coalesce(array_length(v_blocks, 1), 0) = 0 then
    raise exception 'Choose at least one part for the report.' using errcode = '22023';
  end if;
  if btrim(coalesce(p ->> 'name', '')) = '' then
    raise exception 'Enter a name for the template.' using errcode = '22023';
  end if;
  if v_id is null then
    insert into public.report_templates (owner_email, owner_name, name, description, blocks, range_kind, from_date, to_date, shared)
    values (v_me, public.current_user_name(), btrim(p ->> 'name'), nullif(btrim(coalesce(p ->> 'description', '')), ''), v_blocks,
            coalesce(nullif(p ->> 'range_kind', ''), 'last_month'), nullif(p ->> 'from_date', '')::date, nullif(p ->> 'to_date', '')::date, v_shared)
    returning id into v_id;
  else
    update public.report_templates set name = btrim(p ->> 'name'), description = nullif(btrim(coalesce(p ->> 'description', '')), ''),
           blocks = v_blocks, range_kind = coalesce(nullif(p ->> 'range_kind', ''), 'last_month'),
           from_date = nullif(p ->> 'from_date', '')::date, to_date = nullif(p ->> 'to_date', '')::date, shared = v_shared, updated_at = now()
     where id = v_id and owner_email = v_me;
    if not found then
      raise exception 'You can change only your own templates. Save a copy instead.' using errcode = '42501';
    end if;
  end if;
  return v_id;
end;
$$;

create or replace function public.archive_report_template(p_id uuid, p_archived boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('reports.custom.save', 'edit');
  update public.report_templates set archived = p_archived, updated_at = now()
   where id = p_id and owner_email = public.current_user_email();
  if not found then
    raise exception 'You can archive only your own templates.' using errcode = '42501';
  end if;
end;
$$;

-- ===========================================================================
-- 9. Weekly summary email
-- ===========================================================================
create table public.weekly_summary_settings (
  user_email text primary key references public.allowed_users (email) on update cascade on delete cascade,
  enabled    boolean not null default false,
  weekday    integer not null default 5 check (weekday between 1 and 7),
  send_time  time not null default '16:00',
  blocks     text[] not null default '{work_done,time_spent,plan_vs_actual,coming_up}',
  money      boolean not null default false,
  last_week  date,
  updated_at timestamptz not null default now()
);
alter table public.weekly_summary_settings enable row level security;
create policy "Own weekly summary" on public.weekly_summary_settings for select to authenticated
  using (user_email = (select public.current_user_email()));
revoke insert, update, delete on public.weekly_summary_settings from authenticated;
revoke all on public.weekly_summary_settings from anon;

create or replace function public.weekly_block_keys()
returns text[]
language sql
immutable
as $$
  select array['work_done', 'time_spent', 'plan_vs_actual', 'coming_up', 'my_hours', 'team_time', 'orders_new', 'orders_shipped'];
$$;

create or replace function public.weekly_money_keys()
returns text[]
language sql
immutable
as $$
  select array['payments_received', 'payments_expected', 'spending', 'payroll', 'profit_loss', 'budget'];
$$;

create or replace function public.my_weekly_summary()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'settings', coalesce((select to_jsonb(s) - 'user_email' from public.weekly_summary_settings s where s.user_email = public.current_user_email()),
                         jsonb_build_object('enabled', false, 'weekday', 5, 'send_time', '16:00:00',
                                            'blocks', '{work_done,time_spent,plan_vs_actual,coming_up}'::text[], 'money', false)),
    'blocks', (select jsonb_agg(d || jsonb_build_object('allowed', public.report_block_allowed(d ->> 'key')))
                 from jsonb_array_elements(public.report_block_defs()) d where d ->> 'key' = any (public.weekly_block_keys())),
    'money_allowed', public.has_perm('finance', 'view'),
    'money_blocks', (select jsonb_agg(d || jsonb_build_object('allowed', public.report_block_allowed(d ->> 'key')))
                       from jsonb_array_elements(public.report_block_defs()) d where d ->> 'key' = any (public.weekly_money_keys())));
$$;

create or replace function public.set_my_weekly_summary(p jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me text := public.current_user_email();
  v_blocks text[];
begin
  perform public.require_perm('settings.weekly_summary', 'edit');
  if coalesce((p ->> 'money')::boolean, false) then
    perform public.require_perm('finance', 'view');
  end if;
  insert into public.weekly_summary_settings (user_email) values (v_me) on conflict (user_email) do nothing;
  if p ? 'blocks' then
    select coalesce(array_agg(x), '{}') into v_blocks from jsonb_array_elements_text(p -> 'blocks') x
     where x = any (public.weekly_block_keys()) and public.report_block_allowed(x);
  end if;
  if p ? 'send_time' and not public.rule_time_ok(left(p ->> 'send_time', 5)) then
    raise exception 'Enter the time as hours and minutes, for example 16:00.' using errcode = '22023';
  end if;
  update public.weekly_summary_settings s set
    enabled   = coalesce((p ->> 'enabled')::boolean, s.enabled),
    weekday   = coalesce((p ->> 'weekday')::int, s.weekday),
    send_time = coalesce(left(p ->> 'send_time', 5)::time, s.send_time),
    blocks    = coalesce(v_blocks, s.blocks),
    money     = coalesce((p ->> 'money')::boolean, s.money),
    updated_at = now()
   where s.user_email = v_me;
end;
$$;

-- The summary text, worked out AS that person.
create or replace function public.build_weekly_summary(p_email text, p_monday date)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_saved jsonb;
  s       public.weekly_summary_settings;
  v_keys  text[];
  v_out   text;
  b       jsonb;
begin
  select * into s from public.weekly_summary_settings where user_email = p_email;
  v_saved := public.automation_become(p_email);
  begin
    v_keys := array(select k from unnest(coalesce(s.blocks, '{work_done,time_spent,plan_vs_actual,coming_up}'::text[])) k
                     where k = any (public.weekly_block_keys()) and public.report_block_allowed(k));
    if coalesce(s.money, false) and public.has_perm('finance', 'view') then
      v_keys := v_keys || array(select k from unnest(public.weekly_money_keys()) k where public.report_block_allowed(k));
    end if;
    v_out := 'Week of ' || to_char(p_monday, 'Dy, Mon FMDD') || ' – ' || to_char(p_monday + 6, 'Dy, Mon FMDD, YYYY');
    if coalesce(array_length(v_keys, 1), 0) = 0 then
      v_out := v_out || E'\n\nNothing is chosen for this summary. Choose what to include in Settings → Weekly Summary.';
    end if;
    for b in select x from jsonb_array_elements(public.report_build(v_keys, p_monday, p_monday + 6)) x loop
      if b ->> 'key' = 'payments_received' then
        v_out := v_out || E'\n\n——— MONEY ———';
      end if;
      v_out := v_out || E'\n\n' || public.report_text(b);
    end loop;
    perform public.automation_restore(v_saved);
  exception when others then
    perform public.automation_restore(v_saved);
    raise;
  end;
  return v_out;
end;
$$;

create or replace function public.post_weekly_summary(p_email text, p_monday date, p_sample boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.notifications (user_email, kind, title, body, link, dedupe_key)
  values (p_email, 'weekly_summary', 'Weekly Summary – Week of ' || to_char(p_monday, 'Mon FMDD'),
          left(public.build_weekly_summary(p_email, p_monday), 20000), '/plan?week=' || p_monday,
          'weekly:' || p_email || ':' || p_monday || case when p_sample then ':' || to_char(now(), 'HH24MISS') else '' end)
  on conflict do nothing;
end;
$$;

create or replace function public.send_my_weekly_summary()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('settings.weekly_summary', 'edit');
  perform public.post_weekly_summary(public.current_user_email(), public.monday_of((now() at time zone 'America/Halifax')::date), true);
end;
$$;

create or replace function public.weekly_summary_tick()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now  timestamp := now() at time zone 'America/Halifax';
  v_day  date := v_now::date;
  v_mon  date := public.monday_of(v_now::date);
  v_n    integer := 0;
  r      record;
begin
  for r in select s.user_email from public.weekly_summary_settings s
            where s.enabled and s.weekday = extract(isodow from v_day)::int and s.last_week is distinct from v_mon
              and v_now::time >= s.send_time and v_now::time < s.send_time + interval '2 hours'
              and public.perm_of(s.user_email, 'settings.weekly_summary', 'edit') loop
    begin
      perform public.post_weekly_summary(r.user_email, v_mon, false);
      update public.weekly_summary_settings set last_week = v_mon where user_email = r.user_email;
      v_n := v_n + 1;
    exception when others then
      raise warning 'Weekly summary for % failed: %', r.user_email, sqlerrm;
    end;
  end loop;
  return v_n;
end;
$$;

-- ===========================================================================
-- 10. The minute job, start pages, notification kinds
-- ===========================================================================
create or replace function public.timekeeping_tick()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_timers jsonb;
  v_weekly integer;
begin
  begin
    v_timers := public.timer_watch_tick();
  exception when others then
    v_timers := jsonb_build_object('error', sqlerrm);
  end;
  begin
    v_weekly := public.weekly_summary_tick();
  exception when others then
    v_weekly := -1;
  end;
  return jsonb_build_object('timers', v_timers, 'weekly_summaries', v_weekly);
end;
$$;

create or replace function public.timekeeping_schedule_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_on boolean := false;
  v_last timestamptz;
begin
  perform public.require_admin_area('timesheet_rules');
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $q$select exists (select 1 from cron.job where jobname = 'timekeeping')$q$ into v_on;
    begin
      execute $q$select max(d.start_time) from cron.job_run_details d join cron.job j on j.jobid = d.jobid where j.jobname = 'timekeeping'$q$ into v_last;
    exception when others then v_last := null;
    end;
  end if;
  return jsonb_build_object('pg_cron', exists (select 1 from pg_extension where extname = 'pg_cron'), 'on', v_on, 'last_run', v_last);
end;
$$;

create or replace function public.start_timekeeping_schedule()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('timesheet_rules');
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise exception 'Turn on the pg_cron extension first (Supabase → Database → Extensions).' using errcode = '55000';
  end if;
  execute $q$select cron.schedule('timekeeping', '* * * * *', 'select public.timekeeping_tick()')$q$;
  perform public.log_admin_action('app_settings', 'timekeeping_schedule', null, jsonb_build_object('on', true));
  return public.timekeeping_schedule_status();
end;
$$;

create or replace function public.stop_timekeeping_schedule()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('timesheet_rules');
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      execute $q$select cron.unschedule('timekeeping')$q$;
    exception when others then null;
    end;
  end if;
  perform public.log_admin_action('app_settings', 'timekeeping_schedule', null, jsonb_build_object('on', false));
  return public.timekeeping_schedule_status();
end;
$$;

-- Turn the job on now when pg_cron is already on (as 0055 does for automations).
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $q$select cron.schedule('timekeeping', '* * * * *', 'select public.timekeeping_tick()')$q$;
  end if;
exception when others then
  raise notice 'The timekeeping job could not be started here: %. Start it from Admin → Timesheet Rules.', sqlerrm;
end $$;

insert into public.notification_kinds (kind, label, description, sort_order, default_modes, required_channels) values
  ('timer_check', '"Still working?" about a running timer',
   'A timer of yours is running after your shift, through lunch, or without activity in the app. Answer within the set time or it pauses automatically.', 97,
   '{"app": "on", "push": "on", "email": "off", "desktop": "on"}', '{app,push}'),
  ('timer_auto_paused', 'Timer paused automatically', 'Nobody answered "Still working?", so the timer was paused.', 98,
   '{"app": "on", "push": "on", "email": "off", "desktop": "on"}', '{}'),
  ('timer_corrected', 'Paused time corrected by someone else', 'A manager changed, added or removed a pause on one of your timers.', 99,
   '{"app": "on", "push": "off", "email": "off", "desktop": "off"}', '{}'),
  ('weekly_summary', 'Weekly summary', 'What you did, time spent, planned and actual hours and what is coming next week (Settings → Weekly Summary).', 100,
   '{"app": "on", "push": "off", "email": "instant", "desktop": "off"}', '{}')
on conflict (kind) do nothing;

alter table public.user_preferences drop constraint if exists user_preferences_start_page_check;
alter table public.user_preferences add constraint user_preferences_start_page_check check (start_page is null or start_page = any (array[
  '/dashboard', '/board', '/orders', '/orders/new', '/payments', '/freight', '/reports/department-delays', '/reports/build-times',
  '/machines', '/boards', '/notices', '/service', '/calendar', '/chat', '/agent', '/settings', '/admin', '/shop-board', '/timesheets',
  '/my-timesheet', '/time-off', '/automations', '/contacts', '/plan', '/timers', '/reports/custom']));

-- ===========================================================================
-- 11. Access lockdown
-- ===========================================================================
-- Full lockdown block (see CLAUDE.md, BOARDS UPGRADE).
revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated;
grant execute on function public.can_sign_in(text) to anon;
revoke execute on function public.admin_auth_user_id(text) from authenticated;
grant execute on function public.admin_auth_user_id(text) to service_role;
revoke execute on function public.check_dispatch_key(text) from authenticated;
grant execute on function public.check_dispatch_key(text) to service_role;
revoke execute on function public.system_on(), public.production_split_leftovers(uuid, uuid),
  public.production_merge_leftover(uuid, text), public.production_card_entered(uuid),
  public.production_refresh_due(uuid, uuid) from authenticated;
revoke execute on function public.calendar_rows(text, date, date, boolean) from authenticated;
revoke execute on function public.calendar_feed(text) from authenticated;
grant execute on function public.calendar_feed(text) to service_role;
revoke execute on function public.apply_phone_events(text, text, jsonb, text) from authenticated;
grant execute on function public.apply_phone_events(text, text, jsonb, text) to service_role;
revoke execute on function public.calendar_imports_due(text) from authenticated;
grant execute on function public.calendar_imports_due(text) to service_role;
revoke execute on function public.chat_sync_department(uuid), public.chat_sync_user_group(uuid), public.chat_find_links(text),
  public.in_quiet_hours(text, timestamptz) from authenticated;
revoke execute on function public.use_saved_signature(uuid, text, text) from authenticated;
revoke execute on function public.closure_alert_notify(uuid, text, text) from authenticated;
revoke execute on function public.build_summary(text, text, date), public.post_summary(text, text, date, boolean),
  public.daily_summary_tick(), public.rename_user_email(text, text), public.apply_email_change(uuid),
  public.notify_user_managers(text, text, text), public.auth_email_changed() from authenticated;
-- Timesheets internals: only inside the functions above.
revoke execute on function public.pay_rate_on(uuid, date), public.ts_managers_of(uuid),
  public.ts_week_id(uuid, date), public.ts_log(uuid, text, jsonb, text) from authenticated;
-- Dashboards internals: only inside the functions above.
revoke execute on function public.dashboard_template_people(uuid), public.dashboard_copy_template(uuid, text) from authenticated;
-- Sending mailboxes: the password is only ever read by the send-email Edge Function.
revoke execute on function public.mailbox_for_sending(text), public.set_mailbox_status(text, boolean, text) from authenticated;
grant execute on function public.mailbox_for_sending(text), public.set_mailbox_status(text, boolean, text) to service_role;
revoke execute on function public.summary_business_admin_only(), public.allowed_users_summary_business(),
  public.notifications_plain_text() from authenticated;

-- Boards upgrade 2 internals: only inside the functions above.
revoke execute on function public.board_label_for(uuid, text, text), public.board_place_card(uuid, uuid, integer),
  public.board_target_check(uuid, uuid), public.production_assign_defaults(uuid),
  public.orders_production_close(), public.orders_crating_changed(), public.order_machines_crating() from authenticated;
-- Calendar internals: only inside the functions above.
revoke execute on function public.calendar_entry_visible(uuid, text), public.calendar_team_keys(),
  public.orders_training_done_guard() from authenticated;
-- (system_on() stays revoked above; mark_training_done uses it as the owner.)
-- Crating hand-off internals: only through the triggers and functions above.
revoke execute on function public.crating_handoff_check(uuid), public.crates_handoff_trigger(),
  public.orders_crating_assignee_default(), public.orders_crating_handoff_guard(),
  public.freight_settings_check_contact() from authenticated;
-- (default_crating_assignee stays callable: the order trigger runs as the person; it only reads Production Assignments, which everyone may read.)
-- Automations internals: the engine, running as another person, and checks about other people.
revoke execute on function public.automation_become(text), public.automation_restore(jsonb),
  public.automation_context(public.automation_events, public.automations), public.automation_order_ctx(uuid), public.automation_card_ctx(uuid),
  public.automation_action(jsonb, jsonb, public.automations), public.automation_try(jsonb, jsonb, public.automations),
  public.automation_run(public.automations, public.automation_events, boolean),
  public.automation_log(public.automations, public.automation_events, text, text, jsonb, jsonb, boolean),
  public.automation_process_event(bigint), public.automation_emit(text, text, uuid, uuid, jsonb, uuid),
  public.automations_tick(), public.automation_tell_owner(public.automations, text),
  public.automation_recipients(jsonb, jsonb, text), public.automation_can_message(text, text),
  public.automation_can_message_target(text, text, text), public.automation_visible_to(jsonb, text),
  public.automation_problems_for(text, jsonb), public.automation_condition(jsonb, jsonb),
  public.automation_level_of(uuid, text) from authenticated;
-- 0056 internals: only through the triggers.
revoke execute on function public.department_managers_fill(), public.department_managers_after() from authenticated;
-- 0057 internals: only through the triggers.
revoke execute on function public.order_machines_lifecycle_check(), public.option_lists_rename_machine(),
  public.order_machines_serial_history_check(), public.order_machines_track_order() from authenticated;
-- 0058 internals.
revoke execute on function public.machine_checklists_refurb_link(), public.refurb_job_open(uuid) from authenticated;
-- 0059 internals.
revoke execute on function public.release_order_machine(uuid), public.orders_stock_machines(),
  public.service_certificates_refurb_notes() from authenticated;
-- 0060: file_access() and file_bytes_stored() stay callable (they only answer
-- for the person asking and return no file details).
-- 0061 internals: only through the triggers and functions above.
revoke execute on function public.contact_notify(uuid, text, text, text, text), public.contact_activity_notify(),
  public.customers_contact_fill(), public.customers_company_renamed(), public.option_lists_rename_contacts() from authenticated;
-- 0062 internals: other people's timers and time, the minute job, the summary builder
-- and the report blocks without their permission check.
revoke execute on function public.timer_state(uuid, uuid), public.timer_runner(uuid, uuid), public.timers_running(text),
  public.timer_segments(timestamptz, timestamptz, text), public.timer_hours_by_day(date, date, text),
  public.timer_rules_for(text), public.timer_multi_allowed(text), public.timer_pause_others(text, uuid, uuid, text),
  public.board_cards_one_timer(), public.board_items_one_timer(), public.board_time_pauses_fill(),
  public.timer_watch_tick(), public.timer_pause_overlaps(uuid, uuid, timestamptz, timestamptz, uuid),
  public.timer_correction_notify(text, uuid, text), public.timekeeping_tick(), public.weekly_summary_tick(),
  public.build_weekly_summary(text, date), public.post_weekly_summary(text, date, boolean),
  public.rpt_block(text, date, date), public.rpt_money(date, date), public.report_block(text, date, date),
  public.report_build(text[], date, date), public.subscription_cost(date, date), public.budget_for(text, date, date),
  public.rpt_customer(uuid) from authenticated;
