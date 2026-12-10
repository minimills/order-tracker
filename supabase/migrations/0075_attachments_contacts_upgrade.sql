-- 0075: attachments (chat, notices, events, emails) and contacts upgrade.
--
-- 1. Chat attachments: files of record type 'chat_conversation' (members
--    only), linked to the message that sent them (chat_messages.files).
-- 2. Notice and event attachments: record types 'notice' and
--    'company_event' (only their audience sees them).
-- 3. Email attachments: limit (app_settings.files.email_attach_mb) and the
--    names in the email log (email_log.attachment_names).
-- 4. Contacts: first / last name, "shipping address same as billing",
--    owner, machine count, contact type changes (one or many), saved
--    favourite filters, import that sets the type from the file.
-- 5. check_field_permissions: the new contact columns, and the 0050 crating
--    key that 0061 left out.
-- 6. Access lockdown.

-- ===========================================================================
-- 1. Files: new record types and who may see / add them
-- ===========================================================================
alter table public.files drop constraint if exists files_record_type_check;
alter table public.files add constraint files_record_type_check check (record_type in
  ('checklist_item', 'checklist', 'board_card', 'service_order', 'service_call', 'machine', 'refurb_job', 'contact',
   'crate_plan', 'crate_plan_template', 'proto_project', 'proto_material', 'proto_log_entry', 'profile', 'customer_update',
   'build_checklist_item', 'build_checklist', 'board_checklist_item', 'board_checklist',
   'chat_conversation', 'notice', 'company_event'));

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
  -- 0075 Chat: files sent in a conversation. Only its members see them (no
  -- admin exception); members who may write in it add them.
  elsif p_type = 'chat_conversation' then
    if not exists (select 1 from public.chat_conversations c where c.id = p_id) then return 0; end if;
    if public.chat_is_member(p_id) and public.has_perm('chat.attachments', 'view') then
      v_level := case when public.has_perm('chat.attachments', 'edit') and public.chat_can_post(p_id) then 2 else 1 end;
    end if;
  -- 0075 Notice Board: attachments of a notice / an event follow who may see
  -- it; the poster / organizer (or notices.manage) adds them.
  elsif p_type = 'notice' then
    if not exists (select 1 from public.notices n where n.id = p_id) then return 0; end if;
    if public.has_perm('notices.attachments', 'view') and public.notice_visible(p_id) then
      v_level := case when public.has_perm('notices.attachments', 'edit') and public.notice_can_manage(p_id) then 2 else 1 end;
    end if;
  elsif p_type = 'company_event' then
    if not exists (select 1 from public.company_events e where e.id = p_id) then return 0; end if;
    if public.has_perm('notices.attachments', 'view') and public.event_visible(p_id) then
      v_level := case when public.has_perm('notices.attachments', 'edit') and public.event_can_manage(p_id) then 2 else 1 end;
    end if;
  end if;

  return v_level;
end;
$$;

-- Archiving a chat file: only the person who sent it (or Admin → File Storage).
create or replace function public.archive_file(p_id uuid, p_archived boolean default true)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.files;
  v_level integer;
begin
  select * into v_row from public.files where id = p_id and status = 'ready';
  v_level := case when found then public.file_access(v_row.record_type, v_row.record_id) else 0 end;
  if v_row.id is null or v_level < 1 then
    raise exception 'This file was not found.' using errcode = 'P0002';
  end if;
  if v_row.record_type = 'chat_conversation' then
    if not (v_row.uploaded_by = public.current_user_email() or public.can_admin('files')) then
      raise exception 'Only the person who sent this file can archive it.' using errcode = '42501';
    end if;
  elsif not (v_level >= 2 or v_row.uploaded_by = public.current_user_email() or public.can_admin('files')) then
    raise exception 'You do not have permission to archive this file.' using errcode = '42501';
  end if;
  update public.files
     set archived = coalesce(p_archived, true),
         archived_at = case when coalesce(p_archived, true) then now() end,
         archived_by = case when coalesce(p_archived, true) then public.current_user_name() end
   where id = p_id;
end;
$$;

-- Admin → File Storage never shows the names of chat files (chat is private).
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
    select f.id, f.record_type, f.record_id,
           case when f.record_type = 'chat_conversation' then 'Chat attachment' else f.name end,
           f.content_type, f.size_bytes, f.is_photo,
           f.uploaded_by_name, f.created_at, f.archived, f.archived_at, f.archived_by
      from public.files f
     where f.status = 'ready'
       and (coalesce(p ->> 'show', 'archived') <> 'archived' or f.archived)
       and (coalesce(p ->> 'q', '') = ''
            or (f.record_type <> 'chat_conversation' and f.name ilike '%' || (p ->> 'q') || '%')
            or f.uploaded_by_name ilike '%' || (p ->> 'q') || '%')
     order by case when coalesce(p ->> 'show', 'archived') = 'largest' then f.size_bytes end desc nulls last,
              f.archived_at desc nulls last, f.created_at desc
     limit 500;
end;
$$;

-- Email attachments: the largest total an email may carry (Admin → File Storage).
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
      'stop_at_limit', true,
      'email_attach_mb', 15)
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
    'stop_at_limit', coalesce((p ->> 'stop_at_limit')::boolean, (v_old ->> 'stop_at_limit')::boolean),
    'email_attach_mb', coalesce((p ->> 'email_attach_mb')::numeric, (v_old ->> 'email_attach_mb')::numeric));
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
  if (v_new ->> 'email_attach_mb')::numeric not between 1 and 25 then
    raise exception 'The largest total for email attachments must be between 1 and 25 MB (most mail servers refuse more).' using errcode = '22023';
  end if;
  insert into public.app_settings (key, value) values ('files', v_new)
    on conflict (key) do update set value = excluded.value;
  perform public.log_admin_action('app_settings', 'files', null, jsonb_build_object('old', v_old, 'new', v_new));
  return v_new;
