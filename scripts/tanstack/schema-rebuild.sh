#!/usr/bin/env bash
# Rebuilds supabase/schema.sql on this computer, with no Supabase project: a throwaway Postgres is
# loaded with the current schema.sql, the migrations in supabase/migrations/ are applied to it in
# order, and scripts/tanstack/schema-file.mjs writes the file again from the result.
#
#   scripts/tanstack/schema-rebuild.sh            rewrite schema.sql (migrations stay)
#   scripts/tanstack/schema-rebuild.sh --squash   and remove the migrations it now holds
#
# Needs Postgres with the pgvector extension; throwaway-db.sh says which, and where it is looked for.
#
# Squash only what every install has already run: /setup and `pnpm db:push` offer an install the
# migrations newer than UPGRADE_FLOOR (lib/setup/upgrades.ts), and a removed file is offered to nobody.
# After a squash, set UPGRADE_FLOOR to the file's new "Migrations through" version.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SQUASH=""
[ "${1:-}" = "--squash" ] && SQUASH=1

source "$ROOT/scripts/tanstack/throwaway-db.sh"

PG_DUMP="$PG_BIN/pg_dump" SCHEMA_DATABASE_URL="postgres://postgres@127.0.0.1:$PORT/throwaway" SCHEMA_BASELINE="$BASELINE" node "$ROOT/scripts/tanstack/schema-file.mjs"

if [ -n "$SQUASH" ] && [ "${#APPLIED[@]}" -gt 0 ]; then
	rm "${APPLIED[@]}"
	echo "Removed ${#APPLIED[@]} migration(s) now in schema.sql. Set UPGRADE_FLOOR in lib/setup/upgrades.ts to $BASELINE."
fi
