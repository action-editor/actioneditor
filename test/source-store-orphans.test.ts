/**
 * The orphan sweep (scripts/source-store-orphans.ts) over a stand-in store
 * that answers the requests the script sends as turbopuffer does: an
 * aggregate grouped by `file`, sorted by key and cut at `top_k` (the store
 * refuses `limit` on an aggregate with a 422, seen on the Dev organization
 * 2026-11-16); one id a query in id order; a removal by filter answering
 * `rows_affected`; 404 for a namespace never written. The identity tables
 * are rows in the PostgREST stand-in.
 *
 *   - a listing names every key, and the two kinds of orphan: a key no
 *     canonical id hashes to, and a file no address names; nothing is written;
 *   - --go removes those rows from every namespace and nothing else, and a
 *     second run finds none;
 *   - a key checked again just before its removal is left when an address or
 *     a file row came back; one that came back while the rows went is named;
 *   - pages end at `limit`, a run ends where every namespace was listed, and
 *     runs one after another cover every key once, by aggregate or by ids;
 *   - a refused aggregate falls back to ids; a missing namespace lists none;
 *   - --go refuses when most keys are orphans;
 *   - the script loads dotenv by a variable name, checks the organization
 *     first, and runs only when invoked.
 *
 *   pnpm exec tsx --test test/source-store-orphans.test.ts
 */

import { ns, TEST_STORE_ACCOUNT } from "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { canonicalFileKey } from "../lib/source/store/records/ids";
import { CARD_NAMESPACE, TEXT_NAMESPACE } from "../lib/source/store/records/namespaces";
import { findOrphans, ORPHAN_LIMIT, ORPHAN_NAMESPACES, type OrphanOptions } from "../scripts/source-store-orphans";
import { memoryDb } from "./helpers/look-store";

type Rec = Record<string, unknown>;

const ENV = { TURBOPUFFER_API_KEY: "test-key" };
const T0 = Date.parse("2026-11-16T09:00:00.000Z");
const iso = (t: number) => new Date(t).toISOString();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** A: two addresses. B: a file no address names. C: a key no file row hashes to. D: only card meanings, one address. */
const FILES = { A: uuid(1), B: uuid(2), C: uuid(3), D: uuid(4) };

/** The namespaces the requests named, as sent: the account's own (helpers/store-account.ts). */
const sentTo = new Set<string>();

