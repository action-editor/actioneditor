/**
 * A HighLevel move takes only what is the mover's (integrations/highlevel/media-relocate.ts).
 *
 * My Files is one HighLevel location for everybody, so its token reads and
 * deletes anybody's file, and a move points what every account saved at the
 * copy. The file's id and its list of parts come from a browser: each part has
 * to be where the mover's files are, by HighLevel's listing or by our index.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";
import { fakeTables } from "./helpers/fake-tables";
import { type RelocateDeps, relocateGhlMedia } from "../integrations/highlevel/media-relocate";

const MOVER = "a0000000-0000-4000-8000-00000000000a";
const OTHER = "b0000000-0000-4000-8000-00000000000b";
const MINE = "aaaaaaaaaaaaaaaaaaaaaaaa";
const PART = "aaaaaaaaaaaaaaaaaaaaaab2";
const THEIRS = "bbbbbbbbbbbbbbbbbbbbbbbb";
const addressOf = (id: string) => `https://files.leadconnectorhq.com/file/${id}/talk.mp4`;

type Listed = { folder: string; url?: string; unfiled?: boolean };

/** HighLevel's folders over `files`, our tables, and what a move asked of both. */
function world(files: Record<string, Listed>, seed: Record<string, Array<Record<string, unknown>>> = {}) {
	const db = fakeTables({
		external_media_transcripts: [],
		provider_file_index: [],
		provider_file_walks: [],
		storage_objects: [],
		source_vision_index: [],
		source_segment_index: [],
		users: [MOVER, OTHER].map((id) => ({ id, ghl_shared_folder_id: `root-of-${id}`, ghl_shared_folder_copies: null })),
		...seed,
	});
	const did: string[] = [];
	const pairs: string[][] = [];
	db.client.rpc = async (fn: string, args: { p_old?: string[]; p_new?: string[] }) => {
		if (fn === "storage_ref_columns") return { data: [{ table_name: "external_media_transcripts", column_name: "provider_file_id" }], error: null };
		if (fn === "replace_storage_ref_column") args.p_old?.forEach((old, i) => pairs.push([old, args.p_new?.[i] ?? ""]));
		return { data: 0, error: null };
	};
	let made = 0;
	const deps = {
		listGhlFolderChildren: async (q: { parentId: string; query?: string }) => ({
			items: Object.entries(files)
				// A search by name leaves out what HighLevel says no folder of.
				.filter(([, f]) => f.folder === q.parentId && !(q.query && f.unfiled))
				.map(([id, f]) => ({ id, type: "file", name: id, parentId: f.unfiled ? null : f.folder, url: f.url ?? addressOf(id), contentType: "video/mp4" })),
		}),
		uploadToGhlMediaLibrary: async (args: { parentId?: string | null }) => {
			const id = `cccccccccccccccccccccc${String(++made).padStart(2, "0")}`;
			files[id] = { folder: args.parentId ?? "" };
			did.push(`upload ${id}`);
			return { mediaId: id, url: addressOf(id) };
		},
		deleteGhlMediaWithToken: async (args: { mediaId: string }) => {
			did.push(`delete ${args.mediaId}`);
			delete files[args.mediaId];
		},
		readPartBytes: async (url: string) => {
			did.push(`read ${url}`);
			return new ArrayBuffer(8);
		},
	} as unknown as RelocateDeps;
	const move = (o: { locationId?: string; from?: string; provider?: "SharedStorage" | "HighLevel" } = {}) =>
		relocateGhlMedia(
			{
				supabase: db.client,
				userId: MOVER,
				target: { token: "t", locationId: o.locationId ?? SHARED_GHL_LOCATION_ID, fromFolderId: o.from ?? `root-of-${MOVER}`, toFolderId: "to" },
				mediaId: MINE,
				name: "talk.mp4",
				provider: o.provider ?? "SharedStorage",
			},
			deps,
		);
	return { db, files, did, pairs, move };
}

