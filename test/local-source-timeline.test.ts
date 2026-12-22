/**
 * A file under Sources → This computer put on the timeline
 * (packages/actioneditor-editor/services/local-source-timeline.ts), and the names of
 * the media a project saved on this device holds by `local://` src
 * (services/local-media-names.ts, the `media` list on the project's row in
 * services/local-projects.ts).
 *
 * The add: which bytes are referenced, moved or copied (and that nothing is
 * stored twice), that the item is linked to its file so the keep rule finds
 * it, where the clip goes, and the Director's editor_add_media contract. The
 * names: what a save lists, what an open renames, and the fallbacks for a
 * project saved before the list. The stores are the real modules over an
 * IndexedDB held in memory; the project store is a small stand-in where the
 * real one would decode media, which Node cannot.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { installMemoryIndexedDb, quietly } from "./helpers/memory-indexeddb";
import { readSource } from "./helpers/read-source";


installMemoryIndexedDb();

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const timeline = () => import("../packages/actioneditor-editor/services/local-source-timeline");
const names = () => import("../packages/actioneditor-editor/services/local-media-names");
const sources = () => import("../packages/actioneditor-editor/services/local-sources");
const media = () => import("../packages/actioneditor-editor/services/media-storage");
const projects = () => import("../packages/actioneditor-editor/services/local-projects");

const META = { duration: 4, width: 64, height: 64, frameRate: 30, codec: "h264", sampleRate: 0, channels: 0 };

/** Every blob `openreel-db` holds, by id: what a copy would add to. */
async function storedBlobIds(projectId: string): Promise<string[]> {
	const { loadProjectMedia } = await media();
	return (await loadProjectMedia(projectId)).map((r) => r.id).sort();
}

async function storeBlob(projectId: string, id: string, file: File) {
	const { saveMediaBlob } = await media();
	await saveMediaBlob(projectId, id, file, { ...META, fileSize: file.size });
}

// ── A project store as the add reads it ──────────────────────────────────

interface FakeItem {
	id: string;
	name: string;
	type: string;
	blob: Blob | null;
	originalUrl?: string;
	isPlaceholder?: boolean;
	metadata: { duration?: number; fileSize?: number };
}

interface FakeClip {
	id: string;
	mediaId: string;
	startTime: number;
	duration: number;
	inPoint: number;
	outPoint: number;
}

const kindOf = (mime: string) => (mime.startsWith("audio/") ? "audio" : mime.startsWith("image/") ? "image" : "video");

/**
 * importMedia writes the bytes under the item's id unless they are `stored`,
 * as the real one does (stores/project-store.ts); the media is 4 s long.
 */
function fakeStore(projectId: string, opts: { generating?: boolean; items?: FakeItem[] } = {}) {
	const groups: string[] = [];
	const imports: Array<{ name: string; id?: string; originalUrl?: string; stored?: boolean }> = [];
	const state = {
		project: {
			id: projectId,
			mediaLibrary: { items: [...(opts.items ?? [])] },
			timeline: { tracks: [] as Array<{ id: string; name: string; type: string; clips: FakeClip[] }> },
		},
		editorInitializing: false,
		generationInProgress: opts.generating ?? false,
		actionHistory: { beginGroup: (label: string) => void groups.push(label), endGroup: () => {} },
		async importMedia(file: File, o: { id?: string; originalUrl?: string; stored?: boolean } = {}) {
			imports.push({ name: file.name, ...o });
			const id = o.id ?? randomUUID();
			if (o.stored !== true) await storeBlob(projectId, id, file);
			state.project.mediaLibrary.items.push({
				id,
				name: file.name,
				type: kindOf(file.type),
				blob: file,
				...(o.originalUrl ? { originalUrl: o.originalUrl } : {}),
				metadata: { duration: kindOf(file.type) === "image" ? undefined : 4, fileSize: file.size },
			});
			return { success: true, actionId: id };
		},
		async addClipToNewTrack(mediaId: string, startTime?: number) {
			const item = state.project.mediaLibrary.items.find((i) => i.id === mediaId);
			if (!item) return { success: false, error: { message: "Media item not found" } };
			const duration = item.metadata.duration ?? 5;
			const track = { id: randomUUID(), name: `${item.type} ${state.project.timeline.tracks.length + 1}`, type: item.type, clips: [] as FakeClip[] };
			track.clips.push({ id: randomUUID(), mediaId, startTime: startTime ?? 0, duration, inPoint: 0, outPoint: duration });
			state.project.timeline.tracks.unshift(track);
			return { success: true };
		},
		async trimClip(clipId: string, inPoint = 0, outPoint = 0) {
			for (const track of state.project.timeline.tracks) {
				const clip = track.clips.find((c) => c.id === clipId);
				if (clip) Object.assign(clip, { inPoint, outPoint, duration: outPoint - inPoint });
			}
			return { success: true };
		},
	};
	return { store: { getState: () => state }, state, groups, imports };
}