/** A store stand-in, by namespace as the code names it (the account's prefix left off). `aggregate: false` refuses aggregates as a store without them would. */
function store(opts: { aggregate?: boolean; onDelete?: (namespace: string, key: string) => void } = {}) {
	const spaces = new Map<string, Map<string, Rec>>();
	const asked: Array<{ namespace: string; path: string; body: Rec }> = [];
	const holds = (r: Rec, f: unknown): boolean => {
		if (!f) return true;
		const [attr, op, v] = f as [string, string, string];
		const x = r[attr];
		if (typeof x !== "string") return false;
		if (op === "Eq") return x === v;
		if (op === "Gt") return x > v;
		throw new Error(`unexpected filter ${op}`);
	};
	const answer = (json: unknown, status = 200) => new Response(typeof json === "string" ? json : JSON.stringify(json), { status });
	const fetch = async (url: string, init: RequestInit) => {
		const m = /\/v2\/namespaces\/([^/?]+)(\/query)?$/.exec(url);
		assert.ok(m, url);
		sentTo.add(m[1]);
		const namespace = m[1].replace(/^a[0-9a-f]{24}-/, "");
		const path = m[2] ?? "";
		const body = JSON.parse(String(init.body)) as Rec;
		asked.push({ namespace, path, body });
		const space = spaces.get(namespace);
		if (!space) return answer("namespace not found", 404);
		if (path === "") {
			assert.deepEqual(Object.keys(body), ["delete_by_filter"], "the script writes only removals");
			const [, , key] = body.delete_by_filter as [string, string, string];
			opts.onDelete?.(namespace, key);
			let n = 0;
			for (const [id, r] of space) {
				if (holds(r, body.delete_by_filter)) {
					space.delete(id);
					n++;
				}
			}
			return answer({ rows_affected: n });
		}
		const rows = [...space.values()].filter((r) => holds(r, body.filters));
		if (body.aggregate_by) {
			if (opts.aggregate === false) return answer("unknown field `aggregate_by`", 400);
			if ("limit" in body) return answer('{"error":"unknown field `limit`, expected one of `aggregate_by`, `filters`, `group_by`, `top_k`, `offset`"}', 422);
			assert.equal(body.rank_by, undefined, "an aggregate takes no rank_by");
			assert.equal(body.include_attributes, undefined, "an aggregate takes no include_attributes");
			const counts = new Map<string, number>();
			for (const r of rows) counts.set(String(r.file), (counts.get(String(r.file)) ?? 0) + 1);
			const groups = [...counts]
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.slice(0, body.top_k as number)
				.map(([file, n]) => ({ file, n }));
			return answer({ aggregation_groups: groups });
		}
		assert.deepEqual(body.rank_by, ["id", "asc"]);
		const out = rows
			.sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1))
			.slice(0, body.limit as number)
			.map((r) => ({ id: r.id, file: r.file }));
		return answer({ rows: out });
	};
	const put = (namespace: string, rows: Rec[]) => {
		if (!spaces.has(namespace)) spaces.set(namespace, new Map());
		for (const r of rows) spaces.get(namespace)?.set(String(r.id), r);
	};
	const rows = (namespace: string) => [...(spaces.get(namespace)?.values() ?? [])];
	const removals = () => asked.filter((a) => a.path === "");
	return { asked, fetch, put, rows, removals };
}

/** A file's rows: `n` records and `m` card meanings under its key. */
function rowsFor(key: string, n: number, m: number) {
	const text = Array.from({ length: n }, (_, i) => ({ id: `${key}:fr:${i * 3000}`, file: key, kind: "frame" }));
	const card = Array.from({ length: m }, (_, i) => ({ id: `${key}:csc:${i * 3000}-${i * 3000 + 3000}`, file: key, sub: "speech" }));
	return { text, card };
}

interface World {
	keys: Record<keyof typeof FILES, string>;
	fake: ReturnType<typeof store>;
	mem: ReturnType<typeof memoryDb>;
	db: SupabaseClient;
	/** Called before each aliases read, with how many came before it. */
	onAliasRead?: (n: number) => void;
}

async function world(opts: { aggregate?: boolean; onDelete?: (w: World, namespace: string, key: string) => void } = {}): Promise<World> {
	const keys = {
		A: await canonicalFileKey(FILES.A),
		B: await canonicalFileKey(FILES.B),
		C: await canonicalFileKey(FILES.C),
		D: await canonicalFileKey(FILES.D),
	};
	const old = iso(T0 - 7 * 24 * 3_600_000);
	const mem = memoryDb({
		source_files: [FILES.A, FILES.B, FILES.D].map((id) => ({ canonical_id: id, created_at: old })),
		source_file_aliases: [
			{ provider: "ghl", provider_file_id: "66f2a9c4e1b7d30012ab45cd", canonical_id: FILES.A },
			{ provider: "box", provider_file_id: "1622093517785", canonical_id: FILES.A },
			{ provider: "ghl", provider_file_id: "66f2a9c4e1b7d30012ab77a2", canonical_id: FILES.D },
		],
	});
	const w = {} as World;
	let reads = 0;
	const client = mem.client as { from: (table: string) => unknown };
	const db = {
		from: (table: string) => {
			if (table === "source_file_aliases") w.onAliasRead?.(reads++);
			return client.from(table);
		},
	} as unknown as SupabaseClient;
	const fake = store({ aggregate: opts.aggregate, onDelete: (ns, key) => opts.onDelete?.(w, ns, key) });
	for (const [name, n, m] of [
		["A", 40, 12],
		["B", 25, 6],
		["C", 31, 0],
		["D", 0, 9],
	] as const) {
		const { text, card } = rowsFor(keys[name], n, m);
		if (text.length) fake.put(TEXT_NAMESPACE, text);
		if (card.length) fake.put(CARD_NAMESPACE, card);
	}
	Object.assign(w, { keys, fake, mem, db });
	return w;
}

