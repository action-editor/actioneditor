-- A person's key kept on this site, shared with other people (lib/keys/shares.ts).
--
-- Works like social_connection_shares: the owner adds and removes people, and a
-- person may leave a share. The key itself is never copied: the row says who may
-- have work done with it, and it is read again for every call, so removing the
-- row stops the next one. in_use: the person chose to run their work on it
-- (nobody's files go through another person's account until they say so).

create table if not exists public.user_key_shares (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.users(id) on delete cascade,
  provider text not null check (provider <> ''),
  user_id uuid not null references public.users(id) on delete cascade,
  in_use boolean not null default false,
  -- Hugging Face only: the person's jobs are saved in the owner's bucket too, and they open what is there.
  share_bucket boolean not null default false,
  -- Hugging Face only: the person's jobs run on the owner's Space, signed in as the person (lib/fleet/shared-space.ts).
  share_space boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint user_key_shares_not_self check (owner_id <> user_id),
  constraint user_key_shares_bucket check (not (share_bucket or share_space) or provider = 'huggingface'),
  constraint user_key_shares_once unique (owner_id, provider, user_id)
);

-- One key per provider answers a person's work.
create unique index if not exists user_key_shares_one_in_use
  on public.user_key_shares (user_id, provider) where in_use;

alter table public.user_key_shares enable row level security;
revoke all on table public.user_key_shares from public, anon, authenticated;
grant all on table public.user_key_shares to service_role;

-- A key that is removed takes its shares with it, whichever way it is removed:
-- adding another key later never shares that one with the same people.
-- Replacing a key updates its row and keeps them.
create or replace function public.user_key_shares_end() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  delete from public.user_key_shares where owner_id = old.user_id and provider = old.provider;
  return old;
end;
$$;
revoke all on function public.user_key_shares_end() from public, anon, authenticated;

drop trigger if exists user_key_shares_end on public.user_llm_keys;
create trigger user_key_shares_end after delete on public.user_llm_keys
  for each row execute function public.user_key_shares_end();

drop trigger if exists user_key_shares_end on public.compute_connections;
create trigger user_key_shares_end after delete on public.compute_connections
  for each row execute function public.user_key_shares_end();

drop trigger if exists user_key_shares_end on public.user_provider_credentials;
create trigger user_key_shares_end after delete on public.user_provider_credentials
  for each row when (old.connection = '') execute function public.user_key_shares_end();

-- Whose key a call was billed to, when it was not the caller's own: what the
-- owner sees beside each person they share with.
alter table public.provider_usage
  add column if not exists key_owner_id uuid references public.users(id) on delete set null;
create index if not exists provider_usage_key_owner_idx
  on public.provider_usage (key_owner_id, provider, user_id, created_at) where key_owner_id is not null;
