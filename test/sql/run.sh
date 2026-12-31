#!/usr/bin/env bash
# Runs the database functions named in checked.mjs on a throwaway Postgres on this computer: what each answers and
# writes, and that calls made at the same moment wait for each other. The unit tests have no Postgres. They compare the
# functions and their tables with what this script last saw pass (checked.json), so run it after changing one:
#
#   test/sql/run.sh
#
# Needs Postgres with the pgvector extension; scripts/tanstack/throwaway-db.sh says which, and where it is looked for.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
source "$ROOT/scripts/tanstack/throwaway-db.sh"

for checks in "$ROOT"/test/sql/*.sql; do
	q -f "$checks" >/dev/null
	echo "  passed $(basename "$checks")"
done

# together <how many> <sql>: that many connections send it at the same moment.
together() {
	echo "$2;" > "$WORK/together.sql"
	"$PG_BIN/pgbench" -h 127.0.0.1 -p "$PORT" -U postgres -n -c "$1" -j 8 -t 1 -f "$WORK/together.sql" throwaway >/dev/null 2>"$WORK/together.log" || { cat "$WORK/together.log"; exit 1; }
}
# left <label> <sql> <what it answers>
left() {
	local got
	got="$(q -At -c "$2")"
	[ "$got" = "$3" ] || { echo "  FAILED at the same moment: $1: $got (wanted $3)"; exit 1; }
}
source "$ROOT/test/sql/paid-runs-together.sh"
echo "  passed paid-runs-together.sh"

node "$ROOT/test/sql/checked.mjs" --write
