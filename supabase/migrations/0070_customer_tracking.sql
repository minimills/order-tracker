-- 0070 Customer order tracking: a public page (myorder.minimills.net) where a
-- customer types the order code we gave them and sees the progress of their
-- order, without logging in.
--
--  * order_tracking_codes: one active, hard-to-guess code per order
--    ("BMM-7K4P-Q9XD"), made automatically when the order is confirmed
--    (trigger orders_tracking_code), copied or emailed from the Order page,
--    replaced with new_tracking_code() (the old code stops working at once).
--  * customer_updates: photos, short videos (files in R2, record type
--    'customer_update') and links with a short note, added on the Order page
--    ("Customer Updates"); only rows marked "Share with customer" are shown.
--  * order_tracking_options: per order, whether serial numbers are shown.
--  * tracking_lookup(code, ip): the ONLY way the public page reads anything.
--    Service role only (the Edge Function "order-status"), rate-limited per
--    visitor (tracking_attempts, hashed address) and in total; returns only
--    what a customer may see: order number, their machines (serials only when
--    allowed), progress, timeline, ship date, shared updates and the
--    letterhead. Never prices, payments, notes, other customers or staff names.
--  * Codes stop working days_after_ship (90) days after the actual ship date,
--    and at once when the order is cancelled, archived or back to Quote.
--  * Settings: app_settings key 'customer_tracking', Admin → Customer Tracking.
--
-- Paste into the Supabase SQL Editor and run once.

-- ===========================================================================
-- 1. Settings
-- ===========================================================================
insert into public.app_settings (key, value) values ('customer_tracking', jsonb_build_object(
  'enabled', true,
  'page_url', 'https://myorder.minimills.net',
  'days_after_ship', 90,
  'show_serials', false,
  'max_tries_15min', 10,
  'max_tries_day', 40,
  'max_tries_hour_all', 600,
  'email_subject', 'Follow the progress of your order {order_number}',
  'email_message',
    '<p>Dear {customer_name},</p>'
    || '<p>You can follow the progress of your order {order_number} online at any time:</p>'
    || '<p>{link}</p>'
    || '<p>Your order code is <strong>{code}</strong>. If the page asks for it, type it in the box.</p>'
    || '<p>The page shows where your machines are in production, the expected ship date, and the photos, videos and links our team shares along the way. Please keep the code to yourself: anyone who has it can see the progress of this order.</p>'
    || '<p>Kind regards,</p>'
)) on conflict (key) do nothing;

-- Everyone signed in reads them (the Order page needs the page address and the email text).
create or replace function public.customer_tracking_settings()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'enabled', true, 'page_url', 'https://myorder.minimills.net', 'days_after_ship', 90, 'show_serials', false,
    'max_tries_15min', 10, 'max_tries_day', 40, 'max_tries_hour_all', 600,
    'email_subject', '', 'email_message', '')
    || coalesce((select value from public.app_settings where key = 'customer_tracking'), '{}'::jsonb)
$$;

