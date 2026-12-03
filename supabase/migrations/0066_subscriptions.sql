-- 0066 Subscriptions: the software and services the company pays for.
--
-- Builds on the `subscriptions` table of 0062 (Admin → Budgets), so the
-- money-spent figures of the weekly summary and Custom Reports (subscription_cost)
-- keep working and now follow renewals and cancellations.
--
-- Sections (run this whole file once in the Supabase SQL Editor):
--   1. More details per subscription (plan, renewal date, payment method label,
--      account owner, login page, status, reminder choices)
--   2. Users, people to remind, history, renewal decisions, "do you still use it?"
--   3. Who may see and do what (permission-based; costs only with subscriptions.costs)
--   4. The list the app reads (subscription_list) and the totals
--   5. Saving, archiving, deciding (Keep / Cancel before renewal / Not using it), answering
--   6. Reminders before renewal and renewal dates moving on (subscriptions_tick, hourly job)
--   7. Settings (Admin → Subscriptions), start page
--   8. Access lockdown

-- ===========================================================================
-- 1. More details per subscription
-- ===========================================================================
alter table public.subscriptions add column if not exists plan            text check (plan is null or char_length(plan) <= 120);
alter table public.subscriptions add column if not exists renewal_date    date;
alter table public.subscriptions add column if not exists payment_method  text check (payment_method is null or char_length(payment_method) <= 80);
alter table public.subscriptions add column if not exists owner_email     text references public.allowed_users (email) on update cascade on delete set null;
alter table public.subscriptions add column if not exists login_url       text check (login_url is null or (char_length(login_url) <= 500 and login_url ~* '^https?://[^\s]+$'));
alter table public.subscriptions add column if not exists status          text not null default 'active' check (status in ('active', 'cancel_pending', 'cancelled'));
alter table public.subscriptions add column if not exists remind_days     integer[];
alter table public.subscriptions add column if not exists notify_users    boolean not null default true;
alter table public.subscriptions add column if not exists notify_owner    boolean not null default true;
alter table public.subscriptions add column if not exists notify_admins   boolean not null default false;
alter table public.subscriptions add column if not exists cancelled_on    date;
alter table public.subscriptions add column if not exists updated_by_name text;
-- Notes may be longer now (plain text).
alter table public.subscriptions drop constraint if exists subscriptions_notes_check;
alter table public.subscriptions add constraint subscriptions_notes_check check (notes is null or char_length(notes) <= 2000);
-- A label such as "Visa ending 4242" or "Company Amex": never a card number.
alter table public.subscriptions drop constraint if exists subscriptions_payment_method_no_card;
alter table public.subscriptions add constraint subscriptions_payment_method_no_card
  check (payment_method is null or regexp_replace(payment_method, '[\s.-]', '', 'g') !~ '\d{7,}');
alter table public.subscriptions drop constraint if exists subscriptions_remind_days_check;
alter table public.subscriptions add constraint subscriptions_remind_days_check
  check (remind_days is null or (cardinality(remind_days) <= 6 and 0 <= all (remind_days) and 365 >= all (remind_days)));

-- ===========================================================================
-- 2. Users, people to remind, history, decisions, usage checks
-- ===========================================================================
create table if not exists public.subscription_users (
  subscription_id uuid not null references public.subscriptions (id) on delete cascade,
  user_email      text not null references public.allowed_users (email) on update cascade on delete cascade,
  added_at        timestamptz not null default now(),
  primary key (subscription_id, user_email)
);
create index if not exists subscription_users_user_idx on public.subscription_users (user_email);

-- Extra people reminded about a renewal (besides the users, the owner and the admins).
create table if not exists public.subscription_notify_people (
  subscription_id uuid not null references public.subscriptions (id) on delete cascade,
  user_email      text not null references public.allowed_users (email) on update cascade on delete cascade,
  primary key (subscription_id, user_email)
);

create table if not exists public.subscription_events (
  id              bigserial primary key,
  subscription_id uuid not null references public.subscriptions (id) on delete cascade,
  at              timestamptz not null default now(),
  by_name         text,
  kind            text not null,
  text            text not null
);
create index if not exists subscription_events_sub_idx on public.subscription_events (subscription_id, at);

-- Keep / Cancel before renewal / Not using it, per renewal date.
create table if not exists public.subscription_decisions (
  id              uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references public.subscriptions (id) on delete cascade,
  renewal_date    date,
  decision        text not null check (decision in ('keep', 'cancel', 'not_using')),
  note            text check (note is null or char_length(note) <= 500),
  by_email        text,
  by_name         text,
  at              timestamptz not null default now()
);
create index if not exists subscription_decisions_sub_idx on public.subscription_decisions (subscription_id, at desc);

