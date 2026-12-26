/**
 * A video kept in My Files by its link, or as a copy in the person's own
 * folder, has no id of a storage provider's: its library item's id is its name
 * (provider "url"). The tools that add and list files say so, and the person
 * may transcribe, index and search it by that name without selecting it on a
 * pipeline first. Nobody else may, and what an item says about itself (its
 * address, the ids inside it) opens nothing.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceTools } from "../lib/mcp/tools/sources";
import { McpToolError } from "../lib/mcp/types";
import { listReadableTranscriptFileIds, resolveMediaAccess } from "../lib/media/access";
import { assertFileReachable, listReachableKeys } from "../lib/media/search/reachable";
import { fakeTables } from "./helpers/fake-tables";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";

const ME = "11111111-1111-4111-8111-111111111111";
const THEM = "22222222-2222-4222-8222-222222222222";
const LINK = "https://media.example.com/talk.mp4";

type Row = Record<string, unknown>;
type Item = { id: string; url: string; provider?: string; sourceId?: string; fileId?: string } & Row;

const world = (items: Row[] = [], more: Record<string, Row[]> = {}) =>
	fakeTables({
		users: [
			{ id: ME, library_id: "lib-me" },
			{ id: THEM, library_id: "lib-them" },
		],
		library_items: items,
		...more,
	});

const call = async (name: string, db: ReturnType<typeof world>, userId: string, args: Row) => {
	const tool = sourceTools.find((t) => t.name === name);
	assert.ok(tool?.handler, name);
	return (await tool.handler(args, { supabase: db.client, userId } as never)) as Row;
};

/** No HighLevel in these tests: My Files there is empty and nothing is looked up. */
const NO_HIGHLEVEL = {
	ownSharedStorageListing: async () => ({ files: [], fromIndex: false, complete: true, asOf: null }) as never,
	indexedFileUrls: async () => new Map<string, string>(),
};

const isNotFound = (e: unknown) => e instanceof McpToolError && e.status === 404;

test("a video added by its link is named in the answer, and that name opens it for the person who added it only", async () => {
	const db = world();
	const out = await call("source_add_from_url", db, ME, { url: LINK, name: "Talk.mp4", mediaType: "video", hosted: false });
	const item = out.item as Item;
	assert.ok(item.id);
	assert.deepEqual([item.provider, item.sourceId, item.fileId, item.url], ["url", "url", item.id, LINK]);
	assert.equal("source_meta" in item, false, "what the item keeps for itself is not shown");
	const ref = { provider: "url", sourceId: "url", fileId: item.id };

	assert.equal((await assertFileReachable(db.client, ME, ref)).via, "myfiles");
	assert.equal((await resolveMediaAccess(db.client, ME, { ...ref, sourceId: "" }))?.role, "editor", "the source id is not needed");
	assert.deepEqual([...(await listReadableTranscriptFileIds(db.client, ME, "url", [item.id, "another"]))], [item.id]);

	await assert.rejects(assertFileReachable(db.client, THEM, ref), isNotFound);
	assert.equal((await listReadableTranscriptFileIds(db.client, THEM, "url", [item.id])).size, 0);
	// The address is not a name, and the item answers to its own provider only.
	for (const other of [{ ...ref, fileId: LINK }, { ...ref, provider: "HighLevel" }, { ...ref, provider: "Share" }, { ...ref, provider: "constructor" }]) {
		await assert.rejects(assertFileReachable(db.client, ME, other), isNotFound, JSON.stringify(other));
	}
});

