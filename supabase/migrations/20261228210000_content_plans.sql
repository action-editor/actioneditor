-- A person's content plan (lib/business/plan.ts), written by Claude on the site's key when they ask
-- for it. All of it is private to them: nothing in the content_ tables is shown to anyone else or
-- used for anyone else's plan. Each idea is a row of its own, kept when a new plan is made, so ideas
-- can be searched, sorted, filtered and voted on.
create table if not exists public.content_plans (
  user_id uuid primary key references public.users(id) on delete cascade,
  summary text not null default '',
  audience text not null default '',
  made_at timestamptz,
  -- Set while a plan is being made; a plan that finishes after another was started is dropped.
  started_at timestamptz
);

create table if not exists public.content_ideas (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  -- The video's first line.
  opening text not null,
  style text not null default '',
  -- lib/inspiration/format-taxonomy.ts, and a platform of lib/social/typed-accounts.ts; empty when neither fits.
  format text not null default '',
  platform text not null default '',
  why text not null default '',
  source_url text not null default '',
  industry text references public.site_industries(id) on delete set null,
  vote smallint not null default 0 check (vote in (-1, 0, 1)),
  used_at timestamptz,
  -- The same for every idea of one plan, with its place in it.
  made_at timestamptz not null,
  position smallint not null default 0,
  constraint content_ideas_once unique (user_id, opening)
);
create index if not exists content_ideas_newest_idx on public.content_ideas (user_id, made_at desc, position);

create table if not exists public.content_reviews (
  user_id uuid not null references public.users(id) on delete cascade,
  url text not null,
  position smallint not null default 0,
  -- False when Claude was not given the page: the rest is then empty.
  read boolean not null default false,
  there text not null default '',
  works text not null default '',
  fix text not null default '',
  primary key (user_id, url)
);

create table if not exists public.content_watch (
  user_id uuid not null references public.users(id) on delete cascade,
  account_id uuid not null references public.industry_accounts(id) on delete cascade,
  position smallint not null default 0,
  why text not null default '',
  primary key (user_id, account_id)
);
create index if not exists content_watch_account_idx on public.content_watch (account_id);

create table if not exists public.content_rules (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  position smallint not null default 0,
  rule text not null,
  source_url text not null
);
create index if not exists content_rules_user_idx on public.content_rules (user_id, position);

-- What pages say is working in an industry and area, found with its accounts (industry_searches) and
-- shown to everyone in it. Like industry_accounts, nothing in it comes from this site's own people.
create table if not exists public.industry_findings (
  id uuid primary key default gen_random_uuid(),
  industry text not null references public.site_industries(id) on delete cascade,
  area text not null,
  what text not null,
  format text not null default '',
  source_url text not null,
  found_at timestamptz not null default now(),
  constraint industry_findings_once unique (industry, area, what)
);

-- The person's own posts with their numbers, read when they ask (lib/business/post-numbers.ts) from
-- the service the account is connected through, or with their Apify key. Private to them. A number
-- the service does not give is null.
create table if not exists public.own_posts (
  user_id uuid not null references public.users(id) on delete cascade,
  platform text not null,
  post_id text not null,
  -- Which of their accounts: a user_social_connections id.
  account_id uuid not null references public.user_social_connections(id) on delete cascade,
  url text not null default '',
  text text not null default '',
  posted_at timestamptz,
  views bigint,
  likes bigint,
  comments bigint,
  shares bigint,
  -- highlevel, upload-post or apify; web when Claude saw the numbers on a page, source_url.
  via text not null,
  source_url text not null default '',
  read_at timestamptz not null default now(),
  primary key (user_id, platform, post_id)
);
create index if not exists own_posts_account_idx on public.own_posts (account_id);

-- Public posts of the industry's accounts with their public numbers, shared by everyone in the
-- industry. Who asked for them is not kept.
create table if not exists public.industry_posts (
  account_id uuid not null references public.industry_accounts(id) on delete cascade,
  post_id text not null,
  url text not null default '',
  text text not null default '',
  posted_at timestamptz,
  views bigint,
  likes bigint,
  comments bigint,
  shares bigint,
  -- apify, or web as in own_posts.
  via text not null,
  source_url text not null default '',
  read_at timestamptz not null default now(),
  primary key (account_id, post_id)
);

