/**
 * My Files lookups are answered from our own index while it is trusted, and a
 * walk through HighLevel refreshes it (lib/storage/provider-file-index.ts,
 * lib/media/access.ts ownSharedStorageListing).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ownSharedStorageListing, walkOwnSharedStorage } from "../lib/media/access";
import {
	fileInTreeThroughIndex,
	folderInTreeThroughIndex,
	listFolderThroughIndex,
	locationFolderScope,
	sharedFolderScope,
} from "../integrations/highlevel/folder-index";
import { fetchGhlKindPagesForTest, sharedFolderCheckTrusted, SHARED_FOLDER_TRUST_MS } from "../integrations/highlevel/media-list";
import {
	DIRTY_SETTLE_MS,
	FILE_INDEX_TRUST_MS,
	indexedFileUrl,
	indexSelectedFiles,
	indexTrusted,
	markFileIndexDirty,
	markGhlStorageChanged,
	readIndexedTreeFiles,
	selectionRowsToIndex,
	walkMayConfirm,
} from "../lib/storage/provider-file-index";

type Row = Record<string, unknown>;

/** Just enough of the query builder for the calls these modules make. */
function fakeDb(opts: { broken?: boolean } = {}) {
	const tables: Record<string, Row[]> = {
		ghl_locations: [{ id: "loc-row", location_id: "testSharedLocation01", is_active: true }],
		provider_file_index: [],
		provider_file_walks: [],
		provider_folder_listings: [],
	};
	const keysOf: Record<string, string[]> = {
		provider_file_index: ["user_id", "provider", "location_id", "file_id"],
		provider_file_walks: ["user_id", "provider", "location_id"],
		provider_folder_listings: ["user_id", "provider", "location_id", "folder_id"],
	};
	const from = (table: string) => {
		const filters: Array<(r: Row) => boolean> = [];
		let patch: Row | null = null;
		const run = () => {
			if (opts.broken && table.startsWith("provider_file_")) {
				return { data: null, error: { message: `relation "${table}" does not exist` } };
			}
			const rows = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
			if (patch) for (const r of rows) Object.assign(r, patch);
			return { data: rows.map((r) => ({ ...r })), error: null };
		};
		const q: Record<string, unknown> = {
			select: () => q,
			eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
			is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
			in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), q),
			lt: (c: string, v: string) => (filters.push((r) => String(r[c]) < v), q),
			not: (c: string, _op: string, v: unknown) => (filters.push((r) => (r[c] ?? null) !== v), q),
			order: () => q,
			limit: () => q,
			range: () => Promise.resolve(run()),
			maybeSingle: () => {
				const out = run();
				return Promise.resolve({ data: out.data?.[0] ?? null, error: out.error });
			},
			update: (values: Row) => ((patch = values), q),
			upsert: (values: Row | Row[]) => {
				if (opts.broken) return Promise.resolve({ error: { message: "does not exist" } });
				for (const value of Array.isArray(values) ? values : [values]) {
					const keys = keysOf[table];
					const found = tables[table].find((r) => keys.every((k) => r[k] === value[k]));
					if (found) Object.assign(found, value);
					else tables[table].push({ ...value });
				}
				return Promise.resolve({ error: null });
			},
			// biome-ignore lint/suspicious/noThenProperty: the builder is awaited directly after update().
			then: (resolve: (v: unknown) => void) => resolve(run()),
		};
		return q;
	};
	return { tables, client: { from } as never };
}

const file = (id: string, parentId = "root") => ({ id, type: "file" as const, name: `${id}.mp4`, url: `https://cdn/${id}`, size: 10, contentType: "video/mp4", parentId });
const folder = (id: string, parentId = "root") => ({ id, type: "folder" as const, name: id, url: "", size: 0, contentType: "", parentId });

function highLevel(tree: Record<string, ReturnType<typeof file | typeof folder>[]>, failing: Set<string> = new Set()) {
	const calls: string[] = [];
	return {
		calls,
		deps: {
			token: async () => "tok",
			findFolder: async () => "root",
			listChildren: (async (o: { parentId: string }) => {
				calls.push(o.parentId);
				if (failing.has(o.parentId)) throw new Error("429 rate limited");
				const items = tree[o.parentId] ?? [];
				return { items, total: items.length };
			}) as never,
		},
	};
}

const withFlag = async (on: boolean, run: () => Promise<void>) => {
	const before = process.env.FILE_INDEX_READ;
	if (on) process.env.FILE_INDEX_READ = "1";
	else delete process.env.FILE_INDEX_READ;
	try {
		await run();
	} finally {
		if (before === undefined) delete process.env.FILE_INDEX_READ;
		else process.env.FILE_INDEX_READ = before;
	}
};

