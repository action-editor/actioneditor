-- Paid runs priced by the minute, and shared out among several accounts (supabase/migrations: paid_accounts).
-- Run by run.sh. Each check names the case, what came and what is right, and the first wrong one stops the run.

create function pg_temp.want(label text, got text, want text) returns void language plpgsql as $$
begin
  if got is distinct from want then raise exception '%: % (wanted %)', label, coalesce(got, 'null'), coalesce(want, 'null'); end if;
end $$;
\set A '\'00000000-0000-0000-0000-00000000000a\''
\set B '\'00000000-0000-0000-0000-00000000000b\''
\set C '\'00000000-0000-0000-0000-00000000000c\''
\set J '\'00000000-0000-0000-0000-0000000000ff\''

create function pg_temp.hold(p_id uuid, k text default null, unit bigint default 2000000, a_minute bigint default 100000, a_least bigint default 50000, account text default 'clore', writer text default null)
returns text language sql as $$
  select granted || ' ' || why || ' ' || coalesce(case when held = p_id then 'own' else held::text end, '-') || ' ' || coalesce(job::text, '-')
    from public.hold_workflow_run(p_id, 'co1', 'loc1', null, 'render_template', true, false, unit, 1, 'meter1', k, 50000000, 100, 20, a_minute, a_least, account, writer)
$$;
create function pg_temp.kept(p_id uuid) returns text language sql as $$
  select status||' '||unit_micros||' '||coalesce(minute_micros::text, '-')||' '||coalesce(least_micros::text, '-')||' '||coalesce(machine_on, '-')||' '||coalesce(ai_on, '-') from public.paid_runs where id = p_id
$$;

-- ── A hold with a price by the minute, and the accounts that run and write it ───────────────────────
delete from public.paid_runs; delete from public.ghl_workflow_paid;
select pg_temp.want('no agency has turned it on', pg_temp.hold(:A), 'false off - -');
insert into public.ghl_workflow_paid(company_id, allowed, cap_micros) values ('co1', true, 5000000);
select pg_temp.want('held', pg_temp.hold(:A, 'k1'), 'true ok own -');
select pg_temp.want('with its price a minute, its least, and its machine''s account', pg_temp.kept(:A), 'held 2000000 100000 50000 clore -');
select pg_temp.want('asked again under its id, with other prices since', pg_temp.hold(:A, 'k1', 3000000, 200000, 60000, 'huggingface', 'openai:k1'), 'true ok own -');
select pg_temp.want('what is written with it, not what is put aside', pg_temp.kept(:A), 'held 2000000 200000 60000 huggingface openai:k1');
update public.paid_runs set job_id = :J where id = :A;
select pg_temp.want('the same call under another id', pg_temp.hold(:B, 'k1', 2000000, 1, 1, 'x', 'x'), 'true repeat 00000000-0000-0000-0000-00000000000a 00000000-0000-0000-0000-0000000000ff');
select pg_temp.want('leaves the first one as it is', pg_temp.kept(:A), 'held 2000000 200000 60000 huggingface openai:k1');
select pg_temp.want('and once it has a job nothing changes it', pg_temp.hold(:A, 'k1', 2000000, 1, 1, 'x', 'x') || ' ' || pg_temp.kept(:A), 'true ok own 00000000-0000-0000-0000-0000000000ff held 2000000 200000 60000 huggingface openai:k1');
select pg_temp.want('the most counts in the month', pg_temp.hold(:C, 'k2', 3000001), 'false cap - -');
select pg_temp.want('one price, and no machine of ours', pg_temp.hold(:B, 'k3', 100000, null, null, null, 'anthropic') || ' ' || pg_temp.kept(:B), 'true ok own - held 100000 - - - anthropic');

-- ── What each account has to do ─────────────────────────────────────────────
create function pg_temp.load() returns text language sql as $$
  select string_agg(account||' '||open||' '||runs, ', ' order by account collate "C") from public.paid_account_load()
$$;
delete from public.paid_runs;
select pg_temp.want('no runs', pg_temp.load(), null);
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,ran,machine_on,ai_on,created_at) values
  (gen_random_uuid(),'co1','loc1','x',true,true,1,'held',false,'clore','openai:k1',now()),
  (gen_random_uuid(),'co1','loc1','x',true,false,1,'held',false,'clore',null,now()),
  (gen_random_uuid(),'co1','loc1','x',true,false,1,'charged',true,'huggingface:k2',null,now()),
  (gen_random_uuid(),'co1','loc1','x',true,false,1,'released',true,'huggingface:k2',null,now()),
  (gen_random_uuid(),'co1','loc1','x',true,false,1,'released',false,'huggingface:k2',null,now()),
  (gen_random_uuid(),'co1','loc1','x',true,false,1,'charged',true,'huggingface',null,date_trunc('month', now() at time zone 'utc') at time zone 'utc' - interval '1 second'),
  (gen_random_uuid(),'co1','loc1','x',true,false,1,'held',false,'huggingface:old',null,date_trunc('month', now() at time zone 'utc') at time zone 'utc' - interval '1 second');
