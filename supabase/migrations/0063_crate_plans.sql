-- 0063 Freight → Ready to Crate, crate plans and crate plan templates.
--
-- Sections (run this whole file once in the Supabase SQL Editor):
--   1. Picks: who crates a machine ("Pick"), linked to the machine's production card
--   2. Ready to Crate list (ready_to_crate())
--   3. Crate plans (planned sheets, hours, cut list, notes; linked to the real crate)
--   4. Crate plan templates per machine type
--   5. Drawings and photos (files record types crate_plan / crate_plan_template)
--   6. Access lockdown

-- ===========================================================================
-- 1. Picks
-- ===========================================================================
-- One row per machine someone has picked to crate. card_id = the machine's
-- production card (the "board task") at the moment of the pick.
create table if not exists public.crating_picks (
  machine_id  uuid primary key references public.order_machines (id) on delete cascade,
  user_email  text not null references public.allowed_users (email) on update cascade on delete cascade,
  user_name   text,
  card_id     uuid references public.board_cards (id) on delete set null,
  picked_at   timestamptz not null default now(),
  picked_by   text
);
create index if not exists crating_picks_user_idx on public.crating_picks (user_email);
alter table public.crating_picks enable row level security;
create policy "Ready to crate readers" on public.crating_picks
  for select to authenticated using ((select public.has_perm('crating.ready', 'view')));
-- Written only by pick_crating_machine().

insert into public.notification_kinds (kind, label, description, sort_order, default_modes, required_channels) values
  ('crating_picked', 'Machine picked for crating by someone else',
   'Someone else took a machine you had picked, or picked one for you, on Freight → Ready to Crate.', 97,
   '{"app": "on", "push": "off", "email": "off", "desktop": "on"}', '{}')
on conflict (kind) do nothing;

-- The machine's open production card (card_kind 'machine') on a live production board.
create or replace function public.crating_card_of(p_machine uuid)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select c.id
    from public.board_cards c join public.boards b on b.id = c.board_id
   where c.machine_id = p_machine and c.card_kind = 'machine' and not c.archived
     and b.purpose = 'production' and not b.archived
   order by (b.closed_at is null) desc, c.created_at desc
   limit 1;
$$;