const onDevice = (store: ReturnType<typeof fakeStore>["store"], playhead = 0) => ({
	store,
	playhead: () => playhead,
	savesOnDevice: () => true,
	importForAccount: async () => {
		throw new Error("an account's import on a project saved on this device");
	},
});

const video = (name: string, body: string) => new File([body], name, { type: "video/mp4" });

// ── The add ──────────────────────────────────────────────────────────────

test("a library item that already is the file: by its link, its blob, or the same name and size; never a placeholder", async () => {
	const { libraryItemForFile } = await timeline();
	const blob = new Blob(["1234"]);
	const items = [
		{ id: "linked", name: "a.mp4", type: "video", blob, metadata: { fileSize: 4 } },
		{ id: "on-blob", name: "b.mp4", type: "video", blob, originalUrl: "local://blob-b", metadata: { fileSize: 4 } },
		{ id: "named", name: "c.mp4", type: "video", blob, metadata: { fileSize: 4 } },
		{ id: "hole", name: "d.mp4", type: "video", blob: null, isPlaceholder: true, metadata: { fileSize: 4 } },
		{ id: "no-bytes", name: "e.mp4", type: "video", blob: null, originalUrl: "local://blob-e", metadata: { fileSize: 4 } },
		{ id: "uploaded", name: "f.mp4", type: "video", blob: null, originalUrl: "https://cdn.example/f.mp4", metadata: { fileSize: 4 } },
	];
	const file = (extra: Record<string, unknown>) => ({ name: "x.mp4", size: 4, mediaIds: [], mediaBlobId: undefined, ...extra });
	assert.equal(libraryItemForFile(items, file({ mediaIds: ["linked"] }))?.id, "linked");
	assert.equal(libraryItemForFile(items, file({ mediaBlobId: "blob-b" }))?.id, "on-blob");
	assert.equal(libraryItemForFile(items, file({ mediaIds: ["blob-b"] }))?.id, "on-blob", "a link to the blob it is");
	assert.equal(libraryItemForFile(items, file({ name: "c.mp4" }))?.id, "named");
	assert.equal(libraryItemForFile(items, file({ name: "c.mp4", size: 5 })), null, "another size is another file");
	assert.equal(libraryItemForFile(items, file({ mediaIds: ["hole"] })), null, "a placeholder has no bytes to reuse");
	assert.equal(libraryItemForFile(items, file({ mediaBlobId: "blob-e" })), null, "nor an item whose blob did not load");
	assert.equal(libraryItemForFile(items, file({ mediaIds: ["uploaded"] }))?.id, "uploaded", "a cloud item plays from its URL");
	assert.equal(libraryItemForFile(items, file({ name: "c.mp4", size: 0 })), null, "a size of 0 matches no name");
});

test("a file the editor already stores is referenced: nothing written, the item on its blob, at the playhead", async () => {
	const { addLocalSourceToTimeline } = await timeline();
	const { addLocalMediaBlob, readLocalSource } = await sources();
	const P = "local_ref00000000000001";
	await storeBlob(P, "kept-blob", video("beach.mp4", "BEACH"));
	const file = await addLocalMediaBlob({ mediaBlobId: "kept-blob", name: "beach.mp4", size: 5, type: "video/mp4" });
	assert.ok(file);
	const fake = fakeStore(P);
	const before = await storedBlobIds(P);
	const added = await quietly(() => addLocalSourceToTimeline(file.id, {}, onDevice(fake.store, 2.5)));
	assert.ok(added.ok, JSON.stringify(added));
	assert.equal(added.bytes, "referenced");
	assert.equal(added.copiedBytes, 0);
	assert.deepEqual(await storedBlobIds(P), before, "no blob was written");
	assert.deepEqual(fake.imports.map((i) => [i.name, i.originalUrl, i.stored]), [["beach.mp4", "local://kept-blob", true]]);
	const item = fake.state.project.mediaLibrary.items[0];
	assert.equal(item.name, "beach.mp4", "named as the file is on This computer");
	assert.equal(added.start, 2.5, "at the playhead");
	assert.equal(added.duration, 4, "the whole file");
	assert.equal(fake.state.project.timeline.tracks.length, 1, "on a new row");
	assert.deepEqual(fake.groups, ["Add beach.mp4"], "one undo step");
	assert.ok((await readLocalSource(file.id))?.mediaIds?.includes(item.id), "linked to its file");
});

