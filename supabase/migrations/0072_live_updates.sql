-- 0072: live updates everywhere (CLAUDE.md → LIVE UPDATES).
--
-- 1. Every main table people read is added to the Supabase Realtime publication
--    `supabase_realtime`. Realtime checks Row Level Security for every change and
--    every person (the same SELECT policies as the app), and leaves out columns a
--    person may not read (for example customers.emails without "Contact details"),
--    so nobody receives a change they could not see in the app. Left out on
--    purpose: secrets and tokens (calendar_feeds, calendar_imports, push
--    subscriptions, saved signatures, mailboxes), pay (employee_pay_rates), logs
--    that change all the time (email_log, automation_runs, user_activity) and
--    tables without a SELECT policy (they would never send anything).
-- 2. record_changes: who last changed a record by hand (not the automatic
--    renumbering and other system changes), for the notice "<name> updated
--    this – Review Changes" while someone else is editing it. Readable only for
--    records the reader can see (policy through live_can_see(), which looks at
--    the record with the reader's own permissions).

-- ---------------------------------------------------------------------------
-- 1. Realtime publication
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
  wanted text[] := array[
    -- contacts and orders
    'customers', 'contact_notes', 'contact_followers', 'contact_emails',
    'orders', 'order_machines', 'payments', 'order_deadlines', 'order_reminders', 'order_number_history',
    'ship_date_changes', 'deadline_results', 'machine_steps', 'customer_updates',
    -- machines
    'machine_types', 'machine_owners', 'machine_orders', 'machine_serial_aliases', 'machine_buybacks',
    'machine_checklists_all', 'machine_checklist_items', 'checklist_template_items', 'build_checklist_items',
    'refurb_jobs', 'refurb_notes', 'refurb_parts', 'refurb_costs', 'refurb_checklist_items', 'ce_declarations',
    -- boards, cards, checklists, timers
    'boards', 'board_stages', 'board_labels', 'board_shares', 'board_notify_rules', 'board_templates',
    'board_cards', 'board_card_labels', 'board_card_assignees', 'board_card_events', 'board_card_stage_times',
    'board_checklists', 'board_checklist_items', 'board_comments', 'board_time_pauses', 'board_collapsed_stages',
    'production_stage_template', 'production_assignments', 'timer_checks', 'timer_pause_changes', 'timer_settings',
    'timer_rule_people', 'week_plan_items',
    -- notices, events, chat, notifications
    'notices', 'notice_audience', 'notice_reads', 'notice_reactions', 'notice_comments',
    'company_events', 'company_event_audience', 'company_event_rsvps', 'company_holidays',
    'closure_alerts', 'closure_alert_updates', 'personal_notes',
    'chat_conversations', 'chat_members', 'chat_messages', 'chat_reactions', 'chat_settings',
    'notifications', 'notification_settings', 'alert_states',
    -- calendar, service and training
    'tech_calendar_entries', 'calendar_entry_shares', 'tech_phone_events',
    'service_calls', 'service_call_machines', 'service_entries', 'service_entry_machines',
    'service_certificates', 'certificate_sends', 'document_templates',
    -- timesheets and time off
    'employees', 'department_managers', 'timesheet_weeks', 'timesheet_week_events', 'time_entries',
    'banked_hours', 'time_off_requests', 'leave_entitlement_changes',
    -- freight and crating
    'freight_breakdowns', 'freight_agents', 'freight_quote_requests', 'incoming_shipments',
    'crates', 'crate_machines', 'crate_plans', 'crate_plan_machines', 'crate_plan_templates', 'crating_picks',
    -- files, prototyping, subscriptions, reports, automations, dashboards
    'files', 'proto_projects', 'proto_members', 'proto_events', 'proto_time_entries', 'proto_materials',
    'proto_log_entries', 'subscriptions', 'subscription_users', 'subscription_notify_people',
    'subscription_events', 'subscription_decisions', 'subscription_usage_checks', 'budgets',
    'report_templates', 'automations', 'automation_shares', 'automation_templates',
    'dashboards', 'dashboard_templates', 'dashboard_template_targets',
    -- people, settings and permissions
    'allowed_users', 'user_permissions', 'permission_templates', 'departments', 'user_departments',
    'user_groups', 'user_group_members', 'user_preferences', 'app_settings', 'option_lists',
    'summary_settings', 'weekly_summary_settings', 'email_signature_templates', 'email_signature_template_targets',
    'ce_declaration_sends', 'order_tracking_sends'
  ];
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  foreach t in array wanted loop
    -- Only real tables protected by Row Level Security with a SELECT policy are published.
    if exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
               where n.nspname = 'public' and c.relname = t and c.relkind = 'r' and c.relrowsecurity)
       and exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = t and p.cmd in ('SELECT', 'ALL'))
       and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t)
    then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 2. Who last changed a record (for "<name> updated this")
-- ---------------------------------------------------------------------------
create table if not exists public.record_changes (
  table_name      text not null,
  record_id       uuid not null,
  changed_by      text,
  changed_by_name text,
  changed_at      timestamptz not null default now(),
  primary key (table_name, record_id)
);
comment on table public.record_changes is
  'Who last changed a record by hand (0072 live updates). Written only by the trigger live_record_change(); read only for records the reader can see.';

-- Can the signed-in person see this record? Runs with THEIR permissions (security
-- invoker), so the table''s own Row Level Security decides. Only the tables below.
create or replace function public.live_can_see(p_table text, p_id uuid)
returns boolean
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v boolean;
begin
  if p_table not in ('customers', 'orders', 'order_machines', 'payments', 'board_cards', 'board_checklist_items',
                     'notices', 'company_events', 'tech_calendar_entries', 'service_entries', 'crates',
                     'freight_breakdowns', 'incoming_shipments', 'subscriptions', 'proto_projects', 'proto_materials',
                     'crate_plans', 'machine_types', 'closure_alerts') then
    return false;
  end if;
  execute format('select exists (select 1 from public.%I where id = $1)', p_table) into v using p_id;
  return coalesce(v, false);
end;
$$;

create or replace function public.live_record_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := public.current_user_email();
begin
  -- Automatic changes (renumbering the queue, serials, …) and the scheduler are not "someone".
  if v_email is null or public.is_system_change() then
    return null;
  end if;
  insert into public.record_changes (table_name, record_id, changed_by, changed_by_name, changed_at)
  values (tg_table_name, new.id, v_email, public.current_user_name(), now())
  on conflict (table_name, record_id) do update
    set changed_by = excluded.changed_by, changed_by_name = excluded.changed_by_name, changed_at = excluded.changed_at;
  return null;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array['customers', 'orders', 'order_machines', 'payments', 'board_cards', 'board_checklist_items',
                           'notices', 'company_events', 'tech_calendar_entries', 'service_entries', 'crates',
                           'freight_breakdowns', 'incoming_shipments', 'subscriptions', 'proto_projects', 'proto_materials',
                           'crate_plans', 'machine_types', 'closure_alerts'] loop
    execute format('drop trigger if exists zz_live_record_change on public.%I', t);
    execute format('create trigger zz_live_record_change after insert or update on public.%I
                    for each row execute function public.live_record_change()', t);
  end loop;
end $$;

alter table public.record_changes enable row level security;
drop policy if exists record_changes_read on public.record_changes;
create policy record_changes_read on public.record_changes
  for select to authenticated
  using (public.is_allowed_user() and public.live_can_see(table_name, record_id));
revoke all on public.record_changes from anon, authenticated;
grant select on public.record_changes to authenticated;

-- ===========================================================================
-- Access lockdown (the full block of the latest migration (0071), unchanged)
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