const partsOf = (...ids: string[]) => ({
	version: 1,
	totalDurationSec: 60 * ids.length,
	parts: ids.map((fileId, i) => ({ fileId, startSec: i * 60, endSec: i * 60 + 60, overlapSec: 0, durationSec: 60, url: "https://example.com/any.mp4" })),
});
const manifest = (...ids: string[]) => [{ provider: "SharedStorage", provider_file_id: MINE, created_by: MOVER, parts_json: partsOf(...ids) }];
const indexed = (userId: string, fileId: string, parent: string, extra: Record<string, unknown> = {}) => ({
	user_id: userId,
	provider: "SharedStorage",
	location_id: SHARED_GHL_LOCATION_ID,
	file_id: fileId,
	type: "file",
	parent_id: parent,
	url: addressOf(fileId),
	content_type: "video/webm",
	gone_at: null,
	...extra,
});

test("a list of parts that names somebody else's file moves nothing", async () => {
	const w = world({ [MINE]: { folder: `root-of-${MOVER}` }, [THEIRS]: { folder: `root-of-${OTHER}` } }, { external_media_transcripts: manifest(MINE, THEIRS) });
	await assert.rejects(w.move(), /Could not find talk\.part2of2\.mp4 in that folder to move it/);
	assert.deepEqual(w.did, [], "nothing read, copied or deleted");
	assert.deepEqual(w.pairs, []);
});

test("a file that is not in the location is not moved by its id", async () => {
	const w = world({ [THEIRS]: { folder: `root-of-${OTHER}` } });
	await assert.rejects(w.move({ locationId: "a-location-of-their-own", from: "", provider: "HighLevel" }), /Could not find talk\.mp4/);
	assert.deepEqual([w.did, w.pairs], [[], []]);
});

test("a part kept in another folder of the mover's moves by our index of their files", async () => {
	const w = world(
		{ [MINE]: { folder: `root-of-${MOVER}` }, [PART]: { folder: "parts" } },
		{
			external_media_transcripts: manifest(MINE, PART),
			provider_file_index: [indexed(MOVER, "parts", `root-of-${MOVER}`, { type: "folder", url: null }), indexed(MOVER, PART, "parts")],
		},
	);
	const moved = await w.move();
	assert.deepEqual(moved.parts.map((p) => p.oldId), [MINE, PART]);
	assert.ok(w.did.includes(`read ${addressOf(PART)}`), "read from where our index has it");
	assert.deepEqual(w.did.slice(-2), [`delete ${MINE}`, `delete ${PART}`]);
	assert.deepEqual(w.pairs.map(([old]) => old), [addressOf(MINE), MINE, addressOf(PART), PART]);
});

test("a row under the mover's name proves nothing when its folder is somebody else's", async () => {
	for (const row of [
		indexed(MOVER, THEIRS, `root-of-${OTHER}`),
		indexed(OTHER, THEIRS, `root-of-${OTHER}`),
		indexed(MOVER, THEIRS, `root-of-${MOVER}`, { gone_at: "2026-12-01T00:00:00Z" }),
	]) {
		const w = world({ [MINE]: { folder: `root-of-${MOVER}` }, [THEIRS]: { folder: `root-of-${OTHER}` } }, { external_media_transcripts: manifest(MINE, THEIRS), provider_file_index: [row] });
		await assert.rejects(w.move(), /Could not find talk\.part2of2\.mp4/);
		assert.deepEqual(w.did, []);
	}
});

test("a file of a location of the mover's own moves from another folder of it by our listing of that location", async () => {
	const listing = { user_id: "location", provider: "HighLevel", location_id: "loc-own" };
	const w = world({ [MINE]: { folder: "elsewhere" } }, { provider_file_index: [indexed(MOVER, MINE, "elsewhere", listing)] });
	assert.equal((await w.move({ locationId: "loc-own", from: "", provider: "HighLevel" })).parts[0].oldId, MINE);
	// A listing of another location is no listing of this one.
	const other = world({ [MINE]: { folder: "elsewhere" } }, { provider_file_index: [indexed(MOVER, MINE, "elsewhere", { ...listing, location_id: "loc-other" })] });
	await assert.rejects(other.move({ locationId: "loc-own", from: "", provider: "HighLevel" }), /Could not find talk\.mp4/);
});

test("a file HighLevel lists in the folder without naming the folder is in it", async () => {
	const w = world({ [MINE]: { folder: `root-of-${MOVER}`, unfiled: true } });
	assert.equal((await w.move()).parts[0].oldId, MINE);
});
