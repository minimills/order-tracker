-- 0060 File and photo storage in Cloudflare R2.
--
-- The files themselves live in a private Cloudflare R2 bucket (10 GB free),
-- never in Supabase. This database keeps only each file's details: name,
-- size, type, who uploaded it and which record it belongs to.
--
-- How a file travels:
--   1. The app shrinks photos in the browser, then asks the Edge Function
--      "files" (action begin). The function calls file_begin_upload() AS THE
--      PERSON: it checks their permission for that record, the size limit and
--      the free storage limit, and records the file as 'pending'.
--   2. The function hands back a signed upload link (15 minutes) and the
--      browser sends the file straight to R2 (progress bar).
--   3. The function checks the file arrived (its real size) and calls
--      file_finish_upload(): the file becomes 'ready'.
--   4. Showing or downloading: the function asks file_links_check() which
--      files the person may see, then signs 5-minute links for those only.
--
-- Records that can hold files (record_type → permission):
--   checklist_item  final check item          checklist.photos
--   checklist       whole final check         checklist.photos
--   board_card      card on a board           boards.card.attachments + board access
--   service_order   Service / Training order  service.photos (+ service)
--   service_call    service call              service.photos (+ service.calls)
--   machine         machine page              machines.documents
--   refurb_job      refurbishment             refurb.photos
-- New places (crate plans, contacts, prototyping …) = a value in the check
-- below, a branch in file_access(), a key in the catalog, and <FilesPanel>.
--
-- Sections:
--   1. Settings
--   2. The files table
--   3. Who may see / add files
--   4. Upload, finish, cancel, archive
--   5. Links, usage and the admin page
--   6. Access lockdown

-- ===========================================================================
-- 1. Settings: app_settings key 'files' (Admin → File Storage)
-- ===========================================================================
create or replace function public.file_settings()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
      'max_file_mb', 25,
      'photo_long_side', 1600,
      'photo_target_kb', 300,
      'free_limit_gb', 10,
      'warn_percent', 80,
      'stop_at_limit', true)
    || coalesce((select value from public.app_settings where key = 'files' and jsonb_typeof(value) = 'object'), '{}'::jsonb);
$$;

