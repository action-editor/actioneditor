-- Runs on this site's own machines or AI that somebody pays for: steps of HighLevel's workflows
-- (integrations/highlevel-workflows/paid.ts, paid-store.ts, settle.ts), and the same runs sold in other ways
-- (lib/site/paid-ways.ts, paid-runs.ts). Amounts are millionths of a US dollar.

-- Whether an agency's workflow steps may choose paid runs, and how much they may cost in a month. No row: off.
create table if not exists public.ghl_workflow_paid (
  -- HighLevel's ids. location_id '' is the agency's own row; any other row is that location's own switch.
  company_id text not null check (company_id <> ''),
  location_id text not null default '',
  allowed boolean not null,
  -- The most all of the agency's locations together may spend in a calendar month (UTC). The agency's row only.
  cap_micros bigint check (cap_micros > 0),
  set_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (company_id, location_id),
  constraint ghl_workflow_paid_cap_check check (
    case when location_id = '' then cap_micros is not null or not allowed else cap_micros is null end
  )
);

alter table public.ghl_workflow_paid enable row level security;
revoke all on table public.ghl_workflow_paid from public, anon, authenticated;
grant all on table public.ghl_workflow_paid to service_role;

-- One paid run, from before it starts until it is paid for or let go. At most one charge each.
--   held      the run was started; its price counts against the cap
--   due       it finished with something useful: to be charged
--   sending   the charge was sent, and whether it was taken is not known yet
--   charged   paid (charge_id)
--   owed      HighLevel refused it (an empty wallet, a missing permission): tried again
--   released  nothing is charged
--   refunded  charged, then given back
create table if not exists public.paid_runs (
  -- Also the event id given to HighLevel, so its charge can be found by it.
  id uuid primary key,
  -- Where it was sold: an id of lib/site/paid-ways.ts.
  way text not null default 'highlevel' check (way ~ '^[a-z0-9-]{1,40}$'),
  -- Who pays. HighLevel: a location, and its agency. Any other way: whoever it is there, such as a wallet.
  company_id text,
  location_id text,
  payer text,
  user_id uuid references public.users(id) on delete set null,
  action text not null,
  -- What was ours: the machine, the AI, or both.
  machine boolean not null,
  ai boolean not null,
  job_id uuid,
  -- HighLevel: the same step of the same workflow run with the same input, asked for twice (paid-store.ts callKeyOf).
  -- Any other way: the payment, which pays for one run only.
  call_key text,
  unit_micros bigint not null check (unit_micros > 0),
  units integer not null default 1 check (units > 0),
  status text not null default 'held' check (status in ('held', 'due', 'sending', 'charged', 'owed', 'released', 'refunded')),
  -- One of our machines had started it, or our AI had answered: a released run that cost us something.
  ran boolean not null default false,
  -- A run of any other way that was lost (paid_way_runs): whose limit it counts for. 'payer': the site's owner has
  -- opened the way again since. 'nobody': the service of our AI did not work.
  counts_for text not null default 'all' check (counts_for in ('all', 'payer', 'nobody')),
  -- How often the charge was sent. A write that follows a send names the attempt it belongs to.
  attempts integer not null default 0,
  next_try_at timestamptz,
  sent_at timestamptz,
  meter_id text,
  charge_id text,
  error text,
  -- What the run asked our AI: questions, tokens read (estimated before each), tokens written, and how many are open now.
  ai_calls integer not null default 0,
  ai_input bigint not null default 0,
  ai_output bigint not null default 0,
  ai_open integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  charged_at timestamptz,
  constraint paid_runs_payer_check check (
    case when way = 'highlevel' then company_id is not null and location_id is not null and payer is null
      else payer is not null and call_key is not null and company_id is null and location_id is null end
  )
);

create index if not exists paid_runs_month on public.paid_runs (company_id, created_at);
create index if not exists paid_runs_location on public.paid_runs (location_id, created_at desc);
create index if not exists paid_runs_call on public.paid_runs (location_id, call_key) where call_key is not null;
create unique index if not exists paid_runs_payment on public.paid_runs (way, call_key) where way <> 'highlevel';
create index if not exists paid_runs_way on public.paid_runs (way, created_at desc) where way <> 'highlevel';
create index if not exists paid_runs_open on public.paid_runs (status, id) where status in ('held', 'due', 'sending', 'owed');

