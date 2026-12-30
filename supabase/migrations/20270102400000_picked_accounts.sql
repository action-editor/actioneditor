-- Accounts the site's owner names as the first to learn from in their industry and area (/admin → Site AI,
-- lib/business/picked-accounts.ts); null for one that only a search found.
alter table public.industry_accounts add column if not exists picked_at timestamptz;

-- As in 20270102300000_market_research.sql, with those first, then by newest post.
drop function if exists public.industry_accounts_in(text, text, double precision);
create function public.industry_accounts_in(p_industry text, p_area text, p_box double precision)
returns table (id uuid, platform text, handle text, profile_url text, name text, about text, source_url text, area text, style text, last_post_on date, usual_views bigint, picked boolean)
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
      a.style, a.last_post_on, a.usual_views, a.picked_at is not null
    from public.industry_accounts a, ids
    where a.industries @> array[p_industry] and a.areas && ids.list
    order by a.picked_at is null, a.last_post_on desc nulls last, a.id
  limit 200
$$;
revoke all on function public.industry_accounts_in(text, text, double precision) from public, anon, authenticated;
grant execute on function public.industry_accounts_in(text, text, double precision) to service_role;
