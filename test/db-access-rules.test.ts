/**
 * What the public anon key (and a signed-in Supabase JWT) can reach in the
 * database: supabase/schema.sql, and the generator that rewrites it
 * (scripts/tanstack/schema-file.mjs).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SETUP_FUNCTION_SQL, splitSqlStatements } from "../lib/setup/sql-batches";

const ROOT = join(import.meta.dirname, "..");
const schema = readFileSync(join(ROOT, "supabase/schema.sql"), "utf8");
const generator = readFileSync(join(ROOT, "scripts/tanstack/schema-file.mjs"), "utf8");

/** Functions the browser's roles may call, and why. */
const BROWSER_FUNCTIONS: Record<string, { roles: string[]; why: string }> = {};

const appFunctions = new Set([...schema.matchAll(/^CREATE OR REPLACE FUNCTION "public"\."([^"]+)"\(/gm)].map((m) => m[1] as string));

test("schema.sql: app functions are the service role's, extension functions keep theirs", () => {
	assert.ok(appFunctions.size >= 60, `found ${appFunctions.size} functions`);
	// Replay every grant line in order. A function starts with what a new project gives
	// (PUBLIC from Postgres, anon/authenticated from Supabase's default privileges).
	const state = new Map<string, Set<string>>();
	const rolesOf = (sig: string) => {
		let s = state.get(sig);
		if (!s) {
			s = new Set(["PUBLIC", "anon", "authenticated", "service_role"]);
			state.set(sig, s);
		}
		return s;
	};
	for (const line of schema.split("\n")) {
		if (/^REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated;$/.test(line)) {
			for (const s of state.values()) {
				s.delete("anon");
				s.delete("authenticated");
			}
			continue;
		}
		const m = /^(GRANT|REVOKE) ALL ON FUNCTION ("public"\."([^"]+)"\(.*\)) (?:TO|FROM) "?([A-Za-z_]+)"?;$/.exec(line);
		if (!m) continue;
		const [, verb, sig, name] = m as unknown as [string, string, string, string, string];
		if (!appFunctions.has(name)) continue;
		const role = m[4] as string;
		if (verb === "GRANT") rolesOf(sig).add(role);
		else rolesOf(sig).delete(role);
	}
	const named = new Set([...state.keys()].map((sig) => /"public"\."([^"]+)"/.exec(sig)?.[1]));
	for (const fn of appFunctions) assert.ok(named.has(fn), `${fn} has grant lines`);
	for (const [sig, roles] of state) {
		const name = /"public"\."([^"]+)"/.exec(sig)?.[1] as string;
		const allowed = BROWSER_FUNCTIONS[name]?.roles ?? [];
		assert.ok(!roles.has("PUBLIC"), `${sig}: not PUBLIC's`);
		assert.ok(!roles.has("anon"), `${sig}: not anon's`);
		assert.equal(roles.has("authenticated"), allowed.includes("authenticated"), `${sig}: authenticated only when allow-listed`);
		assert.ok(roles.has("service_role"), `${sig}: the service role's`);
	}
	// The access lease of the fleet-agent cron, in particular.
	for (const fn of ["try_fleet_agent_lock", "fleet_agent_unlock"]) {
		assert.ok(!new RegExp(`ON FUNCTION "public"\\."${fn}"\\(\\) TO "(anon|authenticated)"`).test(schema), fn);
	}
});

test("schema.sql: no table, view or sequence for anon/authenticated, nothing new by default", () => {
	assert.ok(!/^GRANT [A-Z, ]+ ON (TABLE|SEQUENCE) "public"\.[^\n]* TO "?(anon|authenticated)"?;$/m.test(schema));
	assert.ok(!/^ALTER DEFAULT PRIVILEGES [^\n]*IN SCHEMA "?public"? GRANT [^\n]* TO "?(anon|authenticated)"?;$/m.test(schema));
	for (const kind of ["TABLES", "SEQUENCES", "FUNCTIONS"]) {
		assert.match(schema, new RegExp(`ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON ${kind} FROM anon, authenticated;`));
	}
	assert.match(schema, /CREATE OR REPLACE VIEW "public"\."mcp_tool_calls_daily" WITH \("security_invoker"='true'\) AS/);
});