test("a file added without a handle moves its bytes into the project: one copy at rest, the file still reads", async () => {
	const { addLocalSourceToTimeline } = await timeline();
	const { addLocalFiles, readLocalSource, getLocalFile, listLocalSourceLinks } = await sources();
	const P = "local_move0000000000001";
	const { added: rows } = await quietly(() => addLocalFiles([new File(["SOUND BYTES"], "theme.mp3", { type: "audio/mpeg" })]));
	const id = rows[0].id;
	assert.ok((await readLocalSource(id))?.blob, "the record holds the bytes before");
	const fake = fakeStore(P);
	const added = await quietly(() => addLocalSourceToTimeline(id, { start: 1 }, onDevice(fake.store, 9)));
	assert.ok(added.ok, JSON.stringify(added));
	assert.equal(added.bytes, "moved");
	assert.equal(added.copiedBytes, 0);
	assert.equal(added.kind, "audio");
	assert.equal(added.start, 1, "start wins over the playhead");
	const row = await readLocalSource(id);
	assert.equal(row?.blob, undefined, "the record's own copy is gone");
	assert.equal(row?.mediaBlobId, added.mediaId, "and it names the project's blob");
	assert.deepEqual(await storedBlobIds(P), [added.mediaId], "stored once");
	assert.equal(await (await getLocalFile(id))?.text(), "SOUND BYTES", "This computer still plays it");
	assert.equal((await getLocalFile(id))?.name, "theme.mp3");
	const link = (await listLocalSourceLinks())?.find((l) => l.id === id);
	assert.ok(link?.mediaIds.includes(added.mediaId));

	// Again in this project: the library has it, so a second clip and nothing else.
	const again = await quietly(() => addLocalSourceToTimeline(id, {}, onDevice(fake.store, 3)));
	assert.ok(again.ok);
	assert.equal(again.bytes, "reused");
	assert.equal(again.mediaId, added.mediaId);
	assert.equal(fake.state.project.mediaLibrary.items.length, 1, "no second library item");
	assert.equal(fake.state.project.timeline.tracks.length, 2, "a second clip on its own row");
	assert.deepEqual(await storedBlobIds(P), [added.mediaId]);

	// In another project: the file is that blob now, so nothing is written there either.
	const Q = "local_move0000000000002";
	const other = fakeStore(Q);
	const third = await quietly(() => addLocalSourceToTimeline(id, {}, onDevice(other.store)));
	assert.ok(third.ok);
	assert.equal(third.bytes, "referenced");
	assert.deepEqual(await storedBlobIds(Q), [], "no copy for the second project");
	assert.equal(other.state.project.mediaLibrary.items[0].originalUrl, `local://${added.mediaId}`);
});

test("a file on disk is copied once, file size, and every later add references the copy", async () => {
	const { addLocalSourceToTimeline } = await timeline();
	const { addLocalHandles, readLocalSource } = await sources();
	const bytes = video("drone.mp4", "DRONE FOOTAGE");
	let reads = 0;
	const handle = {
		kind: "file",
		name: "drone.mp4",
		getFile: async () => {
			reads += 1;
			return bytes;
		},
		queryPermission: async () => "granted",
		requestPermission: async () => "granted",
		isSameEntry: async () => false,
	};
	const [summary] = await quietly(() => addLocalHandles([handle as unknown as FileSystemFileHandle]));
	const P = "local_copy0000000000001";
	const fake = fakeStore(P);
	const added = await quietly(() => addLocalSourceToTimeline(summary.id, {}, onDevice(fake.store)));
	assert.ok(added.ok, JSON.stringify(added));
	assert.equal(added.bytes, "copied");
	assert.equal(added.copiedBytes, bytes.size);
	assert.deepEqual(await storedBlobIds(P), [added.mediaId]);
	const row = await readLocalSource(summary.id);
	assert.ok(row?.handle, "the file stays a handle on disk");
	assert.equal(row?.mediaBlobId, added.mediaId, "and names the copy");

	const readsBefore = reads;
	const Q = "local_copy0000000000002";
	const other = fakeStore(Q);
	const again = await quietly(() => addLocalSourceToTimeline(summary.id, {}, onDevice(other.store)));
	assert.ok(again.ok);
	assert.equal(again.bytes, "referenced", "the copy is reused");
	assert.equal(reads, readsBefore, "the disk is not read again");
	assert.deepEqual(await storedBlobIds(Q), []);

	// A handle whose permission is refused: said plainly, nothing added.
	const refused = {
		...handle,
		name: "locked.mp4",
		getFile: async () => video("locked.mp4", "LOCKED"),
		queryPermission: async () => "denied",
		requestPermission: async () => "denied",
	};
	const [locked] = await quietly(() => addLocalHandles([refused as unknown as FileSystemFileHandle]));
	const third = fakeStore("local_copy0000000000003");
	const no = await quietly(() => addLocalSourceToTimeline(locked.id, {}, onDevice(third.store)));
	assert.equal(no.ok, false);
	assert.match(!no.ok ? no.error : "", /could not read locked\.mp4 from disk/);
	assert.equal(third.state.project.mediaLibrary.items.length, 0);
});

