-- 0065 Prototyping: R&D projects kept for grant and tax-credit claims (SR&ED, IRAP).
--
-- Sections (run this whole file once in the Supabase SQL Editor):
--   1. Dropdown lists (cost categories, progress log kinds, programs)
--   2. Projects, team, project history, who may do what (proto_project_level)
--   3. Hours: each person logs their own hours per day and task; task timers on
--      the project board count by themselves (proto_hours)
--   4. Materials and costs (receipts are files on the cost line)
--   5. Progress log (dated entries; every earlier wording is kept)
--   6. Tasks and schedule: the project board and calendar entries
--   7. Files: project documents, receipts, progress log photos
--   8. The project summary report (same blocks as Custom Reports)
--   9. Start page, notification kind
--  10. Access lockdown
--
-- Records for a claim must be made at the time of the work: every time entry,
-- cost and log entry keeps when it was written and by whom, a log entry keeps
-- all its earlier wordings, and a project can lock its records up to a date
-- (for example the end of a claimed tax year) so only Prototyping → manage can
-- change them afterwards.

-- ===========================================================================
-- 1. Dropdown lists (Admin → Dropdown Lists)
-- ===========================================================================
insert into public.option_lists (list_name, value, sort_order) values
  ('proto_cost_category', 'Materials consumed', 1),
  ('proto_cost_category', 'Materials transformed', 2),
  ('proto_cost_category', 'Equipment', 3),
  ('proto_cost_category', 'Contractor', 4),
  ('proto_cost_category', 'Testing services', 5),
  ('proto_cost_category', 'Other', 6),
  ('proto_log_kind', 'Experiment', 1),
  ('proto_log_kind', 'Test', 2),
  ('proto_log_kind', 'Design', 3),
  ('proto_log_kind', 'Analysis', 4),
  ('proto_log_kind', 'Meeting', 5),
  ('proto_log_kind', 'Other', 6),
  ('proto_program', 'SR&ED', 1),
  ('proto_program', 'IRAP', 2),
  ('proto_program', 'Other grant', 3)
on conflict do nothing;

-- ===========================================================================
-- 2. Projects and team
-- ===========================================================================
create sequence if not exists public.proto_project_number_seq;

create table if not exists public.proto_projects (
  id               uuid primary key default gen_random_uuid(),
  project_number   integer not null unique default nextval('public.proto_project_number_seq'),
  code             text generated always as ('RD-' || project_number) stored,
  name             text not null check (length(btrim(name)) between 1 and 200),
  -- Rich text (safe-notes triggers below).
  goal             text check (goal is null or length(goal) <= 20000),
  uncertainty      text check (uncertainty is null or length(uncertainty) <= 20000),
  approach         text check (approach is null or length(approach) <= 20000),
  advancement      text check (advancement is null or length(advancement) <= 20000),
  status           text not null default 'active' check (status in ('planned', 'active', 'on_hold', 'completed', 'cancelled')),
  start_date       date,
  end_date         date,
  programs         text[] not null default '{}',
  budget_cad       numeric(12, 2) check (budget_cad is null or budget_cad >= 0),
  lead_email       text references public.allowed_users (email) on update cascade on delete set null,
  board_id         uuid references public.boards (id) on delete set null,
  locked_through   date,
  created_by       text,
  created_by_name  text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  updated_by_name  text,
  archived         boolean not null default false,
  archived_at      timestamptz,
  archived_by      text,
  constraint proto_projects_dates check (end_date is null or start_date is null or end_date >= start_date)
);
alter sequence public.proto_project_number_seq owned by public.proto_projects.project_number;
create index if not exists proto_projects_board_idx on public.proto_projects (board_id);
create trigger proto_projects_archived_info before insert or update of archived on public.proto_projects
  for each row execute function public.set_archived_info();
create trigger proto_projects_safe_goal before insert or update of goal on public.proto_projects
  for each row execute function public.reject_unsafe_notes('goal');
create trigger proto_projects_safe_uncertainty before insert or update of uncertainty on public.proto_projects
  for each row execute function public.reject_unsafe_notes('uncertainty');
create trigger proto_projects_safe_approach before insert or update of approach on public.proto_projects
  for each row execute function public.reject_unsafe_notes('approach');
create trigger proto_projects_safe_advancement before insert or update of advancement on public.proto_projects
  for each row execute function public.reject_unsafe_notes('advancement');

create table if not exists public.proto_members (
  project_id  uuid not null references public.proto_projects (id) on delete cascade,
  user_email  text not null references public.allowed_users (email) on update cascade on delete cascade,
  role        text not null default 'member' check (role in ('lead', 'member')),
  added_at    timestamptz not null default now(),
  added_by    text,
  primary key (project_id, user_email)
);
create index if not exists proto_members_user_idx on public.proto_members (user_email);

-- Project history (created, status, dates, team, locks …), written by the functions only.
create table if not exists public.proto_events (
  id          bigserial primary key,
  project_id  uuid not null references public.proto_projects (id) on delete cascade,
  at          timestamptz not null default now(),
  by_email    text,
  by_name     text,
  kind        text not null,
  text        text not null
);
create index if not exists proto_events_project_idx on public.proto_events (project_id, at);

-- Validates the programs list and keeps the dates sensible.
create or replace function public.proto_projects_fill()
returns trigger
language plpgsql
as $$
begin
  new.name := btrim(new.name);
  new.programs := coalesce((select array_agg(distinct btrim(x)) from unnest(new.programs) x where btrim(x) <> ''), '{}');
  if (tg_op = 'INSERT' or new.programs is distinct from old.programs)
     and exists (select 1 from unnest(new.programs) x
                  where not exists (select 1 from public.option_lists o where o.list_name = 'proto_program' and o.value = x
                                       and (not o.archived or (tg_op = 'UPDATE' and x = any (old.programs))))) then
    raise exception 'Choose the programs from the list (Admin → Dropdown Lists).' using errcode = '22023';
  end if;
  new.updated_at := now();
  return new;
end;
$$;
create trigger proto_projects_fill before insert or update on public.proto_projects
  for each row execute function public.proto_projects_fill();