-- "Do you still use it?" questions sent to the users.
create table if not exists public.subscription_usage_checks (
  id              uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references public.subscriptions (id) on delete cascade,
  user_email      text not null references public.allowed_users (email) on update cascade on delete cascade,
  renewal_date    date,
  asked_at        timestamptz not null default now(),
  asked_by_name   text,
  answer          text check (answer in ('using', 'not_using')),
  answered_at     timestamptz,
  note            text check (note is null or char_length(note) <= 500)
);
create unique index if not exists subscription_usage_checks_open on public.subscription_usage_checks (subscription_id, user_email) where answer is null;

insert into public.notification_kinds (kind, label, description, sort_order, default_modes, required_channels) values
  ('subscription_renewal', 'Subscription renews soon',
   'A subscription you use, own or watch renews soon: Keep it, cancel it before renewal, or ask whether people still use it.', 99,
   '{"app": "on", "push": "off", "email": "instant", "desktop": "on"}', '{}'),
  ('subscription_usage_check', 'Do you still use a subscription?',
   'Someone asks whether you still use a subscription before it renews.', 100,
   '{"app": "on", "push": "on", "email": "instant", "desktop": "on"}', '{}'),
  ('subscription_decision', 'Decision about a subscription',
   'Someone chose to keep or cancel a subscription you own or watch, or answered whether they still use it.', 101,
   '{"app": "on", "push": "off", "email": "off", "desktop": "on"}', '{}')
on conflict (kind) do nothing;

-- ===========================================================================
-- 3. Who may see and do what
-- ===========================================================================
-- Costs and the payment method: subscriptions.costs (or the finance people and Admin → Budgets).
create or replace function public.subscription_sees_costs()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.has_perm('subscriptions.costs', 'view') or public.can_admin('budgets') or public.has_perm('finance', 'view');
$$;

