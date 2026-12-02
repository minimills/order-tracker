-- 0064 Email signatures, signature templates, and who may send emails to people outside the company.
--
-- Sections (run this whole file once in the Supabase SQL Editor):
--   1. Sending addresses: emails to customers only from the allowed domain (minimills.net)
--   2. Each person's own signature (Settings → Email Signature)
--   3. Signature templates (Admin → Email Signatures): mandatory / optional, who gets them, end date
--   4. The signature in use (worked out at send time, so an ended template gives the old one back)
--   5. Access lockdown

-- ===========================================================================
-- 1. Sending addresses
-- ===========================================================================
-- app_settings key `email_sending` {allowed_domains: ["minimills.net"]}
-- (Admin → Email → Sending Addresses). Emails to customers, shipping agents
-- and other people outside the company go out only from an address on these
-- domains: the person's own connected mailbox, or (without one) the office
-- mailbox with Reply-To = the person's sign-in email, which then has to be on
-- the domain too.
insert into public.app_settings (key, value)
values ('email_sending', '{"allowed_domains": ["minimills.net"]}')
on conflict (key) do nothing;

create or replace function public.email_sending_settings()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('allowed_domains', '["minimills.net"]'::jsonb)
         || coalesce((select value from public.app_settings where key = 'email_sending'), '{}'::jsonb);
$$;

