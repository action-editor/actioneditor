-- A site that passes the cost of its search store on to its users
-- (lib/store-billing): each account's balance for search storage, what it
-- keeps, and its use by month. Amounts are millionths of a US dollar, at
-- the prices the site's owner set for users (site setting storeUserRates).
-- The account key is lib/source/store/account.ts's, the same one the
-- account's namespaces are named by.

create table if not exists public.store_user_accounts (
  account_key text primary key check (account_key ~ '^[0-9a-f]{24}$'),
  user_id text not null,
  balance_micros numeric(20,4) not null default 0,
  stored_bytes bigint not null default 0,
  measured_at timestamptz,
  -- Written to since it was measured: measured again before keeping is charged.
  dirty boolean not null default true,
  storage_charged_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists store_user_accounts_user on public.store_user_accounts (user_id);

create table if not exists public.store_user_usage (
  account_key text not null references public.store_user_accounts(account_key) on delete cascade,
  month date not null,
  written_bytes bigint not null default 0,
  billed_written_bytes bigint not null default 0,
  write_requests bigint not null default 0,
  queries bigint not null default 0,
  kept_byte_hours numeric(30,4) not null default 0,
  charged_micros numeric(20,4) not null default 0,
  primary key (account_key, month)
);

create table if not exists public.store_user_ledger (
  id uuid primary key default gen_random_uuid(),
  account_key text not null references public.store_user_accounts(account_key) on delete cascade,
  at timestamptz not null default now(),
  kind text not null check (kind in ('purchase', 'credits', 'grant', 'refund')),
  micros numeric(20,4) not null,
  note text not null default '',
  -- What paid for it (an order id): the same payment is never added twice.
  ref text unique,
  by_user_id text
);

create index if not exists store_user_ledger_account_at on public.store_user_ledger (account_key, at desc);

alter table public.store_user_accounts enable row level security;
alter table public.store_user_usage enable row level security;
alter table public.store_user_ledger enable row level security;

grant all on table public.store_user_accounts to service_role;
grant all on table public.store_user_usage to service_role;
grant all on table public.store_user_ledger to service_role;

-- One request's use by one account: the month's counters and the balance
-- together. p_storage_to moves the keeping clock only if nobody else did.
create or replace function public.store_user_charge(
  p_account text,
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
    update public.store_user_accounts
       set storage_charged_at = p_storage_to
     where account_key = p_account and storage_charged_at = p_storage_from;
    if not found then
      p_kept_byte_hours := 0;
      p_micros := 0;
      if p_written = 0 and p_writes = 0 and p_queries = 0 then
        select balance_micros into v_balance from public.store_user_accounts where account_key = p_account;
        return v_balance;
      end if;
    end if;
  end if;
  insert into public.store_user_usage as u (account_key, month, written_bytes, billed_written_bytes, write_requests, queries, kept_byte_hours, charged_micros)
  values (p_account, p_month, p_written, p_billed, p_writes, p_queries, p_kept_byte_hours, p_micros)
  on conflict (account_key, month) do update
     set written_bytes = u.written_bytes + excluded.written_bytes,
         billed_written_bytes = u.billed_written_bytes + excluded.billed_written_bytes,
         write_requests = u.write_requests + excluded.write_requests,
         queries = u.queries + excluded.queries,
         kept_byte_hours = u.kept_byte_hours + excluded.kept_byte_hours,
         charged_micros = u.charged_micros + excluded.charged_micros;
  update public.store_user_accounts
     set balance_micros = balance_micros - p_micros,
         dirty = dirty or p_writes > 0
   where account_key = p_account
  returning balance_micros into v_balance;
  return v_balance;
end;
$$;

revoke all on function public.store_user_charge(text, date, bigint, bigint, bigint, bigint, numeric, numeric, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.store_user_charge(text, date, bigint, bigint, bigint, bigint, numeric, numeric, timestamptz, timestamptz) to service_role;

-- Money added to an account's search storage balance: ledger and balance
-- together. A ref already in the ledger adds nothing and answers null.
create or replace function public.store_user_add(
  p_account text,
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
    insert into public.store_user_ledger (account_key, kind, micros, note, ref, by_user_id)
    values (p_account, p_kind, p_micros, coalesce(p_note, ''), p_ref, p_by);
  exception
    when unique_violation then return null;
    when foreign_key_violation then return null;
  end;
  update public.store_user_accounts
     set balance_micros = balance_micros + p_micros
   where account_key = p_account
  returning balance_micros into v_balance;
  return v_balance;
end;
$$;

revoke all on function public.store_user_add(text, text, numeric, text, text, text) from public, anon, authenticated;
grant execute on function public.store_user_add(text, text, numeric, text, text, text) to service_role;
