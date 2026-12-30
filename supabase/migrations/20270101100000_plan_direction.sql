-- What a plan's videos are to be about (lib/business/client-plan-store.ts). offered: what Claude found on the
-- business's pages, [{ name, industry, add }], where `add` names an industry the list does not have yet;
-- chosen: names of those the person picked, two at most; words: their own; made_for: what the report that is
-- there was made for, to tell a change of direction from the same analysis again.
alter table public.plan_research add column if not exists offered jsonb not null default '[]'::jsonb;
alter table public.plan_research add column if not exists chosen text[] not null default '{}';
alter table public.plan_research add column if not exists words text not null default '';
alter table public.plan_research add column if not exists made_for text;

-- When an account had the one more analysis on the site's key that a change of direction gives.
alter table public.users add column if not exists free_plan_again_at timestamptz;