create or replace function public.set_customer_tracking_settings(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb := public.customer_tracking_settings();
  v_new jsonb;
  v_url text;
begin
  perform public.require_admin_area('customer_tracking');
  v_new := v_old || (coalesce(p, '{}'::jsonb) - array['ignored']);
  v_url := btrim(coalesce(v_new ->> 'page_url', ''), ' /');
  if v_url !~ '^https://[a-z0-9.-]+(/[A-Za-z0-9._~/-]*)?$' then
    raise exception 'The page address must start with https://, for example https://myorder.minimills.net.' using errcode = '22023';
  end if;
  if coalesce((v_new ->> 'days_after_ship')::integer, -1) not between 1 and 3650 then
    raise exception 'Codes must stay valid between 1 and 3650 days after shipping.' using errcode = '22023';
  end if;
  if coalesce((v_new ->> 'max_tries_15min')::integer, 0) not between 3 and 100
     or coalesce((v_new ->> 'max_tries_day')::integer, 0) not between 5 and 1000
     or coalesce((v_new ->> 'max_tries_hour_all')::integer, 0) not between 50 and 100000 then
    raise exception 'Check the limits for wrong codes (per visitor: 3–100 in 15 minutes and 5–1000 a day; for everyone together: 50–100000 an hour).' using errcode = '22023';
  end if;
  if char_length(coalesce(v_new ->> 'email_subject', '')) > 300 or char_length(coalesce(v_new ->> 'email_message', '')) > 20000 then
    raise exception 'The email subject or message is too long.' using errcode = '22023';
  end if;
  if not public.is_safe_rich_text(v_new ->> 'email_message') then
    raise exception 'The email message contains something that is not allowed.' using errcode = '22023';
  end if;
  v_new := jsonb_build_object(
    'enabled', coalesce((v_new ->> 'enabled')::boolean, true),
    'page_url', v_url,
    'days_after_ship', (v_new ->> 'days_after_ship')::integer,
    'show_serials', coalesce((v_new ->> 'show_serials')::boolean, false),
    'max_tries_15min', (v_new ->> 'max_tries_15min')::integer,
    'max_tries_day', (v_new ->> 'max_tries_day')::integer,
    'max_tries_hour_all', (v_new ->> 'max_tries_hour_all')::integer,
    'email_subject', coalesce(v_new ->> 'email_subject', ''),
    'email_message', coalesce(v_new ->> 'email_message', ''));
  insert into public.app_settings (key, value) values ('customer_tracking', v_new)
    on conflict (key) do update set value = excluded.value;
  perform public.log_admin_action('app_settings', 'customer_tracking', null,
    jsonb_build_object('action', 'customer tracking settings', 'days_after_ship', v_new -> 'days_after_ship',
                       'show_serials', v_new -> 'show_serials', 'enabled', v_new -> 'enabled', 'page_url', v_new -> 'page_url'));
  return v_new;
end;
$$;

-- ===========================================================================
-- 2. Codes
-- ===========================================================================
create table public.order_tracking_codes (
  id              uuid primary key default gen_random_uuid(),
  order_id        uuid not null references public.orders (id) on delete cascade,
  code            text not null unique check (code ~ '^BMM-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$'),
  created_at      timestamptz not null default now(),
  created_by      text,
  created_by_name text,
  revoked_at      timestamptz,
  revoked_by      text,
  last_used_at    timestamptz,
  use_count       integer not null default 0
);
-- One code that works per order.
create unique index order_tracking_codes_active on public.order_tracking_codes (order_id) where revoked_at is null;
-- Nobody reads the table directly: order_tracking_info() for staff, tracking_lookup() for the public page.
alter table public.order_tracking_codes enable row level security;

-- Per order: show the serial numbers to the customer (null = the setting).
create table public.order_tracking_options (
  order_id     uuid primary key references public.orders (id) on delete cascade,
  show_serials boolean,
  updated_at   timestamptz not null default now(),
  updated_by   text
);
alter table public.order_tracking_options enable row level security;

-- Wrong and right codes typed on the public page (for the limits). The visitor's
-- address is kept only as a hash; rows older than two days are removed.
create table public.tracking_attempts (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  ip_hash text not null,
  ok      boolean not null
);
create index tracking_attempts_ip_idx on public.tracking_attempts (ip_hash, at);
create index tracking_attempts_at_idx on public.tracking_attempts (at) where not ok;
alter table public.tracking_attempts enable row level security;

-- Internal: a new code, 8 characters from 31 (no 0 / O / 1 / I / L) = about
-- 40 bits; random bytes from gen_random_uuid() (a cryptographic generator).
create or replace function public.tracking_make_code()
returns text
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_abc  constant text := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  v_s    text;
  v_b    bytea;
  v_i    integer;
  v_byte integer;
begin
  loop
    v_s := '';
    while char_length(v_s) < 8 loop
      v_b := uuid_send(gen_random_uuid());
      for v_i in 0..15 loop
        -- Skip byte 6 and 8 (version and variant bits of the uuid) and values that would favour some letters.
        continue when v_i in (6, 8);
        v_byte := get_byte(v_b, v_i);
        if v_byte < 248 and char_length(v_s) < 8 then
          v_s := v_s || substr(v_abc, (v_byte % 31) + 1, 1);
        end if;
      end loop;
    end loop;
    v_s := 'BMM-' || substr(v_s, 1, 4) || '-' || substr(v_s, 5, 4);
    exit when not exists (select 1 from public.order_tracking_codes c where c.code = v_s);
  end loop;
  return v_s;
end;
$$;

-- Internal: the order's working code, made when there is none.
create or replace function public.tracking_ensure_code(p_order uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text;
begin
  select c.code into v_code from public.order_tracking_codes c where c.order_id = p_order and c.revoked_at is null;
  if v_code is null then
    v_code := public.tracking_make_code();
    insert into public.order_tracking_codes (order_id, code, created_by, created_by_name)
      values (p_order, v_code, public.current_user_email(), public.current_user_name());
  end if;
  return v_code;
end;
$$;

-- When an order is confirmed (enters any stage after Quote), it gets its code.
create or replace function public.orders_tracking_code()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.stage not in ('Quote', 'Cancelled') and not new.archived
     and (tg_op = 'INSERT' or old.stage is distinct from new.stage or old.archived is distinct from new.archived) then
    perform public.tracking_ensure_code(new.id);
  end if;
  return null;
end;
$$;
drop trigger if exists orders_tracking_code on public.orders;
create trigger orders_tracking_code after insert or update of stage, archived on public.orders
  for each row execute function public.orders_tracking_code();

-- Orders already past Quote get their code now.
insert into public.order_tracking_codes (order_id, code, created_by_name)
select o.id, public.tracking_make_code(), 'Made automatically'
  from public.orders o
 where o.stage not in ('Quote', 'Cancelled') and not o.archived
   and not exists (select 1 from public.order_tracking_codes c where c.order_id = o.id and c.revoked_at is null);

-- Internal: works the code right now? ('active', 'quote', 'cancelled', 'archived', 'expired') + the last valid day.
create or replace function public.tracking_order_state(p_order uuid, out state text, out expires_on date)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_o    public.orders%rowtype;
  v_days integer := coalesce((public.customer_tracking_settings() ->> 'days_after_ship')::integer, 90);
begin
  select * into v_o from public.orders where id = p_order;
  if not found then state := 'missing'; return; end if;
  if v_o.archived then state := 'archived'; return; end if;
  if v_o.stage = 'Cancelled' then state := 'cancelled'; return; end if;
  if v_o.stage = 'Quote' then state := 'quote'; return; end if;
  if v_o.stage = 'Shipped' then
    expires_on := coalesce(v_o.actual_ship_date, (v_o.updated_at at time zone 'America/Halifax')::date) + v_days;
    if expires_on < public.halifax_today() then state := 'expired'; return; end if;
  end if;
  state := 'active';
end;
$$;

-- ===========================================================================
-- 3. Customer updates: photos, videos and links shared with the customer
-- ===========================================================================
create table public.customer_updates (
  id              uuid primary key default gen_random_uuid(),
  order_id        uuid not null references public.orders (id) on delete cascade,
  kind            text not null check (kind in ('file', 'link')),
  url             text check (url is null or (char_length(url) <= 2000 and url ~* '^https?://[^\s<>"]+$')),
  note            text check (note is null or char_length(note) <= 500),
  shared          boolean not null default false,
  shared_at       timestamptz,
  created_at      timestamptz not null default now(),
  created_by      text references public.allowed_users (email) on update cascade on delete set null,
  created_by_name text,
  updated_at      timestamptz not null default now(),
  archived        boolean not null default false,
  archived_at     timestamptz,
  archived_by     text,
  check (kind = 'file' or url is not null)
);
create index customer_updates_order_idx on public.customer_updates (order_id, created_at desc);
alter table public.customer_updates enable row level security;
create policy "Customer updates: read" on public.customer_updates for select to authenticated
  using ((select public.has_perm('order.section.customer_updates', 'view')));
revoke insert, update, delete on public.customer_updates from authenticated, anon;

-- New ({order_id, kind 'file' | 'link', url, note, shared}) or a change ({id, note, url, shared}; only the keys sent).
create or replace function public.save_customer_update(p jsonb)
returns public.customer_updates
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row  public.customer_updates%rowtype;
  v_note text;
  v_url  text;
begin
  perform public.require_perm('order.section.customer_updates', 'edit');
  if p ? 'note' then
    v_note := nullif(btrim(regexp_replace(coalesce(p ->> 'note', ''), '[<>]', '', 'g')), '');
    if char_length(v_note) > 500 then raise exception 'Keep the note under 500 characters.' using errcode = '22023'; end if;
  end if;
  if p ? 'url' then
    v_url := nullif(btrim(coalesce(p ->> 'url', '')), '');
    if v_url is not null and v_url !~* '^https?://[^\s<>"]+$' then
      raise exception 'The link must be a web address starting with https://.' using errcode = '22023';
    end if;
  end if;

  if p ? 'id' then
    select * into v_row from public.customer_updates where id = (p ->> 'id')::uuid for update;
    if not found then raise exception 'This update was not found.' using errcode = 'P0002'; end if;
    update public.customer_updates u set
      note = case when p ? 'note' then v_note else u.note end,
      url = case when p ? 'url' and u.kind = 'link' then coalesce(v_url, u.url) else u.url end,
      shared = coalesce((p ->> 'shared')::boolean, u.shared),
      shared_at = case when coalesce((p ->> 'shared')::boolean, u.shared) and not u.shared then now()
                       when not coalesce((p ->> 'shared')::boolean, u.shared) then null else u.shared_at end,
      updated_at = now()
     where u.id = v_row.id
     returning * into v_row;
    if p ? 'shared' then
      insert into public.activity_log (user_email, table_name, record_id, order_id, action, changes)
      values (public.current_user_email(), 'order_tracking', v_row.id::text, v_row.order_id, 'insert',
              jsonb_build_object('event', case when v_row.shared then 'update_shared' else 'update_unshared' end,
                                 'kind', v_row.kind, 'note', v_row.note));
    end if;
    return v_row;
  end if;

  if (p ->> 'kind') not in ('file', 'link') then raise exception 'Choose a photo, video or link.' using errcode = '22023'; end if;
  if (p ->> 'kind') = 'link' and v_url is null then raise exception 'Type the link.' using errcode = '22023'; end if;
  if not exists (select 1 from public.orders o where o.id = (p ->> 'order_id')::uuid) then
    raise exception 'This order was not found.' using errcode = 'P0002';
  end if;
  insert into public.customer_updates (order_id, kind, url, note, shared, shared_at, created_by, created_by_name)
  values ((p ->> 'order_id')::uuid, p ->> 'kind', case when p ->> 'kind' = 'link' then v_url end, v_note,
          coalesce((p ->> 'shared')::boolean, false),
          case when coalesce((p ->> 'shared')::boolean, false) then now() end,
          public.current_user_email(), public.current_user_name())
  returning * into v_row;
  -- Files get their activity line once the upload arrives; links now.
  if v_row.kind = 'link' then
    insert into public.activity_log (user_email, table_name, record_id, order_id, action, changes)
    values (public.current_user_email(), 'order_tracking', v_row.id::text, v_row.order_id, 'insert',
            jsonb_build_object('event', 'update_added', 'kind', 'link', 'note', v_row.note, 'shared', v_row.shared));
  end if;
  return v_row;
end;
$$;

-- Archive (or restore) an update; its file is archived with it (and restored).
create or replace function public.archive_customer_update(p_id uuid, p_archived boolean default true)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.customer_updates%rowtype;
begin
  perform public.require_perm('order.section.customer_updates', 'edit');
  update public.customer_updates set archived = p_archived, archived_at = case when p_archived then now() end,
         archived_by = case when p_archived then public.current_user_email() end, updated_at = now()
   where id = p_id returning * into v_row;
  if not found then raise exception 'This update was not found.' using errcode = 'P0002'; end if;
  update public.files set archived = p_archived, archived_at = case when p_archived then now() end,
         archived_by = case when p_archived then public.current_user_email() end
   where record_type = 'customer_update' and record_id = p_id and status = 'ready';
  insert into public.activity_log (user_email, table_name, record_id, order_id, action, changes)
  values (public.current_user_email(), 'order_tracking', v_row.id::text, v_row.order_id, 'insert',
          jsonb_build_object('event', case when p_archived then 'update_archived' else 'update_restored' end, 'kind', v_row.kind, 'note', v_row.note));
end;
$$;

-- Once a photo or video has arrived: one activity line on the order.
create or replace function public.files_customer_update_log()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_u public.customer_updates%rowtype;
begin
  if new.record_type = 'customer_update' and new.status = 'ready' and old.status is distinct from 'ready' then
    select * into v_u from public.customer_updates where id = new.record_id;
    if found then
      insert into public.activity_log (user_email, table_name, record_id, order_id, action, changes)
      values (coalesce(new.uploaded_by, public.current_user_email()), 'order_tracking', v_u.id::text, v_u.order_id, 'insert',
              jsonb_build_object('event', 'update_added', 'kind', case when new.content_type like 'video/%' then 'video' else 'photo' end,
                                 'note', v_u.note, 'shared', v_u.shared, 'name', new.name));
    end if;
  end if;
  return null;
end;
$$;
drop trigger if exists files_customer_update_log on public.files;
create trigger files_customer_update_log after update of status on public.files
  for each row execute function public.files_customer_update_log();

-- ===========================================================================
-- 4. Files: record type 'customer_update' (see = the section, add = edit)
-- ===========================================================================
alter table public.files drop constraint if exists files_record_type_check;
alter table public.files add constraint files_record_type_check check (record_type in
  ('checklist_item', 'checklist', 'board_card', 'service_order', 'service_call', 'machine', 'refurb_job', 'contact',
   'crate_plan', 'crate_plan_template', 'proto_project', 'proto_material', 'proto_log_entry', 'profile', 'customer_update'));

create or replace function public.file_access(p_type text, p_id uuid)
returns integer
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_level integer := 0;
  v_board uuid;
  v_locked boolean;
begin
  if not public.is_allowed_user() or p_id is null then
    return 0;
  end if;

  if p_type in ('checklist_item', 'checklist') then
    if p_type = 'checklist_item' then
      select (c.signed_at is not null or c.superseded_at is not null) into v_locked
        from public.machine_checklist_items i join public.machine_checklists_all c on c.id = i.checklist_id
       where i.id = p_id;
    else
      select (c.signed_at is not null or c.superseded_at is not null) into v_locked
        from public.machine_checklists_all c where c.id = p_id;
    end if;
    if not found then return 0; end if;
    if public.has_perm('checklist', 'view') and public.has_perm('checklist.photos', 'view') then
      v_level := 1;
      if public.has_perm('checklist.photos', 'edit') and not v_locked then v_level := 2; end if;
    end if;

  elsif p_type = 'board_card' then
    select c.board_id into v_board from public.board_cards c where c.id = p_id;
    if v_board is null then return 0; end if;
    if public.has_perm('boards.card.attachments', 'view') then
      v_level := least(public.board_level(v_board), 1);
      if v_level = 1 and public.board_level(v_board) >= 2 and public.has_perm('boards.card.attachments', 'edit') then
        v_level := 2;
      end if;
    end if;

  elsif p_type = 'service_order' then
    if not exists (select 1 from public.orders o where o.id = p_id) then return 0; end if;
    if public.has_perm('service', 'view') and public.has_perm('service.photos', 'view') then
      v_level := case when public.has_perm('service.photos', 'edit') then 2 else 1 end;
    end if;

  elsif p_type = 'service_call' then
    if not exists (select 1 from public.service_calls s where s.card_id = p_id) then return 0; end if;
    if public.has_perm('service.calls', 'view') and public.has_perm('service.photos', 'view') then
      v_level := case when public.has_perm('service.photos', 'edit') then 2 else 1 end;
    end if;

  elsif p_type = 'machine' then
    if not exists (select 1 from public.order_machines m where m.id = p_id) then return 0; end if;
    if public.has_perm('machines', 'view') and public.has_perm('machines.documents', 'view') then
      v_level := case when public.has_perm('machines.documents', 'edit') then 2 else 1 end;
    end if;

  elsif p_type = 'refurb_job' then
    if not exists (select 1 from public.refurb_jobs j where j.id = p_id) then return 0; end if;
    if public.has_perm('refurb', 'view') and public.has_perm('refurb.photos', 'view') then
      v_level := case when public.has_perm('refurb.photos', 'edit') then 2 else 1 end;
    end if;

  elsif p_type = 'contact' then
    if not exists (select 1 from public.customers c where c.id = p_id) then return 0; end if;
    if public.has_perm('contacts', 'view') and public.has_perm('contacts.files', 'view') then
      v_level := case when public.has_perm('contacts.files', 'edit') then 2 else 1 end;
    end if;
  elsif p_type = 'crate_plan' then
    if not exists (select 1 from public.crate_plans x where x.id = p_id) then return 0; end if;
    if public.has_perm('crating.plans', 'view') then
      v_level := case when public.has_perm('crating.plans', 'edit') then 2 else 1 end;
    end if;

  elsif p_type = 'crate_plan_template' then
    if not exists (select 1 from public.crate_plan_templates x where x.id = p_id) then return 0; end if;
    if public.has_any_perm(array['crating.plans', 'crating.templates'], 'view') then
      v_level := case when public.has_perm('crating.templates', 'edit') then 2 else 1 end;
    end if;

  -- 0065 Prototyping: project documents, receipts on cost lines, progress log photos.
  -- See = can open the project + the part's permission; add = on the team (level 2) + edit.
  elsif p_type in ('proto_project', 'proto_material', 'proto_log_entry') then
    declare
      v_project uuid;
      v_key     text := case p_type when 'proto_project' then 'prototyping.files'
                                    when 'proto_material' then 'prototyping.materials' else 'prototyping.log' end;
      v_pl      integer;
    begin
      v_project := case p_type
        when 'proto_project' then (select x.id from public.proto_projects x where x.id = p_id)
        when 'proto_material' then (select x.project_id from public.proto_materials x where x.id = p_id)
        else (select x.project_id from public.proto_log_entries x where x.id = p_id) end;
      if v_project is null then return 0; end if;
      v_pl := public.proto_project_level(v_project);
      if v_pl >= 1 and public.has_perm(v_key, 'view') then
        v_level := case when v_pl >= 2 and public.has_perm(v_key, 'edit') then 2 else 1 end;
      end if;
    end;
  -- 0068 My Profile: the profile photo. Everyone signed in sees it; the person
  -- (settings.profile edit) or Admin → Users adds one.
  elsif p_type = 'profile' then
    declare
      v_owner text;
    begin
      select x.user_email into v_owner from public.user_profiles x where x.id = p_id;
      if v_owner is null then return 0; end if;
      v_level := 1;
      if (v_owner = public.current_user_email() and public.has_perm('settings.profile', 'edit')) or public.can_admin('users') then
        v_level := 2;
      end if;
    end;
  -- 0070 Customer tracking: photos and videos shared with the customer.
  -- See = Customer Updates section (view); add = its edit level.
  elsif p_type = 'customer_update' then
    if not exists (select 1 from public.customer_updates u where u.id = p_id) then return 0; end if;
    if public.has_perm('order.page', 'view') and public.has_perm('order.section.customer_updates', 'view') then
      v_level := case when public.has_perm('order.section.customer_updates', 'edit') then 2 else 1 end;
    end if;
  end if;

  return v_level;
end;
$$;

-- ===========================================================================
-- 5. Staff side: the code on the Order page
-- ===========================================================================
create table public.order_tracking_sends (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid not null references public.orders (id) on delete cascade,
  to_emails     text[] not null default '{}',
  cc_emails     text[] not null default '{}',
  bcc_emails    text[] not null default '{}',
  subject       text not null,
  body          text,
  status        text not null check (status in ('sent', 'failed')),
  error         text,
  email_log_id  uuid,
  sent_by       text,
  sent_by_name  text,
  sent_at       timestamptz not null default now()
);
create index order_tracking_sends_order_idx on public.order_tracking_sends (order_id, sent_at desc);
alter table public.order_tracking_sends enable row level security;
create policy "Tracking emails: read" on public.order_tracking_sends for select to authenticated
  using ((select public.has_perm('order.tracking.code', 'view')));
revoke insert, update, delete on public.order_tracking_sends from authenticated, anon;

-- Emails sent with the code go in the email log as kind 'tracking'.
alter table public.email_log drop constraint if exists email_log_kind_check;
alter table public.email_log add constraint email_log_kind_check
  check (kind in ('notification', 'digest', 'test', 'resend', 'certificate', 'ce_declaration', 'freight_quote', 'reminder', 'welcome', 'contact', 'tracking'));

-- What the Order page shows: the code (with order.tracking.code), its state,
-- the link, the serial choice, how often the customer looked, emails sent.
create or replace function public.order_tracking_info(p_order uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_set    jsonb := public.customer_tracking_settings();
  v_code   public.order_tracking_codes%rowtype;
  v_state  record;
  v_o      public.orders%rowtype;
  v_c      public.customers%rowtype;
  v_opt    boolean;
  v_see    boolean := public.has_perm('order.tracking.code', 'view');
begin
  if not public.has_any_perm(array['order.tracking.code', 'order.section.customer_updates'], 'view') then
    raise exception 'Not permitted.' using errcode = '42501';
  end if;
  select * into v_o from public.orders where id = p_order;
  if not found then raise exception 'This order was not found.' using errcode = 'P0002'; end if;
  select * into v_c from public.customers where id = v_o.customer_id;
  select * into v_code from public.order_tracking_codes where order_id = p_order and revoked_at is null;
  select * into v_state from public.tracking_order_state(p_order);
  select show_serials into v_opt from public.order_tracking_options where order_id = p_order;
  return jsonb_build_object(
    'order_id', v_o.id,
    'order_number', v_o.order_code,
    'state', case when v_code.id is null and v_state.state = 'active' then 'no_code' else v_state.state end,
    'enabled', coalesce((v_set ->> 'enabled')::boolean, true),
    'expires_on', v_state.expires_on,
    'days_after_ship', (v_set ->> 'days_after_ship')::integer,
    'code', case when v_see then v_code.code end,
    'link', case when v_see and v_code.code is not null then (v_set ->> 'page_url') || '/#code=' || v_code.code end,
    'page_url', v_set ->> 'page_url',
    'created_at', v_code.created_at,
    'created_by_name', case when v_see then v_code.created_by_name end,
    'last_used_at', case when v_see then v_code.last_used_at end,
    'use_count', case when v_see then v_code.use_count else 0 end,
    'show_serials', coalesce(v_opt, (v_set ->> 'show_serials')::boolean, false),
    'show_serials_own', v_opt,
    'show_serials_default', coalesce((v_set ->> 'show_serials')::boolean, false),
    'customer_name', v_c.name,
    'customer_company', v_c.company,
    'customer_emails', case when public.has_perm('customer.contact', 'view') then to_jsonb(coalesce(v_c.emails, '{}'::text[])) else '[]'::jsonb end,
    'email_subject', v_set ->> 'email_subject',
    'email_message', v_set ->> 'email_message'
  );
end;
$$;

-- Make a new code: the old one stops working at once.
create or replace function public.new_tracking_code(p_order uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_state record;
begin
  perform public.require_perm('order.tracking.new_code', 'edit');
  select * into v_state from public.tracking_order_state(p_order);
  if v_state.state = 'missing' then raise exception 'This order was not found.' using errcode = 'P0002'; end if;
  if v_state.state in ('quote', 'cancelled', 'archived') then
    raise exception 'A tracking code is made once the order is confirmed (not for quotes, cancelled or archived orders).' using errcode = '22023';
  end if;
  update public.order_tracking_codes set revoked_at = now(), revoked_by = public.current_user_email()
   where order_id = p_order and revoked_at is null;
  perform public.tracking_ensure_code(p_order);
  insert into public.activity_log (user_email, table_name, record_id, order_id, action, changes)
  values (public.current_user_email(), 'order_tracking', p_order::text, p_order, 'insert', jsonb_build_object('event', 'new_code'));
  return public.order_tracking_info(p_order);
end;
$$;

-- Show this order's serial numbers to the customer: true / false / null = the setting.
create or replace function public.set_order_tracking_serials(p_order uuid, p_show boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('order.tracking.serials', 'edit');
  if not exists (select 1 from public.orders where id = p_order) then
    raise exception 'This order was not found.' using errcode = 'P0002';
  end if;
  insert into public.order_tracking_options (order_id, show_serials, updated_at, updated_by)
  values (p_order, p_show, now(), public.current_user_email())
  on conflict (order_id) do update set show_serials = excluded.show_serials, updated_at = now(), updated_by = excluded.updated_by;
  insert into public.activity_log (user_email, table_name, record_id, order_id, action, changes)
  values (public.current_user_email(), 'order_tracking', p_order::text, p_order, 'insert',
          jsonb_build_object('event', 'serials', 'show', p_show));
  return public.order_tracking_info(p_order);
end;
$$;

-- ===========================================================================
-- 6. What the customer sees (internal; the page reads it through tracking_lookup)
-- ===========================================================================
-- Steps of the timeline (index): 0 confirmed, 1 fabrication, 2 sandblasting
-- and powder coating, 3 assembly, 4 final check, 5 crating (crated orders
-- only), 6 ready to ship, 7 shipped. A machine's step comes from its card on
-- the production board (or, without one, from built / final check / crate);
-- the order is at the step of its least advanced machine. Percent = where
-- that is in the build, with the share of the current stage's checklist done.
create or replace function public.tracking_order_data(p_order uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_o        public.orders%rowtype;
  v_c        public.customers%rowtype;
  v_set      jsonb := public.customer_tracking_settings();
  v_serials  boolean;
  v_crated   boolean;
  -- Where each step starts in the overall percent (index 0..7).
  v_start    numeric[];
  v_labels   text[] := array['Confirmed', 'Fabrication', 'Sandblasting and powder coating', 'Assembly', 'Final check', 'Crating', 'Ready to ship', 'Shipped'];
  v_keys     text[] := array['confirmed', 'fabrication', 'coating', 'assembly', 'final_check', 'crating', 'ready_to_ship', 'shipped'];
  r          record;
  v_idx      integer;
  v_frac     numeric;
  v_pct      numeric;
  v_min      integer;
  v_sum      numeric := 0;
  v_n        integer := 0;
  v_order_idx integer;
  v_order_pct numeric;
  v_machines jsonb := '[]'::jsonb;
  v_steps    jsonb := '[]'::jsonb;
  v_updates  jsonb;
  v_k        integer;
  v_date     date;
  v_state    record;
  v_company  jsonb := coalesce((select value from public.app_settings where key = 'company'), '{}'::jsonb);
begin
  select * into v_o from public.orders where id = p_order;
  select * into v_c from public.customers where id = v_o.customer_id;
  select * into v_state from public.tracking_order_state(p_order);
  v_crated := coalesce(v_o.crating, true);
  v_start := case when v_crated then array[0, 5, 30, 50, 75, 85, 92, 100]::numeric[]
                  else array[0, 5, 30, 50, 75, 92, 92, 100]::numeric[] end;
  v_serials := coalesce((select x.show_serials from public.order_tracking_options x where x.order_id = p_order),
                        (v_set ->> 'show_serials')::boolean, false);

  for r in
    select m.id, m.serial_number, m.ready, m.checklist_done, m.needs_crate, m.item_kind,
           coalesce(t.name, 'Machine') as type_name,
           card.finished_at as card_finished, st.step as card_step,
           coalesce(w.total, 0) as items_total, coalesce(w.done, 0) as items_done,
           exists (select 1 from public.crate_machines cm join public.crates cr on cr.id = cm.crate_id
                    where cm.machine_id = m.id and not cr.archived) as crated
      from public.order_machines m
      left join public.machine_types t on t.id = m.machine_type_id
      left join lateral (
        select c.id, c.stage_id, c.finished_at
          from public.board_cards c
          join public.boards b on b.id = c.board_id and b.purpose = 'production' and not b.archived and b.order_id = p_order
         where c.machine_id = m.id and c.card_kind = 'machine' and not c.archived
         order by c.created_at desc limit 1) card on true
      left join public.board_stages st on st.id = card.stage_id
      left join lateral (
        select count(i.id) as total, count(i.finished_at) as done
          from public.board_checklists l join public.board_checklist_items i on i.checklist_id = l.id
         where l.card_id = card.id and l.stage_id = card.stage_id) w on true
     where m.order_id = p_order and not m.archived
     order by coalesce(t.name, ''), m.serial_number nulls last
  loop
    v_frac := case when r.card_finished is not null then 1
                   when r.items_total > 0 then r.items_done::numeric / r.items_total else 0 end;
    v_idx := case r.card_step
               when 'fabrication' then 1 when 'pickup' then 2 when 'sandblasting' then 2 when 'powder_coating' then 2
               when 'assembly' then 3 when 'final_check' then 4 when 'crating' then 5 when 'shipping' then 6
               else null end;
    -- Within "Sandblasting and powder coating": pick-up = not started, sandblasting = first half, powder coating = second half.
    if r.card_step = 'pickup' then v_frac := 0;
    elsif r.card_step = 'sandblasting' then v_frac := v_frac / 2;
    elsif r.card_step = 'powder_coating' then v_frac := 0.5 + v_frac / 2;
    end if;
    -- Without a production card (older orders, machines from stock): what is known about the machine.
    if v_idx is null then
      v_frac := 0;
      v_idx := case when r.crated then 6
                    when r.checklist_done or r.item_kind <> 'new' then case when v_crated and r.needs_crate then 5 else 6 end
                    when r.ready then 4
                    when v_o.stage = 'Confirmed' then 0
                    else 1 end;
    end if;
    -- The machine is ahead of what its card says when it is built / checked / crated.
    if r.crated and v_idx < 6 then v_idx := 6; v_frac := 0; end if;
    if r.checklist_done and v_idx < 5 then v_idx := 5; v_frac := 0; end if;
    if v_idx = 5 and not (v_crated and coalesce(r.needs_crate, false)) then v_idx := 6; v_frac := 0; end if;
    v_pct := case when v_idx >= 6 then 92 else v_start[v_idx + 1] + v_frac * (v_start[v_idx + 2] - v_start[v_idx + 1]) end;
    v_min := least(coalesce(v_min, v_idx), v_idx);
    v_sum := v_sum + v_pct;
    v_n := v_n + 1;
    v_machines := v_machines || jsonb_build_object(
      'name', r.type_name,
      'serial', case when v_serials then r.serial_number end,
      'step', v_idx,
      'percent', round(v_pct));
  end loop;

  v_order_idx := case v_o.stage
    when 'Confirmed' then 0
    when 'Ready to ship' then 6
    when 'Shipped' then 7
    when 'Ready' then greatest(coalesce(v_min, 4), 4)
    else greatest(coalesce(v_min, 1), 1) end;
  if v_order_idx = 5 and not v_crated then v_order_idx := 6; end if;
  v_order_pct := case v_o.stage
    when 'Confirmed' then 5
    when 'Ready to ship' then 95
    when 'Shipped' then 100
    else greatest(least(case when v_n > 0 then v_sum / v_n else v_start[v_order_idx + 1] end, 94),
                  v_start[v_order_idx + 1], 5) end;

  -- Machines: their step in words; once the order is ready to ship or shipped, every machine is.
  select coalesce(jsonb_agg(m - 'step' || jsonb_build_object(
           'step_label', v_labels[greatest((m ->> 'step')::integer, v_order_idx) + 1],
           'percent', case when v_order_idx >= 6 then round(v_order_pct) else (m ->> 'percent')::numeric end)), '[]'::jsonb)
    into v_machines from jsonb_array_elements(v_machines) m;

  for v_k in 0..7 loop
    continue when v_k = 5 and not v_crated;
    v_date := null;
    if v_k < v_order_idx or v_order_idx = 7 then
      v_date := case v_k
        when 0 then v_o.order_date
        when 1 then (select max(s.done_on) from public.machine_steps s where s.order_id = p_order and s.step = 'fabrication')
        when 2 then (select max(s.done_on) from public.machine_steps s where s.order_id = p_order and s.step in ('sandblasting', 'powder_coating'))
        when 3 then (select max(s.done_on) from public.machine_steps s where s.order_id = p_order and s.step = 'assembly')
        when 4 then coalesce((select max(s.done_on) from public.machine_steps s where s.order_id = p_order and s.step = 'final_check'),
                             (select max((m.checklist_done_at at time zone 'America/Halifax')::date) from public.order_machines m
                               where m.order_id = p_order and not m.archived))
        when 5 then coalesce((select max(s.done_on) from public.machine_steps s where s.order_id = p_order and s.step = 'crating'),
                             (select max(cr.crated_on) from public.crates cr where cr.order_id = p_order and not cr.archived))
        when 7 then v_o.actual_ship_date
        else null end;
    end if;
    v_steps := v_steps || jsonb_build_object(
      'key', v_keys[v_k + 1],
      'label', v_labels[v_k + 1],
      'state', case when v_order_idx = 7 or v_k < v_order_idx then 'done' when v_k = v_order_idx then 'current' else 'upcoming' end,
      'date', v_date);
  end loop;

  -- Shared photos, videos and links (the file details are for the Edge Function, which signs the links).
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', u.id, 'kind', case when u.kind = 'link' then 'link' when f.content_type like 'video/%' then 'video' else 'photo' end,
           'note', u.note, 'url', u.url, 'date', (coalesce(u.shared_at, u.created_at) at time zone 'America/Halifax')::date,
           'file', case when f.id is not null then jsonb_build_object(
             'id', f.id, 'storage_key', f.storage_key, 'name', f.name, 'content_type', f.content_type,
             'width', f.width, 'height', f.height) end)
           order by coalesce(u.shared_at, u.created_at) desc), '[]'::jsonb)
    into v_updates
    from public.customer_updates u
    left join lateral (
      select x.* from public.files x
       where x.record_type = 'customer_update' and x.record_id = u.id and x.status = 'ready' and not x.archived
       order by x.created_at desc limit 1) f on true
   where u.order_id = p_order and u.shared and not u.archived and (u.kind = 'link' or f.id is not null);

  return jsonb_build_object(
    'order_number', v_o.order_code,
    'customer', coalesce(nullif(btrim(v_c.company), ''), v_c.name),
    'stage', case when v_o.stage = 'Shipped' then 'shipped' when v_o.stage = 'Ready to ship' then 'ready_to_ship' else 'in_progress' end,
    'percent', round(v_order_pct),
    'current_step', v_labels[least(v_order_idx, 7) + 1],
    'steps', v_steps,
    'machines', v_machines,
    'expected_ship_date', case when v_o.stage <> 'Shipped' then v_o.expected_ship_date end,
    'ship_date_revised', v_o.original_ship_date is not null and v_o.expected_ship_date is distinct from v_o.original_ship_date,
    'actual_ship_date', case when v_o.stage = 'Shipped' then v_o.actual_ship_date end,
    'expires_on', v_state.expires_on,
    'updates', v_updates,
    'company', jsonb_build_object('name', coalesce(v_company ->> 'name', 'Belfast Mini Mills'), 'address', v_company ->> 'address',
                                  'phone', v_company ->> 'phone', 'email', v_company ->> 'email',
                                  'website', v_company ->> 'website', 'logo', v_company ->> 'logo')
  );
end;
$$;

-- Staff: exactly what the customer sees now (the "Preview What the Customer Sees" on the Order page).
create or replace function public.tracking_preview(p_order uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.has_any_perm(array['order.tracking.code', 'order.section.customer_updates'], 'view') then
    raise exception 'Not permitted.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.orders where id = p_order) then
    raise exception 'This order was not found.' using errcode = 'P0002';
  end if;
  -- Without storage keys: the app shows the files with its own links.
  return (select d || jsonb_build_object('updates', coalesce((
            select jsonb_agg((u - 'file') || jsonb_build_object('file_id', u -> 'file' ->> 'id'))
              from jsonb_array_elements(d -> 'updates') u), '[]'::jsonb)) - 'company'
            from public.tracking_order_data(p_order) d);
end;
$$;

-- ===========================================================================
-- 7. The public page: tracking_lookup (service role only)
-- ===========================================================================
-- p_ip = a hash of the visitor's address (made by the Edge Function).
-- Answers {ok: true, ...data} or {ok: false, error: 'not_found' | 'expired' |
-- 'rate_limited' | 'off', retry_minutes}. A wrong code always gives the same
-- answer, whether it never existed, was replaced, or the order is cancelled.
create or replace function public.tracking_lookup(p_code text, p_ip text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_set   jsonb := public.customer_tracking_settings();
  v_ip    text := left(coalesce(nullif(btrim(p_ip), ''), 'unknown'), 128);
  v_raw   text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_code  text;
  v_row   public.order_tracking_codes%rowtype;
  v_state record;
  v_fail  boolean := false;
begin
  if not coalesce((v_set ->> 'enabled')::boolean, true) then
    return jsonb_build_object('ok', false, 'error', 'off');
  end if;

  -- Limits on wrong codes: per visitor (15 minutes, one day) and for everyone together (one hour).
  if (select count(*) from public.tracking_attempts a where a.ip_hash = v_ip and not a.ok and a.at > now() - interval '15 minutes')
       >= (v_set ->> 'max_tries_15min')::integer then
    return jsonb_build_object('ok', false, 'error', 'rate_limited', 'retry_minutes', 15);
  end if;
  if (select count(*) from public.tracking_attempts a where a.ip_hash = v_ip and not a.ok and a.at > now() - interval '1 day')
       >= (v_set ->> 'max_tries_day')::integer then
    return jsonb_build_object('ok', false, 'error', 'rate_limited', 'retry_minutes', 24 * 60);
  end if;
  if (select count(*) from public.tracking_attempts a where not a.ok and a.at > now() - interval '1 hour')
       >= (v_set ->> 'max_tries_hour_all')::integer then
    return jsonb_build_object('ok', false, 'error', 'rate_limited', 'retry_minutes', 60);
  end if;

  -- "bmm 7k4p q9xd", "BMM7K4PQ9XD" and "7K4P-Q9XD" all mean BMM-7K4P-Q9XD.
  if v_raw like 'BMM%' and char_length(v_raw) = 11 then v_raw := substr(v_raw, 4); end if;
  if char_length(v_raw) = 8 then
    v_code := 'BMM-' || substr(v_raw, 1, 4) || '-' || substr(v_raw, 5, 4);
    select * into v_row from public.order_tracking_codes c where c.code = v_code and c.revoked_at is null;
  end if;

  if v_row.id is null then
    v_fail := true;
  else
    select * into v_state from public.tracking_order_state(v_row.order_id);
    if v_state.state not in ('active', 'expired') then v_fail := true; end if;
  end if;

  -- Old rows go (nothing is kept longer than two days).
  if random() < 0.02 then
    delete from public.tracking_attempts where at < now() - interval '2 days';
  end if;

  if v_fail then
    insert into public.tracking_attempts (ip_hash, ok) values (v_ip, false);
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  insert into public.tracking_attempts (ip_hash, ok) values (v_ip, true);
  if v_state.state = 'expired' then
    return jsonb_build_object('ok', false, 'error', 'expired', 'expired_on', v_state.expires_on,
                              'company', (public.tracking_order_data(v_row.order_id) -> 'company'));
  end if;
  update public.order_tracking_codes set last_used_at = now(), use_count = use_count + 1 where id = v_row.id;
  return jsonb_build_object('ok', true) || public.tracking_order_data(v_row.order_id);
end;
$$;

-- The letterhead alone (the page shows it before a code is typed).
create or replace function public.tracking_letterhead()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('name', coalesce(v ->> 'name', 'Belfast Mini Mills'), 'address', v ->> 'address',
                            'phone', v ->> 'phone', 'email', v ->> 'email', 'website', v ->> 'website', 'logo', v ->> 'logo')
    from (select coalesce((select value from public.app_settings where key = 'company'), '{}'::jsonb) as v) s
$$;

-- Admin → Customer Tracking: how the page is used (counts only, no addresses).
create or replace function public.customer_tracking_stats()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('customer_tracking');
  return jsonb_build_object(
    'codes_active', (select count(*) from public.order_tracking_codes c where c.revoked_at is null),
    'looked_up_7d', (select count(*) from public.tracking_attempts a where a.ok and a.at > now() - interval '7 days'),
    'wrong_24h', (select count(*) from public.tracking_attempts a where not a.ok and a.at > now() - interval '1 day'),
    'wrong_1h', (select count(*) from public.tracking_attempts a where not a.ok and a.at > now() - interval '1 hour'),
    'visitors_blocked_24h', (select count(*) from (
        select a.ip_hash from public.tracking_attempts a where not a.ok and a.at > now() - interval '1 day'
         group by a.ip_hash having count(*) >= (public.customer_tracking_settings() ->> 'max_tries_15min')::integer) x),
    'orders_viewed_7d', (select count(*) from public.order_tracking_codes c where c.last_used_at > now() - interval '7 days'));
end;
$$;

-- ===========================================================================
-- 8. Access lockdown (the full block of the latest migration + 0070)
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
