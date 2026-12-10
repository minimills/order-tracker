-- 0073 Build checklists upgrade (Admin → Build Checklists and the machine
-- cards that use them). See CLAUDE.md → BUILD CHECKLISTS UPGRADE.
--
-- Paste this whole file into the Supabase SQL Editor and press Run, once.
--
-- 1. Template items (build_checklist_items) get: part or task, quantity and
--    unit, part number, material / finish notes, a deadline in working days
--    after the card enters the stage, "needs a sign-off", sub-items (one
--    level). Files on items and on the whole list are R2 files (record types
--    build_checklist_item / build_checklist): reference images ("Should look
--    like"), drawings and PDFs, 3D files.
-- 2. The card copies (board_checklist_items / board_checklists) keep their own
--    copy of those details and of the list of reference files, so a template
--    change never changes a checklist already in progress …
-- 3. … unless an administrator chooses "Apply to Open Checklists"
--    (apply_build_checklist_to_open: preview first, then apply).
-- 4. Sign-off (name and time) on items that need it, before they count as done.
-- 5. "Should look like" comparisons: the photo of the finished part saved next
--    to the reference it was compared with (checklist_photo_compares).
-- 6. Item deadlines count in Reports → Department Delays (checklist_item_results).
-- Item timers (Start / Pause / Finish with notes) already exist since 0038 /
-- 0062 and feed My Work, My Timers, the weekly plan and build times.

-- ===========================================================================
-- 1. Template items and the whole list
-- ===========================================================================
alter table public.build_checklist_items
  add column if not exists parent_id       uuid references public.build_checklist_items (id) on delete cascade,
  add column if not exists kind            text not null default 'task',
  add column if not exists quantity        numeric(12, 3),
  add column if not exists unit            text,
  add column if not exists part_number     text,
  add column if not exists material_notes  text,
  add column if not exists due_days        integer,
  add column if not exists needs_signoff   boolean not null default false,
  add column if not exists updated_at      timestamptz not null default now();
alter table public.build_checklist_items drop constraint if exists build_checklist_items_kind_check;
alter table public.build_checklist_items add constraint build_checklist_items_kind_check check (kind in ('part', 'task'));
alter table public.build_checklist_items drop constraint if exists build_checklist_items_details_check;
alter table public.build_checklist_items add constraint build_checklist_items_details_check check (
  (quantity is null or quantity > 0)
  and (unit is null or char_length(unit) <= 30)
  and (part_number is null or char_length(part_number) <= 80)
  and (material_notes is null or char_length(material_notes) <= 1000)
  and (due_days is null or due_days between 0 and 365));
create index if not exists build_checklist_items_parent_idx on public.build_checklist_items (parent_id);

-- Sub-items: one level, same machine type and step, same section as the item.
create or replace function public.build_checklist_items_check()
returns trigger
language plpgsql
as $$
declare
  v_parent public.build_checklist_items;
begin
  new.unit := nullif(btrim(coalesce(new.unit, '')), '');
  new.part_number := nullif(btrim(coalesce(new.part_number, '')), '');
  new.material_notes := nullif(btrim(coalesce(new.material_notes, '')), '');
  if new.parent_id is not null then
    select * into v_parent from public.build_checklist_items where id = new.parent_id;
    if v_parent.id is null or v_parent.parent_id is not null or v_parent.machine_type_id <> new.machine_type_id
       or v_parent.step <> new.step or v_parent.id = new.id then
      raise exception 'A sub-item belongs to an item of the same list (one level only).' using errcode = '22023';
    end if;
    new.section := v_parent.section;
  end if;
  if tg_op = 'UPDATE' and (new.section, new.item_text, new.kind, new.quantity, new.unit, new.part_number, new.material_notes,
                           new.due_days, new.needs_signoff, new.parent_id, new.archived)
       is distinct from (old.section, old.item_text, old.kind, old.quantity, old.unit, old.part_number, old.material_notes,
                         old.due_days, old.needs_signoff, old.parent_id, old.archived) then
    new.updated_at := now();
  end if;
  return new;
end;
$$;
drop trigger if exists build_checklist_items_check on public.build_checklist_items;
create trigger build_checklist_items_check before insert or update on public.build_checklist_items
  for each row execute function public.build_checklist_items_check();

-- Archiving or restoring an item does the same to its sub-items; renaming a
-- section (or moving an item to another one) takes its sub-items along.
create or replace function public.build_checklist_items_children()
returns trigger
language plpgsql
as $$
begin
  if new.parent_id is null then
    update public.build_checklist_items set archived = new.archived
     where parent_id = new.id and archived is distinct from new.archived and new.archived is distinct from old.archived;
    update public.build_checklist_items set section = new.section
     where parent_id = new.id and section is distinct from new.section;
  end if;
  return null;
end;
$$;
drop trigger if exists build_checklist_items_children on public.build_checklist_items;
create trigger build_checklist_items_children after update of archived, section on public.build_checklist_items
  for each row execute function public.build_checklist_items_children();

-- The whole list of one machine type and step: notes and its own files
-- ("Should look like" for the finished assembly, drawings, 3D).
create table if not exists public.build_checklists (
  id              uuid primary key default gen_random_uuid(),
  machine_type_id uuid not null references public.machine_types (id) on delete cascade,
  step            text not null check (step in ('fabrication', 'sandblasting', 'powder_coating', 'assembly')),
  notes           text check (notes is null or char_length(notes) <= 2000),
  updated_at      timestamptz not null default now(),
  unique (machine_type_id, step)
);
alter table public.build_checklists enable row level security;
drop policy if exists "Allowed users can read" on public.build_checklists;
create policy "Allowed users can read" on public.build_checklists
  for select to authenticated using ((select public.is_allowed_user()));
drop policy if exists "Build checklist editors" on public.build_checklists;
create policy "Build checklist editors" on public.build_checklists
  for all to authenticated
  using ((select public.can_admin('build_checklists'))) with check ((select public.can_admin('build_checklists')));
drop trigger if exists log_activity on public.build_checklists;
create trigger log_activity after insert or update or delete on public.build_checklists
  for each row execute function public.log_activity();

-- The list's row (made the first time it is needed, for example to add files to it).
create or replace function public.build_checklist_list(p_type uuid, p_step text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  select id into v_id from public.build_checklists where machine_type_id = p_type and step = p_step;
  if v_id is null then
    perform public.require_admin_area('build_checklists');
    insert into public.build_checklists (machine_type_id, step) values (p_type, p_step)
    on conflict (machine_type_id, step) do update set step = excluded.step
    returning id into v_id;
  end if;
  return v_id;
end;
$$;

-- ===========================================================================
-- 2. The copies on machine cards
-- ===========================================================================
alter table public.board_checklist_items
  add column if not exists kind            text,
  add column if not exists quantity        numeric(12, 3),
  add column if not exists unit            text,
  add column if not exists part_number     text,
  add column if not exists material_notes  text,
  add column if not exists needs_signoff   boolean not null default false,
  add column if not exists signoff_name    text,
  add column if not exists signoff_by      text references public.allowed_users (email) on update cascade on delete set null,
  add column if not exists signoff_at      timestamptz,
  -- Files of the template item when it was copied (or last applied): the
  -- reference images, drawings and 3D files shown on the card.
  add column if not exists template_files  uuid[] not null default '{}';
alter table public.board_checklist_items drop constraint if exists board_checklist_items_details_check;
alter table public.board_checklist_items add constraint board_checklist_items_details_check check (
  (kind is null or kind in ('part', 'task'))
  and (quantity is null or quantity > 0)
  and (unit is null or char_length(unit) <= 30)
  and (part_number is null or char_length(part_number) <= 80)
  and (material_notes is null or char_length(material_notes) <= 1000)
  and (signoff_name is null or char_length(signoff_name) <= 120));

alter table public.board_checklists
  add column if not exists template_list_id uuid references public.build_checklists (id) on delete set null,
  add column if not exists template_notes   text,
  add column if not exists template_files   uuid[] not null default '{}',
  add column if not exists template_applied_at timestamptz;

-- The task guard of 0050 plus: details (boards.task.details), the sign-off
-- (only through sign_off_checklist_item; marking complete without it is
-- refused; reopening a signed item needs boards.task.signoff and clears it),
-- and the template copies (system only).
create or replace function public.board_items_guard()
returns trigger
language plpgsql
as $$
declare
  v_me   text := public.current_user_email();
  v_name text := public.current_user_name();
begin
  if public.is_system_change() then
    if tg_op = 'INSERT' and new.sort_order = 0 then
      new.sort_order := coalesce((select max(sort_order) from public.board_checklist_items
                                   where checklist_id = new.checklist_id), 0) + 1;
    end if;
    return new;
  end if;
  new.unit := nullif(btrim(coalesce(new.unit, '')), '');
  new.part_number := nullif(btrim(coalesce(new.part_number, '')), '');
  new.material_notes := nullif(btrim(coalesce(new.material_notes, '')), '');
  if tg_op = 'INSERT' then
    new.template_item_id := null;
    new.template_files := '{}';
    if new.parent_id is not null and not exists (
         select 1 from public.board_checklist_items p
          where p.id = new.parent_id and p.checklist_id = new.checklist_id and p.parent_id is null) then
      raise exception 'A sub-task belongs to a task in the same checklist (one level only).' using errcode = '22023';
    end if;
    new.started_by := null; new.started_by_name := null; new.started_at := null;
    new.finished_by := null; new.finished_by_name := null; new.finished_at := null;
    new.signoff_name := null; new.signoff_by := null; new.signoff_at := null;
    new.assigned_auto := false;
    if new.assignee_email is not null then
      perform public.require_perm('boards.task.assign', 'edit');
    end if;
    if new.due_date is not null then
      perform public.require_perm('boards.task.due', 'edit');
    end if;
    if new.kind is not null or new.quantity is not null or new.unit is not null or new.part_number is not null
       or new.material_notes is not null or new.needs_signoff then
      perform public.require_perm('boards.task.details', 'edit');
    end if;
    if new.sort_order = 0 then
      new.sort_order := coalesce((select max(sort_order) from public.board_checklist_items
                                   where checklist_id = new.checklist_id), 0) + 1;
    end if;
  else
    if new.checklist_id <> old.checklist_id then
      raise exception 'A task cannot move to another checklist.' using errcode = '22023';
    end if;
    if new.parent_id is distinct from old.parent_id then
      raise exception 'A sub-task cannot move to another task.' using errcode = '22023';
    end if;
    if new.template_item_id is distinct from old.template_item_id then
      raise exception 'The build checklist link of a task cannot be changed.' using errcode = '42501';
    end if;
    new.template_files := old.template_files;
    if new.item_text is distinct from old.item_text or new.sort_order is distinct from old.sort_order then
      perform public.require_perm('boards.card.checklists');
    end if;
    if (new.kind, new.quantity, new.unit, new.part_number, new.material_notes, new.needs_signoff)
       is distinct from (old.kind, old.quantity, old.unit, old.part_number, old.material_notes, old.needs_signoff) then
      perform public.require_perm('boards.task.details', 'edit');
    end if;
    -- 0050: who does it and by when; can change at any time, also while the task's timer runs.
    if new.assignee_email is distinct from old.assignee_email then
      perform public.require_perm('boards.task.assign', 'edit');
      new.assigned_auto := false;
    else
      new.assigned_auto := old.assigned_auto;
    end if;
    if new.due_date is distinct from old.due_date then
      perform public.require_perm('boards.task.due', 'edit');
    end if;
    if new.started_at is distinct from old.started_at then
      perform public.require_perm('boards.card.timing');
      if new.started_at is null then new.started_by := null; new.started_by_name := null;
      else new.started_at := now(); new.started_by := v_me; new.started_by_name := v_name; end if;
    else
      new.started_by := old.started_by; new.started_by_name := old.started_by_name;
    end if;
    -- 0073: the sign-off is only given by sign_off_checklist_item().
    new.signoff_name := old.signoff_name; new.signoff_by := old.signoff_by; new.signoff_at := old.signoff_at;
    if new.finished_at is distinct from old.finished_at then
      -- Marking a task complete = Finish (checklists); Finish after Start = timing.
      perform public.require_any_perm(array['boards.card.checklists', 'boards.card.timing']);
      if new.finished_at is null then
        new.finished_by := null; new.finished_by_name := null;
        if old.signoff_at is not null then
          perform public.require_perm('boards.task.signoff', 'edit');
          new.signoff_name := null; new.signoff_by := null; new.signoff_at := null;
        end if;
      else
        if new.needs_signoff and new.signoff_at is null then
          raise exception 'This item needs a sign-off (full name and time) before it counts as done. Use Sign Off.'
            using errcode = '22023', hint = 'signoff_needed';
        end if;
        new.finished_at := now(); new.finished_by := v_me; new.finished_by_name := v_name;
      end if;
    else
      new.finished_by := old.finished_by; new.finished_by_name := old.finished_by_name;
    end if;
  end if;
  if new.assignee_email is not null
     and public.board_access_of(public.board_of_checklist(new.checklist_id), new.assignee_email) = 0 then
    raise exception 'This person cannot open this board. Share the board with them first.' using errcode = '22023';
  end if;
  return new;
end;
$$;

-- ===========================================================================
-- 3. Sign-off (name and time) before an item counts as done
-- ===========================================================================
create or replace function public.sign_off_checklist_item(p_item uuid, p_name text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item  public.board_checklist_items;
  v_card  uuid;
  v_board uuid;
  v_name  text := left(btrim(coalesce(p_name, '')), 120);
  v_prev  text := coalesce(current_setting('app.system_change', true), '');
begin
  select * into v_item from public.board_checklist_items where id = p_item;
  if v_item.id is null then
    raise exception 'This item no longer exists.' using errcode = '22023';
  end if;
  select card_id into v_card from public.board_checklists where id = v_item.checklist_id;
  v_board := public.board_of_checklist(v_item.checklist_id);
  if public.board_level(v_board) < 2 then
    raise exception 'You cannot change cards on this board (it is closed, or not shared with you to edit).' using errcode = '42501';
  end if;
  perform public.require_perm('boards.task.signoff', 'edit');
  if not v_item.needs_signoff then
    raise exception 'This item does not need a sign-off. Mark it complete instead.' using errcode = '22023';
  end if;
  if v_item.finished_at is not null then
    raise exception 'This item is already complete.' using errcode = '22023';
  end if;
  if v_name = '' then
    raise exception 'Enter the full name of the person signing off.' using errcode = '22023';
  end if;
  perform public.system_on();
  update public.board_checklist_items
     set signoff_name = v_name, signoff_by = public.current_user_email(), signoff_at = now(),
         started_at = coalesce(started_at, now()),
         started_by = case when started_at is null then public.current_user_email() else started_by end,
         started_by_name = case when started_at is null then public.current_user_name() else started_by_name end,
         finished_at = now(), finished_by = public.current_user_email(), finished_by_name = public.current_user_name()
   where id = p_item;
  perform set_config('app.system_change', v_prev, true);
  perform public.board_event(v_card, 'task_signed', jsonb_build_object('task', v_item.item_text, 'name', v_name));
end;
$$;

-- ===========================================================================
-- 4. Files: templates (item, whole list) and card copies (item, whole checklist)
-- ===========================================================================
alter table public.files drop constraint if exists files_record_type_check;
alter table public.files add constraint files_record_type_check check (record_type in
  ('checklist_item', 'checklist', 'board_card', 'service_order', 'service_call', 'machine', 'refurb_job', 'contact',
   'crate_plan', 'crate_plan_template', 'proto_project', 'proto_material', 'proto_log_entry', 'profile', 'customer_update',
   'build_checklist_item', 'build_checklist', 'board_checklist_item', 'board_checklist'));

-- file_access() of 0070 plus the four build checklist record types.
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
  -- 0073 Build checklists: template files (item, whole list) are seen by
  -- people who may see checklist files on cards (they are copied there) and
  -- added in Admin → Build Checklists; card copies follow their board.
  elsif p_type in ('build_checklist_item', 'build_checklist') then
    if p_type = 'build_checklist_item' and not exists (select 1 from public.build_checklist_items x where x.id = p_id) then return 0; end if;
    if p_type = 'build_checklist' and not exists (select 1 from public.build_checklists x where x.id = p_id) then return 0; end if;
    if public.can_admin('build_checklists') then
      v_level := 2;
    elsif public.has_perm('boards', 'view') and public.has_perm('boards.task.files', 'view') then
      v_level := 1;
    end if;
  elsif p_type in ('board_checklist_item', 'board_checklist') then
    if p_type = 'board_checklist_item' then
      select public.board_of_checklist(i.checklist_id) into v_board from public.board_checklist_items i where i.id = p_id;
    else
      v_board := public.board_of_checklist(p_id);
    end if;
    if v_board is null then return 0; end if;
    if public.has_perm('boards.task.files', 'view') then
      v_level := least(public.board_level(v_board), 1);
      if v_level = 1 and public.board_level(v_board) >= 2 and public.has_perm('boards.task.files', 'edit') then
        v_level := 2;
      end if;
    end if;
  end if;

  return v_level;
end;
$$;

-- ===========================================================================
-- 5. "Should look like": the photo of the finished part next to its reference
-- ===========================================================================
create table if not exists public.checklist_photo_compares (
  id                 uuid primary key default gen_random_uuid(),
  checklist_item_id  uuid references public.board_checklist_items (id) on delete cascade,
  checklist_id       uuid references public.board_checklists (id) on delete cascade,
  reference_file_id  uuid references public.files (id) on delete set null,
  photo_file_id      uuid not null references public.files (id) on delete cascade,
  note               text check (note is null or char_length(note) <= 500),
  compared_by        text references public.allowed_users (email) on update cascade on delete set null,
  compared_by_name   text,
  created_at         timestamptz not null default now(),
  check ((checklist_item_id is null) <> (checklist_id is null))
);
create index if not exists checklist_photo_compares_item_idx on public.checklist_photo_compares (checklist_item_id);
create index if not exists checklist_photo_compares_list_idx on public.checklist_photo_compares (checklist_id);
alter table public.checklist_photo_compares enable row level security;
drop policy if exists "Board readers" on public.checklist_photo_compares;
create policy "Board readers" on public.checklist_photo_compares
  for select to authenticated
  using ((select public.has_perm('boards.task.files', 'view'))
         and public.board_can(public.board_of_checklist(coalesce(checklist_id,
               (select i.checklist_id from public.board_checklist_items i where i.id = checklist_item_id))), 'view'));
revoke insert, update, delete on public.checklist_photo_compares from authenticated, anon;

create or replace function public.save_photo_compare(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item   uuid := nullif(p ->> 'item_id', '')::uuid;
  v_list   uuid := nullif(p ->> 'checklist_id', '')::uuid;
  v_ref    uuid := nullif(p ->> 'reference_file_id', '')::uuid;
  v_photo  uuid := nullif(p ->> 'photo_file_id', '')::uuid;
  v_note   text := nullif(left(btrim(coalesce(p ->> 'note', '')), 500), '');
  v_refs   uuid[];
  v_card   uuid;
  v_text   text;
  v_id     uuid;
begin
  if (v_item is null) = (v_list is null) then
    raise exception 'Choose an item or a whole checklist.' using errcode = '22023';
  end if;
  if v_item is not null then
    select i.checklist_id, i.template_files, i.item_text into v_list, v_refs, v_text
      from public.board_checklist_items i where i.id = v_item;
    if v_list is null then raise exception 'This item no longer exists.' using errcode = '22023'; end if;
  else
    select l.template_files, l.title into v_refs, v_text from public.board_checklists l where l.id = v_list;
    if v_text is null then raise exception 'This checklist no longer exists.' using errcode = '22023'; end if;
  end if;
  if public.board_level(public.board_of_checklist(v_list)) < 2 then
    raise exception 'You cannot change cards on this board (it is closed, or not shared with you to edit).' using errcode = '42501';
  end if;
  perform public.require_perm('boards.task.files', 'edit');
  if not exists (select 1 from public.files f
                  where f.id = v_photo and f.status = 'ready'
                    and ((v_item is not null and f.record_type = 'board_checklist_item' and f.record_id = v_item)
                      or (v_item is null and f.record_type = 'board_checklist' and f.record_id = v_list))) then
    raise exception 'Add the photo of the finished part first.' using errcode = '22023';
  end if;
  if v_ref is not null and not (v_ref = any (coalesce(v_refs, '{}'))) then
    raise exception 'The reference picture is not one of this item''s references.' using errcode = '22023';
  end if;
  insert into public.checklist_photo_compares (checklist_item_id, checklist_id, reference_file_id, photo_file_id, note,
                                               compared_by, compared_by_name)
  values (v_item, case when v_item is null then v_list end, v_ref, v_photo, v_note,
          public.current_user_email(), public.current_user_name())
  returning id into v_id;
  select card_id into v_card from public.board_checklists where id = v_list;
  perform public.board_event(v_card, 'photo_compared', jsonb_build_object('task', v_text));
  return v_id;
end;
$$;

-- ===========================================================================
-- 5b. Copying a build checklist onto a card, and "Apply to Open Checklists"
-- ===========================================================================
-- p_days working days after p_from (0 = that day, moved on to a working day).
create or replace function public.build_due_on(p_from date, p_days integer)
returns date
language plpgsql
stable
set search_path = public
as $$
declare
  v_day date := p_from;
  v_n   integer := 0;
begin
  if p_from is null or p_days is null then return null; end if;
  while v_n < p_days loop
    v_day := v_day + 1;
    if public.is_working_day(v_day) then v_n := v_n + 1; end if;
  end loop;
  while not public.is_working_day(v_day) and v_day < p_from + 30 loop
    v_day := v_day + 1;
  end loop;
  return v_day;
end;
$$;

-- Ready, not archived files of a template item or list, oldest first.
create or replace function public.build_template_files(p_type text, p_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(array_agg(f.id order by f.created_at, f.id), '{}')
    from public.files f
   where f.record_type = p_type and f.record_id = p_id and f.status = 'ready' and not f.archived;
$$;

-- Brings one card checklist in line with its template (internal; runs as the
-- system). Items not started are updated, missing ones added, removed ones
-- taken off when nobody started them; completed and started items stay as
-- they are (started ones get the new details but keep their timer).
-- p_new = the list was just made (everything is "added", deadlines from today).
create or replace function public.build_sync_checklist(p_list uuid, p_type uuid, p_step text, p_entered date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_t       record;
  v_ci      public.board_checklist_items;
  v_parent  uuid;
  v_text    text;
  v_files   uuid[];
  v_added   integer := 0;
  v_updated integer := 0;
  v_done    integer := 0;
  v_removed integer := 0;
  v_kept    integer := 0;
  v_ids     uuid[];
  v_prev    text := coalesce(current_setting('app.system_change', true), '');
  v_tl      public.build_checklists;
begin
  perform public.system_on();
  select array_agg(id) into v_ids from public.build_checklist_items
   where machine_type_id = p_type and step = p_step and not archived;
  v_ids := coalesce(v_ids, '{}');
  -- Parents first, then their sub-items; position = order of the whole list.
  for v_t in
    select b.*, row_number() over (order by coalesce(p.sort_order, b.sort_order), coalesce(p.created_at, b.created_at),
                                            coalesce(p.id, b.id), (b.parent_id is not null), b.sort_order, b.created_at, b.id) as pos
      from public.build_checklist_items b
      left join public.build_checklist_items p on p.id = b.parent_id
     where b.machine_type_id = p_type and b.step = p_step and not b.archived
       and (b.parent_id is null or not p.archived)
     order by (b.parent_id is not null), pos
  loop
    v_text := case when v_t.parent_id is null and v_t.section <> 'General' then v_t.section || ': ' || v_t.item_text else v_t.item_text end;
    v_files := public.build_template_files('build_checklist_item', v_t.id);
    v_parent := null;
    if v_t.parent_id is not null then
      select id into v_parent from public.board_checklist_items where checklist_id = p_list and template_item_id = v_t.parent_id;
    end if;
    select * into v_ci from public.board_checklist_items where checklist_id = p_list and template_item_id = v_t.id limit 1;
    if v_ci.id is null then
      insert into public.board_checklist_items (checklist_id, item_text, sort_order, template_item_id, parent_id, kind, quantity, unit,
                                                part_number, material_notes, needs_signoff, template_files, due_date)
      values (p_list, v_text, v_t.pos, v_t.id, v_parent, v_t.kind, v_t.quantity, v_t.unit, v_t.part_number, v_t.material_notes,
              v_t.needs_signoff, v_files, public.build_due_on(p_entered, v_t.due_days));
      v_added := v_added + 1;
    elsif v_ci.finished_at is not null then
      v_done := v_done + 1;
    elsif (v_ci.item_text, v_ci.sort_order, v_ci.parent_id, v_ci.kind, v_ci.quantity, v_ci.unit, v_ci.part_number,
           v_ci.material_notes, v_ci.needs_signoff, v_ci.template_files)
          is distinct from (v_text, v_t.pos::integer, v_parent, v_t.kind, v_t.quantity, v_t.unit, v_t.part_number,
                            v_t.material_notes, v_t.needs_signoff, v_files)
          or (v_ci.due_date is null and v_t.due_days is not null) then
      update public.board_checklist_items
         set item_text = v_text, sort_order = v_t.pos, parent_id = v_parent, kind = v_t.kind, quantity = v_t.quantity,
             unit = v_t.unit, part_number = v_t.part_number, material_notes = v_t.material_notes,
             needs_signoff = v_t.needs_signoff, template_files = v_files,
             due_date = coalesce(due_date, public.build_due_on(p_entered, v_t.due_days))
       where id = v_ci.id;
      v_updated := v_updated + 1;
    end if;
  end loop;
  -- Items whose template item was archived (or moved away): taken off when
  -- nobody started them (sub-items included); otherwise kept.
  for v_ci in
    select i.* from public.board_checklist_items i
     where i.checklist_id = p_list and i.template_item_id is not null and not (i.template_item_id = any (v_ids))
  loop
    if v_ci.started_at is null and v_ci.finished_at is null
       and not exists (select 1 from public.board_checklist_items c
                        where c.parent_id = v_ci.id and (c.started_at is not null or c.finished_at is not null)) then
      delete from public.board_checklist_items where id = v_ci.id;
      v_removed := v_removed + 1;
    else
      v_kept := v_kept + 1;
    end if;
  end loop;
  select * into v_tl from public.build_checklists where machine_type_id = p_type and step = p_step;
  update public.board_checklists
     set template_list_id = v_tl.id, template_notes = v_tl.notes,
         template_files = case when v_tl.id is null then '{}' else public.build_template_files('build_checklist', v_tl.id) end,
         template_applied_at = now()
   where id = p_list;
  perform set_config('app.system_change', v_prev, true);
  return jsonb_build_object('added', v_added, 'updated', v_updated, 'kept_done', v_done, 'removed', v_removed, 'kept_started', v_kept);
end;
$$;

-- Entering a stage: the stage's build checklist (with details, sub-items,
-- deadlines and files) is copied onto the card, then the default people.
create or replace function public.production_card_entered(p_card uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_card  public.board_cards;
  v_stage public.board_stages;
  v_type  uuid;
  v_list  uuid;
  v_prev  text := coalesce(current_setting('app.system_change', true), '');
begin
  select * into v_card from public.board_cards where id = p_card;
  select * into v_stage from public.board_stages where id = v_card.stage_id;
  insert into public.board_card_stage_times (card_id, board_id, stage_id, stage_name, step, machine_id)
  values (v_card.id, v_card.board_id, v_stage.id, v_stage.name, v_stage.step, v_card.machine_id);
  if v_stage.step in ('fabrication', 'sandblasting', 'powder_coating', 'assembly')
     and not exists (select 1 from public.board_checklists where card_id = v_card.id and stage_id = v_stage.id) then
    select machine_type_id into v_type from public.order_machines where id = v_card.machine_id;
    if exists (select 1 from public.build_checklist_items where machine_type_id = v_type and step = v_stage.step and not archived) then
      perform public.system_on();
      insert into public.board_checklists (card_id, title, stage_id, sort_order)
      values (v_card.id, v_stage.name || ' checklist', v_stage.id,
              coalesce((select max(sort_order) from public.board_checklists where card_id = v_card.id), 0) + 1)
      returning id into v_list;
      perform public.build_sync_checklist(v_list, v_type, v_stage.step, (now() at time zone 'America/Halifax')::date);
      perform set_config('app.system_change', v_prev, true);
    end if;
  end if;
  -- 0050: the default people of this stage (Admin → Production Assignments).
  perform public.production_assign_defaults(p_card);
end;
$$;

-- Admin → Build Checklists → "Apply to Open Checklists": the template of one
-- machine type and step applied to the checklists already copied onto machine
-- cards of open production boards. p_apply = false previews (rolled back).
create or replace function public.apply_build_checklist_to_open(p_type uuid, p_step text, p_apply boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row    record;
  v_res    jsonb;
  v_cards  jsonb := '[]'::jsonb;
  v_tot    jsonb := jsonb_build_object('checklists', 0, 'added', 0, 'updated', 0, 'kept_done', 0, 'removed', 0, 'kept_started', 0);
  v_out    jsonb;
  k        text;
begin
  perform public.require_admin_area('build_checklists');
  if p_step not in ('fabrication', 'sandblasting', 'powder_coating', 'assembly') then
    raise exception 'Unknown step.' using errcode = '22023';
  end if;
  begin
    for v_row in
      select l.id as list_id, l.created_at, c.id as card_id, c.title, b.name as board_name, o.order_code,
             (l.created_at at time zone 'America/Halifax')::date as entered
        from public.board_checklists l
        join public.board_stages s on s.id = l.stage_id
        join public.board_cards c on c.id = l.card_id
        join public.boards b on b.id = c.board_id
        join public.order_machines m on m.id = c.machine_id
        left join public.orders o on o.id = b.order_id
       where s.step = p_step and m.machine_type_id = p_type and c.card_kind = 'machine' and not c.archived
         and b.purpose = 'production' and not b.archived and b.closed_at is null and l.merge_into is null
       order by o.order_code, c.title
    loop
      v_res := public.build_sync_checklist(v_row.list_id, p_type, p_step, v_row.entered);
      foreach k in array array['added', 'updated', 'kept_done', 'removed', 'kept_started'] loop
        v_tot := jsonb_set(v_tot, array[k], to_jsonb((v_tot ->> k)::int + (v_res ->> k)::int));
      end loop;
      v_tot := jsonb_set(v_tot, '{checklists}', to_jsonb((v_tot ->> 'checklists')::int + 1));
      v_cards := v_cards || jsonb_build_array(v_res || jsonb_build_object('card_id', v_row.card_id, 'card', v_row.title,
                                                                         'board', v_row.board_name, 'order_code', v_row.order_code));
    end loop;
    v_out := v_tot || jsonb_build_object('cards', v_cards, 'applied', p_apply);
    if not p_apply then
      raise exception using errcode = 'P0001', message = 'preview';
    end if;
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'preview' then raise; end if;
  end;
  if p_apply then
    perform public.log_admin_action('build_checklist_items', p_type::text, null,
      jsonb_build_object('apply_to_open', jsonb_build_object('step', p_step,
        'machine_type', (select name from public.machine_types where id = p_type)) || (v_tot)));
  end if;
  return v_out;
end;
$$;

-- ===========================================================================
-- 6. Item deadlines in Reports → Department Delays
-- ===========================================================================
create table if not exists public.checklist_item_results (
  item_id     uuid primary key references public.board_checklist_items (id) on delete cascade,
  card_id     uuid references public.board_cards (id) on delete cascade,
  machine_id  uuid references public.order_machines (id) on delete set null,
  order_id    uuid references public.orders (id) on delete set null,
  step        text not null,
  item_text   text not null,
  due_on      date not null,
  done_on     date not null,
  days_late   integer not null,   -- negative = early
  recorded_at timestamptz not null default now()
);
create index if not exists checklist_item_results_step_idx on public.checklist_item_results (step, done_on);
alter table public.checklist_item_results enable row level security;
drop policy if exists "Report readers" on public.checklist_item_results;
create policy "Report readers" on public.checklist_item_results
  for select to authenticated using ((select public.has_perm('reports.department_delays')));
revoke insert, update, delete on public.checklist_item_results from authenticated, anon;

-- The department step of a checklist item: its checklist's stage, else the card's stage.
create or replace function public.checklist_item_step(p_checklist uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(s.step, cs.step)
    from public.board_checklists l
    join public.board_cards c on c.id = l.card_id
    left join public.board_stages s on s.id = l.stage_id
    left join public.board_stages cs on cs.id = c.stage_id
   where l.id = p_checklist;
$$;

create or replace function public.board_items_record_result()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_step text;
  v_card public.board_cards;
  v_done date;
begin
  delete from public.checklist_item_results where item_id = new.id;
  if new.finished_at is null or new.due_date is null then return null; end if;
  v_step := public.checklist_item_step(new.checklist_id);
  if v_step not in ('fabrication', 'sandblasting', 'powder_coating', 'assembly', 'final_check', 'crating') then return null; end if;
  select c.* into v_card from public.board_cards c join public.board_checklists l on l.card_id = c.id where l.id = new.checklist_id;
  v_done := (new.finished_at at time zone 'America/Halifax')::date;
  insert into public.checklist_item_results (item_id, card_id, machine_id, order_id, step, item_text, due_on, done_on, days_late)
  values (new.id, v_card.id, v_card.machine_id, (select b.order_id from public.boards b where b.id = v_card.board_id),
          v_step, new.item_text, new.due_date, v_done, v_done - new.due_date);
  return null;
end;
$$;
drop trigger if exists board_items_record_result on public.board_checklist_items;
create trigger board_items_record_result after insert or update of finished_at, due_date on public.board_checklist_items
  for each row execute function public.board_items_record_result();

-- Items with a passed deadline that are not complete, per department step
-- (open production boards only).
create or replace function public.checklist_items_overdue()
returns table (step text, items integer)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.require_perm('reports.department_delays', 'view');
  return query
  select public.checklist_item_step(i.checklist_id) as step, count(*)::integer
    from public.board_checklist_items i
    join public.board_checklists l on l.id = i.checklist_id
    join public.board_cards c on c.id = l.card_id
    join public.boards b on b.id = c.board_id
   where i.finished_at is null and i.due_date < (now() at time zone 'America/Halifax')::date
     and not c.archived and b.purpose = 'production' and not b.archived and b.closed_at is null
   group by 1;
end;
$$;

-- ===========================================================================
-- 7. Live updates (see LIVE UPDATES)
-- ===========================================================================
alter publication supabase_realtime add table public.build_checklists;
alter publication supabase_realtime add table public.checklist_photo_compares;
alter publication supabase_realtime add table public.checklist_item_results;

revoke all on public.build_checklists, public.checklist_photo_compares, public.checklist_item_results from anon;

-- Access lockdown (the full block of the latest migration (0072), unchanged)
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
