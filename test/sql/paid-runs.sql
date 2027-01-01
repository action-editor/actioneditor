-- Paid runs (supabase/migrations: paid_runs): what the database functions that keep the money rules answer and write.
-- Run by run.sh. Each check names the case, what came and what is right, and the first wrong one stops the run.

create function pg_temp.want(label text, got text, want text) returns void language plpgsql as $$
begin
  if got is distinct from want then raise exception '%: % (wanted %)', label, coalesce(got, 'null'), coalesce(want, 'null'); end if;
end $$;
\set A '\'00000000-0000-0000-0000-00000000000a\''
\set B '\'00000000-0000-0000-0000-00000000000b\''
\set C '\'00000000-0000-0000-0000-00000000000c\''
\set D '\'00000000-0000-0000-0000-00000000000d\''
\set J '\'00000000-0000-0000-0000-0000000000ff\''

-- ── A workflow step's hold ──────────────────────────────────────────────────

create function pg_temp.hold(p_id uuid, co text, loc text, unit bigint default 100000, units int default 1, k text default null, unpaid bigint default 50000000)
returns text language sql as $$
  select granted || ' ' || why || ' ' || coalesce(case when held = p_id then 'own' else held::text end, '-') || ' ' || coalesce(job::text, '-')
    from public.hold_workflow_charge(p_id, co, loc, null, 'render_template', true, false, unit, units, 'meter1', k, unpaid, 100, 20)
$$;
select pg_temp.want('agency with no row', pg_temp.hold(:A,'co1','loc1'), 'false off - -');
insert into public.ghl_workflow_paid(company_id, allowed, cap_micros) values ('co1', false, 1000000);
select pg_temp.want('agency row off', pg_temp.hold(:A,'co1','loc1'), 'false off - -');
insert into public.ghl_workflow_paid(company_id, location_id, allowed) values ('co1','loc1', true);
select pg_temp.want('agency off, this location on', pg_temp.hold(:A,'co1','loc1'), 'true ok own -');
select pg_temp.want('agency off, other location', pg_temp.hold(:B,'co1','loc2'), 'false off - -');
update public.ghl_workflow_paid set allowed = true where location_id = '';
update public.ghl_workflow_paid set allowed = false where location_id = 'loc1';
select pg_temp.want('agency on, this location off', pg_temp.hold(:B,'co1','loc1'), 'false off - -');
select pg_temp.want('the held one asked again though off now', pg_temp.hold(:A,'co1','loc1'), 'true ok own -');
delete from public.ghl_workflow_paid where location_id = 'loc1';
update public.paid_runs set status = 'released' where id = :A;
select pg_temp.want('same id after it was let go', pg_temp.hold(:A,'co1','loc1'), 'false ended own -');

-- The same call twice.
select pg_temp.want('call k1', pg_temp.hold(:B,'co1','loc1',100000,1,'k1'), 'true ok own -');
select pg_temp.want('call k1 again, no job yet', pg_temp.hold(:C,'co1','loc1',100000,1,'k1'), 'true repeat 00000000-0000-0000-0000-00000000000b -');
update public.paid_runs set job_id = :J, created_at = now() - interval '3 hours' where id = :B;
select pg_temp.want('call k1 again, its job runs for 3 hours', pg_temp.hold(:C,'co1','loc1',100000,1,'k1'), 'true repeat 00000000-0000-0000-0000-00000000000b 00000000-0000-0000-0000-0000000000ff');
select pg_temp.want('call k1 at another location', left(pg_temp.hold(gen_random_uuid(),'co1','loc2',100000,1,'k1'),7), 'true ok');
update public.paid_runs set status = 'charged' where id = :B;
select pg_temp.want('call k1 after it was charged 3 hours ago', pg_temp.hold(:C,'co1','loc1',100000,1,'k1'), 'true ok own -');
update public.paid_runs set status = 'charged' where id = :C;
select pg_temp.want('call k1 just charged', pg_temp.hold(gen_random_uuid(),'co1','loc1',100000,1,'k1'), 'true repeat 00000000-0000-0000-0000-00000000000c -');
update public.paid_runs set status = 'released' where id = :C;
select pg_temp.want('call k1 just let go', pg_temp.hold(:D,'co1','loc1',100000,1,'k1'), 'true ok own -');

-- Something is owed: refused, and its next try is brought forward.
delete from public.paid_runs;
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,next_try_at,sent_at) values (:A,'co1','loc1','x',true,false,100000,'owed', now() + interval '20 hours', now() - interval '1 hour');
select pg_temp.want('something owed', pg_temp.hold(:B,'co1','loc1'), 'false owed - -');
select pg_temp.want('its next try is now', (next_try_at <= now())::text, 'true') from public.paid_runs where id = :A;
update public.paid_runs set next_try_at = now() + interval '20 hours', sent_at = now() - interval '4 minutes' where id = :A;
select pg_temp.want('owed, just tried', pg_temp.hold(:B,'co1','loc1'), 'false owed - -');
select pg_temp.want('its next try is in 6 minutes', round(extract(epoch from next_try_at - now())/60)::text, '6') from public.paid_runs where id = :A;
select pg_temp.want('another location is not stopped by it', left(pg_temp.hold(gen_random_uuid(),'co1','loc2'),7), 'true ok');

