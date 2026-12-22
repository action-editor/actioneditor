-- Which accounts hold a file's records in the search store
-- (lib/source/store/holders.ts). Every account has namespaces of its own;
-- a file several people reach is held by each of them separately, from the
-- moment that person indexes it or makes it searchable. A write of the
-- file's records goes to every holder; a person who no longer reaches the
-- file stops holding it and their copy is removed.

create table if not exists public.source_store_holders (
  -- sha256-derived key of the account (lib/source/store/account.ts), not a user id.
  account_key text not null check (account_key ~ '^[0-9a-f]{24}$'),
  canonical_id uuid not null references public.source_files(canonical_id) on delete cascade,
  user_id text not null,
  created_at timestamptz not null default now(),
  primary key (account_key, canonical_id)
);

create index if not exists source_store_holders_file on public.source_store_holders (canonical_id);
create index if not exists source_store_holders_user on public.source_store_holders (user_id);

alter table public.source_store_holders enable row level security;
grant all on table public.source_store_holders to service_role;
