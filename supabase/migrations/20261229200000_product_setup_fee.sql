-- Paid once with the first month of a monthly product shown on client plans. 0: none.
alter table public.access_products add column if not exists setup_fee numeric(10,2) not null default 0 check (setup_fee >= 0);
