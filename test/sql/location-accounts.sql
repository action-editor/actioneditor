-- Whose HighLevel connection and location it is (supabase/migrations: location_accounts): when that account is deleted,
-- and what the update makes of the rows it finds.
-- Run by run.sh. Each check names the case, what came and what is right, and the first wrong one stops the run.

create function pg_temp.want(label text, got text, want text) returns void language plpgsql as $$
begin
  if got is distinct from want then raise exception '%: % (wanted %)', label, coalesce(got, 'null'), coalesce(want, 'null'); end if;
end $$;
\set ANA '\'00000000-0000-0000-0000-0000000000a1\''
\set CARL '\'00000000-0000-0000-0000-0000000000c1\''
\set AGENCY '\'00000000-0000-0000-0000-0000000000f1\''

-- ana installed the app for the agency and is the account of loc1; carl, a client of the agency, is the one of loc2.
insert into public.users(id, email, name) values (:ANA, 'ana@x.test', 'ana'), (:CARL, 'carl@x.test', 'carl');
insert into public.ghl_connections(id, user_id, company_id, user_type, access_token, refresh_token, token_expires_at)
  values (:AGENCY, :ANA, 'co1', 'Company', 'token', 'refresh', now());
insert into public.ghl_locations(connection_id, user_id, location_id, access_token, refresh_token, token_expires_at, is_active)
  values (:AGENCY, :ANA, 'loc1', 'token1', 'refresh1', now(), true), (:AGENCY, :CARL, 'loc2', 'token2', 'refresh2', now(), true);
insert into public.ghl_connection_users(connection_id, user_id) values (:AGENCY, :ANA), (:AGENCY, :CARL);
insert into public.ghl_subaccount_users(location_id, user_id) values ('loc1', :ANA), ('loc2', :CARL);

delete from public.users where id = :ANA;
select pg_temp.want('the connection stays, with no account', string_agg(company_id || ' ' || access_token || ' ' || coalesce(user_id::text, '-'), ', '), 'co1 token -') from public.ghl_connections;
select pg_temp.want('its locations stay, the deleted account''s with none', string_agg(location_id || ' ' || access_token || ' ' || coalesce(right(user_id::text, 2), '-'), ', ' order by location_id), 'loc1 token1 -, loc2 token2 c1') from public.ghl_locations;
select pg_temp.want('everybody else is still linked', string_agg(right(user_id::text, 2), ', '), 'c1') from public.ghl_connection_users;
select pg_temp.want('where the deleted account was signed in is forgotten', string_agg(location_id, ', '), 'loc2') from public.ghl_subaccount_users;

delete from public.ghl_connections where id = :AGENCY;
select pg_temp.want('a connection that is deleted takes its locations with it', count(*)::text, '0') from public.ghl_locations;
delete from public.ghl_subaccount_users;
delete from public.users where id = :CARL;

-- ---------------------------------------------------------------- the rows that were there before the update

create temp table who(name text primary key, id uuid not null default gen_random_uuid());
insert into who(name) values ('agent'), ('gone'), ('olga'), ('lena'), ('mia'), ('pia'), ('lin'), ('max'), ('ned'), ('sue'), ('ina'), ('zoe');
insert into public.users(id, email, name) select id, name || '@x.test', name from who;
create function pg_temp.who(n text) returns uuid language sql stable as $$ select id from who where name = n $$;
create function pg_temp.conn(c text) returns uuid language sql stable as $$ select id from public.ghl_connections where company_id = c $$;

-- An agency that "agent" installed the app for, one whose installer "gone" was disconnected, one that nobody of ours
-- installed it for, a client's connection made by "pia", one by "lin" and then "max" with this site's link, the own
-- connection of a location that is on its agency's by now, and one whose installer "zoe" is already known to belong there.
insert into public.ghl_connections(company_id, user_id, user_type, access_token, refresh_token, token_expires_at)
  select c, pg_temp.who(account), kind, token, 'refresh', now()
    from (values ('agency', 'agent', 'Company', 'token'), ('left', 'gone', 'Company', 'token'), ('nobodys', null, 'Company', 'token'), ('client', 'pia', 'Location', 'token'), ('visited', 'pia', 'Company', 'pending-link'), ('link', 'max', 'Location', 'token'), ('loc:own', 'olga', 'Location', 'pending-link'), ('known', null, 'Location', 'token')) as v(c, account, kind, token);
insert into public.ghl_connection_users(connection_id, user_id, created_at)
  select pg_temp.conn(c), pg_temp.who(name), timestamptz '2026-12-20 10:00Z' + after
    from (values ('agency', 'agent', interval '0'), ('agency', 'mia', '0'), ('left', 'mia', '0'), ('nobodys', 'mia', '0'), ('nobodys', 'sue', '1 second'), ('client', 'pia', '0'), ('client', 'mia', '0'), ('visited', 'pia', '0'), ('link', 'ina', '0'), ('link', 'lin', '1 second'), ('link', 'max', '1 day'), ('link', 'ned', '-2 minutes'), ('link', 'sue', '-1 second'), ('loc:own', 'olga', '0'), ('known', 'zoe', '0')) as v(c, name, after);