end;
$$;

-- The names of the files attached to an email (the files themselves are not kept).
alter table public.email_log add column if not exists attachment_names text[] not null default '{}';

-- ===========================================================================
-- 2. Chat attachments
-- ===========================================================================
alter table public.chat_messages add column if not exists files uuid[] not null default '{}';

drop function if exists public.post_chat_message(uuid, text, uuid, jsonb);
create or replace function public.post_chat_message(p_conv uuid, p_body text, p_reply_to uuid default null,
                                                    p_mentions jsonb default '[]'::jsonb, p_files uuid[] default '{}')
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me    text := public.current_user_email();
  v_name  text := public.current_user_name();
  v_text  text := public.chat_plain(coalesce(p_body, ''));
  v_ments jsonb := public.chat_clean_mentions(p_mentions);
  v_files uuid[] := coalesce((select array_agg(distinct f) from unnest(coalesce(p_files, '{}'::uuid[])) f where f is not null), '{}');
  v_names text;
  v_id    uuid;
  v_m     record;
  v_hit   boolean;
  v_kind  text := (select kind from public.chat_conversations where id = p_conv);
  v_conv_name text := (select name from public.chat_conversations where id = p_conv);
  v_preview text;
begin
  if not public.chat_can_post(p_conv) then
    raise exception 'You cannot write in this conversation.' using errcode = '42501';
  end if;
  if cardinality(v_files) > 0 then
    perform public.require_perm('chat.attachments', 'edit');
    if cardinality(v_files) > 10 then
      raise exception 'Send at most 10 files in one message.' using errcode = '22023';
    end if;
    -- Only files this person just added to this conversation, not sent before.
    if exists (select 1 from unnest(v_files) f
                where not exists (select 1 from public.files x
                                   where x.id = f and x.record_type = 'chat_conversation' and x.record_id = p_conv
                                     and x.uploaded_by = v_me and x.status = 'ready' and not x.archived)
                   or exists (select 1 from public.chat_messages m where f = any (m.files))) then
      raise exception 'A file could not be attached. Add it again, then send.' using errcode = '22023';
    end if;
    select string_agg(x.name, ', ' order by x.name) into v_names from public.files x where x.id = any (v_files);
  end if;
  if v_text = '' and cardinality(v_files) = 0 then raise exception 'Type a message first.'; end if;
  if length(coalesce(p_body, '')) > 20000 then raise exception 'The message is too long.'; end if;
  if p_reply_to is not null and not exists (select 1 from public.chat_messages where id = p_reply_to and conversation_id = p_conv) then
    raise exception 'The message you replied to is not in this conversation.';
  end if;
  insert into public.chat_messages (conversation_id, author_email, author_name, body, body_text, reply_to, mentions, links, files)
  values (p_conv, v_me, v_name, coalesce(p_body, ''),
          btrim(v_text || case when v_names is not null then case when v_text = '' then '' else E'\n' end || 'Attached: ' || v_names else '' end),
          p_reply_to, v_ments, public.chat_find_links(v_text), v_files)
  returning id into v_id;
  update public.chat_conversations set last_message_at = now() where id = p_conv;
  update public.chat_members set last_read_at = now() where conversation_id = p_conv and user_email = v_me;

  v_preview := case when v_text <> '' then left(v_text, 160)
                    when cardinality(v_files) = 1 then 'sent a file: ' || v_names
                    else 'sent ' || cardinality(v_files) || ' files' end;
  -- Notify the other members (by their choice for this conversation).
  for v_m in select user_email, notify from public.chat_members where conversation_id = p_conv and not removed and user_email <> v_me loop
    continue when v_m.notify = 'mute';
    v_hit := public.chat_mentions_person(v_ments, v_m.user_email);
    continue when v_m.notify = 'mentions' and not v_hit;
    insert into public.notifications (user_email, kind, title, body, link, dedupe_key)
    values (v_m.user_email, case when v_hit then 'chat_mention' else 'chat_message' end,
            case when v_kind = 'direct' then case when v_hit then v_name || ' mentioned you' else v_name end
                 when v_hit then v_name || ' mentioned you in ' || coalesce(v_conv_name, 'a conversation')
                 else coalesce(v_conv_name, 'Chat') end,
            v_name || ': ' || v_preview,
            '/chat/' || p_conv || '?m=' || v_id, 'chat:' || v_id)
    on conflict do nothing;
  end loop;
  return v_id;
end;
$$;

