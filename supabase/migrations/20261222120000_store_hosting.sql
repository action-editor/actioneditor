-- The hosted search store (lib/store-hosting): another install uses this
-- site's turbopuffer through /api/store-gateway with a key of its own, in
-- namespaces of its own, and pays for what it writes, keeps and searches from
-- a prepaid balance. Amounts are millionths of a US dollar ("micros"), kept
-- with four decimals because one store request costs a few of them.

create table if not exists public.store_sites (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  origin text not null default '',
  -- The account here that owns the site's balance (users.id), when one does.
  owner_user_id text,
  -- sha256 of the site's key; the key itself is shown once and never stored.
  key_hash text not null unique,
  key_prefix text not null,
  balance_micros numeric(20,4) not null default 0,
  -- What the site keeps in the store, as last measured, and when.
  stored_bytes bigint not null default 0,
  stored_at timestamptz,
  -- Keeping is charged for the time since this moment, at stored_bytes.
  storage_charged_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table if not exists public.store_site_usage (
  site_id uuid not null references public.store_sites(id) on delete cascade,
  -- The first day of the month the use fell in (UTC).
  month date not null,
  written_bytes bigint not null default 0,
  billed_written_bytes bigint not null default 0,
  write_requests bigint not null default 0,
  queries bigint not null default 0,
  kept_byte_hours numeric(30,4) not null default 0,
  charged_micros numeric(20,4) not null default 0,
  primary key (site_id, month)
);

create table if not exists public.store_site_ledger (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references public.store_sites(id) on delete cascade,
  at timestamptz not null default now(),
  kind text not null check (kind in ('topup', 'grant', 'refund')),
  micros numeric(20,4) not null,
  note text not null default '',
  -- What paid for it (an order id): the same payment is never added twice.
  ref text unique,
  by_user_id text
);

create index if not exists store_site_ledger_site_at on public.store_site_ledger (site_id, at desc);

alter table public.store_sites enable row level security;
alter table public.store_site_usage enable row level security;
alter table public.store_site_ledger enable row level security;

grant all on table public.store_sites to service_role;
grant all on table public.store_site_usage to service_role;
grant all on table public.store_site_ledger to service_role;

-- One request's use, in one statement each: the month's counters and the
-- balance move together, so two requests at once never lose a charge.
-- p_storage_to moves the keeping clock forward only when the caller charged
-- for keeping up to that moment, and only if nobody else already did.
create or replace function public.store_site_charge(
  p_site uuid,
  p_month date,
  p_written bigint,
  p_billed bigint,
  p_writes bigint,
  p_queries bigint,
  p_kept_byte_hours numeric,
  p_micros numeric,
  p_storage_from timestamptz default null,
  p_storage_to timestamptz default null
) returns numeric
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_balance numeric;
begin
  if p_storage_to is not null then
    update public.store_sites
       set storage_charged_at = p_storage_to
     where id = p_site and storage_charged_at = p_storage_from;
    if not found then
      -- Another request charged this stretch of keeping: charge only the rest.
      p_kept_byte_hours := 0;
      p_micros := 0;
      if p_written = 0 and p_writes = 0 and p_queries = 0 then
        select balance_micros into v_balance from public.store_sites where id = p_site;
        return v_balance;
      end if;
    end if;
  end if;
  insert into public.store_site_usage as u (site_id, month, written_bytes, billed_written_bytes, write_requests, queries, kept_byte_hours, charged_micros)
  values (p_site, p_month, p_written, p_billed, p_writes, p_queries, p_kept_byte_hours, p_micros)
  on conflict (site_id, month) do update
     set written_bytes = u.written_bytes + excluded.written_bytes,
         billed_written_bytes = u.billed_written_bytes + excluded.billed_written_bytes,
         write_requests = u.write_requests + excluded.write_requests,
         queries = u.queries + excluded.queries,
         kept_byte_hours = u.kept_byte_hours + excluded.kept_byte_hours,
         charged_micros = u.charged_micros + excluded.charged_micros;
  update public.store_sites
     set balance_micros = balance_micros - p_micros
   where id = p_site
  returning balance_micros into v_balance;
  return v_balance;
end;
$$;

revoke all on function public.store_site_charge(uuid, date, bigint, bigint, bigint, bigint, numeric, numeric, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.store_site_charge(uuid, date, bigint, bigint, bigint, bigint, numeric, numeric, timestamptz, timestamptz) to service_role;

-- Money added to a site's balance: the ledger row and the balance together.
-- A ref already in the ledger adds nothing and answers null.
create or replace function public.store_site_add(
  p_site uuid,
  p_kind text,
  p_micros numeric,
  p_note text,
  p_ref text,
  p_by text
) returns numeric
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_balance numeric;
begin
  begin
    insert into public.store_site_ledger (site_id, kind, micros, note, ref, by_user_id)
    values (p_site, p_kind, p_micros, coalesce(p_note, ''), p_ref, p_by);
  exception
    when unique_violation then return null;
    when foreign_key_violation then return null;
  end;
  update public.store_sites
     set balance_micros = balance_micros + p_micros
   where id = p_site
  returning balance_micros into v_balance;
  if v_balance is null then
    raise exception 'no such site';
  end if;
  return v_balance;
end;
$$;

revoke all on function public.store_site_add(uuid, text, numeric, text, text, text) from public, anon, authenticated;
grant execute on function public.store_site_add(uuid, text, numeric, text, text, text) to service_role;

-- What each account of a hosted site keeps (the site's namespaces are named
-- a<account key>-<name>, lib/source/store/account.ts): a search is charged on
-- the size of the account it runs in, and the site's keeping on their sum.
-- `dirty`: written to since it was measured, so measured again before the
-- next keeping charge.
create table if not exists public.store_site_accounts (
  site_id uuid not null references public.store_sites(id) on delete cascade,
  account_key text not null check (account_key ~ '^[0-9a-f]{24}$'),
  stored_bytes bigint not null default 0,
  measured_at timestamptz,
  dirty boolean not null default true,
  primary key (site_id, account_key)
);

create index if not exists store_site_accounts_dirty on public.store_site_accounts (site_id) where dirty;

alter table public.store_site_accounts enable row level security;
grant all on table public.store_site_accounts to service_role;