test("a part of a video: its in-point and length, held to the file", async () => {
	const { addLocalSourceToTimeline } = await timeline();
	const { addLocalFiles } = await sources();
	const { added: rows } = await quietly(() => addLocalFiles([video("talk.mp4", "TALK")]));
	const fake = fakeStore("local_range000000000001");
	const part = await quietly(() => addLocalSourceToTimeline(rows[0].id, { trimStart: 1, duration: 2 }, onDevice(fake.store)));
	assert.ok(part.ok, JSON.stringify(part));
	const clip = fake.state.project.timeline.tracks[0].clips[0];
	assert.deepEqual([clip.inPoint, clip.outPoint, clip.duration], [1, 3, 2]);
	assert.equal(part.duration, 2);
	const tail = await quietly(() => addLocalSourceToTimeline(rows[0].id, { trimStart: 3, duration: 10 }, onDevice(fake.store)));
	assert.ok(tail.ok);
	assert.equal(tail.duration, 1, "no longer than what is left of the 4 s file");
});

test("refusals say why: not media, gone, a generate run holding the editor; an account's add imports and uploads", async () => {
	const { addLocalSourceToTimeline } = await timeline();
	const { addLocalFiles } = await sources();
	const { added: rows } = await quietly(() =>
		addLocalFiles([new File(["%PDF"], "brief.pdf", { type: "application/pdf" }), video("clip.mp4", "CLIP")]),
	);
	const [pdf, clip] = rows;
	const fake = fakeStore("local_refuse00000000001");
	const notMedia = await quietly(() => addLocalSourceToTimeline(pdf.id, {}, onDevice(fake.store)));
	assert.match(!notMedia.ok ? notMedia.error : "", /not a video, a sound, a picture or a 3D model/);
	const gone = await quietly(() => addLocalSourceToTimeline("no-such-file", {}, onDevice(fake.store)));
	assert.match(!gone.ok ? gone.error : "", /no longer under Sources → This computer/);
	const busy = fakeStore("local_refuse00000000002", { generating: true });
	const held = await quietly(() => addLocalSourceToTimeline(clip.id, {}, onDevice(busy.store)));
	assert.match(!held.ok ? held.error : "", /generate run has the editor/);
	assert.equal(busy.imports.length, 0);

	// An account's cloud template: the import a drop on the timeline makes, upload and all.
	const A = "tpl-account-000000001";
	const account = fakeStore(A);
	const handedOver: File[] = [];
	const added = await quietly(() =>
		addLocalSourceToTimeline(
			clip.id,
			{},
			{
				store: account.store,
				playhead: () => 0,
				savesOnDevice: () => false,
				importForAccount: async (file) => {
					handedOver.push(file);
					const res = await account.state.importMedia(file);
					return { id: res.actionId };
				},
			},
		),
	);
	assert.ok(added.ok, JSON.stringify(added));
	assert.equal(added.bytes, "imported");
	assert.deepEqual(handedOver.map((f) => [f.name, f.type]), [["clip.mp4", "video/mp4"]]);
	assert.equal(account.state.project.mediaLibrary.items[0].originalUrl, undefined, "no local:// src for an account's template");
	assert.equal(account.imports[0].stored, undefined, "its bytes are the account import's, written and uploaded by it");
});

