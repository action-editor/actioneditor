-- Search storage charges were recorded as 0 (found live 2026-12-23).
--
-- store_user_charge and store_site_charge move the keeping clock only when
-- it still reads what the caller read (storage_charged_at = p_storage_from).
-- The column holds microseconds (default now()); the caller is JavaScript and
-- sends milliseconds, so a clock set by now() never matched. Every charge
-- then took the "someone else charged this stretch" branch, which set the
-- whole charge to 0: searches and writes were counted and never paid for,
-- and the clock never moved.
--
-- Now: the clock is compared to the millisecond, and when another request
-- did charge the stretch only the keeping part (p_keeping_micros) is left
-- out; the searches and writes of the request are still charged.
-- p_keeping_micros defaults to 0, so a caller from before this change still
-- works.

drop function if exists public.store_user_charge(text, date, bigint, bigint, bigint, bigint, numeric, numeric, timestamptz, timestamptz);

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
  p_storage_to timestamptz default null,
  p_keeping_micros numeric default 0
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
     where account_key = p_account
       and date_trunc('milliseconds', storage_charged_at) = date_trunc('milliseconds', p_storage_from);
    if not found then
      -- Another request charged this stretch of keeping: charge only the rest.
      p_kept_byte_hours := 0;
      p_micros := greatest(0, p_micros - coalesce(p_keeping_micros, 0));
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

revoke all on function public.store_user_charge(text, date, bigint, bigint, bigint, bigint, numeric, numeric, timestamptz, timestamptz, numeric) from public, anon, authenticated;
grant execute on function public.store_user_charge(text, date, bigint, bigint, bigint, bigint, numeric, numeric, timestamptz, timestamptz, numeric) to service_role;

drop function if exists public.store_site_charge(uuid, date, bigint, bigint, bigint, bigint, numeric, numeric, timestamptz, timestamptz);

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
  p_storage_to timestamptz default null,
  p_keeping_micros numeric default 0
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
     where id = p_site
       and date_trunc('milliseconds', storage_charged_at) = date_trunc('milliseconds', p_storage_from);
    if not found then
      -- Another request charged this stretch of keeping: charge only the rest.
      p_kept_byte_hours := 0;
      p_micros := greatest(0, p_micros - coalesce(p_keeping_micros, 0));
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

revoke all on function public.store_site_charge(uuid, date, bigint, bigint, bigint, bigint, numeric, numeric, timestamptz, timestamptz, numeric) from public, anon, authenticated;
grant execute on function public.store_site_charge(uuid, date, bigint, bigint, bigint, bigint, numeric, numeric, timestamptz, timestamptz, numeric) to service_role;
