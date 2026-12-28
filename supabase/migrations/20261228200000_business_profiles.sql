-- What business a person has: industries, how far it reaches and where (lib/business). Suggested
-- once by Claude on the site's own key (site_ai) and changed by the person; kept so nothing is
-- looked up twice. What is found for an industry is kept for everyone in it.

-- The list people pick industries from. It starts with common ones and YouTube's categories;
-- one Claude names that is not here is added ('added'). An id is stored on profiles: never rename one.
create table if not exists public.site_industries (
  id text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  label text not null check (char_length(label) between 2 and 60),
  source text not null check (source in ('common', 'youtube', 'added')),
  youtube_category smallint,
  created_at timestamptz not null default now()
);

-- Countries, US states and cities, loaded with scripts/load-places.ts. An id is its path:
-- 'united-states', 'united-states/texas', 'united-states/texas/austin', 'france/paris'.
create table if not exists public.places (
  id text primary key,
  kind smallint not null check (kind in (0, 1, 2)),
  label text not null,
  -- The name, and every word it can be searched by: lower case, no accents or punctuation.
  name_key text not null,
  search text not null,
  population bigint not null default 0,
  lat double precision,
  lon double precision
);
comment on column public.places.kind is '0 country, 1 state, 2 city';
create index if not exists places_lat_lon_idx on public.places (lat, lon) where kind = 2;
create index if not exists places_name_key_idx on public.places (name_key text_pattern_ops);

create table if not exists public.business_profiles (
  user_id uuid primary key references public.users(id) on delete cascade,
  website text,
  industries text[] not null default '{}',
  reach text check (reach in ('local', 'national', 'international')),
  places text[] not null default '{}',
  filled_by text check (filled_by in ('claude', 'person')),
  looked_up_at timestamptz,
  -- Set while a lookup runs; a change by the person clears it, and that lookup's answer is dropped.
  lookup_started_at timestamptz,
  updated_at timestamptz not null default now()
);

-- Public accounts worth following in an industry, found by a web search once and shown to everyone
-- in it. Nothing here comes from this site's own people: not their profile, not their accounts.
create table if not exists public.industry_accounts (
  id uuid primary key default gen_random_uuid(),
  platform text not null,
  handle text not null,
  profile_url text not null,
  name text not null,
  about text not null default '',
  industries text[] not null default '{}',
  -- Where it was found: 'world', or an id from places.
  areas text[] not null default '{}',
  source_url text not null,
  found_at timestamptz not null default now(),
  constraint industry_accounts_once unique (platform, handle)
);
create index if not exists industry_accounts_by_industry_idx on public.industry_accounts using gin (industries);

-- Which industry and area were searched, and when: the reason nobody pays for the same search twice.
create table if not exists public.industry_searches (
  industry text not null references public.site_industries(id) on delete cascade,
  area text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  primary key (industry, area)
);