test("the keep rule finds an added file's item: removed from the timeline, it is not kept a second time", async () => {
	const { addLocalSourceToTimeline } = await timeline();
	const { addLocalFiles, listLocalSourceLinks } = await sources();
	const { fileForItem } = await import("../packages/actioneditor-editor/services/guest-library-keep");
	const { added: rows } = await quietly(() => addLocalFiles([new File(["PNG"], "logo.png", { type: "image/png" })]));
	const fake = fakeStore("local_keep0000000000001");
	const added = await quietly(() => addLocalSourceToTimeline(rows[0].id, {}, onDevice(fake.store)));
	assert.ok(added.ok);
	assert.equal(added.kind, "image");
	assert.equal(added.duration, 5, "a picture's default length");
	const item = fake.state.project.mediaLibrary.items[0];
	const files = (await listLocalSourceLinks()) ?? [];
	assert.equal(fileForItem(item as never, files)?.id, rows[0].id);
});

test("the Director's editor_add_media for a Local file: what it takes, what it returns, and what it refuses", async () => {
	const { editorAddLocalMedia, isLocalFileAdd, describeLocalAdd } = await timeline();
	const { addLocalFiles } = await sources();
	assert.equal(isLocalFileAdd({ kind: "video", provider: "Local", sourceFileId: "f1" }), true);
	assert.equal(isLocalFileAdd({ kind: "video", provider: "Local", sourceFileId: "f1", src: "https://x/y.mp4" }), false, "a src is a URL add");
	assert.equal(isLocalFileAdd({ kind: "video", provider: "HighLevel", sourceFileId: "f1" }), false);
	assert.equal(isLocalFileAdd({ kind: "video", provider: "Local" }), false);
	assert.equal(isLocalFileAdd({ provider: "Local", sourceFileId: "f1", items: [] }), false, "items[] is the many-at-once add");

	const { added: rows } = await quietly(() => addLocalFiles([new File(["VO"], "voice.wav", { type: "audio/wav" })]));
	const fake = fakeStore("local_tool0000000000001");
	const result = await quietly(() =>
		editorAddLocalMedia(
			{ kind: "video", provider: "Local", sourceFileId: rows[0].id, start: "1.5", duration: 2 },
			onDevice(fake.store),
		),
	);
	assert.equal(result.ok, true);
	assert.equal(result.kind, "audio", "the file's own kind");
	assert.match(String(result.kindNote), /The file is audio/);
	assert.equal(result.start, 1.5, "a number given as text");
	assert.equal(result.duration, 2);
	assert.equal(result.provider, "Local");
	assert.equal(result.sourceFileId, rows[0].id);
	assert.equal(typeof result.clipId, "string");
	assert.equal(result.mediaId, fake.state.project.mediaLibrary.items[0].id);
	assert.match(String(result.note), /voice\.wav \(audio, 2 s\) is on .* at 1\.5 s, from This computer: its bytes moved into the project/);
	assert.equal("copiedBytes" in result, false, "a move writes nothing new, so no size is given");

	// A file kept as a handle is copied once, and the result gives the size.
	const { addLocalHandles } = await sources();
	const disk = new File(["0123456789".repeat(6400)], "tone.mp3", { type: "audio/mpeg" });
	const handle = {
		kind: "file",
		name: "tone.mp3",
		getFile: async () => disk,
		queryPermission: async () => "granted",
		requestPermission: async () => "granted",
		isSameEntry: async () => false,
	} as unknown as FileSystemFileHandle;
	const [picked] = await quietly(() => addLocalHandles([handle]));
	const copiedResult = await quietly(() =>
		editorAddLocalMedia({ kind: "audio", provider: "Local", sourceFileId: picked.id }, onDevice(fake.store)),
	);
	assert.equal(copiedResult.bytes, "copied");
	assert.equal(copiedResult.copiedBytes, disk.size);
	assert.match(String(copiedResult.note), /: 64 KB were copied into this browser once/, "under a megabyte the size is in KB");

	await assert.rejects(
		quietly(() => editorAddLocalMedia({ kind: "video", provider: "Local", sourceFileId: "missing" }, onDevice(fake.store))),
		/no longer under Sources → This computer/,
	);
	const copied = describeLocalAdd({
		ok: true,
		clipId: "c",
		trackId: "t",
		trackName: "Video 2",
		mediaId: "m",
		kind: "video",
		name: "big.mp4",
		start: 0,
		duration: 12,
		bytes: "copied",
		copiedBytes: 52_400_000,
	});
	assert.match(copied, /52\.4 MB were copied into this browser once/);
});

// ── Names ────────────────────────────────────────────────────────────────

