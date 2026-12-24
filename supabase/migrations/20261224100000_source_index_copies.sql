-- Where a person's copy of a file's index results is
-- (lib/source/vision/index-copy.ts).
--
-- When a file's index passes (video index, sentence windows, who is talking,
-- scene captions) come to rest, what is saved about the file is written as
-- one zip into the folder the person chose in their own storage (target
-- 'folder'), and, when "Keep a copy in my Hugging Face bucket" is on, into
-- that bucket too (target 'backup'). A provider's writer hands back a ref for
-- what it wrote and cannot look a file up by name, so the ref is kept here
-- and the next save replaces that object: one row a person, a file and a
-- target. The index itself is never in this table.

create table if not exists public.source_index_copies (
  user_id uuid not null references public.users(id) on delete cascade,
  provider text not null check (provider <> ''),
  provider_file_id text not null check (provider_file_id <> ''),
  target text not null check (target in ('folder', 'backup')),
  storage_provider text not null,
  connection_id text not null default '',
  ref jsonb not null,
  bytes integer not null default 0 check (bytes >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, provider, provider_file_id, target)
);

alter table public.source_index_copies enable row level security;
revoke all on table public.source_index_copies from public, anon, authenticated;
grant all on table public.source_index_copies to service_role;