-- The monthly cap: runs of this month that are not let go or given back.
delete from public.paid_runs;
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,units,status,created_at) values
 (gen_random_uuid(),'co1','loc2','x',true,false,100000,8,'charged', now()),
 (gen_random_uuid(),'co1','loc2','x',true,false,100000,50,'charged', date_trunc('month', now() at time zone 'utc') at time zone 'utc' - interval '1 second'),
 (gen_random_uuid(),'co1','loc2','x',true,false,100000,9,'refunded', now()),
 (gen_random_uuid(),'co1','loc2','x',true,false,100000,9,'released', now());
select pg_temp.want('0.80 used of 1.00, 0.30 more', pg_temp.hold(:A,'co1','loc1',100000,3), 'false cap - -');
select pg_temp.want('0.80 used of 1.00, 0.20 more', pg_temp.hold(:A,'co1','loc1',100000,2), 'true ok own -');
select pg_temp.want('full', pg_temp.hold(:B,'co1','loc1',1,1), 'false cap - -');

-- What the agency has not paid yet.
update public.ghl_workflow_paid set cap_micros = 900000000;
select pg_temp.want('unpaid limit', pg_temp.hold(:B,'co1','loc1',100000,1,null,250000), 'false unpaid - -');
select pg_temp.want('just inside the unpaid limit', pg_temp.hold(:B,'co1','loc1',50000,1,null,250000), 'true ok own -');
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status) values (gen_random_uuid(),'co2','loc9','x',true,false,900000,'owed');
select pg_temp.want('what another agency has not paid', pg_temp.hold(:C,'co1','loc1',50000,1,null,300000), 'true ok own -');

-- A run that is about to be charged counts for both limits.
delete from public.paid_runs;
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status) select gen_random_uuid(),'co1','loc2','x',true,false,100000,s from unnest(array['held','due','sending']) s;
select pg_temp.want('0.30 not paid yet', pg_temp.hold(:A,'co1','loc1',100000,1,null,350000), 'false unpaid - -');
update public.ghl_workflow_paid set cap_micros = 350000;
select pg_temp.want('0.30 of the month''s 0.35', pg_temp.hold(:A,'co1','loc1'), 'false cap - -');
update public.ghl_workflow_paid set cap_micros = 900000000;

-- Runs that wait.
delete from public.paid_runs;
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status) select gen_random_uuid(),'co1','loc1','x',true,false,1,'held' from generate_series(1,100);
select pg_temp.want('100 waiting', pg_temp.hold(:B,'co1','loc1'), 'false busy - -');
select pg_temp.want('100 waiting elsewhere', pg_temp.hold(:B,'co1','loc2'), 'true ok own -');

-- Runs that cost something and gave nothing.
delete from public.paid_runs;
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,ran) select gen_random_uuid(),'co1','loc1','x',true,false,1,'released',true from generate_series(1,20);
select pg_temp.want('20 failed today', pg_temp.hold(:B,'co1','loc1'), 'false failing - -');
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status) select gen_random_uuid(),'co1','loc1','x',true,false,1,'charged' from generate_series(1,21);
select pg_temp.want('20 failed, 21 finished', pg_temp.hold(:B,'co1','loc1'), 'true ok own -');
select pg_temp.want('what is kept of a step''s run', concat_ws(' ', machine, ai, meter_id, unit_micros, units), 't f meter1 100000 1') from public.paid_runs where id = :B;
delete from public.paid_runs where status <> 'released';
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status) select gen_random_uuid(),'co1','loc1','x',true,false,1,s from unnest(array['due','sending','charged']) s, generate_series(1,7);
select pg_temp.want('20 failed, 21 finished of which 7 are charged', pg_temp.hold(:B,'co1','loc1'), 'true ok own -');
delete from public.paid_runs where status <> 'released';
update public.paid_runs set created_at = now() - interval '25 hours';
select pg_temp.want('20 failed the day before', pg_temp.hold(:B,'co1','loc1'), 'true ok own -');
delete from public.paid_runs where id = :B;
update public.paid_runs set created_at = now();
update public.paid_runs set ran = false;
select pg_temp.want('20 let go that never ran', pg_temp.hold(:B,'co1','loc1'), 'true ok own -');

-- ── Questions to the AI ─────────────────────────────────────────────────────
select pg_temp.want('ask', public.begin_paid_ai_call(:B, 1000, 3, 5000, 800, 2)::text, 'true');
select pg_temp.want('ask, two open', public.begin_paid_ai_call(:B, 1000, 3, 5000, 800, 2)::text, 'true');
select pg_temp.want('a third at once', public.begin_paid_ai_call(:B, 1000, 3, 5000, 800, 2)::text, null);
select public.end_paid_ai_call(:B, 300, 0);
select pg_temp.want('one was answered', public.begin_paid_ai_call(:B, 1000, 3, 5000, 800, 2)::text, 'true');
select public.end_paid_ai_call(:B, 300, 0);
select pg_temp.want('three questions used', public.begin_paid_ai_call(:B, 1000, 3, 5000, 800, 2)::text, null);
select pg_temp.want('too much to read', public.begin_paid_ai_call(:B, 2001, 9, 5000, 800, 2)::text, null);
select pg_temp.want('exactly what may be read', public.begin_paid_ai_call(:B, 2000, 9, 5000, 800, 2)::text, 'true');
select public.end_paid_ai_call(:B, 300, 0);
select pg_temp.want('too much written', public.begin_paid_ai_call(:B, 0, 9, 5000, 800, 2)::text, null);
select pg_temp.want('counters', ai_calls||' '||ai_input||' '||ai_output||' '||ai_open, '4 5000 900 1') from public.paid_runs where id = :B;
select public.end_paid_ai_call(:B, 0, 0) from generate_series(1, 3);
select pg_temp.want('an answer that is written down again makes no room for more at once', ai_open::text, '0') from public.paid_runs where id = :B;
update public.paid_runs set status = 'sending' where id = :B;
select pg_temp.want('a run that is being charged', public.begin_paid_ai_call(:B, 0, 900, 5000000, 800000, 200)::text, 'true');
update public.paid_runs set status = 'released' where id = :B;
select pg_temp.want('a run that was let go', public.begin_paid_ai_call(:B, 0, 900, 5000000, 800000, 200)::text, null);
update public.paid_runs set status = 'refunded' where id = :B;
select pg_temp.want('a run whose money was given back', public.begin_paid_ai_call(:B, 0, 900, 5000000, 800000, 200)::text, null);
select pg_temp.want('a run that is not there', public.begin_paid_ai_call(gen_random_uuid(), 0, 900, 5000000, 800000, 200)::text, null);

