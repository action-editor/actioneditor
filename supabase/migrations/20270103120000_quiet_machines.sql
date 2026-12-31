-- An idle machine stops asking for work for a while (lib/fleet/quiet.ts). Its row says until when it sends nothing,
-- and whether the site can call it before that.
alter table public.worker_instances
  add column if not exists quiet_until timestamptz,
  add column if not exists reached_at timestamptz;

comment on column public.worker_instances.quiet_until is 'The machine is idle and was told to send nothing until then; it counts as up meanwhile (lib/fleet/quiet.ts). Null, or in the past: it goes by last_seen_at.';
comment on column public.worker_instances.reached_at is 'When this machine last answered a call of the site itself (lib/fleet/job-offer.ts). Null: the site cannot call it, or has not yet.';