-- A message with files and no text may be edited without adding text.
create or replace function public.edit_chat_message(p_id uuid, p_body text, p_mentions jsonb default '[]'::jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_msg  public.chat_messages%rowtype;
  v_text text := public.chat_plain(coalesce(p_body, ''));
  v_names text;
begin
  select * into v_msg from public.chat_messages where id = p_id;
  if v_msg.id is null or v_msg.author_email is distinct from public.current_user_email() or v_msg.deleted_at is not null then
    raise exception 'You can only change your own messages.' using errcode = '42501';
  end if;
  if not public.chat_can_post(v_msg.conversation_id) then raise exception 'You cannot write in this conversation.' using errcode = '42501'; end if;
  if v_text = '' and cardinality(v_msg.files) = 0 then raise exception 'Type a message first, or delete it.'; end if;
  select string_agg(x.name, ', ' order by x.name) into v_names from public.files x where x.id = any (v_msg.files);
  update public.chat_messages
     set body = coalesce(p_body, ''),
         body_text = btrim(v_text || case when v_names is not null then case when v_text = '' then '' else E'\n' end || 'Attached: ' || v_names else '' end),
         mentions = public.chat_clean_mentions(p_mentions),
         links = public.chat_find_links(v_text), edited_at = now()
   where id = p_id;
end;
$$;

-- Deleting or unsending a message archives the files it sent.
create or replace function public.chat_messages_files_gone()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    update public.files set archived = true, archived_at = now(), archived_by = coalesce(public.current_user_name(), 'Chat')
     where id = any (old.files) and not archived;
    return old;
  end if;
  if new.deleted_at is not null and old.deleted_at is null and cardinality(old.files) > 0 then
    update public.files set archived = true, archived_at = now(), archived_by = coalesce(public.current_user_name(), 'Chat')
     where id = any (old.files) and not archived;
    new.files := '{}';
  end if;
  return new;
end;
$$;
drop trigger if exists chat_messages_files_gone on public.chat_messages;
create trigger chat_messages_files_gone before update of deleted_at on public.chat_messages
  for each row execute function public.chat_messages_files_gone();
drop trigger if exists chat_messages_files_deleted on public.chat_messages;
create trigger chat_messages_files_deleted after delete on public.chat_messages
  for each row execute function public.chat_messages_files_gone();

-- ===========================================================================
-- 3. Contacts: first / last name, shipping same as billing, owner
-- ===========================================================================
alter table public.customers
  add column if not exists first_name    text check (first_name is null or char_length(first_name) <= 100),
  add column if not exists last_name     text check (last_name is null or char_length(last_name) <= 100),
  add column if not exists shipping_same boolean not null default false,
  add column if not exists owner_email   text references public.allowed_users (email) on update cascade on delete set null;
create index if not exists customers_owner_idx on public.customers (owner_email);
grant select (first_name, last_name, shipping_same, owner_email) on public.customers to authenticated;

-- Fills and checks a contact before it is saved (0061 + 0075: first / last
-- name, the type switch, shipping same as billing, the owner).
create or replace function public.customers_contact_fill()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_parent public.customers;
  t text;
  v_first text;
begin
  -- A person's name is made from the first and last name when they are given.
  if not new.is_company and (nullif(btrim(new.first_name), '') is not null or nullif(btrim(new.last_name), '') is not null)
     and (tg_op = 'INSERT' or new.first_name is distinct from old.first_name or new.last_name is distinct from old.last_name) then
    new.name := btrim(coalesce(btrim(new.first_name), '') || ' ' || coalesce(btrim(new.last_name), ''));
  end if;
  new.first_name := nullif(btrim(new.first_name), '');
  new.last_name := nullif(btrim(new.last_name), '');
  new.name := btrim(new.name);
  if new.name = '' then
    raise exception 'Enter a name.' using errcode = '22023';
  end if;
  -- Changing the type: a company has no first / last name, job title or company of its own;
  -- a company can only become a person once nobody is linked to it any more.
  if new.is_company then
    new.first_name := null;
    new.last_name := null;
  end if;
  if tg_op = 'UPDATE' and new.is_company and not old.is_company then
    new.job_title := null;
    new.parent_id := null;
  end if;
  if tg_op = 'UPDATE' and old.is_company and not new.is_company
     and exists (select 1 from public.customers k where k.parent_id = new.id) then
    raise exception '“%” still has people linked to it. Choose what to do with them first.', new.name
      using errcode = '22023', hint = 'people_linked';
  end if;
  -- Emails: lower case, no blanks, no repeats.
  new.emails := coalesce((select array_agg(distinct e) from (select lower(btrim(x)) e from unnest(coalesce(new.emails, '{}')) x) s where e <> ''), '{}');
  for t in select unnest(new.emails) loop
    if t !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
      raise exception '“%” is not a complete email address.', t using errcode = '22023';
    end if;
  end loop;
  -- Phones: the list and the older single `phone` column stay in step.
  new.phones := coalesce((select jsonb_agg(jsonb_build_object('label', coalesce(nullif(btrim(p ->> 'label'), ''), 'Phone'), 'number', btrim(p ->> 'number')))
                            from jsonb_array_elements(coalesce(new.phones, '[]'::jsonb)) p
                           where nullif(btrim(p ->> 'number'), '') is not null), '[]'::jsonb);
  v_first := new.phones -> 0 ->> 'number';
  if tg_op = 'INSERT' then
    if v_first is null and nullif(btrim(new.phone), '') is not null then
      new.phones := jsonb_build_array(jsonb_build_object('label', 'Phone', 'number', btrim(new.phone)));
    else
      new.phone := v_first;
    end if;
  elsif new.phones is distinct from old.phones then
    new.phone := v_first;
  elsif new.phone is distinct from old.phone then
    if nullif(btrim(new.phone), '') is null then
      new.phones := new.phones - 0;
    elsif jsonb_array_length(new.phones) = 0 then
      new.phones := jsonb_build_array(jsonb_build_object('label', 'Phone', 'number', btrim(new.phone)));
    else
      new.phones := jsonb_set(new.phones, '{0,number}', to_jsonb(btrim(new.phone)));
    end if;
  end if;
  -- Addresses: only billing / shipping / site; "same as billing" keeps the shipping copy in step.
  if exists (select 1 from jsonb_object_keys(coalesce(new.addresses, '{}'::jsonb)) k where k not in ('billing', 'shipping', 'site')) then
    raise exception 'Addresses can only be billing, shipping or site.' using errcode = '22023';
  end if;
  if new.shipping_same then
    if new.addresses ? 'billing' then
      new.addresses := jsonb_set(coalesce(new.addresses, '{}'::jsonb), '{shipping}', new.addresses -> 'billing');
    else
      new.addresses := coalesce(new.addresses, '{}'::jsonb) - 'shipping';
    end if;
  end if;
  -- The company a person belongs to.
  if new.parent_id is not null then
    if new.parent_id = new.id then
      raise exception 'A contact cannot belong to itself.' using errcode = '22023';
    end if;
    select * into v_parent from public.customers where id = new.parent_id;
    if not v_parent.is_company then
      raise exception '“%” is not a company. Only companies can have people.', v_parent.name using errcode = '22023';
    end if;
    if v_parent.parent_id = new.id then
      raise exception 'Two companies cannot belong to each other.' using errcode = '22023';
    end if;
    if not new.is_company then
      new.company := v_parent.name;
    end if;
  end if;
  if new.is_company then
    new.company := null;
  end if;
  -- Dropdown values (Admin → Dropdown Lists).
  new.tax_region := nullif(btrim(new.tax_region), '');
  new.language := nullif(btrim(new.language), '');
  if new.tax_region is not null and (tg_op = 'INSERT' or new.tax_region is distinct from old.tax_region)
     and not exists (select 1 from public.option_lists where list_name = 'tax_region' and value = new.tax_region and not archived) then
    raise exception '“%” is not in the tax region list (Admin → Dropdown Lists).', new.tax_region using errcode = '22023';
  end if;
  if new.language is not null and (tg_op = 'INSERT' or new.language is distinct from old.language)
     and not exists (select 1 from public.option_lists where list_name = 'contact_language' and value = new.language and not archived) then
    raise exception '“%” is not in the language list (Admin → Dropdown Lists).', new.language using errcode = '22023';
  end if;
  new.tags := coalesce((select array_agg(distinct btrim(x)) from unnest(coalesce(new.tags, '{}')) x where btrim(x) <> ''), '{}');
  for t in select unnest(new.tags) loop
    if (tg_op = 'INSERT' or not t = any (coalesce(old.tags, '{}')))
       and not exists (select 1 from public.option_lists where list_name = 'contact_tag' and value = t and not archived) then
      raise exception 'The tag “%” is not in the tag list (Admin → Dropdown Lists).', t using errcode = '22023';
    end if;
  end loop;
  if tg_op = 'INSERT' then
    new.created_by := coalesce(new.created_by, public.current_user_email());
    new.created_by_name := coalesce(new.created_by_name, case when public.current_user_email() is not null then public.current_user_name() end);
    -- The owner is the person who adds the contact, unless one is chosen.
    if new.owner_email is null and exists (select 1 from public.allowed_users a where a.email = new.created_by) then
      new.owner_email := new.created_by;
    end if;
  end if;
  return new;
end;
$$;

-- Older contacts: the owner is the person who added them (when they still have a login).
do $$
begin
  perform set_config('app.system_change', 'on', true);
  update public.customers c set owner_email = c.created_by
   where c.owner_email is null and c.created_by is not null
     and exists (select 1 from public.allowed_users a where a.email = c.created_by);
  perform set_config('app.system_change', '', true);
end;
$$;

-- Who may change which field (0061 + the 0050 crating key that 0061 left out + 0075 contact fields).
create or replace function public.check_field_permissions()
returns trigger
language plpgsql
as $$
declare
  v_map  jsonb;
  v_skip text[] := array['updated_at', 'created_at', 'archived_at', 'archived_by', 'order_code',
                          'checklist_done_at', 'checklist_done_by', 'original_ship_date',
                          'created_by', 'created_by_name'];
  v_old  jsonb;
  v_new  jsonb;
  k      text;
  v_key  text;
begin
  if public.is_admin() or public.is_service_caller() or public.is_system_change()
     or public.can_admin('records') or public.can_admin('import') then
    return new;
  end if;

  if tg_table_name = 'orders' then
    v_map := jsonb_build_object(
      'expected_ship_date', 'order.field.expected_ship_date',
      'actual_ship_date',   'order.field.actual_ship_date',
      'voltage',            'order.field.voltage',
      'delivery_equipment', 'order.field.delivery_equipment',
      'freight_type',       'order.field.freight_type',
      'notes',              'order.field.notes',
      'currency',           'order.field.currency',
      'order_total',        'order.field.order_total',
      'split_number',       'orders.new',
      'training_needed',    'order.field.training_needed',
      'training_days',      'order.field.training_days',
      'travel_days',        'order.field.travel_days',
      'technician_email',   'order.field.technician',
      'service_start',      'order.field.service_dates',
      'service_end',        'order.field.service_dates',
      'quote_number',       'order.field.quote_number',
      'invoice_number',     'order.field.invoice_number',
      'crating',            'order.field.crating');
  elsif tg_table_name = 'order_machines' then
    v_map := jsonb_build_object('ready', 'order.machines.built', 'needs_crate', 'order.machines.crate_flag');
  elsif tg_table_name = 'customers' then
    v_map := jsonb_build_object(
      'emails', 'customer.contact', 'phone', 'customer.contact', 'phones', 'customer.contact', 'addresses', 'customer.contact',
      'shipping_same', 'customer.contact',
      'name', 'contacts.edit', 'company', 'contacts.edit', 'country', 'contacts.edit', 'state_province', 'contacts.edit',
      'notes', 'contacts.edit', 'is_company', 'contacts.type', 'parent_id', 'contacts.edit', 'job_title', 'contacts.edit',
      'website', 'contacts.edit', 'tax_region', 'contacts.edit', 'language', 'contacts.edit', 'tags', 'contacts.edit',
      'external_ref', 'contacts.edit', 'first_name', 'contacts.edit', 'last_name', 'contacts.edit', 'owner_email', 'contacts.owner');
  end if;

  if tg_op = 'INSERT' then
    v_new := to_jsonb(new);
    if tg_table_name = 'orders' and coalesce((v_new ->> 'order_total')::numeric, 0) <> 0 then
      perform public.require_perm('order.field.order_total', 'edit');
    elsif tg_table_name = 'customers'
          and (coalesce(jsonb_array_length(v_new -> 'emails'), 0) > 0 or nullif(btrim(v_new ->> 'phone'), '') is not null
               or coalesce(jsonb_array_length(v_new -> 'phones'), 0) > 0 or coalesce(v_new -> 'addresses', '{}'::jsonb) <> '{}'::jsonb) then
      perform public.require_perm('customer.contact', 'edit');
    end if;
    return new;
  end if;

  v_old := to_jsonb(old);
  v_new := to_jsonb(new);
  for k in select n.key from jsonb_each(v_new) n where n.value is distinct from v_old -> n.key loop
    continue when k = any (v_skip);
    if k = 'archived' then
      if tg_table_name = 'order_machines' and new.archived then
        perform public.require_any_perm(array['order.machines.remove', 'admin.archive']);
      else
        perform public.require_admin_area('archive');
      end if;
      continue;
    end if;
    v_key := v_map ->> k;
    if v_key is null then
      raise exception 'You do not have permission to change "%" here. Ask an admin.', k using errcode = '42501';
    end if;
    perform public.require_perm(v_key, 'edit');
  end loop;
  return new;
end;
$$;

-- save_contact (0061) + first / last name, shipping same as billing, owner.
create or replace function public.save_contact(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_row public.customers;
  v_owner text := lower(nullif(btrim(p ->> 'owner_email'), ''));
begin
  if v_owner is not null and not exists (select 1 from public.allowed_users a where a.email = v_owner) then
    raise exception 'Choose an owner from the people who use the app.' using errcode = '22023';
  end if;
  if v_id is null then
    perform public.require_perm('contacts.create', 'edit');
    insert into public.customers (name, first_name, last_name, is_company, parent_id, company, job_title, emails, phones, addresses,
                                  shipping_same, website, country, state_province, tax_region, language, tags, notes, external_ref, owner_email)
    values (coalesce(p ->> 'name', ''),
            nullif(btrim(p ->> 'first_name'), ''),
            nullif(btrim(p ->> 'last_name'), ''),
            coalesce((p ->> 'is_company')::boolean, false),
            nullif(p ->> 'parent_id', '')::uuid,
            nullif(btrim(p ->> 'company'), ''),
            nullif(btrim(p ->> 'job_title'), ''),
            coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(p -> 'emails', '[]'::jsonb)) x), '{}'),
            coalesce(p -> 'phones', '[]'::jsonb),
            coalesce(p -> 'addresses', '{}'::jsonb),
            coalesce((p ->> 'shipping_same')::boolean, false),
            nullif(btrim(p ->> 'website'), ''),
            nullif(btrim(p ->> 'country'), ''),
            nullif(btrim(p ->> 'state_province'), ''),
            p ->> 'tax_region',
            p ->> 'language',
            coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(p -> 'tags', '[]'::jsonb)) x), '{}'),
            nullif(p ->> 'notes', ''),
            nullif(btrim(p ->> 'external_ref'), ''),
            v_owner)
    returning id into v_id;
    return v_id;
  end if;

  perform public.require_any_perm(array['contacts.edit', 'customer.contact']);
  select * into v_row from public.customers where id = v_id for update;
  if not found then
    raise exception 'This contact was not found.' using errcode = 'P0002';
  end if;
  update public.customers set
    name           = case when p ? 'name' then coalesce(p ->> 'name', '') else name end,
    first_name     = case when p ? 'first_name' then nullif(btrim(p ->> 'first_name'), '') else first_name end,
    last_name      = case when p ? 'last_name' then nullif(btrim(p ->> 'last_name'), '') else last_name end,
    is_company     = case when p ? 'is_company' then coalesce((p ->> 'is_company')::boolean, false) else is_company end,
    parent_id      = case when p ? 'parent_id' then nullif(p ->> 'parent_id', '')::uuid else parent_id end,
    company        = case when p ? 'company' then nullif(btrim(p ->> 'company'), '') else company end,
    job_title      = case when p ? 'job_title' then nullif(btrim(p ->> 'job_title'), '') else job_title end,
    emails         = case when p ? 'emails' then coalesce((select array_agg(x) from jsonb_array_elements_text(p -> 'emails') x), '{}') else emails end,
    phones         = case when p ? 'phones' then coalesce(p -> 'phones', '[]'::jsonb) else phones end,
    addresses      = case when p ? 'addresses' then coalesce(p -> 'addresses', '{}'::jsonb) else addresses end,
    shipping_same  = case when p ? 'shipping_same' then coalesce((p ->> 'shipping_same')::boolean, false) else shipping_same end,
    website        = case when p ? 'website' then nullif(btrim(p ->> 'website'), '') else website end,
    country        = case when p ? 'country' then nullif(btrim(p ->> 'country'), '') else country end,
    state_province = case when p ? 'state_province' then nullif(btrim(p ->> 'state_province'), '') else state_province end,
    tax_region     = case when p ? 'tax_region' then p ->> 'tax_region' else tax_region end,
    language       = case when p ? 'language' then p ->> 'language' else language end,
    tags           = case when p ? 'tags' then coalesce((select array_agg(x) from jsonb_array_elements_text(p -> 'tags') x), '{}') else tags end,
    notes          = case when p ? 'notes' then nullif(p ->> 'notes', '') else notes end,
    owner_email    = case when p ? 'owner_email' then v_owner else owner_email end
  where id = v_id;
  return v_id;
