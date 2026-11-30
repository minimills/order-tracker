-- 0061 Contacts: customers become a full contacts book (laid out like Odoo's Contacts app).
--
-- A contact is a row of the existing `customers` table, so every order,
-- machine owner, service call, calendar entry, card and freight record keeps
-- its link. Contacts are companies or people; a person can belong to a
-- company (`parent_id`). They can be made without an order.
--
-- Sections (run this whole file once in the Supabase SQL Editor):
--   1. Dropdown lists: tax regions, languages, tags
--   2. New contact fields on customers + their checks
--   3. Who may change which field (check_field_permissions) and RLS
--   4. contact_list (the secure view the Contacts screens read)
--   5. Saving, archiving, tags
--   6. Notes, emails sent from the contact page, followers, notifications
--   7. Files on a contact (Cloudflare R2, record type 'contact')
--   8. Timeline
--   9. Duplicates and merge
--  10. Import (Odoo contacts export)
--  11. Start page, email log kind
--  12. Access lockdown

-- ===========================================================================
-- 1. Dropdown lists (Admin → Dropdown Lists)
-- ===========================================================================
insert into public.option_lists (list_name, value, sort_order)
select l, v, s
  from (values
    ('tax_region', 'PEI (HST 15%)', 1),
    ('tax_region', 'Other Canadian province', 2),
    ('tax_region', 'United States (export)', 3),
    ('tax_region', 'International (export)', 4),
    ('contact_language', 'English', 1),
    ('contact_language', 'French', 2),
    ('contact_language', 'Spanish', 3),
    ('contact_language', 'German', 4),
    ('contact_tag', 'Customer', 1),
    ('contact_tag', 'Prospect', 2),
    ('contact_tag', 'Supplier', 3),
    ('contact_tag', 'Dealer', 4),
    ('contact_tag', 'Carrier', 5)) t (l, v, s)
 where not exists (select 1 from public.option_lists o where o.list_name = t.l and o.value = t.v);

-- ===========================================================================
-- 2. Contact fields
-- ===========================================================================
alter table public.customers
  add column if not exists is_company      boolean not null default false,
  add column if not exists parent_id       uuid references public.customers (id) on delete set null,
  add column if not exists job_title       text check (job_title is null or char_length(job_title) <= 120),
  -- [{"label": "Mobile", "number": "+1 902 555 0100"}]; the first one is also kept in `phone`.
  add column if not exists phones          jsonb not null default '[]'::jsonb check (jsonb_typeof(phones) = 'array'),
  -- {"billing": {street, street2, city, state, zip, country}, "shipping": {…}, "site": {…}}
  add column if not exists addresses       jsonb not null default '{}'::jsonb check (jsonb_typeof(addresses) = 'object'),
  add column if not exists website         text check (website is null or char_length(website) <= 300),
  add column if not exists tax_region      text,
  add column if not exists language        text,
  add column if not exists tags            text[] not null default '{}',
  -- The record's ID in another system (for example Odoo "__export__.res_partner_42").
  add column if not exists external_ref    text check (external_ref is null or char_length(external_ref) <= 200),
  add column if not exists merged_into     uuid references public.customers (id) on delete set null,
  add column if not exists created_by      text,
  add column if not exists created_by_name text;
create index if not exists customers_parent_idx on public.customers (parent_id);
create index if not exists customers_external_ref_idx on public.customers (external_ref);

-- Fills and checks a contact before it is saved.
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
  new.name := btrim(new.name);
  if new.name = '' then
    raise exception 'Enter a name.' using errcode = '22023';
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
    -- An older screen changed the single phone: it becomes the first phone.
    if nullif(btrim(new.phone), '') is null then
      new.phones := new.phones - 0;
    elsif jsonb_array_length(new.phones) = 0 then
      new.phones := jsonb_build_array(jsonb_build_object('label', 'Phone', 'number', btrim(new.phone)));
    else
      new.phones := jsonb_set(new.phones, '{0,number}', to_jsonb(btrim(new.phone)));
    end if;
  end if;
  -- Addresses: only billing / shipping / site.
  if exists (select 1 from jsonb_object_keys(coalesce(new.addresses, '{}'::jsonb)) k where k not in ('billing', 'shipping', 'site')) then
    raise exception 'Addresses can only be billing, shipping or site.' using errcode = '22023';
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
  end if;
  return new;
end;
$$;
drop trigger if exists customers_contact_fill on public.customers;
create trigger customers_contact_fill before insert or update on public.customers
  for each row execute function public.customers_contact_fill();

-- A renamed company renames the company line of its people.
create or replace function public.customers_company_renamed()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.is_company and new.name is distinct from old.name then
    perform public.system_on();
    update public.customers set company = new.name where parent_id = new.id and not is_company;
  end if;
  return null;
end;
$$;
drop trigger if exists customers_company_renamed on public.customers;
create trigger customers_company_renamed after update of name on public.customers
  for each row execute function public.customers_company_renamed();

-- Renaming a tag, tax region or language renames it on every contact.
create or replace function public.option_lists_rename_contacts()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.value is distinct from old.value then
    perform public.system_on();
    if old.list_name = 'contact_tag' then
      update public.customers set tags = array_replace(tags, old.value, new.value) where old.value = any (tags);
    elsif old.list_name = 'tax_region' then
      update public.customers set tax_region = new.value where tax_region = old.value;
    elsif old.list_name = 'contact_language' then
      update public.customers set language = new.value where language = old.value;
    end if;
  end if;
  return null;
end;
$$;
drop trigger if exists option_lists_rename_contacts on public.option_lists;
create trigger option_lists_rename_contacts after update of value on public.option_lists
  for each row execute function public.option_lists_rename_contacts();

-- Columns everyone signed in may read straight from the table (phones and
-- addresses are contact details: read them from contact_list, like emails).
grant select (is_company, parent_id, job_title, website, tax_region, language, tags, external_ref, merged_into,
              created_by, created_by_name) on public.customers to authenticated;

-- ===========================================================================
-- 3. Who may change which field
-- ===========================================================================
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
      -- the automatic 76 -> 76-1 when a split shipment is added
      'split_number',       'orders.new',
      -- service (0029)
      'training_needed',    'order.field.training_needed',
      'training_days',      'order.field.training_days',
      'travel_days',        'order.field.travel_days',
      'technician_email',   'order.field.technician',
      'service_start',      'order.field.service_dates',
      'service_end',        'order.field.service_dates',
      -- 0037
      'quote_number',       'order.field.quote_number',
      'invoice_number',     'order.field.invoice_number');
  elsif tg_table_name = 'order_machines' then
    v_map := jsonb_build_object('ready', 'order.machines.built', 'needs_crate', 'order.machines.crate_flag');
  elsif tg_table_name = 'customers' then
    -- 0061: contact details need "customer.contact", everything else "contacts.edit".
    v_map := jsonb_build_object(
      'emails', 'customer.contact', 'phone', 'customer.contact', 'phones', 'customer.contact', 'addresses', 'customer.contact',
      'name', 'contacts.edit', 'company', 'contacts.edit', 'country', 'contacts.edit', 'state_province', 'contacts.edit',
      'notes', 'contacts.edit', 'is_company', 'contacts.edit', 'parent_id', 'contacts.edit', 'job_title', 'contacts.edit',
      'website', 'contacts.edit', 'tax_region', 'contacts.edit', 'language', 'contacts.edit', 'tags', 'contacts.edit',
      'external_ref', 'contacts.edit');
  end if;

  if tg_op = 'INSERT' then
    -- Read the fields through jsonb: each table has different columns (fix: the
    -- 0018 version failed for non-admins adding a customer or a machine).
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
      -- archive: the "Remove" machine button; bring back: Admin > Archive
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

