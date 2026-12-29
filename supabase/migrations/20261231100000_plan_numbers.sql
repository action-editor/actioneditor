-- What a plan's accounts (plan_research.accounts) did in a week, a row for each network and week
-- (lib/business/plan-week.ts): the history on its page and in its email updates. A row whose read_at is
-- empty is a reading that is under way, so nobody starts, and pays for, the same one twice.
create table if not exists public.plan_numbers (
  page_id uuid not null references public.pages(id) on delete cascade,
  -- lib/social/typed-accounts.ts PROFILE_PLATFORMS
  platform text not null,
  -- The Monday of the week.
  week date not null,
  started_at timestamptz not null default now(),
  read_at timestamptz,
  -- The handles these numbers are of. Two weeks are compared only when these are the same.
  accounts text[] not null default '{}',
  -- Posts published in the seven days before read_at, and what those had by then. Null posts: no account
  -- could be read. Another null number is one the network does not give.
  posts integer,
  views bigint,
  likes bigint,
  comments bigint,
  shares bigint,
  -- The one that did best against what its account usually gets (lib/business/plan.ts RankedPost).
  best jsonb,
  -- A reading nobody pressed a button for (lib/business/plan-readings.ts): one Apify run for several plans of
  -- whoever pays for it, the industry_accounts read with it, and the most of it that is this plan's to pay.
  reading uuid,
  run_id text,
  market uuid[] not null default '{}',
  paid_by uuid references public.users(id) on delete set null,
  usd numeric(10,4) not null default 0,
  primary key (page_id, platform, week)
);
create index if not exists plan_numbers_reading_idx on public.plan_numbers (reading) where reading is not null;

alter table public.plan_numbers enable row level security;
revoke all on table public.plan_numbers from public, anon, authenticated;
grant all on table public.plan_numbers to service_role;

-- One network is read each weekday, before the email updates that tell of the plan go out: the most US
-- dollars that may use in 30 days (null: it is off), and whose Apify key pays.
alter table public.plan_research add column if not exists weekly_usd numeric(8,2) check (weekly_usd > 0);
alter table public.plan_research add column if not exists weekly_by uuid references public.users(id) on delete set null;

-- A picture of a finished video, taken from it in the browser that made or showed it and kept beside its file.
alter table public.pipeline_queue add column if not exists still_url text;

-- A file that moves takes its saved addresses along (lib/storage/ref-rewrite.ts): the still's too.
create or replace function public.storage_url_columns() returns table(table_name text, column_name text)
    language sql immutable
    set search_path to 'public', 'extensions', 'pg_temp'
    as $$
  select t, c from (values
    ('shotstack_templates', 'edit'),
    ('shotstack_templates', 'thumbnail_url'),
    ('shotstack_templates', 'source_path'),
    ('shotstack_templates', 'caption_srt_assets'),
    ('shotstack_renders', 'output_url'),
    ('shotstack_renders', 'request_json'),
    ('shotstack_renders', 'storage_meta'),
    ('library_items', 'url'),
    ('library_items', 'thumbnail_url'),
    ('library_items', 'source_meta'),
    ('library_items', 'transcript_json'),
    ('pipeline_queue', 'source_video_url'),
    ('pipeline_queue', 'trimmed_video_url'),
    ('pipeline_queue', 'still_url'),
    ('pipeline_queue', 'post_result'),
    ('pipeline_queue', 'social_meta'),
    ('pipeline_configs', 'generation_settings'),
    ('ghl_scheduled_posts', 'payload'),
    ('ghl_scheduled_posts', 'response'),
    ('tts_cloned_voices', 'reference_audio_url'),
    ('tts_cloned_voices', 'sample_urls'),
    ('tts_cloned_voices', 'preview_url'),
    ('external_media_transcripts', 'parts_json'),
    ('avatar_generations', 'source_image_url'),
    ('avatar_generation_segments', 'start_frame_url'),
    ('avatar_generation_segments', 'last_frame_url'),
    ('avatar_generation_segments', 'end_frame_url'),
    ('avatar_generation_segments', 'wan_plate_url'),
    ('avatar_generation_segments', 'generation_params'),
    ('storyline_scenes', 'start_frame_url'),
    ('storyline_scenes', 'end_frame_url'),
    ('user_avatars', 'source_images'),
    ('user_avatars', 'model_url'),
    ('user_objects', 'photos'),
    ('user_objects', 'model_url'),
    ('user_sets', 'rooms')
  ) as v(t, c);
$$;
