/**
 * Database updates for an install that is already set up (the /setup page,
 * src/routes/api/setup/database.ts): the migrations added since its database
 * was made, run in order through public.ae_setup_exec, each in one
 * transaction with the row that records it.
 *
 * What an install has is kept in public.ae_schema_versions: one baseline row
 * (the newest migration its schema.sql already held, from the file's
 * "Migrations through" line) and one row per update run since. An update is
 * due when its version is newer than the baseline and has no row.
 *
 * The AI Studio export ships the migrations newer than {@link UPGRADE_FLOOR}
 * as supabase/upgrades/*.sql. An install with no versions table counts as
 * being at the floor.
 *
 * supabase/schema.sql is the whole database up to the floor, and
 * supabase/migrations/ holds only what was added after it: an install older
 * than the floor has to be brought to it with the release before this one.
 */

export const VERSIONS_TABLE = "ae_schema_versions";

/** The oldest state an install can be in: migrations at or before it are never shipped as updates. */
export const UPGRADE_FLOOR = "20261218200000";

export type Upgrade = { version: string; name: string; sql: string };

const VERSION = /^(\d{14})_([A-Za-z0-9_.-]+)\.sql$/;

/** A migration file's version and name, or null for a file that is not one. */
export function parseMigrationFile(file: string): { version: string; name: string } | null {
	const m = VERSION.exec(file.split("/").pop() ?? "");
	return m ? { version: m[1] as string, name: m[2] as string } : null;
}

/** The updates in a set of files (path → SQL), oldest first; files that are not migrations are left out. */
export function upgradesFromFiles(files: Record<string, string>): Upgrade[] {
	const out: Upgrade[] = [];
	for (const [path, sql] of Object.entries(files)) {
		const parsed = parseMigrationFile(path);
		if (parsed && parsed.version > UPGRADE_FLOOR) out.push({ ...parsed, sql });
	}
	return out.sort((a, b) => a.version.localeCompare(b.version));
}

/** The newest migration schema.sql already holds, from its "-- Migrations through: <version>" line. */
export function schemaBaseline(schemaSql: string): string | null {
	return /^-- Migrations through: (\d{14})\s*$/m.exec(schemaSql.slice(0, 2000))?.[1] ?? null;
}

/** The updates due: newer than the install's baseline and not yet run. */
export function pendingUpgrades(
	available: readonly Upgrade[],
	rows: readonly { version: string; baseline: boolean }[] | null,
): Upgrade[] {
	const baseline = rows?.filter((r) => r.baseline).reduce((max, r) => (r.version > max ? r.version : max), "") || UPGRADE_FLOOR;
	const done = new Set((rows ?? []).map((r) => r.version));
	return available.filter((u) => u.version > baseline && !done.has(u.version));
}

const quote = (v: string) => `'${v.replace(/'/g, "''")}'`;

/**
 * The table, made when missing (server only: row level security on, no
 * policy), and its baseline row when it has none. Safe to run again.
 */
export function versionsTableSql(baseline: string): string {
	return `create table if not exists public.${VERSIONS_TABLE} (
	version text primary key,
	baseline boolean not null default false,
	applied_at timestamptz not null default now()
);
alter table public.${VERSIONS_TABLE} enable row level security;
revoke all on public.${VERSIONS_TABLE} from anon, authenticated;
insert into public.${VERSIONS_TABLE} (version, baseline)
select ${quote(baseline)}, true
where not exists (select 1 from public.${VERSIONS_TABLE} where baseline)
on conflict (version) do nothing;`;
}

/** The error an update raises when its row is already there: it ran before and nothing is run again. */
export const ALREADY_APPLIED = "ae_upgrade_already_applied";

/**
 * One update as a single batch: the table if missing, a check that it has
 * not run (the API's view of the table can lag behind a new one, so the
 * database itself says no), the migration, then its row. One transaction: a
 * failure leaves nothing behind.
 */
export function upgradeBatch(upgrade: Upgrade): string {
	return `${versionsTableSql(UPGRADE_FLOOR)}
do $guard$ begin
	if exists (select 1 from public.${VERSIONS_TABLE} where version = ${quote(upgrade.version)}) then
		raise exception '${ALREADY_APPLIED}';
	end if;
end $guard$;
-- Migrations are written for Supabase's usual path; the setup function's own is empty. Until the function returns.
set local search_path = public, extensions;

${upgrade.sql.trim()}

insert into public.${VERSIONS_TABLE} (version) values (${quote(upgrade.version)}) on conflict (version) do nothing;
set local search_path = '';
notify pgrst, 'reload schema';`;
}
