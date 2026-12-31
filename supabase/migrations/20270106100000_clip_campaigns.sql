-- Campaigns that pay people for posting clips of somebody else's content, as their public pages told of them on
-- a day (lib/business/campaigns.ts). Loaded from a file with scripts/campaigns.ts; this site reads no page itself.
create table if not exists public.clip_campaigns (
  id uuid primary key default gen_random_uuid(),
  -- Its public page: where somebody joins, and the word that counts.
  url text not null unique check (url ~ '^https://' and char_length(url) <= 500),
  title text not null check (char_length(title) between 1 and 200),
  brand text not null default '',
  about text not null default '',
  image_url text not null default '' check (image_url = '' or image_url ~ '^https://'),
  -- What is posted for it (clipping, slideshows), where (platform ids), and what it is about, in its page's own words.
  kinds text[] not null default '{}',
  platforms text[] not null default '{}',
  topics text[] not null default '{}',
  pay_model text not null default 'views' check (pay_model in ('views', 'post', 'pool')),
  pay_min numeric(12, 2),
  pay_max numeric(12, 2),
  budget numeric(14, 2),
  budget_left numeric(14, 2),
  currency text not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  -- Somebody has to be accepted before they can post for it.
  apply boolean not null default false,
  -- It took posts when it was read.
  open boolean not null default true,
  ends_on date,
  read_at timestamptz not null default now(),
  added_at timestamptz not null default now(),
  -- Taken off by the site's owner; a newer reading does not bring it back.
  hidden boolean not null default false
);
comment on column public.clip_campaigns.pay_model is 'pay_min and pay_max are for 1,000 views (views), for one post (post), or shared as a prize (pool)';

-- The campaigns people of an industry could post, picked once for everyone in it, the best fit first. The area
-- is always 'world': it is claimed and closed as the other searches of an industry are (lib/business/lookup.ts).
create table if not exists public.clip_campaign_fits (
  industry text not null references public.site_industries(id) on delete cascade,
  area text not null default 'world',
  campaign_ids uuid[] not null default '{}',
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  primary key (industry, area)
);

do $$ declare t text; begin
  foreach t in array array['clip_campaigns', 'clip_campaign_fits'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from public, anon, authenticated', t);
    execute format('grant all on table public.%I to service_role', t);
  end loop;
end $$;

-- Public pages of a business that are no social profile: its reviews, a directory, a podcast.
alter table public.plan_research add column if not exists pages text[] not null default '{}';