test("a save lists each local:// item once with its name and kind, and never a blob id for a name", async () => {
	// A 3D model is listed like video, sound and pictures: a guest's object needs its name back on the open.
	const { localMediaEntries, blobIdsNamedIn, editNamesBlob } = await projects();
	const entries = localMediaEntries([
		{ name: "beach.mp4", type: "video", originalUrl: "local://b1" },
		{ name: "beach copy.mp4", type: "video", originalUrl: "local://b1" },
		{ name: "b2", type: "image", originalUrl: "local://b2" },
		{ name: "theme.mp3", type: "audio", originalUrl: "local://b3" },
		{ name: "chair.glb", type: "model", originalUrl: "local://b4" },
		{ name: "cloud.mp4", type: "video", originalUrl: "https://cdn.example/cloud.mp4" },
		{ name: "  ", type: "video", originalUrl: "local://b5" },
	]);
	assert.deepEqual(entries, [
		{ blobId: "b1", name: "beach.mp4", type: "video" },
		{ blobId: "b3", name: "theme.mp3", type: "audio" },
		{ blobId: "b4", name: "chair.glb", type: "model" },
	]);
	const edit = { timeline: { tracks: [{ clips: [{ asset: { src: "local://b1" } }] }] }, merge: [{ find: "X", replace: '{"src":"local://b33"}' }] };
	assert.deepEqual(blobIdsNamedIn(edit), ["b1", "b33"]);
	assert.equal(editNamesBlob(edit, "b3"), false, "a whole id only");
	assert.equal(editNamesBlob(edit, "b33"), true);
});

test("an open renames only items named by their blob id, and changes a kind only between media kinds", async () => {
	const { namedLocalMedia, mediaKindOf } = await names();
	const items = [
		{ id: "1", name: "blob-a", type: "video", originalUrl: "local://blob-a" },
		{ id: "2", name: "kept name.mp4", type: "video", originalUrl: "local://blob-b" },
		{ id: "3", name: "blob-c", type: "video", originalUrl: "local://blob-c" },
		{ id: "4", name: "cloud.mp4", type: "video", originalUrl: "https://cdn.example/cloud.mp4" },
		{ id: "5", name: "blob-e", type: "model", originalUrl: "local://blob-e" },
	];
	const lookup = new Map([
		["blob-a", { name: "talk.m4a", type: "audio" as const }],
		["blob-b", { name: "other.mp4" }],
		["blob-c", { name: "blob-c" }],
		["blob-e", { name: "chair.glb", type: "image" as const }],
	]);
	const out = namedLocalMedia(items, (id) => lookup.get(id));
	assert.deepEqual(
		out.map((i) => [i.name, i.type]),
		[
			["talk.m4a", "audio"],
			["kept name.mp4", "video"],
			["blob-c", "video"],
			["cloud.mp4", "video"],
			["chair.glb", "model"],
		],
	);
	assert.equal(out[3], items[3], "an account's item is the same object");
	assert.equal(mediaKindOf("", "Clip.MOV"), "video");
	assert.equal(mediaKindOf("audio/x-m4a", "x.mp4"), "audio", "the MIME type first");
	assert.equal(mediaKindOf("application/pdf", "a.pdf"), null);
});

