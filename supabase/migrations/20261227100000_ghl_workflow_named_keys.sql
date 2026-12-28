-- Named keys for HighLevel workflows (integrations/highlevel-workflows).
--
-- An agency or a location had one connection per provider: its default, which a
-- step on Automatic uses. It may now also keep any number of named keys
-- ("Client A", "Marketing") that a step chooses by name. key_id is the
-- reference a step holds: it stays the same when the key is replaced or
-- renamed. The default connection has an empty key_id, so every row from
-- before this migration keeps its meaning.

alter table public.ghl_workflow_backends
  add column if not exists key_id text not null default '',
  add column if not exists key_name text;

alter table public.ghl_workflow_backends
  drop constraint if exists ghl_workflow_backends_key_check;
alter table public.ghl_workflow_backends
  add constraint ghl_workflow_backends_key_check check (
    (key_id = '' and key_name is null)
    or (
      key_id ~ '^[a-z0-9]{10}$'
      and key_name is not null
      and char_length(key_name) between 1 and 40
      and provider in ('anthropic', 'openai', 'gemini', 'huggingface')
    )
  );

drop index if exists public.ghl_workflow_backends_scope;
create unique index ghl_workflow_backends_scope
  on public.ghl_workflow_backends (coalesce(company_id, ''), coalesce(location_id, ''), provider, key_id);

create unique index if not exists ghl_workflow_backends_key_name
  on public.ghl_workflow_backends (coalesce(company_id, ''), coalesce(location_id, ''), provider, lower(key_name))
  where key_id <> '';
