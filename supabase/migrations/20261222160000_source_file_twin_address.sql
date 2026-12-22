-- One file, two addresses.
--
-- A file in HighLevel's media library is listed under two providers: `HighLevel`
-- (the location's own library) and `SharedStorage` ("My Files"), with the same
-- media id as its file id. Each address used to get its own canonical id the
-- first time it was named, so what was made from one (cards, vectors) was not
-- found from the other: "Make searchable by meaning" pressed on the My Files
-- row saved vectors a search of the HighLevel row never read.
--
-- source_file_ids now gives an address nobody has named the canonical id of
-- its twin (the same file id under the other of the two providers) when the
-- twin is named already, with the twin's offset. An address that has records
-- of its own made before it was named (source_file_address_derived) stays a
-- file of its own, as source_file_add_alias treats it. Pairs split before
-- this are left as they are: nothing is moved or backfilled.

create or replace function public.source_file_ids(p_providers text[], p_file_ids text[], p_create boolean default true)
returns table(provider text, provider_file_id text, canonical_id uuid, offset_ms integer)
language plpgsql
set search_path to ''
as $$
#variable_conflict use_column
declare
  v_providers text[];
  v_files text[];
  v_new uuid[];
  v_kept uuid[];
begin
  if p_providers is null or p_file_ids is null then
    return;
  end if;
  if cardinality(p_providers) <> cardinality(p_file_ids) then
    raise exception 'source_file_ids: p_providers and p_file_ids differ in length'
      using errcode = '22023';
  end if;

  if coalesce(p_create, true) then
    -- An address whose twin is named already is that file.
    insert into public.source_file_aliases as a (provider, provider_file_id, canonical_id, offset_ms)
    select w.provider, w.file_id, t.canonical_id, t.offset_ms
      from (
        select distinct u.provider, u.file_id
          from unnest(p_providers, p_file_ids) as u(provider, file_id)
         where u.provider in ('HighLevel', 'SharedStorage') and coalesce(u.file_id, '') <> ''
      ) w
      join public.source_file_aliases t
        on t.provider_file_id = w.file_id
       and t.provider = case w.provider when 'HighLevel' then 'SharedStorage' else 'HighLevel' end
     where not exists (
       select 1 from public.source_file_aliases x
        where x.provider = w.provider and x.provider_file_id = w.file_id
     )
       and not public.source_file_address_derived(w.provider, w.file_id)
    on conflict on constraint source_file_aliases_pkey do nothing;

    select array_agg(w.provider order by w.provider, w.file_id),
           array_agg(w.file_id order by w.provider, w.file_id)
      into v_providers, v_files
      from (
        select distinct u.provider, u.file_id
          from unnest(p_providers, p_file_ids) as u(provider, file_id)
         where coalesce(u.provider, '') <> '' and coalesce(u.file_id, '') <> ''
      ) w
     where not exists (
       select 1 from public.source_file_aliases a
        where a.provider = w.provider and a.provider_file_id = w.file_id
     );

    if v_providers is not null then
      v_new := array(select gen_random_uuid() from generate_series(1, cardinality(v_providers)));
      insert into public.source_files (canonical_id) select unnest(v_new);
      with kept as (
        insert into public.source_file_aliases as a (provider, provider_file_id, canonical_id)
        select t.provider, t.file_id, t.canonical_id
          from unnest(v_providers, v_files, v_new) as t(provider, file_id, canonical_id)
        on conflict on constraint source_file_aliases_pkey do nothing
        returning a.canonical_id
      )
      select array_agg(kept.canonical_id) into v_kept from kept;
      -- An id whose alias lost the race names nothing: it goes.
      delete from public.source_files f
       where f.canonical_id = any (v_new)
         and not (f.canonical_id = any (coalesce(v_kept, '{}'::uuid[])));
    end if;
  end if;

  return query
    select a.provider, a.provider_file_id, a.canonical_id, a.offset_ms
      from public.source_file_aliases a
      join (
        select distinct u.provider, u.file_id
          from unnest(p_providers, p_file_ids) as u(provider, file_id)
      ) w on a.provider = w.provider and a.provider_file_id = w.file_id;
end;
$$;