test("names come back from the save's list, else the file on This computer, else the stored file; an old project still opens", async () => {
	const { nameLocalMedia } = await names();
	const { writeLocalTemplate, readLocalTemplate, cloneLocalTemplate } = await projects();
	const { addLocalMediaBlob, linkLocalSourceMedia } = await sources();
	const P = "local_names00000000001";
	const at = (blobId: string) => ({ name: blobId, type: "video", originalUrl: `local://${blobId}` });

	// Listed by the save.
	await writeLocalTemplate({ id: P, name: "Listed", edit: {}, media: [{ blobId: "n-listed", name: "interview.mov", type: "video" }] });
	// No list: the This computer file that is the blob, one linked to it, the stored File's own name.
	await storeBlob("local_names_media", "n-file", video("ignored.mp4", "A"));
	assert.ok(await addLocalMediaBlob({ mediaBlobId: "n-file", name: "from file.mp4", size: 1, type: "video/mp4" }));
	const linkedFile = await addLocalMediaBlob({ mediaBlobId: "n-other", name: "linked.mp3", size: 1, type: "audio/mpeg" });
	assert.ok(linkedFile);
	await linkLocalSourceMedia(linkedFile.id, "n-linked");
	await storeBlob("local_names_media", "n-stored", new File(["B"], "stored.png", { type: "image/png" }));
	await storeBlob("local_names_media", "n-anon", new Blob(["C"], { type: "video/mp4" }) as File);

	const items = [at("n-listed"), at("n-file"), at("n-linked"), at("n-stored"), at("n-anon"), at("n-missing"), { name: "cloud", type: "video", originalUrl: "https://x/y" }];
	const named = await quietly(() => nameLocalMedia(items, P));
	assert.deepEqual(
		named.map((i) => [i.name, i.type]),
		[
			["interview.mov", "video"],
			["from file.mp4", "video"],
			["linked.mp3", "audio"],
			["stored.png", "image"],
			["n-anon", "video"],
			["n-missing", "video"],
			["cloud", "video"],
		],
		"a blob nothing names keeps its id, as before",
	);
	// A reopened item has a new id, so the captions and the export find its file by name and size
	// (findLocalSourceForMedia), which a blob id for a name defeated.
	const { findLocalSourceForMedia } = await sources();
	assert.equal((await findLocalSourceForMedia("item-after-reload", { name: named[1].name, size: 1 }))?.name, "from file.mp4");
	assert.equal(await findLocalSourceForMedia("item-after-reload", { name: "n-file", size: 1 }), null);

	// The list survives a save that leaves it out, and a copy of the project.
	await writeLocalTemplate({ id: P, name: "", edit: { saved: 2 } });
	assert.deepEqual((await readLocalTemplate(P))?.media, [{ blobId: "n-listed", name: "interview.mov", type: "video" }]);
	const copy = await cloneLocalTemplate(P);
	assert.deepEqual(copy?.media, [{ blobId: "n-listed", name: "interview.mov", type: "video" }]);
	// A project that is not on this device: nothing is read, nothing renamed.
	assert.deepEqual(await quietly(() => nameLocalMedia([{ name: "a", type: "video", originalUrl: "https://x/a" }], "tpl-1")), [
		{ name: "a", type: "video", originalUrl: "https://x/a" },
	]);
});

test("a photo export is named after the picture it edits", async () => {
	const { photoExportName } = await names();
	assert.equal(photoExportName("beach.png"), "beach edit.png");
	assert.equal(photoExportName("IMG_0042.JPG"), "IMG_0042 edit.png");
	assert.equal(photoExportName("Photo Edit"), "Photo Edit.png");
	assert.equal(photoExportName(""), "photo.png");
	assert.equal(photoExportName(null), "photo.png");
});

test("a guest's sweep keeps a blob another project saved on this device names, and frees it once none does", async () => {
	const session = await import("../lib/editor/session");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { writeLocalTemplate, deleteLocalTemplate } = await projects();
	const { loadMediaBlob } = await media();
	const P = "local_sweep00000000001";
	await storeBlob(P, "shared-blob", video("shared.mp4", "SHARED"));
	await writeLocalTemplate({
		id: "local_sweep00000000002",
		name: "Other",
		edit: { timeline: { tracks: [{ clips: [{ asset: { src: "local://shared-blob" } }] }] } },
	});
	const base = useProjectStore.getState().project;
	session.setEditorSessionMode("guest");
	try {
		useProjectStore.setState({ project: { ...base, id: P, mediaLibrary: { ...base.mediaLibrary, items: [] } } });
		const kept = await quietly(() => useProjectStore.getState().sweepOrphanMediaBlobs());
		assert.deepEqual(kept.orphanIds, []);
		assert.equal(await (await loadMediaBlob("shared-blob"))?.text(), "SHARED");
		await deleteLocalTemplate("local_sweep00000000002");
		const freed = await quietly(() => useProjectStore.getState().sweepOrphanMediaBlobs());
		assert.deepEqual(freed.orphanIds, ["shared-blob"]);
	} finally {
		session.setEditorSessionMode("account");
	}
});

// ── The wiring ───────────────────────────────────────────────────────────

