-- The video of an idea on a plan page: its script, pictures, settings and post text, as its people edit them
-- (lib/business/idea-video.ts IdeaDraft). An idea has no id of its own: it is its first line.
create table if not exists public.idea_videos (
  page_id uuid not null references public.pages(id) on delete cascade,
  opening text not null,
  draft jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (page_id, opening)
);

alter table public.idea_videos enable row level security;
revoke all on table public.idea_videos from public, anon, authenticated;
grant all on table public.idea_videos to service_role;

-- A file that moves takes its saved addresses along (lib/storage/ref-rewrite.ts): a draft's pictures and clips too.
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
    ('user_sets', 'rooms'),
    ('idea_videos', 'draft')
  ) as v(t, c);
$$;