-- What the signed-in person may do on a project:
--   0 nothing, 1 see it, 2 work on it (log own hours, costs and log entries),
--   3 manage it (details, team, other people's hours, locking).
-- On the team: 2 with Prototyping at the edit level (else 1); the project lead: 3.
-- Not on the team: 1 with prototyping.all. prototyping.manage = 3 everywhere.
create or replace function public.proto_project_level(p_project uuid)
returns integer
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me     text := public.current_user_email();
  v_role   text;
  v_lead   text;
  v_exists boolean;
begin
  if p_project is null or not public.is_allowed_user() or not public.has_perm('prototyping', 'view') then
    return 0;
  end if;
  select true, lead_email into v_exists, v_lead from public.proto_projects where id = p_project;
  if v_exists is null then return 0; end if;
  if public.has_perm('prototyping.manage', 'edit') then return 3; end if;
  select role into v_role from public.proto_members where project_id = p_project and user_email = v_me;
  if v_role is not null then
    if (v_role = 'lead' or v_lead = v_me) and public.has_perm('prototyping', 'edit') then return 3; end if;
    return case when public.has_perm('prototyping', 'edit') then 2 else 1 end;
  end if;
  if public.has_perm('prototyping.all', 'view') then return 1; end if;
  return 0;
end;
$$;

-- May I see other people's hours on this project? (Mine always.)
create or replace function public.proto_sees_team_hours(p_project uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.proto_project_level(p_project) >= 3
      or (public.proto_project_level(p_project) >= 1 and public.has_perm('prototyping.team_hours', 'view'));
$$;

-- Internal: a line in the project history.
create or replace function public.proto_event(p_project uuid, p_kind text, p_text text)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.proto_events (project_id, by_email, by_name, kind, text)
  values (p_project, public.current_user_email(), public.current_user_name(), p_kind, left(p_text, 2000));
$$;

-- Internal: records up to locked_through can be changed only by prototyping.manage.
create or replace function public.proto_check_lock(p_project uuid, p_day date)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_lock date;
begin
  select locked_through into v_lock from public.proto_projects where id = p_project;
  if v_lock is not null and p_day is not null and p_day <= v_lock and not public.has_perm('prototyping.manage', 'edit') then
    raise exception 'Records of this project up to % are locked (for example for a submitted claim). Ask someone who manages prototyping projects.',
      to_char(v_lock, 'Mon DD, YYYY') using errcode = '42501';
  end if;
end;
$$;

alter table public.proto_projects enable row level security;
create policy "Project readers" on public.proto_projects
  for select to authenticated using ((select public.proto_project_level(id)) >= 1);
alter table public.proto_members enable row level security;
create policy "Project readers" on public.proto_members
  for select to authenticated using ((select public.proto_project_level(project_id)) >= 1);
alter table public.proto_events enable row level security;
create policy "Project readers" on public.proto_events
  for select to authenticated using ((select public.proto_project_level(project_id)) >= 1);
-- Everything is written through the functions below.

insert into public.notification_kinds (kind, label, description, sort_order, default_modes, required_channels) values
  ('proto_added', 'Added to an R&D project',
   'Someone added you to the team of a Prototyping project, so you can log your hours, costs and progress on it.', 98,
   '{"app": "on", "push": "off", "email": "off", "desktop": "on"}', '{}')
on conflict (kind) do nothing;

-- Internal: the project board is shared with each team member (lead = manage).
create or replace function public.proto_sync_board_shares(p_project uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_board uuid;
  v_prev  text := coalesce(current_setting('app.system_change', true), '');
begin
  select board_id into v_board from public.proto_projects where id = p_project;
  if v_board is null then return; end if;
  perform public.system_on();
  delete from public.board_shares s
   where s.board_id = v_board and s.share_type = 'user'
     and not exists (select 1 from public.proto_members m where m.project_id = p_project and m.user_email = s.target);
  insert into public.board_shares (board_id, share_type, target, level, created_by)
  select v_board, 'user', m.user_email, case when m.role = 'lead' then 'manage' else 'edit' end, public.current_user_email()
    from public.proto_members m
   where m.project_id = p_project
     and not exists (select 1 from public.board_shares s where s.board_id = v_board and s.share_type = 'user' and s.target = m.user_email);
  update public.board_shares s set level = case when m.role = 'lead' then 'manage' else 'edit' end
    from public.proto_members m
   where s.board_id = v_board and s.share_type = 'user' and m.project_id = p_project and m.user_email = s.target
     and s.level is distinct from case when m.role = 'lead' then 'manage' else 'edit' end;
  perform set_config('app.system_change', v_prev, true);
end;
$$;

-- New project or a change. p: {id?, name, goal, uncertainty, approach, advancement,
-- status, start_date, end_date, programs[], budget_cad, lead_email, locked_through}
-- (a change: only the keys sent). A new project needs prototyping.create; the
-- person who makes it leads it unless another lead is chosen (then both are on the team).
create or replace function public.save_proto_project(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me    text := public.current_user_email();
  v_old   public.proto_projects;
  v_new   public.proto_projects;
  v_id    uuid;
  v_label text;
begin
  perform public.require_perm('prototyping', 'view');
  if nullif(p ->> 'id', '') is not null then
    select * into v_old from public.proto_projects where id = (p ->> 'id')::uuid;
    if v_old.id is null then raise exception 'That project could not be found.' using errcode = 'P0002'; end if;
    if public.proto_project_level(v_old.id) < 3 then
      raise exception 'Only the project lead or someone who manages prototyping projects can change this project.' using errcode = '42501';
    end if;
    v_new := v_old;
  else
    perform public.require_perm('prototyping.create', 'edit');
    v_new.status := 'active';
    v_new.programs := '{}';
    v_new.lead_email := v_me;
    v_new.start_date := public.halifax_today();
  end if;

  if p ? 'name' then v_new.name := p ->> 'name'; end if;
  if p ? 'goal' then v_new.goal := nullif(btrim(p ->> 'goal'), ''); end if;
  if p ? 'uncertainty' then v_new.uncertainty := nullif(btrim(p ->> 'uncertainty'), ''); end if;
  if p ? 'approach' then v_new.approach := nullif(btrim(p ->> 'approach'), ''); end if;
  if p ? 'advancement' then v_new.advancement := nullif(btrim(p ->> 'advancement'), ''); end if;
  if p ? 'status' then v_new.status := p ->> 'status'; end if;
  if p ? 'start_date' then v_new.start_date := nullif(p ->> 'start_date', '')::date; end if;
  if p ? 'end_date' then v_new.end_date := nullif(p ->> 'end_date', '')::date; end if;
  if p ? 'programs' then
    v_new.programs := coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(p -> 'programs', '[]'::jsonb)) x), '{}');
  end if;
  if p ? 'budget_cad' then v_new.budget_cad := nullif(p ->> 'budget_cad', '')::numeric; end if;
  if p ? 'lead_email' then v_new.lead_email := lower(nullif(btrim(p ->> 'lead_email'), '')); end if;
  if p ? 'locked_through' then v_new.locked_through := nullif(p ->> 'locked_through', '')::date; end if;

  if coalesce(btrim(v_new.name), '') = '' then raise exception 'Enter the project name.' using errcode = '22023'; end if;
  if v_new.status not in ('planned', 'active', 'on_hold', 'completed', 'cancelled') then
    raise exception 'Choose a status from the list.' using errcode = '22023';
  end if;
  if v_new.end_date is not null and v_new.start_date is not null and v_new.end_date < v_new.start_date then
    raise exception 'The end date cannot be before the start date.' using errcode = '22023';
  end if;
  if v_new.lead_email is not null and not exists (select 1 from public.allowed_users a where a.email = v_new.lead_email) then
    raise exception 'The project lead must be someone with access to the app.' using errcode = '22023';
  end if;
  -- Unlocking or moving the lock back is for prototyping.manage only.
  if v_old.id is not null and v_new.locked_through is distinct from v_old.locked_through
     and v_old.locked_through is not null and (v_new.locked_through is null or v_new.locked_through < v_old.locked_through) then
    perform public.require_perm('prototyping.manage', 'edit');
  end if;

  if v_old.id is null then
    insert into public.proto_projects (name, goal, uncertainty, approach, advancement, status, start_date, end_date, programs,
                                       budget_cad, lead_email, locked_through, created_by, created_by_name, updated_by_name)
    values (v_new.name, v_new.goal, v_new.uncertainty, v_new.approach, v_new.advancement, v_new.status, v_new.start_date,
            v_new.end_date, v_new.programs, v_new.budget_cad, v_new.lead_email, v_new.locked_through, v_me,
            public.current_user_name(), public.current_user_name())
    returning id into v_id;
    insert into public.proto_members (project_id, user_email, role, added_by)
    values (v_id, v_me, case when v_new.lead_email = v_me then 'lead' else 'member' end, v_me);
    if v_new.lead_email is not null and v_new.lead_email <> v_me then
      insert into public.proto_members (project_id, user_email, role, added_by) values (v_id, v_new.lead_email, 'lead', v_me);
    end if;
    perform public.proto_event(v_id, 'created', 'Project created');
  else
    v_id := v_old.id;
    update public.proto_projects
       set name = v_new.name, goal = v_new.goal, uncertainty = v_new.uncertainty, approach = v_new.approach,
           advancement = v_new.advancement, status = v_new.status, start_date = v_new.start_date, end_date = v_new.end_date,
           programs = v_new.programs, budget_cad = v_new.budget_cad, lead_email = v_new.lead_email,
           locked_through = v_new.locked_through, updated_by_name = public.current_user_name()
     where id = v_id;
    if v_new.status is distinct from v_old.status then
      v_label := case v_new.status when 'planned' then 'Planned' when 'active' then 'Active' when 'on_hold' then 'On hold'
                                   when 'completed' then 'Completed' else 'Cancelled' end;
      perform public.proto_event(v_id, 'status', 'Status changed to ' || v_label);
    end if;
    if v_new.start_date is distinct from v_old.start_date or v_new.end_date is distinct from v_old.end_date then
      perform public.proto_event(v_id, 'dates', 'Dates changed to ' || coalesce(to_char(v_new.start_date, 'Mon DD, YYYY'), 'no start')
                                  || ' – ' || coalesce(to_char(v_new.end_date, 'Mon DD, YYYY'), 'no end'));
    end if;
    if v_new.locked_through is distinct from v_old.locked_through then
      perform public.proto_event(v_id, 'lock', case when v_new.locked_through is null then 'Records unlocked'
                                   else 'Records locked up to ' || to_char(v_new.locked_through, 'Mon DD, YYYY') end);
    end if;
    if v_new.lead_email is distinct from v_old.lead_email and v_new.lead_email is not null then
      update public.proto_members set role = 'member' where project_id = v_id and role = 'lead' and user_email <> v_new.lead_email;
      insert into public.proto_members (project_id, user_email, role, added_by) values (v_id, v_new.lead_email, 'lead', v_me)
      on conflict (project_id, user_email) do update set role = 'lead';
      perform public.proto_event(v_id, 'lead', 'Project lead changed to '
        || coalesce((select coalesce(nullif(btrim(a.name), ''), a.email) from public.allowed_users a where a.email = v_new.lead_email), v_new.lead_email));
    end if;
    if (v_new.goal, v_new.uncertainty, v_new.approach, v_new.advancement, v_new.name)
       is distinct from (v_old.goal, v_old.uncertainty, v_old.approach, v_old.advancement, v_old.name) then
      perform public.proto_event(v_id, 'details', 'Project description changed');
    end if;
  end if;
  perform public.proto_sync_board_shares(v_id);
  return v_id;
end;
$$;

-- Team changes. p_add: [{email, role}] (also changes the role of someone already
-- on it), p_remove: emails. Hours and entries of someone removed stay.
create or replace function public.set_proto_members(p_project uuid, p_add jsonb, p_remove text[])
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  x       jsonb;
  v_email text;
  v_role  text;
  v_name  text;
  v_pname text;
  v_new   boolean;
begin
  if public.proto_project_level(p_project) < 3 then
    raise exception 'Only the project lead or someone who manages prototyping projects can change the team.' using errcode = '42501';
  end if;
  select code || ' ' || name into v_pname from public.proto_projects where id = p_project;
  for x in select * from jsonb_array_elements(coalesce(p_add, '[]'::jsonb)) loop
    v_email := lower(btrim(x ->> 'email'));
    v_role := coalesce(nullif(x ->> 'role', ''), 'member');
    if v_role not in ('lead', 'member') then raise exception 'Choose Lead or Member.' using errcode = '22023'; end if;
    select coalesce(nullif(btrim(a.name), ''), a.email) into v_name from public.allowed_users a where a.email = v_email;
    if v_name is null then raise exception 'One of the people chosen does not have access to the app.' using errcode = '22023'; end if;
    v_new := not exists (select 1 from public.proto_members where project_id = p_project and user_email = v_email);
    insert into public.proto_members (project_id, user_email, role, added_by)
    values (p_project, v_email, v_role, public.current_user_email())
    on conflict (project_id, user_email) do update set role = excluded.role;
    if v_role = 'lead' then
      update public.proto_projects set lead_email = v_email where id = p_project and lead_email is distinct from v_email;
      update public.proto_members set role = 'member' where project_id = p_project and role = 'lead' and user_email <> v_email;
    end if;
    if v_new then
      perform public.proto_event(p_project, 'team', 'Added to the team: ' || v_name || case when v_role = 'lead' then ' (lead)' else '' end);
      if v_email <> public.current_user_email() then
        insert into public.notifications (user_email, kind, title, body, link)
        values (v_email, 'proto_added', public.current_user_name() || ' added you to the R&D project ' || v_pname,
                'Log your hours, costs and progress on the project page.', '/prototyping/' || p_project);
      end if;
    end if;
  end loop;
  foreach v_email in array coalesce(p_remove, '{}') loop
    v_email := lower(btrim(v_email));
    select coalesce(nullif(btrim(a.name), ''), a.email) into v_name from public.allowed_users a where a.email = v_email;
    delete from public.proto_members where project_id = p_project and user_email = v_email;
    if found then
      update public.proto_projects set lead_email = null where id = p_project and lead_email = v_email;
      perform public.proto_event(p_project, 'team', 'Taken off the team: ' || coalesce(v_name, v_email));
    end if;
  end loop;
  perform public.proto_sync_board_shares(p_project);
end;
$$;

create or replace function public.archive_proto_project(p_project uuid, p_archived boolean default true)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('prototyping.archive', 'edit');
  if public.proto_project_level(p_project) < 3 then
    raise exception 'Only the project lead or someone who manages prototyping projects can archive this project.' using errcode = '42501';
  end if;
  update public.proto_projects set archived = p_archived where id = p_project;
  perform public.proto_event(p_project, 'archive', case when p_archived then 'Project archived' else 'Project restored' end);
end;
$$;

-- People for the team picker (everyone who may open Prototyping).
create or replace function public.proto_people()
returns table (email text, name text)
language sql
stable
security definer
set search_path = public
as $$
  select a.email, coalesce(nullif(btrim(a.name), ''), a.email)
    from public.allowed_users a
   where public.has_perm('prototyping', 'view') and public.perm_of(a.email, 'prototyping')
   order by 2;
$$;

-- The team with names (staff cannot read other people's rows in allowed_users).
create or replace function public.proto_team(p_project uuid)
returns table (user_email text, name text, role text, added_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select m.user_email, coalesce(nullif(btrim(a.name), ''), a.email), m.role, m.added_at
    from public.proto_members m join public.allowed_users a on a.email = m.user_email
   where m.project_id = p_project and public.proto_project_level(p_project) >= 1
   order by (m.role = 'lead') desc, 2;
$$;

-- The Prototyping page: every project I can open, with the lead's name, team size,
-- whether I am on it and what I may do (proto_project_level).
create or replace function public.proto_project_list(p_archived boolean default false)
returns table (id uuid, code text, project_number integer, name text, status text, start_date date, end_date date,
               programs text[], lead_email text, lead_name text, team_count integer, mine boolean, level integer,
               board_id uuid, locked_through date, archived boolean, updated_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select pr.id, pr.code, pr.project_number, pr.name, pr.status, pr.start_date, pr.end_date, pr.programs, pr.lead_email,
         (select coalesce(nullif(btrim(a.name), ''), a.email) from public.allowed_users a where a.email = pr.lead_email),
         (select count(*)::integer from public.proto_members m where m.project_id = pr.id),
         exists (select 1 from public.proto_members m where m.project_id = pr.id and m.user_email = public.current_user_email()),
         public.proto_project_level(pr.id), pr.board_id, pr.locked_through, pr.archived, pr.updated_at
    from public.proto_projects pr
   where pr.archived = coalesce(p_archived, false) and public.proto_project_level(pr.id) >= 1
   order by pr.project_number desc;
$$;

-- ===========================================================================
-- 3. Hours
-- ===========================================================================
create table if not exists public.proto_time_entries (
  id               uuid primary key default gen_random_uuid(),
  client_id        uuid unique,
  project_id       uuid not null references public.proto_projects (id) on delete cascade,
  -- Kept when the person's access is removed (the name and employee stay for the claim).
  user_email       text references public.allowed_users (email) on update cascade on delete set null,
  user_name        text,
  employee_id      uuid references public.employees (id) on delete set null,
  work_date        date not null,
  hours            numeric(5, 2) not null check (hours > 0 and hours <= 24),
  card_id          uuid references public.board_cards (id) on delete set null,
  item_id          uuid references public.board_checklist_items (id) on delete set null,
  task_text        text check (task_text is null or length(task_text) <= 200),
  description      text check (description is null or length(description) <= 2000),
  created_at       timestamptz not null default now(),
  created_by       text,
  created_by_name  text,
  updated_at       timestamptz not null default now(),
  updated_by_name  text,
  archived         boolean not null default false,
  archived_at      timestamptz,
  archived_by      text
);
create index if not exists proto_time_project_idx on public.proto_time_entries (project_id, work_date);
create index if not exists proto_time_user_idx on public.proto_time_entries (user_email, work_date);
create trigger proto_time_entries_archived_info before insert or update of archived on public.proto_time_entries
  for each row execute function public.set_archived_info();
alter table public.proto_time_entries enable row level security;
create policy "Own hours or the team's" on public.proto_time_entries
  for select to authenticated using (
    (user_email = (select public.current_user_email()) and (select public.proto_project_level(project_id)) >= 1)
    or (select public.proto_sees_team_hours(project_id)));

-- Internal: the task name of a card or checklist task.
create or replace function public.proto_task_name(p_card uuid, p_item uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case when p_item is not null
              then (select c.title || ': ' || i.item_text from public.board_checklist_items i
                      join public.board_checklists l on l.id = i.checklist_id join public.board_cards c on c.id = l.card_id
                     where i.id = p_item)
              else (select c.title from public.board_cards c where c.id = p_card) end;
$$;

-- Log hours (new or a change). p: {id?, client_id?, project_id, user_email? (someone
-- else: project managers only), work_date, hours, card_id?, item_id?, task_text?, description?}
-- The card / task must be on the project's board. At most 24 hours a day per
-- person across every project; no future days.
create or replace function public.save_proto_time(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me    text := public.current_user_email();
  v_old   public.proto_time_entries;
  v_new   public.proto_time_entries;
  v_board uuid;
  v_day   numeric;
  v_id    uuid;
begin
  perform public.require_perm('prototyping', 'edit');
  if nullif(p ->> 'id', '') is not null then
    select * into v_old from public.proto_time_entries where id = (p ->> 'id')::uuid and not archived;
  elsif nullif(p ->> 'client_id', '') is not null then
    select * into v_old from public.proto_time_entries where client_id = (p ->> 'client_id')::uuid;
  end if;
  if v_old.id is not null then
    v_new := v_old;
  else
    v_new.user_email := v_me;
    v_new.client_id := nullif(p ->> 'client_id', '')::uuid;
  end if;
  if p ? 'project_id' and v_old.id is null then v_new.project_id := (p ->> 'project_id')::uuid; end if;
  if p ? 'user_email' then v_new.user_email := lower(coalesce(nullif(btrim(p ->> 'user_email'), ''), v_me)); end if;
  if p ? 'work_date' then v_new.work_date := (p ->> 'work_date')::date; end if;
  if p ? 'hours' then v_new.hours := round((p ->> 'hours')::numeric, 2); end if;
  if p ? 'card_id' then v_new.card_id := nullif(p ->> 'card_id', '')::uuid; end if;
  if p ? 'item_id' then v_new.item_id := nullif(p ->> 'item_id', '')::uuid; end if;
  if p ? 'task_text' then v_new.task_text := nullif(btrim(p ->> 'task_text'), ''); end if;
  if p ? 'description' then v_new.description := nullif(btrim(p ->> 'description'), ''); end if;

  if v_new.project_id is null then raise exception 'Choose the project.' using errcode = '22023'; end if;
  -- Own hours need the team (level 2); anyone else's need the lead or prototyping.manage (level 3).
  if public.proto_project_level(v_new.project_id) < (case when v_new.user_email = v_me and coalesce(v_old.user_email, v_me) = v_me then 2 else 3 end) then
    raise exception 'You can log hours only on projects you are on, and only your own hours unless you lead the project.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.proto_members m where m.project_id = v_new.project_id and m.user_email = v_new.user_email) then
    raise exception 'Hours can be logged only for people on the project team.' using errcode = '22023';
  end if;
  if (select archived from public.proto_projects where id = v_new.project_id) then
    raise exception 'This project is archived.' using errcode = '22023';
  end if;
  if v_new.work_date is null then raise exception 'Enter the date.' using errcode = '22023'; end if;
  if v_new.work_date > public.halifax_today() then raise exception 'Hours can be logged only for today or earlier days.' using errcode = '22023'; end if;
  if v_new.hours is null or v_new.hours <= 0 or v_new.hours > 24 then raise exception 'Enter the hours (more than 0, at most 24).' using errcode = '22023'; end if;
  perform public.proto_check_lock(v_new.project_id, v_new.work_date);
  if v_old.id is not null then perform public.proto_check_lock(v_old.project_id, v_old.work_date); end if;

  select board_id into v_board from public.proto_projects where id = v_new.project_id;
  if v_new.item_id is not null then
    select l.card_id into v_new.card_id from public.board_checklist_items i join public.board_checklists l on l.id = i.checklist_id where i.id = v_new.item_id;
  end if;
  if v_new.card_id is not null and (v_board is null or not exists (select 1 from public.board_cards c where c.id = v_new.card_id and c.board_id = v_board)) then
    raise exception 'Choose a task from this project''s board.' using errcode = '22023';
  end if;
  if v_new.card_id is null and v_new.task_text is null then
    raise exception 'Choose the task, or describe what it was.' using errcode = '22023';
  end if;

  select coalesce(sum(hours), 0) into v_day from public.proto_time_entries
   where user_email = v_new.user_email and work_date = v_new.work_date and not archived and id is distinct from v_old.id;
  if v_day + v_new.hours > 24 then
    raise exception 'That would be more than 24 hours on % (already % hours logged that day).', to_char(v_new.work_date, 'Mon DD'), v_day using errcode = '22023';
  end if;

  v_new.user_name := (select coalesce(nullif(btrim(a.name), ''), a.email) from public.allowed_users a where a.email = v_new.user_email);
  v_new.employee_id := (select e.id from public.employees e where e.user_email = v_new.user_email order by e.archived, e.created_at limit 1);
  if v_old.id is null then
    insert into public.proto_time_entries (client_id, project_id, user_email, user_name, employee_id, work_date, hours, card_id, item_id, task_text,
                                           description, created_by, created_by_name, updated_by_name)
    values (v_new.client_id, v_new.project_id, v_new.user_email, v_new.user_name, v_new.employee_id, v_new.work_date, v_new.hours, v_new.card_id, v_new.item_id,
            v_new.task_text, v_new.description, v_me, public.current_user_name(), public.current_user_name())
    returning id into v_id;
  else
    v_id := v_old.id;
    update public.proto_time_entries
       set user_email = v_new.user_email, user_name = v_new.user_name, employee_id = v_new.employee_id, work_date = v_new.work_date, hours = v_new.hours,
           card_id = v_new.card_id, item_id = v_new.item_id, task_text = v_new.task_text, description = v_new.description,
           updated_at = now(), updated_by_name = public.current_user_name()
     where id = v_id;
  end if;
  return v_id;
end;
$$;

create or replace function public.archive_proto_time(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v public.proto_time_entries;
begin
  perform public.require_perm('prototyping', 'edit');
  select * into v from public.proto_time_entries where id = p_id and not archived;
  if v.id is null then raise exception 'That entry could not be found.' using errcode = 'P0002'; end if;
  if public.proto_project_level(v.project_id) < (case when v.user_email = public.current_user_email() then 2 else 3 end) then
    raise exception 'You can change only your own hours unless you lead the project.' using errcode = '42501';
  end if;
  perform public.proto_check_lock(v.project_id, v.work_date);
  update public.proto_time_entries set archived = true, updated_by_name = public.current_user_name(), updated_at = now() where id = p_id;
end;
$$;

-- Internal: every hour on projects (logged by hand + running task timers on the
-- project boards, per Halifax day), with no permission check.
create or replace function public.proto_hours_rows(p_project uuid, p_from date, p_to date)
returns table (project_id uuid, source text, entry_id uuid, work_date date, user_email text, user_name text, employee_id uuid,
               card_id uuid, item_id uuid, task text, description text, hours numeric, logged_at timestamptz, logged_by text)
language sql
stable
security definer
set search_path = public
as $$
  select t.project_id, 'manual', t.id, t.work_date, t.user_email, t.user_name, t.employee_id, t.card_id, t.item_id,
         coalesce(public.proto_task_name(t.card_id, t.item_id), t.task_text), t.description, t.hours, t.created_at, t.created_by_name
    from public.proto_time_entries t
   where not t.archived and (p_project is null or t.project_id = p_project)
     and t.work_date between p_from and p_to
  union all
  select pr.id, 'timer', null, h.day, h.runner,
         -- Someone whose access was removed keeps the name and employee of their own logged hours.
         coalesce((select coalesce(nullif(btrim(a.name), ''), a.email) from public.allowed_users a where a.email = h.runner),
                  (select t.user_name from public.proto_time_entries t where t.created_by = h.runner and t.user_name is not null order by t.created_at desc limit 1),
                  h.runner),
         coalesce((select e.id from public.employees e where e.user_email = h.runner order by e.archived, e.created_at limit 1),
                  (select t.employee_id from public.proto_time_entries t where t.created_by = h.runner and t.employee_id is not null order by t.created_at desc limit 1)),
         h.card_id, h.item_id, public.proto_task_name(h.card_id, h.item_id), 'Task timer', h.hours, null, null
    from public.proto_projects pr
    join public.board_cards c on c.board_id = pr.board_id
    join lateral public.timer_hours_by_day(greatest(p_from, coalesce(pr.start_date, p_from)), p_to, null) h on h.card_id = c.id
   where pr.board_id is not null and (p_project is null or pr.id = p_project) and h.hours > 0;
$$;

-- Hours I may see: on one project (p_project) or every project I can open, own
-- rows always, other people's with proto_sees_team_hours. p_email narrows to one person.
create or replace function public.proto_hours(p_project uuid, p_from date, p_to date, p_email text default null)
returns table (project_id uuid, project_code text, project_name text, source text, entry_id uuid, work_date date,
               user_email text, user_name text, employee_id uuid, card_id uuid, item_id uuid, task text, description text, hours numeric,
               logged_at timestamptz, logged_by text, editable boolean)
language sql
stable
security definer
set search_path = public
as $$
  select r.project_id, pr.code, pr.name, r.source, r.entry_id, r.work_date, r.user_email, r.user_name, r.employee_id, r.card_id, r.item_id,
         r.task, r.description, r.hours, r.logged_at, r.logged_by,
         r.source = 'manual' and public.proto_project_level(r.project_id) >= (case when r.user_email = public.current_user_email() then 2 else 3 end)
    from public.proto_hours_rows(p_project, p_from, p_to) r
    join public.proto_projects pr on pr.id = r.project_id
   where public.proto_project_level(r.project_id) >= 1
     and (r.user_email = public.current_user_email() or public.proto_sees_team_hours(r.project_id))
     and (p_email is null or r.user_email = lower(p_email))
   order by r.work_date, r.user_name, r.task;
$$;

-- ===========================================================================
-- 4. Materials and costs
-- ===========================================================================
create table if not exists public.proto_materials (
  id               uuid primary key default gen_random_uuid(),
  project_id       uuid not null references public.proto_projects (id) on delete cascade,
  purchased_on     date not null,
  item             text not null check (length(btrim(item)) between 1 and 200),
  supplier         text check (supplier is null or length(supplier) <= 200),
  quantity         numeric(12, 3) not null default 1 check (quantity > 0),
  unit             text check (unit is null or length(unit) <= 30),
  unit_cost        numeric(12, 2) check (unit_cost is null or unit_cost >= 0),
  cost             numeric(12, 2) not null check (cost >= 0),
  currency         text not null default 'CAD' check (currency in ('CAD', 'USD')),
  exchange_rate    numeric(10, 4) not null default 1 check (exchange_rate > 0),
  cost_cad         numeric(12, 2) generated always as (round(cost * exchange_rate, 2)) stored,
  category         text,
  card_id          uuid references public.board_cards (id) on delete set null,
  notes            text check (notes is null or length(notes) <= 2000),
  created_at       timestamptz not null default now(),
  created_by       text,
  created_by_name  text,
  updated_at       timestamptz not null default now(),
  updated_by_name  text,
  archived         boolean not null default false,
  archived_at      timestamptz,
  archived_by      text
);
create index if not exists proto_materials_project_idx on public.proto_materials (project_id, purchased_on);
create trigger proto_materials_archived_info before insert or update of archived on public.proto_materials
  for each row execute function public.set_archived_info();
alter table public.proto_materials enable row level security;
create policy "Project cost readers" on public.proto_materials
  for select to authenticated using ((select public.proto_project_level(project_id)) >= 1 and (select public.has_perm('prototyping.materials', 'view')));

create or replace function public.proto_materials_fill()
returns trigger
language plpgsql
as $$
begin
  new.item := btrim(new.item);
  new.category := nullif(btrim(new.category), '');
  if new.currency = 'CAD' then new.exchange_rate := 1; end if;
  if new.category is not null and (tg_op = 'INSERT' or new.category is distinct from old.category)
     and not exists (select 1 from public.option_lists o where o.list_name = 'proto_cost_category' and o.value = new.category and not o.archived) then
    raise exception 'Choose a cost category from the list (Admin → Dropdown Lists).' using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger proto_materials_fill before insert or update on public.proto_materials
  for each row execute function public.proto_materials_fill();

-- New cost line or a change. p: {id?, project_id, purchased_on, item, supplier, quantity,
-- unit, unit_cost, cost (empty = quantity × unit cost), currency, exchange_rate, category, card_id, notes}
create or replace function public.save_proto_material(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old   public.proto_materials;
  v_new   public.proto_materials;
  v_id    uuid;
  v_board uuid;
begin
  perform public.require_perm('prototyping.materials', 'edit');
  if nullif(p ->> 'id', '') is not null then
    select * into v_old from public.proto_materials where id = (p ->> 'id')::uuid and not archived;
    if v_old.id is null then raise exception 'That cost line could not be found.' using errcode = 'P0002'; end if;
    v_new := v_old;
  else
    v_new.project_id := (p ->> 'project_id')::uuid;
    v_new.currency := 'CAD';
    v_new.exchange_rate := 1;
    v_new.quantity := 1;
  end if;
  if public.proto_project_level(v_new.project_id) < 2 then
    raise exception 'You can add costs only to projects you are on.' using errcode = '42501';
  end if;
  if p ? 'purchased_on' then v_new.purchased_on := nullif(p ->> 'purchased_on', '')::date; end if;
  if p ? 'item' then v_new.item := p ->> 'item'; end if;
  if p ? 'supplier' then v_new.supplier := nullif(btrim(p ->> 'supplier'), ''); end if;
  if p ? 'quantity' then v_new.quantity := coalesce(nullif(p ->> 'quantity', '')::numeric, 1); end if;
  if p ? 'unit' then v_new.unit := nullif(btrim(p ->> 'unit'), ''); end if;
  if p ? 'unit_cost' then v_new.unit_cost := nullif(p ->> 'unit_cost', '')::numeric; end if;
  if p ? 'cost' then v_new.cost := nullif(p ->> 'cost', '')::numeric; end if;
  if p ? 'currency' then v_new.currency := p ->> 'currency'; end if;
  if p ? 'exchange_rate' then v_new.exchange_rate := coalesce(nullif(p ->> 'exchange_rate', '')::numeric, 1); end if;
  if p ? 'category' then v_new.category := nullif(btrim(p ->> 'category'), ''); end if;
  if p ? 'card_id' then v_new.card_id := nullif(p ->> 'card_id', '')::uuid; end if;
  if p ? 'notes' then v_new.notes := nullif(btrim(p ->> 'notes'), ''); end if;
  if v_new.cost is null and v_new.unit_cost is not null then v_new.cost := round(v_new.quantity * v_new.unit_cost, 2); end if;

  if v_new.purchased_on is null then raise exception 'Enter the date of the purchase.' using errcode = '22023'; end if;
  if coalesce(btrim(v_new.item), '') = '' then raise exception 'Enter the item.' using errcode = '22023'; end if;
  if v_new.cost is null then raise exception 'Enter the cost (or the unit cost).' using errcode = '22023'; end if;
  if v_new.currency not in ('CAD', 'USD') then raise exception 'Choose CAD or USD.' using errcode = '22023'; end if;
  perform public.proto_check_lock(v_new.project_id, v_new.purchased_on);
  if v_old.id is not null then perform public.proto_check_lock(v_old.project_id, v_old.purchased_on); end if;
  select board_id into v_board from public.proto_projects where id = v_new.project_id;
  if v_new.card_id is not null and not exists (select 1 from public.board_cards c where c.id = v_new.card_id and c.board_id = v_board) then
    raise exception 'Choose a task from this project''s board.' using errcode = '22023';
  end if;

  if v_old.id is null then
    insert into public.proto_materials (project_id, purchased_on, item, supplier, quantity, unit, unit_cost, cost, currency, exchange_rate,
                                        category, card_id, notes, created_by, created_by_name, updated_by_name)
    values (v_new.project_id, v_new.purchased_on, v_new.item, v_new.supplier, v_new.quantity, v_new.unit, v_new.unit_cost, v_new.cost,
            v_new.currency, v_new.exchange_rate, v_new.category, v_new.card_id, v_new.notes, public.current_user_email(),
            public.current_user_name(), public.current_user_name())
    returning id into v_id;
  else
    v_id := v_old.id;
    update public.proto_materials
       set purchased_on = v_new.purchased_on, item = v_new.item, supplier = v_new.supplier, quantity = v_new.quantity, unit = v_new.unit,
           unit_cost = v_new.unit_cost, cost = v_new.cost, currency = v_new.currency, exchange_rate = v_new.exchange_rate,
           category = v_new.category, card_id = v_new.card_id, notes = v_new.notes, updated_at = now(),
           updated_by_name = public.current_user_name()
     where id = v_id;
  end if;
  return v_id;
end;
$$;

create or replace function public.archive_proto_material(p_id uuid, p_archived boolean default true)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v public.proto_materials;
begin
  perform public.require_perm('prototyping.materials', 'edit');
  select * into v from public.proto_materials where id = p_id;
  if v.id is null or public.proto_project_level(v.project_id) < 2 then
    raise exception 'You can change costs only on projects you are on.' using errcode = '42501';
  end if;
  perform public.proto_check_lock(v.project_id, v.purchased_on);
  update public.proto_materials set archived = p_archived, updated_at = now(), updated_by_name = public.current_user_name() where id = p_id;
end;
$$;

-- ===========================================================================
-- 5. Progress log
-- ===========================================================================
create table if not exists public.proto_log_entries (
  id               uuid primary key default gen_random_uuid(),
  project_id       uuid not null references public.proto_projects (id) on delete cascade,
  entry_date       date not null,
  kind             text,
  title            text not null check (length(btrim(title)) between 1 and 200),
  card_id          uuid references public.board_cards (id) on delete set null,
  -- Rich text: what we expected, what we did, the results, what worked, what did not, next steps.
  hypothesis       text check (hypothesis is null or length(hypothesis) <= 20000),
  work             text check (work is null or length(work) <= 20000),
  results          text check (results is null or length(results) <= 20000),
  worked           text check (worked is null or length(worked) <= 20000),
  not_worked       text check (not_worked is null or length(not_worked) <= 20000),
  next_steps       text check (next_steps is null or length(next_steps) <= 20000),
  author_email     text,
  author_name      text,
  created_at       timestamptz not null default now(),
  edited_at        timestamptz,
  edited_by_name   text,
  edit_count       integer not null default 0,
  archived         boolean not null default false,
  archived_at      timestamptz,
  archived_by      text
);
create index if not exists proto_log_project_idx on public.proto_log_entries (project_id, entry_date desc);
create trigger proto_log_entries_archived_info before insert or update of archived on public.proto_log_entries
  for each row execute function public.set_archived_info();
create trigger proto_log_safe_hypothesis before insert or update of hypothesis on public.proto_log_entries
  for each row execute function public.reject_unsafe_notes('hypothesis');
create trigger proto_log_safe_work before insert or update of work on public.proto_log_entries
  for each row execute function public.reject_unsafe_notes('work');
create trigger proto_log_safe_results before insert or update of results on public.proto_log_entries
  for each row execute function public.reject_unsafe_notes('results');
create trigger proto_log_safe_worked before insert or update of worked on public.proto_log_entries
  for each row execute function public.reject_unsafe_notes('worked');
create trigger proto_log_safe_not_worked before insert or update of not_worked on public.proto_log_entries
  for each row execute function public.reject_unsafe_notes('not_worked');
create trigger proto_log_safe_next_steps before insert or update of next_steps on public.proto_log_entries
  for each row execute function public.reject_unsafe_notes('next_steps');
alter table public.proto_log_entries enable row level security;
create policy "Progress log readers" on public.proto_log_entries
  for select to authenticated using ((select public.proto_project_level(project_id)) >= 1 and (select public.has_perm('prototyping.log', 'view')));

-- Every earlier wording of a log entry (kept by the trigger below, never changed).
create table if not exists public.proto_log_versions (
  id          bigserial primary key,
  entry_id    uuid not null references public.proto_log_entries (id) on delete cascade,
  replaced_at timestamptz not null default now(),
  replaced_by text,
  old         jsonb not null
);
create index if not exists proto_log_versions_entry_idx on public.proto_log_versions (entry_id, replaced_at);
alter table public.proto_log_versions enable row level security;
create policy "Progress log readers" on public.proto_log_versions
  for select to authenticated using (exists (select 1 from public.proto_log_entries e where e.id = entry_id));

create or replace function public.proto_log_keep_version()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if (new.entry_date, new.kind, new.title, new.card_id, new.hypothesis, new.work, new.results, new.worked, new.not_worked, new.next_steps)
     is distinct from (old.entry_date, old.kind, old.title, old.card_id, old.hypothesis, old.work, old.results, old.worked, old.not_worked, old.next_steps) then
    insert into public.proto_log_versions (entry_id, replaced_by, old)
    values (old.id, public.current_user_name(),
            jsonb_build_object('entry_date', old.entry_date, 'kind', old.kind, 'title', old.title, 'hypothesis', old.hypothesis,
                               'work', old.work, 'results', old.results, 'worked', old.worked, 'not_worked', old.not_worked,
                               'next_steps', old.next_steps, 'written_at', coalesce(old.edited_at, old.created_at),
                               'written_by', coalesce(old.edited_by_name, old.author_name)));
    new.edited_at := now();
    new.edited_by_name := public.current_user_name();
    new.edit_count := old.edit_count + 1;
  end if;
  return new;
end;
$$;
create trigger proto_log_keep_version before update on public.proto_log_entries
  for each row execute function public.proto_log_keep_version();

create or replace function public.proto_log_kind_check()
returns trigger
language plpgsql
as $$
begin
  new.kind := nullif(btrim(new.kind), '');
  new.title := btrim(new.title);
  if new.kind is not null and (tg_op = 'INSERT' or new.kind is distinct from old.kind)
     and not exists (select 1 from public.option_lists o where o.list_name = 'proto_log_kind' and o.value = new.kind and not o.archived) then
    raise exception 'Choose the kind of entry from the list (Admin → Dropdown Lists).' using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger proto_log_kind_check before insert or update on public.proto_log_entries
  for each row execute function public.proto_log_kind_check();

-- New log entry or a change. p: {id?, project_id, entry_date, kind, title, card_id,
-- hypothesis, work, results, worked, not_worked, next_steps}. Team members write
-- entries; only the author or a project manager changes one.
create or replace function public.save_proto_log_entry(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me    text := public.current_user_email();
  v_old   public.proto_log_entries;
  v_new   public.proto_log_entries;
  v_board uuid;
  v_id    uuid;
begin
  perform public.require_perm('prototyping.log', 'edit');
  if nullif(p ->> 'id', '') is not null then
    select * into v_old from public.proto_log_entries where id = (p ->> 'id')::uuid and not archived;
    if v_old.id is null then raise exception 'That log entry could not be found.' using errcode = 'P0002'; end if;
    if public.proto_project_level(v_old.project_id) < (case when v_old.author_email = v_me then 2 else 3 end) then
      raise exception 'Only the author or the project lead can change this entry.' using errcode = '42501';
    end if;
    v_new := v_old;
  else
    v_new.project_id := (p ->> 'project_id')::uuid;
    v_new.entry_date := public.halifax_today();
    if public.proto_project_level(v_new.project_id) < 2 then
      raise exception 'You can write log entries only on projects you are on.' using errcode = '42501';
    end if;
  end if;
  if p ? 'entry_date' then v_new.entry_date := nullif(p ->> 'entry_date', '')::date; end if;
  if p ? 'kind' then v_new.kind := nullif(btrim(p ->> 'kind'), ''); end if;
  if p ? 'title' then v_new.title := p ->> 'title'; end if;
  if p ? 'card_id' then v_new.card_id := nullif(p ->> 'card_id', '')::uuid; end if;
  if p ? 'hypothesis' then v_new.hypothesis := nullif(btrim(p ->> 'hypothesis'), ''); end if;
  if p ? 'work' then v_new.work := nullif(btrim(p ->> 'work'), ''); end if;
  if p ? 'results' then v_new.results := nullif(btrim(p ->> 'results'), ''); end if;
  if p ? 'worked' then v_new.worked := nullif(btrim(p ->> 'worked'), ''); end if;
  if p ? 'not_worked' then v_new.not_worked := nullif(btrim(p ->> 'not_worked'), ''); end if;
  if p ? 'next_steps' then v_new.next_steps := nullif(btrim(p ->> 'next_steps'), ''); end if;

  if v_new.entry_date is null then raise exception 'Enter the date.' using errcode = '22023'; end if;
  if v_new.entry_date > public.halifax_today() then raise exception 'A log entry records work done: use today or an earlier day.' using errcode = '22023'; end if;
  if coalesce(btrim(v_new.title), '') = '' then raise exception 'Enter a title.' using errcode = '22023'; end if;
  if coalesce(v_new.work, v_new.results, v_new.hypothesis, v_new.worked, v_new.not_worked, v_new.next_steps) is null then
    raise exception 'Write what was done or what came out of it.' using errcode = '22023';
  end if;
  perform public.proto_check_lock(v_new.project_id, v_new.entry_date);
  if v_old.id is not null then perform public.proto_check_lock(v_old.project_id, v_old.entry_date); end if;
  select board_id into v_board from public.proto_projects where id = v_new.project_id;
  if v_new.card_id is not null and not exists (select 1 from public.board_cards c where c.id = v_new.card_id and c.board_id = v_board) then
    raise exception 'Choose a task from this project''s board.' using errcode = '22023';
  end if;

  if v_old.id is null then
    insert into public.proto_log_entries (project_id, entry_date, kind, title, card_id, hypothesis, work, results, worked, not_worked,
                                          next_steps, author_email, author_name)
    values (v_new.project_id, v_new.entry_date, v_new.kind, v_new.title, v_new.card_id, v_new.hypothesis, v_new.work, v_new.results,
            v_new.worked, v_new.not_worked, v_new.next_steps, v_me, public.current_user_name())
    returning id into v_id;
  else
    v_id := v_old.id;
    update public.proto_log_entries
       set entry_date = v_new.entry_date, kind = v_new.kind, title = v_new.title, card_id = v_new.card_id,
           hypothesis = v_new.hypothesis, work = v_new.work, results = v_new.results, worked = v_new.worked,
           not_worked = v_new.not_worked, next_steps = v_new.next_steps
     where id = v_id;
  end if;
  return v_id;
end;
$$;

create or replace function public.archive_proto_log_entry(p_id uuid, p_archived boolean default true)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v public.proto_log_entries;
begin
  perform public.require_perm('prototyping.log', 'edit');
  select * into v from public.proto_log_entries where id = p_id;
  if v.id is null or public.proto_project_level(v.project_id) < (case when v.author_email = public.current_user_email() then 2 else 3 end) then
    raise exception 'Only the author or the project lead can archive this entry.' using errcode = '42501';
  end if;
  perform public.proto_check_lock(v.project_id, v.entry_date);
  update public.proto_log_entries set archived = p_archived where id = p_id;
end;
$$;

-- Renaming a list value renames it where it is used.
create or replace function public.option_lists_rename_proto()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.value is distinct from old.value then
    if old.list_name = 'proto_cost_category' then
      update public.proto_materials set category = new.value where category = old.value;
    elsif old.list_name = 'proto_log_kind' then
      update public.proto_log_entries set kind = new.value where kind = old.value;
    elsif old.list_name = 'proto_program' then
      update public.proto_projects set programs = array_replace(programs, old.value, new.value) where old.value = any (programs);
    end if;
  end if;
  return null;
end;
$$;
drop trigger if exists option_lists_rename_proto on public.option_lists;
create trigger option_lists_rename_proto after update of value on public.option_lists
  for each row execute function public.option_lists_rename_proto();

-- ===========================================================================
-- 6. Tasks and schedule: the project board and calendar entries
-- ===========================================================================
-- A board template "R&D Project" (Admin → Board Templates) is the default for
-- project boards; app_settings key prototyping {board_template_id} remembers it.
do $$
declare
  v_tpl uuid;
begin
  if not exists (select 1 from public.app_settings where key = 'prototyping') then
    insert into public.board_templates (name, description, colour, stages, labels, checklists)
    values ('R&D Project', 'Stages for a Prototyping (R&D) project board.', '#0e7490',
            '["Ideas", "Planned", "In progress", "Testing", "Done"]'::jsonb,
            '[{"name": "Experiment", "colour": "#2563eb"}, {"name": "Build", "colour": "#7c3aed"}, {"name": "Test", "colour": "#c2410c"}, {"name": "Documentation", "colour": "#15803d"}]'::jsonb,
            '[]'::jsonb)
    returning id into v_tpl;
    insert into public.app_settings (key, value) values ('prototyping', jsonb_build_object('board_template_id', v_tpl));
  end if;
end $$;

-- Make the project's board (prototyping.board + Boards → create). Stages and
-- labels come from the chosen board template (default: "R&D Project"). The team
-- gets access (lead = manage, others = edit).
create or replace function public.create_proto_board(p_project uuid, p_template uuid default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pr    public.proto_projects;
  v_tpl   public.board_templates;
  v_board uuid;
  v_me    text := public.current_user_email();
  v_prev  text := coalesce(current_setting('app.system_change', true), '');
begin
  perform public.require_perm('prototyping.board', 'edit');
  perform public.require_perm('boards', 'view');
  select * into v_pr from public.proto_projects where id = p_project;
  if v_pr.id is null or public.proto_project_level(p_project) < 3 then
    raise exception 'Only the project lead or someone who manages prototyping projects can make the project board.' using errcode = '42501';
  end if;
  if v_pr.board_id is not null and exists (select 1 from public.boards b where b.id = v_pr.board_id and not b.archived) then
    raise exception 'This project already has a board.' using errcode = '22023';
  end if;
  select * into v_tpl from public.board_templates
   where id = coalesce(p_template, nullif((select value ->> 'board_template_id' from public.app_settings where key = 'prototyping'), '')::uuid)
     and not archived;
  perform public.system_on();
  insert into public.boards (name, description, colour, owner_email, purpose, template_id, checklist_presets, created_by)
  values (v_pr.code || ' ' || v_pr.name, 'Tasks and schedule of the R&D project ' || v_pr.code || '.', coalesce(v_tpl.colour, '#0e7490'),
          coalesce(v_pr.lead_email, v_me), 'prototype', v_tpl.id, coalesce(v_tpl.checklists, '[]'::jsonb), v_me)
  returning id into v_board;
  insert into public.board_stages (board_id, name, sort_order)
  select v_board, btrim(s.value #>> '{}'), s.ord
    from jsonb_array_elements(coalesce(v_tpl.stages, '["To do", "In progress", "Done"]'::jsonb)) with ordinality s(value, ord)
   where btrim(s.value #>> '{}') <> '';
  insert into public.board_labels (board_id, name, colour, sort_order)
  select v_board, btrim(l.value ->> 'name'), coalesce(l.value ->> 'colour', '#64748b'), l.ord
    from jsonb_array_elements(coalesce(v_tpl.labels, '[]'::jsonb)) with ordinality l(value, ord)
   where btrim(coalesce(l.value ->> 'name', '')) <> '';
  insert into public.board_notify_rules (board_id, event, target_type, created_by)
  values (v_board, 'assigned', 'assignees', v_me), (v_board, 'comment', 'assignees', v_me),
         (v_board, 'due_soon', 'assignees', v_me), (v_board, 'overdue', 'assignees', v_me);
  perform set_config('app.system_change', v_prev, true);
  update public.proto_projects set board_id = v_board where id = p_project;
  perform public.proto_sync_board_shares(p_project);
  perform public.proto_event(p_project, 'board', 'Project board created');
  return v_board;
end;
$$;

-- Tasks of the project board for pickers: cards and their checklist tasks.
create or replace function public.proto_task_choices(p_project uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'card_id', c.id, 'title', c.title, 'done', c.finished_at is not null,
           'items', coalesce((select jsonb_agg(jsonb_build_object('item_id', i.id, 'text', i.item_text, 'done', i.finished_at is not null)
                                                order by l.sort_order, i.sort_order)
                                from public.board_checklists l join public.board_checklist_items i on i.checklist_id = l.id
                               where l.card_id = c.id), '[]'::jsonb))
           order by s.sort_order, c.sort_order), '[]'::jsonb)
    from public.proto_projects pr
    join public.board_cards c on c.board_id = pr.board_id and not c.archived
    join public.board_stages s on s.id = c.stage_id
   where pr.id = p_project and public.proto_project_level(p_project) >= 1;
$$;

-- Projects I can log hours on, with their tasks (cards and checklist tasks of the
-- project board), for the hours form.
create or replace function public.proto_my_projects()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', pr.id, 'code', pr.code, 'name', pr.name, 'status', pr.status,
           'tasks', public.proto_task_choices(pr.id)) order by pr.project_number desc), '[]'::jsonb)
    from public.proto_projects pr
    join public.proto_members m on m.project_id = pr.id and m.user_email = public.current_user_email()
   where not pr.archived and pr.status in ('planned', 'active', 'on_hold')
     and public.proto_project_level(pr.id) >= 2;
$$;

-- The schedule tab: tasks (cards) with stage, due date, people, start / finish and
-- hours (only the hours I may see), plus the project's calendar entries I can see.
create or replace function public.proto_schedule(p_project uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_pr public.proto_projects;
  v_me text := public.current_user_email();
begin
  if public.proto_project_level(p_project) < 1 then
    raise exception 'You do not have access to this project.' using errcode = '42501';
  end if;
  select * into v_pr from public.proto_projects where id = p_project;
  return jsonb_build_object(
    'board', (select jsonb_build_object('id', b.id, 'name', b.name, 'closed', b.closed_at is not null, 'archived', b.archived,
                                        'can_open', public.board_level(b.id) >= 1)
                from public.boards b where b.id = v_pr.board_id),
    'tasks', coalesce((
      select jsonb_agg(jsonb_build_object(
               'card_id', c.id, 'title', c.title, 'stage', s.name, 'due_date', c.due_date,
               'started_at', c.started_at, 'finished_at', c.finished_at,
               'people', coalesce((select jsonb_agg(coalesce(nullif(btrim(a.name), ''), a.email) order by a.name)
                                     from public.board_card_assignees x join public.allowed_users a on a.email = x.user_email
                                    where x.card_id = c.id), '[]'::jsonb),
               'hours', (select round(sum(h.hours), 2) from public.proto_hours(p_project, coalesce(v_pr.start_date, '2000-01-01'), public.halifax_today()) h
                          where h.card_id = c.id))
             order by s.sort_order, c.sort_order)
        from public.board_cards c join public.board_stages s on s.id = c.stage_id
       where c.board_id = v_pr.board_id and not c.archived), '[]'::jsonb),
    'calendar', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', e.id, 'title', coalesce(e.title, 'Calendar entry'), 'start_date', e.start_date, 'end_date', e.end_date,
               'all_day', e.all_day, 'starts_at', e.starts_at, 'ends_at', e.ends_at, 'owner_email', e.tech_email,
               'owner_name', (select coalesce(nullif(btrim(a.name), ''), a.email) from public.allowed_users a where a.email = e.tech_email),
               'done', e.done_at is not null, 'visibility', e.visibility)
             order by e.start_date, e.starts_at)
        from public.tech_calendar_entries e
       where e.project_id = p_project and not e.archived
         and public.has_perm('service.calendar', 'view')
         and (e.tech_email = v_me or public.calendar_entry_visible(e.id, v_me))), '[]'::jsonb));
end;
$$;

-- Calendar entries can belong to a project.
alter table public.tech_calendar_entries add column if not exists project_id uuid references public.proto_projects (id) on delete set null;
create index if not exists tech_calendar_entries_project_idx on public.tech_calendar_entries (project_id) where project_id is not null;
grant select (project_id) on public.tech_calendar_entries to authenticated;

-- save_calendar_entry (0053) + project_id; calendar_entry_details + project_name.
create or replace function public.save_calendar_entry(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me     text := public.current_user_email();
  v_old    public.tech_calendar_entries%rowtype;
  v_new    public.tech_calendar_entries%rowtype;
  v_id     uuid;
  v_keys   text[];
  v_shares jsonb;
  s        jsonb;
begin
  perform public.require_perm('service.calendar', 'view');
  if p ? 'id' and nullif(p ->> 'id', '') is not null then
    select * into v_old from public.tech_calendar_entries where id = (p ->> 'id')::uuid;
    if v_old.id is null or not public.calendar_entry_editable(v_old.id) then
      raise exception 'You cannot change this calendar entry.' using errcode = '42501';
    end if;
    v_new := v_old;
  else
    v_new.tech_email := v_me;
    v_new.kind := 'other';
    v_new.all_day := true;
    v_new.visibility := 'private';
    v_new.created_by := v_me;
  end if;

  if p ? 'tech_email' then v_new.tech_email := lower(nullif(btrim(p ->> 'tech_email'), '')); end if;
  if p ? 'kind' then v_new.kind := p ->> 'kind'; end if;
  if p ? 'title' then v_new.title := p ->> 'title'; end if;
  if p ? 'customer_id' then v_new.customer_id := nullif(p ->> 'customer_id', '')::uuid; end if;
  if p ? 'customer_text' then v_new.customer_text := nullif(btrim(p ->> 'customer_text'), ''); end if;
  if p ? 'all_day' then v_new.all_day := coalesce((p ->> 'all_day')::boolean, true); end if;
  if p ? 'starts_at' then v_new.starts_at := nullif(p ->> 'starts_at', '')::timestamptz; end if;
  if p ? 'ends_at' then v_new.ends_at := nullif(p ->> 'ends_at', '')::timestamptz; end if;
  if p ? 'start_date' then v_new.start_date := (p ->> 'start_date')::date; end if;
  if p ? 'end_date' then v_new.end_date := (p ->> 'end_date')::date; end if;
  if p ? 'notes' then v_new.notes := nullif(btrim(p ->> 'notes'), ''); end if;
  if p ? 'order_id' then v_new.order_id := nullif(p ->> 'order_id', '')::uuid; end if;
  if p ? 'project_id' then v_new.project_id := nullif(p ->> 'project_id', '')::uuid; end if;
  if p ? 'visibility' then v_new.visibility := p ->> 'visibility'; end if;

  if v_new.tech_email is null or not exists (select 1 from public.allowed_users a where a.email = v_new.tech_email) then
    raise exception 'Choose whose calendar this entry is on.' using errcode = '22023';
  end if;
  -- Someone else's calendar: Calendar → manage, and never private (they made it for the owner).
  if v_new.tech_email <> v_me and (v_old.id is null or v_new.tech_email is distinct from v_old.tech_email) then
    perform public.require_perm('service.calendar.manage', 'edit');
  end if;
  if v_new.tech_email <> v_me and v_new.visibility = 'private' then
    raise exception 'An entry on someone else''s calendar must be shared, so you can still see it.' using errcode = '22023';
  end if;
  -- Service and training kinds and an order link belong to Service / Training.
  if (v_new.kind <> 'other' and (v_old.id is null or v_new.kind is distinct from v_old.kind))
     or (v_new.order_id is not null and v_new.order_id is distinct from v_old.order_id) then
    if not public.has_perm('service', 'view') then
      raise exception 'Only people with the Service / Training page can add travel, on-site and training entries or link an order.' using errcode = '42501';
    end if;
  end if;
  if v_new.order_id is not null and not exists (select 1 from public.orders o where o.id = v_new.order_id) then
    raise exception 'That order does not exist.' using errcode = '22023';
  end if;
  -- A Prototyping project: only one I can open (0065).
  if v_new.project_id is not null and v_new.project_id is distinct from v_old.project_id
     and public.proto_project_level(v_new.project_id) < 1 then
    raise exception 'You do not have access to that project.' using errcode = '42501';
  end if;
  if v_new.start_date is null or v_new.end_date is null then
    raise exception 'Enter the dates.' using errcode = '22023';
  end if;

  -- Shares: sent ones replace the old ones; a new service entry without any
  -- gets the Service / Training team.
  v_shares := case
    when p ? 'shares' then coalesce(p -> 'shares', '[]'::jsonb)
    when v_old.id is null and v_new.visibility = 'shared' then
      coalesce((select value -> 'service_team' from public.app_settings where key = 'calendar'), '[]'::jsonb)
  end;
  if v_new.visibility = 'private' then
    v_shares := '[]'::jsonb;
  end if;
  if v_shares is not null then
    select coalesce(array_agg((x ->> 'type') || ':' || lower(x ->> 'target') order by 1), '{}') into v_keys
      from jsonb_array_elements(v_shares) x;
    if v_new.visibility = 'shared' and cardinality(v_keys) = 0 then
      raise exception 'Choose who the entry is shared with, or make it private.' using errcode = '22023';
    end if;
    -- Sharing with anyone other than the Service / Training team needs
    -- Calendar → share; the team is always allowed for service and training entries.
    if cardinality(v_keys) > 0
       and not (v_new.kind <> 'other' and v_keys <@ coalesce((select array_agg(lower(k)) from unnest(public.calendar_team_keys()) k), '{}'))
       and not (v_old.id is not null and v_keys = coalesce((
             select array_agg(s2.share_type || ':' || lower(coalesce(s2.user_email, s2.group_id::text, s2.department_id::text)) order by 1)
               from public.calendar_entry_shares s2 where s2.entry_id = v_old.id), '{}')) then
      perform public.require_perm('service.calendar.share', 'edit');
    end if;
  end if;

  if v_old.id is null then
    insert into public.tech_calendar_entries (tech_email, kind, title, customer_id, customer_text, all_day, starts_at, ends_at,
                                              start_date, end_date, notes, order_id, visibility, created_by, project_id)
    values (v_new.tech_email, v_new.kind, v_new.title, v_new.customer_id, v_new.customer_text, v_new.all_day, v_new.starts_at, v_new.ends_at,
            v_new.start_date, v_new.end_date, v_new.notes, v_new.order_id, v_new.visibility, v_me, v_new.project_id)
    returning id into v_id;
  else
    v_id := v_old.id;
    update public.tech_calendar_entries
       set tech_email = v_new.tech_email, kind = v_new.kind, title = v_new.title, customer_id = v_new.customer_id,
           customer_text = v_new.customer_text, all_day = v_new.all_day, starts_at = v_new.starts_at, ends_at = v_new.ends_at,
           start_date = v_new.start_date, end_date = v_new.end_date, notes = v_new.notes, order_id = v_new.order_id,
           visibility = v_new.visibility, project_id = v_new.project_id
     where id = v_id;
  end if;

  if v_shares is not null then
    delete from public.calendar_entry_shares where entry_id = v_id;
    for s in select * from jsonb_array_elements(v_shares) loop
      if s ->> 'type' = 'user' then
        if not exists (select 1 from public.allowed_users a where a.email = lower(s ->> 'target')) then
          raise exception 'One of the people chosen no longer has access.' using errcode = '22023';
        end if;
        insert into public.calendar_entry_shares (entry_id, share_type, user_email) values (v_id, 'user', lower(s ->> 'target')) on conflict do nothing;
      elsif s ->> 'type' = 'group' then
        insert into public.calendar_entry_shares (entry_id, share_type, group_id) values (v_id, 'group', (s ->> 'target')::uuid) on conflict do nothing;
      elsif s ->> 'type' = 'department' then
        insert into public.calendar_entry_shares (entry_id, share_type, department_id) values (v_id, 'department', (s ->> 'target')::uuid) on conflict do nothing;
      else
        raise exception 'Share an entry with people, groups or departments.' using errcode = '22023';
      end if;
    end loop;
  end if;
  return v_id;
end;
$$;

create or replace function public.archive_calendar_entry(p_entry uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('service.calendar', 'view');
  if not public.calendar_entry_editable(p_entry) then
    raise exception 'You cannot change this calendar entry.' using errcode = '42501';
  end if;
  update public.tech_calendar_entries set archived = true where id = p_entry;
end;
$$;

-- One entry with its shares, for the entry window (only when I can see it).
create or replace function public.calendar_entry_details(p_entry uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v public.tech_calendar_entries%rowtype;
begin
  perform public.require_perm('service.calendar', 'view');
  select * into v from public.tech_calendar_entries where id = p_entry and not archived;
  if v.id is null or not public.calendar_entry_visible(v.id, public.current_user_email()) then
    raise exception 'This calendar entry is not shared with you.' using errcode = '42501';
  end if;
  return to_jsonb(v) || jsonb_build_object(
    'owner_name', (select coalesce(nullif(btrim(a.name), ''), a.email) from public.allowed_users a where a.email = v.tech_email),
    'editable', public.calendar_entry_editable(v.id),
    'order_code', (select o.order_code from public.orders o where o.id = v.order_id),
    'project_name', (select pr.code || ' ' || pr.name from public.proto_projects pr where pr.id = v.project_id
                       and public.proto_project_level(pr.id) >= 1),
    'shares', coalesce((select jsonb_agg(jsonb_build_object('type', s.share_type,
                                 'target', coalesce(s.user_email, s.group_id::text, s.department_id::text),
                                 'name', coalesce((select coalesce(nullif(btrim(a.name), ''), a.email) from public.allowed_users a where a.email = s.user_email),
                                                  (select g.name from public.user_groups g where g.id = s.group_id),
                                                  (select d.name from public.departments d where d.id = s.department_id))))
                          from public.calendar_entry_shares s where s.entry_id = v.id), '[]'::jsonb));
end;
$$;


-- ===========================================================================
-- 7. Files: project documents (proto_project), receipts (proto_material),
--    progress log photos and files (proto_log_entry)
-- ===========================================================================
alter table public.files drop constraint if exists files_record_type_check;
alter table public.files add constraint files_record_type_check check (record_type in
  ('checklist_item', 'checklist', 'board_card', 'service_order', 'service_call', 'machine', 'refurb_job', 'contact',
   'crate_plan', 'crate_plan_template', 'proto_project', 'proto_material', 'proto_log_entry'));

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
  end if;

  return v_level;
end;
$$;

-- ===========================================================================
-- 8. The project summary report
-- ===========================================================================
-- Returns report blocks in the shape of Custom Reports (key, title, group, from,
-- to, summary [{label, value, type}], tables [{title, columns, rows, total, empty}],
-- notes [], texts [{title, items [{label, text}]}]) so the app shows, prints and
-- exports it (PDF, Excel, CSV) with the same parts. Each part only holds what the
-- signed-in person may see: hours of others need prototyping.team_hours (or the
-- lead), labour cost needs prototyping.labour_cost + payroll.pay, costs need
-- prototyping.materials, the progress log prototyping.log.
create or replace function public.proto_report(p_project uuid, p_from date default null, p_to date default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  pr        public.proto_projects;
  v_from    date;
  v_to      date;
  v_team    boolean;
  v_cost    boolean := public.has_perm('prototyping.labour_cost', 'view') and public.has_perm('payroll.pay', 'view');
  v_mat     boolean := public.has_perm('prototyping.materials', 'view');
  v_log     boolean := public.has_perm('prototyping.log', 'view');
  v_blocks  jsonb := '[]'::jsonb;
  v_hours   numeric;
  v_labour  numeric;
  v_matsum  numeric;
  v_missing text;
  v_lead    text;
  v_cols    jsonb;
  v_rows    jsonb;
  v_sum     jsonb;
  v_notes   jsonb;
  v_texts   jsonb;
  v_tables  jsonb;
  v_status  text;
begin
  perform public.require_perm('prototyping.report', 'view');
  if public.proto_project_level(p_project) < 1 then
    raise exception 'You do not have access to this project.' using errcode = '42501';
  end if;
  select * into pr from public.proto_projects where id = p_project;
  v_from := coalesce(p_from, pr.start_date, (pr.created_at at time zone 'America/Halifax')::date);
  v_to := coalesce(p_to, least(coalesce(pr.end_date, public.halifax_today()), public.halifax_today()));
  if v_to < v_from then v_to := v_from; end if;
  v_team := public.proto_sees_team_hours(p_project);
  v_cost := v_cost and v_team;

  -- Every hour I may see in the period, priced when allowed.
  create temporary table if not exists proto_report_hours (
    work_date date, user_email text, user_name text, person_key text, task text, source text, hours numeric, description text,
    logged_at timestamptz, rate numeric, cost numeric) on commit drop;
  truncate proto_report_hours;
  insert into proto_report_hours
  select h.work_date, h.user_email, h.user_name, coalesce(h.employee_id::text, h.user_email, h.user_name), coalesce(h.task, '(No task)'), h.source, h.hours, h.description, h.logged_at,
         r.rate, case when v_cost then round(h.hours * r.rate, 2) end
    from public.proto_hours(p_project, v_from, v_to) h
    left join lateral (
      select case when x.pay_type = 'hourly' then x.hourly_rate else x.annual_salary / 2080 end as rate
        from public.employees e, lateral public.pay_rate_on(e.id, h.work_date) x
       where v_cost and e.id = h.employee_id
       limit 1) r on true;
  select coalesce(sum(hours), 0), sum(cost) into v_hours, v_labour from proto_report_hours;
  if v_mat then
    select coalesce(sum(cost_cad), 0) into v_matsum from public.proto_materials
     where project_id = p_project and not archived and purchased_on between v_from and v_to;
  end if;
  select coalesce(nullif(btrim(a.name), ''), a.email) into v_lead from public.allowed_users a where a.email = pr.lead_email;
  v_status := case pr.status when 'planned' then 'Planned' when 'active' then 'Active' when 'on_hold' then 'On hold'
                             when 'completed' then 'Completed' else 'Cancelled' end;

  -- 1. Project
  v_sum := jsonb_build_array(
    jsonb_build_object('label', 'Status', 'value', v_status, 'type', 'text'),
    jsonb_build_object('label', 'Start date', 'value', pr.start_date, 'type', 'date'),
    jsonb_build_object('label', 'End date', 'value', pr.end_date, 'type', 'date'),
    jsonb_build_object('label', 'Project lead', 'value', v_lead, 'type', 'text'),
    jsonb_build_object('label', 'Hours in this period', 'value', v_hours, 'type', 'hours'));
  if v_cost then v_sum := v_sum || jsonb_build_object('label', 'Labour cost', 'value', coalesce(v_labour, 0), 'type', 'money'); end if;
  if v_mat then v_sum := v_sum || jsonb_build_object('label', 'Materials and costs', 'value', v_matsum, 'type', 'money'); end if;
  if v_cost and v_mat then
    v_sum := v_sum || jsonb_build_object('label', 'Total cost', 'value', coalesce(v_labour, 0) + v_matsum, 'type', 'money');
  end if;
  if pr.budget_cad is not null and (v_cost or v_mat) then
    v_sum := v_sum || jsonb_build_object('label', 'Budget', 'value', pr.budget_cad, 'type', 'money');
  end if;
  v_texts := jsonb_build_array(jsonb_build_object('title', 'Project description', 'items',
    coalesce((select jsonb_agg(jsonb_build_object('label', x.label, 'text', x.text) order by x.n)
                from (values (1, 'Goal', public.rich_to_plain(pr.goal)),
                             (2, 'Technical uncertainty (what we are trying to find out)', public.rich_to_plain(pr.uncertainty)),
                             (3, 'How we are finding out (approach and hypotheses)', public.rich_to_plain(pr.approach)),
                             (4, 'What we learned (advancement)', public.rich_to_plain(pr.advancement))) x(n, label, text)
               where nullif(btrim(x.text), '') is not null), '[]'::jsonb)));
  select coalesce(jsonb_agg(jsonb_build_array(coalesce(nullif(btrim(a.name), ''), a.email),
                                               case when m.role = 'lead' then 'Lead' else 'Member' end,
                                               (m.added_at at time zone 'America/Halifax')::date,
                                               (select coalesce(sum(h.hours), 0) from proto_report_hours h where h.user_email = m.user_email))
                            order by (m.role = 'lead') desc, a.name), '[]'::jsonb)
    into v_rows
    from public.proto_members m join public.allowed_users a on a.email = m.user_email
   where m.project_id = p_project;
  v_tables := jsonb_build_array(jsonb_build_object('title', 'Team',
    'columns', jsonb_build_array(jsonb_build_object('label', 'Person', 'type', 'text'), jsonb_build_object('label', 'Role', 'type', 'text'),
                                 jsonb_build_object('label', 'On the team since', 'type', 'date'), jsonb_build_object('label', 'Hours', 'type', 'hours')),
    'rows', v_rows, 'total', null, 'empty', 'Nobody is on the team.'));
  v_notes := jsonb_build_array();
  if array_length(pr.programs, 1) > 0 then v_notes := v_notes || to_jsonb('Programs: ' || array_to_string(pr.programs, ', ')); end if;
  if pr.locked_through is not null then v_notes := v_notes || to_jsonb('Records are locked up to ' || to_char(pr.locked_through, 'Mon DD, YYYY') || '.'); end if;
  v_blocks := v_blocks || jsonb_build_object('key', 'project', 'title', pr.code || ' ' || pr.name, 'group', 'Prototyping',
    'from', v_from, 'to', v_to, 'summary', v_sum, 'tables', v_tables, 'notes', v_notes, 'texts', v_texts);

  -- 2. Hours
  v_cols := jsonb_build_array(jsonb_build_object('label', 'Person', 'type', 'text'), jsonb_build_object('label', 'Hours', 'type', 'hours'));
  if v_cost then v_cols := v_cols || jsonb_build_array(jsonb_build_object('label', 'Labour cost', 'type', 'money')); end if;
  select coalesce(jsonb_agg(case when v_cost then jsonb_build_array(n, h, c) else jsonb_build_array(n, h) end order by n), '[]'::jsonb) into v_rows
    from (select max(user_name) n, sum(hours) h, sum(cost) c from proto_report_hours group by person_key) x;
  v_tables := jsonb_build_array(jsonb_build_object('title', 'Hours by person', 'columns', v_cols, 'rows', v_rows,
    'total', case when v_cost then jsonb_build_array('Total', v_hours, v_labour) else jsonb_build_array('Total', v_hours) end,
    'empty', 'No hours in this period.'));
  select coalesce(jsonb_agg(jsonb_build_array(t, h) order by h desc), '[]'::jsonb) into v_rows
    from (select task t, sum(hours) h from proto_report_hours group by task) x;
  v_tables := v_tables || jsonb_build_object('title', 'Hours by task',
    'columns', jsonb_build_array(jsonb_build_object('label', 'Task', 'type', 'text'), jsonb_build_object('label', 'Hours', 'type', 'hours')),
    'rows', v_rows, 'total', jsonb_build_array('Total', v_hours), 'empty', 'No hours in this period.');
  v_cols := jsonb_build_array(jsonb_build_object('label', 'Month', 'type', 'text'), jsonb_build_object('label', 'Hours', 'type', 'hours'));
  if v_cost then v_cols := v_cols || jsonb_build_array(jsonb_build_object('label', 'Labour cost', 'type', 'money')); end if;
  select coalesce(jsonb_agg(case when v_cost then jsonb_build_array(to_char(m, 'Mon YYYY'), h, c) else jsonb_build_array(to_char(m, 'Mon YYYY'), h) end order by m), '[]'::jsonb)
    into v_rows
    from (select date_trunc('month', work_date)::date m, sum(hours) h, sum(cost) c from proto_report_hours group by 1) x;
  v_tables := v_tables || jsonb_build_object('title', 'Hours by month', 'columns', v_cols, 'rows', v_rows,
    'total', case when v_cost then jsonb_build_array('Total', v_hours, v_labour) else jsonb_build_array('Total', v_hours) end,
    'empty', 'No hours in this period.');
  select coalesce(jsonb_agg(jsonb_build_array(work_date, user_name, task,
                                              case when source = 'timer' then 'Task timer' else 'Logged' end, hours, description,
                                              (logged_at at time zone 'America/Halifax')::date)
                            order by work_date, user_name, task), '[]'::jsonb)
    into v_rows from proto_report_hours;
  v_tables := v_tables || jsonb_build_object('title', 'Every entry',
    'columns', jsonb_build_array(jsonb_build_object('label', 'Date', 'type', 'date'), jsonb_build_object('label', 'Person', 'type', 'text'),
                                 jsonb_build_object('label', 'Task', 'type', 'text'), jsonb_build_object('label', 'How', 'type', 'text'),
                                 jsonb_build_object('label', 'Hours', 'type', 'hours'), jsonb_build_object('label', 'Description', 'type', 'text'),
                                 jsonb_build_object('label', 'Logged on', 'type', 'date')),
    'rows', v_rows, 'total', null, 'empty', 'No hours in this period.');
  v_sum := jsonb_build_array(
    jsonb_build_object('label', 'Total hours', 'value', v_hours, 'type', 'hours'),
    jsonb_build_object('label', 'Logged by hand', 'value', (select coalesce(sum(hours), 0) from proto_report_hours where source = 'manual'), 'type', 'hours'),
    jsonb_build_object('label', 'From task timers', 'value', (select coalesce(sum(hours), 0) from proto_report_hours where source = 'timer'), 'type', 'hours'),
    jsonb_build_object('label', 'People', 'value', (select count(distinct person_key) from proto_report_hours), 'type', 'number'));
  if v_cost then v_sum := v_sum || jsonb_build_object('label', 'Labour cost', 'value', coalesce(v_labour, 0), 'type', 'money'); end if;
  v_notes := jsonb_build_array('Hours come from entries people logged by hand and from task timers on the project board (pauses left out). "Logged on" is the day an entry was written.');
  if not v_team then v_notes := v_notes || to_jsonb('Only your own hours are shown.'::text); end if;
  if v_cost then
    v_notes := v_notes || to_jsonb('Labour cost = hours × the pay rate on that day (hourly rate, or annual salary ÷ 2080).'::text);
    select string_agg(distinct user_name, ', ') into v_missing from proto_report_hours where rate is null;
    if v_missing is not null then v_notes := v_notes || to_jsonb('No pay rate on file for: ' || v_missing || ' (counted as 0).'); end if;
  end if;
  v_blocks := v_blocks || jsonb_build_object('key', 'hours', 'title', 'Hours', 'group', 'Prototyping', 'from', v_from, 'to', v_to,
    'summary', v_sum, 'tables', v_tables, 'notes', v_notes);

  -- 3. Materials and costs
  if v_mat then
    select coalesce(jsonb_agg(jsonb_build_array(c, n, s) order by s desc), '[]'::jsonb) into v_rows
      from (select coalesce(category, '(No category)') c, count(*) n, sum(cost_cad) s from public.proto_materials
             where project_id = p_project and not archived and purchased_on between v_from and v_to group by 1) x;
    v_tables := jsonb_build_array(jsonb_build_object('title', 'By category',
      'columns', jsonb_build_array(jsonb_build_object('label', 'Category', 'type', 'text'), jsonb_build_object('label', 'Lines', 'type', 'number'),
                                   jsonb_build_object('label', 'Cost (CAD)', 'type', 'money')),
      'rows', v_rows, 'total', jsonb_build_array('Total', null, v_matsum), 'empty', 'No costs in this period.'));
    select coalesce(jsonb_agg(jsonb_build_array(m.purchased_on, m.item, m.supplier, m.quantity, m.cost, m.currency, m.cost_cad, m.category,
                                                (select count(*) from public.files f where f.record_type = 'proto_material' and f.record_id = m.id
                                                    and f.status = 'ready' and not f.archived),
                                                m.created_by_name)
                              order by m.purchased_on, m.item), '[]'::jsonb)
      into v_rows from public.proto_materials m
     where m.project_id = p_project and not m.archived and m.purchased_on between v_from and v_to;
    v_tables := v_tables || jsonb_build_object('title', 'Every cost',
      'columns', jsonb_build_array(jsonb_build_object('label', 'Date', 'type', 'date'), jsonb_build_object('label', 'Item', 'type', 'text'),
                                   jsonb_build_object('label', 'Supplier', 'type', 'text'), jsonb_build_object('label', 'Quantity', 'type', 'number'),
                                   jsonb_build_object('label', 'Cost', 'type', 'number'), jsonb_build_object('label', 'Currency', 'type', 'text'),
                                   jsonb_build_object('label', 'Cost (CAD)', 'type', 'money'), jsonb_build_object('label', 'Category', 'type', 'text'),
                                   jsonb_build_object('label', 'Receipts', 'type', 'number'), jsonb_build_object('label', 'Entered by', 'type', 'text')),
      'rows', v_rows, 'total', null, 'empty', 'No costs in this period.');
    v_blocks := v_blocks || jsonb_build_object('key', 'materials', 'title', 'Materials and Costs', 'group', 'Prototyping', 'from', v_from, 'to', v_to,
      'summary', jsonb_build_array(
        jsonb_build_object('label', 'Total (CAD)', 'value', v_matsum, 'type', 'money'),
        jsonb_build_object('label', 'Cost lines', 'value', jsonb_array_length(v_rows), 'type', 'number'),
        jsonb_build_object('label', 'Lines without a receipt', 'value',
          (select count(*) from jsonb_array_elements(v_rows) r where (r ->> 8)::integer = 0), 'type', 'number')),
      'tables', v_tables, 'notes', jsonb_build_array('USD costs are converted with the exchange rate entered on each line.'));
  end if;

  -- 4. Timeline
  select coalesce(jsonb_agg(jsonb_build_array(d, w, b) order by d, o), '[]'::jsonb) into v_rows
    from (
      select pr.start_date d, 'Project start' w, null::text b, 0 o where pr.start_date between v_from and v_to
      union all
      select (e.at at time zone 'America/Halifax')::date, e.text, e.by_name, 1 from public.proto_events e
       where e.project_id = p_project and (e.at at time zone 'America/Halifax')::date between v_from and v_to
      union all
      select l.entry_date, 'Progress log: ' || coalesce(l.kind || ' – ', '') || l.title, l.author_name, 2
        from public.proto_log_entries l where v_log and l.project_id = p_project and not l.archived and l.entry_date between v_from and v_to
      union all
      select (c.started_at at time zone 'America/Halifax')::date, 'Task started: ' || c.title, c.started_by_name, 3
        from public.board_cards c where c.board_id = pr.board_id and not c.archived and c.started_at is not null
         and (c.started_at at time zone 'America/Halifax')::date between v_from and v_to
      union all
      select (c.finished_at at time zone 'America/Halifax')::date, 'Task finished: ' || c.title, c.finished_by_name, 4
        from public.board_cards c where c.board_id = pr.board_id and not c.archived and c.finished_at is not null
         and (c.finished_at at time zone 'America/Halifax')::date between v_from and v_to
      union all
      select e.start_date, 'Calendar: ' || coalesce(e.title, 'Calendar entry'),
             (select coalesce(nullif(btrim(a.name), ''), a.email) from public.allowed_users a where a.email = e.tech_email), 5
        from public.tech_calendar_entries e
       where e.project_id = p_project and not e.archived and e.start_date between v_from and v_to
         and public.has_perm('service.calendar', 'view')
         and (e.tech_email = public.current_user_email() or public.calendar_entry_visible(e.id, public.current_user_email()))
      union all
      select pr.end_date, case when pr.status = 'completed' then 'Project end' else 'Planned end' end, null, 9
       where pr.end_date between v_from and v_to
    ) x;
  v_blocks := v_blocks || jsonb_build_object('key', 'timeline', 'title', 'Timeline', 'group', 'Prototyping', 'from', v_from, 'to', v_to,
    'tables', jsonb_build_array(jsonb_build_object('title', 'What happened when',
      'columns', jsonb_build_array(jsonb_build_object('label', 'Date', 'type', 'date'), jsonb_build_object('label', 'What', 'type', 'text'),
                                   jsonb_build_object('label', 'Who', 'type', 'text')),
      'rows', v_rows, 'total', null, 'empty', 'Nothing in this period.')));

  -- 5. Progress log
  if v_log then
    select coalesce(jsonb_agg(jsonb_build_array(l.entry_date, l.kind, l.title, l.author_name,
                                                (l.created_at at time zone 'America/Halifax')::date, l.edit_count,
                                                (select count(*) from public.files f where f.record_type = 'proto_log_entry' and f.record_id = l.id
                                                    and f.status = 'ready' and not f.archived))
                              order by l.entry_date, l.created_at), '[]'::jsonb),
           coalesce(jsonb_agg(jsonb_build_object(
                     'title', to_char(l.entry_date, 'Mon DD, YYYY') || ' · ' || coalesce(l.kind || ' · ', '') || l.title || ' (' || coalesce(l.author_name, '') || ')',
                     'items', coalesce((select jsonb_agg(jsonb_build_object('label', x.label, 'text', x.text) order by x.n)
                                          from (values (1, 'What we expected', public.rich_to_plain(l.hypothesis)),
                                                       (2, 'What we did', public.rich_to_plain(l.work)),
                                                       (3, 'Results', public.rich_to_plain(l.results)),
                                                       (4, 'What worked', public.rich_to_plain(l.worked)),
                                                       (5, 'What did not work', public.rich_to_plain(l.not_worked)),
                                                       (6, 'Next steps', public.rich_to_plain(l.next_steps))) x(n, label, text)
                                         where nullif(btrim(x.text), '') is not null), '[]'::jsonb))
                     order by l.entry_date, l.created_at), '[]'::jsonb)
      into v_rows, v_texts
      from public.proto_log_entries l
     where l.project_id = p_project and not l.archived and l.entry_date between v_from and v_to;
    v_blocks := v_blocks || jsonb_build_object('key', 'log', 'title', 'Progress Log', 'group', 'Prototyping', 'from', v_from, 'to', v_to,
      'summary', jsonb_build_array(jsonb_build_object('label', 'Entries', 'value', jsonb_array_length(v_rows), 'type', 'number')),
      'tables', jsonb_build_array(jsonb_build_object('title', 'Entries',
        'columns', jsonb_build_array(jsonb_build_object('label', 'Date', 'type', 'date'), jsonb_build_object('label', 'Kind', 'type', 'text'),
                                     jsonb_build_object('label', 'Title', 'type', 'text'), jsonb_build_object('label', 'Written by', 'type', 'text'),
                                     jsonb_build_object('label', 'Written on', 'type', 'date'), jsonb_build_object('label', 'Times changed', 'type', 'number'),
                                     jsonb_build_object('label', 'Photos and files', 'type', 'number')),
        'rows', v_rows, 'total', null, 'empty', 'No log entries in this period.')),
      'texts', v_texts,
      'notes', jsonb_build_array('Every earlier wording of a changed entry is kept and shown on the project page.'));
  end if;

  return v_blocks;
end;
$$;

-- ===========================================================================
-- 9. Start page
-- ===========================================================================
alter table public.user_preferences drop constraint if exists user_preferences_start_page_check;
alter table public.user_preferences add constraint user_preferences_start_page_check check (start_page is null or start_page = any (array[
  '/dashboard', '/board', '/orders', '/orders/new', '/payments', '/freight', '/reports/department-delays', '/reports/build-times',
  '/machines', '/boards', '/notices', '/service', '/calendar', '/chat', '/agent', '/settings', '/admin', '/shop-board', '/timesheets',
  '/my-timesheet', '/time-off', '/automations', '/contacts', '/plan', '/timers', '/reports/custom', '/prototyping']));

-- ===========================================================================
-- 10. Access lockdown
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