-- Internal: the picker gets the machine card and the open crating tasks of it
-- (tasks of the Crating stage that nobody chose by hand). Only when they can
-- open the board. Returns true when the card was linked to them.
create or replace function public.crating_pick_apply(p_card uuid, p_email text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_prev  text := coalesce(current_setting('app.system_change', true), '');
  v_board uuid;
begin
  if p_card is null or p_email is null then return false; end if;
  select board_id into v_board from public.board_cards where id = p_card;
  if v_board is null or public.board_access_of(v_board, p_email) = 0 then return false; end if;
  perform public.system_on();
  insert into public.board_card_assignees (card_id, user_email, auto)
  values (p_card, p_email, false)
  on conflict (card_id, user_email) do update set auto = false;
  update public.board_checklist_items i
     set assignee_email = p_email, assigned_auto = false
   where i.finished_at is null
     and (i.assignee_email is null or i.assigned_auto)
     and i.assignee_email is distinct from p_email
     and i.checklist_id in (select bc.id from public.board_checklists bc join public.board_stages s on s.id = bc.stage_id
                             where bc.card_id = p_card and s.step = 'crating');
  perform set_config('app.system_change', v_prev, true);
  return true;
end;
$$;

-- Pick (p_pick true) or release (false) a machine for crating.
-- Pick: crating.pick (edit) and crating (edit); a machine someone else picked
-- can be taken over only with crating.assign. Release: own pick, or crating.assign.
create or replace function public.pick_crating_machine(p_machine uuid, p_pick boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me     text := public.current_user_email();
  v_m      public.order_machines%rowtype;
  v_o      public.orders%rowtype;
  v_pick   public.crating_picks%rowtype;
  v_card   uuid;
  v_linked boolean := false;
  v_prev   text;
  v_label  text;
begin
  perform public.require_perm('crating.pick', 'edit');
  select * into v_m from public.order_machines where id = p_machine;
  if v_m.id is null or v_m.archived then raise exception 'That machine could not be found.' using errcode = 'P0002'; end if;
  select * into v_o from public.orders where id = v_m.order_id;
  select * into v_pick from public.crating_picks where machine_id = p_machine;
  v_label := coalesce((select name from public.machine_types where id = v_m.machine_type_id), 'Machine')
             || coalesce(' ' || v_m.serial_number, '');

  if not coalesce(p_pick, true) then
    if v_pick.machine_id is null then return jsonb_build_object('picked', false); end if;
    if v_pick.user_email <> v_me and not public.has_perm('crating.assign', 'edit') then
      raise exception 'Only % or someone who assigns crating can release this machine.', coalesce(v_pick.user_name, v_pick.user_email)
        using errcode = '42501';
    end if;
    delete from public.crating_picks where machine_id = p_machine;
    -- The card keeps its people (they can be changed on the board).
    return jsonb_build_object('picked', false);
  end if;

  perform public.require_perm('crating', 'edit');
  if v_o.id is null or v_o.archived or v_o.stage in ('Shipped', 'Cancelled', 'Quote') or not coalesce(v_o.crating, true) then
    raise exception 'This machine is not waiting to be crated.' using errcode = '22023';
  end if;
  if not v_m.needs_crate then
    raise exception 'This machine is not set to be crated.' using errcode = '22023';
  end if;
  if v_pick.machine_id is not null and v_pick.user_email = v_me then
    return jsonb_build_object('picked', true, 'card_id', v_pick.card_id, 'linked', v_pick.card_id is not null);
  end if;
  if v_pick.machine_id is not null and not public.has_perm('crating.assign', 'edit') then
    raise exception '% has already picked this machine.', coalesce(v_pick.user_name, v_pick.user_email) using errcode = '55000';
  end if;

  v_card := public.crating_card_of(p_machine);
  insert into public.crating_picks (machine_id, user_email, user_name, card_id, picked_at, picked_by)
  values (p_machine, v_me, public.current_user_name(), v_card, now(), v_me)
  on conflict (machine_id) do update
    set user_email = excluded.user_email, user_name = excluded.user_name, card_id = excluded.card_id,
        picked_at = excluded.picked_at, picked_by = excluded.picked_by;
  if v_card is not null then
    v_linked := public.crating_pick_apply(v_card, v_me);
  end if;
  -- The person who had it is told.
  if v_pick.machine_id is not null and v_pick.user_email <> v_me then
    insert into public.notifications (user_email, kind, title, body, link)
    values (v_pick.user_email, 'crating_picked', v_label || ' is now crated by ' || public.current_user_name(),
            'Order ' || v_o.order_code || ': ' || public.current_user_name() || ' took over the crating of this machine.',
            '/freight?tab=ready');
  end if;
  return jsonb_build_object('picked', true, 'card_id', v_card, 'linked', v_linked,
                            'board_id', (select board_id from public.board_cards where id = v_card));
end;
$$;

-- When a picked machine's card enters the Crating stage, its tasks there go to the picker.
create or replace function public.board_cards_crating_pick()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pick public.crating_picks%rowtype;
begin
  if new.card_kind <> 'machine' or new.machine_id is null then return null; end if;
  if tg_op = 'UPDATE' and new.stage_id is not distinct from old.stage_id then return null; end if;
  if not exists (select 1 from public.board_stages s where s.id = new.stage_id and s.step = 'crating') then return null; end if;
  select * into v_pick from public.crating_picks where machine_id = new.machine_id;
  if v_pick.machine_id is null then return null; end if;
  perform public.crating_pick_apply(new.id, v_pick.user_email);
  if v_pick.card_id is distinct from new.id then
    update public.crating_picks set card_id = new.id where machine_id = new.machine_id;
  end if;
  return null;
end;
$$;
drop trigger if exists board_cards_zzzzzzz_crating_pick on public.board_cards;
create trigger board_cards_zzzzzzz_crating_pick after insert or update of stage_id on public.board_cards
  for each row execute function public.board_cards_crating_pick();

-- ===========================================================================
-- 3. Crate plans (before section 2: the list shows whether a plan exists)
-- ===========================================================================
-- Sizes in the cut list are metric like every crate size (cm, 3 decimals);
-- the app shows them in each person's units.
create table if not exists public.crate_plans (
  id               uuid primary key default gen_random_uuid(),
  order_id         uuid not null references public.orders (id) on delete cascade,
  crate_id         uuid unique references public.crates (id) on delete set null,
  machine_type_id  uuid references public.machine_types (id) on delete set null,
  title            text check (title is null or length(title) <= 120),
  planned_sheets   numeric(6, 2) check (planned_sheets >= 0),
  planned_hours    numeric(6, 2) check (planned_hours >= 0),
  cut_list         jsonb not null default '[]'::jsonb check (jsonb_typeof(cut_list) = 'array'),
  notes            text check (notes is null or length(notes) <= 5000),
  source_plan_id   uuid references public.crate_plans (id) on delete set null,
  template_id      uuid,
  created_by       text,
  created_by_name  text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  updated_by_name  text,
  archived         boolean not null default false,
  archived_at      timestamptz,
  archived_by      text
);
create index if not exists crate_plans_order_idx on public.crate_plans (order_id);
create index if not exists crate_plans_type_idx on public.crate_plans (machine_type_id, created_at desc);
alter table public.crate_plans enable row level security;
create policy "Crate plan readers" on public.crate_plans
  for select to authenticated using ((select public.has_perm('crating.plans', 'view')));
create trigger crate_plans_archived_info before insert or update of archived on public.crate_plans
  for each row execute function public.set_archived_info();

create table if not exists public.crate_plan_machines (
  plan_id    uuid not null references public.crate_plans (id) on delete cascade,
  machine_id uuid not null references public.order_machines (id) on delete cascade,
  primary key (plan_id, machine_id)
);
create index if not exists crate_plan_machines_machine_idx on public.crate_plan_machines (machine_id);
alter table public.crate_plan_machines enable row level security;
create policy "Crate plan readers" on public.crate_plan_machines
  for select to authenticated using ((select public.has_perm('crating.plans', 'view')));

-- ===========================================================================
-- 4. Crate plan templates per machine type
-- ===========================================================================
create table if not exists public.crate_plan_templates (
  id               uuid primary key default gen_random_uuid(),
  machine_type_id  uuid not null references public.machine_types (id) on delete cascade,
  name             text not null check (btrim(name) <> '' and length(name) <= 120),
  planned_sheets   numeric(6, 2) check (planned_sheets >= 0),
  planned_hours    numeric(6, 2) check (planned_hours >= 0),
  cut_list         jsonb not null default '[]'::jsonb check (jsonb_typeof(cut_list) = 'array'),
  notes            text check (notes is null or length(notes) <= 5000),
  source_plan_id   uuid references public.crate_plans (id) on delete set null,
  created_by       text,
  created_by_name  text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  updated_by_name  text,
  archived         boolean not null default false,
  archived_at      timestamptz,
  archived_by      text
);
create index if not exists crate_plan_templates_type_idx on public.crate_plan_templates (machine_type_id);
alter table public.crate_plan_templates enable row level security;
create policy "Crate plan readers" on public.crate_plan_templates
  for select to authenticated using ((select public.has_any_perm(array['crating.plans', 'crating.templates'], 'view')));
create trigger crate_plan_templates_archived_info before insert or update of archived on public.crate_plan_templates
  for each row execute function public.set_archived_info();
alter table public.crate_plans drop constraint if exists crate_plans_template_fk;
alter table public.crate_plans add constraint crate_plans_template_fk
  foreign key (template_id) references public.crate_plan_templates (id) on delete set null;

-- Internal: a cleaned cut list. Each piece {id, piece, length_cm, width_cm, quantity, sheet}.
create or replace function public.crate_cut_list_clean(p jsonb)
returns jsonb
language plpgsql
immutable
set search_path = public
as $$
declare
  v_out jsonb := '[]'::jsonb;
  r     jsonb;
  v_name text;
  v_len numeric;
  v_wid numeric;
  v_qty integer;
  v_sheet integer;
  v_n integer := 0;
begin
  if p is null or jsonb_typeof(p) <> 'array' then return '[]'::jsonb; end if;
  if jsonb_array_length(p) > 200 then
    raise exception 'A cut list can have at most 200 pieces.' using errcode = '22023';
  end if;
  for r in select * from jsonb_array_elements(p) loop
    v_n := v_n + 1;
    v_name := nullif(btrim(coalesce(r ->> 'piece', '')), '');
    v_len := nullif(r ->> 'length_cm', '')::numeric;
    v_wid := nullif(r ->> 'width_cm', '')::numeric;
    v_qty := coalesce(nullif(r ->> 'quantity', '')::numeric, 1)::integer;
    v_sheet := nullif(r ->> 'sheet', '')::numeric::integer;
    if v_name is null and v_len is null and v_wid is null then continue; end if;
    if v_name is null then raise exception 'Piece % of the cut list needs a name.', v_n using errcode = '22023'; end if;
    if length(v_name) > 80 then raise exception 'The name of piece % is too long (at most 80 characters).', v_n using errcode = '22023'; end if;
    if (v_len is not null and (v_len <= 0 or v_len > 10000)) or (v_wid is not null and (v_wid <= 0 or v_wid > 10000)) then
      raise exception 'The size of “%” must be more than 0.', v_name using errcode = '22023';
    end if;
    if v_qty < 1 or v_qty > 999 then raise exception 'The quantity of “%” must be between 1 and 999.', v_name using errcode = '22023'; end if;
    if v_sheet is not null and (v_sheet < 1 or v_sheet > 999) then
      raise exception 'The sheet number of “%” must be 1 or more.', v_name using errcode = '22023';
    end if;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'id', coalesce(nullif(r ->> 'id', ''), gen_random_uuid()::text),
      'piece', v_name,
      'length_cm', round(v_len, 3),
      'width_cm', round(v_wid, 3),
      'quantity', v_qty,
      'sheet', v_sheet));
  end loop;
  return v_out;