-- Reading more than was estimated.
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros) values (:C,'co1','loc1','x',true,true,1);
select pg_temp.want('ask 100', public.begin_paid_ai_call(:C, 100, 9, 5000, 800, 2)::text, 'true');
select public.end_paid_ai_call(:C, 10, 4850);
select pg_temp.want('what it really read counts', public.begin_paid_ai_call(:C, 100, 9, 5000, 800, 2)::text, null);

-- ── An agency's month ───────────────────────────────────────────────────────
delete from public.paid_runs;
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,units,status,created_at) values
 (gen_random_uuid(),'co1','loc1','x',true,false,100000,2,'charged', now()),
 (gen_random_uuid(),'co1','loc2','x',true,false,100000,1,'held', now()),
 (gen_random_uuid(),'co1','loc2','x',true,false,100000,1,'owed', now()),
 (gen_random_uuid(),'co1','loc2','x',true,false,100000,3,'owed', date_trunc('month', now()) - interval '2 days'),
 (gen_random_uuid(),'co1','loc2','x',true,false,100000,5,'charged', date_trunc('month', now()) - interval '2 days'),
 (gen_random_uuid(),'co1','loc2','x',true,false,100000,7,'released', now()),
 (gen_random_uuid(),'co1','loc2','x',true,false,100000,7,'refunded', now()),
 (gen_random_uuid(),'co2','loc9','x',true,false,100000,7,'charged', now());
select pg_temp.want('the month of co1', concat_ws(' ', spent_micros, owed_micros, runs, runs_micros), '400000 400000 0 0') from public.workflow_paid_month('co1');
select pg_temp.want('the month of an agency without runs', concat_ws(' ', spent_micros, owed_micros, runs, runs_micros), '0 0 0 0') from public.workflow_paid_month('nobody');

-- ── A workflow run's own charge ─────────────────────────────────────────────
create function pg_temp.fee(p_id uuid, k text, run text default null, loc text default 'loc1', co text default 'co1') returns text language sql as $$
  select public.charge_workflow_run(p_id, co, loc, k, run, 10000, 'meter2')
$$;
delete from public.paid_runs; delete from public.ghl_workflow_paid;
select pg_temp.want('the first step of a run, at an agency that never turned paid runs on', pg_temp.fee(:A,'r1'), 'new');
select pg_temp.want('its row', concat_ws(' ', way, company_id, location_id, action, machine, ai, call_key, coalesce(run_id, '-'), unit_micros, units, fee_micros, meter_id, status, attempts, ran, next_try_at <= now(), coalesce(payer, '-'), coalesce(job_id::text, '-')),
  'highlevel co1 loc1 workflow_run f f r1 - 10000 1 0 meter2 due 0 f t - -') from public.paid_runs;
select pg_temp.want('its second step', pg_temp.fee(:B,'r1'), 'same');
select pg_temp.want('the same step asked again after a lost answer', pg_temp.fee(:A,'r1'), 'same');
select pg_temp.want('the same contact and workflow at another location', pg_temp.fee(gen_random_uuid(),'r1',null,'loc2'), 'new');
select pg_temp.want('another contact', pg_temp.fee(:B,'r2'), 'new');
update public.paid_runs set created_at = now() - interval '23 hours 59 minutes' where id = :A;
select pg_temp.want('nearly a day later', pg_temp.fee(:C,'r1'), 'same');
update public.paid_runs set created_at = now() - interval '24 hours 1 minute' where id = :A;
select pg_temp.want('a day later', pg_temp.fee(:C,'r1'), 'new');
select pg_temp.want('and once more', pg_temp.fee(:D,'r1'), 'same');

-- What became of the charge does not matter to its run, and the day counts from the charge, not from the last step.
delete from public.paid_runs;
select pg_temp.want('a run', pg_temp.fee(:A,'r1'), 'new');
create function pg_temp.fee_when(st text) returns text language sql as $$
  update public.paid_runs set status = st, sent_at = now() where call_key = 'r1';
  select public.charge_workflow_run(gen_random_uuid(), 'co1', 'loc1', 'r1', null, 10000, 'meter2')
