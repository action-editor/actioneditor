-- A price for the run of a HighLevel workflow itself: once, however many steps of this site are in it and whatever they
-- run on, also for somebody's own machines and keys (lib/site/workflow-price-table.ts runFee, written down by
-- integrations/highlevel-workflows/run-fee.ts). Its charge is a row of paid_runs like that of a step
-- (20270103110000_paid_runs.sql), with neither a machine nor an AI, and is sent, tried again and given back like one.
-- In a way that takes one payment for everything, such as x402, the amount is a part of the run's own row.

alter table public.paid_runs
  -- A workflow run's own charge: the number HighLevel gave the run, when it gives one.
  add column if not exists run_id text,
  -- What one payment holds for the run itself, beside its units. HighLevel's workflows have a row of its own for that.
  add column if not exists fee_micros bigint not null default 0 check (fee_micros >= 0);

-- A step of a workflow run ended well: write the run's own charge down, unless it has one. One run is the same contact in
-- the same workflow (p_key) for 24 hours from its charge, and after that too when HighLevel gave both steps the same number
-- (p_run). That number only ever spares a second charge: nobody has seen yet whether each run gets one of its own.
--   new    written, to be sent now
--   same   the run has one, whatever became of it: one that was given back is not made again
--   owed   HighLevel refused such a charge of this location. No other is made until that one went through; the next try
--          is brought forward, of one of them when several wait
create or replace function public.charge_workflow_run(
  p_id uuid, p_company text, p_location text, p_key text, p_run text, p_micros bigint, p_meter text
) returns text
language plpgsql security invoker set search_path = '' as $$
declare
  v_tried timestamptz;
begin
  if p_id is null or coalesce(p_company, '') = '' or coalesce(p_location, '') = '' or coalesce(p_key, '') = ''
    or coalesce(p_micros, 0) <= 0 or coalesce(p_meter, '') = '' then
    raise exception 'charge_workflow_run: an id, an agency, a location, the run, a price and a meter are needed';
  end if;

  -- Steps of one location that end at the same moment wait for each other here. Every statement below comes after the
  -- lock, so it sees what the call before this one wrote.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('workflow run ' || p_location, 0));

  if exists (
    select 1 from public.paid_runs c
     where c.location_id = p_location and c.call_key = p_key and not c.machine and not c.ai
       and (c.created_at > now() - interval '24 hours' or c.run_id = p_run)
  ) then
    return 'same';
  end if;

  -- At most one try every ten minutes, counted from the last one at this location (settle.ts writes all of them then).
  select max(c.updated_at) into v_tried from public.paid_runs c
   where c.location_id = p_location and c.status = 'owed' and not c.machine and not c.ai;
  if v_tried is not null then
    update public.paid_runs c
       set next_try_at = least(c.next_try_at, greatest(now(), v_tried + interval '10 minutes'))
     where c.status = 'owed' and c.id = (
       select o.id from public.paid_runs o
        where o.location_id = p_location and o.status = 'owed' and not o.machine and not o.ai
        order by o.next_try_at, o.created_at, o.id limit 1);
    return 'owed';
  end if;

  insert into public.paid_runs
    (id, company_id, location_id, action, machine, ai, call_key, run_id, unit_micros, status, next_try_at, meter_id)
  values (p_id, p_company, p_location, 'workflow_run', false, false, p_key, p_run, p_micros, 'due', now(), p_meter);
  return 'new';
end $$;

-- hold_workflow_charge as before (20270103110000_paid_runs.sql), without the workflow runs' own charges: they are for
-- everybody and no paid run of a step, so they do not use up an agency's monthly limit, and one that is owed stops nothing.
create or replace function public.hold_workflow_charge(
  p_id uuid, p_company text, p_location text, p_user uuid, p_action text, p_machine boolean, p_ai boolean,
  p_unit_micros bigint, p_units integer, p_meter text, p_call_key text, p_unpaid_max bigint,
  p_waiting_max integer, p_failed_max integer
) returns table (granted boolean, why text, held uuid, job uuid)
language plpgsql security invoker set search_path = '' as $$
declare
  v_agency public.ghl_workflow_paid%rowtype;
  v_here boolean;
  v_row public.paid_runs%rowtype;
  v_cost bigint;
  v_waiting bigint;
  v_failed bigint;
  v_finished bigint;
  v_unpaid bigint;
  v_month bigint;
