-- When Apify was last asked for an account's posts, whether or not it gave any: the ones never asked
-- for go first, and one it cannot read does not take a place each time.
alter table public.industry_accounts add column if not exists posts_read_at timestamptz;

update public.industry_accounts a
  set posts_read_at = p.read_at
  from (select account_id, max(read_at) as read_at from public.industry_posts where via <> 'web' group by account_id) p
  where p.account_id = a.id and a.posts_read_at is null;
