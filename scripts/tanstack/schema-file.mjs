#!/usr/bin/env node
/**
 * Writes supabase/schema.sql: the whole database an install needs, in one
 * file, for a fresh HighLevel AI Studio Cloud project (docs/self-host-ai-studio.md).
 * AI Studio does not run migration files; its assistant applies this one file.
 *
 * It is the schema of the linked Supabase project as it is now (pg_dump
 * --schema-only through `supabase db dump --dry-run`, which supplies a
 * short-lived login), not the history in supabase/migrations/, plus what that
 * dump leaves out: the storage buckets, the rows of the
 * reference tables (REFERENCE_TABLES) and the singleton rows some tables need.
 * Apply it once, to an empty project.
 *
 *   node scripts/tanstack/schema-file.mjs
 *
 * Needs the Supabase CLI linked to the project and pg_dump (macOS:
 * `brew install libpq`; PG_DUMP names another binary).
 */
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "supabase/schema.sql");
const PG_DUMP =
	process.env.PG_DUMP || ["/opt/homebrew/opt/libpq/bin/pg_dump", "/usr/local/opt/libpq/bin/pg_dump"].find(existsSync) || "pg_dump";

/** Tables whose rows are part of the app, not of its users. */
const REFERENCE_TABLES = [
	"bcp47_language_tags",
	"holiday_types",
	"holidays",
	"industries",
	"monetization_options",
	"platforms",
	"template_component_kinds",
	"trial_credit_limits",
	"trial_pool_limits",
	"youtube_categories",
	"youtube_countries",
];

/** Schemas in the dump that are backups kept in production, not the app. */
const SKIP_SCHEMAS = ["removed_projects"];

/** What pg_dump of the public schema does not carry. */
const EXTRA = `-- Storage buckets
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
-- developers' apps and their secrets. Skipped while the database has no
-- host_apps table.
DO $do$
BEGIN
	IF to_regclass('public.host_apps') IS NOT NULL THEN
		INSERT INTO public.host_apps (id, name, developer_name, auth_method, status)
		VALUES ('wordpress', 'WordPress', 'Action Editor', 'site_key', 'live')
		ON CONFLICT (id) DO NOTHING;
	END IF;
END
$do$;
`;

/**
 * A database to read instead of the linked project: `SCHEMA_DATABASE_URL` (postgres://…), with
 * `SCHEMA_BASELINE` naming the newest migration it holds. For a database built on this computer
 * from the last schema.sql and the migrations since: scripts/tanstack/schema-rebuild.sh does it (docs/database.md).
 */
const LOCAL_URL = process.env.SCHEMA_DATABASE_URL?.trim() || null;
const LOCAL_BASELINE = process.env.SCHEMA_BASELINE?.trim() || null;
if (LOCAL_URL && !/^\d{14}$/.test(LOCAL_BASELINE ?? "")) {
	throw new Error("SCHEMA_DATABASE_URL needs SCHEMA_BASELINE: the 14-digit version of the newest migration that database holds.");
}

/** What `supabase db dump` writes, for a database it is not linked to: the public schema, in its style. */
function localDumpScript() {
	const url = new URL(LOCAL_URL);
	const login = [
		`export PGHOST=${JSON.stringify(url.hostname)}`,
		`export PGPORT=${JSON.stringify(url.port || "5432")}`,
		`export PGUSER=${JSON.stringify(decodeURIComponent(url.username || "postgres"))}`,
		`export PGPASSWORD=${JSON.stringify(decodeURIComponent(url.password))}`,
		`export PGDATABASE=${JSON.stringify(url.pathname.slice(1) || "postgres")}`,
	].join("\n");
	const seds = [
		"/^--/d",
		"/^\\\\(un)?restrict /d",
		"/^SET transaction_timeout = /d",
		'/^CREATE SCHEMA "public";$/d',
		'/^ALTER SCHEMA "public" OWNER TO /d',
		's/^CREATE TABLE "/CREATE TABLE IF NOT EXISTS "/',
		's/^CREATE SEQUENCE "/CREATE SEQUENCE IF NOT EXISTS "/',
		's/^CREATE VIEW "/CREATE OR REPLACE VIEW "/',
		's/^CREATE FUNCTION "/CREATE OR REPLACE FUNCTION "/',
		's/^CREATE TRIGGER "/CREATE OR REPLACE TRIGGER "/',
	];
	return `#!/usr/bin/env bash\n${login}\n${PG_DUMP} --schema-only --quote-all-identifiers --schema public --role postgres | sed -E ${seds.map((e) => `-e '${e}'`).join(" ")} | cat -s\n`;
}

/**
 * The extensions the app's schema needs, read from the database, in the schemas a Supabase project
 * keeps them in. supabase_vault exists only on Supabase, so a database built on this computer
 * cannot hold it: it is named here.
 */