exception when invalid_text_representation then
  raise exception 'The cut list has a size, quantity or sheet that is not a number.' using errcode = '22023';
end;
$$;

-- Create (no id) or change (id: only the keys sent) a crate plan. crating.plans (edit).
-- New plans: order_id, machine_ids (same order, needing a crate), and
-- optionally start_from {plan_id | template_id}: its sheets, hours, cut list and
-- notes are copied unless the call sends its own.
create or replace function public.save_crate_plan(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id      uuid := nullif(p ->> 'id', '')::uuid;
  v_plan    public.crate_plans%rowtype;
  v_order   uuid;
  v_ids     uuid[];
  v_src     public.crate_plans%rowtype;
  v_tpl     public.crate_plan_templates%rowtype;
  v_crate   uuid;
  v_type    uuid;
begin
  perform public.require_perm('crating.plans', 'edit');
  if v_id is not null then
    select * into v_plan from public.crate_plans where id = v_id;
    if v_plan.id is null then raise exception 'That crate plan could not be found.' using errcode = 'P0002'; end if;
    if v_plan.archived then raise exception 'This crate plan is archived. Restore it first.' using errcode = '55000'; end if;
    v_order := v_plan.order_id;
  else
    v_order := nullif(p ->> 'order_id', '')::uuid;
    if v_order is null or not exists (select 1 from public.orders where id = v_order) then
      raise exception 'Choose the order the crate is for.' using errcode = '22023';
    end if;
  end if;

  if p ? 'machine_ids' then
    select coalesce(array_agg(distinct x::uuid), '{}') into v_ids from jsonb_array_elements_text(coalesce(p -> 'machine_ids', '[]')) x;
    if exists (select 1 from unnest(v_ids) i
                where not exists (select 1 from public.order_machines m where m.id = i and m.order_id = v_order and not m.archived)) then
      raise exception 'A crate plan can only hold machines of its own order.' using errcode = '22023';
    end if;
  end if;
  if v_id is null and coalesce(cardinality(v_ids), 0) = 0 then
    raise exception 'Choose at least one machine for the crate.' using errcode = '22023';
  end if;

  if p ? 'crate_id' then
    v_crate := nullif(p ->> 'crate_id', '')::uuid;
    if v_crate is not null then
      if not exists (select 1 from public.crates c where c.id = v_crate and c.order_id = v_order and not c.archived) then
        raise exception 'That crate is not on this order.' using errcode = '22023';
      end if;
      if exists (select 1 from public.crate_plans x where x.crate_id = v_crate and x.id is distinct from v_id) then
        raise exception 'That crate already has a plan.' using errcode = '23505';
      end if;
    end if;
  end if;

  if v_id is null then
    select m.machine_type_id into v_type from public.order_machines m where m.id = v_ids[1];
    v_type := coalesce(nullif(p ->> 'machine_type_id', '')::uuid, v_type);
    if nullif(p -> 'start_from' ->> 'plan_id', '') is not null then
      select * into v_src from public.crate_plans where id = (p -> 'start_from' ->> 'plan_id')::uuid;
      if v_src.id is null then raise exception 'The plan to start from could not be found.' using errcode = 'P0002'; end if;
    elsif nullif(p -> 'start_from' ->> 'template_id', '') is not null then
      select * into v_tpl from public.crate_plan_templates where id = (p -> 'start_from' ->> 'template_id')::uuid and not archived;
      if v_tpl.id is null then raise exception 'The template to start from could not be found.' using errcode = 'P0002'; end if;
    end if;
    insert into public.crate_plans (order_id, crate_id, machine_type_id, title, planned_sheets, planned_hours, cut_list, notes,
                                    source_plan_id, template_id, created_by, created_by_name, updated_by_name)
    values (v_order, v_crate, v_type, nullif(btrim(p ->> 'title'), ''),
            case when p ? 'planned_sheets' then nullif(p ->> 'planned_sheets', '')::numeric else coalesce(v_src.planned_sheets, v_tpl.planned_sheets) end,
            case when p ? 'planned_hours' then nullif(p ->> 'planned_hours', '')::numeric else coalesce(v_src.planned_hours, v_tpl.planned_hours) end,
            case when p ? 'cut_list' then public.crate_cut_list_clean(p -> 'cut_list') else coalesce(v_src.cut_list, v_tpl.cut_list, '[]'::jsonb) end,
            case when p ? 'notes' then nullif(btrim(p ->> 'notes'), '') else coalesce(v_src.notes, v_tpl.notes) end,
            coalesce(v_src.id, v_tpl.source_plan_id), v_tpl.id,
            public.current_user_email(), public.current_user_name(), public.current_user_name())
    returning id into v_id;
  else
    update public.crate_plans set
      title          = case when p ? 'title' then nullif(btrim(p ->> 'title'), '') else title end,
      machine_type_id = case when p ? 'machine_type_id' then nullif(p ->> 'machine_type_id', '')::uuid else machine_type_id end,
      planned_sheets = case when p ? 'planned_sheets' then nullif(p ->> 'planned_sheets', '')::numeric else planned_sheets end,
      planned_hours  = case when p ? 'planned_hours' then nullif(p ->> 'planned_hours', '')::numeric else planned_hours end,
      cut_list       = case when p ? 'cut_list' then public.crate_cut_list_clean(p -> 'cut_list') else cut_list end,
      notes          = case when p ? 'notes' then nullif(btrim(p ->> 'notes'), '') else notes end,
      crate_id       = case when p ? 'crate_id' then v_crate else crate_id end,
      updated_at     = now(),
      updated_by_name = public.current_user_name()
    where id = v_id;
  end if;

  if v_ids is not null then
    delete from public.crate_plan_machines where plan_id = v_id and machine_id <> all (v_ids);
    insert into public.crate_plan_machines (plan_id, machine_id) select v_id, i from unnest(v_ids) i on conflict do nothing;
  end if;
  return v_id;
exception when invalid_text_representation then
  raise exception 'Planned sheets and hours must be numbers.' using errcode = '22023';
end;
$$;

create or replace function public.archive_crate_plan(p_id uuid, p_archived boolean default true)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('crating.plans', 'edit');
  update public.crate_plans set archived = coalesce(p_archived, true),
         crate_id = case when coalesce(p_archived, true) then null else crate_id end
   where id = p_id;
  if not found then raise exception 'That crate plan could not be found.' using errcode = 'P0002'; end if;
end;
$$;

-- A crate saved with a machine that has an unlinked plan is linked to that
-- plan, so planned and actual can be compared as soon as the crate is made.
create or replace function public.crate_machines_link_plan()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan uuid;
begin
  if exists (select 1 from public.crate_plans where crate_id = new.crate_id) then return null; end if;
  select pl.id into v_plan
    from public.crate_plans pl join public.crate_plan_machines pm on pm.plan_id = pl.id
   where pm.machine_id = new.machine_id and pl.crate_id is null and not pl.archived
   order by pl.created_at
   limit 1;
  if v_plan is not null then
    update public.crate_plans set crate_id = new.crate_id where id = v_plan;
  end if;
  return null;
end;
$$;
drop trigger if exists crate_machines_link_plan on public.crate_machines;
create trigger crate_machines_link_plan after insert on public.crate_machines
  for each row execute function public.crate_machines_link_plan();

-- An archived crate lets its plan go back to "not crated yet".
create or replace function public.crates_unlink_plan()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.archived and not old.archived then
    update public.crate_plans set crate_id = null where crate_id = new.id;
  end if;
  return null;
end;
$$;
drop trigger if exists crates_unlink_plan on public.crates;
create trigger crates_unlink_plan after update of archived on public.crates
  for each row execute function public.crates_unlink_plan();

-- Every plan with its order, machines, crate and planned vs. actual.
create or replace view public.crate_plan_list
with (security_invoker = true) as
select
  pl.id, pl.order_id, o.order_code, o.order_number, o.stage, o.expected_ship_date,
  cu.name as customer_name, cu.company as customer_company, cu.country as customer_country,
  pl.machine_type_id, mt.name as machine_type,
  pl.title, pl.planned_sheets, pl.planned_hours, jsonb_array_length(pl.cut_list) as piece_count,
  coalesce((select sum(coalesce((x ->> 'quantity')::integer, 1)) from jsonb_array_elements(pl.cut_list) x), 0)::integer as piece_total,
  pl.notes, pl.source_plan_id, pl.template_id,
  coalesce((select array_agg(pm.machine_id order by m.serial_number) from public.crate_plan_machines pm
             join public.order_machines m on m.id = pm.machine_id where pm.plan_id = pl.id), '{}') as machine_ids,
  coalesce((select array_agg(m.serial_number order by m.serial_number) from public.crate_plan_machines pm
             join public.order_machines m on m.id = pm.machine_id where pm.plan_id = pl.id and m.serial_number is not null), '{}') as serials,
  coalesce((select array_agg(t.name order by m.serial_number) from public.crate_plan_machines pm
             join public.order_machines m on m.id = pm.machine_id join public.machine_types t on t.id = m.machine_type_id
            where pm.plan_id = pl.id), '{}') as machine_types,
  c.id as crate_id, c.crated_on, c.plywood_sheets as actual_sheets, c.build_hours as actual_hours,
  (c.id is not null and not c.archived) as done,
  c.plywood_sheets - pl.planned_sheets as sheets_difference,
  c.build_hours - pl.planned_hours as hours_difference,
  pl.created_by_name, pl.created_at, pl.updated_at, pl.updated_by_name, pl.archived
from public.crate_plans pl
join public.orders o on o.id = pl.order_id
left join public.customers cu on cu.id = o.customer_id
left join public.machine_types mt on mt.id = pl.machine_type_id
left join public.crates c on c.id = pl.crate_id;
grant select on public.crate_plan_list to authenticated;

-- Where a new plan for this machine type can start: the latest plans of the
-- type (newest first) and its templates. The app offers the latest one first.
create or replace function public.crate_plan_starts(p_machine_type uuid)
returns table (kind text, id uuid, label text, created_at timestamptz, planned_sheets numeric, planned_hours numeric, piece_count integer)
language sql
stable
security definer
set search_path = public
as $$
  select * from (
    (select 'plan'::text, pl.id,
            'Order ' || o.order_code || coalesce(' – ' || pl.title, '') || case when c.id is not null then ' (crated)' else '' end,
            greatest(pl.updated_at, pl.created_at), pl.planned_sheets, pl.planned_hours, jsonb_array_length(pl.cut_list)
       from public.crate_plans pl join public.orders o on o.id = pl.order_id left join public.crates c on c.id = pl.crate_id
      where pl.machine_type_id = p_machine_type and not pl.archived
      order by greatest(pl.updated_at, pl.created_at) desc limit 5)
    union all
    (select 'template'::text, t.id, t.name, greatest(t.updated_at, t.created_at), t.planned_sheets, t.planned_hours, jsonb_array_length(t.cut_list)
       from public.crate_plan_templates t
      where t.machine_type_id = p_machine_type and not t.archived)
  ) x
  where public.has_perm('crating.plans', 'view')
  order by 4 desc;
$$;

-- Templates: crating.templates (edit). from_plan_id copies a plan.
create or replace function public.save_crate_plan_template(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id   uuid := nullif(p ->> 'id', '')::uuid;
  v_src  public.crate_plans%rowtype;
  v_type uuid;
  v_name text := nullif(btrim(p ->> 'name'), '');
begin
  perform public.require_perm('crating.templates', 'edit');
  if nullif(p ->> 'from_plan_id', '') is not null then
    perform public.require_perm('crating.plans', 'view');
    select * into v_src from public.crate_plans where id = (p ->> 'from_plan_id')::uuid;
    if v_src.id is null then raise exception 'That crate plan could not be found.' using errcode = 'P0002'; end if;
  end if;
  if v_id is null then
    v_type := coalesce(nullif(p ->> 'machine_type_id', '')::uuid, v_src.machine_type_id);
    if v_type is null or not exists (select 1 from public.machine_types where id = v_type) then
      raise exception 'Choose the machine type the template is for.' using errcode = '22023';
    end if;
    if v_name is null then
      v_name := coalesce((select name from public.machine_types where id = v_type), 'Crate') || ' crate';
    end if;
    insert into public.crate_plan_templates (machine_type_id, name, planned_sheets, planned_hours, cut_list, notes, source_plan_id,
                                             created_by, created_by_name, updated_by_name)
    values (v_type, v_name,
            case when p ? 'planned_sheets' then nullif(p ->> 'planned_sheets', '')::numeric else v_src.planned_sheets end,
            case when p ? 'planned_hours' then nullif(p ->> 'planned_hours', '')::numeric else v_src.planned_hours end,
            case when p ? 'cut_list' then public.crate_cut_list_clean(p -> 'cut_list') else coalesce(v_src.cut_list, '[]'::jsonb) end,
            case when p ? 'notes' then nullif(btrim(p ->> 'notes'), '') else v_src.notes end,
            v_src.id, public.current_user_email(), public.current_user_name(), public.current_user_name())
    returning id into v_id;
  else
    if not exists (select 1 from public.crate_plan_templates where id = v_id) then
      raise exception 'That template could not be found.' using errcode = 'P0002';
    end if;
    if p ? 'name' and v_name is null then raise exception 'The template needs a name.' using errcode = '22023'; end if;
    update public.crate_plan_templates set
      name           = coalesce(v_name, name),
      machine_type_id = coalesce(nullif(p ->> 'machine_type_id', '')::uuid, machine_type_id),
      planned_sheets = case when p ? 'planned_sheets' then nullif(p ->> 'planned_sheets', '')::numeric
                            when v_src.id is not null then v_src.planned_sheets else planned_sheets end,
      planned_hours  = case when p ? 'planned_hours' then nullif(p ->> 'planned_hours', '')::numeric
                            when v_src.id is not null then v_src.planned_hours else planned_hours end,
      cut_list       = case when p ? 'cut_list' then public.crate_cut_list_clean(p -> 'cut_list')
                            when v_src.id is not null then v_src.cut_list else cut_list end,
      notes          = case when p ? 'notes' then nullif(btrim(p ->> 'notes'), '')
                            when v_src.id is not null then v_src.notes else notes end,
      source_plan_id = coalesce(v_src.id, source_plan_id),
      updated_at     = now(),
      updated_by_name = public.current_user_name()
    where id = v_id;
  end if;
  return v_id;
exception when invalid_text_representation then
  raise exception 'Planned sheets and hours must be numbers.' using errcode = '22023';
end;
$$;

create or replace function public.archive_crate_plan_template(p_id uuid, p_archived boolean default true)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('crating.templates', 'edit');
  update public.crate_plan_templates set archived = coalesce(p_archived, true) where id = p_id;
  if not found then raise exception 'That template could not be found.' using errcode = 'P0002'; end if;
end;
$$;

-- ===========================================================================
-- 2. Ready to Crate
-- ===========================================================================
-- Every machine that needs a crate on a crated order in the queue that is
-- ready for crating: the order is Ready or Ready to ship, or the machine is
-- built, its final check is signed, or its production card is in the Crating
-- stage. Status: done = in a crate; in_progress = a crate plan exists or the
-- card's crating has started; else not_started.
create or replace function public.ready_to_crate()
returns table (
  machine_id uuid, order_id uuid, order_code text, order_number integer, stage text, expected_ship_date date,
  customer_name text, customer_company text, customer_country text,
  machine_type_id uuid, machine_type text, machine_code text, serial_number text, built boolean, checklist_done boolean,
  picked_email text, picked_name text, picked_at timestamptz,
  order_assignee_email text, order_assignee_name text,
  card_id uuid, board_id uuid, card_stage text, card_step text, can_open_card boolean,
  plan_id uuid, crate_count integer, status text)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.has_perm('crating.ready', 'view') then
    raise exception 'You do not have access to the Ready to Crate list.' using errcode = '42501';
  end if;
  return query
  with base as (
    select m.id as mid, o.id as oid, o.order_code::text as code, o.order_number::integer as num, o.stage::text as stg, o.expected_ship_date as ship,
           cu.name::text as cname, cu.company::text as ccompany, cu.country::text as ccountry,
           m.machine_type_id as tid, mt.name::text as tname, coalesce(mt.code, mt.short_name)::text as tcode, m.serial_number::text as serial,
           m.ready as built, coalesce(m.checklist_done, false) as signed,
           o.crating_assignee as oassignee,
           public.crating_card_of(m.id) as card
      from public.order_machines m
      join public.orders o on o.id = m.order_id
      left join public.customers cu on cu.id = o.customer_id
      left join public.machine_types mt on mt.id = m.machine_type_id
     where not m.archived and m.needs_crate and not o.archived and coalesce(o.crating, true)
       and o.cancelled_code is null and o.stage in ('Confirmed', 'In production', 'Ready', 'Ready to ship')
  ), withcard as (
    select b.*, c.board_id as bid, s.name::text as sname, s.step::text as sstep, c.started_at as cstarted
      from base b
      left join public.board_cards c on c.id = b.card
      left join public.board_stages s on s.id = c.stage_id
  )
  select w.mid, w.oid, w.code, w.num, w.stg, w.ship, w.cname, w.ccompany, w.ccountry,
         w.tid, w.tname, w.tcode, w.serial, w.built, w.signed,
         pk.user_email::text, coalesce(pk.user_name, au.name, pk.user_email)::text, pk.picked_at,
         w.oassignee::text, coalesce(nullif(btrim(oa.name), ''), w.oassignee)::text,
         w.card, w.bid, w.sname, w.sstep, (w.bid is not null and public.board_level(w.bid) >= 1),
         pl.id,
         cc.n,
         case when cc.n > 0 then 'done'
              when pl.id is not null
                or (w.sstep = 'crating' and (w.cstarted is not null or exists (
                      select 1 from public.board_checklists bc join public.board_checklist_items i on i.checklist_id = bc.id
                       where bc.card_id = w.card and bc.stage_id = (select stage_id from public.board_cards where id = w.card)
                         and i.started_at is not null))) then 'in_progress'
              else 'not_started' end
    from withcard w
    left join public.crating_picks pk on pk.machine_id = w.mid
    left join public.allowed_users au on au.email = pk.user_email
    left join public.allowed_users oa on oa.email = w.oassignee
    left join lateral (select x.id from public.crate_plans x join public.crate_plan_machines xm on xm.plan_id = x.id
                        where xm.machine_id = w.mid and not x.archived order by x.created_at desc limit 1) pl on true
    left join lateral (select count(*)::integer as n from public.crate_machines cm join public.crates c on c.id = cm.crate_id
                        where cm.machine_id = w.mid and not c.archived) cc on true
   where w.stg in ('Ready', 'Ready to ship') or w.built or w.signed or w.sstep = 'crating' or cc.n > 0 or pk.machine_id is not null
   order by w.ship nulls last, w.num, w.serial;
end;
$$;

-- ===========================================================================
-- 5. Drawings and photos on crate plans and templates
-- ===========================================================================
alter table public.files drop constraint if exists files_record_type_check;
alter table public.files add constraint files_record_type_check check (record_type in
  ('checklist_item', 'checklist', 'board_card', 'service_order', 'service_call', 'machine', 'refurb_job', 'contact',
   'crate_plan', 'crate_plan_template'));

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
  end if;

  return v_level;
end;
$$;

-- ===========================================================================
-- 6. Access lockdown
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
