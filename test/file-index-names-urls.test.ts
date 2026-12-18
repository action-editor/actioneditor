/**
 * Two readers of our own file index (lib/storage/provider-file-index.ts):
 *
 *   - name search in a location the index can vouch for, through the trigram
 *     name index when the database has it (provider_file_index_name_trgm and
 *     provider_file_index_find_names in supabase/schema.sql)
 *     and by matching every row, as before, when it is not: the same files in
 *     the same order either way;
 *   - the address of a selected HighLevel or My Files file (C1e): the one our
 *     own listing last saw, never one a selection wrote, with the address the
 *     caller had as the fallback. The reach set, the pipeline file list,
 *     vision index jobs and cloud transcription read it; transcription only
 *     for someone who may open the file.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { SHARED_GHL_LOCATION_ID as SHARED } from "./helpers/shared-location";
import { fileIndexDb, type RpcHandler } from "./helpers/file-index-db";
import { SCHEMA_STATEMENTS, schemaFunction, schemaIndex, schemaPrivileges } from "./helpers/schema-sql";
import { indexFirstUrl } from "../lib/media/indexed-url";
import type { ReachableFile } from "../lib/media/access";
import { listReachableKeys } from "../lib/media/search/reachable";
import { enqueueSourceVisionIndex } from "../lib/source/vision/enqueue";
import {
	_resetNameSearchForTests,
	findIndexedTreeFilesByName,
	indexedFileUrl,
	indexedFileUrls,
	NAME_SEARCH_MAX_ROWS,
	readIndexedTreeFiles,
	ROOT_PARENT,
	withIndexedUrls,
} from "../lib/storage/provider-file-index";

type Row = Record<string, unknown>;

const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
/** provider_file_index_find_names as supabase/schema.sql defines it. */
const FIND_NAMES = schemaFunction("provider_file_index_find_names");

/* ------------------------------------------------------------------ */
/*  Name search                                                        */
/* ------------------------------------------------------------------ */

const LOC = "own-loc";
const scope = { userId: "location", provider: "HighLevel", locationId: LOC };

const entry = (fileId: string, type: "file" | "folder", name: string, parentId: string | null, extra: Row = {}): Row => ({
	user_id: "location",
	provider: "HighLevel",
	location_id: LOC,
	file_id: fileId,
	type,
	name,
	title: null,
	url: type === "file" ? `https://cdn.test/${fileId}` : "",
	size_bytes: 10,
	content_type: type === "file" ? "video/mp4" : null,
	extension: null,
	parent_id: parentId,
	seen_at: iso(NOW - 60_000),
	gone_at: null,
	...extra,
});

const listed = (folderId: string, extra: Row = {}): Row => ({
	user_id: "location",
	provider: "HighLevel",
	location_id: LOC,
	folder_id: folderId,
	listed_at: iso(NOW - 60_000),
	items: 1,
	capped: false,
	...extra,
});

/** A location of someone's own, every folder listed a minute ago. */
function location(listings: Row[] = [listed(ROOT_PARENT), listed("f1"), listed("f2")]) {
	return {
		provider_folder_listings: listings,
		provider_file_index: [
			entry("id1", "file", "a-clip.mp4", ROOT_PARENT),
			entry("id2", "file", "b-other.mp4", ROOT_PARENT),
			entry("id3", "file", "C-CLIP.mov", ROOT_PARENT),
			entry("f1", "folder", "Clips folder", ROOT_PARENT),
			entry("id0", "file", "clip-z.mp4", "f1"),
			entry("f2", "folder", "deeper", "f1"),
			entry("id9", "file", "big clip.mp4", "f2"),
			// Not in the tree: a folder that is gone, a file that is gone, a selection's row.
			entry("id8", "file", "clip orphan.mp4", "gone-folder"),
			entry("id7", "file", "clip gone.mp4", ROOT_PARENT, { gone_at: iso(NOW - 5_000) }),
			entry("id6", "file", "clip selected.mp4", null),
			// Another storage.
			{ ...entry("id5", "file", "clip elsewhere.mp4", ROOT_PARENT), user_id: "u1", provider: "SharedStorage", location_id: SHARED },
		],
	};
}