insert into public.ghl_locations(connection_id, location_id, user_id, access_token, refresh_token, token_expires_at, created_at)
  select pg_temp.conn(c), loc, pg_temp.who(account), 'token', 'refresh', now(), timestamptz '2026-12-20 10:00:02Z' + after
    from (values ('agency', 'agency-left', 'gone', interval '1 hour'), ('agency', 'own', 'olga', '1 hour'), ('left', 'installers', 'gone', '1 hour'), ('left', 'unnamed', null, '1 hour'), ('nobodys', 'left-1', 'gone', '1 hour'), ('nobodys', 'left-2', 'gone', '1 hour'), ('nobodys', 'none', null, '1 hour'), ('nobodys', 'fresh', null, '0'),
                 ('client', 'hers', null, '1 hour'), ('client', 'ran', null, '1 hour'), ('client', 'mias', null, '1 hour'), ('client', 'elses', null, '1 hour'), ('visited', 'seen', null, '1 hour'), ('link', 'linked', 'max', '0'), ('link', 'later', 'max', '1 hour'), ('agency', 'not-hers', 'olga', '1 hour'), ('client', 'tried', null, '1 hour'), ('known', 'known-1', null, '0')) as v(c, loc, account, after);
insert into public.ghl_subaccount_users(location_id, user_id, created_at)
  select loc, pg_temp.who(name), timestamptz '2026-12-20 10:00Z' + after
    from (values ('agency-left', 'gone', interval '0'), ('agency-left', 'mia', '1 hour'), ('installers', 'mia', '1 hour'), ('left-1', 'gone', '0'), ('left-1', 'sue', '2 hours'), ('left-1', 'mia', '1 hour'), ('hers', 'mia', '0'), ('hers', 'pia', '1 hour'), ('mias', 'mia', '0'), ('elses', 'gone', '0'), ('seen', 'pia', '0'), ('later', 'sue', '0')) as v(loc, name, after);
insert into public.ghl_subaccount_users(company_id, user_id) values ('known', pg_temp.who('zoe'));
insert into public.ghl_workflow_runs(kind, key, location_id, user_id, status) values ('action', 'step', 'ran', pg_temp.who('pia'), 'done'), ('action', 'step', 'tried', pg_temp.who('pia'), 'failed');

create function pg_temp.accounts() returns text language sql stable as $$
  select string_agg(l.location_id || ' ' || coalesce(w.name, '-'), ', ' order by l.location_id) from public.ghl_locations l left join who w on w.id = l.user_id $$;
create function pg_temp.agencies() returns text language sql stable as $$
  select string_agg(c.company_id || ' ' || coalesce(w.name, '-'), ', ' order by c.company_id) from public.ghl_connections c left join who w on w.id = c.user_id $$;
create function pg_temp.installers() returns text language sql stable as $$
  select string_agg(s.company_id || ' ' || w.name, ', ' order by s.company_id, w.name) from public.ghl_subaccount_users s join who w on w.id = s.user_id where s.company_id <> '' $$;
\ir ../../supabase/migrations/20270103100000_location_accounts.sql
select pg_temp.want('whose account each location runs as after the update', pg_temp.accounts(),
  'agency-left -, elses -, fresh -, hers pia, installers mia, known-1 -, later max, left-1 mia, left-2 -, linked max, mias mia, none -, not-hers -, own olga, ran pia, seen pia, tried -, unnamed -');
select pg_temp.want('whose account each connection has after the update', pg_temp.agencies(), 'agency agent, client pia, known -, left -, link max, loc:own olga, nobodys -, visited pia');
select pg_temp.want('who connected a location with the link belongs there', pg_temp.installers(), 'install:linked lin, known zoe');
\ir ../../supabase/migrations/20270103100000_location_accounts.sql
select pg_temp.want('the update a second time changes nothing', pg_temp.accounts() || ' | ' || pg_temp.agencies() || ' | ' || pg_temp.installers(),
  'agency-left -, elses -, fresh -, hers pia, installers mia, known-1 -, later max, left-1 mia, left-2 -, linked max, mias mia, none -, not-hers -, own olga, ran pia, seen pia, tried -, unnamed - | agency agent, client pia, known -, left -, link max, loc:own olga, nobodys -, visited pia | install:linked lin, known zoe');

delete from public.ghl_workflow_runs;
delete from public.ghl_connections;
delete from public.ghl_subaccount_users;
delete from public.users where id in (select id from who);