create or replace function public.set_email_sending_settings(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_domains jsonb;
begin
  perform public.require_admin_area('email');
  select coalesce(jsonb_agg(distinct d), '[]'::jsonb) into v_domains
    from (select lower(btrim(regexp_replace(x, '^@', ''))) d from jsonb_array_elements_text(coalesce(p -> 'allowed_domains', '[]')) x) y
   where d <> '';
  if jsonb_array_length(v_domains) = 0 then
    raise exception 'Enter at least one domain, for example minimills.net.' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements_text(v_domains) d where d !~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$') then
    raise exception 'Enter domains like minimills.net (no @, no spaces).' using errcode = '22023';
  end if;
  insert into public.app_settings (key, value) values ('email_sending', jsonb_build_object('allowed_domains', v_domains))
  on conflict (key) do update set value = public.app_settings.value || excluded.value;
  perform public.log_admin_action('app_settings', 'email_sending', null, jsonb_build_object('allowed_domains', v_domains));
  return public.email_sending_settings();
end;
$$;

-- Is this address on an allowed domain?
create or replace function public.email_domain_allowed(p_address text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(p_address, '') <> '' and exists (
    select 1 from jsonb_array_elements_text(public.email_sending_settings() -> 'allowed_domains') d
     where lower(btrim(p_address)) like '%@' || lower(d));
$$;

-- A person's own sending mailbox must be on an allowed domain.
create or replace function public.user_mailboxes_domain_check()
returns trigger
language plpgsql
as $$
begin
  if not public.email_domain_allowed(new.from_address) then
    raise exception 'Emails can only be sent from an address on %. Use your company email address.',
      (select string_agg('@' || d, ' or ') from jsonb_array_elements_text(public.email_sending_settings() -> 'allowed_domains') d)
      using errcode = '22023';
  end if;
  return new;
end;
$$;
drop trigger if exists user_mailboxes_domain_check on public.user_mailboxes;
create trigger user_mailboxes_domain_check before insert or update of from_address on public.user_mailboxes
  for each row execute function public.user_mailboxes_domain_check();

-- May this person send emails to people outside the company, and from where?
-- {allowed, address (the From address), via own / office, reason}
create or replace function public.email_sending_check(p_email text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_email   text := lower(btrim(coalesce(p_email, '')));
  v_from    text;
  v_domains text := (select string_agg('@' || d, ' or ') from jsonb_array_elements_text(public.email_sending_settings() -> 'allowed_domains') d);
begin
  select from_address into v_from from public.user_mailboxes where user_email = v_email and secret_id is not null;
  if v_from is not null then
    if public.email_domain_allowed(v_from) then
      return jsonb_build_object('allowed', true, 'via', 'own', 'address', v_from);
    end if;
    return jsonb_build_object('allowed', false, 'via', 'own', 'address', v_from,
      'reason', 'Your connected mailbox (' || v_from || ') is not a company address. Emails to customers can only be sent from ' || v_domains || '. Change it in Settings → Email.');
  end if;
  if public.email_domain_allowed(v_email) then
    return jsonb_build_object('allowed', true, 'via', 'office', 'address', v_email);
  end if;
  return jsonb_build_object('allowed', false, 'via', 'office', 'address', v_email,
    'reason', 'Emails to customers can only be sent by people with a company email address (' || v_domains
      || '). Connect your company mailbox in Settings → Email, or ask someone with a company address to send it.');
end;
$$;

-- Admin → Email → Sending Addresses: who can send to customers.
create or replace function public.email_sending_people()
returns table (email text, name text, allowed boolean, address text, via text, reason text)
language sql
stable
security definer
set search_path = public
as $$
  select a.email, coalesce(nullif(btrim(a.name), ''), a.email),
         (c ->> 'allowed')::boolean, c ->> 'address', c ->> 'via', c ->> 'reason'
    from public.allowed_users a
    cross join lateral (select public.email_sending_check(a.email) c) x
   where public.can_admin('email')
   order by 2;
$$;

-- ===========================================================================
-- 2. Each person's own signature
-- ===========================================================================
-- Logo: a small picture (PNG / JPEG / GIF as a data URL, at most 100 KB),
-- shown above or below the text. The text is rich text (bold, links…).
create table if not exists public.user_email_signatures (
  user_email     text primary key references public.allowed_users (email) on update cascade on delete cascade,
  body           text check (body is null or length(body) <= 20000),
  logo           text check (logo is null or (logo ~ '^data:image/(png|jpeg|gif);base64,[A-Za-z0-9+/=]+$' and length(logo) <= 140000)),
  logo_position  text not null default 'below' check (logo_position in ('above', 'below')),
  logo_height    integer not null default 48 check (logo_height between 16 and 160),
  job_title      text check (job_title is null or length(job_title) <= 120),
  phone          text check (phone is null or length(phone) <= 60),
  -- 'own' = the text above; a template id = an optional template the person chose.
  use_template   uuid,
  chosen_at      timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
alter table public.user_email_signatures enable row level security;
-- Read and written only through my_email_signature() / save_my_email_signature().
create trigger user_email_signatures_safe before insert or update on public.user_email_signatures
  for each row execute function public.reject_unsafe_notes('body');

-- ===========================================================================
-- 3. Signature templates
-- ===========================================================================
create table if not exists public.email_signature_templates (
  id             uuid primary key default gen_random_uuid(),
  name           text not null check (btrim(name) <> '' and length(name) <= 120),
  description    text check (description is null or length(description) <= 500),
  body           text check (body is null or length(body) <= 20000),
  logo           text check (logo is null or (logo ~ '^data:image/(png|jpeg|gif);base64,[A-Za-z0-9+/=]+$' and length(logo) <= 140000)),
  logo_position  text not null default 'below' check (logo_position in ('above', 'below')),
  logo_height    integer not null default 48 check (logo_height between 16 and 160),
  -- Mandatory: the people it is given to cannot change it. Optional: they may keep it or pick another.
  mandatory      boolean not null default false,
  -- After this moment the template stops and everyone's previous signature comes back.
  ends_at        timestamptz,
  created_by     text,
  created_by_name text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  updated_by_name text,
  archived       boolean not null default false,
  archived_at    timestamptz,
  archived_by    text
);
alter table public.email_signature_templates enable row level security;
create trigger email_signature_templates_safe before insert or update on public.email_signature_templates
  for each row execute function public.reject_unsafe_notes('body');
create trigger email_signature_templates_archived_info before insert or update of archived on public.email_signature_templates
  for each row execute function public.set_archived_info();
-- Everyone may read the templates (to choose an optional one); admins write through the functions.
create policy "Signature template readers" on public.email_signature_templates
  for select to authenticated using ((select public.is_allowed_user()));

alter table public.user_email_signatures drop constraint if exists user_email_signatures_template_fk;
alter table public.user_email_signatures add constraint user_email_signatures_template_fk
  foreign key (use_template) references public.email_signature_templates (id) on delete set null;

-- Who a template is given to. applied_at = when it was given to them (an
-- optional template then replaces what they had chosen before; "Apply Again" resets it).
create table if not exists public.email_signature_template_targets (
  id            uuid primary key default gen_random_uuid(),
  template_id   uuid not null references public.email_signature_templates (id) on delete cascade,
  target_type   text not null check (target_type in ('everyone', 'user', 'group', 'department')),
  user_email    text references public.allowed_users (email) on update cascade on delete cascade,
  group_id      uuid references public.user_groups (id) on delete cascade,
  department_id uuid references public.departments (id) on delete cascade,
  applied_at    timestamptz not null default now(),
  check ((target_type = 'everyone' and user_email is null and group_id is null and department_id is null)
      or (target_type = 'user' and user_email is not null)
      or (target_type = 'group' and group_id is not null)
      or (target_type = 'department' and department_id is not null))
);
create index if not exists email_signature_template_targets_tpl_idx on public.email_signature_template_targets (template_id);
alter table public.email_signature_template_targets enable row level security;
create policy "Signature admins" on public.email_signature_template_targets
  for select to authenticated using ((select public.can_admin('email_signatures')));

insert into public.notification_kinds (kind, label, description, sort_order, default_modes, required_channels) values
  ('email_signature_set', 'Email signature set by the office',
   'An administrator gave you an email signature (mandatory or optional).', 98,
   '{"app": "on", "push": "off", "email": "off", "desktop": "on"}', '{}')
on conflict (kind) do nothing;

-- Internal: is this template active now?
create or replace function public.email_signature_template_active(t public.email_signature_templates)
returns boolean
language sql
stable
as $$
  select not t.archived and (t.ends_at is null or t.ends_at > now());
$$;

-- Internal: the target rows of active templates that reach this person (newest given first).
create or replace function public.email_signature_targets_for(p_email text)
returns table (template_id uuid, mandatory boolean, applied_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select t.id, t.mandatory, max(g.applied_at)
    from public.email_signature_templates t
    join public.email_signature_template_targets g on g.template_id = t.id
   where public.email_signature_template_active(t)
     and (g.target_type = 'everyone'
          or (g.target_type = 'user' and g.user_email = lower(p_email))
          or (g.target_type = 'group' and exists (select 1 from public.user_group_members m where m.group_id = g.group_id and m.user_email = lower(p_email)))
          or (g.target_type = 'department' and exists (select 1 from public.user_departments d where d.department_id = g.department_id and d.user_email = lower(p_email))))
   group by t.id, t.mandatory
   order by max(g.applied_at) desc;
$$;

-- Admin: create or change a template, and (re)set who gets it.
-- p: {id?, name, description, body, logo, logo_position, logo_height, mandatory, ends_at, targets?: [{type, target}], apply_again?: bool}
-- Targets already there keep their applied_at (editing a typo does not take
-- away anyone's own choice); new targets are given it now; apply_again gives it to everyone again.
create or replace function public.save_email_signature_template(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id    uuid := nullif(p ->> 'id', '')::uuid;
  v_old   public.email_signature_templates%rowtype;
  v_t     jsonb;
  v_type  text;
  v_tgt   text;
  v_keep  uuid[] := '{}';
  v_tid   uuid;
  v_name  text := nullif(btrim(coalesce(p ->> 'name', '')), '');
  v_new_people text[];
begin
  perform public.require_admin_area('email_signatures');
  if v_id is not null then
    select * into v_old from public.email_signature_templates where id = v_id;
    if v_old.id is null then raise exception 'That signature template could not be found.' using errcode = 'P0002'; end if;
  elsif v_name is null then
    raise exception 'Give the template a name.' using errcode = '22023';
  end if;
  if p ? 'ends_at' and nullif(p ->> 'ends_at', '') is not null and (p ->> 'ends_at')::timestamptz <= now() and v_id is null then
    raise exception 'The end date and time must be in the future.' using errcode = '22023';
  end if;

  if v_id is null then
    insert into public.email_signature_templates (name, description, body, logo, logo_position, logo_height, mandatory, ends_at,
                                                  created_by, created_by_name, updated_by_name)
    values (v_name, nullif(btrim(p ->> 'description'), ''), nullif(p ->> 'body', ''), nullif(p ->> 'logo', ''),
            coalesce(nullif(p ->> 'logo_position', ''), 'below'), coalesce(nullif(p ->> 'logo_height', '')::integer, 48),
            coalesce((p ->> 'mandatory')::boolean, false), nullif(p ->> 'ends_at', '')::timestamptz,
            public.current_user_email(), public.current_user_name(), public.current_user_name())
    returning id into v_id;
  else
    update public.email_signature_templates set
      name          = coalesce(v_name, name),
      description   = case when p ? 'description' then nullif(btrim(p ->> 'description'), '') else description end,
      body          = case when p ? 'body' then nullif(p ->> 'body', '') else body end,
      logo          = case when p ? 'logo' then nullif(p ->> 'logo', '') else logo end,
      logo_position = coalesce(nullif(p ->> 'logo_position', ''), logo_position),
      logo_height   = coalesce(nullif(p ->> 'logo_height', '')::integer, logo_height),
      mandatory     = coalesce((p ->> 'mandatory')::boolean, mandatory),
      ends_at       = case when p ? 'ends_at' then nullif(p ->> 'ends_at', '')::timestamptz else ends_at end,
      updated_at    = now(),
      updated_by_name = public.current_user_name()
    where id = v_id;
  end if;

  if p ? 'targets' then
    for v_t in select * from jsonb_array_elements(coalesce(p -> 'targets', '[]')) loop
      v_type := v_t ->> 'type';
      v_tgt := nullif(v_t ->> 'target', '');
      if v_type not in ('everyone', 'user', 'group', 'department') then
        raise exception 'Choose who gets the signature: everyone, a person, a group or a department.' using errcode = '22023';
      end if;
      if v_type <> 'everyone' and v_tgt is null then
        raise exception 'Choose the person, group or department.' using errcode = '22023';
      end if;
      select id into v_tid from public.email_signature_template_targets g
       where g.template_id = v_id and g.target_type = v_type
         and g.user_email is not distinct from case when v_type = 'user' then lower(v_tgt) end
         and g.group_id is not distinct from case when v_type = 'group' then v_tgt::uuid end
         and g.department_id is not distinct from case when v_type = 'department' then v_tgt::uuid end;
      if v_tid is null then
        insert into public.email_signature_template_targets (template_id, target_type, user_email, group_id, department_id)
        values (v_id, v_type, case when v_type = 'user' then lower(v_tgt) end,
                case when v_type = 'group' then v_tgt::uuid end, case when v_type = 'department' then v_tgt::uuid end)
        returning id into v_tid;
      end if;
      v_keep := v_keep || v_tid;
    end loop;
    delete from public.email_signature_template_targets where template_id = v_id and id <> all (v_keep);
  end if;
  if coalesce((p ->> 'apply_again')::boolean, false) then
    update public.email_signature_template_targets set applied_at = now() where template_id = v_id;
  end if;

  -- Tell the people it now reaches (once per template and day).
  select coalesce(array_agg(a.email), '{}') into v_new_people
    from public.allowed_users a
   where exists (select 1 from public.email_signature_targets_for(a.email) x where x.template_id = v_id)
     and a.email <> public.current_user_email();
  insert into public.notifications (user_email, kind, title, body, link, dedupe_key)
  select e, 'email_signature_set',
         case when t.mandatory then 'Your email signature was set by the office' else 'A new email signature was given to you' end,
         t.name || case when t.mandatory then ' is now used on the emails you send.' else ' is now used on the emails you send. You can keep it or choose another in Settings → Email Signature.' end
           || coalesce(' Until ' || to_char(t.ends_at at time zone 'America/Halifax', 'Mon FMDD, YYYY HH12:MI a.m.') || '.', ''),
         '/settings?find=email-signature', 'signature:' || t.id || ':' || to_char(now(), 'YYYYMMDD')
    from unnest(v_new_people) e, public.email_signature_templates t
   where t.id = v_id and public.email_signature_template_active(t)
     and exists (select 1 from public.email_signature_template_targets g where g.template_id = t.id and g.applied_at > now() - interval '1 minute')
  on conflict do nothing;

  perform public.log_admin_action('email_signature_templates', v_id::text, null,
    jsonb_build_object('name', coalesce(v_name, v_old.name), 'mandatory', coalesce((p ->> 'mandatory')::boolean, v_old.mandatory),
                       'ends_at', coalesce(p ->> 'ends_at', v_old.ends_at::text), 'targets', p -> 'targets', 'apply_again', p -> 'apply_again'));
  return v_id;
exception when invalid_text_representation or datetime_field_overflow or invalid_datetime_format then
  raise exception 'Check the end date and time and the people chosen.' using errcode = '22023';
end;
$$;

create or replace function public.archive_email_signature_template(p_id uuid, p_archived boolean default true)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('email_signatures');
  update public.email_signature_templates set archived = coalesce(p_archived, true) where id = p_id;
  if not found then raise exception 'That signature template could not be found.' using errcode = 'P0002'; end if;
  perform public.log_admin_action('email_signature_templates', p_id::text, null, jsonb_build_object('archived', coalesce(p_archived, true)));
end;
$$;

-- ===========================================================================
-- 4. The signature in use
-- ===========================================================================
-- Internal: the template / own signature with {name}, {email}, {job_title},
-- {phone}, {company_name}, {company_phone}, {company_email}, {company_website},
-- {company_address} filled in (values escaped for HTML).
create or replace function public.email_signature_fill(p_html text, p_email text)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_out  text := coalesce(p_html, '');
  v_c    jsonb := coalesce((select value from public.app_settings where key = 'company'), '{}'::jsonb);
  v_me   public.user_email_signatures%rowtype;
  v_vals jsonb;
  k      text;
  v      text;
begin
  select * into v_me from public.user_email_signatures where user_email = lower(p_email);
  v_vals := jsonb_build_object(
    'name', coalesce((select nullif(btrim(name), '') from public.allowed_users where email = lower(p_email)), p_email),
    'email', lower(p_email),
    'job_title', coalesce(v_me.job_title, ''),
    'phone', coalesce(v_me.phone, ''),
    'company_name', coalesce(v_c ->> 'name', 'Belfast Mini Mills'),
    'company_phone', coalesce(v_c ->> 'phone', ''),
    'company_email', coalesce(v_c ->> 'email', ''),
    'company_website', coalesce(v_c ->> 'website', ''),
    'company_address', coalesce(v_c ->> 'address', ''));
  for k, v in select * from jsonb_each_text(v_vals) loop
    v_out := replace(v_out, '{' || k || '}',
      replace(replace(replace(replace(coalesce(v, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), '"', '&quot;'));
  end loop;
  -- A line left empty by a missing value (for example no phone) disappears.
  v_out := regexp_replace(v_out, '<p>\s*(<br\s*/?>)?\s*</p>', '', 'g');
  return v_out;
end;
$$;

-- Internal: the signature used on emails sent by this person now.
-- Order: a mandatory template given to them (newest) → an optional template
-- given to them after their last own choice → their own choice (an optional
-- template they picked, while it is active) → their own signature. An ended
-- or archived template simply drops out, so the previous signature comes back.
create or replace function public.email_signature_resolve(p_email text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me   public.user_email_signatures%rowtype;
  v_tid  uuid;
  v_src  text;
  t      public.email_signature_templates%rowtype;
begin
  select * into v_me from public.user_email_signatures where user_email = lower(p_email);
  select x.template_id into v_tid from public.email_signature_targets_for(p_email) x where x.mandatory limit 1;
  if v_tid is not null then
    v_src := 'mandatory';
  else
    select x.template_id into v_tid from public.email_signature_targets_for(p_email) x
     where not x.mandatory and (v_me.user_email is null or x.applied_at > v_me.chosen_at) limit 1;
    if v_tid is not null then
      v_src := 'given';
    elsif v_me.use_template is not null and exists (
      select 1 from public.email_signature_templates x where x.id = v_me.use_template and not x.mandatory and public.email_signature_template_active(x)) then
      v_tid := v_me.use_template;
      v_src := 'chosen';
    end if;
  end if;

  if v_tid is not null then
    select * into t from public.email_signature_templates where id = v_tid;
    return jsonb_build_object('source', v_src, 'template_id', t.id, 'template_name', t.name, 'mandatory', t.mandatory, 'ends_at', t.ends_at,
      'html', public.email_signature_fill(t.body, p_email), 'logo', t.logo, 'logo_position', t.logo_position, 'logo_height', t.logo_height);
  end if;
  return jsonb_build_object('source', case when coalesce(btrim(v_me.body), '') = '' and v_me.logo is null then 'none' else 'own' end,
    'template_id', null, 'template_name', null, 'mandatory', false, 'ends_at', null,
    'html', public.email_signature_fill(v_me.body, p_email), 'logo', v_me.logo,
    'logo_position', coalesce(v_me.logo_position, 'below'), 'logo_height', coalesce(v_me.logo_height, 48));
end;
$$;

-- For the send-email Edge Function (service role only).
create or replace function public.email_signature_for(p_email text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select public.email_signature_resolve(p_email);
$$;

-- Settings → Email Signature: my own signature, what is used now, and the optional templates I may choose.
create or replace function public.my_email_signature()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me  text := public.current_user_email();
  v_own public.user_email_signatures%rowtype;
begin
  perform public.require_perm('settings.email_signature', 'view');
  select * into v_own from public.user_email_signatures where user_email = v_me;
  return jsonb_build_object(
    'own', jsonb_build_object('body', v_own.body, 'logo', v_own.logo, 'logo_position', coalesce(v_own.logo_position, 'below'),
                              'logo_height', coalesce(v_own.logo_height, 48), 'job_title', v_own.job_title, 'phone', v_own.phone,
                              'use_template', v_own.use_template),
    'current', public.email_signature_resolve(v_me),
    'templates', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'description', t.description, 'ends_at', t.ends_at,
                                          'html', public.email_signature_fill(t.body, v_me), 'logo', t.logo,
                                          'logo_position', t.logo_position, 'logo_height', t.logo_height) order by t.name)
        from public.email_signature_templates t
       where not t.mandatory and public.email_signature_template_active(t)), '[]'::jsonb),
    'sending', public.email_sending_check(v_me));
end;
$$;

-- p: {body, logo, logo_position, logo_height, job_title, phone, use: 'own' | <template id>}
-- Saving makes this the person's own choice (an optional template given
-- earlier no longer overrides it). A mandatory template still wins.
create or replace function public.save_my_email_signature(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me  text := public.current_user_email();
  v_use uuid;
begin
  perform public.require_perm('settings.email_signature', 'edit');
  if coalesce(p ->> 'use', 'own') <> 'own' then
    v_use := (p ->> 'use')::uuid;
    if not exists (select 1 from public.email_signature_templates t where t.id = v_use and not t.mandatory and public.email_signature_template_active(t)) then
      raise exception 'That signature template is not available any more.' using errcode = '22023';
    end if;
  end if;
  insert into public.user_email_signatures as s (user_email, body, logo, logo_position, logo_height, job_title, phone, use_template, chosen_at, updated_at)
  values (v_me, nullif(p ->> 'body', ''), nullif(p ->> 'logo', ''), coalesce(nullif(p ->> 'logo_position', ''), 'below'),
          coalesce(nullif(p ->> 'logo_height', '')::integer, 48), nullif(btrim(p ->> 'job_title'), ''), nullif(btrim(p ->> 'phone'), ''),
          v_use, now(), now())
  on conflict (user_email) do update set
    body = excluded.body, logo = excluded.logo, logo_position = excluded.logo_position, logo_height = excluded.logo_height,
    job_title = excluded.job_title, phone = excluded.phone, use_template = excluded.use_template, chosen_at = now(), updated_at = now();
  return public.my_email_signature();
exception when invalid_text_representation then
  raise exception 'Choose your own signature or one of the templates.' using errcode = '22023';
end;
$$;

-- Admin → Email Signatures: templates with who gets them, and every person's signature in use.
create or replace function public.email_signature_admin()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.require_admin_area('email_signatures');
  return jsonb_build_object(
    'templates', coalesce((
      select jsonb_agg(to_jsonb(t) || jsonb_build_object(
               'active', public.email_signature_template_active(t),
               'targets', coalesce((select jsonb_agg(jsonb_build_object('type', g.target_type,
                                       'target', coalesce(g.user_email, g.group_id::text, g.department_id::text), 'applied_at', g.applied_at)
                                     order by g.applied_at) from public.email_signature_template_targets g where g.template_id = t.id), '[]'::jsonb),
               'people', (select count(*) from public.allowed_users a
                           where exists (select 1 from public.email_signature_targets_for(a.email) x where x.template_id = t.id)))
             order by t.archived, t.name)
        from public.email_signature_templates t), '[]'::jsonb),
    'people', coalesce((
      select jsonb_agg(jsonb_build_object('email', a.email, 'name', coalesce(nullif(btrim(a.name), ''), a.email),
               'source', r ->> 'source', 'template_name', r ->> 'template_name', 'ends_at', r -> 'ends_at',
               'sending', public.email_sending_check(a.email)) order by coalesce(nullif(btrim(a.name), ''), a.email))
        from public.allowed_users a cross join lateral (select public.email_signature_resolve(a.email) r) x), '[]'::jsonb));
end;
$$;

-- Admin preview of a template for one person (placeholders filled with their details).
create or replace function public.email_signature_preview(p_html text, p_email text default null)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not (public.can_admin('email_signatures') or public.has_perm('settings.email_signature', 'view')) then
    raise exception 'You do not have access to email signatures.' using errcode = '42501';
  end if;
  if p_email is not null and lower(p_email) <> public.current_user_email() and not public.can_admin('email_signatures') then
    raise exception 'You can only preview your own signature.' using errcode = '42501';
  end if;
  return public.email_signature_fill(p_html, coalesce(p_email, public.current_user_email()));
end;
$$;

-- ===========================================================================
-- 5. Access lockdown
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