-- Every subscription with "subscriptions"; with "subscriptions.mine" only the ones
-- the person uses or owns.
create or replace function public.subscription_visible(p_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_allowed_user() and (
       public.has_perm('subscriptions', 'view') or public.can_admin('budgets') or public.has_perm('finance', 'view')
    or (public.has_perm('subscriptions.mine', 'view') and (
          exists (select 1 from public.subscriptions s where s.id = p_id and s.owner_email = public.current_user_email())
       or exists (select 1 from public.subscription_users u where u.subscription_id = p_id and u.user_email = public.current_user_email()))));
$$;

create or replace function public.subscription_can_edit()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.has_perm('subscriptions.edit', 'edit') or public.can_admin('budgets');
$$;

-- Keep / Cancel / Not using it: subscriptions.decide, or the account owner.
create or replace function public.subscription_can_decide(p_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.subscription_visible(p_id) and (
       public.has_perm('subscriptions.decide', 'edit') or public.can_admin('budgets')
    or exists (select 1 from public.subscriptions s where s.id = p_id and s.owner_email = public.current_user_email()));
$$;

-- The base table holds the money: only for people who may see costs. Everyone
-- else reads subscription_list, which leaves the money out.
drop policy if exists "Finance and budget admins" on public.subscriptions;
create policy "Subscription readers with costs" on public.subscriptions for select to authenticated
  using ((select public.subscription_sees_costs()) and (select public.subscription_visible(id)));

alter table public.subscription_users enable row level security;
create policy "Subscription readers" on public.subscription_users for select to authenticated
  using ((select public.subscription_visible(subscription_id)));
alter table public.subscription_notify_people enable row level security;
create policy "Subscription readers" on public.subscription_notify_people for select to authenticated
  using ((select public.subscription_visible(subscription_id)));
alter table public.subscription_events enable row level security;
create policy "Subscription readers" on public.subscription_events for select to authenticated
  using ((select public.subscription_visible(subscription_id)));
alter table public.subscription_decisions enable row level security;
create policy "Subscription readers" on public.subscription_decisions for select to authenticated
  using ((select public.subscription_visible(subscription_id)));
alter table public.subscription_usage_checks enable row level security;
create policy "Subscription readers" on public.subscription_usage_checks for select to authenticated
  using ((select public.subscription_visible(subscription_id)) or user_email = (select public.current_user_email()));
-- Everything is written through the functions below.

-- ===========================================================================
-- 4. The list the app reads, and the totals
-- ===========================================================================
-- Monthly cost in CAD (USD × the exchange rate of Admin → Freight Settings, like the reports).
create or replace function public.subscription_monthly_cad(p_amount numeric, p_currency text, p_period text)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select round(public.rpt_cad(p_amount, p_currency)
               * case p_period when 'week' then 52.0 / 12 when 'month' then 1 when 'quarter' then 1.0 / 3 else 1.0 / 12 end, 2);
$$;

create or replace function public.subscription_period_interval(p_period text)
returns interval
language sql
immutable
as $$
  select case p_period when 'week' then interval '7 days' when 'month' then interval '1 month'
                       when 'quarter' then interval '3 months' else interval '1 year' end;
$$;

-- One row per subscription the person may see. Money columns are empty without
-- permission to see costs (definer view, like order_summary).
create or replace view public.subscription_list as
select s.id, s.name, s.vendor, s.plan, s.period, s.renewal_date, s.status, s.start_date, s.end_date, s.cancelled_on,
       s.owner_email,
       (select coalesce(nullif(btrim(a.name), ''), a.email) from public.allowed_users a where a.email = s.owner_email) as owner_name,
       s.login_url, s.notes, s.remind_days, s.notify_users, s.notify_owner, s.notify_admins,
       s.archived, s.created_at, s.created_by_name, s.updated_at, s.updated_by_name,
       case when public.subscription_sees_costs() then s.amount end as amount,
       case when public.subscription_sees_costs() then s.currency end as currency,
       case when public.subscription_sees_costs() then s.payment_method end as payment_method,
       case when public.subscription_sees_costs() and s.status <> 'cancelled' then public.subscription_monthly_cad(s.amount, s.currency, s.period) end as monthly_cad,
       case when public.subscription_sees_costs() and s.status <> 'cancelled' then round(public.subscription_monthly_cad(s.amount, s.currency, s.period) * 12, 2) end as yearly_cad,
       u.users_count,
       case when public.subscription_sees_costs() and s.status <> 'cancelled' and u.users_count > 0
            then round(public.subscription_monthly_cad(s.amount, s.currency, s.period) / u.users_count, 2) end as monthly_per_user_cad,
       coalesce(u.users, '[]'::jsonb) as users,
       exists (select 1 from public.subscription_users x where x.subscription_id = s.id and x.user_email = public.current_user_email()) as i_use,
       (select jsonb_build_object('decision', d.decision, 'by_name', d.by_name, 'at', d.at, 'note', d.note)
          from public.subscription_decisions d
         where d.subscription_id = s.id and d.renewal_date is not distinct from s.renewal_date
         order by d.at desc limit 1) as decision,
       (select count(*)::integer from public.subscription_usage_checks c where c.subscription_id = s.id and c.answer is null) as open_checks,
       (select c.id from public.subscription_usage_checks c
         where c.subscription_id = s.id and c.answer is null and c.user_email = public.current_user_email()) as my_open_check,
       public.subscription_can_edit() as can_edit,
       public.subscription_can_decide(s.id) as can_decide
  from public.subscriptions s
  left join lateral (
    select count(*)::integer as users_count,
           jsonb_agg(jsonb_build_object('email', a.email, 'name', coalesce(nullif(btrim(a.name), ''), a.email)) order by a.name) as users
      from public.subscription_users x join public.allowed_users a on a.email = x.user_email
     where x.subscription_id = s.id) u on true
 where public.subscription_visible(s.id);
grant select on public.subscription_list to authenticated;

-- Totals for the Subscriptions page (costs only): per month and year now, spent
-- this year so far (the same subscription_cost the money-spent reports use),
-- renewals in the next days.
create or replace function public.subscription_totals()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_today date := public.halifax_today();
  v_horizon integer := coalesce((public.subscription_settings() ->> 'horizon_days')::integer, 60);
begin
  if not public.subscription_sees_costs() then
    raise exception 'You do not have permission to see subscription costs.' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'monthly_cad', coalesce((select sum(public.subscription_monthly_cad(amount, currency, period)) from public.subscriptions
                              where not archived and status <> 'cancelled'), 0),
    'yearly_cad', coalesce((select round(sum(public.subscription_monthly_cad(amount, currency, period)) * 12, 2) from public.subscriptions
                             where not archived and status <> 'cancelled'), 0),
    'spent_this_year_cad', public.subscription_cost(make_date(extract(year from v_today)::int, 1, 1), v_today),
    'spent_last_year_cad', public.subscription_cost(make_date(extract(year from v_today)::int - 1, 1, 1), make_date(extract(year from v_today)::int - 1, 12, 31)),
    'renewing_soon_cad', coalesce((select sum(public.rpt_cad(amount, currency)) from public.subscriptions
                                    where not archived and status = 'active' and renewal_date between v_today and v_today + v_horizon), 0),
    'horizon_days', v_horizon,
    'active', (select count(*) from public.subscriptions where not archived and status <> 'cancelled'),
    'exchange_rate', public.rpt_rate());
end;
$$;

-- People for the pickers (users, owner, people to remind).
create or replace function public.subscription_people()
returns table (email text, name text)
language sql
stable
security definer
set search_path = public
as $$
  select a.email, coalesce(nullif(btrim(a.name), ''), a.email)
    from public.allowed_users a
   where public.subscription_can_edit()
   order by 2;
$$;

-- ===========================================================================
-- 5. Saving, archiving, deciding, answering
-- ===========================================================================
create or replace function public.subscription_event(p_id uuid, p_kind text, p_text text)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.subscription_events (subscription_id, by_name, kind, text)
  values (p_id, public.current_user_name(), p_kind, left(p_text, 2000));
$$;

-- New subscription or a change (only the keys sent change). p: {id?, name, vendor,
-- plan, amount, currency, period, start_date, end_date, renewal_date, payment_method,
-- owner_email, login_url, notes, status, remind_days (null = the default), notify_users,
-- notify_owner, notify_admins, users [emails], notify_people [emails]}
create or replace function public.save_subscription(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old public.subscriptions;
  v_new public.subscriptions;
  v_id  uuid := nullif(p ->> 'id', '')::uuid;
  e     text;
begin
  if not public.subscription_can_edit() then
    raise exception 'You do not have permission to change subscriptions.' using errcode = '42501';
  end if;
  if v_id is not null then
    select * into v_old from public.subscriptions where id = v_id;
    if v_old.id is null then raise exception 'That subscription could not be found.' using errcode = 'P0002'; end if;
    v_new := v_old;
  else
    v_new.currency := 'CAD';
    v_new.period := 'month';
    v_new.status := 'active';
    v_new.start_date := public.halifax_today();
    v_new.notify_users := true;
    v_new.notify_owner := true;
    v_new.notify_admins := false;
  end if;
  if p ? 'name' then v_new.name := btrim(coalesce(p ->> 'name', '')); end if;
  if p ? 'vendor' then v_new.vendor := nullif(btrim(coalesce(p ->> 'vendor', '')), ''); end if;
  if p ? 'plan' then v_new.plan := nullif(btrim(coalesce(p ->> 'plan', '')), ''); end if;
  if p ? 'amount' then v_new.amount := coalesce(nullif(p ->> 'amount', '')::numeric, 0); end if;
  if p ? 'currency' then v_new.currency := coalesce(nullif(p ->> 'currency', ''), 'CAD'); end if;
  if p ? 'period' then v_new.period := coalesce(nullif(p ->> 'period', ''), 'month'); end if;
  if p ? 'start_date' then v_new.start_date := nullif(p ->> 'start_date', '')::date; end if;
  if p ? 'end_date' then v_new.end_date := nullif(p ->> 'end_date', '')::date; end if;
  if p ? 'renewal_date' then v_new.renewal_date := nullif(p ->> 'renewal_date', '')::date; end if;
  if p ? 'payment_method' then v_new.payment_method := nullif(btrim(coalesce(p ->> 'payment_method', '')), ''); end if;
  if p ? 'owner_email' then v_new.owner_email := lower(nullif(btrim(coalesce(p ->> 'owner_email', '')), '')); end if;
  if p ? 'login_url' then v_new.login_url := nullif(btrim(coalesce(p ->> 'login_url', '')), ''); end if;
  if p ? 'notes' then v_new.notes := nullif(btrim(coalesce(p ->> 'notes', '')), ''); end if;
  if p ? 'status' then v_new.status := coalesce(nullif(p ->> 'status', ''), 'active'); end if;
  if p ? 'remind_days' then
    v_new.remind_days := case when jsonb_typeof(p -> 'remind_days') = 'array'
      then (select array_agg(distinct x::int order by x::int desc) from jsonb_array_elements_text(p -> 'remind_days') x) end;
  end if;
  if p ? 'notify_users' then v_new.notify_users := coalesce((p ->> 'notify_users')::boolean, true); end if;
  if p ? 'notify_owner' then v_new.notify_owner := coalesce((p ->> 'notify_owner')::boolean, true); end if;
  if p ? 'notify_admins' then v_new.notify_admins := coalesce((p ->> 'notify_admins')::boolean, false); end if;

  if coalesce(v_new.name, '') = '' then raise exception 'Enter the name of the subscription.' using errcode = '22023'; end if;
  if v_new.start_date is null then raise exception 'Enter the date the subscription started.' using errcode = '22023'; end if;
  if v_new.end_date is not null and v_new.end_date < v_new.start_date then
    raise exception 'The end date cannot be before the start date.' using errcode = '22023';
  end if;
  if v_new.period not in ('week', 'month', 'quarter', 'year') then raise exception 'Choose how often it is billed.' using errcode = '22023'; end if;
  if v_new.currency not in ('CAD', 'USD') then raise exception 'Choose CAD or USD.' using errcode = '22023'; end if;
  if v_new.amount < 0 then raise exception 'The cost cannot be negative.' using errcode = '22023'; end if;
  if v_new.payment_method is not null and regexp_replace(v_new.payment_method, '[\s.-]', '', 'g') ~ '\d{7,}' then
    raise exception 'Enter only a label for the payment method, for example “Visa ending 4242” or “Company Amex”. Never enter a card number.' using errcode = '22023';
  end if;
  if v_new.login_url is not null and v_new.login_url !~* '^https?://[^\s]+$' then
    raise exception 'The login page must be a web address starting with https://' using errcode = '22023';
  end if;
  if v_new.owner_email is not null and not exists (select 1 from public.allowed_users a where a.email = v_new.owner_email) then
    raise exception 'The account owner must be someone with access to the app.' using errcode = '22023';
  end if;
  if v_new.status = 'cancelled' and v_new.end_date is null then
    v_new.end_date := greatest(v_new.start_date, coalesce(v_new.renewal_date - 1, public.halifax_today()));
  end if;
  if v_new.status = 'cancelled' and v_old.status is distinct from 'cancelled' then v_new.cancelled_on := public.halifax_today(); end if;
  if v_new.status <> 'cancelled' and v_old.status = 'cancelled' then
    v_new.cancelled_on := null;
    if v_new.end_date = v_old.end_date then v_new.end_date := null; end if;
  end if;

  if v_id is null then
    insert into public.subscriptions (name, vendor, plan, amount, currency, period, start_date, end_date, renewal_date, payment_method,
                                      owner_email, login_url, notes, status, remind_days, notify_users, notify_owner, notify_admins,
                                      cancelled_on, created_by_name, updated_by_name)
    values (v_new.name, v_new.vendor, v_new.plan, v_new.amount, v_new.currency, v_new.period, v_new.start_date, v_new.end_date,
            v_new.renewal_date, v_new.payment_method, v_new.owner_email, v_new.login_url, v_new.notes, v_new.status, v_new.remind_days,
            v_new.notify_users, v_new.notify_owner, v_new.notify_admins, v_new.cancelled_on, public.current_user_name(), public.current_user_name())
    returning id into v_id;
    perform public.subscription_event(v_id, 'created', 'Subscription added');
  else
    update public.subscriptions
       set name = v_new.name, vendor = v_new.vendor, plan = v_new.plan, amount = v_new.amount, currency = v_new.currency,
           period = v_new.period, start_date = v_new.start_date, end_date = v_new.end_date, renewal_date = v_new.renewal_date,
           payment_method = v_new.payment_method, owner_email = v_new.owner_email, login_url = v_new.login_url, notes = v_new.notes,
           status = v_new.status, remind_days = v_new.remind_days, notify_users = v_new.notify_users, notify_owner = v_new.notify_owner,
           notify_admins = v_new.notify_admins, cancelled_on = v_new.cancelled_on, updated_at = now(), updated_by_name = public.current_user_name()
     where id = v_id;
    if (v_new.amount, v_new.currency, v_new.period) is distinct from (v_old.amount, v_old.currency, v_old.period) then
      perform public.subscription_event(v_id, 'cost', 'Cost changed to ' || v_new.amount || ' ' || v_new.currency || ' a ' || v_new.period);
    end if;
    if v_new.renewal_date is distinct from v_old.renewal_date then
      perform public.subscription_event(v_id, 'renewal', 'Renewal date changed to ' || coalesce(to_char(v_new.renewal_date, 'Mon DD, YYYY'), 'none'));
    end if;
    if v_new.status is distinct from v_old.status then
      perform public.subscription_event(v_id, 'status', case v_new.status when 'active' then 'Set to active'
        when 'cancel_pending' then 'To be cancelled before renewal' else 'Cancelled' end);
    end if;
    if v_new.owner_email is distinct from v_old.owner_email then
      perform public.subscription_event(v_id, 'owner', 'Account owner changed to '
        || coalesce((select coalesce(nullif(btrim(a.name), ''), a.email) from public.allowed_users a where a.email = v_new.owner_email), 'nobody'));
    end if;
  end if;

  if p ? 'users' then
    delete from public.subscription_users where subscription_id = v_id
       and user_email not in (select lower(x) from jsonb_array_elements_text(coalesce(p -> 'users', '[]'::jsonb)) x);
    for e in select distinct lower(x) from jsonb_array_elements_text(coalesce(p -> 'users', '[]'::jsonb)) x loop
      if not exists (select 1 from public.allowed_users a where a.email = e) then
        raise exception 'One of the people chosen does not have access to the app.' using errcode = '22023';
      end if;
      insert into public.subscription_users (subscription_id, user_email) values (v_id, e) on conflict do nothing;
    end loop;
  end if;
  if p ? 'notify_people' then
    delete from public.subscription_notify_people where subscription_id = v_id
       and user_email not in (select lower(x) from jsonb_array_elements_text(coalesce(p -> 'notify_people', '[]'::jsonb)) x);
    for e in select distinct lower(x) from jsonb_array_elements_text(coalesce(p -> 'notify_people', '[]'::jsonb)) x loop
      if not exists (select 1 from public.allowed_users a where a.email = e) then
        raise exception 'One of the people chosen does not have access to the app.' using errcode = '22023';
      end if;
      insert into public.subscription_notify_people (subscription_id, user_email) values (v_id, e) on conflict do nothing;
    end loop;
  end if;
  -- Admin lines never hold the payment method or amounts of other people's choices beyond what was sent.
  perform public.log_admin_action('subscriptions', v_id::text, null, p - 'notes');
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
  if not public.subscription_can_edit() then
    raise exception 'You do not have permission to change subscriptions.' using errcode = '42501';
  end if;
  update public.subscriptions set archived = p_archived, updated_at = now(), updated_by_name = public.current_user_name() where id = p_id;
  if not found then raise exception 'That subscription could not be found.' using errcode = 'P0002'; end if;
  perform public.subscription_event(p_id, 'archive', case when p_archived then 'Archived' else 'Restored' end);
  perform public.log_admin_action('subscriptions', p_id::text, null, jsonb_build_object('archived', p_archived));
end;
$$;

-- Internal: who is reminded about a subscription (the users, the owner, the admins
-- and the extra people, as chosen on the subscription), only people who can open it.
create or replace function public.subscription_recipients(p_id uuid)
returns setof text
language sql
stable
security definer
set search_path = public
as $$
  with s as (select * from public.subscriptions where id = p_id),
  r as (
    select u.user_email e from public.subscription_users u, s where u.subscription_id = s.id and s.notify_users
    union select s.owner_email from s where s.notify_owner and s.owner_email is not null
    union select a.email from public.allowed_users a, s
           where s.notify_admins and (a.role = 'admin' or public.perm_of(a.email, 'admin.subscriptions', 'edit'))
    union select n.user_email from public.subscription_notify_people n, s where n.subscription_id = s.id)
  select distinct r.e from r
   where r.e is not null
     and (public.perm_of(r.e, 'subscriptions')
          or (public.perm_of(r.e, 'subscriptions.mine')
              and (r.e = (select owner_email from s)
                   or exists (select 1 from public.subscription_users u where u.subscription_id = p_id and u.user_email = r.e))));
$$;

-- Internal: tell the reminder people (except the person who acted).
create or replace function public.subscription_tell(p_id uuid, p_kind text, p_title text, p_body text, p_dedupe text default null)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n integer;
begin
  insert into public.notifications (user_email, kind, title, body, link, dedupe_key)
  select r, p_kind, left(p_title, 300), left(p_body, 2000), '/subscriptions/' || p_id,
         case when p_dedupe is null then null else p_dedupe end
    from public.subscription_recipients(p_id) r
   where r is distinct from public.current_user_email()
  on conflict do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- Keep / Cancel before renewal / Not using it (asks every user whether they still use it).
create or replace function public.decide_subscription(p_id uuid, p_decision text, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  s     public.subscriptions;
  v_n   integer := 0;
  v_who text := public.current_user_name();
  v_when text;
begin
  if not public.subscription_can_decide(p_id) then
    raise exception 'Only the account owner or someone allowed to decide about subscriptions can do this.' using errcode = '42501';
  end if;
  if p_decision not in ('keep', 'cancel', 'not_using') then raise exception 'Choose Keep, Cancel Before Renewal or Not Using It.' using errcode = '22023'; end if;
  select * into s from public.subscriptions where id = p_id;
  if s.archived or s.status = 'cancelled' then raise exception 'This subscription is no longer active.' using errcode = '22023'; end if;
  v_when := coalesce(' on ' || to_char(s.renewal_date, 'Mon DD, YYYY'), '');
  insert into public.subscription_decisions (subscription_id, renewal_date, decision, note, by_email, by_name)
  values (p_id, s.renewal_date, p_decision, nullif(btrim(coalesce(p_note, '')), ''), public.current_user_email(), v_who);

  if p_decision = 'keep' then
    update public.subscriptions set status = 'active', updated_at = now(), updated_by_name = v_who where id = p_id;
    perform public.subscription_event(p_id, 'decision', 'Keep: it renews' || v_when);
    perform public.subscription_tell(p_id, 'subscription_decision', v_who || ' chose to keep ' || s.name,
      'It renews' || v_when || '.' || coalesce(E'\n' || nullif(btrim(coalesce(p_note, '')), ''), ''));
  elsif p_decision = 'cancel' then
    update public.subscriptions set status = 'cancel_pending', updated_at = now(), updated_by_name = v_who where id = p_id;
    perform public.subscription_event(p_id, 'decision', 'Cancel before renewal' || v_when);
    perform public.subscription_tell(p_id, 'subscription_decision', v_who || ' chose to cancel ' || s.name || ' before renewal',
      'Cancel it with ' || coalesce(s.vendor, 'the vendor') || ' before' || coalesce(' ' || to_char(s.renewal_date, 'Mon DD, YYYY'), ' it renews')
      || '. On that day the app marks it as cancelled.' || coalesce(E'\n' || nullif(btrim(coalesce(p_note, '')), ''), ''));
  else
    if not exists (select 1 from public.subscription_users where subscription_id = p_id) then
      raise exception 'Nobody is listed as using this subscription. Add its users first (Edit), or choose Keep or Cancel Before Renewal.' using errcode = '22023';
    end if;
    insert into public.subscription_usage_checks (subscription_id, user_email, renewal_date, asked_by_name)
    select p_id, u.user_email, s.renewal_date, v_who from public.subscription_users u
     where u.subscription_id = p_id
    on conflict (subscription_id, user_email) where answer is null do nothing;
    get diagnostics v_n = row_count;
    insert into public.notifications (user_email, kind, title, body, link)
    select u.user_email, 'subscription_usage_check', 'Do you still use ' || s.name || '?',
           v_who || ' asks before it renews' || v_when || '. Answer on the subscription page: I Still Use It, or I No Longer Use It.',
           '/subscriptions/' || p_id || '?answer=1'
      from public.subscription_users u
     where u.subscription_id = p_id and u.user_email is distinct from public.current_user_email();
    perform public.subscription_event(p_id, 'decision', 'Asked ' || v_n || ' user' || case when v_n = 1 then '' else 's' end || ' whether they still use it');
  end if;
  return jsonb_build_object('decision', p_decision, 'asked', v_n);
end;
$$;

-- The signed-in person answers "do you still use it?" (their open question).
create or replace function public.answer_subscription_usage(p_id uuid, p_using boolean, p_note text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_check uuid;
  v_name  text;
begin
  select id into v_check from public.subscription_usage_checks
   where subscription_id = p_id and user_email = public.current_user_email() and answer is null;
  if v_check is null then raise exception 'You have not been asked about this subscription.' using errcode = '22023'; end if;
  update public.subscription_usage_checks
     set answer = case when p_using then 'using' else 'not_using' end, answered_at = now(), note = nullif(btrim(coalesce(p_note, '')), '')
   where id = v_check;
  select name into v_name from public.subscriptions where id = p_id;
  perform public.subscription_event(p_id, 'usage', public.current_user_name() || case when p_using then ' still uses it' else ' no longer uses it' end);
  -- The owner and the people who decide hear about it.
  insert into public.notifications (user_email, kind, title, body, link)
  select r, 'subscription_decision',
         public.current_user_name() || case when p_using then ' still uses ' else ' no longer uses ' end || v_name,
         coalesce(nullif(btrim(coalesce(p_note, '')), ''), 'Answer to “Do you still use it?”'), '/subscriptions/' || p_id
    from public.subscription_recipients(p_id) r
   where r is distinct from public.current_user_email()
     and (r = (select owner_email from public.subscriptions where id = p_id)
          or public.perm_of(r, 'subscriptions.decide', 'edit') or public.perm_of(r, 'admin.subscriptions', 'edit'));
end;
$$;

-- ===========================================================================
-- 6. Reminders and renewals
-- ===========================================================================
create or replace function public.subscription_settings()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('remind_days', '[30, 7, 1]'::jsonb, 'horizon_days', 60, 'send_hour', 8)
         || coalesce((select value from public.app_settings where key = 'subscriptions'), '{}'::jsonb);
$$;

-- Runs every hour (pg_cron job "subscriptions"):
--  * a renewal date that has passed moves on by one billing cycle (active ones),
--    or the subscription becomes Cancelled (when "Cancel before renewal" was chosen);
--  * from send_hour (Halifax) on, the reminder of the closest due day (30, 7, 1 …)
--    goes out once per subscription, renewal date and day.
create or replace function public.subscriptions_tick()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_set   jsonb := public.subscription_settings();
  v_today date := public.halifax_today();
  v_hour  integer := extract(hour from now() at time zone 'America/Halifax')::integer;
  s       record;
  v_days  integer[];
  v_due   integer;
  v_sent  integer := 0;
  v_next  date;
begin
  -- Renewals that have passed.
  for s in select * from public.subscriptions where not archived and status <> 'cancelled' and renewal_date < v_today loop
    if s.status = 'cancel_pending' then
      update public.subscriptions
         set status = 'cancelled', cancelled_on = v_today, end_date = greatest(start_date, s.renewal_date - 1), updated_at = now()
       where id = s.id;
      insert into public.subscription_events (subscription_id, by_name, kind, text)
      values (s.id, 'Automatic', 'status', 'Marked as cancelled on the renewal date (“Cancel before renewal” was chosen). If it renewed after all, set it back to Active.');
    else
      v_next := s.renewal_date;
      while v_next < v_today loop
        v_next := (v_next + public.subscription_period_interval(s.period))::date;
      end loop;
      update public.subscriptions set renewal_date = v_next, updated_at = now() where id = s.id;
      insert into public.subscription_events (subscription_id, by_name, kind, text)
      values (s.id, 'Automatic', 'renewal', 'Renewed on ' || to_char(s.renewal_date, 'Mon DD, YYYY') || '; next renewal ' || to_char(v_next, 'Mon DD, YYYY'));
    end if;
  end loop;

  if v_hour < coalesce((v_set ->> 'send_hour')::integer, 8) then
    return 0;
  end if;
  for s in select * from public.subscriptions
            where not archived and status in ('active', 'cancel_pending') and renewal_date >= v_today loop
    v_days := coalesce(s.remind_days,
                       (select array_agg(x::int) from jsonb_array_elements_text(coalesce(v_set -> 'remind_days', '[]'::jsonb)) x), '{}');
    -- The closest reminder that is due (the smallest number of days still >= days left).
    select min(d) into v_due from unnest(v_days) d where s.renewal_date - v_today <= d;
    continue when v_due is null;
    -- Not again after a decision for this renewal, except the last reminder of a pending cancellation.
    continue when exists (select 1 from public.subscription_decisions x where x.subscription_id = s.id
                            and x.renewal_date = s.renewal_date and x.decision = 'keep');
    v_sent := v_sent + public.subscription_tell(s.id, 'subscription_renewal',
      case when s.status = 'cancel_pending' then 'Cancel ' || s.name || ' before ' || to_char(s.renewal_date, 'Mon DD')
           else s.name || ' renews ' || case s.renewal_date - v_today when 0 then 'today' when 1 then 'tomorrow'
                                             else 'in ' || (s.renewal_date - v_today) || ' days' end end,
      'Renewal date: ' || to_char(s.renewal_date, 'Day, Mon DD, YYYY') || coalesce(E'\nPlan: ' || s.plan, '')
      || E'\nOpen the subscription to choose Keep, Cancel Before Renewal or Not Using It.',
      'subscription:' || s.id || ':' || s.renewal_date || ':' || v_due);
  end loop;
  return v_sent;
end;
$$;

create or replace function public.subscription_schedule_status()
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
  perform public.require_admin_area('subscriptions');
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $q$select exists (select 1 from cron.job where jobname = 'subscriptions')$q$ into v_on;
    begin
      execute $q$select max(d.start_time) from cron.job_run_details d join cron.job j on j.jobid = d.jobid where j.jobname = 'subscriptions'$q$ into v_last;
    exception when others then v_last := null;
    end;
  end if;
  return jsonb_build_object('pg_cron', exists (select 1 from pg_extension where extname = 'pg_cron'), 'on', v_on, 'last_run', v_last);
end;
$$;

create or replace function public.start_subscription_schedule()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('subscriptions');
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise exception 'Turn on the pg_cron extension first (Supabase → Database → Extensions).' using errcode = '55000';
  end if;
  execute $q$select cron.schedule('subscriptions', '17 * * * *', 'select public.subscriptions_tick()')$q$;
  perform public.log_admin_action('app_settings', 'subscription_schedule', null, jsonb_build_object('on', true));
  return public.subscription_schedule_status();
end;
$$;

create or replace function public.stop_subscription_schedule()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('subscriptions');
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      execute $q$select cron.unschedule('subscriptions')$q$;
    exception when others then null;
    end;
  end if;
  perform public.log_admin_action('app_settings', 'subscription_schedule', null, jsonb_build_object('on', false));
  return public.subscription_schedule_status();
end;
$$;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      execute $q$select cron.schedule('subscriptions', '17 * * * *', 'select public.subscriptions_tick()')$q$;
    exception when others then
      raise notice 'The subscriptions job could not be started here: %. Turn it on in Admin → Subscriptions.', sqlerrm;
    end;
  end if;
end $$;

-- ===========================================================================
-- 7. Settings (Admin → Subscriptions), start page
-- ===========================================================================
create or replace function public.set_subscription_settings(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_days jsonb;
  v jsonb;
begin
  perform public.require_admin_area('subscriptions');
  select coalesce(jsonb_agg(distinct x::int), '[]'::jsonb) into v_days
    from jsonb_array_elements_text(coalesce(p -> 'remind_days', '[]'::jsonb)) x;
  if jsonb_array_length(v_days) > 6 or exists (select 1 from jsonb_array_elements_text(v_days) x where x::int < 0 or x::int > 365) then
    raise exception 'Choose at most 6 reminder days, each between 0 and 365.' using errcode = '22023';
  end if;
  if coalesce((p ->> 'horizon_days')::int, 60) not between 7 and 365 then
    raise exception 'Upcoming renewals: choose between 7 and 365 days.' using errcode = '22023';
  end if;
  if coalesce((p ->> 'send_hour')::int, 8) not between 0 and 23 then
    raise exception 'Choose an hour between 0 and 23.' using errcode = '22023';
  end if;
  v := jsonb_build_object('remind_days', (select coalesce(jsonb_agg(x order by x::int desc), '[]'::jsonb) from jsonb_array_elements(v_days) x),
                          'horizon_days', coalesce((p ->> 'horizon_days')::int, 60), 'send_hour', coalesce((p ->> 'send_hour')::int, 8));
  insert into public.app_settings (key, value) values ('subscriptions', v)
  on conflict (key) do update set value = excluded.value;
  perform public.log_admin_action('app_settings', 'subscriptions', null, v);
  return public.subscription_settings();
end;
$$;

alter table public.user_preferences drop constraint if exists user_preferences_start_page_check;
alter table public.user_preferences add constraint user_preferences_start_page_check check (start_page is null or start_page = any (array[
  '/dashboard', '/board', '/orders', '/orders/new', '/payments', '/freight', '/reports/department-delays', '/reports/build-times',
  '/machines', '/boards', '/notices', '/service', '/calendar', '/chat', '/agent', '/settings', '/admin', '/shop-board', '/timesheets',
  '/my-timesheet', '/time-off', '/automations', '/contacts', '/plan', '/timers', '/reports/custom', '/prototyping', '/subscriptions']));

-- ===========================================================================
-- 8. Access lockdown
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
