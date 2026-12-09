-- 0074 Unassigned service work, timesheet day types, stat holidays in the
-- weekday fill, totals for any dates, payroll hours on the dashboard.
-- See CLAUDE.md → UNASSIGNED SERVICE WORK AND TIMESHEET DAY TYPES.
--
-- Paste this whole file into the Supabase SQL Editor and press Run, once.
--
-- 1. Unassigned service work: every service call, training visit and travel
--    day (planned on orders) with no technician – service_unassigned_list()
--    for the Service / Training card and view and the dashboard widget,
--    assign_service_work() for the Assign button (also puts it on the
--    technician's calendar and tells them), and an alert (bell) when the work
--    starts in fewer than "service_unassigned_days" days (Admin → Alerts, 14).
-- 2. Timesheet day types: a new kind of entry "stat" (Stat holiday). Unpaid
--    time off has no hours and counts as one unpaid day off. A day of unpaid
--    time off holds nothing else.
-- 3. Stat holiday hours: a day marked Stat holiday (its hours), else a paid
--    company holiday the employee is eligible for (hours per day), as before.
--    One helper, timesheet_stat_days(), used by the weekly totals, the fill
--    and the screens. Fill Weekday Hours for Everyone marks paid holidays as
--    Stat holiday instead of filling work hours.
-- 4. Totals for any dates (timesheet_range_totals): the same columns as the
--    weekly payroll report, for any from / to dates.
-- 5. Access lockdown.

-- ===========================================================================
-- 1. Unassigned service work
-- ===========================================================================
-- The alert's lead time lives with the other alert settings (Admin → Alerts).
update public.app_settings
   set value = value || '{"service_unassigned_days": 14}'::jsonb
 where key = 'alerts' and not (value ? 'service_unassigned_days');

insert into public.notification_kinds (kind, label, description, sort_order, default_modes, required_channels) values
  ('service_assigned', 'Assigned to service or training work',
   'You are now the technician of a service call, a training visit or travel days. It is on your calendar.', 101,
   '{"app": "on", "push": "on", "email": "instant", "desktop": "on"}', '{}')
on conflict (kind) do nothing;

-- Every piece of service work without a technician (only for people with
-- "service.unassigned"; service calls also need "service.calls"):
--   call     – an open service call (card not archived or done) with no technician
--   training – a training visit on an order (training needed, not done, the
--              order neither a quote, cancelled nor archived) with no technician
--   travel   – the travel days planned on such an order (travel days > 0)
-- start_date is empty when no dates are planned yet (listed last).
create or replace function public.service_unassigned_list()
returns table (kind text, ref_id uuid, order_id uuid, order_code text, call_number integer, title text,
               customer_id uuid, customer text, country text, start_date date, end_date date, days numeric, link text)
language sql
stable
security definer
set search_path = public
as $$
  with o as (
    select o.*, c.name as cname, c.company as ccompany, c.country as ccountry
      from public.orders o
      left join public.customers c on c.id = o.customer_id
     where o.technician_email is null and not o.archived
       and o.stage not in ('Quote', 'Cancelled') and o.training_done_at is null
  ), rows as (
    select 'training'::text as kind, o.id as ref_id, o.id as order_id, o.order_code, null::integer as call_number,
           'Training visit – ' || coalesce(nullif(btrim(o.ccompany), ''), o.cname, 'customer') || ' (Order ' || o.order_code || ')' as title,
           o.customer_id, coalesce(nullif(btrim(o.ccompany), ''), o.cname) as customer, o.ccountry as country,
           o.service_start as start_date, coalesce(o.service_end, o.service_start) as end_date,
           coalesce(o.training_days, (coalesce(o.service_end, o.service_start) - o.service_start + 1)::numeric) as days,
           '/service/' || o.id as link
      from o where o.training_needed
    union all
    select 'travel', o.id, o.id, o.order_code, null,
           'Travel days – ' || coalesce(nullif(btrim(o.ccompany), ''), o.cname, 'customer') || ' (Order ' || o.order_code || ')',
           o.customer_id, coalesce(nullif(btrim(o.ccompany), ''), o.cname), o.ccountry,
           o.service_start, coalesce(o.service_end, o.service_start), o.travel_days, '/service/' || o.id
      from o where coalesce(o.travel_days, 0) > 0
    union all
    select 'call', sc.card_id, null, null, sc.call_number,
           'Service call S-' || sc.call_number || ' – ' || coalesce(nullif(btrim(cu.company), ''), cu.name, bc.title),
           sc.customer_id, coalesce(nullif(btrim(cu.company), ''), cu.name), cu.country,
           sc.planned_start, coalesce(sc.planned_end, sc.planned_start),
           case when sc.planned_start is null then null else (coalesce(sc.planned_end, sc.planned_start) - sc.planned_start + 1)::numeric end,
           '/service/calls/' || sc.card_id
      from public.service_calls sc
      join public.board_cards bc on bc.id = sc.card_id and not bc.archived and bc.finished_at is null
      left join public.customers cu on cu.id = sc.customer_id
     where sc.technician_email is null and public.has_perm('service.calls', 'view')
  )
  select r.* from rows r
   where public.has_perm('service.unassigned', 'view')
   order by r.start_date nulls last, r.kind, r.title;
$$;

-- Assign the technician (service.unassigned.assign), with the dates, and put
-- the work on their calendar:
--   {kind: 'call', id: <card>, technician_email, start_date, end_date}
--   {kind: 'training' | 'travel', id: <order>, technician_email, start_date,
--    end_date, travel: [{start_date, end_date}]}
-- A service call and a training visit with a technician and dates are on the
-- calendar by themselves; travel days become travel entries on the
-- technician's calendar (shared with the Service / Training team).
create or replace function public.assign_service_work(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_kind  text := p ->> 'kind';
  v_id    uuid := nullif(p ->> 'id', '')::uuid;
  v_tech  text := lower(nullif(btrim(p ->> 'technician_email'), ''));
  v_start date := nullif(p ->> 'start_date', '')::date;
  v_end   date := coalesce(nullif(p ->> 'end_date', '')::date, nullif(p ->> 'start_date', '')::date);
  v_prev  text := coalesce(current_setting('app.system_change', true), '');
  v_me    text := public.current_user_email();
  v_o     public.orders%rowtype;
  v_c     public.service_calls%rowtype;
  v_cust  text;
  v_title text;
  v_t     jsonb;
  v_ts    date;
  v_te    date;
  v_entry uuid;
  v_made  integer := 0;
  v_moved integer := 0;
  s       jsonb;
begin
  perform public.require_perm('service.unassigned.assign', 'edit');
  if v_kind not in ('call', 'training', 'travel') or v_id is null then
    raise exception 'Choose the service call, training visit or travel days to assign.' using errcode = '22023';
  end if;
  if v_tech is null or not exists (select 1 from public.allowed_users a where a.email = v_tech) then
    raise exception 'Choose the technician.' using errcode = '22023';
  end if;
  if v_start is null then
    raise exception 'Enter the dates, so the work is on the technician''s calendar.' using errcode = '22023';
  end if;
  if v_end < v_start then
    raise exception 'The end date must be on or after the start date.' using errcode = '22023';
  end if;

  if v_kind = 'call' then
    perform public.require_perm('service.calls', 'view');
    select * into v_c from public.service_calls where card_id = v_id for update;
    if v_c.card_id is null then raise exception 'That service call could not be found.' using errcode = 'P0002'; end if;
    update public.service_calls set technician_email = v_tech, planned_start = v_start, planned_end = v_end where card_id = v_id;
    perform public.system_on();
    update public.board_cards set due_date = v_start where id = v_id;
    perform set_config('app.system_change', v_prev, true);
    select 'Service call S-' || v_c.call_number || coalesce(' – ' || coalesce(nullif(btrim(cu.company), ''), cu.name), '')
      into v_title from public.customers cu right join (select 1) x on cu.id = v_c.customer_id;
    insert into public.notifications (user_email, kind, title, body, link)
    select v_tech, 'service_assigned', 'Assigned to you: ' || v_title,
           to_char(v_start, 'Dy Mon FMDD') || case when v_end > v_start then ' to ' || to_char(v_end, 'Dy Mon FMDD') else '' end
           || '. It is on your calendar.', '/service/calls/' || v_id
     where v_tech is distinct from v_me;
    return jsonb_build_object('kind', v_kind, 'technician_email', v_tech, 'start_date', v_start, 'end_date', v_end);
  end if;

  -- A training visit or travel days: the order's technician and service dates.
  select * into v_o from public.orders where id = v_id for update;
  if v_o.id is null then raise exception 'That order could not be found.' using errcode = 'P0002'; end if;
  select coalesce(nullif(btrim(c.company), ''), c.name) into v_cust from public.customers c where c.id = v_o.customer_id;
  perform public.system_on();
  update public.orders set technician_email = v_tech, service_start = v_start, service_end = v_end where id = v_id;
  perform set_config('app.system_change', v_prev, true);

  -- Travel entries already made for this order move to the new technician;
  -- otherwise the travel dates chosen become entries.
  update public.tech_calendar_entries set tech_email = v_tech
   where order_id = v_id and kind = 'travel' and not archived and tech_email is distinct from v_tech;
  get diagnostics v_moved = row_count;
  if not exists (select 1 from public.tech_calendar_entries where order_id = v_id and kind = 'travel' and not archived) then
    for v_t in select x from jsonb_array_elements(coalesce(p -> 'travel', '[]'::jsonb)) x loop
      v_ts := nullif(v_t ->> 'start_date', '')::date;
      v_te := coalesce(nullif(v_t ->> 'end_date', '')::date, v_ts);
      continue when v_ts is null;
      if v_te < v_ts then raise exception 'A travel end date is before its start date.' using errcode = '22023'; end if;
      insert into public.tech_calendar_entries (tech_email, kind, title, customer_id, all_day, start_date, end_date,
                                                order_id, visibility, created_by)
      values (v_tech, 'travel', 'Travel – ' || coalesce(v_cust, 'customer') || ' (Order ' || v_o.order_code || ')',
              v_o.customer_id, true, v_ts, v_te, v_id, 'shared', v_me)
      returning id into v_entry;
      for s in select * from jsonb_array_elements(coalesce((select value -> 'service_team' from public.app_settings where key = 'calendar'), '[]'::jsonb)) loop
        if s ->> 'type' = 'user' then
          insert into public.calendar_entry_shares (entry_id, share_type, user_email)
          select v_entry, 'user', lower(s ->> 'target') where exists (select 1 from public.allowed_users a where a.email = lower(s ->> 'target'))
          on conflict do nothing;
        elsif s ->> 'type' = 'group' then
          insert into public.calendar_entry_shares (entry_id, share_type, group_id) values (v_entry, 'group', (s ->> 'target')::uuid) on conflict do nothing;
        elsif s ->> 'type' = 'department' then
          insert into public.calendar_entry_shares (entry_id, share_type, department_id) values (v_entry, 'department', (s ->> 'target')::uuid) on conflict do nothing;
        end if;
      end loop;
      v_made := v_made + 1;
    end loop;
  end if;

  insert into public.notifications (user_email, kind, title, body, link)
  select v_tech, 'service_assigned',
         'Assigned to you: ' || case when v_o.training_needed then 'training visit' else 'travel days' end
           || ' – ' || coalesce(v_cust, 'customer') || ' (Order ' || v_o.order_code || ')',
         to_char(v_start, 'Dy Mon FMDD') || case when v_end > v_start then ' to ' || to_char(v_end, 'Dy Mon FMDD') else '' end
         || case when v_made > 0 then ', with ' || v_made || ' travel ' || case when v_made = 1 then 'entry' else 'entries' end else '' end
         || '. It is on your calendar.',
         '/service/' || v_id
   where v_tech is distinct from v_me;
  return jsonb_build_object('kind', v_kind, 'technician_email', v_tech, 'start_date', v_start, 'end_date', v_end,
                            'travel_entries', v_made, 'travel_moved', v_moved);
end;
$$;

-- The alert: unassigned work starting in fewer than service_unassigned_days
-- days (or already started). Columns are added at the end of both views;
-- my_alerts now also lists alerts that are not about an order.
create or replace view public.active_alerts
with (security_invoker = true)
as
with settings as (
  select coalesce((v ->> 'payment_warn_days')::integer, 7)   as payment_warn,
         coalesce((v ->> 'payment_urgent_days')::integer, 3) as payment_urgent,
         coalesce((v ->> 'ship_warn_days')::integer, 14)     as ship_warn,
         coalesce((v ->> 'service_unassigned_days')::integer, 14) as unassigned_days
    from (select (select value from public.app_settings where key = 'alerts') as v) x
),
today as (
  select (now() at time zone 'America/Halifax')::date as d
),
pay as (
  select p.id as payment_id, p.order_id, p.payment_type, p.due_date,
         p.amount - coalesce(p.received_amount, 0) as remaining,
         p.due_date - today.d as days,
         settings.payment_warn, settings.payment_urgent
    from public.payments p
    join public.orders o on o.id = p.order_id
    cross join settings cross join today
   where p.due_date is not null
     and p.amount - coalesce(p.received_amount, 0) > 0
     and not o.archived
     and o.stage <> 'Cancelled'
),
pay_alerts as (
  select case
           when days < 0 then 'payment_overdue'
           when days = 0 then 'payment_due_today'
           when days <= payment_urgent then 'payment_due_urgent'
           else 'payment_due_soon'
         end as kind,
         *
    from pay
   where days <= payment_warn
),
ship as (
  select o.id as order_id, o.expected_ship_date,
         o.expected_ship_date - today.d as days, settings.ship_warn
    from public.orders o
    cross join settings cross join today
   where public.is_board_stage(o.stage)
     and not o.archived
     and o.actual_ship_date is null
     and o.expected_ship_date is not null
),
unassigned as (
  select u.*, u.start_date - today.d as days_away
    from public.service_unassigned_list() u
    cross join settings cross join today
   where u.start_date is not null
     and coalesce(u.end_date, u.start_date) >= today.d
     and u.start_date - today.d < settings.unassigned_days
)
select
  a.kind || ':' || a.payment_id || ':' || a.due_date as alert_key,
  a.kind,
  case when a.kind in ('payment_overdue', 'payment_due_today') then 'red' else 'amber' end as severity,
  a.order_id,
  a.payment_id,
  a.payment_type,
  a.remaining as amount,
  a.due_date  as alert_date,
  a.days,
  null::uuid as ref_id,
  null::text as title,
  null::text as link,
  null::text as customer
from pay_alerts a
union all
select
  case when s.days < 0 then 'ship_passed' else 'ship_soon' end || ':' || s.order_id || ':' || s.expected_ship_date,
  case when s.days < 0 then 'ship_passed' else 'ship_soon' end,
  case when s.days < 0 then 'red' else 'amber' end,
  s.order_id, null, null, null, s.expected_ship_date, s.days, null, null, null, null
from ship s
where s.days <= s.ship_warn
union all
select
  'voltage_unknown:' || o.id,
  'voltage_unknown',
  'amber',
  o.id, null, null, null, null, null, null, null, null, null
from public.orders o
where public.is_board_stage(o.stage)
  and not o.archived
  and o.voltage = 'Unknown'
union all
select
  'service_unassigned:' || u.kind || ':' || u.ref_id || ':' || u.start_date,
  'service_unassigned',
  case when u.days_away <= 3 then 'red' else 'amber' end,
  u.order_id, null, u.kind, null, u.start_date, u.days_away, u.ref_id, u.title, u.link, u.customer
from unassigned u;

create or replace view public.my_alerts
with (security_invoker = true)
as
select
  a.alert_key,
  a.kind,
  a.severity,
  a.order_id,
  o.order_code,
  o.stage,
  coalesce(c.name, a.customer) as customer_name,
  c.company as customer_company,
  o.currency,
  a.payment_id,
  a.payment_type,
  a.amount,
  a.alert_date,
  a.days,
  st.snoozed_until,
  st.dismissed_at,
  (st.dismissed_at is not null or st.snoozed_until > now()) is true as hidden,
  a.ref_id,
  a.title,
  a.link
from public.active_alerts a
left join public.orders o    on o.id = a.order_id
left join public.customers c on c.id = o.customer_id
left join public.alert_states st
       on st.alert_key = a.alert_key and st.user_id = (select auth.uid())
where a.order_id is not null or a.kind = 'service_unassigned';

-- ===========================================================================
-- 2. Timesheet day types
-- ===========================================================================
alter table public.time_entries drop constraint time_entries_kind_check;
alter table public.time_entries add constraint time_entries_kind_check
  check (kind in ('work', 'vacation', 'sick', 'banked', 'unpaid', 'stat'));

-- Hours from the start, end and break; the week; locked weeks refuse changes.
-- 0074: unpaid time off has no hours and no times; a stat holiday is hours
-- only (empty = the employee's hours per day).
create or replace function public.time_entries_fill()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_mins integer;
  v_status text;
begin
  if tg_op in ('UPDATE', 'DELETE') then
    select status into v_status from public.timesheet_weeks where id = old.week_id;
    if v_status = 'approved' and coalesce(current_setting('app.ts_system', true), '') <> 'on' then
      raise exception 'The week of % is approved and locked. Unlock it first.', to_char(old.work_date, 'Mon FMDD, YYYY') using errcode = '55000';
    end if;
    if tg_op = 'DELETE' then return old; end if;
  end if;
  if new.kind = 'unpaid' then
    new.start_time := null; new.end_time := null; new.break_minutes := 0; new.hours := 0;
  elsif new.kind = 'stat' then
    new.start_time := null; new.end_time := null; new.break_minutes := 0;
    if coalesce(new.hours, 0) <= 0 then
      select coalesce(e.hours_per_day, (public.payroll_settings() ->> 'hours_per_day')::numeric, 8) into new.hours
        from public.employees e where e.id = new.employee_id;
    end if;
  end if;
  if new.start_time is not null and new.end_time is not null then
    v_mins := extract(epoch from (new.end_time - new.start_time))::int / 60;
    if v_mins <= 0 then v_mins := v_mins + 24 * 60; end if;   -- past midnight
    v_mins := v_mins - coalesce(new.break_minutes, 0);
    if v_mins < 0 then raise exception 'The break is longer than the time worked on %.', to_char(new.work_date, 'Mon FMDD') using errcode = '22023'; end if;
    new.hours := round(v_mins / 60.0, 2);
  end if;
  new.week_id := public.ts_week_id(new.employee_id, new.work_date);
  select status into v_status from public.timesheet_weeks where id = new.week_id;
  if v_status = 'approved' and coalesce(current_setting('app.ts_system', true), '') <> 'on' then
    raise exception 'The week of % is approved and locked. Unlock it first.', to_char(new.work_date, 'Mon FMDD, YYYY') using errcode = '55000';
  end if;
  new.updated_at := now();
  if tg_op = 'UPDATE' then new.updated_by := public.current_user_email(); end if;
  return new;
end;
$$;

-- ===========================================================================
-- 3. Stat holiday days (one helper for every total and the fill)
-- ===========================================================================
-- One row per employee and day with stat holiday pay:
--   source 'entry'   – the day is marked Stat holiday (the hours of that entry)
--   source 'holiday' – a paid company holiday (kinds in Payroll Settings) on a
--                      working weekday, employed for stat_min_days_employed
--                      days, not marked: hours per day (as before 0074)
-- Only employees the person may see (ts_can_see).
create or replace function public.timesheet_stat_days(p_from date, p_to date, p_employee uuid default null)
returns table (employee_id uuid, day date, hours numeric, source text, holiday text)
language sql
stable
security definer
set search_path = public
as $$
  with st as (
    select (s ->> 'hours_per_day')::numeric hpd,
           coalesce((s ->> 'stat_min_days_employed')::int, 30) statmin,
           array(select jsonb_array_elements_text(coalesce(s -> 'paid_holiday_kinds', '["statutory"]'))) kinds,
           array(select jsonb_array_elements_text(coalesce((select value from public.app_settings where key = 'scheduling') -> 'working_days', '[1,2,3,4,5]'))::int) wdays
      from (select public.payroll_settings() s) x),
  emp as (
    select e.* from public.employees e
     where (p_employee is null or e.id = p_employee) and public.ts_can_see(e.id)),
  hol as (
    select distinct on (g.d::date) g.d::date as d, h.name
      from public.company_holidays h
      cross join st
      cross join lateral generate_series(greatest(h.start_date, p_from), least(h.end_date, p_to), interval '1 day') g(d)
     where not h.hidden and h.day_off and h.kind = any (st.kinds)
       and h.end_date >= p_from and h.start_date <= p_to and p_to - p_from <= 4000
     order by g.d::date, h.start_date, h.name),
  ent as (
    select t.employee_id, t.work_date d, sum(t.hours) h
      from public.time_entries t join emp e on e.id = t.employee_id
     where t.kind = 'stat' and t.work_date between p_from and p_to
     group by 1, 2),
  auto as (
    select e.id employee_id, hol.d, coalesce(e.hours_per_day, st.hpd) h, hol.name
      from emp e cross join st join hol on true
     where extract(isodow from hol.d)::int = any (st.wdays)
       and e.start_date is not null and e.start_date <= hol.d - st.statmin
       and (e.end_date is null or e.end_date >= hol.d))
  select coalesce(ent.employee_id, auto.employee_id), coalesce(ent.d, auto.d), coalesce(ent.h, auto.h),
         case when ent.d is not null then 'entry' else 'holiday' end,
         coalesce(auto.name, (select hol.name from hol where hol.d = ent.d))
    from ent full join auto on auto.employee_id = ent.employee_id and auto.d = ent.d
   order by 1, 2;
$$;

-- THE weekly totals (the browser has the same in src/lib/timesheets.ts).
-- 0074: stat = timesheet_stat_days(); unpaid_days and stat_days at the end.
drop function public.timesheet_week_rows(date, date, uuid);
create function public.timesheet_week_rows(p_from date, p_to date, p_employee uuid default null)
returns table (
  employee_id uuid, employee_name text, user_email text, pay_type text, department_id uuid,
  week_start date, week_id uuid, status text, approved_by_name text,
  worked numeric, banked_used numeric, vacation numeric, sick numeric, unpaid numeric, stat numeric,
  earned_regular numeric, earned_overtime numeric, credited numeric,
  threshold numeric, over_by_banked numeric, ot_choice text, ot_choice_by_name text, ot_choice_at timestamptz,
  overtime numeric, regular numeric, paid_regular numeric, paid_overtime numeric,
  needs_review boolean, entries integer, imported boolean,
  unpaid_days integer, stat_days integer)
language sql
stable
security definer
set search_path = public
as $$
  with st as (
    select (s ->> 'overtime_weekly_hours')::numeric thr,
           public.ts_week_start(p_from) f, public.ts_week_start(p_to) t
      from (select public.payroll_settings() s) x),
  emp as (
    select e.* from public.employees e
     where (p_employee is null or e.id = p_employee) and public.ts_can_see(e.id)),
  wk as (
    select distinct e.id emp_id, x.ws
      from emp e cross join st
      cross join lateral (
        select public.ts_week_start(te.work_date) ws from public.time_entries te
         where te.employee_id = e.id and te.work_date between st.f and st.t + 6
        union
        select public.ts_week_start(b.work_date) from public.banked_hours b
         where b.employee_id = e.id and b.kind <> 'adjust' and b.work_date between st.f and st.t + 6
        union
        select g::date from generate_series(greatest(st.f, public.ts_week_start(e.start_date)),
                                            least(st.t, public.ts_week_start(coalesce(e.end_date, st.t))), interval '7 days') g
         where e.start_date is not null and not e.archived) x),
  agg as (
    select w.emp_id, w.ws,
           coalesce(sum(te.hours) filter (where te.kind = 'work'), 0) worked,
           coalesce(sum(te.hours) filter (where te.kind = 'banked'), 0) banked_used,
           coalesce(sum(te.hours) filter (where te.kind = 'vacation'), 0) vacation,
           coalesce(sum(te.hours) filter (where te.kind = 'sick'), 0) sick,
           coalesce(sum(te.hours) filter (where te.kind = 'unpaid'), 0) unpaid,
           count(distinct te.work_date) filter (where te.kind = 'unpaid')::int unpaid_days,
           count(te.id)::int n,
           coalesce(bool_or(te.needs_review), false) review,
           coalesce(bool_or(te.source = 'import'), false) imported
      from wk w
      left join public.time_entries te on te.employee_id = w.emp_id and te.work_date between w.ws and w.ws + 6
     group by w.emp_id, w.ws),
  bank as (
    select w.emp_id, w.ws,
           coalesce(sum(b.hours) filter (where b.source = 'regular'), 0) er,
           coalesce(sum(b.hours) filter (where b.source = 'overtime'), 0) eo,
           coalesce(sum(b.credited), 0) cr,
           coalesce(bool_or(b.needs_review), false) review
      from wk w
      left join public.banked_hours b on b.employee_id = w.emp_id and b.kind <> 'adjust' and b.work_date between w.ws and w.ws + 6
     group by w.emp_id, w.ws),
  statd as (
    select s.employee_id emp_id, public.ts_week_start(s.day) ws, sum(s.hours) hours, count(*)::int days
      from st cross join lateral public.timesheet_stat_days(st.f, st.t + 6, p_employee) s
     group by 1, 2),
  calc as (
    select e.id, e.name, e.user_email, e.pay_type, e.department_id, a.ws, tw.id week_id,
           coalesce(tw.status, 'open') status, tw.approved_by_name,
           a.worked, a.banked_used, a.vacation, a.sick, a.unpaid,
           coalesce(s.hours, 0) stat,
           b.er, b.eo, b.cr, st.thr,
           greatest(0, a.worked - st.thr) ot_base,
           greatest(0, a.worked + a.banked_used - st.thr) - greatest(0, a.worked - st.thr) extra,
           tw.ot_choice, tw.ot_choice_by_name, tw.ot_choice_at,
           a.review or b.review review, a.n, a.imported, a.unpaid_days, coalesce(s.days, 0) stat_days
      from agg a
      join emp e on e.id = a.emp_id
      cross join st
      join bank b on b.emp_id = a.emp_id and b.ws = a.ws
      left join statd s on s.emp_id = a.emp_id and s.ws = a.ws
      left join public.timesheet_weeks tw on tw.employee_id = a.emp_id and tw.week_start = a.ws)
  select c.id, c.name, c.user_email, c.pay_type, c.department_id, c.ws, c.week_id, c.status, c.approved_by_name,
         c.worked, c.banked_used, c.vacation, c.sick, c.unpaid, c.stat,
         c.er, c.eo, c.cr, c.thr, c.extra, c.ot_choice, c.ot_choice_by_name, c.ot_choice_at,
         o.ot, c.worked + c.banked_used - o.ot,
         greatest(0, c.worked + c.banked_used - o.ot - c.er), greatest(0, o.ot - c.eo),
         c.review, c.n, c.imported, c.unpaid_days, c.stat_days
    from calc c
    cross join lateral (select case when c.pay_type <> 'hourly' then 0
                                    when c.ot_choice = 'regular' then c.ot_base
                                    else c.ot_base + c.extra end as ot) o
   order by c.name, c.ws;
$$;

-- Saving hours: 0074 keeps day types without hours (unpaid time off) and
-- refuses other hours on a day of unpaid time off. Otherwise as in 0045.
create or replace function public.save_timesheet_week(p_employee uuid, p_week_start date, p_entries jsonb, p_ot_choice text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ws date := public.ts_week_start(p_week_start);
  v_week public.timesheet_weeks;
  v_e jsonb;
  v_id uuid;
  v_ids uuid[] := '{}';
  v_kind text;
  v_before numeric;
  v_after numeric;
  r record;
begin
  perform public.require_perm('timesheets.enter', 'edit');
  if not exists (select 1 from public.employees where id = p_employee) then raise exception 'That employee could not be found.' using errcode = 'P0002'; end if;
  if p_ot_choice is not null and p_ot_choice not in ('overtime', 'regular') then raise exception 'Choose Overtime or Regular pay.' using errcode = '22023'; end if;
  v_id := public.ts_week_id(p_employee, v_ws);
  select * into v_week from public.timesheet_weeks where id = v_id;
  v_id := null;
  if v_week.status = 'approved' then
    raise exception 'This week is approved and locked. Unlock it first.' using errcode = '55000';
  end if;
  v_before := public.ts_bank_balance(p_employee);

  for v_e in select x from jsonb_array_elements(coalesce(p_entries, '[]')) x loop
    if (v_e ->> 'work_date')::date not between v_ws and v_ws + 6 then
      raise exception 'Every day must be in the week of %.', to_char(v_ws, 'Mon FMDD, YYYY') using errcode = '22023';
    end if;
    if nullif(v_e ->> 'id', '') is not null then v_ids := v_ids || (v_e ->> 'id')::uuid; end if;
  end loop;
  delete from public.time_entries where week_id = v_week.id and not (id = any (v_ids));

  for v_e in select x from jsonb_array_elements(coalesce(p_entries, '[]')) x loop
    v_kind := coalesce(v_e ->> 'kind', 'work');
    if v_kind not in ('work', 'vacation', 'sick', 'banked', 'unpaid', 'stat') then
      raise exception 'Unknown type of day: %.', v_e ->> 'kind' using errcode = '22023';
    end if;
    if v_kind not in ('unpaid', 'stat') and nullif(v_e ->> 'start_time', '') is null and coalesce(nullif(v_e ->> 'hours', '')::numeric, 0) <= 0 then
      continue;   -- an empty row
    end if;
    if v_kind not in ('unpaid', 'stat') and (nullif(v_e ->> 'start_time', '') is null) <> (nullif(v_e ->> 'end_time', '') is null) then
      raise exception 'Enter both the start and the end on %, or only the total hours.', to_char((v_e ->> 'work_date')::date, 'Dy Mon FMDD') using errcode = '22023';
    end if;
    v_id := nullif(v_e ->> 'id', '')::uuid;
    if v_id is not null then
      update public.time_entries set
        work_date = (v_e ->> 'work_date')::date, kind = v_kind,
        start_time = nullif(v_e ->> 'start_time', '')::time, end_time = nullif(v_e ->> 'end_time', '')::time,
        break_minutes = coalesce(nullif(v_e ->> 'break_minutes', '')::int, 0),
        hours = coalesce(nullif(v_e ->> 'hours', '')::numeric, 0), notes = nullif(btrim(v_e ->> 'notes'), '')
       where id = v_id and employee_id = p_employee;
      if not found then v_id := null; end if;
    end if;
    if v_id is null then
      insert into public.time_entries (employee_id, work_date, kind, start_time, end_time, break_minutes, hours, notes)
      values (p_employee, (v_e ->> 'work_date')::date, v_kind,
              nullif(v_e ->> 'start_time', '')::time, nullif(v_e ->> 'end_time', '')::time,
              coalesce(nullif(v_e ->> 'break_minutes', '')::int, 0), coalesce(nullif(v_e ->> 'hours', '')::numeric, 0),
              nullif(btrim(v_e ->> 'notes'), ''));
    end if;
  end loop;

  -- No day over 24 hours.
  for r in select work_date, sum(hours) h from public.time_entries where week_id = v_week.id group by work_date having sum(hours) > 24 loop
    raise exception '% has % hours. A day cannot have more than 24.', to_char(r.work_date, 'Dy Mon FMDD'), trim_scale(r.h) using errcode = '22023';
  end loop;
  -- A day of unpaid time off holds nothing else.
  for r in select work_date from public.time_entries where week_id = v_week.id
            group by work_date having bool_or(kind = 'unpaid') and count(*) > 1 loop
    raise exception '% is unpaid time off. Remove the other hours of that day, or choose another type of day.', to_char(r.work_date, 'Dy Mon FMDD') using errcode = '22023';
  end loop;

  if p_ot_choice is not null and p_ot_choice is distinct from v_week.ot_choice then
    update public.timesheet_weeks set ot_choice = p_ot_choice, ot_choice_by = public.current_user_email(),
           ot_choice_by_name = public.current_user_name(), ot_choice_at = now()
     where id = v_week.id;
  end if;

  select * into r from public.timesheet_week_rows(v_ws, v_ws, p_employee) w where w.week_start = v_ws;
  if r.over_by_banked > 0 then
    if coalesce(p_ot_choice, v_week.ot_choice) is null then
      raise exception 'This week will be % hours: % worked + % banked. Choose how to pay the hours over %: Overtime or Regular pay.',
        trim_scale(r.worked + r.banked_used), trim_scale(r.worked), trim_scale(r.banked_used), trim_scale(r.threshold) using errcode = 'P0001', hint = 'ot_choice_needed';
    end if;
    if p_ot_choice is not null and p_ot_choice is distinct from v_week.ot_choice then
      perform public.ts_log(v_week.id, 'ot_choice', jsonb_build_object(
        'choice', p_ot_choice, 'total', r.worked + r.banked_used, 'worked', r.worked, 'banked', r.banked_used,
        'threshold', r.threshold, 'overtime', r.overtime, 'regular', r.regular), null);
    end if;
  end if;

  -- Hours banked this week cannot be more than the hours left in the week.
  if r.earned_overtime > r.overtime or r.earned_regular > greatest(0, r.regular - r.banked_used) then
    raise exception 'This week has % hours banked, more than these hours allow. Remove the banked hours first (Banked This Week).',
      trim_scale(r.earned_regular + r.earned_overtime) using errcode = '22023';
  end if;

  v_after := public.ts_bank_balance(p_employee);
  if v_after < 0 and v_after < v_before then
    -- available for this week = the balance after saving + what this week uses
    raise exception 'Not enough banked hours: % hours are available.',
      trim_scale(greatest(0, v_after + (select coalesce(sum(hours), 0) from public.time_entries where week_id = v_week.id and kind = 'banked')))
      using errcode = '22023';
  end if;

  perform public.ts_log(v_week.id, 'entered', jsonb_build_object(
    'worked', r.worked, 'banked_used', r.banked_used, 'vacation', r.vacation, 'sick', r.sick, 'unpaid_days', r.unpaid_days,
    'stat', r.stat, 'overtime', r.overtime, 'regular', r.regular), null);
  return to_jsonb(r);
end;
$$;

-- Fill Weekday Hours for Everyone: as in 0054, but a paid stat holiday the
-- employee is eligible for is marked Stat holiday instead of being skipped
-- (hours worked that day can still be added by hand). Other company days off
-- are skipped as before. The plan returns "stat" [{employee, employee_id, date, holiday}].
create or replace function public.fill_week_for_everyone(p_week_start date, p_apply boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ws      date := public.ts_week_start(p_week_start);
  v_set     jsonb := public.payroll_settings();
  v_start   time := (v_set ->> 'fill_start')::time;
  v_end     time := (v_set ->> 'fill_end')::time;
  v_break   int := (v_set ->> 'fill_break_minutes')::int;
  v_hours   numeric := round((extract(epoch from (v_end - v_start)) / 3600 - v_break / 60.0)::numeric, 2);
  e         record;
  d         date;
  v_week    public.timesheet_weeks%rowtype;
  v_days    date[];
  v_stats   date[];
  v_filled  jsonb := '[]'::jsonb;
  v_skipped jsonb := '[]'::jsonb;
  v_stat    jsonb := '[]'::jsonb;
  v_reason  text;
  v_hol     text;
begin
  perform public.require_perm('timesheets.enter', 'edit');
  perform public.require_perm('timesheets.fill_all', 'edit');
  for e in select * from public.employees where not archived
              and (start_date is null or start_date <= v_ws + 4) and (end_date is null or end_date >= v_ws)
            order by name loop
    select * into v_week from public.timesheet_weeks w where w.employee_id = e.id and w.week_start = v_ws;
    if v_week.status = 'approved' then
      v_skipped := v_skipped || jsonb_build_object('employee', e.name, 'employee_id', e.id, 'date', null, 'reason', 'week approved and locked');
      continue;
    end if;
    v_days := '{}';
    v_stats := '{}';
    for d in select generate_series(v_ws, v_ws + 6, interval '1 day')::date loop
      if extract(isodow from d) > 5 then continue; end if;
      v_hol := null;
      v_reason := case
        when e.start_date is not null and d < e.start_date then 'before the start of employment'
        when e.end_date is not null and d > e.end_date then 'after the end of employment'
        when exists (select 1 from public.time_entries t where t.employee_id = e.id and t.work_date = d) then 'already has hours'
        when exists (select 1 from public.time_off_requests r where r.employee_id = e.id and r.status = 'approved'
                      and d between r.start_date and r.end_date) then 'approved time off'
      end;
      if v_reason is null then
        select s.holiday into v_hol from public.timesheet_stat_days(d, d, e.id) s where s.source = 'holiday';
        if v_hol is not null then
          v_stats := v_stats || d;
          v_stat := v_stat || jsonb_build_object('employee', e.name, 'employee_id', e.id, 'date', d, 'holiday', v_hol);
          continue;
        end if;
        if exists (select 1 from public.holiday_off_dates(d, d)) then
          v_reason := case when exists (select 1 from public.company_holidays h
                                         where not h.hidden and h.day_off and d between h.start_date and h.end_date
                                           and h.kind in (select jsonb_array_elements_text(coalesce(v_set -> 'paid_holiday_kinds', '["statutory"]'))))
                           then 'stat holiday (not yet eligible for holiday pay)' else 'company day off' end;
        end if;
      end if;
      if v_reason is not null then
        v_skipped := v_skipped || jsonb_build_object('employee', e.name, 'employee_id', e.id, 'date', d, 'reason', v_reason);
      else
        v_days := v_days || d;
      end if;
    end loop;
    if cardinality(v_days) > 0 then
      v_filled := v_filled || jsonb_build_object('employee', e.name, 'employee_id', e.id, 'days', to_jsonb(v_days),
                                                 'hours', v_hours * cardinality(v_days));
    end if;
    if p_apply and cardinality(v_days) + cardinality(v_stats) > 0 then
      insert into public.time_entries (employee_id, work_date, kind, start_time, end_time, break_minutes, notes)
      select e.id, x, 'work', v_start, v_end, v_break, null from unnest(v_days) x;
      insert into public.time_entries (employee_id, work_date, kind, hours, notes)
      select e.id, x, 'stat', 0, null from unnest(v_stats) x;   -- hours = the employee's hours per day (trigger)
      perform public.ts_log(public.ts_week_id(e.id, v_ws), 'entered',
        jsonb_build_object('filled_for_everyone', true, 'days', cardinality(v_days), 'hours', v_hours * cardinality(v_days),
                           'stat_days', cardinality(v_stats)), null);
    end if;
  end loop;
  return jsonb_build_object('week_start', v_ws, 'start', to_char(v_start, 'HH24:MI'), 'end', to_char(v_end, 'HH24:MI'),
                            'break_minutes', v_break, 'hours_per_day', v_hours, 'filled', v_filled, 'skipped', v_skipped,
                            'stat', v_stat, 'applied', p_apply);
end;
$$;

-- Balances: 0074 adds the days of unpaid time off ("unpaid_days").
create or replace function public.employee_balances(p_employee uuid, p_year integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_hpd numeric;
  v_from date := make_date(p_year, 1, 1);
  v_to date := make_date(p_year, 12, 31);
  v_vac numeric; v_sick numeric; v_vac_ent numeric; v_sick_ent numeric;
  v_earned numeric; v_used numeric; v_unpaid numeric; v_unpaid_days integer;
begin
  if not public.ts_can_see(p_employee) then
    raise exception 'You do not have permission to see this timesheet.' using errcode = 'P0001';
  end if;
  select coalesce(e.hours_per_day, (public.payroll_settings() ->> 'hours_per_day')::numeric) into v_hpd
    from public.employees e where e.id = p_employee;
  select coalesce(sum(hours) filter (where kind = 'vacation'), 0), coalesce(sum(hours) filter (where kind = 'sick'), 0),
         coalesce(sum(hours) filter (where kind = 'banked'), 0), coalesce(sum(hours) filter (where kind = 'unpaid'), 0),
         count(distinct work_date) filter (where kind = 'unpaid')
    into v_vac, v_sick, v_used, v_unpaid, v_unpaid_days
    from public.time_entries where employee_id = p_employee and work_date between v_from and v_to;
  select coalesce(sum(credited) filter (where credited > 0), 0) into v_earned
    from public.banked_hours where employee_id = p_employee and work_date between v_from and v_to;
  v_vac_ent := public.leave_entitlement(p_employee, 'vacation', p_year);
  v_sick_ent := public.leave_entitlement(p_employee, 'sick', p_year);
  return jsonb_build_object(
    'year', p_year, 'hours_per_day', v_hpd,
    'years_of_service', round(public.years_of_service(p_employee, v_to), 1),
    'banked', jsonb_build_object('earned', v_earned, 'used', v_used, 'balance', public.ts_bank_balance(p_employee)),
    'vacation', jsonb_build_object('entitlement', v_vac_ent, 'used_days', round(v_vac / v_hpd, 2), 'used_hours', v_vac,
                                   'left', round(v_vac_ent - v_vac / v_hpd, 2)),
    'sick', jsonb_build_object('entitlement', v_sick_ent, 'used_days', round(v_sick / v_hpd, 2), 'used_hours', v_sick,
                               'left', round(v_sick_ent - v_sick / v_hpd, 2)),
    'unpaid_hours', v_unpaid, 'unpaid_days', v_unpaid_days);
end;
$$;

-- ===========================================================================
-- 4. Totals for any dates (the payroll report's "Dates" view)
-- ===========================================================================
-- Per employee the person may see: worked, banked used, vacation, sick, stat
-- holiday (hours and days), unpaid days and banked earned of the days in the
-- range. Overtime is worked out per pay week: a pay week counts in the range
-- it ENDS in (so back-to-back ranges never count it twice). Paid regular /
-- overtime and total paid as in the weekly report.
create or replace function public.timesheet_range_totals(p_from date, p_to date, p_employee uuid default null)
returns table (
  employee_id uuid, employee_name text, user_email text, pay_type text, department_id uuid,
  worked numeric, banked_used numeric, vacation numeric, sick numeric, stat numeric, stat_days integer, unpaid_days integer,
  earned_regular numeric, earned_overtime numeric, overtime numeric, paid_regular numeric, paid_overtime numeric, total_paid numeric,
  weeks integer, weeks_open integer, needs_review boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.require_perm('timesheets.reports.range', 'view');
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'Choose a start date on or before the end date.' using errcode = '22023';
  end if;
  if p_to - p_from > 3700 then raise exception 'Choose at most 10 years.' using errcode = '22023'; end if;
  return query
    with emp as (
      select e.* from public.employees e where (p_employee is null or e.id = p_employee) and public.ts_can_see(e.id)),
    d as (
      select t.employee_id,
             coalesce(sum(t.hours) filter (where t.kind = 'work'), 0) worked,
             coalesce(sum(t.hours) filter (where t.kind = 'banked'), 0) banked_used,
             coalesce(sum(t.hours) filter (where t.kind = 'vacation'), 0) vacation,
             coalesce(sum(t.hours) filter (where t.kind = 'sick'), 0) sick,
             count(distinct t.work_date) filter (where t.kind = 'unpaid')::int unpaid_days,
             bool_or(t.needs_review) review
        from public.time_entries t join emp e on e.id = t.employee_id
       where t.work_date between p_from and p_to
       group by t.employee_id),
    s as (
      select x.employee_id, sum(x.hours) hours, count(*)::int days
        from public.timesheet_stat_days(p_from, p_to, p_employee) x group by x.employee_id),
    b as (
      select bh.employee_id,
             coalesce(sum(bh.hours) filter (where bh.source = 'regular'), 0) er,
             bool_or(bh.needs_review) review
        from public.banked_hours bh join emp e on e.id = bh.employee_id
       where bh.kind <> 'adjust' and bh.work_date between p_from and p_to
       group by bh.employee_id),
    w as (
      select r.employee_id, sum(r.overtime) ot, sum(r.earned_overtime) eo, count(*)::int n,
             count(*) filter (where r.status <> 'approved' and (r.entries > 0 or r.stat > 0))::int open_n
        from public.timesheet_week_rows(p_from - 6, p_to, p_employee) r
       where r.week_start + 6 between p_from and p_to
       group by r.employee_id),
    ids as (select x.employee_id from d x union select x.employee_id from s x union select x.employee_id from b x
            union select x.employee_id from w x where x.ot > 0 or x.eo > 0)
    select e.id, e.name, e.user_email, e.pay_type, e.department_id,
           coalesce(d.worked, 0), coalesce(d.banked_used, 0), coalesce(d.vacation, 0), coalesce(d.sick, 0),
           coalesce(s.hours, 0), coalesce(s.days, 0), coalesce(d.unpaid_days, 0),
           coalesce(b.er, 0), coalesce(w.eo, 0), coalesce(w.ot, 0),
           greatest(0, coalesce(d.worked, 0) + coalesce(d.banked_used, 0) - coalesce(w.ot, 0) - coalesce(b.er, 0)),
           greatest(0, coalesce(w.ot, 0) - coalesce(w.eo, 0)),
           greatest(0, coalesce(d.worked, 0) + coalesce(d.banked_used, 0) - coalesce(w.ot, 0) - coalesce(b.er, 0))
             + greatest(0, coalesce(w.ot, 0) - coalesce(w.eo, 0))
             + coalesce(s.hours, 0) + coalesce(d.vacation, 0) + coalesce(d.sick, 0),
           coalesce(w.n, 0), coalesce(w.open_n, 0), coalesce(d.review, false) or coalesce(b.review, false)
      from ids join emp e on e.id = ids.employee_id
      left join d on d.employee_id = e.id
      left join s on s.employee_id = e.id
      left join b on b.employee_id = e.id
      left join w on w.employee_id = e.id
     order by e.name;
end;
$$;

-- ===========================================================================
-- 5. Access lockdown (the full block of the latest migration (0073), unchanged)
-- ===========================================================================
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
-- 0063 internals: only through the triggers and functions above.
revoke execute on function public.crating_pick_apply(uuid, text), public.board_cards_crating_pick(),
  public.crate_machines_link_plan(), public.crates_unlink_plan() from authenticated;
-- 0064 internals: the signature resolver and the sending check for other people.
revoke execute on function public.email_signature_for(text) from authenticated;
grant execute on function public.email_signature_for(text) to service_role;
revoke execute on function public.email_sending_check(text) from authenticated;
grant execute on function public.email_sending_check(text) to service_role;
revoke execute on function public.email_signature_resolve(text), public.email_signature_fill(text, text),
  public.email_signature_targets_for(text), public.user_mailboxes_domain_check() from authenticated;
-- 0065 internals: only through the triggers and functions above.
revoke execute on function public.proto_event(uuid, text, text), public.proto_check_lock(uuid, date),
  public.proto_sync_board_shares(uuid), public.proto_hours_rows(uuid, date, date), public.proto_projects_fill(),
  public.proto_materials_fill(), public.proto_log_keep_version(), public.proto_log_kind_check(),
  public.option_lists_rename_proto(), public.proto_task_name(uuid, uuid) from authenticated;
-- 0066 internals: only through the functions above and the hourly job.
revoke execute on function public.subscription_event(uuid, text, text), public.subscription_recipients(uuid),
  public.subscription_tell(uuid, text, text, text, text), public.subscriptions_tick() from authenticated;
-- 0068 internals: other people's profiles with phones, placeholder values of
-- other people, the name trigger and the edit check.
revoke execute on function public.profile_json(text), public.profile_placeholders(text),
  public.allowed_users_profile(), public.profile_check_edit(text) from authenticated;
-- 0069 internals: only through the trigger.
revoke execute on function public.orders_number_history() from authenticated;

-- 0070 internals: codes are only made and read through the functions above;
-- the public page's lookup is for the Edge Function (service role) only.
revoke execute on function public.tracking_make_code(), public.tracking_ensure_code(uuid), public.orders_tracking_code(),
  public.tracking_order_state(uuid), public.tracking_order_data(uuid), public.files_customer_update_log() from authenticated, anon;
revoke execute on function public.tracking_lookup(text, text), public.tracking_letterhead() from authenticated, anon, public;
grant execute on function public.tracking_lookup(text, text), public.tracking_letterhead() to service_role;
-- 0071: contact_search() is for everyone signed in (checked inside); never for visitors.
revoke execute on function public.contact_search(text, integer, uuid[], text) from anon, public;
grant execute on function public.contact_search(text, integer, uuid[], text) to authenticated;
-- 0072: the who-changed trigger is internal; live_can_see() is used by the
-- record_changes policy with the reader's own permissions.
revoke execute on function public.live_record_change() from authenticated, anon, public;
revoke execute on function public.live_can_see(text, uuid) from anon, public;
grant execute on function public.live_can_see(text, uuid) to authenticated;

-- 0073 internals: copying / applying a template and the result trigger run as
-- the system; the sign-off, comparisons and Apply to Open Checklists check
-- their own permissions.
revoke execute on function public.build_sync_checklist(uuid, uuid, text, date), public.board_items_record_result(),
  public.build_checklist_items_children() from authenticated, anon, public;

-- 0074: the unassigned list and the stat days check their own permissions
-- (the alerts view calls the list as the signed-in person).
revoke execute on function public.service_unassigned_list(), public.assign_service_work(jsonb),
  public.timesheet_stat_days(date, date, uuid), public.timesheet_range_totals(date, date, uuid) from anon, public;