function localExtensions() {
	const url = new URL(LOCAL_URL);
	const found = execFileSync(
		join(dirname(PG_DUMP), "psql"),
		["-h", url.hostname, "-p", url.port || "5432", "-U", decodeURIComponent(url.username || "postgres"), "-d", url.pathname.slice(1) || "postgres", "-Atc", "select e.extname || '|' || n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname <> 'plpgsql'"],
		{ encoding: "utf8", env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) } },
	)
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split("|"));
	return [...found, ["supabase_vault", "vault"]]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([name, schema]) => `CREATE EXTENSION IF NOT EXISTS "${name}" WITH SCHEMA "${schema}";\n`)
		.join("\n");
}

/** pg_dump run with the login and filters `supabase db dump` would use. */
function dumpScript() {
	if (LOCAL_URL) return localDumpScript();
	return execFileSync("supabase", ["db", "dump", "--dry-run"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).replace(
		/^[\s\S]*?(?=#!)/,
		"",
	);
}

function run(script) {
	return execFileSync("bash", ["-c", script], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		env: { ...process.env, PATH: `${dirname(PG_DUMP)}:${process.env.PATH}` },
	});
}

/** Drops each blank-line-separated statement block that names a skipped schema. */
function withoutSchemas(sql) {
	return sql
		.split(/\n{2,}/)
		.filter((block) => !SKIP_SCHEMAS.some((s) => block.includes(`"${s}"`)))
		.join("\n\n");
}

const dumped = withoutSchemas(run(dumpScript()));
// A dump of the public schema alone names no extension: put them after the schema's comment, where the full dump has them.
const extensions = LOCAL_URL ? localExtensions() : "";
const schema = LOCAL_URL ? dumped.replace(/(COMMENT ON SCHEMA "public" IS [^\n]+\n)/, `$1\n${extensions}`) : dumped;
if (LOCAL_URL && !schema.includes(extensions)) throw new Error("The dump has no public schema comment to put the extensions after.");

const login = dumpScript()
	.split("\n")
	.filter((l) => l.startsWith("export PG"))
	.join("\n");
const tables = REFERENCE_TABLES.map((t) => `-t 'public.${t}'`).join(" ");
const rows = run(
	`${login}\n${PG_DUMP} --data-only --inserts --rows-per-insert=200 --on-conflict-do-nothing --quote-all-identifiers --role postgres ${tables} | sed -E '/^--/d; /^\\\\(un)?restrict /d'`,
);

/**
 * The newest migration the dumped database holds, from its own history: the
 * /setup page's updates (lib/setup/upgrades.ts) start after it.
 */
const baseline = LOCAL_BASELINE ?? execFileSync("supabase", ["migration", "list", "--linked"], {
	cwd: ROOT,
	encoding: "utf8",
	stdio: ["ignore", "pipe", "ignore"],
})
	.split("\n")
	.map((line) => /^\s*(?:\d{14})?\s*\|\s*(\d{14})\s*\|/.exec(line)?.[1])
	.filter(Boolean)
	.sort()
	.pop();
if (!baseline) throw new Error("No applied migrations found (supabase migration list --linked).");

/**
 * Who may use what, last. A new Supabase project's default privileges grant
 * anon and authenticated everything created in public, and pg_dump writes
 * privileges relative to Postgres's defaults, not Supabase's: replayed as is,
 * the 51 functions and 35 tables the app keeps from anon would be open to it.
 * So take those two roles off everything, then replay the dump's own grants.
 */
const grants = schema
	.split("\n")
	.filter((l) => /^(GRANT|REVOKE) /.test(l))
	.join("\n");

/**
 * Then the access rules, whatever the dump holds: the browser never reaches the database, so in
 * public anon and authenticated get no table, view, sequence or function
 * (functions are taken from PUBLIC too, which Postgres gives every one), and
 * nothing created later is theirs by
 * default. Extension functions (vector) keep their grants. test/db-access-rules.test.ts
 * checks the file.
 */
const ACCESS_RULES = `-- Access rules: in public, anon and authenticated get nothing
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
`;

const PRIVILEGES = `-- Privileges: exactly the app's, not the new project's defaults
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated;
${grants}

${ACCESS_RULES}`;

writeFileSync(
	OUT,
	`-- Action Editor: the whole database, in one file. Written by scripts/tanstack/schema-file.mjs
-- from the schema the app runs on; do not edit by hand. For a new, empty Cloud (Supabase)
-- project: see docs/self-host-ai-studio.md. Apply once, to an empty project.
-- Migrations through: ${baseline}

${schema.trim()}

${EXTRA}
-- Reference rows
${rows.trim()}

${PRIVILEGES}`,
);
console.log(`supabase/schema.sql: ${(Buffer.byteLength(schema + rows) / 1024).toFixed(0)} KB, migrations through ${baseline}`);
