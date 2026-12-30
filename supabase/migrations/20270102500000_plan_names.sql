-- Names a plan page had before it was given another (/plan/<name>, lib/pages/plan-store.ts): each still leads to
-- the page, so a link a client has goes on working, and nobody else can put a page of their own there.
create table if not exists public.plan_old_names (
  name text primary key,
  page_id uuid not null references public.pages(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists plan_old_names_page_idx on public.plan_old_names (page_id);
alter table public.plan_old_names enable row level security;
revoke all on table public.plan_old_names from public, anon, authenticated;
grant all on table public.plan_old_names to service_role;

-- Gives a plan page another name. False when another page has it, or had it before.
create or replace function public.rename_plan(p_page uuid, p_name text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare v_old text;
begin
  select slug into v_old from public.pages where id = p_page and kind = 'promotion' for update;
  if v_old is null or exists (select 1 from public.plan_old_names where name = p_name and page_id <> p_page) then return false; end if;
  if v_old = p_name then return true; end if;
  begin
    update public.pages set slug = p_name, updated_at = now() where id = p_page;
  exception when unique_violation then
    return false;
  end;
  delete from public.plan_old_names where name = p_name;
  insert into public.plan_old_names (name, page_id) values (v_old, p_page) on conflict (name) do nothing;
  update public.page_entries set page_key = p_name where page_id = p_page;
  return true;
end $$;
revoke all on function public.rename_plan(uuid, text) from public, anon, authenticated;
grant execute on function public.rename_plan(uuid, text) to service_role;
