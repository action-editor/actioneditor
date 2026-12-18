/**
 * The reachable set media search queries with: the union of what the caller
 * can reach, built once and passed into every cross-file query. Whose files
 * end up in it is the whole point, so these tests pin the union, its
 * narrowing (fileIds, pipelineId), the index-ownership rule and the cap.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { listReachableFileRefs, type MediaAccess, type ReachableFile, reachableFileRefsListing } from "../lib/media/access";
import {
	assertFileReachable,
	listReachableKeys,
	MAX_REACHABLE_KEYS,
	REACH_FAILED_REUSE_MS,
	REACH_REUSE_MS,
	type ReachableDeps,
	reachGaps,
	reachNotSearched,
	recentReachableKeys,
} from "../lib/media/search/reachable";
import { reachableKeyOf } from "../lib/media/search/types";
import { McpToolError } from "../lib/mcp/types";
import { PipelineAccessError } from "../lib/pipeline/access";

type Row = Record<string, unknown>;

/** Top-level comma split of a PostgREST `or` expression. */
function splitTerms(expr: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let current = "";
	for (const ch of expr) {
		if (ch === "(") depth++;
		if (ch === ")") depth--;
		if (ch === "," && depth === 0) {
			out.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	if (current) out.push(current);
	return out;
}

/** Enough of PostgREST's filter grammar for the `or` filters the code under test writes. */
function matchesTerm(row: Row, term: string): boolean {
	const group = /^(and|or)\((.*)\)$/.exec(term);
	if (group) {
		const parts = splitTerms(group[2]);
		return group[1] === "and"
			? parts.every((p) => matchesTerm(row, p))
			: parts.some((p) => matchesTerm(row, p));
	}
	const [column, op, ...rest] = term.split(".");
	const value = rest.join(".");
	const actual = row[column];
	switch (op) {
		case "eq":
			return actual != null && String(actual) === value;
		case "neq":
			return actual == null || String(actual) !== value;
		case "in":
			return value.slice(1, -1).split(",").includes(String(actual));
		case "is":
			return value === "null" ? actual == null : String(actual) === value;
		default:
			throw new Error(`mock: unsupported or-operator ${op}`);
	}
}

function likePattern(pattern: string): RegExp {
	const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^${escaped.replace(/%/g, ".*").replace(/_/g, ".")}$`, "i");
}

/**
 * A Supabase stand-in that applies the filters it is given, so a test can
 * assert on whose rows come back, not just on what was asked for.
 */
function mockSupabase(tables: Record<string, Row[]>) {
	const calls: Array<{ table: string; method: string; args: unknown[] }> = [];
	const from = (table: string) => {
		const predicates: Array<(row: Row) => boolean> = [];
		let orderBy: string | null = null;
		let range: [number, number] | null = null;
		let limit: number | null = null;
		const builder: Record<string, unknown> = {};
		const chain =
			(method: string, apply?: (...args: unknown[]) => void) =>
			(...args: unknown[]) => {
				calls.push({ table, method, args });
				apply?.(...args);
				return builder;
			};
		builder.select = chain("select");
		builder.eq = chain("eq", (column, value) =>
			predicates.push((row) => row[column as string] === value),
		);
		builder.neq = chain("neq", (column, value) =>
			predicates.push((row) => row[column as string] !== value),
		);
		builder.in = chain("in", (column, values) =>
			predicates.push((row) =>
				(values as unknown[]).includes(row[column as string]),
			),
		);
		builder.is = chain("is", (column, value) =>
			predicates.push((row) =>
				value === null ? row[column as string] == null : row[column as string] === value,
			),
		);
		builder.or = chain("or", (expr) =>
			predicates.push((row) =>
				splitTerms(expr as string).some((term) => matchesTerm(row, term)),
			),
		);
		builder.ilike = chain("ilike", (column, pattern) =>
			predicates.push((row) =>
				likePattern(pattern as string).test(String(row[column as string] ?? "")),
			),
		);
		builder.textSearch = chain("textSearch", (column, q) =>
			predicates.push((row) =>
				String(row[column as string] ?? "")
					.toLowerCase()
					.includes(String(q).toLowerCase()),
			),
		);
		builder.order = chain("order", (column) => {
			orderBy = column as string;
		});
		builder.range = chain("range", (a, b) => {
			range = [a as number, b as number];
		});
		builder.limit = chain("limit", (n) => {
			limit = n as number;
		});
		const run = (): Row[] => {
			let rows = (tables[table] ?? []).filter((row) =>
				predicates.every((p) => p(row)),
			);
			const key = orderBy;
			if (key) {
				rows = [...rows].sort((a, b) =>
					String(a[key]) < String(b[key]) ? -1 : String(a[key]) > String(b[key]) ? 1 : 0,
				);
			}
			if (range) rows = rows.slice(range[0], range[1] + 1);
			if (limit !== null) rows = rows.slice(0, limit);
			return rows;
		};
		builder.maybeSingle = () => Promise.resolve({ data: run()[0] ?? null, error: null });
		builder.single = builder.maybeSingle;
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable
		builder.then = (
			onFulfilled: (v: unknown) => unknown,
			onRejected?: (e: unknown) => unknown,
		) => Promise.resolve({ data: run(), error: null }).then(onFulfilled, onRejected);
		return builder;
	};
	return { client: { from } as unknown as SupabaseClient, calls };
}

/* ------------------------------------------------------------------ */
/*  listReachableKeys                                                  */
/* ------------------------------------------------------------------ */

const USER = "u1";

function refs(): Map<string, ReachableFile> {
	return new Map<string, ReachableFile>([
		[
			"pick-1",
			{
				provider: "HighLevel",
				sourceId: "conn-1",
				name: "Interview.mp4",
				url: null,
				contentType: "video/mp4",
				via: "pipeline",
			},
		],
		[
			"tpl-1",
			{
				provider: "HighLevel",
				sourceId: "loc-1",
				url: "https://filesafe.test/tpl-1.mp4",
				via: "template",
			},
		],
		[
			"my-1",
			{
				provider: "SharedStorage",
				sourceId: "__shared_storage__",
				name: "Selected copy.mp4",
				url: "https://filesafe.test/my-1.mp4",
				via: "pipeline",
			},
		],
		// A feed item is a source, not a media file.
		["rss-1", { provider: "Rss", sourceId: "rss:feed-1", name: "Episode 4", via: "pipeline" }],
	]);
}

const OWN_FILES: Row[] = [
	{ id: "my-1", name: "Mine.mp4", url: "https://filesafe.test/my-1-own.mp4", contentType: "video/mp4" },
	{ _id: "my-2", title: "Other.mov", url: "https://filesafe.test/my-2.mov" },
];

function indexTables(): Record<string, Row[]> {
	return {
		pipeline_shares: [
			{ pipeline_id: "p-shared", user_id: USER },
			{ pipeline_id: "p-foreign", user_id: "someone-else" },
		],
		pipeline_configs: [
			{
				id: "p-own",
				user_id: USER,
				generation_settings: {
					selectedFiles: {
						"__shared_storage__::my-2": {
							fileId: "my-2",
							provider: "SharedStorage",
							sourceId: "__shared_storage__",
						},
						"conn-1::pick-1": { fileId: "pick-1", provider: "HighLevel", sourceId: "conn-1" },
						"loc-2::hl-seg": { fileId: "hl-seg", provider: "HighLevel", sourceId: "loc-2" },
					},
				},
			},
			{ id: "p-shared", user_id: "owner-2", generation_settings: {} },
			{ id: "p-foreign", user_id: "stranger", generation_settings: {} },
		],
		source_vision_index: [
			{ id: "v1", user_id: USER, provider: "HighLevel", provider_file_id: "idx-own", pipeline_id: "p-own", status: "done" },
			{ id: "v2", user_id: USER, provider: "HighLevel", provider_file_id: "idx-shared", pipeline_id: "p-shared", status: "running" },
			{ id: "v3", user_id: USER, provider: "HighLevel", provider_file_id: "idx-foreign", pipeline_id: "p-foreign", status: "done" },
			{ id: "v4", user_id: USER, provider: "SharedStorage", provider_file_id: "my-2", pipeline_id: null, status: "done" },
			{ id: "v5", user_id: USER, provider: "SharedStorage", provider_file_id: "not-mine", pipeline_id: null, status: "done" },
			{ id: "v6", user_id: USER, provider: "HighLevel", provider_file_id: "idx-failed", pipeline_id: "p-own", status: "failed" },
			{ id: "v7", user_id: "u2", provider: "HighLevel", provider_file_id: "idx-other-user", pipeline_id: "p-own", status: "done" },
		],
		source_segment_index: [
			{ id: "s1", user_id: USER, provider: "HighLevel", provider_file_id: "hl-seg", pipeline_id: "p-own", status: "done" },
			{ id: "s2", user_id: USER, provider: "HighLevel", provider_file_id: "seg-running", pipeline_id: "p-own", status: "running" },
			{ id: "s3", user_id: USER, provider: "IncludedStorage", provider_file_id: "inc-1", pipeline_id: "p-shared", status: "done" },
		],
	};
}

function fakeDeps(overrides: Partial<ReachableDeps> = {}) {
	const seen: {
		assertCalls: unknown[][];
		sourceCalls: number;
	} = { assertCalls: [], sourceCalls: 0 };
	const deps: ReachableDeps = {
		listReachableFileRefs: async () => {
			seen.sourceCalls++;
			return refs();
		},
		listOwnSharedStorageFiles: async () => {
			seen.sourceCalls++;
			return OWN_FILES;
		},
		assertPipelineAccess: async (...args: unknown[]) => {
			seen.assertCalls.push(args);
			return { role: "viewer", ownerId: "x", pipelineId: String(args[1]), experienceId: "e" };
		},
		...overrides,
	};
	return { deps, seen };
}

test("the set is the union of references, My Files and own index rows", async () => {
	const { client } = mockSupabase(indexTables());
	const { deps } = fakeDeps();
	const set = await listReachableKeys(client, USER, {}, deps);

	assert.deepEqual(
		[...set.keys.keys()],
		[
			"HighLevel::pick-1",
			"HighLevel::tpl-1",
			"SharedStorage::my-1",
			"SharedStorage::my-2",
			"HighLevel::idx-own",
			"HighLevel::idx-shared",
			"HighLevel::hl-seg",
			"IncludedStorage::inc-1",
		],
	);
	assert.equal(set.truncated, false);

	// Each file says why it is there.
	const via = Object.fromEntries([...set.keys].map(([k, v]) => [k, v.via]));
	assert.equal(via["HighLevel::pick-1"], "pipeline");
	assert.equal(via["HighLevel::tpl-1"], "template");
	assert.equal(via["SharedStorage::my-2"], "myfiles", "an own file indexed too stays myfiles");
	assert.equal(via["HighLevel::idx-own"], "indexed");
	assert.equal(via["HighLevel::hl-seg"], "indexed", "a segment index counts once done");
	// An old Included Storage row has no source of its own any more.
	assert.equal(set.keys.get("IncludedStorage::inc-1")?.sourceId, "");
});

test("index rows count only on a pipeline the caller can still open, or in their own files", async () => {
	const { client, calls } = mockSupabase(indexTables());
	const { deps } = fakeDeps();
	const set = await listReachableKeys(client, USER, {}, deps);
	for (const excluded of [
		"HighLevel::idx-foreign", // indexed on a pipeline no longer theirs
		"SharedStorage::not-mine", // no pipeline, and not in their My Files
		"HighLevel::idx-failed", // the index failed
		"HighLevel::idx-other-user", // somebody else's index row
		"HighLevel::seg-running", // a segment index counts once done
		"Rss::rss-1",
	]) {
		assert.ok(!set.keys.has(excluded), `${excluded} is not reachable`);
	}
	// The index tables were asked for this user's rows only.
	for (const table of ["source_vision_index", "source_segment_index"]) {
		assert.ok(
			calls.some(
				(c) => c.table === table && c.method === "eq" && c.args[0] === "user_id" && c.args[1] === USER,
			),
			`${table} is scoped to the caller`,
		);
	}
});

test("a file reached several ways is listed once, its first entry filled in", async () => {
	const { client } = mockSupabase(indexTables());
	const { deps } = fakeDeps();
	const set = await listReachableKeys(client, USER, {}, deps);
	assert.equal(
		[...set.keys.keys()].filter((k) => k === "SharedStorage::my-1").length,
		1,
	);
	const mine = set.keys.get("SharedStorage::my-1");
	assert.equal(mine?.via, "pipeline");
	assert.equal(mine?.name, "Selected copy.mp4", "the selection's name wins");
	assert.equal(mine?.contentType, "video/mp4", "a gap is filled from My Files");
	assert.equal(
		mine?.url,
		"https://filesafe.test/my-1-own.mp4",
		"My Files is read live, so its URL beats the one a selection saved before the file moved",
	);
	assert.equal(set.keys.get("SharedStorage::my-2")?.name, "Other.mov");
	assert.equal(new Set(set.fileIds).size, set.fileIds.length);
});

test("providers and fileIds are parallel arrays in key order, and names cover every key", async () => {
	const { client } = mockSupabase(indexTables());
	const { deps } = fakeDeps();
	const set = await listReachableKeys(client, USER, {}, deps);
	assert.equal(set.providers.length, set.keys.size);
	assert.equal(set.fileIds.length, set.keys.size);
	assert.deepEqual(
		set.providers.map((p, i) => reachableKeyOf(p, set.fileIds[i])),
		[...set.keys.keys()],
	);
	assert.equal(set.names.size, set.keys.size);
	assert.deepEqual(set.names.get("HighLevel::pick-1"), {
		name: "Interview.mp4",
		sourceId: "conn-1",
		url: null,
	});
	assert.deepEqual(set.names.get("HighLevel::idx-own"), {
		name: "idx-own",
		sourceId: "",
		url: null,
	});
});

test("fileIds narrows the set, and the narrowing reaches the queries", async () => {
	const { client, calls } = mockSupabase(indexTables());
	const { deps } = fakeDeps();
	const set = await listReachableKeys(
		client,
		USER,
		{ fileIds: ["pick-1", "hl-seg", "idx-foreign", "nobody-has-this"] },
		deps,
	);
	assert.deepEqual([...set.keys.keys()], ["HighLevel::pick-1", "HighLevel::hl-seg"]);
	assert.ok(
		calls.some(
			(c) => c.table === "source_vision_index" && c.method === "in" && c.args[0] === "provider_file_id",
		),
		"the index read is narrowed in the query",
	);

	// An empty list is no narrowing at all.
	const all = await listReachableKeys(client, USER, { fileIds: [] }, fakeDeps().deps);
	assert.equal(all.keys.size, 8);
});

test("a pipeline the caller cannot open throws before any source is read", async () => {
	const { client } = mockSupabase(indexTables());
	const { deps, seen } = fakeDeps({
		assertPipelineAccess: async () => {
			throw new PipelineAccessError("Pipeline not found", 404);
		},
	});
	await assert.rejects(
		listReachableKeys(client, USER, { pipelineId: "p-foreign" }, deps),
		(err: unknown) =>
			err instanceof McpToolError && err.status === 404 && err.message === "Pipeline not found",
	);
	assert.equal(seen.sourceCalls, 0);
});

test("pipelineId narrows to that pipeline's selection", async () => {
	const { client } = mockSupabase(indexTables());
	const { deps, seen } = fakeDeps();
	const set = await listReachableKeys(client, USER, { pipelineId: "p-own" }, deps);
	assert.deepEqual(seen.assertCalls[0]?.slice(1), ["p-own", USER, "viewer"]);
	assert.deepEqual(
		[...set.keys.keys()],
		["HighLevel::pick-1", "SharedStorage::my-2", "HighLevel::hl-seg"],
	);

	// With fileIds as well, both narrowings apply.
	const both = await listReachableKeys(
		client,
		USER,
		{ pipelineId: "p-own", fileIds: ["hl-seg", "tpl-1"] },
		fakeDeps().deps,
	);
	assert.deepEqual([...both.keys.keys()], ["HighLevel::hl-seg"]);

	// A pipeline with nothing selected has nothing to search.
	const empty = await listReachableKeys(client, USER, { pipelineId: "p-shared" }, fakeDeps().deps);
	assert.equal(empty.keys.size, 0);
});

test("the set stops at MAX_REACHABLE_KEYS and says so", async () => {
	const { client } = mockSupabase({});
	const many = Array.from({ length: MAX_REACHABLE_KEYS + 10 }, (_, i) => ({
		id: `f-${i}`,
		name: `${i}.mp4`,
	}));
	const { deps } = fakeDeps({
		listReachableFileRefs: async () => new Map(),
		listOwnSharedStorageFiles: async () => many,
	});
	const set = await listReachableKeys(client, USER, {}, deps);
	assert.equal(set.keys.size, MAX_REACHABLE_KEYS);
	assert.equal(set.providers.length, MAX_REACHABLE_KEYS);
	assert.equal(set.truncated, true);
	assert.deepEqual(set.gaps, [{ source: "myfiles", how: "cut", reason: `the set holds at most ${MAX_REACHABLE_KEYS} files` }], "and names the source that was cut");

	const { deps: under } = fakeDeps({
		listReachableFileRefs: async () => new Map(),
		listOwnSharedStorageFiles: async () => many.slice(0, 10),
	});
	const whole = await listReachableKeys(client, USER, {}, under);
	assert.equal(whole.truncated, false);
	assert.equal(whole.gaps, undefined);
});

test("a source that fails is left out; the others still answer", async () => {
	const { client } = mockSupabase(indexTables());
	const { deps } = fakeDeps({
		listOwnSharedStorageFiles: async () => {
			throw new Error("HighLevel is down");
		},
	});
	const warn = console.warn;
	const warnings: unknown[][] = [];
	console.warn = (...args: unknown[]) => {
		warnings.push(args);
	};
	try {
		const set = await listReachableKeys(client, USER, {}, deps);
		assert.ok(set.keys.has("HighLevel::pick-1"));
		assert.ok(set.keys.has("HighLevel::hl-seg"));
		// Without the walk, an own file indexed with no pipeline cannot be vouched for.
		assert.ok(!set.keys.has("SharedStorage::my-2"));
		assert.equal(warnings.length, 1);
		// And the set says so: it is not every file the caller can reach.
		assert.deepEqual(set.gaps, [{ source: "myfiles", how: "failed", reason: "My Files: HighLevel is down" }]);
		assert.deepEqual(reachNotSearched(set), ["My Files"]);
	} finally {
		console.warn = warn;
	}
});

/** The client, with every read of `table` answered by an error. */
function withError(client: SupabaseClient, table: string, message: string): SupabaseClient {
	return {
		from: (t: string) => {
			const builder = (client as unknown as { from: (name: string) => Record<string, unknown> }).from(t);
			if (t === table) {
				// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable
				builder.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
					Promise.resolve({ data: null, error: { message } }).then(ok, bad);
			}
			return builder;
		},
	} as unknown as SupabaseClient;
}

const LISTED_NOW = { fromIndex: false, asOf: 1 };

test("a source that answered in part is named in gaps, failed or cut, and what it listed is kept", async () => {
	const { client } = mockSupabase(indexTables());
	const whole = await listReachableKeys(client, USER, {}, fakeDeps().deps);
	assert.equal(whole.gaps, undefined);
	assert.deepEqual(reachGaps(whole), []);

	// HighLevel listed some folders and not others: the files it listed count, and the rest may be missing.
	const rateLimited = "a folder could not be listed: GHL files listing failed (429)";
	const partial = await listReachableKeys(client, USER, {}, fakeDeps({
		ownSharedStorageListing: async () => ({ files: OWN_FILES, complete: false, incomplete: "failed", reason: rateLimited, ...LISTED_NOW }),
	}).deps);
	assert.ok(partial.keys.has("SharedStorage::my-2"));
	assert.deepEqual(partial.gaps, [{ source: "myfiles", how: "failed", reason: rateLimited }]);
	assert.deepEqual(reachNotSearched(partial), ["My Files"]);

	// Folders too deep to walk are cut: the same files missing every time, not "not searched".
	const deep = await listReachableKeys(client, USER, {}, fakeDeps({
		ownSharedStorageListing: async () => ({
			files: OWN_FILES,
			complete: false,
			incomplete: "cut",
			reason: "folders more than 4 levels deep were not listed",
			...LISTED_NOW,
		}),
	}).deps);
	assert.deepEqual(deep.gaps?.map((g) => [g.source, g.how]), [["myfiles", "cut"]]);
	assert.deepEqual(reachNotSearched(deep), []);
	assert.equal(deep.truncated, false, "truncated keeps its meaning: the cap on the set");

	// The references, when a read behind them came back full.
	const refsCut = await listReachableKeys(client, USER, {}, fakeDeps({
		reachableFileRefsListing: async () => ({ files: refs(), complete: false, incomplete: "cut", reason: "media_shares: 1000 rows or more" }),
	}).deps);
	assert.ok(refsCut.keys.has("HighLevel::pick-1"));
	assert.deepEqual(refsCut.gaps, [{ source: "references", how: "cut", reason: "media_shares: 1000 rows or more" }]);

	// Index rows: the pipelines shared with the caller were not read, so rows indexed on them are out.
	const noShares = await listReachableKeys(withError(client, "pipeline_shares", "canceling statement due to statement timeout"), USER, {}, fakeDeps().deps);
	assert.ok(noShares.keys.has("HighLevel::idx-own"));
	assert.ok(!noShares.keys.has("HighLevel::idx-shared"));
	assert.deepEqual(noShares.gaps, [{ source: "indexed", how: "failed", reason: "pipeline_shares: canceling statement due to statement timeout" }]);

	// A set cut with no gap named (an older caller's, or a stand-in) still counts as cut.
	assert.deepEqual(reachGaps({ truncated: true }).map((g) => [g.source, g.how]), [["set", "cut"]]);
});

test("the references listing says when a read failed or came back full, and still lists what it read", async () => {
	const tables = indexTables();
	tables.media_shares = Array.from({ length: 1000 }, (_, i) => ({ user_id: USER, n: i }));
	const { client } = mockSupabase(tables);
	const full = await reachableFileRefsListing(client, USER);
	assert.deepEqual([full.complete, full.incomplete], [false, "cut"]);
	assert.match(full.reason ?? "", /media_shares/);
	assert.ok(full.files.has("pick-1"), "the pipeline's selection is still listed");
	assert.deepEqual([...(await listReachableFileRefs(client, USER)).keys()], [...full.files.keys()], "the old call answers the same files");

	const broken = await reachableFileRefsListing(withError(mockSupabase(indexTables()).client, "pipeline_shares", "timeout"), USER);
	assert.deepEqual([broken.complete, broken.incomplete, broken.reason], [false, "failed", "pipeline_shares: timeout"]);
	assert.ok(broken.files.has("pick-1"), "the caller's own pipelines are still read");

	const whole = await reachableFileRefsListing(mockSupabase(indexTables()).client, USER);
	assert.deepEqual([whole.complete, whole.incomplete], [true, undefined]);
});

test("a set is reused for 30 s with its gaps; one whose source failed only for a few seconds", async () => {
	const { client } = mockSupabase(indexTables());
	const realNow = Date.now;
	let now = 1_000_000;
	Date.now = () => now;
	const warn = console.warn;
	console.warn = () => {};
	try {
		let builds = 0;
		const counted = (overrides: Partial<ReachableDeps> = {}) =>
			fakeDeps({
				listReachableFileRefs: async () => {
					builds++;
					return refs();
				},
				...overrides,
			}).deps;

		// Whole: one build serves 30 s.
		const first = await recentReachableKeys(client, "reuse-whole", {}, counted());
		now += 20_000;
		assert.equal(await recentReachableKeys(client, "reuse-whole", {}, counted()), first);
		now += REACH_REUSE_MS;
		await recentReachableKeys(client, "reuse-whole", {}, counted());
		assert.equal(builds, 2);

		// My Files failed: kept with its gaps, so the next callers see them, for a few seconds only.
		builds = 0;
		const down = counted({
			listOwnSharedStorageFiles: async () => {
				throw new Error("GHL files listing failed (429)");
			},
		});
		const held = await recentReachableKeys(client, "reuse-failed", {}, down);
		assert.deepEqual(reachNotSearched(held), ["My Files"]);
		now += REACH_FAILED_REUSE_MS - 1000;
		const again = await recentReachableKeys(client, "reuse-failed", {}, down);
		assert.equal(again, held, "a caller in the next seconds is handed the same set, gaps and all");
		now += 2000;
		const fresh = await recentReachableKeys(client, "reuse-failed", {}, counted());
		assert.equal(builds, 2, "built again once those seconds are up");
		assert.equal(fresh.gaps, undefined, "and whole, now that My Files answers");

		// Cut: building it again cuts it the same way, so it keeps the 30 s.
		builds = 0;
		const deep = counted({
			ownSharedStorageListing: async () => ({
				files: OWN_FILES,
				complete: false,
				incomplete: "cut",
				reason: "folders more than 4 levels deep were not listed",
				...LISTED_NOW,
			}),
		});
		const cut = await recentReachableKeys(client, "reuse-cut", {}, deep);
		now += 20_000;
		assert.equal(await recentReachableKeys(client, "reuse-cut", {}, deep), cut);
		assert.equal(builds, 1);
		assert.deepEqual(cut.gaps?.map((g) => g.how), ["cut"]);
	} finally {
		Date.now = realNow;
		console.warn = warn;
	}
});

test("no user, no files", async () => {
	const { client } = mockSupabase(indexTables());
	const { deps, seen } = fakeDeps();
	const set = await listReachableKeys(client, "", {}, deps);
	assert.equal(set.keys.size, 0);
	assert.equal(seen.sourceCalls, 0);
});

/* ------------------------------------------------------------------ */
/*  assertFileReachable                                                */
/* ------------------------------------------------------------------ */

const ACCESS = (via: MediaAccess["via"]): MediaAccess => ({
	role: "viewer",
	via,
	ownerId: null,
	catalogId: null,
});

test("one file: media access grants it, labelled by the rule that did", async () => {
	const { client } = mockSupabase(indexTables());
	const key = await assertFileReachable(
		client,
		USER,
		{ provider: "HighLevel", fileId: "pick-9", sourceId: "conn-1" },
		{ resolveMediaAccess: async () => ACCESS("selection") },
	);
	assert.deepEqual(key, { provider: "HighLevel", fileId: "pick-9", sourceId: "conn-1", via: "pipeline" });

	const mine = await assertFileReachable(
		client,
		USER,
		{ provider: "SharedStorage", fileId: "my-9" },
		{ resolveMediaAccess: async () => ACCESS("provider") },
	);
	assert.equal(mine.sourceId, "__shared_storage__");
	assert.equal(mine.via, "myfiles");
});

test("one file: indexing it on a pipeline the caller can still open is enough", async () => {
	const { client } = mockSupabase(indexTables());
	const membership = async (_s: unknown, pipelineId: string) =>
		pipelineId === "p-own"
			? { role: "owner" as const, ownerId: USER, pipelineId, experienceId: "e" }
			: null;
	const key = await assertFileReachable(
		client,
		USER,
		{ provider: "HighLevel", fileId: "idx-own" },
		{ resolveMediaAccess: async () => null, getPipelineMembership: membership },
	);
	assert.equal(key.via, "indexed");

	await assert.rejects(
		assertFileReachable(
			client,
			USER,
			{ provider: "HighLevel", fileId: "idx-foreign" },
			{ resolveMediaAccess: async () => null, getPipelineMembership: membership },
		),
		(err: unknown) => err instanceof McpToolError && err.status === 404,
	);
});

test("one file: unreachable is a 404, as is a missing id", async () => {
	const { client } = mockSupabase(indexTables());
	const deps = { resolveMediaAccess: async () => null, getPipelineMembership: async () => null };
	for (const ref of [
		{ provider: "HighLevel", fileId: "nobody-has-this" },
		{ provider: "HighLevel", fileId: "" },
		{ provider: "", fileId: "pick-1" },
	]) {
		await assert.rejects(
			assertFileReachable(client, USER, ref, deps),
			(err: unknown) => err instanceof McpToolError && err.status === 404,
		);
	}
});

test("the search routes read no experience id", () => {
	const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
	for (const route of [
		"app/api/media/search/route.ts",
		"app/api/media/similar/route.ts",
		"app/api/clip-links/file/route.ts",
		"app/api/clip-links/hubs/route.ts",
		"app/api/clip-links/rebuild/route.ts",
		"app/api/clip-links/related/route.ts",
		"app/api/avatars/[avatarId]/people/route.ts",
	]) {
		const src = read(route);
		assert.doesNotMatch(src, /\.get\(\s*["']experienceId["']\s*\)/, `${route} reads ?experienceId=`);
		assert.doesNotMatch(src, /body\.experienceId|["']experienceId["']\s+in\s+body/, `${route} reads experienceId from the body`);
		assert.doesNotMatch(src, /experienceId/, `${route} still names an experience id`);
	}
});