test("trust needs a confirming walk, no change since, and a young confirmation", () => {
	const now = 1_000_000_000;
	assert.equal(indexTrusted(null, now), false);
	assert.equal(indexTrusted({ confirmedAt: null, dirtyAt: null }, now), false);
	assert.equal(indexTrusted({ confirmedAt: now - 5_000, dirtyAt: null }, now), true);
	assert.equal(indexTrusted({ confirmedAt: now - FILE_INDEX_TRUST_MS, dirtyAt: null }, now), false);
	assert.equal(indexTrusted({ confirmedAt: now - 5_000, dirtyAt: now - 1_000 }, now), false);
	assert.equal(indexTrusted({ confirmedAt: now - 5_000, dirtyAt: now - 9_000 }, now), true);
});

test("a walk confirms only when it was complete and the last change had time to show", () => {
	const start = 1_000_000_000;
	assert.equal(walkMayConfirm(null, start, true), true);
	assert.equal(walkMayConfirm(null, start, false), false);
	assert.equal(walkMayConfirm({ confirmedAt: null, dirtyAt: start - 5_000 }, start, true), false);
	assert.equal(walkMayConfirm({ confirmedAt: null, dirtyAt: start - DIRTY_SETTLE_MS }, start, true), true);
});

test("a folder that fails to list makes the walk incomplete, not empty", async () => {
	const db = fakeDb();
	const hl = highLevel({ root: [file("a"), folder("sub")], sub: [file("b", "sub")] }, new Set(["sub"]));
	const walk = await walkOwnSharedStorage(db.client, "u1", hl.deps);
	assert.deepEqual(walk.files.map((f) => f.id), ["a"]);
	assert.equal(walk.complete, false);
	assert.match(walk.reason ?? "", /429/);
	assert.equal(walk.incomplete, "failed", "a listing that failed may answer next time");
});

test("folders past the depth limit, or a folder too large for one listing, make the walk incomplete", async () => {
	const db = fakeDb();
	const deep = highLevel({
		root: [file("a"), folder("d1")],
		d1: [folder("d2", "d1")],
		d2: [folder("d3", "d2")],
		d3: [folder("d4", "d3")],
		d4: [file("far", "d4")],
	});
	const walk = await walkOwnSharedStorage(db.client, "u1", deep.deps);
	assert.equal(walk.complete, false);
	assert.match(walk.reason ?? "", /levels deep/);
	assert.equal(walk.incomplete, "cut", "a limit cuts the same folders every time");
	assert.deepEqual(walk.files.map((f) => f.id), ["a"]);

	const big = highLevel({ root: [file("a")] });
	const capped = await walkOwnSharedStorage(db.client, "u1", {
		...big.deps,
		listChildren: (async () => ({ items: [file("a")], total: 1, capped: true })) as never,
	});
	assert.equal(capped.complete, false);
	assert.match(capped.reason ?? "", /more files than one listing/);
	assert.equal(capped.incomplete, "cut");
});

test("the nightly walk refreshes the index and confirms only a whole walk of one folder", () => {
	const sync = readFileSync(join(import.meta.dirname, "../integrations/highlevel/shared-ledger-sync.ts"), "utf8");
	assert.ok(sync.includes("const sawAll = whole && opts.folderIds.length === 1;"));
	assert.ok(sync.includes("confirm: walkMayConfirm(meta, walkStart, sawAll)"));
	assert.ok(sync.includes("if (frontier.length > 0) whole = false;"));
	const list = readFileSync(join(import.meta.dirname, "../integrations/highlevel/media-list.ts"), "utf8");
	assert.ok(list.includes("if (page >= maxPages) return { items, capped: true };"));
});

test("with reading on, the second listing comes from the index and asks HighLevel nothing", async () => {
	await withFlag(true, async () => {
		const db = fakeDb();
		const hl = highLevel({ root: [file("a"), folder("sub")], sub: [file("b", "sub")] });
		let at = 2_000_000_000_000;
		const now = () => at;
		const first = await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
		assert.equal(first.fromIndex, false);
		assert.deepEqual(first.files.map((f) => f.id).sort(), ["a", "b"]);
		assert.deepEqual(first.walked?.map((f) => f.id).sort(), ["a", "b"], "a whole walk listed them all itself");
		const walked = hl.calls.length;

		at += 5_000;
		const second = await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
		assert.equal(second.fromIndex, true);
		assert.deepEqual(second.files.map((f) => f.id).sort(), ["a", "b"]);
		assert.equal(second.files.find((f) => f.id === "b")?.parentId, "sub");
		assert.equal(hl.calls.length, walked, "no HighLevel request");
		assert.equal(second.walked, undefined, "the index answered: nothing was walked");

		// Another person's rows never leak in.
		const other = await ownSharedStorageListing(db.client, "u2", { now }, highLevel({ root: [file("z")] }).deps);
		assert.deepEqual(other.files.map((f) => f.id), ["z"]);

		at += FILE_INDEX_TRUST_MS;
		const third = await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
		assert.equal(third.fromIndex, false, "walked again once the trust time is over");
	});
});

