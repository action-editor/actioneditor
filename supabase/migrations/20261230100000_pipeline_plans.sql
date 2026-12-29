-- A plan page at /plan/<name> can belong to a pipeline (lib/pages/plan-access.ts): the people of the
-- pipeline change it, and its blocks show the pipeline's videos, dates and accounts. One page a
-- pipeline. Deleting the pipeline leaves the page, with what a client wrote on it, to whoever made it.
alter table public.pages add column if not exists pipeline_id uuid references public.pipeline_configs(id) on delete set null;
create unique index if not exists pages_pipeline_id_key on public.pages (pipeline_id);

-- 'item': an answer to something of the pipeline's, named by item_key ("video:<pipeline_queue id>",
-- "clip:<idea id>"), one row each; its comments hang off it as a post's do. 'link': a page a client left there.
alter table public.page_entries drop constraint if exists page_entries_entry_type_check;
alter table public.page_entries add constraint page_entries_entry_type_check check (entry_type in ('block', 'platform', 'content', 'comment', 'item', 'link'));
alter table public.page_entries add column if not exists item_key text check (char_length(item_key) between 1 and 160);
create unique index if not exists page_entries_item_key on public.page_entries (page_id, item_key);

-- What a plan's research starts from and what came of it (lib/business/client-plan-store.ts): made on the
-- Claude and Apify keys of whoever presses the button, or once an account on the site's Claude key. The
-- posts are read again each time and never shown whole.
create table if not exists public.plan_research (
  page_id uuid primary key references public.pages(id) on delete cascade,
  website text not null default '',
  -- [{ platform, handle, profileUrl }] (lib/social/typed-accounts.ts)
  accounts jsonb not null default '[]'::jsonb,
  -- What the plan is for (lib/onboarding/goals.ts).
  goals text[] not null default '{}',
  industry text references public.site_industries(id) on delete set null,
  -- A places id, or world.
  area text not null default 'world',
  posts jsonb not null default '[]'::jsonb,
  report jsonb,
  made_at timestamptz,
  -- Set while a report is being written; one that finishes after another was started is dropped.
  started_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.plan_research enable row level security;
revoke all on table public.plan_research from public, anon, authenticated;
grant all on table public.plan_research to service_role;

-- The one analysis an account may have made on the site's key, for saying yes to the newsletter: whether the
-- site gives it (/admin -> Site AI), and when this account had its own. Kept on the account, so deleting the
-- plan does not bring it back.
alter table public.site_ai add column if not exists free_plans_on boolean not null default false;
alter table public.users add column if not exists free_plan_at timestamptz;

-- The plans a person's email updates are about, in their order, as pages ids (lib/business/plan-mail.ts);
-- empty until they choose: then it is their first plan.
alter table public.users add column if not exists email_plans uuid[] not null default '{}';
