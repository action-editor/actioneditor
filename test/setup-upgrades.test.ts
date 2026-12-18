import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	ALREADY_APPLIED,
	parseMigrationFile,
	pendingUpgrades,
	schemaBaseline,
	UPGRADE_FLOOR,
	upgradeBatch,
	upgradesFromFiles,
	versionsTableSql,
} from "../lib/setup/upgrades";

const require = createRequire(import.meta.url);

// Files: only migrations newer than the floor, oldest first.
const files = {
	"/supabase/upgrades/29990110000000_b.sql": "select 2;",
	"/supabase/upgrades/29990108000000_a_thing.sql": "select 1;",
	"/supabase/upgrades/README.md": "not a migration",
	[`/supabase/upgrades/${UPGRADE_FLOOR}_floor.sql`]: "select 0;",
};
const all = upgradesFromFiles(files);
assert.deepEqual(
	all.map((u) => u.version),
	["29990108000000", "29990110000000"],
);
assert.equal(all[0]?.name, "a_thing");
assert.equal(parseMigrationFile("x/notes.sql"), null);

// Due: newer than the baseline, without a row. No table: at the floor.
assert.equal(pendingUpgrades(all, null).length, 2);
assert.deepEqual(
	pendingUpgrades(all, [
		{ version: UPGRADE_FLOOR, baseline: true },
		{ version: "29990108000000", baseline: false },
	]).map((u) => u.version),
	["29990110000000"],
);
// An install made from a newer schema.sql already holds what its baseline covers.
assert.deepEqual(pendingUpgrades(all, [{ version: "29990109000000", baseline: true }]).map((u) => u.version), ["29990110000000"]);
assert.equal(pendingUpgrades(all, [{ version: "29990110000000", baseline: true }]).length, 0);

// schema.sql names its baseline near the top.
const schema = readFileSync(join(import.meta.dirname, "../supabase/schema.sql"), "utf8");
const baseline = schemaBaseline(schema);
assert.match(baseline ?? "", /^\d{14}$/, "schema.sql has a Migrations through line");
assert.ok((baseline ?? "") >= UPGRADE_FLOOR, "schema.sql is no older than the floor");
assert.equal(schemaBaseline("-- nothing here\nselect 1;"), null);

// schema.sql is the whole database: a file in supabase/migrations/ is something added after it.
for (const name of require("node:fs").readdirSync(join(import.meta.dirname, "../supabase/migrations")) as string[]) {
	const parsed = parseMigrationFile(name);
	if (parsed) assert.ok(parsed.version > (baseline ?? ""), `${name}: schema.sql already holds it; write a migration with a later version, or remove the file`);
}

// The batch: table, guard, path, the migration, its row; quotes are escaped.
const batch = upgradeBatch({ version: "29990108000000", name: "a_thing", sql: "create table public.x (id int);\n" });
const order = ["create table if not exists public.ae_schema_versions", ALREADY_APPLIED, "set local search_path = public, extensions", "create table public.x", "values ('29990108000000')", "notify pgrst"];
let at = -1;
for (const part of order) {
	const next = batch.indexOf(part);
	assert.ok(next > at, `"${part}" comes in order`);
	at = next;
}
assert.ok(versionsTableSql("o'brien").includes("'o''brien'"));

// Every migration the export would ship is one the setup function can run: no transaction control of its own.
for (const name of require("node:fs").readdirSync(join(import.meta.dirname, "../supabase/migrations")) as string[]) {
	const parsed = parseMigrationFile(name);
	if (!parsed || parsed.version <= UPGRADE_FLOOR) continue;
	const sql = readFileSync(join(import.meta.dirname, "../supabase/migrations", name), "utf8").replace(/--[^\n]*/g, "");
	assert.ok(!/^\s*(begin|commit|rollback)\s*;/im.test(sql), `${name}: no begin/commit (it runs inside one transaction)`);
	assert.ok(!/\bconcurrently\b/i.test(sql), `${name}: no CONCURRENTLY (not allowed in a transaction)`);
}

// No two migrations share a version: an install records an update by its version alone, so once
// one of a pair has run, the other counts as done and never does. Files at or before the
// floor are never shipped as updates.
const namesByVersion = new Map<string, string[]>();
for (const name of require("node:fs").readdirSync(join(import.meta.dirname, "../supabase/migrations")) as string[]) {
	const parsed = parseMigrationFile(name);
	if (!parsed || parsed.version <= UPGRADE_FLOOR) continue;
	namesByVersion.set(parsed.version, [...(namesByVersion.get(parsed.version) ?? []), name]);
}
assert.deepEqual(
	[...namesByVersion.values()].filter((names) => names.length > 1),
	[],
	"each migration has a version of its own: give the newer file a later one",
);

console.log("setup-upgrades: ok");