-- The site's own Claude key (sealed, lib/credentials/seal.ts) and what it may be used for. One row.
create table if not exists public.site_ai (
  id boolean primary key default true check (id),
  sealed_key text,
  key_hint text,
  model text,
  profiles_on boolean not null default false,
  accounts_on boolean not null default false,
  monthly_limit integer not null default 200 check (monthly_limit between 0 and 100000),
  updated_by uuid references public.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create index if not exists provider_usage_site_key_idx
  on public.provider_usage (created_at) where billed_to = 'site_key';

-- The accounts found for an industry in an area ('world', or an id from places). A city stands for every city within p_box degrees of
-- it in latitude and longitude, so one just over the city line is not missed.
create or replace function public.industry_accounts_in(p_industry text, p_area text, p_box double precision)
returns table (id uuid, platform text, handle text, profile_url text, name text, about text, source_url text, area text)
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
      (select near.label from near where near.id = any (a.areas) order by near.id = p_area desc, near.label limit 1)
    from public.industry_accounts a, ids
    where a.industries @> array[p_industry] and a.areas && ids.list
  limit 200
$$;
revoke all on function public.industry_accounts_in(text, text, double precision) from public, anon, authenticated;
grant execute on function public.industry_accounts_in(text, text, double precision) to service_role;

do $$
declare t text;
begin
  foreach t in array array['site_industries', 'places', 'business_profiles', 'industry_accounts', 'industry_searches', 'site_ai'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from public, anon, authenticated', t);
    execute format('grant all on table public.%I to service_role', t);
  end loop;
end $$;

insert into public.site_industries (id, label, source, youtube_category) values
  ('accounting-and-bookkeeping', 'Accounting & bookkeeping', 'common', null),
  ('acting-and-performing-arts', 'Acting & performing arts', 'common', null),
  ('action-adventure', 'Action/Adventure', 'youtube', 32),
  ('advertising-and-marketing-agency', 'Advertising & marketing agency', 'common', null),
  ('agriculture-and-farming', 'Agriculture & farming', 'common', null),
  ('animal-shelter-and-rescue', 'Animal shelter & rescue', 'common', null),
  ('anime-animation', 'Anime/Animation', 'youtube', 31),
  ('antiques-and-collectibles', 'Antiques & collectibles', 'common', null),
  ('app-and-software-development', 'App & software development', 'common', null),
  ('apparel-and-fashion', 'Apparel & fashion', 'common', null),
  ('architecture', 'Architecture', 'common', null),
  ('art-and-galleries', 'Art & galleries', 'common', null),
  ('artificial-intelligence', 'Artificial intelligence', 'common', null),
  ('auto-dealership', 'Auto dealership', 'common', null),
  ('auto-repair-and-detailing', 'Auto repair & detailing', 'common', null),
  ('autos-and-vehicles', 'Autos & Vehicles', 'youtube', 2),
  ('bakery-and-desserts', 'Bakery & desserts', 'common', null),
  ('banking-and-lending', 'Banking & lending', 'common', null),
  ('bar-and-nightlife', 'Bar & nightlife', 'common', null),
  ('barbershop', 'Barbershop', 'common', null),
  ('beauty-and-skincare-products', 'Beauty & skincare products', 'common', null),
  ('beauty-salon-and-spa', 'Beauty salon & spa', 'common', null),
  ('books-and-publishing', 'Books & publishing', 'common', null),
  ('brewery-and-winery', 'Brewery & winery', 'common', null),
  ('business-coaching-and-consulting', 'Business coaching & consulting', 'common', null),
  ('business-software-saas', 'Business software (SaaS)', 'common', null),
  ('car-rental-and-transport', 'Car rental & transport', 'common', null),
  ('career-coaching-and-recruiting', 'Career coaching & recruiting', 'common', null),
  ('catering', 'Catering', 'common', null),
  ('child-care-and-preschool', 'Child care & preschool', 'common', null),
  ('chiropractic-and-physical-therapy', 'Chiropractic & physical therapy', 'common', null),
  ('church-and-religious-organization', 'Church & religious organization', 'common', null),
  ('classics', 'Classics', 'youtube', 33),
  ('cleaning-services', 'Cleaning services', 'common', null),
  ('coffee-shop-and-cafe', 'Coffee shop & café', 'common', null),
  ('comedy', 'Comedy', 'youtube', 23),
  ('community-organization', 'Community organization', 'common', null),
  ('construction-and-contracting', 'Construction & contracting', 'common', null),
  ('cosmetic-surgery-and-med-spa', 'Cosmetic surgery & med spa', 'common', null),
  ('counseling-and-therapy', 'Counseling & therapy', 'common', null),
  ('crafts-and-handmade-goods', 'Crafts & handmade goods', 'common', null),
  ('creator-and-influencer', 'Creator & influencer', 'common', null),
  ('cryptocurrency-and-blockchain', 'Cryptocurrency & blockchain', 'common', null),
  ('cybersecurity', 'Cybersecurity', 'common', null),
  ('dance-and-movement', 'Dance & movement', 'common', null),
  ('data-and-analytics', 'Data & analytics', 'common', null),
  ('dating-and-relationships', 'Dating & relationships', 'common', null),
  ('dentistry', 'Dentistry', 'common', null),
  ('documentary', 'Documentary', 'youtube', 35),
  ('drama', 'Drama', 'youtube', 36),
  ('e-commerce-and-online-store', 'E-commerce & online store', 'common', null),
  ('education', 'Education', 'youtube', 27),
  ('electrical-services', 'Electrical services', 'common', null),
  ('electronics-and-gadgets', 'Electronics & gadgets', 'common', null),
  ('energy-and-solar', 'Energy & solar', 'common', null),
  ('engineering', 'Engineering', 'common', null),
  ('entertainment', 'Entertainment', 'youtube', 24),
  ('event-planning-and-weddings', 'Event planning & weddings', 'common', null),
  ('family', 'Family', 'youtube', 37),
  ('farmers-market-and-local-food', 'Farmers market & local food', 'common', null),
  ('film-and-animation', 'Film & Animation', 'youtube', 1),
  ('film-and-video-production', 'Film & video production', 'common', null),
  ('financial-planning-and-investing', 'Financial planning & investing', 'common', null),
  ('fishing-and-hunting', 'Fishing & hunting', 'common', null),
  ('fitness-and-personal-training', 'Fitness & personal training', 'common', null),
  ('florist', 'Florist', 'common', null),
  ('food-and-beverage-products', 'Food & beverage products', 'common', null),
  ('food-truck', 'Food truck', 'common', null),
  ('foreign', 'Foreign', 'youtube', 38),
  ('funeral-services', 'Funeral services', 'common', null),
  ('furniture-and-home-decor', 'Furniture & home decor', 'common', null),
  ('gaming', 'Gaming', 'youtube', 20),
  ('gardening-and-landscaping', 'Gardening & landscaping', 'common', null),
  ('government-and-public-service', 'Government & public service', 'common', null),
  ('graphic-and-web-design', 'Graphic & web design', 'common', null),
  ('hair-care', 'Hair care', 'common', null),
  ('health-and-wellness-products', 'Health & wellness products', 'common', null),
  ('healthcare-and-medical-practice', 'Healthcare & medical practice', 'common', null),
  ('heating-cooling-and-plumbing', 'Heating, cooling & plumbing', 'common', null),
  ('home-improvement-and-remodeling', 'Home improvement & remodeling', 'common', null),
  ('home-inspection', 'Home inspection', 'common', null),
  ('horror', 'Horror', 'youtube', 39),
  ('hotels-and-lodging', 'Hotels & lodging', 'common', null),
  ('howto-and-style', 'Howto & Style', 'youtube', 26),
  ('insurance', 'Insurance', 'common', null),
  ('interior-design', 'Interior design', 'common', null),
  ('it-services-and-support', 'IT services & support', 'common', null),
  ('jewelry-and-accessories', 'Jewelry & accessories', 'common', null),
  ('kids-and-baby-products', 'Kids & baby products', 'common', null),
  ('language-learning', 'Language learning', 'common', null),
  ('law-and-legal-services', 'Law & legal services', 'common', null),
  ('logistics-and-shipping', 'Logistics & shipping', 'common', null),
  ('manufacturing', 'Manufacturing', 'common', null),
  ('martial-arts', 'Martial arts', 'common', null),
  ('mental-health', 'Mental health', 'common', null),
  ('mortgage', 'Mortgage', 'common', null),
  ('movies', 'Movies', 'youtube', 30),
  ('moving-and-storage', 'Moving & storage', 'common', null),
  ('museum-and-attractions', 'Museum & attractions', 'common', null),
  ('music', 'Music', 'youtube', 10),
  ('music-lessons', 'Music lessons', 'common', null),
  ('musician-and-band', 'Musician & band', 'common', null),
  ('nail-salon', 'Nail salon', 'common', null),
  ('news-and-politics', 'News & Politics', 'youtube', 25),
  ('nonprofit-and-charity', 'Nonprofit & charity', 'common', null),
  ('nonprofits-and-activism', 'Nonprofits & Activism', 'youtube', 29),
  ('nutrition-and-dietetics', 'Nutrition & dietetics', 'common', null),
  ('online-courses-and-education', 'Online courses & education', 'common', null),
  ('outdoor-and-camping', 'Outdoor & camping', 'common', null),
  ('painting-services', 'Painting services', 'common', null),
  ('parenting-and-family', 'Parenting & family', 'common', null),
  ('people-and-blogs', 'People & Blogs', 'youtube', 22),
  ('pest-control', 'Pest control', 'common', null),
  ('pet-care-and-grooming', 'Pet care & grooming', 'common', null),
  ('pet-products', 'Pet products', 'common', null),
  ('pets-and-animals', 'Pets & Animals', 'youtube', 15),
  ('pharmacy', 'Pharmacy', 'common', null),
  ('photography', 'Photography', 'common', null),
  ('podcasting', 'Podcasting', 'common', null),
  ('politics-and-advocacy', 'Politics & advocacy', 'common', null),
  ('printing-and-signage', 'Printing & signage', 'common', null),
  ('property-management', 'Property management', 'common', null),
  ('public-speaking', 'Public speaking', 'common', null),
  ('real-estate-agent-and-brokerage', 'Real estate agent & brokerage', 'common', null),
  ('real-estate-investing', 'Real estate investing', 'common', null),
  ('restaurant', 'Restaurant', 'common', null),
  ('retail-store', 'Retail store', 'common', null),
  ('roofing', 'Roofing', 'common', null),
  ('school-and-university', 'School & university', 'common', null),
  ('sci-fi-fantasy', 'Sci-Fi/Fantasy', 'youtube', 40),
  ('science-and-technology', 'Science & Technology', 'youtube', 28),
  ('security-services', 'Security services', 'common', null),
  ('short-movies', 'Short Movies', 'youtube', 18),
  ('shorts', 'Shorts', 'youtube', 42),
  ('shows', 'Shows', 'youtube', 43),
  ('sporting-goods', 'Sporting goods', 'common', null),
  ('sports', 'Sports', 'youtube', 17),
  ('sports-club-and-team', 'Sports club & team', 'common', null),
  ('staffing-agency', 'Staffing agency', 'common', null),
  ('sustainability-and-environment', 'Sustainability & environment', 'common', null),
  ('tattoo-and-piercing', 'Tattoo & piercing', 'common', null),
  ('tax-preparation', 'Tax preparation', 'common', null),
  ('thriller', 'Thriller', 'youtube', 41),
  ('toys-and-games', 'Toys & games', 'common', null),
  ('trailers', 'Trailers', 'youtube', 44),
  ('travel-agency-and-tours', 'Travel agency & tours', 'common', null),
  ('travel-and-events', 'Travel & Events', 'youtube', 19),
  ('tutoring-and-test-prep', 'Tutoring & test prep', 'common', null),
  ('vacation-rentals', 'Vacation rentals', 'common', null),
  ('veterinary-care', 'Veterinary care', 'common', null),
  ('video-game-development', 'Video game development', 'common', null),
  ('videoblogging', 'Videoblogging', 'youtube', 21),
  ('virtual-assistant-services', 'Virtual assistant services', 'common', null),
  ('watches-and-luxury-goods', 'Watches & luxury goods', 'common', null),
  ('yoga-and-meditation', 'Yoga & meditation', 'common', null)
on conflict (id) do nothing;