create or replace function public.set_file_settings(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb := public.file_settings();
  v_new jsonb;
begin
  perform public.require_admin_area('files');
  v_new := jsonb_build_object(
    'max_file_mb', coalesce((p ->> 'max_file_mb')::numeric, (v_old ->> 'max_file_mb')::numeric),
    'photo_long_side', coalesce((p ->> 'photo_long_side')::int, (v_old ->> 'photo_long_side')::int),
    'photo_target_kb', coalesce((p ->> 'photo_target_kb')::int, (v_old ->> 'photo_target_kb')::int),
    'free_limit_gb', coalesce((p ->> 'free_limit_gb')::numeric, (v_old ->> 'free_limit_gb')::numeric),
    'warn_percent', coalesce((p ->> 'warn_percent')::int, (v_old ->> 'warn_percent')::int),
    'stop_at_limit', coalesce((p ->> 'stop_at_limit')::boolean, (v_old ->> 'stop_at_limit')::boolean));
  if (v_new ->> 'max_file_mb')::numeric not between 1 and 500 then
    raise exception 'The largest file size must be between 1 and 500 MB.' using errcode = '22023';
  end if;
  if (v_new ->> 'photo_long_side')::int not between 640 and 4096 then
    raise exception 'The photo size must be between 640 and 4096 pixels.' using errcode = '22023';
  end if;
  if (v_new ->> 'photo_target_kb')::int not between 50 and 3000 then
    raise exception 'The photo file size must be between 50 and 3000 KB.' using errcode = '22023';
  end if;
  if (v_new ->> 'free_limit_gb')::numeric not between 0.1 and 10000 then
    raise exception 'The storage limit must be between 0.1 and 10000 GB.' using errcode = '22023';
  end if;
  if (v_new ->> 'warn_percent')::int not between 10 and 99 then
    raise exception 'The warning level must be between 10 and 99 percent.' using errcode = '22023';
  end if;
  insert into public.app_settings (key, value) values ('files', v_new)
    on conflict (key) do update set value = excluded.value;
  perform public.log_admin_action('app_settings', 'files', null, jsonb_build_object('old', v_old, 'new', v_new));
  return v_new;
end;
$$;

-- ===========================================================================
-- 2. The files table (details only; the file itself is in R2)
-- ===========================================================================
create table public.files (
  id               uuid primary key default gen_random_uuid(),
  record_type      text not null check (record_type in
                     ('checklist_item', 'checklist', 'board_card', 'service_order', 'service_call', 'machine', 'refurb_job')),
  record_id        uuid not null,
  -- Optional extra place inside the record: a machine (service log), and a
  -- short tag (the day of a service log entry, "Assembly – Before" …).
  machine_id       uuid references public.order_machines (id) on delete set null,
  tag              text check (tag is null or char_length(tag) <= 120),
  name             text not null check (char_length(name) between 1 and 255),
  content_type     text not null default 'application/octet-stream' check (char_length(content_type) <= 200),
  size_bytes       bigint not null check (size_bytes >= 0),
  original_size    bigint,
  is_photo         boolean not null default false,
  width            integer,
  height           integer,
  storage_key      text not null unique,
  status           text not null default 'pending' check (status in ('pending', 'ready', 'deleted')),
  uploaded_by      text references public.allowed_users (email) on update cascade on delete set null,
  uploaded_by_name text,
  created_at       timestamptz not null default now(),
  ready_at         timestamptz,
  archived         boolean not null default false,
  archived_at      timestamptz,
  archived_by      text,
  deleted_at       timestamptz,
  deleted_by       text
);
create index files_record_idx on public.files (record_type, record_id) where status = 'ready';
create index files_status_idx on public.files (status, created_at);
create index files_uploader_idx on public.files (uploaded_by, created_at);

alter table public.files enable row level security;
-- No insert / update / delete policies: every change goes through the functions below.
grant select on public.files to authenticated;

-- ===========================================================================
-- 3. Who may see (1) or add / archive (2) files of a record
-- ===========================================================================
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
      -- A signed final check is locked: no new photos until it is unlocked.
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
  end if;

  return v_level;
end;
$$;

-- Reading: only ready files of records the person may see.
create policy files_read on public.files
  for select to authenticated
  using (status = 'ready' and public.file_access(record_type, record_id) >= 1);

-- ===========================================================================
-- 4. Upload, finish, cancel, archive (called by the Edge Function as the person)
-- ===========================================================================
-- Bytes counted against the free limit: ready files (archived ones too: they
-- are still stored) and uploads started in the last day.
create or replace function public.file_bytes_stored()
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(size_bytes), 0)::bigint from public.files
   where status = 'ready' or (status = 'pending' and created_at > now() - interval '1 day');
$$;

