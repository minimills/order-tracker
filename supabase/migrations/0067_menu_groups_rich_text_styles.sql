-- 0067 Menu groups, type-to-search dropdowns, more formatting in the editor.
--
-- Sections (run this whole file once in the Supabase SQL Editor):
--   1. Menu groups each person has open (user_preferences.menu_open, set_my_preferences)
--   2. Machine Reports can be a start page (it is in the menu)
--   3. Formatted text: font, size, colour and highlight are allowed; style
--      attributes with url(), expression() or @import are refused
--   4. Access lockdown
--
-- The dropdowns (type to search, "Create …" in some lists) need no database
-- change: creating a list value uses the existing option_lists rules
-- (can_admin('dropdowns')), add_freight_agent, add_contact_tag and save_contact.

-- ===========================================================================
-- 1. Menu groups each person has open
-- ===========================================================================
alter table public.user_preferences add column if not exists menu_open text[];

create or replace function public.set_my_preferences(p jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me text := public.current_user_email();
  v_menu text[];
begin
  if not public.is_allowed_user() then
    raise exception 'Please sign in again.' using errcode = '42501';
  end if;
  if p ? 'theme' or p ? 'glass_base' then
    perform public.require_perm('settings.theme');
    if p ? 'theme' and p ->> 'theme' not in ('light', 'dark', 'system', 'glass') then
      raise exception 'Choose Light, Dark, System or Glass.' using errcode = '22023';
    end if;
    if p ? 'glass_base' and p ->> 'glass_base' not in ('light', 'dark', 'system') then
      raise exception 'Choose Light, Dark or System for the glass colours.' using errcode = '22023';
    end if;
  end if;
  if p ? 'shop_board_view' and p ->> 'shop_board_view' not in ('rows', 'list', 'cards') then
    raise exception 'Choose Across, List or Cards.' using errcode = '22023';
  end if;
  if p ? 'shop_board_sort' and p ->> 'shop_board_sort' not in ('asc', 'desc') then
    raise exception 'Choose lowest or highest order number first.' using errcode = '22023';
  end if;
  if p ? 'desktop_notifications' then
    perform public.require_perm('settings.notifications', 'view');
  end if;
  if p ? 'menu_open' then
    if jsonb_typeof(p -> 'menu_open') <> 'array' or jsonb_array_length(p -> 'menu_open') > 30 then
      raise exception 'The open menu groups could not be remembered.' using errcode = '22023';
    end if;
    select coalesce(array_agg(distinct g), '{}') into v_menu
      from jsonb_array_elements_text(p -> 'menu_open') g
     where g ~ '^[a-z_]{1,30}$';
  end if;
  insert into public.user_preferences (user_email) values (v_me) on conflict (user_email) do nothing;
  update public.user_preferences
     set theme = case when p ? 'theme' then p ->> 'theme' else theme end,
         glass_base = case when p ? 'glass_base' then p ->> 'glass_base' else glass_base end,
         sidebar_collapsed = case when p ? 'sidebar_collapsed' then (p ->> 'sidebar_collapsed')::boolean else sidebar_collapsed end,
         desktop_notifications = case when p ? 'desktop_notifications' then (p ->> 'desktop_notifications')::boolean else desktop_notifications end,
         shop_board_view = case when p ? 'shop_board_view' then p ->> 'shop_board_view' else shop_board_view end,
         shop_board_sort = case when p ? 'shop_board_sort' then p ->> 'shop_board_sort' else shop_board_sort end,
         menu_open = case when p ? 'menu_open' then v_menu else menu_open end
   where user_email = v_me;
end;
$$;

-- ===========================================================================
-- 2. Machine Reports can be a start page
-- ===========================================================================
alter table public.user_preferences drop constraint if exists user_preferences_start_page_check;
alter table public.user_preferences add constraint user_preferences_start_page_check check (start_page is null or start_page = any (array[
  '/dashboard', '/board', '/orders', '/orders/new', '/payments', '/freight', '/reports/department-delays', '/reports/build-times',
  '/machines', '/boards', '/notices', '/service', '/calendar', '/chat', '/agent', '/settings', '/admin', '/shop-board', '/timesheets',
  '/my-timesheet', '/time-off', '/automations', '/contacts', '/plan', '/timers', '/reports/custom', '/prototyping', '/subscriptions',
  '/reports/machines']));

-- ===========================================================================
-- 3. Formatted text: styles from the editor only
-- ===========================================================================
-- The editor now writes <span style="font-family / font-size / color"> and
-- <mark style="background-color">. The app keeps only those styles
-- (cleanStyle in src/lib/richText.ts); the database also refuses style
-- attributes that could load something (url(), expression(), @import).
create or replace function public.is_safe_rich_text(p_text text)
returns boolean
language sql
immutable
as $$
  select p_text is null
      or p_text !~* '<\s*/?\s*(script|iframe|object|embed|style|link|meta|base|form|svg|math|img|video|audio|source|frame|frameset|applet|template|textarea|button|select)(\s|>|/)'
     and p_text !~* '\son[a-z]+\s*='
     and p_text !~* '(javascript|vbscript)\s*:'
     and p_text !~* 'srcdoc'
     and p_text !~* 'href\s*=\s*["'']?\s*(?![\s"'']|https?:|mailto:|tel:)'
     and p_text !~* 'style\s*=\s*["''][^"'']*(url\s*\(|expression\s*\(|@import|behavior\s*:|-moz-binding)';
$$;

-- ===========================================================================
-- 4. Access lockdown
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
