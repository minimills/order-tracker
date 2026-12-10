-- 0069: Place in the shop queue typed by a person with permission, order number
-- changes with history (old numbers stay searchable), and Quote orders kept off
-- the shop queue.
--
-- Paste the whole file into the Supabase SQL Editor and run it once.
--
-- Step 1. Quote orders never have a place in the shop queue.
-- Step 2. set_queue_position(): type a new place in the queue (preview first).
-- Step 3. order_number_history: every change of an order number is remembered.
-- Step 4. change_order_number(): change an order's number (preview first).
-- Step 5. order_summary gains old_numbers (so the old number stays searchable).
-- Step 6. Access lockdown.

-- ===========================================================================
-- Step 1. Quote orders never have a place in the shop queue
-- ===========================================================================
-- Already true since 0009 (orders_before_stage clears board_position for every
-- stage that is not a queue stage, and renumber_board() puts an order that
-- joins the queue last). This step tidies any row left from an import and
-- adds a check so it can never happen again.
do $$
begin
  perform public.lock_board();
  update public.orders set board_position = null
   where board_position is not null and (archived or not public.is_board_stage(stage));
  perform public.renumber_board();
end;
$$;

alter table public.orders drop constraint if exists orders_queue_only_on_board;
alter table public.orders add constraint orders_queue_only_on_board
  check (board_position is null or (public.is_board_stage(stage) and not archived)) not valid;
alter table public.orders validate constraint orders_queue_only_on_board;