$$;
select pg_temp.want('its charge is '||s, pg_temp.fee_when(s), 'same') from unnest(array['due','sending','charged','owed','released','refunded']) s;
select pg_temp.want('there is one', count(*)::text, '1') from public.paid_runs;

-- HighLevel's number of the run spares a second charge after the day, and never makes one within it.
delete from public.paid_runs;
select pg_temp.want('a run with a number', pg_temp.fee(:A,'r1','n1'), 'new');
select pg_temp.want('the number is kept', run_id, 'n1') from public.paid_runs where id = :A;
update public.paid_runs set created_at = now() - interval '9 days' where id = :A;
select pg_temp.want('nine days later, the same number', pg_temp.fee(:B,'r1','n1'), 'same');
select pg_temp.want('nine days later, another number', pg_temp.fee(:B,'r1','n2'), 'new');
select pg_temp.want('a minute later, a third number', pg_temp.fee(:C,'r1','n3'), 'same');
select pg_temp.want('and none', pg_temp.fee(:C,'r1'), 'same');

-- One that HighLevel refused: no other until it went through, and its next try is brought forward.
delete from public.paid_runs;
select pg_temp.want('a run', pg_temp.fee(:A,'r1'), 'new');
update public.paid_runs set status = 'owed', attempts = 1, updated_at = now() - interval '4 minutes', next_try_at = now() + interval '20 hours' where id = :A;
select pg_temp.want('another run while one is owed', pg_temp.fee(:B,'r2'), 'owed');
select pg_temp.want('nothing was written', count(*)::text, '1') from public.paid_runs;
select pg_temp.want('its next try is in 6 minutes', round(extract(epoch from next_try_at - now())/60)::text, '6') from public.paid_runs where id = :A;
-- Sixty that wait together: the oldest alone is tried, ten minutes after the last try at the location, however old its own is.
create function pg_temp.waits() returns text language sql as $$
  select concat_ws(' ', count(*) filter (where next_try_at < now() + interval '1 hour'), string_agg(case when next_try_at < now() + interval '1 hour' then call_key || ' in ' || round(extract(epoch from next_try_at - now())/60) end, ', '))
    from public.paid_runs where status = 'owed'
$$;
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,call_key,next_try_at,created_at,updated_at)
  select gen_random_uuid(),'co1','loc1','workflow_run',false,false,10000,'owed','o'||n,now() + interval '20 hours',now() - interval '2 days' - n * interval '1 minute',now() - interval '1 day' from generate_series(1,59) n;
update public.paid_runs set next_try_at = now() + interval '20 hours' where id = :A;
select pg_temp.want('a run while sixty are owed', pg_temp.fee(:B,'r2'), 'owed');
select pg_temp.want('one of them is tried in 6 minutes', pg_temp.waits(), '1 o59 in 6');
select pg_temp.want('and once more', pg_temp.fee(:B,'r3'), 'owed');
select pg_temp.want('it is the same one', pg_temp.waits(), '1 o59 in 6');
update public.paid_runs set updated_at = now() - interval '3 hours';
select pg_temp.want('hours after the last try', pg_temp.fee(:B,'r2'), 'owed');
select pg_temp.want('it is tried at once', pg_temp.waits(), '1 o59 in 0');
delete from public.paid_runs where call_key like 'o%';
select pg_temp.want('another location is not stopped by it', pg_temp.fee(gen_random_uuid(),'r2',null,'loc2'), 'new');
update public.paid_runs set status = 'charged' where id = :A;
select pg_temp.want('once it went through', pg_temp.fee(:B,'r2'), 'new');
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status) values (gen_random_uuid(),'co1','loc1','x',true,false,100000,'owed');
select pg_temp.want('a paid step that is owed does not stop it', pg_temp.fee(:C,'r3'), 'new');
select pg_temp.want('nor is that one brought forward', coalesce(next_try_at::text, '-'), '-') from public.paid_runs where status = 'owed';

-- The two kinds of charge do not touch each other: a step's call with the same key, and an agency's limits.
delete from public.paid_runs;
insert into public.ghl_workflow_paid(company_id, allowed, cap_micros) values ('co1', true, 100000);
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,call_key) values (:A,'co1','loc1','x',true,false,100000,'charged','k1');
select pg_temp.want('a run whose key a step has', pg_temp.fee(:B,'k1'), 'new');
delete from public.paid_runs where id = :A;
select pg_temp.want('a step whose key a run has', pg_temp.hold(:C,'co1','loc1',100000,1,'k2'), 'true ok own -');
delete from public.paid_runs where id = :C;
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,sent_at,next_try_at) select gen_random_uuid(),'co1','loc1','workflow_run',false,false,10000,s,now(),now() + interval '1 day' from unnest(array['due','sending','charged','owed']) s, generate_series(1,30);
select pg_temp.want('120 runs of 0.01, one of them owed, and room for one step of 0.10', pg_temp.hold(:C,'co1','loc1',100000,1,null,100000), 'true ok own -');
select pg_temp.want('the owed ones wait on', bool_and(next_try_at > now() + interval '23 hours')::text, 'true') from public.paid_runs where status = 'owed' and not machine;
select pg_temp.want('a second step is above the month''s limit', pg_temp.hold(:D,'co1','loc1'), 'false cap - -');
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status) select gen_random_uuid(),'co1','loc1','workflow_run',false,false,10000,s from unnest(array['released','refunded']) s;
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,created_at) select gen_random_uuid(),'co1','loc1','workflow_run',false,false,10000,s,date_trunc('month', now()) - interval '2 days' from unnest(array['charged','owed']) s;
select pg_temp.want('the month: a step of 0.10, and 121 runs of 0.01', concat_ws(' ', spent_micros, owed_micros, runs, runs_micros), '100000 0 121 1210000') from public.workflow_paid_month('co1');
delete from public.paid_runs;
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,ran) select gen_random_uuid(),'co1','loc1','x',true,false,1,'released',true from generate_series(1,20);
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status) select gen_random_uuid(),'co1','loc1','workflow_run',false,false,1,'charged' from generate_series(1,50);
select pg_temp.want('20 failed today, and 50 runs charged for themselves', pg_temp.hold(:A,'co1','loc1'), 'false failing - -');