end;
$$;

-- ===========================================================================
-- 4. Changing the type: Person ↔ Company, for one contact or many
-- ===========================================================================
-- p_people (only when a company with people becomes a person):
--   'unlink' – the people stay, without a company (their company line is kept as text)
--   'move'   – the people move to the company p_move_to
-- Everything else (history, orders, machines, files) stays on the same record.
-- p_apply = false: only counts (nothing changes).
create or replace function public.change_contact_type(p_ids uuid[], p_is_company boolean, p_people text default null,
                                                      p_move_to uuid default null, p_apply boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids uuid[] := coalesce((select array_agg(distinct x) from unnest(coalesce(p_ids, '{}'::uuid[])) x where x is not null), '{}');
  v_change uuid[];
  v_people int;
  v_with_people int;
  v_target public.customers;
  v_names text;
begin
  perform public.require_perm('contacts.edit', 'edit');
  perform public.require_perm('contacts.type', 'edit');
  if cardinality(v_ids) = 0 then
    raise exception 'Select at least one contact.' using errcode = '22023';
  end if;
  if cardinality(v_ids) > 5000 then
    raise exception 'Change at most 5000 contacts at a time.' using errcode = '22023';
  end if;
  select coalesce(array_agg(c.id), '{}') into v_change
    from public.customers c where c.id = any (v_ids) and c.is_company <> coalesce(p_is_company, false) and c.merged_into is null;
  select count(*) into v_people from public.customers k where k.parent_id = any (v_change) and not coalesce(p_is_company, false);
  select count(distinct k.parent_id) into v_with_people from public.customers k where k.parent_id = any (v_change) and not coalesce(p_is_company, false);

  if not coalesce(p_apply, true) then
    return jsonb_build_object('change', cardinality(v_change), 'already', cardinality(v_ids) - cardinality(v_change),
                              'people', v_people, 'companies_with_people', v_with_people, 'applied', false);
  end if;

  if v_people > 0 then
    if p_people is null then
      raise exception '% of these companies still % people linked to them. Choose what to do with them first.',
        v_with_people, case when v_with_people = 1 then 'has' else 'have' end
        using errcode = '22023', hint = 'people_linked';
    elsif p_people = 'move' then
      select * into v_target from public.customers where id = p_move_to;
      if v_target.id is null or not v_target.is_company or v_target.id = any (v_change) or v_target.archived then
        raise exception 'Choose the company the people move to.' using errcode = '22023';
      end if;
      update public.customers set parent_id = v_target.id where parent_id = any (v_change);
    elsif p_people = 'unlink' then
      update public.customers set parent_id = null where parent_id = any (v_change);
    else
      raise exception 'Choose what to do with the people.' using errcode = '22023';
    end if;
  end if;

  update public.customers set is_company = coalesce(p_is_company, false) where id = any (v_change);
  select string_agg(name, ', ' order by name) into v_names from (select name from public.customers where id = any (v_change) limit 20) s;
  perform public.log_admin_action('customers', case when cardinality(v_change) = 1 then v_change[1]::text else 'contact_type' end, null,
    jsonb_build_object('contact_type', case when p_is_company then 'company' else 'person' end, 'changed', cardinality(v_change),
                       'names', v_names, 'people', v_people, 'people_action', p_people, 'move_to', v_target.name));
  return jsonb_build_object('change', cardinality(v_change), 'already', cardinality(v_ids) - cardinality(v_change),
                            'people', v_people, 'companies_with_people', v_with_people, 'applied', true);
end;
$$;

-- contact_list (0061) + first / last name, shipping same, owner, machine count.
create or replace view public.contact_list
with (security_invoker = false)
as
select
  c.id,
  c.name,
  c.is_company,
  c.parent_id,
  p.name as parent_name,
  c.company,
  c.job_title,
  case when (select public.has_perm('customer.contact')) then c.emails else '{}'::text[] end as emails,
  case when (select public.has_perm('customer.contact')) then c.phones else '[]'::jsonb end as phones,
  case when (select public.has_perm('customer.contact')) then c.addresses else '{}'::jsonb end as addresses,
  c.website,
  c.country,
  c.state_province,
  c.tax_region,
  c.language,
  c.tags,
  c.notes,
  c.external_ref,
  c.merged_into,
  c.archived,
  c.archived_at,
  c.created_at,
  c.updated_at,
  c.created_by_name,
  (select count(*) from public.customers k where k.parent_id = c.id and not k.archived)::int as people_count,
  (select count(*) from public.orders o where o.customer_id = c.id and not o.archived)::int as order_count,
  (select count(*) from public.contact_followers f where f.contact_id = c.id)::int as follower_count,
  exists (select 1 from public.contact_followers f where f.contact_id = c.id and f.user_email = public.current_user_email()) as following,
  -- 0075
  c.first_name,
  c.last_name,
  c.shipping_same,
  c.owner_email,
  (select coalesce(nullif(btrim(a.name), ''), a.email) from public.allowed_users a where a.email = c.owner_email) as owner_name,
  case when (select public.has_perm('machines')) then
    (select count(*) from (select m.id from public.order_machines m join public.orders o on o.id = m.order_id
                            where o.customer_id = c.id and not m.archived and not o.archived
                           union
                           select mo.machine_id from public.machine_owners mo where mo.customer_id = c.id) x)::int
  else 0 end as machine_count
from public.customers c
left join public.customers p on p.id = c.parent_id
where (select public.has_perm('contacts'));

-- People who can be a contact's owner (everyone who may open Contacts).
create or replace function public.contact_owner_choices()
returns table (email text, name text)
language sql
stable
security definer
set search_path = public
as $$
  select a.email, coalesce(nullif(btrim(a.name), ''), a.email)
    from public.allowed_users a
   where public.has_perm('contacts') and public.perm_of(a.email, 'contacts')
   order by 2;
$$;

-- ===========================================================================
-- 5. Saved favourite filters on the Contacts page (own rows only)
-- ===========================================================================
create table if not exists public.contact_saved_filters (
  id          uuid primary key default gen_random_uuid(),
  user_email  text not null references public.allowed_users (email) on update cascade on delete cascade,
  name        text not null check (char_length(btrim(name)) between 1 and 80),
  -- The page address after "?" (filters, search, sorting and grouping).
  params      text not null default '' check (char_length(params) <= 2000),
  is_default  boolean not null default false,
  created_at  timestamptz not null default now()
);
create index if not exists contact_saved_filters_user_idx on public.contact_saved_filters (user_email);
create unique index if not exists contact_saved_filters_one_default on public.contact_saved_filters (user_email) where is_default;
alter table public.contact_saved_filters enable row level security;
drop policy if exists "Own filters" on public.contact_saved_filters;
create policy "Own filters" on public.contact_saved_filters
  for select to authenticated using (user_email = (select public.current_user_email()));
drop policy if exists "Own filters insert" on public.contact_saved_filters;
create policy "Own filters insert" on public.contact_saved_filters
  for insert to authenticated
  with check (user_email = (select public.current_user_email()) and (select public.has_perm('contacts.favourites', 'edit')));
drop policy if exists "Own filters change" on public.contact_saved_filters;
create policy "Own filters change" on public.contact_saved_filters
  for update to authenticated
  using (user_email = (select public.current_user_email()))
  with check (user_email = (select public.current_user_email()));
drop policy if exists "Own filters delete" on public.contact_saved_filters;
create policy "Own filters delete" on public.contact_saved_filters
  for delete to authenticated using (user_email = (select public.current_user_email()));
grant select, insert, update, delete on public.contact_saved_filters to authenticated;
alter publication supabase_realtime add table public.contact_saved_filters;

-- ===========================================================================
-- 6. Import: "Set the type from the file" (Odoo's "Is a Company" column)
-- ===========================================================================
create or replace function public.import_contacts(p_rows jsonb, p_apply boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r jsonb;
  v_action text;
  v_id uuid;
  v_parent uuid;
  v_created int := 0;
  v_updated int := 0;
  v_skipped int := 0;
  v_problems jsonb := '[]'::jsonb;
  v_result jsonb;
  t text;
  v_pass int;
begin
  perform public.require_perm('contacts.import', 'edit');
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 5000 then
    raise exception 'Send between 1 and 5000 rows.' using errcode = '22023';
  end if;
  begin
    perform public.system_on();
    -- Missing dropdown values.
    insert into public.option_lists (list_name, value, sort_order)
    select distinct l, v, 100
      from (select 'tax_region' l, nullif(btrim(x ->> 'tax_region'), '') v from jsonb_array_elements(p_rows) x
            union all select 'contact_language', nullif(btrim(x ->> 'language'), '') from jsonb_array_elements(p_rows) x
            union all select 'contact_tag', nullif(btrim(tg), '') from jsonb_array_elements(p_rows) x,
                      jsonb_array_elements_text(coalesce(x -> 'tags', '[]'::jsonb)) tg) s
     where v is not null and not exists (select 1 from public.option_lists o where o.list_name = s.l and lower(o.value) = lower(s.v))
    on conflict do nothing;

    for v_pass in 1..2 loop
      for r in select x from jsonb_array_elements(p_rows) x
                where coalesce((x ->> 'is_company')::boolean, false) = (v_pass = 1) loop
        v_action := coalesce(r ->> 'action', 'create');
        if v_action = 'skip' then
          v_skipped := v_skipped + 1;
          continue;
        end if;
        begin
          v_parent := null;
          if nullif(btrim(r ->> 'company_name'), '') is not null and not coalesce((r ->> 'is_company')::boolean, false) then
            select id into v_parent from public.customers
             where lower(btrim(name)) = lower(btrim(r ->> 'company_name')) and is_company and not archived
             order by created_at limit 1;
            if v_parent is null then
              -- An old customer with that name becomes a company.
              select id into v_parent from public.customers
               where lower(btrim(name)) = lower(btrim(r ->> 'company_name')) and not archived and parent_id is null
               order by created_at limit 1;
              if v_parent is not null then
                update public.customers set is_company = true where id = v_parent;
              else
                insert into public.customers (name, is_company, country) values (btrim(r ->> 'company_name'), true, nullif(btrim(r ->> 'country'), ''))
                returning id into v_parent;
                v_created := v_created + 1;
              end if;
            end if;
          end if;
          -- Values of the lists as saved (same spelling as the list).
          r := r || jsonb_build_object(
            'tax_region', (select value from public.option_lists where list_name = 'tax_region' and lower(value) = lower(btrim(r ->> 'tax_region')) limit 1),
            'language', (select value from public.option_lists where list_name = 'contact_language' and lower(value) = lower(btrim(r ->> 'language')) limit 1),
            'tags', coalesce((select jsonb_agg(distinct o.value) from jsonb_array_elements_text(coalesce(r -> 'tags', '[]'::jsonb)) tg
                                join public.option_lists o on o.list_name = 'contact_tag' and lower(o.value) = lower(btrim(tg))), '[]'::jsonb));
          if v_action = 'update' and nullif(r ->> 'match_id', '') is not null then
            v_id := (r ->> 'match_id')::uuid;
            -- Only fill: what the file has is added, nothing saved is wiped.
            update public.customers c set
              -- 0075: with "Set the type from the file" (Odoo's "Is a Company" column) the file decides.
              is_company     = case when coalesce((r ->> 'set_type')::boolean, false) then coalesce((r ->> 'is_company')::boolean, false)
                                    else c.is_company or coalesce((r ->> 'is_company')::boolean, false) end,
              parent_id      = case when coalesce((r ->> 'set_type')::boolean, false) and coalesce((r ->> 'is_company')::boolean, false) then null
                                    else coalesce(c.parent_id, v_parent) end,
              job_title      = coalesce(c.job_title, nullif(btrim(r ->> 'job_title'), '')),
              emails         = (select coalesce(array_agg(distinct e), '{}') from unnest(c.emails || coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(r -> 'emails', '[]'::jsonb)) x), '{}')) e),
              phones         = c.phones || coalesce((select jsonb_agg(p) from jsonb_array_elements(coalesce(r -> 'phones', '[]'::jsonb)) p
                                                     where not exists (select 1 from jsonb_array_elements(c.phones) q where q ->> 'number' = p ->> 'number')), '[]'::jsonb),
              addresses      = coalesce(r -> 'addresses', '{}'::jsonb) || c.addresses,
              website        = coalesce(c.website, nullif(btrim(r ->> 'website'), '')),
              country        = coalesce(c.country, nullif(btrim(r ->> 'country'), '')),
              state_province = coalesce(c.state_province, nullif(btrim(r ->> 'state_province'), '')),
              tax_region     = coalesce(c.tax_region, r ->> 'tax_region'),
              language       = coalesce(c.language, r ->> 'language'),
              tags           = (select coalesce(array_agg(distinct x), '{}') from unnest(c.tags || coalesce((select array_agg(y) from jsonb_array_elements_text(r -> 'tags') y), '{}')) x),
              notes          = coalesce(c.notes, nullif(r ->> 'notes', '')),
              external_ref   = coalesce(c.external_ref, nullif(btrim(r ->> 'external_ref'), ''))
             where c.id = v_id;
            if not found then
              raise exception 'the contact to update was not found';
            end if;
            v_updated := v_updated + 1;
          else
            insert into public.customers (name, is_company, parent_id, job_title, emails, phones, addresses, website, country,
                                          state_province, tax_region, language, tags, notes, external_ref)
            values (btrim(coalesce(r ->> 'name', '')), coalesce((r ->> 'is_company')::boolean, false), v_parent,
                    nullif(btrim(r ->> 'job_title'), ''),
                    coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(r -> 'emails', '[]'::jsonb)) x), '{}'),
                    coalesce(r -> 'phones', '[]'::jsonb), coalesce(r -> 'addresses', '{}'::jsonb),
                    nullif(btrim(r ->> 'website'), ''), nullif(btrim(r ->> 'country'), ''), nullif(btrim(r ->> 'state_province'), ''),
                    r ->> 'tax_region', r ->> 'language',
                    coalesce((select array_agg(x) from jsonb_array_elements_text(r -> 'tags') x), '{}'),
                    nullif(r ->> 'notes', ''), nullif(btrim(r ->> 'external_ref'), ''));
            v_created := v_created + 1;
          end if;
        exception when others then
          v_problems := v_problems || jsonb_build_object('row', r -> 'row', 'name', r ->> 'name', 'message', sqlerrm);
          v_skipped := v_skipped + 1;
        end;
      end loop;
    end loop;
    v_result := jsonb_build_object('created', v_created, 'updated', v_updated, 'skipped', v_skipped, 'problems', v_problems,
                                   'applied', coalesce(p_apply, false));
    if not coalesce(p_apply, false) then
      raise exception using errcode = 'CT009', message = 'preview';
    end if;
  exception when sqlstate 'CT009' then
    -- Preview: everything above is rolled back, the counts stay.
    null;
  end;
  if coalesce(p_apply, false) then
    perform public.log_admin_action('customers', 'import', null,
      jsonb_build_object('imported_contacts', v_created, 'updated', v_updated, 'skipped', v_skipped));
  end if;
  return v_result;
end;
$$;

-- ===========================================================================
-- 7. Access lockdown (the full block of the latest migration (0074), plus 0075)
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

-- 0075: the chat file trigger is internal; change_contact_type and
-- contact_owner_choices check their own permissions.
revoke execute on function public.chat_messages_files_gone() from authenticated, anon, public;
revoke execute on function public.change_contact_type(uuid[], boolean, text, uuid, boolean), public.contact_owner_choices(),
  public.post_chat_message(uuid, text, uuid, jsonb, uuid[]) from anon, public;