const run = (w: World, o: Partial<OrphanOptions> = {}) => findOrphans({ db: w.db, env: ENV, fetch: w.fake.fetch, now: () => T0, ...o });
const sorted = (xs: string[]) => [...xs].sort();

test("a listing names every key and the two kinds of orphan, and writes nothing", async () => {
	const w = await world();
	const report = await run(w);
	assert.deepEqual(ORPHAN_NAMESPACES, [TEXT_NAMESPACE, CARD_NAMESPACE]);
	// Asked of the account's own namespaces, never the shared names.
	assert.deepEqual([...sentTo], [ns(TEXT_NAMESPACE), ns(CARD_NAMESPACE)]);
	assert.ok(ns(TEXT_NAMESPACE).startsWith(`a${TEST_STORE_ACCOUNT}-`));
	assert.equal(report.keys, 4);
	assert.equal(report.files, 3);
	assert.equal(report.next, null);
	assert.deepEqual(report.listed, {
		[TEXT_NAMESPACE]: { by: "aggregate", keys: 3, full: false },
		[CARD_NAMESPACE]: { by: "aggregate", keys: 3, full: false },
	});
	const byKey = Object.fromEntries(report.orphans.map((o) => [o.key, o]));
	assert.deepEqual(sorted(Object.keys(byKey)), sorted([w.keys.B, w.keys.C]));
	assert.deepEqual(byKey[w.keys.B], { key: w.keys.B, reason: "no alias", canonicalId: FILES.B, rows: { [TEXT_NAMESPACE]: 25, [CARD_NAMESPACE]: 6 } });
	assert.deepEqual(byKey[w.keys.C], { key: w.keys.C, reason: "no canonical id", canonicalId: null, rows: { [TEXT_NAMESPACE]: 31, [CARD_NAMESPACE]: 0 } });
	assert.equal(w.fake.removals().length, 0);
	assert.deepEqual(w.mem.writes, []);
	// A count grouped by file, at most `top_k` groups.
	assert.deepEqual(
		w.fake.asked.map((a) => [a.namespace, a.path, a.body]),
		[
			[TEXT_NAMESPACE, "/query", { aggregate_by: { n: ["Count"] }, group_by: ["file"], top_k: ORPHAN_LIMIT }],
			[CARD_NAMESPACE, "/query", { aggregate_by: { n: ["Count"] }, group_by: ["file"], top_k: ORPHAN_LIMIT }],
		],
	);
});

test("--go removes the orphans' rows from every namespace and nothing else; a second run finds none", async () => {
	const w = await world();
	const report = await run(w, { go: true });
	assert.equal(report.removed, 2);
	assert.deepEqual(report.errors, []);
	for (const o of report.orphans) {
		assert.equal(o.left, undefined);
		assert.equal(o.after, undefined);
	}
	const byKey = Object.fromEntries(report.orphans.map((o) => [o.key, o]));
	assert.deepEqual(byKey[w.keys.B].removed, { [TEXT_NAMESPACE]: 25, [CARD_NAMESPACE]: 6 });
	assert.deepEqual(byKey[w.keys.C].removed, { [TEXT_NAMESPACE]: 31, [CARD_NAMESPACE]: 0 });
	assert.deepEqual(
		sorted(w.fake.removals().map((r) => `${r.namespace} ${JSON.stringify(r.body)}`)),
		sorted([w.keys.B, w.keys.C].flatMap((k) => [TEXT_NAMESPACE, CARD_NAMESPACE].map((ns) => `${ns} ${JSON.stringify({ delete_by_filter: ["file", "Eq", k] })}`))),
	);
	const left = (ns: string) => sorted([...new Set(w.fake.rows(ns).map((r) => String(r.file)))]);
	assert.deepEqual(left(TEXT_NAMESPACE), sorted([w.keys.A]));
	assert.deepEqual(left(CARD_NAMESPACE), sorted([w.keys.A, w.keys.D]));
	assert.equal(w.fake.rows(TEXT_NAMESPACE).length, 40);
	assert.equal(w.fake.rows(CARD_NAMESPACE).length, 21);
	assert.deepEqual(w.mem.writes, [], "the database is only read");

	const again = await run(w, { go: true });
	assert.deepEqual([again.keys, again.orphans.length, again.removed], [2, 0, 0]);
});

