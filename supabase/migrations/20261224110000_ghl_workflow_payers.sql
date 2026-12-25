-- Who pays for a HighLevel location's workflow runs, as its agency set it
-- (integrations/highlevel-workflows/policy.ts).
--
-- A workflow step runs only on backends its agency (company) or its location
-- connected: an AI key, a Hugging Face account, Clore or SaladCloud machines.
-- The agency decides whether a location may run on the agency's backends
-- (payer 'agency': the agency absorbs the cost) or only on the ones the
-- location connected itself (payer 'location': the sub-account pays). A row
-- with no location is the agency's default for every location under it; a
-- row with a location is that location's own rule. No row: 'agency', as it
-- was before this table.

create table if not exists public.ghl_workflow_payers (
  id uuid primary key default gen_random_uuid(),
  company_id text not null check (company_id <> ''),
  location_id text,
  payer text not null check (payer in ('agency', 'location')),
  set_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists ghl_workflow_payers_scope
  on public.ghl_workflow_payers (company_id, coalesce(location_id, ''));

alter table public.ghl_workflow_payers enable row level security;
revoke all on table public.ghl_workflow_payers from public, anon, authenticated;
grant all on table public.ghl_workflow_payers to service_role;