test("schema.sql: every table has row level security", () => {
	const tables = [...schema.matchAll(/^CREATE TABLE IF NOT EXISTS "public"\."([^"]+)"/gm)].map((m) => m[1]);
	assert.ok(tables.length > 150);
	for (const t of tables) assert.ok(schema.includes(`ALTER TABLE "public"."${t}" ENABLE ROW LEVEL SECURITY;`), `${t}: row level security`);
});

test("schema.sql: every SECURITY DEFINER function fixes its search_path", () => {
	const heads = [...schema.matchAll(/^CREATE OR REPLACE FUNCTION "public"\."([^"]+)"[\s\S]*?\n {4}AS \$/gm)];
	const definers = heads.filter((m) => /SECURITY DEFINER/.test(m[0]));
	assert.ok(definers.length >= 7, `${definers.length} definer functions`);
	for (const m of definers) assert.match(m[0], /SET "search_path" TO/, `${m[1]}: search_path`);
});

test("schema.sql ends with the generator's access rules, and the splitter keeps them whole", () => {
	const rules = /const ACCESS_RULES = `([\s\S]*?)`;/.exec(generator)?.[1];
	assert.ok(rules, "generator has ACCESS_RULES");
	assert.ok(schema.endsWith(`\n\n${rules}`), "schema.sql ends with ACCESS_RULES");
	assert.ok(generator.includes(`\${grants}\n\n\${ACCESS_RULES}`), "generator writes them after the grants");
	const last = splitSqlStatements(rules);
	assert.ok(last.some((s) => s.startsWith("DO $do$") && s.endsWith("$do$;")), "the DO block is one statement");
});

test("Realtime is gone: no policy, topic check, sending trigger or wake key is left", () => {
	for (const sql of [schema, generator]) {
		assert.ok(!/realtime\.(send|messages|topic)|can_access_realtime_topic|machine_wake_keys|_broadcast\b|mcp_jobs_wake/.test(sql));
	}
});

test("The shared HighLevel location comes from the database, not one operator's id", () => {
	assert.doesNotMatch(schema, /"ghl_location_id" "text" DEFAULT '/, "no column defaults to a location id");
	assert.match(schema, /new\.counted := coalesce\(new\.ghl_location_id = public\.shared_ghl_location_id\(\), false\);/);
	assert.match(schema, /"ghl_location_id" "text" NOT NULL,/);
});

test("ae_setup_exec: explicit revokes and a service-role check", () => {
	assert.match(SETUP_FUNCTION_SQL, /revoke all on function public\.ae_setup_exec\(text\) from public, anon, authenticated;/);
	assert.match(SETUP_FUNCTION_SQL, /grant execute on function public\.ae_setup_exec\(text\) to service_role;/);
	assert.match(SETUP_FUNCTION_SQL, /current_setting\('request\.jwt\.claims', true\)[\s\S]*<> 'service_role' then\s+raise exception/);
	assert.match(SETUP_FUNCTION_SQL, /set search_path = ''/);
	assert.match(SETUP_FUNCTION_SQL, /create or replace function public\.ae_setup_exec[\s\S]*?end \$fn\$/);
	assert.ok(!/drops it/.test(readFileSync(join(ROOT, "lib/setup/sql-batches.ts"), "utf8")), "no stale 'drops it' comment");
});

test("Buckets: assets and models public for reading only; no storage.objects policy for the browser", () => {
	assert.match(schema, /\('post-media-private', 'post-media-private', false\)/);
	for (const b of ["post-media", "models", "assets"]) assert.match(schema, new RegExp(`\\('${b}', '${b}', true\\)`));
	assert.ok(!/POLICY[^\n]*ON storage\.objects/i.test(schema), "no storage.objects policy: no listing or writing with the anon key");
});
