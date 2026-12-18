/**
 * Import → server records written back to the signed-in account
 * (lib/account/import, POST /api/account/import):
 * - the import list is a part of the export list, parents come before their
 *   children, and the account, payments, keys, connections, posting and
 *   wallets are never in it;
 * - every row is saved as the importing account's (owner, `me` columns),
 *   built-in and sharing flags never come in, a row of another account's is
 *   skipped and left as it is, a child is saved only under a parent the
 *   account owns, and a dead optional reference is cleared;
 * - the browser sends a file's records in batches, parents first.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { accountSection } from "../lib/account/export/sections";
import { ACCOUNT_IMPORT_SPECS, IMPORT_BATCH_ROWS, importSpec } from "../lib/account/import/sections";
import { importAccountRows } from "../lib/account/import/write";

type Row = Record<string, unknown>;

const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Enough of a Supabase client for importAccountRows: select … in, and upsert by id. */
function fakeDb(tables: Record<string, Row[]>, opts: { refs?: Record<string, Record<string, string>> } = {}) {
	const writes: Array<{ table: string; rows: Row[] }> = [];
	const checkRefs = (table: string, row: Row) => {
		for (const [column, target] of Object.entries(opts.refs?.[table] ?? {})) {
			const v = row[column];
			if (v != null && !(tables[target] ?? []).some((r) => r.id === v)) return { code: "23503", message: `${column} points at nothing` };
		}
		return null;
	};
	const client = {
		from(table: string) {
			return {
				select(columns: string) {
					return {
						in(column: string, values: string[]) {
							const keep = columns.split(",").map((c) => c.trim());
							const data = (tables[table] ?? [])
								.filter((r) => values.includes(String(r[column])))
								.map((r) => Object.fromEntries(keep.map((c) => [c, r[c]])));
							return Promise.resolve({ data, error: null });
						},
					};
				},
				upsert(input: Row | Row[]) {
					const rows = Array.isArray(input) ? input : [input];
					for (const row of rows) {
						const error = checkRefs(table, row);
						if (error) return Promise.resolve({ error });
					}
					if (!tables[table]) tables[table] = [];
					const list = tables[table];
					for (const row of rows) {
						const at = list.findIndex((r) => r.id === row.id);
						if (at >= 0) list[at] = { ...list[at], ...row };
						else list.push({ ...row });
					}
					writes.push({ table, rows });
					return Promise.resolve({ error: null });
				},
			};
		},
	};
	return { client: client as never, tables, writes };
}

test("the import list is part of the export list, parents first, and never the account's own settings", () => {
	const seen = new Set<string>();
	for (const spec of ACCOUNT_IMPORT_SPECS) {
		const section = accountSection(spec.section);
		assert.ok(section, `${spec.section} is an export section`);
		assert.ok(!seen.has(spec.section), `${spec.section} is listed once`);
		if (section?.parent) assert.ok(seen.has(section.parent.section), `${spec.section} comes after its parent ${section.parent.section}`);
		seen.add(spec.section);
	}
	for (const never of [
		"users",
		"user_entitlements",
		"payment_subscriptions",
		"payment_orders",
		"trial_credit_usage",
		"teams",
		"team_members",
		"api_keys",
		"user_provider_credentials",
		"ghl_connections",
		"ghl_locations",
		"storage_connections",
		"user_social_connections",
		"publisher_connections",
		"upload_post_accounts",
		"ghl_scheduled_posts",
		"posting_rules",
		"pipeline_queue",
		"shotstack_renders",
		"following_wallets",
		"library_items",
		"provider_file_index",
	]) {
		assert.equal(importSpec(never), null, `${never} is never imported`);
	}
	assert.ok(importSpec("shotstack_templates")?.drop?.includes("is_builtin"));
	assert.ok(importSpec("template_components")?.drop?.includes("is_builtin"));
	assert.ok(importSpec("template_components")?.drop?.includes("shared_with"));
});

test("rows are saved as the importing account's; another account's rows are skipped and left alone", async () => {
	const db = fakeDb({
		shotstack_templates: [
			{ id: id(1), user_id: ME, name: "Mine, old" },
			{ id: id(2), user_id: OTHER, name: "Theirs" },
		],
	});
	const result = await importAccountRows(db.client, ME, "shotstack_templates", [
		{ id: id(1), user_id: OTHER, name: "Mine, new", is_builtin: true },
		{ id: id(2), user_id: ME, name: "Taken over?" },
		{ id: id(3), user_id: OTHER, name: "New", access_token: "x" },
		{ id: "not-a-uuid", name: "Bad" },
	]);
	assert.deepEqual(result, { imported: 2, skipped: 1, failed: 1 });
	const rows = db.tables.shotstack_templates;
	assert.deepEqual(
		rows.map((r) => [r.id, r.user_id, r.name]),
		[
			[id(1), ME, "Mine, new"],
			[id(2), OTHER, "Theirs"],
			[id(3), ME, "New"],
		],
	);
	assert.ok(rows.every((r) => !("is_builtin" in r) && !("access_token" in r)), "built-in flag and credentials never come in");
});