alter table public.paid_runs enable row level security;
revoke all on table public.paid_runs from public, anon, authenticated;
grant all on table public.paid_runs to service_role;

-- Put the price of a workflow step's run aside before it starts, or say why it may not start. One row comes back:
--   granted  why       held                       job
--   true     ok        the new row (p_id)         null
--   true     repeat    the row of the same call   its job, when it has one: nothing new is to be started
--   false    off       paid runs are off here
--   false    owed      HighLevel refused an earlier charge of this location; its next try is brought forward
--   false    busy      p_waiting_max runs of this location are waiting
--   false    failing   too many runs of this location ended with nothing in the last 24 hours
--   false    unpaid    the agency has more unpaid than the site allows
--   false    cap       the agency's monthly cap
--   false    ended     this id was already settled or let go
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
   where c.location_id = p_location and c.status = 'owed';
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
   where c.location_id = p_location and c.created_at > now() - interval '24 hours';
  if v_failed >= p_failed_max and v_failed >= v_finished then
    return query select false, 'failing'::text, null::uuid, null::uuid;
    return;
  end if;

  select coalesce(sum(c.unit_micros * c.units), 0)::bigint into v_unpaid
    from public.paid_runs c
   where c.company_id = p_company and c.status in ('held', 'due', 'sending', 'owed');
  if v_unpaid + v_cost > p_unpaid_max then
    return query select false, 'unpaid'::text, null::uuid, null::uuid;
    return;
  end if;

  select coalesce(sum(c.unit_micros * c.units), 0)::bigint into v_month
    from public.paid_runs c
   where c.company_id = p_company and c.status in ('held', 'due', 'sending', 'owed', 'charged')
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

-- How a run sold in another way stands:
--   going    it is being made, or its payment is being collected
--   unknown  its payment was sent, and nobody knows whether it was made: the payment service did not say, or what it
--            said was not written down within ten minutes
--   paid
--   over     let go
create or replace function public.paid_run_standing(r public.paid_runs) returns text
language sql stable security invoker set search_path = '' as $$
  select case
    when r.status = 'held' then 'going'
    when r.status = 'sending' and r.error is null and r.sent_at > now() - interval '10 minutes' then 'going'
    when r.status = 'sending' then 'unknown'
    when r.status = 'charged' then 'paid'
    else 'over' end;
$$;

-- Runs of another way that were not finished in half an hour are let go: the server stopped, or it ends a request
-- whose buyer hangs up. What the AI writes is counted when its answer comes, so a question that is still open counts
-- as one that cost us something. Such a run was over by then, not when somebody looked.
create or replace function public.end_stopped_paid_runs(p_way text) returns void
language sql security invoker set search_path = '' as $$
  update public.paid_runs r
     set status = 'released', ran = r.ai_output > 0 or r.ai_open > 0, error = 'The run did not finish.',
         updated_at = r.created_at + interval '30 minutes'
   where r.id in (
     select s.id from public.paid_runs s
      where s.way = p_way and s.way <> 'highlevel' and s.status = 'held' and s.job_id is null
        and s.created_at < now() - interval '30 minutes'
        for update skip locked);
$$;

-- The runs of another way since p_from that its limits count: going, paid, or lost. A lost run cost this site its AI
-- or its machine, or had its payment sent, and nothing came in for it that anybody knows of. for_all: it counts for
-- the limit of all payers together too.
create or replace function public.paid_way_runs(p_way text, p_from timestamptz)
returns table (id uuid, payer text, standing text, for_all boolean, started timestamptz, ended timestamptz)
language sql stable security invoker set search_path = '' as $$
  select r.id, r.payer, case when s.standing in ('going', 'paid') then s.standing else 'lost' end, r.counts_for = 'all',
         r.created_at, case when s.standing = 'paid' then coalesce(r.charged_at, r.updated_at) else coalesce(r.sent_at, r.updated_at) end
    from public.paid_runs r cross join lateral (select public.paid_run_standing(r) as standing) s
   where r.way = p_way and r.way <> 'highlevel' and r.created_at > p_from
     and (s.standing <> 'over' or ((r.ran or r.attempts > 0) and r.counts_for <> 'nobody'));