create or replace function public.file_begin_upload(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_set jsonb := public.file_settings();
  v_type text := p ->> 'record_type';
  v_record uuid := nullif(p ->> 'record_id', '')::uuid;
  v_name text := left(btrim(coalesce(p ->> 'name', '')), 255);
  v_size bigint := coalesce((p ->> 'size')::bigint, 0);
  v_ctype text := left(coalesce(nullif(btrim(p ->> 'content_type'), ''), 'application/octet-stream'), 200);
  v_machine uuid := nullif(p ->> 'machine_id', '')::uuid;
  v_id uuid := gen_random_uuid();
  v_safe text;
  v_key text;
  v_limit bigint;
begin
  if public.file_access(v_type, v_record) < 2 then
    raise exception 'You do not have permission to add files here. Contact an administrator if you need access.'
      using errcode = '42501';
  end if;
  if v_name = '' then
    raise exception 'The file has no name.' using errcode = '22023';
  end if;
  if v_size <= 0 then
    raise exception 'The file “%” is empty.', v_name using errcode = '22023';
  end if;
  if v_size > (v_set ->> 'max_file_mb')::numeric * 1024 * 1024 then
    raise exception 'The file “%” is larger than % MB, the largest size allowed. Make it smaller, or ask an administrator to raise the limit (Admin → File Storage).',
      v_name, v_set ->> 'max_file_mb' using errcode = '22023';
  end if;
  v_limit := ((v_set ->> 'free_limit_gb')::numeric * 1024 * 1024 * 1024)::bigint;
  if coalesce((v_set ->> 'stop_at_limit')::boolean, true) and public.file_bytes_stored() + v_size > v_limit then
    raise exception 'File storage is full (the free limit of % GB is reached). Ask an administrator to archive and permanently delete old files in Admin → File Storage.',
      v_set ->> 'free_limit_gb' using errcode = '53100';
  end if;
  if (select count(*) from public.files f
       where f.uploaded_by = public.current_user_email() and f.created_at > now() - interval '1 hour') >= 300 then
    raise exception 'Too many files were added in the last hour. Wait a while and try again.' using errcode = '54000';
  end if;
  if v_machine is not null and not exists (select 1 from public.order_machines m where m.id = v_machine) then
    v_machine := null;
  end if;

  -- Storage path: <record type>/<record id>/<file id>/<safe name>
  v_safe := regexp_replace(v_name, '[^A-Za-z0-9._-]+', '-', 'g');
  v_safe := left(btrim(v_safe, '-.'), 100);
  if v_safe = '' then v_safe := 'file'; end if;
  v_key := v_type || '/' || v_record || '/' || v_id || '/' || v_safe;

  insert into public.files (id, record_type, record_id, machine_id, tag, name, content_type, size_bytes, original_size,
                            is_photo, width, height, storage_key, status, uploaded_by, uploaded_by_name)
  values (v_id, v_type, v_record, v_machine, nullif(left(btrim(coalesce(p ->> 'tag', '')), 120), ''), v_name, v_ctype, v_size,
          nullif(p ->> 'original_size', '')::bigint, coalesce((p ->> 'is_photo')::boolean, false),
          nullif(p ->> 'width', '')::int, nullif(p ->> 'height', '')::int, v_key, 'pending',
          public.current_user_email(), public.current_user_name());

  return jsonb_build_object('id', v_id, 'storage_key', v_key);
end;
$$;

-- Details of one's own unfinished upload (the Edge Function checks it arrived).
create or replace function public.file_pending(p_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('id', f.id, 'storage_key', f.storage_key, 'size', f.size_bytes, 'name', f.name)
    from public.files f
   where f.id = p_id and f.status = 'pending' and f.uploaded_by = public.current_user_email();
$$;

create or replace function public.file_finish_upload(p_id uuid, p_size bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.files;
begin
  update public.files set status = 'ready', ready_at = now(), size_bytes = greatest(coalesce(p_size, size_bytes), 0)
   where id = p_id and status = 'pending' and uploaded_by = public.current_user_email()
  returning * into v_row;
  if not found then
    raise exception 'This upload was not found. Add the file again.' using errcode = 'P0002';
  end if;
  return to_jsonb(v_row);
end;
$$;

create or replace function public.file_cancel_upload(p_id uuid)
returns void
language sql
security definer
set search_path = public
as $$
  update public.files set status = 'deleted', deleted_at = now(), deleted_by = public.current_user_email()
   where id = p_id and status = 'pending' and uploaded_by = public.current_user_email();
$$;

-- Archive / restore: the person who added it, or anyone who may add files there.
create or replace function public.archive_file(p_id uuid, p_archived boolean default true)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.files;
begin
  select * into v_row from public.files where id = p_id and status = 'ready';
  if not found or public.file_access(v_row.record_type, v_row.record_id) < 1 then
    raise exception 'This file was not found.' using errcode = 'P0002';
  end if;
  if not (public.file_access(v_row.record_type, v_row.record_id) >= 2
          or (v_row.uploaded_by = public.current_user_email() and public.file_access(v_row.record_type, v_row.record_id) >= 1)
          or public.can_admin('files')) then
    raise exception 'You do not have permission to archive this file.' using errcode = '42501';
  end if;
  update public.files
     set archived = coalesce(p_archived, true),
         archived_at = case when coalesce(p_archived, true) then now() end,
         archived_by = case when coalesce(p_archived, true) then public.current_user_name() end
   where id = p_id;
end;
$$;

-- ===========================================================================
-- 5. Links, usage and the admin page
-- ===========================================================================
-- Which of these files the person may open (the Edge Function signs only these).
create or replace function public.file_links_check(p_ids uuid[])
returns table (id uuid, storage_key text, name text, content_type text, is_photo boolean)
language sql
stable
security definer
set search_path = public
as $$
  select f.id, f.storage_key, f.name, f.content_type, f.is_photo
    from public.files f
   where f.id = any (coalesce(p_ids, '{}'::uuid[]))
     and f.status = 'ready'
     and public.file_access(f.record_type, f.record_id) >= 1
   limit 200;
$$;

-- Storage used against the free limit (System Status, Admin → File Storage).
create or replace function public.file_storage_usage()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_set jsonb := public.file_settings();
  v_limit bigint := ((v_set ->> 'free_limit_gb')::numeric * 1024 * 1024 * 1024)::bigint;
  v_used bigint := public.file_bytes_stored();
begin
  if not (public.can_admin('status') or public.can_admin('files')) then
    raise exception 'You do not have permission to see the storage used.' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'used_bytes', v_used,
    'limit_bytes', v_limit,
    'percent', case when v_limit > 0 then round(v_used * 100.0 / v_limit, 1) else 0 end,
    'warn_percent', (v_set ->> 'warn_percent')::int,
    'stop_at_limit', (v_set ->> 'stop_at_limit')::boolean,
    'files', (select count(*) from public.files where status = 'ready'),
    'photos', (select count(*) from public.files where status = 'ready' and is_photo),
    'archived_files', (select count(*) from public.files where status = 'ready' and archived),
    'archived_bytes', (select coalesce(sum(size_bytes), 0) from public.files where status = 'ready' and archived),
    'pending_stale', (select count(*) from public.files where status = 'pending' and created_at < now() - interval '1 day'),
    'uploads_this_month', (select count(*) from public.files
                            where created_at >= date_trunc('month', now() at time zone 'America/Halifax') at time zone 'America/Halifax'),
    'by_type', coalesce((select jsonb_object_agg(record_type, jsonb_build_object('files', n, 'bytes', b))
                           from (select record_type, count(*) n, sum(size_bytes) b from public.files
                                  where status = 'ready' group by record_type) t), '{}'::jsonb),
    'last_upload_at', (select max(ready_at) from public.files where status = 'ready'));
end;
$$;

-- Admin → File Storage: archived files, or the largest files.
create or replace function public.admin_file_list(p jsonb default '{}'::jsonb)
returns table (id uuid, record_type text, record_id uuid, name text, content_type text, size_bytes bigint, is_photo boolean,
               uploaded_by_name text, created_at timestamptz, archived boolean, archived_at timestamptz, archived_by text)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('files');
  return query
    select f.id, f.record_type, f.record_id, f.name, f.content_type, f.size_bytes, f.is_photo,
           f.uploaded_by_name, f.created_at, f.archived, f.archived_at, f.archived_by
      from public.files f
     where f.status = 'ready'
       and (coalesce(p ->> 'show', 'archived') <> 'archived' or f.archived)
       and (coalesce(p ->> 'q', '') = '' or f.name ilike '%' || (p ->> 'q') || '%' or f.uploaded_by_name ilike '%' || (p ->> 'q') || '%')
     order by case when coalesce(p ->> 'show', 'archived') = 'largest' then f.size_bytes end desc nulls last,
              f.archived_at desc nulls last, f.created_at desc
     limit 500;
end;
$$;

-- Permanent delete, step 1: the storage key of an archived file (or an
-- upload that never finished), checked; the Edge Function deletes it in R2.
create or replace function public.admin_file_for_purge(p_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_key text;
begin
  perform public.require_admin_area('files');
  select f.storage_key into v_key from public.files f
   where f.id = p_id
     and ((f.status = 'ready' and f.archived) or (f.status = 'pending' and f.created_at < now() - interval '1 day'));
  if v_key is null then
    raise exception 'Only archived files can be permanently deleted. Archive the file first.' using errcode = '22023';
  end if;
  return v_key;
end;
$$;

-- Step 2: after R2 deleted it.
create or replace function public.admin_file_purged(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.files;
begin
  perform public.require_admin_area('files');
  update public.files set status = 'deleted', deleted_at = now(), deleted_by = public.current_user_email()
   where id = p_id and status <> 'deleted'
  returning * into v_row;
  if found and v_row.ready_at is not null then
    perform public.log_admin_action('files', p_id::text, null,
      jsonb_build_object('permanently_deleted', v_row.name, 'size', v_row.size_bytes, 'record_type', v_row.record_type));
  end if;
end;
$$;

-- Uploads that never finished (older than a day): cleaned up from Admin → File Storage.
create or replace function public.admin_stale_uploads()
returns table (id uuid, storage_key text)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('files');
  return query select f.id, f.storage_key from public.files f
                where f.status = 'pending' and f.created_at < now() - interval '1 day'
                order by f.created_at limit 200;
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
-- for the person asking and return no file details); every change to files
-- goes through the functions above.