test("the files a search looks in include the person's own links, with the address each item holds", async () => {
	const mine = "aaaaaaaa-0000-4000-8000-000000000001";
	const shared = "aaaaaaaa-0000-4000-8000-000000000002";
	const theirs = "bbbbbbbb-0000-4000-8000-000000000001";
	const db = world([
		{ id: mine, user_id: ME, library_id: "lib-me", source: "url", source_id: null, name: "Talk.mp4", mime_type: "video/mp4", url: LINK, source_meta: {} },
		{ id: shared, user_id: ME, library_id: "lib-me", source: "share", source_id: "link-1:f1", name: "Shared.mp4", url: "/api/share-links/file?id=1", source_meta: { shareLinkId: "link-1" } },
		{ id: theirs, user_id: THEM, library_id: "lib-them", source: "url", source_id: null, name: "Private.mp4", url: "https://media.example.com/private.mp4", source_meta: {} },
		// An item can be saved with any id in it. It names itself, never that file.
		{ id: "aaaaaaaa-0000-4000-8000-000000000003", user_id: ME, library_id: "lib-me", source: "url", source_id: theirs, name: "Claims another", url: LINK, source_meta: { provider: "url", providerFileId: theirs } },
	]);
	const all = await listReachableKeys(db.client, ME, {}, NO_HIGHLEVEL);
	assert.equal(all.gaps, undefined);
	assert.deepEqual(
		[...all.keys.keys()].sort(),
		[`Share::${shared}`, `url::${mine}`, "url::aaaaaaaa-0000-4000-8000-000000000003"].sort(),
	);
	assert.deepEqual(all.keys.get(`url::${mine}`), { provider: "url", fileId: mine, sourceId: "url", name: "Talk.mp4", url: LINK, contentType: "video/mp4", via: "myfiles" });
	assert.equal(all.keys.get(`Share::${shared}`)?.sourceId, "share:link-1");

	// Narrowed to the files named, as source_index_vision asks for an address; an id that is no item's is not asked for.
	const one = await listReachableKeys(db.client, ME, { fileIds: [mine, theirs, "not-an-item"] }, NO_HIGHLEVEL);
	assert.deepEqual([...one.keys.keys()], [`url::${mine}`]);
});

test("a file listed in My Files says what the other tools call it, whatever keeps it", async () => {
	const OWN_LOCATION = "own-location";
	const items: Row[] = [
		{ id: "i-link", source: "url", source_id: null, url: LINK },
		{ id: "i-shared-storage", source: "ghl", source_id: "m-1", url: `https://assets.cdn.filesafe.space/${SHARED_GHL_LOCATION_ID}/media/m-1.mp4` },
		{ id: "i-own-location", source: "ghl", source_id: "m-2", url: "https://files.leadconnectorhq.com/file/22222222-2222-4222-8222-222222222222/a.mp4" },
		{ id: "i-unknown", source: "ghl", source_id: "m-3", url: "https://files.leadconnectorhq.com/file/33333333-3333-4333-8333-333333333333/a.mp4" },
		{ id: "i-folder", source: "url", source_id: "drive-file", url: LINK, source_meta: { provider: "GoogleDrive", providerSourceId: "drive-1", providerFileId: "drive-file" } },
	].map((r, n) => ({ user_id: ME, library_id: "lib-me", folder_id: null, name: `${r.id}.mp4`, media_type: "video", thumbnail_url: null, source_meta: {}, created_at: `2026-12-0${n + 1}T00:00:00Z`, ...r }));
	const db = world(items, { storage_objects: [{ url: items[2].url, ghl_location_id: OWN_LOCATION }] });

	const out = await call("folder_browse", db, ME, { provider: "project", limit: 3 });
	const page2 = await call("folder_browse", db, ME, { provider: "project", limit: 3, cursor: out.nextCursor });
	const files = [...(out.files as Item[]), ...(page2.files as Item[])];
	assert.equal(out.total, 5);
	const named = Object.fromEntries(files.map((f) => [f.id, f.provider ? [f.provider, f.sourceId, f.fileId] : null]));
	assert.deepEqual(named, {
		"i-link": ["url", "url", "i-link"],
		"i-shared-storage": ["SharedStorage", "__shared_storage__", "m-1"],
		"i-own-location": ["HighLevel", OWN_LOCATION, "m-2"],
		// Nothing says which location holds it, and a guess would name another file.
		"i-unknown": null,
		"i-folder": ["GoogleDrive", "drive-1", "drive-file"],
	});
	for (const f of files) for (const inside of ["source", "source_id", "source_meta"]) assert.ok(!(inside in f), `${f.id} does not show ${inside}`);
});