/** provider_file_index_find_names as the schema writes it: a literal, case ignored, by file id. */
const findNames: RpcHandler = (fn, args, tables) => {
	if (fn !== "provider_file_index_find_names") {
		return { data: null, error: { code: "PGRST202", message: `Could not find the function public.${fn}` } };
	}
	const needle = String(args.p_query).toLowerCase();
	const rows = (tables.provider_file_index ?? [])
		.filter(
			(r) =>
				r.user_id === args.p_user_id &&
				r.provider === args.p_provider &&
				r.location_id === args.p_location_id &&
				r.type === "file" &&
				r.gone_at == null &&
				String(r.name).toLowerCase().includes(needle),
		)
		.sort((a, b) => (String(a.file_id) < String(b.file_id) ? -1 : 1))
		.slice(0, Number(args.p_limit));
	return { data: rows.map((r) => ({ ...r })), error: null };
};

/** The answer the search had before: every file of the tree, names matched here. */
async function everyRowMatched(query: string) {
	const files = await readIndexedTreeFiles(fileIndexDb(location()).client, scope, { now: NOW });
	return files?.filter((f) => f.name.toLowerCase().includes(query.toLowerCase())) ?? null;
}

const rpcCalls = (db: ReturnType<typeof fileIndexDb>) => db.calls.filter((c) => c.op === "rpc");

test("the name index answers as reading every row did: the same files, in the tree's order", async () => {
	_resetNameSearchForTests();
	const db = fileIndexDb(location(), { rpc: findNames });
	const found = await findIndexedTreeFilesByName(db.client, scope, "Clip", { now: NOW });
	assert.deepEqual(found, await everyRowMatched("Clip"));
	assert.deepEqual(
		found?.map((f) => f.id),
		["id1", "id3", "id0", "id9"],
		"the root's files by id, then each folder's as the tree reaches it; nothing outside the tree",
	);
	// Only folders and matches were read, never every file row.
	const reads = db.calls.filter((c) => c.table === "provider_file_index" && c.op === "select");
	assert.ok(reads.length > 0);
	assert.ok(reads.every((c) => c.filters.includes("eq.type")), "each read of the index names a type");
	const [call] = rpcCalls(db);
	assert.equal(call?.args?.p_query, "clip");
	assert.equal(call?.args?.p_limit, NAME_SEARCH_MAX_ROWS);
});

test("the reader calls the function with the parameters the schema declares", () => {
	const m = /^CREATE OR REPLACE FUNCTION "public"\."provider_file_index_find_names"\((.*?)\) RETURNS /.exec(FIND_NAMES);
	assert.ok(m, "the schema declares the function");
	const params = [...(m[1] as string).matchAll(/(?:^|, )"([^"]+)" /g)].map((p) => p[1] as string).sort();
	assert.deepEqual(params, ["p_limit", "p_location_id", "p_provider", "p_query", "p_user_id"]);
	const source = read("lib/storage/provider-file-index.ts");
	const call = source.slice(source.indexOf("supabase.rpc(NAME_SEARCH_FN"), source.indexOf("if (error) {", source.indexOf("supabase.rpc(NAME_SEARCH_FN")));
	for (const param of params) assert.ok(call.includes(`${param}:`), `passes ${param}`);
	assert.match(source, /const NAME_SEARCH_FN = "provider_file_index_find_names";/);
});

test("until the migration is applied every row is matched as before, and the function is not asked again for a while", async () => {
	_resetNameSearchForTests();
	const db = fileIndexDb(location());
	const first = await findIndexedTreeFilesByName(db.client, scope, "clip", { now: NOW });
	assert.deepEqual(first, await everyRowMatched("clip"));
	assert.equal(rpcCalls(db).length, 1);
	const again = await findIndexedTreeFilesByName(db.client, scope, "clip", { now: NOW });
	assert.deepEqual(again, first);
	assert.equal(rpcCalls(db).length, 1, "a missing function is remembered");
	_resetNameSearchForTests();
});