begin
  if p_id is null or coalesce(p_company, '') = '' or coalesce(p_location, '') = '' or coalesce(p_action, '') = ''
    or p_machine is null or p_ai is null or coalesce(p_unit_micros, 0) <= 0 or coalesce(p_units, 0) < 1
    or coalesce(p_meter, '') = '' or p_unpaid_max is null or p_waiting_max is null or p_failed_max is null then
    raise exception 'hold_workflow_charge: an id, an agency, a location, an action, a price, units, a meter and the limits are needed';
  end if;
  v_cost := p_unit_micros * p_units;

  -- One agency's holds wait for each other here. Every count and sum below is a statement of its own after
  -- the lock, so it sees what the hold before this one wrote.
  select * into v_agency from public.ghl_workflow_paid p
   where p.company_id = p_company and p.location_id = '' for update;
  if not found then
    return query select false, 'off'::text, null::uuid, null::uuid;
    return;
  end if;

  -- The same hold asked again after a lost answer.
  select * into v_row from public.paid_runs c where c.id = p_id;
  if found then
    return query select v_row.status = 'held', (case when v_row.status = 'held' then 'ok' else 'ended' end)::text, v_row.id, v_row.job_id;
    return;
  end if;

  -- The same call again while its run goes on, or within ten minutes of its start.
  if p_call_key is not null then
    select * into v_row from public.paid_runs c
     where c.company_id = p_company and c.location_id = p_location and c.call_key = p_call_key
       and c.status <> 'released' and (c.status = 'held' or c.created_at > now() - interval '10 minutes')
     order by c.created_at desc limit 1;
    if found then
      return query select true, 'repeat'::text, v_row.id, v_row.job_id;
      return;
    end if;
  end if;

  select p.allowed into v_here from public.ghl_workflow_paid p
   where p.company_id = p_company and p.location_id = p_location;
  if v_agency.cap_micros is null or not coalesce(v_here, v_agency.allowed, false) then
    return query select false, 'off'::text, null::uuid, null::uuid;
    return;
  end if;

  -- Something is owed: refused, and its next try brought forward, at most one every ten minutes.
  update public.paid_runs c
     set next_try_at = least(c.next_try_at, greatest(now(), coalesce(c.sent_at, now()) + interval '10 minutes'))
   where c.location_id = p_location and c.status = 'owed' and (c.machine or c.ai);
  if found then
    return query select false, 'owed'::text, null::uuid, null::uuid;
    return;
  end if;

  select count(*) into v_waiting from public.paid_runs c
   where c.location_id = p_location and c.status = 'held';
  if v_waiting >= p_waiting_max then
    return query select false, 'busy'::text, null::uuid, null::uuid;
    return;
  end if;

  -- Runs that cost us something and gave nothing: refused when there are many, and at least as many as finished ones.
  select count(*) filter (where c.status = 'released' and c.ran),
         count(*) filter (where c.status in ('due', 'sending', 'charged', 'owed'))
    into v_failed, v_finished
    from public.paid_runs c
   where c.location_id = p_location and c.created_at > now() - interval '24 hours' and (c.machine or c.ai);
  if v_failed >= p_failed_max and v_failed >= v_finished then
    return query select false, 'failing'::text, null::uuid, null::uuid;
    return;
  end if;

  select coalesce(sum(c.unit_micros * c.units), 0)::bigint into v_unpaid
    from public.paid_runs c
   where c.company_id = p_company and c.status in ('held', 'due', 'sending', 'owed') and (c.machine or c.ai);
  if v_unpaid + v_cost > p_unpaid_max then
    return query select false, 'unpaid'::text, null::uuid, null::uuid;
    return;
  end if;

  select coalesce(sum(c.unit_micros * c.units), 0)::bigint into v_month
    from public.paid_runs c
   where c.company_id = p_company and c.status in ('held', 'due', 'sending', 'owed', 'charged') and (c.machine or c.ai)
     and c.created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc';
  if v_month + v_cost > v_agency.cap_micros then
    return query select false, 'cap'::text, null::uuid, null::uuid;
    return;
  end if;

  insert into public.paid_runs
    (id, company_id, location_id, user_id, action, machine, ai, call_key, unit_micros, units, meter_id)
  values (p_id, p_company, p_location, p_user, p_action, p_machine, p_ai, p_call_key, p_unit_micros, p_units, p_meter);
  return query select true, 'ok'::text, p_id, null::uuid;
end $$;

-- What an agency's paid steps come to in this calendar month (UTC), and what of all of them has not gone through. Then its
-- workflow runs of the month that were charged for themselves, and what those come to.
drop function if exists public.workflow_paid_month(text);
create or replace function public.workflow_paid_month(p_company text)
returns table (spent_micros bigint, owed_micros bigint, runs bigint, runs_micros bigint)
language sql stable security invoker set search_path = '' as $$
  select coalesce(sum(c.cost) filter (where c.used and c.counts), 0)::bigint,
         coalesce(sum(c.cost) filter (where c.used and c.status = 'owed'), 0)::bigint,
         count(*) filter (where not c.used and c.counts),
         coalesce(sum(c.cost) filter (where not c.used and c.counts), 0)::bigint
    from (select date_trunc('month', now() at time zone 'utc') at time zone 'utc' as began) m
   cross join lateral (
      select r.status, r.unit_micros * r.units as cost, r.machine or r.ai as used,
             r.status not in ('released', 'refunded') and r.created_at >= m.began as counts
        from public.paid_runs r
       where r.company_id = p_company and (r.status = 'owed' or r.created_at >= m.began)
    ) c;
$$;

-- hold_paid_run (20270103110000_paid_runs.sql) for an order whose one payment is for the run itself too. It answers the same.
create or replace function public.hold_paid_order(
  p_id uuid, p_way text, p_payer text, p_action text, p_machine boolean, p_ai boolean,
  p_unit_micros bigint, p_units integer, p_payment text,
  p_open_max integer, p_lost_max integer, p_lost_all_max integer, p_fee_micros bigint
) returns text
language plpgsql security invoker set search_path = '' as $$
declare
  v_answer text;
begin
  v_answer := public.hold_paid_run(p_id, p_way, p_payer, p_action, p_machine, p_ai, p_unit_micros, p_units, p_payment,
    p_open_max, p_lost_max, p_lost_all_max);
  if v_answer = 'ok' then
    update public.paid_runs r set fee_micros = p_fee_micros where r.id = p_id;
  end if;
  return v_answer;
end $$;

revoke all on function public.charge_workflow_run(uuid, text, text, text, text, bigint, text) from public, anon, authenticated;
revoke all on function public.workflow_paid_month(text) from public, anon, authenticated;
revoke all on function public.hold_paid_order(uuid, text, text, text, boolean, boolean, bigint, integer, text, integer, integer, integer, bigint) from public, anon, authenticated;
grant execute on function public.charge_workflow_run(uuid, text, text, text, text, bigint, text) to service_role;
grant execute on function public.workflow_paid_month(text) to service_role;
grant execute on function public.hold_paid_order(uuid, text, text, text, boolean, boolean, bigint, integer, text, integer, integer, integer, bigint) to service_role;