test("the store files a kept file under its own src without writing it again; a photo export takes the picture's name", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const body = store.slice(store.indexOf("importMedia: async (file: File, opts?: ImportMediaOptions)"), store.indexOf("deleteMedia: async"));
	assert.match(body, /const itemId = opts\?\.id \|\| uuidv4\(\);/);
	assert.match(body, /const writeBytes = opts\?\.stored !== true;/);
	assert.match(body, /const room = writeBytes\s*\? checkHeadroom\(/, "no room is needed for bytes already stored");
	assert.equal((body.match(/if \(writeBytes\) \{\s*(try \{\s*)?await saveMediaBlob\(/g) ?? []).length, 2, "both writes are skipped");
	assert.equal((body.match(/id: itemId,\s*\.\.\.keptAs,/g) ?? []).length, 2);
	assert.match(store, /new File\(\[blob\], photoExportName\(project\.name\), \{/);
});

test("saves list the names, opens restore them; the previewer and the Director add a This computer file", () => {
	const host = src("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	assert.match(host, /await attachLocalMediaBlobs\(orProject\.mediaLibrary\.items\);[\s\S]{0,400}await nameLocalMedia\(orProject\.mediaLibrary\.items, templateId\);/);
	assert.match(host, /\{ media: localMediaEntries\(libraryItems\) \}/);
	const automation = src("lib/editor/automation.ts");
	assert.match(automation, /\{ media: localMediaEntries\(project\.mediaLibrary\.items\) \}/);
	const loader = src("lib/ai-director/load-template-into-store.ts");
	assert.match(loader, /await attachLocalMediaBlobs\(project\.mediaLibrary\.items\);[\s\S]{0,400}await nameLocalMedia\(project\.mediaLibrary\.items, templateId\);/);
	assert.match(src("packages/actioneditor-editor/services/local-clip-build.ts"), /media: localMediaEntries\(local\.items\)/);

	const preview = src("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx");
	assert.match(
		preview,
		/localFileId && editorTakesLocalFiles\(\)\s*\? async \(range: VisionClipRange\) => \{[\s\S]{0,200}addSourceFileToTimeline\(\s*\{ provider: "Local", fileId: localFileId, name: file\.name \},\s*\{\s*trimStart: range\.startSec,\s*duration: range\.endSec - range\.startSec,/,
		"a selected range of a This computer video, a guest's editor included",
	);
	assert.match(preview, /\{!embedded \? \(\s*<SourceAddToTimelineButton\s*file=\{sourceFileRef\(file\.provider,[\s\S]{0,200}variant="label"/, "the whole file from the header");
	const button = src("packages/actioneditor-editor/editor/SourceAddToTimelineButton.tsx");
	assert.match(button, /\/\\\/media\\\/editor\\\/\[\^\/\]\+\/\.test\(window\.location\.pathname\) \|\| \(!getEditorHost\(\)\.storage\.account && visibleEditorOpen\(\)\)/);
	assert.match(button, /if \(!file \|\| sourceRowBlocked\(file, sourcePage\(\)\)\) return null;/, "only in an editor that takes the row");
	assert.match(button, /if \(!sourceAddKind\(file\.name, file\.contentType, file\.provider === "Local" \? null : file\.url\)\.ok\) return null;/, "and only for a type with a clip");

	const runner = src("lib/ai-director/run-mcp-tool.ts");
	const intercept = runner.indexOf('if (tool === "editor_add_media" && !serverOnly)');
	assert.ok(intercept > 0 && intercept < runner.indexOf("if (getEditorHost().director.accountTools && !serverOnly)"), "before any other route, for guests and accounts");
});

test("the guest catalog says how to add a This computer file, in the lines the model reads", async () => {
	const { guestToolForCatalog, GUEST_LOCAL_TOOLS } = await import("../lib/ai-director/guest-tools");
	const { schemaTextFor } = await import("../lib/ai-director/catalog-format");
	const tools = JSON.parse(src("public/generated/director-browser-tools.json")).tools as Array<{ name: string }>;
	const shipped = tools.find((t) => t.name === "editor_add_media");
	assert.ok(shipped, "editor_add_media is a browser tool");
	const patched = guestToolForCatalog(shipped as never);
	const text = schemaTextFor(patched);
	assert.match(text.split("\n")[0], /a file on This computer by provider "Local" and its fileId from source_list_files as sourceFileId \(no src;/);
	assert.match(text, /^provider — "Local" for a file on This computer, with its sourceFileId and no src\./m);
	assert.match(text, /^sourceFileId — The fileId source_list_files gives for a file on This computer/m);
	for (const key of ["provider", "sourceFileId"]) {
		const spec = (patched.inputSchema.properties as Record<string, { description: string }>)[key];
		assert.ok(spec.description.length <= 140, `${key}'s line is shown whole`);
	}
	assert.equal(guestToolForCatalog({ name: "editor_add_text", description: "x", inputSchema: {} }).description, "x");
	const list = GUEST_LOCAL_TOOLS.find((t) => t.name === "source_list_files");
	assert.match(list?.description ?? "", /editor_add_media \{ kind, provider: "Local", sourceFileId: fileId \}/);
});