-- What it does not take.
create function pg_temp.fee_wrong(p_id uuid, co text, loc text, k text, micros bigint, m text) returns text language plpgsql as $$
begin
  return public.charge_workflow_run(p_id, co, loc, k, null, micros, m);
exception when raise_exception then return 'refused';
end $$;
delete from public.paid_runs;
select pg_temp.want(w.label, pg_temp.fee_wrong(w.id, w.co, w.loc, w.k, w.micros, w.m), 'refused') from (values
  ('no id', null::uuid, 'co1', 'loc1', 'r', 1::bigint, 'm'), ('no agency', gen_random_uuid(), '', 'loc1', 'r', 1, 'm'), ('no location', gen_random_uuid(), 'co1', null, 'r', 1, 'm'),
  ('no run', gen_random_uuid(), 'co1', 'loc1', '', 1, 'm'), ('no price', gen_random_uuid(), 'co1', 'loc1', 'r', 0, 'm'), ('no meter', gen_random_uuid(), 'co1', 'loc1', 'r', 1, null)) w(label, id, co, loc, k, micros, m);
select pg_temp.want('nothing was written', count(*)::text, '0') from public.paid_runs;
delete from public.ghl_workflow_paid;

-- ── A run sold in another way ───────────────────────────────────────────────

create function pg_temp.sold(p_id uuid, who text, pay text, w text default 'x402') returns text language sql as $$
  select public.hold_paid_run(p_id, w, who, 'translate', false, true, 20000, 2, pay, 3, 2, 4)
$$;
create function pg_temp.row(who text, st text, att int, r boolean, ago interval, err text default null) returns void language sql as $$
  insert into public.paid_runs (id, way, payer, action, machine, ai, call_key, unit_micros, units, status, attempts, ran, created_at, updated_at, sent_at, error)
  values (gen_random_uuid(), 'x402', who, 'translate', false, true, gen_random_uuid()::text, 1, 1, st, att, r, now() - ago, now() - ago, case when att > 0 then now() - ago end, err)
$$;
delete from public.paid_runs;
select pg_temp.want('a first run', pg_temp.sold(:A,'w1','p1'), 'ok');
select pg_temp.want('its row', way||' '||payer||' '||call_key||' '||unit_micros||' '||units||' '||status||' '||coalesce(company_id,'-')||' '||coalesce(location_id,'-'), 'x402 w1 p1 20000 2 held - -') from public.paid_runs where id = :A;
select pg_temp.want('asked again after a lost answer', pg_temp.sold(:A,'w1','p1'), 'ok');
select pg_temp.want('the same payment for another run', pg_temp.sold(:B,'w1','p1'), 'repeat');
select pg_temp.want('the same payment text in another way', pg_temp.sold(:B,'w1','p1','other'), 'ok');
delete from public.paid_runs where id = :B;
update public.paid_runs set status = 'released' where id = :A;
select pg_temp.want('the id of a run that is over', pg_temp.sold(:A,'w1','p1'), 'repeat');
select pg_temp.want('its payment', pg_temp.sold(:B,'w1','p1'), 'repeat');

-- The same for an order whose payment holds a price for the run itself.
create function pg_temp.sold_with(p_id uuid, who text, pay text, fee bigint) returns text language sql as $$
  select public.hold_paid_order(p_id, 'x402', who, 'translate', false, true, 20000, 2, pay, 3, 2, 4, fee)
$$;
delete from public.paid_runs;
select pg_temp.want('an order', pg_temp.sold_with(:A,'w1','p1',10000), 'ok');
select pg_temp.want('its row', concat_ws(' ', way, payer, call_key, unit_micros, units, fee_micros, status), 'x402 w1 p1 20000 2 10000 held') from public.paid_runs where id = :A;
select pg_temp.want('asked again after a lost answer', pg_temp.sold_with(:A,'w1','p1',10000), 'ok');
select pg_temp.want('the same payment for another', pg_temp.sold_with(:B,'w2','p1',10000), 'repeat');
select pg_temp.want('one without', pg_temp.sold(:B,'w1','p2'), 'ok');
select pg_temp.want('it has none', fee_micros::text, '0') from public.paid_runs where id = :B;
select pg_temp.want('a third at once', pg_temp.sold_with(:C,'w1','p3',10000), 'ok');
select pg_temp.want('a fourth', pg_temp.sold_with(:D,'w1','p4',10000), 'busy');
select pg_temp.want('nothing was written of it', count(*)::text, '3') from public.paid_runs;