$$;

-- The limit on lost runs: p_max of them, and no more that were paid for.
create or replace function public.too_many_lost_runs(p_lost bigint, p_paid bigint, p_max integer) returns boolean
language sql immutable security invoker set search_path = '' as $$
  select p_lost >= p_max and p_lost >= p_paid;
$$;

-- Write down a run sold in another way, whose payment was checked and is collected only when the run gave what
-- was asked for. So a run that gave nothing, and one whose payment did not go through, cost this site its AI.
--   ok       it may start: the row is p_id
--   repeat   this payment was used for a run already
--   busy     p_open_max runs of this payer are going on
--   unpaid   p_lost_max runs of this payer in the last 24 hours were lost, and no more of them were paid for
--   stopped  the same for all payers together, with p_lost_all_max. Here the runs that go on count as lost ones: each
--            of them may become one, and nobody can say so before its work is done
create or replace function public.hold_paid_run(
  p_id uuid, p_way text, p_payer text, p_action text, p_machine boolean, p_ai boolean,
  p_unit_micros bigint, p_units integer, p_payment text,
  p_open_max integer, p_lost_max integer, p_lost_all_max integer
) returns text
language plpgsql security invoker set search_path = '' as $$
declare
  v_status text;
  v_open bigint;
  v_lost bigint;
  v_paid bigint;
  v_lost_all bigint;
  v_paid_all bigint;
begin
  if p_id is null or coalesce(p_way, 'highlevel') = 'highlevel' or coalesce(p_payer, '') = '' or coalesce(p_action, '') = ''
    or p_machine is null or p_ai is null or coalesce(p_unit_micros, 0) <= 0 or coalesce(p_units, 0) < 1
    or coalesce(p_payment, '') = '' or p_open_max is null or p_lost_max is null or p_lost_all_max is null then
    raise exception 'hold_paid_run: an id, a way other than HighLevel''s, who pays, an action, a price, units, the payment and the limits are needed';
  end if;

  -- The holds of one way wait for each other here. Every read below is a statement of its own after the lock,
  -- so it sees what the hold before this one wrote.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('paid_runs ' || p_way, 0));

  -- The same hold asked again after a lost answer.
  select r.status into v_status from public.paid_runs r where r.id = p_id;
  if found then
    return case when v_status = 'held' then 'ok' else 'repeat' end;
  end if;
  if exists (select 1 from public.paid_runs r where r.way = p_way and r.call_key = p_payment) then
    return 'repeat';
  end if;

  perform public.end_stopped_paid_runs(p_way);

  select count(*) filter (where w.payer = p_payer and w.standing = 'going'), count(*) filter (where w.payer = p_payer and w.standing = 'lost'),
         count(*) filter (where w.payer = p_payer and w.standing = 'paid'), count(*) filter (where w.for_all and w.standing <> 'paid'),
         count(*) filter (where w.standing = 'paid')
    into v_open, v_lost, v_paid, v_lost_all, v_paid_all
    from public.paid_way_runs(p_way, now() - interval '24 hours') w;
  if v_open >= p_open_max then
    return 'busy';
  end if;
  if public.too_many_lost_runs(v_lost, v_paid, p_lost_max) then
    return 'unpaid';
  end if;
  if public.too_many_lost_runs(v_lost_all, v_paid_all, p_lost_all_max) then
    return 'stopped';
  end if;

  insert into public.paid_runs (id, way, payer, action, machine, ai, call_key, unit_micros, units)
  values (p_id, p_way, p_payer, p_action, p_machine, p_ai, p_payment, p_unit_micros, p_units);
  return 'ok';
end $$;