test("a failing call, a text too short for a trigram, or more matches than one read returns: every row, as before", async () => {
	_resetNameSearchForTests();
	const failing = fileIndexDb(location(), {
		rpc: () => ({ data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } }),
	});
	assert.deepEqual(await findIndexedTreeFilesByName(failing.client, scope, "clip", { now: NOW }), await everyRowMatched("clip"));
	await findIndexedTreeFilesByName(failing.client, scope, "clip", { now: NOW });
	assert.equal(rpcCalls(failing).length, 2, "a failure is not taken for a missing function");

	const short = fileIndexDb(location(), { rpc: findNames });
	assert.deepEqual(await findIndexedTreeFilesByName(short.client, scope, "cl", { now: NOW }), await everyRowMatched("cl"));
	assert.equal(rpcCalls(short).length, 0);

	const flood = fileIndexDb(location(), {
		rpc: () => ({
			data: Array.from({ length: NAME_SEARCH_MAX_ROWS }, (_, i) => entry(`x${i}`, "file", `clip ${i}`, ROOT_PARENT)),
			error: null,
		}),
	});
	assert.deepEqual(await findIndexedTreeFilesByName(flood.client, scope, "clip", { now: NOW }), await everyRowMatched("clip"));
});

test("a tree the index cannot vouch for is null, and no name is looked up", async () => {
	_resetNameSearchForTests();
	const stale = fileIndexDb(location([listed(ROOT_PARENT), listed("f1")]), { rpc: findNames });
	assert.equal(await findIndexedTreeFilesByName(stale.client, scope, "clip", { now: NOW }), null, "f2 has no listing");
	assert.equal(await readIndexedTreeFiles(fileIndexDb(location([listed(ROOT_PARENT), listed("f1")])).client, scope, { now: NOW }), null);
	const capped = fileIndexDb(location([listed(ROOT_PARENT), listed("f1", { capped: true }), listed("f2")]), { rpc: findNames });
	assert.equal(await findIndexedTreeFilesByName(capped.client, scope, "clip", { now: NOW }), null, "a capped listing vouches for nothing");
	const old = fileIndexDb(location([listed(ROOT_PARENT, { listed_at: iso(NOW - 3_600_000) }), listed("f1"), listed("f2")]), { rpc: findNames });
	assert.equal(await findIndexedTreeFilesByName(old.client, scope, "clip", { now: NOW }), null, "nor one older than the trust time");
	assert.equal(rpcCalls(stale).length + rpcCalls(capped).length + rpcCalls(old).length, 0);
});

