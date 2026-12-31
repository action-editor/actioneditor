-- Several keys of one kind on one account, each with a name (lib/keys/named.ts).
--
-- `connection` is which key a row is: '' for an account's first one, a short id
-- for each added beside it. It never changes, so a share or a workflow that runs
-- on one key stays on that key whichever one the account itself uses.
-- `parked`: kept, but not the key the account's own work runs on. Every row there
-- is today is the one in use, so nothing is written for them.

alter table public.user_llm_keys
  add column if not exists connection text not null default '',
  add column if not exists name text,
  add column if not exists parked boolean not null default false;
alter table public.user_llm_keys drop constraint if exists user_llm_keys_pkey;
alter table public.user_llm_keys add constraint user_llm_keys_pkey primary key (user_id, provider, connection);
comment on table public.user_llm_keys is 'A person''s own language-model keys (Claude, OpenAI, Gemini), sealed. One row per account, provider and connection. Service role only.';

alter table public.compute_connections
  add column if not exists connection text not null default '',
  add column if not exists name text,
  add column if not exists parked boolean not null default false;
alter table public.compute_connections drop constraint if exists compute_connections_pkey;
alter table public.compute_connections add constraint compute_connections_pkey primary key (user_id, provider, connection);

-- This one had `connection` already.
alter table public.user_provider_credentials
  add column if not exists name text,
  add column if not exists parked boolean not null default false;

-- A share is of one key. The shares there are today are of the first one.
alter table public.user_key_shares
  add column if not exists connection text not null default '';
alter table public.user_key_shares drop constraint if exists user_key_shares_once;
alter table public.user_key_shares add constraint user_key_shares_once unique (owner_id, provider, connection, user_id);

-- Removing one key ends the shares of that key only.
create or replace function public.user_key_shares_end() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  delete from public.user_key_shares
    where owner_id = old.user_id and provider = old.provider and connection = old.connection;
  return old;
end;
$$;
revoke all on function public.user_key_shares_end() from public, anon, authenticated;

drop trigger if exists user_key_shares_end on public.user_provider_credentials;
create trigger user_key_shares_end after delete on public.user_provider_credentials
  for each row execute function public.user_key_shares_end();

-- Which of the owner's keys a piece of shared work ran on.
alter table public.provider_usage
  add column if not exists key_connection text not null default '';
