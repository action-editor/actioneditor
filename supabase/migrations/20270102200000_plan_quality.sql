-- An idea about something that passes, such as a new law or a season, has a last day to film it (lib/business/plan.ts filmBy).
alter table public.content_ideas add column if not exists film_by date;

-- As in 20261228210000_content_plans.sql, with that day.
create or replace function public.save_content_plan(p_user uuid, p_started timestamptz, p_plan jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare v_now timestamptz := now();
begin
  update public.content_plans set summary = p_plan->>'summary', audience = p_plan->>'audience', made_at = v_now, started_at = null
    where user_id = p_user and started_at = p_started;
  if not found then return false; end if;
  delete from public.content_reviews where user_id = p_user;
  delete from public.content_watch where user_id = p_user;
  delete from public.content_rules where user_id = p_user;
  insert into public.content_reviews (user_id, url, position, read, there, works, fix)
    select p_user, r->>'url', n, (r->>'read')::boolean, r->>'there', r->>'works', r->>'fix'
    from jsonb_array_elements(p_plan->'reviews') with ordinality as t(r, n) on conflict do nothing;
  insert into public.content_watch (user_id, account_id, position, why)
    select p_user, (w->>'account_id')::uuid, n, w->>'why'
    from jsonb_array_elements(p_plan->'watch') with ordinality as t(w, n)
    where exists (select 1 from public.industry_accounts a where a.id = (w->>'account_id')::uuid) on conflict do nothing;
  insert into public.content_rules (user_id, position, rule, source_url)
    select p_user, n, r->>'rule', r->>'source_url' from jsonb_array_elements(p_plan->'rules') with ordinality as t(r, n);
  insert into public.content_ideas (user_id, opening, style, format, platform, why, source_url, film_by, industry, made_at, position)
    select p_user, i->>'opening', i->>'style', i->>'format', i->>'platform', i->>'why', i->>'source_url', nullif(i->>'film_by', '')::date, p_plan->>'industry', v_now, n
    from jsonb_array_elements(p_plan->'ideas') with ordinality as t(i, n) on conflict do nothing;
  return true;
end $$;
revoke all on function public.save_content_plan(uuid, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.save_content_plan(uuid, timestamptz, jsonb) to service_role;

-- An account whose posts were asked for and that has no newest post is not offered to learn from (lib/business/plan-store.ts).
-- One read before that day was kept with it has posts here.
update public.industry_accounts a set last_post_on = p.newest
  from (select account_id, (max(posted_at) at time zone 'utc')::date as newest from public.industry_posts where via <> 'web' and posted_at is not null group by account_id) p
  where p.account_id = a.id and a.last_post_on is null;