test("a child row is saved only under a parent this account owns", async () => {
	const db = fakeDb({
		user_storylines: [
			{ id: id(10), user_id: ME },
			{ id: id(11), user_id: OTHER },
		],
		storyline_scenes: [{ id: id(21), storyline_id: id(11), lines: "theirs" }],
	});
	const result = await importAccountRows(db.client, ME, "storyline_scenes", [
		{ id: id(20), storyline_id: id(10), lines: "mine" },
		{ id: id(22), storyline_id: id(11), lines: "into theirs" },
		{ id: id(21), storyline_id: id(10), lines: "take their scene" },
	]);
	assert.deepEqual(result, { imported: 1, skipped: 2, failed: 0 });
	assert.deepEqual(
		db.tables.storyline_scenes.map((r) => [r.id, r.lines]),
		[
			[id(21), "theirs"],
			[id(20), "mine"],
		],
	);
});

test("columns named in `me` become the account's id, and a dead optional reference is cleared", async () => {
	const db = fakeDb(
		{ template_components: [], pipeline_configs: [], shotstack_templates: [] },
		{ refs: { shotstack_templates: { pipeline_id: "pipeline_configs" } } },
	);
	await importAccountRows(db.client, ME, "template_components", [{ id: id(30), user_id: OTHER, owner_id: OTHER, shared_with: [OTHER] }]);
	assert.deepEqual(db.tables.template_components[0], { id: id(30), user_id: ME, owner_id: ME });

	const result = await importAccountRows(db.client, ME, "shotstack_templates", [
		{ id: id(31), name: "Points at a pipeline that is not here", pipeline_id: id(99) },
	]);
	assert.deepEqual(result, { imported: 1, skipped: 0, failed: 0 });
	assert.equal(db.tables.shotstack_templates[0].pipeline_id, null);
});

test("a section that is not on the import list, or too many rows at once, is refused", async () => {
	const db = fakeDb({});
	await assert.rejects(importAccountRows(db.client, ME, "user_entitlements", [{ id: id(1) }]), /cannot be imported/);
	await assert.rejects(importAccountRows(db.client, ME, "users", [{ id: ME }]), /cannot be imported/);
	await assert.rejects(
		importAccountRows(db.client, ME, "shotstack_templates", Array.from({ length: IMPORT_BATCH_ROWS + 1 }, (_, i) => ({ id: id(i) }))),
		/Too many/,
	);
	assert.equal(db.writes.length, 0);
});

test("the browser sends a file's server records in batches, parents first", async () => {
	const { importBatches, importServerData } = await import("../packages/actioneditor-editor/services/account-data/server-data");
	assert.equal(importBatches(Array.from({ length: 250 }, (_, i) => ({ i }))).length, 3);
	assert.equal(importBatches([{ big: "x".repeat(2_000_000) }, { small: 1 }]).length, 2, "a row bigger than a batch goes alone");

	const files: Record<string, unknown[]> = {
		"server/account/pipelines/user_storylines.json": [{ id: id(1) }],
		"server/account/pipelines/storyline_scenes.json": [{ id: id(2), storyline_id: id(1) }],
		"server/account/account/users.json": [{ id: ME }],
	};
	const paths = Object.keys(files);
	// Listed child first in the file: the import still sends the parent first.
	const server = {
		exportedAt: "",
		sections: [],
		files: { listed: 0, exported: 0, empty: 0, gone: 0, failed: 0, included: true },
		entries: [paths[1], paths[0], paths[2]].map((path) => ({ path, i: paths.indexOf(path) })),
	};
	const sent: string[] = [];
	const fakeFetch = (async (_url: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body));
		sent.push(body.section);
		return Response.json({ imported: body.rows.length, skipped: 0, failed: 0 });
	}) as typeof fetch;
	const report = await importServerData(server, async (i) => new Blob([JSON.stringify(files[paths[i]])]), undefined, fakeFetch);
	assert.deepEqual(sent, ["user_storylines", "storyline_scenes"], "users.json is not on the import list and is never sent");
	assert.equal(report.imported, 2);
});
