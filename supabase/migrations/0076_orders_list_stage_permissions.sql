-- 0076 Orders list: which stages each person may see (Admin → Users → Permissions
-- → Orders list → Stages shown).
--
-- One permission per stage: orders.list.stage.quote, .confirmed, .in_production,
-- .ready, .ready_to_ship, .shipped, .cancelled. The Orders List page lists, totals,
-- prints and exports only orders in the allowed stages, and offers only those
-- stages in its filters. (The page is a screen control: the Orders board, the
-- Order page and the reports keep their own permissions.)
--
-- So that nothing changes today, everyone who can open the Orders List gets all
-- seven stages now, and so do the permission presets (Admin → Users → presets)
-- and the department presets that include the Orders List. Take a stage away
-- from a person afterwards to hide it from them.
-- Run this whole file once in the Supabase SQL Editor.

update public.user_permissions
   set perms = perms || '{"orders.list.stage.quote": "view", "orders.list.stage.confirmed": "view", "orders.list.stage.in_production": "view", "orders.list.stage.ready": "view", "orders.list.stage.ready_to_ship": "view", "orders.list.stage.shipped": "view", "orders.list.stage.cancelled": "view"}'::jsonb
 where perms ? 'orders.list';

update public.permission_templates
   set perms = perms || '{"orders.list.stage.quote": "view", "orders.list.stage.confirmed": "view", "orders.list.stage.in_production": "view", "orders.list.stage.ready": "view", "orders.list.stage.ready_to_ship": "view", "orders.list.stage.shipped": "view", "orders.list.stage.cancelled": "view"}'::jsonb
 where perms ? 'orders.list';

update public.departments
   set default_permissions = default_permissions || '{"orders.list.stage.quote": "view", "orders.list.stage.confirmed": "view", "orders.list.stage.in_production": "view", "orders.list.stage.ready": "view", "orders.list.stage.ready_to_ship": "view", "orders.list.stage.shipped": "view", "orders.list.stage.cancelled": "view"}'::jsonb
 where default_permissions ? 'orders.list';

-- ===========================================================================
-- Access lockdown
-- ===========================================================================
-- The full lockdown block of the latest migration (0075).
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