test("with reading off the walk still answers, and still fills the index", async () => {
	await withFlag(false, async () => {
		const db = fakeDb();
		const hl = highLevel({ root: [file("a")] });
		let at = 2_000_000_000_000;
		const now = () => at;
		await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
		at += 5_000;
		const again = await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
		assert.equal(again.fromIndex, false);
		assert.equal(hl.calls.length, 2);
		assert.equal(db.tables.provider_file_index.filter((r) => r.type === "file").length, 1);
		assert.ok(db.tables.provider_file_walks[0].confirmed_at);
	});
});

test("a partial walk adds to the index and never takes a file away", async () => {
	await withFlag(true, async () => {
		const db = fakeDb();
		let at = 2_000_000_000_000;
		const now = () => at;
		const tree = { root: [file("a"), folder("sub")], sub: [file("b", "sub")] };
		await ownSharedStorageListing(db.client, "u1", { now }, highLevel(tree).deps);

		at += FILE_INDEX_TRUST_MS + 1;
		const limited = highLevel({ root: [file("a"), file("c"), folder("sub")], sub: [] }, new Set(["sub"]));
		const partial = await ownSharedStorageListing(db.client, "u1", { now }, limited.deps);
		assert.equal(partial.complete, false);
		assert.equal(partial.incomplete, "failed");
		assert.deepEqual(partial.files.map((f) => f.id).sort(), ["a", "b", "c"], "b is kept, c is added");
		// What the walk listed itself, without b: a split upload's part is proven by that alone
		// (lib/source/identity-write.ts ownFilesWalk).
		assert.deepEqual(partial.walked?.map((f) => f.id).sort(), ["a", "c"]);
		assert.equal(db.tables.provider_file_index.find((r) => r.file_id === "b")?.gone_at ?? null, null);

		at += 1_000;
		const healed = await ownSharedStorageListing(db.client, "u1", { now }, highLevel({ root: [file("a"), file("c")] }).deps);
		assert.equal(healed.complete, true);
		assert.deepEqual(healed.files.map((f) => f.id).sort(), ["a", "c"]);
		assert.ok(db.tables.provider_file_index.find((r) => r.file_id === "b")?.gone_at, "a complete walk marks it gone");
	});
});

test("an upload marks the index stale, and a walk too soon after does not confirm it", async () => {
	await withFlag(true, async () => {
		const db = fakeDb();
		const scope = { userId: "u1", provider: "SharedStorage", locationId: "testSharedLocation01" };
		const real = Date.now;
		let at = real();
		Date.now = () => at;
		try {
			const now = () => at;
			const hl = highLevel({ root: [file("a")] });
			await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
			at += 5_000;
			await markFileIndexDirty(db.client, scope);
			at += 1_000;
			const soon = await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
			assert.equal(soon.fromIndex, false, "stale: walked");
			at += 1_000;
			const stillStale = await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
			assert.equal(stillStale.fromIndex, false, "a walk right after the change did not confirm");
			at += DIRTY_SETTLE_MS;
			await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
			at += 1_000;
			const settled = await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
			assert.equal(settled.fromIndex, true);
		} finally {
			Date.now = real;
		}
	});
});

test("when HighLevel cannot be reached, the index still answers", async () => {
	await withFlag(true, async () => {
		const db = fakeDb();
		let at = 2_000_000_000_000;
		const now = () => at;
		await ownSharedStorageListing(db.client, "u1", { now }, highLevel({ root: [file("a")] }).deps);
		at += FILE_INDEX_TRUST_MS + 1;
		const down = { token: async () => { throw new Error("token refresh failed"); } };
		const out = await ownSharedStorageListing(db.client, "u1", { now }, down as never);
		assert.deepEqual(out.files.map((f) => f.id), ["a"]);
		assert.equal(out.complete, false);
		assert.equal(out.incomplete, "failed", "HighLevel was not reached: the index stands in, and says so");
		assert.equal(out.walked, undefined, "and nothing was walked");
	});
});

test("without the tables the listing works as before", async () => {
	await withFlag(true, async () => {
		const db = fakeDb({ broken: true });
		const hl = highLevel({ root: [file("a")] });
		const out = await ownSharedStorageListing(db.client, "u1", {}, hl.deps);
		assert.deepEqual(out.files.map((f) => f.id), ["a"]);
		assert.equal(out.fromIndex, false);
	});
});

test("the access check lets the index say yes and only HighLevel say no; uploads mark the index", () => {
	const access = readFileSync(join(import.meta.dirname, "../lib/media/access.ts"), "utf8");
	assert.ok(access.includes("if (!listing.fromIndex) return false;"));
	assert.ok(access.includes("ownSharedStorageListing(supabase, userId, { fresh: true })"));
	const ledger = readFileSync(join(import.meta.dirname, "../lib/storage/object-ledger.ts"), "utf8");
	assert.ok(ledger.includes("markGhlStorageChanged(db, record.userId"));
	for (const route of ["delete", "move", "create-folder"]) {
		const src = readFileSync(join(import.meta.dirname, `../integrations/highlevel/routes/media/${route}.ts`), "utf8");
		assert.ok(src.includes("markGhlStorageChanged("), `${route} marks the index`);
	}
	// A move through any door (route or MCP) marks it where the move is made.
	assert.ok(readFileSync(join(import.meta.dirname, "../integrations/highlevel/media-relocate.ts"), "utf8").includes("markGhlStorageChanged(supabase, opts.userId, target.locationId)"));
});

