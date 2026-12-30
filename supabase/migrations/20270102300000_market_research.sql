-- When the most watched posts of an industry in an area were last searched for (lib/business/market-search.ts), as
-- industry_searches is for its accounts.
create table if not exists public.industry_post_searches (
  industry text not null references public.site_industries(id) on delete cascade,
  area text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  primary key (industry, area)
);
alter table public.industry_post_searches enable row level security;
revoke all on table public.industry_post_searches from public, anon, authenticated;
grant all on table public.industry_post_searches to service_role;

-- The views an account's posts usually get, from the last reading of them.
alter table public.industry_accounts add column if not exists usual_views bigint;
update public.industry_accounts a set usual_views = p.usual
  from (
    select account_id, round(percentile_cont(0.5) within group (order by views))::bigint as usual
      from public.industry_posts
      where via <> 'web' and views is not null and posted_at > now() - interval '180 days'
      group by account_id having count(*) >= 4
  ) p
  where p.account_id = a.id and a.usual_views is null;

-- As in 20261228210000_content_plans.sql, with that column.
drop function if exists public.industry_accounts_in(text, text, double precision);
create function public.industry_accounts_in(p_industry text, p_area text, p_box double precision)
returns table (id uuid, platform text, handle text, profile_url text, name text, about text, source_url text, area text, style text, last_post_on date, usual_views bigint)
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
      a.style, a.last_post_on, a.usual_views
    from public.industry_accounts a, ids
    where a.industries @> array[p_industry] and a.areas && ids.list
  limit 200
$$;
revoke all on function public.industry_accounts_in(text, text, double precision) from public, anon, authenticated;
grant execute on function public.industry_accounts_in(text, text, double precision) to service_role;

-- How a video is built, in words of our own ({opening, story, ask}, lib/business/market-videos.ts), and when it was
-- listened to: with nothing beside it, there was nothing to be had, and it is not paid for again.
alter table public.industry_posts add column if not exists built jsonb;
alter table public.industry_posts add column if not exists built_at timestamptz;

-- Which kinds of post work for a business and in its market (lib/business/study.ts), and what only its owner can do.
alter table public.plan_research add column if not exists study jsonb;
alter table public.content_plans add column if not exists study jsonb;
alter table public.content_plans add column if not exists todo jsonb not null default '[]';

-- As in 20270102200000_plan_quality.sql, with that list.
create or replace function public.save_content_plan(p_user uuid, p_started timestamptz, p_plan jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare v_now timestamptz := now();
begin
  update public.content_plans set summary = p_plan->>'summary', audience = p_plan->>'audience', todo = coalesce(p_plan->'todo', '[]'::jsonb), made_at = v_now, started_at = null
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
  insert into public.content_ideas (user_id, opening, style, format, platform, why, source_url, film_by, industry, made_at, position)
    select p_user, i->>'opening', i->>'style', i->>'format', i->>'platform', i->>'why', i->>'source_url', nullif(i->>'film_by', '')::date, p_plan->>'industry', v_now, n
    from jsonb_array_elements(p_plan->'ideas') with ordinality as t(i, n) on conflict do nothing;
  return true;
end $$;
revoke all on function public.save_content_plan(uuid, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.save_content_plan(uuid, timestamptz, jsonb) to service_role;

-- The site's own Apify key (sealed, as the Claude one), which pays for the first reading of a new person's own
-- posts (lib/site-ai/apify.ts), and how many people a month get theirs.
alter table public.site_ai add column if not exists sealed_apify_key text;
alter table public.site_ai add column if not exists apify_key_hint text;
alter table public.site_ai add column if not exists first_readings_on boolean not null default false;
alter table public.site_ai add column if not exists first_readings_limit integer not null default 100 check (first_readings_limit between 0 and 100000);
