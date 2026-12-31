-- Whose account a HighLevel location's workflows run as (ghl_locations.user_id).

-- An account that was disconnected, or whose location came to another company, stayed the account of the connection or of
-- the location: the workflows there went on running as it, with its templates and keys, and nobody could take it off, as
-- it was in no list. It is no longer linked, so it is taken out.
update public.ghl_connections c
   set user_id = null
 where c.user_id is not null
   and not exists (select 1 from public.ghl_connection_users u where u.connection_id = c.id and u.user_id = c.user_id);
update public.ghl_locations l
   set user_id = null
 where l.user_id is not null
   and not exists (select 1
                     from public.ghl_connection_users u
                     join public.ghl_connections c on c.id = u.connection_id
                    where u.user_id = l.user_id and (c.id = l.connection_id or c.company_id = 'loc:' || l.location_id));

-- A location that names no account ran as the one of its connection. On a connection that one location's install or
-- first visitor made, that is one client's account, for every other location of the agency too. The app asks for more
-- now (agencyAccount and visitorAccountAt in lib/ghl/subaccount-links.ts), so the locations where that account belongs
-- get it as their own: it is still linked, and was signed in there or had steps of their workflows run as it.
update public.ghl_locations l
   set user_id = c.user_id
  from public.ghl_connections c
 where c.id = l.connection_id
   and l.user_id is null
   and c.user_id is not null
   and (c.user_type = 'Location' or c.access_token in ('pending', 'pending-link'))
   and exists (select 1 from public.ghl_connection_users u where u.connection_id = c.id and u.user_id = c.user_id)
   and (exists (select 1 from public.ghl_subaccount_users s where s.location_id = l.location_id and s.user_id = c.user_id)
     or exists (select 1 from public.ghl_workflow_runs r
                 where r.location_id = l.location_id and r.user_id = c.user_id and r.kind = 'action' and r.status = 'done'));

-- One that is left without an account, and has none of its agency, gets the first one that was signed in there.
update public.ghl_locations l
   set user_id = (select s.user_id
                    from public.ghl_subaccount_users s
                    join public.ghl_connection_users u on u.connection_id = l.connection_id and u.user_id = s.user_id
                   where s.location_id = l.location_id
                   order by s.created_at limit 1)
  from public.ghl_connections c
 where c.id = l.connection_id
   and l.user_id is null
   and (c.user_id is null or c.user_type = 'Location' or c.access_token in ('pending', 'pending-link'));

-- An install with this site's link left a link, and no record of what it connected, and a colleague's later install put
-- its own account into the location. An account with no record at this company belongs to the locations whose rows were
-- made in the minute after its link, and before anybody else's: its install made them.
insert into public.ghl_subaccount_users (company_id, user_id)
select 'install:' || l.location_id, u.user_id
  from public.ghl_connection_users u
  join public.ghl_connections c on c.id = u.connection_id
  join public.ghl_locations l on l.connection_id = c.id and l.created_at between u.created_at and u.created_at + interval '1 minute'
 where not exists (select 1
                     from public.ghl_connection_users later
                    where later.connection_id = c.id and later.created_at > u.created_at and later.created_at <= l.created_at)
   and not exists (select 1
                     from public.ghl_subaccount_users s
                    where s.user_id = u.user_id
                      and (s.company_id = c.company_id or s.location_id in (select o.location_id from public.ghl_locations o where o.connection_id = c.id)))
on conflict do nothing;

-- The account can be the first one that was signed in at the location. When it is deleted, the location stays
-- connected for the others, and its workflows run as the next one who was signed in there.
alter table public.ghl_locations drop constraint if exists ghl_locations_user_id_fkey;
alter table public.ghl_locations
  add constraint ghl_locations_user_id_fkey foreign key (user_id) references public.users (id) on delete set null;

-- The same for the account of a connection: deleting it took the whole connection away, with every location of the
-- agency and everybody else's link to it. Without one, the connection stays, and the agency's next install sets it.
alter table public.ghl_connections drop constraint if exists ghl_connections_user_id_fkey;
alter table public.ghl_connections
  add constraint ghl_connections_user_id_fkey foreign key (user_id) references public.users (id) on delete set null;
