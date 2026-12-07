-- 0068 My Profile: first and last name, job title, work phone, mobile and a
-- profile photo for every person, shown everywhere a person appears, and the
-- person placeholders for email signatures and email templates.
--
-- Paste into the Supabase SQL Editor and run once (after 0067).

-- ===========================================================================
-- 1. Profiles
-- ===========================================================================
-- One row per person (made automatically for every login). The photo itself
-- is a file in the R2 bucket (files.record_type 'profile', record_id = the
-- profile id); photo_thumb is a small round copy (about 128 px, JPEG data URL)
-- kept here so lists can show avatars without asking for file links, and so
-- emails can carry it as an inline picture ({profile_photo}).
-- No policies: read with people_directory() / my_profile() / profile_of(),
-- written only by the functions below.
create table if not exists public.user_profiles (
  id             uuid primary key default gen_random_uuid(),
  user_email     text not null unique references public.allowed_users (email) on update cascade on delete cascade,
  first_name     text check (first_name is null or char_length(first_name) <= 60),
  last_name      text check (last_name is null or char_length(last_name) <= 60),
  job_title      text check (job_title is null or char_length(job_title) <= 120),
  work_phone     text check (work_phone is null or char_length(work_phone) <= 40),
  mobile         text check (mobile is null or char_length(mobile) <= 40),
  photo_file_id  uuid references public.files (id) on delete set null,
  photo_thumb    text check (photo_thumb is null or (photo_thumb ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$' and length(photo_thumb) <= 60000)),
  updated_at     timestamptz not null default now(),
  updated_by     text
);
alter table public.user_profiles enable row level security;

-- Internal: "Mary Anne Smith" → first "Mary Anne", last "Smith".
create or replace function public.profile_split_name(p_name text, out first_name text, out last_name text)
language sql
immutable
as $$
  select case when btrim(coalesce(p_name, '')) = '' or position('@' in p_name) > 0 then null
              when btrim(p_name) !~ '\s' then btrim(p_name)
              else btrim(regexp_replace(btrim(p_name), '\s+\S+$', '')) end,
         case when btrim(coalesce(p_name, '')) = '' or position('@' in p_name) > 0 or btrim(p_name) !~ '\s' then null
              else substring(btrim(p_name) from '(\S+)$') end;
$$;

-- Everyone already signed up gets a profile from their name and their email
-- signature's job title and phone (0064).
insert into public.user_profiles (user_email, first_name, last_name, job_title, work_phone)
select a.email, (public.profile_split_name(a.name)).first_name, (public.profile_split_name(a.name)).last_name,
       left(s.job_title, 120), left(s.phone, 40)
  from public.allowed_users a
  left join public.user_email_signatures s on s.user_email = a.email
on conflict (user_email) do nothing;

-- New logins get a profile; a name changed elsewhere (Admin → Users, imports)
-- is copied into the first / last name, and a profile's name is copied back
-- to allowed_users.name (which every older screen and the activity log use).
create or replace function public.allowed_users_profile()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_full text;
begin
  if tg_op = 'INSERT' then
    insert into public.user_profiles (user_email, first_name, last_name)
    values (new.email, (public.profile_split_name(new.name)).first_name, (public.profile_split_name(new.name)).last_name)
    on conflict (user_email) do nothing;
  elsif new.name is distinct from old.name then
    select nullif(btrim(concat_ws(' ', p.first_name, p.last_name)), '') into v_full from public.user_profiles p where p.user_email = new.email;
    if v_full is distinct from nullif(btrim(new.name), '') and nullif(btrim(new.name), '') is not null then
      update public.user_profiles
         set first_name = (public.profile_split_name(new.name)).first_name,
             last_name = (public.profile_split_name(new.name)).last_name,
             updated_at = now()
       where user_email = new.email;
    end if;
  end if;
  return null;
end;
$$;
drop trigger if exists allowed_users_profile on public.allowed_users;
create trigger allowed_users_profile after insert or update of name on public.allowed_users
  for each row execute function public.allowed_users_profile();

-- ===========================================================================
-- 2. Reading profiles
-- ===========================================================================
-- Everyone signed in: name, job title, departments and the small photo of
-- every person (for avatars). Phones are not included (my_profile / profile_of).
create or replace function public.people_directory()
returns table (email text, name text, first_name text, last_name text, job_title text, departments text[], photo text)
language sql
stable
security definer
set search_path = public
as $$
  select a.email,
         coalesce(nullif(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), nullif(btrim(a.name), ''), a.email),
         p.first_name, p.last_name, p.job_title,
         coalesce((select array_agg(d.name order by d.sort_order, d.name) from public.user_departments ud
                     join public.departments d on d.id = ud.department_id and not d.archived where ud.user_email = a.email), '{}'),
         p.photo_thumb
    from public.allowed_users a
    left join public.user_profiles p on p.user_email = a.email
   where public.is_allowed_user()
   order by 2;
$$;

-- Internal: one person's profile as jsonb (with phones and department ids).
create or replace function public.profile_json(p_email text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'email', a.email,
    'name', a.name,
    'profile_id', p.id,
    'first_name', p.first_name,
    'last_name', p.last_name,
    'job_title', p.job_title,
    'work_phone', p.work_phone,
    'mobile', p.mobile,
    'photo', p.photo_thumb,
    'photo_file_id', p.photo_file_id,
    'department_ids', coalesce((select jsonb_agg(ud.department_id) from public.user_departments ud where ud.user_email = a.email), '[]'::jsonb),
    'departments', coalesce((select jsonb_agg(d.name order by d.sort_order, d.name) from public.user_departments ud
                               join public.departments d on d.id = ud.department_id and not d.archived where ud.user_email = a.email), '[]'::jsonb),
    'updated_at', p.updated_at)
    from public.allowed_users a
    left join public.user_profiles p on p.user_email = a.email
   where a.email = lower(p_email);
$$;

-- Settings → My Profile.
create or replace function public.my_profile()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('settings.profile', 'view');
  insert into public.user_profiles (user_email) select public.current_user_email()
   where exists (select 1 from public.allowed_users where email = public.current_user_email())
  on conflict (user_email) do nothing;
  return public.profile_json(public.current_user_email())
    || jsonb_build_object('can_edit_departments', public.can_admin('users'));
end;
$$;

-- Admin → Users → Profile (or one's own).
create or replace function public.profile_of(p_email text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if lower(p_email) <> public.current_user_email() then
    perform public.require_admin_area('users');
  else
    perform public.require_perm('settings.profile', 'view');
  end if;
  if not exists (select 1 from public.allowed_users where email = lower(p_email)) then
    raise exception 'That person could not be found.' using errcode = 'P0002';
  end if;
  insert into public.user_profiles (user_email) values (lower(p_email)) on conflict (user_email) do nothing;
  return public.profile_json(p_email) || jsonb_build_object('can_edit_departments', public.can_admin('users'));
end;
$$;

-- ===========================================================================
-- 3. Saving profiles
-- ===========================================================================
-- Internal: who may change this profile (own with settings.profile edit, anyone's
-- with Admin → Users).
create or replace function public.profile_check_edit(p_email text)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if lower(coalesce(p_email, '')) = public.current_user_email() and public.has_perm('settings.profile', 'edit') then
    return;
  end if;
  if public.can_admin('users') then
    return;
  end if;
  raise exception 'You can only change your own profile.' using errcode = '42501';
end;
$$;

-- Saves only the keys sent: first_name, last_name, job_title, work_phone, mobile.
create or replace function public.save_profile(p_email text, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_old   public.user_profiles%rowtype;
  v_new   public.user_profiles%rowtype;
  v_full  text;
  k       text;
begin
  perform public.profile_check_edit(v_email);
  if not exists (select 1 from public.allowed_users where email = v_email) then
    raise exception 'That person could not be found.' using errcode = 'P0002';
  end if;
  foreach k in array array['first_name', 'last_name', 'job_title', 'work_phone', 'mobile'] loop
    if p ? k and char_length(btrim(coalesce(p ->> k, ''))) > (case when k in ('work_phone', 'mobile') then 40 when k = 'job_title' then 120 else 60 end) then
      raise exception 'The % is too long.', replace(k, '_', ' ') using errcode = '22001';
    end if;
  end loop;
  if p ? 'first_name' and nullif(btrim(p ->> 'first_name'), '') is null then
    raise exception 'Enter a first name.' using errcode = '23514';
  end if;
  insert into public.user_profiles (user_email) values (v_email) on conflict (user_email) do nothing;
  select * into v_old from public.user_profiles where user_email = v_email;
  update public.user_profiles set
    first_name = case when p ? 'first_name' then nullif(btrim(p ->> 'first_name'), '') else first_name end,
    last_name  = case when p ? 'last_name'  then nullif(btrim(p ->> 'last_name'), '')  else last_name end,
    job_title  = case when p ? 'job_title'  then nullif(btrim(p ->> 'job_title'), '')  else job_title end,
    work_phone = case when p ? 'work_phone' then nullif(btrim(p ->> 'work_phone'), '') else work_phone end,
    mobile     = case when p ? 'mobile'     then nullif(btrim(p ->> 'mobile'), '')     else mobile end,
    updated_at = now(),
    updated_by = public.current_user_email()
  where user_email = v_email
  returning * into v_new;

  v_full := nullif(btrim(concat_ws(' ', v_new.first_name, v_new.last_name)), '');
  if v_full is not null then
    update public.allowed_users set name = v_full where email = v_email and name is distinct from v_full;
  end if;
  if v_email <> public.current_user_email() then
    perform public.log_admin_action('user_profiles', v_email, null, jsonb_build_object('old', jsonb_build_object('first_name', v_old.first_name, 'last_name', v_old.last_name, 'job_title', v_old.job_title,
                         'work_phone', v_old.work_phone, 'mobile', v_old.mobile),
      'new', jsonb_build_object('first_name', v_new.first_name, 'last_name', v_new.last_name, 'job_title', v_new.job_title,
                         'work_phone', v_new.work_phone, 'mobile', v_new.mobile)));
  end if;
  return public.profile_json(v_email);
end;
$$;

-- The photo: the round picture uploaded to R2 (files.record_type 'profile') and
-- its small copy. The previous photo file is archived (kept, like every file).
create or replace function public.set_profile_photo(p_email text, p_file uuid, p_thumb text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_prof  public.user_profiles%rowtype;
begin
  perform public.profile_check_edit(v_email);
  insert into public.user_profiles (user_email) values (v_email) on conflict (user_email) do nothing;
  select * into v_prof from public.user_profiles where user_email = v_email;
  if not found then raise exception 'That person could not be found.' using errcode = 'P0002'; end if;
  if p_file is not null and not exists (
    select 1 from public.files f where f.id = p_file and f.record_type = 'profile' and f.record_id = v_prof.id and f.status = 'ready' and not f.archived) then
    raise exception 'The photo has not finished uploading. Please try again.' using errcode = 'P0002';
  end if;
  if p_thumb is null or p_thumb !~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$' or length(p_thumb) > 60000 then
    raise exception 'The small copy of the photo is not a picture the app can use.' using errcode = '22023';
  end if;
  if v_prof.photo_file_id is not null and v_prof.photo_file_id is distinct from p_file then
    update public.files set archived = true where id = v_prof.photo_file_id and not archived;
  end if;
  update public.user_profiles set photo_file_id = p_file, photo_thumb = p_thumb, updated_at = now(), updated_by = public.current_user_email()
   where id = v_prof.id;
  if v_email <> public.current_user_email() then
    perform public.log_admin_action('user_profiles', v_email, null, jsonb_build_object('photo', 'changed'));
  end if;
  return public.profile_json(v_email);
end;
$$;

create or replace function public.remove_profile_photo(p_email text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_prof  public.user_profiles%rowtype;
begin
  perform public.profile_check_edit(v_email);
  select * into v_prof from public.user_profiles where user_email = v_email;
  if not found then return public.profile_json(v_email); end if;
  if v_prof.photo_file_id is not null then
    update public.files set archived = true where id = v_prof.photo_file_id and not archived;
  end if;
  update public.user_profiles set photo_file_id = null, photo_thumb = null, updated_at = now(), updated_by = public.current_user_email()
   where id = v_prof.id;
  if v_email <> public.current_user_email() then
    perform public.log_admin_action('user_profiles', v_email, null, jsonb_build_object('photo', 'removed'));
  end if;
  return public.profile_json(v_email);
end;
$$;

-- ===========================================================================
-- 4. Files: the profile photo in R2
-- ===========================================================================
-- See = everyone signed in (it is a profile photo); add = the person
-- themselves (settings.profile edit) or Admin → Users.
alter table public.files drop constraint if exists files_record_type_check;
alter table public.files add constraint files_record_type_check check (record_type in
  ('checklist_item', 'checklist', 'board_card', 'service_order', 'service_call', 'machine', 'refurb_job', 'contact',
   'crate_plan', 'crate_plan_template', 'proto_project', 'proto_material', 'proto_log_entry', 'profile'));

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
  end if;

  return v_level;
end;
$$;


-- ===========================================================================
-- 5. Person placeholders for email signatures and email templates
-- ===========================================================================
-- Internal: the values of {first_name} {last_name} {full_name} {job_title}
-- {department} {email} {work_phone} {mobile} {profile_photo} {company_name}
-- for one person (plain text; callers escape them). {profile_photo} becomes
-- the marker [[profile_photo]], which the send-email function turns into the
-- round photo as an inline picture (and the app into the picture on screen);
-- no photo = nothing. The 0064 names stay: {name} = {full_name}, {phone} =
-- work phone, else mobile, else the phone typed in the email signature.
create or replace function public.profile_placeholders(p_email text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_c    jsonb := coalesce((select value from public.app_settings where key = 'company'), '{}'::jsonb);
  v_a    public.allowed_users%rowtype;
  v_p    public.user_profiles%rowtype;
  v_s    public.user_email_signatures%rowtype;
  v_full text;
begin
  select * into v_a from public.allowed_users where email = lower(p_email);
  select * into v_p from public.user_profiles where user_email = lower(p_email);
  select * into v_s from public.user_email_signatures where user_email = lower(p_email);
  v_full := coalesce(nullif(btrim(concat_ws(' ', v_p.first_name, v_p.last_name)), ''), nullif(btrim(v_a.name), ''), lower(p_email));
  return jsonb_build_object(
    'first_name', coalesce(v_p.first_name, (public.profile_split_name(v_a.name)).first_name, ''),
    'last_name', coalesce(v_p.last_name, (public.profile_split_name(v_a.name)).last_name, ''),
    'full_name', v_full,
    'name', v_full,
    'job_title', coalesce(v_p.job_title, v_s.job_title, ''),
    'department', coalesce((select string_agg(d.name, ', ' order by d.sort_order, d.name) from public.user_departments ud
                              join public.departments d on d.id = ud.department_id and not d.archived where ud.user_email = lower(p_email)), ''),
    'email', lower(p_email),
    'work_phone', coalesce(v_p.work_phone, ''),
    'mobile', coalesce(v_p.mobile, ''),
    'phone', coalesce(v_p.work_phone, v_p.mobile, v_s.phone, ''),
    'profile_photo', case when v_p.photo_thumb is not null then '[[profile_photo]]' else '' end,
    'company_name', coalesce(v_c ->> 'name', 'Belfast Mini Mills'),
    'company_phone', coalesce(v_c ->> 'phone', ''),
    'company_email', coalesce(v_c ->> 'email', ''),
    'company_website', coalesce(v_c ->> 'website', ''),
    'company_address', coalesce(v_c ->> 'address', ''));
end;
$$;

-- The signed-in person's own values (email previews and filling templates in the app).
create or replace function public.my_placeholder_values()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select case when public.is_allowed_user()
              then public.profile_placeholders(public.current_user_email())
                   || jsonb_build_object('photo', (select p.photo_thumb from public.user_profiles p where p.user_email = public.current_user_email()))
              else '{}'::jsonb end;
$$;

-- Signatures: the same values (the profile first, then the 0064 fields).
create or replace function public.email_signature_fill(p_html text, p_email text)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_out  text := coalesce(p_html, '');
  k      text;
  v      text;
begin
  for k, v in select * from jsonb_each_text(public.profile_placeholders(p_email)) loop
    v_out := replace(v_out, '{' || k || '}',
      replace(replace(replace(replace(coalesce(v, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), '"', '&quot;'));
  end loop;
  -- A line left empty by a missing value (for example no phone) disappears.
  v_out := regexp_replace(v_out, '<p>\s*(<br\s*/?>)?\s*</p>', '', 'g');
  return v_out;
end;
$$;

-- For the send-email Edge Function (service role only): the signature in use,
-- plus the person's photo and placeholder values (for the message itself).
create or replace function public.email_signature_for(p_email text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select public.email_signature_resolve(p_email)
         || jsonb_build_object('photo', (select p.photo_thumb from public.user_profiles p where p.user_email = lower(p_email)),
                               'profile', public.profile_placeholders(p_email));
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