test("a HighLevel file added to a pipeline gets a row with its address, once", async () => {
	const db = fakeDb();
	const loc = "locA";
	const first = { fileId: "f1", sourceId: loc, provider: "HighLevel", name: "one.mp4", url: "https://cdn/one", contentType: "video/mp4" };
	const sel: Record<string, Record<string, unknown>> = {
		[`${loc}::f1`]: first,
		"__shared_storage__::s1": { fileId: "s1", sourceId: "__shared_storage__", provider: "SharedStorage", name: "mine.mp4", url: "https://cdn/mine" },
		"campaign:c::m1": { fileId: "m1", sourceId: "campaign:c", provider: "Campaign", url: "https://cdn/camp" },
		[`${loc}::nourl`]: { fileId: "nourl", sourceId: loc, provider: "HighLevel", name: "x" },
	};
	assert.equal(await indexSelectedFiles(db.client, "u1", sel), 1);
	const row = db.tables.provider_file_index[0];
	assert.equal(row.location_id, loc);
	assert.equal(row.url, "https://cdn/one");
	assert.equal(await indexedFileUrl(db.client, "f1"), "https://cdn/one");
	assert.equal(await indexedFileUrl(db.client, "m1"), null);

	// The same selection saved again writes nothing; a new address writes one row.
	assert.equal(selectionRowsToIndex("u1", sel, sel).length, 0);
	const moved = { ...sel, [`${loc}::f1`]: { ...first, url: "https://cdn/one-moved" } };
	assert.equal(await indexSelectedFiles(db.client, "u1", moved, sel), 1);
	assert.equal(db.tables.provider_file_index.length, 1);
	assert.equal(await indexedFileUrl(db.client, "f1"), "https://cdn/one-moved");

	// The same file id in another account's location is its own row.
	const other = selectionRowsToIndex("u2", [{ fileId: "f1", sourceId: "locB", provider: "HighLevel", url: "https://cdn/b" }]);
	assert.equal(other[0].location_id, "locB");
});