test("a key checked again before its removal is left when an address or a file row came back", async () => {
	const w = await world();
	w.onAliasRead = (n) => {
		// After the file rows were hashed: C's file row is made.
		if (n === 0) w.mem.tables.source_files.push({ canonical_id: FILES.C, created_at: iso(T0) });
		// Before B is checked again: an address names it.
		if (n === 1) w.mem.tables.source_file_aliases.push({ provider: "ghl", provider_file_id: "67aa00000000000000000001", canonical_id: FILES.B });
	};
	const report = await run(w, { go: true });
	const byKey = Object.fromEntries(report.orphans.map((o) => [o.key, o]));
	assert.equal(byKey[w.keys.B].left, "an address names the file again");
	assert.equal(byKey[w.keys.C].left, "a file row with this key was made during the run");
	assert.equal(report.removed, 0);
	assert.equal(w.fake.removals().length, 0);
	assert.equal(w.fake.rows(TEXT_NAMESPACE).length, 96);
});

test("an address that names the file while its rows go is reported, to write its records again", async () => {
	const w = await world({
		onDelete: (world, ns, key) => {
			if (ns === TEXT_NAMESPACE && key === world.keys.B) world.mem.tables.source_file_aliases.push({ provider: "ghl", provider_file_id: "67aa00000000000000000002", canonical_id: FILES.B });
		},
	});
	const report = await run(w, { go: true });
	const byKey = Object.fromEntries(report.orphans.map((o) => [o.key, o]));
	assert.match(String(byKey[w.keys.B].after), /^an address named the file while its records were removed: write its records again/);
	assert.equal(byKey[w.keys.C].after, undefined);
	assert.equal(report.removed, 2);
});

test("pages end at the limit, a run ends where every namespace was listed, and runs in turn cover every key once", async () => {
	for (const by of ["aggregate", "ids"] as const) {
		const fake = store();
		const keys = sorted(await Promise.all(Array.from({ length: 7 }, (_, i) => canonicalFileKey(uuid(100 + i)))));
		for (const k of keys) fake.put(TEXT_NAMESPACE, rowsFor(k, 3, 0).text);
		// The meanings hold two of them: the second and the fifth.
		for (const k of [keys[1], keys[4]]) fake.put(CARD_NAMESPACE, rowsFor(k, 0, 2).card);
		const mem = memoryDb({ source_files: [], source_file_aliases: [] });
		const seen: string[] = [];
		const nexts: Array<string | null> = [];
		let after: string | null = null;
		for (let i = 0; i < 5; i++) {
			const report = await findOrphans({ db: mem.client as SupabaseClient, env: ENV, fetch: fake.fetch, limit: 3, after, by, now: () => T0 });
			seen.push(...report.orphans.map((o) => o.key));
			nexts.push(report.next);
			for (const o of report.orphans) assert.equal(o.reason, "no canonical id");
			after = report.next;
			if (!after) break;
		}
		assert.deepEqual(nexts, [keys[2], keys[5], null], by);
		assert.deepEqual(seen, keys, `${by}: every key once, in order`);
		if (by === "ids") {
			// One query a file, each past the last file's ids.
			const asks = fake.asked.filter((a) => a.namespace === TEXT_NAMESPACE).map((a) => a.body);
			assert.deepEqual(asks[0], { rank_by: ["id", "asc"], limit: 1, include_attributes: ["file"] });
			assert.deepEqual(asks[1], { rank_by: ["id", "asc"], limit: 1, include_attributes: ["file"], filters: ["id", "Gt", `${keys[0]};`] });
			assert.ok(
				fake.asked.every((a) => !a.body.aggregate_by),
				"by ids asks no aggregate",
			);
		} else {
			const asks = fake.asked.filter((a) => a.namespace === TEXT_NAMESPACE).map((a) => a.body.filters);
			assert.deepEqual(asks, [undefined, ["file", "Gt", keys[2]], ["file", "Gt", keys[5]]]);
		}
	}
});

