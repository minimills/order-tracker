-- 0071: ONE contact picker for the whole app (see CLAUDE.md → CONTACTS → "Picking a contact").
--
-- Bug fixed: contacts made on the Contacts page did not appear in the machine
-- dialogs (Add Existing Machine: original customer / current owner; Change
-- Owner). The database had them; the screen loaded every customer once, sorted
-- by name, and offered only the FIRST 60 names (and the server returns at most
-- 1000 rows anyway), so anyone whose name sorted later could not be chosen. Other
-- pickers each had their own list or search (name and company only).
--
-- contact_search() searches ALL active contacts on the server each time people
-- type, so a contact made a second ago is found at once:
--   * people and companies (p_kind 'person' / 'company' to narrow),
--   * every word typed must match the name, company, the company a person
--     belongs to, job title, province / state or country; with the
--     "customer.contact" permission also emails, phones (digits are compared
--     without spaces or dashes) and the cities of the billing, shipping and site
--     addresses (contact details stay hidden without that permission, as in
--     contact_list),
--   * nothing typed = the most recently added or changed contacts,
--   * p_ids returns those contacts as well (the one already chosen, even when archived);
--     `chosen` = returned only because it was asked for, not because it matched,
--   * archived and merged contacts are left out of the results.
-- Readable by everyone signed in, like customer_list (the pickers were already).

create or replace function public.contact_search(
  p_query text default '',
  p_limit integer default 30,
  p_ids uuid[] default null,
  p_kind text default null
)
returns table (
  id uuid,
  name text,
  company text,
  is_company boolean,
  parent_id uuid,
  parent_name text,
  job_title text,
  email text,
  phone text,
  city text,
  state_province text,
  country text,
  archived boolean,
  chosen boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_contact boolean := public.has_perm('customer.contact', 'view');
  v_words text[];
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 100);
  v_q text := btrim(coalesce(p_query, ''));
begin
  if not public.is_allowed_user() then
    raise exception 'You do not have access.' using errcode = '42501';
  end if;
  if p_kind is not null and p_kind not in ('person', 'company') then
    raise exception 'Unknown kind of contact: %', p_kind using errcode = '22023';
  end if;
  v_words := array(select w from regexp_split_to_table(lower(v_q), '\s+') w where w <> '' limit 8);

  return query
  with base as (
    select c.id, c.name, c.company, c.is_company, c.parent_id, p.name as parent_name, c.job_title,
           c.emails, c.phones, c.addresses, c.phone as old_phone, c.state_province, c.country, c.archived, c.merged_into,
           greatest(c.created_at, c.updated_at) as touched,
           (p_ids is not null and c.id = any (p_ids)) as asked
    from public.customers c
    left join public.customers p on p.id = c.parent_id
  ),
  shaped as (
    select b.*,
      -- Text that every word is looked for in (contact details only with permission).
      lower(concat_ws(' ', b.name, b.company, b.parent_name, b.job_title, b.state_province, b.country,
        case when v_contact then array_to_string(b.emails, ' ') end,
        case when v_contact then (select string_agg(coalesce(x ->> 'number', ''), ' ') from jsonb_array_elements(case when jsonb_typeof(b.phones) = 'array' then b.phones else '[]'::jsonb end) x) end,
        case when v_contact then b.old_phone end,
        case when v_contact then concat_ws(' ', b.addresses #>> '{billing,city}', b.addresses #>> '{shipping,city}', b.addresses #>> '{site,city}') end
      )) as hay,
      case when v_contact then regexp_replace(concat_ws(' ',
        (select string_agg(coalesce(x ->> 'number', ''), ' ') from jsonb_array_elements(case when jsonb_typeof(b.phones) = 'array' then b.phones else '[]'::jsonb end) x),
        b.old_phone), '\D', '', 'g') else '' end as digits
    from base b
  ),
  hits as (
    select s.*,
      case
        when v_q = '' then 3
        when lower(s.name) = lower(v_q) or lower(coalesce(s.company, '')) = lower(v_q) then 0
        when lower(s.name) like replace(replace(replace(lower(v_q), '\', '\\'), '%', '\%'), '_', '\_') || '%'
          or lower(coalesce(s.company, '')) like replace(replace(replace(lower(v_q), '\', '\\'), '%', '\%'), '_', '\_') || '%' then 1
        else 2
      end as rank
    from (
      select s2.*,
        (not s2.archived and s2.merged_into is null
         and (p_kind is null or (p_kind = 'company') = s2.is_company)
         and not exists (
           select 1 from unnest(v_words) w
           where position(w in s2.hay) = 0
             and not (length(regexp_replace(w, '\D', '', 'g')) >= 3
                      and w ~ '^[0-9()+\-. ]+$'
                      and position(regexp_replace(w, '\D', '', 'g') in s2.digits) > 0))) as matched
      from shaped s2
    ) s
    where s.asked or s.matched
  )
  select h.id, h.name, h.company, h.is_company, h.parent_id, h.parent_name, h.job_title,
    case when v_contact then h.emails[1] end,
    case when v_contact then coalesce((select x ->> 'number' from jsonb_array_elements(case when jsonb_typeof(h.phones) = 'array' then h.phones else '[]'::jsonb end) x limit 1), h.old_phone) end,
    case when v_contact then coalesce(nullif(h.addresses #>> '{billing,city}', ''), nullif(h.addresses #>> '{shipping,city}', ''), nullif(h.addresses #>> '{site,city}', '')) end,
    h.state_province, h.country, h.archived, (h.asked and not h.matched)
  from hits h
  order by (h.asked and not h.matched) desc, h.rank, case when v_q = '' then h.touched end desc nulls last, lower(h.name), h.id
  limit v_limit + coalesce(cardinality(p_ids), 0);
end;
$$;

comment on function public.contact_search(text, integer, uuid[], text) is
  'THE contact picker search (components/contacts/ContactPicker): all active people and companies, every word must match; contact details only with customer.contact.';

-- ===========================================================================
-- Access lockdown (the full block of the latest migration (0070), unchanged)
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
