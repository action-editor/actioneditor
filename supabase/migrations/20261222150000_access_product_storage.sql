-- A product can add to a search storage balance (lib/store-billing):
--   store_dollars: to the buyer's own search storage on this site, where the
--     site passes its search store's cost on to users;
--   store_site_dollars: to the buyer's hosted search store (lib/store-hosting),
--     for the owner of another site that uses this site's store.
-- Paid once, and bought again as often as wanted, like a credit pack.

alter table public.access_products
  add column if not exists store_dollars numeric(10,2) not null default 0 check (store_dollars >= 0 and store_dollars <= 10000),
  add column if not exists store_site_dollars numeric(10,2) not null default 0 check (store_site_dollars >= 0 and store_site_dollars <= 10000);