-- Whether hold_paid_run says `stopped` to everybody right now, and the runs of the last 24 hours it goes by. since and
-- until only when the lost runs alone reach the limit, so that the way stays closed: since when, and when it opens at
-- the latest. Each run counts for 24 hours from its start; one that goes on now is taken for a lost one.
create or replace function public.paid_way_state(p_way text, p_lost_max integer)
returns table (lost bigint, going bigint, paid bigint, closed boolean, since timestamptz, until timestamptz)
language sql security invoker set search_path = '' as $$
  select public.end_stopped_paid_runs(p_way);
  with runs as (
    select (w.standing = 'lost')::int as lost, (w.standing = 'going')::int as going, (w.standing = 'paid')::int as paid,
           case when w.standing = 'going' then now() else least(w.ended, w.started + interval '24 hours') end as counts_from,
           w.started + interval '24 hours' as counts_to
      from public.paid_way_runs(p_way, now() - interval '48 hours') w
     where w.for_all or w.standing = 'paid'
  ), today as (
    select coalesce(sum(r.lost), 0) as lost, coalesce(sum(r.going), 0) as going, coalesce(sum(r.paid), 0) as paid
      from runs r where r.counts_to > now()
  ), steps as (
    -- Each moment at which a run begins or stops to count, and whether the way is closed from then on.
    select m.at, public.too_many_lost_runs((sum(sum(m.lost)) over (order by m.at))::bigint, (sum(sum(m.paid)) over (order by m.at))::bigint, p_lost_max) as closed
      from (
        select r.counts_from as at, r.lost + r.going as lost, r.paid from runs r
        union all
        select r.counts_to, -r.lost - r.going, -r.paid from runs r
      ) m
     group by m.at
  )
  select t.lost, t.going, t.paid, public.too_many_lost_runs(t.lost + t.going, t.paid, p_lost_max), c.since, c.until
    from today t left join lateral (
      select (select min(s.at) from steps s where s.at > coalesce((select max(o.at) from steps o where not o.closed and o.at <= now()), '-infinity')) as since,
             (select min(s.at) from steps s where not s.closed and s.at > now()) as until
    ) c on public.too_many_lost_runs(t.lost, t.paid, p_lost_max);
$$;

-- The site's owner opens a way again that its lost runs keep closed: from now on they count for their payers alone.
create or replace function public.open_paid_way(p_way text) returns void
language sql security invoker set search_path = '' as $$
  select public.end_stopped_paid_runs(p_way);
  update public.paid_runs r set counts_for = 'payer'
   where r.id in (select w.id from public.paid_way_runs(p_way, now() - interval '24 hours') w where w.standing = 'lost' and w.for_all);
$$;

-- The run a payment was used for, and how it stands. No row: it was used for none.
create or replace function public.paid_run_of(p_way text, p_payment text) returns table (id uuid, standing text, error text)
language sql security invoker set search_path = '' as $$
  select public.end_stopped_paid_runs(p_way);
  select r.id, public.paid_run_standing(r), r.error
    from public.paid_runs r where r.way = p_way and r.way <> 'highlevel' and r.call_key = p_payment;
$$;

-- The site's owner has looked whether a payment was made of which nobody knew, and it is written down. Nothing is
-- collected or given back. True: done. No answer: there is no such run, or it is known how its payment ended.
create or replace function public.settle_paid_run(p_id uuid, p_paid boolean, p_note text) returns boolean
language sql security invoker set search_path = '' as $$
  update public.paid_runs r
     set status = case when p_paid then 'charged' else 'released' end, charged_at = case when p_paid then r.sent_at end,
         ran = not p_paid, error = p_note, updated_at = now()
   where r.id = p_id and r.way <> 'highlevel' and public.paid_run_standing(r) = 'unknown'
  returning true;
$$;

-- A question to our AI is about to be asked for a paid run. It is counted before it is asked, so questions
-- asked at the same moment count too. True: ask it. No answer: the run used what one run may, or it was let go.
create or replace function public.begin_paid_ai_call(
  p_id uuid, p_input bigint, p_calls_max integer, p_input_max bigint, p_output_max bigint, p_open_max integer
) returns boolean
language sql security invoker set search_path = '' as $$
  update public.paid_runs c
     set ai_calls = c.ai_calls + 1, ai_input = c.ai_input + greatest(p_input, 0), ai_open = c.ai_open + 1
   where c.id = p_id and c.status not in ('released', 'refunded')
     and c.ai_calls < p_calls_max and c.ai_input + greatest(p_input, 0) <= p_input_max
     and c.ai_output < p_output_max and c.ai_open < p_open_max
  returning true;