test("an aggregate the store refuses falls back to ids, with the reason; a namespace never written lists none", async () => {
	const w = await world({ aggregate: false });
	const report = await run(w, { namespaces: [TEXT_NAMESPACE, CARD_NAMESPACE, "source-text-v0"] });
	assert.equal(report.listed[TEXT_NAMESPACE].by, "ids");
	assert.match(String(report.listed[TEXT_NAMESPACE].why), /^the aggregate failed: turbopuffer POST source-text-v1\/query 400: unknown field `aggregate_by`/);
	assert.deepEqual(report.listed["source-text-v0"], { by: "aggregate", keys: 0, full: false });
	const byKey = Object.fromEntries(report.orphans.map((o) => [o.key, o]));
	assert.deepEqual(sorted(Object.keys(byKey)), sorted([w.keys.B, w.keys.C]));
	// Ids say which namespaces hold a key, not how many rows.
	assert.deepEqual(byKey[w.keys.C].rows, { [TEXT_NAMESPACE]: null, [CARD_NAMESPACE]: 0, "source-text-v0": 0 });
});

test("--go refuses when most of the keys are orphans; a share raised on purpose lets it through", async () => {
	const fake = store();
	const keys = await Promise.all(Array.from({ length: 24 }, (_, i) => canonicalFileKey(uuid(200 + i))));
	for (const k of keys) fake.put(TEXT_NAMESPACE, rowsFor(k, 2, 0).text);
	const mem = memoryDb({ source_files: [], source_file_aliases: [] });
	const opts = { db: mem.client as SupabaseClient, env: ENV, fetch: fake.fetch, go: true, now: () => T0 };
	const refused = await findOrphans(opts);
	assert.match(String(refused.refused), /^24 of the 24 keys are orphans, more than 50%: the store and the database may be two setups'/);
	assert.equal(refused.removed, 0);
	assert.equal(fake.removals().length, 0);
	const through = await findOrphans({ ...opts, maxShare: 1 });
	assert.equal(through.removed, 24);
	assert.equal(fake.rows(TEXT_NAMESPACE).length, 0);
});

test("the script loads dotenv by a variable name, checks the organization before anything else, runs only when invoked, and no cron runs it", () => {
	const source = readFileSync(join(process.cwd(), "scripts/source-store-orphans.ts"), "utf8");
	assert.doesNotMatch(source, /from "dotenv"/);
	assert.match(source, /const dotenvModule = "dotenv";/);
	const main = source.slice(source.indexOf("async function main("));
	const guard = main.indexOf("await assertDevOrganization({ env })");
	assert.ok(guard > 0);
	assert.ok(guard < main.indexOf("createClient("), "the organization is checked before the database is opened");
	assert.ok(guard < main.indexOf("findOrphans("), "and before the store is read");
	assert.match(source, /^if \(invokedDirectly\) \{$/m);
	const crons = readFileSync(join(process.cwd(), "lib/cron/schedule.json"), "utf8");
	assert.doesNotMatch(crons, /orphan/);
});