-- Keeps a finished plan whole or not at all. False when another plan was started since.
create or replace function public.save_content_plan(p_user uuid, p_started timestamptz, p_plan jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare v_now timestamptz := now();
begin
  update public.content_plans set summary = p_plan->>'summary', audience = p_plan->>'audience', made_at = v_now, started_at = null
    where user_id = p_user and started_at = p_started;
  if not found then return false; end if;
  delete from public.content_reviews where user_id = p_user;
  delete from public.content_watch where user_id = p_user;
  delete from public.content_rules where user_id = p_user;
  insert into public.content_reviews (user_id, url, position, read, there, works, fix)
    select p_user, r->>'url', n, (r->>'read')::boolean, r->>'there', r->>'works', r->>'fix'
    from jsonb_array_elements(p_plan->'reviews') with ordinality as t(r, n) on conflict do nothing;
  insert into public.content_watch (user_id, account_id, position, why)
    select p_user, (w->>'account_id')::uuid, n, w->>'why'
    from jsonb_array_elements(p_plan->'watch') with ordinality as t(w, n)
    where exists (select 1 from public.industry_accounts a where a.id = (w->>'account_id')::uuid) on conflict do nothing;
  insert into public.content_rules (user_id, position, rule, source_url)
    select p_user, n, r->>'rule', r->>'source_url' from jsonb_array_elements(p_plan->'rules') with ordinality as t(r, n);
  insert into public.content_ideas (user_id, opening, style, format, platform, why, source_url, industry, made_at, position)
    select p_user, i->>'opening', i->>'style', i->>'format', i->>'platform', i->>'why', i->>'source_url', p_plan->>'industry', v_now, n
    from jsonb_array_elements(p_plan->'ideas') with ordinality as t(i, n) on conflict do nothing;
  return true;
end $$;
revoke all on function public.save_content_plan(uuid, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.save_content_plan(uuid, timestamptz, jsonb) to service_role;

do $$
declare t text;
begin
  foreach t in array array['content_plans', 'content_ideas', 'content_reviews', 'content_watch', 'content_rules', 'industry_findings', 'own_posts', 'industry_posts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from public, anon, authenticated', t);
    execute format('grant all on table public.%I to service_role', t);
  end loop;
end $$;

alter table public.site_ai add column if not exists plans_on boolean not null default false;

-- What a shared account does well, and the newest post the search saw: public facts about a public account.
alter table public.industry_accounts add column if not exists style text not null default '';
alter table public.industry_accounts add column if not exists last_post_on date;

-- As in 20261228200000_business_profiles.sql, with those two columns.
drop function if exists public.industry_accounts_in(text, text, double precision);
create function public.industry_accounts_in(p_industry text, p_area text, p_box double precision)
returns table (id uuid, platform text, handle text, profile_url text, name text, about text, source_url text, area text, style text, last_post_on date)
language sql stable security invoker set search_path = '' as $$
  with here as (
    select p.lat, p.lon from public.places p where p.id = p_area and p.kind = 2 and p.lat is not null and p.lon is not null
  ), near as materialized (
    select p.id, p.label from public.places p, here
      where p.kind = 2 and p.lat between here.lat - p_box and here.lat + p_box and p.lon between here.lon - p_box and here.lon + p_box
    union
    select p.id, p.label from public.places p where p.id = p_area
  ), ids as (
    select coalesce(array_agg(near.id), '{}') || p_area as list from near
  )
  select a.id, a.platform, a.handle, a.profile_url, a.name, a.about, a.source_url,
      (select near.label from near where near.id = any (a.areas) order by near.id = p_area desc, near.label limit 1),
      a.style, a.last_post_on
    from public.industry_accounts a, ids
    where a.industries @> array[p_industry] and a.areas && ids.list
  limit 200
$$;
revoke all on function public.industry_accounts_in(text, text, double precision) from public, anon, authenticated;
grant execute on function public.industry_accounts_in(text, text, double precision) to service_role;

-- What is working, by the same rule of nearness as industry_accounts_in.
create or replace function public.industry_findings_in(p_industry text, p_area text, p_box double precision)
returns table (what text, format text, source_url text)
language sql stable security invoker set search_path = '' as $$
  with here as (
    select p.lat, p.lon from public.places p where p.id = p_area and p.kind = 2 and p.lat is not null and p.lon is not null
  )
  select f.what, f.format, f.source_url from public.industry_findings f
    where f.industry = p_industry and (f.area = p_area or f.area in (
      select p.id from public.places p, here
        where p.kind = 2 and p.lat between here.lat - p_box and here.lat + p_box and p.lon between here.lon - p_box and here.lon + p_box))
    order by f.area = p_area desc, f.found_at desc, f.id
  limit 12
$$;
revoke all on function public.industry_findings_in(text, text, double precision) from public, anon, authenticated;
grant execute on function public.industry_findings_in(text, text, double precision) to service_role;