-- Adding contacts no longer needs an order: "contacts.create" is enough.
drop policy if exists "Allowed to add customers" on public.customers;
create policy "Allowed to add customers" on public.customers
  for insert to authenticated
  with check ((select public.has_any_perm(array['orders.new', 'admin.records', 'admin.import', 'contacts.create'])));
drop policy if exists "Allowed to edit customers" on public.customers;
create policy "Allowed to edit customers" on public.customers
  for update to authenticated
  using ((select public.has_any_perm(array['admin.records', 'admin.archive', 'admin.import', 'customer.contact', 'contacts.edit'])))
  with check ((select public.has_any_perm(array['admin.records', 'admin.archive', 'admin.import', 'customer.contact', 'contacts.edit'])));

-- ===========================================================================
-- 4. contact_list: what the Contacts screens read
-- ===========================================================================
-- (The view is made at the end of section 6: it counts followers.)

-- The contact and, for a company, its people (links and timeline cover them all).
create or replace function public.contact_family(p_contact uuid)
returns uuid[]
language sql
stable
security definer
set search_path = public
as $$
  select array_agg(id) from (
    select p_contact as id
    union
    select c.id from public.customers c join public.customers p on p.id = c.parent_id
     where c.parent_id = p_contact and p.is_company) s;
$$;

