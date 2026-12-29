-- A plan one person makes for someone else's business, a client or a prospect (lib/business/client-plan-store.ts),
-- on the Claude and Apify keys of their own account. Private to who made it until they turn its link
-- on; the page at /plan/<token> then shows the kept report to whoever has the link.
create table if not exists public.client_plans (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  website text not null default '',
  -- [{ platform, handle, profileUrl }] (lib/social/typed-accounts.ts)
  accounts jsonb not null default '[]'::jsonb,
  industry text references public.site_industries(id) on delete set null,
  -- A places id, or world.
  area text not null default 'world',
  -- Their own public posts, as last read with Apify.
  posts jsonb not null default '[]'::jsonb,
  report jsonb,
  made_at timestamptz,
  -- Set while a report is being written; one that finishes after another was started is dropped.
  started_at timestamptz,
  -- 122 random bits: a link is known only to whoever it was given to.
  token text not null unique default replace(gen_random_uuid()::text, '-', ''),
  shared boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists client_plans_user_idx on public.client_plans (user_id, created_at desc);

alter table public.client_plans enable row level security;
revoke all on table public.client_plans from public, anon, authenticated;
grant all on table public.client_plans to service_role;

-- A product offered at the foot of a client's plan: work done for the buyer, so it need open nothing here.
alter table public.access_products add column if not exists on_client_plans boolean not null default false;

-- The PayPal plan that bills a monthly product, made at its first sale: { env, id, name } (integrations/paypal/access-plans.ts).
alter table public.access_products add column if not exists paypal_plan jsonb;
