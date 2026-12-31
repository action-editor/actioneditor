-- Which plan page (/plan/<name>) somebody came from to buy one of the site's products, so a plan can tell that
-- its reader has bought (lib/pages/plan-sales.ts). The purchase itself is an ordinary payment row; whether it
-- still holds is read from that one, so a refund or an ended month counts at once.
create table if not exists public.plan_sales (
  id uuid primary key default gen_random_uuid(),
  page_id uuid not null references public.pages(id) on delete cascade,
  product_id uuid not null references public.access_products(id) on delete cascade,
  -- Who opened the checkout. Empty on a wish to move up from somebody without an account.
  user_id uuid references public.users(id) on delete cascade,
  -- They pay for one already and ask to move up to this one: nothing was bought.
  wish boolean not null default false,
  asked_at timestamptz not null default now(),
  check (wish or user_id is not null)
);
create index if not exists plan_sales_page_idx on public.plan_sales (page_id);
create index if not exists plan_sales_user_idx on public.plan_sales (user_id, product_id, asked_at desc);

alter table public.plan_sales enable row level security;
revoke all on table public.plan_sales from public, anon, authenticated;
grant all on table public.plan_sales to service_role;

-- What somebody reads once they bought it: a few words, and a link with the words on it, such as where to book
-- a call: { text, link, label } (lib/payments/purchase-email.ts).
alter table public.access_products add column if not exists after_purchase jsonb;