-- Going on at the same time.
delete from public.paid_runs;
select pg_temp.row('w1','held',0,false,'1 minute'); select pg_temp.row('w1','held',0,false,'1 minute'); select pg_temp.row('w1','sending',1,false,'1 minute');
select pg_temp.want('three going on', pg_temp.sold(:A,'w1','p1'), 'busy');
select pg_temp.want('somebody else', pg_temp.sold(:A,'w2','p1'), 'ok');

-- Held for half an hour: let go.
delete from public.paid_runs;
select pg_temp.row('w'||n,'held',0,false,'31 minutes') from generate_series(1,3) n;
update public.paid_runs set ai_output = 5 where payer = 'w1';
update public.paid_runs set ai_open = 8 where payer = 'w2';
select pg_temp.want('three left by a stopped server', pg_temp.sold(:A,'w1','p1'), 'ok');
select pg_temp.want('they are let go, and one with an answer or a question still open cost something', string_agg(payer||' '||ran||' '||error, ', ' order by payer),
  'w1 true The run did not finish., w2 true The run did not finish., w3 false The run did not finish.') from public.paid_runs where status = 'released';
select pg_temp.want('they were over half an hour after they started', bool_and(updated_at = created_at + interval '30 minutes')::text, 'true') from public.paid_runs where status = 'released';

-- A buyer who hangs up before anything is written, again and again.
delete from public.paid_runs;
select pg_temp.row('w1','held',0,false,'31 minutes') from generate_series(1,2);
update public.paid_runs set ai_calls = 8, ai_open = 8;
select pg_temp.want('two runs whose questions never ended', pg_temp.sold(:A,'w1','p1'), 'unpaid');

delete from public.paid_runs;
select pg_temp.row('w1','held',0,false,'31 minutes');
update public.paid_runs set job_id = :J;
select pg_temp.want('one that waits for its job', pg_temp.sold(:A,'w1','p1'), 'ok');
select pg_temp.want('it stays', status, 'held') from public.paid_runs where job_id = :J;

-- Lost by one payer.
delete from public.paid_runs;
select pg_temp.row('w1','released',1,false,'1 hour'); select pg_temp.row('w1','released',0,true,'2 hours');
select pg_temp.want('one unpaid and one that gave nothing', pg_temp.sold(:A,'w1','p1'), 'unpaid');
select pg_temp.want('another wallet', pg_temp.sold(:A,'w2','p1'), 'ok');
delete from public.paid_runs where id = :A;
select pg_temp.row('w1','charged',1,true,'1 hour') from generate_series(1,3);
select pg_temp.want('more were paid for', pg_temp.sold(:A,'w1','p1'), 'ok');
delete from public.paid_runs where id = :A or id in (select id from public.paid_runs where status = 'charged' limit 1);
select pg_temp.want('as many were paid for', pg_temp.sold(:A,'w1','p1'), 'unpaid');
delete from public.paid_runs;
select pg_temp.row('w1','released',0,false,'1 hour') from generate_series(1,9);
select pg_temp.want('runs that cost nothing do not count', pg_temp.sold(:A,'w1','p1'), 'ok');
delete from public.paid_runs;
select pg_temp.row('w1','released',1,false,'25 hours') from generate_series(1,9);
select pg_temp.want('nor those of yesterday', pg_temp.sold(:A,'w1','p1'), 'ok');

-- Payments nobody confirmed.
delete from public.paid_runs;
select pg_temp.row('w1','sending',1,false,'11 minutes'); select pg_temp.row('w1','sending',1,false,'1 minute','no answer');
select pg_temp.want('two not confirmed', pg_temp.sold(:A,'w1','p1'), 'unpaid');

-- Lost by all payers together.
delete from public.paid_runs;
select pg_temp.row('v'||n,'released',1,false,'1 hour') from generate_series(1,4) n;
select pg_temp.want('four lost by four wallets', pg_temp.sold(:A,'w1','p1'), 'stopped');
select pg_temp.row('v'||n,'charged',1,false,'1 hour') from generate_series(1,5) n;
select pg_temp.want('and five paid for', pg_temp.sold(:A,'w1','p1'), 'ok');
delete from public.paid_runs;
select pg_temp.row('v'||n,'held',0,false,'1 minute') from generate_series(1,3) n;
select pg_temp.row('v4','released',1,false,'1 hour');
select pg_temp.want('three that go on and one lost, by four wallets', pg_temp.sold(:A,'w1','p1'), 'stopped');
select pg_temp.row('v'||n,'charged',1,false,'1 hour') from generate_series(1,5) n;
select pg_temp.want('and five paid for', pg_temp.sold(:A,'w1','p1'), 'ok');

-- Whom a lost run counts for.
delete from public.paid_runs;
select pg_temp.row('w1','released',0,true,'1 hour') from generate_series(1,9);
update public.paid_runs set counts_for = 'nobody';
select pg_temp.want('nine lost to a service that did not work', pg_temp.sold(:A,'w1','p1'), 'ok');
delete from public.paid_runs where id = :A;
update public.paid_runs set counts_for = 'payer';
select pg_temp.want('the way was opened again: the payer of the lost ones', pg_temp.sold(:A,'w1','p1'), 'unpaid');
select pg_temp.want('and anybody else', pg_temp.sold(:A,'w2','p1'), 'ok');