-- ===========================================================================
-- 5. Saving, archiving, tags
-- ===========================================================================
-- Insert or change a contact. Only the keys sent are changed.
create or replace function public.save_contact(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_row public.customers;
begin
  if v_id is null then
    perform public.require_perm('contacts.create', 'edit');
    insert into public.customers (name, is_company, parent_id, company, job_title, emails, phones, addresses, website,
                                  country, state_province, tax_region, language, tags, notes, external_ref)
    values (coalesce(p ->> 'name', ''),
            coalesce((p ->> 'is_company')::boolean, false),
            nullif(p ->> 'parent_id', '')::uuid,
            nullif(btrim(p ->> 'company'), ''),
            nullif(btrim(p ->> 'job_title'), ''),
            coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(p -> 'emails', '[]'::jsonb)) x), '{}'),
            coalesce(p -> 'phones', '[]'::jsonb),
            coalesce(p -> 'addresses', '{}'::jsonb),
            nullif(btrim(p ->> 'website'), ''),
            nullif(btrim(p ->> 'country'), ''),
            nullif(btrim(p ->> 'state_province'), ''),
            p ->> 'tax_region',
            p ->> 'language',
            coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(p -> 'tags', '[]'::jsonb)) x), '{}'),
            nullif(p ->> 'notes', ''),
            nullif(btrim(p ->> 'external_ref'), ''))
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
    is_company     = case when p ? 'is_company' then coalesce((p ->> 'is_company')::boolean, false) else is_company end,
    parent_id      = case when p ? 'parent_id' then nullif(p ->> 'parent_id', '')::uuid else parent_id end,
    company        = case when p ? 'company' then nullif(btrim(p ->> 'company'), '') else company end,
    job_title      = case when p ? 'job_title' then nullif(btrim(p ->> 'job_title'), '') else job_title end,
    emails         = case when p ? 'emails' then coalesce((select array_agg(x) from jsonb_array_elements_text(p -> 'emails') x), '{}') else emails end,
    phones         = case when p ? 'phones' then coalesce(p -> 'phones', '[]'::jsonb) else phones end,
    addresses      = case when p ? 'addresses' then coalesce(p -> 'addresses', '{}'::jsonb) else addresses end,
    website        = case when p ? 'website' then nullif(btrim(p ->> 'website'), '') else website end,
    country        = case when p ? 'country' then nullif(btrim(p ->> 'country'), '') else country end,
    state_province = case when p ? 'state_province' then nullif(btrim(p ->> 'state_province'), '') else state_province end,
    tax_region     = case when p ? 'tax_region' then p ->> 'tax_region' else tax_region end,
    language       = case when p ? 'language' then p ->> 'language' else language end,
    tags           = case when p ? 'tags' then coalesce((select array_agg(x) from jsonb_array_elements_text(p -> 'tags') x), '{}') else tags end,
    notes          = case when p ? 'notes' then nullif(p ->> 'notes', '') else notes end
  where id = v_id;
  return v_id;
end;
$$;

create or replace function public.archive_contact(p_id uuid, p_archived boolean default true)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('contacts.archive', 'edit');
  perform public.system_on();
  update public.customers set archived = coalesce(p_archived, true) where id = p_id;
  if not found then
    raise exception 'This contact was not found.' using errcode = 'P0002';
  end if;
end;
$$;

