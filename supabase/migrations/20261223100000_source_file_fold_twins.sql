-- One file, two addresses: the pairs split before 20261222160000.
--
-- A file in HighLevel's media library is listed as `HighLevel` and as
-- `SharedStorage` ("My Files") with the same file id. Since 20261222160000 a
-- new address takes its twin's canonical id; pairs named before that kept one
-- id each. This folds, once, the pairs that the same rule would have joined:
-- the side that is the only address of its file, is no part split off
-- another, and has no records made from it (source_file_has_derived) takes
-- the other side's canonical id and offset, and its own empty file goes.
-- When neither side has records, the SharedStorage side joins the HighLevel
-- one. A pair where both sides have records of their own stays two files, as
-- source_file_add_alias leaves it ('derived'): nothing made is moved or
-- removed (lib/cards/search-address.ts works at the address a search reads).
--
-- Who holds a folded file in the search store (source_store_holders) is
-- carried to the file it joined. Runs once, here; nothing repeats it.

do $$
declare
  r record;
  v_folded integer := 0;
begin
  for r in
    select a.provider, a.provider_file_id, a.canonical_id as other, t.canonical_id as target, t.offset_ms
      from public.source_file_aliases a
      join public.source_file_aliases t
        on t.provider_file_id = a.provider_file_id
       and t.provider = case a.provider when 'HighLevel' then 'SharedStorage' else 'HighLevel' end
     where a.provider in ('HighLevel', 'SharedStorage')
       and a.canonical_id <> t.canonical_id
       and not public.source_file_has_derived(a.canonical_id)
       and (a.provider = 'SharedStorage' or public.source_file_has_derived(t.canonical_id))
       and not exists (
         select 1 from public.source_file_aliases x
          where x.canonical_id = a.canonical_id
            and not (x.provider = a.provider and x.provider_file_id = a.provider_file_id)
       )
       and not exists (
         select 1 from public.source_files f
          where f.canonical_id = a.canonical_id and f.split_from is not null
       )
       and not exists (
         select 1 from public.source_files f where f.split_from = a.canonical_id
       )
  loop
    insert into public.source_store_holders (account_key, canonical_id, user_id)
    select h.account_key, r.target, h.user_id
      from public.source_store_holders h
     where h.canonical_id = r.other
    on conflict do nothing;
    update public.source_file_aliases a
       set canonical_id = r.target, offset_ms = r.offset_ms
     where a.provider = r.provider and a.provider_file_id = r.provider_file_id
       and a.canonical_id = r.other;
    -- Its holders rows go with it (on delete cascade).
    delete from public.source_files f where f.canonical_id = r.other;
    v_folded := v_folded + 1;
  end loop;
  raise notice 'source_file_fold_twins: % address(es) joined their twin''s file', v_folded;
end;
$$;