test("the location search reads names through it", () => {
	const route = read("app/api/media/search/route.ts");
	assert.match(route, /await findIndexedTreeFilesByName\(supabase, ghlIndexScope\(userId, loc\.location_id\), q, \{/);
	assert.doesNotMatch(route, /readIndexedTreeFiles/);
});

test("the schema: the trigram name index, the function that reads through it, and only the server's", () => {
	const sql = FIND_NAMES;
	assert.ok(SCHEMA_STATEMENTS.includes('CREATE EXTENSION IF NOT EXISTS "pg_trgm" WITH SCHEMA "extensions";'));
	assert.equal(
		schemaIndex("provider_file_index_name_trgm"),
		`CREATE INDEX "provider_file_index_name_trgm" ON "public"."provider_file_index" USING "gin" ("lower"("name") "extensions"."gin_trgm_ops") WHERE (("gone_at" IS NULL) AND ("type" = 'file'::"text"));`,
	);
	// The function's filter holds the index's predicate, so the index can answer it.
	assert.match(sql, /i\.type = 'file'\s+and i\.gone_at is null\s+and lower\(i\.name\) like \$4/);
	// Planned for its values on every call: a plan made once for any value
	// reads a large location through its primary key, never the name index.
	assert.match(sql, /LANGUAGE "plpgsql"/);
	assert.match(sql, /return query execute\s+\$q\$[\s\S]+\$q\$\s+using\s/);
	// A literal: the backslash first, then the two wildcards.
	assert.match(sql, /replace\(replace\(replace\(lower\(p_query\), '\\', '\\\\'\), '%', '\\%'\), '_', '\\_'\)/);
	assert.match(sql, /SET "search_path" TO ''/);
	assert.doesNotMatch(sql, /SECURITY DEFINER/);
	assert.match(sql, /order by i\.file_id/);
	const signature = '"public"."provider_file_index_find_names"("p_user_id" "text", "p_provider" "text", "p_location_id" "text", "p_query" "text", "p_limit" integer)';
	assert.deepEqual(schemaPrivileges("provider_file_index_find_names").split("\n"), [
		`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`,
		`GRANT ALL ON FUNCTION ${signature} TO "service_role";`,
	]);
});

/* ------------------------------------------------------------------ */
/*  Addresses                                                          */
/* ------------------------------------------------------------------ */

const urlRow = (userId: string, provider: string, fileId: string, url: string, seenAgoMs: number, extra: Row = {}): Row => ({
	user_id: userId,
	provider,
	location_id: provider === "SharedStorage" ? SHARED : "loc-1",
	file_id: fileId,
	type: "file",
	name: `${fileId}.mp4`,
	url,
	parent_id: ROOT_PARENT,
	seen_at: iso(NOW - seenAgoMs),
	gone_at: null,
	...extra,
});

function addresses(): Row[] {
	return [
		// A selection wrote the newest row; our listing of the location saw the file an hour ago.
		urlRow("u1", "HighLevel", "hl-1", "https://cdn.test/hl-1-selected", 60_000),
		urlRow("location", "HighLevel", "hl-1", "https://cdn.test/hl-1-listed", 3_600_000),
		// My Files rows, whoever's walk wrote them: the newest wins.
		urlRow("u2", "SharedStorage", "my-1", "https://cdn.test/my-1-old", 7_200_000),
		urlRow("u3", "SharedStorage", "my-1", "https://cdn.test/my-1-new", 300_000),
		// None of these is an address a listing holds now.
		urlRow("location", "HighLevel", "gone-1", "https://cdn.test/gone-1", 60_000, { gone_at: iso(NOW - 1_000) }),
		urlRow("u1", "HighLevel", "sel-only", "https://cdn.test/sel-only-selected", 60_000),
		urlRow("location", "HighLevel", "bad-url", "blob:https://x/1", 60_000),
		urlRow("location", "HighLevel", "folder-1", "https://cdn.test/folder-1", 60_000, { type: "folder" }),
		urlRow("location", "IncludedStorage", "inc-1", "https://cdn.test/inc-1-listed", 60_000),
	];
}

test("an address is one a listing saw: the newest live row a walk or our location listing wrote, never a selection's", async () => {
	const db = fileIndexDb({ provider_file_index: addresses() });
	const urls = await indexedFileUrls(db.client, ["hl-1", "my-1", "gone-1", "sel-only", "bad-url", "folder-1", "inc-1", "nobody", ""]);
	assert.deepEqual(Object.fromEntries(urls), {
		"hl-1": "https://cdn.test/hl-1-listed",
		"my-1": "https://cdn.test/my-1-new",
	});
});

test("many files are read a hundred at a time, and a read that fails leaves its files out", async () => {
	const rows = Array.from({ length: 250 }, (_, i) => urlRow("location", "HighLevel", `f${i}`, `https://cdn.test/f${i}`, 60_000));
	const db = fileIndexDb({ provider_file_index: rows });
	const urls = await indexedFileUrls(db.client, rows.map((r) => String(r.file_id)));
	assert.equal(urls.size, 250);
	const reads = db.calls.filter((c) => c.table === "provider_file_index" && c.op === "select");
	assert.equal(reads.length, 3);

	const down = fileIndexDb({ provider_file_index: rows }, { failReads: new Set(["provider_file_index"]) });
	assert.equal((await indexedFileUrls(down.client, ["f1"])).size, 0);
});

test("the file route's lookup takes a listing's address over a newer selection's, and a selection's when that is all", async () => {
	const db = fileIndexDb({ provider_file_index: addresses() });
	assert.equal(await indexedFileUrl(db.client, "hl-1"), "https://cdn.test/hl-1-listed");
	assert.equal(await indexedFileUrl(db.client, "sel-only"), "https://cdn.test/sel-only-selected", "as before");
	assert.equal(await indexedFileUrl(db.client, "gone-1"), null);
	assert.equal(await indexedFileUrl(db.client, "bad-url"), null);
});

test("withIndexedUrls replaces HighLevel and My Files addresses it holds and leaves the rest", async () => {
	const db = fileIndexDb({ provider_file_index: addresses() });
	const files = [
		{ provider: "HighLevel", fileId: "hl-1", url: "https://cdn.test/hl-1-frozen" },
		{ provider: "IncludedStorage", fileId: "inc-1", url: "https://cdn.test/inc-1" },
		{ provider: "SharedStorage", fileId: "unknown", url: "https://cdn.test/unknown" },
		{ provider: "SharedStorage", fileId: "my-1" },
	];
	const out = await withIndexedUrls(db.client, files);
	assert.deepEqual(
		out.map((f) => f.url),
		["https://cdn.test/hl-1-listed", "https://cdn.test/inc-1", "https://cdn.test/unknown", "https://cdn.test/my-1-new"],
	);
	assert.equal(out[1], files[1], "a file left alone is the same object");
	assert.equal(files[0].url, "https://cdn.test/hl-1-frozen", "the caller's list is not changed");
});

test("transcription takes our address only for someone who may open the file", async () => {
	const asked: string[] = [];
	const lookup = async (_db: unknown, ids: Iterable<string>) => {
		const map = new Map<string, string>();
		for (const id of ids) if (id === "hl-1") map.set(id, "https://cdn.test/hl-1-listed");
		return map;
	};
	const deps = (grant: "yes" | "no" | "throws") => ({
		indexedFileUrls: lookup as typeof indexedFileUrls,
		resolveMediaAccess: (async (_db: unknown, userId: string, ref: { fileId: string }) => {
			asked.push(`${userId}:${ref.fileId}`);
			if (grant === "throws") throw new Error("the database is down");
			return grant === "yes" ? { role: "viewer", via: "selection", ownerId: null, catalogId: null } : null;
		}) as never,
	});
	const db = fileIndexDb().client;
	const ref = { provider: "HighLevel", fileId: "hl-1" };
	assert.equal(await indexFirstUrl(db, "u1", ref, "https://cdn.test/hl-1-frozen", deps("yes")), "https://cdn.test/hl-1-listed");
	assert.equal(await indexFirstUrl(db, "u2", ref, "https://cdn.test/hl-1-frozen", deps("no")), "https://cdn.test/hl-1-frozen");
	assert.equal(await indexFirstUrl(db, "u3", ref, "https://cdn.test/hl-1-frozen", deps("throws")), "https://cdn.test/hl-1-frozen");
	assert.deepEqual(asked, ["u1:hl-1", "u2:hl-1", "u3:hl-1"]);
	// The same address, a file we hold none for, or storage our listings do not cover: no access check.
	assert.equal(await indexFirstUrl(db, "u4", ref, "https://cdn.test/hl-1-listed", deps("no")), "https://cdn.test/hl-1-listed");
	assert.equal(await indexFirstUrl(db, "u4", { provider: "HighLevel", fileId: "x" }, "https://cdn.test/x", deps("no")), "https://cdn.test/x");
	assert.equal(await indexFirstUrl(db, "u4", { provider: "Upload", fileId: "hl-1" }, "https://cdn.test/up", deps("yes")), "https://cdn.test/up");
	assert.deepEqual(asked, ["u1:hl-1", "u2:hl-1", "u3:hl-1"]);
});

test("the cloud transcription route asks before it dispatches, and sends what it was given", () => {
	const route = read("app/api/source-transcribe/offload/route.ts");
	const post = route.slice(route.indexOf("export async function POST"), route.indexOf("export async function GET"));
	const asked = post.indexOf("await indexFirstUrl(");
	assert.ok(asked > post.indexOf("if (body.mediaType !== \"video\""), "after the body is checked");
	assert.ok(asked < post.indexOf("dispatchBrowserJob("), "before the job is made");
	assert.match(post, /\{ provider: body\.provider, fileId: body\.fileId \},\s*body\.url,/);
	assert.doesNotMatch(post, /url: body\.url/);
	// The split parts' addresses still come from their manifest.
	assert.match(post, /args\.parts = manifest\.parts;/);
});

test("the reach set gives a selected file our listing's address, keeps My Files' live one, and a selection's otherwise", async () => {
	const db = fileIndexDb({
		provider_file_index: [
			urlRow("location", "HighLevel", "pick-hl", "https://cdn.test/pick-hl-listed", 60_000),
			urlRow("u9", "SharedStorage", "pick-my", "https://cdn.test/pick-my-index", 60_000),
			urlRow("u1", "HighLevel", "pick-sel", "https://cdn.test/pick-sel-selected", 60_000),
			urlRow("location", "HighLevel", "idx-1", "https://cdn.test/idx-1-listed", 60_000),
		],
		source_vision_index: [{ id: "v1", user_id: "u1", provider: "HighLevel", provider_file_id: "idx-1", pipeline_id: "p1", status: "done" }],
		pipeline_configs: [{ id: "p1", user_id: "u1", generation_settings: {} }],
	});
	const refs = new Map<string, ReachableFile>([
		["pick-hl", { provider: "HighLevel", sourceId: "loc-1", url: "https://cdn.test/pick-hl-frozen", via: "pipeline" }],
		["pick-my", { provider: "SharedStorage", sourceId: "__shared_storage__", url: "https://cdn.test/pick-my-frozen", via: "pipeline" }],
		["pick-sel", { provider: "HighLevel", sourceId: "loc-1", url: "https://cdn.test/pick-sel-frozen", via: "pipeline" }],
		["pick-inc", { provider: "IncludedStorage", sourceId: "__included_storage__", url: "https://cdn.test/pick-inc", via: "pipeline" }],
	]);
	const set = await listReachableKeys(db.client, "u1", {}, {
		reachableFileRefsListing: async () => ({ files: refs, complete: true }),
		ownSharedStorageListing: async () => ({
			files: [{ id: "pick-my", name: "Mine.mp4", url: "https://cdn.test/pick-my-live" }],
			fromIndex: false,
			complete: true,
			asOf: NOW,
		}),
	});
	const url = (key: string) => set.keys.get(key)?.url;
	assert.equal(url("HighLevel::pick-hl"), "https://cdn.test/pick-hl-listed", "our listing's, not the frozen one");
	assert.equal(set.names.get("HighLevel::pick-hl")?.url, "https://cdn.test/pick-hl-listed");
	assert.equal(url("SharedStorage::pick-my"), "https://cdn.test/pick-my-live", "My Files was just listed");
	assert.equal(url("HighLevel::pick-sel"), "https://cdn.test/pick-sel-frozen", "a selection's row is not a listing");
	assert.equal(url("IncludedStorage::pick-inc"), "https://cdn.test/pick-inc");
	assert.equal(url("HighLevel::idx-1"), "https://cdn.test/idx-1-listed", "a file only indexed gets one too");
});

/** A relay double: records each job. */
function dispatcher() {
	const jobs: Array<{ tool: string; args: Record<string, unknown> }> = [];
	const dispatch = (async (opts: { tool: string; args?: unknown }) => {
		jobs.push({ tool: opts.tool, args: (opts.args ?? {}) as Record<string, unknown> });
		return { status: "running", jobId: `job-${opts.tool}` };
	}) as never;
	return { dispatch, jobs };
}

test("a vision index job fetches a HighLevel file from our listing's address", async () => {
	const db = fileIndexDb({
		provider_file_index: [urlRow("location", "HighLevel", "vid-1", "https://cdn.test/vid-1-listed", 60_000)],
	});
	const relay = dispatcher();
	const out = await enqueueSourceVisionIndex({
		supabase: db.client,
		userId: "u1",
		files: [
			{ provider: "HighLevel", fileId: "vid-1", url: "https://cdn.test/vid-1-frozen", name: "vid-1.mp4", contentType: "video/mp4" },
			{ provider: "IncludedStorage", fileId: "inc-1", url: "https://cdn.test/inc-1.mp4", name: "inc-1.mp4", contentType: "video/mp4" },
		],
		browserOnly: true,
		captions: false,
		speakers: false,
		dispatch: relay.dispatch,
	});
	assert.equal(out.status, "running");
	const tools = relay.jobs.map((j) => j.tool);
	assert.ok(tools.includes("source_index_vision"), tools.join(", "));
	// Every pass that fetches the files fetches them from there.
	for (const job of relay.jobs) {
		const urls = Object.fromEntries(((job.args.files ?? []) as Array<{ fileId: string; url: string }>).map((f) => [f.fileId, f.url]));
		assert.deepEqual(urls, { "vid-1": "https://cdn.test/vid-1-listed", "inc-1": "https://cdn.test/inc-1.mp4" }, job.tool);
	}
	const enqueue = read("lib/source/vision/enqueue.ts");
	const body = enqueue.slice(enqueue.indexOf("export async function enqueueSourceVisionIndex"));
	assert.ok(
		body.indexOf("withIndexedUrls(opts.supabase, opts.files)") < body.indexOf("filesNeedingUrl("),
		"before a file without an address is named",
	);
});

test("the unit chain runs this file", () => {
	assert.match(read("package.json"), /tsx --test test\/file-index-names-urls\.test\.ts/);
});