insert into public.paid_runs(id,way,payer,action,machine,ai,call_key,unit_micros,status,ai_on) values (gen_random_uuid(),'x402','w1','translate',false,true,'p1',1,'held','openai:k1');
select pg_temp.want('open runs of a machine''s account, and this month''s of any', pg_temp.load(), 'clore 2 2, huggingface:k2 0 2, huggingface:old 1 0, openai:k1 0 2');
-- Those there now: the first Clore account took the place of one that was removed a moment ago, the others are older than the month.
create function pg_temp.connected(p text, k text, at timestamptz, company text default 'house') returns void language sql as $$
  insert into public.ghl_workflow_backends(company_id, provider, secret_sealed, key_id, key_name, created_at) values (company, p, 's', k, nullif(k, ''), at)
$$;
select pg_temp.connected('clore', '', now() + interval '1 second'), pg_temp.connected('openai', 'k123456789', now() + interval '1 second'),
       pg_temp.connected('huggingface', 'k222222222', now() - interval '40 days'), pg_temp.connected('huggingface', '', now() + interval '1 second', 'co1');
update public.paid_runs set machine_on = 'huggingface:k222222222' where machine_on = 'huggingface:k2';
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,machine_on) values (gen_random_uuid(),'co1','loc1','x',true,false,1,'held','huggingface');
select pg_temp.want('a removed account''s runs do not count for the next of its name, but its open ones wait for that one', pg_temp.load(),
  'clore 2 0, huggingface 1 1, huggingface:k222222222 0 2, huggingface:old 1 0, openai:k1 0 2');
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,machine_on,created_at) values (gen_random_uuid(),'co1','loc1','x',true,false,1,'held','clore',now() + interval '2 seconds');
select pg_temp.want('those it took itself do', pg_temp.load(), 'clore 3 1, huggingface 1 1, huggingface:k222222222 0 2, huggingface:old 1 0, openai:k1 0 2');

-- ── What may not be ─────────────────────────────────────────────────────────
do $$ begin insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,minute_micros) values (gen_random_uuid(),'co1','loc1','a',true,false,10,1); raise exception 'a price by the minute without its least' using errcode = 'P0002'; exception when check_violation then null; end $$;
do $$ begin insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,least_micros) values (gen_random_uuid(),'co1','loc1','a',true,false,10,1); raise exception 'a least without a price by the minute' using errcode = 'P0002'; exception when check_violation then null; end $$;
do $$ begin insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,minute_micros,least_micros) values (gen_random_uuid(),'co1','loc1','a',true,false,10,1,11); raise exception 'a least above the most' using errcode = 'P0002'; exception when check_violation then null; end $$;
do $$ begin insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,seconds) values (gen_random_uuid(),'co1','loc1','a',true,false,10,0); raise exception 'a length of nothing' using errcode = 'P0002'; exception when check_violation then null; end $$;

-- Another Clore account is this site's alone; further keys elsewhere have a name, as before.
delete from public.ghl_workflow_backends;
create function pg_temp.another(company text, location text, p text, k text, named text) returns text language plpgsql as $$
begin
  insert into public.ghl_workflow_backends(company_id, location_id, provider, secret_sealed, key_id, key_name) values (company, location, p, 's', k, named);
  return 'kept';
exception when check_violation then return 'refused'; when unique_violation then return 'there already';
end $$;
select pg_temp.want('this site''s first Clore account', pg_temp.another('house', null, 'clore', '', null), 'kept');
select pg_temp.want('its second', pg_temp.another('house', null, 'clore', 'k123456789', 'Second'), 'kept');
select pg_temp.want('a third of the same name', pg_temp.another('house', null, 'clore', 'k987654321', 'second'), 'there already');
select pg_temp.want('one without a name', pg_temp.another('house', null, 'clore', 'k987654321', null), 'refused');
select pg_temp.want('a second SaladCloud', pg_temp.another('house', null, 'salad', 'k123456789', 'Second'), 'refused');
select pg_temp.want('a second Hugging Face', pg_temp.another('house', null, 'huggingface', 'k123456789', 'Second'), 'kept');
select pg_temp.want('an agency''s second Clore', pg_temp.another('co1', null, 'clore', 'k123456789', 'Second'), 'refused');
select pg_temp.want('a location''s', pg_temp.another(null, 'loc1', 'clore', 'k123456789', 'Second'), 'refused');
select pg_temp.want('an agency''s named AI key', pg_temp.another('co1', null, 'openai', 'k123456789', 'Second'), 'kept');
select pg_temp.want('and a location''s', pg_temp.another(null, 'loc1', 'openai', 'k123456789', 'Second'), 'kept');

-- The other checks start with none.
delete from public.paid_runs; delete from public.ghl_workflow_paid; delete from public.ghl_workflow_backends;

-- Only this site's server may call either.
select pg_temp.want('a function anybody may call', string_agg(distinct p.oid::regprocedure::text, ', '), null) from pg_proc p, unnest(array['anon', 'authenticated']) who
 where p.pronamespace = 'public'::regnamespace and p.proname in ('hold_workflow_run', 'paid_account_load') and has_function_privilege(who, p.oid, 'execute');
select pg_temp.want('the server may', count(*)::text, '2') from pg_proc p
 where p.pronamespace = 'public'::regnamespace and p.proname in ('hold_workflow_run', 'paid_account_load') and has_function_privilege('service_role', p.oid, 'execute');