-- ── Whether a way is closed, since when and until when ──────────────────────
create function pg_temp.state(w text default 'x402') returns text language sql as $$
  select s.lost||' '||s.going||' '||s.paid||' '||s.closed||' '||coalesce(round(extract(epoch from now() - s.since)/60)::text, '-')||' '||coalesce(round(extract(epoch from s.until - now())/60)::text, '-')
    from public.paid_way_state(w, 4) s
$$;
delete from public.paid_runs;
select pg_temp.want('nothing was sold', pg_temp.state(), '0 0 0 false - -');
select pg_temp.row('v'||n,'released',1,false,make_interval(hours => n)) from generate_series(2,4) n;
select pg_temp.want('three lost', pg_temp.state(), '3 0 0 false - -');
select pg_temp.row('v5','sending',1,false,'5 hours','no answer');
select pg_temp.want('four lost: closed by the newest, until the oldest is a day old', pg_temp.state(), '4 0 0 true 120 1140');
select pg_temp.want('it is what the hold says', pg_temp.sold(:A,'w1','p1'), 'stopped');
select pg_temp.row('v6','released',0,true,'6 hours');
select pg_temp.want('five lost: closed by the fourth, until two are a day old', pg_temp.state(), '5 0 0 true 180 1140');
select pg_temp.row('v7','held',0,false,'1 minute');
select pg_temp.want('one that goes on may be lost too', pg_temp.state(), '5 1 0 true 180 1200');
select pg_temp.want('another way', pg_temp.state('other'), '0 0 0 false - -');
delete from public.paid_runs where payer in ('v5', 'v6');
select pg_temp.want('three lost and one that goes on: no more at once', pg_temp.state(), '3 1 0 true - -');
delete from public.paid_runs where payer = 'v7';

-- Closed because the paid ones of the day before do not count any more, not by a run that was lost.
select pg_temp.row('v5','released',1,false,'5 hours');
select pg_temp.row('w','charged',1,false,'25 hours') from generate_series(1,3);
select pg_temp.row('w','charged',1,false,'90 minutes') from generate_series(1,3);
select pg_temp.want('open in between', pg_temp.state(), '4 0 3 true 60 1140');
select pg_temp.row('w','charged',1,false,'10 minutes') from generate_series(1,2);
select pg_temp.want('five paid for', pg_temp.state(), '4 0 5 false - -');

-- What a stopped server left counts from half an hour after its start, whenever somebody looks.
delete from public.paid_runs;
select pg_temp.row('v'||n,'held',0,false,'3 hours') from generate_series(1,4) n;
update public.paid_runs set ai_open = 1;
select pg_temp.want('four left three hours ago', pg_temp.state(), '4 0 0 true 150 1260');

-- Opened again by the site's owner.
select pg_temp.row('v1','released',1,false,'1 hour'); select pg_temp.row('v9','held',0,false,'1 minute');
select public.open_paid_way('other');
select pg_temp.want('another way was opened', pg_temp.state(), '5 1 0 true 150 1260');
insert into public.paid_runs(id,way,payer,action,machine,ai,call_key,unit_micros,status,ran) values (:C,'other','v1','translate',false,true,'p9',1,'released',true);
select public.open_paid_way('x402');
select pg_temp.want('opened', pg_temp.state(), '0 1 0 false - -');
select pg_temp.want('whoever left two is still refused', pg_temp.sold(:A,'v1','p1'), 'unpaid');
select pg_temp.want('anybody else is not', pg_temp.sold(:A,'w1','p1'), 'ok');
select pg_temp.want('nor does it touch another way, or a run that goes on', string_agg(way||' '||status, ', ' order by way), 'other released, x402 held, x402 held') from public.paid_runs where counts_for = 'all';

-- ── What became of a payment ────────────────────────────────────────────────
create function pg_temp.became(pay text) returns text language sql as $$
  select coalesce((select r.standing||' '||coalesce(r.error, '-') from public.paid_run_of('x402', pay) r), 'no run')
$$;
delete from public.paid_runs;
select pg_temp.want('one nobody used', pg_temp.became('p1'), 'no run');
select pg_temp.want('a run', pg_temp.sold(:A,'w1','p1'), 'ok');
select pg_temp.want('it is being made', pg_temp.became('p1'), 'going -');
select pg_temp.want('the id of its run', id::text, '00000000-0000-0000-0000-00000000000a') from public.paid_run_of('x402', 'p1');
select pg_temp.want('the same payment in another way', count(*)::text, '0') from public.paid_run_of('other', 'p1');
update public.paid_runs set created_at = now() - interval '31 minutes' where id = :A;
select pg_temp.want('left by a stopped server', pg_temp.became('p1'), 'over The run did not finish.');
update public.paid_runs set status = 'sending', attempts = 1, sent_at = now() - interval '1 minute', error = null where id = :A;
select pg_temp.want('being collected', pg_temp.became('p1'), 'going -');
select pg_temp.want('nobody settles that', public.settle_paid_run(:A, true, 'note')::text, null);
update public.paid_runs set sent_at = now() - interval '11 minutes' where id = :A;
select pg_temp.want('nobody wrote down what came of it', pg_temp.became('p1'), 'unknown -');
update public.paid_runs set sent_at = now() - interval '1 minute', error = 'no answer' where id = :A;
select pg_temp.want('the service did not say', pg_temp.became('p1'), 'unknown no answer');

