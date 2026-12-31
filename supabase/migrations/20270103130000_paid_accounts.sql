-- Paid runs (20270103110000_paid_runs.sql) priced by the minute, and shared out among several accounts of this site's
-- own (lib/site/paid-accounts.ts).

alter table public.paid_runs
  -- A price by the minute: micros for each, and the least one run costs. unit_micros is then the most it can cost,
  -- which is put aside, and what it does cost once it has ended.
  add column if not exists minute_micros bigint check (minute_micros > 0),
  add column if not exists least_micros bigint check (least_micros > 0),
  -- How long the video or audio it made is, or the recording it wrote down. Null: not known, or it has no length.
  add column if not exists seconds numeric(8, 3) check (seconds > 0),
  -- Which of this site's own accounts it runs on, and is written with.
  add column if not exists machine_on text,
  add column if not exists ai_on text;

alter table public.paid_runs drop constraint if exists paid_runs_minute_check;
alter table public.paid_runs add constraint paid_runs_minute_check check (
  case when minute_micros is null then least_micros is null else least_micros is not null and least_micros <= unit_micros end
);

-- This site may rent machines in several Clore accounts. An agency or a location has one: a named key there is an AI
-- key or a Hugging Face account, as before.
alter table public.ghl_workflow_backends drop constraint if exists ghl_workflow_backends_key_check;
alter table public.ghl_workflow_backends add constraint ghl_workflow_backends_key_check check (
  (key_id = '' and key_name is null)
  or (
    key_id ~ '^[a-z0-9]{10}$'
    and key_name is not null
    and char_length(key_name) between 1 and 40
    and (
      provider in ('anthropic', 'openai', 'gemini', 'huggingface')
      or (provider = 'clore' and company_id is not distinct from 'house')
    )
  )
);

-- The newest runs, and those of a month.
create index if not exists paid_runs_created on public.paid_runs (created_at desc);

-- hold_workflow_charge with what a run needs besides: a price by the minute (p_unit_micros is then the most it can cost),
-- and the accounts that are to run it and to write it. It answers the same.
create or replace function public.hold_workflow_run(
  p_id uuid, p_company text, p_location text, p_user uuid, p_action text, p_machine boolean, p_ai boolean,
  p_unit_micros bigint, p_units integer, p_meter text, p_call_key text, p_unpaid_max bigint,
  p_waiting_max integer, p_failed_max integer, p_minute bigint, p_least bigint, p_machine_on text, p_ai_on text
) returns table (granted boolean, why text, held uuid, job uuid)
language plpgsql security invoker set search_path = '' as $$
begin
  return query select h.granted, h.why, h.held, h.job
    from public.hold_workflow_charge(p_id, p_company, p_location, p_user, p_action, p_machine, p_ai, p_unit_micros, p_units,
      p_meter, p_call_key, p_unpaid_max, p_waiting_max, p_failed_max) h;
  -- The row of this very hold, if there is one: it has no job yet.
  update public.paid_runs r set minute_micros = p_minute, least_micros = p_least, machine_on = p_machine_on, ai_on = p_ai_on
   where r.id = p_id and r.status = 'held' and r.job_id is null;
end $$;

-- What each of this site's own accounts has to do: open: the runs its machines have not finished; runs: those it took in
-- this calendar month (UTC), without the ones that were let go before anything ran. An account that took the place of a
-- removed one has its name, and begins at none.
create or replace function public.paid_account_load() returns table (account text, open bigint, runs bigint)
language sql stable security invoker set search_path = '' as $$
  select a.account, count(*) filter (where a.machine and r.status = 'held'),
         count(*) filter (where r.created_at >= greatest(m.began, b.created_at) and (r.status <> 'released' or r.ran))
    from (select date_trunc('month', now() at time zone 'utc') at time zone 'utc' as began) m
    join public.paid_runs r on r.status = 'held' or r.created_at >= m.began
    cross join lateral (values (r.machine_on, true), (r.ai_on, false)) a(account, machine)
    left join public.ghl_workflow_backends b
      on b.company_id = 'house' and a.account = b.provider || case b.key_id when '' then '' else ':' || b.key_id end
   where a.account is not null
   group by a.account;
$$;

revoke all on function public.hold_workflow_run(uuid, text, text, uuid, text, boolean, boolean, bigint, integer, text, text, bigint, integer, integer, bigint, bigint, text, text) from public, anon, authenticated;
revoke all on function public.paid_account_load() from public, anon, authenticated;
grant execute on function public.hold_workflow_run(uuid, text, text, uuid, text, boolean, boolean, bigint, integer, text, text, bigint, integer, integer, bigint, bigint, text, text) to service_role;
grant execute on function public.paid_account_load() to service_role;