-- ===========================================================================
-- Step 2. Type a new place in the shop queue
-- ===========================================================================
-- p_position 1 = the next order the shop builds. Every order from that place
-- down moves one place further down (moving down: the orders in between move
-- up), and serials of machines not yet built follow the queue. p_apply = false
-- only previews (everything is rolled back). Saving writes one activity line.
create or replace function public.set_queue_position(p_order uuid, p_position integer, p_apply boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_before jsonb;
  v_result jsonb;
  v_order  public.orders%rowtype;
  v_count  integer;
  v_new    integer;
begin
  perform public.require_perm('order.action.queue_position', 'edit');
  perform public.lock_board();
  perform public.renumber_board();

  select * into v_order from public.orders where id = p_order;
  if not found then
    raise exception 'That order could not be found.';
  end if;
  if v_order.board_position is null then
    raise exception 'Order % is not in the shop queue. Only Confirmed, In production, Ready and Ready to ship orders are.', v_order.order_code
      using errcode = '22023';
  end if;
  if p_position is null or p_position < 1 then
    raise exception 'Enter a place in the queue of 1 or more.' using errcode = '22023';
  end if;
  select count(*) into v_count from public.orders where board_position is not null;
  v_new := least(p_position, v_count);

  v_before := public.board_snapshot();
  begin
    perform public.move_board(p_order, v_new);
    v_result := public.board_diff(v_before)
             || jsonb_build_object('order', v_order.order_code, 'old', v_order.board_position,
                                   'new', v_new, 'count', v_count);
    if not p_apply then
      raise exception using errcode = 'P0999', message = 'preview only';
    end if;
  exception
    when sqlstate 'P0999' then null;
  end;

  if p_apply and v_new <> v_order.board_position then
    perform public.log_admin_action('orders', p_order::text, p_order,
      jsonb_build_object('action', 'shop queue: order ' || v_order.order_code
                                   || case when v_new < v_order.board_position then ' moved up the queue'
                                           else ' moved down the queue' end)
      || (v_result - 'order' - 'old' - 'new' - 'count'));
  end if;
  return v_result;
end;
$$;

-- ===========================================================================
-- Step 3. Order number history
-- ===========================================================================
create table if not exists public.order_number_history (
  id           uuid primary key default gen_random_uuid(),
  order_id     uuid not null references public.orders (id) on delete cascade,
  old_code     text not null,
  new_code     text not null,
  -- changed (by hand) / cancelled / renumbered (a cancelled order gave its
  -- number back) / restored (taken out of Cancelled) / split (76 → 76-1)
  reason       text not null default 'changed'
               check (reason in ('changed', 'cancelled', 'renumbered', 'restored', 'split')),
  note         text check (note is null or char_length(note) <= 500),
  changed_by   text,
  changed_by_name text,
  changed_at   timestamptz not null default now()
);
create index if not exists order_number_history_order on public.order_number_history (order_id, changed_at);
create index if not exists order_number_history_old on public.order_number_history (lower(old_code));

alter table public.order_number_history enable row level security;
drop policy if exists order_number_history_read on public.order_number_history;
create policy order_number_history_read on public.order_number_history
  for select to authenticated using (public.is_allowed_user());
grant select on public.order_number_history to authenticated;

-- Written only by this trigger (no insert / update policies).
create or replace function public.orders_number_history()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reason text;
  v_email  text := auth.jwt() ->> 'email';
begin
  if new.order_code is not distinct from old.order_code then
    return null;
  end if;
  v_reason := case
    when nullif(current_setting('app.order_number_reason', true), '') is not null then 'changed'
    when new.cancelled_code is not null and old.cancelled_code is null then 'cancelled'
    when old.cancelled_code is not null and new.cancelled_code is null then 'restored'
    when coalesce(current_setting('app.renumbering', true), '') = 'on' then 'renumbered'
    when new.order_number = old.order_number then 'split'
    else 'changed' end;
  insert into public.order_number_history (order_id, old_code, new_code, reason, note, changed_by, changed_by_name)
  values (new.id, old.order_code, new.order_code, v_reason,
          nullif(current_setting('app.order_number_reason', true), ''),
          v_email,
          (select u.name from public.allowed_users u where u.email = v_email));
  return null;
end;
$$;

drop trigger if exists orders_number_history on public.orders;
-- No column list: the C- code of a cancelled order is set by a BEFORE trigger,
-- which an "update of …" list would not see.
create trigger orders_number_history
  after update on public.orders
  for each row when (old.order_code is distinct from new.order_code)
  execute function public.orders_number_history();

-- Earlier changes are in the activity log of cancelled orders ("order_numbers"
-- lists every later order that moved down by one). Copy them in, matched by
-- order through the code each order had right after the change, newest first.
do $$
declare
  r   record;
  mv  jsonb;
  v_id uuid;
begin
  for r in
    select a.at as created_at, a.user_email, a.changes
      from public.activity_log a
     where a.table_name = 'orders' and a.action = 'admin'
       and jsonb_typeof(a.changes -> 'order_numbers') = 'array'
     order by a.at desc
  loop
    for mv in select * from jsonb_array_elements(r.changes -> 'order_numbers') loop
      -- The order now known by the new code, unless it changed again since:
      -- then the history row of that later change points at it.
      select h.order_id into v_id from public.order_number_history h
       where h.old_code = mv ->> 'new' and h.changed_at > r.created_at
       order by h.changed_at limit 1;
      if v_id is null then
        select o.id into v_id from public.orders o
         where o.order_code = mv ->> 'new' and o.cancelled_code is null limit 1;
      end if;
      if v_id is not null and not exists (
           select 1 from public.order_number_history h
            where h.order_id = v_id and h.old_code = mv ->> 'old' and h.new_code = mv ->> 'new') then
        insert into public.order_number_history (order_id, old_code, new_code, reason, changed_by, changed_at)
        values (v_id, mv ->> 'old', mv ->> 'new', 'renumbered', r.user_email, r.created_at);
      end if;
      v_id := null;
    end loop;
  end loop;
end;
$$;

-- ===========================================================================
-- Step 4. Change an order's number
-- ===========================================================================
-- p_number + p_split (empty = no split part). The new number must not be used
-- by another order that is not cancelled. Orders, boards, cards, payments,
-- machines, documents and the activity log are linked by the order's id, so
-- they follow by themselves; the production board is renamed by its trigger;
-- this function also writes the new number into the copies kept on
-- commissioning certificates / service reports and declarations of conformity.
-- The old number stays searchable (order_number_history, order_summary.old_numbers).
create or replace function public.change_order_number(p_order uuid, p_number integer, p_split integer,
                                                      p_reason text, p_apply boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order   public.orders%rowtype;
  v_new     text;
  v_taken   text;
  v_certs   integer := 0;
  v_decls   integer := 0;
  v_board   text;
  v_result  jsonb;
begin
  perform public.require_perm('order.action.change_number', 'edit');
  select * into v_order from public.orders where id = p_order;
  if not found then
    raise exception 'That order could not be found.';
  end if;
  if v_order.cancelled_code is not null then
    raise exception 'Order % is cancelled. Take it out of Cancelled first; it then gets the next new number.', v_order.order_code
      using errcode = '22023';
  end if;
  if p_number is null or p_number < 1 or p_number > 999999 then
    raise exception 'Enter an order number between 1 and 999999.' using errcode = '22023';
  end if;
  if p_split is not null and (p_split < 1 or p_split > 99) then
    raise exception 'A split part is a number from 1 to 99 (for example 76-2).' using errcode = '22023';
  end if;
  v_new := p_number::text || coalesce('-' || p_split::text, '');
  if v_new = v_order.order_code then
    raise exception 'Order % already has that number.', v_order.order_code using errcode = '22023';
  end if;

  perform public.lock_board();
  perform pg_advisory_xact_lock(7605002);

  select o.order_code into v_taken from public.orders o
   where o.order_number = p_number and o.split_number is not distinct from p_split
     and o.cancelled_code is null and o.id <> p_order;
  if v_taken is not null then
    raise exception 'Order number % is already used by another order. Choose a number that is not in use.', v_new
      using errcode = '23505';
  end if;
  -- 76 and 76-1 side by side would read as the same order.
  if p_split is null and exists (select 1 from public.orders o where o.order_number = p_number
                                    and o.split_number is not null and o.cancelled_code is null and o.id <> p_order) then
    raise exception 'Order % is split into parts (%-1, %-2…). Use one of those part numbers or another number.', p_number, p_number, p_number
      using errcode = '23505';
  end if;
  if p_split is not null and exists (select 1 from public.orders o where o.order_number = p_number
                                        and o.split_number is null and o.cancelled_code is null and o.id <> p_order) then
    raise exception 'Order % is already used as a whole order, so %-% cannot be added.', p_number, p_number, p_split
      using errcode = '23505';
  end if;

  begin
    perform set_config('app.order_number_reason', coalesce(nullif(btrim(p_reason), ''), ' '), true);
    update public.orders set order_number = p_number, split_number = p_split where id = p_order;
    perform set_config('app.order_number_reason', '', true);

    -- Copies of the number kept on documents.
    update public.service_certificates
       set info = jsonb_set(info, '{order_number}', to_jsonb(v_new))
     where order_id = p_order and info ? 'order_number';
    get diagnostics v_certs = row_count;
    update public.ce_declarations
       set data = jsonb_set(data, '{order_code}', to_jsonb(v_new))
     where (order_id = p_order or data ->> 'order_id' = p_order::text) and data ? 'order_code';
    get diagnostics v_decls = row_count;

    select b.name into v_board from public.boards b where b.purpose = 'production' and b.order_id = p_order limit 1;

    v_result := jsonb_build_object('old', v_order.order_code, 'new', v_new,
                                   'certificates', v_certs, 'declarations', v_decls,
                                   'production_board', v_board,
                                   'next_new_number', public.next_order_number());
    if not p_apply then
      raise exception using errcode = 'P0999', message = 'preview only';
    end if;
  exception
    when sqlstate 'P0999' then
      perform set_config('app.order_number_reason', '', true);
  end;

  if p_apply then
    perform public.log_admin_action('orders', p_order::text, p_order,
      jsonb_build_object('action', 'order number changed from ' || v_order.order_code || ' to ' || v_new,
                         'order_numbers', jsonb_build_array(jsonb_build_object('old', v_order.order_code, 'new', v_new)))
      || case when nullif(btrim(p_reason), '') is not null then jsonb_build_object('reason', btrim(p_reason)) else '{}'::jsonb end
      || case when v_certs + v_decls > 0
              then jsonb_build_object('documents', v_certs + v_decls) else '{}'::jsonb end);
  end if;
  return v_result;
end;
$$;

-- Find an order by any number it has had (76, 76-1, C-56). Returns the current
-- order(s) in the order the numbers were used, newest first.
create or replace function public.find_order_by_number(p_code text)
returns table (order_id uuid, order_code text, old_code text, changed_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select o.id, o.order_code, null::text, null::timestamptz
    from public.orders o
   where public.is_allowed_user() and lower(o.order_code) = lower(btrim(p_code))
  union all
  select h.order_id, o.order_code, h.old_code, h.changed_at
    from public.order_number_history h
    join public.orders o on o.id = h.order_id
   where public.is_allowed_user() and lower(h.old_code) = lower(btrim(p_code))
     and lower(o.order_code) <> lower(btrim(p_code))
   order by 4 desc nulls first;
$$;

-- ===========================================================================
-- Step 5. order_summary gains old_numbers (searchable old numbers)
-- ===========================================================================
create or replace view public.order_summary
with (security_invoker = false)
as
 SELECT o.id,
    o.order_number,
    o.split_number,
    o.order_code,
    o.stage,
    o.board_position,
    o.order_date,
    o.customer_id,
    c.name AS customer_name,
    c.company AS customer_company,
    c.country AS customer_country,
    c.state_province AS customer_state_province,
    o.currency,
        CASE
            WHEN ( SELECT public.has_perm('order.field.order_total'::text) AS has_perm) THEN o.order_total
            ELSE NULL::numeric
        END::numeric(12,2) AS order_total,
    o.expected_ship_date,
    o.actual_ship_date,
    o.actual_ship_date - COALESCE(o.original_ship_date, o.expected_ship_date) AS delay_days,
    o.expected_ship_date - (now() AT TIME ZONE 'America/Halifax'::text)::date AS days_until_ship,
    o.voltage,
    o.delivery_equipment,
    o.freight_type,
    o.notes,
    COALESCE(m.machines_count, 0::bigint) AS machines_count,
    COALESCE(m.machines_ready_count, 0::bigint) AS machines_ready_count,
    m.machines_list,
    m.serials,
        CASE
            WHEN ( SELECT public.has_perm('payments'::text) AS has_perm) THEN dp.amount
            ELSE NULL::numeric
        END::numeric(12,2) AS down_payment_amount,
        CASE
            WHEN ( SELECT public.has_perm('payments'::text) AS has_perm) AND ( SELECT public.has_perm('order.field.order_total'::text) AS has_perm) AND o.order_total > 0::numeric AND dp.amount IS NOT NULL THEN round(dp.amount * 100::numeric / o.order_total, 1)
            ELSE NULL::numeric
        END AS down_payment_percent,
        CASE
            WHEN ( SELECT public.has_perm('payments'::text) AS has_perm) THEN COALESCE(p.total_paid, 0::numeric)
            ELSE NULL::numeric
        END AS total_paid,
        CASE
            WHEN ( SELECT public.has_perm('payments'::text) AS has_perm) AND ( SELECT public.has_perm('order.field.order_total'::text) AS has_perm) THEN o.order_total - COALESCE(p.total_paid, 0::numeric)
            ELSE NULL::numeric
        END AS amount_outstanding,
        CASE
            WHEN ( SELECT public.has_perm('payments'::text) AS has_perm) THEN p.next_due_date
            ELSE NULL::date
        END AS next_due_date,
        CASE
            WHEN NOT ( SELECT public.has_perm('payments'::text) AS has_perm) THEN NULL::text
            WHEN o.order_total <= 0::numeric THEN 'No total'::text
            WHEN (o.order_total - COALESCE(p.total_paid, 0::numeric)) <= 0::numeric THEN 'Paid'::text
            WHEN p.next_due_date < (now() AT TIME ZONE 'America/Halifax'::text)::date THEN 'Overdue'::text
            WHEN p.next_due_date <= ((now() AT TIME ZONE 'America/Halifax'::text)::date + 7) THEN 'Due soon'::text
            ELSE 'Open'::text
        END AS payment_status,
    o.archived,
    o.archived_at,
    o.archived_by,
    o.created_at,
    o.updated_at,
    o.quote_number,
    o.invoice_number,
    COALESCE(o.original_ship_date, o.expected_ship_date) AS original_ship_date,
    ( SELECT count(*)::integer AS count
           FROM public.ship_date_changes sc
          WHERE sc.order_id = o.id) AS ship_date_revisions,
    ( SELECT string_agg(h.old_code, ', '::text ORDER BY h.changed_at)
           FROM public.order_number_history h
          WHERE h.order_id = o.id AND h.old_code IS DISTINCT FROM o.order_code) AS old_numbers
   FROM public.orders o
     JOIN public.customers c ON c.id = o.customer_id
     LEFT JOIN LATERAL ( SELECT count(*) AS machines_count,
            count(*) FILTER (WHERE om.ready) AS machines_ready_count,
            string_agg(om.serial_number, ', '::text ORDER BY om.serial_number) AS serials,
            ( SELECT string_agg((t.qty || '× '::text) || t.name, ', '::text ORDER BY t.name) AS string_agg
                   FROM ( SELECT mt.name,
                            count(*) AS qty
                           FROM public.order_machines x
                             JOIN public.machine_types mt ON mt.id = x.machine_type_id
                          WHERE x.order_id = o.id AND NOT x.archived
                          GROUP BY mt.name) t) AS machines_list
           FROM public.order_machines om
          WHERE om.order_id = o.id AND NOT om.archived) m ON true
     LEFT JOIN LATERAL ( SELECT sum(COALESCE(pp.received_amount, 0::numeric)) AS total_paid,
            min(pp.due_date) FILTER (WHERE (pp.amount - COALESCE(pp.received_amount, 0::numeric)) > 0::numeric) AS next_due_date
           FROM public.payments pp
          WHERE pp.order_id = o.id) p ON true
     LEFT JOIN public.payments dp ON dp.order_id = o.id AND dp.payment_type = 'Down payment'::text
  WHERE ( SELECT public.is_allowed_user() AS is_allowed_user) OR public.is_service_caller();
grant select on public.order_summary to authenticated;

-- ===========================================================================
-- Step 6. Access lockdown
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
-- 0069 internals: only through the trigger.
revoke execute on function public.orders_number_history() from authenticated;