-- "Add tag" while editing a contact (people with contacts.tags.create).
create or replace function public.add_contact_tag(p_name text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v text := btrim(coalesce(p_name, ''));
begin
  perform public.require_perm('contacts.tags.create', 'edit');
  if v = '' or char_length(v) > 60 then
    raise exception 'A tag needs a name of up to 60 characters.' using errcode = '22023';
  end if;
  update public.option_lists set archived = false where list_name = 'contact_tag' and lower(value) = lower(v) and archived returning value into p_name;
  if p_name is not null then return p_name; end if;
  select value into p_name from public.option_lists where list_name = 'contact_tag' and lower(value) = lower(v);
  if p_name is not null then return p_name; end if;
  insert into public.option_lists (list_name, value, sort_order)
  values ('contact_tag', v, coalesce((select max(sort_order) + 1 from public.option_lists where list_name = 'contact_tag'), 1));
  return v;
end;
$$;

-- ===========================================================================
-- 6. Notes, emails, followers, notifications
-- ===========================================================================
create table if not exists public.contact_notes (
  id              uuid primary key default gen_random_uuid(),
  contact_id      uuid not null references public.customers (id) on delete cascade,
  body            text not null check (char_length(body) between 1 and 20000),
  created_by      text references public.allowed_users (email) on update cascade on delete set null,
  created_by_name text,
  created_at      timestamptz not null default now(),
  edited_at       timestamptz,
  archived        boolean not null default false
);
create index if not exists contact_notes_contact_idx on public.contact_notes (contact_id, created_at desc);
alter table public.contact_notes enable row level security;
create policy contact_notes_read on public.contact_notes for select to authenticated
  using ((select public.has_perm('contacts')) and (select public.has_perm('contacts.notes')) and not archived);
drop trigger if exists contact_notes_safe on public.contact_notes;
create trigger contact_notes_safe before insert or update of body on public.contact_notes
  for each row execute function public.reject_unsafe_notes('body');

-- Emails sent from the contact page (written by the send-email Edge Function).
create table if not exists public.contact_emails (
  id            uuid primary key default gen_random_uuid(),
  contact_id    uuid not null references public.customers (id) on delete cascade,
  to_emails     text[] not null default '{}',
  cc_emails     text[] not null default '{}',
  bcc_emails    text[] not null default '{}',
  subject       text not null,
  body          text,
  from_email    text,
  status        text not null check (status in ('sent', 'failed')),
  error         text,
  email_log_id  uuid references public.email_log (id) on delete set null,
  sent_by       text references public.allowed_users (email) on update cascade on delete set null,
  sent_by_name  text,
  created_at    timestamptz not null default now()
);
create index if not exists contact_emails_contact_idx on public.contact_emails (contact_id, created_at desc);
alter table public.contact_emails enable row level security;
create policy contact_emails_read on public.contact_emails for select to authenticated
  using ((select public.has_perm('contacts')) and (select public.has_perm('contacts.timeline.emails')));

create table if not exists public.contact_followers (
  contact_id    uuid not null references public.customers (id) on delete cascade,
  user_email    text not null references public.allowed_users (email) on update cascade on delete cascade,
  added_by_name text,
  created_at    timestamptz not null default now(),
  primary key (contact_id, user_email)
);
alter table public.contact_followers enable row level security;
create policy contact_followers_read on public.contact_followers for select to authenticated
  using (user_email = public.current_user_email() or ((select public.has_perm('contacts')) and (select public.has_perm('contacts.followers'))));

insert into public.notification_kinds (kind, label, description, sort_order, default_modes)
values
  ('contact_activity', 'Contacts you follow', 'A note, email, order, service call or file is added on a contact you follow.', 140,
   '{"app": "on", "push": "off", "email": "digest", "desktop": "on"}'),
  ('contact_followed', 'Added as a follower', 'Someone adds you as a follower of a contact.', 141,
   '{"app": "on", "push": "off", "email": "off", "desktop": "on"}')
on conflict (kind) do nothing;

-- Tells the followers of a contact (and of its company) about new activity.
-- Only people who may open Contacts, never the person who did it.
create or replace function public.contact_notify(p_contact uuid, p_title text, p_body text, p_link text, p_dedupe text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_c public.customers;
begin
  select * into v_c from public.customers where id = p_contact;
  if not found then return; end if;
  insert into public.notifications (user_email, kind, title, body, link, dedupe_key)
  select distinct f.user_email, 'contact_activity', left(p_title, 300), left(p_body, 2000),
         coalesce(p_link, '/contacts/' || p_contact), p_dedupe || ':' || f.user_email
    from public.contact_followers f
    join public.allowed_users a on a.email = f.user_email
   where f.contact_id in (v_c.id, v_c.parent_id)
     and f.user_email is distinct from public.current_user_email()
     and public.perm_of(f.user_email, 'contacts')
  on conflict do nothing;
end;
$$;

create or replace function public.contact_activity_notify()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
  v_contact uuid;
begin
  if tg_table_name = 'contact_notes' then
    select name into v_name from public.customers where id = new.contact_id;
    perform public.contact_notify(new.contact_id, coalesce(new.created_by_name, 'Someone') || ' added a note on ' || v_name,
                                  public.rich_to_plain(new.body), null, 'contact-note:' || new.id);
  elsif tg_table_name = 'contact_emails' then
    select name into v_name from public.customers where id = new.contact_id;
    perform public.contact_notify(new.contact_id, coalesce(new.sent_by_name, 'Someone') || ' emailed ' || v_name,
                                  new.subject, null, 'contact-email:' || new.id);
  elsif tg_table_name = 'orders' then
    if new.customer_id is null then return null; end if;
    select name into v_name from public.customers where id = new.customer_id;
    perform public.contact_notify(new.customer_id, 'New order ' || coalesce(new.order_code, '') || ' for ' || v_name,
                                  'Stage: ' || new.stage || '.', '/orders/' || new.id, 'contact-order:' || new.id);
  elsif tg_table_name = 'service_calls' then
    if new.customer_id is null then return null; end if;
    select name into v_name from public.customers where id = new.customer_id;
    perform public.contact_notify(new.customer_id, 'New service call S-' || new.call_number || ' for ' || v_name,
                                  coalesce((select title from public.board_cards where id = new.card_id), ''),
                                  '/service/calls/' || new.card_id, 'contact-call:' || new.card_id);
  elsif tg_table_name = 'files' then
    if new.record_type <> 'contact' or new.status <> 'ready' or (tg_op = 'UPDATE' and old.status = 'ready') then return null; end if;
    v_contact := new.record_id;
    select name into v_name from public.customers where id = v_contact;
    perform public.contact_notify(v_contact, coalesce(new.uploaded_by_name, 'Someone') || ' added a file on ' || v_name,
                                  new.name, null, 'contact-file:' || new.id);
  end if;
  return null;
end;
$$;
drop trigger if exists contact_notes_notify on public.contact_notes;
create trigger contact_notes_notify after insert on public.contact_notes for each row execute function public.contact_activity_notify();
drop trigger if exists contact_emails_notify on public.contact_emails;
create trigger contact_emails_notify after insert on public.contact_emails for each row execute function public.contact_activity_notify();
drop trigger if exists orders_contact_notify on public.orders;
create trigger orders_contact_notify after insert on public.orders for each row execute function public.contact_activity_notify();
drop trigger if exists service_calls_contact_notify on public.service_calls;
create trigger service_calls_contact_notify after insert on public.service_calls for each row execute function public.contact_activity_notify();

-- Notes: add / change own (or any with contacts.notes edit) / archive.
create or replace function public.save_contact_note(p_contact uuid, p_body text, p_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid := p_id;
  v_by text;
begin
  perform public.require_perm('contacts', 'view');
  perform public.require_perm('contacts.notes', 'edit');
  if p_body is null or btrim(public.rich_to_plain(p_body)) = '' then
    raise exception 'The note is empty.' using errcode = '22023';
  end if;
  if v_id is null then
    if not exists (select 1 from public.customers where id = p_contact) then
      raise exception 'This contact was not found.' using errcode = 'P0002';
    end if;
    insert into public.contact_notes (contact_id, body, created_by, created_by_name)
    values (p_contact, p_body, public.current_user_email(), public.current_user_name())
    returning id into v_id;
  else
    select created_by into v_by from public.contact_notes where id = v_id and not archived;
    if not found then
      raise exception 'This note was not found.' using errcode = 'P0002';
    end if;
    if v_by is distinct from public.current_user_email() and not public.is_admin() then
      raise exception 'Only the person who wrote a note can change it.' using errcode = '42501';
    end if;
    update public.contact_notes set body = p_body, edited_at = now() where id = v_id;
  end if;
  return v_id;
end;
$$;

create or replace function public.archive_contact_note(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_by text;
begin
  perform public.require_perm('contacts.notes', 'edit');
  select created_by into v_by from public.contact_notes where id = p_id;
  if not found then
    raise exception 'This note was not found.' using errcode = 'P0002';
  end if;
  if v_by is distinct from public.current_user_email() and not public.is_admin() then
    raise exception 'Only the person who wrote a note can archive it.' using errcode = '42501';
  end if;
  update public.contact_notes set archived = true where id = p_id;
end;
$$;

-- Follow / stop following oneself.
create or replace function public.follow_contact(p_contact uuid, p_follow boolean default true)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_perm('contacts', 'view');
  perform public.require_perm('contacts.follow', 'edit');
  if coalesce(p_follow, true) then
    insert into public.contact_followers (contact_id, user_email, added_by_name)
    values (p_contact, public.current_user_email(), public.current_user_name())
    on conflict do nothing;
  else
    delete from public.contact_followers where contact_id = p_contact and user_email = public.current_user_email();
  end if;
end;
$$;

-- Add or remove teammates (each new one is told).
create or replace function public.set_contact_followers(p_contact uuid, p_add text[], p_remove text[])
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  e text;
  v_name text;
begin
  perform public.require_perm('contacts.followers', 'edit');
  select name into v_name from public.customers where id = p_contact;
  if v_name is null then
    raise exception 'This contact was not found.' using errcode = 'P0002';
  end if;
  delete from public.contact_followers where contact_id = p_contact and user_email = any (coalesce(p_remove, '{}'));
  foreach e in array coalesce(p_add, '{}') loop
    e := lower(btrim(e));
    if not exists (select 1 from public.allowed_users where email = e) then
      raise exception '% is not on the users list.', e using errcode = '22023';
    end if;
    if not public.perm_of(e, 'contacts') then
      raise exception '% cannot open Contacts. Allow Contacts for them in Admin → Users first.', e using errcode = '22023';
    end if;
    insert into public.contact_followers (contact_id, user_email, added_by_name)
    values (p_contact, e, public.current_user_name())
    on conflict do nothing;
    if found and e is distinct from public.current_user_email() then
      insert into public.notifications (user_email, kind, title, body, link)
      values (e, 'contact_followed', public.current_user_name() || ' added you as a follower of ' || v_name,
              'You will be told about new notes, emails, orders, service calls and files on this contact.', '/contacts/' || p_contact);
    end if;
  end loop;
end;
$$;

-- People who may follow contacts (the pickers).
create or replace function public.contact_follower_choices()
returns table (email text, name text)
language sql
stable
security definer
set search_path = public
as $$
  select a.email, coalesce(nullif(btrim(a.name), ''), a.email)
    from public.allowed_users a
   where public.has_perm('contacts.followers', 'edit') and public.perm_of(a.email, 'contacts')
   order by 2;
$$;

create or replace function public.contact_follower_list(p_contact uuid)
returns table (email text, name text, added_by_name text, created_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select f.user_email, coalesce(nullif(btrim(a.name), ''), f.user_email), f.added_by_name, f.created_at
    from public.contact_followers f join public.allowed_users a on a.email = f.user_email
   where f.contact_id = p_contact
     and public.has_perm('contacts') and (public.has_perm('contacts.followers') or f.user_email = public.current_user_email())
   order by 2;
$$;

-- The secure view of section 4.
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
  exists (select 1 from public.contact_followers f where f.contact_id = c.id and f.user_email = public.current_user_email()) as following
from public.customers c
left join public.customers p on p.id = c.parent_id
where (select public.has_perm('contacts'));

-- ===========================================================================
-- 7. Files on a contact (record type 'contact', permission contacts.files)
-- ===========================================================================
alter table public.files drop constraint if exists files_record_type_check;
alter table public.files add constraint files_record_type_check check (record_type in
  ('checklist_item', 'checklist', 'board_card', 'service_order', 'service_call', 'machine', 'refurb_job', 'contact'));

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
  end if;

  return v_level;
end;
$$;

drop trigger if exists files_contact_notify on public.files;
create trigger files_contact_notify after insert or update of status on public.files
  for each row execute function public.contact_activity_notify();

-- ===========================================================================
-- 8. Timeline: everything about a contact (and a company's people), newest first.
-- Each part only with the permission that shows it.
-- ===========================================================================
create or replace function public.contact_timeline(p_contact uuid, p_limit integer default 200)
returns table (at timestamptz, kind text, title text, body text, link text, who text, ref_id uuid, contact_id uuid)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_ids uuid[];
  v_emails text[];
begin
  if not public.has_perm('contacts', 'view') then
    raise exception 'You do not have permission to open Contacts.' using errcode = '42501';
  end if;
  v_ids := public.contact_family(p_contact);
  select coalesce(array_agg(distinct e), '{}') into v_emails
    from public.customers c, unnest(c.emails) e where c.id = any (v_ids);

  return query
  select * from (
    -- Created / merged
    select c.created_at, 'created'::text, 'Contact created'::text, null::text, null::text, c.created_by_name, c.id, c.id
      from public.customers c where c.id = any (v_ids)
    union all
    select m.updated_at, 'merged', 'Merged into this contact: ' || m.name, null, null, null, m.id, p_contact
      from public.customers m where m.merged_into = p_contact
    -- Notes
    union all
    select n.created_at, 'note', 'Note', n.body, null, n.created_by_name, n.id, n.contact_id
      from public.contact_notes n
     where n.contact_id = any (v_ids) and not n.archived and public.has_perm('contacts.notes')
    -- Emails sent from the contact page
    union all
    select e.created_at, 'email', e.subject,
           'To ' || array_to_string(e.to_emails || e.cc_emails, ', ') || case when e.status = 'failed' then ' (not sent: ' || coalesce(e.error, 'unknown error') || ')' else '' end
             || coalesce(E'\n\n' || public.rich_to_plain(e.body), ''),
           null, e.sent_by_name, e.id, e.contact_id
      from public.contact_emails e
     where e.contact_id = any (v_ids) and public.has_perm('contacts.timeline.emails')
    -- Other emails the app sent to these addresses (reminders, certificates, quotes, declarations)
    union all
    select l.created_at, 'email_app',
           l.subject,
           case l.kind when 'reminder' then 'Customer reminder' when 'certificate' then 'Certificate or service report'
                       when 'ce_declaration' then 'Declaration of conformity' when 'freight_quote' then 'Freight quote request'
                       else 'Email' end || ' to ' || l.to_email || case when l.status = 'failed' then ' (not sent)' else '' end,
           null, coalesce(l.created_by, l.from_email), l.id, p_contact
      from public.email_log l
     where public.has_perm('contacts.timeline.emails')
       and l.kind in ('reminder', 'certificate', 'ce_declaration', 'freight_quote')
       and exists (select 1 from unnest(v_emails) e where position(e in lower(l.to_email)) > 0)
    -- Orders: made and shipped
    union all
    select o.created_at, 'order', 'Order ' || o.order_code || ' created', 'Stage: ' || o.stage, '/orders/' || o.id, null, o.id, o.customer_id
      from public.orders o
     where o.customer_id = any (v_ids) and not o.archived and public.has_perm('order.page')
    union all
    select (o.actual_ship_date::timestamp + interval '12 hours') at time zone 'America/Halifax', 'shipped',
           'Order ' || o.order_code || ' shipped', null, '/orders/' || o.id, null, o.id, o.customer_id
      from public.orders o
     where o.customer_id = any (v_ids) and o.actual_ship_date is not null and not o.archived and public.has_perm('order.page')
    -- Service calls and days on site
    union all
    select bc.created_at, 'service_call', 'Service call S-' || s.call_number || ': ' || bc.title, null,
           '/service/calls/' || s.card_id, null, s.card_id, s.customer_id
      from public.service_calls s join public.board_cards bc on bc.id = s.card_id
     where s.customer_id = any (v_ids) and public.has_perm('service.calls')
    union all
    select (se.entry_date::timestamp + interval '12 hours') at time zone 'America/Halifax', 'service_day',
           case se.kind when 'travel' then 'Travel day' else 'Day on site' end
             || case when se.order_id is not null then ' (order ' || o.order_code || ')' else ' (service call S-' || s.call_number || ')' end,
           nullif(public.rich_to_plain(se.notes), ''),
           case when se.order_id is not null then '/service/' || se.order_id else '/service/calls/' || se.service_call_id end,
           se.created_by_name, se.id, coalesce(o.customer_id, s.customer_id)
      from public.service_entries se
      left join public.orders o on o.id = se.order_id
      left join public.service_calls s on s.card_id = se.service_call_id
     where not se.archived and public.has_perm('service')
       and (o.customer_id = any (v_ids) or s.customer_id = any (v_ids))
    -- Certificates and service reports
    union all
    select coalesce(sc.locked_at, sc.created_at), 'certificate',
           case when sc.kind = 'service_report' then 'Service report' else 'Commissioning certificate' end
             || ' v' || sc.version || case when sc.status = 'signed' then ' signed' when sc.status = 'superseded' then ' (replaced)' else ' (draft)' end,
           null, '/service/certificates/' || sc.id, null, sc.id, coalesce(o.customer_id, s.customer_id)
      from public.service_certificates sc
      left join public.orders o on o.id = sc.order_id
      left join public.service_calls s on s.card_id = sc.service_call_id
     where public.has_perm('service.certificate')
       and (o.customer_id = any (v_ids) or s.customer_id = any (v_ids))
    -- Machine owners
    union all
    select mo.created_at, 'owner', 'Became the owner of ' || coalesce(mt.name, 'a machine') || coalesce(' ' || m.serial_number, ''),
           null, '/machines/' || m.id, mo.created_by, m.id, mo.customer_id
      from public.machine_owners mo
      join public.order_machines m on m.id = mo.machine_id
      left join public.machine_types mt on mt.id = m.machine_type_id
     where mo.customer_id = any (v_ids) and public.has_perm('machines')
    -- Files
    union all
    select f.ready_at, 'file', f.name, null, null, f.uploaded_by_name, f.id, f.record_id
      from public.files f
     where f.record_type = 'contact' and f.record_id = any (v_ids) and f.status = 'ready' and not f.archived
       and public.has_perm('contacts.files')
  ) t (at, kind, title, body, link, who, ref_id, contact_id)
  where t.at is not null
  order by 1 desc
  limit greatest(1, least(coalesce(p_limit, 200), 1000));
end;
$$;

-- Machines of a contact (and a company's people): owned now, bought on its
-- orders, or owned before. Serials included; needs the Machines permission.
create or replace function public.contact_machines(p_contact uuid)
returns table (machine_id uuid, machine text, serial text, order_id uuid, order_code text, owned_now boolean)
language sql
stable
security definer
set search_path = public
as $$
  with fam as (select unnest(public.contact_family(p_contact)) as id),
  ms as (
    select m.id, mt.name, m.serial_number, o.id as order_id, o.order_code, o.order_date, public.machine_owner_id(m.id) as owner
      from public.order_machines m
      left join public.orders o on o.id = m.order_id
      join public.machine_types mt on mt.id = m.machine_type_id
     where not m.archived
       and (o.customer_id in (select id from fam)
            or exists (select 1 from public.machine_owners mo where mo.machine_id = m.id and mo.customer_id in (select id from fam))))
  select id, name, serial_number, order_id, order_code, owner in (select id from fam)
    from ms
   where public.has_perm('contacts') and public.has_perm('machines')
   order by 6 desc, order_date desc nulls last, name, serial_number;
$$;

-- ===========================================================================
-- 9. Duplicates and merge
-- ===========================================================================
-- Pairs that look like the same contact: a shared email address, or the same
-- name (and company) and country.
create or replace function public.contact_duplicates()
returns table (keep_id uuid, other_id uuid, reason text)
language sql
stable
security definer
set search_path = public
as $$
  with live as (
    select c.id, c.name, c.company, c.country, c.emails, c.is_company, c.created_at
      from public.customers c where not c.archived and c.merged_into is null
  ),
  pairs as (
    select a.id a_id, b.id b_id, 'Same email address: ' || e as reason
      from live a cross join lateral unnest(a.emails) e
      join live b on b.id <> a.id and e = any (b.emails)
     where (a.created_at, a.id) < (b.created_at, b.id)
    union all
    select a.id, b.id, 'Same name' || case when a.company is not null then ' and company' else '' end
      from live a join live b
        on b.id <> a.id and lower(btrim(a.name)) = lower(btrim(b.name))
       and coalesce(lower(btrim(a.company)), '') = coalesce(lower(btrim(b.company)), '')
       and a.is_company = b.is_company
       and coalesce(lower(a.country), '') = coalesce(lower(b.country), '')
     where (a.created_at, a.id) < (b.created_at, b.id)
  )
  select distinct on (a_id, b_id) a_id, b_id, reason from pairs
   where public.has_perm('contacts.merge', 'edit')
   order by a_id, b_id
   limit 500;
$$;

-- Merge contacts into one. Every record pointing at a merged contact (orders,
-- machine owners, service calls, cards, calendar, files, notes, emails,
-- followers, people of a company …) moves to the one kept; empty fields of the
-- one kept are filled; emails, phones and tags are combined; the merged
-- contacts are archived with "merged into". p_apply = false only counts.
create or replace function public.merge_contacts(p_keep uuid, p_merge uuid[], p_apply boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_keep public.customers;
  v_m public.customers;
  v_ids uuid[];
  r record;
  v_n bigint;
  v_counts jsonb := '{}'::jsonb;
  v_total bigint := 0;
  v_notes text;
begin
  perform public.require_perm('contacts.merge', 'edit');
  v_ids := array(select distinct x from unnest(coalesce(p_merge, '{}')) x where x is distinct from p_keep);
  if cardinality(v_ids) = 0 then
    raise exception 'Select at least one other contact to merge.' using errcode = '22023';
  end if;
  select * into v_keep from public.customers where id = p_keep;
  if not found then
    raise exception 'The contact to keep was not found.' using errcode = 'P0002';
  end if;
  if (select count(*) from public.customers where id = any (v_ids)) <> cardinality(v_ids) then
    raise exception 'One of the contacts to merge was not found.' using errcode = 'P0002';
  end if;

  -- Every column in the database that points at a contact.
  for r in
    select n.nspname sch, t.relname tbl, a.attname col
      from pg_constraint k
      join pg_class t on t.oid = k.conrelid
      join pg_namespace n on n.oid = t.relnamespace
      join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
     where k.contype = 'f' and k.confrelid = 'public.customers'::regclass and cardinality(k.conkey) = 1
       and not (t.relname = 'customers' and a.attname = 'merged_into')
     order by 2, 3
  loop
    execute format('select count(*) from %I.%I where %I = any ($1)', r.sch, r.tbl, r.col) into v_n using v_ids;
    if r.tbl = 'customers' and r.col = 'parent_id' then
      -- a merged contact's people move to the one kept (the kept one itself never belongs to itself)
      null;
    end if;
    if v_n > 0 then
      v_counts := v_counts || jsonb_build_object(r.tbl || '.' || r.col, v_n);
      v_total := v_total + v_n;
    end if;
  end loop;
  select count(*) into v_n from public.files where record_type = 'contact' and record_id = any (v_ids) and status <> 'deleted';
  if v_n > 0 then
    v_counts := v_counts || jsonb_build_object('files', v_n);
  end if;

  if not coalesce(p_apply, false) then
    return jsonb_build_object('keep', p_keep, 'merge', to_jsonb(v_ids), 'counts', v_counts, 'total', v_total);
  end if;

  perform public.system_on();
  -- Followers first (one row per person).
  insert into public.contact_followers (contact_id, user_email, added_by_name, created_at)
  select p_keep, user_email, added_by_name, created_at from public.contact_followers where contact_id = any (v_ids)
  on conflict do nothing;
  delete from public.contact_followers where contact_id = any (v_ids);
  -- A merged company's people (but never the kept contact itself).
  update public.customers set parent_id = case when id = p_keep then null else p_keep end where parent_id = any (v_ids);

  for r in
    select n.nspname sch, t.relname tbl, a.attname col
      from pg_constraint k
      join pg_class t on t.oid = k.conrelid
      join pg_namespace n on n.oid = t.relnamespace
      join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
     where k.contype = 'f' and k.confrelid = 'public.customers'::regclass and cardinality(k.conkey) = 1
       and t.relname not in ('customers', 'contact_followers')
  loop
    execute format('update %I.%I set %I = $1 where %I = any ($2)', r.sch, r.tbl, r.col, r.col) using p_keep, v_ids;
  end loop;
  update public.files set record_id = p_keep where record_type = 'contact' and record_id = any (v_ids);

  -- Fill the kept contact.
  for v_m in select * from public.customers where id = any (v_ids) order by created_at loop
    update public.customers k set
      emails         = (select coalesce(array_agg(distinct e), '{}') from unnest(k.emails || v_m.emails) e),
      phones         = k.phones || coalesce((select jsonb_agg(p) from jsonb_array_elements(v_m.phones) p
                                              where not exists (select 1 from jsonb_array_elements(k.phones) q where q ->> 'number' = p ->> 'number')), '[]'::jsonb),
      addresses      = v_m.addresses || k.addresses,
      tags           = (select coalesce(array_agg(distinct t), '{}') from unnest(k.tags || v_m.tags) t),
      company        = coalesce(k.company, v_m.company),
      job_title      = coalesce(k.job_title, v_m.job_title),
      website        = coalesce(k.website, v_m.website),
      country        = coalesce(k.country, v_m.country),
      state_province = coalesce(k.state_province, v_m.state_province),
      tax_region     = coalesce(k.tax_region, v_m.tax_region),
      language       = coalesce(k.language, v_m.language),
      external_ref   = coalesce(k.external_ref, v_m.external_ref),
      parent_id      = coalesce(k.parent_id, case when v_m.parent_id = p_keep then null else v_m.parent_id end),
      notes          = case when nullif(v_m.notes, '') is null then k.notes
                            when nullif(k.notes, '') is null then v_m.notes
                            else k.notes || '<p><strong>From ' || replace(replace(v_m.name, '<', '&lt;'), '>', '&gt;') || ':</strong></p>' || v_m.notes end
     where k.id = p_keep;
    update public.customers set archived = true, merged_into = p_keep where id = v_m.id;
  end loop;

  select string_agg(name, ', ') into v_notes from public.customers where id = any (v_ids);
  perform public.log_admin_action('customers', p_keep::text, null,
    jsonb_build_object('merged', v_notes, 'into', v_keep.name, 'moved', v_counts));
  return jsonb_build_object('keep', p_keep, 'merge', to_jsonb(v_ids), 'counts', v_counts, 'total', v_total, 'applied', true);
end;
$$;

-- ===========================================================================
-- 10. Import (Odoo contacts export, matched columns)
-- Each row: {row, action create | update | skip, match_id, is_company, name,
-- company_name, job_title, emails [], phones [{label, number}], addresses {},
-- website, country, state_province, tax_region, language, tags [], notes,
-- external_ref}. Companies are made first, then people are linked to their
-- company by name (one in the file or one already saved). Missing tax
-- regions, languages and tags are added to their lists. p_apply = false tries
-- everything and rolls it back (the preview).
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
              is_company     = c.is_company or coalesce((r ->> 'is_company')::boolean, false),
              parent_id      = coalesce(c.parent_id, v_parent),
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
-- 11. Start page and email log
-- ===========================================================================
alter table public.user_preferences drop constraint user_preferences_start_page_check;
alter table public.user_preferences add constraint user_preferences_start_page_check
  check (start_page is null or start_page in
    ('/dashboard', '/board', '/orders', '/orders/new', '/payments', '/freight', '/reports/department-delays',
     '/reports/build-times', '/machines', '/boards', '/notices', '/service', '/calendar', '/chat', '/agent', '/settings', '/admin', '/shop-board',
     '/timesheets', '/my-timesheet', '/time-off', '/automations', '/contacts'));

alter table public.email_log drop constraint email_log_kind_check;
alter table public.email_log add constraint email_log_kind_check
  check (kind in ('notification', 'digest', 'test', 'resend', 'certificate', 'ce_declaration', 'freight_quote', 'reminder', 'welcome', 'contact'));

-- ===========================================================================
-- 12. Access lockdown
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