-- Settled by the site's owner.
select pg_temp.want('found', public.settle_paid_run(:A, true, 'found')::text, 'true');
select pg_temp.want('it is paid, since it was sent', status||' '||(charged_at = sent_at)||' '||error||' '||ran, 'charged true found false') from public.paid_runs where id = :A;
select pg_temp.want('as its buyer is told', pg_temp.became('p1'), 'paid found');
select pg_temp.want('only once', public.settle_paid_run(:A, false, 'not found')::text, null);
update public.paid_runs set status = 'sending' where id = :A;
select pg_temp.want('not found', public.settle_paid_run(:A, false, 'not found')::text, 'true');
select pg_temp.want('it is let go and still counts', status||' '||ran||' '||error||' '||coalesce(charged_at::text, '-'), 'released true not found -') from public.paid_runs where id = :A;
select pg_temp.want('from when its payment was sent', standing||' '||round(extract(epoch from now() - ended)/60)::text, 'lost 1') from public.paid_way_runs('x402', now() - interval '1 day');
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,sent_at) values (:B,'co1','loc1','x',true,false,1,'sending',now() - interval '1 hour');
select pg_temp.want('HighLevel''s are not settled here', public.settle_paid_run(:B, true, 'found')::text, null);

-- HighLevel's rows and these do not touch each other.
delete from public.paid_runs; delete from public.ghl_workflow_paid;
insert into public.ghl_workflow_paid(company_id, allowed, cap_micros) values ('co1', true, 1000000);
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,ran,attempts,created_at) select gen_random_uuid(),'co1','loc1','x',true,false,1,'released',true,1,now() from generate_series(1,19);
insert into public.paid_runs(id,company_id,location_id,action,machine,ai,unit_micros,status,created_at) select gen_random_uuid(),'co1','loc1','x',true,false,1,'held',now()-interval '40 minutes' from generate_series(1,2);
select pg_temp.want('HighLevel''s lost runs do not count here', pg_temp.sold(:A,'w1','p1'), 'ok');
select pg_temp.want('and its held ones stay', count(*)::text, '2') from public.paid_runs where way = 'highlevel' and status = 'held';
select pg_temp.want('a step holds beside it', granted||' '||why, 'true ok') from public.hold_workflow_charge(:B,'co1','loc1',null,'x',true,false,100000,1,'m','p1',50000000,100,20);
select pg_temp.want('the agency''s month without x402', spent_micros::text, '100002') from public.workflow_paid_month('co1');

-- The AI is counted on it.
select pg_temp.want('a question', public.begin_paid_ai_call(:A, 1000, 3, 5000, 800, 2)::text, 'true');

-- Only this site's server may call any of these, or read and write the rows.
select pg_temp.want('a function anybody may call', string_agg(distinct p.oid::regprocedure::text, ', '), null) from pg_proc p, unnest(array['anon', 'authenticated']) who
 where p.pronamespace = 'public'::regnamespace and p.prosrc ~ 'paid_runs|paid_way_runs|p_lost' and has_function_privilege(who, p.oid, 'execute');
select pg_temp.want('a table anybody may use', string_agg(distinct t, ', '), null) from unnest(array['public.paid_runs', 'public.ghl_workflow_paid']) t, unnest(array['anon', 'authenticated']) who
 where has_table_privilege(who, t, 'select, insert, update, delete');

-- What may not be.
do $$ begin perform public.hold_paid_run(gen_random_uuid(),'highlevel','w','a',true,true,1,1,'p',1,1,1); raise exception 'highlevel was held' using errcode = 'P0002'; exception when raise_exception then null; end $$;
do $$ begin insert into public.paid_runs(id,way,action,machine,ai,unit_micros) values (gen_random_uuid(),'x402','a',true,true,1); raise exception 'a run nobody pays for' using errcode = 'P0002'; exception when check_violation then null; end $$;
do $$ begin insert into public.paid_runs(id,way,action,machine,ai,call_key,unit_micros) values (gen_random_uuid(),'x402','a',true,true,'p',1); raise exception 'a payment of nobody' using errcode = 'P0002'; exception when check_violation then null; end $$;
do $$ begin insert into public.paid_runs(id,company_id,action,machine,ai,unit_micros) values (gen_random_uuid(),'co1','a',true,true,1); raise exception 'no location' using errcode = 'P0002'; exception when check_violation then null; end $$;
do $$ begin insert into public.paid_runs(id,way,payer,action,machine,ai,call_key,unit_micros) select gen_random_uuid(),'x402','w9','a',true,true,'one payment',1 from generate_series(1,2); raise exception 'one payment for two runs' using errcode = 'P0002'; exception when unique_violation then null; end $$;
do $$ begin perform public.hold_paid_order(gen_random_uuid(),'highlevel','w','a',true,true,1,1,'p',1,1,1,1); raise exception 'highlevel was held' using errcode = 'P0002'; exception when raise_exception then null; end $$;
do $$ begin insert into public.paid_runs(id,way,payer,action,machine,ai,call_key,unit_micros,fee_micros) values (gen_random_uuid(),'x402','w9','a',true,true,'pf',1,-1); raise exception 'money given for a run' using errcode = 'P0002'; exception when check_violation then null; end $$;
do $$ begin insert into public.paid_runs(id,way,payer,action,machine,ai,call_key,unit_micros,counts_for) values (gen_random_uuid(),'x402','w9','a',true,true,'p',1,'some'); raise exception 'counts for some' using errcode = 'P0002'; exception when check_violation then null; end $$;
