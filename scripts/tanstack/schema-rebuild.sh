#!/usr/bin/env bash
# Rebuilds supabase/schema.sql on this computer, with no Supabase project: a throwaway Postgres is
# loaded with the current schema.sql, the migrations in supabase/migrations/ are applied to it in
# order, and scripts/tanstack/schema-file.mjs writes the file again from the result.
#
#   scripts/tanstack/schema-rebuild.sh            rewrite schema.sql (migrations stay)
#   scripts/tanstack/schema-rebuild.sh --squash   and remove the migrations it now holds
#
# Needs Postgres 17 or newer with the pgvector extension (`brew install postgresql@18 pgvector`).
# PG_BIN names the folder with initdb, pg_ctl, psql and pg_dump when they are not on the PATH.
#
# Squash only what every install has already run: /setup and `pnpm db:push` offer an install the
# migrations newer than UPGRADE_FLOOR (lib/setup/upgrades.ts), and a removed file is offered to nobody.
# After a squash, set UPGRADE_FLOOR to the file's new "Migrations through" version.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PG_BIN="${PG_BIN:-$(dirname "$(command -v initdb || echo /opt/homebrew/opt/postgresql@18/bin/initdb)")}"
PORT="${SCHEMA_REBUILD_PORT:-54329}"
WORK="$(mktemp -d)"
SQUASH=""
[ "${1:-}" = "--squash" ] && SQUASH=1

q() { "$PG_BIN/psql" -h 127.0.0.1 -p "$PORT" -U postgres -q -v ON_ERROR_STOP=1 "$@"; }
stop() { "$PG_BIN/pg_ctl" -D "$WORK/data" stop -m fast >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap stop EXIT

"$PG_BIN/initdb" -D "$WORK/data" -U postgres -A trust -E UTF8 >/dev/null
"$PG_BIN/pg_ctl" -D "$WORK/data" -o "-p $PORT -c listen_addresses=127.0.0.1 -k $WORK" -l "$WORK/log" -w start >/dev/null

# What a new Supabase project has before the app's schema: its roles, its own schemas and tables the
# schema names, and the default privileges it gives the API roles on what postgres creates in public.
q -d postgres <<'SQL'
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create database schema_rebuild;
SQL
q -d schema_rebuild <<'SQL'
create schema extensions;
create schema vault;
create schema storage;
create schema auth;
create table storage.buckets (id text primary key, name text not null, public boolean default false);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid, created_at timestamptz default now(), metadata jsonb);
create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create function auth.role() returns text language sql stable as $$ select null::text $$;
create function auth.jwt() returns jsonb language sql stable as $$ select null::jsonb $$;
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
SQL

# The current file. supabase_vault exists only on Supabase: that one statement is left out here,
# and schema-file.mjs writes it back.
grep -v '^CREATE EXTENSION IF NOT EXISTS "supabase_vault" ' "$ROOT/supabase/schema.sql" > "$WORK/schema.sql"
q -d schema_rebuild -f "$WORK/schema.sql" >/dev/null

BASELINE="$(sed -n 's/^-- Migrations through: \([0-9]\{14\}\)$/\1/p' "$ROOT/supabase/schema.sql" | head -1)"
APPLIED=()
for file in "$ROOT"/supabase/migrations/*.sql; do
	[ -e "$file" ] || continue
	version="$(basename "$file" | cut -c1-14)"
	if [ "$version" \> "$BASELINE" ]; then
		echo "  applying $(basename "$file")"
		q -d schema_rebuild -1 -f "$file" >/dev/null
		BASELINE="$version"
		APPLIED+=("$file")
	fi
done

PG_DUMP="$PG_BIN/pg_dump" SCHEMA_DATABASE_URL="postgres://postgres@127.0.0.1:$PORT/schema_rebuild" SCHEMA_BASELINE="$BASELINE" node "$ROOT/scripts/tanstack/schema-file.mjs"

if [ -n "$SQUASH" ] && [ "${#APPLIED[@]}" -gt 0 ]; then
	rm "${APPLIED[@]}"
	echo "Removed ${#APPLIED[@]} migration(s) now in schema.sql. Set UPGRADE_FLOOR in lib/setup/upgrades.ts to $BASELINE."
fi