test("a listing says when it was true, and the search passes that and a Refresh through", async () => {
	await withFlag(true, async () => {
		const db = fakeDb();
		const hl = highLevel({ root: [file("a")] });
		let at = 2_000_000_000_000;
		const now = () => at;
		const walked = await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
		assert.equal(walked.asOf, at);
		at += 240_000;
		const indexed = await ownSharedStorageListing(db.client, "u1", { now }, hl.deps);
		assert.equal(indexed.fromIndex, true);
		assert.equal(indexed.asOf, at - 240_000);
		const calls = hl.calls.length;
		const fresh = await ownSharedStorageListing(db.client, "u1", { now, fresh: true }, hl.deps);
		assert.equal(fresh.fromIndex, false);
		assert.equal(fresh.asOf, at);
		assert.ok(hl.calls.length > calls, "a refresh asks HighLevel");
	});
	const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
	const route = read("app/api/media/search/route.ts");
	assert.ok(route.includes('params.get("refresh") === "1"'));
	assert.ok(route.includes("if (!state.fromIndex && state.complete) return null;"));
	const hook = read("packages/actioneditor-editor/editor/SourceSearch.tsx");
	assert.ok(hook.includes('...(fresh ? { refresh: "1" } : {})'));
	assert.ok(read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx").includes("onClick={search.refresh}"));
});

test("selection saves and the file link read the index", () => {
	const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
	assert.ok(read("app/api/pipeline-configs/route.ts").includes("storedSettings.selectedFiles"));
	assert.ok(read("lib/mcp/tools/sources.ts").includes("indexSelectedFiles(ctx.supabase, ctx.userId, selectedFiles, gen.selectedFiles)"));
	const link = read("app/api/media/file/[fileId]/route.ts");
	assert.ok(link.indexOf("indexedFileUrl(supabase, file.file_id)") < link.indexOf("listOwnSharedStorageFiles(supabase, file.owner_id)"));
});

/* ------------------------------------------------------------------ */
/*  One folder at a time (integrations/highlevel/folder-index.ts)                     */
/* ------------------------------------------------------------------ */

const ON = { FILE_INDEX_READ: "1" };

function folderLister(tree: Record<string, ReturnType<typeof file | typeof folder>[]>, failing: Set<string> = new Set()) {
	const calls: string[] = [];
	const list = (async (o: { parentId?: string }) => {
		const id = o.parentId ?? "";
		calls.push(id);
		if (failing.has(id)) return { items: [], total: 0, error: "GHL 429" };
		// HighLevel leaves parentId off some real children.
		const items = (tree[id] ?? []).map((item) => ({ ...item, parentId: null }));
		return { items, total: items.length };
	}) as never;
	return { calls, list };
}

test("a folder opened twice asks HighLevel once, and its pages after the first ask nothing", async () => {
	const db = fakeDb();
	const hl = folderLister({ root: [folder("sub"), file("a"), file("b")], sub: [file("c")] });
	const scope = sharedFolderScope("u1");
	let now = 1_000_000;
	const open = (folderId: string, fresh = false) =>
		listFolderThroughIndex({ supabase: db.client, scope, token: "tok", folderId, fresh }, { list: hl.list, now: () => now, env: ON });

	const first = await open("root");
	assert.equal(first.fromIndex, false);
	assert.deepEqual(first.items.map((i) => i.id).sort(), ["a", "b", "sub"]);
	now += 60_000;
	const second = await open("root");
	assert.equal(second.fromIndex, true, "the index answers the second look");
	assert.deepEqual(second.items.map((i) => i.id), ["sub", "b", "a"], "folders first, then newest id first");
	assert.equal(second.asOf, 1_000_000);
	assert.deepEqual(hl.calls, ["root"]);

	// Another folder has its own listing; the first one's trust says nothing about it.
	assert.equal((await open("sub")).fromIndex, false);
	assert.deepEqual(hl.calls, ["root", "sub"]);
	// Each child is filed under the folder that listed it.
	assert.equal(db.tables.provider_file_index.find((r) => r.file_id === "c")?.parent_id, "sub");

	// A Refresh asks now; so does a listing older than the trust time.
	assert.equal((await open("root", true)).fromIndex, false);
	now += FILE_INDEX_TRUST_MS + 1;
	assert.equal((await open("root")).fromIndex, false);
	assert.equal(hl.calls.filter((c) => c === "root").length, 3);
});

test("with reading off every look asks HighLevel, and still fills the index", async () => {
	const db = fakeDb();
	const hl = folderLister({ root: [file("a")] });
	const open = () =>
		listFolderThroughIndex({ supabase: db.client, scope: sharedFolderScope("u1"), token: "tok", folderId: "root" }, { list: hl.list, env: {} });
	await open();
	assert.equal((await open()).fromIndex, false);
	assert.equal(hl.calls.length, 2);
	assert.equal(db.tables.provider_file_index.length, 1);
	assert.equal(db.tables.provider_folder_listings.length, 1);
});

test("a change made through the app sends the next look to HighLevel, and a file gone there is gone here", async () => {
	const db = fakeDb();
	const tree = { root: [file("a"), file("b")] };
	const hl = folderLister(tree);
	const scope = sharedFolderScope("u1");
	let now = Date.now() - 10 * 60_000;
	const open = () =>
		listFolderThroughIndex({ supabase: db.client, scope, token: "tok", folderId: "root" }, { list: hl.list, now: () => now, env: ON });
	await open();
	now += 2 * 60_000;
	assert.equal((await open()).fromIndex, true);

	// A delete: marked now (the real clock), which is after that listing.
	tree.root = [file("a")];
	await markGhlStorageChanged(db.client, "u1", "testSharedLocation01");
	now = Date.now() + 1000;
	const after = await open();
	assert.equal(after.fromIndex, false, "the index is behind, so HighLevel is asked");
	assert.deepEqual(after.items.map((i) => i.id), ["a"]);
	// Too soon after the change to trust what HighLevel listed: not noted as the answer.
	assert.equal((await open()).fromIndex, false);

	now += DIRTY_SETTLE_MS + 1000;
	await open();
	const settled = await open();
	assert.equal(settled.fromIndex, true);
	assert.deepEqual(settled.items.map((i) => i.id), ["a"], "the deleted file is not served from the index");
	assert.ok(db.tables.provider_file_index.find((r) => r.file_id === "b")?.gone_at);
});

test("when HighLevel refuses, a folder listed before is answered from the index and marked stale", async () => {
	const db = fakeDb();
	const failing = new Set<string>();
	const hl = folderLister({ root: [file("a")] }, failing);
	const scope = sharedFolderScope("u1");
	let now = 5_000_000;
	const open = (folderId: string) =>
		listFolderThroughIndex({ supabase: db.client, scope, token: "tok", folderId }, { list: hl.list, now: () => now, env: ON });
	await open("root");
	now += FILE_INDEX_TRUST_MS + 1;
	failing.add("root");
	failing.add("never");
	const stale = await open("root");
	assert.equal(stale.fromIndex, true);
	assert.equal(stale.stale, "GHL 429");
	assert.deepEqual(stale.items.map((i) => i.id), ["a"]);
	// A folder never listed has nothing to fall back on: the error is passed on.
	const never = await open("never");
	assert.equal(never.fromIndex, false);
	assert.equal(never.error, "GHL 429");
});

test("a partial listing adds to the index and is not noted as the folder's answer", async () => {
	const db = fakeDb();
	const list = (async () => ({ items: [file("a")], total: 1, error: "files: GHL 500" })) as never;
	const out = await listFolderThroughIndex(
		{ supabase: db.client, scope: sharedFolderScope("u1"), token: "tok", folderId: "root" },
		{ list, env: ON },
	);
	assert.equal(out.fromIndex, false);
	assert.equal(db.tables.provider_file_index.length, 1);
	assert.equal(db.tables.provider_folder_listings.length, 0);
});

test("the tree checks let the index say yes and leave no to HighLevel", async () => {
	const db = fakeDb();
	const hl = folderLister({ root: [folder("sub"), file("a")] });
	const scope = sharedFolderScope("u1");
	await listFolderThroughIndex({ supabase: db.client, scope, token: "tok", folderId: "root" }, { list: hl.list, env: ON });
	let asked = 0;
	const live = (async () => {
		asked++;
		return false;
	}) as never;
	const base = { supabase: db.client, scope, token: "tok", rootFolderId: "root" };
	assert.equal(await folderInTreeThroughIndex({ ...base, folderId: "sub" }, { live, env: ON }), true);
	assert.equal(await fileInTreeThroughIndex({ ...base, fileId: "a" }, { live, env: ON }), true);
	assert.equal(asked, 0, "a yes from the index asks nothing");
	// Someone else's folder is not in this person's rows: HighLevel decides.
	assert.equal(await folderInTreeThroughIndex({ ...base, folderId: "theirs" }, { live, env: ON }), false);
	// A folder id is not a file id.
	assert.equal(await fileInTreeThroughIndex({ ...base, fileId: "sub" }, { live, env: ON }), false);
	assert.equal(asked, 2);
	// Another person's index does not vouch for this one.
	const other = { ...base, scope: sharedFolderScope("u2") };
	assert.equal(await folderInTreeThroughIndex({ ...other, folderId: "sub" }, { live, env: ON }), false);
	// With reading off the index is not consulted.
	assert.equal(await folderInTreeThroughIndex({ ...base, folderId: "sub" }, { live, env: {} }), false);
});

test("a whole walk lets each folder answer for itself afterwards", async () => {
	await withFlag(true, async () => {
		const db = fakeDb();
		const hl = highLevel({ root: [folder("sub"), file("a")], sub: [file("b")] });
		await ownSharedStorageListing(db.client, "u1", {}, hl.deps);
		assert.deepEqual(db.tables.provider_folder_listings.map((r) => r.folder_id).sort(), ["root", "sub"]);
		assert.equal(db.tables.provider_file_index.find((r) => r.file_id === "b")?.parent_id, "sub");
		const lister = folderLister({});
		const sub = await listFolderThroughIndex(
			{ supabase: db.client, scope: sharedFolderScope("u1"), token: "tok", folderId: "sub" },
			{ list: lister.list, env: ON },
		);
		assert.equal(sub.fromIndex, true);
		assert.deepEqual(sub.items.map((i) => i.id), ["b"]);
		assert.equal(lister.calls.length, 0);
	});
});

test("a location of one's own is indexed once for everyone, and searched from the index only when every folder is vouched for", async () => {
	const db = fakeDb();
	const hl = folderLister({ "": [folder("f1"), file("a")], f1: [file("b")] });
	const scope = locationFolderScope("locA");
	assert.deepEqual(scope, { userId: "location", provider: "HighLevel", locationId: "locA" });
	const now = 9_000_000;
	const open = (folderId: string) =>
		listFolderThroughIndex({ supabase: db.client, scope, token: "tok", folderId }, { list: hl.list, now: () => now, env: ON });
	await open("");
	// The root is kept under a key of its own: an empty id is lost in an `in` filter.
	assert.deepEqual(db.tables.provider_folder_listings.map((r) => r.folder_id), ["__root__"]);
	// The root is listed, but folder f1 has not been: the tree is not known.
	assert.equal(await readIndexedTreeFiles(db.client, scope, { now: now + 1000 }), null);
	await open("f1");
	const all = await readIndexedTreeFiles(db.client, scope, { now: now + 1000 });
	assert.deepEqual(all?.map((f) => f.id).sort(), ["a", "b"]);
	// Old listings vouch for nothing.
	assert.equal(await readIndexedTreeFiles(db.client, scope, { now: now + FILE_INDEX_TRUST_MS + 1 }), null);
	// A file added to a pipeline has a row with no folder: it is not the root's child.
	db.tables.provider_file_index.push({ user_id: "location", provider: "HighLevel", location_id: "locA", file_id: "z", type: "file", name: "z.mp4", url: "", parent_id: null, gone_at: null });
	assert.deepEqual((await readIndexedTreeFiles(db.client, scope, { now: now + 1000 }))?.map((f) => f.id).sort(), ["a", "b"]);
	assert.equal((await open("")).items.some((i) => i.id === "z"), false);
});

test("the checked My Files folder is remembered for hours, not listed on every upload", () => {
	const now = 10_000_000_000;
	assert.equal(sharedFolderCheckTrusted(null, now, {}), false);
	assert.equal(sharedFolderCheckTrusted(now - 60_000, now, {}), true);
	assert.equal(sharedFolderCheckTrusted(now - SHARED_FOLDER_TRUST_MS - 1, now, {}), false);
	assert.equal(sharedFolderCheckTrusted(now - 60_000, now, { GHL_SHARED_FOLDER_TRUST_MS: "0" }), false, "0 turns it off");
	assert.equal(sharedFolderCheckTrusted(now - 60_000, now, { GHL_SHARED_FOLDER_TRUST_MS: "30000" }), false);
	const storage = readFileSync(join(import.meta.dirname, "../integrations/highlevel/shared-storage.ts"), "utf8");
	assert.ok(storage.includes("pickSharedUserFolderRemembered(supabase, token, internalUserId, forceRefresh)"), "a forced refresh lists now");
	assert.match(storage, /\[400, 404, 422\]\.includes\(res\.status\)[\s\S]{0,400}ensureGhlUserFolder\(token, internalUserId, undefined, true\)/, "an upload HighLevel refuses looks the folder up again once");
});

test("the browse routes and the editor pass a Refresh through", () => {
	for (const route of ["browse", "browse-shared"]) {
		const src = readFileSync(join(import.meta.dirname, `../integrations/highlevel/routes/media/${route}.ts`), "utf8");
		assert.ok(src.includes('searchParams.get("refresh") === "1"'), `${route} takes refresh=1`);
		assert.ok(src.includes("from_index: listed.fromIndex"));
	}
	assert.ok(
		readFileSync(join(import.meta.dirname, "../integrations/highlevel/routes/media/browse.ts"), "utf8").includes("listFolderThroughIndex("),
		"browse lists through the index",
	);
	// browse-shared hands the refresh to the My Files store; HighLevel's lists through the index.
	assert.ok(readFileSync(join(import.meta.dirname, "../integrations/highlevel/routes/media/browse-shared.ts"), "utf8").includes("myFiles.list(userId, { folderId: parentId, fresh })"));
	const myFiles = readFileSync(join(import.meta.dirname, "../integrations/highlevel/my-files.ts"), "utf8");
	assert.ok(myFiles.includes("listFolderThroughIndex("), "browse-shared lists through the index");
	const panel = readFileSync(join(import.meta.dirname, "../packages/actioneditor-editor/editor/CloudSourcesSection.tsx"), "utf8");
	assert.ok(panel.includes('if (fresh && offset === 0) qs.set("refresh", "1");'));
	assert.ok(panel.includes("await browse(activeSource, currentFolderId, true);"), "a change is followed by a fresh look");
});

test("a folder too large for one listing is still answered from the index, but vouches for nothing", async () => {
	const db = fakeDb();
	const calls: string[] = [];
	let items = [folder("f1", ""), file("a", ""), file("b", "")];
	const list = (async (o: { parentId?: string }) => {
		calls.push(o.parentId ?? "");
		return { items, total: items.length, capped: true };
	}) as never;
	const scope = locationFolderScope("big");
	let now = 20_000_000;
	const open = (fresh = false) =>
		listFolderThroughIndex({ supabase: db.client, scope, token: "tok", folderId: "", fresh }, { list, now: () => now, env: ON });
	await open();
	now += 1000;
	// Every further page of the folder reads what the first one saved.
	assert.equal((await open()).fromIndex, true);
	assert.equal(calls.length, 1);
	assert.equal(db.tables.provider_folder_listings[0].capped, true);
	// The capped listing did not see everything, so a child it lacks is kept...
	items = [folder("f1", ""), file("a", "")];
	now += 1000;
	await open(true);
	assert.equal(db.tables.provider_file_index.find((r) => r.file_id === "b")?.gone_at ?? null, null);
	// ...and the whole-location answer is never built on it.
	assert.equal(await readIndexedTreeFiles(db.client, scope, { now: now + 1000 }), null);
});

/* ------------------------------------------------------------------ */
/*  Large folders: 1,000 rows a call                                   */
/* ------------------------------------------------------------------ */

function fakeHighLevel(total: number, opts: { refuseBig?: boolean; noCount?: boolean } = {}) {
	const calls: Array<{ offset: number; limit: number }> = [];
	const fetcher = (async (input: string) => {
		const url = new URL(input);
		const offset = Number(url.searchParams.get("offset"));
		const limit = Number(url.searchParams.get("limit"));
		calls.push({ offset, limit });
		if (opts.refuseBig && limit > 100) return new Response("{}", { status: 422 });
		const files = [];
		for (let i = offset; i < Math.min(total, offset + limit); i++) {
			files.push({ _id: `f${String(i).padStart(6, "0")}`, type: "file", name: `${i}.mp4`, url: `https://cdn/${i}`, parentId: "" });
		}
		return new Response(JSON.stringify(opts.noCount ? { files } : { files, count: total }), { status: 200 });
	}) as typeof fetch;
	return { calls, fetcher };
}

test("a folder of thousands of files is read whole, a thousand a call", async () => {
	const args = { token: "tok", locationId: "locA", parentId: "", foldersOnly: false };
	for (const [total, expectCalls] of [[2351, 3], [10_000, 10], [700, 1], [0, 1]] as const) {
		const hl = fakeHighLevel(total);
		const out = await fetchGhlKindPagesForTest({ ...args, fetcher: hl.fetcher });
		assert.equal(out.items.length, total, `${total} files are all returned`);
		assert.equal(out.capped, undefined);
		assert.equal(hl.calls.length, expectCalls, `${total} files take ${expectCalls} calls`);
		assert.ok(hl.calls.every((c) => c.limit === 1000));
	}
	// Without HighLevel's count a full last page is followed by one empty page.
	const noCount = fakeHighLevel(2000, { noCount: true });
	assert.equal((await fetchGhlKindPagesForTest({ ...args, fetcher: noCount.fetcher })).items.length, 2000);
	assert.equal(noCount.calls.length, 3);
	// Past the limit the listing says so instead of pretending to be whole.
	const huge = fakeHighLevel(60_000);
	const capped = await fetchGhlKindPagesForTest({ ...args, fetcher: huge.fetcher });
	assert.equal(capped.capped, true);
	assert.equal(capped.items.length, 50_000);
});

test("if HighLevel refuses the large page, the listing reads at the documented size", async () => {
	const hl = fakeHighLevel(250, { refuseBig: true });
	const out = await fetchGhlKindPagesForTest({ token: "tok", locationId: "locA", parentId: "", foldersOnly: false, fetcher: hl.fetcher });
	assert.equal(out.items.length, 250);
	assert.equal(out.error, undefined);
	assert.deepEqual(hl.calls.map((c) => c.limit), [1000, 100, 100, 100]);
	assert.deepEqual(hl.calls.map((c) => c.offset), [0, 0, 100, 200]);
});

test("an overlapping walk's older seen_at does not get a newer walk's rows marked gone", async () => {
	// 2026-11-19 01:59: two walks of one My Files overlapped. The slower one's
	// upsert wrote its earlier seen_at over the faster one's between that one's
	// write and its marking, and the faster one marked all 780 rows gone though
	// it had just seen every one of them.
	const { writeWalk, writeFolderListing } = await import("../lib/storage/provider-file-index");
	const db = fakeDb();
	const scope = sharedFolderScope("u1");
	const items = [folder("f1"), file("a", "f1"), file("b", "root"), file("c", "root")];
	const t0 = 1_800_000_000_000;
	const t1 = t0 + 1_000;
	const older = new Date(t0).toISOString();
	// The slow walk's upsert lands right after each index write of the fast one.
	const racing = {
		from: (table: string) => {
			const q = (db.client as unknown as { from: (t: string) => Record<string, unknown> }).from(table);
			if (table !== "provider_file_index") return q;
			const upsert = q.upsert as (v: unknown) => Promise<unknown>;
			q.upsert = async (v: unknown) => {
				const out = await upsert(v);
				for (const r of db.tables.provider_file_index) r.seen_at = older;
				return out;
			};
			return q;
		},
	} as never;
	await writeWalk(racing, scope, { items, walkStart: t1, confirm: true });
	let live = db.tables.provider_file_index.filter((r) => !r.gone_at).map((r) => r.file_id).sort();
	assert.deepEqual(live, ["a", "b", "c", "f1"], "a walk marks nothing gone that it saw");

	await writeFolderListing(racing, scope, { folderId: "root", items: [folder("f1"), file("b", "root"), file("c", "root")], listStart: t1, confirm: true });
	live = db.tables.provider_file_index.filter((r) => !r.gone_at).map((r) => r.file_id).sort();
	assert.deepEqual(live, ["a", "b", "c", "f1"], "nor does a folder listing");

	// A child the listing did not see is still marked gone.
	await writeFolderListing(racing, scope, { folderId: "root", items: [folder("f1"), file("b", "root")], listStart: t1 + 1, confirm: true });
	assert.ok(db.tables.provider_file_index.find((r) => r.file_id === "c")?.gone_at, "an unseen child is gone");
});

test("a folder missing from the listing is a complete answer only for a person with no folder on record", async () => {
	const none = { token: async () => "tok", findFolder: async () => null, listChildren: (async () => ({ items: [], total: 0 })) as never };

	// Never had a folder: no files, and that is the whole answer.
	const fresh = fakeDb();
	fresh.tables.users = [{ id: "u1", ghl_shared_folder_id: null }];
	const empty = await walkOwnSharedStorage(fresh.client, "u1", none);
	assert.equal(empty.complete, true);
	assert.equal(empty.files.length, 0);

	// A folder on record that the (page-limited) listing did not return proves
	// nothing: the walk is not complete, so it cannot mark the person's files gone.
	const known = fakeDb();
	known.tables.users = [{ id: "u1", ghl_shared_folder_id: "root" }];
	const missing = await walkOwnSharedStorage(known.client, "u1", none);
	assert.equal(missing.complete, false);
	assert.equal(missing.incomplete, "failed");
	assert.match(missing.reason ?? "", /not in the listing/);
});
