-- Where a person's copy of browser-kept card meaning vectors is
-- (lib/cards/vector-copies.ts).
--
-- On an install with no search store, a file's card meaning vectors are made
-- and kept in the person's browser. A copy of each file's block is saved as
-- one small file in the folder they chose in their own storage (Google Drive,
-- Dropbox, S3, Hugging Face), so another computer of theirs loads it and
-- need not make the vectors again. A provider's writer hands back a ref for
-- what it wrote and cannot look a file up by name, so the ref is kept here:
-- one row a person a file. The vectors are never in this database.

create table if not exists public.card_vector_copies (
  user_id uuid not null references public.users(id) on delete cascade,
  provider text not null check (provider <> ''),
  provider_file_id text not null check (provider_file_id <> ''),
  model text not null,
  storage_provider text not null,
  connection_id text not null,
  ref jsonb not null,
  cards integer not null default 0 check (cards >= 0),
  bytes integer not null default 0 check (bytes >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, provider, provider_file_id)
);

alter table public.card_vector_copies enable row level security;
revoke all on table public.card_vector_copies from public, anon, authenticated;
grant all on table public.card_vector_copies to service_role;