$$;

-- The question was answered, or failed: what it wrote is added, and what it read beyond the estimate.
create or replace function public.end_paid_ai_call(p_id uuid, p_output bigint, p_input_more bigint) returns void
language sql security invoker set search_path = '' as $$
  update public.paid_runs c
     set ai_open = greatest(c.ai_open - 1, 0), ai_output = c.ai_output + greatest(p_output, 0),
         ai_input = c.ai_input + greatest(p_input_more, 0)
   where c.id = p_id;
$$;

-- What an agency's paid runs come to in this calendar month (UTC), and what of all of them has not gone through.
create or replace function public.workflow_paid_month(p_company text) returns table (spent_micros bigint, owed_micros bigint)
language sql stable security invoker set search_path = '' as $$
  select coalesce(sum(c.unit_micros * c.units) filter (where c.status <> 'released' and c.status <> 'refunded'
           and c.created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'), 0)::bigint,
         coalesce(sum(c.unit_micros * c.units) filter (where c.status = 'owed'), 0)::bigint
    from public.paid_runs c
   where c.company_id = p_company
     and (c.status = 'owed' or c.created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc');
$$;

revoke all on function public.workflow_paid_month(text) from public, anon, authenticated;
grant execute on function public.workflow_paid_month(text) to service_role;
revoke all on function public.hold_workflow_charge(uuid, text, text, uuid, text, boolean, boolean, bigint, integer, text, text, bigint, integer, integer) from public, anon, authenticated;
revoke all on function public.hold_paid_run(uuid, text, text, text, boolean, boolean, bigint, integer, text, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.paid_run_standing(public.paid_runs) from public, anon, authenticated;
revoke all on function public.end_stopped_paid_runs(text) from public, anon, authenticated;
revoke all on function public.paid_way_runs(text, timestamptz) from public, anon, authenticated;
revoke all on function public.too_many_lost_runs(bigint, bigint, integer) from public, anon, authenticated;
revoke all on function public.paid_way_state(text, integer) from public, anon, authenticated;
revoke all on function public.open_paid_way(text) from public, anon, authenticated;
revoke all on function public.paid_run_of(text, text) from public, anon, authenticated;
revoke all on function public.settle_paid_run(uuid, boolean, text) from public, anon, authenticated;
revoke all on function public.begin_paid_ai_call(uuid, bigint, integer, bigint, bigint, integer) from public, anon, authenticated;
revoke all on function public.end_paid_ai_call(uuid, bigint, bigint) from public, anon, authenticated;
grant execute on function public.hold_workflow_charge(uuid, text, text, uuid, text, boolean, boolean, bigint, integer, text, text, bigint, integer, integer) to service_role;
grant execute on function public.hold_paid_run(uuid, text, text, text, boolean, boolean, bigint, integer, text, integer, integer, integer) to service_role;
grant execute on function public.paid_run_standing(public.paid_runs) to service_role;
grant execute on function public.end_stopped_paid_runs(text) to service_role;
grant execute on function public.paid_way_runs(text, timestamptz) to service_role;
grant execute on function public.too_many_lost_runs(bigint, bigint, integer) to service_role;
grant execute on function public.paid_way_state(text, integer) to service_role;
grant execute on function public.open_paid_way(text) to service_role;
grant execute on function public.paid_run_of(text, text) to service_role;
grant execute on function public.settle_paid_run(uuid, boolean, text) to service_role;
grant execute on function public.begin_paid_ai_call(uuid, bigint, integer, bigint, bigint, integer) to service_role;
grant execute on function public.end_paid_ai_call(uuid, bigint, bigint) to service_role;

-- Clore lists dollars a day, and the machines rented there for HighLevel workflows were kept with that number as
-- dollars an hour. The app now keeps a 24th of it, and the price a day beside it (rentPoolClore in
-- integrations/highlevel-workflows/pool.ts). A row without a price a day is from before, and is corrected for the
-- monthly cap.
update public.worker_instances
   set price_native_per_day = price_usd_per_hour, currency = 'usd', price_usd_per_hour = price_usd_per_hour / 24
 where instance_id like 'wf-clore-%'
   and price_usd_per_hour is not null
   and price_native_per_day is null;
