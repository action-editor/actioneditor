-- Action Editor: the whole database, in one file. Written by scripts/tanstack/schema-file.mjs
-- from the schema the app runs on; do not edit by hand. For a new, empty Cloud (Supabase)
-- project: see docs/self-host-ai-studio.md. Apply once, to an empty project.
-- Migrations through: 20261218200000

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

COMMENT ON SCHEMA "public" IS 'standard public schema';

CREATE EXTENSION IF NOT EXISTS "pg_stat_statements" WITH SCHEMA "extensions";

CREATE EXTENSION IF NOT EXISTS "pg_trgm" WITH SCHEMA "extensions";

CREATE EXTENSION IF NOT EXISTS "pgcrypto" WITH SCHEMA "extensions";

CREATE EXTENSION IF NOT EXISTS "supabase_vault" WITH SCHEMA "vault";

CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA "extensions";

CREATE EXTENSION IF NOT EXISTS "vector" WITH SCHEMA "public";

CREATE TYPE "public"."avatar_share_role" AS ENUM (
    'user'
);

ALTER TYPE "public"."avatar_share_role" OWNER TO "postgres";

CREATE TYPE "public"."cloned_voice_role" AS ENUM (
    'user'
);

ALTER TYPE "public"."cloned_voice_role" OWNER TO "postgres";

CREATE TYPE "public"."edit_source" AS ENUM (
    'user',
    'backend',
    'mcp'
);

ALTER TYPE "public"."edit_source" OWNER TO "postgres";

CREATE TYPE "public"."inspiration_item_kind" AS ENUM (
    'video',
    'account'
);

ALTER TYPE "public"."inspiration_item_kind" OWNER TO "postgres";

CREATE TYPE "public"."inspiration_library_role" AS ENUM (
    'viewer',
    'editor'
);

ALTER TYPE "public"."inspiration_library_role" OWNER TO "postgres";

CREATE TYPE "public"."media_file_visibility" AS ENUM (
    'private',
    'project',
    'shared'
);

ALTER TYPE "public"."media_file_visibility" OWNER TO "postgres";

CREATE TYPE "public"."media_share_role" AS ENUM (
    'viewer',
    'editor'
);

ALTER TYPE "public"."media_share_role" OWNER TO "postgres";

CREATE TYPE "public"."object_share_role" AS ENUM (
    'user'
);

ALTER TYPE "public"."object_share_role" OWNER TO "postgres";

CREATE TYPE "public"."pipeline_role" AS ENUM (
    'viewer',
    'editor'
);

ALTER TYPE "public"."pipeline_role" OWNER TO "postgres";

CREATE TYPE "public"."set_share_role" AS ENUM (
    'user'
);

ALTER TYPE "public"."set_share_role" OWNER TO "postgres";

CREATE TYPE "public"."shotstack_credit_entry_kind" AS ENUM (
    'grant',
    'debit',
    'expiry',
    'adjustment'
);

ALTER TYPE "public"."shotstack_credit_entry_kind" OWNER TO "postgres";

CREATE TYPE "public"."storyline_output_kind" AS ENUM (
    'joined',
    'timeline_export',
    'template'
);

ALTER TYPE "public"."storyline_output_kind" OWNER TO "postgres";

CREATE TYPE "public"."storyline_share_role" AS ENUM (
    'user',
    'editor'
);

ALTER TYPE "public"."storyline_share_role" OWNER TO "postgres";

CREATE TYPE "public"."trend_topic_source" AS ENUM (
    'google_trends',
    'tiktok_hashtag',
    'facebook_watch',
    'x_explore',
    'pinterest_trends'
);

ALTER TYPE "public"."trend_topic_source" OWNER TO "postgres";

CREATE TYPE "public"."trend_topic_status" AS ENUM (
    'active',
    'lasted'
);

ALTER TYPE "public"."trend_topic_status" OWNER TO "postgres";

CREATE TYPE "public"."viral_scope" AS ENUM (
    'overall',
    'vertical'
);

ALTER TYPE "public"."viral_scope" OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."access_code_counts"() RETURNS TABLE("batch_id" "uuid", "codes" bigint, "uses" bigint)
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select k.batch_id, count(*), coalesce(sum(k.uses), 0)::bigint from public.access_codes k group by k.batch_id;
$$;

ALTER FUNCTION "public"."access_code_counts"() OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."bought_credits_used"("p_user_id" "uuid") RETURNS integer
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  select count(*)::integer
  from public.cloud_credit_spends s
  left join public.mcp_jobs j on j.id = s.job_id
  where s.user_id = p_user_id
    and coalesce(j.status, '') <> 'error';
$$;

ALTER FUNCTION "public"."bought_credits_used"("p_user_id" "uuid") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."bump_page_count"("p_page" "uuid", "p_block" "text", "p_kind" "text") RETURNS "void"
    LANGUAGE "sql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  insert into public.page_counts (page_id, block_id, kind, day, count)
  values (p_page, coalesce(p_block, ''), p_kind, current_date, 1)
  on conflict (page_id, block_id, kind, day) do update set count = public.page_counts.count + 1;
$$;

ALTER FUNCTION "public"."bump_page_count"("p_page" "uuid", "p_block" "text", "p_kind" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."claim_access_code"("p_product" "uuid", "p_code" "text", "p_user" "uuid", "p_note" "text") RETURNS "text"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
declare
  c record;
begin
  select k.id, k.uses, b.max_uses, b.active into c
    from public.access_codes k join public.access_code_batches b on b.id = k.batch_id
    where k.product_id = p_product and k.code = p_code
    for update of k;
  if not found or not c.active then return 'bad'; end if;
  if exists (select 1 from public.access_grants g where g.user_id = p_user and g.product_id = p_product) then return 'held'; end if;
  if exists (select 1 from public.access_code_uses u where u.code_id = c.id and u.user_id = p_user) then return 'used'; end if;
  if c.max_uses is not null and c.uses >= c.max_uses then return 'used'; end if;
  insert into public.access_grants (user_id, product_id, note) values (p_user, p_product, left(p_note, 200))
    on conflict (user_id, product_id) do nothing;
  if not found then return 'held'; end if;
  insert into public.access_code_uses (code_id, user_id) values (c.id, p_user);
  update public.access_codes set uses = uses + 1 where id = c.id;
  return 'ok';
end;
$$;

ALTER FUNCTION "public"."claim_access_code"("p_product" "uuid", "p_code" "text", "p_user" "uuid", "p_note" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."claim_guest_handle"("p_page" "uuid", "p_handle" "text") RETURNS "text"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  current_row public.handles%rowtype;
  existing public.handles%rowtype;
begin
  perform pg_advisory_xact_lock(hashtext('claim_guest_handle:' || p_page::text));

  select * into current_row from public.handles where page_id = p_page for update;
  if found then
    if current_row.handle = p_handle then
      return 'same';
    end if;
    if current_row.status = 'hidden' then
      return 'hidden';
    end if;
  end if;

  if public.stale_guest_handle(p_handle) and not exists (select 1 from public.handles where handle = p_handle and page_id = p_page) then
    delete from public.pages where id = (select page_id from public.handles where handle = p_handle);
  end if;

  select * into existing from public.handles where handle = p_handle for update;
  if found then
    if existing.status <> 'old' or existing.retired_at > now() - interval '6 months' then
      return 'taken';
    end if;
    delete from public.handles where handle = p_handle;
  end if;

  if current_row.handle is not null then
    delete from public.handles where handle = current_row.handle;
  end if;
  insert into public.handles (handle, page_id, status) values (p_handle, p_page, 'active');
  return 'ok';
exception
  when unique_violation then
    return 'taken';
end;
$$;

ALTER FUNCTION "public"."claim_guest_handle"("p_page" "uuid", "p_handle" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."claim_handle"("p_user" "uuid", "p_handle" "text") RETURNS "text"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  current_row public.handles%rowtype;
  existing public.handles%rowtype;
begin
  perform pg_advisory_xact_lock(hashtext('claim_handle:' || p_user::text));

  select * into current_row from public.handles where user_id = p_user and status in ('active', 'hidden') for update;
  if found then
    if current_row.handle = p_handle then
      return 'same';
    end if;
    if current_row.status = 'hidden' then
      return 'hidden';
    end if;
    if current_row.created_at > now() - interval '30 days' then
      return 'too_soon';
    end if;
  end if;

  if public.stale_guest_handle(p_handle) then
    delete from public.pages where id = (select page_id from public.handles where handle = p_handle);
  end if;

  select * into existing from public.handles where handle = p_handle for update;
  if found then
    if existing.user_id is distinct from p_user and (existing.status <> 'old' or existing.retired_at > now() - interval '6 months') then
      return 'taken';
    end if;
    delete from public.handles where handle = p_handle;
  end if;

  if current_row.handle is not null then
    update public.handles
      set status = 'old', retired_at = now(), points_to = p_handle
      where handle = current_row.handle;
  end if;
  update public.handles set points_to = p_handle where user_id = p_user and status = 'old';

  insert into public.handles (handle, user_id, status) values (p_handle, p_user, 'active');
  return 'ok';
exception
  when unique_violation then
    return 'taken';
end;
$$;

ALTER FUNCTION "public"."claim_handle"("p_user" "uuid", "p_handle" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."claim_mcp_jobs_v2"("p_runner_kind" "text", "p_instance_id" "text", "p_lanes" "text"[], "p_limit" integer DEFAULT 1, "p_user_id" "text" DEFAULT NULL::"text", "p_grace" "jsonb" DEFAULT NULL::"jsonb", "p_adopt" boolean DEFAULT false, "p_page" boolean DEFAULT false, "p_skip_user_ids" "text"[] DEFAULT NULL::"text"[], "p_exclude_ids" "uuid"[] DEFAULT NULL::"uuid"[], "p_job_ids" "uuid"[] DEFAULT NULL::"uuid"[], "p_peek" boolean DEFAULT false, "p_claimed_by" "text" DEFAULT NULL::"text") RETURNS TABLE("job_id" "uuid", "user_id" "text", "tool" "text", "args" "jsonb", "lane" "text", "priority" smallint, "prev_status" "text", "created_at" timestamp with time zone, "updated_at" timestamp with time zone, "queue_position" integer, "adopted" boolean, "adopted_from" "text", "lease_epoch" integer, "lease_until" timestamp with time zone, "progress" "jsonb", "result" "jsonb")
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
#variable_conflict use_column
declare
  v_now constant timestamptz := clock_timestamp();
  v_limit constant integer := least(greatest(coalesce(p_limit, 1), 1), 50);
  v_peek_max constant integer := least(greatest(8 * least(greatest(coalesce(p_limit, 1), 1), 50), 64), 200);
  -- The rows the fair order is taken over (see the header).
  v_scan constant integer := 500;
  v_owner constant text := coalesce(p_instance_id, p_claimed_by);
  -- lib/fleet/features.ts QWEN38_TEXT_TOOLS: __background never makes these background work.
  v_text_tools constant text[] := array['clip_generate_ideas', 'account_clip_ideas', 'generate_social_meta', 'director_ask'];
  v_adopt_lanes constant text[] := array['transcribe', 'vision_llm', 'vision_index', 'speakers'];
  v_max_grace_ms numeric := 0;
  v_ids uuid[];
  v_id uuid;
  v_row record;
  v_claimed integer := 0;
  v_epoch integer;
  v_until timestamptz;
  v_progress jsonb;
begin
  -- A claim needs a holder to write; a peek does not.
  if p_runner_kind is null or coalesce(cardinality(p_lanes), 0) = 0 or (v_owner is null and not p_peek) then
    return;
  end if;

  -- The longest grace in p_grace: rows older than this skip the per-stamp
  -- check, so their args are not read for it.
  if jsonb_typeof(p_grace) = 'object' then
    select coalesce(max(g.ms), 0) into v_max_grace_ms
      from jsonb_each(p_grace) l(lane, spec),
           lateral (
             select case when jsonb_typeof(v.value) = 'number' then (v.value #>> '{}')::numeric end as ms
               from jsonb_each(case when jsonb_typeof(l.spec) = 'object' then l.spec else '{}'::jsonb end) v
           ) g;
  end if;

  if p_job_ids is not null then
    select coalesce(array_agg(x.id order by x.ord), '{}'::uuid[]) into v_ids
      from unnest(p_job_ids) with ordinality x(id, ord)
     where x.id is not null and (p_exclude_ids is null or x.id <> all(p_exclude_ids));
  else
    -- Adoptions first (half-done work resumes), then pending rows in the fair
    -- order. The predicates here pick candidates; the lock below re-checks
    -- every one of them.
    with adoptable as (
      select j.id, j.updated_at
        from public.mcp_jobs j
       where p_adopt
         and j.status = 'running'
         and j.lane = any(p_lanes)
         and j.lane = any(v_adopt_lanes)
         and p_runner_kind = any(j.runner_kinds)
         and (p_exclude_ids is null or j.id <> all(p_exclude_ids))
         and (j.lease_until is null or j.lease_until < v_now)
         and j.updated_at < v_now - public.mcp_job_adopt_quiet_ms(j.lane) * interval '1 millisecond'
       order by j.updated_at, j.id
       limit 50
    ), eligible as (
      -- One lane at a time, so each scan reads idx_mcp_jobs_claim in its own
      -- order and stops after v_scan rows.
      select x.id, x.user_id, x.priority, x.created_at, x.queue_position
        from (select distinct unnest(p_lanes) as name) l
       cross join lateral (
      select j.id, j.user_id, j.priority, j.created_at, j.queue_position
        from public.mcp_jobs j
       where j.status = 'pending'
         and j.lane = l.name
         and p_runner_kind = any(j.runner_kinds)
         and (p_exclude_ids is null or j.id <> all(p_exclude_ids))
         and (j.not_before is null or j.not_before <= v_now)
         and (j.pin_instance_id is null
           or j.pin_instance_id = p_instance_id
           or (not p_page and j.pin_kind = 'soft' and j.pin_until <= v_now))
         and ((p_instance_id is not null and j.pin_instance_id = p_instance_id)
           or ((p_user_id is null or j.user_id = p_user_id)
             and (p_skip_user_ids is null or j.user_id <> all(p_skip_user_ids))))
         and (j.wait_on_job_id is null
           or not exists (
             select 1 from public.mcp_jobs w
              where w.id = j.wait_on_job_id and w.status in ('pending', 'running', 'paused')))
         and case
           when j.created_at <= v_now - v_max_grace_ms * interval '1 millisecond' then true
           else j.created_at <= v_now - coalesce(
             case
               when j.args @> '{"__browserIndex": true}' then p_grace -> j.lane -> 'offered'
               when j.args @> '{"__workerOnly": true}' or j.args @> '{"__comfyJob": true}'
                 or j.args @> '{"__sidecarJob": true}' then p_grace -> j.lane -> 'box_first'
               else p_grace -> j.lane -> 'plain'
             end #>> '{}', '0')::numeric * interval '1 millisecond'
         end
         and (p_page
           or not (j.args ?| array['__sessionId', '__deviceId'])
           or not coalesce(
             (jsonb_typeof(j.args -> '__sessionId') = 'string' and j.args ->> '__sessionId' <> '')
             or (jsonb_typeof(j.args -> '__deviceId') = 'string' and j.args ->> '__deviceId' <> ''), false)
           or (j.args @> '{"__background": true}' and not (j.tool = any(v_text_tools))))
       order by j.priority desc, j.created_at
       limit v_scan
      ) x
    ), ranked as (
      select e.id, e.priority, e.created_at,
             row_number() over (
               partition by e.user_id
               order by e.queue_position nulls last, e.priority desc, e.created_at, e.id) as user_rank
        from eligible e
    ), ordered as (
      select a.id, 0 as grp, 0::smallint as prio, 0::bigint as user_rank, a.updated_at as at
        from adoptable a
      union all
      select r.id, 1, r.priority, r.user_rank, r.created_at
        from ranked r
    )
    select coalesce(array_agg(o.id order by o.grp, o.prio desc, o.user_rank, o.at, o.id), '{}'::uuid[])
      into v_ids
      from ordered o;
  end if;

  if p_peek then
    return query
      select j.id, j.user_id, j.tool, j.args, j.lane, j.priority, j.status, j.created_at, j.updated_at,
             j.queue_position, j.status = 'running', case when j.status = 'running' then j.instance_id end,
             j.lease_epoch, j.lease_until, null::jsonb,
             case when j.status = 'running' then j.result end
        from unnest(v_ids) with ordinality u(id, ord)
        join public.mcp_jobs j on j.id = u.id
       where j.status in ('pending', 'running')
       order by u.ord
       limit v_peek_max;
    return;
  end if;

  foreach v_id in array v_ids loop
    exit when v_claimed >= v_limit;
    -- The lock, and the whole rule again on the row as it is now.
    select j.id, j.user_id, j.tool, j.args, j.lane, j.priority, j.status, j.created_at, j.updated_at,
           j.queue_position, j.instance_id, j.result
      into v_row
      from public.mcp_jobs j
     where j.id = v_id
       and j.lane = any(p_lanes)
       and p_runner_kind = any(j.runner_kinds)
       and (
         (j.status = 'pending'
           and (j.not_before is null or j.not_before <= v_now)
           and (j.pin_instance_id is null
             or j.pin_instance_id = p_instance_id
             or (not p_page and j.pin_kind = 'soft' and j.pin_until <= v_now))
           and ((p_instance_id is not null and j.pin_instance_id = p_instance_id)
             or ((p_user_id is null or j.user_id = p_user_id)
               and (p_skip_user_ids is null or j.user_id <> all(p_skip_user_ids))))
           and (j.wait_on_job_id is null
             or not exists (
               select 1 from public.mcp_jobs w
                where w.id = j.wait_on_job_id and w.status in ('pending', 'running', 'paused')))
           and j.created_at <= v_now - coalesce(
             case
               when j.args @> '{"__browserIndex": true}' then p_grace -> j.lane -> 'offered'
               when j.args @> '{"__workerOnly": true}' or j.args @> '{"__comfyJob": true}'
                 or j.args @> '{"__sidecarJob": true}' then p_grace -> j.lane -> 'box_first'
               else p_grace -> j.lane -> 'plain'
             end #>> '{}', '0')::numeric * interval '1 millisecond'
           and (p_page
             or not coalesce(
               (jsonb_typeof(j.args -> '__sessionId') = 'string' and j.args ->> '__sessionId' <> '')
               or (jsonb_typeof(j.args -> '__deviceId') = 'string' and j.args ->> '__deviceId' <> ''), false)
             or (j.args @> '{"__background": true}' and not (j.tool = any(v_text_tools)))))
         or (p_adopt
           and j.status = 'running'
           and j.lane = any(v_adopt_lanes)
           and (j.lease_until is null or j.lease_until < v_now)
           and j.updated_at < v_now - public.mcp_job_adopt_quiet_ms(j.lane) * interval '1 millisecond')
       )
       for update of j skip locked;
    -- Gone, taken, changed so the rule no longer holds, or locked by another
    -- claimer right now.
    continue when not found;

    if v_row.status = 'running' then
      update public.mcp_jobs j
         set claimed_by = coalesce(p_claimed_by, p_instance_id),
             instance_id = p_instance_id,
             lease_owner = v_owner,
             lease_epoch = j.lease_epoch + 1,
             lease_until = v_now + public.mcp_job_lease_ms(j.lane) * interval '1 millisecond',
             updated_at = v_now
       where j.id = v_row.id
      returning j.lease_epoch, j.lease_until, j.progress into v_epoch, v_until, v_progress;
    else
      -- The Salad loop's claim line (salad-worker/src/salad-job-loop.mjs),
      -- merged as mergeWorkerJobProgress merges it: the percentage never
      -- goes back.
      update public.mcp_jobs j
         set status = 'running',
             claimed_by = coalesce(p_claimed_by, p_instance_id),
             instance_id = p_instance_id,
             lease_owner = v_owner,
             lease_epoch = j.lease_epoch + 1,
             lease_until = v_now + public.mcp_job_lease_ms(j.lane) * interval '1 millisecond',
             started_at = coalesce(j.started_at, v_now),
             updated_at = v_now,
             progress = coalesce(case when jsonb_typeof(j.progress) = 'object' then j.progress end, '{}'::jsonb)
               || jsonb_build_object(
                 'progress', greatest(5, coalesce(
                   case when jsonb_typeof(j.progress -> 'progress') = 'number' then (j.progress ->> 'progress')::numeric end, 0)),
                 'message', 'Starting',
                 'phase', 'claimed')
       where j.id = v_row.id
      returning j.lease_epoch, j.lease_until, j.progress into v_epoch, v_until, v_progress;
    end if;

    v_claimed := v_claimed + 1;
    job_id := v_row.id;
    user_id := v_row.user_id;
    tool := v_row.tool;
    args := v_row.args;
    lane := v_row.lane;
    priority := v_row.priority;
    prev_status := v_row.status;
    created_at := v_row.created_at;
    updated_at := v_row.updated_at;
    queue_position := v_row.queue_position;
    adopted := v_row.status = 'running';
    adopted_from := case when v_row.status = 'running' then v_row.instance_id end;
    lease_epoch := v_epoch;
    lease_until := v_until;
    progress := v_progress;
    result := case when v_row.status = 'running' then v_row.result end;
    return next;
  end loop;
end
$$;

ALTER FUNCTION "public"."claim_mcp_jobs_v2"("p_runner_kind" "text", "p_instance_id" "text", "p_lanes" "text"[], "p_limit" integer, "p_user_id" "text", "p_grace" "jsonb", "p_adopt" boolean, "p_page" boolean, "p_skip_user_ids" "text"[], "p_exclude_ids" "uuid"[], "p_job_ids" "uuid"[], "p_peek" boolean, "p_claimed_by" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."claim_trial"("p_user_id" "uuid", "p_ip_hash" "text", "p_max_accounts" integer DEFAULT 3) RETURNS boolean
    LANGUAGE "plpgsql"
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
declare
  v_blocked boolean;
  v_recent integer;
begin
  select blocked into v_blocked from public.trial_claims where user_id = p_user_id;
  if found then
    return v_blocked;
  end if;

  perform pg_advisory_xact_lock(hashtext('trial_ip:' || p_ip_hash));

  select count(*)::integer into v_recent
  from public.trial_claims
  where ip_hash = p_ip_hash
    and not blocked
    and created_at > now() - interval '24 hours';

  v_blocked := v_recent >= p_max_accounts;
  insert into public.trial_claims (user_id, ip_hash, blocked)
  values (p_user_id, p_ip_hash, v_blocked)
  on conflict (user_id) do nothing;
  select blocked into v_blocked from public.trial_claims where user_id = p_user_id;
  return v_blocked;
end;
$$;

ALTER FUNCTION "public"."claim_trial"("p_user_id" "uuid", "p_ip_hash" "text", "p_max_accounts" integer) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."consume_bought_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid" DEFAULT NULL::"uuid", "p_total" integer DEFAULT 0) RETURNS TABLE("granted" boolean, "remaining" integer)
    LANGUAGE "plpgsql"
    SET "search_path" TO 'public'
    AS $$
declare
  v_row public.cloud_credit_spends%rowtype;
  v_have_row boolean;
  v_failed boolean := false;
  v_used integer;
begin
  perform pg_advisory_xact_lock(hashtext(p_user_id::text || ':bought-credits'));

  select * into v_row from public.cloud_credit_spends
  where user_id = p_user_id and bucket = p_bucket and ref_id = p_ref_id;
  v_have_row := found;

  if v_have_row then
    select coalesce(j.status, '') = 'error' into v_failed
    from public.cloud_credit_spends s
    left join public.mcp_jobs j on j.id = s.job_id
    where s.id = v_row.id;
    if not coalesce(v_failed, false) then
      if v_row.job_id is null and p_job_id is not null then
        update public.cloud_credit_spends set job_id = p_job_id where id = v_row.id;
      end if;
      return query select true, greatest(p_total - public.bought_credits_used(p_user_id), 0);
      return;
    end if;
  end if;

  v_used := public.bought_credits_used(p_user_id);
  if v_used >= p_total then
    return query select false, 0;
    return;
  end if;

  if v_have_row then
    -- Its job failed, so the credit came back: this spend reuses the row.
    update public.cloud_credit_spends set job_id = p_job_id, created_at = now() where id = v_row.id;
  else
    insert into public.cloud_credit_spends (user_id, bucket, ref_id, job_id)
    values (p_user_id, p_bucket, p_ref_id, p_job_id);
  end if;

  return query select true, greatest(p_total - public.bought_credits_used(p_user_id), 0);
end;
$$;

ALTER FUNCTION "public"."consume_bought_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid", "p_total" integer) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."consume_trial_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid" DEFAULT NULL::"uuid", "p_scope" "text" DEFAULT ''::"text") RETURNS TABLE("granted" boolean, "remaining" integer)
    LANGUAGE "plpgsql"
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
declare
  v_limit integer;
  v_pool text;
  v_file boolean;
  v_pool_limit integer;
  v_cycle_start timestamptz;
  v_row public.trial_credit_usage%rowtype;
  v_job_failed boolean;
  v_bucket_used integer;
  v_pool_used integer;
  v_left integer;
  v_paid boolean := false;
  v_have_row boolean;
begin
  select credit_limit, pool, file_credit into v_limit, v_pool, v_file
  from public.trial_credit_limits where bucket = p_bucket;
  if v_limit is null then
    return query select false, 0;
    return;
  end if;
  if v_pool is not null then
    select credit_limit into v_pool_limit from public.trial_pool_limits where pool = v_pool;
  end if;
  select cycle_start into v_cycle_start from public.trial_cycle_bounds(p_user_id);

  perform pg_advisory_xact_lock(hashtext(p_user_id::text || ':' || coalesce(v_pool, p_bucket)));

  select * into v_row from public.trial_credit_usage
  where user_id = p_user_id and bucket = p_bucket and ref_id = p_ref_id;
  v_have_row := found;

  if v_have_row and v_row.created_at >= v_cycle_start then
    select coalesce(j.status, '') = 'error' into v_job_failed
    from public.trial_credit_usage u
    left join public.mcp_jobs j on j.id = u.job_id
    where u.id = v_row.id;
    if not coalesce(v_job_failed, false) then
      if v_row.job_id is null and p_job_id is not null then
        update public.trial_credit_usage set job_id = p_job_id, updated_at = now() where id = v_row.id;
      end if;
      v_left := v_limit - public.trial_credits_used(p_user_id, p_bucket, p_scope);
      if v_pool_limit is not null then
        v_left := least(v_left, v_pool_limit - public.trial_pool_used(p_user_id, v_pool));
      end if;
      return query select true, greatest(v_left, 0);
      return;
    end if;
  end if;

  if v_file then
    select exists (
      select 1
      from public.trial_credit_usage u
      join public.trial_credit_limits l on l.bucket = u.bucket
      left join public.mcp_jobs j on j.id = u.job_id
      where u.user_id = p_user_id
        and l.file_credit
        and l.pool is not distinct from v_pool
        and u.bucket <> p_bucket
        and u.ref_id = p_ref_id
        and u.created_at >= v_cycle_start
        and coalesce(j.status, '') <> 'error'
    ) into v_paid;
  end if;

  if not v_paid then
    v_bucket_used := public.trial_credits_used(p_user_id, p_bucket, p_scope);
    if v_bucket_used >= v_limit then
      return query select false, 0;
      return;
    end if;
    if v_pool_limit is not null then
      v_pool_used := public.trial_pool_used(p_user_id, v_pool);
      if v_pool_used >= v_pool_limit then
        return query select false, 0;
        return;
      end if;
    end if;
  end if;

  if v_have_row then
    update public.trial_credit_usage
    set job_id = p_job_id, scope = coalesce(p_scope, ''), created_at = now(), updated_at = now()
    where id = v_row.id;
  else
    insert into public.trial_credit_usage (user_id, bucket, scope, ref_id, job_id)
    values (p_user_id, p_bucket, coalesce(p_scope, ''), p_ref_id, p_job_id);
  end if;

  v_left := v_limit - public.trial_credits_used(p_user_id, p_bucket, p_scope);
  if v_pool_limit is not null then
    v_left := least(v_left, v_pool_limit - public.trial_pool_used(p_user_id, v_pool));
  end if;
  return query select true, greatest(v_left, 0);
end;
$$;

ALTER FUNCTION "public"."consume_trial_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid", "p_scope" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."count_storage_refs"("p_ref" "text", "p_user" "uuid") RETURNS integer
    LANGUAGE "plpgsql" STABLE
    SET "search_path" TO ''
    AS $_$
declare
  r record;
  total integer := 0;
  n integer;
  exists_col boolean;
begin
  if coalesce(p_ref, '') = '' then return 0; end if;
  for r in select distinct * from public.storage_ref_columns() loop
    select exists (
      select 1 from information_schema.columns c
      where c.table_schema = 'public' and c.table_name = r.table_name and c.column_name = r.column_name
    ) into exists_col;
    if not exists_col then continue; end if;
    execute format('select count(*)::integer from public.%I where strpos(%I::text, $1) > 0', r.table_name, r.column_name)
      into n using p_ref;
    total := total + n;
  end loop;
  if p_user is not null then
    select count(*)::integer into n from public.mcp_jobs
      where user_id = p_user::text and strpos(result::text, p_ref) > 0;
    total := total + n;
  end if;
  return total;
end;
$_$;

ALTER FUNCTION "public"."count_storage_refs"("p_ref" "text", "p_user" "uuid") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."count_storage_url_refs"("p_url" "text") RETURNS integer
    LANGUAGE "plpgsql" STABLE
    SET "search_path" TO ''
    AS $_$
declare
  r record;
  total integer := 0;
  n integer;
  exists_col boolean;
begin
  if coalesce(p_url, '') = '' then return 0; end if;
  for r in select * from public.storage_url_columns() loop
    select exists (
      select 1 from information_schema.columns c
      where c.table_schema = 'public' and c.table_name = r.table_name and c.column_name = r.column_name
    ) into exists_col;
    if not exists_col then continue; end if;
    execute format('select count(*)::integer from public.%I where strpos(%I::text, $1) > 0', r.table_name, r.column_name)
      into n using p_url;
    total := total + n;
  end loop;
  return total;
end;
$_$;

ALTER FUNCTION "public"."count_storage_url_refs"("p_url" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."fill_moment_spans"("p_provider" "text", "p_file_id" "text") RETURNS integer
    LANGUAGE "plpgsql"
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
declare
  v_duration double precision;
  v_count integer;
begin
  select coalesce(
    (select v.duration_sec
       from public.source_vision_index v
      where v.provider = p_provider and v.provider_file_id = p_file_id),
    (select nullif(e.transcript_json->>'duration_sec', '')::double precision
       from public.external_media_transcripts e
      where e.provider = p_provider and e.provider_file_id = p_file_id)
  ) into v_duration;

  with nxt as (
    select m.id,
           lead(m.t_sec) over (partition by m.model order by m.t_sec) as next_t
      from public.source_moments m
     where m.provider = p_provider
       and m.provider_file_id = p_file_id
       and m.kind = 'scene'
  ),
  span as (
    select nxt.id,
           coalesce(nxt.next_t, case when v_duration > m.t_sec then v_duration end) as t_end
      from nxt
      join public.source_moments m on m.id = nxt.id
     where m.t_end_sec is null
  )
  update public.source_moments m
     set t_end_sec = span.t_end
    from span
   where m.id = span.id
     and span.t_end is not null;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

ALTER FUNCTION "public"."fill_moment_spans"("p_provider" "text", "p_file_id" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."finish_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_status" "text", "p_result" "jsonb" DEFAULT NULL::"jsonb", "p_error" "text" DEFAULT NULL::"text", "p_duration_ms" integer DEFAULT NULL::integer) RETURNS "text"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
#variable_conflict use_column
declare
  v_now constant timestamptz := clock_timestamp();
  v_id uuid;
  v_state text;
begin
  if p_status is null or p_status not in ('done', 'error') then
    raise exception 'finish_mcp_job: status must be done or error, not %', coalesce(p_status, 'null');
  end if;
  update public.mcp_jobs j
     set status = p_status,
         result = case when p_result is null then j.result else p_result end,
         error = case when p_status = 'error' then p_error else j.error end,
         duration_ms = coalesce(p_duration_ms, j.duration_ms),
         finished_at = v_now,
         lease_until = null,
         updated_at = v_now
   where j.id = p_job_id
     and (j.status = 'running' or (p_status = 'done' and j.status = 'paused'))
     and j.lease_owner is not distinct from p_owner
     and j.lease_epoch = p_epoch
  returning j.id into v_id;
  if v_id is not null then
    return 'ok';
  end if;
  select public.mcp_job_holder_state(j.status, j.error, j.lease_owner, j.lease_epoch, p_owner, p_epoch)
    into v_state
    from public.mcp_jobs j where j.id = p_job_id;
  return coalesce(v_state, 'missing');
end
$$;

ALTER FUNCTION "public"."finish_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_status" "text", "p_result" "jsonb", "p_error" "text", "p_duration_ms" integer) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."fleet_agent_unlock"() RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
begin
  update public.fleet_agent_lock
     set locked_until = '-infinity'
   where id;
end;
$$;

ALTER FUNCTION "public"."fleet_agent_unlock"() OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."get_pool_storage_usage"("p_user_ids" "uuid"[], "p_shared_location_id" "text") RETURNS TABLE("supabase_bytes" bigint, "shared_ghl_bytes" bigint, "shared_ghl_unsized" integer, "store_bytes" bigint)
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select
    (
      select coalesce(sum((o.metadata->>'size')::bigint), 0)::bigint
      from storage.objects o
      where o.bucket_id in ('post-media', 'post-media-private')
        and o.name like any (array(select u::text || '/%' from unnest(p_user_ids) as u))
    ),
    (
      select coalesce(sum(s.size_bytes), 0)::bigint
      from public.storage_objects s
      where s.user_id = any (p_user_ids::text[])
        and s.provider = 'ghl'
        and s.ghl_location_id = p_shared_location_id
        and s.deleted_at is null
        and s.kind is distinct from 'trial-output'
    ),
    (
      select count(*)::integer
      from public.storage_objects s
      where s.user_id = any (p_user_ids::text[])
        and s.provider = 'ghl'
        and s.ghl_location_id = p_shared_location_id
        and s.deleted_at is null
        and s.size_bytes is null
        and s.kind is distinct from 'trial-output'
    ),
    (
      select coalesce(sum(s.size_bytes), 0)::bigint
      from public.storage_objects s
      where s.user_id = any (p_user_ids::text[])
        and s.counted
        and s.store not in ('highlevel', 'supabase', 'box')
        and s.deleted_at is null
        and s.kind is distinct from 'trial-output'
    );
$$;

ALTER FUNCTION "public"."get_pool_storage_usage"("p_user_ids" "uuid"[], "p_shared_location_id" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."get_user_storage_stats"("p_user_prefix" "text", "p_bucket_ids" "text"[]) RETURNS TABLE("bucket_id" "text", "file_count" bigint, "total_bytes" bigint)
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select
    o.bucket_id::text,
    count(*)::bigint as file_count,
    coalesce(sum((o.metadata->>'size')::bigint), 0)::bigint as total_bytes
  from storage.objects o
  where o.bucket_id = any(p_bucket_ids)
    and o.name like p_user_prefix || '%'
  group by o.bucket_id;
$$;

ALTER FUNCTION "public"."get_user_storage_stats"("p_user_prefix" "text", "p_bucket_ids" "text"[]) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."get_user_storage_usage"("p_user_id" "uuid", "p_shared_location_id" "text") RETURNS TABLE("supabase_bytes" bigint, "shared_ghl_bytes" bigint, "shared_ghl_unsized" integer, "store_bytes" bigint)
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select
    (
      select coalesce(sum((o.metadata->>'size')::bigint), 0)::bigint
      from storage.objects o
      where o.bucket_id in ('post-media', 'post-media-private')
        and o.name like p_user_id::text || '/%'
    ),
    (
      select coalesce(sum(s.size_bytes), 0)::bigint
      from public.storage_objects s
      where s.user_id = p_user_id::text
        and s.provider = 'ghl'
        and s.ghl_location_id = p_shared_location_id
        and s.deleted_at is null
        and s.kind is distinct from 'trial-output'
    ),
    (
      select count(*)::integer
      from public.storage_objects s
      where s.user_id = p_user_id::text
        and s.provider = 'ghl'
        and s.ghl_location_id = p_shared_location_id
        and s.deleted_at is null
        and s.size_bytes is null
        and s.kind is distinct from 'trial-output'
    ),
    (
      select coalesce(sum(s.size_bytes), 0)::bigint
      from public.storage_objects s
      where s.user_id = p_user_id::text
        and s.counted
        and s.store not in ('highlevel', 'supabase', 'box')
        and s.deleted_at is null
        and s.kind is distinct from 'trial-output'
    );
$$;

ALTER FUNCTION "public"."get_user_storage_usage"("p_user_id" "uuid", "p_shared_location_id" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."library_set_owner"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
begin
  if new.owner_user_id is null then
    select u.id into new.owner_user_id
    from public.users u
    where u.library_id = new.library_id
    limit 1;
  end if;
  return new;
end;
$$;

ALTER FUNCTION "public"."library_set_owner"() OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."list_user_storage_files"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_limit" integer DEFAULT 100, "p_offset" integer DEFAULT 0) RETURNS TABLE("id" "uuid", "bucket_id" "text", "name" "text", "metadata" "jsonb", "created_at" timestamp with time zone)
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select o.id, o.bucket_id::text, o.name, o.metadata, o.created_at
  from storage.objects o
  where o.bucket_id = any(p_bucket_ids)
    and o.name like p_user_prefix || '%'
  order by o.created_at desc
  limit p_limit
  offset p_offset;
$$;

ALTER FUNCTION "public"."list_user_storage_files"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_limit" integer, "p_offset" integer) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."mcp_job_adopt_quiet_ms"("p_lane" "text") RETURNS integer
    LANGUAGE "sql" IMMUTABLE PARALLEL SAFE
    SET "search_path" TO ''
    AS $$
  select case
    when p_lane = 'transcribe' then 180000
    when p_lane in ('vision_llm', 'vision_index', 'speakers') then 60000
  end
$$;

ALTER FUNCTION "public"."mcp_job_adopt_quiet_ms"("p_lane" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."mcp_job_holder_state"("p_status" "text", "p_error" "text", "p_lease_owner" "text", "p_lease_epoch" integer, "p_owner" "text", "p_epoch" integer) RETURNS "text"
    LANGUAGE "sql" IMMUTABLE PARALLEL SAFE
    SET "search_path" TO ''
    AS $$
  select case
    when p_status is null then 'missing'
    when p_status = 'error' and p_error = 'Cancelled by caller' then 'cancelled'
    when p_status in ('done', 'error', 'paused') then p_status
    when p_status = 'running' and p_lease_owner is not distinct from p_owner and p_lease_epoch = p_epoch then 'ok'
    else 'lost'
  end
$$;

ALTER FUNCTION "public"."mcp_job_holder_state"("p_status" "text", "p_error" "text", "p_lease_owner" "text", "p_lease_epoch" integer, "p_owner" "text", "p_epoch" integer) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."mcp_job_lane_for"("p_tool" "text", "p_args" "jsonb") RETURNS "text"
    LANGUAGE "sql" IMMUTABLE PARALLEL SAFE
    SET "search_path" TO ''
    AS $$
  select case
    when p_tool is null or p_tool = '' then null
    when p_tool in ('source_transcribe', 'project_transcribe') then 'transcribe'
    when p_tool = 'source_index_speakers' then 'speakers'
    when p_tool in ('source_index_vision', 'source_index_segments', 'source_search_vision', 'source_embed_cards') then 'vision_index'
    when p_tool in ('media_understand', 'queue_qc_render', 'source_index_moments') then 'vision_llm'
    when p_tool = 'editor_compare_media' then 'compare'
    when p_tool in ('object_bake_blender', 'object_edit_mesh', 'set_generate_room') then 'blender'
    when p_tool in ('editor_generate_image', 'editor_animate_image')
      and lower(btrim(p_args ->> 'provider', E' \t\r\n')) = 'chrome' then 'editor'
    when p_tool in ('editor_generate_image', 'editor_compose_image', 'editor_animate_image', 'editor_generate_mesh',
      'editor_generate_product_mesh', 'editor_animate_scene', 'editor_upscale_video', 'editor_interview') then 'comfy'
    when p_tool in ('clip_generate_ideas', 'generate_social_meta', 'director_ask',
      'translate') then 'language'
    when p_tool in ('template_render_video', 'template_render_gif', 'template_render_audio', 'generate_run',
      'generate_videos_from_clips', 'generate_videos_from_csv', 'queue_render_frames', 'editor_export_video',
      'editor_export_audio', 'editor_render_gif', 'editor_prepare_export_sources') then 'render'
    when p_tool in ('set_build_tour', 'template_author', 'template_component_insert', 'avatar_assemble_in_editor',
      'template_render_image', 'ai_create_cloned_voice', 'ai_preview_voice', 'ai_load_model') then 'editor'
    -- Tab-only page tools: the user's own browser and its local data.
    when p_tool in ('provider_browse', 'product_lab_attach_local_document', 'product_lab_list_local_documents',
      'rss_poll_feed', 'source_rechunk', 'template_component_save', 'trend_poll', 'website_poll_source') then 'editor'
    when starts_with(p_tool, 'editor_') then 'editor'
    when p_tool = 'look_plan_ideas' then 'server'
    else 'editor'
  end
$$;

ALTER FUNCTION "public"."mcp_job_lane_for"("p_tool" "text", "p_args" "jsonb") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."mcp_job_lease_ms"("p_lane" "text") RETURNS integer
    LANGUAGE "sql" IMMUTABLE PARALLEL SAFE
    SET "search_path" TO ''
    AS $$
  select case when p_lane = 'transcribe' then 180000 else 120000 end
$$;

ALTER FUNCTION "public"."mcp_job_lease_ms"("p_lane" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."mcp_job_priority_for"("p_args" "jsonb") RETURNS smallint
    LANGUAGE "plpgsql" IMMUTABLE PARALLEL SAFE
    SET "search_path" TO ''
    AS $$
declare
  a constant jsonb := coalesce(p_args, '{}'::jsonb);
  v_background constant boolean := a @> '{"__background": true}' or a @> '{"__platform": true}';
  v_base constant integer := case when v_background then 20 else 30 end;
  v_set numeric;
  v_priority numeric;
begin
  if jsonb_typeof(a -> '__priority') is distinct from 'number' then
    return v_base;
  end if;
  v_set := round((a ->> '__priority')::numeric);
  if v_background then
    v_priority := case when v_set >= 20 then 20 else least(20, v_base + least(v_set, 0)) end;
  else
    v_priority := case when v_set >= 20 then least(v_set, 80) else v_base + v_set end;
  end if;
  return greatest(least(v_priority, 80), 0)::smallint;
end
$$;

ALTER FUNCTION "public"."mcp_job_priority_for"("p_args" "jsonb") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."mcp_job_runner_kinds_for"("p_tool" "text", "p_args" "jsonb") RETURNS "text"[]
    LANGUAGE "plpgsql" IMMUTABLE PARALLEL SAFE
    SET "search_path" TO ''
    AS $_$
declare
  v_lane constant text := public.mcp_job_lane_for(p_tool, p_args);
  a constant jsonb := coalesce(p_args, '{}'::jsonb);
  v_ws constant text := E' \t\r\n';
  v_tab_only constant boolean := a @> '{"__tabOnly": true}';
  v_offered constant boolean := a @> '{"__browserIndex": true}' or a @> '{"__tabOnly": true}';
  -- A box pin, as the lanes trigger reads it (pin_instance_id). A page takes
  -- a pinned row only on that box (mcp-relay-client.ts:1110-1117), so never
  -- the user's tab (row 5).
  v_pinned constant boolean := coalesce(jsonb_typeof(a -> '__instanceId') = 'string'
    and btrim(a ->> '__instanceId', v_ws) <> '', false);
  v_tab constant boolean := not (a @> '{"__workerOnly": true}' or a @> '{"__comfyJob": true}'
    or a @> '{"__sidecarJob": true}') and not v_pinned;
  -- A box's Chrome page on vision work: it still takes a __sidecarJob row
  -- stamped for it (__editorVision, mcp-relay-client.ts:979-984), never a
  -- __comfyJob one (:969).
  v_page constant boolean := not a @> '{"__comfyJob": true}';
  -- A page on transcription, language, render and editor work (the tab, a
  -- box's Chrome, the light editor): neither stamp (row 1).
  v_page_plain constant boolean := not (a @> '{"__comfyJob": true}' or a @> '{"__sidecarJob": true}');
  -- editor-vision-fallback.ts:202 editorVisionCapable: a describe mode the
  -- picture model in Chrome answers (understand-route.ts:22), or a timeline.
  v_sees constant boolean := p_tool is distinct from 'media_understand'
    or a @> '{"clipTimeline": true}'
    or coalesce(jsonb_typeof(a -> 'mode'), 'null') = 'null'
    or (jsonb_typeof(a -> 'mode') = 'string' and a ->> 'mode' in ('describe', 'ask', 'compare', 'objects', 'ocr'));
  -- browser-editor-replica.ts:170 isFullEditorOnlyTool: SD-Turbo, JoyVASA,
  -- Chatterbox (a clone voice anywhere in voiceId, voiceIds or cast; for
  -- ai_load_model only the category counts). Not the captions: every editor
  -- tier has Whisper (row 3). An absent key reads as null here, hence the
  -- coalesce.
  v_full_editor constant boolean := coalesce(
    (p_tool in ('editor_generate_image', 'editor_animate_image') and lower(btrim(a ->> 'provider', v_ws)) = 'chrome')
    or p_tool in ('editor_generate_portrait', 'ai_create_cloned_voice', 'ai_preview_voice')
    or case when p_tool = 'ai_load_model' then a ->> 'category' in ('txt2img', 'talkingPortrait')
      else a @? 'strict $.voiceId ? (@ starts with "clone:")'
        or a @? 'strict $.voiceIds[*] ? (@ starts with "clone:")'
        or a @? 'strict $.cast[*] ? (@.voiceId starts with "clone:")' end, false);
  -- The browser-editor scan: editor_* less what the Comfy box holds
  -- (pending-scan.ts:110-120 editorToolsHeldByComfy). Of those, only a
  -- Chrome animation reaches the editor lane (row 4).
  v_box_scan constant boolean := p_tool not in ('editor_compose_image', 'editor_animate_image', 'editor_generate_mesh',
    'editor_generate_product_mesh', 'editor_animate_scene', 'editor_upscale_video', 'editor_interview',
    'editor_compare_media');
  v_kinds text[];
begin
  if v_lane is null then
    return null;
  end if;
  case v_lane
    when 'transcribe' then
      v_kinds := array['salad_transcribe', case when v_tab then 'tab' end, case when v_page_plain then 'box_chrome' end];
    when 'vision_llm' then
      v_kinds := array[case when v_offered and v_tab and v_sees then 'tab' end, 'salad_vision',
        case when v_page and v_sees then 'box_chrome' end];
    when 'vision_index' then
      v_kinds := array[case when v_offered and v_tab then 'tab' end, 'salad_vision',
        case when v_page then 'box_chrome' end];
    when 'speakers' then
      -- An editor box's Chrome runs the tab's voice separator as the vision
      -- backup (editor-vision-fallback.ts), as in the vision_index arm.
      v_kinds := array[case when v_offered and v_tab then 'tab' end, 'salad_vision',
        case when v_page then 'box_chrome' end];
    when 'compare' then
      -- The owner's own GPU machine (lib/fleet/own-gpu.ts) takes its compare.
      v_kinds := array[case when v_offered and v_tab then 'tab' end, 'clore_comfy', 'own_gpu',
        case when v_page then 'box_chrome' end];
    when 'comfy' then
      -- The owner's own GPU machine runs no mesh (lib/fleet/own-gpu.ts). A
      -- tab draws only a picture not sent to Comfy (lane-liveness.ts).
      v_kinds := array['clore_comfy',
        case when p_tool not in ('editor_generate_mesh', 'editor_generate_product_mesh') then 'own_gpu' end,
        case when p_tool = 'editor_generate_image' and v_tab
          and lower(btrim(coalesce(a ->> 'provider', ''), v_ws)) <> 'comfy' then 'tab' end];
    when 'blender' then
      -- The Comfy image's Blender, and a person's own Space built with it (stage 4).
      v_kinds := array['clore_comfy', 'box_chrome_light'];
    when 'language' then
      if p_tool = 'translate' then
        v_kinds := array[case when v_tab then 'tab' end];
      else
        -- The tab, then the 9B editor's controller (features.ts). director_ask
        -- has no tab handler; the 9B editor answers it. The controller runs a
        -- __comfyJob row (row 2).
        v_kinds := array[case when v_tab and p_tool <> 'director_ask' then 'tab' end,
          'box_chrome'];
      end if;
    when 'render', 'editor' then
      -- No box scan lists an editor-lane tool outside editor_* and the named
      -- edit tools (pending-scan.ts BROWSER_EDITOR_NAMED_EDIT_TOOLS): the
      -- tab-only page tools and any tool mcp_job_lane_for does not name.
      if v_lane = 'editor' and not starts_with(p_tool, 'editor_')
          and p_tool not in ('set_build_tour', 'template_author', 'template_component_insert', 'avatar_assemble_in_editor',
            'template_render_image', 'ai_create_cloned_voice', 'ai_preview_voice', 'ai_load_model') then
        v_kinds := array[case when v_tab then 'tab' end];
      else
        -- The tab, then a box. Both claim in a page.
        v_kinds := array[case when v_tab then 'tab' end,
          case when v_box_scan and v_page_plain then 'box_chrome' end,
          case when v_box_scan and v_page_plain and not v_full_editor then 'box_chrome_light' end];
      end if;
    else
      -- server: run by the app, never claimed.
      v_kinds := '{}'::text[];
  end case;
  if v_tab_only then
    v_kinds := case when 'tab' = any(v_kinds) then array['tab'] else '{}'::text[] end;
  end if;
  return array_remove(v_kinds, null);
end
$_$;

ALTER FUNCTION "public"."mcp_job_runner_kinds_for"("p_tool" "text", "p_args" "jsonb") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."mcp_job_soft_pin_ms"() RETURNS integer
    LANGUAGE "plpgsql" STABLE PARALLEL SAFE
    SET "search_path" TO ''
    AS $_$
declare
  v constant text := lower(btrim(coalesce(current_setting('app.job_soft_pin_ms', true), ''), E' \t\r\n'));
begin
  if v = '' then
    return 300000;
  end if;
  if v in ('off', 'false', 'no') then
    return 0;
  end if;
  -- A number as Number() reads one (5, -5, 2.5, .5, 1e5); the bounds keep
  -- the cast from failing a write.
  if v ~ '^[+-]?([0-9]{1,30}(\.[0-9]{0,30})?|\.[0-9]{1,30})(e[+-]?[0-9]{1,3})?$' then
    return greatest(0, least(floor(v::numeric), 2147483647))::integer;
  end if;
  return 300000;
end
$_$;

ALTER FUNCTION "public"."mcp_job_soft_pin_ms"() OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."mcp_jobs_backfill_lanes"("p_limit" integer DEFAULT 500, "p_after_created_at" timestamp with time zone DEFAULT NULL::timestamp with time zone, "p_after_id" "uuid" DEFAULT NULL::"uuid", "p_refill" boolean DEFAULT false) RETURNS TABLE("filled" integer, "last_created_at" timestamp with time zone, "last_id" "uuid")
    LANGUAGE "sql"
    SET "search_path" TO ''
    AS $$
  with picked as (
    select j.id
      from public.mcp_jobs j
     where j.status in ('pending', 'running', 'paused')
       and (p_refill or j.lane_version is null)
       and (p_after_created_at is null
         or j.created_at > p_after_created_at
         or (j.created_at = p_after_created_at
           and j.id > coalesce(p_after_id, '00000000-0000-0000-0000-000000000000'::uuid)))
     order by j.created_at, j.id
     limit least(greatest(coalesce(p_limit, 500), 1), 500)
       for update of j skip locked
  ), touched as (
    update public.mcp_jobs j
       set tool = j.tool
      from picked p
     where j.id = p.id
    returning j.id, j.created_at
  )
  select count(*)::integer,
         max(t.created_at),
         (array_agg(t.id order by t.created_at desc, t.id desc))[1]
    from touched t
$$;

ALTER FUNCTION "public"."mcp_jobs_backfill_lanes"("p_limit" integer, "p_after_created_at" timestamp with time zone, "p_after_id" "uuid", "p_refill" boolean) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."mcp_jobs_fill_host_tag"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO 'public'
    AS $_$
declare
  v_conn text := new.args -> '__host' ->> 'host_connection_id';
  v_user text := new.args -> '__host' ->> 'host_user_id';
begin
  if v_conn ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     and length(v_user) between 1 and 128 then
    new.host_connection_id := v_conn::uuid;
    new.host_user_id := v_user;
  end if;
  return new;
end;
$_$;

ALTER FUNCTION "public"."mcp_jobs_fill_host_tag"() OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."mcp_jobs_fill_lane"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $_$
declare
  -- Read once. On the backfill's UPDATE OF tool, NEW.args is the stored
  -- value, maybe TOASTed, and every -> below would decompress it again.
  a constant jsonb := coalesce(new.args, '{}'::jsonb) || '{}'::jsonb;
  v_ws constant text := E' \t\r\n';
  v_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_pin text;
  v_at numeric;
  v_ms integer;
begin
  new.lane := public.mcp_job_lane_for(new.tool, a);
  new.runner_kinds := public.mcp_job_runner_kinds_for(new.tool, a);
  new.priority := public.mcp_job_priority_for(a);

  new.parent_job_id := case when jsonb_typeof(a -> '__parentJobId') = 'string'
    and btrim(a ->> '__parentJobId', v_ws) ~* v_uuid then btrim(a ->> '__parentJobId', v_ws)::uuid end;
  new.batch_id := case when jsonb_typeof(a -> '__batchId') = 'string'
    then nullif(btrim(a ->> '__batchId', v_ws), '') end;
  new.wait_on_job_id := case when jsonb_typeof(a -> '__visionWait') = 'string'
    and btrim(a ->> '__visionWait', v_ws) ~* v_uuid then btrim(a ->> '__visionWait', v_ws)::uuid end;
  -- Epoch ms (app/api/worker/jobs/route.ts:238,253; lib/mcp-job-pause.ts:89).
  v_at := case jsonb_typeof(a -> '__requeuedAt')
    when 'number' then (a ->> '__requeuedAt')::numeric
    when 'string' then case when btrim(a ->> '__requeuedAt', v_ws) ~ '^[0-9]{1,15}(\.[0-9]+)?$'
      then btrim(a ->> '__requeuedAt', v_ws)::numeric end
  end;
  new.requeued_at := case when v_at > 0 and v_at < 100000000000000
    then to_timestamp((v_at / 1000)::double precision) end;

  v_pin := case when jsonb_typeof(a -> '__instanceId') = 'string'
    then nullif(btrim(a ->> '__instanceId', v_ws), '') end;
  new.pin_instance_id := v_pin;
  new.pin_kind := null;
  new.pin_until := null;
  if v_pin is not null then
    v_ms := 0;
    -- lib/fleet/retry-pin.ts:97 softPinTool = features.ts:316 isSidecarTool,
    -- and not retry-pin.ts:41 isHardPin.
    -- (An absent key reads as null, hence the coalesce.)
    if new.tool in ('queue_qc_render', 'editor_compare_media', 'media_understand', 'source_index_vision',
        'source_index_moments', 'source_index_segments', 'source_search_vision', 'source_index_speakers',
        'source_embed_cards', 'set_generate_room', 'object_bake_blender', 'object_edit_mesh')
      and not coalesce(
        a @> '{"__pinHard": true}'
        or (jsonb_typeof(a -> '__sessionId') = 'string' and btrim(a ->> '__sessionId', v_ws) <> '')
        or (jsonb_typeof(a -> '__deviceId') = 'string' and btrim(a ->> '__deviceId', v_ws) <> '')
        or coalesce(jsonb_typeof(a -> '__parallelBoxes'), 'null') <> 'null'
        or coalesce(jsonb_typeof(a -> '__plate'), 'null') <> 'null'
        or coalesce(jsonb_typeof(a -> '__line'), 'null') <> 'null'
        or (jsonb_typeof(a -> '__parentJobId') = 'string' and btrim(a ->> '__parentJobId', v_ws) <> '')
        or a @> '{"__aiLoadRouted": true}', false)
    then
      v_ms := public.mcp_job_soft_pin_ms();
    end if;
    if v_ms > 0 then
      -- retry-pin.ts:63 pinnedSinceMs: the later of created_at and a requeue.
      new.pin_kind := 'soft';
      new.pin_until := greatest(coalesce(new.created_at, now()), coalesce(new.requeued_at, '-infinity'::timestamptz))
        + v_ms * interval '1 millisecond';
    else
      new.pin_kind := 'hard';
    end if;
  end if;

  new.lane_version := 1;
  return new;
end
$_$;

ALTER FUNCTION "public"."mcp_jobs_fill_lane"() OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."media_provenance_keep_exclusion"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
begin
	if old.training_excluded and new.training_excluded is distinct from true then
		raise exception 'media_provenance: training_excluded cannot be lifted (row %)', old.id
			using errcode = 'check_violation';
	end if;
	return new;
end;
$$;

ALTER FUNCTION "public"."media_provenance_keep_exclusion"() OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."merge_users"("p_from" "uuid", "p_into" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $_$
declare
  col record;
  loser public.users%rowtype;
  winner_library uuid;
  row_ids tid[];
  row_id tid;
  moved integer := 0;
  dropped integer := 0;
  n integer;
begin
  if p_from = p_into then
    raise exception 'merge_users: from and into are the same row';
  end if;
  select * into loser from public.users where id = p_from;
  if not found then
    raise exception 'merge_users: % not found', p_from;
  end if;
  if not exists (select 1 from public.users where id = p_into) then
    raise exception 'merge_users: % not found', p_into;
  end if;

  for col in
    with fk_cols as (
      select con.conrelid as relid, con.conkey[1] as attnum
      from pg_constraint con
      where con.contype = 'f'
        and con.confrelid = 'public.users'::regclass
        and array_length(con.conkey, 1) = 1
    )
    select n.nspname as table_schema,
           c.relname as table_name,
           a.attname as column_name,
           format_type(a.atttypid, a.atttypmod) as data_type
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where n.nspname = 'public'
      and c.relkind = 'r'
      and c.oid <> 'public.users'::regclass
      and format_type(a.atttypid, a.atttypmod) in ('uuid', 'text', 'character varying')
      and (
        exists (select 1 from fk_cols f where f.relid = c.oid and f.attnum = a.attnum)
        or (
          (a.attname in ('user_id', 'owner_user_id', 'created_by', 'updated_by')
           or a.attname like '%\_user\_id')
          and a.attname not like 'box\_%'
          and a.attname not like 'ghl\_%'
          and a.attname not like 'external\_%'
        )
      )
    order by 2, 3
  loop
    begin
      execute format(
        'update %I.%I set %I = $1::%s where %I = $2::%s',
        col.table_schema, col.table_name, col.column_name, col.data_type,
        col.column_name, col.data_type
      ) using p_into, p_from;
      get diagnostics n = row_count;
      moved := moved + n;
    exception when unique_violation then
      -- One row per user here and p_into already has it: move what can
      -- move, drop the rest.
      execute format(
        'select coalesce(array_agg(ctid), ''{}'') from %I.%I where %I = $1::%s',
        col.table_schema, col.table_name, col.column_name, col.data_type
      ) into row_ids using p_from;
      foreach row_id in array row_ids loop
        begin
          execute format(
            'update %I.%I set %I = $1::%s where ctid = $2',
            col.table_schema, col.table_name, col.column_name, col.data_type
          ) using p_into, row_id;
          moved := moved + 1;
        exception when unique_violation then
          execute format(
            'delete from %I.%I where ctid = $1',
            col.table_schema, col.table_name
          ) using row_id;
          dropped := dropped + 1;
        end;
      end loop;
    end;
  end loop;

  select library_id into winner_library from public.users where id = p_into;
  if loser.library_id is not null
     and winner_library is not null
     and loser.library_id <> winner_library then
    update public.library_folders f
    set name = f.name || ' (' || left(p_from::text, 8) || ')'
    where f.library_id = loser.library_id
      and exists (
        select 1 from public.library_folders w
        where w.library_id = winner_library
          and coalesce(w.parent_id, '00000000-0000-0000-0000-000000000000'::uuid)
            = coalesce(f.parent_id, '00000000-0000-0000-0000-000000000000'::uuid)
          and w.name = f.name
      );
    update public.library_folders set library_id = winner_library
    where library_id = loser.library_id;
    update public.library_items set library_id = winner_library
    where library_id = loser.library_id;
  end if;

  delete from public.users where id = p_from;

  update public.users set
    email = case
      when email like '%@no-email.invalid' and loser.email not like '%@no-email.invalid'
        then loser.email else email end,
    auth_user_id = coalesce(auth_user_id, loser.auth_user_id),
    name = coalesce(name, loser.name),
    email_opt_in = coalesce(email_opt_in, loser.email_opt_in),
    ghl_contact_id = coalesce(ghl_contact_id, loser.ghl_contact_id),
    library_id = coalesce(library_id, loser.library_id),
    has_upgraded = coalesce(has_upgraded, false) or coalesce(loser.has_upgraded, false),
    updated_at = now()
  where id = p_into;

  return jsonb_build_object('moved', moved, 'dropped', dropped);
end
$_$;

ALTER FUNCTION "public"."merge_users"("p_from" "uuid", "p_into" "uuid") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."persist_vision_chunk"("p" "jsonb") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  v_provider text := btrim(coalesce(p ->> 'provider', ''));
  v_file_id text := btrim(coalesce(p ->> 'fileId', ''));
  v_stills double precision[];
  v_lines double precision[];
  v_labels text[];
  n_text integer := 0;
  n_faces integer := 0;
  n_appearance integer := 0;
  n_objects integer := 0;
begin
  if v_provider = '' or v_file_id = '' then
    raise exception 'persist_vision_chunk: the chunk needs a provider and a fileId'
      using errcode = '22023';
  end if;

  v_stills := array(
    select distinct t.e::double precision
      from jsonb_array_elements_text(coalesce(p #> '{clear,stills}', '[]'::jsonb)) as t(e)
  );
  v_lines := array(
    select distinct t.e::double precision
      from jsonb_array_elements_text(coalesce(p #> '{clear,text}', '[]'::jsonb)) as t(e)
  );
  v_labels := array(
    select t.e
      from jsonb_array_elements_text(coalesce(p -> 'labels', '[]'::jsonb)) with ordinality as t(e, n)
     order by t.n
  );

  -- clearSavedTimes: the rows at this chunk's times, ahead of writing them
  -- again. Every other time stays.
  if cardinality(v_stills) > 0 then
    delete from public.source_face_embeddings
     where provider = v_provider and provider_file_id = v_file_id
       and t_sec = any (v_stills);
    delete from public.source_appearance_embeddings
     where provider = v_provider and provider_file_id = v_file_id
       and t_sec = any (v_stills);
    delete from public.source_object_tags
     where provider = v_provider and provider_file_id = v_file_id
       and t_sec = any (v_stills);
  end if;
  if cardinality(v_lines) > 0 then
    delete from public.source_text_regions
     where provider = v_provider and provider_file_id = v_file_id
       and source = 'index'
       and t_sec = any (v_lines);
  end if;

  insert into public.source_text_regions
    (provider, provider_file_id, t_sec, t_end_sec, box, score,
     frame_width, frame_height, text, text_score)
  select v_provider, v_file_id, r.t_sec, r.t_end_sec, r.box, r.score,
         r.frame_width, r.frame_height, r.text, r.text_score
    from jsonb_populate_recordset(
           null::public.source_text_regions, coalesce(p -> 'text', '[]'::jsonb)) as r;
  get diagnostics n_text = row_count;

  insert into public.source_face_embeddings
    (provider, provider_file_id, id, t_sec, box, model)
  select v_provider, v_file_id, r.id, r.t_sec, r.box, r.model
    from jsonb_populate_recordset(
           null::public.source_face_embeddings, coalesce(p -> 'faces', '[]'::jsonb)) as r;
  get diagnostics n_faces = row_count;

  insert into public.source_appearance_embeddings
    (provider, provider_file_id, id, t_sec, box, model)
  select v_provider, v_file_id, r.id, r.t_sec, r.box, r.model
    from jsonb_populate_recordset(
           null::public.source_appearance_embeddings, coalesce(p -> 'appearance', '[]'::jsonb)) as r;
  get diagnostics n_appearance = row_count;

  insert into public.source_object_tags
    (provider, provider_file_id, t_sec, label, score, box)
  select v_provider, v_file_id, r.t_sec, r.label, r.score, r.box
    from jsonb_populate_recordset(
           null::public.source_object_tags, coalesce(p -> 'objects', '[]'::jsonb)) as r;
  get diagnostics n_objects = row_count;

  -- The file's row: running, no error (a done row stays done), and its labels with this chunk's
  -- after them. The merge reads the row under its lock, so two writers
  -- cannot drop each other's labels.
  insert into public.source_vision_index as v
    (user_id, provider, provider_file_id, pipeline_id, status, labels, duration_sec, error)
  values (
    p ->> 'userId',
    v_provider,
    v_file_id,
    (p ->> 'pipelineId')::uuid,
    'running',
    v_labels,
    (p ->> 'durationSec')::double precision,
    null
  )
  on conflict (provider, provider_file_id) do update
     set user_id = excluded.user_id,
         pipeline_id = excluded.pipeline_id,
         status = case when v.status = 'done' then v.status else excluded.status end,
         labels = array(
           select m.label
             from (
               select distinct on (u.label) u.label, u.n
                 from unnest(v.labels || excluded.labels) with ordinality as u(label, n)
                order by u.label, u.n
             ) as m
            order by m.n
         ),
         duration_sec = excluded.duration_sec,
         error = case when v.status = 'done' then v.error else excluded.error end;

  return jsonb_build_object(
    'ok', true,
    'text', n_text,
    'faces', n_faces,
    'appearance', n_appearance,
    'objects', n_objects
  );
end;
$$;

ALTER FUNCTION "public"."persist_vision_chunk"("p" "jsonb") OWNER TO "postgres";

COMMENT ON FUNCTION "public"."persist_vision_chunk"("p" "jsonb") IS 'One vision index chunk (lib/source-vision/persist.ts visionChunkRpcPayload) in one transaction: clears its still and text times, inserts its rows, adds its labels and marks the file running unless it is already done. Face and appearance rows carry their id and no vector. Service role only.';

SET default_tablespace = '';

SET default_table_access_method = "heap";

CREATE TABLE IF NOT EXISTS "public"."provider_file_index" (
    "user_id" "text" NOT NULL,
    "provider" "text" NOT NULL,
    "location_id" "text" DEFAULT ''::"text" NOT NULL,
    "file_id" "text" NOT NULL,
    "type" "text" DEFAULT 'file'::"text" NOT NULL,
    "name" "text" DEFAULT ''::"text" NOT NULL,
    "title" "text",
    "url" "text" DEFAULT ''::"text" NOT NULL,
    "size_bytes" bigint,
    "content_type" "text",
    "extension" "text",
    "parent_id" "text",
    "seen_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "gone_at" timestamp with time zone,
    CONSTRAINT "provider_file_index_type_check" CHECK (("type" = ANY (ARRAY['file'::"text", 'folder'::"text"])))
);

ALTER TABLE "public"."provider_file_index" OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."provider_file_index_find_names"("p_user_id" "text", "p_provider" "text", "p_location_id" "text", "p_query" "text", "p_limit" integer DEFAULT 1000) RETURNS SETOF "public"."provider_file_index"
    LANGUAGE "plpgsql" STABLE
    SET "search_path" TO ''
    AS $_$
begin
  return query execute
    $q$
    select i.*
      from public.provider_file_index i
     where i.user_id = $1
       and i.provider = $2
       and i.location_id = $3
       and i.type = 'file'
       and i.gone_at is null
       and lower(i.name) like $4
     order by i.file_id
     limit $5
    $q$
    using
      p_user_id,
      p_provider,
      p_location_id,
      '%' || replace(replace(replace(lower(p_query), '\', '\\'), '%', '\%'), '_', '\_') || '%',
      greatest(1, least(coalesce(p_limit, 1000), 5000));
end
$_$;

ALTER FUNCTION "public"."provider_file_index_find_names"("p_user_id" "text", "p_provider" "text", "p_location_id" "text", "p_query" "text", "p_limit" integer) OWNER TO "postgres";

COMMENT ON FUNCTION "public"."provider_file_index_find_names"("p_user_id" "text", "p_provider" "text", "p_location_id" "text", "p_query" "text", "p_limit" integer) IS 'The live files of one storage in our file index whose lowered name holds p_query (a literal), by file id. lib/storage/provider-file-index.ts findIndexedTreeFilesByName.';

CREATE OR REPLACE FUNCTION "public"."release_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_not_before_ms" integer DEFAULT 0, "p_args_patch" "jsonb" DEFAULT NULL::"jsonb") RETURNS "text"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
#variable_conflict use_column
declare
  v_now constant timestamptz := clock_timestamp();
  v_not_before constant timestamptz := case when coalesce(p_not_before_ms, 0) > 0
    then v_now + p_not_before_ms * interval '1 millisecond' end;
  v_id uuid;
  v_state text;
begin
  -- Two statements so a release without a patch does not write args (which
  -- would run the lanes trigger for nothing).
  if jsonb_typeof(p_args_patch) = 'object' then
    update public.mcp_jobs j
       set status = 'pending', claimed_by = null, instance_id = null, started_at = null, finished_at = null,
           lease_owner = null, lease_until = null, not_before = v_not_before,
           args = j.args || p_args_patch, updated_at = v_now
     where j.id = p_job_id
       and j.status = 'running'
       and j.lease_owner is not distinct from p_owner
       and j.lease_epoch = p_epoch
    returning j.id into v_id;
  else
    update public.mcp_jobs j
       set status = 'pending', claimed_by = null, instance_id = null, started_at = null, finished_at = null,
           lease_owner = null, lease_until = null, not_before = v_not_before, updated_at = v_now
     where j.id = p_job_id
       and j.status = 'running'
       and j.lease_owner is not distinct from p_owner
       and j.lease_epoch = p_epoch
    returning j.id into v_id;
  end if;
  if v_id is not null then
    return 'released';
  end if;
  select public.mcp_job_holder_state(j.status, j.error, j.lease_owner, j.lease_epoch, p_owner, p_epoch)
    into v_state
    from public.mcp_jobs j where j.id = p_job_id;
  return coalesce(v_state, 'missing');
end
$$;

ALTER FUNCTION "public"."release_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_not_before_ms" integer, "p_args_patch" "jsonb") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."renew_mcp_job_lease"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_progress" "jsonb" DEFAULT NULL::"jsonb") RETURNS TABLE("state" "text", "lease_until" timestamp with time zone)
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
#variable_conflict use_column
declare
  v_now constant timestamptz := clock_timestamp();
  v_row record;
  v_in jsonb;
  v_pct numeric;
begin
  update public.mcp_jobs j
     set lease_until = v_now + public.mcp_job_lease_ms(j.lane) * interval '1 millisecond',
         updated_at = v_now
   where j.id = p_job_id
     and j.status = 'running'
     and j.lease_owner is not distinct from p_owner
     and j.lease_epoch = p_epoch
  returning j.id, j.lease_until into v_row;
  if not found then
    select public.mcp_job_holder_state(j.status, j.error, j.lease_owner, j.lease_epoch, p_owner, p_epoch)
      into state
      from public.mcp_jobs j where j.id = p_job_id;
    state := coalesce(state, 'missing');
    lease_until := null;
    return next;
    return;
  end if;
  if jsonb_typeof(p_progress) = 'object' then
    v_in := jsonb_strip_nulls(p_progress);
    v_pct := case when jsonb_typeof(v_in -> 'progress') = 'number'
      then greatest(0, least(99, round((v_in ->> 'progress')::numeric))) end;
    update public.mcp_jobs j
       set progress = coalesce(case when jsonb_typeof(j.progress) = 'object' then j.progress end, '{}'::jsonb)
         || (v_in - 'progress')
         || case when v_pct is null then '{}'::jsonb else jsonb_build_object('progress', greatest(v_pct, coalesce(
           case when jsonb_typeof(j.progress -> 'progress') = 'number' then (j.progress ->> 'progress')::numeric end, 0))) end
     where j.id = p_job_id;
  end if;
  state := 'ok';
  lease_until := v_row.lease_until;
  return next;
end
$$;

ALTER FUNCTION "public"."renew_mcp_job_lease"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_progress" "jsonb") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."replace_storage_ref"("p_old" "text", "p_new" "text", "p_user" "uuid") RETURNS TABLE("table_name" "text", "column_name" "text", "rows_updated" integer)
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $_$
declare
  r record;
  col_type text;
  n integer;
  -- p_old as a literal, not followed by more of a name or path.
  pat text;
  -- p_new with backslashes taken literally (\1, \& are references).
  rep text;
begin
  if coalesce(p_old, '') = '' or coalesce(p_new, '') = '' or p_old = p_new then
    return;
  end if;
  pat := regexp_replace(p_old, '([.^$*+?(){}\[\]|\\])', '\\\1', 'g')
    || '(?![A-Za-z0-9._~%/ ()-])';
  rep := replace(p_new, '\', '\\');
  for r in select distinct * from public.storage_ref_columns() loop
    select format_type(a.atttypid, a.atttypmod) into col_type
    from pg_attribute a
    join pg_class cl on cl.oid = a.attrelid
    join pg_namespace ns on ns.oid = cl.relnamespace
    where ns.nspname = 'public' and cl.relname = r.table_name and a.attname = r.column_name
      and a.attnum > 0 and not a.attisdropped;
    if col_type is null then continue; end if;
    execute format(
      'update public.%I set %I = regexp_replace(%I::text, $3, $4, ''g'')::%s'
      ' where strpos(%I::text, $1) > 0 and %I::text ~ $3',
      r.table_name, r.column_name, r.column_name, col_type, r.column_name, r.column_name
    ) using p_old, p_new, pat, rep;
    get diagnostics n = row_count;
    if n > 0 then
      table_name := r.table_name; column_name := r.column_name; rows_updated := n;
      return next;
    end if;
  end loop;
  if p_user is not null then
    update public.mcp_jobs
      set result = regexp_replace(result::text, pat, rep, 'g')::jsonb
      where user_id = p_user::text and strpos(result::text, p_old) > 0 and result::text ~ pat;
    get diagnostics n = row_count;
    if n > 0 then
      table_name := 'mcp_jobs'; column_name := 'result'; rows_updated := n;
      return next;
    end if;
  end if;
end;
$_$;

ALTER FUNCTION "public"."replace_storage_ref"("p_old" "text", "p_new" "text", "p_user" "uuid") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."replace_storage_ref_column"("p_table" "text", "p_column" "text", "p_old" "text"[], "p_new" "text"[]) RETURNS integer
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $_$
declare
  col_type text;
  in_place boolean;
  olds text[];
  pats text[];
  reps text[];
  val text;
  hit text;
  rewritten text;
  n integer;
begin
  if not exists (
    select 1 from public.storage_ref_columns() c
    where c.table_name = p_table and c.column_name = p_column
  ) then
    raise exception '%.% is not a column storage_ref_columns() lists', p_table, p_column
      using errcode = '22023';
  end if;
  if coalesce(cardinality(p_old), 0) <> coalesce(cardinality(p_new), 0) then
    raise exception 'p_old has % values and p_new %', coalesce(cardinality(p_old), 0), coalesce(cardinality(p_new), 0)
      using errcode = '22023';
  end if;
  -- Each pair as replace_storage_ref reads it: none when either side is empty
  -- or both are the same; the old value as a literal, not followed by more of
  -- a name or path; the new value with backslashes taken literally (\1, \&
  -- are references).
  select coalesce(array_agg(u.old_ref order by u.k), '{}'),
         coalesce(array_agg(regexp_replace(u.old_ref, '([.^$*+?(){}\[\]|\\])', '\\\1', 'g')
           || '(?![A-Za-z0-9._~%/ ()-])' order by u.k), '{}'),
         coalesce(array_agg(replace(u.new_ref, '\', '\\') order by u.k), '{}')
    into olds, pats, reps
    from unnest(p_old, p_new) with ordinality as u(old_ref, new_ref, k)
   where coalesce(u.old_ref, '') <> '' and coalesce(u.new_ref, '') <> '' and u.old_ref <> u.new_ref;
  if cardinality(olds) = 0 then
    return 0;
  end if;
  if cardinality(olds) > 100 then
    raise exception 'at most 100 pairs per call, not %', cardinality(olds)
      using errcode = '22023';
  end if;
  -- A listed column this database does not have is skipped, as
  -- replace_storage_ref skips it.
  select format_type(a.atttypid, a.atttypmod),
         a.atttypid in ('pg_catalog.text'::pg_catalog.regtype, 'pg_catalog.varchar'::pg_catalog.regtype)
    into col_type, in_place
    from pg_attribute a
    join pg_class cl on cl.oid = a.attrelid
    join pg_namespace ns on ns.oid = cl.relnamespace
   where ns.nspname = 'public' and cl.relname = p_table and a.attname = p_column
     and a.attnum > 0 and not a.attisdropped;
  if col_type is null then
    return 0;
  end if;
  -- The text the pairs are matched in: a text column in place, any other
  -- type made text once per row in the subquery below (s.v).
  val := case when in_place then format('t.%I::text', p_column) else 's.v' end;
  select string_agg(format('(case when strpos(%1$s, $1[%2$s]) > 0 then %1$s ~ $2[%2$s] else false end)', val, g.k), ' or ' order by g.k)
    into hit
    from generate_subscripts(olds, 1) as g(k);
  rewritten := format('t.%I::text', p_column);
  for i in 1 .. cardinality(olds) loop
    rewritten := format('regexp_replace(%s, $2[%s], $3[%s], ''g'')', rewritten, i, i);
  end loop;
  if in_place then
    execute format('update public.%I as t set %I = (%s)::%s where %s',
      p_table, p_column, rewritten, col_type, hit)
      using olds, pats, reps;
  else
    execute format('update public.%I as t set %I = (%s)::%s'
      ' where exists (select 1 from (select t.%I::text as v offset 0) as s where %s)',
      p_table, p_column, rewritten, col_type, p_column, hit)
      using olds, pats, reps;
  end if;
  get diagnostics n = row_count;
  return n;
end;
$_$;

ALTER FUNCTION "public"."replace_storage_ref_column"("p_table" "text", "p_column" "text", "p_old" "text"[], "p_new" "text"[]) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."replace_storage_ref_job_results"("p_old" "text"[], "p_new" "text"[], "p_user" "uuid") RETURNS integer
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $_$
declare
  olds text[];
  pats text[];
  reps text[];
  hit text;
  rewritten text;
  n integer;
begin
  if p_user is null then
    return 0;
  end if;
  if coalesce(cardinality(p_old), 0) <> coalesce(cardinality(p_new), 0) then
    raise exception 'p_old has % values and p_new %', coalesce(cardinality(p_old), 0), coalesce(cardinality(p_new), 0)
      using errcode = '22023';
  end if;
  -- The pairs as replace_storage_ref_column reads them.
  select coalesce(array_agg(u.old_ref order by u.k), '{}'),
         coalesce(array_agg(regexp_replace(u.old_ref, '([.^$*+?(){}\[\]|\\])', '\\\1', 'g')
           || '(?![A-Za-z0-9._~%/ ()-])' order by u.k), '{}'),
         coalesce(array_agg(replace(u.new_ref, '\', '\\') order by u.k), '{}')
    into olds, pats, reps
    from unnest(p_old, p_new) with ordinality as u(old_ref, new_ref, k)
   where coalesce(u.old_ref, '') <> '' and coalesce(u.new_ref, '') <> '' and u.old_ref <> u.new_ref;
  if cardinality(olds) = 0 then
    return 0;
  end if;
  if cardinality(olds) > 100 then
    raise exception 'at most 100 pairs per call, not %', cardinality(olds)
      using errcode = '22023';
  end if;
  -- A result is jsonb: made text once per row in the subquery (s.v).
  select string_agg(format('(case when strpos(s.v, $1[%1$s]) > 0 then s.v ~ $2[%1$s] else false end)', g.k), ' or ' order by g.k)
    into hit
    from generate_subscripts(olds, 1) as g(k);
  rewritten := 't.result::text';
  for i in 1 .. cardinality(olds) loop
    rewritten := format('regexp_replace(%s, $2[%s], $3[%s], ''g'')', rewritten, i, i);
  end loop;
  execute format('update public.mcp_jobs as t set result = (%s)::jsonb'
    ' where t.user_id = $4 and exists (select 1 from (select t.result::text as v offset 0) as s where %s)',
    rewritten, hit)
    using olds, pats, reps, p_user::text;
  get diagnostics n = row_count;
  return n;
end;
$_$;

ALTER FUNCTION "public"."replace_storage_ref_job_results"("p_old" "text"[], "p_new" "text"[], "p_user" "uuid") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."replace_storage_url"("p_old" "text", "p_new" "text") RETURNS TABLE("table_name" "text", "column_name" "text", "rows_updated" integer)
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $_$
declare
  r record;
  col_type text;
  n integer;
begin
  if coalesce(p_old, '') = '' or coalesce(p_new, '') = '' or p_old = p_new then
    return;
  end if;
  for r in select * from public.storage_url_columns() loop
    select format_type(a.atttypid, a.atttypmod) into col_type
    from pg_attribute a
    join pg_class cl on cl.oid = a.attrelid
    join pg_namespace ns on ns.oid = cl.relnamespace
    where ns.nspname = 'public' and cl.relname = r.table_name and a.attname = r.column_name
      and a.attnum > 0 and not a.attisdropped;
    if col_type is null then continue; end if;
    execute format(
      'update public.%I set %I = replace(%I::text, $1, $2)::%s where strpos(%I::text, $1) > 0',
      r.table_name, r.column_name, r.column_name, col_type, r.column_name
    ) using p_old, p_new;
    get diagnostics n = row_count;
    if n > 0 then
      table_name := r.table_name; column_name := r.column_name; rows_updated := n;
      return next;
    end if;
  end loop;
end;
$_$;

ALTER FUNCTION "public"."replace_storage_url"("p_old" "text", "p_new" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."reserve_upload_link_bytes"("p_jti" "uuid", "p_session_id" "text", "p_bytes" bigint, "p_new_file" boolean) RETURNS TABLE("allowed" boolean, "reason" "text", "files_remaining" integer, "bytes_remaining" bigint)
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  row_rec public.upload_link_usage;
begin
  if p_bytes < 0 then
    return query select false, 'invalid_bytes'::text, 0, 0::bigint;
    return;
  end if;

  -- Lock the row so concurrent parts serialize on it.
  select * into row_rec from public.upload_link_usage where jti = p_jti for update;
  if not found then
    return query select false, 'unknown_link'::text, 0, 0::bigint;
    return;
  end if;
  if row_rec.revoked_at is not null then
    return query select false, 'revoked'::text, 0, 0::bigint;
    return;
  end if;
  if row_rec.expires_at <= now() then
    return query select false, 'expired'::text, 0, 0::bigint;
    return;
  end if;

  -- Single session: bind on first use, refuse anyone else afterwards.
  if row_rec.session_id is null then
    update public.upload_link_usage
      set session_id = p_session_id, bound_at = now()
      where jti = p_jti;
    row_rec.session_id := p_session_id;
  elsif row_rec.session_id <> p_session_id then
    return query select false, 'session_conflict'::text,
      row_rec.max_files - row_rec.files_used,
      row_rec.max_total_bytes - row_rec.bytes_used;
    return;
  end if;

  if p_new_file and row_rec.files_used + 1 > row_rec.max_files then
    return query select false, 'file_limit'::text, 0,
      row_rec.max_total_bytes - row_rec.bytes_used;
    return;
  end if;
  if row_rec.bytes_used + p_bytes > row_rec.max_total_bytes then
    return query select false, 'byte_limit'::text,
      row_rec.max_files - row_rec.files_used,
      row_rec.max_total_bytes - row_rec.bytes_used;
    return;
  end if;

  update public.upload_link_usage
    set bytes_used = bytes_used + p_bytes,
        files_used = files_used + (case when p_new_file then 1 else 0 end),
        last_used_at = now()
    where jti = p_jti
    returning * into row_rec;

  return query select true, 'ok'::text,
    row_rec.max_files - row_rec.files_used,
    row_rec.max_total_bytes - row_rec.bytes_used;
end;
$$;

ALTER FUNCTION "public"."reserve_upload_link_bytes"("p_jti" "uuid", "p_session_id" "text", "p_bytes" bigint, "p_new_file" boolean) OWNER TO "postgres";

COMMENT ON FUNCTION "public"."reserve_upload_link_bytes"("p_jti" "uuid", "p_session_id" "text", "p_bytes" bigint, "p_new_file" boolean) IS 'Atomically bind an upload link to one session and reserve budget for one part. Returns allowed/reason plus the remaining file and byte balance.';

CREATE OR REPLACE FUNCTION "public"."resolve_user_storage_object"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_object_id" "uuid" DEFAULT NULL::"uuid", "p_basename" "text" DEFAULT NULL::"text") RETURNS TABLE("bucket_id" "text", "name" "text")
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select o.bucket_id::text, o.name
  from storage.objects o
  where o.bucket_id = any(p_bucket_ids)
    and o.name like p_user_prefix || '%'
    and (
      (p_object_id is not null and o.id = p_object_id)
      or (
        p_basename is not null
        and length(p_basename) > 0
        and right(o.name, length(p_basename) + 1) = '/' || p_basename
      )
    )
  order by o.created_at desc nulls last
  limit 1;
$$;

ALTER FUNCTION "public"."resolve_user_storage_object"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_object_id" "uuid", "p_basename" "text") OWNER TO "postgres";

COMMENT ON FUNCTION "public"."resolve_user_storage_object"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_object_id" "uuid", "p_basename" "text") IS 'Resolve a storage.objects row by UUID id or trailing basename, scoped to a user_id/ prefix. Used by the extension delete-storage-file route.';

CREATE OR REPLACE FUNCTION "public"."search_file_coverage"("p_providers" "text"[], "p_file_ids" "text"[], "p_caption_q" "text", "p_ocr_q" "text", "p_terms" "text"[]) RETURNS TABLE("provider" "text", "file_id" "text", "source" "text", "duration_sec" double precision, "share" double precision, "t0" double precision, "t1" double precision)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
  with k as (
    select distinct u.provider, u.file_id
    from unnest(p_providers, p_file_ids) as u(provider, file_id)
  ),
  terms as (
    select distinct lower(trim(t.term)) as term
    from unnest(coalesce(p_terms, '{}'::text[])) as t(term)
    where coalesce(trim(t.term), '') <> ''
  ),
  obj as materialized (
    select o.provider, o.provider_file_id, o.t_sec
    from public.source_object_tags o
    where o.label = any (array(select terms.term from terms))
  ),
  ent as materialized (
    select e.provider, e.provider_file_id, e.t_sec
    from public.source_entity_tags e
    where exists (
      select 1 from terms where strpos(lower(e.label), terms.term) > 0
    )
  ),
  hits as (
    select m.provider, m.provider_file_id as file_id, 'caption'::text as source,
           m.t_sec as t0, coalesce(m.t_end_sec, m.t_sec) as t1
    from k
    join public.source_moments m
      on m.provider = k.provider and m.provider_file_id = k.file_id
    cross join websearch_to_tsquery('english', coalesce(p_caption_q, '')) as tsq
    where m.search_text @@ tsq and m.kind <> 'ask'
    union all
    select r.provider, r.provider_file_id, 'ocr',
           r.t_sec, coalesce(r.t_end_sec, r.t_sec)
    from k
    join public.source_text_regions r
      on r.provider = k.provider and r.provider_file_id = k.file_id
    cross join websearch_to_tsquery('simple', coalesce(p_ocr_q, '')) as tsq
    where to_tsvector('simple', coalesce(r.text, '')) @@ tsq
    union all
    select o.provider, o.provider_file_id, 'object', o.t_sec, o.t_sec
    from obj o
    join k on k.provider = o.provider and k.file_id = o.provider_file_id
    union all
    select e.provider, e.provider_file_id, 'entity', e.t_sec, e.t_sec
    from ent e
    join k on k.provider = e.provider and k.file_id = e.provider_file_id
  ),
  matched as (
    select h.provider, h.file_id, max(h.t1) as last_hit
    from hits h
    group by h.provider, h.file_id
  ),
  lengths as (
    select
      f.provider,
      f.file_id,
      greatest(
        f.last_hit,
        coalesce(
          (select nullif(v.duration_sec, 0)
             from public.source_vision_index v
            where v.provider = f.provider and v.provider_file_id = f.file_id),
          (select max(nullif(s.duration_sec, 0))
             from public.source_segment_index s
            where s.provider = f.provider and s.provider_file_id = f.file_id),
          (select nullif(nullif(e.transcript_json->>'duration_sec', '')::double precision, 0)
             from public.external_media_transcripts e
            where e.provider = f.provider and e.provider_file_id = f.file_id
            limit 1),
          0
        ),
        1
      ) as seconds
    from matched f
  ),
  -- Materialized: the length lookups above otherwise run again for every hit.
  sized as materialized (
    select l.provider, l.file_id, l.seconds,
           least(30.0, greatest(16.0, l.seconds / 20.0)) as bucket_sec,
           greatest(1, ceil(l.seconds / least(30.0, greatest(16.0, l.seconds / 20.0)))::int) as total
    from lengths l
  ),
  buckets as (
    select h.provider, h.file_id, h.source, h.t0, h.t1, z.total, z.seconds, b.bucket
    from hits h
    join sized z on z.provider = h.provider and z.file_id = h.file_id
    cross join lateral generate_series(
      least(z.total - 1, floor(h.t0 / z.bucket_sec)::int),
      least(z.total - 1, floor(greatest(h.t0, h.t1) / z.bucket_sec)::int)
    ) as b(bucket)
  )
  select
    b.provider,
    b.file_id,
    coalesce(b.source, 'all') as source,
    max(b.seconds) as duration_sec,
    count(distinct b.bucket)::double precision / max(b.total) as share,
    min(b.t0) as t0,
    max(greatest(b.t0, b.t1)) as t1
  from buckets b
  group by grouping sets ((b.provider, b.file_id, b.source), (b.provider, b.file_id));
$$;

ALTER FUNCTION "public"."search_file_coverage"("p_providers" "text"[], "p_file_ids" "text"[], "p_caption_q" "text", "p_ocr_q" "text", "p_terms" "text"[]) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."search_moments"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) RETURNS TABLE("provider" "text", "file_id" "text", "t0" double precision, "t1" double precision, "rank" real, "snippet" "text", "still_url" "text", "kind" "text")
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
  with k as (
    select distinct u.provider, u.file_id
    from unnest(p_providers, p_file_ids) as u(provider, file_id)
  )
  select
    m.provider,
    m.provider_file_id as file_id,
    m.t_sec as t0,
    coalesce(m.t_end_sec, m.t_sec) as t1,
    ts_rank_cd(m.search_text, tsq) as rank,
    ts_headline(
      'english',
      concat_ws(' ', m.caption, m.setting, m.action, m.mood, m.camera),
      tsq,
      'MaxWords=18, MinWords=8, StartSel=**, StopSel=**'
    ) as snippet,
    m.still_url,
    m.kind
  from k
  join public.source_moments m
    on m.provider = k.provider and m.provider_file_id = k.file_id
  cross join websearch_to_tsquery('english', p_q) as tsq
  where m.search_text @@ tsq
    and (p_from is null or coalesce(m.t_end_sec, m.t_sec) >= p_from)
    and (p_to is null or m.t_sec <= p_to)
  order by rank desc, m.t_sec
  limit greatest(1, least(coalesce(p_limit, 100), 400));
$$;

ALTER FUNCTION "public"."search_moments"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."search_tags"("p_providers" "text"[], "p_file_ids" "text"[], "p_terms" "text"[], "p_from" double precision, "p_to" double precision, "p_limit" integer) RETURNS TABLE("provider" "text", "file_id" "text", "t_sec" double precision, "kind" "text", "label" "text", "score" double precision)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
  with k as (
    select distinct u.provider, u.file_id
    from unnest(p_providers, p_file_ids) as u(provider, file_id)
  ),
  terms as (
    select distinct lower(trim(t.term)) as term
    from unnest(p_terms) as t(term)
    where coalesce(trim(t.term), '') <> ''
  ),
  obj as materialized (
    select o.provider, o.provider_file_id, o.t_sec, o.label, o.score
    from public.source_object_tags o
    where o.label = any (array(select terms.term from terms))
      and (p_from is null or o.t_sec >= p_from)
      and (p_to is null or o.t_sec <= p_to)
  ),
  ent as materialized (
    select e.provider, e.provider_file_id, e.t_sec, e.kind, e.label, e.score
    from public.source_entity_tags e
    where exists (
        select 1 from terms where strpos(lower(e.label), terms.term) > 0
      )
      and (p_from is null or e.t_sec >= p_from)
      and (p_to is null or e.t_sec <= p_to)
  )
  select
    o.provider,
    o.provider_file_id as file_id,
    o.t_sec,
    'object'::text as kind,
    o.label,
    o.score
  from obj o
  join k on k.provider = o.provider and k.file_id = o.provider_file_id
  union all
  select e.provider, e.provider_file_id, e.t_sec, e.kind, e.label, e.score
  from ent e
  join k on k.provider = e.provider and k.file_id = e.provider_file_id
  order by score desc, t_sec
  limit greatest(1, least(coalesce(p_limit, 200), 1000));
$$;

ALTER FUNCTION "public"."search_tags"("p_providers" "text"[], "p_file_ids" "text"[], "p_terms" "text"[], "p_from" double precision, "p_to" double precision, "p_limit" integer) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."search_text_regions"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) RETURNS TABLE("provider" "text", "file_id" "text", "t0" double precision, "t1" double precision, "rank" real, "snippet" "text", "score" double precision)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
  with k as (
    select distinct u.provider, u.file_id
    from unnest(p_providers, p_file_ids) as u(provider, file_id)
  )
  select
    r.provider,
    r.provider_file_id as file_id,
    r.t_sec as t0,
    coalesce(r.t_end_sec, r.t_sec) as t1,
    ts_rank_cd(to_tsvector('simple', coalesce(text, '')), tsq) as rank,
    r.text as snippet,
    r.text_score as score
  from k
  join public.source_text_regions r
    on r.provider = k.provider and r.provider_file_id = k.file_id
  cross join websearch_to_tsquery('simple', p_q) as tsq
  where to_tsvector('simple', coalesce(text, '')) @@ tsq
    and (p_from is null or coalesce(r.t_end_sec, r.t_sec) >= p_from)
    and (p_to is null or r.t_sec <= p_to)
  order by rank desc, r.t_sec
  limit greatest(1, least(coalesce(p_limit, 100), 400));
$$;

ALTER FUNCTION "public"."search_text_regions"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."shared_ghl_location_id"() RETURNS "text"
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select coalesce(
    (select nullif(btrim(s.value #>> '{}'), '') from public.site_settings s where s.key = 'sharedHighLevelLocationIdFromEnv'),
    (select nullif(btrim(s.value #>> '{}'), '') from public.site_settings s where s.key = 'sharedHighLevelLocationId')
  );
$$;

ALTER FUNCTION "public"."shared_ghl_location_id"() OWNER TO "postgres";

COMMENT ON FUNCTION "public"."shared_ghl_location_id"() IS 'The site''s shared HighLevel location as the app sees it (lib/site/settings.ts sharedGhlLocationId): the GHL_SHARED_LOCATION_ID mirror row, else the site setting; null when the site has none.';

CREATE OR REPLACE FUNCTION "public"."source_file_add_alias"("p_from_provider" "text", "p_from_file_id" "text", "p_provider" "text", "p_file_id" "text", "p_offset_ms" integer DEFAULT 0, "p_user_id" "text" DEFAULT NULL::"text") RETURNS TABLE("outcome" "text", "reason" "text", "canonical_id" "uuid", "other_canonical_id" "uuid")
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
#variable_conflict use_column
declare
  v_offset integer := coalesce(p_offset_ms, 0);
  v_user text := nullif(btrim(coalesce(p_user_id, '')), '');
  v_target uuid;
  v_other uuid;
  v_other_offset integer;
  v_added integer;
begin
  if coalesce(p_from_provider, '') = '' or coalesce(p_from_file_id, '') = ''
     or coalesce(p_provider, '') = '' or coalesce(p_file_id, '') = '' then
    raise exception 'source_file_add_alias: both addresses need a provider and a file id'
      using errcode = '22023';
  end if;
  if p_from_provider = p_provider and p_from_file_id = p_file_id then
    raise exception 'source_file_add_alias: an address is not an alias of itself'
      using errcode = '22023';
  end if;
  if v_offset < 0 then
    raise exception 'source_file_add_alias: the offset cannot be negative'
      using errcode = '22023';
  end if;

  -- The existing address's file, held until this returns so an unmerge or
  -- another join of that address waits for this one.
  perform 1 from public.source_file_ids(array[p_from_provider], array[p_from_file_id], true);
  select a.canonical_id into v_target
    from public.source_file_aliases a
   where a.provider = p_from_provider and a.provider_file_id = p_from_file_id
   for update;
  if v_target is null then
    raise exception 'source_file_add_alias: the existing address was removed meanwhile'
      using errcode = '40001';
  end if;

  -- A named address is held before it is judged. One nobody has named joins
  -- at once, unless records were made from it: then it is a file already,
  -- named on its own here and judged below. One named or removed in between
  -- is tried again.
  for attempt in 1..3 loop
    select a.canonical_id, a.offset_ms into v_other, v_other_offset
      from public.source_file_aliases a
     where a.provider = p_provider and a.provider_file_id = p_file_id
     for update;
    exit when v_other is not null;
    if public.source_file_address_derived(p_provider, p_file_id) then
      perform 1 from public.source_file_ids(array[p_provider], array[p_file_id], true);
      continue;
    end if;
    insert into public.source_file_aliases as a
      (provider, provider_file_id, canonical_id, offset_ms, user_id)
    values (p_provider, p_file_id, v_target, v_offset, v_user)
    on conflict on constraint source_file_aliases_pkey do nothing;
    get diagnostics v_added = row_count;
    if v_added > 0 then
      return query select 'joined'::text, null::text, v_target, null::uuid;
      return;
    end if;
  end loop;
  if v_other is null then
    raise exception 'source_file_add_alias: the new address kept changing'
      using errcode = '40001';
  end if;

  if v_other = v_target then
    if v_other_offset <> v_offset then
      return query select 'offset-differs'::text, null::text, v_target, null::uuid;
      return;
    end if;
    if v_user is not null then
      update public.source_file_aliases a set user_id = v_user
       where a.provider = p_provider and a.provider_file_id = p_file_id and a.user_id is null;
    end if;
    return query select 'already'::text, null::text, v_target, null::uuid;
    return;
  end if;

  if exists (
    select 1 from public.source_file_aliases a
     where a.canonical_id = v_other
       and not (a.provider = p_provider and a.provider_file_id = p_file_id)
  ) then
    return query select 'conflict'::text, 'shared'::text, v_target, v_other;
    return;
  end if;
  if exists (
    select 1 from public.source_files f
     where f.canonical_id = v_other and f.split_from is not null
  ) then
    return query select 'conflict'::text, 'split'::text, v_target, v_other;
    return;
  end if;
  if public.source_file_has_derived(v_other) then
    return query select 'conflict'::text, 'derived'::text, v_target, v_other;
    return;
  end if;

  -- Its own file was only this address with nothing made from it. If another
  -- address joined that file meanwhile, the delete fails on the foreign key
  -- and nothing here is kept.
  update public.source_file_aliases a
     set canonical_id = v_target, offset_ms = v_offset, user_id = coalesce(a.user_id, v_user)
   where a.provider = p_provider and a.provider_file_id = p_file_id;
  delete from public.source_files f where f.canonical_id = v_other;
  return query select 'joined'::text, null::text, v_target, v_other;
end;
$$;

ALTER FUNCTION "public"."source_file_add_alias"("p_from_provider" "text", "p_from_file_id" "text", "p_provider" "text", "p_file_id" "text", "p_offset_ms" integer, "p_user_id" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."source_file_address_derived"("p_provider" "text", "p_file_id" "text") RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select exists (select 1 from public.external_media_transcripts t
                  where t.provider = p_provider and t.provider_file_id = p_file_id)
      or exists (select 1 from public.source_vision_index v
                  where v.provider = p_provider and v.provider_file_id = p_file_id)
      or exists (select 1 from public.source_segment_index s
                  where s.provider = p_provider and s.provider_file_id = p_file_id)
      or exists (select 1 from public.source_moments m
                  where m.provider = p_provider and m.provider_file_id = p_file_id)
      or exists (select 1 from public.source_speakers p
                  where p.provider = p_provider and p.provider_file_id = p_file_id)
      or exists (select 1 from public.source_card_builds b
                  where b.provider = p_provider and b.provider_file_id = p_file_id);
$$;

ALTER FUNCTION "public"."source_file_address_derived"("p_provider" "text", "p_file_id" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."source_file_fingerprint_matches"("p_size_bytes" bigint, "p_fingerprint" "text", "p_user_id" "text") RETURNS SETOF "uuid"
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select f.canonical_id
    from public.source_files f
   where f.fingerprint = p_fingerprint
     and f.size_bytes = p_size_bytes
     and f.split_from is null
     and exists (
       select 1 from public.source_file_aliases a
        where a.canonical_id = f.canonical_id
          and a.user_id = p_user_id
     )
   order by f.created_at, f.canonical_id;
$$;

ALTER FUNCTION "public"."source_file_fingerprint_matches"("p_size_bytes" bigint, "p_fingerprint" "text", "p_user_id" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."source_file_has_derived"("p_canonical_id" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
      from public.source_file_aliases a
     where a.canonical_id = p_canonical_id
       and public.source_file_address_derived(a.provider, a.provider_file_id)
  );
$$;

ALTER FUNCTION "public"."source_file_has_derived"("p_canonical_id" "uuid") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."source_file_ids"("p_providers" "text"[], "p_file_ids" "text"[], "p_create" boolean DEFAULT true) RETURNS TABLE("provider" "text", "provider_file_id" "text", "canonical_id" "uuid", "offset_ms" integer)
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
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

ALTER FUNCTION "public"."source_file_ids"("p_providers" "text"[], "p_file_ids" "text"[], "p_create" boolean) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."source_file_join_parts"("p_provider" "text", "p_file_id" "text") RETURNS TABLE("part" integer, "provider_file_id" "text", "offset_ms" integer, "outcome" "text", "reason" "text", "canonical_id" "uuid", "other_canonical_id" "uuid")
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
#variable_conflict use_column
declare
  v_manifest jsonb;
  v_list jsonb;
  v_entry jsonb;
  v_why text;
  v_start numeric;
  v_id text;
  v_ids text[] := '{}';
  v_offsets integer[] := '{}';
  v_target uuid;
  v_first_offset integer;
  v_first_owner text;
  v_other uuid;
  v_other_offset integer;
  v_other_owner text;
  v_lists boolean;
  v_added integer;
begin
  if coalesce(p_provider, '') = '' or coalesce(p_file_id, '') = '' then
    raise exception 'source_file_join_parts: the address needs a provider and a file id'
      using errcode = '22023';
  end if;

  select t.parts_json into v_manifest
    from public.external_media_transcripts t
   where t.provider = p_provider and t.provider_file_id = p_file_id;
  if jsonb_typeof(v_manifest) = 'object' and jsonb_typeof(v_manifest -> 'parts') = 'array' then
    v_list := v_manifest -> 'parts';
  end if;

  if v_list is null then
    v_why := 'no-manifest';
  elsif jsonb_array_length(v_list) < 2 then
    v_why := 'single';
  elsif jsonb_array_length(v_list) > 1000 then
    v_why := 'bad';
  else
    for i in 0 .. jsonb_array_length(v_list) - 1 loop
      v_entry := v_list -> i;
      if jsonb_typeof(v_entry) is distinct from 'object'
         or jsonb_typeof(v_entry -> 'startSec') is distinct from 'number' then
        v_why := 'bad';
        exit;
      end if;
      v_start := (v_entry ->> 'startSec')::numeric;
      if v_start < 0 or v_start > 2147483.647 then
        v_why := 'bad';
        exit;
      end if;
      v_id := case when jsonb_typeof(v_entry -> 'fileId') = 'string'
                   then btrim(v_entry ->> 'fileId') else '' end;
      v_ids := v_ids || v_id;
      v_offsets := v_offsets || floor(v_start::float8 * 1000 + 0.5)::integer;
      if i = 0 then
        if v_id <> btrim(p_file_id) then
          v_why := 'not-own';
          exit;
        end if;
        if v_offsets[1] <> 0 then
          v_why := 'bad';
          exit;
        end if;
      elsif v_offsets[i + 1] <= v_offsets[i]
         or (v_id <> '' and v_id = any (v_ids[1:i])) then
        v_why := 'bad';
        exit;
      end if;
    end loop;
  end if;
  if v_why is not null then
    return query select null::integer, p_file_id, null::integer, 'refused'::text, v_why, null::uuid, null::uuid;
    return;
  end if;

  -- Part 1's file, held until this returns, as source_file_add_alias holds
  -- the address a new one joins.
  perform 1 from public.source_file_ids(array[p_provider], array[p_file_id], true);
  select a.canonical_id, a.offset_ms, a.user_id into v_target, v_first_offset, v_first_owner
    from public.source_file_aliases a
   where a.provider = p_provider and a.provider_file_id = p_file_id
   for update;
  if v_target is null then
    raise exception 'source_file_join_parts: part 1''s address was removed meanwhile'
      using errcode = '40001';
  end if;
  if v_first_offset <> 0 then
    return query select null::integer, p_file_id, null::integer, 'refused'::text, 'part'::text, v_target, null::uuid;
    return;
  end if;

  for i in 2 .. cardinality(v_ids) loop
    v_id := v_ids[i];
    if v_id = '' then
      return query select i, null::text, v_offsets[i], 'skipped'::text, 'no-id'::text, v_target, null::uuid;
      continue;
    end if;
    v_lists := exists (
      select 1 from public.external_media_transcripts t
       where t.provider = p_provider and t.provider_file_id = v_id and t.parts_json is not null
    );
    -- A named part is held before it is judged. One nobody has named joins at
    -- once (records made from it or not: the manifest is the proof), unless it
    -- holds a manifest itself. One named or removed in between is tried again.
    v_other := null;
    v_added := 0;
    for attempt in 1..3 loop
      select a.canonical_id, a.offset_ms, a.user_id into v_other, v_other_offset, v_other_owner
        from public.source_file_aliases a
       where a.provider = p_provider and a.provider_file_id = v_id
       for update;
      exit when v_other is not null or v_lists;
      insert into public.source_file_aliases as a (provider, provider_file_id, canonical_id, offset_ms)
      values (p_provider, v_id, v_target, v_offsets[i])
      on conflict on constraint source_file_aliases_pkey do nothing;
      get diagnostics v_added = row_count;
      exit when v_added > 0;
    end loop;
    if v_added > 0 then
      return query select i, v_id, v_offsets[i], 'joined'::text, null::text, v_target, null::uuid;
      continue;
    end if;
    if v_other is null and not v_lists then
      raise exception 'source_file_join_parts: a part''s address kept changing'
        using errcode = '40001';
    end if;

    if v_other = v_target then
      return query select i, v_id, v_offsets[i],
        case when v_other_offset = v_offsets[i] then 'already' else 'offset-differs' end,
        null::text, v_target, null::uuid;
      continue;
    end if;
    if v_lists then
      return query select i, v_id, v_offsets[i], 'conflict'::text, 'manifest'::text, v_target, v_other;
      continue;
    end if;
    if exists (
      select 1 from public.source_file_aliases a
       where a.canonical_id = v_other
         and not (a.provider = p_provider and a.provider_file_id = v_id)
    ) then
      return query select i, v_id, v_offsets[i], 'conflict'::text, 'shared'::text, v_target, v_other;
      continue;
    end if;
    if exists (
      select 1 from public.source_files f
       where f.canonical_id = v_other and f.split_from is not null
    ) then
      return query select i, v_id, v_offsets[i], 'conflict'::text, 'split'::text, v_target, v_other;
      continue;
    end if;
    if v_first_owner is not null and v_other_owner is not null and v_other_owner <> v_first_owner then
      return query select i, v_id, v_offsets[i], 'conflict'::text, 'owner'::text, v_target, v_other;
      continue;
    end if;

    -- Its own file was only this address. If another address joined that file
    -- meanwhile, the delete below fails on the foreign key and nothing here is
    -- kept (the caller tries once more).
    update public.source_file_aliases a
       set canonical_id = v_target, offset_ms = v_offsets[i]
     where a.provider = p_provider and a.provider_file_id = v_id;
    if public.source_file_address_derived(p_provider, v_id) then
      return query select i, v_id, v_offsets[i], 'joined'::text, 'kept'::text, v_target, v_other;
    else
      delete from public.source_files f where f.canonical_id = v_other;
      return query select i, v_id, v_offsets[i], 'joined'::text, null::text, v_target, v_other;
    end if;
  end loop;
end;
$$;

ALTER FUNCTION "public"."source_file_join_parts"("p_provider" "text", "p_file_id" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."source_file_part_spans"("p_providers" "text"[], "p_file_ids" "text"[]) RETURNS TABLE("provider" "text", "provider_file_id" "text", "canonical_id" "uuid", "offset_ms" integer, "next_offset_ms" integer, "file_end_ms" integer)
    LANGUAGE "plpgsql" STABLE
    SET "search_path" TO ''
    AS $$
#variable_conflict use_column
begin
  if p_providers is null or p_file_ids is null then
    return;
  end if;
  if cardinality(p_providers) <> cardinality(p_file_ids) then
    raise exception 'source_file_part_spans: p_providers and p_file_ids differ in length'
      using errcode = '22023';
  end if;
  return query
    select a.provider, a.provider_file_id, a.canonical_id, a.offset_ms,
           (select min(b.offset_ms) from public.source_file_aliases b
             where b.canonical_id = a.canonical_id and b.offset_ms > a.offset_ms),
           f.duration_ms
      from (
        select distinct u.provider, u.file_id
          from unnest(p_providers, p_file_ids) as u(provider, file_id)
      ) w
      join public.source_file_aliases a
        on a.provider = w.provider and a.provider_file_id = w.file_id
      join public.source_files f on f.canonical_id = a.canonical_id;
end;
$$;

ALTER FUNCTION "public"."source_file_part_spans"("p_providers" "text"[], "p_file_ids" "text"[]) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."source_file_remove_alias"("p_provider" "text", "p_file_id" "text") RETURNS TABLE("canonical_id" "uuid", "aliases_left" integer)
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
#variable_conflict use_column
declare
  v_id uuid;
begin
  delete from public.source_file_aliases a
   where a.provider = p_provider and a.provider_file_id = p_file_id
  returning a.canonical_id into v_id;
  if v_id is null then
    return;
  end if;
  return query
    select v_id, (select count(*)::integer from public.source_file_aliases a where a.canonical_id = v_id);
end;
$$;

ALTER FUNCTION "public"."source_file_remove_alias"("p_provider" "text", "p_file_id" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."source_file_set_fingerprint"("p_provider" "text", "p_file_id" "text", "p_size_bytes" bigint, "p_fingerprint" "text", "p_duration_ms" integer DEFAULT NULL::integer, "p_user_id" "text" DEFAULT NULL::"text", "p_merge" boolean DEFAULT false) RETURNS TABLE("outcome" "text", "canonical_id" "uuid")
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $_$
#variable_conflict use_column
declare
  v_user text := nullif(btrim(coalesce(p_user_id, '')), '');
  v_id uuid;
  v_owner text;
  v_offset integer;
  v_size bigint;
  v_fp text;
  v_split uuid;
  v_changed integer;
  v_outcome text := 'unchanged';
  v_matches uuid[];
begin
  if coalesce(p_provider, '') = '' or coalesce(p_file_id, '') = '' then
    raise exception 'source_file_set_fingerprint: the address needs a provider and a file id'
      using errcode = '22023';
  end if;
  if p_size_bytes is null or p_size_bytes <= 0 then
    raise exception 'source_file_set_fingerprint: the size must be above 0'
      using errcode = '22023';
  end if;
  if p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{32}$' then
    raise exception 'source_file_set_fingerprint: not a sampled fingerprint'
      using errcode = '22023';
  end if;
  if p_duration_ms is not null and p_duration_ms < 0 then
    raise exception 'source_file_set_fingerprint: the running time cannot be negative'
      using errcode = '22023';
  end if;

  perform 1 from public.source_file_ids(array[p_provider], array[p_file_id], true);
  select a.canonical_id, a.user_id, a.offset_ms into v_id, v_owner, v_offset
    from public.source_file_aliases a
   where a.provider = p_provider and a.provider_file_id = p_file_id
   for update;
  if v_id is null then
    raise exception 'source_file_set_fingerprint: the address was removed meanwhile'
      using errcode = '40001';
  end if;
  if v_owner is null and v_user is not null then
    update public.source_file_aliases a set user_id = v_user
     where a.provider = p_provider and a.provider_file_id = p_file_id;
    v_owner := v_user;
  end if;
  if v_offset > 0 then
    return query select 'part'::text, v_id;
    return;
  end if;

  select f.size_bytes, f.fingerprint, f.split_from into v_size, v_fp, v_split
    from public.source_files f
   where f.canonical_id = v_id
   for update;
  if (v_size is not null and v_size <> p_size_bytes)
     or (v_fp is not null and v_fp <> p_fingerprint) then
    return query select 'conflict'::text, v_id;
    return;
  end if;
  update public.source_files f
     set size_bytes = p_size_bytes,
         fingerprint = p_fingerprint,
         duration_ms = coalesce(f.duration_ms, p_duration_ms)
   where f.canonical_id = v_id
     and (f.fingerprint is null or (f.duration_ms is null and p_duration_ms is not null));
  get diagnostics v_changed = row_count;
  if v_changed > 0 then
    v_outcome := 'set';
  end if;

  if coalesce(p_merge, false) and v_owner is not null and v_split is null
     and not exists (
       select 1 from public.source_file_aliases a
        where a.canonical_id = v_id
          and not (a.provider = p_provider and a.provider_file_id = p_file_id)
     )
     and not public.source_file_has_derived(v_id) then
    select array_agg(m.id order by m.id) into v_matches
      from public.source_file_fingerprint_matches(p_size_bytes, p_fingerprint, v_owner) as m(id)
     where m.id <> v_id;
    if cardinality(v_matches) = 1 then
      update public.source_file_aliases a
         set canonical_id = v_matches[1], offset_ms = 0
       where a.provider = p_provider and a.provider_file_id = p_file_id;
      delete from public.source_files f where f.canonical_id = v_id;
      return query select 'merged'::text, v_matches[1];
      return;
    end if;
  end if;

  return query select v_outcome, v_id;
end;
$_$;

ALTER FUNCTION "public"."source_file_set_fingerprint"("p_provider" "text", "p_file_id" "text", "p_size_bytes" bigint, "p_fingerprint" "text", "p_duration_ms" integer, "p_user_id" "text", "p_merge" boolean) OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."source_file_unmerge"("p_provider" "text", "p_file_id" "text") RETURNS TABLE("outcome" "text", "canonical_id" "uuid", "previous_id" "uuid", "aliases_left" integer)
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
#variable_conflict use_column
declare
  v_old uuid;
  v_new uuid := gen_random_uuid();
begin
  select a.canonical_id into v_old
    from public.source_file_aliases a
   where a.provider = p_provider and a.provider_file_id = p_file_id
   for update;
  if v_old is null then
    return query select 'unknown'::text, null::uuid, null::uuid, null::integer;
    return;
  end if;
  insert into public.source_files (canonical_id, split_from) values (v_new, v_old);
  update public.source_file_aliases a
     set canonical_id = v_new, offset_ms = 0
   where a.provider = p_provider and a.provider_file_id = p_file_id;
  return query
    select 'split'::text, v_new, v_old,
           (select count(*)::integer from public.source_file_aliases a where a.canonical_id = v_old);
end;
$$;

ALTER FUNCTION "public"."source_file_unmerge"("p_provider" "text", "p_file_id" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."stale_guest_handle"("p_handle" "text") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  select exists (
    select 1 from public.handles h join public.pages p on p.id = h.page_id
    where h.handle = p_handle and h.user_id is null and p.owner_user_id is null
      and p.status = 'draft' and p.updated_at < now() - interval '30 days'
  );
$$;

ALTER FUNCTION "public"."stale_guest_handle"("p_handle" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."storage_objects_fill_store"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
begin
  if new.provider = 'ghl' then
    new.store := 'highlevel';
    new.ref := jsonb_build_object('media_id', new.ghl_media_id, 'location_id', new.ghl_location_id);
    new.counted := coalesce(new.ghl_location_id = public.shared_ghl_location_id(), false);
  elsif new.provider = 'supabase' then
    new.store := 'supabase';
    new.ref := jsonb_build_object('bucket', new.supabase_bucket, 'path', new.supabase_path);
    new.counted := true;
  elsif new.provider = 'box' then
    new.store := 'box';
    new.ref := jsonb_build_object('file_id', new.box_file_id);
    new.counted := false;
  end if;
  return new;
end;
$$;

ALTER FUNCTION "public"."storage_objects_fill_store"() OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."storage_ref_columns"() RETURNS TABLE("table_name" "text", "column_name" "text")
    LANGUAGE "sql" IMMUTABLE
    AS $$
  select * from public.storage_url_columns()
  union all
  select t, c from (values
    -- Keyed by provider file id.
    ('external_media_transcripts', 'provider_file_id'),
    ('source_vision_index', 'provider_file_id'),
    ('source_segment_index', 'provider_file_id'),
    ('source_segment_embeddings', 'provider_file_id'),
    ('source_face_embeddings', 'provider_file_id'),
    ('source_appearance_embeddings', 'provider_file_id'),
    ('source_entity_tags', 'provider_file_id'),
    ('source_object_tags', 'provider_file_id'),
    ('source_text_regions', 'provider_file_id'),
    ('source_moments', 'provider_file_id'),
    ('source_moments', 'still_url'),
    ('source_speakers', 'provider_file_id'),
    ('source_speaker_turns', 'provider_file_id'),
    ('source_speaker_parts', 'provider_file_id'),
    ('source_cards', 'provider_file_id'),
    ('source_card_signposts', 'provider_file_id'),
    ('source_card_signposts', 'key'),
    ('source_card_builds', 'provider_file_id'),
    ('clip_links', 'a_file_id'),
    ('clip_links', 'b_file_id'),
    ('source_person_links', 'key'),
    ('source_object_file_matches', 'provider_file_id'),
    ('source_character_matches', 'from_file_id'),
    ('source_character_matches', 'to_file_id'),
    ('source_user_groups', 'file_ids'),
    ('transcript_user_edits', 'source_id'),
    ('avatar_clips', 'file_id'),
    ('library_items', 'source_id'),
    ('product_lab_stack_items', 'library_file_id'),
    ('media_files', 'file_id'),
    -- URL columns storage_url_columns() predates.
    ('avatar_clips', 'url'),
    ('avatar_generation_segments', 'output_url'),
    ('storyline_outputs', 'url'),
    ('storyline_outputs', 'clip_urls'),
    ('user_objects', 'videos'),
    ('user_places', 'videos'),
    ('user_avatars', 'voice_sample_urls'),
    ('template_components', 'edit'),
    ('template_components', 'thumbnail_url'),
    ('pipeline_avatar_calendars', 'source_url'),
    -- Promotion plans' posts and ads, and visitors' blocks (since 2026-12-13).
    ('page_entries', 'block')
  ) as v(t, c);
$$;

ALTER FUNCTION "public"."storage_ref_columns"() OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."storage_url_columns"() RETURNS TABLE("table_name" "text", "column_name" "text")
    LANGUAGE "sql" IMMUTABLE
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
  select t, c from (values
    ('shotstack_templates', 'edit'),
    ('shotstack_templates', 'thumbnail_url'),
    ('shotstack_templates', 'source_path'),
    ('shotstack_templates', 'caption_srt_assets'),
    ('shotstack_renders', 'output_url'),
    ('shotstack_renders', 'request_json'),
    ('shotstack_renders', 'storage_meta'),
    ('library_items', 'url'),
    ('library_items', 'thumbnail_url'),
    ('library_items', 'source_meta'),
    ('library_items', 'transcript_json'),
    ('pipeline_queue', 'source_video_url'),
    ('pipeline_queue', 'trimmed_video_url'),
    ('pipeline_queue', 'post_result'),
    ('pipeline_queue', 'social_meta'),
    ('pipeline_configs', 'generation_settings'),
    ('ghl_scheduled_posts', 'payload'),
    ('ghl_scheduled_posts', 'response'),
    ('tts_cloned_voices', 'reference_audio_url'),
    ('tts_cloned_voices', 'sample_urls'),
    ('tts_cloned_voices', 'preview_url'),
    ('external_media_transcripts', 'parts_json'),
    ('avatar_generations', 'source_image_url'),
    ('avatar_generation_segments', 'start_frame_url'),
    ('avatar_generation_segments', 'last_frame_url'),
    ('avatar_generation_segments', 'end_frame_url'),
    ('avatar_generation_segments', 'wan_plate_url'),
    ('avatar_generation_segments', 'generation_params'),
    ('storyline_scenes', 'start_frame_url'),
    ('storyline_scenes', 'end_frame_url'),
    ('user_avatars', 'source_images'),
    ('user_avatars', 'model_url'),
    ('user_objects', 'photos'),
    ('user_objects', 'model_url'),
    ('user_sets', 'rooms')
  ) as v(t, c);
$$;

ALTER FUNCTION "public"."storage_url_columns"() OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."sync_shared_ghl_location_id"("p_from_env" "text") RETURNS "text"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
declare
  v text := nullif(btrim(coalesce(p_from_env, '')), '');
begin
  if v is not null then
    insert into public.site_settings (key, value, updated_at)
    values ('sharedHighLevelLocationIdFromEnv', to_jsonb(v), now())
    on conflict (key) do update
      set value = excluded.value, updated_at = excluded.updated_at
      where public.site_settings.value is distinct from excluded.value;
  end if;
  return public.shared_ghl_location_id();
end;
$$;

ALTER FUNCTION "public"."sync_shared_ghl_location_id"("p_from_env" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."touch_page_from_entries"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
declare
  v_page uuid;
begin
  v_page := case when tg_op = 'DELETE' then old.page_id else new.page_id end;
  if v_page is not null then
    update public.pages set updated_at = now() where id = v_page;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

ALTER FUNCTION "public"."touch_page_from_entries"() OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."trial_credits_used"("p_user_id" "uuid", "p_bucket" "text", "p_scope" "text" DEFAULT ''::"text") RETURNS integer
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
  select count(distinct u.ref_id)::integer
  from public.trial_credit_limits l
  join public.trial_credit_usage u
    on u.user_id = p_user_id and u.bucket = l.bucket
  left join public.mcp_jobs j on j.id = u.job_id
  where l.bucket = p_bucket
    and (l.counted_per = 'user' or u.scope = coalesce(p_scope, ''))
    and u.created_at >= (select cycle_start from public.trial_cycle_bounds(p_user_id))
    and coalesce(j.status, '') <> 'error';
$$;

ALTER FUNCTION "public"."trial_credits_used"("p_user_id" "uuid", "p_bucket" "text", "p_scope" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."trial_cycle_anchor"("p_user_id" "uuid") RETURNS timestamp with time zone
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select coalesce(
    (select a.created_at from public.users u join auth.users a on a.id = u.auth_user_id where u.id = p_user_id),
    (select min(created_at) from public.trial_credit_usage where user_id = p_user_id),
    now()
  );
$$;

ALTER FUNCTION "public"."trial_cycle_anchor"("p_user_id" "uuid") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."trial_cycle_bounds"("p_user_id" "uuid") RETURNS TABLE("cycle_start" timestamp with time zone, "cycle_end" timestamp with time zone)
    LANGUAGE "plpgsql" STABLE
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
declare
  v_anchor timestamptz := public.trial_cycle_anchor(p_user_id);
  v_now timestamptz := now();
  v_months integer;
  v_start timestamptz;
begin
  if v_anchor > v_now then
    v_anchor := v_now;
  end if;
  v_months := (extract(year from v_now)::integer - extract(year from v_anchor)::integer) * 12
            + (extract(month from v_now)::integer - extract(month from v_anchor)::integer);
  v_start := v_anchor + make_interval(months => v_months);
  if v_start > v_now then
    v_months := v_months - 1;
    v_start := v_anchor + make_interval(months => v_months);
  end if;
  return query select v_start, v_anchor + make_interval(months => v_months + 1);
end;
$$;

ALTER FUNCTION "public"."trial_cycle_bounds"("p_user_id" "uuid") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."trial_pool_balance"("p_user_id" "uuid", "p_pool" "text") RETURNS TABLE("credit_limit" integer, "used" integer, "remaining" integer, "cycle_start" timestamp with time zone, "cycle_end" timestamp with time zone)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
  select l.credit_limit,
         public.trial_pool_used(p_user_id, p_pool) as used,
         greatest(l.credit_limit - public.trial_pool_used(p_user_id, p_pool), 0) as remaining,
         b.cycle_start,
         b.cycle_end
  from public.trial_pool_limits l, public.trial_cycle_bounds(p_user_id) b
  where l.pool = p_pool;
$$;

ALTER FUNCTION "public"."trial_pool_balance"("p_user_id" "uuid", "p_pool" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."trial_pool_used"("p_user_id" "uuid", "p_pool" "text") RETURNS integer
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public', 'extensions', 'pg_temp'
    AS $$
  select count(distinct (case when l.file_credit then '' else u.bucket end, u.ref_id))::integer
  from public.trial_credit_usage u
  join public.trial_credit_limits l on l.bucket = u.bucket
  left join public.mcp_jobs j on j.id = u.job_id
  where u.user_id = p_user_id
    and l.pool = p_pool
    and u.created_at >= (select cycle_start from public.trial_cycle_bounds(p_user_id))
    and coalesce(j.status, '') <> 'error';
$$;

ALTER FUNCTION "public"."trial_pool_used"("p_user_id" "uuid", "p_pool" "text") OWNER TO "postgres";

CREATE OR REPLACE FUNCTION "public"."try_fleet_agent_lock"() RETURNS boolean
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
begin
  update public.fleet_agent_lock
     set locked_until = now() + interval '6 minutes'
   where id and locked_until < now();
  return found;
end;
$$;

ALTER FUNCTION "public"."try_fleet_agent_lock"() OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."access_claims" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "product_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "kind" "text" NOT NULL,
    "store" "text" NOT NULL,
    "order_ref" "text",
    "order_key" "text",
    "purchased_on" "date",
    "note" "text" DEFAULT ''::"text" NOT NULL,
    "receipt_path" "text",
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "instant" boolean DEFAULT false NOT NULL,
    "grant_id" "uuid",
    "reason" "text" DEFAULT ''::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "decided_at" timestamp with time zone,
    "decided_by" "uuid",
    CONSTRAINT "access_claims_kind_check" CHECK (("kind" = ANY (ARRAY['order'::"text", 'store'::"text"]))),
    CONSTRAINT "access_claims_note_check" CHECK (("char_length"("note") <= 500)),
    CONSTRAINT "access_claims_order_key_check" CHECK (("char_length"("order_key") <= 80)),
    CONSTRAINT "access_claims_order_ref_check" CHECK (("char_length"("order_ref") <= 80)),
    CONSTRAINT "access_claims_reason_check" CHECK (("char_length"("reason") <= 300)),
    CONSTRAINT "access_claims_receipt_path_check" CHECK (("char_length"("receipt_path") <= 200)),
    CONSTRAINT "access_claims_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'approved'::"text", 'rejected'::"text"]))),
    CONSTRAINT "access_claims_store_check" CHECK ((("char_length"("store") >= 1) AND ("char_length"("store") <= 120)))
);

ALTER TABLE "public"."access_claims" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."access_code_batches" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "product_id" "uuid" NOT NULL,
    "label" "text" DEFAULT ''::"text" NOT NULL,
    "max_uses" integer,
    "active" boolean DEFAULT true NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "access_code_batches_label_check" CHECK (("char_length"("label") <= 80)),
    CONSTRAINT "access_code_batches_max_uses_check" CHECK ((("max_uses" IS NULL) OR ("max_uses" >= 1)))
);

ALTER TABLE "public"."access_code_batches" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."access_code_uses" (
    "code_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "used_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."access_code_uses" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."access_codes" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "batch_id" "uuid" NOT NULL,
    "product_id" "uuid" NOT NULL,
    "code" "text" NOT NULL,
    "uses" integer DEFAULT 0 NOT NULL,
    CONSTRAINT "access_codes_code_check" CHECK (("code" ~ '^[A-Z0-9]{6,32}$'::"text")),
    CONSTRAINT "access_codes_uses_check" CHECK (("uses" >= 0))
);

ALTER TABLE "public"."access_codes" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."access_grants" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "product_id" "uuid" NOT NULL,
    "note" "text" DEFAULT ''::"text" NOT NULL,
    "granted_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "access_grants_note_check" CHECK (("char_length"("note") <= 200))
);

ALTER TABLE "public"."access_grants" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."access_products" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "name" "text" NOT NULL,
    "summary" "text" DEFAULT ''::"text" NOT NULL,
    "amount" numeric(10,2) NOT NULL,
    "currency" "text" DEFAULT 'USD'::"text" NOT NULL,
    "billing" "text" DEFAULT 'one_time'::"text" NOT NULL,
    "unlocks" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "on_sale" boolean DEFAULT false NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "cloud_credits" integer DEFAULT 0 NOT NULL,
    "link_name" "text",
    "claim_mode" "text" DEFAULT 'off'::"text" NOT NULL,
    "claim_accepts" "text"[] DEFAULT '{order,store}'::"text"[] NOT NULL,
    "claim_receipt" "text" DEFAULT 'optional'::"text" NOT NULL,
    "claim_intro" "text" DEFAULT ''::"text" NOT NULL,
    CONSTRAINT "access_products_amount_check" CHECK ((("amount" >= (1)::numeric) AND ("amount" <= (10000)::numeric))),
    CONSTRAINT "access_products_billing_check" CHECK (("billing" = ANY (ARRAY['one_time'::"text", 'monthly'::"text"]))),
    CONSTRAINT "access_products_claim_accepts_check" CHECK (("claim_accepts" <@ ARRAY['order'::"text", 'store'::"text"])),
    CONSTRAINT "access_products_claim_intro_check" CHECK (("char_length"("claim_intro") <= 1000)),
    CONSTRAINT "access_products_claim_mode_check" CHECK (("claim_mode" = ANY (ARRAY['off'::"text", 'instant'::"text", 'review'::"text"]))),
    CONSTRAINT "access_products_claim_receipt_check" CHECK (("claim_receipt" = ANY (ARRAY['off'::"text", 'optional'::"text", 'required'::"text"]))),
    CONSTRAINT "access_products_cloud_credits_check" CHECK ((("cloud_credits" >= 0) AND ("cloud_credits" <= 100000))),
    CONSTRAINT "access_products_currency_check" CHECK (("currency" = 'USD'::"text")),
    CONSTRAINT "access_products_link_name_check" CHECK ((("link_name" IS NULL) OR ("link_name" ~ '^[a-z0-9]([a-z0-9-]{1,58}[a-z0-9])$'::"text"))),
    CONSTRAINT "access_products_name_check" CHECK ((("char_length"("name") >= 1) AND ("char_length"("name") <= 80))),
    CONSTRAINT "access_products_summary_check" CHECK (("char_length"("summary") <= 400))
);

ALTER TABLE "public"."access_products" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."affiliate_link_pages" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "affiliate_link_id" "uuid" NOT NULL,
    "label" "text" DEFAULT 'Affiliate link'::"text" NOT NULL,
    "url" "text" NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."affiliate_link_pages" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."affiliate_links" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "name" "text" NOT NULL,
    "url" "text" NOT NULL,
    "created_by" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "login_url" "text",
    "description" "text",
    "commission_kind" "text" DEFAULT 'percent'::"text" NOT NULL,
    "commission_value" numeric,
    "signup_url" "text",
    "tier2_commission_kind" "text" DEFAULT 'percent'::"text" NOT NULL,
    "tier2_commission_value" numeric,
    "owner_user_id" "uuid",
    CONSTRAINT "affiliate_links_commission_kind_check" CHECK (("commission_kind" = ANY (ARRAY['percent'::"text", 'amount'::"text"]))),
    CONSTRAINT "affiliate_links_tier2_commission_kind_check" CHECK (("tier2_commission_kind" = ANY (ARRAY['percent'::"text", 'amount'::"text"])))
);

ALTER TABLE "public"."affiliate_links" OWNER TO "postgres";

COMMENT ON TABLE "public"."affiliate_links" IS 'Named affiliate URLs for a workspace. Service-role only; RLS deny-all.';

CREATE TABLE IF NOT EXISTS "public"."agent_jobs" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "wallet" "text" NOT NULL,
    "provider" "text" NOT NULL,
    "external_id" "text" NOT NULL,
    "status" "text" DEFAULT 'queued'::"text" NOT NULL,
    "env" "text",
    "result_url" "text",
    "payload" "jsonb",
    "paid_amount" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "agent_jobs_provider_check" CHECK (("provider" = 'shotstack'::"text"))
);

ALTER TABLE "public"."agent_jobs" OWNER TO "postgres";

COMMENT ON TABLE "public"."agent_jobs" IS 'Ownership + status for AgentCash wrapper jobs keyed by paying/SIWX wallet.';

CREATE TABLE IF NOT EXISTS "public"."ai_director_chat_shares" (
    "chat_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "public"."pipeline_role" DEFAULT 'viewer'::"public"."pipeline_role" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."ai_director_chat_shares" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ai_director_chats" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_user_id" "text" NOT NULL,
    "pipeline_id" "text",
    "template_id" "text",
    "queue_id" "uuid",
    "title" "text" DEFAULT 'AI chat'::"text" NOT NULL,
    "status" "text" DEFAULT 'draft'::"text" NOT NULL,
    "visibility" "text" DEFAULT 'private'::"text" NOT NULL,
    "messages" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "session_state" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "ai_director_chats_status_check" CHECK (("status" = ANY (ARRAY['draft'::"text", 'saved'::"text"]))),
    CONSTRAINT "ai_director_chats_visibility_check" CHECK (("visibility" = ANY (ARRAY['private'::"text", 'shared'::"text"])))
);

ALTER TABLE "public"."ai_director_chats" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."api_keys" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "name" "text" DEFAULT 'MCP Key'::"text" NOT NULL,
    "key_hash" "text" NOT NULL,
    "key_prefix" "text" NOT NULL,
    "scopes" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "last_used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."api_keys" OWNER TO "postgres";

COMMENT ON TABLE "public"."api_keys" IS 'Personal API keys for the remote MCP server. Only the SHA-256 hash is stored; validated by lib/mcp/api-key.ts.';

CREATE TABLE IF NOT EXISTS "public"."avatar_clips" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "avatar_id" "uuid" NOT NULL,
    "kind" "text" DEFAULT 'source'::"text" NOT NULL,
    "url" "text" NOT NULL,
    "name" "text",
    "file_id" "text",
    "source_id" "text",
    "provider" "text",
    "content_type" "text",
    "origin" "text",
    "used_clip_ids" "uuid"[] DEFAULT '{}'::"uuid"[] NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "look" "jsonb",
    CONSTRAINT "avatar_clips_kind_check" CHECK (("kind" = ANY (ARRAY['source'::"text", 'output'::"text"])))
);

ALTER TABLE "public"."avatar_clips" OWNER TO "postgres";

COMMENT ON TABLE "public"."avatar_clips" IS 'Videos an avatar appears in. Service-role only; RLS deny-all for anon/authenticated.';

COMMENT ON COLUMN "public"."avatar_clips"."look" IS 'Browser look tags for one measured frame: clothes, build, buildRatio, action, activity, location, inspectedAt, looksSkipped.';

CREATE TABLE IF NOT EXISTS "public"."avatar_content_posts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "clip_id" "uuid" NOT NULL,
    "social_connection_id" "uuid" NOT NULL,
    "pipeline_id" "uuid",
    "posted_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "pipeline_queue_id" "uuid",
    "source" "text" DEFAULT 'manual'::"text" NOT NULL,
    CONSTRAINT "avatar_content_posts_source_check" CHECK (("source" = ANY (ARRAY['manual'::"text", 'queue'::"text"])))
);

ALTER TABLE "public"."avatar_content_posts" OWNER TO "postgres";

COMMENT ON TABLE "public"."avatar_content_posts" IS 'Avatar-global post ledger for uniqueness. Service-role only; RLS deny-all for anon/authenticated.';

CREATE TABLE IF NOT EXISTS "public"."avatar_generation_segments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "generation_id" "uuid" NOT NULL,
    "sort_order" integer DEFAULT 0 NOT NULL,
    "version" integer DEFAULT 1 NOT NULL,
    "motion_prompt" "text",
    "script" "text",
    "duration_sec" real DEFAULT 5 NOT NULL,
    "continue_from_segment_id" "uuid",
    "start_frame_url" "text",
    "last_frame_url" "text",
    "output_url" "text",
    "clip_id" "uuid",
    "job_id" "text",
    "status" "text" DEFAULT 'running'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "end_frame_url" "text",
    "lines" "jsonb",
    "storyline_scene_id" "uuid",
    "talking_style" "text",
    "wan_plate_url" "text",
    "seed" bigint,
    "quality" "text",
    "generation_params" "jsonb",
    CONSTRAINT "avatar_generation_segments_quality_check" CHECK ((("quality" IS NULL) OR ("quality" = ANY (ARRAY['draft'::"text", 'standard'::"text", 'final'::"text", 'fast'::"text", 'full'::"text"])))),
    CONSTRAINT "avatar_generation_segments_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'running'::"text", 'done'::"text", 'failed'::"text"]))),
    CONSTRAINT "avatar_generation_segments_talking_style_check" CHECK ((("talking_style" IS NULL) OR ("talking_style" = ANY (ARRAY['auto'::"text", 'photo'::"text", 'stylized'::"text"]))))
);

ALTER TABLE "public"."avatar_generation_segments" OWNER TO "postgres";

COMMENT ON TABLE "public"."avatar_generation_segments" IS 'Unique-motion takes in a generation chain. Service-role only; RLS deny-all for anon/authenticated.';

COMMENT ON COLUMN "public"."avatar_generation_segments"."status" IS 'pending = waiting on a previous hop; running = job claimed; done/failed = terminal.';

COMMENT ON COLUMN "public"."avatar_generation_segments"."end_frame_url" IS 'Optional Wan I2V last-frame still. last_frame_url is the extracted end of the finished clip.';

COMMENT ON COLUMN "public"."avatar_generation_segments"."lines" IS 'Voiceover lines [{ avatarId, voiceId, script, startSec }]. Null = legacy script column only.';

COMMENT ON COLUMN "public"."avatar_generation_segments"."storyline_scene_id" IS 'Storyline scene this hop is a take of.';

COMMENT ON COLUMN "public"."avatar_generation_segments"."talking_style" IS 'Requested or resulting talking overlay (auto|photo|stylized).';

COMMENT ON COLUMN "public"."avatar_generation_segments"."wan_plate_url" IS 'Wan I2V plate before LatentSync overlay. reuseMotion must use this, not output_url.';

COMMENT ON COLUMN "public"."avatar_generation_segments"."seed" IS 'Wan sampler seed for this take. Replay this exact value to reproduce it.';

COMMENT ON COLUMN "public"."avatar_generation_segments"."quality" IS 'Render tier (draft|standard|final; fast|full are the older names).';

COMMENT ON COLUMN "public"."avatar_generation_segments"."generation_params" IS 'What the worker rendered with: steps, cfg, fps, size, attention, model build.';

CREATE TABLE IF NOT EXISTS "public"."avatar_generations" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "pipeline_id" "uuid",
    "avatar_id" "uuid",
    "backend" "text" DEFAULT 'i2v'::"text" NOT NULL,
    "source_image_url" "text",
    "treat_as" "text" DEFAULT 'individual'::"text" NOT NULL,
    "joined_clip_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "storyline_id" "uuid",
    CONSTRAINT "avatar_generations_backend_check" CHECK (("backend" = ANY (ARRAY['i2v'::"text", 't2v'::"text"]))),
    CONSTRAINT "avatar_generations_treat_as_check" CHECK (("treat_as" = ANY (ARRAY['joined'::"text", 'individual'::"text"])))
);

ALTER TABLE "public"."avatar_generations" OWNER TO "postgres";

COMMENT ON TABLE "public"."avatar_generations" IS 'ComfyUI I2V/T2V generation chains. Service-role only; RLS deny-all for anon/authenticated.';

COMMENT ON COLUMN "public"."avatar_generations"."storyline_id" IS 'Generation run that produced takes for a storyline.';

CREATE TABLE IF NOT EXISTS "public"."avatar_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "avatar_id" "uuid" NOT NULL,
    "role" "public"."avatar_share_role" DEFAULT 'user'::"public"."avatar_share_role" NOT NULL,
    "token" "text" NOT NULL,
    "email" "text",
    "created_by" "uuid",
    "expires_at" timestamp with time zone,
    "used_by" "uuid",
    "used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."avatar_invites" OWNER TO "postgres";

COMMENT ON TABLE "public"."avatar_invites" IS 'Avatar invites (email + token links). Service-role only; RLS deny-all for anon/authenticated.';

CREATE TABLE IF NOT EXISTS "public"."avatar_shares" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "avatar_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "public"."avatar_share_role" DEFAULT 'user'::"public"."avatar_share_role" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."avatar_shares" OWNER TO "postgres";

COMMENT ON TABLE "public"."avatar_shares" IS 'Share an avatar with another user. Service-role only; RLS deny-all for anon/authenticated.';

CREATE TABLE IF NOT EXISTS "public"."bcp47_language_tags" (
    "tag" "text" NOT NULL,
    "name" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."bcp47_language_tags" OWNER TO "postgres";

COMMENT ON TABLE "public"."bcp47_language_tags" IS 'YouTube video languages (YouTube Data API i18nLanguages, hl=en_US) with English labels';

CREATE TABLE IF NOT EXISTS "public"."browser_ai_device_ceiling" (
    "device_id" "text" NOT NULL,
    "user_id" "text",
    "device_group" "text",
    "proven_bytes" bigint DEFAULT 0 NOT NULL,
    "crashed_at" timestamp with time zone,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."browser_ai_device_ceiling" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."browser_ai_telemetry" (
    "id" bigint NOT NULL,
    "user_id" "text",
    "device_id" "text",
    "session_id" "text" NOT NULL,
    "device_group" "text",
    "event_type" "text" NOT NULL,
    "family" "text",
    "variant" "text",
    "bytes" bigint,
    "duration_ms" integer,
    "from_level" "text",
    "to_level" "text",
    "by_family" "text",
    "detail" "jsonb",
    "user_agent" "text",
    "event_at" timestamp with time zone NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."browser_ai_telemetry" OWNER TO "postgres";

COMMENT ON TABLE "public"."browser_ai_telemetry" IS 'lib/browser-ai/telemetry.ts events. event_type: probe|load|load-failed|unload|evict|decision|pressure|gpu-oom|device-lost|unexpected-reload|held|staircase|crash-report.';

ALTER TABLE "public"."browser_ai_telemetry" ALTER COLUMN "id" ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME "public"."browser_ai_telemetry_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE IF NOT EXISTS "public"."clip_links" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "a_provider" "text" NOT NULL,
    "a_file_id" "text" NOT NULL,
    "a_t0_ms" integer NOT NULL,
    "a_t1_ms" integer NOT NULL,
    "a_title" "text",
    "a_text" "text",
    "b_provider" "text" NOT NULL,
    "b_file_id" "text" NOT NULL,
    "b_t0_ms" integer NOT NULL,
    "b_t1_ms" integer NOT NULL,
    "b_title" "text",
    "b_text" "text",
    "kind" "text" NOT NULL,
    "strength" double precision DEFAULT 0 NOT NULL,
    "why" "text" DEFAULT ''::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "origin" "text" DEFAULT 'auto'::"text" NOT NULL,
    "owner_id" "text" DEFAULT ''::"text" NOT NULL,
    "basis" "text" DEFAULT 'idea'::"text" NOT NULL,
    "subject" "text" DEFAULT ''::"text" NOT NULL,
    "evidence" "jsonb",
    CONSTRAINT "clip_links_basis_check" CHECK (("basis" = ANY (ARRAY['idea'::"text", 'card'::"text"]))),
    CONSTRAINT "clip_links_kind_check" CHECK (("kind" = ANY (ARRAY['topic'::"text", 'entity'::"text", 'speaker'::"text", 'look'::"text", 'question_answer'::"text", 'claim_proof'::"text", 'setup_payoff'::"text", 'same_point'::"text", 'contradiction'::"text", 'response'::"text", 'continues'::"text"]))),
    CONSTRAINT "clip_links_origin_check" CHECK (("origin" = ANY (ARRAY['auto'::"text", 'manual'::"text", 'hidden'::"text"])))
);

ALTER TABLE "public"."clip_links" OWNER TO "postgres";

COMMENT ON COLUMN "public"."clip_links"."subject" IS 'What the link is about, so two links of one kind between the same two moments differ: ''topic:<key>'', ''<signpost kind>:<key>'' or ''tag:<label>'' (tags, joined by '' + ''), ''words:<the three that count most>'', ''look'', ''voice'', ''speaker:<name>''. '''' for the only link of its kind between two moments (a model''s reading, a reply, a pin or a hide) and for every row kept before subjects. Part of the unique rule. Written by lib/clip/links/facts.ts and lib/linking/stored.ts.';

COMMENT ON COLUMN "public"."clip_links"."evidence" IS 'What the link was made from: {words, score}, {signpost}, {tags}, {cosine}, {cosine, window}, {voices, match}, {speaker}, {speakers, gap}, {model: true}. Null for a pin, a hide and every row kept before evidence.';

CREATE TABLE IF NOT EXISTS "public"."cloned_voice_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "voice_id" "uuid" NOT NULL,
    "role" "public"."cloned_voice_role" DEFAULT 'user'::"public"."cloned_voice_role" NOT NULL,
    "token" "text" NOT NULL,
    "email" "text",
    "created_by" "uuid",
    "expires_at" timestamp with time zone,
    "used_by" "uuid",
    "used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."cloned_voice_invites" OWNER TO "postgres";

COMMENT ON TABLE "public"."cloned_voice_invites" IS 'Cloned-voice invites (email + token links). Service-role only; RLS deny-all for anon/authenticated.';

CREATE TABLE IF NOT EXISTS "public"."cloned_voice_shares" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "voice_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "public"."cloned_voice_role" DEFAULT 'user'::"public"."cloned_voice_role" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."cloned_voice_shares" OWNER TO "postgres";

COMMENT ON TABLE "public"."cloned_voice_shares" IS 'Share a cloned voice with another user. Service-role only; RLS deny-all for anon/authenticated.';

CREATE TABLE IF NOT EXISTS "public"."cloud_credit_spends" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "bucket" "text" NOT NULL,
    "ref_id" "text" NOT NULL,
    "job_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."cloud_credit_spends" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."community_bans" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "board_id" "uuid",
    "reason" "text" DEFAULT ''::"text" NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "community_bans_reason_check" CHECK (("char_length"("reason") <= 500))
);

ALTER TABLE "public"."community_bans" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."community_boards" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "title" "text" NOT NULL,
    "summary" "text" DEFAULT ''::"text" NOT NULL,
    "color" "text",
    "access" "text" DEFAULT 'locked'::"text" NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    "published" boolean DEFAULT false NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "sales_page" "text" DEFAULT ''::"text" NOT NULL,
    CONSTRAINT "community_boards_access_check" CHECK (("access" = ANY (ARRAY['open'::"text", 'locked'::"text"]))),
    CONSTRAINT "community_boards_sales_page_check" CHECK (("char_length"("sales_page") <= 20000)),
    CONSTRAINT "community_boards_summary_check" CHECK (("char_length"("summary") <= 400)),
    CONSTRAINT "community_boards_title_check" CHECK ((("char_length"("title") >= 1) AND ("char_length"("title") <= 80)))
);

ALTER TABLE "public"."community_boards" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."community_email_optouts" (
    "user_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."community_email_optouts" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."community_posts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "thread_id" "uuid" NOT NULL,
    "author_id" "uuid",
    "body" "text" NOT NULL,
    "status" "text" DEFAULT 'visible'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "edited_at" timestamp with time zone,
    "search" "tsvector" GENERATED ALWAYS AS ("to_tsvector"('"simple"'::"regconfig", COALESCE("body", ''::"text"))) STORED,
    CONSTRAINT "community_posts_body_check" CHECK ((("char_length"("body") >= 1) AND ("char_length"("body") <= 20000))),
    CONSTRAINT "community_posts_status_check" CHECK (("status" = ANY (ARRAY['visible'::"text", 'pending'::"text", 'hidden'::"text"])))
);

ALTER TABLE "public"."community_posts" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."community_reports" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "post_id" "uuid" NOT NULL,
    "reporter_id" "uuid" NOT NULL,
    "reason" "text" DEFAULT ''::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "resolved_at" timestamp with time zone,
    "resolved_by" "uuid",
    CONSTRAINT "community_reports_reason_check" CHECK (("char_length"("reason") <= 500))
);

ALTER TABLE "public"."community_reports" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."community_threads" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "board_id" "uuid" NOT NULL,
    "author_id" "uuid",
    "title" "text" NOT NULL,
    "status" "text" DEFAULT 'visible'::"text" NOT NULL,
    "pinned" boolean DEFAULT false NOT NULL,
    "closed" boolean DEFAULT false NOT NULL,
    "post_count" integer DEFAULT 0 NOT NULL,
    "last_post_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "search" "tsvector" GENERATED ALWAYS AS ("to_tsvector"('"simple"'::"regconfig", COALESCE("title", ''::"text"))) STORED,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "community_threads_status_check" CHECK (("status" = ANY (ARRAY['visible'::"text", 'pending'::"text", 'hidden'::"text"]))),
    CONSTRAINT "community_threads_title_check" CHECK ((("char_length"("title") >= 1) AND ("char_length"("title") <= 160)))
);

ALTER TABLE "public"."community_threads" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."compute_connections" (
    "user_id" "uuid" NOT NULL,
    "provider" "text" NOT NULL,
    "method" "text" NOT NULL,
    "ciphertext" "text",
    "fields" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "hint" "text" DEFAULT ''::"text" NOT NULL,
    "account" "jsonb",
    "scopes" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "expires_at" timestamp with time zone,
    "status" "text" DEFAULT 'ok'::"text" NOT NULL,
    "last_error" "text",
    "last_verified_at" timestamp with time zone,
    "monthly_cap_usd" numeric(10,2),
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "compute_connections_method_check" CHECK (("method" = ANY (ARRAY['oauth'::"text", 'role'::"text", 'key'::"text"]))),
    CONSTRAINT "compute_connections_monthly_cap_usd_check" CHECK ((("monthly_cap_usd" IS NULL) OR ("monthly_cap_usd" > (0)::numeric))),
    CONSTRAINT "compute_connections_provider_check" CHECK (("provider" = ANY (ARRAY['huggingface'::"text", 'aws'::"text", 'runpod'::"text", 'modal'::"text", 'clore'::"text", 'salad'::"text"]))),
    CONSTRAINT "compute_connections_status_check" CHECK (("status" = ANY (ARRAY['ok'::"text", 'unchecked'::"text", 'needs_reconnect'::"text"])))
);

ALTER TABLE "public"."compute_connections" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."device_ai_preferences" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "device_id" "text" NOT NULL,
    "task_model_preferences" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "browser_ai" "jsonb"
);

ALTER TABLE "public"."device_ai_preferences" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."device_sessions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "device_id" "text" NOT NULL,
    "topic" "text",
    "user_agent" "text",
    "is_generating" boolean DEFAULT false NOT NULL,
    "connected_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "last_seen_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "disconnected_at" timestamp with time zone,
    "activity" "text",
    "capabilities" "jsonb",
    "recent_failures" "jsonb"
);

ALTER TABLE "public"."device_sessions" OWNER TO "postgres";

COMMENT ON TABLE "public"."device_sessions" IS 'Durable record of Realtime device presence (one row per connect). Written server-side via /api/presence with the service role.';

COMMENT ON COLUMN "public"."device_sessions"."activity" IS 'Human-readable label of what the device is currently doing (null when idle). Pushed on change via /api/presence.';

COMMENT ON COLUMN "public"."device_sessions"."capabilities" IS 'Client-reported capability snapshot used to route heavy MCP jobs (tier, cpuCores, memoryGb, webgpu, isMobile). Null means unknown — treated as capable, so a missing snapshot never silently moves work onto our GPUs.';

COMMENT ON COLUMN "public"."device_sessions"."recent_failures" IS 'Per-demand-class failure breaker ({model|gpu|render: {failures: [epoch ms], trippedAt}}), written by /api/worker/jobs on a failed heavy job from this device. Null means none; a tripped class is skipped by dispatch for 30 minutes.';

CREATE TABLE IF NOT EXISTS "public"."editor_sessions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "template_id" "uuid",
    "surface" "text" DEFAULT 'tab'::"text" NOT NULL,
    "device_id" "text",
    "instance_id" "text",
    "ghl_location_id" "text",
    "pipeline_id" "uuid",
    "title" "text",
    "status" "text" DEFAULT 'live'::"text" NOT NULL,
    "mcp_client_id" "text",
    "last_edit_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "last_seen_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "hibernated_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "editor_sessions_status_chk" CHECK (("status" = ANY (ARRAY['live'::"text", 'hibernated'::"text", 'closed'::"text"]))),
    CONSTRAINT "editor_sessions_surface_chk" CHECK (("surface" = ANY (ARRAY['tab'::"text", 'iframe'::"text", 'worker'::"text"])))
);

ALTER TABLE "public"."editor_sessions" OWNER TO "postgres";

COMMENT ON TABLE "public"."editor_sessions" IS 'One editor session (tab) per template per user. Routes MCP editor_* jobs to the realm holding that template; see lib/mcp/editor-session.ts.';

COMMENT ON COLUMN "public"."editor_sessions"."device_id" IS 'Realm currently holding the session, or null while hibernated. Advisory: jobs are pinned on the session id because a wake changes this.';

COMMENT ON COLUMN "public"."editor_sessions"."last_edit_at" IS 'Bumped on every applied edit. LRU key for live-session admission and tab ordering.';

CREATE TABLE IF NOT EXISTS "public"."entitlement_comps" (
    "email" "text" NOT NULL,
    "product_id" "text" NOT NULL,
    "note" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "entitlement_comps_email_check" CHECK (("email" = "lower"("email")))
);

ALTER TABLE "public"."entitlement_comps" OWNER TO "postgres";

COMMENT ON TABLE "public"."entitlement_comps" IS 'Comped accounts: email → Whop product id whose grants they get without a membership.';

CREATE TABLE IF NOT EXISTS "public"."external_media_transcripts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "filename" "text" NOT NULL,
    "content_type" "text",
    "transcript_status" "text" DEFAULT 'none'::"text" NOT NULL,
    "transcript_json" "jsonb",
    "transcript_text" "text",
    "transcript_error" "text",
    "transcript_attempts" integer DEFAULT 0 NOT NULL,
    "transcript_updated_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "transcript_chunks_done" integer DEFAULT 0 NOT NULL,
    "transcript_chunks_total" integer DEFAULT 0 NOT NULL,
    "clip_analysis_status" "text" DEFAULT 'none'::"text" NOT NULL,
    "clip_analysis_json" "jsonb",
    "clip_analysis_updated_at" timestamp with time zone,
    "clip_analysis_chunks_done" integer DEFAULT 0 NOT NULL,
    "clip_analysis_chunks_total" integer DEFAULT 0 NOT NULL,
    "parts_json" "jsonb",
    "created_by" "uuid",
    "vision_frames" "jsonb",
    CONSTRAINT "external_media_transcripts_clip_analysis_status_check" CHECK (("clip_analysis_status" = ANY (ARRAY['none'::"text", 'partial'::"text", 'done'::"text", 'failed'::"text"])))
);

ALTER TABLE "public"."external_media_transcripts" OWNER TO "postgres";

COMMENT ON COLUMN "public"."external_media_transcripts"."parts_json" IS 'Logical multi-part source manifest: { version, totalDurationSec, totalBytes?, parts: [{ fileId, url, startSec, endSec, overlapSec, durationSec, bytes? }] }. Keyed by part 1''s provider_file_id. Sizes are optional (absent on manifests written before 20260726000000).';

COMMENT ON COLUMN "public"."external_media_transcripts"."created_by" IS 'User whose transcription produced this row. Lets a direct read/update be authorized without re-deriving reachability; null for rows written before the column existed.';

CREATE TABLE IF NOT EXISTS "public"."firstpromoter_events" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "source" "text" NOT NULL,
    "event_id" "text",
    "event_type" "text" NOT NULL,
    "referral_key" "text",
    "email" "text",
    "uid" "text",
    "lead_id" "text",
    "state" "text",
    "subscription_status" "text" NOT NULL,
    "campaign_name" "text",
    "plan_name" "text",
    "visitor_sub_id" "text",
    "reward_amount_cents" integer,
    "conversion_amount_cents" integer,
    "customer_since" timestamp with time zone,
    "cancelled_at" timestamp with time zone,
    "occurred_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "payload" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "firstpromoter_events_source_check" CHECK (("source" = ANY (ARRAY['postback'::"text", 'webhook'::"text"]))),
    CONSTRAINT "firstpromoter_events_subscription_status_check" CHECK (("subscription_status" = ANY (ARRAY['lead'::"text", 'trial'::"text", 'active'::"text", 'cancelled'::"text", 'unknown'::"text"])))
);

ALTER TABLE "public"."firstpromoter_events" OWNER TO "postgres";

COMMENT ON TABLE "public"."firstpromoter_events" IS 'Append-only FirstPromoter / HighLevel affiliate postbacks and webhooks. Service-role only.';

CREATE TABLE IF NOT EXISTS "public"."fleet_agent_lock" (
    "id" boolean DEFAULT true NOT NULL,
    "locked_until" timestamp with time zone DEFAULT '-infinity'::timestamp with time zone NOT NULL,
    CONSTRAINT "fleet_agent_lock_id_check" CHECK ("id")
);

ALTER TABLE "public"."fleet_agent_lock" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."fleet_agent_schedules" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "name" "text" DEFAULT 'Untitled'::"text" NOT NULL,
    "cron_expr" "text" NOT NULL,
    "prompt" "text" NOT NULL,
    "enabled" boolean DEFAULT true NOT NULL,
    "instance_id" "text",
    "tools" "jsonb" DEFAULT '["worker_status", "worker_prefetch", "worker_recycle", "probe", "queue_list", "queue_qc_render"]'::"jsonb" NOT NULL,
    "keep_warm_minutes" integer DEFAULT 0 NOT NULL,
    "last_run_at" timestamp with time zone,
    "last_status" "text",
    "last_error" "text",
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."fleet_agent_schedules" OWNER TO "postgres";

COMMENT ON TABLE "public"."fleet_agent_schedules" IS 'Fleet-console Qwen automations. Minimum interval 15 minutes. Executed by GET /api/cron/fleet-agent.';

CREATE TABLE IF NOT EXISTS "public"."fleet_demand_samples" (
    "bucket_start" timestamp with time zone NOT NULL,
    "dow" smallint NOT NULL,
    "hour" smallint NOT NULL,
    "concurrent_users_peak" integer DEFAULT 0 NOT NULL,
    "users_waiting_peak" integer DEFAULT 0 NOT NULL,
    "wait_seconds_p50" numeric,
    "wait_seconds_p95" numeric,
    "machines_ready" integer DEFAULT 0 NOT NULL,
    "slots_busy" integer DEFAULT 0 NOT NULL,
    "cloud_jobs" integer DEFAULT 0 NOT NULL
);

ALTER TABLE "public"."fleet_demand_samples" OWNER TO "postgres";

COMMENT ON TABLE "public"."fleet_demand_samples" IS 'Hourly demand. concurrent_users_peak is the forecast target — never job count.';

CREATE TABLE IF NOT EXISTS "public"."fleet_hardware_perf" (
    "shape_key" "text" NOT NULL,
    "tool" "text" NOT NULL,
    "median_seconds_per_unit" numeric NOT NULL,
    "sample_count" integer DEFAULT 0 NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."fleet_hardware_perf" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."fleet_job_samples" (
    "job_id" "uuid" NOT NULL,
    "tool" "text" NOT NULL,
    "instance_id" "text",
    "gpu_model" "text",
    "cpu_model" "text",
    "cores" integer,
    "work_units" numeric,
    "duration_ms" integer,
    "concurrency_at_start" integer,
    "finished_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."fleet_job_samples" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."fleet_machine_minutes" (
    "instance_id" "text" NOT NULL,
    "bucket_start" timestamp with time zone NOT NULL,
    "serving" integer DEFAULT 0 NOT NULL,
    "commissioning" integer DEFAULT 0 NOT NULL,
    "idle" integer DEFAULT 0 NOT NULL,
    "degraded" integer DEFAULT 0 NOT NULL,
    "draining" integer DEFAULT 0 NOT NULL
);

ALTER TABLE "public"."fleet_machine_minutes" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."fleet_status" (
    "id" integer DEFAULT 1 NOT NULL,
    "wallet_balance_usd" numeric,
    "burn_usd_per_hour" numeric,
    "runway_hours" numeric,
    "last_alarm" "text",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "fleet_status_id_check" CHECK (("id" = 1))
);

ALTER TABLE "public"."fleet_status" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."following" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "birthday" "date",
    "deleted" boolean DEFAULT false,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);

ALTER TABLE "public"."following" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."following_accounts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "following_id" "uuid" NOT NULL,
    "handle" "text",
    "url" "text",
    "platform_id" "uuid" NOT NULL,
    "deleted" boolean DEFAULT false,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);

ALTER TABLE "public"."following_accounts" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."following_addresses" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "following_id" "uuid" NOT NULL,
    "address" "text",
    "address_2" "text",
    "city" "text",
    "state" "text",
    "zip" "text",
    "country" "text",
    "added_by" "uuid" NOT NULL,
    "deleted" boolean DEFAULT false,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);

ALTER TABLE "public"."following_addresses" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."following_emails" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "following_id" "uuid" NOT NULL,
    "email" "text" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "deleted" boolean DEFAULT false,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);

ALTER TABLE "public"."following_emails" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."following_notes" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "following_id" "uuid" NOT NULL,
    "note" "text" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "access" "text",
    "scheduled" timestamp with time zone,
    "deleted" boolean DEFAULT false,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);

ALTER TABLE "public"."following_notes" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."following_phones" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "following_id" "uuid" NOT NULL,
    "phone_number" "text" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "deleted" boolean DEFAULT false,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);

ALTER TABLE "public"."following_phones" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."following_wallets" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "following_id" "uuid" NOT NULL,
    "chain" "text" NOT NULL,
    "address" "text" NOT NULL,
    "network" "text",
    "label" "text",
    "watch_enabled" boolean DEFAULT false,
    "automation_enabled" boolean DEFAULT false,
    "auto_execute_swaps" boolean DEFAULT false,
    "size_mode" "text",
    "quote_mint" "text",
    "fixed_amount_raw" "text",
    "usd_amount" "text",
    "proportional_scale_percent" integer,
    "slippage_bps" integer,
    "added_by" "uuid" NOT NULL,
    "deleted" boolean DEFAULT false,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    CONSTRAINT "following_wallets_chain_check" CHECK (("chain" = ANY (ARRAY['solana'::"text", 'evm'::"text"])))
);

ALTER TABLE "public"."following_wallets" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_connection_keys" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "key_hash" "text" NOT NULL,
    "key_prefix" "text" NOT NULL,
    "is_active" boolean DEFAULT true NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "used_at" timestamp with time zone
);

ALTER TABLE "public"."ghl_connection_keys" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_connection_users" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "connection_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."ghl_connection_users" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_connections" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid",
    "company_id" "text" NOT NULL,
    "user_type" "text" NOT NULL,
    "access_token" "text" NOT NULL,
    "refresh_token" "text" NOT NULL,
    "token_expires_at" timestamp with time zone NOT NULL,
    "scopes" "text",
    "ghl_user_id" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "revoked_at" timestamp with time zone,
    CONSTRAINT "ghl_connections_user_type_check" CHECK (("user_type" = ANY (ARRAY['Company'::"text", 'Location'::"text"])))
);

ALTER TABLE "public"."ghl_connections" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_external_auth_codes" (
    "code" "text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "redirect_uri" "text" NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "used" boolean DEFAULT false NOT NULL
);

ALTER TABLE "public"."ghl_external_auth_codes" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_external_auth_refresh_tokens" (
    "token" "text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "used" boolean DEFAULT false NOT NULL
);

ALTER TABLE "public"."ghl_external_auth_refresh_tokens" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_locations" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "connection_id" "uuid" NOT NULL,
    "user_id" "uuid",
    "location_id" "text" NOT NULL,
    "location_name" "text",
    "access_token" "text" NOT NULL,
    "refresh_token" "text" NOT NULL,
    "token_expires_at" timestamp with time zone NOT NULL,
    "is_active" boolean DEFAULT true NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "token_refreshing_until" timestamp with time zone
);

ALTER TABLE "public"."ghl_locations" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_referrals" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "referral_key" "text" NOT NULL,
    "email" "text",
    "uid" "text",
    "lead_id" "text",
    "state" "text",
    "subscription_status" "text" NOT NULL,
    "campaign_name" "text",
    "plan_name" "text",
    "visitor_sub_id" "text",
    "customer_since" timestamp with time zone,
    "cancelled_at" timestamp with time zone,
    "last_event_type" "text",
    "last_event_at" timestamp with time zone,
    "last_reward_amount_cents" integer,
    "payload" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "user_id" "uuid",
    "access_started_at" timestamp with time zone,
    "trial_started_at" timestamp with time zone,
    "first_paid_at" timestamp with time zone,
    "unpaid_since" timestamp with time zone,
    "access_until" timestamp with time zone,
    "welcome_sent_at" timestamp with time zone,
    "emails_sent" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "is_placeholder" boolean DEFAULT false NOT NULL,
    CONSTRAINT "ghl_referrals_subscription_status_check" CHECK (("subscription_status" = ANY (ARRAY['lead'::"text", 'trial'::"text", 'active'::"text", 'cancelled'::"text", 'unknown'::"text"])))
);

ALTER TABLE "public"."ghl_referrals" OWNER TO "postgres";

COMMENT ON TABLE "public"."ghl_referrals" IS 'HighLevel affiliate referrals: the latest state from the affiliate feed (FirstPromoter) and the access it grants. Service-role only.';

COMMENT ON COLUMN "public"."ghl_referrals"."access_until" IS 'Computed editor access expiry. Null while HighLevel is actively paid.';

COMMENT ON COLUMN "public"."ghl_referrals"."emails_sent" IS 'Map of welcome / unpaid_1d / grace_1d / failed_billing_1d → ISO timestamp.';

COMMENT ON COLUMN "public"."ghl_referrals"."is_placeholder" IS 'True for affiliate-feed test postbacks (e.g. test-email@postback.com).';

CREATE TABLE IF NOT EXISTS "public"."ghl_scheduled_posts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "ghl_location_id" "uuid" NOT NULL,
    "location_id" "text" NOT NULL,
    "payload" "jsonb" NOT NULL,
    "scheduled_for" timestamp with time zone NOT NULL,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "leased_at" timestamp with time zone,
    "lease_token" "uuid",
    "attempts" integer DEFAULT 0 NOT NULL,
    "last_error" "text",
    "ghl_post_id" "text",
    "response" "jsonb",
    "source" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "pipeline_queue_id" "uuid",
    CONSTRAINT "ghl_scheduled_posts_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'in_progress'::"text", 'succeeded'::"text", 'failed'::"text", 'cancelled'::"text"])))
);

ALTER TABLE "public"."ghl_scheduled_posts" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_subaccount_users" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "company_id" "text" DEFAULT ''::"text" NOT NULL,
    "location_id" "text" DEFAULT ''::"text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "hl_user_id" "text" DEFAULT ''::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "ghl_subaccount_users_check" CHECK ((("company_id" = ''::"text") <> ("location_id" = ''::"text"))),
    CONSTRAINT "ghl_subaccount_users_company_id_check" CHECK (("char_length"("company_id") <= 80)),
    CONSTRAINT "ghl_subaccount_users_hl_user_id_check" CHECK (("char_length"("hl_user_id") <= 80)),
    CONSTRAINT "ghl_subaccount_users_location_id_check" CHECK (("char_length"("location_id") <= 80))
);

ALTER TABLE "public"."ghl_subaccount_users" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_workflow_backends" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "company_id" "text",
    "location_id" "text",
    "provider" "text" NOT NULL,
    "secret_sealed" "text" NOT NULL,
    "details" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "account_name" "text",
    "hint" "text",
    "status" "text" DEFAULT 'ok'::"text" NOT NULL,
    "message" "text",
    "set_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "ghl_workflow_backends_check" CHECK ((("company_id" IS NULL) <> ("location_id" IS NULL))),
    CONSTRAINT "ghl_workflow_backends_provider_check" CHECK (("provider" = ANY (ARRAY['anthropic'::"text", 'openai'::"text", 'gemini'::"text", 'huggingface'::"text", 'clore'::"text", 'salad'::"text", 'site'::"text"]))),
    CONSTRAINT "ghl_workflow_backends_status_check" CHECK (("status" = ANY (ARRAY['ok'::"text", 'unchecked'::"text", 'needs_reconnect'::"text"])))
);

ALTER TABLE "public"."ghl_workflow_backends" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_workflow_limits" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "company_id" "text",
    "location_id" "text",
    "user_id" "uuid",
    "monthly_runs" integer,
    "set_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "ghl_workflow_limits_check" CHECK ((("company_id" IS NOT NULL) OR ("location_id" IS NOT NULL))),
    CONSTRAINT "ghl_workflow_limits_monthly_runs_check" CHECK ((("monthly_runs" IS NULL) OR ("monthly_runs" >= 0)))
);

ALTER TABLE "public"."ghl_workflow_limits" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_workflow_runs" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "kind" "text" NOT NULL,
    "key" "text" NOT NULL,
    "location_id" "text" NOT NULL,
    "company_id" "text",
    "user_id" "uuid",
    "workflow_id" "text",
    "subscription_id" "text",
    "dedupe" "text",
    "status" "text" NOT NULL,
    "job_id" "uuid",
    "extras" "jsonb",
    "result" "jsonb",
    "error" "text",
    "attempts" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "ghl_workflow_runs_kind_check" CHECK (("kind" = ANY (ARRAY['action'::"text", 'trigger'::"text"]))),
    CONSTRAINT "ghl_workflow_runs_status_check" CHECK (("status" = ANY (ARRAY['done'::"text", 'paused'::"text", 'failed'::"text", 'limit'::"text", 'retry'::"text"])))
);

ALTER TABLE "public"."ghl_workflow_runs" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_workflow_subscriptions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "subscription_id" "text" NOT NULL,
    "location_id" "text" NOT NULL,
    "company_id" "text",
    "workflow_id" "text",
    "trigger_key" "text" NOT NULL,
    "target_url" "text" NOT NULL,
    "filters" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."ghl_workflow_subscriptions" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."ghl_workflow_sweeps" (
    "source" "text" NOT NULL,
    "swept_until" timestamp with time zone NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."ghl_workflow_sweeps" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."gpu_machine_connections" (
    "user_id" "uuid" NOT NULL,
    "url" "text" NOT NULL,
    "key_ciphertext" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "run_jobs" boolean DEFAULT true NOT NULL
);

ALTER TABLE "public"."gpu_machine_connections" OWNER TO "postgres";

COMMENT ON TABLE "public"."gpu_machine_connections" IS 'The account''s own AI Generation Machine (address + encrypted MCP key). Service role only.';

CREATE TABLE IF NOT EXISTS "public"."handles" (
    "handle" "text" NOT NULL,
    "user_id" "uuid",
    "status" "text" DEFAULT 'active'::"text" NOT NULL,
    "points_to" "text",
    "hidden_reason" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "retired_at" timestamp with time zone,
    "page_id" "uuid",
    CONSTRAINT "handles_handle_check" CHECK (("handle" ~ '^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$'::"text")),
    CONSTRAINT "handles_hidden_reason_check" CHECK (("char_length"("hidden_reason") <= 500)),
    CONSTRAINT "handles_member_or_page" CHECK ((("user_id" IS NOT NULL) OR ("page_id" IS NOT NULL))),
    CONSTRAINT "handles_status_check" CHECK (("status" = ANY (ARRAY['active'::"text", 'old'::"text", 'hidden'::"text"])))
);

ALTER TABLE "public"."handles" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."help_facts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "question" "text" NOT NULL,
    "answer" "text" NOT NULL,
    "match_words" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "status" "text" DEFAULT 'suggested'::"text" NOT NULL,
    "source_message_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "approved_at" timestamp with time zone,
    CONSTRAINT "help_facts_status_check" CHECK (("status" = ANY (ARRAY['suggested'::"text", 'approved'::"text"])))
);

ALTER TABLE "public"."help_facts" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."holiday_types" (
    "code" "text" NOT NULL,
    "name" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."holiday_types" OWNER TO "postgres";

COMMENT ON TABLE "public"."holiday_types" IS 'Categories for holidays (e.g. US federal, UN, environmental)';

CREATE TABLE IF NOT EXISTS "public"."holidays" (
    "id" "uuid" NOT NULL,
    "holiday_type_code" "text" NOT NULL,
    "month" smallint,
    "day" smallint,
    "rule_day" "text",
    "weekday_number" "text",
    "weekday_name" "text",
    "description" "text" NOT NULL,
    "weight" smallint DEFAULT 5 NOT NULL,
    "link" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "origin" "text"
);

ALTER TABLE "public"."holidays" OWNER TO "postgres";

COMMENT ON TABLE "public"."holidays" IS 'Observances with fixed dates and/or nth-weekday rules; some rows omit month/day (e.g. lunar or computed holidays)';

CREATE TABLE IF NOT EXISTS "public"."host_apps" (
    "id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "developer_name" "text" NOT NULL,
    "developer_url" "text",
    "developer_user_id" "uuid",
    "auth_method" "text" NOT NULL,
    "platform_client_id" "text",
    "platform_secret_ciphertext" "text",
    "frame_origins" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "status" "text" DEFAULT 'draft'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "host_apps_auth_method_check" CHECK (("auth_method" = ANY (ARRAY['site_key'::"text", 'platform_token'::"text", 'oauth_user'::"text"]))),
    CONSTRAINT "host_apps_id_check" CHECK (("id" ~ '^[a-z0-9][a-z0-9-]{1,39}$'::"text")),
    CONSTRAINT "host_apps_status_check" CHECK (("status" = ANY (ARRAY['draft'::"text", 'review'::"text", 'live'::"text", 'suspended'::"text"])))
);

ALTER TABLE "public"."host_apps" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."host_connections" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "host_app_id" "text" NOT NULL,
    "external_id" "text" NOT NULL,
    "name" "text",
    "public_key" "text",
    "owner_user_id" "uuid" NOT NULL,
    "account_mode" "text" DEFAULT 'site_plus_own'::"text" NOT NULL,
    "site_billing" boolean DEFAULT false NOT NULL,
    "role_policy" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "verified_at" timestamp with time zone,
    "meta" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "revoked_at" timestamp with time zone,
    CONSTRAINT "host_connections_account_mode_check" CHECK (("account_mode" = ANY (ARRAY['site'::"text", 'site_plus_own'::"text", 'own'::"text"]))),
    CONSTRAINT "host_connections_external_id_check" CHECK ((("length"("external_id") >= 1) AND ("length"("external_id") <= 500)))
);

ALTER TABLE "public"."host_connections" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."host_launch_nonces" (
    "jti" "text" NOT NULL,
    "connection_id" "uuid" NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."host_launch_nonces" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."host_usage" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "connection_id" "uuid" NOT NULL,
    "host_user_id" "text" NOT NULL,
    "billing_user_id" "uuid" NOT NULL,
    "tool" "text" NOT NULL,
    "credits" numeric NOT NULL,
    "job_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "host_usage_credits_check" CHECK (("credits" >= (0)::numeric))
);

ALTER TABLE "public"."host_usage" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."host_users" (
    "connection_id" "uuid" NOT NULL,
    "host_user_id" "text" NOT NULL,
    "user_id" "uuid",
    "role" "text" NOT NULL,
    "display_name" "text",
    "linked_at" timestamp with time zone,
    "last_seen" timestamp with time zone DEFAULT "now"() NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "host_users_host_user_id_check" CHECK ((("length"("host_user_id") >= 1) AND ("length"("host_user_id") <= 128)))
);

ALTER TABLE "public"."host_users" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."image_generation_prompts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "prompt" "text" NOT NULL,
    "style" "text",
    "shape" "text",
    "image_count" integer DEFAULT 1 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "seed" bigint,
    CONSTRAINT "image_generation_prompts_count_check" CHECK ((("image_count" >= 1) AND ("image_count" <= 16))),
    CONSTRAINT "image_generation_prompts_prompt_check" CHECK (("char_length"("btrim"("prompt")) > 0)),
    CONSTRAINT "image_generation_prompts_seed_check" CHECK ((("seed" IS NULL) OR (("seed" >= 1) AND ("seed" <= '4294967295'::bigint)))),
    CONSTRAINT "image_generation_prompts_shape_check" CHECK ((("shape" IS NULL) OR ("shape" = ANY (ARRAY['portrait'::"text", 'square'::"text", 'landscape'::"text"]))))
);

ALTER TABLE "public"."image_generation_prompts" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."industries" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "name" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);

ALTER TABLE "public"."industries" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."inspiration_libraries" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" DEFAULT 'Untitled library'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "purpose" "text" DEFAULT ''::"text" NOT NULL
);

ALTER TABLE "public"."inspiration_libraries" OWNER TO "postgres";

COMMENT ON TABLE "public"."inspiration_libraries" IS 'User-owned inspiration collections of embeds and accounts to follow.';

CREATE TABLE IF NOT EXISTS "public"."inspiration_library_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "library_id" "uuid" NOT NULL,
    "role" "public"."inspiration_library_role" DEFAULT 'editor'::"public"."inspiration_library_role" NOT NULL,
    "token" "text" NOT NULL,
    "email" "text",
    "created_by" "uuid",
    "expires_at" timestamp with time zone,
    "used_by" "uuid",
    "used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."inspiration_library_invites" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."inspiration_library_items" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "library_id" "uuid" NOT NULL,
    "kind" "public"."inspiration_item_kind" NOT NULL,
    "canonical_url" "text",
    "embed_id" "text",
    "platform" "text",
    "handle" "text",
    "thumbnail_url" "text",
    "viral_reference_id" "uuid",
    "following_id" "uuid",
    "notes" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."inspiration_library_items" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."inspiration_library_shares" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "library_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "public"."inspiration_library_role" DEFAULT 'viewer'::"public"."inspiration_library_role" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."inspiration_library_shares" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."integration_settings" (
    "name" "text" NOT NULL,
    "value" "text" NOT NULL,
    "updated_by" "uuid",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."integration_settings" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."learn_clients" (
    "remote" "text" NOT NULL,
    "redirect_uri" "text" NOT NULL,
    "client_id" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "learn_clients_client_id_check" CHECK ((("char_length"("client_id") >= 1) AND ("char_length"("client_id") <= 200))),
    CONSTRAINT "learn_clients_redirect_uri_check" CHECK ((("char_length"("redirect_uri") >= 8) AND ("char_length"("redirect_uri") <= 400))),
    CONSTRAINT "learn_clients_remote_check" CHECK ((("char_length"("remote") >= 8) AND ("char_length"("remote") <= 200)))
);

ALTER TABLE "public"."learn_clients" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."learn_links" (
    "user_id" "uuid" NOT NULL,
    "remote" "text" NOT NULL,
    "client_id" "text" NOT NULL,
    "access_token" "text" NOT NULL,
    "access_expires_at" timestamp with time zone NOT NULL,
    "refresh_token" "text" NOT NULL,
    "refresh_lease_until" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "learn_links_remote_check" CHECK ((("char_length"("remote") >= 8) AND ("char_length"("remote") <= 200)))
);

ALTER TABLE "public"."learn_links" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."library_folders" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "library_id" "uuid" NOT NULL,
    "parent_id" "uuid",
    "name" "text" NOT NULL,
    "created_by" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "owner_user_id" "uuid"
);

ALTER TABLE "public"."library_folders" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."library_items" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "library_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "source" "text" NOT NULL,
    "source_id" "text",
    "name" "text" NOT NULL,
    "media_type" "text" NOT NULL,
    "mime_type" "text",
    "file_size" bigint,
    "duration_seconds" numeric,
    "width" integer,
    "height" integer,
    "url" "text" NOT NULL,
    "thumbnail_url" "text",
    "source_meta" "jsonb" DEFAULT '{}'::"jsonb",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "folder_id" "uuid",
    "transcript_status" "text" DEFAULT 'none'::"text" NOT NULL,
    "transcript_json" "jsonb",
    "transcript_text" "text",
    "transcript_error" "text",
    "transcript_attempts" integer DEFAULT 0 NOT NULL,
    "transcript_updated_at" timestamp with time zone,
    "clip_analysis_status" "text" DEFAULT 'none'::"text" NOT NULL,
    "suggested_clips" "jsonb",
    "clip_analysis_updated_at" timestamp with time zone,
    "owner_user_id" "uuid",
    CONSTRAINT "library_items_clip_analysis_status_check" CHECK (("clip_analysis_status" = ANY (ARRAY['none'::"text", 'queued'::"text", 'processing'::"text", 'done'::"text", 'failed'::"text"]))),
    CONSTRAINT "library_items_media_type_check" CHECK (("media_type" = ANY (ARRAY['video'::"text", 'audio'::"text", 'image'::"text", 'document'::"text"]))),
    CONSTRAINT "library_items_source_check" CHECK (("source" = ANY (ARRAY['supabase'::"text", 'ghl'::"text", 'box'::"text", 'url'::"text", 'share'::"text"]))),
    CONSTRAINT "library_items_transcript_status_check" CHECK (("transcript_status" = ANY (ARRAY['none'::"text", 'queued'::"text", 'processing'::"text", 'done'::"text", 'failed'::"text", 'skipped'::"text"])))
);

ALTER TABLE "public"."library_items" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."lifetime_licenses" (
    "external_key" "text" NOT NULL,
    "replaces_key" "text",
    "parent_key" "text",
    "quantity" integer,
    "status" "text" DEFAULT 'inactive'::"text" NOT NULL,
    "user_id" "uuid",
    "last_event" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "activated_at" timestamp with time zone,
    "deactivated_at" timestamp with time zone,
    "linked_at" timestamp with time zone,
    "source" "text" NOT NULL,
    "plan" "text",
    "source_details" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    CONSTRAINT "lifetime_licenses_plan_check" CHECK ((("plan" IS NULL) OR ("plan" = ANY (ARRAY['lifetime_action_editor'::"text", 'lifetime_team_5'::"text", 'lifetime_team_10'::"text"])))),
    CONSTRAINT "lifetime_licenses_status_check" CHECK (("status" = ANY (ARRAY['inactive'::"text", 'active'::"text", 'deactivated'::"text"])))
);

ALTER TABLE "public"."lifetime_licenses" OWNER TO "postgres";

COMMENT ON TABLE "public"."lifetime_licenses" IS 'Lifetime licences from any source (a PayPal one-time order, ...). One row per (source, external_key). plan is an id in lib/plan/lifetime.ts; user_id is never cleared.';

COMMENT ON COLUMN "public"."lifetime_licenses"."replaces_key" IS 'On upgrade/downgrade AppSumo issues a brand-new key and deactivates the old one. This points at the superseded key.';

COMMENT ON COLUMN "public"."lifetime_licenses"."parent_key" IS 'Add-on only: links this add-on to its parent deal. Reassigned by `migrate` events when the parent is upgraded/downgraded.';

CREATE TABLE IF NOT EXISTS "public"."livestream_playlist_items" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "playlist_id" "uuid" NOT NULL,
    "queue_item_id" "uuid" NOT NULL,
    "position" integer NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."livestream_playlist_items" OWNER TO "postgres";

COMMENT ON TABLE "public"."livestream_playlist_items" IS 'Ordered pipeline_queue membership of a livestream playlist. ON DELETE CASCADE skip.';

CREATE TABLE IF NOT EXISTS "public"."livestream_playlists" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "loop" boolean DEFAULT true NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "settings" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "now_playing_item_id" "text",
    "now_playing_slot_index" integer DEFAULT 0 NOT NULL,
    "playhead_sec" double precision DEFAULT 0 NOT NULL,
    "skip_epoch" integer DEFAULT 0 NOT NULL
);

ALTER TABLE "public"."livestream_playlists" OWNER TO "postgres";

COMMENT ON TABLE "public"."livestream_playlists" IS 'User-owned named livestream playlists. Service-role MCP; RLS deny-all for anon/authenticated.';

COMMENT ON COLUMN "public"."livestream_playlists"."settings" IS 'OBS playlist: canvasRatio, loop, endItem, items[], groups{}. Membership is not livestream_playlist_items.';

COMMENT ON COLUMN "public"."livestream_playlists"."now_playing_item_id" IS 'Playlist item id of the current OBS/MCP slot.';

COMMENT ON COLUMN "public"."livestream_playlists"."skip_epoch" IS 'Bump to force the OBS player to skip; per playlist, not per user.';

CREATE TABLE IF NOT EXISTS "public"."livestream_user_state" (
    "user_id" "text" NOT NULL,
    "active_playlist_id" "uuid",
    "live_template_id" "text",
    "idle_queue_item_id" "uuid",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."livestream_user_state" OWNER TO "postgres";

COMMENT ON TABLE "public"."livestream_user_state" IS 'Which playlist/template/idle clip is armed for a user across worker restarts.';

CREATE TABLE IF NOT EXISTS "public"."machine_capabilities" (
    "instance_id" "text" NOT NULL,
    "feature" "text" NOT NULL,
    "status" "text" DEFAULT 'unknown'::"text" NOT NULL,
    "checked_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "duration_ms" integer,
    "missing" "text"[],
    "detail" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    CONSTRAINT "machine_capabilities_status_check" CHECK (("status" = ANY (ARRAY['pass'::"text", 'fail'::"text", 'degraded'::"text", 'unknown'::"text"])))
);

ALTER TABLE "public"."machine_capabilities" OWNER TO "postgres";

COMMENT ON TABLE "public"."machine_capabilities" IS 'Per-machine feature battery. A failed Comfy probe degrades only Comfy features.';

CREATE TABLE IF NOT EXISTS "public"."marketing_events" (
    "event_id" "text" NOT NULL,
    "event_type" "text" NOT NULL,
    "email" "text",
    "payload" "jsonb" NOT NULL,
    "received_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "provider" "text" NOT NULL
);

ALTER TABLE "public"."marketing_events" OWNER TO "postgres";

COMMENT ON TABLE "public"."marketing_events" IS 'Marketing provider webhook deliveries, once per (provider, event_id). The payload is kept for the audit trail; statuses are re-read from the provider, never taken from it.';

CREATE TABLE IF NOT EXISTS "public"."marketing_subscriptions" (
    "user_id" "uuid" NOT NULL,
    "provider" "text" NOT NULL,
    "external_id" "text",
    "status" "text",
    "status_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."marketing_subscriptions" OWNER TO "postgres";

COMMENT ON TABLE "public"."marketing_subscriptions" IS 'One row per account and marketing provider (lib/marketing): the provider''s id for the person and its own status word. Consent is users.email_opt_in.';

CREATE TABLE IF NOT EXISTS "public"."mcp_job_llm_answers" (
    "job_id" "uuid" NOT NULL,
    "key_hash" "text" NOT NULL,
    "text" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."mcp_job_llm_answers" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."mcp_job_results" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "job_id" "uuid" NOT NULL,
    "result" "jsonb" NOT NULL,
    "bytes" integer NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "mcp_job_results_bytes_check" CHECK (("bytes" >= 0))
);

ALTER TABLE "public"."mcp_job_results" OWNER TO "postgres";

COMMENT ON TABLE "public"."mcp_job_results" IS 'Finished mcp_jobs results too large for the row (JOB_RESULT_OFFLOAD_BYTES). The row keeps a stub whose __resultRef is this id. See lib/mcp/job-results.ts.';

CREATE TABLE IF NOT EXISTS "public"."mcp_jobs" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "tool" "text" NOT NULL,
    "args" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "progress" "jsonb",
    "result" "jsonb",
    "error" "text",
    "claimed_by" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "attempts" integer DEFAULT 0 NOT NULL,
    "instance_id" "text",
    "started_at" timestamp with time zone,
    "finished_at" timestamp with time zone,
    "work_units" numeric,
    "duration_ms" integer,
    "concurrency_at_start" integer,
    "queue_position" integer,
    "lane" "text",
    "runner_kinds" "text"[],
    "priority" smallint DEFAULT 30 NOT NULL,
    "pin_instance_id" "text",
    "pin_kind" "text",
    "pin_until" timestamp with time zone,
    "parent_job_id" "uuid",
    "batch_id" "text",
    "wait_on_job_id" "uuid",
    "not_before" timestamp with time zone,
    "requeued_at" timestamp with time zone,
    "lease_until" timestamp with time zone,
    "lease_owner" "text",
    "lease_epoch" integer DEFAULT 0 NOT NULL,
    "result_ref" "uuid",
    "lane_version" smallint,
    "external_provider" "text",
    "external_request_id" "text",
    "external_token" "text",
    "host_connection_id" "uuid",
    "host_user_id" "text",
    CONSTRAINT "mcp_jobs_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'running'::"text", 'paused'::"text", 'done'::"text", 'error'::"text"])))
);

ALTER TABLE "public"."mcp_jobs" OWNER TO "postgres";

COMMENT ON TABLE "public"."mcp_jobs" IS 'Relay bus for browser-runtime MCP tools. Server enqueues; a connected browser executes and writes the result.';

COMMENT ON COLUMN "public"."mcp_jobs"."external_provider" IS 'The third-party AI account this job runs on with its starter''s own key (an integrations/<id> with a provider descriptor). Null for our own engines. Such a row is inserted as running and settled by lib/generators/external-job.ts; no box or tab claims it.';

COMMENT ON COLUMN "public"."mcp_jobs"."external_request_id" IS 'The vendor''s id for the request, once the submit has answered.';

COMMENT ON COLUMN "public"."mcp_jobs"."external_token" IS 'The unguessable token in this job''s webhook URL. A delivery only makes the server ask the vendor where the job stands.';

COMMENT ON COLUMN "public"."mcp_jobs"."host_connection_id" IS 'Host connection (host_connections.id) whose host session started this job; filled from args.__host by mcp_jobs_fill_host_tag. Null for every other job.';

COMMENT ON COLUMN "public"."mcp_jobs"."host_user_id" IS 'The host''s own id for the user; set together with host_connection_id.';

CREATE TABLE IF NOT EXISTS "public"."mcp_tool_calls" (
    "id" bigint NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "key_id" "uuid",
    "client_id" "text" NOT NULL,
    "user_agent" "text",
    "catalog" "text" DEFAULT 'full'::"text" NOT NULL,
    "tool" "text" NOT NULL,
    "validation" "text" DEFAULT 'ok'::"text" NOT NULL,
    "corrections" "jsonb",
    "problems" "jsonb",
    "ok" boolean DEFAULT true NOT NULL,
    "is_error" boolean DEFAULT false NOT NULL,
    "bytes_in" integer DEFAULT 0 NOT NULL,
    "bytes_out" integer DEFAULT 0 NOT NULL,
    "duration_ms" integer DEFAULT 0 NOT NULL,
    "args_hash" "text"
);

ALTER TABLE "public"."mcp_tool_calls" OWNER TO "postgres";

CREATE OR REPLACE VIEW "public"."mcp_tool_calls_daily" WITH ("security_invoker"='true') AS
 WITH "calls" AS (
         SELECT "c"."id",
            "c"."created_at",
            "c"."user_id",
            "c"."key_id",
            "c"."client_id",
            "c"."user_agent",
            "c"."catalog",
            "c"."tool",
            "c"."validation",
            "c"."corrections",
            "c"."problems",
            "c"."ok",
            "c"."is_error",
            "c"."bytes_in",
            "c"."bytes_out",
            "c"."duration_ms",
            "c"."args_hash",
            (EXISTS ( SELECT 1
                   FROM "public"."mcp_tool_calls" "p"
                  WHERE (("p"."user_id" = "c"."user_id") AND ("p"."tool" = "c"."tool") AND ("p"."args_hash" = "c"."args_hash") AND ("p"."id" < "c"."id") AND ("p"."created_at" > ("c"."created_at" - '00:10:00'::interval))))) AS "is_retry"
           FROM "public"."mcp_tool_calls" "c"
        )
 SELECT ("date_trunc"('day'::"text", "created_at"))::"date" AS "day",
    "tool",
    "catalog",
    "count"(*) AS "calls",
    "count"(*) FILTER (WHERE "is_error") AS "errors",
    "count"(*) FILTER (WHERE ("validation" = 'corrected'::"text")) AS "corrected",
    "count"(*) FILTER (WHERE ("validation" = 'rejected'::"text")) AS "rejected",
    "round"(((100.0 * ("count"(*) FILTER (WHERE ("validation" = 'rejected'::"text")))::numeric) / ("count"(*))::numeric), 1) AS "rejected_pct",
    "count"(*) FILTER (WHERE "is_retry") AS "retries",
    "round"("avg"("bytes_out")) AS "avg_bytes_out",
    "max"("bytes_out") AS "max_bytes_out",
    "round"("avg"("duration_ms")) AS "avg_ms"
   FROM "calls"
  GROUP BY (("date_trunc"('day'::"text", "created_at"))::"date"), "tool", "catalog";

ALTER VIEW "public"."mcp_tool_calls_daily" OWNER TO "postgres";

ALTER TABLE "public"."mcp_tool_calls" ALTER COLUMN "id" ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME "public"."mcp_tool_calls_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE IF NOT EXISTS "public"."media_audit_log" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "file_id" "uuid",
    "actor_user_id" "uuid",
    "source" "public"."edit_source" DEFAULT 'backend'::"public"."edit_source" NOT NULL,
    "action" "text" NOT NULL,
    "target_type" "text",
    "target_id" "text",
    "before" "jsonb",
    "after" "jsonb",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."media_audit_log" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."media_files" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "provider" "text" NOT NULL,
    "source_id" "text" NOT NULL,
    "file_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "content_type" "text",
    "size_bytes" bigint,
    "visibility" "public"."media_file_visibility" DEFAULT 'private'::"public"."media_file_visibility" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."media_files" OWNER TO "postgres";

COMMENT ON TABLE "public"."media_files" IS 'Lazy catalog of individually-shareable source files, keyed (provider, source_id, file_id). A row is created only when a file is shared. Service-role access only.';

CREATE TABLE IF NOT EXISTS "public"."media_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "file_id" "uuid" NOT NULL,
    "role" "public"."media_share_role" DEFAULT 'viewer'::"public"."media_share_role" NOT NULL,
    "token" "text" NOT NULL,
    "email" "text",
    "created_by" "uuid",
    "expires_at" timestamp with time zone,
    "used_by" "uuid",
    "used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."media_invites" OWNER TO "postgres";

COMMENT ON TABLE "public"."media_invites" IS 'Per-file invites: pending email invites (auto-linked on sign-in) and shareable tokenized links. Service-role access only.';

CREATE TABLE IF NOT EXISTS "public"."media_provenance" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "storage_ref" "text" NOT NULL,
    "content_sha256" "text",
    "provider" "text" NOT NULL,
    "model" "text",
    "job_id" "uuid",
    "training_excluded" boolean DEFAULT true NOT NULL,
    "excluded_reason" "text",
    "derived_from" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."media_provenance" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."media_shares" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "file_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "public"."media_share_role" DEFAULT 'viewer'::"public"."media_share_role" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."media_shares" OWNER TO "postgres";

COMMENT ON TABLE "public"."media_shares" IS 'Per-file grants to named users. Owner-managed; service-role access only.';

CREATE TABLE IF NOT EXISTS "public"."monetization_options" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "name" "text" NOT NULL,
    "slug" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);

ALTER TABLE "public"."monetization_options" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."niche_pattern_cards" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "niche" "text" NOT NULL,
    "platform" "text" DEFAULT 'all'::"text" NOT NULL,
    "window_days" integer DEFAULT 7 NOT NULL,
    "formats" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "topics" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "hint" "text",
    "rolled_up_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."niche_pattern_cards" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."oauth_clients" (
    "client_id" "text" NOT NULL,
    "client_name" "text" NOT NULL,
    "redirect_uris" "text"[] NOT NULL,
    "scopes" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "client_uri" "text",
    "logo_uri" "text",
    "software_id" "text",
    "software_version" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."oauth_clients" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."oauth_codes" (
    "code_hash" "text" NOT NULL,
    "client_id" "text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "redirect_uri" "text" NOT NULL,
    "scopes" "text"[] NOT NULL,
    "code_challenge" "text" NOT NULL,
    "resource" "text",
    "family_id" "uuid" NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "used_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."oauth_codes" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."oauth_tokens" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "family_id" "uuid" NOT NULL,
    "client_id" "text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "scopes" "text"[] NOT NULL,
    "resource" "text",
    "access_hash" "text" NOT NULL,
    "access_expires_at" timestamp with time zone NOT NULL,
    "refresh_hash" "text" NOT NULL,
    "refresh_expires_at" timestamp with time zone NOT NULL,
    "refresh_used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."oauth_tokens" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."object_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "object_id" "uuid" NOT NULL,
    "role" "public"."object_share_role" DEFAULT 'user'::"public"."object_share_role" NOT NULL,
    "token" "text" NOT NULL,
    "email" "text",
    "created_by" "uuid",
    "expires_at" timestamp with time zone,
    "used_by" "uuid",
    "used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."object_invites" OWNER TO "postgres";

COMMENT ON TABLE "public"."object_invites" IS 'Object invites (email + token links). Service-role only; RLS deny-all for anon/authenticated.';

CREATE TABLE IF NOT EXISTS "public"."object_shares" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "object_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "public"."object_share_role" DEFAULT 'user'::"public"."object_share_role" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."object_shares" OWNER TO "postgres";

COMMENT ON TABLE "public"."object_shares" IS 'Share an object with another user. Service-role only; RLS deny-all for anon/authenticated.';

CREATE TABLE IF NOT EXISTS "public"."own_cloud_connections" (
    "user_id" "uuid" NOT NULL,
    "host" "text" NOT NULL,
    "instance_id" "text" NOT NULL,
    "pod_id" "text",
    "gpu" "text",
    "wake_url" "text",
    "secret_ciphertext" "text",
    "idle_minutes" integer DEFAULT 15 NOT NULL,
    "enabled" boolean DEFAULT true NOT NULL,
    "last_wake_at" timestamp with time zone,
    "last_error" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "own_cloud_connections_host_check" CHECK (("host" = ANY (ARRAY['runpod'::"text", 'hf_space'::"text", 'modal'::"text"]))),
    CONSTRAINT "own_cloud_connections_idle_minutes_check" CHECK ((("idle_minutes" >= 5) AND ("idle_minutes" <= 240)))
);

ALTER TABLE "public"."own_cloud_connections" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."page_counts" (
    "page_id" "uuid" NOT NULL,
    "block_id" "text" DEFAULT ''::"text" NOT NULL,
    "kind" "text" NOT NULL,
    "day" "date" DEFAULT CURRENT_DATE NOT NULL,
    "count" integer DEFAULT 0 NOT NULL,
    CONSTRAINT "page_counts_block_id_check" CHECK (("char_length"("block_id") <= 80)),
    CONSTRAINT "page_counts_count_check" CHECK (("count" >= 0)),
    CONSTRAINT "page_counts_kind_check" CHECK (("kind" = ANY (ARRAY['view'::"text", 'copy'::"text"])))
);

ALTER TABLE "public"."page_counts" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."page_entries" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "page_kind" "text" NOT NULL,
    "page_key" "text" NOT NULL,
    "block" "jsonb" NOT NULL,
    "author_user_id" "uuid",
    "author_name" "text" DEFAULT ''::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "page_id" "uuid",
    "entry_type" "text" DEFAULT 'block'::"text" NOT NULL,
    "parent_id" "uuid",
    "position" double precision DEFAULT 0 NOT NULL,
    "status" "text" DEFAULT 'shown'::"text" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "page_entries_author_name_check" CHECK (("char_length"("author_name") <= 80)),
    CONSTRAINT "page_entries_block_check" CHECK (("jsonb_typeof"("block") = 'object'::"text")),
    CONSTRAINT "page_entries_entry_type_check" CHECK (("entry_type" = ANY (ARRAY['block'::"text", 'platform'::"text", 'content'::"text", 'comment'::"text"]))),
    CONSTRAINT "page_entries_page_key_check" CHECK ((("char_length"("page_key") >= 1) AND ("char_length"("page_key") <= 80))),
    CONSTRAINT "page_entries_page_kind_check" CHECK ((("char_length"("page_kind") >= 1) AND ("char_length"("page_kind") <= 40))),
    CONSTRAINT "page_entries_status_check" CHECK (("status" = ANY (ARRAY['shown'::"text", 'pending'::"text"])))
);

ALTER TABLE "public"."page_entries" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."page_kinds" (
    "id" "text" NOT NULL,
    "layout" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "permissions" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "updated_by" "uuid",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "origin" "text" DEFAULT 'local'::"text" NOT NULL,
    "shared_from" "text",
    CONSTRAINT "page_kinds_id_check" CHECK ((("char_length"("id") >= 1) AND ("char_length"("id") <= 40))),
    CONSTRAINT "page_kinds_layout_check" CHECK (("jsonb_typeof"("layout") = 'array'::"text")),
    CONSTRAINT "page_kinds_origin_check" CHECK (("origin" = ANY (ARRAY['local'::"text", 'shared'::"text"]))),
    CONSTRAINT "page_kinds_permissions_check" CHECK (("jsonb_typeof"("permissions") = 'object'::"text")),
    CONSTRAINT "page_kinds_shared_from_check" CHECK (("char_length"("shared_from") <= 260))
);

ALTER TABLE "public"."page_kinds" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."page_reports" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "handle" "text" NOT NULL,
    "page_id" "uuid",
    "reporter_user_id" "uuid",
    "reason" "text" NOT NULL,
    "status" "text" DEFAULT 'open'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "closed_at" timestamp with time zone,
    CONSTRAINT "page_reports_reason_check" CHECK ((("char_length"("reason") >= 1) AND ("char_length"("reason") <= 1000))),
    CONSTRAINT "page_reports_status_check" CHECK (("status" = ANY (ARRAY['open'::"text", 'dismissed'::"text", 'hidden'::"text"])))
);

ALTER TABLE "public"."page_reports" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."pages" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "kind" "text" NOT NULL,
    "slug" "text" DEFAULT ''::"text" NOT NULL,
    "owner_user_id" "uuid",
    "guest_key_hash" "text",
    "language" "text" DEFAULT 'en'::"text" NOT NULL,
    "blocks" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "status" "text" DEFAULT 'published'::"text" NOT NULL,
    "updated_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "guest_origin" "text",
    "data" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_by" "uuid",
    CONSTRAINT "pages_blocks_check" CHECK (("jsonb_typeof"("blocks") = 'array'::"text")),
    CONSTRAINT "pages_data_check" CHECK (("jsonb_typeof"("data") = 'object'::"text")),
    CONSTRAINT "pages_guest_origin_check" CHECK (("char_length"("guest_origin") <= 100)),
    CONSTRAINT "pages_kind_check" CHECK ((("char_length"("kind") >= 1) AND ("char_length"("kind") <= 40))),
    CONSTRAINT "pages_language_check" CHECK ((("char_length"("language") >= 2) AND ("char_length"("language") <= 10))),
    CONSTRAINT "pages_slug_check" CHECK (("char_length"("slug") <= 120)),
    CONSTRAINT "pages_status_check" CHECK (("status" = ANY (ARRAY['draft'::"text", 'published'::"text", 'hidden'::"text"])))
);

ALTER TABLE "public"."pages" OWNER TO "postgres";

COMMENT ON COLUMN "public"."pages"."data" IS 'The page''s own fields where its kind has them: a promotion plan''s title, intro, objective, budget, estimates, comparison and template; a UGC plan''s title and data.';

COMMENT ON COLUMN "public"."pages"."created_by" IS 'Who made the page where that matters but is not the owner: a UGC plan''s creator (only they edit it), a promotion plan''s admin. Unlike owner_user_id, deleting the account keeps the page.';

CREATE TABLE IF NOT EXISTS "public"."payment_events" (
    "event_id" "text" NOT NULL,
    "event_type" "text" NOT NULL,
    "resource_type" "text",
    "resource_id" "text",
    "signature_valid" boolean DEFAULT false NOT NULL,
    "payload" "jsonb" NOT NULL,
    "received_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "provider" "text" NOT NULL
);

ALTER TABLE "public"."payment_events" OWNER TO "postgres";

COMMENT ON TABLE "public"."payment_events" IS 'Each payment provider delivery or settlement, once per event_id: PayPal webhooks, AgentCash settlements.';

CREATE TABLE IF NOT EXISTS "public"."payment_orders" (
    "id" "text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "product_id" "text" NOT NULL,
    "status" "text" NOT NULL,
    "amount" numeric,
    "currency" "text",
    "payment_ref" "text",
    "paid_at" timestamp with time zone,
    "reversed_at" timestamp with time zone,
    "reversal" "text",
    "raw" "jsonb",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "provider" "text" NOT NULL
);

ALTER TABLE "public"."payment_orders" OWNER TO "postgres";

COMMENT ON TABLE "public"."payment_orders" IS 'One-time purchases (lib/payments). status is core''s word: pending, paid, voided; reversed_at/reversal mark a refund or dispute.';

CREATE TABLE IF NOT EXISTS "public"."payment_subscriptions" (
    "id" "text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "product_id" "text" NOT NULL,
    "provider_plan_id" "text",
    "status" "text" NOT NULL,
    "current_period_end" timestamp with time zone,
    "started_at" timestamp with time zone,
    "cancelled_at" timestamp with time zone,
    "raw" "jsonb",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "provider" "text" NOT NULL,
    "auto_renews" boolean DEFAULT true NOT NULL,
    "reminder_period_end" timestamp with time zone,
    "reminder_days" smallint
);

ALTER TABLE "public"."payment_subscriptions" OWNER TO "postgres";

COMMENT ON TABLE "public"."payment_subscriptions" IS 'Recurring plans and prepaid periods, one row per provider subscription (lib/payments). status is core''s word: pending, active, past_due, cancelled, expired.';

COMMENT ON COLUMN "public"."payment_subscriptions"."reminder_period_end" IS 'The current_period_end the last prepaid reminder was sent for (lib/payments/prepaid-reminder.ts).';

COMMENT ON COLUMN "public"."payment_subscriptions"."reminder_days" IS 'Which prepaid reminder was last sent for reminder_period_end: 7, 3 or 0 (the last day).';

CREATE TABLE IF NOT EXISTS "public"."pipeline_avatar_calendars" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "pipeline_id" "uuid" NOT NULL,
    "avatar_id" "uuid" NOT NULL,
    "day" "date" NOT NULL,
    "source_url" "text",
    "source_pinned" boolean DEFAULT false NOT NULL,
    "source_from" smallint,
    "source_to" smallint,
    "weight_trend" "text" DEFAULT 'maintain'::"text" NOT NULL,
    "hours" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "forecast" "jsonb",
    "place_id" "uuid",
    "object_ids" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "weather_enabled" boolean DEFAULT false NOT NULL,
    CONSTRAINT "pipeline_avatar_calendars_trend_check" CHECK (("weight_trend" = ANY (ARRAY['maintain'::"text", 'gain'::"text", 'lose'::"text"])))
);

ALTER TABLE "public"."pipeline_avatar_calendars" OWNER TO "postgres";

COMMENT ON TABLE "public"."pipeline_avatar_calendars" IS 'One day of an avatar look calendar. Hours hold clothes, activity, backgrounds, and Comfy videos. Access is service-role only.';

COMMENT ON COLUMN "public"."pipeline_avatar_calendars"."forecast" IS 'Cached hourly forecast for the place used that day. Times stay UTC.';

COMMENT ON COLUMN "public"."pipeline_avatar_calendars"."weather_enabled" IS 'Weather for this day. Hour samples are stored only after content is generated.';

CREATE TABLE IF NOT EXISTS "public"."pipeline_configs" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "name" "text" DEFAULT 'Untitled Pipeline'::"text" NOT NULL,
    "generation_settings" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "sort_order" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "team_share_role" "public"."pipeline_role"
);

ALTER TABLE "public"."pipeline_configs" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."pipeline_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "pipeline_id" "uuid" NOT NULL,
    "role" "public"."pipeline_role" DEFAULT 'editor'::"public"."pipeline_role" NOT NULL,
    "token" "text" NOT NULL,
    "email" "text",
    "created_by" "uuid",
    "expires_at" timestamp with time zone,
    "used_by" "uuid",
    "used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."pipeline_invites" OWNER TO "postgres";

COMMENT ON TABLE "public"."pipeline_invites" IS 'Pipeline collaborator invites: pending email invites (auto-linked on sign-in) and shareable tokenized links. Owner-managed; service-role access only.';

CREATE TABLE IF NOT EXISTS "public"."pipeline_queue" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "source_video_url" "text" NOT NULL,
    "source_video_name" "text",
    "start_sec" numeric NOT NULL,
    "end_sec" numeric NOT NULL,
    "clip_title" "text",
    "clip_score" numeric,
    "clip_reason" "text",
    "suggested_platform" "text" DEFAULT 'all'::"text",
    "trimmed_video_url" "text",
    "template_id" "text",
    "social_meta" "jsonb" DEFAULT '{}'::"jsonb",
    "selected_account_ids" "text"[] DEFAULT '{}'::"text"[],
    "scheduled_for" timestamp with time zone,
    "post_result" "jsonb",
    "error" "text",
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "ghl_post_id" "text",
    "ghl_scheduled_post_id" "uuid",
    "pipeline_id" "text",
    "queue_position" integer,
    "clip_key" "text",
    "claim_token" "text",
    "claimed_at" timestamp with time zone,
    "claimed_by" "text",
    "sync_lock_until" timestamp with time zone,
    "engagement_likes" integer,
    "engagement_comments" integer,
    "engagement_shares" integer,
    "engagement_views" integer,
    "engagement_views_approx" integer,
    "preview_link" "text",
    "engagement_synced_at" timestamp with time zone,
    "source_spans" "jsonb",
    "qc" "jsonb",
    CONSTRAINT "pipeline_queue_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'trimming'::"text", 'reviewing'::"text", 'approved'::"text", 'scheduled'::"text", 'posting'::"text", 'posted'::"text", 'failed'::"text"])))
);

ALTER TABLE "public"."pipeline_queue" OWNER TO "postgres";

COMMENT ON COLUMN "public"."pipeline_queue"."engagement_views_approx" IS 'Approximate account-level impressions from GHL statistics (not per-post; supplementary only)';

COMMENT ON COLUMN "public"."pipeline_queue"."source_spans" IS '[{ provider, providerFileId, fromSec, toSec }] in play order. source_video_url stays the first span''s file.';

COMMENT ON COLUMN "public"."pipeline_queue"."qc" IS 'Last queue_qc_render verdict for this clip: { pass, nsfw, kind, issues[], frames[], visionReady, onScreenOk, jobId, where, checkedAt }.';

CREATE TABLE IF NOT EXISTS "public"."pipeline_rss_feeds" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "pipeline_id" "uuid" NOT NULL,
    "user_id" "text" NOT NULL,
    "url" "text" NOT NULL,
    "title" "text",
    "timezone" "text" DEFAULT 'America/New_York'::"text" NOT NULL,
    "cadence" "text" DEFAULT 'daily'::"text" NOT NULL,
    "time_slots" "text"[] DEFAULT '{09:00}'::"text"[] NOT NULL,
    "active_days" integer[] DEFAULT '{}'::integer[] NOT NULL,
    "month_day" integer,
    "anchor_at" "date",
    "history_limit" integer DEFAULT 1 NOT NULL,
    "kit_scope" "text" DEFAULT 'pipeline'::"text" NOT NULL,
    "etag" "text",
    "last_modified" "text",
    "paused_at" timestamp with time zone,
    "catch_up_requested_at" timestamp with time zone,
    "first_sync_at" timestamp with time zone,
    "polling_at" timestamp with time zone,
    "last_seen_published_at" timestamp with time zone,
    "last_checked_at" timestamp with time zone,
    "next_due_at" timestamp with time zone,
    "checks_on_date" "date",
    "checks_on_date_count" integer DEFAULT 0 NOT NULL,
    "last_fetch_via" "text",
    "last_error" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "max_feed_mb" integer DEFAULT 50 NOT NULL,
    CONSTRAINT "pipeline_rss_feeds_cadence_check" CHECK (("cadence" = ANY (ARRAY['daily'::"text", 'weekly'::"text", 'biweekly'::"text", 'monthly'::"text"]))),
    CONSTRAINT "pipeline_rss_feeds_history_limit_check" CHECK ((("history_limit" >= 0) AND ("history_limit" <= 100))),
    CONSTRAINT "pipeline_rss_feeds_kit_scope_check" CHECK (("kit_scope" = ANY (ARRAY['project'::"text", 'pipeline'::"text"]))),
    CONSTRAINT "pipeline_rss_feeds_last_fetch_via_check" CHECK ((("last_fetch_via" IS NULL) OR ("last_fetch_via" = ANY (ARRAY['browser'::"text", 'server'::"text"])))),
    CONSTRAINT "pipeline_rss_feeds_max_feed_mb_check" CHECK (("max_feed_mb" >= 0)),
    CONSTRAINT "pipeline_rss_feeds_month_day_check" CHECK ((("month_day" IS NULL) OR (("month_day" >= 1) AND ("month_day" <= 28))))
);

ALTER TABLE "public"."pipeline_rss_feeds" OWNER TO "postgres";

COMMENT ON TABLE "public"."pipeline_rss_feeds" IS 'RSS/Atom subscriptions on a pipeline. Service-role only; RLS deny-all.';

COMMENT ON COLUMN "public"."pipeline_rss_feeds"."max_feed_mb" IS 'Largest feed document read for this feed, in MB; 0 is no limit. Our server reads up to 100.';

CREATE TABLE IF NOT EXISTS "public"."pipeline_rss_items" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "feed_id" "uuid" NOT NULL,
    "guid" "text" NOT NULL,
    "title" "text",
    "item_url" "text",
    "published_at" timestamp with time zone,
    "enclosure_url" "text",
    "enclosure_type" "text",
    "body_text" "text",
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "skip_reason" "text",
    "media_item_id" "uuid",
    "hosted_url" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "pipeline_rss_items_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'ingested'::"text", 'skipped_history'::"text", 'skipped'::"text", 'failed'::"text"])))
);

ALTER TABLE "public"."pipeline_rss_items" OWNER TO "postgres";

COMMENT ON TABLE "public"."pipeline_rss_items" IS 'Discovered RSS/Atom items for a pipeline feed. Service-role only; RLS deny-all.';

CREATE TABLE IF NOT EXISTS "public"."pipeline_shares" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "pipeline_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "public"."pipeline_role" DEFAULT 'viewer'::"public"."pipeline_role" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "via_team" boolean DEFAULT false NOT NULL
);

ALTER TABLE "public"."pipeline_shares" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."pipeline_website_pages" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "source_id" "uuid" NOT NULL,
    "url" "text" NOT NULL,
    "title" "text",
    "body_text" "text",
    "content_hash" "text",
    "etag" "text",
    "last_modified" "text",
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "error" "text",
    "script_rendered" boolean DEFAULT false NOT NULL,
    "assets" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "pipeline_website_pages_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'ingested'::"text", 'failed'::"text"])))
);

ALTER TABLE "public"."pipeline_website_pages" OWNER TO "postgres";

COMMENT ON TABLE "public"."pipeline_website_pages" IS 'Pages pulled for a website source. Service-role only; RLS deny-all.';

CREATE TABLE IF NOT EXISTS "public"."pipeline_website_sources" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "pipeline_id" "uuid" NOT NULL,
    "user_id" "text" NOT NULL,
    "url" "text" NOT NULL,
    "title" "text",
    "mode" "text" DEFAULT 'page'::"text" NOT NULL,
    "kit_scope" "text" DEFAULT 'pipeline'::"text" NOT NULL,
    "etag" "text",
    "last_modified" "text",
    "last_checked_at" timestamp with time zone,
    "last_fetch_via" "text",
    "last_error" "text",
    "script_rendered" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "pipeline_website_sources_kit_scope_check" CHECK (("kit_scope" = ANY (ARRAY['project'::"text", 'pipeline'::"text"]))),
    CONSTRAINT "pipeline_website_sources_last_fetch_via_check" CHECK ((("last_fetch_via" IS NULL) OR ("last_fetch_via" = ANY (ARRAY['browser'::"text", 'server'::"text", 'worker'::"text"])))),
    CONSTRAINT "pipeline_website_sources_mode_check" CHECK (("mode" = ANY (ARRAY['page'::"text", 'pages'::"text", 'discover'::"text"])))
);

ALTER TABLE "public"."pipeline_website_sources" OWNER TO "postgres";

COMMENT ON TABLE "public"."pipeline_website_sources" IS 'Website subscriptions on a pipeline. Service-role only; RLS deny-all.';

CREATE TABLE IF NOT EXISTS "public"."platforms" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "name" "text" NOT NULL,
    "slug" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);

ALTER TABLE "public"."platforms" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."posting_rules" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "pipeline_id" "text",
    "posts_per_day" integer DEFAULT 2 NOT NULL,
    "time_slots" "text"[] DEFAULT '{10:00,15:00}'::"text"[] NOT NULL,
    "timezone" "text" DEFAULT 'America/New_York'::"text" NOT NULL,
    "active_days" integer[] DEFAULT '{1,2,3,4,5}'::integer[] NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);

ALTER TABLE "public"."posting_rules" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."product_lab_item_documents" (
    "item_id" "uuid" NOT NULL,
    "offer_id" "uuid" NOT NULL,
    "document_id" "text" NOT NULL,
    "model" "jsonb" NOT NULL,
    "assets" "jsonb",
    "updated_by" "text",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."product_lab_item_documents" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."product_lab_offer_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "offer_id" "uuid" NOT NULL,
    "role" "public"."pipeline_role" DEFAULT 'editor'::"public"."pipeline_role" NOT NULL,
    "token" "text" NOT NULL,
    "email" "text",
    "created_by" "uuid",
    "expires_at" timestamp with time zone,
    "used_by" "uuid",
    "used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."product_lab_offer_invites" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."product_lab_offer_shares" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "offer_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "public"."pipeline_role" DEFAULT 'viewer'::"public"."pipeline_role" NOT NULL,
    "added_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."product_lab_offer_shares" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."product_lab_offers" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "name" "text" DEFAULT 'Untitled offer'::"text" NOT NULL,
    "status" "text" DEFAULT 'draft'::"text" NOT NULL,
    "intake" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "plan" "jsonb",
    "previous_plan" "jsonb",
    "strategy" "jsonb",
    "collaborators_may_generate" boolean DEFAULT true NOT NULL,
    "collab_snapshot" "bytea",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."product_lab_offers" OWNER TO "postgres";

COMMENT ON TABLE "public"."product_lab_offers" IS 'Low-ticket product ideas. Service-role only; RLS deny-all.';

CREATE TABLE IF NOT EXISTS "public"."product_lab_stack_items" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "offer_id" "uuid" NOT NULL,
    "role" "text" DEFAULT 'bonus'::"text" NOT NULL,
    "kind" "text" NOT NULL,
    "source" "text" DEFAULT 'generated'::"text" NOT NULL,
    "title" "text" NOT NULL,
    "brief" "text" DEFAULT ''::"text" NOT NULL,
    "value_usd" numeric DEFAULT 0 NOT NULL,
    "status" "text" DEFAULT 'draft'::"text" NOT NULL,
    "sort_order" integer DEFAULT 0 NOT NULL,
    "prompts" "jsonb",
    "document_id" "text",
    "library_file_id" "text",
    "pipeline_id" "uuid",
    "job_id" "text",
    "last_built_by" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."product_lab_stack_items" OWNER TO "postgres";

COMMENT ON TABLE "public"."product_lab_stack_items" IS 'Offer stack rows (pointers to library/docs/pipelines). Service-role only.';

CREATE TABLE IF NOT EXISTS "public"."provider_file_walks" (
    "user_id" "text" NOT NULL,
    "provider" "text" NOT NULL,
    "location_id" "text" DEFAULT ''::"text" NOT NULL,
    "confirmed_at" timestamp with time zone,
    "dirty_at" timestamp with time zone,
    "tried_at" timestamp with time zone,
    "reason" "text",
    "files" integer
);

ALTER TABLE "public"."provider_file_walks" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."provider_folder_listings" (
    "user_id" "text" NOT NULL,
    "provider" "text" NOT NULL,
    "location_id" "text" DEFAULT ''::"text" NOT NULL,
    "folder_id" "text" DEFAULT ''::"text" NOT NULL,
    "listed_at" timestamp with time zone NOT NULL,
    "items" integer,
    "capped" boolean DEFAULT false NOT NULL
);

ALTER TABLE "public"."provider_folder_listings" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."provider_usage" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "provider" "text" NOT NULL,
    "capability" "text" NOT NULL,
    "model" "text" NOT NULL,
    "job_id" "uuid",
    "input_units" bigint DEFAULT 0 NOT NULL,
    "output_units" bigint DEFAULT 0 NOT NULL,
    "cost_cents" integer DEFAULT 0 NOT NULL,
    "billed_to" "text" DEFAULT 'user_key'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."provider_usage" OWNER TO "postgres";

COMMENT ON TABLE "public"."provider_usage" IS 'Append-only record of calls to outside providers and who paid. Service role only.';

CREATE TABLE IF NOT EXISTS "public"."publish_receipts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "pipeline_queue_id" "uuid",
    "connection_id" "uuid",
    "publisher" "text" NOT NULL,
    "platform" "text",
    "account_label" "text",
    "source" "text" DEFAULT 'queue'::"text" NOT NULL,
    "idempotency_key" "text" NOT NULL,
    "mode" "text" NOT NULL,
    "scheduled_for" timestamp with time zone,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "external_post_id" "text",
    "external_request_id" "text",
    "external_workspace_id" "text",
    "external_account_id" "text",
    "post_url" "text",
    "payload" "jsonb",
    "response" "jsonb",
    "error_code" "text",
    "last_error" "text",
    "legacy_ghl_scheduled_post_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "publish_receipts_mode_check" CHECK (("mode" = ANY (ARRAY['now'::"text", 'scheduled'::"text"]))),
    CONSTRAINT "publish_receipts_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'accepted'::"text", 'published'::"text", 'failed'::"text", 'cancelled'::"text", 'unknown'::"text"])))
);

ALTER TABLE "public"."publish_receipts" OWNER TO "postgres";

COMMENT ON TABLE "public"."publish_receipts" IS 'The post history: every attempt to put one post on one social account, whichever publisher sent it. Service role only.';

CREATE TABLE IF NOT EXISTS "public"."publisher_connections" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "publisher" "text" NOT NULL,
    "account_id" "text" NOT NULL,
    "display_name" "text",
    "method" "text" DEFAULT 'own-key'::"text" NOT NULL,
    "credentials_ciphertext" "text" NOT NULL,
    "meta" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "status" "text" DEFAULT 'ok'::"text" NOT NULL,
    "last_error" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "publisher_connections_method_check" CHECK (("method" = ANY (ARRAY['own-key'::"text", 'own-account'::"text"]))),
    CONSTRAINT "publisher_connections_status_check" CHECK (("status" = ANY (ARRAY['ok'::"text", 'needs_reconnect'::"text"])))
);

ALTER TABLE "public"."publisher_connections" OWNER TO "postgres";

COMMENT ON TABLE "public"."publisher_connections" IS 'A person''s own account or key at a social publisher (Upload-Post). Used only for posts that person starts. Service role only.';

CREATE TABLE IF NOT EXISTS "public"."referral_buyers" (
    "user_id" "uuid" NOT NULL,
    "referrer_id" "uuid" NOT NULL,
    "code" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."referral_buyers" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."referral_codes" (
    "user_id" "uuid" NOT NULL,
    "code" "text" NOT NULL,
    "payout_email" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."referral_codes" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."referrals" (
    "order_id" "text" NOT NULL,
    "buyer_id" "uuid",
    "referrer_id" "uuid" NOT NULL,
    "code" "text" NOT NULL,
    "product_id" "text" NOT NULL,
    "amount" numeric NOT NULL,
    "currency" "text" DEFAULT 'USD'::"text" NOT NULL,
    "percent" numeric NOT NULL,
    "commission" numeric NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "paid_out_at" timestamp with time zone,
    "payout_note" "text"
);

ALTER TABLE "public"."referrals" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."scheduled_tool_calls" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "tool" "text" NOT NULL,
    "args" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "scheduled_for" timestamp with time zone NOT NULL,
    "status" "text" DEFAULT 'scheduled'::"text" NOT NULL,
    "pipeline_id" "uuid",
    "job_id" "uuid",
    "result" "jsonb",
    "error" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "started_at" timestamp with time zone,
    CONSTRAINT "scheduled_tool_calls_status_check" CHECK (("status" = ANY (ARRAY['scheduled'::"text", 'paused'::"text", 'running'::"text", 'started'::"text", 'done'::"text", 'error'::"text", 'cancelled'::"text"])))
);

ALTER TABLE "public"."scheduled_tool_calls" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."set_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "set_id" "uuid" NOT NULL,
    "role" "public"."set_share_role" DEFAULT 'user'::"public"."set_share_role" NOT NULL,
    "token" "text" NOT NULL,
    "email" "text",
    "created_by" "uuid",
    "expires_at" timestamp with time zone,
    "used_by" "uuid",
    "used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."set_invites" OWNER TO "postgres";

COMMENT ON TABLE "public"."set_invites" IS 'Set invites (email + token). Service-role only; RLS deny-all.';

CREATE TABLE IF NOT EXISTS "public"."set_shares" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "set_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "public"."set_share_role" DEFAULT 'user'::"public"."set_share_role" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."set_shares" OWNER TO "postgres";

COMMENT ON TABLE "public"."set_shares" IS 'Share a set with another user (use-only). Service-role only; RLS deny-all.';

CREATE TABLE IF NOT EXISTS "public"."share_links" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "provider" "text" NOT NULL,
    "url" "text" NOT NULL,
    "parsed" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "title" "text",
    "root_type" "text" DEFAULT 'folder'::"text" NOT NULL,
    "reader" "text" DEFAULT 'app'::"text" NOT NULL,
    "password_ciphertext" "text",
    "can_download" boolean DEFAULT true NOT NULL,
    "last_error" "text",
    "last_checked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "connection_id" "uuid",
    CONSTRAINT "share_links_provider_check" CHECK (("provider" ~ '^[a-z][a-z0-9_]{1,31}$'::"text")),
    CONSTRAINT "share_links_reader_check" CHECK (("reader" = ANY (ARRAY['app'::"text", 'user'::"text"]))),
    CONSTRAINT "share_links_root_type_check" CHECK (("root_type" = ANY (ARRAY['folder'::"text", 'file'::"text"])))
);

ALTER TABLE "public"."share_links" OWNER TO "postgres";

COMMENT ON TABLE "public"."share_links" IS 'Pasted shared folder/file links (Box, Google Drive, Dropbox, S3) read in place. Service role only.';

CREATE TABLE IF NOT EXISTS "public"."shared_items" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "source" "text" NOT NULL,
    "item_id" "text" NOT NULL,
    "item_type" "text" NOT NULL,
    "item_key" "text" NOT NULL,
    "class" "text" NOT NULL,
    "payload" "jsonb" NOT NULL,
    "payload_hash" "text" NOT NULL,
    "remote_updated_at" timestamp with time zone,
    "fetched_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "status" "text" DEFAULT 'new'::"text" NOT NULL,
    "answered_at" timestamp with time zone,
    CONSTRAINT "shared_items_class_check" CHECK (("class" = ANY (ARRAY['security'::"text", 'feature'::"text"]))),
    CONSTRAINT "shared_items_item_id_check" CHECK (("char_length"("item_id") <= 120)),
    CONSTRAINT "shared_items_item_key_check" CHECK (("char_length"("item_key") <= 60)),
    CONSTRAINT "shared_items_item_type_check" CHECK (("item_type" = 'page-kind'::"text")),
    CONSTRAINT "shared_items_source_check" CHECK (("char_length"("source") <= 260)),
    CONSTRAINT "shared_items_status_check" CHECK (("status" = ANY (ARRAY['new'::"text", 'accepted'::"text", 'skipped'::"text", 'applied'::"text"])))
);

ALTER TABLE "public"."shared_items" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."shared_sources" (
    "source" "text" NOT NULL,
    "checked_at" timestamp with time zone,
    "error" "text",
    CONSTRAINT "shared_sources_error_check" CHECK (("char_length"("error") <= 500)),
    CONSTRAINT "shared_sources_source_check" CHECK (("char_length"("source") <= 260))
);

ALTER TABLE "public"."shared_sources" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."shotstack_renders" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "shotstack_render_id" "text" NOT NULL,
    "request_json" "jsonb" NOT NULL,
    "status" "text" DEFAULT 'queued'::"text" NOT NULL,
    "output_url" "text",
    "credits_used" numeric(10,4) DEFAULT 0,
    "env" "text" DEFAULT 'v1'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "storage_type" "text" DEFAULT 'supabase'::"text" NOT NULL,
    "storage_meta" "jsonb",
    CONSTRAINT "shotstack_renders_storage_type_check" CHECK (("storage_type" = ANY (ARRAY['supabase'::"text", 'ghl'::"text", 's3'::"text", 'dropbox'::"text", 'google_drive'::"text", 'box'::"text", 'huggingface'::"text"])))
);

ALTER TABLE "public"."shotstack_renders" OWNER TO "postgres";

COMMENT ON TABLE "public"."shotstack_renders" IS 'ShotStack render jobs: request, status, output URL, credits used';

COMMENT ON COLUMN "public"."shotstack_renders"."env" IS 'Render environment: v1 and stage are ShotStack API; browser is a local MediaRecorder+FFmpeg.wasm path (no API credits).';

COMMENT ON COLUMN "public"."shotstack_renders"."storage_type" IS 'Where the output for this render is physically stored: supabase or ghl.';

COMMENT ON COLUMN "public"."shotstack_renders"."storage_meta" IS 'Storage-specific metadata — GHL media id / locationId, fallback reason, etc.';

CREATE TABLE IF NOT EXISTS "public"."shotstack_templates" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid",
    "name" "text" NOT NULL,
    "edit" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "default_env" "text" DEFAULT 'v1'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "is_builtin" boolean DEFAULT false NOT NULL,
    "source_path" "text",
    "thumbnail_url" "text",
    "thumbnail_updated_at" timestamp with time zone,
    "thumbnail_storage_type" "text",
    "caption_srt_assets" "jsonb",
    "kind" "text" DEFAULT 'master'::"text" NOT NULL,
    "parent_template_id" "uuid",
    "pipeline_id" "uuid",
    "merge_row_id" "text",
    "template_group_id" "text",
    "lineage" "jsonb",
    CONSTRAINT "shotstack_templates_default_env_chk" CHECK (("default_env" = ANY (ARRAY['stage'::"text", 'v1'::"text"]))),
    CONSTRAINT "shotstack_templates_kind_chk" CHECK (("kind" = ANY (ARRAY['master'::"text", 'fork'::"text", 'instance'::"text"]))),
    CONSTRAINT "shotstack_templates_owner_or_builtin_chk" CHECK ((("user_id" IS NOT NULL) OR ("is_builtin" = true)))
);

ALTER TABLE "public"."shotstack_templates" OWNER TO "postgres";

COMMENT ON TABLE "public"."shotstack_templates" IS 'ShotStack edit JSON templates for cloud render queue';

COMMENT ON COLUMN "public"."shotstack_templates"."is_builtin" IS 'True for starter templates seeded from the ExtensibleContentExtension generator. Read-only to end users; editing clones into a user-owned row.';

COMMENT ON COLUMN "public"."shotstack_templates"."source_path" IS 'Stable slug matching generator/templates/<source_path>/template.json in the extension repo. Only used for is_builtin rows so the seed script can upsert by slug.';

COMMENT ON COLUMN "public"."shotstack_templates"."thumbnail_url" IS 'Public URL of the latest captured Fabric-canvas thumbnail. Null if never captured.';

COMMENT ON COLUMN "public"."shotstack_templates"."thumbnail_updated_at" IS 'Last thumbnail capture/upload time. Used as cache-buster when displaying the thumbnail.';

COMMENT ON COLUMN "public"."shotstack_templates"."thumbnail_storage_type" IS 'Where the captured thumbnail is physically stored (supabase or ghl).';

COMMENT ON COLUMN "public"."shotstack_templates"."caption_srt_assets" IS 'Generated rich-caption SRT links per caption clip: [{ trackIndex, clipIndex, srtUrl, ghlMediaId, storageType, wordHash }]';

COMMENT ON COLUMN "public"."shotstack_templates"."kind" IS 'master = group slot; fork = row override; instance = generate output (hidden from authoring lists)';

COMMENT ON COLUMN "public"."shotstack_templates"."lineage" IS 'Pinned History prefix: { parentTemplateId, parentName, applied: [{key,value}], previous? }. Never stored in EDIT_HISTORY.';

CREATE TABLE IF NOT EXISTS "public"."site_plugin_versions" (
    "plugin_id" "text" NOT NULL,
    "version" "text" NOT NULL,
    "sha256" "text" NOT NULL,
    "size_bytes" bigint NOT NULL,
    "storage_path" "text" NOT NULL,
    "permissions" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "hosts" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "api_version" integer DEFAULT 1 NOT NULL,
    "review" "text" DEFAULT 'submitted'::"text" NOT NULL,
    "review_notes" "text",
    "submitted_by" "uuid",
    "reviewed_by" "uuid",
    "submitted_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "reviewed_at" timestamp with time zone,
    "manifest" "jsonb",
    "files" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "content_hash" "text",
    "note" "text",
    CONSTRAINT "site_plugin_versions_content_hash_check" CHECK ((("content_hash" IS NULL) OR ("content_hash" ~ '^[0-9a-f]{64}$'::"text"))),
    CONSTRAINT "site_plugin_versions_review_check" CHECK (("review" = ANY (ARRAY['submitted'::"text", 'approved'::"text", 'rejected'::"text"]))),
    CONSTRAINT "site_plugin_versions_sha256_check" CHECK (("sha256" ~ '^[0-9a-f]{64}$'::"text")),
    CONSTRAINT "site_plugin_versions_size_bytes_check" CHECK (("size_bytes" > 0))
);

ALTER TABLE "public"."site_plugin_versions" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."site_plugins" (
    "id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "author" "text" NOT NULL,
    "description" "text" DEFAULT ''::"text" NOT NULL,
    "status" "text" DEFAULT 'listed'::"text" NOT NULL,
    "status_reason" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "site_plugins_status_check" CHECK (("status" = ANY (ARRAY['listed'::"text", 'unlisted'::"text", 'blocked'::"text"])))
);

ALTER TABLE "public"."site_plugins" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."site_settings" (
    "key" "text" NOT NULL,
    "value" "jsonb" NOT NULL,
    "updated_by" "uuid",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."site_settings" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."social_boards" (
    "id" "text" NOT NULL,
    "title" "text" DEFAULT ''::"text" NOT NULL,
    "data" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "social_boards_id_check" CHECK (("id" ~ '^[a-z0-9][a-z0-9-]{2,63}$'::"text"))
);

ALTER TABLE "public"."social_boards" OWNER TO "postgres";

COMMENT ON TABLE "public"."social_boards" IS 'Public link-shareable social review plan. id is the URL slug. Service-role API only.';

CREATE TABLE IF NOT EXISTS "public"."social_connection_shares" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "connection_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."social_connection_shares" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_appearance_embeddings" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "t_sec" double precision DEFAULT 0 NOT NULL,
    "box" "jsonb",
    "model" "text" DEFAULT 'dinov2_small'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."source_appearance_embeddings" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_card_builds" (
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "transcript_stamp" "text" DEFAULT ''::"text" NOT NULL,
    "vision_stamp" "text" DEFAULT ''::"text" NOT NULL,
    "cards" integer DEFAULT 0 NOT NULL,
    "labelled_at" timestamp with time zone,
    "built_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "refined_at" timestamp with time zone
);

ALTER TABLE "public"."source_card_builds" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_card_signposts" (
    "card_id" "uuid" NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "kind" "text" NOT NULL,
    "key" "text" NOT NULL,
    "label" "text" NOT NULL,
    CONSTRAINT "source_card_signposts_kind_check" CHECK (("kind" = ANY (ARRAY['person'::"text", 'topic'::"text", 'product'::"text", 'logo'::"text", 'object'::"text", 'place'::"text", 'text'::"text"])))
);

ALTER TABLE "public"."source_card_signposts" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_cards" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "kind" "text" NOT NULL,
    "t0_ms" integer NOT NULL,
    "t1_ms" integer NOT NULL,
    "speaker" integer,
    "label" "text" DEFAULT ''::"text" NOT NULL,
    "text" "text",
    "summary" "text",
    "role" "text",
    "labelled" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "source_cards_kind_check" CHECK (("kind" = ANY (ARRAY['speech'::"text", 'scene'::"text", 'appearance'::"text", 'text'::"text", 'gap'::"text"])))
);

ALTER TABLE "public"."source_cards" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_character_matches" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "pipeline_id" "uuid",
    "from_provider" "text" NOT NULL,
    "from_file_id" "text" NOT NULL,
    "from_cluster_id" integer DEFAULT 0 NOT NULL,
    "to_provider" "text" NOT NULL,
    "to_file_id" "text" NOT NULL,
    "to_t_sec" double precision DEFAULT 0 NOT NULL,
    "score" double precision DEFAULT 0 NOT NULL,
    "kind" "text" NOT NULL,
    "avatar_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "source_character_matches_kind_check" CHECK (("kind" = ANY (ARRAY['face'::"text", 'appearance'::"text"])))
);

ALTER TABLE "public"."source_character_matches" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_entity_tags" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "t_sec" double precision DEFAULT 0 NOT NULL,
    "kind" "text" NOT NULL,
    "label" "text" NOT NULL,
    "score" double precision DEFAULT 0 NOT NULL,
    "box" "jsonb",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "source" "text" DEFAULT 'index'::"text" NOT NULL,
    CONSTRAINT "source_entity_tags_kind_check" CHECK (("kind" = ANY (ARRAY['person'::"text", 'logo'::"text", 'product'::"text"])))
);

ALTER TABLE "public"."source_entity_tags" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_face_embeddings" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "t_sec" double precision DEFAULT 0 NOT NULL,
    "box" "jsonb",
    "model" "text" DEFAULT 'auraface_v1'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "speaker" integer
);

ALTER TABLE "public"."source_face_embeddings" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_file_aliases" (
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "canonical_id" "uuid" NOT NULL,
    "offset_ms" integer DEFAULT 0 NOT NULL,
    "user_id" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "source_file_aliases_offset_ms_check" CHECK (("offset_ms" >= 0)),
    CONSTRAINT "source_file_aliases_provider_check" CHECK (("provider" <> ''::"text")),
    CONSTRAINT "source_file_aliases_provider_file_id_check" CHECK (("provider_file_id" <> ''::"text"))
);

ALTER TABLE "public"."source_file_aliases" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_files" (
    "canonical_id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "size_bytes" bigint,
    "duration_ms" integer,
    "fingerprint" "text",
    "split_from" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "source_files_duration_ms_check" CHECK ((("duration_ms" IS NULL) OR ("duration_ms" >= 0))),
    CONSTRAINT "source_files_fingerprint_check" CHECK ((("fingerprint" IS NULL) OR ("fingerprint" ~ '^[0-9a-f]{32}$'::"text"))),
    CONSTRAINT "source_files_fingerprint_sized" CHECK ((("fingerprint" IS NULL) OR ("size_bytes" IS NOT NULL))),
    CONSTRAINT "source_files_size_bytes_check" CHECK ((("size_bytes" IS NULL) OR ("size_bytes" > 0)))
);

ALTER TABLE "public"."source_files" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_moments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "t_sec" double precision NOT NULL,
    "t_end_sec" double precision,
    "model" "text" NOT NULL,
    "kind" "text" DEFAULT 'caption'::"text" NOT NULL,
    "caption" "text",
    "setting" "text",
    "action" "text",
    "mood" "text",
    "camera" "text",
    "structured" "jsonb",
    "still_url" "text",
    "search_text" "tsvector" GENERATED ALWAYS AS ("to_tsvector"('"english"'::"regconfig", ((((((((COALESCE("caption", ''::"text") || ' '::"text") || COALESCE("setting", ''::"text")) || ' '::"text") || COALESCE("action", ''::"text")) || ' '::"text") || COALESCE("mood", ''::"text")) || ' '::"text") || COALESCE("camera", ''::"text")))) STORED,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "source_moments_kind_check" CHECK (("kind" = ANY (ARRAY['caption'::"text", 'ask'::"text", 'scene'::"text", 'objects'::"text", 'ocr'::"text"])))
);

ALTER TABLE "public"."source_moments" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_object_file_matches" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "pipeline_id" "uuid",
    "object_id" "uuid",
    "coco_label" "text",
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "t_sec" double precision DEFAULT 0 NOT NULL,
    "score" double precision DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."source_object_file_matches" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_object_tags" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "t_sec" double precision DEFAULT 0 NOT NULL,
    "label" "text" NOT NULL,
    "score" double precision DEFAULT 0 NOT NULL,
    "box" "jsonb",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."source_object_tags" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_person_links" (
    "user_id" "uuid" NOT NULL,
    "avatar_id" "uuid" NOT NULL,
    "key" "text" NOT NULL,
    "label" "text" DEFAULT ''::"text" NOT NULL,
    "state" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "source_person_links_state_check" CHECK (("state" = ANY (ARRAY['linked'::"text", 'rejected'::"text"])))
);

ALTER TABLE "public"."source_person_links" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_record_marks" (
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "due_at" timestamp with time zone,
    "next_try_at" timestamp with time zone,
    "records_at" timestamp with time zone,
    "error" "text",
    "attempts" integer DEFAULT 0 NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "bundle_at" timestamp with time zone,
    "bundle_error" "text",
    "bundle_attempts" integer DEFAULT 0 NOT NULL,
    "exported_at" timestamp with time zone,
    "export_ok" boolean,
    "export_ledger" "jsonb",
    "vectors_due_at" timestamp with time zone,
    "vectors_next_at" timestamp with time zone,
    "vectors_job_id" "uuid",
    "vectors_at" timestamp with time zone,
    "vectors_error" "text",
    "vectors_attempts" integer DEFAULT 0 NOT NULL,
    CONSTRAINT "source_record_marks_attempts_check" CHECK (("attempts" >= 0)),
    CONSTRAINT "source_record_marks_bundle_attempts_check" CHECK (("bundle_attempts" >= 0)),
    CONSTRAINT "source_record_marks_provider_check" CHECK (("provider" <> ''::"text")),
    CONSTRAINT "source_record_marks_provider_file_id_check" CHECK (("provider_file_id" <> ''::"text")),
    CONSTRAINT "source_record_marks_vectors_attempts_check" CHECK (("vectors_attempts" >= 0))
);

ALTER TABLE "public"."source_record_marks" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_segment_embeddings" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "t0" double precision NOT NULL,
    "t1" double precision NOT NULL,
    "model" "text" DEFAULT 'clip_vit_b32'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."source_segment_embeddings" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_segment_index" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "pipeline_id" "uuid",
    "status" "text" DEFAULT 'none'::"text" NOT NULL,
    "duration_sec" double precision,
    "indexed_at" timestamp with time zone,
    "error" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "model" "text",
    CONSTRAINT "source_segment_index_status_check" CHECK (("status" = ANY (ARRAY['none'::"text", 'running'::"text", 'done'::"text", 'error'::"text"])))
);

ALTER TABLE "public"."source_segment_index" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_speaker_parts" (
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "kind" "text" NOT NULL,
    "idx" integer DEFAULT 0 NOT NULL,
    "stamp" "text" NOT NULL,
    "payload" "jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "source_speaker_parts_idx_check" CHECK (("idx" >= 0)),
    CONSTRAINT "source_speaker_parts_kind_check" CHECK (("kind" = ANY (ARRAY['people'::"text", 'chunk'::"text"])))
);

ALTER TABLE "public"."source_speaker_parts" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_speaker_turns" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "voice" integer NOT NULL,
    "start_sec" double precision NOT NULL,
    "end_sec" double precision NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."source_speaker_turns" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_speakers" (
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "voice" integer NOT NULL,
    "seconds" double precision DEFAULT 0 NOT NULL,
    "votes" integer DEFAULT 0 NOT NULL,
    "clips" integer DEFAULT 0 NOT NULL,
    "model" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."source_speakers" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_text_regions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "t_sec" double precision DEFAULT 0 NOT NULL,
    "box" "jsonb",
    "score" double precision DEFAULT 0 NOT NULL,
    "frame_width" integer,
    "frame_height" integer,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "t_end_sec" double precision,
    "text" "text",
    "text_score" double precision,
    "source" "text" DEFAULT 'index'::"text" NOT NULL
);

ALTER TABLE "public"."source_text_regions" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_user_groups" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "provider" "text" NOT NULL,
    "folder_id" "text",
    "file_ids" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."source_user_groups" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."source_vision_index" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "provider" "text" NOT NULL,
    "provider_file_id" "text" NOT NULL,
    "pipeline_id" "uuid",
    "status" "text" DEFAULT 'none'::"text" NOT NULL,
    "labels" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "duration_sec" double precision,
    "indexed_at" timestamp with time zone,
    "error" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "moments_status" "text" DEFAULT 'none'::"text" NOT NULL,
    "moments_model" "text",
    "moments_error" "text",
    "speakers_status" "text" DEFAULT 'none'::"text" NOT NULL,
    "speakers_model" "text",
    "speakers_error" "text",
    "index_reach" "jsonb",
    "store_at" timestamp with time zone,
    "speakers_store_at" timestamp with time zone,
    CONSTRAINT "source_vision_index_moments_status_check" CHECK (("moments_status" = ANY (ARRAY['none'::"text", 'running'::"text", 'done'::"text", 'failed'::"text", 'skipped'::"text"]))),
    CONSTRAINT "source_vision_index_speakers_status_check" CHECK (("speakers_status" = ANY (ARRAY['none'::"text", 'running'::"text", 'done'::"text", 'failed'::"text", 'skipped'::"text"]))),
    CONSTRAINT "source_vision_index_status_check" CHECK (("status" = ANY (ARRAY['none'::"text", 'running'::"text", 'done'::"text", 'failed'::"text"])))
);

ALTER TABLE "public"."source_vision_index" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."storage_connections" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "provider" "text" NOT NULL,
    "account_id" "text" NOT NULL,
    "display_name" "text",
    "method" "text" DEFAULT 'oauth'::"text" NOT NULL,
    "credentials_ciphertext" "text" NOT NULL,
    "scopes" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "status" "text" DEFAULT 'ok'::"text" NOT NULL,
    "last_error" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "account_login" "text",
    CONSTRAINT "storage_connections_method_check" CHECK (("method" = ANY (ARRAY['oauth'::"text", 'keys'::"text", 'role'::"text"]))),
    CONSTRAINT "storage_connections_provider_check" CHECK (("provider" ~ '^[a-z][a-z0-9_]{1,31}$'::"text")),
    CONSTRAINT "storage_connections_status_check" CHECK (("status" = ANY (ARRAY['ok'::"text", 'needs_reconnect'::"text"])))
);

ALTER TABLE "public"."storage_connections" OWNER TO "postgres";

COMMENT ON TABLE "public"."storage_connections" IS 'A person''s own storage provider accounts (Dropbox, Google Drive, S3 keys or role). Service role only.';

COMMENT ON COLUMN "public"."storage_connections"."account_login" IS 'The provider account''s login (Box: its email), when the plugin gives one. Not a credential.';

CREATE TABLE IF NOT EXISTS "public"."storage_copy_claims" (
    "user_id" "text" NOT NULL,
    "copied_from_url" "text" NOT NULL,
    "claimed_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."storage_copy_claims" OWNER TO "postgres";

COMMENT ON TABLE "public"."storage_copy_claims" IS 'A copy of a file into an account''s store that is under way (lib/storage/copy-claim.ts). One row per account and source address; deleted when the copy is made.';

CREATE TABLE IF NOT EXISTS "public"."storage_objects" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "provider" "text" NOT NULL,
    "url" "text" NOT NULL,
    "ghl_media_id" "text",
    "ghl_location_id" "text",
    "supabase_bucket" "text",
    "supabase_path" "text",
    "filename" "text",
    "content_type" "text",
    "size_bytes" bigint,
    "kind" "text",
    "project_id" "text",
    "template_id" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "deleted_at" timestamp with time zone,
    "delete_reason" "text",
    "moved_to_url" "text",
    "moved_at" timestamp with time zone,
    "move_tries" integer DEFAULT 0 NOT NULL,
    "move_tried_at" timestamp with time zone,
    "store" "text" NOT NULL,
    "ref" "jsonb",
    "counted" boolean DEFAULT false NOT NULL,
    "copied_from_url" "text",
    CONSTRAINT "storage_objects_provider_check" CHECK ((("provider" = ANY (ARRAY['ghl'::"text", 'supabase'::"text", 'box'::"text"])) OR ("provider" = "store")))
);

ALTER TABLE "public"."storage_objects" OWNER TO "postgres";

COMMENT ON TABLE "public"."storage_objects" IS 'Identity record for every remote object this app uploads (HighLevel file id / Supabase bucket+path / Box file id) so unreferenced bytes can be found and deleted later. Written at upload time; never authoritative about whether an object is garbage. Service-role only.';

COMMENT ON COLUMN "public"."storage_objects"."store" IS 'Account store holding the object (lib/storage/account): highlevel, supabase, box, or a later store''s id. Derived from provider for the first three.';

COMMENT ON COLUMN "public"."storage_objects"."ref" IS 'The store''s own name for the object, what a delete needs. Derived from the provider columns for highlevel/supabase/box.';

COMMENT ON COLUMN "public"."storage_objects"."counted" IS 'Counts against the account''s storage cap: our buckets, the shared HighLevel location, an install bucket. Never a person''s own storage.';

COMMENT ON COLUMN "public"."storage_objects"."copied_from_url" IS 'For a re-hosted copy: the address, without its query string, of the file in this install''s own storage it was copied from.';

CREATE TABLE IF NOT EXISTS "public"."storyline_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "storyline_id" "uuid" NOT NULL,
    "role" "public"."storyline_share_role" DEFAULT 'user'::"public"."storyline_share_role" NOT NULL,
    "token" "text" NOT NULL,
    "email" "text",
    "created_by" "uuid",
    "expires_at" timestamp with time zone,
    "used_by" "uuid",
    "used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."storyline_invites" OWNER TO "postgres";

COMMENT ON TABLE "public"."storyline_invites" IS 'Storyline invites (email + token links). Service-role only.';

CREATE TABLE IF NOT EXISTS "public"."storyline_outputs" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "storyline_id" "uuid" NOT NULL,
    "kind" "public"."storyline_output_kind" DEFAULT 'joined'::"public"."storyline_output_kind" NOT NULL,
    "url" "text",
    "template_id" "uuid",
    "clip_id" "uuid",
    "clip_urls" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "created_from_generation_id" "uuid",
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."storyline_outputs" OWNER TO "postgres";

COMMENT ON TABLE "public"."storyline_outputs" IS 'Combined/exported videos produced from a storyline. Service-role only.';

CREATE TABLE IF NOT EXISTS "public"."storyline_pipeline_links" (
    "storyline_id" "uuid" NOT NULL,
    "pipeline_id" "uuid" NOT NULL,
    "pinned_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."storyline_pipeline_links" OWNER TO "postgres";

COMMENT ON TABLE "public"."storyline_pipeline_links" IS 'Optional pin of a storyline onto a pipeline. Service-role only.';

CREATE TABLE IF NOT EXISTS "public"."storyline_scenes" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "storyline_id" "uuid" NOT NULL,
    "sort_order" integer DEFAULT 0 NOT NULL,
    "motion_prompt" "text",
    "duration_sec" real DEFAULT 5 NOT NULL,
    "lines" "jsonb",
    "start_frame_url" "text",
    "end_frame_url" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "current_segment_id" "uuid"
);

ALTER TABLE "public"."storyline_scenes" OWNER TO "postgres";

COMMENT ON TABLE "public"."storyline_scenes" IS 'Authored scene cards on a storyline. current_segment_id is the showing take. Service-role only.';

CREATE TABLE IF NOT EXISTS "public"."storyline_shares" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "storyline_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "public"."storyline_share_role" DEFAULT 'user'::"public"."storyline_share_role" NOT NULL,
    "added_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."storyline_shares" OWNER TO "postgres";

COMMENT ON TABLE "public"."storyline_shares" IS 'Share a storyline with another user (user = use/fork, editor = edit). Service-role only.';

CREATE TABLE IF NOT EXISTS "public"."support_messages" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "direction" "text" NOT NULL,
    "body" "text" NOT NULL,
    "channel" "text",
    "ghl_message_id" "text",
    "emailed_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "support_messages_direction_check" CHECK (("direction" = ANY (ARRAY['in'::"text", 'out'::"text"])))
);

ALTER TABLE "public"."support_messages" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."support_threads" (
    "user_id" "uuid" NOT NULL,
    "location_id" "text" NOT NULL,
    "contact_id" "text" NOT NULL,
    "conversation_id" "text",
    "last_seen_at" timestamp with time zone,
    "last_read_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "answered_at" timestamp with time zone
);

ALTER TABLE "public"."support_threads" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."team_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "team_id" "uuid" NOT NULL,
    "token" "text" NOT NULL,
    "identifier_hint" "text",
    "created_by" "uuid" NOT NULL,
    "expires_at" timestamp with time zone,
    "used_at" timestamp with time zone,
    "used_by" "uuid",
    "revoked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."team_invites" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."team_members" (
    "team_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "text" DEFAULT 'member'::"text" NOT NULL,
    "invited_by" "uuid",
    "accepted_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "team_members_role_check" CHECK (("role" = ANY (ARRAY['owner'::"text", 'member'::"text"])))
);

ALTER TABLE "public"."team_members" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."teams" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_user_id" "uuid" NOT NULL,
    "max_seats" integer DEFAULT 5 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."teams" OWNER TO "postgres";

COMMENT ON TABLE "public"."teams" IS 'One row per Team / Team Lifetime buyer. Seats are invited separately; projects stay private until shared.';

CREATE TABLE IF NOT EXISTS "public"."template_component_kinds" (
    "slug" "text" NOT NULL,
    "name" "text" NOT NULL,
    "description" "text" DEFAULT ''::"text" NOT NULL,
    "role" "text" NOT NULL,
    "slots" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "background" "jsonb" DEFAULT '{"color": "#000000"}'::"jsonb" NOT NULL,
    "motion" "jsonb" DEFAULT '{"options": [], "defaults": {}}'::"jsonb" NOT NULL,
    "tags" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "sort_order" integer DEFAULT 0 NOT NULL,
    "is_builtin" boolean DEFAULT true NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "template_component_kinds_role_check" CHECK (("role" = ANY (ARRAY['title'::"text", 'section'::"text", 'content'::"text", 'outro'::"text", 'footage'::"text", 'expander'::"text"])))
);

ALTER TABLE "public"."template_component_kinds" OWNER TO "postgres";

COMMENT ON TABLE "public"."template_component_kinds" IS 'PowerPoint-style layout kinds AIs pick (title_bullets, fitted_media, slideshow expander).';

CREATE TABLE IF NOT EXISTS "public"."template_components" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "kind_slug" "text" NOT NULL,
    "ratio" "text" NOT NULL,
    "width" integer NOT NULL,
    "height" integer NOT NULL,
    "zones" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "edit" "jsonb",
    "duration_seconds" numeric DEFAULT 5 NOT NULL,
    "thumbnail_url" "text",
    "is_builtin" boolean DEFAULT true NOT NULL,
    "user_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "owner_id" "uuid",
    "shared_with" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "preview_url" "text",
    "default_motion" "jsonb",
    "family" "text" DEFAULT 'scene'::"text" NOT NULL,
    "kind_def" "jsonb",
    CONSTRAINT "template_components_owner_or_builtin_chk" CHECK ((("user_id" IS NOT NULL) OR ("is_builtin" = true)))
);

ALTER TABLE "public"."template_components" OWNER TO "postgres";

COMMENT ON TABLE "public"."template_components" IS 'One variant per kind × aspect ratio. Expanders have empty zones and null edit.';

COMMENT ON COLUMN "public"."template_components"."shared_with" IS 'family = graphic: ["project:<id>", "team"] — who besides the owner may insert the kind.';

COMMENT ON COLUMN "public"."template_components"."kind_def" IS 'family = graphic: the user kind (lib/template-components/user-kinds.ts UserGraphicKind). Null for scene variants.';

CREATE TABLE IF NOT EXISTS "public"."template_packs" (
    "id" "text" NOT NULL,
    "version" "text" NOT NULL,
    "name" "text" NOT NULL,
    "author" "text" NOT NULL,
    "pack" "jsonb" NOT NULL,
    "sha256" "text" NOT NULL,
    "size_bytes" integer NOT NULL,
    "summary" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "requires" "jsonb" DEFAULT '{"plugins": [], "clipKinds": []}'::"jsonb" NOT NULL,
    "note" "text",
    "review" "text" DEFAULT 'submitted'::"text" NOT NULL,
    "review_notes" "text",
    "submitted_by" "uuid",
    "reviewed_by" "uuid",
    "submitted_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "reviewed_at" timestamp with time zone,
    CONSTRAINT "template_packs_id_check" CHECK (("id" ~ '^[a-z0-9][a-z0-9-]{0,31}\.[a-z0-9][a-z0-9-]{0,31}$'::"text")),
    CONSTRAINT "template_packs_review_check" CHECK (("review" = ANY (ARRAY['submitted'::"text", 'approved'::"text", 'rejected'::"text"]))),
    CONSTRAINT "template_packs_sha256_check" CHECK (("sha256" ~ '^[0-9a-f]{64}$'::"text")),
    CONSTRAINT "template_packs_size_bytes_check" CHECK ((("size_bytes" > 0) AND ("size_bytes" <= 5242880))),
    CONSTRAINT "template_packs_version_check" CHECK (("version" ~ '^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$'::"text"))
);

ALTER TABLE "public"."template_packs" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."training_courses" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "title" "text" NOT NULL,
    "summary" "text" DEFAULT ''::"text" NOT NULL,
    "color" "text",
    "position" integer DEFAULT 0 NOT NULL,
    "published" boolean DEFAULT false NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "sales_page" "text" DEFAULT ''::"text" NOT NULL,
    CONSTRAINT "training_courses_sales_page_check" CHECK (("char_length"("sales_page") <= 20000)),
    CONSTRAINT "training_courses_summary_check" CHECK (("char_length"("summary") <= 600)),
    CONSTRAINT "training_courses_title_check" CHECK ((("char_length"("title") >= 1) AND ("char_length"("title") <= 120)))
);

ALTER TABLE "public"."training_courses" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."training_lessons" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "course_id" "uuid" NOT NULL,
    "title" "text" NOT NULL,
    "summary" "text" DEFAULT ''::"text" NOT NULL,
    "kind" "text" DEFAULT 'article'::"text" NOT NULL,
    "body" "text" DEFAULT ''::"text" NOT NULL,
    "video" "jsonb",
    "tour_steps" "jsonb",
    "access" "text" DEFAULT 'locked'::"text" NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    "published" boolean DEFAULT false NOT NULL,
    "search" "tsvector" GENERATED ALWAYS AS ((("setweight"("to_tsvector"('"simple"'::"regconfig", COALESCE("title", ''::"text")), 'A'::"char") || "setweight"("to_tsvector"('"simple"'::"regconfig", COALESCE("summary", ''::"text")), 'B'::"char")) || "setweight"("to_tsvector"('"simple"'::"regconfig", COALESCE("body", ''::"text")), 'C'::"char"))) STORED,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "training_lessons_access_check" CHECK (("access" = ANY (ARRAY['free'::"text", 'locked'::"text"]))),
    CONSTRAINT "training_lessons_body_check" CHECK (("char_length"("body") <= 200000)),
    CONSTRAINT "training_lessons_kind_check" CHECK (("kind" = ANY (ARRAY['article'::"text", 'video'::"text", 'tour'::"text"]))),
    CONSTRAINT "training_lessons_summary_check" CHECK (("char_length"("summary") <= 600)),
    CONSTRAINT "training_lessons_title_check" CHECK ((("char_length"("title") >= 1) AND ("char_length"("title") <= 160)))
);

ALTER TABLE "public"."training_lessons" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."training_progress" (
    "user_id" "uuid" NOT NULL,
    "lesson_id" "uuid" NOT NULL,
    "finished_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."training_progress" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."transcribe_chunks" (
    "target_table" "text" NOT NULL,
    "target_key" "text" NOT NULL,
    "chunk_index" integer NOT NULL,
    "start_sec" double precision DEFAULT 0 NOT NULL,
    "words" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "language" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."transcribe_chunks" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."transcript_user_edits" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "source_type" "text" NOT NULL,
    "source_id" "text" NOT NULL,
    "edited_text" "text",
    "edited_words" "jsonb",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."transcript_user_edits" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."trend_topics" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "source" "public"."trend_topic_source" NOT NULL,
    "query" "text" NOT NULL,
    "category" "text",
    "region" "text" DEFAULT 'US'::"text" NOT NULL,
    "window_hours" integer DEFAULT 168 NOT NULL,
    "volume" "text",
    "status" "public"."trend_topic_status" DEFAULT 'active'::"public"."trend_topic_status" NOT NULL,
    "rank" integer,
    "rank_change" integer,
    "fetched_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."trend_topics" OWNER TO "postgres";

COMMENT ON TABLE "public"."trend_topics" IS 'Pulse topic charts (Google Trends, TikTok hashtags, X, Pinterest, Facebook Watch). No media.';

CREATE TABLE IF NOT EXISTS "public"."trial_claims" (
    "user_id" "uuid" NOT NULL,
    "ip_hash" "text" NOT NULL,
    "blocked" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."trial_claims" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."trial_credit_limits" (
    "bucket" "text" NOT NULL,
    "credit_limit" integer NOT NULL,
    "counted_per" "text" DEFAULT 'user'::"text" NOT NULL,
    "pool" "text",
    "file_credit" boolean DEFAULT false NOT NULL,
    CONSTRAINT "trial_credit_limits_counted_per_check" CHECK (("counted_per" = ANY (ARRAY['user'::"text", 'scope'::"text"]))),
    CONSTRAINT "trial_credit_limits_credit_limit_check" CHECK (("credit_limit" >= 0))
);

ALTER TABLE "public"."trial_credit_limits" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."trial_credit_usage" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "bucket" "text" NOT NULL,
    "scope" "text" DEFAULT ''::"text" NOT NULL,
    "ref_id" "text" NOT NULL,
    "job_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."trial_credit_usage" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."trial_pool_limits" (
    "pool" "text" NOT NULL,
    "credit_limit" integer NOT NULL,
    CONSTRAINT "trial_pool_limits_credit_limit_check" CHECK (("credit_limit" >= 0))
);

ALTER TABLE "public"."trial_pool_limits" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."tts_cloned_voices" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "language" "text" DEFAULT 'en-US'::"text" NOT NULL,
    "gender" "text",
    "reference_audio_url" "text" NOT NULL,
    "sample_urls" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "preview_url" "text",
    "exaggeration" real DEFAULT 0.5 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."tts_cloned_voices" OWNER TO "postgres";

COMMENT ON TABLE "public"."tts_cloned_voices" IS 'Account-level Chatterbox TTS voice clones. Service-role only; RLS deny-all for anon/authenticated.';

CREATE TABLE IF NOT EXISTS "public"."upgrade_events" (
    "id" bigint NOT NULL,
    "user_id" "uuid",
    "event" "text" NOT NULL,
    "feature" "text",
    "bucket" "text",
    "product_id" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "guest_id" "text"
);

ALTER TABLE "public"."upgrade_events" OWNER TO "postgres";

COMMENT ON COLUMN "public"."upgrade_events"."guest_id" IS 'Random per-browser id of a guest on actioneditor.com; null for account events.';

ALTER TABLE "public"."upgrade_events" ALTER COLUMN "id" ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME "public"."upgrade_events_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE IF NOT EXISTS "public"."upkeep_runs" (
    "name" "text" NOT NULL,
    "started_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "finished_at" timestamp with time zone,
    "note" "text"
);

ALTER TABLE "public"."upkeep_runs" OWNER TO "postgres";

COMMENT ON TABLE "public"."upkeep_runs" IS 'When each timed upkeep job last started (lib/fleet/scheduled-upkeep.ts). One row per job; a process claims a run by moving started_at forward.';

CREATE TABLE IF NOT EXISTS "public"."upload_link_usage" (
    "jti" "uuid" NOT NULL,
    "user_id" "text" NOT NULL,
    "purpose" "text" DEFAULT 'upload'::"text" NOT NULL,
    "pipeline_id" "text",
    "project_id" "text",
    "folder_id" "text",
    "max_files" integer NOT NULL,
    "max_total_bytes" bigint NOT NULL,
    "files_used" integer DEFAULT 0 NOT NULL,
    "bytes_used" bigint DEFAULT 0 NOT NULL,
    "session_id" "text",
    "bound_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "expires_at" timestamp with time zone NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "last_used_at" timestamp with time zone,
    CONSTRAINT "upload_link_usage_max_files_check" CHECK (("max_files" > 0)),
    CONSTRAINT "upload_link_usage_max_total_bytes_check" CHECK (("max_total_bytes" > 0))
);

ALTER TABLE "public"."upload_link_usage" OWNER TO "postgres";

COMMENT ON TABLE "public"."upload_link_usage" IS 'Per-link budget for hosted upload links: file/byte caps copied from the signed token, bytes spent, and the single session bound to it. Service-role only; RLS deny-all for anon/authenticated.';

CREATE TABLE IF NOT EXISTS "public"."upload_post_accounts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "upload_post_username" "text" NOT NULL,
    "uses_own_key" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "upload_post_api_key_encrypted" "text",
    "jwt_access_url" "text",
    "jwt_expires_at" timestamp with time zone
);

ALTER TABLE "public"."upload_post_accounts" OWNER TO "postgres";

COMMENT ON TABLE "public"."upload_post_accounts" IS 'Upload-Post profiles; each maps to one Upload-Post username for social linking';

COMMENT ON COLUMN "public"."upload_post_accounts"."upload_post_username" IS 'Unique identifier sent to Upload-Post API (e.g. extensible_user_<uuid>)';

COMMENT ON COLUMN "public"."upload_post_accounts"."uses_own_key" IS 'BYOK: use user-provided Upload-Post API key for this account';

COMMENT ON COLUMN "public"."upload_post_accounts"."upload_post_api_key_encrypted" IS 'BYOK: user-provided Upload-Post API key (plain for now; TODO encrypt)';

COMMENT ON COLUMN "public"."upload_post_accounts"."jwt_access_url" IS 'Cached JWT access URL for connect flow (valid 48h)';

COMMENT ON COLUMN "public"."upload_post_accounts"."jwt_expires_at" IS 'When the cached JWT expires';

CREATE TABLE IF NOT EXISTS "public"."user_ai_preferences" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "llm_backend" "text" DEFAULT 'wllama'::"text" NOT NULL,
    "llm_model_id" "text" DEFAULT 'gemma3-270m-it'::"text" NOT NULL,
    "llm_custom_gguf_url" "text",
    "stt_model_id" "text" DEFAULT 'whisper-tiny-en'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."user_ai_preferences" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."user_avatars" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "subject_kind" "text" DEFAULT 'ai'::"text" NOT NULL,
    "source_images" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "generation_prompts" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "platforms" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "voice_id" "text",
    "voice_sample_urls" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "model_url" "text",
    "talking_style" "text" DEFAULT 'auto'::"text" NOT NULL,
    "appearance_description" "text",
    "interests" "text",
    "bio" "text",
    CONSTRAINT "user_avatars_subject_kind_check" CHECK (("subject_kind" = ANY (ARRAY['ai'::"text", 'human'::"text"]))),
    CONSTRAINT "user_avatars_talking_style_check" CHECK (("talking_style" = ANY (ARRAY['auto'::"text", 'photo'::"text", 'stylized'::"text"])))
);

ALTER TABLE "public"."user_avatars" OWNER TO "postgres";

COMMENT ON TABLE "public"."user_avatars" IS 'User-owned AI/human avatar records. Service-role only; RLS deny-all for anon/authenticated.';

COMMENT ON COLUMN "public"."user_avatars"."talking_style" IS 'Talking overlay: auto classifies from the start still; photo|stylized force the blend.';

COMMENT ON COLUMN "public"."user_avatars"."appearance_description" IS 'Physique/appearance prose used to condition generated end-anchor stills. Derived once from the avatar still via the vision model, or set by hand. Intentionally descriptive ("a very heavy woman with a large protruding belly"), not relational ("same body size as the reference").';

COMMENT ON COLUMN "public"."user_avatars"."interests" IS 'Freeform interests, sports, and activities. Seeds Auto look prompts. Null on older rows.';

COMMENT ON COLUMN "public"."user_avatars"."bio" IS 'Short bio. Fallback narration when a pipeline has no talking points. Null on older rows.';

CREATE TABLE IF NOT EXISTS "public"."user_entitlements" (
    "user_id" "uuid" NOT NULL,
    "features" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "permanent_features" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "max_storage_bytes" bigint NOT NULL,
    "max_hosted_social_accounts" integer,
    "storage_pool_owner_id" "uuid",
    "source_product_ids" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "grace_tier" "text",
    "grace_until" timestamp with time zone,
    "uploads_blocked" boolean DEFAULT false NOT NULL,
    "trial_eligible" boolean DEFAULT true NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "grace_reason" "text",
    "legacy_product_ids" "text"[] DEFAULT '{}'::"text"[] NOT NULL
);

ALTER TABLE "public"."user_entitlements" OWNER TO "postgres";

COMMENT ON TABLE "public"."user_entitlements" IS 'Merged plan grants per user: features, storage cap, hosted social cap, grace window.';

COMMENT ON COLUMN "public"."user_entitlements"."legacy_product_ids" IS 'Product ids an account held when Whop was switched off (2026-10-31), granted as long as they are listed. Copied from whop_frozen_product_ids.';

CREATE TABLE IF NOT EXISTS "public"."user_interviews" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "name" "text" DEFAULT 'Untitled interview'::"text" NOT NULL,
    "setup" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "args" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "result" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "video_url" "text",
    "captions_url" "text",
    "last_job_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "versions" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "job_status" "text" DEFAULT 'done'::"text" NOT NULL
);

ALTER TABLE "public"."user_interviews" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."user_llm_key_uses" (
    "user_id" "uuid" NOT NULL,
    "uses" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."user_llm_key_uses" OWNER TO "postgres";

COMMENT ON TABLE "public"."user_llm_key_uses" IS 'Which kinds of work (AI Director, clip ideas, writing, SVG graphics) use a person''s own key. Service role only.';

CREATE TABLE IF NOT EXISTS "public"."user_llm_keys" (
    "user_id" "uuid" NOT NULL,
    "provider" "text" NOT NULL,
    "ciphertext" "text" NOT NULL,
    "hint" "text",
    "meta" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "status" "text" DEFAULT 'ok'::"text" NOT NULL,
    "last_error" "text",
    "last_verified_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "user_llm_keys_status_check" CHECK (("status" = ANY (ARRAY['ok'::"text", 'refused'::"text"])))
);

ALTER TABLE "public"."user_llm_keys" OWNER TO "postgres";

COMMENT ON TABLE "public"."user_llm_keys" IS 'A person''s own language-model keys (Claude, OpenAI, Gemini), sealed. One row per account and provider. Service role only.';

CREATE TABLE IF NOT EXISTS "public"."user_objects" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "photos" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "videos" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "model_url" "text",
    "generation_prompts" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "platform_name" "text",
    "platform_url" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "price" numeric,
    "sales_description" "text"
);

ALTER TABLE "public"."user_objects" OWNER TO "postgres";

COMMENT ON TABLE "public"."user_objects" IS 'User-owned product/prop records. Service-role only; RLS deny-all for anon/authenticated.';

COMMENT ON COLUMN "public"."user_objects"."price" IS 'Optional product price. Null when this object is not sold.';

COMMENT ON COLUMN "public"."user_objects"."sales_description" IS 'Optional product sales copy.';

CREATE TABLE IF NOT EXISTS "public"."user_places" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "address" "text",
    "city" "text",
    "latitude" double precision,
    "longitude" double precision,
    "scenes" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "indoor" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "description" "text",
    "videos" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "linked_rooms" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL
);

ALTER TABLE "public"."user_places" OWNER TO "postgres";

COMMENT ON TABLE "public"."user_places" IS 'A promotable place: address, cached coordinates, and scene stills. Access is service-role only.';

COMMENT ON COLUMN "public"."user_places"."linked_rooms" IS '3D set rooms linked to this place, each { setId, roomId }.';

CREATE TABLE IF NOT EXISTS "public"."user_provider_credentials" (
    "user_id" "uuid" NOT NULL,
    "provider" "text" NOT NULL,
    "ciphertext" "text" NOT NULL,
    "hint" "text" DEFAULT ''::"text" NOT NULL,
    "account" "jsonb",
    "status" "text" DEFAULT 'ok'::"text" NOT NULL,
    "last_error" "text",
    "last_verified_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "connection" "text" DEFAULT ''::"text" NOT NULL,
    "is_default" boolean DEFAULT false NOT NULL,
    CONSTRAINT "user_provider_credentials_status_check" CHECK (("status" = ANY (ARRAY['ok'::"text", 'needs_reconnect'::"text"])))
);

ALTER TABLE "public"."user_provider_credentials" OWNER TO "postgres";

COMMENT ON TABLE "public"."user_provider_credentials" IS 'A person''s own keys for third-party accounts (HeyGen, Higgsfield, fRedirect), encrypted. One per account, provider and connection. Service role only.';

COMMENT ON COLUMN "public"."user_provider_credentials"."connection" IS 'Which of an account''s connections to one provider this is: '''' for the ordinary one; for fRedirect, a copy''s origin.';

COMMENT ON COLUMN "public"."user_provider_credentials"."is_default" IS 'The connection used when a request names none (only one per account and provider is set).';

CREATE TABLE IF NOT EXISTS "public"."user_sets" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "cover_url" "text",
    "rooms" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "placements" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "walker_avatar_id" "uuid",
    "start_room_id" "text",
    "tour_enabled" boolean DEFAULT false NOT NULL,
    "generating_room_ids" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."user_sets" OWNER TO "postgres";

COMMENT ON TABLE "public"."user_sets" IS 'User-owned 3D set (linked cuboid rooms). Service-role only; RLS deny-all.';

CREATE TABLE IF NOT EXISTS "public"."user_social_connections" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "platform" "text" NOT NULL,
    "ghl_account_id" "text" NOT NULL,
    "display_name" "text",
    "account_type" "text",
    "avatar_url" "text",
    "meta" "jsonb",
    "ghl_location_id" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "profile_url" "text",
    "origin_id" "text" DEFAULT ''::"text",
    "publisher" "text" DEFAULT 'highlevel'::"text" NOT NULL,
    "external_account_id" "text",
    "external_workspace_id" "text",
    "hosting" "text" DEFAULT 'hosted'::"text" NOT NULL,
    "publisher_connection_id" "uuid",
    "status" "text" DEFAULT 'ok'::"text" NOT NULL,
    CONSTRAINT "user_social_connections_hosting_check" CHECK (("hosting" = ANY (ARRAY['hosted'::"text", 'own'::"text"]))),
    CONSTRAINT "user_social_connections_status_check" CHECK (("status" = ANY (ARRAY['ok'::"text", 'needs_reconnect'::"text"])))
);

ALTER TABLE "public"."user_social_connections" OWNER TO "postgres";

COMMENT ON COLUMN "public"."user_social_connections"."publisher" IS 'The publisher plugin that holds this account (integrations/<id>): highlevel, upload-post. ''none'' for an account verified by a code, which nothing can post to. No check: the registry in lib/posting is the list.';

COMMENT ON COLUMN "public"."user_social_connections"."external_workspace_id" IS 'The publisher''s workspace the account sits in: a HighLevel location, an Upload-Post profile.';

COMMENT ON COLUMN "public"."user_social_connections"."hosting" IS 'hosted: on this install''s workspace at the publisher (counts against the plan''s per-platform limit). own: in the person''s own account at the publisher (never counted, posts on any plan).';

CREATE TABLE IF NOT EXISTS "public"."user_storylines" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" DEFAULT 'Untitled storyline'::"text" NOT NULL,
    "layout" "text" DEFAULT 'shared_scene'::"text" NOT NULL,
    "selected_avatars" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "selected_objects" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "forked_from_storyline_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "user_storylines_layout_check" CHECK (("layout" = ANY (ARRAY['alternate'::"text", 'shared_scene'::"text"])))
);

ALTER TABLE "public"."user_storylines" OWNER TO "postgres";

COMMENT ON TABLE "public"."user_storylines" IS 'Account-owned AI content storylines (scene order + stills). Service-role only; RLS deny-all.';

CREATE TABLE IF NOT EXISTS "public"."user_tool_servers" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "label" "text" NOT NULL,
    "url" "text" NOT NULL,
    "auth_kind" "text" NOT NULL,
    "header_name" "text",
    "ciphertext" "text",
    "hint" "text" DEFAULT ''::"text" NOT NULL,
    "status" "text" DEFAULT 'ok'::"text" NOT NULL,
    "last_error" "text",
    "last_verified_at" timestamp with time zone,
    "server_info" "jsonb",
    "oauth_state_hash" "text",
    "oauth_started_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "user_tool_servers_auth_kind_check" CHECK (("auth_kind" = ANY (ARRAY['none'::"text", 'bearer'::"text", 'header'::"text", 'oauth'::"text"]))),
    CONSTRAINT "user_tool_servers_status_check" CHECK (("status" = ANY (ARRAY['ok'::"text", 'needs_reconnect'::"text", 'pending'::"text"])))
);

ALTER TABLE "public"."user_tool_servers" OWNER TO "postgres";

COMMENT ON TABLE "public"."user_tool_servers" IS 'A person''s own remote MCP servers (tool servers), with the secret or OAuth tokens encrypted. Used only for that account''s own calls. Service role only.';

CREATE TABLE IF NOT EXISTS "public"."users" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "email" "text" NOT NULL,
    "name" "text",
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "shotstack_api_key_encrypted" "text",
    "max_upload_post_accounts" integer DEFAULT 0,
    "has_upgraded" boolean DEFAULT false NOT NULL,
    "max_storage_bytes" bigint DEFAULT 524288000 NOT NULL,
    "preferred_storage" "text" DEFAULT 'ghl'::"text" NOT NULL,
    "preferred_ghl_location_id" "text",
    "ghl_shared_folder_id" "text",
    "ghl_folder_resolving_until" timestamp with time zone,
    "shared_ghl_ledger_synced_at" timestamp with time zone,
    "auth_user_id" "uuid",
    "email_opt_in" boolean,
    "ghl_contact_id" "text",
    "ghl_shared_folder_checked_at" timestamp with time zone,
    "ghl_shared_folder_copies" "text"[],
    "library_id" "uuid",
    "theme_mode" "text",
    "text_size" "text",
    "output_destination" "jsonb",
    "input_destination" "jsonb",
    "sessions_valid_after" timestamp with time zone,
    CONSTRAINT "users_preferred_storage_check" CHECK (("preferred_storage" = ANY (ARRAY['auto'::"text", 'ghl'::"text", 'supabase'::"text"]))),
    CONSTRAINT "users_text_size_check" CHECK (("text_size" = ANY (ARRAY['normal'::"text", 'large'::"text", 'larger'::"text"]))),
    CONSTRAINT "users_theme_mode_check" CHECK (("theme_mode" = ANY (ARRAY['light'::"text", 'dark'::"text"])))
);

ALTER TABLE "public"."users" OWNER TO "postgres";

COMMENT ON COLUMN "public"."users"."shotstack_api_key_encrypted" IS 'BYOK: encrypted ShotStack API key; null = use managed key';

COMMENT ON COLUMN "public"."users"."max_upload_post_accounts" IS 'Max Upload-Post / social profiles. 0 = disabled (free, trial, AppSumo). null = no create cap (paid). 1+ = hard cap.';

COMMENT ON COLUMN "public"."users"."has_upgraded" IS 'Whether user has upgraded (e.g. via Whop payment)';

COMMENT ON COLUMN "public"."users"."max_storage_bytes" IS 'Max bytes of post-media storage the user can consume across owned projects. Updated by syncUserEntitlements. Free tier and AppSumo-only = 500 MiB; paid Whop tiers = 10 GiB.';

COMMENT ON COLUMN "public"."users"."preferred_storage" IS 'Where uploads land by default: ghl (My Files / HighLevel, including the shared per-user folder), supabase, or auto.';

COMMENT ON COLUMN "public"."users"."preferred_ghl_location_id" IS 'Chosen GHL locationId for uploads originating outside an active GHL Custom Page session.';

COMMENT ON COLUMN "public"."users"."ghl_shared_folder_id" IS 'Cached GHL per-user root folder id in the shared location; avoids re-scanning the shared location root (up to ~20 paginated GHL calls) on every browse/upload.';

COMMENT ON COLUMN "public"."users"."ghl_folder_resolving_until" IS 'Short compare-and-set lease that serializes the first uncached GHL folder resolution for a user across concurrent serverless invocations.';

COMMENT ON COLUMN "public"."users"."auth_user_id" IS 'Supabase Auth user id for accounts that signed in without Whop.';

COMMENT ON COLUMN "public"."users"."email_opt_in" IS 'Newsletter consent given at sign-up or in Settings (BeeHiiv).';

COMMENT ON COLUMN "public"."users"."ghl_contact_id" IS 'Contact id on the shared HighLevel location mirroring this account.';

COMMENT ON COLUMN "public"."users"."output_destination" IS 'Where what this account makes (renders, exports, generated images, captions) is written when it is the person''s own storage (a storage_connections row and a location inside it). Null: account storage, per preferred_storage.';

COMMENT ON COLUMN "public"."users"."input_destination" IS 'Where this account''s uploads (My Files, editor uploads) are written when it is the person''s own storage (a storage_connections row and a location inside it); My Files then browses it. Null: account storage.';

COMMENT ON COLUMN "public"."users"."sessions_valid_after" IS 'Session cookies signed before this time are refused (sign out everywhere, password change). Null: never revoked.';

CREATE TABLE IF NOT EXISTS "public"."video_generation_prompts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "prompt" "text" NOT NULL,
    "kind" "text",
    "seed" bigint,
    "ratio" "text",
    "duration_seconds" numeric,
    "output_url" "text",
    "ran_on" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "video_generation_prompts_kind_check" CHECK ((("kind" IS NULL) OR ("kind" = ANY (ARRAY['scene'::"text", 'i2v'::"text", 't2v'::"text", 'talking'::"text"])))),
    CONSTRAINT "video_generation_prompts_prompt_check" CHECK ((("char_length"("btrim"("prompt")) > 0) AND ("char_length"("prompt") <= 4000))),
    CONSTRAINT "video_generation_prompts_ran_on_check" CHECK ((("ran_on" IS NULL) OR ("ran_on" = ANY (ARRAY['huggingface'::"text", 'machine'::"text", 'local'::"text"])))),
    CONSTRAINT "video_generation_prompts_seed_check" CHECK ((("seed" IS NULL) OR (("seed" >= 1) AND ("seed" <= '4294967295'::bigint))))
);

ALTER TABLE "public"."video_generation_prompts" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."viral_analyses" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "viral_reference_id" "uuid" NOT NULL,
    "format_id" "text",
    "hook_type" "text",
    "structure_json" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "visual_summary" "text",
    "transcript_text" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."viral_analyses" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."viral_formats" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "scope" "public"."viral_scope" NOT NULL,
    "platform" "text" NOT NULL,
    "window_days" integer NOT NULL,
    "format_id" "text" NOT NULL,
    "share" double precision DEFAULT 0 NOT NULL,
    "median_velocity" double precision,
    "ad_rate" double precision,
    "rising" boolean DEFAULT false NOT NULL,
    "fading" boolean DEFAULT false NOT NULL,
    "rolled_up_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."viral_formats" OWNER TO "postgres";

CREATE TABLE IF NOT EXISTS "public"."viral_references" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "platform" "text" NOT NULL,
    "canonical_url" "text" NOT NULL,
    "embed_id" "text",
    "published_at" timestamp with time zone,
    "views" bigint,
    "comments" bigint,
    "last_stats_at" timestamp with time zone,
    "velocity" double precision,
    "caption" "text",
    "thumbnail_url" "text",
    "is_ad" boolean DEFAULT false NOT NULL,
    "ad_library_id" "text",
    "scope" "public"."viral_scope" DEFAULT 'overall'::"public"."viral_scope" NOT NULL,
    "niche_tags" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "window_7d" boolean DEFAULT true NOT NULL,
    "window_30d" boolean DEFAULT true NOT NULL,
    "format_id" "text",
    "seeded_by_topic_id" "uuid",
    "discovered_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."viral_references" OWNER TO "postgres";

COMMENT ON TABLE "public"."viral_references" IS 'Currently-viral video metadata + embed ids. No media blobs.';

CREATE TABLE IF NOT EXISTS "public"."worker_instances" (
    "instance_id" "text" NOT NULL,
    "last_seen_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "bg_confirmed" boolean DEFAULT false NOT NULL,
    "last_grant_at" timestamp with time zone,
    "contexts" integer DEFAULT 0 NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "provider" "text" DEFAULT 'salad'::"text" NOT NULL,
    "provider_order_id" "text",
    "provider_server_id" "text",
    "status" "text" DEFAULT 'ready'::"text" NOT NULL,
    "enabled" boolean DEFAULT true NOT NULL,
    "control_url" "text",
    "control_token" "text",
    "max_contexts" integer DEFAULT 1 NOT NULL,
    "gpu_mode" "text" DEFAULT 'idle'::"text" NOT NULL,
    "gpu_model" "text",
    "gpu_arch" "text",
    "gpu_count" integer,
    "vram_gb" numeric,
    "cpu_cores" integer,
    "ram_gb" numeric,
    "cpu_model" "text",
    "cuda_version" "text",
    "country_code" "text",
    "net_up_mbps" numeric,
    "net_down_mbps" numeric,
    "provider_reliability" numeric,
    "price_usd_per_hour" numeric,
    "price_native_per_day" numeric,
    "currency" "text",
    "rented_at" timestamp with time zone,
    "expire_at" timestamp with time zone,
    "terminate_after" timestamp with time zone,
    "retire_at" timestamp with time zone,
    "last_ready_at" timestamp with time zone,
    "commissioned_at" timestamp with time zone,
    "commission_seconds" integer,
    "jobs_completed" integer DEFAULT 0 NOT NULL,
    "image_tag" "text",
    "app_version" "text",
    "spot" boolean DEFAULT false NOT NULL,
    "notes" "text",
    "livestream_mode" "text" DEFAULT 'off'::"text" NOT NULL,
    "dedicated_user_id" "uuid",
    "dedicated_at" timestamp with time zone,
    "llm_allowed" boolean DEFAULT true NOT NULL,
    "drain_tick_ms" integer,
    "drain_slow_step" "text",
    "drain_slow_ms" integer,
    "image_family" "text",
    "llm_tier" "text",
    "driver_version" "text",
    "ssh_password" "text",
    "ssh_host" "text",
    "ssh_port" integer,
    "held_lanes" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "lane_failures" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    CONSTRAINT "worker_instances_gpu_mode_check" CHECK (("gpu_mode" = ANY (ARRAY['chrome'::"text", 'comfy'::"text", 'llm'::"text", 'idle'::"text"]))),
    CONSTRAINT "worker_instances_livestream_mode_check" CHECK (("livestream_mode" = ANY (ARRAY['off'::"text", 'playlist'::"text", 'live'::"text"]))),
    CONSTRAINT "worker_instances_provider_check" CHECK (("provider" = ANY (ARRAY['clore'::"text", 'salad'::"text", 'manual'::"text", 'own_gpu'::"text", 'runpod'::"text", 'hf_space'::"text", 'modal'::"text"]))),
    CONSTRAINT "worker_instances_status_check" CHECK (("status" = ANY (ARRAY['provisioning'::"text", 'warming'::"text", 'ready'::"text", 'degraded'::"text", 'draining'::"text", 'unhealthy'::"text", 'terminated'::"text"])))
);

ALTER TABLE "public"."worker_instances" OWNER TO "postgres";

COMMENT ON TABLE "public"."worker_instances" IS 'Heartbeat + reserve coordination for SaladCloud render workers. Written server-side via /api/worker/pending with the service role.';

COMMENT ON COLUMN "public"."worker_instances"."control_token" IS 'Per-machine control token. Null falls back to SALAD_CONTROL_TOKEN. Distinct so one revoke is not fleet-wide.';

COMMENT ON COLUMN "public"."worker_instances"."gpu_mode" IS 'chrome | comfy | idle. Chrome XOR ComfyUI — never both. Comfy holds the GPU with contexts=0.';

COMMENT ON COLUMN "public"."worker_instances"."expire_at" IS 'rented_at + host MRL hours. MRL is a maximum rental length, not a minimum commitment.';

COMMENT ON COLUMN "public"."worker_instances"."livestream_mode" IS 'off | playlist | live. Playlist is CPU copy ingest (box stays in the render pool). Live holds Chrome+GPU like comfy.';

COMMENT ON COLUMN "public"."worker_instances"."dedicated_user_id" IS 'Internal users.id of the Dedicated AI Machine purchaser. Null = shared pool.';

COMMENT ON COLUMN "public"."worker_instances"."dedicated_at" IS 'When this box was assigned to dedicated_user_id.';

COMMENT ON COLUMN "public"."worker_instances"."llm_allowed" IS 'False: Chrome, Comfy, and vision are allowed. Never pin language mode.';

COMMENT ON COLUMN "public"."worker_instances"."drain_tick_ms" IS 'Wall time of the last finished drain tick on the box, in ms.';

COMMENT ON COLUMN "public"."worker_instances"."drain_slow_step" IS 'The slowest step of that tick (pending, interactive, page-jobs, sidecar-jobs, ...).';

COMMENT ON COLUMN "public"."worker_instances"."drain_slow_ms" IS 'How long that slowest step took, in ms.';

COMMENT ON COLUMN "public"."worker_instances"."image_family" IS 'ai-image-video | browser-editor | vision | transcribe; from the box heartbeat (lib/fleet/image-family.ts)';

COMMENT ON COLUMN "public"."worker_instances"."llm_tier" IS 'qwen9b | qwen4b | gemma270m on a browser-editor box; null elsewhere';

COMMENT ON COLUMN "public"."worker_instances"."ssh_password" IS 'Clore create_order ssh_password; service role only';

COMMENT ON COLUMN "public"."worker_instances"."held_lanes" IS 'Lanes this machine is not given: [{lane, reason, jobId, tool, at}] (lib/fleet/lane-holds.ts).';

COMMENT ON COLUMN "public"."worker_instances"."lane_failures" IS 'Failed jobs in a row per lane, reset by a finished one: {lane: count} (lib/fleet/lane-holds.ts).';

CREATE TABLE IF NOT EXISTS "public"."worker_user_assignments" (
    "user_id" "text" NOT NULL,
    "instance_id" "text" NOT NULL,
    "assigned_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "last_served_at" timestamp with time zone,
    "jobs_served_this_turn" integer DEFAULT 0 NOT NULL,
    "occupying" boolean DEFAULT false NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "job_class" "text" DEFAULT 'chrome_interactive'::"text" NOT NULL,
    CONSTRAINT "worker_user_assignments_job_class_check" CHECK (("job_class" = ANY (ARRAY['chrome_interactive'::"text", 'comfy_interactive'::"text", 'llm_interactive'::"text", 'chrome_background'::"text"])))
);

ALTER TABLE "public"."worker_user_assignments" OWNER TO "postgres";

COMMENT ON TABLE "public"."worker_user_assignments" IS 'Live occupancy lease per (user, job_class). occupying=true is one box per class; Chrome and Comfy do not share a row.';

COMMENT ON COLUMN "public"."worker_user_assignments"."job_class" IS 'Scheduler class. A user may occupy one box per class.';

CREATE TABLE IF NOT EXISTS "public"."youtube_categories" (
    "id" smallint NOT NULL,
    "category" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE "public"."youtube_categories" OWNER TO "postgres";

COMMENT ON TABLE "public"."youtube_categories" IS 'YouTube video category_id values with English labels';

CREATE TABLE IF NOT EXISTS "public"."youtube_countries" (
    "code" "text" NOT NULL,
    "country_name" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "youtube_countries_code_check" CHECK ((("char_length"("code") = 2) AND ("code" = "upper"("code"))))
);

ALTER TABLE "public"."youtube_countries" OWNER TO "postgres";

COMMENT ON TABLE "public"."youtube_countries" IS 'ISO 3166-1 alpha-2 codes supported for YouTube country targeting; country_name optional for display';

ALTER TABLE ONLY "public"."access_claims"
    ADD CONSTRAINT "access_claims_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."access_code_batches"
    ADD CONSTRAINT "access_code_batches_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."access_code_uses"
    ADD CONSTRAINT "access_code_uses_pkey" PRIMARY KEY ("code_id", "user_id");

ALTER TABLE ONLY "public"."access_codes"
    ADD CONSTRAINT "access_codes_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."access_codes"
    ADD CONSTRAINT "access_codes_product_id_code_key" UNIQUE ("product_id", "code");

ALTER TABLE ONLY "public"."access_grants"
    ADD CONSTRAINT "access_grants_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."access_grants"
    ADD CONSTRAINT "access_grants_user_id_product_id_key" UNIQUE ("user_id", "product_id");

ALTER TABLE ONLY "public"."access_products"
    ADD CONSTRAINT "access_products_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."affiliate_link_pages"
    ADD CONSTRAINT "affiliate_link_pages_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."affiliate_links"
    ADD CONSTRAINT "affiliate_links_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."agent_jobs"
    ADD CONSTRAINT "agent_jobs_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."agent_jobs"
    ADD CONSTRAINT "agent_jobs_provider_external_id_key" UNIQUE ("provider", "external_id");

ALTER TABLE ONLY "public"."ai_director_chat_shares"
    ADD CONSTRAINT "ai_director_chat_shares_pkey" PRIMARY KEY ("chat_id", "user_id");

ALTER TABLE ONLY "public"."ai_director_chats"
    ADD CONSTRAINT "ai_director_chats_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."api_keys"
    ADD CONSTRAINT "api_keys_key_hash_key" UNIQUE ("key_hash");

ALTER TABLE ONLY "public"."api_keys"
    ADD CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."avatar_clips"
    ADD CONSTRAINT "avatar_clips_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."avatar_content_posts"
    ADD CONSTRAINT "avatar_content_posts_clip_id_social_connection_id_key" UNIQUE ("clip_id", "social_connection_id");

ALTER TABLE ONLY "public"."avatar_content_posts"
    ADD CONSTRAINT "avatar_content_posts_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."avatar_generation_segments"
    ADD CONSTRAINT "avatar_generation_segments_generation_id_sort_order_version_key" UNIQUE ("generation_id", "sort_order", "version");

ALTER TABLE ONLY "public"."avatar_generation_segments"
    ADD CONSTRAINT "avatar_generation_segments_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."avatar_generations"
    ADD CONSTRAINT "avatar_generations_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."avatar_invites"
    ADD CONSTRAINT "avatar_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."avatar_invites"
    ADD CONSTRAINT "avatar_invites_token_key" UNIQUE ("token");

ALTER TABLE ONLY "public"."avatar_shares"
    ADD CONSTRAINT "avatar_shares_avatar_id_user_id_key" UNIQUE ("avatar_id", "user_id");

ALTER TABLE ONLY "public"."avatar_shares"
    ADD CONSTRAINT "avatar_shares_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."bcp47_language_tags"
    ADD CONSTRAINT "bcp47_language_tags_pkey" PRIMARY KEY ("tag");

ALTER TABLE ONLY "public"."browser_ai_device_ceiling"
    ADD CONSTRAINT "browser_ai_device_ceiling_pkey" PRIMARY KEY ("device_id");

ALTER TABLE ONLY "public"."browser_ai_telemetry"
    ADD CONSTRAINT "browser_ai_telemetry_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."clip_links"
    ADD CONSTRAINT "clip_links_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."cloned_voice_invites"
    ADD CONSTRAINT "cloned_voice_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."cloned_voice_invites"
    ADD CONSTRAINT "cloned_voice_invites_token_key" UNIQUE ("token");

ALTER TABLE ONLY "public"."cloned_voice_shares"
    ADD CONSTRAINT "cloned_voice_shares_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."cloned_voice_shares"
    ADD CONSTRAINT "cloned_voice_shares_voice_id_user_id_key" UNIQUE ("voice_id", "user_id");

ALTER TABLE ONLY "public"."cloud_credit_spends"
    ADD CONSTRAINT "cloud_credit_spends_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."cloud_credit_spends"
    ADD CONSTRAINT "cloud_credit_spends_user_id_bucket_ref_id_key" UNIQUE ("user_id", "bucket", "ref_id");

ALTER TABLE ONLY "public"."community_bans"
    ADD CONSTRAINT "community_bans_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."community_bans"
    ADD CONSTRAINT "community_bans_user_id_board_id_key" UNIQUE NULLS NOT DISTINCT ("user_id", "board_id");

ALTER TABLE ONLY "public"."community_boards"
    ADD CONSTRAINT "community_boards_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."community_email_optouts"
    ADD CONSTRAINT "community_email_optouts_pkey" PRIMARY KEY ("user_id");

ALTER TABLE ONLY "public"."community_posts"
    ADD CONSTRAINT "community_posts_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."community_reports"
    ADD CONSTRAINT "community_reports_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."community_reports"
    ADD CONSTRAINT "community_reports_post_id_reporter_id_key" UNIQUE ("post_id", "reporter_id");

ALTER TABLE ONLY "public"."community_threads"
    ADD CONSTRAINT "community_threads_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."compute_connections"
    ADD CONSTRAINT "compute_connections_pkey" PRIMARY KEY ("user_id", "provider");

ALTER TABLE ONLY "public"."device_ai_preferences"
    ADD CONSTRAINT "device_ai_preferences_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."device_ai_preferences"
    ADD CONSTRAINT "device_ai_preferences_user_id_device_id_key" UNIQUE ("user_id", "device_id");

ALTER TABLE ONLY "public"."device_sessions"
    ADD CONSTRAINT "device_sessions_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."editor_sessions"
    ADD CONSTRAINT "editor_sessions_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."entitlement_comps"
    ADD CONSTRAINT "entitlement_comps_pkey" PRIMARY KEY ("email");

ALTER TABLE ONLY "public"."external_media_transcripts"
    ADD CONSTRAINT "external_media_transcripts_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."external_media_transcripts"
    ADD CONSTRAINT "external_media_transcripts_provider_provider_file_id_key" UNIQUE ("provider", "provider_file_id");

ALTER TABLE ONLY "public"."firstpromoter_events"
    ADD CONSTRAINT "firstpromoter_events_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."fleet_agent_lock"
    ADD CONSTRAINT "fleet_agent_lock_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."fleet_agent_schedules"
    ADD CONSTRAINT "fleet_agent_schedules_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."fleet_demand_samples"
    ADD CONSTRAINT "fleet_demand_samples_pkey" PRIMARY KEY ("bucket_start");

ALTER TABLE ONLY "public"."fleet_hardware_perf"
    ADD CONSTRAINT "fleet_hardware_perf_pkey" PRIMARY KEY ("shape_key", "tool");

ALTER TABLE ONLY "public"."fleet_job_samples"
    ADD CONSTRAINT "fleet_job_samples_pkey" PRIMARY KEY ("job_id");

ALTER TABLE ONLY "public"."fleet_machine_minutes"
    ADD CONSTRAINT "fleet_machine_minutes_pkey" PRIMARY KEY ("instance_id", "bucket_start");

ALTER TABLE ONLY "public"."fleet_status"
    ADD CONSTRAINT "fleet_status_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."following_accounts"
    ADD CONSTRAINT "following_accounts_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."following_addresses"
    ADD CONSTRAINT "following_addresses_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."following_emails"
    ADD CONSTRAINT "following_emails_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."following_notes"
    ADD CONSTRAINT "following_notes_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."following_phones"
    ADD CONSTRAINT "following_phones_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."following"
    ADD CONSTRAINT "following_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."following_wallets"
    ADD CONSTRAINT "following_wallets_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_connection_keys"
    ADD CONSTRAINT "ghl_connection_keys_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_connection_users"
    ADD CONSTRAINT "ghl_connection_users_connection_id_user_id_key" UNIQUE ("connection_id", "user_id");

ALTER TABLE ONLY "public"."ghl_connection_users"
    ADD CONSTRAINT "ghl_connection_users_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_connections"
    ADD CONSTRAINT "ghl_connections_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_external_auth_codes"
    ADD CONSTRAINT "ghl_external_auth_codes_pkey" PRIMARY KEY ("code");

ALTER TABLE ONLY "public"."ghl_external_auth_refresh_tokens"
    ADD CONSTRAINT "ghl_external_auth_refresh_tokens_pkey" PRIMARY KEY ("token");

ALTER TABLE ONLY "public"."ghl_locations"
    ADD CONSTRAINT "ghl_locations_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_referrals"
    ADD CONSTRAINT "ghl_referrals_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_referrals"
    ADD CONSTRAINT "ghl_referrals_referral_key_key" UNIQUE ("referral_key");

ALTER TABLE ONLY "public"."ghl_scheduled_posts"
    ADD CONSTRAINT "ghl_scheduled_posts_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_subaccount_users"
    ADD CONSTRAINT "ghl_subaccount_users_company_id_location_id_user_id_hl_user_key" UNIQUE ("company_id", "location_id", "user_id", "hl_user_id");

ALTER TABLE ONLY "public"."ghl_subaccount_users"
    ADD CONSTRAINT "ghl_subaccount_users_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_workflow_backends"
    ADD CONSTRAINT "ghl_workflow_backends_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_workflow_limits"
    ADD CONSTRAINT "ghl_workflow_limits_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_workflow_runs"
    ADD CONSTRAINT "ghl_workflow_runs_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_workflow_subscriptions"
    ADD CONSTRAINT "ghl_workflow_subscriptions_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ghl_workflow_subscriptions"
    ADD CONSTRAINT "ghl_workflow_subscriptions_subscription_id_key" UNIQUE ("subscription_id");

ALTER TABLE ONLY "public"."ghl_workflow_sweeps"
    ADD CONSTRAINT "ghl_workflow_sweeps_pkey" PRIMARY KEY ("source");

ALTER TABLE ONLY "public"."gpu_machine_connections"
    ADD CONSTRAINT "gpu_machine_connections_pkey" PRIMARY KEY ("user_id");

ALTER TABLE ONLY "public"."handles"
    ADD CONSTRAINT "handles_pkey" PRIMARY KEY ("handle");

ALTER TABLE ONLY "public"."help_facts"
    ADD CONSTRAINT "help_facts_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."holiday_types"
    ADD CONSTRAINT "holiday_types_pkey" PRIMARY KEY ("code");

ALTER TABLE ONLY "public"."holidays"
    ADD CONSTRAINT "holidays_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."host_apps"
    ADD CONSTRAINT "host_apps_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."host_connections"
    ADD CONSTRAINT "host_connections_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."host_launch_nonces"
    ADD CONSTRAINT "host_launch_nonces_pkey" PRIMARY KEY ("jti");

ALTER TABLE ONLY "public"."host_usage"
    ADD CONSTRAINT "host_usage_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."host_users"
    ADD CONSTRAINT "host_users_pkey" PRIMARY KEY ("connection_id", "host_user_id");

ALTER TABLE ONLY "public"."image_generation_prompts"
    ADD CONSTRAINT "image_generation_prompts_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."industries"
    ADD CONSTRAINT "industries_name_key" UNIQUE ("name");

ALTER TABLE ONLY "public"."industries"
    ADD CONSTRAINT "industries_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."inspiration_libraries"
    ADD CONSTRAINT "inspiration_libraries_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."inspiration_library_invites"
    ADD CONSTRAINT "inspiration_library_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."inspiration_library_invites"
    ADD CONSTRAINT "inspiration_library_invites_token_key" UNIQUE ("token");

ALTER TABLE ONLY "public"."inspiration_library_items"
    ADD CONSTRAINT "inspiration_library_items_library_id_kind_canonical_url_key" UNIQUE ("library_id", "kind", "canonical_url");

ALTER TABLE ONLY "public"."inspiration_library_items"
    ADD CONSTRAINT "inspiration_library_items_library_id_kind_platform_handle_key" UNIQUE ("library_id", "kind", "platform", "handle");

ALTER TABLE ONLY "public"."inspiration_library_items"
    ADD CONSTRAINT "inspiration_library_items_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."inspiration_library_shares"
    ADD CONSTRAINT "inspiration_library_shares_library_id_user_id_key" UNIQUE ("library_id", "user_id");

ALTER TABLE ONLY "public"."inspiration_library_shares"
    ADD CONSTRAINT "inspiration_library_shares_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."integration_settings"
    ADD CONSTRAINT "integration_settings_pkey" PRIMARY KEY ("name");

ALTER TABLE ONLY "public"."learn_clients"
    ADD CONSTRAINT "learn_clients_pkey" PRIMARY KEY ("remote", "redirect_uri");

ALTER TABLE ONLY "public"."learn_links"
    ADD CONSTRAINT "learn_links_pkey" PRIMARY KEY ("user_id", "remote");

ALTER TABLE ONLY "public"."library_folders"
    ADD CONSTRAINT "library_folders_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."library_items"
    ADD CONSTRAINT "library_items_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."lifetime_licenses"
    ADD CONSTRAINT "lifetime_licenses_pkey" PRIMARY KEY ("source", "external_key");

ALTER TABLE ONLY "public"."livestream_playlist_items"
    ADD CONSTRAINT "livestream_playlist_items_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."livestream_playlists"
    ADD CONSTRAINT "livestream_playlists_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."livestream_user_state"
    ADD CONSTRAINT "livestream_user_state_pkey" PRIMARY KEY ("user_id");

ALTER TABLE ONLY "public"."machine_capabilities"
    ADD CONSTRAINT "machine_capabilities_pkey" PRIMARY KEY ("instance_id", "feature");

ALTER TABLE ONLY "public"."marketing_events"
    ADD CONSTRAINT "marketing_events_pkey" PRIMARY KEY ("provider", "event_id");

ALTER TABLE ONLY "public"."marketing_subscriptions"
    ADD CONSTRAINT "marketing_subscriptions_pkey" PRIMARY KEY ("user_id", "provider");

ALTER TABLE ONLY "public"."mcp_job_llm_answers"
    ADD CONSTRAINT "mcp_job_llm_answers_pkey" PRIMARY KEY ("job_id", "key_hash");

ALTER TABLE ONLY "public"."mcp_job_results"
    ADD CONSTRAINT "mcp_job_results_pkey" PRIMARY KEY ("id");

ALTER TABLE "public"."mcp_jobs"
    ADD CONSTRAINT "mcp_jobs_pin_kind_check" CHECK ((("pin_kind" IS NULL) OR ("pin_kind" = ANY (ARRAY['hard'::"text", 'soft'::"text"])))) NOT VALID;

ALTER TABLE ONLY "public"."mcp_jobs"
    ADD CONSTRAINT "mcp_jobs_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."mcp_tool_calls"
    ADD CONSTRAINT "mcp_tool_calls_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."media_audit_log"
    ADD CONSTRAINT "media_audit_log_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."media_files"
    ADD CONSTRAINT "media_files_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."media_files"
    ADD CONSTRAINT "media_files_provider_source_id_file_id_key" UNIQUE ("provider", "source_id", "file_id");

ALTER TABLE ONLY "public"."media_invites"
    ADD CONSTRAINT "media_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."media_invites"
    ADD CONSTRAINT "media_invites_token_key" UNIQUE ("token");

ALTER TABLE ONLY "public"."media_provenance"
    ADD CONSTRAINT "media_provenance_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."media_shares"
    ADD CONSTRAINT "media_shares_file_id_user_id_key" UNIQUE ("file_id", "user_id");

ALTER TABLE ONLY "public"."media_shares"
    ADD CONSTRAINT "media_shares_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."monetization_options"
    ADD CONSTRAINT "monetization_options_name_key" UNIQUE ("name");

ALTER TABLE ONLY "public"."monetization_options"
    ADD CONSTRAINT "monetization_options_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."monetization_options"
    ADD CONSTRAINT "monetization_options_slug_key" UNIQUE ("slug");

ALTER TABLE ONLY "public"."niche_pattern_cards"
    ADD CONSTRAINT "niche_pattern_cards_niche_platform_window_days_key" UNIQUE ("niche", "platform", "window_days");

ALTER TABLE ONLY "public"."niche_pattern_cards"
    ADD CONSTRAINT "niche_pattern_cards_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."oauth_clients"
    ADD CONSTRAINT "oauth_clients_pkey" PRIMARY KEY ("client_id");

ALTER TABLE ONLY "public"."oauth_codes"
    ADD CONSTRAINT "oauth_codes_pkey" PRIMARY KEY ("code_hash");

ALTER TABLE ONLY "public"."oauth_tokens"
    ADD CONSTRAINT "oauth_tokens_access_hash_key" UNIQUE ("access_hash");

ALTER TABLE ONLY "public"."oauth_tokens"
    ADD CONSTRAINT "oauth_tokens_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."oauth_tokens"
    ADD CONSTRAINT "oauth_tokens_refresh_hash_key" UNIQUE ("refresh_hash");

ALTER TABLE ONLY "public"."object_invites"
    ADD CONSTRAINT "object_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."object_invites"
    ADD CONSTRAINT "object_invites_token_key" UNIQUE ("token");

ALTER TABLE ONLY "public"."object_shares"
    ADD CONSTRAINT "object_shares_object_id_user_id_key" UNIQUE ("object_id", "user_id");

ALTER TABLE ONLY "public"."object_shares"
    ADD CONSTRAINT "object_shares_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."own_cloud_connections"
    ADD CONSTRAINT "own_cloud_connections_pkey" PRIMARY KEY ("user_id", "host");

ALTER TABLE ONLY "public"."page_counts"
    ADD CONSTRAINT "page_counts_pkey" PRIMARY KEY ("page_id", "block_id", "kind", "day");

ALTER TABLE ONLY "public"."page_entries"
    ADD CONSTRAINT "page_entries_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."page_kinds"
    ADD CONSTRAINT "page_kinds_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."page_reports"
    ADD CONSTRAINT "page_reports_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."pages"
    ADD CONSTRAINT "pages_kind_slug_language" UNIQUE ("kind", "slug", "language");

ALTER TABLE ONLY "public"."pages"
    ADD CONSTRAINT "pages_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."payment_events"
    ADD CONSTRAINT "payment_events_pkey" PRIMARY KEY ("event_id");

ALTER TABLE ONLY "public"."payment_orders"
    ADD CONSTRAINT "payment_orders_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."payment_subscriptions"
    ADD CONSTRAINT "payment_subscriptions_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."pipeline_avatar_calendars"
    ADD CONSTRAINT "pipeline_avatar_calendars_pipeline_id_avatar_id_day_key" UNIQUE ("pipeline_id", "avatar_id", "day");

ALTER TABLE ONLY "public"."pipeline_avatar_calendars"
    ADD CONSTRAINT "pipeline_avatar_calendars_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."pipeline_configs"
    ADD CONSTRAINT "pipeline_configs_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."pipeline_invites"
    ADD CONSTRAINT "pipeline_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."pipeline_invites"
    ADD CONSTRAINT "pipeline_invites_token_key" UNIQUE ("token");

ALTER TABLE ONLY "public"."pipeline_queue"
    ADD CONSTRAINT "pipeline_queue_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."pipeline_rss_feeds"
    ADD CONSTRAINT "pipeline_rss_feeds_pipeline_id_url_key" UNIQUE ("pipeline_id", "url");

ALTER TABLE ONLY "public"."pipeline_rss_feeds"
    ADD CONSTRAINT "pipeline_rss_feeds_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."pipeline_rss_items"
    ADD CONSTRAINT "pipeline_rss_items_feed_id_guid_key" UNIQUE ("feed_id", "guid");

ALTER TABLE ONLY "public"."pipeline_rss_items"
    ADD CONSTRAINT "pipeline_rss_items_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."pipeline_shares"
    ADD CONSTRAINT "pipeline_shares_pipeline_id_user_id_key" UNIQUE ("pipeline_id", "user_id");

ALTER TABLE ONLY "public"."pipeline_shares"
    ADD CONSTRAINT "pipeline_shares_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."pipeline_website_pages"
    ADD CONSTRAINT "pipeline_website_pages_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."pipeline_website_pages"
    ADD CONSTRAINT "pipeline_website_pages_source_id_url_key" UNIQUE ("source_id", "url");

ALTER TABLE ONLY "public"."pipeline_website_sources"
    ADD CONSTRAINT "pipeline_website_sources_pipeline_id_url_key" UNIQUE ("pipeline_id", "url");

ALTER TABLE ONLY "public"."pipeline_website_sources"
    ADD CONSTRAINT "pipeline_website_sources_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."platforms"
    ADD CONSTRAINT "platforms_name_key" UNIQUE ("name");

ALTER TABLE ONLY "public"."platforms"
    ADD CONSTRAINT "platforms_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."platforms"
    ADD CONSTRAINT "platforms_slug_key" UNIQUE ("slug");

ALTER TABLE ONLY "public"."posting_rules"
    ADD CONSTRAINT "posting_rules_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."product_lab_item_documents"
    ADD CONSTRAINT "product_lab_item_documents_pkey" PRIMARY KEY ("item_id");

ALTER TABLE ONLY "public"."product_lab_offer_invites"
    ADD CONSTRAINT "product_lab_offer_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."product_lab_offer_invites"
    ADD CONSTRAINT "product_lab_offer_invites_token_key" UNIQUE ("token");

ALTER TABLE ONLY "public"."product_lab_offer_shares"
    ADD CONSTRAINT "product_lab_offer_shares_offer_id_user_id_key" UNIQUE ("offer_id", "user_id");

ALTER TABLE ONLY "public"."product_lab_offer_shares"
    ADD CONSTRAINT "product_lab_offer_shares_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."product_lab_offers"
    ADD CONSTRAINT "product_lab_offers_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."product_lab_stack_items"
    ADD CONSTRAINT "product_lab_stack_items_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."provider_file_index"
    ADD CONSTRAINT "provider_file_index_pkey" PRIMARY KEY ("user_id", "provider", "location_id", "file_id");

ALTER TABLE ONLY "public"."provider_file_walks"
    ADD CONSTRAINT "provider_file_walks_pkey" PRIMARY KEY ("user_id", "provider", "location_id");

ALTER TABLE ONLY "public"."provider_folder_listings"
    ADD CONSTRAINT "provider_folder_listings_pkey" PRIMARY KEY ("user_id", "provider", "location_id", "folder_id");

ALTER TABLE ONLY "public"."provider_usage"
    ADD CONSTRAINT "provider_usage_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."publish_receipts"
    ADD CONSTRAINT "publish_receipts_idempotency_key_key" UNIQUE ("idempotency_key");

ALTER TABLE ONLY "public"."publish_receipts"
    ADD CONSTRAINT "publish_receipts_legacy_ghl_scheduled_post_id_key" UNIQUE ("legacy_ghl_scheduled_post_id");

ALTER TABLE ONLY "public"."publish_receipts"
    ADD CONSTRAINT "publish_receipts_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."publisher_connections"
    ADD CONSTRAINT "publisher_connections_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."publisher_connections"
    ADD CONSTRAINT "publisher_connections_user_id_publisher_account_id_key" UNIQUE ("user_id", "publisher", "account_id");

ALTER TABLE ONLY "public"."referral_buyers"
    ADD CONSTRAINT "referral_buyers_pkey" PRIMARY KEY ("user_id");

ALTER TABLE ONLY "public"."referral_codes"
    ADD CONSTRAINT "referral_codes_code_key" UNIQUE ("code");

ALTER TABLE ONLY "public"."referral_codes"
    ADD CONSTRAINT "referral_codes_pkey" PRIMARY KEY ("user_id");

ALTER TABLE ONLY "public"."referrals"
    ADD CONSTRAINT "referrals_pkey" PRIMARY KEY ("order_id");

ALTER TABLE ONLY "public"."scheduled_tool_calls"
    ADD CONSTRAINT "scheduled_tool_calls_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."set_invites"
    ADD CONSTRAINT "set_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."set_invites"
    ADD CONSTRAINT "set_invites_token_key" UNIQUE ("token");

ALTER TABLE ONLY "public"."set_shares"
    ADD CONSTRAINT "set_shares_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."set_shares"
    ADD CONSTRAINT "set_shares_set_id_user_id_key" UNIQUE ("set_id", "user_id");

ALTER TABLE ONLY "public"."share_links"
    ADD CONSTRAINT "share_links_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."share_links"
    ADD CONSTRAINT "share_links_user_id_url_key" UNIQUE ("user_id", "url");

ALTER TABLE ONLY "public"."shared_items"
    ADD CONSTRAINT "shared_items_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."shared_items"
    ADD CONSTRAINT "shared_items_source_item_id_key" UNIQUE ("source", "item_id");

ALTER TABLE ONLY "public"."shared_sources"
    ADD CONSTRAINT "shared_sources_pkey" PRIMARY KEY ("source");

ALTER TABLE ONLY "public"."shotstack_renders"
    ADD CONSTRAINT "shotstack_renders_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."shotstack_templates"
    ADD CONSTRAINT "shotstack_templates_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."site_plugin_versions"
    ADD CONSTRAINT "site_plugin_versions_pkey" PRIMARY KEY ("plugin_id", "version");

ALTER TABLE ONLY "public"."site_plugins"
    ADD CONSTRAINT "site_plugins_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."site_settings"
    ADD CONSTRAINT "site_settings_pkey" PRIMARY KEY ("key");

ALTER TABLE ONLY "public"."social_boards"
    ADD CONSTRAINT "social_boards_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."social_connection_shares"
    ADD CONSTRAINT "social_connection_shares_connection_id_user_id_key" UNIQUE ("connection_id", "user_id");

ALTER TABLE ONLY "public"."social_connection_shares"
    ADD CONSTRAINT "social_connection_shares_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_appearance_embeddings"
    ADD CONSTRAINT "source_appearance_embeddings_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_card_builds"
    ADD CONSTRAINT "source_card_builds_pkey" PRIMARY KEY ("provider", "provider_file_id");

ALTER TABLE ONLY "public"."source_card_signposts"
    ADD CONSTRAINT "source_card_signposts_pkey" PRIMARY KEY ("card_id", "kind", "key");

ALTER TABLE ONLY "public"."source_cards"
    ADD CONSTRAINT "source_cards_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_character_matches"
    ADD CONSTRAINT "source_character_matches_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_entity_tags"
    ADD CONSTRAINT "source_entity_tags_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_face_embeddings"
    ADD CONSTRAINT "source_face_embeddings_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_file_aliases"
    ADD CONSTRAINT "source_file_aliases_pkey" PRIMARY KEY ("provider", "provider_file_id");

ALTER TABLE ONLY "public"."source_files"
    ADD CONSTRAINT "source_files_pkey" PRIMARY KEY ("canonical_id");

ALTER TABLE ONLY "public"."source_moments"
    ADD CONSTRAINT "source_moments_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_moments"
    ADD CONSTRAINT "source_moments_provider_provider_file_id_t_sec_model_kind_key" UNIQUE ("provider", "provider_file_id", "t_sec", "model", "kind");

ALTER TABLE ONLY "public"."source_object_file_matches"
    ADD CONSTRAINT "source_object_file_matches_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_object_tags"
    ADD CONSTRAINT "source_object_tags_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_person_links"
    ADD CONSTRAINT "source_person_links_pkey" PRIMARY KEY ("user_id", "avatar_id", "key");

ALTER TABLE ONLY "public"."source_record_marks"
    ADD CONSTRAINT "source_record_marks_pkey" PRIMARY KEY ("provider", "provider_file_id");

ALTER TABLE ONLY "public"."source_segment_embeddings"
    ADD CONSTRAINT "source_segment_embeddings_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_segment_index"
    ADD CONSTRAINT "source_segment_index_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_segment_index"
    ADD CONSTRAINT "source_segment_index_provider_provider_file_id_key" UNIQUE ("provider", "provider_file_id");

ALTER TABLE ONLY "public"."source_speaker_parts"
    ADD CONSTRAINT "source_speaker_parts_pkey" PRIMARY KEY ("provider", "provider_file_id", "kind", "idx");

ALTER TABLE ONLY "public"."source_speaker_turns"
    ADD CONSTRAINT "source_speaker_turns_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_speakers"
    ADD CONSTRAINT "source_speakers_pkey" PRIMARY KEY ("provider", "provider_file_id", "voice");

ALTER TABLE ONLY "public"."source_text_regions"
    ADD CONSTRAINT "source_text_regions_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_user_groups"
    ADD CONSTRAINT "source_user_groups_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_vision_index"
    ADD CONSTRAINT "source_vision_index_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."source_vision_index"
    ADD CONSTRAINT "source_vision_index_provider_provider_file_id_key" UNIQUE ("provider", "provider_file_id");

ALTER TABLE ONLY "public"."storage_connections"
    ADD CONSTRAINT "storage_connections_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."storage_connections"
    ADD CONSTRAINT "storage_connections_user_id_provider_account_id_key" UNIQUE ("user_id", "provider", "account_id");

ALTER TABLE ONLY "public"."storage_copy_claims"
    ADD CONSTRAINT "storage_copy_claims_pkey" PRIMARY KEY ("user_id", "copied_from_url");

ALTER TABLE ONLY "public"."storage_objects"
    ADD CONSTRAINT "storage_objects_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."storyline_invites"
    ADD CONSTRAINT "storyline_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."storyline_invites"
    ADD CONSTRAINT "storyline_invites_token_key" UNIQUE ("token");

ALTER TABLE ONLY "public"."storyline_outputs"
    ADD CONSTRAINT "storyline_outputs_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."storyline_pipeline_links"
    ADD CONSTRAINT "storyline_pipeline_links_pkey" PRIMARY KEY ("storyline_id", "pipeline_id");

ALTER TABLE ONLY "public"."storyline_scenes"
    ADD CONSTRAINT "storyline_scenes_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."storyline_scenes"
    ADD CONSTRAINT "storyline_scenes_storyline_id_sort_order_key" UNIQUE ("storyline_id", "sort_order");

ALTER TABLE ONLY "public"."storyline_shares"
    ADD CONSTRAINT "storyline_shares_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."storyline_shares"
    ADD CONSTRAINT "storyline_shares_storyline_id_user_id_key" UNIQUE ("storyline_id", "user_id");

ALTER TABLE ONLY "public"."support_messages"
    ADD CONSTRAINT "support_messages_ghl_message_id_key" UNIQUE ("ghl_message_id");

ALTER TABLE ONLY "public"."support_messages"
    ADD CONSTRAINT "support_messages_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."support_threads"
    ADD CONSTRAINT "support_threads_pkey" PRIMARY KEY ("user_id");

ALTER TABLE ONLY "public"."team_invites"
    ADD CONSTRAINT "team_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."team_invites"
    ADD CONSTRAINT "team_invites_token_key" UNIQUE ("token");

ALTER TABLE ONLY "public"."team_members"
    ADD CONSTRAINT "team_members_pkey" PRIMARY KEY ("team_id", "user_id");

ALTER TABLE ONLY "public"."teams"
    ADD CONSTRAINT "teams_owner_user_id_key" UNIQUE ("owner_user_id");

ALTER TABLE ONLY "public"."teams"
    ADD CONSTRAINT "teams_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."template_component_kinds"
    ADD CONSTRAINT "template_component_kinds_pkey" PRIMARY KEY ("slug");

ALTER TABLE ONLY "public"."template_components"
    ADD CONSTRAINT "template_components_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."template_packs"
    ADD CONSTRAINT "template_packs_pkey" PRIMARY KEY ("id", "version");

ALTER TABLE ONLY "public"."training_courses"
    ADD CONSTRAINT "training_courses_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."training_lessons"
    ADD CONSTRAINT "training_lessons_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."training_progress"
    ADD CONSTRAINT "training_progress_pkey" PRIMARY KEY ("user_id", "lesson_id");

ALTER TABLE ONLY "public"."transcribe_chunks"
    ADD CONSTRAINT "transcribe_chunks_pkey" PRIMARY KEY ("target_table", "target_key", "chunk_index");

ALTER TABLE ONLY "public"."transcript_user_edits"
    ADD CONSTRAINT "transcript_user_edits_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."transcript_user_edits"
    ADD CONSTRAINT "transcript_user_edits_user_id_source_type_source_id_key" UNIQUE ("user_id", "source_type", "source_id");

ALTER TABLE ONLY "public"."trend_topics"
    ADD CONSTRAINT "trend_topics_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."trend_topics"
    ADD CONSTRAINT "trend_topics_source_query_region_window_hours_key" UNIQUE ("source", "query", "region", "window_hours");

ALTER TABLE ONLY "public"."trial_claims"
    ADD CONSTRAINT "trial_claims_pkey" PRIMARY KEY ("user_id");

ALTER TABLE ONLY "public"."trial_credit_limits"
    ADD CONSTRAINT "trial_credit_limits_pkey" PRIMARY KEY ("bucket");

ALTER TABLE ONLY "public"."trial_credit_usage"
    ADD CONSTRAINT "trial_credit_usage_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."trial_credit_usage"
    ADD CONSTRAINT "trial_credit_usage_user_id_bucket_ref_id_key" UNIQUE ("user_id", "bucket", "ref_id");

ALTER TABLE ONLY "public"."trial_pool_limits"
    ADD CONSTRAINT "trial_pool_limits_pkey" PRIMARY KEY ("pool");

ALTER TABLE ONLY "public"."tts_cloned_voices"
    ADD CONSTRAINT "tts_cloned_voices_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."upgrade_events"
    ADD CONSTRAINT "upgrade_events_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."upkeep_runs"
    ADD CONSTRAINT "upkeep_runs_pkey" PRIMARY KEY ("name");

ALTER TABLE ONLY "public"."upload_link_usage"
    ADD CONSTRAINT "upload_link_usage_pkey" PRIMARY KEY ("jti");

ALTER TABLE ONLY "public"."upload_post_accounts"
    ADD CONSTRAINT "upload_post_accounts_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."upload_post_accounts"
    ADD CONSTRAINT "upload_post_accounts_upload_post_username_key" UNIQUE ("upload_post_username");

ALTER TABLE ONLY "public"."user_ai_preferences"
    ADD CONSTRAINT "user_ai_preferences_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."user_ai_preferences"
    ADD CONSTRAINT "user_ai_preferences_user_id_key" UNIQUE ("user_id");

ALTER TABLE ONLY "public"."user_avatars"
    ADD CONSTRAINT "user_avatars_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."user_entitlements"
    ADD CONSTRAINT "user_entitlements_pkey" PRIMARY KEY ("user_id");

ALTER TABLE ONLY "public"."user_interviews"
    ADD CONSTRAINT "user_interviews_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."user_llm_key_uses"
    ADD CONSTRAINT "user_llm_key_uses_pkey" PRIMARY KEY ("user_id");

ALTER TABLE ONLY "public"."user_llm_keys"
    ADD CONSTRAINT "user_llm_keys_pkey" PRIMARY KEY ("user_id", "provider");

ALTER TABLE ONLY "public"."user_objects"
    ADD CONSTRAINT "user_objects_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."user_places"
    ADD CONSTRAINT "user_places_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."user_provider_credentials"
    ADD CONSTRAINT "user_provider_credentials_pkey" PRIMARY KEY ("user_id", "provider", "connection");

ALTER TABLE ONLY "public"."user_sets"
    ADD CONSTRAINT "user_sets_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."user_social_connections"
    ADD CONSTRAINT "user_social_connections_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."user_social_connections"
    ADD CONSTRAINT "user_social_connections_user_platform_account_origin_key" UNIQUE ("user_id", "platform", "ghl_account_id", "origin_id");

ALTER TABLE ONLY "public"."user_storylines"
    ADD CONSTRAINT "user_storylines_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."user_tool_servers"
    ADD CONSTRAINT "user_tool_servers_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."user_tool_servers"
    ADD CONSTRAINT "user_tool_servers_user_id_url_key" UNIQUE ("user_id", "url");

ALTER TABLE ONLY "public"."users"
    ADD CONSTRAINT "users_email_key" UNIQUE ("email");

ALTER TABLE ONLY "public"."users"
    ADD CONSTRAINT "users_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."video_generation_prompts"
    ADD CONSTRAINT "video_generation_prompts_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."viral_analyses"
    ADD CONSTRAINT "viral_analyses_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."viral_analyses"
    ADD CONSTRAINT "viral_analyses_viral_reference_id_key" UNIQUE ("viral_reference_id");

ALTER TABLE ONLY "public"."viral_formats"
    ADD CONSTRAINT "viral_formats_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."viral_formats"
    ADD CONSTRAINT "viral_formats_scope_platform_window_days_format_id_key" UNIQUE ("scope", "platform", "window_days", "format_id");

ALTER TABLE ONLY "public"."viral_references"
    ADD CONSTRAINT "viral_references_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."viral_references"
    ADD CONSTRAINT "viral_references_platform_canonical_url_key" UNIQUE ("platform", "canonical_url");

ALTER TABLE ONLY "public"."worker_instances"
    ADD CONSTRAINT "worker_instances_pkey" PRIMARY KEY ("instance_id");

ALTER TABLE ONLY "public"."worker_user_assignments"
    ADD CONSTRAINT "worker_user_assignments_pkey" PRIMARY KEY ("user_id", "job_class");

ALTER TABLE ONLY "public"."youtube_categories"
    ADD CONSTRAINT "youtube_categories_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."youtube_countries"
    ADD CONSTRAINT "youtube_countries_pkey" PRIMARY KEY ("code");

CREATE UNIQUE INDEX "access_claims_one_open" ON "public"."access_claims" USING "btree" ("product_id", "user_id") WHERE ("status" <> 'rejected'::"text");

CREATE UNIQUE INDEX "access_claims_one_order" ON "public"."access_claims" USING "btree" ("product_id", "order_key") WHERE (("order_key" IS NOT NULL) AND ("status" <> 'rejected'::"text"));

CREATE INDEX "access_claims_status" ON "public"."access_claims" USING "btree" ("status", "created_at");

CREATE INDEX "access_claims_user" ON "public"."access_claims" USING "btree" ("user_id", "product_id");

CREATE INDEX "access_code_batches_product" ON "public"."access_code_batches" USING "btree" ("product_id", "created_at" DESC);

CREATE INDEX "access_code_uses_user" ON "public"."access_code_uses" USING "btree" ("user_id");

CREATE INDEX "access_codes_batch" ON "public"."access_codes" USING "btree" ("batch_id");

CREATE INDEX "access_grants_user" ON "public"."access_grants" USING "btree" ("user_id");

CREATE UNIQUE INDEX "access_products_link_name" ON "public"."access_products" USING "btree" ("link_name") WHERE ("link_name" IS NOT NULL);

CREATE INDEX "access_products_position" ON "public"."access_products" USING "btree" ("position");

CREATE INDEX "affiliate_link_pages_link_idx" ON "public"."affiliate_link_pages" USING "btree" ("affiliate_link_id", "position");

CREATE INDEX "affiliate_links_owner_idx" ON "public"."affiliate_links" USING "btree" ("owner_user_id", "created_at" DESC);

CREATE INDEX "agent_jobs_wallet_created_idx" ON "public"."agent_jobs" USING "btree" ("wallet", "created_at" DESC);

CREATE INDEX "agent_jobs_wallet_provider_env_created_idx" ON "public"."agent_jobs" USING "btree" ("wallet", "provider", "env", "created_at" DESC);

CREATE INDEX "ai_director_chat_shares_user_idx" ON "public"."ai_director_chat_shares" USING "btree" ("user_id");

CREATE INDEX "ai_director_chats_owner_user_idx" ON "public"."ai_director_chats" USING "btree" ("owner_user_id");

CREATE INDEX "ai_director_chats_pipeline_idx" ON "public"."ai_director_chats" USING "btree" ("pipeline_id");

CREATE INDEX "ai_director_chats_template_idx" ON "public"."ai_director_chats" USING "btree" ("template_id");

CREATE INDEX "avatar_clips_avatar_idx" ON "public"."avatar_clips" USING "btree" ("avatar_id");

CREATE INDEX "avatar_clips_url_idx" ON "public"."avatar_clips" USING "btree" ("url");

CREATE INDEX "avatar_content_posts_clip_idx" ON "public"."avatar_content_posts" USING "btree" ("clip_id");

CREATE INDEX "avatar_content_posts_connection_idx" ON "public"."avatar_content_posts" USING "btree" ("social_connection_id");

CREATE INDEX "avatar_generation_segments_gen_idx" ON "public"."avatar_generation_segments" USING "btree" ("generation_id");

CREATE INDEX "avatar_generation_segments_scene_idx" ON "public"."avatar_generation_segments" USING "btree" ("storyline_scene_id");

CREATE INDEX "avatar_generations_pipeline_idx" ON "public"."avatar_generations" USING "btree" ("pipeline_id");

CREATE INDEX "avatar_generations_storyline_idx" ON "public"."avatar_generations" USING "btree" ("storyline_id", "created_at" DESC);

CREATE INDEX "avatar_generations_user_idx" ON "public"."avatar_generations" USING "btree" ("user_id");

CREATE INDEX "avatar_invites_active_idx" ON "public"."avatar_invites" USING "btree" ("avatar_id") WHERE (("revoked_at" IS NULL) AND ("used_at" IS NULL));

CREATE INDEX "avatar_invites_avatar_idx" ON "public"."avatar_invites" USING "btree" ("avatar_id");

CREATE INDEX "avatar_invites_email_idx" ON "public"."avatar_invites" USING "btree" ("lower"("email")) WHERE ("email" IS NOT NULL);

CREATE INDEX "avatar_shares_avatar_idx" ON "public"."avatar_shares" USING "btree" ("avatar_id");

CREATE INDEX "avatar_shares_user_idx" ON "public"."avatar_shares" USING "btree" ("user_id");

CREATE INDEX "browser_ai_device_ceiling_group_idx" ON "public"."browser_ai_device_ceiling" USING "btree" ("device_group");

CREATE INDEX "browser_ai_telemetry_device_idx" ON "public"."browser_ai_telemetry" USING "btree" ("device_id", "event_at" DESC);

CREATE INDEX "browser_ai_telemetry_group_idx" ON "public"."browser_ai_telemetry" USING "btree" ("device_group", "event_type", "event_at" DESC);

CREATE INDEX "browser_ai_telemetry_session_idx" ON "public"."browser_ai_telemetry" USING "btree" ("session_id");

CREATE INDEX "clip_links_a_file_idx" ON "public"."clip_links" USING "btree" ("a_provider", "a_file_id");

CREATE INDEX "clip_links_b_file_idx" ON "public"."clip_links" USING "btree" ("b_provider", "b_file_id");

CREATE UNIQUE INDEX "clip_links_pair_kind_subject_owner_key" ON "public"."clip_links" USING "btree" ("a_provider", "a_file_id", "a_t0_ms", "a_t1_ms", "b_provider", "b_file_id", "b_t0_ms", "b_t1_ms", "kind", "subject", "owner_id");

CREATE INDEX "cloned_voice_invites_active_idx" ON "public"."cloned_voice_invites" USING "btree" ("voice_id") WHERE (("revoked_at" IS NULL) AND ("used_at" IS NULL));

CREATE INDEX "cloned_voice_invites_email_idx" ON "public"."cloned_voice_invites" USING "btree" ("lower"("email")) WHERE ("email" IS NOT NULL);

CREATE INDEX "cloned_voice_invites_voice_idx" ON "public"."cloned_voice_invites" USING "btree" ("voice_id");

CREATE INDEX "cloned_voice_shares_user_idx" ON "public"."cloned_voice_shares" USING "btree" ("user_id");

CREATE INDEX "cloned_voice_shares_voice_idx" ON "public"."cloned_voice_shares" USING "btree" ("voice_id");

CREATE INDEX "cloud_credit_spends_user" ON "public"."cloud_credit_spends" USING "btree" ("user_id");

CREATE INDEX "community_boards_position" ON "public"."community_boards" USING "btree" ("position");

CREATE INDEX "community_posts_author" ON "public"."community_posts" USING "btree" ("author_id", "created_at" DESC);

CREATE INDEX "community_posts_pending" ON "public"."community_posts" USING "btree" ("created_at") WHERE ("status" = 'pending'::"text");

CREATE INDEX "community_posts_search" ON "public"."community_posts" USING "gin" ("search");

CREATE INDEX "community_posts_thread" ON "public"."community_posts" USING "btree" ("thread_id", "created_at");

CREATE INDEX "community_reports_open" ON "public"."community_reports" USING "btree" ("created_at") WHERE ("resolved_at" IS NULL);

CREATE INDEX "community_threads_board_activity" ON "public"."community_threads" USING "btree" ("board_id", "last_post_at" DESC);

CREATE INDEX "community_threads_board_new" ON "public"."community_threads" USING "btree" ("board_id", "created_at" DESC);

CREATE INDEX "community_threads_search" ON "public"."community_threads" USING "gin" ("search");

CREATE INDEX "editor_sessions_user_recent_idx" ON "public"."editor_sessions" USING "btree" ("user_id", "last_edit_at" DESC) WHERE ("status" <> 'closed'::"text");

CREATE INDEX "editor_sessions_user_status_idx" ON "public"."editor_sessions" USING "btree" ("user_id", "status");

CREATE UNIQUE INDEX "editor_sessions_user_template_uidx" ON "public"."editor_sessions" USING "btree" ("user_id", "template_id") WHERE (("status" <> 'closed'::"text") AND ("template_id" IS NOT NULL));

CREATE INDEX "firstpromoter_events_email_idx" ON "public"."firstpromoter_events" USING "btree" ("email") WHERE ("email" IS NOT NULL);

CREATE UNIQUE INDEX "firstpromoter_events_event_id_uidx" ON "public"."firstpromoter_events" USING "btree" ("event_id") WHERE ("event_id" IS NOT NULL);

CREATE INDEX "firstpromoter_events_referral_idx" ON "public"."firstpromoter_events" USING "btree" ("referral_key", "occurred_at" DESC);

CREATE INDEX "following_accounts_deleted_idx" ON "public"."following_accounts" USING "btree" ("deleted");

CREATE INDEX "following_accounts_following_id_idx" ON "public"."following_accounts" USING "btree" ("following_id");

CREATE INDEX "following_addresses_deleted_idx" ON "public"."following_addresses" USING "btree" ("deleted");

CREATE INDEX "following_addresses_following_id_idx" ON "public"."following_addresses" USING "btree" ("following_id");

CREATE INDEX "following_deleted_idx" ON "public"."following" USING "btree" ("deleted");

CREATE INDEX "following_emails_deleted_idx" ON "public"."following_emails" USING "btree" ("deleted");

CREATE INDEX "following_emails_following_id_idx" ON "public"."following_emails" USING "btree" ("following_id");

CREATE INDEX "following_notes_deleted_idx" ON "public"."following_notes" USING "btree" ("deleted");

CREATE INDEX "following_notes_following_id_idx" ON "public"."following_notes" USING "btree" ("following_id");

CREATE INDEX "following_phones_deleted_idx" ON "public"."following_phones" USING "btree" ("deleted");

CREATE INDEX "following_phones_following_id_idx" ON "public"."following_phones" USING "btree" ("following_id");

CREATE INDEX "following_user_id_idx" ON "public"."following" USING "btree" ("user_id");

CREATE INDEX "following_wallets_deleted_idx" ON "public"."following_wallets" USING "btree" ("deleted");

CREATE INDEX "following_wallets_following_id_idx" ON "public"."following_wallets" USING "btree" ("following_id");

CREATE INDEX "ghl_connection_keys_hash_idx" ON "public"."ghl_connection_keys" USING "btree" ("key_hash") WHERE ("is_active" = true);

CREATE INDEX "ghl_connection_keys_user_id_idx" ON "public"."ghl_connection_keys" USING "btree" ("user_id");

CREATE INDEX "ghl_connection_users_conn_idx" ON "public"."ghl_connection_users" USING "btree" ("connection_id");

CREATE INDEX "ghl_connection_users_user_idx" ON "public"."ghl_connection_users" USING "btree" ("user_id");

CREATE INDEX "ghl_connections_company_id_idx" ON "public"."ghl_connections" USING "btree" ("company_id");

CREATE UNIQUE INDEX "ghl_connections_company_id_uniq" ON "public"."ghl_connections" USING "btree" ("company_id");

CREATE INDEX "ghl_connections_user_id_idx" ON "public"."ghl_connections" USING "btree" ("user_id");

CREATE INDEX "ghl_locations_location_id_idx" ON "public"."ghl_locations" USING "btree" ("location_id");

CREATE UNIQUE INDEX "ghl_locations_location_id_uniq" ON "public"."ghl_locations" USING "btree" ("location_id");

CREATE INDEX "ghl_locations_token_expires_idx" ON "public"."ghl_locations" USING "btree" ("token_expires_at") WHERE ("is_active" = true);

CREATE INDEX "ghl_locations_user_id_idx" ON "public"."ghl_locations" USING "btree" ("user_id");

CREATE INDEX "ghl_referrals_dunning_idx" ON "public"."ghl_referrals" USING "btree" ("is_placeholder", "subscription_status", "welcome_sent_at");

CREATE INDEX "ghl_referrals_email_idx" ON "public"."ghl_referrals" USING "btree" ("email") WHERE ("email" IS NOT NULL);

CREATE INDEX "ghl_referrals_status_idx" ON "public"."ghl_referrals" USING "btree" ("subscription_status");

CREATE INDEX "ghl_referrals_user_idx" ON "public"."ghl_referrals" USING "btree" ("user_id") WHERE ("user_id" IS NOT NULL);

CREATE INDEX "ghl_scheduled_posts_due_idx" ON "public"."ghl_scheduled_posts" USING "btree" ("status", "scheduled_for") WHERE ("status" = 'pending'::"text");

CREATE INDEX "ghl_scheduled_posts_location_idx" ON "public"."ghl_scheduled_posts" USING "btree" ("ghl_location_id");

CREATE INDEX "ghl_scheduled_posts_pipeline_queue_idx" ON "public"."ghl_scheduled_posts" USING "btree" ("pipeline_queue_id") WHERE ("pipeline_queue_id" IS NOT NULL);

CREATE INDEX "ghl_scheduled_posts_user_idx" ON "public"."ghl_scheduled_posts" USING "btree" ("user_id");

CREATE INDEX "ghl_subaccount_users_company" ON "public"."ghl_subaccount_users" USING "btree" ("company_id", "user_id") WHERE ("company_id" <> ''::"text");

CREATE INDEX "ghl_subaccount_users_location" ON "public"."ghl_subaccount_users" USING "btree" ("location_id", "user_id") WHERE ("location_id" <> ''::"text");

CREATE INDEX "ghl_subaccount_users_user" ON "public"."ghl_subaccount_users" USING "btree" ("user_id");

CREATE UNIQUE INDEX "ghl_workflow_backends_scope" ON "public"."ghl_workflow_backends" USING "btree" (COALESCE("company_id", ''::"text"), COALESCE("location_id", ''::"text"), "provider");

CREATE UNIQUE INDEX "ghl_workflow_limits_scope" ON "public"."ghl_workflow_limits" USING "btree" (COALESCE("company_id", ''::"text"), COALESCE("location_id", ''::"text"), COALESCE(("user_id")::"text", ''::"text"));

CREATE UNIQUE INDEX "ghl_workflow_runs_fire_once" ON "public"."ghl_workflow_runs" USING "btree" ("subscription_id", "dedupe");

CREATE INDEX "ghl_workflow_runs_job" ON "public"."ghl_workflow_runs" USING "btree" ("job_id") WHERE ("job_id" IS NOT NULL);

CREATE INDEX "ghl_workflow_runs_location" ON "public"."ghl_workflow_runs" USING "btree" ("location_id", "created_at" DESC);

CREATE INDEX "ghl_workflow_runs_open" ON "public"."ghl_workflow_runs" USING "btree" ("status", "updated_at") WHERE ("status" = ANY (ARRAY['paused'::"text", 'retry'::"text"]));

CREATE INDEX "ghl_workflow_subscriptions_location" ON "public"."ghl_workflow_subscriptions" USING "btree" ("location_id");

CREATE INDEX "ghl_workflow_subscriptions_trigger" ON "public"."ghl_workflow_subscriptions" USING "btree" ("trigger_key", "location_id");

CREATE UNIQUE INDEX "handles_one_current" ON "public"."handles" USING "btree" ("user_id") WHERE ("status" = ANY (ARRAY['active'::"text", 'hidden'::"text"]));

CREATE UNIQUE INDEX "handles_one_per_page" ON "public"."handles" USING "btree" ("page_id") WHERE ("page_id" IS NOT NULL);

CREATE INDEX "handles_user" ON "public"."handles" USING "btree" ("user_id");

CREATE INDEX "help_facts_status" ON "public"."help_facts" USING "btree" ("status");

CREATE INDEX "holidays_holiday_type_code_idx" ON "public"."holidays" USING "btree" ("holiday_type_code");

CREATE INDEX "holidays_month_day_idx" ON "public"."holidays" USING "btree" ("month", "day");

CREATE INDEX "host_connections_external_idx" ON "public"."host_connections" USING "btree" ("host_app_id", "external_id");

CREATE UNIQUE INDEX "host_connections_owner_external_uidx" ON "public"."host_connections" USING "btree" ("owner_user_id", "host_app_id", "external_id");

CREATE INDEX "host_connections_owner_idx" ON "public"."host_connections" USING "btree" ("owner_user_id");

CREATE UNIQUE INDEX "host_connections_verified_uidx" ON "public"."host_connections" USING "btree" ("host_app_id", "external_id") WHERE (("verified_at" IS NOT NULL) AND ("revoked_at" IS NULL));

CREATE INDEX "host_launch_nonces_expires_idx" ON "public"."host_launch_nonces" USING "btree" ("expires_at");

CREATE INDEX "host_usage_user_month_idx" ON "public"."host_usage" USING "btree" ("connection_id", "host_user_id", "created_at");

CREATE INDEX "host_users_connection_linked_idx" ON "public"."host_users" USING "btree" ("connection_id") WHERE ("user_id" IS NOT NULL);

CREATE INDEX "host_users_user_idx" ON "public"."host_users" USING "btree" ("user_id") WHERE ("user_id" IS NOT NULL);

CREATE INDEX "idx_api_keys_hash_active" ON "public"."api_keys" USING "btree" ("key_hash") WHERE ("revoked_at" IS NULL);

CREATE INDEX "idx_api_keys_user" ON "public"."api_keys" USING "btree" ("user_id", "created_at" DESC);

CREATE INDEX "idx_device_ai_prefs_user_device" ON "public"."device_ai_preferences" USING "btree" ("user_id", "device_id");

CREATE INDEX "idx_device_sessions_user_connected" ON "public"."device_sessions" USING "btree" ("user_id", "connected_at" DESC);

CREATE INDEX "idx_device_sessions_user_open" ON "public"."device_sessions" USING "btree" ("user_id") WHERE ("disconnected_at" IS NULL);

CREATE INDEX "idx_ext_media_transcripts_created_by" ON "public"."external_media_transcripts" USING "btree" ("created_by") WHERE ("created_by" IS NOT NULL);

CREATE INDEX "idx_ext_media_transcripts_file_id" ON "public"."external_media_transcripts" USING "btree" ("provider_file_id");

CREATE INDEX "idx_ext_media_transcripts_fts" ON "public"."external_media_transcripts" USING "gin" ("to_tsvector"('"english"'::"regconfig", "transcript_text"));

CREATE INDEX "idx_ext_media_transcripts_lookup" ON "public"."external_media_transcripts" USING "btree" ("provider", "provider_file_id");

CREATE INDEX "idx_fleet_agent_schedules_enabled" ON "public"."fleet_agent_schedules" USING "btree" ("enabled", "last_run_at");

CREATE INDEX "idx_fleet_job_samples_shape" ON "public"."fleet_job_samples" USING "btree" ("gpu_model", "cpu_model", "cores", "tool");

CREATE INDEX "idx_library_folders_library" ON "public"."library_folders" USING "btree" ("library_id");

CREATE INDEX "idx_library_folders_parent" ON "public"."library_folders" USING "btree" ("parent_id");

CREATE UNIQUE INDEX "idx_library_folders_unique_name" ON "public"."library_folders" USING "btree" ("library_id", COALESCE("parent_id", '00000000-0000-0000-0000-000000000000'::"uuid"), "name");

CREATE INDEX "idx_library_items_clip_analysis_status" ON "public"."library_items" USING "btree" ("library_id", "clip_analysis_status") WHERE ("clip_analysis_status" = ANY (ARRAY['queued'::"text", 'failed'::"text"]));

CREATE INDEX "idx_library_items_folder" ON "public"."library_items" USING "btree" ("folder_id");

CREATE INDEX "idx_library_items_library" ON "public"."library_items" USING "btree" ("library_id");

CREATE INDEX "idx_library_items_source" ON "public"."library_items" USING "btree" ("source", "source_id");

CREATE INDEX "idx_library_items_transcript_search" ON "public"."library_items" USING "gin" ("to_tsvector"('"english"'::"regconfig", COALESCE("transcript_text", ''::"text")));

CREATE INDEX "idx_library_items_transcript_status" ON "public"."library_items" USING "btree" ("library_id", "transcript_status") WHERE ("transcript_status" = ANY (ARRAY['none'::"text", 'queued'::"text", 'failed'::"text"]));

CREATE INDEX "idx_library_items_user" ON "public"."library_items" USING "btree" ("user_id");

CREATE INDEX "idx_lifetime_licenses_parent_key" ON "public"."lifetime_licenses" USING "btree" ("parent_key") WHERE ("parent_key" IS NOT NULL);

CREATE INDEX "idx_lifetime_licenses_replaces_key" ON "public"."lifetime_licenses" USING "btree" ("replaces_key") WHERE ("replaces_key" IS NOT NULL);

CREATE INDEX "idx_lifetime_licenses_status" ON "public"."lifetime_licenses" USING "btree" ("status");

CREATE INDEX "idx_lifetime_licenses_user" ON "public"."lifetime_licenses" USING "btree" ("user_id") WHERE ("user_id" IS NOT NULL);

CREATE INDEX "idx_mcp_job_results_job" ON "public"."mcp_job_results" USING "btree" ("job_id");

CREATE INDEX "idx_mcp_jobs_batch" ON "public"."mcp_jobs" USING "btree" ((("args" ->> '__batchId'::"text"))) WHERE (("args" ->> '__batchId'::"text") IS NOT NULL);

CREATE INDEX "idx_mcp_jobs_claim" ON "public"."mcp_jobs" USING "btree" ("lane", "priority" DESC, "created_at") WHERE ("status" = 'pending'::"text");

CREATE INDEX "idx_mcp_jobs_error_recent" ON "public"."mcp_jobs" USING "btree" ("updated_at") WHERE ("status" = 'error'::"text");

CREATE INDEX "idx_mcp_jobs_external_running" ON "public"."mcp_jobs" USING "btree" ("updated_at") WHERE (("status" = 'running'::"text") AND ("external_provider" IS NOT NULL));

CREATE UNIQUE INDEX "idx_mcp_jobs_external_token" ON "public"."mcp_jobs" USING "btree" ("external_token") WHERE ("external_token" IS NOT NULL);

CREATE INDEX "idx_mcp_jobs_host" ON "public"."mcp_jobs" USING "btree" ("host_connection_id", "host_user_id", "created_at") WHERE ("host_connection_id" IS NOT NULL);

CREATE INDEX "idx_mcp_jobs_lease" ON "public"."mcp_jobs" USING "btree" ("lease_until") WHERE ("status" = 'running'::"text");

CREATE INDEX "idx_mcp_jobs_parent" ON "public"."mcp_jobs" USING "btree" ((("args" ->> '__parentJobId'::"text"))) WHERE (("args" ->> '__parentJobId'::"text") IS NOT NULL);

CREATE INDEX "idx_mcp_jobs_pending_created" ON "public"."mcp_jobs" USING "btree" ("created_at") WHERE ("status" = 'pending'::"text");

CREATE INDEX "idx_mcp_jobs_pending_tool_order" ON "public"."mcp_jobs" USING "btree" ("tool", "queue_position", "created_at") WHERE ("status" = 'pending'::"text");

CREATE INDEX "idx_mcp_jobs_running_tool" ON "public"."mcp_jobs" USING "btree" ("tool", "updated_at") WHERE ("status" = 'running'::"text");

CREATE INDEX "idx_mcp_jobs_user_pending" ON "public"."mcp_jobs" USING "btree" ("user_id", "created_at") WHERE ("status" = 'pending'::"text");

CREATE INDEX "idx_mcp_jobs_user_queue" ON "public"."mcp_jobs" USING "btree" ("user_id", "queue_position", "created_at") WHERE ("status" = ANY (ARRAY['pending'::"text", 'running'::"text", 'paused'::"text"]));

CREATE INDEX "idx_mcp_jobs_user_recent" ON "public"."mcp_jobs" USING "btree" ("user_id", "created_at" DESC);

CREATE INDEX "idx_media_provenance_content_sha256" ON "public"."media_provenance" USING "btree" ("content_sha256") WHERE ("content_sha256" IS NOT NULL);

CREATE INDEX "idx_media_provenance_storage_ref" ON "public"."media_provenance" USING "btree" ("storage_ref");

CREATE INDEX "idx_pipeline_configs_user" ON "public"."pipeline_configs" USING "btree" ("user_id");

CREATE INDEX "idx_pipeline_queue_claimed_at" ON "public"."pipeline_queue" USING "btree" ("claimed_at") WHERE ("status" = ANY (ARRAY['pending'::"text", 'trimming'::"text"]));

CREATE INDEX "idx_pipeline_queue_pipeline_status" ON "public"."pipeline_queue" USING "btree" ("pipeline_id", "status");

CREATE INDEX "idx_pipeline_queue_scheduled" ON "public"."pipeline_queue" USING "btree" ("status", "scheduled_for") WHERE ("status" = 'scheduled'::"text");

CREATE INDEX "idx_pipeline_queue_user_status" ON "public"."pipeline_queue" USING "btree" ("user_id", "status");

CREATE INDEX "idx_transcript_user_edits_lookup" ON "public"."transcript_user_edits" USING "btree" ("user_id", "source_type", "source_id");

CREATE INDEX "idx_user_ai_preferences_user" ON "public"."user_ai_preferences" USING "btree" ("user_id");

CREATE INDEX "idx_worker_instances_dedicated_user" ON "public"."worker_instances" USING "btree" ("dedicated_user_id") WHERE ("dedicated_user_id" IS NOT NULL);

CREATE INDEX "idx_worker_instances_last_seen" ON "public"."worker_instances" USING "btree" ("last_seen_at" DESC);

CREATE INDEX "idx_worker_instances_provider_order" ON "public"."worker_instances" USING "btree" ("provider_order_id") WHERE ("provider_order_id" IS NOT NULL);

CREATE INDEX "idx_worker_instances_status_enabled" ON "public"."worker_instances" USING "btree" ("status", "enabled") WHERE ("status" <> 'terminated'::"text");

CREATE INDEX "idx_worker_user_assignments_last_served" ON "public"."worker_user_assignments" USING "btree" ("last_served_at" NULLS FIRST);

CREATE INDEX "idx_worker_user_assignments_occupying" ON "public"."worker_user_assignments" USING "btree" ("instance_id") WHERE ("occupying" = true);

CREATE INDEX "image_generation_prompts_user_idx" ON "public"."image_generation_prompts" USING "btree" ("user_id", "created_at" DESC);

CREATE INDEX "inspiration_libraries_user_idx" ON "public"."inspiration_libraries" USING "btree" ("user_id", "updated_at" DESC);

CREATE INDEX "inspiration_library_invites_email_idx" ON "public"."inspiration_library_invites" USING "btree" ("lower"("email")) WHERE ("email" IS NOT NULL);

CREATE INDEX "inspiration_library_invites_library_idx" ON "public"."inspiration_library_invites" USING "btree" ("library_id");

CREATE INDEX "inspiration_library_items_library_idx" ON "public"."inspiration_library_items" USING "btree" ("library_id", "created_at" DESC);

CREATE INDEX "inspiration_library_shares_library_idx" ON "public"."inspiration_library_shares" USING "btree" ("library_id");

CREATE INDEX "inspiration_library_shares_user_idx" ON "public"."inspiration_library_shares" USING "btree" ("user_id");

CREATE INDEX "library_folders_owner_user_id_idx" ON "public"."library_folders" USING "btree" ("owner_user_id");

CREATE INDEX "library_items_owner_user_id_idx" ON "public"."library_items" USING "btree" ("owner_user_id");

CREATE INDEX "livestream_playlist_items_playlist_position_idx" ON "public"."livestream_playlist_items" USING "btree" ("playlist_id", "position");

CREATE INDEX "livestream_playlists_user_id_idx" ON "public"."livestream_playlists" USING "btree" ("user_id");

CREATE INDEX "marketing_events_email_idx" ON "public"."marketing_events" USING "btree" ("email");

CREATE INDEX "marketing_subscriptions_provider_status_at_idx" ON "public"."marketing_subscriptions" USING "btree" ("provider", "status_at" NULLS FIRST);

CREATE INDEX "mcp_tool_calls_tool_created_idx" ON "public"."mcp_tool_calls" USING "btree" ("tool", "created_at" DESC);

CREATE INDEX "mcp_tool_calls_user_created_idx" ON "public"."mcp_tool_calls" USING "btree" ("user_id", "created_at" DESC);

CREATE INDEX "media_audit_log_file_idx" ON "public"."media_audit_log" USING "btree" ("file_id", "created_at" DESC);

CREATE INDEX "media_files_owner_idx" ON "public"."media_files" USING "btree" ("owner_id");

CREATE INDEX "media_invites_active_idx" ON "public"."media_invites" USING "btree" ("file_id") WHERE (("revoked_at" IS NULL) AND ("used_at" IS NULL));

CREATE INDEX "media_invites_email_idx" ON "public"."media_invites" USING "btree" ("lower"("email")) WHERE ("email" IS NOT NULL);

CREATE INDEX "media_invites_file_idx" ON "public"."media_invites" USING "btree" ("file_id");

CREATE INDEX "media_shares_file_idx" ON "public"."media_shares" USING "btree" ("file_id");

CREATE INDEX "media_shares_user_idx" ON "public"."media_shares" USING "btree" ("user_id");

CREATE INDEX "oauth_codes_expires_idx" ON "public"."oauth_codes" USING "btree" ("expires_at");

CREATE INDEX "oauth_tokens_family_idx" ON "public"."oauth_tokens" USING "btree" ("family_id");

CREATE INDEX "oauth_tokens_user_idx" ON "public"."oauth_tokens" USING "btree" ("user_id");

CREATE INDEX "object_invites_active_idx" ON "public"."object_invites" USING "btree" ("object_id") WHERE (("revoked_at" IS NULL) AND ("used_at" IS NULL));

CREATE INDEX "object_invites_email_idx" ON "public"."object_invites" USING "btree" ("lower"("email")) WHERE ("email" IS NOT NULL);

CREATE INDEX "object_invites_object_idx" ON "public"."object_invites" USING "btree" ("object_id");

CREATE INDEX "object_shares_object_idx" ON "public"."object_shares" USING "btree" ("object_id");

CREATE INDEX "object_shares_user_idx" ON "public"."object_shares" USING "btree" ("user_id");

CREATE UNIQUE INDEX "own_cloud_connections_instance_idx" ON "public"."own_cloud_connections" USING "btree" ("instance_id");

CREATE INDEX "page_entries_page" ON "public"."page_entries" USING "btree" ("page_kind", "page_key", "created_at");

CREATE INDEX "page_entries_page_type" ON "public"."page_entries" USING "btree" ("page_id", "entry_type", "position", "created_at");

CREATE INDEX "page_entries_parent" ON "public"."page_entries" USING "btree" ("parent_id") WHERE ("parent_id" IS NOT NULL);

CREATE INDEX "page_entries_pending" ON "public"."page_entries" USING "btree" ("created_at") WHERE ("status" = 'pending'::"text");

CREATE INDEX "page_reports_open" ON "public"."page_reports" USING "btree" ("created_at" DESC) WHERE ("status" = 'open'::"text");

CREATE INDEX "pages_guest_key" ON "public"."pages" USING "btree" ("guest_key_hash") WHERE ("guest_key_hash" IS NOT NULL);

CREATE INDEX "pages_guest_origin" ON "public"."pages" USING "btree" ("guest_origin", "created_at") WHERE ("guest_origin" IS NOT NULL);

CREATE INDEX "pages_owner" ON "public"."pages" USING "btree" ("owner_user_id") WHERE ("owner_user_id" IS NOT NULL);

CREATE INDEX "payment_orders_payment_ref_idx" ON "public"."payment_orders" USING "btree" ("provider", "payment_ref") WHERE ("payment_ref" IS NOT NULL);

CREATE INDEX "payment_orders_user_idx" ON "public"."payment_orders" USING "btree" ("user_id");

CREATE INDEX "payment_subscriptions_prepaid_end_idx" ON "public"."payment_subscriptions" USING "btree" ("current_period_end") WHERE ("auto_renews" = false);

CREATE INDEX "payment_subscriptions_user_idx" ON "public"."payment_subscriptions" USING "btree" ("user_id");

CREATE INDEX "pipeline_invites_active_idx" ON "public"."pipeline_invites" USING "btree" ("pipeline_id") WHERE (("revoked_at" IS NULL) AND ("used_at" IS NULL));

CREATE INDEX "pipeline_invites_email_idx" ON "public"."pipeline_invites" USING "btree" ("lower"("email")) WHERE ("email" IS NOT NULL);

CREATE INDEX "pipeline_invites_pipeline_idx" ON "public"."pipeline_invites" USING "btree" ("pipeline_id");

CREATE INDEX "pipeline_rss_feeds_catch_up_idx" ON "public"."pipeline_rss_feeds" USING "btree" ("catch_up_requested_at") WHERE ("catch_up_requested_at" IS NOT NULL);

CREATE INDEX "pipeline_rss_feeds_due_idx" ON "public"."pipeline_rss_feeds" USING "btree" ("paused_at", "next_due_at");

CREATE INDEX "pipeline_rss_feeds_pipeline_idx" ON "public"."pipeline_rss_feeds" USING "btree" ("pipeline_id");

CREATE INDEX "pipeline_rss_feeds_user_idx" ON "public"."pipeline_rss_feeds" USING "btree" ("user_id");

CREATE INDEX "pipeline_rss_items_feed_published_idx" ON "public"."pipeline_rss_items" USING "btree" ("feed_id", "published_at" DESC);

CREATE INDEX "pipeline_rss_items_feed_status_idx" ON "public"."pipeline_rss_items" USING "btree" ("feed_id", "status");

CREATE INDEX "pipeline_shares_pipeline_idx" ON "public"."pipeline_shares" USING "btree" ("pipeline_id");

CREATE INDEX "pipeline_shares_user_idx" ON "public"."pipeline_shares" USING "btree" ("user_id");

CREATE INDEX "pipeline_website_pages_source_idx" ON "public"."pipeline_website_pages" USING "btree" ("source_id", "status");

CREATE INDEX "pipeline_website_sources_pipeline_idx" ON "public"."pipeline_website_sources" USING "btree" ("pipeline_id");

CREATE INDEX "pipeline_website_sources_user_idx" ON "public"."pipeline_website_sources" USING "btree" ("user_id");

CREATE UNIQUE INDEX "posting_rules_user_default_uidx" ON "public"."posting_rules" USING "btree" ("user_id") WHERE ("pipeline_id" IS NULL);

CREATE UNIQUE INDEX "posting_rules_user_pipeline_uidx" ON "public"."posting_rules" USING "btree" ("user_id", "pipeline_id");

CREATE INDEX "product_lab_item_documents_offer_idx" ON "public"."product_lab_item_documents" USING "btree" ("offer_id");

CREATE INDEX "product_lab_offer_invites_email_idx" ON "public"."product_lab_offer_invites" USING "btree" ("email") WHERE (("used_at" IS NULL) AND ("revoked_at" IS NULL));

CREATE INDEX "product_lab_offers_user_idx" ON "public"."product_lab_offers" USING "btree" ("user_id");

CREATE INDEX "product_lab_stack_items_offer_idx" ON "public"."product_lab_stack_items" USING "btree" ("offer_id", "sort_order");

CREATE INDEX "provider_file_index_children_idx" ON "public"."provider_file_index" USING "btree" ("user_id", "provider", "location_id", "parent_id") WHERE ("gone_at" IS NULL);

CREATE INDEX "provider_file_index_file_id" ON "public"."provider_file_index" USING "btree" ("file_id") WHERE ("gone_at" IS NULL);

CREATE INDEX "provider_file_index_live_idx" ON "public"."provider_file_index" USING "btree" ("user_id", "provider", "location_id") WHERE ("gone_at" IS NULL);

CREATE INDEX "provider_file_index_name_trgm" ON "public"."provider_file_index" USING "gin" ("lower"("name") "extensions"."gin_trgm_ops") WHERE (("gone_at" IS NULL) AND ("type" = 'file'::"text"));

CREATE INDEX "provider_usage_user_created_idx" ON "public"."provider_usage" USING "btree" ("user_id", "created_at");

CREATE INDEX "publish_receipts_external_idx" ON "public"."publish_receipts" USING "btree" ("publisher", "external_request_id") WHERE ("external_request_id" IS NOT NULL);

CREATE INDEX "publish_receipts_open_idx" ON "public"."publish_receipts" USING "btree" ("status", "updated_at") WHERE ("status" = ANY (ARRAY['pending'::"text", 'accepted'::"text", 'unknown'::"text"]));

CREATE INDEX "publish_receipts_queue_idx" ON "public"."publish_receipts" USING "btree" ("pipeline_queue_id") WHERE ("pipeline_queue_id" IS NOT NULL);

CREATE INDEX "publish_receipts_user_idx" ON "public"."publish_receipts" USING "btree" ("user_id", "created_at" DESC);

CREATE INDEX "referral_buyers_referrer_idx" ON "public"."referral_buyers" USING "btree" ("referrer_id");

CREATE INDEX "referrals_referrer_idx" ON "public"."referrals" USING "btree" ("referrer_id", "created_at" DESC);

CREATE INDEX "scheduled_tool_calls_due" ON "public"."scheduled_tool_calls" USING "btree" ("scheduled_for") WHERE ("status" = 'scheduled'::"text");

CREATE INDEX "scheduled_tool_calls_user" ON "public"."scheduled_tool_calls" USING "btree" ("user_id", "scheduled_for");

CREATE INDEX "set_invites_active_idx" ON "public"."set_invites" USING "btree" ("set_id") WHERE (("revoked_at" IS NULL) AND ("used_at" IS NULL));

CREATE INDEX "set_invites_email_idx" ON "public"."set_invites" USING "btree" ("lower"("email")) WHERE ("email" IS NOT NULL);

CREATE INDEX "set_invites_set_idx" ON "public"."set_invites" USING "btree" ("set_id");

CREATE INDEX "set_shares_set_idx" ON "public"."set_shares" USING "btree" ("set_id");

CREATE INDEX "set_shares_user_idx" ON "public"."set_shares" USING "btree" ("user_id");

CREATE INDEX "share_links_user_idx" ON "public"."share_links" USING "btree" ("user_id");

CREATE INDEX "shotstack_renders_shotstack_id_idx" ON "public"."shotstack_renders" USING "btree" ("shotstack_render_id");

CREATE INDEX "shotstack_renders_user_id_idx" ON "public"."shotstack_renders" USING "btree" ("user_id");

CREATE UNIQUE INDEX "shotstack_templates_builtin_source_unique" ON "public"."shotstack_templates" USING "btree" ("source_path") WHERE ("is_builtin" = true);

CREATE INDEX "shotstack_templates_is_builtin_idx" ON "public"."shotstack_templates" USING "btree" ("is_builtin") WHERE ("is_builtin" = true);

CREATE INDEX "shotstack_templates_parent_idx" ON "public"."shotstack_templates" USING "btree" ("parent_template_id");

CREATE INDEX "shotstack_templates_pipeline_row_idx" ON "public"."shotstack_templates" USING "btree" ("pipeline_id", "merge_row_id");

CREATE INDEX "shotstack_templates_user_kind_idx" ON "public"."shotstack_templates" USING "btree" ("user_id", "kind");

CREATE INDEX "shotstack_templates_user_updated_idx" ON "public"."shotstack_templates" USING "btree" ("user_id", "updated_at" DESC);

CREATE INDEX "site_plugin_versions_approved" ON "public"."site_plugin_versions" USING "btree" ("plugin_id", "reviewed_at" DESC) WHERE ("review" = 'approved'::"text");

CREATE INDEX "site_plugin_versions_waiting" ON "public"."site_plugin_versions" USING "btree" ("submitted_at") WHERE ("review" = 'submitted'::"text");

CREATE INDEX "social_connection_shares_connection_idx" ON "public"."social_connection_shares" USING "btree" ("connection_id");

CREATE INDEX "social_connection_shares_user_idx" ON "public"."social_connection_shares" USING "btree" ("user_id");

CREATE INDEX "source_appearance_file_idx" ON "public"."source_appearance_embeddings" USING "btree" ("provider", "provider_file_id");

CREATE INDEX "source_card_signposts_file_idx" ON "public"."source_card_signposts" USING "btree" ("provider", "provider_file_id");

CREATE INDEX "source_card_signposts_key_idx" ON "public"."source_card_signposts" USING "btree" ("kind", "key");

CREATE UNIQUE INDEX "source_cards_key" ON "public"."source_cards" USING "btree" ("provider", "provider_file_id", "kind", "t0_ms", "t1_ms", "label");

CREATE INDEX "source_character_matches_avatar_idx" ON "public"."source_character_matches" USING "btree" ("avatar_id") WHERE ("avatar_id" IS NOT NULL);

CREATE INDEX "source_character_matches_from_idx" ON "public"."source_character_matches" USING "btree" ("from_provider", "from_file_id");

CREATE INDEX "source_entity_tags_file_idx" ON "public"."source_entity_tags" USING "btree" ("provider", "provider_file_id");

CREATE INDEX "source_entity_tags_label_idx" ON "public"."source_entity_tags" USING "btree" ("lower"("label"));

CREATE INDEX "source_entity_tags_source_idx" ON "public"."source_entity_tags" USING "btree" ("provider", "provider_file_id", "source");

CREATE INDEX "source_face_file_idx" ON "public"."source_face_embeddings" USING "btree" ("provider", "provider_file_id");

CREATE INDEX "source_file_aliases_canonical_idx" ON "public"."source_file_aliases" USING "btree" ("canonical_id");

CREATE INDEX "source_files_fingerprint_idx" ON "public"."source_files" USING "btree" ("fingerprint", "size_bytes") WHERE ("fingerprint" IS NOT NULL);

CREATE INDEX "source_moments_file_idx" ON "public"."source_moments" USING "btree" ("provider", "provider_file_id", "t_sec");

CREATE INDEX "source_moments_search_idx" ON "public"."source_moments" USING "gin" ("search_text");

CREATE INDEX "source_object_file_matches_label_idx" ON "public"."source_object_file_matches" USING "btree" ("coco_label") WHERE ("coco_label" IS NOT NULL);

CREATE INDEX "source_object_file_matches_obj_idx" ON "public"."source_object_file_matches" USING "btree" ("object_id") WHERE ("object_id" IS NOT NULL);

CREATE INDEX "source_object_tags_file_idx" ON "public"."source_object_tags" USING "btree" ("provider", "provider_file_id");

CREATE INDEX "source_object_tags_label_idx" ON "public"."source_object_tags" USING "btree" ("label");

CREATE INDEX "source_person_links_user_key_idx" ON "public"."source_person_links" USING "btree" ("user_id", "key");

CREATE INDEX "source_record_marks_due_idx" ON "public"."source_record_marks" USING "btree" ("next_try_at") WHERE ("due_at" IS NOT NULL);

CREATE INDEX "source_record_marks_vectors_due_idx" ON "public"."source_record_marks" USING "btree" ("vectors_next_at") WHERE ("vectors_due_at" IS NOT NULL);

CREATE INDEX "source_segment_embeddings_file_idx" ON "public"."source_segment_embeddings" USING "btree" ("provider", "provider_file_id");

CREATE INDEX "source_segment_index_user_idx" ON "public"."source_segment_index" USING "btree" ("user_id", "status");

CREATE INDEX "source_speaker_turns_file_idx" ON "public"."source_speaker_turns" USING "btree" ("provider", "provider_file_id", "start_sec");

CREATE INDEX "source_text_regions_file_idx" ON "public"."source_text_regions" USING "btree" ("provider", "provider_file_id", "t_sec");

CREATE INDEX "source_text_regions_source_idx" ON "public"."source_text_regions" USING "btree" ("provider", "provider_file_id", "source");

CREATE INDEX "source_text_regions_text_fts" ON "public"."source_text_regions" USING "gin" ("to_tsvector"('"simple"'::"regconfig", COALESCE("text", ''::"text")));

CREATE INDEX "source_user_groups_user_idx" ON "public"."source_user_groups" USING "btree" ("user_id");

CREATE INDEX "source_vision_index_status_idx" ON "public"."source_vision_index" USING "btree" ("user_id", "status");

CREATE INDEX "source_vision_index_user_idx" ON "public"."source_vision_index" USING "btree" ("user_id");

CREATE INDEX "storage_connections_login_idx" ON "public"."storage_connections" USING "btree" ("provider", "account_login") WHERE ("account_login" IS NOT NULL);

CREATE INDEX "storage_connections_user_idx" ON "public"."storage_connections" USING "btree" ("user_id", "provider");

CREATE INDEX "storage_objects_copied_from_idx" ON "public"."storage_objects" USING "btree" ("user_id", "copied_from_url") WHERE (("copied_from_url" IS NOT NULL) AND ("deleted_at" IS NULL));

CREATE INDEX "storage_objects_counted_store_idx" ON "public"."storage_objects" USING "btree" ("user_id", "store") WHERE ("counted" AND ("deleted_at" IS NULL));

CREATE INDEX "storage_objects_live_idx" ON "public"."storage_objects" USING "btree" ("user_id", "created_at") WHERE ("deleted_at" IS NULL);

CREATE INDEX "storage_objects_moved" ON "public"."storage_objects" USING "btree" ("moved_at") WHERE (("moved_at" IS NOT NULL) AND ("deleted_at" IS NULL));

CREATE UNIQUE INDEX "storage_objects_url_key" ON "public"."storage_objects" USING "btree" ("url");

CREATE INDEX "storage_objects_user_created_idx" ON "public"."storage_objects" USING "btree" ("user_id", "created_at" DESC);

CREATE INDEX "storyline_invites_active_idx" ON "public"."storyline_invites" USING "btree" ("storyline_id") WHERE (("revoked_at" IS NULL) AND ("used_at" IS NULL));

CREATE INDEX "storyline_invites_email_idx" ON "public"."storyline_invites" USING "btree" ("lower"("email")) WHERE ("email" IS NOT NULL);

CREATE INDEX "storyline_invites_storyline_idx" ON "public"."storyline_invites" USING "btree" ("storyline_id");

CREATE INDEX "storyline_outputs_storyline_idx" ON "public"."storyline_outputs" USING "btree" ("storyline_id", "created_at" DESC);

CREATE INDEX "storyline_pipeline_links_pipeline_idx" ON "public"."storyline_pipeline_links" USING "btree" ("pipeline_id");

CREATE INDEX "storyline_scenes_storyline_idx" ON "public"."storyline_scenes" USING "btree" ("storyline_id", "sort_order");

CREATE INDEX "storyline_shares_storyline_idx" ON "public"."storyline_shares" USING "btree" ("storyline_id");

CREATE INDEX "storyline_shares_user_idx" ON "public"."storyline_shares" USING "btree" ("user_id");

CREATE INDEX "support_messages_user" ON "public"."support_messages" USING "btree" ("user_id", "created_at" DESC);

CREATE INDEX "support_threads_contact" ON "public"."support_threads" USING "btree" ("location_id", "contact_id");

CREATE INDEX "team_invites_team_id_idx" ON "public"."team_invites" USING "btree" ("team_id");

CREATE INDEX "team_invites_token_idx" ON "public"."team_invites" USING "btree" ("token");

CREATE UNIQUE INDEX "team_members_user_id_unique" ON "public"."team_members" USING "btree" ("user_id");

CREATE UNIQUE INDEX "template_components_builtin_kind_ratio_uidx" ON "public"."template_components" USING "btree" ("kind_slug", "ratio") WHERE ("is_builtin" = true);

CREATE INDEX "template_components_family_idx" ON "public"."template_components" USING "btree" ("family") WHERE ("family" <> 'scene'::"text");

CREATE INDEX "template_components_kind_ratio_idx" ON "public"."template_components" USING "btree" ("kind_slug", "ratio");

CREATE UNIQUE INDEX "template_components_user_graphic_slug_uidx" ON "public"."template_components" USING "btree" ("owner_id", (("kind_def" ->> 'slug'::"text"))) WHERE (("family" = 'graphic'::"text") AND ("owner_id" IS NOT NULL));

CREATE INDEX "template_components_user_idx" ON "public"."template_components" USING "btree" ("user_id") WHERE ("user_id" IS NOT NULL);

CREATE UNIQUE INDEX "template_components_user_kind_ratio_uidx" ON "public"."template_components" USING "btree" ("user_id", "kind_slug", "ratio") WHERE (("user_id" IS NOT NULL) AND ("family" = 'scene'::"text"));

CREATE INDEX "template_packs_approved" ON "public"."template_packs" USING "btree" ("id", "reviewed_at" DESC) WHERE ("review" = 'approved'::"text");

CREATE INDEX "template_packs_waiting" ON "public"."template_packs" USING "btree" ("submitted_at") WHERE ("review" = 'submitted'::"text");

CREATE INDEX "training_courses_position" ON "public"."training_courses" USING "btree" ("position");

CREATE INDEX "training_lessons_course" ON "public"."training_lessons" USING "btree" ("course_id", "position");

CREATE INDEX "training_lessons_search" ON "public"."training_lessons" USING "gin" ("search");

CREATE INDEX "trend_topics_source_fetched_idx" ON "public"."trend_topics" USING "btree" ("source", "fetched_at" DESC);

CREATE INDEX "trend_topics_status_idx" ON "public"."trend_topics" USING "btree" ("status", "fetched_at" DESC);

CREATE INDEX "trial_claims_ip_recent" ON "public"."trial_claims" USING "btree" ("ip_hash", "created_at");

CREATE INDEX "trial_credit_usage_job" ON "public"."trial_credit_usage" USING "btree" ("job_id");

CREATE INDEX "trial_credit_usage_user_bucket" ON "public"."trial_credit_usage" USING "btree" ("user_id", "bucket", "scope");

CREATE INDEX "tts_cloned_voices_user_idx" ON "public"."tts_cloned_voices" USING "btree" ("user_id");

CREATE INDEX "upgrade_events_event_time" ON "public"."upgrade_events" USING "btree" ("event", "created_at");

CREATE INDEX "upgrade_events_guest_idx" ON "public"."upgrade_events" USING "btree" ("guest_id", "created_at") WHERE ("guest_id" IS NOT NULL);

CREATE INDEX "upload_link_usage_user_created_idx" ON "public"."upload_link_usage" USING "btree" ("user_id", "created_at" DESC);

CREATE INDEX "upload_post_accounts_user_id_idx" ON "public"."upload_post_accounts" USING "btree" ("user_id");

CREATE UNIQUE INDEX "upload_post_accounts_username_idx" ON "public"."upload_post_accounts" USING "btree" ("upload_post_username");

CREATE UNIQUE INDEX "uq_device_sessions_user_device" ON "public"."device_sessions" USING "btree" ("user_id", "device_id");

COMMENT ON INDEX "public"."uq_device_sessions_user_device" IS 'One durable session row per (user, device). Enables connect/heartbeat upsert so a reconnecting device reuses its row instead of inserting a new one.';

CREATE UNIQUE INDEX "uq_pipeline_queue_scheduled_slot" ON "public"."pipeline_queue" USING "btree" ("user_id", "pipeline_id", "scheduled_for") WHERE (("status" = 'scheduled'::"text") AND ("scheduled_for" IS NOT NULL) AND ("pipeline_id" IS NOT NULL));

CREATE UNIQUE INDEX "uq_pipeline_queue_user_clip_key" ON "public"."pipeline_queue" USING "btree" ("user_id", "clip_key");

CREATE INDEX "user_avatars_user_idx" ON "public"."user_avatars" USING "btree" ("user_id");

CREATE INDEX "user_entitlements_grace_until_idx" ON "public"."user_entitlements" USING "btree" ("grace_until") WHERE ("grace_until" IS NOT NULL);

CREATE INDEX "user_entitlements_pool_owner_idx" ON "public"."user_entitlements" USING "btree" ("storage_pool_owner_id") WHERE ("storage_pool_owner_id" IS NOT NULL);

CREATE INDEX "user_interviews_user_idx" ON "public"."user_interviews" USING "btree" ("user_id", "updated_at" DESC);

CREATE INDEX "user_objects_user_idx" ON "public"."user_objects" USING "btree" ("user_id");

CREATE INDEX "user_places_user_idx" ON "public"."user_places" USING "btree" ("user_id");

CREATE INDEX "user_sets_tour_idx" ON "public"."user_sets" USING "btree" ("id") WHERE ("tour_enabled" = true);

CREATE INDEX "user_sets_user_idx" ON "public"."user_sets" USING "btree" ("user_id");

CREATE INDEX "user_social_connections_platform_idx" ON "public"."user_social_connections" USING "btree" ("platform");

CREATE INDEX "user_social_connections_publisher_idx" ON "public"."user_social_connections" USING "btree" ("user_id", "publisher");

CREATE INDEX "user_social_connections_user_idx" ON "public"."user_social_connections" USING "btree" ("user_id");

CREATE INDEX "user_storylines_user_idx" ON "public"."user_storylines" USING "btree" ("user_id", "updated_at" DESC);

CREATE UNIQUE INDEX "user_tool_servers_oauth_state_idx" ON "public"."user_tool_servers" USING "btree" ("oauth_state_hash") WHERE ("oauth_state_hash" IS NOT NULL);

CREATE UNIQUE INDEX "users_auth_user_id_key" ON "public"."users" USING "btree" ("auth_user_id") WHERE ("auth_user_id" IS NOT NULL);

CREATE INDEX "users_email_idx" ON "public"."users" USING "btree" ("email");

CREATE UNIQUE INDEX "users_library_id_key" ON "public"."users" USING "btree" ("library_id") WHERE ("library_id" IS NOT NULL);

CREATE INDEX "video_generation_prompts_user_idx" ON "public"."video_generation_prompts" USING "btree" ("user_id", "created_at" DESC);

CREATE INDEX "viral_formats_scope_window_idx" ON "public"."viral_formats" USING "btree" ("scope", "window_days", "rising" DESC);

CREATE INDEX "viral_references_platform_published_idx" ON "public"."viral_references" USING "btree" ("platform", "published_at" DESC);

CREATE INDEX "viral_references_scope_format_idx" ON "public"."viral_references" USING "btree" ("scope", "format_id", "discovered_at" DESC);

CREATE INDEX "viral_references_window_idx" ON "public"."viral_references" USING "btree" ("window_7d", "window_30d");

CREATE OR REPLACE TRIGGER "library_folders_set_owner" BEFORE INSERT ON "public"."library_folders" FOR EACH ROW EXECUTE FUNCTION "public"."library_set_owner"();

CREATE OR REPLACE TRIGGER "library_items_set_owner" BEFORE INSERT ON "public"."library_items" FOR EACH ROW EXECUTE FUNCTION "public"."library_set_owner"();

CREATE OR REPLACE TRIGGER "mcp_jobs_fill_host_tag" BEFORE INSERT ON "public"."mcp_jobs" FOR EACH ROW WHEN (("new"."args" ? '__host'::"text")) EXECUTE FUNCTION "public"."mcp_jobs_fill_host_tag"();

CREATE OR REPLACE TRIGGER "mcp_jobs_fill_lane" BEFORE INSERT OR UPDATE OF "args", "tool" ON "public"."mcp_jobs" FOR EACH ROW EXECUTE FUNCTION "public"."mcp_jobs_fill_lane"();

CREATE OR REPLACE TRIGGER "media_provenance_keep_exclusion" BEFORE UPDATE ON "public"."media_provenance" FOR EACH ROW EXECUTE FUNCTION "public"."media_provenance_keep_exclusion"();

CREATE OR REPLACE TRIGGER "storage_objects_fill_store" BEFORE INSERT OR UPDATE ON "public"."storage_objects" FOR EACH ROW EXECUTE FUNCTION "public"."storage_objects_fill_store"();

CREATE OR REPLACE TRIGGER "trg_touch_page_from_entries" AFTER INSERT OR DELETE OR UPDATE ON "public"."page_entries" FOR EACH ROW EXECUTE FUNCTION "public"."touch_page_from_entries"();

ALTER TABLE ONLY "public"."access_claims"
    ADD CONSTRAINT "access_claims_decided_by_fkey" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."access_claims"
    ADD CONSTRAINT "access_claims_grant_id_fkey" FOREIGN KEY ("grant_id") REFERENCES "public"."access_grants"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."access_claims"
    ADD CONSTRAINT "access_claims_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "public"."access_products"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."access_claims"
    ADD CONSTRAINT "access_claims_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."access_code_batches"
    ADD CONSTRAINT "access_code_batches_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."access_code_batches"
    ADD CONSTRAINT "access_code_batches_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "public"."access_products"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."access_code_uses"
    ADD CONSTRAINT "access_code_uses_code_id_fkey" FOREIGN KEY ("code_id") REFERENCES "public"."access_codes"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."access_code_uses"
    ADD CONSTRAINT "access_code_uses_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."access_codes"
    ADD CONSTRAINT "access_codes_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "public"."access_code_batches"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."access_codes"
    ADD CONSTRAINT "access_codes_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "public"."access_products"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."access_grants"
    ADD CONSTRAINT "access_grants_granted_by_fkey" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."access_grants"
    ADD CONSTRAINT "access_grants_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "public"."access_products"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."access_grants"
    ADD CONSTRAINT "access_grants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."access_products"
    ADD CONSTRAINT "access_products_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."affiliate_link_pages"
    ADD CONSTRAINT "affiliate_link_pages_affiliate_link_id_fkey" FOREIGN KEY ("affiliate_link_id") REFERENCES "public"."affiliate_links"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."affiliate_links"
    ADD CONSTRAINT "affiliate_links_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ai_director_chat_shares"
    ADD CONSTRAINT "ai_director_chat_shares_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ai_director_chat_shares"
    ADD CONSTRAINT "ai_director_chat_shares_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "public"."ai_director_chats"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ai_director_chat_shares"
    ADD CONSTRAINT "ai_director_chat_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."avatar_clips"
    ADD CONSTRAINT "avatar_clips_avatar_id_fkey" FOREIGN KEY ("avatar_id") REFERENCES "public"."user_avatars"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."avatar_content_posts"
    ADD CONSTRAINT "avatar_content_posts_clip_id_fkey" FOREIGN KEY ("clip_id") REFERENCES "public"."avatar_clips"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."avatar_content_posts"
    ADD CONSTRAINT "avatar_content_posts_social_connection_id_fkey" FOREIGN KEY ("social_connection_id") REFERENCES "public"."user_social_connections"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."avatar_generation_segments"
    ADD CONSTRAINT "avatar_generation_segments_clip_id_fkey" FOREIGN KEY ("clip_id") REFERENCES "public"."avatar_clips"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."avatar_generation_segments"
    ADD CONSTRAINT "avatar_generation_segments_continue_from_segment_id_fkey" FOREIGN KEY ("continue_from_segment_id") REFERENCES "public"."avatar_generation_segments"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."avatar_generation_segments"
    ADD CONSTRAINT "avatar_generation_segments_generation_id_fkey" FOREIGN KEY ("generation_id") REFERENCES "public"."avatar_generations"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."avatar_generation_segments"
    ADD CONSTRAINT "avatar_generation_segments_storyline_scene_id_fkey" FOREIGN KEY ("storyline_scene_id") REFERENCES "public"."storyline_scenes"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."avatar_generations"
    ADD CONSTRAINT "avatar_generations_avatar_id_fkey" FOREIGN KEY ("avatar_id") REFERENCES "public"."user_avatars"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."avatar_generations"
    ADD CONSTRAINT "avatar_generations_storyline_id_fkey" FOREIGN KEY ("storyline_id") REFERENCES "public"."user_storylines"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."avatar_generations"
    ADD CONSTRAINT "avatar_generations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."avatar_invites"
    ADD CONSTRAINT "avatar_invites_avatar_id_fkey" FOREIGN KEY ("avatar_id") REFERENCES "public"."user_avatars"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."avatar_invites"
    ADD CONSTRAINT "avatar_invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."avatar_invites"
    ADD CONSTRAINT "avatar_invites_used_by_fkey" FOREIGN KEY ("used_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."avatar_shares"
    ADD CONSTRAINT "avatar_shares_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."avatar_shares"
    ADD CONSTRAINT "avatar_shares_avatar_id_fkey" FOREIGN KEY ("avatar_id") REFERENCES "public"."user_avatars"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."avatar_shares"
    ADD CONSTRAINT "avatar_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."cloned_voice_invites"
    ADD CONSTRAINT "cloned_voice_invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."cloned_voice_invites"
    ADD CONSTRAINT "cloned_voice_invites_used_by_fkey" FOREIGN KEY ("used_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."cloned_voice_invites"
    ADD CONSTRAINT "cloned_voice_invites_voice_id_fkey" FOREIGN KEY ("voice_id") REFERENCES "public"."tts_cloned_voices"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."cloned_voice_shares"
    ADD CONSTRAINT "cloned_voice_shares_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."cloned_voice_shares"
    ADD CONSTRAINT "cloned_voice_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."cloned_voice_shares"
    ADD CONSTRAINT "cloned_voice_shares_voice_id_fkey" FOREIGN KEY ("voice_id") REFERENCES "public"."tts_cloned_voices"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."cloud_credit_spends"
    ADD CONSTRAINT "cloud_credit_spends_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."community_bans"
    ADD CONSTRAINT "community_bans_board_id_fkey" FOREIGN KEY ("board_id") REFERENCES "public"."community_boards"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."community_bans"
    ADD CONSTRAINT "community_bans_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."community_bans"
    ADD CONSTRAINT "community_bans_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."community_boards"
    ADD CONSTRAINT "community_boards_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."community_email_optouts"
    ADD CONSTRAINT "community_email_optouts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."community_posts"
    ADD CONSTRAINT "community_posts_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."community_posts"
    ADD CONSTRAINT "community_posts_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "public"."community_threads"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."community_reports"
    ADD CONSTRAINT "community_reports_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "public"."community_posts"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."community_reports"
    ADD CONSTRAINT "community_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."community_reports"
    ADD CONSTRAINT "community_reports_resolved_by_fkey" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."community_threads"
    ADD CONSTRAINT "community_threads_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."community_threads"
    ADD CONSTRAINT "community_threads_board_id_fkey" FOREIGN KEY ("board_id") REFERENCES "public"."community_boards"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."compute_connections"
    ADD CONSTRAINT "compute_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."device_sessions"
    ADD CONSTRAINT "device_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."editor_sessions"
    ADD CONSTRAINT "editor_sessions_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipeline_configs"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."editor_sessions"
    ADD CONSTRAINT "editor_sessions_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "public"."shotstack_templates"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."editor_sessions"
    ADD CONSTRAINT "editor_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."external_media_transcripts"
    ADD CONSTRAINT "external_media_transcripts_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."fleet_agent_schedules"
    ADD CONSTRAINT "fleet_agent_schedules_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."fleet_agent_schedules"
    ADD CONSTRAINT "fleet_agent_schedules_instance_id_fkey" FOREIGN KEY ("instance_id") REFERENCES "public"."worker_instances"("instance_id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."following_accounts"
    ADD CONSTRAINT "following_accounts_following_id_fkey" FOREIGN KEY ("following_id") REFERENCES "public"."following"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following_accounts"
    ADD CONSTRAINT "following_accounts_platform_id_fkey" FOREIGN KEY ("platform_id") REFERENCES "public"."platforms"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following_addresses"
    ADD CONSTRAINT "following_addresses_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following_addresses"
    ADD CONSTRAINT "following_addresses_following_id_fkey" FOREIGN KEY ("following_id") REFERENCES "public"."following"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following_emails"
    ADD CONSTRAINT "following_emails_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following_emails"
    ADD CONSTRAINT "following_emails_following_id_fkey" FOREIGN KEY ("following_id") REFERENCES "public"."following"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following_notes"
    ADD CONSTRAINT "following_notes_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following_notes"
    ADD CONSTRAINT "following_notes_following_id_fkey" FOREIGN KEY ("following_id") REFERENCES "public"."following"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following_phones"
    ADD CONSTRAINT "following_phones_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following_phones"
    ADD CONSTRAINT "following_phones_following_id_fkey" FOREIGN KEY ("following_id") REFERENCES "public"."following"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following"
    ADD CONSTRAINT "following_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following_wallets"
    ADD CONSTRAINT "following_wallets_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."following_wallets"
    ADD CONSTRAINT "following_wallets_following_id_fkey" FOREIGN KEY ("following_id") REFERENCES "public"."following"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_connection_keys"
    ADD CONSTRAINT "ghl_connection_keys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_connection_users"
    ADD CONSTRAINT "ghl_connection_users_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "public"."ghl_connections"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_connection_users"
    ADD CONSTRAINT "ghl_connection_users_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_connections"
    ADD CONSTRAINT "ghl_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_external_auth_codes"
    ADD CONSTRAINT "ghl_external_auth_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_external_auth_refresh_tokens"
    ADD CONSTRAINT "ghl_external_auth_refresh_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_locations"
    ADD CONSTRAINT "ghl_locations_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "public"."ghl_connections"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_locations"
    ADD CONSTRAINT "ghl_locations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_referrals"
    ADD CONSTRAINT "ghl_referrals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."ghl_scheduled_posts"
    ADD CONSTRAINT "ghl_scheduled_posts_ghl_location_id_fkey" FOREIGN KEY ("ghl_location_id") REFERENCES "public"."ghl_locations"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_scheduled_posts"
    ADD CONSTRAINT "ghl_scheduled_posts_pipeline_queue_id_fkey" FOREIGN KEY ("pipeline_queue_id") REFERENCES "public"."pipeline_queue"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."ghl_scheduled_posts"
    ADD CONSTRAINT "ghl_scheduled_posts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_subaccount_users"
    ADD CONSTRAINT "ghl_subaccount_users_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_workflow_backends"
    ADD CONSTRAINT "ghl_workflow_backends_set_by_fkey" FOREIGN KEY ("set_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."ghl_workflow_limits"
    ADD CONSTRAINT "ghl_workflow_limits_set_by_fkey" FOREIGN KEY ("set_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."ghl_workflow_limits"
    ADD CONSTRAINT "ghl_workflow_limits_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ghl_workflow_runs"
    ADD CONSTRAINT "ghl_workflow_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."gpu_machine_connections"
    ADD CONSTRAINT "gpu_machine_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."handles"
    ADD CONSTRAINT "handles_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."handles"
    ADD CONSTRAINT "handles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."help_facts"
    ADD CONSTRAINT "help_facts_source_message_id_fkey" FOREIGN KEY ("source_message_id") REFERENCES "public"."support_messages"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."holidays"
    ADD CONSTRAINT "holidays_holiday_type_code_fkey" FOREIGN KEY ("holiday_type_code") REFERENCES "public"."holiday_types"("code") ON DELETE RESTRICT;

ALTER TABLE ONLY "public"."host_apps"
    ADD CONSTRAINT "host_apps_developer_user_id_fkey" FOREIGN KEY ("developer_user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."host_connections"
    ADD CONSTRAINT "host_connections_host_app_id_fkey" FOREIGN KEY ("host_app_id") REFERENCES "public"."host_apps"("id");

ALTER TABLE ONLY "public"."host_connections"
    ADD CONSTRAINT "host_connections_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."host_launch_nonces"
    ADD CONSTRAINT "host_launch_nonces_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "public"."host_connections"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."host_usage"
    ADD CONSTRAINT "host_usage_billing_user_id_fkey" FOREIGN KEY ("billing_user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."host_usage"
    ADD CONSTRAINT "host_usage_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "public"."host_connections"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."host_users"
    ADD CONSTRAINT "host_users_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "public"."host_connections"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."host_users"
    ADD CONSTRAINT "host_users_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."image_generation_prompts"
    ADD CONSTRAINT "image_generation_prompts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."inspiration_libraries"
    ADD CONSTRAINT "inspiration_libraries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."inspiration_library_invites"
    ADD CONSTRAINT "inspiration_library_invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."inspiration_library_invites"
    ADD CONSTRAINT "inspiration_library_invites_library_id_fkey" FOREIGN KEY ("library_id") REFERENCES "public"."inspiration_libraries"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."inspiration_library_invites"
    ADD CONSTRAINT "inspiration_library_invites_used_by_fkey" FOREIGN KEY ("used_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."inspiration_library_items"
    ADD CONSTRAINT "inspiration_library_items_library_id_fkey" FOREIGN KEY ("library_id") REFERENCES "public"."inspiration_libraries"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."inspiration_library_items"
    ADD CONSTRAINT "inspiration_library_items_viral_reference_id_fkey" FOREIGN KEY ("viral_reference_id") REFERENCES "public"."viral_references"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."inspiration_library_shares"
    ADD CONSTRAINT "inspiration_library_shares_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."inspiration_library_shares"
    ADD CONSTRAINT "inspiration_library_shares_library_id_fkey" FOREIGN KEY ("library_id") REFERENCES "public"."inspiration_libraries"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."inspiration_library_shares"
    ADD CONSTRAINT "inspiration_library_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."integration_settings"
    ADD CONSTRAINT "integration_settings_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."learn_links"
    ADD CONSTRAINT "learn_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."library_folders"
    ADD CONSTRAINT "library_folders_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."library_folders"
    ADD CONSTRAINT "library_folders_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "public"."library_folders"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."library_items"
    ADD CONSTRAINT "library_items_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "public"."library_folders"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."library_items"
    ADD CONSTRAINT "library_items_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."library_items"
    ADD CONSTRAINT "library_items_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."lifetime_licenses"
    ADD CONSTRAINT "lifetime_licenses_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."livestream_playlist_items"
    ADD CONSTRAINT "livestream_playlist_items_playlist_id_fkey" FOREIGN KEY ("playlist_id") REFERENCES "public"."livestream_playlists"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."livestream_playlist_items"
    ADD CONSTRAINT "livestream_playlist_items_queue_item_id_fkey" FOREIGN KEY ("queue_item_id") REFERENCES "public"."pipeline_queue"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."livestream_user_state"
    ADD CONSTRAINT "livestream_user_state_active_playlist_id_fkey" FOREIGN KEY ("active_playlist_id") REFERENCES "public"."livestream_playlists"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."livestream_user_state"
    ADD CONSTRAINT "livestream_user_state_idle_queue_item_id_fkey" FOREIGN KEY ("idle_queue_item_id") REFERENCES "public"."pipeline_queue"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."machine_capabilities"
    ADD CONSTRAINT "machine_capabilities_instance_id_fkey" FOREIGN KEY ("instance_id") REFERENCES "public"."worker_instances"("instance_id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."marketing_subscriptions"
    ADD CONSTRAINT "marketing_subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."mcp_job_llm_answers"
    ADD CONSTRAINT "mcp_job_llm_answers_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "public"."mcp_jobs"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."mcp_job_results"
    ADD CONSTRAINT "mcp_job_results_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "public"."mcp_jobs"("id") ON DELETE RESTRICT;

ALTER TABLE ONLY "public"."mcp_tool_calls"
    ADD CONSTRAINT "mcp_tool_calls_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."media_audit_log"
    ADD CONSTRAINT "media_audit_log_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."media_audit_log"
    ADD CONSTRAINT "media_audit_log_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "public"."media_files"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."media_files"
    ADD CONSTRAINT "media_files_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."media_invites"
    ADD CONSTRAINT "media_invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."media_invites"
    ADD CONSTRAINT "media_invites_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "public"."media_files"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."media_invites"
    ADD CONSTRAINT "media_invites_used_by_fkey" FOREIGN KEY ("used_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."media_provenance"
    ADD CONSTRAINT "media_provenance_derived_from_fkey" FOREIGN KEY ("derived_from") REFERENCES "public"."media_provenance"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."media_provenance"
    ADD CONSTRAINT "media_provenance_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."media_shares"
    ADD CONSTRAINT "media_shares_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."media_shares"
    ADD CONSTRAINT "media_shares_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "public"."media_files"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."media_shares"
    ADD CONSTRAINT "media_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."oauth_codes"
    ADD CONSTRAINT "oauth_codes_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("client_id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."oauth_codes"
    ADD CONSTRAINT "oauth_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."oauth_tokens"
    ADD CONSTRAINT "oauth_tokens_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("client_id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."oauth_tokens"
    ADD CONSTRAINT "oauth_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."object_invites"
    ADD CONSTRAINT "object_invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."object_invites"
    ADD CONSTRAINT "object_invites_object_id_fkey" FOREIGN KEY ("object_id") REFERENCES "public"."user_objects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."object_invites"
    ADD CONSTRAINT "object_invites_used_by_fkey" FOREIGN KEY ("used_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."object_shares"
    ADD CONSTRAINT "object_shares_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."object_shares"
    ADD CONSTRAINT "object_shares_object_id_fkey" FOREIGN KEY ("object_id") REFERENCES "public"."user_objects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."object_shares"
    ADD CONSTRAINT "object_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."own_cloud_connections"
    ADD CONSTRAINT "own_cloud_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."page_counts"
    ADD CONSTRAINT "page_counts_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."page_entries"
    ADD CONSTRAINT "page_entries_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."page_entries"
    ADD CONSTRAINT "page_entries_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."page_entries"
    ADD CONSTRAINT "page_entries_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "public"."page_entries"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."page_kinds"
    ADD CONSTRAINT "page_kinds_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."page_reports"
    ADD CONSTRAINT "page_reports_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."page_reports"
    ADD CONSTRAINT "page_reports_reporter_user_id_fkey" FOREIGN KEY ("reporter_user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."pages"
    ADD CONSTRAINT "pages_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."pages"
    ADD CONSTRAINT "pages_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."pages"
    ADD CONSTRAINT "pages_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."payment_orders"
    ADD CONSTRAINT "payment_orders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."payment_subscriptions"
    ADD CONSTRAINT "payment_subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."pipeline_avatar_calendars"
    ADD CONSTRAINT "pipeline_avatar_calendars_avatar_id_fkey" FOREIGN KEY ("avatar_id") REFERENCES "public"."user_avatars"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."pipeline_invites"
    ADD CONSTRAINT "pipeline_invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."pipeline_invites"
    ADD CONSTRAINT "pipeline_invites_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipeline_configs"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."pipeline_invites"
    ADD CONSTRAINT "pipeline_invites_used_by_fkey" FOREIGN KEY ("used_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."pipeline_rss_feeds"
    ADD CONSTRAINT "pipeline_rss_feeds_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipeline_configs"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."pipeline_rss_items"
    ADD CONSTRAINT "pipeline_rss_items_feed_id_fkey" FOREIGN KEY ("feed_id") REFERENCES "public"."pipeline_rss_feeds"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."pipeline_rss_items"
    ADD CONSTRAINT "pipeline_rss_items_media_item_id_fkey" FOREIGN KEY ("media_item_id") REFERENCES "public"."library_items"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."pipeline_shares"
    ADD CONSTRAINT "pipeline_shares_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."pipeline_shares"
    ADD CONSTRAINT "pipeline_shares_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipeline_configs"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."pipeline_shares"
    ADD CONSTRAINT "pipeline_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."pipeline_website_pages"
    ADD CONSTRAINT "pipeline_website_pages_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "public"."pipeline_website_sources"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."pipeline_website_sources"
    ADD CONSTRAINT "pipeline_website_sources_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipeline_configs"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."product_lab_item_documents"
    ADD CONSTRAINT "product_lab_item_documents_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "public"."product_lab_stack_items"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."product_lab_item_documents"
    ADD CONSTRAINT "product_lab_item_documents_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "public"."product_lab_offers"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."product_lab_offer_invites"
    ADD CONSTRAINT "product_lab_offer_invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."product_lab_offer_invites"
    ADD CONSTRAINT "product_lab_offer_invites_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "public"."product_lab_offers"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."product_lab_offer_invites"
    ADD CONSTRAINT "product_lab_offer_invites_used_by_fkey" FOREIGN KEY ("used_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."product_lab_offer_shares"
    ADD CONSTRAINT "product_lab_offer_shares_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."product_lab_offer_shares"
    ADD CONSTRAINT "product_lab_offer_shares_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "public"."product_lab_offers"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."product_lab_offer_shares"
    ADD CONSTRAINT "product_lab_offer_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."product_lab_stack_items"
    ADD CONSTRAINT "product_lab_stack_items_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "public"."product_lab_offers"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."provider_usage"
    ADD CONSTRAINT "provider_usage_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."publish_receipts"
    ADD CONSTRAINT "publish_receipts_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "public"."user_social_connections"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."publish_receipts"
    ADD CONSTRAINT "publish_receipts_pipeline_queue_id_fkey" FOREIGN KEY ("pipeline_queue_id") REFERENCES "public"."pipeline_queue"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."publish_receipts"
    ADD CONSTRAINT "publish_receipts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."publisher_connections"
    ADD CONSTRAINT "publisher_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."referral_buyers"
    ADD CONSTRAINT "referral_buyers_referrer_id_fkey" FOREIGN KEY ("referrer_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."referral_buyers"
    ADD CONSTRAINT "referral_buyers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."referral_codes"
    ADD CONSTRAINT "referral_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."referrals"
    ADD CONSTRAINT "referrals_buyer_id_fkey" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."referrals"
    ADD CONSTRAINT "referrals_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "public"."payment_orders"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."referrals"
    ADD CONSTRAINT "referrals_referrer_id_fkey" FOREIGN KEY ("referrer_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."scheduled_tool_calls"
    ADD CONSTRAINT "scheduled_tool_calls_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipeline_configs"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."scheduled_tool_calls"
    ADD CONSTRAINT "scheduled_tool_calls_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."set_invites"
    ADD CONSTRAINT "set_invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."set_invites"
    ADD CONSTRAINT "set_invites_set_id_fkey" FOREIGN KEY ("set_id") REFERENCES "public"."user_sets"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."set_invites"
    ADD CONSTRAINT "set_invites_used_by_fkey" FOREIGN KEY ("used_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."set_shares"
    ADD CONSTRAINT "set_shares_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."set_shares"
    ADD CONSTRAINT "set_shares_set_id_fkey" FOREIGN KEY ("set_id") REFERENCES "public"."user_sets"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."set_shares"
    ADD CONSTRAINT "set_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."share_links"
    ADD CONSTRAINT "share_links_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "public"."storage_connections"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."share_links"
    ADD CONSTRAINT "share_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."shotstack_renders"
    ADD CONSTRAINT "shotstack_renders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."shotstack_templates"
    ADD CONSTRAINT "shotstack_templates_parent_template_id_fkey" FOREIGN KEY ("parent_template_id") REFERENCES "public"."shotstack_templates"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."shotstack_templates"
    ADD CONSTRAINT "shotstack_templates_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipeline_configs"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."shotstack_templates"
    ADD CONSTRAINT "shotstack_templates_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."site_plugin_versions"
    ADD CONSTRAINT "site_plugin_versions_plugin_id_fkey" FOREIGN KEY ("plugin_id") REFERENCES "public"."site_plugins"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."site_plugin_versions"
    ADD CONSTRAINT "site_plugin_versions_reviewed_by_fkey" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."site_plugin_versions"
    ADD CONSTRAINT "site_plugin_versions_submitted_by_fkey" FOREIGN KEY ("submitted_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."site_settings"
    ADD CONSTRAINT "site_settings_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."social_connection_shares"
    ADD CONSTRAINT "social_connection_shares_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."social_connection_shares"
    ADD CONSTRAINT "social_connection_shares_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "public"."user_social_connections"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."social_connection_shares"
    ADD CONSTRAINT "social_connection_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."source_card_signposts"
    ADD CONSTRAINT "source_card_signposts_card_id_fkey" FOREIGN KEY ("card_id") REFERENCES "public"."source_cards"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."source_file_aliases"
    ADD CONSTRAINT "source_file_aliases_canonical_id_fkey" FOREIGN KEY ("canonical_id") REFERENCES "public"."source_files"("canonical_id");

ALTER TABLE ONLY "public"."source_person_links"
    ADD CONSTRAINT "source_person_links_avatar_id_fkey" FOREIGN KEY ("avatar_id") REFERENCES "public"."user_avatars"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."source_person_links"
    ADD CONSTRAINT "source_person_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."storage_connections"
    ADD CONSTRAINT "storage_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."storyline_invites"
    ADD CONSTRAINT "storyline_invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."storyline_invites"
    ADD CONSTRAINT "storyline_invites_storyline_id_fkey" FOREIGN KEY ("storyline_id") REFERENCES "public"."user_storylines"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."storyline_invites"
    ADD CONSTRAINT "storyline_invites_used_by_fkey" FOREIGN KEY ("used_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."storyline_outputs"
    ADD CONSTRAINT "storyline_outputs_clip_id_fkey" FOREIGN KEY ("clip_id") REFERENCES "public"."avatar_clips"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."storyline_outputs"
    ADD CONSTRAINT "storyline_outputs_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."storyline_outputs"
    ADD CONSTRAINT "storyline_outputs_created_from_generation_id_fkey" FOREIGN KEY ("created_from_generation_id") REFERENCES "public"."avatar_generations"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."storyline_outputs"
    ADD CONSTRAINT "storyline_outputs_storyline_id_fkey" FOREIGN KEY ("storyline_id") REFERENCES "public"."user_storylines"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."storyline_pipeline_links"
    ADD CONSTRAINT "storyline_pipeline_links_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipeline_configs"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."storyline_pipeline_links"
    ADD CONSTRAINT "storyline_pipeline_links_storyline_id_fkey" FOREIGN KEY ("storyline_id") REFERENCES "public"."user_storylines"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."storyline_scenes"
    ADD CONSTRAINT "storyline_scenes_current_segment_id_fkey" FOREIGN KEY ("current_segment_id") REFERENCES "public"."avatar_generation_segments"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."storyline_scenes"
    ADD CONSTRAINT "storyline_scenes_storyline_id_fkey" FOREIGN KEY ("storyline_id") REFERENCES "public"."user_storylines"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."storyline_shares"
    ADD CONSTRAINT "storyline_shares_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."storyline_shares"
    ADD CONSTRAINT "storyline_shares_storyline_id_fkey" FOREIGN KEY ("storyline_id") REFERENCES "public"."user_storylines"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."storyline_shares"
    ADD CONSTRAINT "storyline_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."support_messages"
    ADD CONSTRAINT "support_messages_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."support_threads"
    ADD CONSTRAINT "support_threads_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."team_invites"
    ADD CONSTRAINT "team_invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."team_invites"
    ADD CONSTRAINT "team_invites_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."team_invites"
    ADD CONSTRAINT "team_invites_used_by_fkey" FOREIGN KEY ("used_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."team_members"
    ADD CONSTRAINT "team_members_invited_by_fkey" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."team_members"
    ADD CONSTRAINT "team_members_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."team_members"
    ADD CONSTRAINT "team_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."teams"
    ADD CONSTRAINT "teams_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."template_components"
    ADD CONSTRAINT "template_components_kind_slug_fkey" FOREIGN KEY ("kind_slug") REFERENCES "public"."template_component_kinds"("slug") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."template_components"
    ADD CONSTRAINT "template_components_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."template_components"
    ADD CONSTRAINT "template_components_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."template_packs"
    ADD CONSTRAINT "template_packs_reviewed_by_fkey" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."template_packs"
    ADD CONSTRAINT "template_packs_submitted_by_fkey" FOREIGN KEY ("submitted_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."training_courses"
    ADD CONSTRAINT "training_courses_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."training_lessons"
    ADD CONSTRAINT "training_lessons_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "public"."training_courses"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."training_progress"
    ADD CONSTRAINT "training_progress_lesson_id_fkey" FOREIGN KEY ("lesson_id") REFERENCES "public"."training_lessons"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."training_progress"
    ADD CONSTRAINT "training_progress_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."trial_claims"
    ADD CONSTRAINT "trial_claims_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."trial_credit_usage"
    ADD CONSTRAINT "trial_credit_usage_bucket_fkey" FOREIGN KEY ("bucket") REFERENCES "public"."trial_credit_limits"("bucket");

ALTER TABLE ONLY "public"."trial_credit_usage"
    ADD CONSTRAINT "trial_credit_usage_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."tts_cloned_voices"
    ADD CONSTRAINT "tts_cloned_voices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."upgrade_events"
    ADD CONSTRAINT "upgrade_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."upload_post_accounts"
    ADD CONSTRAINT "upload_post_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_avatars"
    ADD CONSTRAINT "user_avatars_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_entitlements"
    ADD CONSTRAINT "user_entitlements_storage_pool_owner_id_fkey" FOREIGN KEY ("storage_pool_owner_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."user_entitlements"
    ADD CONSTRAINT "user_entitlements_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_llm_key_uses"
    ADD CONSTRAINT "user_llm_key_uses_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_llm_keys"
    ADD CONSTRAINT "user_llm_keys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_objects"
    ADD CONSTRAINT "user_objects_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_places"
    ADD CONSTRAINT "user_places_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_provider_credentials"
    ADD CONSTRAINT "user_provider_credentials_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_sets"
    ADD CONSTRAINT "user_sets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_sets"
    ADD CONSTRAINT "user_sets_walker_avatar_id_fkey" FOREIGN KEY ("walker_avatar_id") REFERENCES "public"."user_avatars"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."user_social_connections"
    ADD CONSTRAINT "user_social_connections_publisher_connection_fk" FOREIGN KEY ("publisher_connection_id") REFERENCES "public"."publisher_connections"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_social_connections"
    ADD CONSTRAINT "user_social_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_storylines"
    ADD CONSTRAINT "user_storylines_forked_from_storyline_id_fkey" FOREIGN KEY ("forked_from_storyline_id") REFERENCES "public"."user_storylines"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."user_storylines"
    ADD CONSTRAINT "user_storylines_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."user_tool_servers"
    ADD CONSTRAINT "user_tool_servers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."video_generation_prompts"
    ADD CONSTRAINT "video_generation_prompts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."viral_analyses"
    ADD CONSTRAINT "viral_analyses_viral_reference_id_fkey" FOREIGN KEY ("viral_reference_id") REFERENCES "public"."viral_references"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."viral_references"
    ADD CONSTRAINT "viral_references_seeded_by_topic_id_fkey" FOREIGN KEY ("seeded_by_topic_id") REFERENCES "public"."trend_topics"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."worker_instances"
    ADD CONSTRAINT "worker_instances_dedicated_user_id_fkey" FOREIGN KEY ("dedicated_user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."worker_user_assignments"
    ADD CONSTRAINT "worker_user_assignments_instance_id_fkey" FOREIGN KEY ("instance_id") REFERENCES "public"."worker_instances"("instance_id") ON DELETE CASCADE;

ALTER TABLE "public"."access_claims" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."access_code_batches" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."access_code_uses" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."access_codes" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."access_grants" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."access_products" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."affiliate_link_pages" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "affiliate_link_pages_deny_all" ON "public"."affiliate_link_pages" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."affiliate_links" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "affiliate_links_deny_all" ON "public"."affiliate_links" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."agent_jobs" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ai_director_chat_shares" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ai_director_chats" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."api_keys" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."avatar_clips" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "avatar_clips_deny_all" ON "public"."avatar_clips" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."avatar_content_posts" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "avatar_content_posts_deny_all" ON "public"."avatar_content_posts" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."avatar_generation_segments" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "avatar_generation_segments_deny_all" ON "public"."avatar_generation_segments" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."avatar_generations" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "avatar_generations_deny_all" ON "public"."avatar_generations" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."avatar_invites" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "avatar_invites_deny_all" ON "public"."avatar_invites" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."avatar_shares" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "avatar_shares_deny_all" ON "public"."avatar_shares" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."bcp47_language_tags" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."browser_ai_device_ceiling" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."browser_ai_telemetry" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."clip_links" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."cloned_voice_invites" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "cloned_voice_invites_deny_all" ON "public"."cloned_voice_invites" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."cloned_voice_shares" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "cloned_voice_shares_deny_all" ON "public"."cloned_voice_shares" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."cloud_credit_spends" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."community_bans" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."community_boards" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."community_email_optouts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."community_posts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."community_reports" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."community_threads" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."compute_connections" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."device_ai_preferences" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."device_sessions" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."editor_sessions" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."entitlement_comps" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "entitlement_comps_deny_all" ON "public"."entitlement_comps" USING (false) WITH CHECK (false);

ALTER TABLE "public"."external_media_transcripts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."firstpromoter_events" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "firstpromoter_events_deny_all" ON "public"."firstpromoter_events" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."fleet_agent_lock" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."fleet_agent_schedules" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."fleet_demand_samples" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."fleet_hardware_perf" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."fleet_job_samples" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."fleet_machine_minutes" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."fleet_status" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."following" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."following_accounts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."following_addresses" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."following_emails" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."following_notes" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."following_phones" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."following_wallets" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_connection_keys" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_connection_users" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_connections" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_external_auth_codes" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_external_auth_refresh_tokens" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_locations" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_referrals" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "ghl_referrals_deny_all" ON "public"."ghl_referrals" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."ghl_scheduled_posts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_subaccount_users" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_workflow_backends" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_workflow_limits" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_workflow_runs" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_workflow_subscriptions" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ghl_workflow_sweeps" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."gpu_machine_connections" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."handles" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."help_facts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."holiday_types" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."holidays" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."host_apps" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."host_connections" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."host_launch_nonces" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."host_usage" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."host_users" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."image_generation_prompts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."industries" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."inspiration_libraries" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "inspiration_libraries_deny_all" ON "public"."inspiration_libraries" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."inspiration_library_invites" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "inspiration_library_invites_deny_all" ON "public"."inspiration_library_invites" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."inspiration_library_items" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "inspiration_library_items_deny_all" ON "public"."inspiration_library_items" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."inspiration_library_shares" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "inspiration_library_shares_deny_all" ON "public"."inspiration_library_shares" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."integration_settings" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."learn_clients" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."learn_links" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."library_folders" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."library_items" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."lifetime_licenses" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."livestream_playlist_items" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "livestream_playlist_items_deny_all" ON "public"."livestream_playlist_items" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."livestream_playlists" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "livestream_playlists_deny_all" ON "public"."livestream_playlists" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."livestream_user_state" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "livestream_user_state_deny_all" ON "public"."livestream_user_state" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."machine_capabilities" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."marketing_events" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "marketing_events_deny_all" ON "public"."marketing_events" USING (false) WITH CHECK (false);

ALTER TABLE "public"."marketing_subscriptions" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "marketing_subscriptions_deny_all" ON "public"."marketing_subscriptions" USING (false) WITH CHECK (false);

ALTER TABLE "public"."mcp_job_llm_answers" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."mcp_job_results" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."mcp_jobs" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."mcp_tool_calls" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."media_audit_log" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "media_audit_log_deny_all" ON "public"."media_audit_log" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."media_files" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "media_files_deny_all" ON "public"."media_files" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."media_invites" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "media_invites_deny_all" ON "public"."media_invites" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."media_provenance" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."media_shares" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "media_shares_deny_all" ON "public"."media_shares" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."monetization_options" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."niche_pattern_cards" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "niche_pattern_cards_deny_all" ON "public"."niche_pattern_cards" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."oauth_clients" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."oauth_codes" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."oauth_tokens" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."object_invites" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "object_invites_deny_all" ON "public"."object_invites" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."object_shares" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "object_shares_deny_all" ON "public"."object_shares" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."own_cloud_connections" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."page_counts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."page_entries" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."page_kinds" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."page_reports" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."pages" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."payment_events" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "payment_events_deny_all" ON "public"."payment_events" USING (false) WITH CHECK (false);

ALTER TABLE "public"."payment_orders" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "payment_orders_deny_all" ON "public"."payment_orders" USING (false) WITH CHECK (false);

ALTER TABLE "public"."payment_subscriptions" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "payment_subscriptions_deny_all" ON "public"."payment_subscriptions" USING (false) WITH CHECK (false);

ALTER TABLE "public"."pipeline_avatar_calendars" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "pipeline_avatar_calendars_deny_all" ON "public"."pipeline_avatar_calendars" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."pipeline_configs" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."pipeline_invites" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."pipeline_queue" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."pipeline_rss_feeds" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "pipeline_rss_feeds_deny_all" ON "public"."pipeline_rss_feeds" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."pipeline_rss_items" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "pipeline_rss_items_deny_all" ON "public"."pipeline_rss_items" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."pipeline_shares" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."pipeline_website_pages" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "pipeline_website_pages_deny_all" ON "public"."pipeline_website_pages" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."pipeline_website_sources" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "pipeline_website_sources_deny_all" ON "public"."pipeline_website_sources" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."platforms" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."posting_rules" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."product_lab_item_documents" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "product_lab_item_documents_deny_all" ON "public"."product_lab_item_documents" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."product_lab_offer_invites" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "product_lab_offer_invites_deny_all" ON "public"."product_lab_offer_invites" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."product_lab_offer_shares" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "product_lab_offer_shares_deny_all" ON "public"."product_lab_offer_shares" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."product_lab_offers" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "product_lab_offers_deny_all" ON "public"."product_lab_offers" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."product_lab_stack_items" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "product_lab_stack_items_deny_all" ON "public"."product_lab_stack_items" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."provider_file_index" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."provider_file_walks" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."provider_folder_listings" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."provider_usage" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."publish_receipts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."publisher_connections" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."referral_buyers" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."referral_codes" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."referrals" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."scheduled_tool_calls" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."set_invites" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "set_invites_deny_all" ON "public"."set_invites" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."set_shares" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "set_shares_deny_all" ON "public"."set_shares" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."share_links" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."shared_items" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."shared_sources" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."shotstack_renders" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."shotstack_templates" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."site_plugin_versions" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."site_plugins" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."site_settings" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."social_boards" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."social_connection_shares" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_appearance_embeddings" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_card_builds" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_card_signposts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_cards" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_character_matches" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_entity_tags" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_face_embeddings" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_file_aliases" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_files" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_moments" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_object_file_matches" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_object_tags" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_person_links" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_record_marks" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_segment_embeddings" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_segment_index" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_speaker_parts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_speaker_turns" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_speakers" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_text_regions" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_user_groups" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."source_vision_index" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."storage_connections" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."storage_copy_claims" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."storage_objects" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "storage_objects_deny_all" ON "public"."storage_objects" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."storyline_invites" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "storyline_invites_deny_all" ON "public"."storyline_invites" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."storyline_outputs" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "storyline_outputs_deny_all" ON "public"."storyline_outputs" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."storyline_pipeline_links" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "storyline_pipeline_links_deny_all" ON "public"."storyline_pipeline_links" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."storyline_scenes" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "storyline_scenes_deny_all" ON "public"."storyline_scenes" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."storyline_shares" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "storyline_shares_deny_all" ON "public"."storyline_shares" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."support_messages" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."support_threads" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."team_invites" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "team_invites_deny_all" ON "public"."team_invites" USING (false) WITH CHECK (false);

ALTER TABLE "public"."team_members" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "team_members_deny_all" ON "public"."team_members" USING (false) WITH CHECK (false);

ALTER TABLE "public"."teams" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "teams_deny_all" ON "public"."teams" USING (false) WITH CHECK (false);

ALTER TABLE "public"."template_component_kinds" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "template_component_kinds_deny_all" ON "public"."template_component_kinds" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."template_components" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "template_components_deny_all" ON "public"."template_components" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."template_packs" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."training_courses" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."training_lessons" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."training_progress" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."transcribe_chunks" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."transcript_user_edits" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."trend_topics" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "trend_topics_deny_all" ON "public"."trend_topics" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."trial_claims" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "trial_claims_deny_all" ON "public"."trial_claims" USING (false) WITH CHECK (false);

ALTER TABLE "public"."trial_credit_limits" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "trial_credit_limits_deny_all" ON "public"."trial_credit_limits" USING (false) WITH CHECK (false);

ALTER TABLE "public"."trial_credit_usage" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "trial_credit_usage_deny_all" ON "public"."trial_credit_usage" USING (false) WITH CHECK (false);

ALTER TABLE "public"."trial_pool_limits" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "trial_pool_limits_deny_all" ON "public"."trial_pool_limits" USING (false) WITH CHECK (false);

ALTER TABLE "public"."tts_cloned_voices" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tts_cloned_voices_deny_all" ON "public"."tts_cloned_voices" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."upgrade_events" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "upgrade_events_deny_all" ON "public"."upgrade_events" USING (false) WITH CHECK (false);

ALTER TABLE "public"."upkeep_runs" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."upload_link_usage" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "upload_link_usage_deny_all" ON "public"."upload_link_usage" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."upload_post_accounts" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."user_ai_preferences" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."user_avatars" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "user_avatars_deny_all" ON "public"."user_avatars" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."user_entitlements" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "user_entitlements_deny_all" ON "public"."user_entitlements" USING (false) WITH CHECK (false);

ALTER TABLE "public"."user_interviews" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."user_llm_key_uses" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."user_llm_keys" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."user_objects" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "user_objects_deny_all" ON "public"."user_objects" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."user_places" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "user_places_deny_all" ON "public"."user_places" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."user_provider_credentials" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."user_sets" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "user_sets_deny_all" ON "public"."user_sets" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."user_social_connections" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."user_storylines" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "user_storylines_deny_all" ON "public"."user_storylines" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."user_tool_servers" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."users" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."video_generation_prompts" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "video_generation_prompts_deny_all" ON "public"."video_generation_prompts" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."viral_analyses" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "viral_analyses_deny_all" ON "public"."viral_analyses" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."viral_formats" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "viral_formats_deny_all" ON "public"."viral_formats" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."viral_references" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "viral_references_deny_all" ON "public"."viral_references" TO "anon", "authenticated" USING (false) WITH CHECK (false);

ALTER TABLE "public"."worker_instances" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."worker_user_assignments" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."youtube_categories" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."youtube_countries" ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA "public" TO "anon";
GRANT USAGE ON SCHEMA "public" TO "authenticated";
GRANT USAGE ON SCHEMA "public" TO "service_role";
GRANT USAGE ON SCHEMA "public" TO "postgres";

REVOKE ALL ON FUNCTION "public"."access_code_counts"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."access_code_counts"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."bought_credits_used"("p_user_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."bought_credits_used"("p_user_id" "uuid") TO "service_role";

REVOKE ALL ON FUNCTION "public"."bump_page_count"("p_page" "uuid", "p_block" "text", "p_kind" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."bump_page_count"("p_page" "uuid", "p_block" "text", "p_kind" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."claim_access_code"("p_product" "uuid", "p_code" "text", "p_user" "uuid", "p_note" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."claim_access_code"("p_product" "uuid", "p_code" "text", "p_user" "uuid", "p_note" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."claim_guest_handle"("p_page" "uuid", "p_handle" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."claim_guest_handle"("p_page" "uuid", "p_handle" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."claim_handle"("p_user" "uuid", "p_handle" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."claim_handle"("p_user" "uuid", "p_handle" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."claim_mcp_jobs_v2"("p_runner_kind" "text", "p_instance_id" "text", "p_lanes" "text"[], "p_limit" integer, "p_user_id" "text", "p_grace" "jsonb", "p_adopt" boolean, "p_page" boolean, "p_skip_user_ids" "text"[], "p_exclude_ids" "uuid"[], "p_job_ids" "uuid"[], "p_peek" boolean, "p_claimed_by" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."claim_mcp_jobs_v2"("p_runner_kind" "text", "p_instance_id" "text", "p_lanes" "text"[], "p_limit" integer, "p_user_id" "text", "p_grace" "jsonb", "p_adopt" boolean, "p_page" boolean, "p_skip_user_ids" "text"[], "p_exclude_ids" "uuid"[], "p_job_ids" "uuid"[], "p_peek" boolean, "p_claimed_by" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."claim_trial"("p_user_id" "uuid", "p_ip_hash" "text", "p_max_accounts" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."claim_trial"("p_user_id" "uuid", "p_ip_hash" "text", "p_max_accounts" integer) TO "service_role";

REVOKE ALL ON FUNCTION "public"."consume_bought_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid", "p_total" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."consume_bought_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid", "p_total" integer) TO "service_role";

REVOKE ALL ON FUNCTION "public"."consume_trial_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid", "p_scope" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."consume_trial_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid", "p_scope" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."count_storage_refs"("p_ref" "text", "p_user" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."count_storage_refs"("p_ref" "text", "p_user" "uuid") TO "service_role";

REVOKE ALL ON FUNCTION "public"."count_storage_url_refs"("p_url" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."count_storage_url_refs"("p_url" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."fill_moment_spans"("p_provider" "text", "p_file_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."fill_moment_spans"("p_provider" "text", "p_file_id" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."finish_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_status" "text", "p_result" "jsonb", "p_error" "text", "p_duration_ms" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."finish_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_status" "text", "p_result" "jsonb", "p_error" "text", "p_duration_ms" integer) TO "service_role";

REVOKE ALL ON FUNCTION "public"."fleet_agent_unlock"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."fleet_agent_unlock"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."get_pool_storage_usage"("p_user_ids" "uuid"[], "p_shared_location_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."get_pool_storage_usage"("p_user_ids" "uuid"[], "p_shared_location_id" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."get_user_storage_stats"("p_user_prefix" "text", "p_bucket_ids" "text"[]) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."get_user_storage_stats"("p_user_prefix" "text", "p_bucket_ids" "text"[]) TO "service_role";

REVOKE ALL ON FUNCTION "public"."get_user_storage_usage"("p_user_id" "uuid", "p_shared_location_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."get_user_storage_usage"("p_user_id" "uuid", "p_shared_location_id" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."library_set_owner"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."library_set_owner"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."list_user_storage_files"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_limit" integer, "p_offset" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."list_user_storage_files"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_limit" integer, "p_offset" integer) TO "service_role";

REVOKE ALL ON FUNCTION "public"."mcp_job_adopt_quiet_ms"("p_lane" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_adopt_quiet_ms"("p_lane" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."mcp_job_holder_state"("p_status" "text", "p_error" "text", "p_lease_owner" "text", "p_lease_epoch" integer, "p_owner" "text", "p_epoch" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_holder_state"("p_status" "text", "p_error" "text", "p_lease_owner" "text", "p_lease_epoch" integer, "p_owner" "text", "p_epoch" integer) TO "service_role";

REVOKE ALL ON FUNCTION "public"."mcp_job_lane_for"("p_tool" "text", "p_args" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_lane_for"("p_tool" "text", "p_args" "jsonb") TO "service_role";

REVOKE ALL ON FUNCTION "public"."mcp_job_lease_ms"("p_lane" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_lease_ms"("p_lane" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."mcp_job_priority_for"("p_args" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_priority_for"("p_args" "jsonb") TO "service_role";

REVOKE ALL ON FUNCTION "public"."mcp_job_runner_kinds_for"("p_tool" "text", "p_args" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_runner_kinds_for"("p_tool" "text", "p_args" "jsonb") TO "service_role";

REVOKE ALL ON FUNCTION "public"."mcp_job_soft_pin_ms"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_soft_pin_ms"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."mcp_jobs_backfill_lanes"("p_limit" integer, "p_after_created_at" timestamp with time zone, "p_after_id" "uuid", "p_refill" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_jobs_backfill_lanes"("p_limit" integer, "p_after_created_at" timestamp with time zone, "p_after_id" "uuid", "p_refill" boolean) TO "service_role";

REVOKE ALL ON FUNCTION "public"."mcp_jobs_fill_host_tag"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_jobs_fill_host_tag"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."mcp_jobs_fill_lane"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_jobs_fill_lane"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."media_provenance_keep_exclusion"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."media_provenance_keep_exclusion"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."merge_users"("p_from" "uuid", "p_into" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."merge_users"("p_from" "uuid", "p_into" "uuid") TO "service_role";

REVOKE ALL ON FUNCTION "public"."persist_vision_chunk"("p" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."persist_vision_chunk"("p" "jsonb") TO "service_role";

GRANT ALL ON TABLE "public"."provider_file_index" TO "service_role";

REVOKE ALL ON FUNCTION "public"."provider_file_index_find_names"("p_user_id" "text", "p_provider" "text", "p_location_id" "text", "p_query" "text", "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."provider_file_index_find_names"("p_user_id" "text", "p_provider" "text", "p_location_id" "text", "p_query" "text", "p_limit" integer) TO "service_role";

REVOKE ALL ON FUNCTION "public"."release_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_not_before_ms" integer, "p_args_patch" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."release_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_not_before_ms" integer, "p_args_patch" "jsonb") TO "service_role";

REVOKE ALL ON FUNCTION "public"."renew_mcp_job_lease"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_progress" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."renew_mcp_job_lease"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_progress" "jsonb") TO "service_role";

REVOKE ALL ON FUNCTION "public"."replace_storage_ref"("p_old" "text", "p_new" "text", "p_user" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."replace_storage_ref"("p_old" "text", "p_new" "text", "p_user" "uuid") TO "service_role";

REVOKE ALL ON FUNCTION "public"."replace_storage_ref_column"("p_table" "text", "p_column" "text", "p_old" "text"[], "p_new" "text"[]) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."replace_storage_ref_column"("p_table" "text", "p_column" "text", "p_old" "text"[], "p_new" "text"[]) TO "service_role";

REVOKE ALL ON FUNCTION "public"."replace_storage_ref_job_results"("p_old" "text"[], "p_new" "text"[], "p_user" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."replace_storage_ref_job_results"("p_old" "text"[], "p_new" "text"[], "p_user" "uuid") TO "service_role";

REVOKE ALL ON FUNCTION "public"."replace_storage_url"("p_old" "text", "p_new" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."replace_storage_url"("p_old" "text", "p_new" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."reserve_upload_link_bytes"("p_jti" "uuid", "p_session_id" "text", "p_bytes" bigint, "p_new_file" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."reserve_upload_link_bytes"("p_jti" "uuid", "p_session_id" "text", "p_bytes" bigint, "p_new_file" boolean) TO "service_role";

REVOKE ALL ON FUNCTION "public"."resolve_user_storage_object"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_object_id" "uuid", "p_basename" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."resolve_user_storage_object"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_object_id" "uuid", "p_basename" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."search_file_coverage"("p_providers" "text"[], "p_file_ids" "text"[], "p_caption_q" "text", "p_ocr_q" "text", "p_terms" "text"[]) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."search_file_coverage"("p_providers" "text"[], "p_file_ids" "text"[], "p_caption_q" "text", "p_ocr_q" "text", "p_terms" "text"[]) TO "service_role";

REVOKE ALL ON FUNCTION "public"."search_moments"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."search_moments"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) TO "service_role";

REVOKE ALL ON FUNCTION "public"."search_tags"("p_providers" "text"[], "p_file_ids" "text"[], "p_terms" "text"[], "p_from" double precision, "p_to" double precision, "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."search_tags"("p_providers" "text"[], "p_file_ids" "text"[], "p_terms" "text"[], "p_from" double precision, "p_to" double precision, "p_limit" integer) TO "service_role";

REVOKE ALL ON FUNCTION "public"."search_text_regions"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."search_text_regions"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) TO "service_role";

REVOKE ALL ON FUNCTION "public"."shared_ghl_location_id"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."shared_ghl_location_id"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."source_file_add_alias"("p_from_provider" "text", "p_from_file_id" "text", "p_provider" "text", "p_file_id" "text", "p_offset_ms" integer, "p_user_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_add_alias"("p_from_provider" "text", "p_from_file_id" "text", "p_provider" "text", "p_file_id" "text", "p_offset_ms" integer, "p_user_id" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."source_file_address_derived"("p_provider" "text", "p_file_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_address_derived"("p_provider" "text", "p_file_id" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."source_file_fingerprint_matches"("p_size_bytes" bigint, "p_fingerprint" "text", "p_user_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_fingerprint_matches"("p_size_bytes" bigint, "p_fingerprint" "text", "p_user_id" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."source_file_has_derived"("p_canonical_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_has_derived"("p_canonical_id" "uuid") TO "service_role";

REVOKE ALL ON FUNCTION "public"."source_file_ids"("p_providers" "text"[], "p_file_ids" "text"[], "p_create" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_ids"("p_providers" "text"[], "p_file_ids" "text"[], "p_create" boolean) TO "service_role";

REVOKE ALL ON FUNCTION "public"."source_file_join_parts"("p_provider" "text", "p_file_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_join_parts"("p_provider" "text", "p_file_id" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."source_file_part_spans"("p_providers" "text"[], "p_file_ids" "text"[]) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_part_spans"("p_providers" "text"[], "p_file_ids" "text"[]) TO "service_role";

REVOKE ALL ON FUNCTION "public"."source_file_remove_alias"("p_provider" "text", "p_file_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_remove_alias"("p_provider" "text", "p_file_id" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."source_file_set_fingerprint"("p_provider" "text", "p_file_id" "text", "p_size_bytes" bigint, "p_fingerprint" "text", "p_duration_ms" integer, "p_user_id" "text", "p_merge" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_set_fingerprint"("p_provider" "text", "p_file_id" "text", "p_size_bytes" bigint, "p_fingerprint" "text", "p_duration_ms" integer, "p_user_id" "text", "p_merge" boolean) TO "service_role";

REVOKE ALL ON FUNCTION "public"."source_file_unmerge"("p_provider" "text", "p_file_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_unmerge"("p_provider" "text", "p_file_id" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."stale_guest_handle"("p_handle" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."stale_guest_handle"("p_handle" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."storage_objects_fill_store"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."storage_objects_fill_store"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."storage_ref_columns"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."storage_ref_columns"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."storage_url_columns"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."storage_url_columns"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."sync_shared_ghl_location_id"("p_from_env" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."sync_shared_ghl_location_id"("p_from_env" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."touch_page_from_entries"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."touch_page_from_entries"() TO "service_role";

REVOKE ALL ON FUNCTION "public"."trial_credits_used"("p_user_id" "uuid", "p_bucket" "text", "p_scope" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."trial_credits_used"("p_user_id" "uuid", "p_bucket" "text", "p_scope" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."trial_cycle_anchor"("p_user_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."trial_cycle_anchor"("p_user_id" "uuid") TO "service_role";

REVOKE ALL ON FUNCTION "public"."trial_cycle_bounds"("p_user_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."trial_cycle_bounds"("p_user_id" "uuid") TO "service_role";

REVOKE ALL ON FUNCTION "public"."trial_pool_balance"("p_user_id" "uuid", "p_pool" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."trial_pool_balance"("p_user_id" "uuid", "p_pool" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."trial_pool_used"("p_user_id" "uuid", "p_pool" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."trial_pool_used"("p_user_id" "uuid", "p_pool" "text") TO "service_role";

REVOKE ALL ON FUNCTION "public"."try_fleet_agent_lock"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."try_fleet_agent_lock"() TO "service_role";

GRANT ALL ON TABLE "public"."access_claims" TO "service_role";

GRANT ALL ON TABLE "public"."access_code_batches" TO "service_role";

GRANT ALL ON TABLE "public"."access_code_uses" TO "service_role";

GRANT ALL ON TABLE "public"."access_codes" TO "service_role";

GRANT ALL ON TABLE "public"."access_grants" TO "service_role";

GRANT ALL ON TABLE "public"."access_products" TO "service_role";

GRANT ALL ON TABLE "public"."affiliate_link_pages" TO "service_role";

GRANT ALL ON TABLE "public"."affiliate_links" TO "service_role";

GRANT ALL ON TABLE "public"."agent_jobs" TO "service_role";

GRANT ALL ON TABLE "public"."ai_director_chat_shares" TO "service_role";

GRANT ALL ON TABLE "public"."ai_director_chats" TO "service_role";

GRANT ALL ON TABLE "public"."api_keys" TO "service_role";

GRANT ALL ON TABLE "public"."avatar_clips" TO "service_role";

GRANT ALL ON TABLE "public"."avatar_content_posts" TO "service_role";

GRANT ALL ON TABLE "public"."avatar_generation_segments" TO "service_role";

GRANT ALL ON TABLE "public"."avatar_generations" TO "service_role";

GRANT ALL ON TABLE "public"."avatar_invites" TO "service_role";

GRANT ALL ON TABLE "public"."avatar_shares" TO "service_role";

GRANT ALL ON TABLE "public"."bcp47_language_tags" TO "service_role";

GRANT ALL ON TABLE "public"."browser_ai_device_ceiling" TO "service_role";

GRANT ALL ON TABLE "public"."browser_ai_telemetry" TO "service_role";

GRANT ALL ON SEQUENCE "public"."browser_ai_telemetry_id_seq" TO "service_role";

GRANT ALL ON TABLE "public"."clip_links" TO "service_role";

GRANT ALL ON TABLE "public"."cloned_voice_invites" TO "service_role";

GRANT ALL ON TABLE "public"."cloned_voice_shares" TO "service_role";

GRANT ALL ON TABLE "public"."cloud_credit_spends" TO "service_role";

GRANT ALL ON TABLE "public"."community_bans" TO "service_role";

GRANT ALL ON TABLE "public"."community_boards" TO "service_role";

GRANT ALL ON TABLE "public"."community_email_optouts" TO "service_role";

GRANT ALL ON TABLE "public"."community_posts" TO "service_role";

GRANT ALL ON TABLE "public"."community_reports" TO "service_role";

GRANT ALL ON TABLE "public"."community_threads" TO "service_role";

GRANT ALL ON TABLE "public"."compute_connections" TO "service_role";

GRANT ALL ON TABLE "public"."device_ai_preferences" TO "service_role";

GRANT ALL ON TABLE "public"."device_sessions" TO "service_role";

GRANT ALL ON TABLE "public"."editor_sessions" TO "service_role";

GRANT ALL ON TABLE "public"."entitlement_comps" TO "service_role";

GRANT ALL ON TABLE "public"."external_media_transcripts" TO "service_role";

GRANT ALL ON TABLE "public"."firstpromoter_events" TO "service_role";

GRANT ALL ON TABLE "public"."fleet_agent_lock" TO "service_role";

GRANT ALL ON TABLE "public"."fleet_agent_schedules" TO "service_role";

GRANT ALL ON TABLE "public"."fleet_demand_samples" TO "service_role";

GRANT ALL ON TABLE "public"."fleet_hardware_perf" TO "service_role";

GRANT ALL ON TABLE "public"."fleet_job_samples" TO "service_role";

GRANT ALL ON TABLE "public"."fleet_machine_minutes" TO "service_role";

GRANT ALL ON TABLE "public"."fleet_status" TO "service_role";

GRANT ALL ON TABLE "public"."following" TO "service_role";

GRANT ALL ON TABLE "public"."following_accounts" TO "service_role";

GRANT ALL ON TABLE "public"."following_addresses" TO "service_role";

GRANT ALL ON TABLE "public"."following_emails" TO "service_role";

GRANT ALL ON TABLE "public"."following_notes" TO "service_role";

GRANT ALL ON TABLE "public"."following_phones" TO "service_role";

GRANT ALL ON TABLE "public"."following_wallets" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_connection_keys" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_connection_users" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_connections" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_external_auth_codes" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_external_auth_refresh_tokens" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_locations" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_referrals" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_scheduled_posts" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_subaccount_users" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_workflow_backends" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_workflow_limits" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_workflow_runs" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_workflow_subscriptions" TO "service_role";

GRANT ALL ON TABLE "public"."ghl_workflow_sweeps" TO "service_role";

GRANT ALL ON TABLE "public"."gpu_machine_connections" TO "service_role";

GRANT ALL ON TABLE "public"."handles" TO "service_role";

GRANT ALL ON TABLE "public"."help_facts" TO "service_role";

GRANT ALL ON TABLE "public"."holiday_types" TO "service_role";

GRANT ALL ON TABLE "public"."holidays" TO "service_role";

GRANT ALL ON TABLE "public"."host_apps" TO "service_role";

GRANT ALL ON TABLE "public"."host_connections" TO "service_role";

GRANT ALL ON TABLE "public"."host_launch_nonces" TO "service_role";

GRANT ALL ON TABLE "public"."host_usage" TO "service_role";

GRANT ALL ON TABLE "public"."host_users" TO "service_role";

GRANT ALL ON TABLE "public"."image_generation_prompts" TO "service_role";

GRANT ALL ON TABLE "public"."industries" TO "service_role";

GRANT ALL ON TABLE "public"."inspiration_libraries" TO "service_role";

GRANT ALL ON TABLE "public"."inspiration_library_invites" TO "service_role";

GRANT ALL ON TABLE "public"."inspiration_library_items" TO "service_role";

GRANT ALL ON TABLE "public"."inspiration_library_shares" TO "service_role";

GRANT ALL ON TABLE "public"."integration_settings" TO "service_role";

GRANT ALL ON TABLE "public"."learn_clients" TO "service_role";

GRANT ALL ON TABLE "public"."learn_links" TO "service_role";

GRANT ALL ON TABLE "public"."library_folders" TO "service_role";

GRANT ALL ON TABLE "public"."library_items" TO "service_role";

GRANT ALL ON TABLE "public"."lifetime_licenses" TO "service_role";

GRANT ALL ON TABLE "public"."livestream_playlist_items" TO "service_role";

GRANT ALL ON TABLE "public"."livestream_playlists" TO "service_role";

GRANT ALL ON TABLE "public"."livestream_user_state" TO "service_role";

GRANT ALL ON TABLE "public"."machine_capabilities" TO "service_role";

GRANT ALL ON TABLE "public"."marketing_events" TO "service_role";

GRANT ALL ON TABLE "public"."marketing_subscriptions" TO "service_role";

GRANT ALL ON TABLE "public"."mcp_job_llm_answers" TO "service_role";

GRANT ALL ON TABLE "public"."mcp_job_results" TO "service_role";

GRANT ALL ON TABLE "public"."mcp_jobs" TO "service_role";

GRANT ALL ON TABLE "public"."mcp_tool_calls" TO "service_role";

GRANT ALL ON TABLE "public"."mcp_tool_calls_daily" TO "service_role";

GRANT ALL ON SEQUENCE "public"."mcp_tool_calls_id_seq" TO "service_role";

GRANT ALL ON TABLE "public"."media_audit_log" TO "service_role";

GRANT ALL ON TABLE "public"."media_files" TO "service_role";

GRANT ALL ON TABLE "public"."media_invites" TO "service_role";

GRANT ALL ON TABLE "public"."media_provenance" TO "service_role";

GRANT ALL ON TABLE "public"."media_shares" TO "service_role";

GRANT ALL ON TABLE "public"."monetization_options" TO "service_role";

GRANT ALL ON TABLE "public"."niche_pattern_cards" TO "service_role";

GRANT ALL ON TABLE "public"."oauth_clients" TO "service_role";

GRANT ALL ON TABLE "public"."oauth_codes" TO "service_role";

GRANT ALL ON TABLE "public"."oauth_tokens" TO "service_role";

GRANT ALL ON TABLE "public"."object_invites" TO "service_role";

GRANT ALL ON TABLE "public"."object_shares" TO "service_role";

GRANT ALL ON TABLE "public"."own_cloud_connections" TO "service_role";

GRANT ALL ON TABLE "public"."page_counts" TO "service_role";

GRANT ALL ON TABLE "public"."page_entries" TO "service_role";

GRANT ALL ON TABLE "public"."page_kinds" TO "service_role";

GRANT ALL ON TABLE "public"."page_reports" TO "service_role";

GRANT ALL ON TABLE "public"."pages" TO "service_role";

GRANT ALL ON TABLE "public"."payment_events" TO "service_role";

GRANT ALL ON TABLE "public"."payment_orders" TO "service_role";

GRANT ALL ON TABLE "public"."payment_subscriptions" TO "service_role";

GRANT ALL ON TABLE "public"."pipeline_avatar_calendars" TO "service_role";

GRANT ALL ON TABLE "public"."pipeline_configs" TO "service_role";

GRANT ALL ON TABLE "public"."pipeline_invites" TO "service_role";

GRANT ALL ON TABLE "public"."pipeline_queue" TO "service_role";

GRANT ALL ON TABLE "public"."pipeline_rss_feeds" TO "service_role";

GRANT ALL ON TABLE "public"."pipeline_rss_items" TO "service_role";

GRANT ALL ON TABLE "public"."pipeline_shares" TO "service_role";

GRANT ALL ON TABLE "public"."pipeline_website_pages" TO "service_role";

GRANT ALL ON TABLE "public"."pipeline_website_sources" TO "service_role";

GRANT ALL ON TABLE "public"."platforms" TO "service_role";

GRANT ALL ON TABLE "public"."posting_rules" TO "service_role";

GRANT ALL ON TABLE "public"."product_lab_item_documents" TO "service_role";

GRANT ALL ON TABLE "public"."product_lab_offer_invites" TO "service_role";

GRANT ALL ON TABLE "public"."product_lab_offer_shares" TO "service_role";

GRANT ALL ON TABLE "public"."product_lab_offers" TO "service_role";

GRANT ALL ON TABLE "public"."product_lab_stack_items" TO "service_role";

GRANT ALL ON TABLE "public"."provider_file_walks" TO "service_role";

GRANT ALL ON TABLE "public"."provider_folder_listings" TO "service_role";

GRANT ALL ON TABLE "public"."provider_usage" TO "service_role";

GRANT ALL ON TABLE "public"."publish_receipts" TO "service_role";

GRANT ALL ON TABLE "public"."publisher_connections" TO "service_role";

GRANT ALL ON TABLE "public"."referral_buyers" TO "service_role";

GRANT ALL ON TABLE "public"."referral_codes" TO "service_role";

GRANT ALL ON TABLE "public"."referrals" TO "service_role";

GRANT ALL ON TABLE "public"."scheduled_tool_calls" TO "service_role";

GRANT ALL ON TABLE "public"."set_invites" TO "service_role";

GRANT ALL ON TABLE "public"."set_shares" TO "service_role";

GRANT ALL ON TABLE "public"."share_links" TO "service_role";

GRANT ALL ON TABLE "public"."shared_items" TO "service_role";

GRANT ALL ON TABLE "public"."shared_sources" TO "service_role";

GRANT ALL ON TABLE "public"."shotstack_renders" TO "service_role";

GRANT ALL ON TABLE "public"."shotstack_templates" TO "service_role";

GRANT ALL ON TABLE "public"."site_plugin_versions" TO "service_role";

GRANT ALL ON TABLE "public"."site_plugins" TO "service_role";

GRANT ALL ON TABLE "public"."site_settings" TO "service_role";

GRANT ALL ON TABLE "public"."social_boards" TO "service_role";

GRANT ALL ON TABLE "public"."social_connection_shares" TO "service_role";

GRANT ALL ON TABLE "public"."source_appearance_embeddings" TO "service_role";

GRANT ALL ON TABLE "public"."source_card_builds" TO "service_role";

GRANT ALL ON TABLE "public"."source_card_signposts" TO "service_role";

GRANT ALL ON TABLE "public"."source_cards" TO "service_role";

GRANT ALL ON TABLE "public"."source_character_matches" TO "service_role";

GRANT ALL ON TABLE "public"."source_entity_tags" TO "service_role";

GRANT ALL ON TABLE "public"."source_face_embeddings" TO "service_role";

GRANT ALL ON TABLE "public"."source_file_aliases" TO "service_role";

GRANT ALL ON TABLE "public"."source_files" TO "service_role";

GRANT ALL ON TABLE "public"."source_moments" TO "service_role";

GRANT ALL ON TABLE "public"."source_object_file_matches" TO "service_role";

GRANT ALL ON TABLE "public"."source_object_tags" TO "service_role";

GRANT ALL ON TABLE "public"."source_person_links" TO "service_role";

GRANT ALL ON TABLE "public"."source_record_marks" TO "service_role";

GRANT ALL ON TABLE "public"."source_segment_embeddings" TO "service_role";

GRANT ALL ON TABLE "public"."source_segment_index" TO "service_role";

GRANT ALL ON TABLE "public"."source_speaker_parts" TO "service_role";

GRANT ALL ON TABLE "public"."source_speaker_turns" TO "service_role";

GRANT ALL ON TABLE "public"."source_speakers" TO "service_role";

GRANT ALL ON TABLE "public"."source_text_regions" TO "service_role";

GRANT ALL ON TABLE "public"."source_user_groups" TO "service_role";

GRANT ALL ON TABLE "public"."source_vision_index" TO "service_role";

GRANT ALL ON TABLE "public"."storage_connections" TO "service_role";

GRANT ALL ON TABLE "public"."storage_copy_claims" TO "service_role";

GRANT ALL ON TABLE "public"."storage_objects" TO "service_role";

GRANT ALL ON TABLE "public"."storyline_invites" TO "service_role";

GRANT ALL ON TABLE "public"."storyline_outputs" TO "service_role";

GRANT ALL ON TABLE "public"."storyline_pipeline_links" TO "service_role";

GRANT ALL ON TABLE "public"."storyline_scenes" TO "service_role";

GRANT ALL ON TABLE "public"."storyline_shares" TO "service_role";

GRANT ALL ON TABLE "public"."support_messages" TO "service_role";

GRANT ALL ON TABLE "public"."support_threads" TO "service_role";

GRANT ALL ON TABLE "public"."team_invites" TO "service_role";

GRANT ALL ON TABLE "public"."team_members" TO "service_role";

GRANT ALL ON TABLE "public"."teams" TO "service_role";

GRANT ALL ON TABLE "public"."template_component_kinds" TO "service_role";

GRANT ALL ON TABLE "public"."template_components" TO "service_role";

GRANT ALL ON TABLE "public"."template_packs" TO "service_role";

GRANT ALL ON TABLE "public"."training_courses" TO "service_role";

GRANT ALL ON TABLE "public"."training_lessons" TO "service_role";

GRANT ALL ON TABLE "public"."training_progress" TO "service_role";

GRANT ALL ON TABLE "public"."transcribe_chunks" TO "service_role";

GRANT ALL ON TABLE "public"."transcript_user_edits" TO "service_role";

GRANT ALL ON TABLE "public"."trend_topics" TO "service_role";

GRANT ALL ON TABLE "public"."trial_claims" TO "service_role";

GRANT ALL ON TABLE "public"."trial_credit_limits" TO "service_role";

GRANT ALL ON TABLE "public"."trial_credit_usage" TO "service_role";

GRANT ALL ON TABLE "public"."trial_pool_limits" TO "service_role";

GRANT ALL ON TABLE "public"."tts_cloned_voices" TO "service_role";

GRANT ALL ON TABLE "public"."upgrade_events" TO "service_role";

GRANT ALL ON SEQUENCE "public"."upgrade_events_id_seq" TO "service_role";

GRANT ALL ON TABLE "public"."upkeep_runs" TO "service_role";

GRANT ALL ON TABLE "public"."upload_link_usage" TO "service_role";

GRANT ALL ON TABLE "public"."upload_post_accounts" TO "service_role";

GRANT ALL ON TABLE "public"."user_ai_preferences" TO "service_role";

GRANT ALL ON TABLE "public"."user_avatars" TO "service_role";

GRANT ALL ON TABLE "public"."user_entitlements" TO "service_role";

GRANT ALL ON TABLE "public"."user_interviews" TO "service_role";

GRANT ALL ON TABLE "public"."user_llm_key_uses" TO "service_role";

GRANT ALL ON TABLE "public"."user_llm_keys" TO "service_role";

GRANT ALL ON TABLE "public"."user_objects" TO "service_role";

GRANT ALL ON TABLE "public"."user_places" TO "service_role";

GRANT ALL ON TABLE "public"."user_provider_credentials" TO "service_role";

GRANT ALL ON TABLE "public"."user_sets" TO "service_role";

GRANT ALL ON TABLE "public"."user_social_connections" TO "service_role";

GRANT ALL ON TABLE "public"."user_storylines" TO "service_role";

GRANT ALL ON TABLE "public"."user_tool_servers" TO "service_role";

GRANT ALL ON TABLE "public"."users" TO "service_role";

GRANT ALL ON TABLE "public"."video_generation_prompts" TO "service_role";

GRANT ALL ON TABLE "public"."viral_analyses" TO "service_role";

GRANT ALL ON TABLE "public"."viral_formats" TO "service_role";

GRANT ALL ON TABLE "public"."viral_references" TO "service_role";

GRANT ALL ON TABLE "public"."worker_instances" TO "service_role";

GRANT ALL ON TABLE "public"."worker_user_assignments" TO "service_role";

GRANT ALL ON TABLE "public"."youtube_categories" TO "service_role";

GRANT ALL ON TABLE "public"."youtube_countries" TO "service_role";

ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "service_role";

ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "service_role";

ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "service_role";

-- Storage buckets
INSERT INTO storage.buckets (id, name, public) VALUES
	('post-media', 'post-media', true),
	('post-media-private', 'post-media-private', false),
	('models', 'models', true),
	('assets', 'assets', true)
ON CONFLICT (id) DO NOTHING;

-- Singleton rows
INSERT INTO public.fleet_status (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
INSERT INTO public.fleet_agent_lock (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

-- First-party host apps (integrations/hosts/apps.ts): host_connections.host_app_id
-- points to them. Not in REFERENCE_TABLES because host_apps also holds other
-- developers' apps and their secrets. Skipped while the dumped project has no
-- host_apps table (before 20261209170000_hosts.sql).
DO $do$
BEGIN
	IF to_regclass('public.host_apps') IS NOT NULL THEN
		INSERT INTO public.host_apps (id, name, developer_name, auth_method, status)
		VALUES ('wordpress', 'WordPress', 'Action Editor', 'site_key', 'live')
		ON CONFLICT (id) DO NOTHING;
	END IF;
END
$do$;

-- Reference rows
SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;


INSERT INTO "public"."bcp47_language_tags" VALUES
	('sq', 'Albanian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ar', 'Arabic', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('af', 'Afrikaans', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('am', 'Amharic', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('hy', 'Armenian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('gu', 'Gujarati', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('hi', 'Hindi', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('lv', 'Latvian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('bg', 'Bulgarian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('en-GB', 'English (United Kingdom)', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ky', 'Kyrgyz', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('si', 'Sinhala', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('tr', 'Turkish', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('as', 'Assamese', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('my', 'Burmese', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ca', 'Catalan', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ka', 'Georgian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('mr', 'Marathi', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('is', 'Icelandic', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('te', 'Telugu', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('bs', 'Bosnian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('nl', 'Dutch', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('fi', 'Finnish', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('fr-CA', 'French (Canada)', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('de', 'German', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('it', 'Italian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ja', 'Japanese', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('lt', 'Lithuanian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ms', 'Malay', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('en', 'English', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ro', 'Romanian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('sw', 'Swahili', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('vi', 'Vietnamese', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ml', 'Malayalam', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('sr-Latn', 'Serbian (Latin)', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('lo', 'Lao', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('uk', 'Ukrainian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ur', 'Urdu', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('eu', 'Basque', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('mn', 'Mongolian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('zu', 'Zulu', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('pt', 'Portuguese', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('pa', 'Punjabi', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('th', 'Thai', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('zh-CN', 'Chinese (China)', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('cs', 'Czech', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('hu', 'Hungarian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('sk', 'Slovak', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('es', 'Spanish', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('es-US', 'Spanish (United States)', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('fr', 'French', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('gl', 'Galician', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('kn', 'Kannada', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('pl', 'Polish', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('pt-PT', 'Portuguese (Portugal)', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('sr', 'Serbian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('hr', 'Croatian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('da', 'Danish', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ne', 'Nepali', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ru', 'Russian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('az', 'Azerbaijani', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('be', 'Belarusian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('id', 'Indonesian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('mk', 'Macedonian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('fa', 'Persian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('sl', 'Slovenian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ta', 'Tamil', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('et', 'Estonian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('ko', 'Korean', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('no', 'Norwegian', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('sv', 'Swedish', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('uz', 'Uzbek', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('zh-TW', 'Chinese (Taiwan)', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('en-IN', 'English (India)', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('el', 'Greek', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('kk', 'Kazakh', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('km', 'Khmer', '2026-03-21 19:22:09.490853-04', '2026-03-21 19:22:09.490853-04'),
	('bn', 'Bangla', '2026-03-21 19:22:09.490853-04', '2026-12-02 05:07:48.159051-05'),
	('es-419', 'Spanish (Latin America)', '2026-12-02 05:07:48.159051-05', '2026-12-02 05:07:48.159051-05'),
	('fil', 'Filipino', '2026-12-02 05:07:48.159051-05', '2026-12-02 05:07:48.159051-05'),
	('iw', 'Hebrew', '2026-12-02 05:07:48.159051-05', '2026-12-02 05:07:48.159051-05'),
	('or', 'Odia', '2026-03-21 19:22:09.490853-04', '2026-12-02 05:07:48.159051-05'),
	('zh-HK', 'Chinese (Hong Kong)', '2026-03-21 19:22:09.490853-04', '2026-12-02 05:07:48.159051-05') ON CONFLICT DO NOTHING;



INSERT INTO "public"."holiday_types" VALUES
	('US', 'United States', '2026-03-21 19:50:25.768949-04'),
	('Environmental', 'Environmental', '2026-03-21 19:50:25.768949-04'),
	('International', 'International', '2026-03-21 19:50:25.768949-04'),
	('Religious', 'Religious', '2026-03-21 19:50:25.768949-04'),
	('UN', 'United Nations', '2026-03-21 19:50:25.768949-04'),
	('State', 'US State / local', '2026-03-21 20:43:56.491059-04'),
	('Food', 'Food & drink', '2026-03-21 20:43:56.491059-04') ON CONFLICT DO NOTHING;



INSERT INTO "public"."holidays" VALUES
	('b3e1421c-c473-4fb7-b29b-526cafb57099', 'US', 6, 19, NULL, NULL, NULL, 'Juneteenth National Independence Day', 10, 'https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Federal'),
	('91f16fd7-fc37-4a2a-97c9-c07f60105ae6', 'US', 5, NULL, 'Last Monday', 'last', 'Monday', 'Memorial Day', 10, 'https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Federal'),
	('036785f2-ebab-4045-b8f0-47579ea13e2a', 'US', 2, NULL, 'Third Monday', '3', 'Monday', 'Washington''s Birthday (Presidents Day)', 10, 'https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Federal'),
	('75bf0877-cd45-4a3c-a8cb-c9465eca6ba7', 'US', 1, 1, NULL, NULL, NULL, 'New Year''s Day', 10, 'https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Federal'),
	('914874cc-9f38-47ca-b610-8a2d6d7867b3', 'US', 7, 4, NULL, NULL, NULL, 'Independence Day', 10, 'https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Federal'),
	('233afcdd-7293-499c-813d-78def4577e44', 'US', 1, NULL, 'Third Monday', '3', 'Monday', 'Martin Luther King Jr. Day', 10, 'https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Federal'),
	('348e784d-c205-4352-9b20-8c16de638128', 'US', 11, 11, NULL, NULL, NULL, 'Veterans Day', 10, 'https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Federal'),
	('74103161-a7b2-4148-bbe8-ac2fc18d23ff', 'US', 11, NULL, 'Fourth Thursday', '4', 'Thursday', 'Thanksgiving Day', 10, 'https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Federal'),
	('9c0e3625-b260-4f7e-86d9-db4c9a0d22a4', 'US', 9, NULL, 'First Monday', '1', 'Monday', 'Labor Day', 10, 'https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Federal'),
	('defa7938-d424-4437-89ba-d8ba8bf8a03c', 'US', 10, NULL, 'Second Monday', '2', 'Monday', 'Columbus Day', 10, 'https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Federal'),
	('9949af7d-ddee-4652-aac3-c4667f326b05', 'State', 6, 14, NULL, NULL, NULL, 'Flag Day', 8, 'https://en.wikipedia.org/wiki/State_holidays_in_the_United_States', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Pennsylvania'),
	('c35ff249-9abe-4fba-9be6-d1c2aef904c0', 'State', 2, 12, NULL, NULL, NULL, 'Lincoln''s Birthday', 8, 'https://en.wikipedia.org/wiki/State_holidays_in_the_United_States', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Illinois'),
	('89332d7f-39b3-4353-8fae-7f45ae5016d1', 'US', 12, 25, NULL, NULL, NULL, 'Christmas Day', 10, 'https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Federal'),
	('4a777503-6f8c-4278-b88c-a8f547b6bd2a', 'State', 11, 2, NULL, NULL, NULL, 'Election Day', 8, 'https://en.wikipedia.org/wiki/Election_Day_(United_States)', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Various States'),
	('63fbb6e9-603b-4b89-8c72-75a1d8d70f6e', 'State', 3, 17, NULL, NULL, NULL, 'Evacuation Day', 8, 'https://en.wikipedia.org/wiki/State_holidays_in_the_United_States', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Massachusetts'),
	('cbaf1e66-5890-4521-9de4-7324d1d833da', 'State', 4, 19, NULL, NULL, NULL, 'Patriots'' Day', 8, 'https://en.wikipedia.org/wiki/Patriots%27_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Massachusetts'),
	('2f3bbd47-95a5-4e93-9ea0-bc5c55ea36af', 'State', 11, 11, NULL, NULL, NULL, 'Armistice Day', 8, 'https://en.wikipedia.org/wiki/State_holidays_in_the_United_States', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'North Carolina'),
	('5175086c-354d-4669-8b6a-61f69fc0b99e', 'State', 12, 26, NULL, NULL, NULL, 'Boxing Day', 8, 'https://en.wikipedia.org/wiki/State_holidays_in_the_United_States', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', 'Alaska'),
	('ff9eb921-e95f-4413-8c66-754530e3bdd8', 'Environmental', 2, 2, NULL, NULL, NULL, 'World Marmot Day', 5, 'https://en.wikipedia.org/wiki/World_Marmot_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('ec652e82-b00d-4c84-aa6d-efe771c57f96', 'Environmental', 3, 15, NULL, NULL, NULL, 'Buzzards Day', 5, 'https://en.wikipedia.org/wiki/Buzzards_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('a7a9315f-bdef-4363-9618-15ee7fd8c566', 'Environmental', 2, 2, NULL, NULL, NULL, 'World Pangolin Day', 5, 'https://en.wikipedia.org/wiki/World_Pangolin_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('cfa6a8f0-98f1-4987-94d7-bd5087090dfe', 'Environmental', 3, 14, NULL, NULL, NULL, 'International Day of Action for Rivers', 5, 'https://en.wikipedia.org/wiki/International_Day_of_Action_for_Rivers', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('2d8c0c1a-c4f4-4f80-ac00-a955bef5e351', 'Environmental', 2, 2, NULL, NULL, NULL, 'World Ostrich Day', 5, 'https://en.wikipedia.org/wiki/World_Ostrich_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('9457a6b3-73d3-463c-8e72-308bf48d0858', 'Environmental', 2, 14, NULL, NULL, NULL, 'World Bonobo Day', 5, 'https://en.wikipedia.org/wiki/World_Bonobo_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('6e06509c-ece9-4108-81ed-c91981ab8fc8', 'Environmental', 2, 8, NULL, NULL, NULL, 'World Lizard Day', 5, 'https://en.wikipedia.org/wiki/World_Lizard_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('dd2939c2-97aa-4564-8f8c-e2f56cac75db', 'Environmental', 3, 18, NULL, NULL, NULL, 'Global Recycling Day', 5, 'https://en.wikipedia.org/wiki/Global_Recycling_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('ed54ab81-c1c2-484d-9634-965be3b612cc', 'Environmental', 3, 21, NULL, NULL, NULL, 'World Planting Day', 5, 'https://en.wikipedia.org/wiki/World_Planting_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('f25c12ba-be03-4b29-814a-ba04c8da980f', 'Environmental', 3, 30, NULL, NULL, NULL, 'International Day of Zero Waste', 5, 'https://en.wikipedia.org/wiki/International_Day_of_Zero_Waste', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('c236c394-f29b-4504-bcda-704a0e116e9a', 'Environmental', 3, 21, NULL, NULL, NULL, 'World Wood Day', 5, 'https://en.wikipedia.org/wiki/World_Wood_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('635d5700-9479-40e3-9501-712563384d69', 'Environmental', 3, 22, NULL, NULL, NULL, 'International Seal Day', 5, 'https://en.wikipedia.org/wiki/International_Seal_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('443ce161-cea0-439f-9985-9ca99811cf1d', 'Environmental', 4, 24, NULL, NULL, NULL, 'World Day for Laboratory Animals', 5, 'https://en.wikipedia.org/wiki/World_Day_for_Laboratory_Animals', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('0eeb2ba4-d2ad-4d63-918d-b12186f11ee1', 'Environmental', 5, 2, NULL, NULL, NULL, 'World Tuna Day', 5, 'https://en.wikipedia.org/wiki/World_Tuna_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('60c742ed-8fc9-4150-b577-665f01de294a', 'Environmental', 5, 11, NULL, NULL, NULL, 'Go Public Gardens Days', 5, 'https://en.wikipedia.org/wiki/Go_Public_Gardens_Days', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('130da3f2-cad0-499c-b460-90ef7d4048f6', 'Environmental', 5, 3, NULL, NULL, NULL, 'International Leopard Day', 5, 'https://en.wikipedia.org/wiki/International_Leopard_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('382917f5-3371-403a-b8e6-ba8d6a9a1fa1', 'Environmental', 4, 27, NULL, NULL, NULL, 'International Hyena Day', 5, 'https://en.wikipedia.org/wiki/International_Hyena_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('501074ef-90f7-4966-9f61-f375f30693e3', 'Environmental', 4, 29, NULL, NULL, NULL, 'Day of Remembrance for all Victims of Chemical Warfare', 5, 'https://en.wikipedia.org/wiki/Day_of_Remembrance_for_all_Victims_of_Chemical_Warfare', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('af60fed8-0807-4cbc-a978-aaa1a94d29f1', 'Environmental', 4, 22, NULL, NULL, NULL, 'Earth Day', 5, 'https://en.wikipedia.org/wiki/Earth_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('9f27fa13-ff32-410c-8b5e-3d571e2f99ec', 'Environmental', 4, 8, NULL, NULL, NULL, 'Zoo Lovers Day', 5, 'https://en.wikipedia.org/wiki/Zoo_Lovers_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('5d211b0b-2975-40ce-844c-9fc6251e74d8', 'Environmental', 4, 26, NULL, NULL, NULL, 'Arbor Day', 5, 'https://en.wikipedia.org/wiki/Arbor_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('3aac402f-0423-4b22-b041-5b3153295b0d', 'Environmental', 5, 13, NULL, NULL, NULL, 'World Migratory Bird Day', 5, 'https://en.wikipedia.org/wiki/World_Migratory_Bird_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('a5da6071-a4fd-45bb-8357-2eb71f99eb42', 'Environmental', 5, 22, NULL, NULL, NULL, 'International Day for Biological Diversity', 5, 'https://en.wikipedia.org/wiki/International_Day_for_Biological_Diversity', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('4fc07ef0-4bfb-4542-8687-b3a276ed7550', 'Environmental', 5, 23, NULL, NULL, NULL, 'World Turtle Day', 5, 'https://en.wikipedia.org/wiki/World_Turtle_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('7188eb48-40e3-4d9b-aee0-8106d691729a', 'Environmental', 5, 19, NULL, NULL, NULL, 'Endangered Species Day', 5, 'https://en.wikipedia.org/wiki/Endangered_Species_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('5dc1cae4-3ae0-4ece-ba82-e5fdb46c113b', 'Environmental', 5, 24, NULL, NULL, NULL, 'European Day of Parks', 5, 'https://en.wikipedia.org/wiki/European_Day_of_Parks', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('1d8f5f0c-c7e4-45b5-859f-316f32d65c25', 'Environmental', 6, 11, NULL, NULL, NULL, 'International Lynx Day', 5, 'https://www.worldanimalprotection.org/our-campaigns/sentience/animal-awareness-days/international-lynx-day/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('89101aa9-d4ed-4264-812b-71df4d9b1ce8', 'Environmental', 6, 12, NULL, NULL, NULL, 'National Cougar Day', 5, 'https://mountainlion.org/2023/06/08/national-cougar-day/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('28c3fedf-6cd3-4386-b89f-c333ec9e04b6', 'Environmental', 6, 15, NULL, NULL, NULL, 'Global Wind Day', 5, 'https://en.wikipedia.org/wiki/Global_Wind_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('ed704581-f07d-4deb-a870-4afd71a1e31e', 'Environmental', 6, 22, NULL, NULL, NULL, 'World Camel Day', 5, 'https://en.wikipedia.org/wiki/World_Camel_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('2691d781-c41a-4700-8188-992e9df1f96e', 'Environmental', 7, 1, NULL, NULL, NULL, 'National Postal Service Day (Environmental awareness in logistics)', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('dbec8f56-0c48-4264-bb2b-63914ff144a3', 'Environmental', 5, 28, NULL, NULL, NULL, 'World Dugong Day', 5, 'https://en.wikipedia.org/wiki/World_Dugong_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('1c4c3982-ba57-44a4-bf24-24422166eceb', 'Environmental', 6, 9, NULL, NULL, NULL, 'Coral Triangle Day', 5, 'https://en.wikipedia.org/wiki/Coral_Triangle_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('f61ba8f0-766b-4d72-93da-6b2bcb71fbe1', 'Environmental', 6, 24, NULL, NULL, NULL, 'Black Birders Week', 5, 'https://en.wikipedia.org/wiki/Black_Birders_Week', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('530ff18a-0996-43a9-8c36-5ddc8dea000b', 'Environmental', 6, 8, NULL, NULL, NULL, 'World Oceans Day', 5, 'https://en.wikipedia.org/wiki/World_Oceans_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('388ac008-9428-4613-bb5d-0f654115b0e0', 'Environmental', 5, 29, NULL, NULL, NULL, 'Black Birders Week', 5, 'https://en.wikipedia.org/wiki/Black_Birders_Week', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('c313c585-1f01-405d-82e0-2a8b38b4b38a', 'Environmental', 6, 16, NULL, NULL, NULL, 'World Sea Turtle Day', 5, 'https://en.wikipedia.org/wiki/World_Sea_Turtle_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('fcaa2fe1-ff73-4b33-99b7-5778ea9bd4f9', 'Environmental', 6, 5, NULL, NULL, NULL, 'World Environment Day', 5, 'https://en.wikipedia.org/wiki/World_Environment_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('65bd150c-30b1-42b5-8d84-eab87f2fc8e6', 'Environmental', 9, 1, NULL, NULL, NULL, 'National Wildlife Day', 5, 'https://en.wikipedia.org/wiki/National_Wildlife_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('d3b0dc55-5543-409e-9483-49a1f5ebd2bc', 'Environmental', 9, 16, NULL, NULL, NULL, 'International Ozone Day', 5, 'https://en.wikipedia.org/wiki/International_Day_for_the_Preservation_of_the_Ozone_Layer', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('384dfa66-2b6b-4798-8a68-ff8a7dd82ddf', 'Environmental', 9, 28, NULL, NULL, NULL, 'International Right to Know Day (environmental transparency)', 5, 'https://en.wikipedia.org/wiki/International_Right_to_Know_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('47ebfd6f-3b25-4bd6-9d26-c3da2a791fd2', 'Environmental', 9, 23, NULL, NULL, NULL, 'International Day of Sign Languages (includes environmental accessibility awareness)', 5, 'https://en.wikipedia.org/wiki/International_Day_of_Sign_Languages', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('e7a7fb0e-37fe-44bd-87cf-52b93326fe6f', 'Environmental', 7, 14, NULL, NULL, NULL, 'World Orca Day', 5, 'https://en.wikipedia.org/wiki/World_Orca_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('90f1cfbd-8b25-4385-a79a-e2d4f848154c', 'Environmental', 7, 18, NULL, NULL, NULL, 'Nelson Mandela International Day (encourages environmental service activities)', 5, 'https://en.wikipedia.org/wiki/Nelson_Mandela_International_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('8d37c9f8-1749-416f-b50a-8598ee4ada82', 'Environmental', 9, 25, NULL, NULL, NULL, 'World Rivers Day', 5, 'https://en.wikipedia.org/wiki/World_Rivers_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('7ed17fed-4095-42a2-a830-cf49665154f0', 'Environmental', 7, 17, NULL, NULL, NULL, 'World Day for International Justice (includes environmental crimes awareness)', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('b0a3bdd1-8865-4c20-bc05-63c160af537f', 'Environmental', 7, 19, NULL, NULL, NULL, 'World Orangutan Day', 5, 'https://en.wikipedia.org/wiki/World_Orangutan_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('8a87a214-967b-4c9b-aa69-bbf390619f90', 'Environmental', 9, 22, NULL, NULL, NULL, 'World Car-Free Day', 5, 'https://en.wikipedia.org/wiki/World_Car-Free_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('1dded4c9-1ae5-4419-9c5d-54dfe1705292', 'Environmental', 7, 30, NULL, NULL, NULL, 'World Day Against Trafficking in Persons (includes endangered species trafficking awareness)', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('5a9c96dd-54a4-49ee-9219-af7454a899a9', 'Environmental', 7, 15, NULL, NULL, NULL, 'National Give Something Away Day (promotes sustainability)', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('53d27da8-a072-40e0-b2e4-d868982b7e0a', 'Environmental', 9, 21, NULL, NULL, NULL, 'International Day of Forests', 5, 'https://en.wikipedia.org/wiki/International_Day_of_Forests', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('005055ac-d929-4cad-8db2-2c55c5089151', 'Environmental', 7, 23, NULL, NULL, NULL, 'National Parents’ Day (promotes family sustainability)', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('eee69733-8e52-4b04-b7e8-4eb1f17f1a5b', 'Environmental', 8, 19, NULL, NULL, NULL, 'World Humanitarian Day (includes disaster and climate response awareness)', 5, 'https://en.wikipedia.org/wiki/World_Humanitarian_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('df1df294-6180-4365-a3af-86374746c678', 'Environmental', 9, 29, NULL, NULL, NULL, 'International Day of Awareness of Food Loss and Waste', 5, 'https://en.wikipedia.org/wiki/International_Day_of_Awareness_of_Food_Loss_and_Waste', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('5069c920-9a87-4bf7-b446-b335f8319013', 'Environmental', 10, 24, NULL, NULL, NULL, 'United Nations Day (includes environmental sustainability focus)', 5, 'https://en.wikipedia.org/wiki/United_Nations_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('25881787-eaf1-4858-9c04-3e5fccc2564f', 'Environmental', 10, 17, NULL, NULL, NULL, 'International Day for the Eradication of Poverty (includes environmental justice themes)', 5, 'https://en.wikipedia.org/wiki/International_Day_for_the_Elimination_of_Poverty', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('4cb3e67f-d402-4290-b979-d8f68121276a', 'Environmental', 11, 10, NULL, NULL, NULL, 'World Science Day for Peace and Development (includes environmental science awareness)', 5, 'https://en.wikipedia.org/wiki/World_Science_Day_for_Peace_and_Development', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('af3f5143-a5f4-4001-870d-bf4bc977b83f', 'Environmental', 10, 4, NULL, NULL, NULL, 'World Animal Day', 5, 'https://en.wikipedia.org/wiki/World_Animal_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('fadb444e-94cd-472e-a59c-576984a176aa', 'Food', 9, 29, NULL, NULL, NULL, 'National Coffee Day (United States)', 5, 'https://en.wikipedia.org/wiki/International_Coffee_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('ad312811-4f96-4f44-b55d-a010860970ed', 'Environmental', 11, 16, NULL, NULL, NULL, 'International Day for Tolerance (environmental justice focus)', 5, 'https://en.wikipedia.org/wiki/International_Day_for_Tolerance', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('eb9c679d-c33c-4e11-8397-5fa1d0000607', 'Environmental', 10, 13, NULL, NULL, NULL, 'International Day for Disaster Reduction', 5, 'https://en.wikipedia.org/wiki/International_Day_for_Disaster_Risk_Reduction', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('097d311f-cf82-47e4-8ad2-49c41956850e', 'Environmental', 11, 6, NULL, NULL, NULL, 'International Day for Preventing the Exploitation of the Environment in War and Armed Conflict', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('842ca55d-094e-4535-be09-774c7c796423', 'Environmental', 10, 31, NULL, NULL, NULL, 'World Cities Day (sustainable urban development)', 5, 'https://en.wikipedia.org/wiki/World_Cities_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('39b2a8c2-e4c1-4ccb-a514-7f2bd4bf1b54', 'Environmental', 12, 5, NULL, NULL, NULL, 'World Soil Day', 5, 'https://en.wikipedia.org/wiki/World_Soil_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('dc14a55d-068b-48c6-a824-800e381a8875', 'Environmental', 11, 25, NULL, NULL, NULL, 'International Day for the Elimination of Violence Against Women (includes environmental violence awareness)', 5, 'https://en.wikipedia.org/wiki/International_Day_for_the_Elimination_of_Violence_against_Women', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('37c481d5-10e1-4e8b-a40b-9a7e9f87ca2c', 'Environmental', 12, 14, NULL, NULL, NULL, 'Monkey Day (promotes primate conservation)', 5, 'https://en.wikipedia.org/wiki/Monkey_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('a3ecec03-5f17-4c80-ad03-6f16fc7947b2', 'Environmental', 12, 11, NULL, NULL, NULL, 'International Mountain Day', 5, 'https://en.wikipedia.org/wiki/International_Mountain_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('56c97f3a-1d84-406c-8771-0313bb2b1411', 'Environmental', 12, 20, NULL, NULL, NULL, 'International Human Solidarity Day (includes environmental solidarity themes)', 5, 'https://en.wikipedia.org/wiki/International_Human_Solidarity_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('c695abe9-e4d4-4a49-a327-6c7a57ed5173', 'Environmental', 1, 5, NULL, NULL, NULL, 'National Bird Day', 5, 'https://en.wikipedia.org/wiki/National_Bird_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('ee04f6ec-a8fd-462a-8bad-bf4a6f931b02', 'Environmental', 2, 2, NULL, NULL, NULL, 'World Wetlands Day', 5, 'https://en.wikipedia.org/wiki/World_Wetlands_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('7ff4eae9-a6bd-489a-8417-8d6e7cfd8cae', 'Environmental', 1, 31, NULL, NULL, NULL, 'International Zebra Day', 5, 'https://en.wikipedia.org/wiki/International_Zebra_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('a0d228e7-ba40-4495-a19d-2679d8373de1', 'Environmental', 2, 27, NULL, NULL, NULL, 'International Polar Bear Day', 5, 'https://en.wikipedia.org/wiki/International_Polar_Bear_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('e1d57f00-fd53-40b2-9118-b7a37470a3ac', 'Environmental', 3, 16, NULL, NULL, NULL, 'National Panda Day', 5, 'https://en.wikipedia.org/wiki/National_Panda_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('db66af77-00d1-481b-aecb-61f10579500d', 'Environmental', 3, 3, NULL, NULL, NULL, 'World Wildlife Day', 5, 'https://en.wikipedia.org/wiki/World_Wildlife_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('8e29b5d3-76a4-436c-abfc-d78d2b459aa3', 'Environmental', 3, 20, NULL, NULL, NULL, 'World Frog Day', 5, 'https://en.wikipedia.org/wiki/World_Frog_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('147a051d-1f0d-436d-ad9d-ab771522dd9f', 'Environmental', 2, 15, NULL, NULL, NULL, 'World Hippopotamus Day', 5, 'https://en.wikipedia.org/wiki/World_Hippopotamus_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('8a4ecd5b-5525-45f7-a9ea-8d102eeda5aa', 'Environmental', 3, 15, NULL, NULL, NULL, 'Digital Cleanup Day', 5, 'https://en.wikipedia.org/wiki/Digital_Cleanup_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('0a4eb948-671d-4f3f-b3f4-2c6c69494b53', 'Environmental', 3, 19, NULL, NULL, NULL, 'Taxonomist Appreciation Day', 5, 'https://en.wikipedia.org/wiki/Taxonomist_Appreciation_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('8c6d3923-8f02-4e30-bfaf-503eda36678f', 'Environmental', 3, 20, NULL, NULL, NULL, 'World Sparrow Day', 5, 'https://en.wikipedia.org/wiki/World_Sparrow_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('b17cb902-ea55-4f1a-823a-177c3f681b85', 'Environmental', 3, 18, NULL, NULL, NULL, 'World Serval Day', 5, 'https://en.wikipedia.org/wiki/World_Serval_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('6ead2ab0-711a-466b-b691-0df026feed24', 'Environmental', 3, 15, NULL, NULL, NULL, 'World Consumer Rights Day', 5, 'https://en.wikipedia.org/wiki/World_Consumer_Rights_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('8f771ea7-7b5c-4cf0-bad1-b291d6f2b2e6', 'Environmental', 3, 20, NULL, NULL, NULL, 'World Rewilding Day', 5, 'https://en.wikipedia.org/wiki/World_Rewilding_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('e09bb069-67df-4e86-8d0a-ef74d0c26a96', 'Environmental', 3, 22, NULL, NULL, NULL, 'World Water Day', 5, 'https://en.wikipedia.org/wiki/World_Water_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('3700fbc5-808d-44b9-8c4f-c6db385b4464', 'Environmental', 4, 23, NULL, NULL, NULL, 'International Pallas''s Cat Day', 5, 'https://pallascats.org/education/', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('f38972e3-77d4-4170-9c2b-59ac17f11c8b', 'Environmental', 4, 7, NULL, NULL, NULL, 'International Beaver Day', 5, 'https://en.wikipedia.org/wiki/International_Beaver_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('99e2827d-4c79-4846-bb1d-0fb89ef8dcc5', 'Environmental', 3, 23, NULL, NULL, NULL, 'World Meteorological Day', 5, 'https://en.wikipedia.org/wiki/World_Meteorological_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('aa9e7977-84a4-4f48-bb1d-8c1b1c983a47', 'Environmental', 4, 17, NULL, NULL, NULL, 'Bat Appreciation Day', 5, 'https://en.wikipedia.org/wiki/Bat_Appreciation_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('a55543de-47f8-4bf4-801d-434a976e9626', 'Environmental', 4, 27, NULL, NULL, NULL, 'World Tapir Day', 5, 'https://en.wikipedia.org/wiki/World_Tapir_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('f663f24e-8314-4b41-9193-ee63d3731480', 'Environmental', 4, 4, NULL, NULL, NULL, 'World Rat Day', 5, 'https://en.wikipedia.org/wiki/World_Rat_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('6ff253c3-7a1a-4db2-b1e3-3c7e63b6cb39', 'Environmental', 4, 3, NULL, NULL, NULL, 'World Aquatic Animal Day', 5, 'https://en.wikipedia.org/wiki/World_Aquatic_Animal_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('ccf33ec1-0c9d-4f04-ad36-5dc4c0ac6cb2', 'Environmental', 5, 8, NULL, NULL, NULL, 'World Donkey Day', 5, 'https://en.wikipedia.org/wiki/World_Donkey_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('495418da-cfdd-4413-a2a8-7dbdc1332c84', 'Environmental', 5, 3, NULL, NULL, NULL, 'Wild Koala Day', 5, 'https://en.wikipedia.org/wiki/Wild_Koala_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('a297f655-9b39-44ee-a48f-a987c6197d92', 'Environmental', 5, 4, NULL, NULL, NULL, 'Greenery Day', 5, 'https://en.wikipedia.org/wiki/Greenery_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('965425dc-f925-4bd8-b522-efc86b7884aa', 'Environmental', 5, 13, NULL, NULL, NULL, 'World Binturong Day', 5, 'https://en.wikipedia.org/wiki/World_Binturong_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('de5bc795-3241-4380-93ef-f5b0147d0e8d', 'Environmental', 5, 19, NULL, NULL, NULL, 'Bike-to-Work Day', 5, 'https://en.wikipedia.org/wiki/Bike-to-Work_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('e6afd0fb-01e9-4657-91ac-13c7971132f9', 'Environmental', 5, 20, NULL, NULL, NULL, 'World Bee Day', 5, 'https://en.wikipedia.org/wiki/World_Bee_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('7fa81f0a-536a-445e-adb3-57850324cef1', 'Environmental', 6, 3, NULL, NULL, NULL, 'World Bicycle Day', 5, 'https://en.wikipedia.org/wiki/World_Bicycle_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('ed9fcf8b-6c5e-48c7-ba82-2cb850d5a79e', 'Environmental', 5, 31, NULL, NULL, NULL, 'World No Tobacco Day', 5, 'https://en.wikipedia.org/wiki/World_No_Tobacco_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('be10aa6e-83a8-41e4-bfc4-04f82bfe94f7', 'Environmental', 5, 31, NULL, NULL, NULL, 'World Parrot Day', 5, 'https://en.wikipedia.org/wiki/World_Parrot_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('9da8542d-a81d-4dcb-a3d9-6bbaaf281d16', 'Environmental', 6, 2, NULL, NULL, NULL, 'World Peatlands Day', 5, 'https://en.wikipedia.org/wiki/World_Peatlands_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('38d3dd3a-9144-4aca-806b-2b2c704f7648', 'Environmental', 6, 1, NULL, NULL, NULL, 'World Reef Day', 5, 'https://en.wikipedia.org/wiki/World_Reef_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('c75a3d6e-fc85-4243-9179-a47ba1421cdd', 'Environmental', 6, 17, NULL, NULL, NULL, 'World Day to Combat Desertification and Drought', 5, 'https://en.wikipedia.org/wiki/World_Day_to_Combat_Desertification_and_Drought', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('5acba5a2-d8c9-41c9-8226-1b87d8f4d2a4', 'Environmental', 6, 17, NULL, NULL, NULL, 'World Croc Day', 5, 'https://en.wikipedia.org/wiki/World_Croc_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('fdbcc6cc-5cc1-4e09-9c73-be5e7e5a590b', 'Environmental', 6, 20, NULL, NULL, NULL, 'World Horseshoe Crab Day', 5, 'https://en.wikipedia.org/wiki/World_Horseshoe_Crab_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('923f6dd9-c38f-4009-9392-012ec293d4f6', 'Environmental', 6, 22, NULL, NULL, NULL, 'World Rainforest Day', 5, 'https://en.wikipedia.org/wiki/World_Rainforest_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('704d631b-36ba-4fae-92f5-394faa033c2b', 'Environmental', 6, 25, NULL, NULL, NULL, 'World Decarbonisation Day', 5, 'https://en.wikipedia.org/wiki/World_Decarbonisation_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('aca509aa-b749-4c5c-9232-286ff3b51dfb', 'Environmental', 7, 11, NULL, NULL, NULL, 'World Population Day', 5, 'https://en.wikipedia.org/wiki/World_Population_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('c09319e1-2acb-476e-a2ed-ce3814c65cbc', 'Environmental', 7, 14, NULL, NULL, NULL, 'Shark Awareness Day', 5, 'https://en.wikipedia.org/wiki/Shark_Awareness_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('f46e7fbe-fbf0-4074-90e2-63e6072d6b0c', 'Environmental', 7, 14, NULL, NULL, NULL, 'World Chimpanzee Day', 5, 'https://en.wikipedia.org/wiki/World_Chimpanzee_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('c0bf0b58-4aa9-42ad-87a6-8761387a3803', 'Environmental', 8, 22, NULL, NULL, NULL, 'National Tooth Fairy Day (environmental campaigns in schools)', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('7475cb03-54a7-47d7-8b5e-64b3b11eba7d', 'Environmental', 7, 28, NULL, NULL, NULL, 'World Nature Conservation Day', 5, 'https://en.wikipedia.org/wiki/World_Nature_Conservation_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('5ff5e965-5ea8-4c38-aa90-b34b66137ded', 'Environmental', 8, 1, NULL, NULL, NULL, 'World Lungfish Day', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('d9618c77-a235-4d2b-b212-5fe58a75cc3e', 'Environmental', 8, 26, NULL, NULL, NULL, 'Women''s Equality Day (includes environmental justice themes)', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('bd95424b-c00a-415b-b521-de8dcc32ab11', 'Environmental', 8, 13, NULL, NULL, NULL, 'World Elephant Day', 5, 'https://en.wikipedia.org/wiki/World_Elephant_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('61b63f64-73c4-453c-88fc-71f6d9d58714', 'Environmental', 8, 9, NULL, NULL, NULL, 'National Book Lovers Day (promotes environmental education)', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('e62c62ce-4dfb-43be-a8af-0cbb0ee928ef', 'Environmental', 7, 29, NULL, NULL, NULL, 'International Tiger Day', 5, 'https://en.wikipedia.org/wiki/International_Tiger_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('c5115105-c609-45c0-986d-11d2ddd1fad0', 'Environmental', 8, 8, NULL, NULL, NULL, 'World Cat Day', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('5774299f-eb12-4fd2-855d-8d5bc4299757', 'Environmental', 8, 30, NULL, NULL, NULL, 'International Day of the Victims of Enforced Disappearances (includes environmental defenders awareness)', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('77634538-74e4-4904-a798-6035c8486aff', 'Environmental', 8, 12, NULL, NULL, NULL, 'International Youth Day (focus on youth engagement in sustainability)', 5, 'https://en.wikipedia.org/wiki/International_Youth_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('4a481b31-058e-4768-8f52-edf348a60f53', 'Environmental', 9, 20, NULL, NULL, NULL, 'International Day of Peace (includes environmental peace and sustainability)', 5, 'https://en.wikipedia.org/wiki/International_Day_of_Peace', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('76a23d36-ca64-48be-8120-f54507631737', 'Environmental', 8, 30, NULL, NULL, NULL, 'World Whale Shark Day', 5, 'https://en.wikipedia.org/wiki/World_Whale_Shark_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('6096ad59-8251-4fb7-b5cf-324d6a3ef53a', 'Environmental', 10, 1, NULL, NULL, NULL, 'International Coffee Day (sustainable coffee focus)', 5, 'https://en.wikipedia.org/wiki/International_Coffee_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('6f91f686-5f0c-4222-a4fb-5e8ebe1094da', 'Environmental', 10, 16, NULL, NULL, NULL, 'World Food Day', 5, 'https://en.wikipedia.org/wiki/World_Food_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('7011261c-c6b3-4d6b-a135-d019233bf208', 'Environmental', 9, 30, NULL, NULL, NULL, 'World Maritime Day (sustainable ocean focus)', 5, 'https://en.wikipedia.org/wiki/World_Maritime_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('9399b91d-4d3e-4771-a731-f4780620231f', 'Environmental', 9, 27, NULL, NULL, NULL, 'World Tourism Day (focus on sustainable tourism)', 5, 'https://en.wikipedia.org/wiki/World_Tourism_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('5cba8725-1bd8-4d04-9cff-71d181f52771', 'Environmental', 10, 14, NULL, NULL, NULL, 'World Standards Day (includes environmental standards awareness)', 5, 'https://en.wikipedia.org/wiki/World_Standards_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('1861c4d9-d077-4b8a-ae9c-3c171c3b68c4', 'Environmental', 10, 5, NULL, NULL, NULL, 'World Teachers’ Day (includes environmental education)', 5, 'https://en.wikipedia.org/wiki/World_Teachers%27_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('a27a7948-28dd-489a-83df-5219da392055', 'Environmental', 12, 22, NULL, NULL, NULL, 'National Mathematics Day (environmental statistics awareness)', 5, 'https://en.wikipedia.org/wiki/List_of_environmental_dates', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('6c7fc512-2924-496a-af36-ad59fcdc4789', 'Environmental', 12, 29, NULL, NULL, NULL, 'Endangered Species Day (alternate observance)', 5, 'https://en.wikipedia.org/wiki/Endangered_Species_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('5a45c1e8-0d47-44eb-958a-32edf95c1c52', 'Environmental', 11, 20, NULL, NULL, NULL, 'Africa Industrialization Day (includes environmental sustainability)', 5, 'https://en.wikipedia.org/wiki/Africa_Industrialization_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL),
	('488c210f-0ca6-4d8a-829f-e88cca2dc9e1', 'Environmental', 11, 21, NULL, NULL, NULL, 'World Fisheries Day', 5, 'https://en.wikipedia.org/wiki/World_Fisheries_Day', '2026-03-21 20:43:56.491059-04', '2026-03-21 20:43:56.491059-04', NULL) ON CONFLICT DO NOTHING;



INSERT INTO "public"."industries" VALUES
	('355eff18-2776-4104-a4f6-d2c59c23a02f', 'Real Estate', '2026-03-18 21:47:03.861725-04'),
	('e129800b-79bc-45bb-8eea-9b26e5f03ad5', 'Crypto', '2026-03-18 21:47:03.861725-04'),
	('c56d0500-fda9-4c2e-95d3-6a3d44bf99d0', 'Marketing', '2026-03-18 21:47:03.861725-04'),
	('97f756ed-921e-4110-b9ff-8b1dbeaef349', 'Gardening', '2026-03-18 21:47:03.861725-04'),
	('a49cd7ad-1a47-4a18-b62a-8fc5d9b9ac12', 'Legal', '2026-03-18 21:47:03.861725-04'),
	('f70aa754-3f4a-4ea6-a8e8-9b46b162298a', 'Other', '2026-03-18 21:47:03.861725-04') ON CONFLICT DO NOTHING;



INSERT INTO "public"."monetization_options" VALUES
	('715ceb46-1e63-4cd1-bf44-cd57cd705efe', 'Ads', 'ads', '2026-03-18 21:28:04.384555-04'),
	('29eb83d8-1a3b-4da5-a73b-1c37528b9da7', 'Affiliate Marketing', 'affiliate_marketing', '2026-03-18 21:28:04.384555-04'),
	('a8ace787-1f0d-4585-864c-38a314cccf6d', 'Book Sales', 'book_sales', '2026-03-18 21:28:04.384555-04'),
	('97d6a908-50f1-4830-8ebe-4696a045d8f7', 'Course Sales', 'course_sales', '2026-03-18 21:28:04.384555-04'),
	('c091c324-5976-4f53-92fe-c2dfea41dd7f', 'Physical Products', 'physical_products', '2026-03-18 21:28:04.384555-04'),
	('ce812863-b25a-4d8b-bd27-dcf8ca7ef47a', 'Selling Leads', 'selling_leads', '2026-03-18 21:28:04.384555-04'),
	('4d4d8d0d-c317-483d-9946-01a036c484e0', 'Services', 'services', '2026-03-18 21:28:04.384555-04'),
	('8acd77d8-7302-4bd5-81a6-a97cb67e7728', 'Software/SAAS Sales', 'software_saas_sales', '2026-03-18 21:28:04.384555-04') ON CONFLICT DO NOTHING;



INSERT INTO "public"."platforms" VALUES
	('5900112a-e569-4860-8710-9877522ad6ea', 'Newsletter', 'newsletter', '2026-03-18 21:28:04.384555-04'),
	('f23e4579-07e5-4e07-91f8-5fb39dac4db2', 'Other', 'other', '2026-03-18 21:28:04.384555-04'),
	('11efc078-ac75-4389-9d16-b681ce6df507', 'Quora', 'quora', '2026-03-18 21:28:04.384555-04'),
	('6394f6e0-2869-4616-a2e1-154772f48628', 'Reddit', 'reddit', '2026-03-18 21:28:04.384555-04'),
	('de26f9dd-a233-41be-b21f-424af5ba0dd0', 'SnapChat', 'snapchat', '2026-03-18 21:28:04.384555-04'),
	('b94344dc-1ebe-4117-bcf4-614c87b1c4a0', 'bluesky', 'bluesky', '2026-03-18 21:28:04.384555-04'),
	('e76e8bf2-596b-41b1-9fd4-be2a5c02ef07', 'facebook', 'facebook', '2026-03-18 21:28:04.384555-04'),
	('8863b026-139c-476f-a841-edb3b2f70dc9', 'instagram', 'instagram', '2026-03-18 21:28:04.384555-04'),
	('eba683dc-2400-43e3-a08b-c70ecd497c5d', 'linkedin', 'linkedin', '2026-03-18 21:28:04.384555-04'),
	('39409a61-93b1-40a4-8787-fee4cbdcdc9f', 'pinterest', 'pinterest', '2026-03-18 21:28:04.384555-04'),
	('639287f8-c248-4c8a-a634-baa35e44dff2', 'threads', 'threads', '2026-03-18 21:28:04.384555-04'),
	('0ee30c48-8e4d-4cf7-9232-f40b9f6b820f', 'tiktok', 'tiktok', '2026-03-18 21:28:04.384555-04'),
	('fd9196c8-33d6-4b9f-a28b-25baa3547c9d', 'twitter', 'twitter', '2026-03-18 21:28:04.384555-04'),
	('31249306-372d-44d5-a012-6e6e490563b2', 'youtube', 'youtube', '2026-03-18 21:28:04.384555-04') ON CONFLICT DO NOTHING;



INSERT INTO "public"."template_component_kinds" VALUES
	('section', 'Section', 'Chapter break — one title.', 'section', '[{"key": "TITLE", "type": "text", "required": true, "maxLength": 60}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}], "defaults": {"TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}}}', '{break}', 20, true, '2026-09-06 09:28:30.959922-04', '2026-09-06 09:29:31.761-04'),
	('title_body', 'Title and paragraph', 'Title with a paragraph of body copy.', 'content', '[{"key": "TITLE", "type": "text", "required": true, "maxLength": 80}, {"key": "BODY", "type": "text", "required": true, "maxLength": 400}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}], "defaults": {"BODY": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}}}', '{text}', 30, true, '2026-09-06 09:28:31.016102-04', '2026-09-06 09:29:31.761-04'),
	('title_bullets', 'Title and bullets', 'Title plus a bulleted list. Default: one line every 2s, lines stay on.', 'content', '[{"key": "TITLE", "type": "text", "required": true, "maxLength": 80}, {"key": "BODY", "hint": "Newline or markdown bullets", "type": "text", "multi": true, "required": true}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}], "defaults": {"BODY": {"enter": "slide-left", "stack": "accumulate", "recipe": "sequence_lines", "inDuration": 0.5, "secondsPerItem": 2}, "TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}}}', '{text,list}', 40, true, '2026-09-06 09:28:31.049636-04', '2026-09-06 09:29:31.761-04'),
	('media_frame', 'Title and media', 'Title with a large still or video.', 'content', '[{"key": "TITLE", "type": "text", "required": true, "maxLength": 80}, {"key": "MEDIA", "type": "media", "multi": true, "required": true}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"MEDIA": {"enter": "fade", "recipe": "hold"}, "TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}}}', '{media}', 70, true, '2026-09-06 09:28:31.17214-04', '2026-09-06 09:29:31.761-04'),
	('full_bleed', 'Full-bleed media', 'Media fills the frame with a title overlay.', 'content', '[{"key": "MEDIA", "type": "media", "required": true}, {"key": "TITLE", "type": "text", "required": true, "maxLength": 80}]', '{"color": "#000000"}', '{"options": [{"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"MEDIA": {"recipe": "cover"}, "TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}}}', '{media}', 80, true, '2026-09-06 09:28:31.201752-04', '2026-09-06 09:29:31.761-04'),
	('quote', 'Quote', 'Large quote with delayed attribution.', 'content', '[{"key": "QUOTE", "type": "text", "required": true, "maxLength": 240}, {"key": "ATTRIBUTION", "type": "text", "required": false, "maxLength": 80}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}], "defaults": {"QUOTE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "ATTRIBUTION": {"enter": "slide-up", "recipe": "all_at_once", "inDuration": 0.5}}}', '{quote}', 120, true, '2026-09-06 09:28:31.387627-04', '2026-09-06 09:29:31.761-04'),
	('three_up', 'Three cards', 'Title plus three cards that stagger in left to right.', 'content', '[{"key": "TITLE", "type": "text", "required": true, "maxLength": 80}, {"key": "ITEM_1", "type": "text", "required": true, "maxLength": 80}, {"key": "ITEM_2", "type": "text", "required": true, "maxLength": 80}, {"key": "ITEM_3", "type": "text", "required": true, "maxLength": 80}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}], "defaults": {"TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "ITEM_1": {"enter": "pop", "recipe": "all_at_once", "inDuration": 0.4}, "ITEM_2": {"enter": "pop", "recipe": "all_at_once", "inDuration": 0.4}, "ITEM_3": {"enter": "pop", "recipe": "all_at_once", "inDuration": 0.4}}}', '{cards}', 140, true, '2026-09-06 09:28:31.452024-04', '2026-09-06 09:29:31.761-04'),
	('two_column', 'Two columns', 'Title plus left and right body columns.', 'content', '[{"key": "TITLE", "type": "text", "required": true, "maxLength": 80}, {"key": "BODY_LEFT", "type": "text", "multi": true, "required": true}, {"key": "BODY_RIGHT", "type": "text", "multi": true, "required": true}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}], "defaults": {"TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "BODY_LEFT": {"enter": "slide-left", "stack": "accumulate", "recipe": "sequence_lines", "inDuration": 0.5, "secondsPerItem": 2}, "BODY_RIGHT": {"enter": "slide-left", "stack": "accumulate", "recipe": "sequence_lines", "inDuration": 0.5, "secondsPerItem": 2}}}', '{text,compare}', 110, true, '2026-09-06 09:28:31.356229-04', '2026-09-06 09:29:31.761-04'),
	('stat', 'Stat', 'Big number, label, and context.', 'content', '[{"key": "STAT", "type": "text", "required": true, "maxLength": 24}, {"key": "LABEL", "type": "text", "required": false, "maxLength": 40}, {"key": "CONTEXT", "type": "text", "required": false, "maxLength": 160}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}], "defaults": {"STAT": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "LABEL": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "CONTEXT": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}}}', '{stat}', 130, true, '2026-09-06 09:28:31.420413-04', '2026-09-06 09:29:31.761-04'),
	('footage', 'Footage', 'Full-bleed clip, crop-to-fill.', 'footage', '[{"key": "CLIP_SRC", "type": "video", "required": true}]', '{"color": "#000000"}', '{"options": [{"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"CLIP_SRC": {"recipe": "cover"}}}', '{footage}', 160, true, '2026-09-06 09:28:31.511941-04', '2026-09-06 09:29:31.761-04'),
	('fitted_media_captions', 'Fitted media + captions', 'Contained clip with karaoke captions in the opposite bar.', 'footage', '[{"key": "CLIP_SRC", "type": "video", "required": true}, {"key": "CAPTIONS", "type": "captions", "required": false}]', '{"color": "#000000"}', '{"options": [{"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"CLIP_SRC": {"recipe": "contain", "barFill": "black", "verticalAlign": 0.5}}}', '{footage,fitted,captions}', 210, true, '2026-09-06 09:28:31.708514-04', '2026-09-06 09:29:31.761-04'),
	('fitted_media', 'Fitted media', 'Contain a mismatched clip (9:16 in 16:9 or the reverse) with letterbox/pillarbox.', 'footage', '[{"key": "CLIP_SRC", "type": "video", "required": true}]', '{"color": "#000000"}', '{"options": [{"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"CLIP_SRC": {"recipe": "contain", "barFill": "black", "verticalAlign": 0.5}}}', '{footage,fitted}', 190, true, '2026-09-06 09:28:31.643934-04', '2026-09-06 09:29:31.761-04'),
	('fitted_media_title', 'Fitted media + title', 'Contained clip with 2–3 lines of title in the leftover bar.', 'footage', '[{"key": "CLIP_SRC", "type": "video", "required": true}, {"key": "TITLE", "type": "text", "required": true, "maxLength": 120}]', '{"color": "#000000"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}, {"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "CLIP_SRC": {"recipe": "contain", "barFill": "black", "verticalAlign": 0.5}}}', '{footage,fitted}', 200, true, '2026-09-06 09:28:31.67703-04', '2026-09-06 09:29:31.761-04'),
	('split_media_end', 'Copy then media', 'Title and body first, then media (bottom on portrait, right on landscape).', 'content', '[{"key": "TITLE", "type": "text", "required": true, "maxLength": 80}, {"key": "BODY", "type": "text", "multi": true, "required": false}, {"key": "MEDIA", "type": "media", "required": true}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}, {"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"BODY": {"enter": "slide-left", "stack": "accumulate", "recipe": "sequence_lines", "inDuration": 0.5, "secondsPerItem": 2}, "MEDIA": {"enter": "fade", "recipe": "hold"}, "TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}}}', '{split,media}', 60, true, '2026-09-06 09:28:31.139767-04', '2026-09-06 09:29:31.761-04'),
	('media_sequence', 'Media sequence', 'Full-frame still slideshow (crossfade by default).', 'content', '[{"key": "MEDIA", "type": "media", "multi": true, "required": true}]', '{"color": "#000000"}', '{"options": [{"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"MEDIA": {"enter": "fade", "recipe": "crossfade", "secondsPerItem": 3}}}', '{media,slideshow}', 90, true, '2026-09-06 09:28:31.258921-04', '2026-09-06 09:29:31.761-04'),
	('cta', 'Call to action', 'Closing card with title, body, and CTA line.', 'outro', '[{"key": "TITLE", "type": "text", "required": true, "maxLength": 80}, {"key": "BODY", "type": "text", "required": false, "maxLength": 160}, {"key": "CTA", "type": "text", "required": true, "maxLength": 80}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}], "defaults": {"CTA": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "BODY": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}}}', '{close}', 150, true, '2026-09-06 09:28:31.482549-04', '2026-09-06 09:29:31.761-04'),
	('slideshow', 'AI slideshow', 'Expander: plans N inner slides from SOURCE/MEDIA, each an atomic catalog kind. Repeatable; sits beside footage and CTAs.', 'expander', '[{"key": "SOURCE", "hint": "Long-form text or PDF extract", "type": "text", "required": true}, {"key": "MEDIA", "type": "media", "multi": true, "required": false}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}], "defaults": {}}', '{expander,slideshow}', 230, true, '2026-09-06 09:28:31.774862-04', '2026-09-06 09:29:31.761-04'),
	('title', 'Title', 'Opening card: large title and optional subtitle.', 'title', '[{"key": "TITLE", "hint": "Headline", "type": "text", "required": true, "maxLength": 80}, {"key": "SUBTITLE", "type": "text", "required": false, "maxLength": 120}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}], "defaults": {"TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "SUBTITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}}}', '{open}', 10, true, '2026-09-06 09:28:30.88117-04', '2026-09-06 09:29:31.761-04'),
	('split_media_start', 'Media then copy', 'Media first (top on portrait, left on landscape), then title and body.', 'content', '[{"key": "TITLE", "type": "text", "required": true, "maxLength": 80}, {"key": "MEDIA", "type": "media", "required": true}, {"key": "BODY", "type": "text", "multi": true, "required": false}]', '{"color": "#0a0a0a"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}, {"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"BODY": {"enter": "slide-left", "stack": "accumulate", "recipe": "sequence_lines", "inDuration": 0.5, "secondsPerItem": 2}, "MEDIA": {"enter": "fade", "recipe": "hold"}, "TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}}}', '{split,media}', 50, true, '2026-09-06 09:28:31.105305-04', '2026-09-06 09:29:31.761-04'),
	('media_sequence_title', 'Titled media sequence', 'Title plus a still reel.', 'content', '[{"key": "TITLE", "type": "text", "required": true, "maxLength": 80}, {"key": "MEDIA", "type": "media", "multi": true, "required": true}]', '{"color": "#000000"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}, {"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"MEDIA": {"enter": "fade", "recipe": "crossfade", "secondsPerItem": 3}, "TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}}}', '{media,slideshow}', 100, true, '2026-09-06 09:28:31.296946-04', '2026-09-06 09:29:31.761-04'),
	('footage_title', 'Footage with title', 'Full-bleed clip with a title overlay.', 'footage', '[{"key": "CLIP_SRC", "type": "video", "required": true}, {"key": "TITLE", "type": "text", "required": true, "maxLength": 80}]', '{"color": "#000000"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}, {"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "CLIP_SRC": {"recipe": "cover"}}}', '{footage}', 170, true, '2026-09-06 09:28:31.569746-04', '2026-09-06 09:29:31.761-04'),
	('footage_lower_third', 'Footage lower third', 'Full-bleed clip with name/title over the lower third.', 'footage', '[{"key": "CLIP_SRC", "type": "video", "required": true}, {"key": "TITLE", "type": "text", "required": true, "maxLength": 80}, {"key": "BODY", "type": "text", "required": false, "maxLength": 80}]', '{"color": "#000000"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}, {"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"BODY": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "CLIP_SRC": {"recipe": "cover"}}}', '{footage}', 180, true, '2026-09-06 09:28:31.609409-04', '2026-09-06 09:29:31.761-04'),
	('fitted_media_title_captions', 'Fitted media + title + captions', 'White title (2–3 lines) in the primary bar, contained media centered, karaoke captions in the other bar.', 'footage', '[{"key": "CLIP_SRC", "type": "video", "required": true}, {"key": "TITLE", "type": "text", "required": true, "maxLength": 120}, {"key": "CAPTIONS", "type": "captions", "required": false}]', '{"color": "#000000"}', '{"options": [{"id": "all_at_once", "when": "titles and short labels", "params": {"enter": "fade"}}, {"id": "stagger_lines", "when": "fast line build, not a pause per bullet", "params": {"enter": "slide-up"}}, {"id": "sequence_lines", "when": "3–6 bullets; wait ~2s per line", "params": {"enter": "slide-left", "stack": "accumulate", "secondsPerItem": 2}}, {"id": "alternate_lr", "when": "kinetic bullets left then right", "params": {"stack": "accumulate", "secondsPerItem": 2}}, {"id": "with_speech", "when": "narration on; wait for each line to be spoken", "params": {"stack": "accumulate"}}, {"id": "hold", "when": "single still or clip"}, {"id": "ken_burns", "when": "one photo that should feel alive"}, {"id": "sequence", "when": "3–8 photos in one zone"}, {"id": "crossfade", "when": "photo slideshow"}, {"id": "alternate_push", "when": "left, then right, then fade"}, {"id": "cover", "when": "matching-ratio footage, crop-to-fill"}, {"id": "contain", "when": "mismatched ratio, letterbox/pillarbox"}], "defaults": {"TITLE": {"enter": "fade", "recipe": "all_at_once", "inDuration": 0.5}, "CLIP_SRC": {"recipe": "contain", "barFill": "black", "verticalAlign": 0.5}}}', '{footage,fitted,captions}', 220, true, '2026-09-06 09:28:31.744966-04', '2026-09-06 09:29:31.761-04'),
	('user_graphic', 'My graphic', 'A graphic saved from the timeline. The kind itself is in template_components.kind_def.', 'content', '[]', '{"color": "#00000000"}', '{"options": [], "defaults": {}}', '{graphic,user}', 9000, true, '2026-11-01 20:31:11.649854-05', '2026-11-01 20:31:11.649854-05') ON CONFLICT DO NOTHING;



INSERT INTO "public"."trial_credit_limits" VALUES
	('cloud_transcribe', 30, 'user', 'cloud', true),
	('vision_index', 30, 'user', 'cloud', true),
	('comfy_generation', 5, 'user', 'cloud', false),
	('director_revision', 5, 'scope', 'cloud', false),
	('director_video', 30, 'user', 'cloud', false) ON CONFLICT DO NOTHING;



INSERT INTO "public"."trial_pool_limits" VALUES
	('cloud', 30) ON CONFLICT DO NOTHING;



INSERT INTO "public"."youtube_categories" VALUES
	(1, 'Film & Animation', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(2, 'Autos & Vehicles', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(15, 'Pets & Animals', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(19, 'Travel & Events', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(20, 'Gaming', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(18, 'Short Movies', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(17, 'Sports', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(23, 'Comedy', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(24, 'Entertainment', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(21, 'Videoblogging', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(10, 'Music', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(22, 'People & Blogs', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(31, 'Anime/Animation', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(27, 'Education', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(26, 'Howto & Style', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(25, 'News & Politics', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(32, 'Action/Adventure', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(40, 'Sci-Fi/Fantasy', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(42, 'Shorts', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(34, 'Comedy', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(38, 'Foreign', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(39, 'Horror', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(36, 'Drama', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(30, 'Movies', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(43, 'Shows', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(28, 'Science & Technology', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(35, 'Documentary', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(37, 'Family', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(41, 'Thriller', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(44, 'Trailers', '2026-03-21 19:44:18.657009-04', '2026-03-21 19:44:18.657009-04'),
	(29, 'Nonprofits & Activism', '2026-03-21 19:44:18.657009-04', '2026-12-02 04:35:39.511535-05'),
	(33, 'Classics', '2026-03-21 19:44:18.657009-04', '2026-12-02 04:35:39.511535-05') ON CONFLICT DO NOTHING;



INSERT INTO "public"."youtube_countries" VALUES
	('AR', 'Argentina', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('IS', 'Iceland', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('MD', 'Moldova', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('NO', 'Norway', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('PG', 'Papua New Guinea', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('UA', 'Ukraine', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('VE', 'Venezuela', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('AI', 'Anguilla', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('AW', 'Aruba', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('VG', 'British Virgin Islands', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('KY', 'Cayman Islands', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('MS', 'Montserrat', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('TC', 'Turks and Caicos Islands', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('VI', 'U.S. Virgin Islands', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('BM', 'Bermuda', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('FK', 'Falkland Islands', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('FO', 'Faroe Islands', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('GL', 'Greenland', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('SH', 'Saint Helena', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('PM', 'Saint Pierre and Miquelon', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('SJ', 'Svalbard and Jan Mayen', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('GF', 'French Guiana', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('GP', 'Guadeloupe', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('MQ', 'Martinique', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('YT', 'Mayotte', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('RE', 'Réunion', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('AS', 'American Samoa', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('PF', 'French Polynesia', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('GU', 'Guam', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('NC', 'New Caledonia', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('NF', 'Norfolk Island', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('MP', 'Northern Mariana Islands', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('WF', 'Wallis and Futuna', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('IO', 'British Indian Ocean Territory', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('EH', 'Western Sahara', '2026-12-02 04:33:49.565084-05', '2026-12-02 04:33:49.565084-05'),
	('AU', 'Australia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('BH', 'Bahrain', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('BD', 'Bangladesh', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('DZ', 'Algeria', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('BE', 'Belgium', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('BR', 'Brazil', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('AT', 'Austria', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('AM', 'Armenia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('BG', 'Bulgaria', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('BA', 'Bosnia and Herzegovina', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('AZ', 'Azerbaijan', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('BO', 'Bolivia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('CO', 'Colombia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('HR', 'Croatia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('CL', 'Chile', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('CA', 'Canada', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('CR', 'Costa Rica', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('CZ', 'Czechia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('DO', 'Dominican Republic', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('EC', 'Ecuador', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('DK', 'Denmark', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('CY', 'Cyprus', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('KH', 'Cambodia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('GE', 'Georgia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('EE', 'Estonia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('JM', 'Jamaica', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('LU', 'Luxembourg', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('NG', 'Nigeria', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('AE', 'United Arab Emirates', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('JO', 'Jordan', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('KW', 'Kuwait', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('ME', 'Montenegro', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('TW', 'Taiwan', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('JP', 'Japan', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('MK', 'North Macedonia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('OM', 'Oman', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('SA', 'Saudi Arabia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('LY', 'Libya', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('NI', 'Nicaragua', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('PR', 'Puerto Rico', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('LV', 'Latvia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('PY', 'Paraguay', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('LT', 'Lithuania', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('SN', 'Senegal', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('HK', 'Hong Kong', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('LI', 'Liechtenstein', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('GH', 'Ghana', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('KR', 'South Korea', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('ZW', 'Zimbabwe', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('SV', 'El Salvador', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('IQ', 'Iraq', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('MY', 'Malaysia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('GI', 'Gibraltar', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('LK', 'Sri Lanka', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('TH', 'Thailand', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('SE', 'Sweden', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('NL', 'Netherlands', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('RS', 'Serbia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('FI', 'Finland', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('FR', 'France', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('DE', 'Germany', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('IE', 'Ireland', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('KE', 'Kenya', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('PH', 'Philippines', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('PE', 'Peru', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('YE', 'Yemen', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('ID', 'Indonesia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('IN', 'India', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('HN', 'Honduras', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('HU', 'Hungary', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('MX', 'Mexico', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('NZ', 'New Zealand', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('GB', 'United Kingdom', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('UG', 'Uganda', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('MT', 'Malta', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('NP', 'Nepal', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('PK', 'Pakistan', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('PA', 'Panama', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('QA', 'Qatar', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('RO', 'Romania', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('LB', 'Lebanon', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('SI', 'Slovenia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('LA', 'Laos', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('MA', 'Morocco', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('PT', 'Portugal', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('CH', 'Switzerland', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('ES', 'Spain', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('GR', 'Greece', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('SG', 'Singapore', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('SK', 'Slovakia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('US', 'United States', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('UY', 'Uruguay', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('GT', 'Guatemala', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('PL', 'Poland', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('TR', 'Turkey', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('TN', 'Tunisia', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('EG', 'Egypt', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('VN', 'Vietnam', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('IL', 'Israel', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('IT', 'Italy', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('KZ', 'Kazakhstan', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('ZA', 'South Africa', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04'),
	('TZ', 'Tanzania', '2026-03-21 18:52:51.673351-04', '2026-03-21 18:54:45.588297-04') ON CONFLICT DO NOTHING;

-- Privileges: exactly the app's, not the new project's defaults
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated;
GRANT USAGE ON SCHEMA "public" TO "anon";
GRANT USAGE ON SCHEMA "public" TO "authenticated";
GRANT USAGE ON SCHEMA "public" TO "service_role";
GRANT USAGE ON SCHEMA "public" TO "postgres";
REVOKE ALL ON FUNCTION "public"."access_code_counts"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."access_code_counts"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."bought_credits_used"("p_user_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."bought_credits_used"("p_user_id" "uuid") TO "service_role";
REVOKE ALL ON FUNCTION "public"."bump_page_count"("p_page" "uuid", "p_block" "text", "p_kind" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."bump_page_count"("p_page" "uuid", "p_block" "text", "p_kind" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."claim_access_code"("p_product" "uuid", "p_code" "text", "p_user" "uuid", "p_note" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."claim_access_code"("p_product" "uuid", "p_code" "text", "p_user" "uuid", "p_note" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."claim_guest_handle"("p_page" "uuid", "p_handle" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."claim_guest_handle"("p_page" "uuid", "p_handle" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."claim_handle"("p_user" "uuid", "p_handle" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."claim_handle"("p_user" "uuid", "p_handle" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."claim_mcp_jobs_v2"("p_runner_kind" "text", "p_instance_id" "text", "p_lanes" "text"[], "p_limit" integer, "p_user_id" "text", "p_grace" "jsonb", "p_adopt" boolean, "p_page" boolean, "p_skip_user_ids" "text"[], "p_exclude_ids" "uuid"[], "p_job_ids" "uuid"[], "p_peek" boolean, "p_claimed_by" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."claim_mcp_jobs_v2"("p_runner_kind" "text", "p_instance_id" "text", "p_lanes" "text"[], "p_limit" integer, "p_user_id" "text", "p_grace" "jsonb", "p_adopt" boolean, "p_page" boolean, "p_skip_user_ids" "text"[], "p_exclude_ids" "uuid"[], "p_job_ids" "uuid"[], "p_peek" boolean, "p_claimed_by" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."claim_trial"("p_user_id" "uuid", "p_ip_hash" "text", "p_max_accounts" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."claim_trial"("p_user_id" "uuid", "p_ip_hash" "text", "p_max_accounts" integer) TO "service_role";
REVOKE ALL ON FUNCTION "public"."consume_bought_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid", "p_total" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."consume_bought_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid", "p_total" integer) TO "service_role";
REVOKE ALL ON FUNCTION "public"."consume_trial_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid", "p_scope" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."consume_trial_credit"("p_user_id" "uuid", "p_bucket" "text", "p_ref_id" "text", "p_job_id" "uuid", "p_scope" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."count_storage_refs"("p_ref" "text", "p_user" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."count_storage_refs"("p_ref" "text", "p_user" "uuid") TO "service_role";
REVOKE ALL ON FUNCTION "public"."count_storage_url_refs"("p_url" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."count_storage_url_refs"("p_url" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."fill_moment_spans"("p_provider" "text", "p_file_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."fill_moment_spans"("p_provider" "text", "p_file_id" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."finish_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_status" "text", "p_result" "jsonb", "p_error" "text", "p_duration_ms" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."finish_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_status" "text", "p_result" "jsonb", "p_error" "text", "p_duration_ms" integer) TO "service_role";
REVOKE ALL ON FUNCTION "public"."fleet_agent_unlock"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."fleet_agent_unlock"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."get_pool_storage_usage"("p_user_ids" "uuid"[], "p_shared_location_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."get_pool_storage_usage"("p_user_ids" "uuid"[], "p_shared_location_id" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."get_user_storage_stats"("p_user_prefix" "text", "p_bucket_ids" "text"[]) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."get_user_storage_stats"("p_user_prefix" "text", "p_bucket_ids" "text"[]) TO "service_role";
REVOKE ALL ON FUNCTION "public"."get_user_storage_usage"("p_user_id" "uuid", "p_shared_location_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."get_user_storage_usage"("p_user_id" "uuid", "p_shared_location_id" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."library_set_owner"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."library_set_owner"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."list_user_storage_files"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_limit" integer, "p_offset" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."list_user_storage_files"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_limit" integer, "p_offset" integer) TO "service_role";
REVOKE ALL ON FUNCTION "public"."mcp_job_adopt_quiet_ms"("p_lane" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_adopt_quiet_ms"("p_lane" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."mcp_job_holder_state"("p_status" "text", "p_error" "text", "p_lease_owner" "text", "p_lease_epoch" integer, "p_owner" "text", "p_epoch" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_holder_state"("p_status" "text", "p_error" "text", "p_lease_owner" "text", "p_lease_epoch" integer, "p_owner" "text", "p_epoch" integer) TO "service_role";
REVOKE ALL ON FUNCTION "public"."mcp_job_lane_for"("p_tool" "text", "p_args" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_lane_for"("p_tool" "text", "p_args" "jsonb") TO "service_role";
REVOKE ALL ON FUNCTION "public"."mcp_job_lease_ms"("p_lane" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_lease_ms"("p_lane" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."mcp_job_priority_for"("p_args" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_priority_for"("p_args" "jsonb") TO "service_role";
REVOKE ALL ON FUNCTION "public"."mcp_job_runner_kinds_for"("p_tool" "text", "p_args" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_runner_kinds_for"("p_tool" "text", "p_args" "jsonb") TO "service_role";
REVOKE ALL ON FUNCTION "public"."mcp_job_soft_pin_ms"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_job_soft_pin_ms"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."mcp_jobs_backfill_lanes"("p_limit" integer, "p_after_created_at" timestamp with time zone, "p_after_id" "uuid", "p_refill" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_jobs_backfill_lanes"("p_limit" integer, "p_after_created_at" timestamp with time zone, "p_after_id" "uuid", "p_refill" boolean) TO "service_role";
REVOKE ALL ON FUNCTION "public"."mcp_jobs_fill_host_tag"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_jobs_fill_host_tag"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."mcp_jobs_fill_lane"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mcp_jobs_fill_lane"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."media_provenance_keep_exclusion"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."media_provenance_keep_exclusion"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."merge_users"("p_from" "uuid", "p_into" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."merge_users"("p_from" "uuid", "p_into" "uuid") TO "service_role";
REVOKE ALL ON FUNCTION "public"."persist_vision_chunk"("p" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."persist_vision_chunk"("p" "jsonb") TO "service_role";
GRANT ALL ON TABLE "public"."provider_file_index" TO "service_role";
REVOKE ALL ON FUNCTION "public"."provider_file_index_find_names"("p_user_id" "text", "p_provider" "text", "p_location_id" "text", "p_query" "text", "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."provider_file_index_find_names"("p_user_id" "text", "p_provider" "text", "p_location_id" "text", "p_query" "text", "p_limit" integer) TO "service_role";
REVOKE ALL ON FUNCTION "public"."release_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_not_before_ms" integer, "p_args_patch" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."release_mcp_job"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_not_before_ms" integer, "p_args_patch" "jsonb") TO "service_role";
REVOKE ALL ON FUNCTION "public"."renew_mcp_job_lease"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_progress" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."renew_mcp_job_lease"("p_job_id" "uuid", "p_owner" "text", "p_epoch" integer, "p_progress" "jsonb") TO "service_role";
REVOKE ALL ON FUNCTION "public"."replace_storage_ref"("p_old" "text", "p_new" "text", "p_user" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."replace_storage_ref"("p_old" "text", "p_new" "text", "p_user" "uuid") TO "service_role";
REVOKE ALL ON FUNCTION "public"."replace_storage_ref_column"("p_table" "text", "p_column" "text", "p_old" "text"[], "p_new" "text"[]) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."replace_storage_ref_column"("p_table" "text", "p_column" "text", "p_old" "text"[], "p_new" "text"[]) TO "service_role";
REVOKE ALL ON FUNCTION "public"."replace_storage_ref_job_results"("p_old" "text"[], "p_new" "text"[], "p_user" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."replace_storage_ref_job_results"("p_old" "text"[], "p_new" "text"[], "p_user" "uuid") TO "service_role";
REVOKE ALL ON FUNCTION "public"."replace_storage_url"("p_old" "text", "p_new" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."replace_storage_url"("p_old" "text", "p_new" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."reserve_upload_link_bytes"("p_jti" "uuid", "p_session_id" "text", "p_bytes" bigint, "p_new_file" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."reserve_upload_link_bytes"("p_jti" "uuid", "p_session_id" "text", "p_bytes" bigint, "p_new_file" boolean) TO "service_role";
REVOKE ALL ON FUNCTION "public"."resolve_user_storage_object"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_object_id" "uuid", "p_basename" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."resolve_user_storage_object"("p_user_prefix" "text", "p_bucket_ids" "text"[], "p_object_id" "uuid", "p_basename" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."search_file_coverage"("p_providers" "text"[], "p_file_ids" "text"[], "p_caption_q" "text", "p_ocr_q" "text", "p_terms" "text"[]) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."search_file_coverage"("p_providers" "text"[], "p_file_ids" "text"[], "p_caption_q" "text", "p_ocr_q" "text", "p_terms" "text"[]) TO "service_role";
REVOKE ALL ON FUNCTION "public"."search_moments"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."search_moments"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) TO "service_role";
REVOKE ALL ON FUNCTION "public"."search_tags"("p_providers" "text"[], "p_file_ids" "text"[], "p_terms" "text"[], "p_from" double precision, "p_to" double precision, "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."search_tags"("p_providers" "text"[], "p_file_ids" "text"[], "p_terms" "text"[], "p_from" double precision, "p_to" double precision, "p_limit" integer) TO "service_role";
REVOKE ALL ON FUNCTION "public"."search_text_regions"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."search_text_regions"("p_providers" "text"[], "p_file_ids" "text"[], "p_q" "text", "p_from" double precision, "p_to" double precision, "p_limit" integer) TO "service_role";
REVOKE ALL ON FUNCTION "public"."shared_ghl_location_id"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."shared_ghl_location_id"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."source_file_add_alias"("p_from_provider" "text", "p_from_file_id" "text", "p_provider" "text", "p_file_id" "text", "p_offset_ms" integer, "p_user_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_add_alias"("p_from_provider" "text", "p_from_file_id" "text", "p_provider" "text", "p_file_id" "text", "p_offset_ms" integer, "p_user_id" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."source_file_address_derived"("p_provider" "text", "p_file_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_address_derived"("p_provider" "text", "p_file_id" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."source_file_fingerprint_matches"("p_size_bytes" bigint, "p_fingerprint" "text", "p_user_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_fingerprint_matches"("p_size_bytes" bigint, "p_fingerprint" "text", "p_user_id" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."source_file_has_derived"("p_canonical_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_has_derived"("p_canonical_id" "uuid") TO "service_role";
REVOKE ALL ON FUNCTION "public"."source_file_ids"("p_providers" "text"[], "p_file_ids" "text"[], "p_create" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_ids"("p_providers" "text"[], "p_file_ids" "text"[], "p_create" boolean) TO "service_role";
REVOKE ALL ON FUNCTION "public"."source_file_join_parts"("p_provider" "text", "p_file_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_join_parts"("p_provider" "text", "p_file_id" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."source_file_part_spans"("p_providers" "text"[], "p_file_ids" "text"[]) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_part_spans"("p_providers" "text"[], "p_file_ids" "text"[]) TO "service_role";
REVOKE ALL ON FUNCTION "public"."source_file_remove_alias"("p_provider" "text", "p_file_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_remove_alias"("p_provider" "text", "p_file_id" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."source_file_set_fingerprint"("p_provider" "text", "p_file_id" "text", "p_size_bytes" bigint, "p_fingerprint" "text", "p_duration_ms" integer, "p_user_id" "text", "p_merge" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_set_fingerprint"("p_provider" "text", "p_file_id" "text", "p_size_bytes" bigint, "p_fingerprint" "text", "p_duration_ms" integer, "p_user_id" "text", "p_merge" boolean) TO "service_role";
REVOKE ALL ON FUNCTION "public"."source_file_unmerge"("p_provider" "text", "p_file_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."source_file_unmerge"("p_provider" "text", "p_file_id" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."stale_guest_handle"("p_handle" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."stale_guest_handle"("p_handle" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."storage_objects_fill_store"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."storage_objects_fill_store"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."storage_ref_columns"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."storage_ref_columns"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."storage_url_columns"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."storage_url_columns"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."sync_shared_ghl_location_id"("p_from_env" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."sync_shared_ghl_location_id"("p_from_env" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."touch_page_from_entries"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."touch_page_from_entries"() TO "service_role";
REVOKE ALL ON FUNCTION "public"."trial_credits_used"("p_user_id" "uuid", "p_bucket" "text", "p_scope" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."trial_credits_used"("p_user_id" "uuid", "p_bucket" "text", "p_scope" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."trial_cycle_anchor"("p_user_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."trial_cycle_anchor"("p_user_id" "uuid") TO "service_role";
REVOKE ALL ON FUNCTION "public"."trial_cycle_bounds"("p_user_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."trial_cycle_bounds"("p_user_id" "uuid") TO "service_role";
REVOKE ALL ON FUNCTION "public"."trial_pool_balance"("p_user_id" "uuid", "p_pool" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."trial_pool_balance"("p_user_id" "uuid", "p_pool" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."trial_pool_used"("p_user_id" "uuid", "p_pool" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."trial_pool_used"("p_user_id" "uuid", "p_pool" "text") TO "service_role";
REVOKE ALL ON FUNCTION "public"."try_fleet_agent_lock"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."try_fleet_agent_lock"() TO "service_role";
GRANT ALL ON TABLE "public"."access_claims" TO "service_role";
GRANT ALL ON TABLE "public"."access_code_batches" TO "service_role";
GRANT ALL ON TABLE "public"."access_code_uses" TO "service_role";
GRANT ALL ON TABLE "public"."access_codes" TO "service_role";
GRANT ALL ON TABLE "public"."access_grants" TO "service_role";
GRANT ALL ON TABLE "public"."access_products" TO "service_role";
GRANT ALL ON TABLE "public"."affiliate_link_pages" TO "service_role";
GRANT ALL ON TABLE "public"."affiliate_links" TO "service_role";
GRANT ALL ON TABLE "public"."agent_jobs" TO "service_role";
GRANT ALL ON TABLE "public"."ai_director_chat_shares" TO "service_role";
GRANT ALL ON TABLE "public"."ai_director_chats" TO "service_role";
GRANT ALL ON TABLE "public"."api_keys" TO "service_role";
GRANT ALL ON TABLE "public"."avatar_clips" TO "service_role";
GRANT ALL ON TABLE "public"."avatar_content_posts" TO "service_role";
GRANT ALL ON TABLE "public"."avatar_generation_segments" TO "service_role";
GRANT ALL ON TABLE "public"."avatar_generations" TO "service_role";
GRANT ALL ON TABLE "public"."avatar_invites" TO "service_role";
GRANT ALL ON TABLE "public"."avatar_shares" TO "service_role";
GRANT ALL ON TABLE "public"."bcp47_language_tags" TO "service_role";
GRANT ALL ON TABLE "public"."browser_ai_device_ceiling" TO "service_role";
GRANT ALL ON TABLE "public"."browser_ai_telemetry" TO "service_role";
GRANT ALL ON SEQUENCE "public"."browser_ai_telemetry_id_seq" TO "service_role";
GRANT ALL ON TABLE "public"."clip_links" TO "service_role";
GRANT ALL ON TABLE "public"."cloned_voice_invites" TO "service_role";
GRANT ALL ON TABLE "public"."cloned_voice_shares" TO "service_role";
GRANT ALL ON TABLE "public"."cloud_credit_spends" TO "service_role";
GRANT ALL ON TABLE "public"."community_bans" TO "service_role";
GRANT ALL ON TABLE "public"."community_boards" TO "service_role";
GRANT ALL ON TABLE "public"."community_email_optouts" TO "service_role";
GRANT ALL ON TABLE "public"."community_posts" TO "service_role";
GRANT ALL ON TABLE "public"."community_reports" TO "service_role";
GRANT ALL ON TABLE "public"."community_threads" TO "service_role";
GRANT ALL ON TABLE "public"."compute_connections" TO "service_role";
GRANT ALL ON TABLE "public"."device_ai_preferences" TO "service_role";
GRANT ALL ON TABLE "public"."device_sessions" TO "service_role";
GRANT ALL ON TABLE "public"."editor_sessions" TO "service_role";
GRANT ALL ON TABLE "public"."entitlement_comps" TO "service_role";
GRANT ALL ON TABLE "public"."external_media_transcripts" TO "service_role";
GRANT ALL ON TABLE "public"."firstpromoter_events" TO "service_role";
GRANT ALL ON TABLE "public"."fleet_agent_lock" TO "service_role";
GRANT ALL ON TABLE "public"."fleet_agent_schedules" TO "service_role";
GRANT ALL ON TABLE "public"."fleet_demand_samples" TO "service_role";
GRANT ALL ON TABLE "public"."fleet_hardware_perf" TO "service_role";
GRANT ALL ON TABLE "public"."fleet_job_samples" TO "service_role";
GRANT ALL ON TABLE "public"."fleet_machine_minutes" TO "service_role";
GRANT ALL ON TABLE "public"."fleet_status" TO "service_role";
GRANT ALL ON TABLE "public"."following" TO "service_role";
GRANT ALL ON TABLE "public"."following_accounts" TO "service_role";
GRANT ALL ON TABLE "public"."following_addresses" TO "service_role";
GRANT ALL ON TABLE "public"."following_emails" TO "service_role";
GRANT ALL ON TABLE "public"."following_notes" TO "service_role";
GRANT ALL ON TABLE "public"."following_phones" TO "service_role";
GRANT ALL ON TABLE "public"."following_wallets" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_connection_keys" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_connection_users" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_connections" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_external_auth_codes" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_external_auth_refresh_tokens" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_locations" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_referrals" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_scheduled_posts" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_subaccount_users" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_workflow_backends" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_workflow_limits" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_workflow_runs" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_workflow_subscriptions" TO "service_role";
GRANT ALL ON TABLE "public"."ghl_workflow_sweeps" TO "service_role";
GRANT ALL ON TABLE "public"."gpu_machine_connections" TO "service_role";
GRANT ALL ON TABLE "public"."handles" TO "service_role";
GRANT ALL ON TABLE "public"."help_facts" TO "service_role";
GRANT ALL ON TABLE "public"."holiday_types" TO "service_role";
GRANT ALL ON TABLE "public"."holidays" TO "service_role";
GRANT ALL ON TABLE "public"."host_apps" TO "service_role";
GRANT ALL ON TABLE "public"."host_connections" TO "service_role";
GRANT ALL ON TABLE "public"."host_launch_nonces" TO "service_role";
GRANT ALL ON TABLE "public"."host_usage" TO "service_role";
GRANT ALL ON TABLE "public"."host_users" TO "service_role";
GRANT ALL ON TABLE "public"."image_generation_prompts" TO "service_role";
GRANT ALL ON TABLE "public"."industries" TO "service_role";
GRANT ALL ON TABLE "public"."inspiration_libraries" TO "service_role";
GRANT ALL ON TABLE "public"."inspiration_library_invites" TO "service_role";
GRANT ALL ON TABLE "public"."inspiration_library_items" TO "service_role";
GRANT ALL ON TABLE "public"."inspiration_library_shares" TO "service_role";
GRANT ALL ON TABLE "public"."integration_settings" TO "service_role";
GRANT ALL ON TABLE "public"."learn_clients" TO "service_role";
GRANT ALL ON TABLE "public"."learn_links" TO "service_role";
GRANT ALL ON TABLE "public"."library_folders" TO "service_role";
GRANT ALL ON TABLE "public"."library_items" TO "service_role";
GRANT ALL ON TABLE "public"."lifetime_licenses" TO "service_role";
GRANT ALL ON TABLE "public"."livestream_playlist_items" TO "service_role";
GRANT ALL ON TABLE "public"."livestream_playlists" TO "service_role";
GRANT ALL ON TABLE "public"."livestream_user_state" TO "service_role";
GRANT ALL ON TABLE "public"."machine_capabilities" TO "service_role";
GRANT ALL ON TABLE "public"."marketing_events" TO "service_role";
GRANT ALL ON TABLE "public"."marketing_subscriptions" TO "service_role";
GRANT ALL ON TABLE "public"."mcp_job_llm_answers" TO "service_role";
GRANT ALL ON TABLE "public"."mcp_job_results" TO "service_role";
GRANT ALL ON TABLE "public"."mcp_jobs" TO "service_role";
GRANT ALL ON TABLE "public"."mcp_tool_calls" TO "service_role";
GRANT ALL ON TABLE "public"."mcp_tool_calls_daily" TO "service_role";
GRANT ALL ON SEQUENCE "public"."mcp_tool_calls_id_seq" TO "service_role";
GRANT ALL ON TABLE "public"."media_audit_log" TO "service_role";
GRANT ALL ON TABLE "public"."media_files" TO "service_role";
GRANT ALL ON TABLE "public"."media_invites" TO "service_role";
GRANT ALL ON TABLE "public"."media_provenance" TO "service_role";
GRANT ALL ON TABLE "public"."media_shares" TO "service_role";
GRANT ALL ON TABLE "public"."monetization_options" TO "service_role";
GRANT ALL ON TABLE "public"."niche_pattern_cards" TO "service_role";
GRANT ALL ON TABLE "public"."oauth_clients" TO "service_role";
GRANT ALL ON TABLE "public"."oauth_codes" TO "service_role";
GRANT ALL ON TABLE "public"."oauth_tokens" TO "service_role";
GRANT ALL ON TABLE "public"."object_invites" TO "service_role";
GRANT ALL ON TABLE "public"."object_shares" TO "service_role";
GRANT ALL ON TABLE "public"."own_cloud_connections" TO "service_role";
GRANT ALL ON TABLE "public"."page_counts" TO "service_role";
GRANT ALL ON TABLE "public"."page_entries" TO "service_role";
GRANT ALL ON TABLE "public"."page_kinds" TO "service_role";
GRANT ALL ON TABLE "public"."page_reports" TO "service_role";
GRANT ALL ON TABLE "public"."pages" TO "service_role";
GRANT ALL ON TABLE "public"."payment_events" TO "service_role";
GRANT ALL ON TABLE "public"."payment_orders" TO "service_role";
GRANT ALL ON TABLE "public"."payment_subscriptions" TO "service_role";
GRANT ALL ON TABLE "public"."pipeline_avatar_calendars" TO "service_role";
GRANT ALL ON TABLE "public"."pipeline_configs" TO "service_role";
GRANT ALL ON TABLE "public"."pipeline_invites" TO "service_role";
GRANT ALL ON TABLE "public"."pipeline_queue" TO "service_role";
GRANT ALL ON TABLE "public"."pipeline_rss_feeds" TO "service_role";
GRANT ALL ON TABLE "public"."pipeline_rss_items" TO "service_role";
GRANT ALL ON TABLE "public"."pipeline_shares" TO "service_role";
GRANT ALL ON TABLE "public"."pipeline_website_pages" TO "service_role";
GRANT ALL ON TABLE "public"."pipeline_website_sources" TO "service_role";
GRANT ALL ON TABLE "public"."platforms" TO "service_role";
GRANT ALL ON TABLE "public"."posting_rules" TO "service_role";
GRANT ALL ON TABLE "public"."product_lab_item_documents" TO "service_role";
GRANT ALL ON TABLE "public"."product_lab_offer_invites" TO "service_role";
GRANT ALL ON TABLE "public"."product_lab_offer_shares" TO "service_role";
GRANT ALL ON TABLE "public"."product_lab_offers" TO "service_role";
GRANT ALL ON TABLE "public"."product_lab_stack_items" TO "service_role";
GRANT ALL ON TABLE "public"."provider_file_walks" TO "service_role";
GRANT ALL ON TABLE "public"."provider_folder_listings" TO "service_role";
GRANT ALL ON TABLE "public"."provider_usage" TO "service_role";
GRANT ALL ON TABLE "public"."publish_receipts" TO "service_role";
GRANT ALL ON TABLE "public"."publisher_connections" TO "service_role";
GRANT ALL ON TABLE "public"."referral_buyers" TO "service_role";
GRANT ALL ON TABLE "public"."referral_codes" TO "service_role";
GRANT ALL ON TABLE "public"."referrals" TO "service_role";
GRANT ALL ON TABLE "public"."scheduled_tool_calls" TO "service_role";
GRANT ALL ON TABLE "public"."set_invites" TO "service_role";
GRANT ALL ON TABLE "public"."set_shares" TO "service_role";
GRANT ALL ON TABLE "public"."share_links" TO "service_role";
GRANT ALL ON TABLE "public"."shared_items" TO "service_role";
GRANT ALL ON TABLE "public"."shared_sources" TO "service_role";
GRANT ALL ON TABLE "public"."shotstack_renders" TO "service_role";
GRANT ALL ON TABLE "public"."shotstack_templates" TO "service_role";
GRANT ALL ON TABLE "public"."site_plugin_versions" TO "service_role";
GRANT ALL ON TABLE "public"."site_plugins" TO "service_role";
GRANT ALL ON TABLE "public"."site_settings" TO "service_role";
GRANT ALL ON TABLE "public"."social_boards" TO "service_role";
GRANT ALL ON TABLE "public"."social_connection_shares" TO "service_role";
GRANT ALL ON TABLE "public"."source_appearance_embeddings" TO "service_role";
GRANT ALL ON TABLE "public"."source_card_builds" TO "service_role";
GRANT ALL ON TABLE "public"."source_card_signposts" TO "service_role";
GRANT ALL ON TABLE "public"."source_cards" TO "service_role";
GRANT ALL ON TABLE "public"."source_character_matches" TO "service_role";
GRANT ALL ON TABLE "public"."source_entity_tags" TO "service_role";
GRANT ALL ON TABLE "public"."source_face_embeddings" TO "service_role";
GRANT ALL ON TABLE "public"."source_file_aliases" TO "service_role";
GRANT ALL ON TABLE "public"."source_files" TO "service_role";
GRANT ALL ON TABLE "public"."source_moments" TO "service_role";
GRANT ALL ON TABLE "public"."source_object_file_matches" TO "service_role";
GRANT ALL ON TABLE "public"."source_object_tags" TO "service_role";
GRANT ALL ON TABLE "public"."source_person_links" TO "service_role";
GRANT ALL ON TABLE "public"."source_record_marks" TO "service_role";
GRANT ALL ON TABLE "public"."source_segment_embeddings" TO "service_role";
GRANT ALL ON TABLE "public"."source_segment_index" TO "service_role";
GRANT ALL ON TABLE "public"."source_speaker_parts" TO "service_role";
GRANT ALL ON TABLE "public"."source_speaker_turns" TO "service_role";
GRANT ALL ON TABLE "public"."source_speakers" TO "service_role";
GRANT ALL ON TABLE "public"."source_text_regions" TO "service_role";
GRANT ALL ON TABLE "public"."source_user_groups" TO "service_role";
GRANT ALL ON TABLE "public"."source_vision_index" TO "service_role";
GRANT ALL ON TABLE "public"."storage_connections" TO "service_role";
GRANT ALL ON TABLE "public"."storage_copy_claims" TO "service_role";
GRANT ALL ON TABLE "public"."storage_objects" TO "service_role";
GRANT ALL ON TABLE "public"."storyline_invites" TO "service_role";
GRANT ALL ON TABLE "public"."storyline_outputs" TO "service_role";
GRANT ALL ON TABLE "public"."storyline_pipeline_links" TO "service_role";
GRANT ALL ON TABLE "public"."storyline_scenes" TO "service_role";
GRANT ALL ON TABLE "public"."storyline_shares" TO "service_role";
GRANT ALL ON TABLE "public"."support_messages" TO "service_role";
GRANT ALL ON TABLE "public"."support_threads" TO "service_role";
GRANT ALL ON TABLE "public"."team_invites" TO "service_role";
GRANT ALL ON TABLE "public"."team_members" TO "service_role";
GRANT ALL ON TABLE "public"."teams" TO "service_role";
GRANT ALL ON TABLE "public"."template_component_kinds" TO "service_role";
GRANT ALL ON TABLE "public"."template_components" TO "service_role";
GRANT ALL ON TABLE "public"."template_packs" TO "service_role";
GRANT ALL ON TABLE "public"."training_courses" TO "service_role";
GRANT ALL ON TABLE "public"."training_lessons" TO "service_role";
GRANT ALL ON TABLE "public"."training_progress" TO "service_role";
GRANT ALL ON TABLE "public"."transcribe_chunks" TO "service_role";
GRANT ALL ON TABLE "public"."transcript_user_edits" TO "service_role";
GRANT ALL ON TABLE "public"."trend_topics" TO "service_role";
GRANT ALL ON TABLE "public"."trial_claims" TO "service_role";
GRANT ALL ON TABLE "public"."trial_credit_limits" TO "service_role";
GRANT ALL ON TABLE "public"."trial_credit_usage" TO "service_role";
GRANT ALL ON TABLE "public"."trial_pool_limits" TO "service_role";
GRANT ALL ON TABLE "public"."tts_cloned_voices" TO "service_role";
GRANT ALL ON TABLE "public"."upgrade_events" TO "service_role";
GRANT ALL ON SEQUENCE "public"."upgrade_events_id_seq" TO "service_role";
GRANT ALL ON TABLE "public"."upkeep_runs" TO "service_role";
GRANT ALL ON TABLE "public"."upload_link_usage" TO "service_role";
GRANT ALL ON TABLE "public"."upload_post_accounts" TO "service_role";
GRANT ALL ON TABLE "public"."user_ai_preferences" TO "service_role";
GRANT ALL ON TABLE "public"."user_avatars" TO "service_role";
GRANT ALL ON TABLE "public"."user_entitlements" TO "service_role";
GRANT ALL ON TABLE "public"."user_interviews" TO "service_role";
GRANT ALL ON TABLE "public"."user_llm_key_uses" TO "service_role";
GRANT ALL ON TABLE "public"."user_llm_keys" TO "service_role";
GRANT ALL ON TABLE "public"."user_objects" TO "service_role";
GRANT ALL ON TABLE "public"."user_places" TO "service_role";
GRANT ALL ON TABLE "public"."user_provider_credentials" TO "service_role";
GRANT ALL ON TABLE "public"."user_sets" TO "service_role";
GRANT ALL ON TABLE "public"."user_social_connections" TO "service_role";
GRANT ALL ON TABLE "public"."user_storylines" TO "service_role";
GRANT ALL ON TABLE "public"."user_tool_servers" TO "service_role";
GRANT ALL ON TABLE "public"."users" TO "service_role";
GRANT ALL ON TABLE "public"."video_generation_prompts" TO "service_role";
GRANT ALL ON TABLE "public"."viral_analyses" TO "service_role";
GRANT ALL ON TABLE "public"."viral_formats" TO "service_role";
GRANT ALL ON TABLE "public"."viral_references" TO "service_role";
GRANT ALL ON TABLE "public"."worker_instances" TO "service_role";
GRANT ALL ON TABLE "public"."worker_user_assignments" TO "service_role";
GRANT ALL ON TABLE "public"."youtube_categories" TO "service_role";
GRANT ALL ON TABLE "public"."youtube_countries" TO "service_role";

-- Access rules: in public, anon and authenticated get nothing
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
DO $do$
DECLARE
	f record;
BEGIN
	FOR f IN
		SELECT p.oid::regprocedure AS fn
		FROM pg_proc p
		WHERE p.pronamespace = 'public'::regnamespace
			AND p.prokind IN ('f', 'p')
			AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
	LOOP
		EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.fn);
		EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.fn);
	END LOOP;
END
$do$;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
