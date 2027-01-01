/**
 * A media file on a row that cannot hold it, through the real store, the real
 * MCP ops and the real template converter (lib/media/drop-plan.ts). Only the
 * browser's edges are stood in for: the decoder, the network and IndexedDB.
 *
 * Found on production (template 09a052b4, 2026-11-19): an image dropped on a
 * text row was added to it, saved as `{ type: "title" }` with no text and no
 * src, and loaded back as a title reading "Text", which the next save kept.
 * A drop on a lane and a drag from the library added the clip to the lane
 * whatever it was, and so did editor_add_media with a trackId.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type MediaFacts, planMediaDrop, trackCanHoldMedia } from "../lib/media/drop-plan";
import {
	type ClipNotice,
	openReelToShotstack,
	type ShotstackEdit,
	shotstackToOpenReel,
} from "../lib/template/converter";
import { StorageEngine } from "../packages/actioneditor-core/src/storage/storage-engine";
import { getMediaBridge } from "../packages/actioneditor-editor/bridges/media-bridge";
import { placeMediaOnLane } from "../packages/actioneditor-editor/editor/timeline/media-drop";
import { importLocalFile } from "../packages/actioneditor-editor/services/local-media-persist";
import { editorAddMedia } from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { importAndGetMediaId } from "../packages/actioneditor-editor/services/mcp-editor-ops/shared";
import { useNotificationStore } from "../packages/actioneditor-editor/stores/notification-store";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";

// biome-ignore lint/suspicious/noExplicitAny: fixtures reach into loose saved shapes.
type Json = Record<string, any>;

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

// ── the browser's edges ─────────────────────────────────────────────────────

const engine = StorageEngine.prototype as unknown as Record<string, unknown>;
const stored = new Map<string, unknown>();
engine.saveMedia = async (record: { id: string }) => {
	stored.set(record.id, record);
};
engine.loadMedia = async (id: string) => stored.get(id) ?? null;
engine.deleteMedia = async (id: string) => {
	stored.delete(id);
};

function decoded(file: File): Record<string, unknown> {
	if (file.type.startsWith("image/")) {
		return { hasVideo: false, hasAudio: false, duration: 0, width: 800, height: 600, channels: 0 };
	}
	if (file.type.startsWith("audio/")) {
		return { hasVideo: false, hasAudio: true, duration: 6, width: 0, height: 0, channels: 2 };
	}
	return { hasVideo: true, hasAudio: true, duration: 4, width: 1280, height: 720, channels: 2 };
}
const bridge = getMediaBridge() as unknown as Record<string, unknown>;
bridge.isInitialized = () => true;
bridge.extractMetadata = async (file: File) => decoded(file);
bridge.importFile = async (file: File) => ({
	success: true,
	hasWaveform: false,
	media: {
		metadata: { frameRate: 30, codec: "avc1", sampleRate: 48000, ...decoded(file) },
		thumbnails: [],
		waveformData: null,
	},
});

const served = new Map<string, { type: string; bytes: number }>();
globalThis.fetch = (async (input: RequestInfo | URL) => {
	const body = served.get(String(input));
	if (!body) return new Response("not found", { status: 404 });
	return new Response(new Blob([new Uint8Array(body.bytes)], { type: body.type }), { status: 200 });
}) as typeof fetch;

const notes: Array<{ type: string; title: string; message?: string }> = [];
useNotificationStore.setState({
	addNotification: (n: { type: string; title: string; message?: string }) => {
		notes.push(n);
		return `n${notes.length}`;
	},
	removeNotification: () => {},
} as never);

// The importer logs every clip it reads.
const realLog = console.log;
const realWarn = console.warn;
function quiet<T>(fn: () => T): T {
	console.log = () => {};
	console.warn = () => {};
	try {
		return fn();
	} finally {
		console.log = realLog;
		console.warn = realWarn;
	}
}

const s = () => useProjectStore.getState();
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const rowOf = (clipId: string) => s().project.timeline.tracks.find((t) => t.clips.some((c) => c.id === clipId));

/**
 * The template: a title on "Text 1", footage on "Video 1", each with its row
 * marker as a save writes them.
 */
function template(extra: Json[] = []): ShotstackEdit {
	return {
		output: { format: "mp4", size: { width: 1080, height: 1920 }, fps: 30 },
		timeline: {
			tracks: [
				{
					clips: [
						{
							id: "title-1",
							asset: { type: "title", text: "Hello there" },
							start: 0,
							length: 4,
							openreelTrack: { id: "row-text", name: "Text 1" },
						},
					],
				},
				...extra,
				{
					clips: [
						{
							id: "footage-1",
							asset: { type: "video", src: "https://cdn.test/footage.mp4" },
							start: 0,
							length: 8,
							openreelTrack: { id: "row-video", name: "Video 1" },
						},
					],
				},
			],
		},
	} as unknown as ShotstackEdit;
}

/** A template opened into the store, as the editor and editor_open do. */
function open(edit: ShotstackEdit, notices?: ClipNotice[]): void {
	const project = quiet(() =>
		shotstackToOpenReel(plain(edit), notices ? { onClipNotice: (n) => notices.push(n) } : undefined),
	);
	useProjectStore.setState({ project: project as never, editorInitialized: true } as never);
	s().actionHistory.clear();
}

/** The row's JSON a save writes (both saves use this converter). */
function save(notices?: ClipNotice[]): ShotstackEdit {
	return plain(
		quiet(() =>
			openReelToShotstack(s().project as never, notices ? { onClipNotice: (n) => notices.push(n) } : undefined),
		),
	);
}

/** A file from this computer, imported (the drop's importLocalFile does this, then uploads). */
async function imported(name: string, type: string, url: string): Promise<string> {
	const before = new Set(s().project.mediaLibrary.items.map((m) => m.id));
	const res = await quiet(() => s().importMedia(new File([new Uint8Array(900)], name, { type })));
	assert.equal(res.success, true);
	const item = s().project.mediaLibrary.items.find((m) => !before.has(m.id));
	assert.ok(item);
	// What the upload sets once it lands: the URL the save writes as src.
	useProjectStore.setState({
		project: {
			...s().project,
			mediaLibrary: {
				...s().project.mediaLibrary,
				items: s().project.mediaLibrary.items.map((m) => (m.id === item.id ? { ...m, originalUrl: url } : m)),
			},
		},
	} as never);
	return item.id;
}

const savedClips = (edit: ShotstackEdit) =>
	edit.timeline.tracks.flatMap((t, ti) => (t.clips as unknown as Json[]).map((c): Json => ({ ...c, ti })));

// ── the planner ─────────────────────────────────────────────────────────────

const row = (id: string, type: string, clips: Array<[number, number]> = [], extra: Json = {}) => ({
	id,
	type,
	name: id,
	clips: clips.map(([startTime, duration]) => ({ startTime, duration })),
	...extra,
});
const image = { kind: "image", hasSound: false } as const;

test("which rows take which files: the rows' own + menus", () => {
	const video = { kind: "video", hasSound: true } as const;
	const silent = { kind: "video", hasSound: false } as const;
	const sound = { kind: "audio", hasSound: true } as const;
	const table: Array<[string, boolean, boolean, boolean, boolean]> = [
		// row        image  video+sound silent video  sound
		["video", false, true, true, false],
		["image", true, false, false, false],
		["audio", false, true, false, true],
		["text", false, false, false, false],
		["graphics", false, false, false, false],
		["captions", false, false, false, false],
		["presenter", false, false, false, false],
		["scene3d", false, false, false, false],
		["object3d", false, false, false, false],
		["background", false, false, false, false],
	];
	for (const [type, img, vid, sil, snd] of table) {
		assert.equal(trackCanHoldMedia(type, image), img, `${type} / image`);
		assert.equal(trackCanHoldMedia(type, video), vid, `${type} / video with sound`);
		assert.equal(trackCanHoldMedia(type, silent), sil, `${type} / silent video`);
		assert.equal(trackCanHoldMedia(type, sound), snd, `${type} / sound`);
	}
});

test("a drop on a row that cannot hold the file: nearest free row of its kind, else a new row next to the drop", () => {
	const tracks = [row("t", "text"), row("i1", "image", [[0, 3]]), row("v", "video", [[0, 10]]), row("i2", "image"), row("a", "audio")];
	const at = (laneTrackId: string, start: number, media: MediaFacts = image, list = tracks) =>
		planMediaDrop({ tracks: list, laneTrackId, media, start, duration: 5 });

	// The row takes it where it is free.
	assert.deepEqual(at("i1", 3), { action: "here", trackId: "i1" });
	// Never on top of a clip already there: a new row of its kind next to the drop.
	assert.deepEqual(at("i1", 0), {
		action: "new",
		trackType: "image",
		insertAt: 1,
		reason: "i1 has a clip there",
	});
	// Footage dropped over footage: a new video row, not two clips at once on v.
	assert.deepEqual(at("v", 4, { kind: "video", hasSound: true }), {
		action: "new",
		trackType: "video",
		insertAt: 1,
		reason: "v has a clip there",
	});
	// Free on the nearest image row (i1 is one row away, i2 three).
	assert.deepEqual(at("t", 3), { action: "existing", trackId: "i1", reason: "t holds titles only" });
	// The nearest one is busy there: a new image row directly below the drop,
	// in front of the footage, rather than i2 behind it.
	assert.deepEqual(at("t", 1), {
		action: "new",
		trackType: "image",
		insertAt: 1,
		reason: "t holds titles only, and i1 has a clip there",
	});
	// A drop low down still puts the new picture row in front of the footage.
	const low = [row("v", "video", [[0, 10]]), row("a", "audio"), row("g", "graphics")];
	assert.deepEqual(at("g", 0, image, low), { action: "new", trackType: "image", insertAt: 0, reason: "g holds shapes, SVGs and stickers only" });
	// A sound goes to the audio row, never onto a picture row; a new one is appended.
	assert.deepEqual(at("v", 0, { kind: "audio", hasSound: true }), { action: "existing", trackId: "a", reason: "v holds video only" });
	assert.equal(
		(planMediaDrop({ tracks: [row("v", "video")], laneTrackId: "v", media: { kind: "audio", hasSound: true }, start: 0, duration: 5 }) as Json).insertAt,
		undefined,
	);
	// A video with sound on an audio row gives its sound there; a silent one goes to a video row.
	assert.deepEqual(at("a", 0, { kind: "video", hasSound: true }), { action: "here", trackId: "a" });
	assert.deepEqual(at("a", 20, { kind: "video", hasSound: false }), {
		action: "existing",
		trackId: "v",
		reason: "a holds sound only, and this video has none",
	});
	// Asked for by kind (editor_add_media): a video is not put on an audio row.
	assert.equal(
		planMediaDrop({ tracks, laneTrackId: "a", media: { kind: "video", hasSound: true }, start: 20, duration: 5, ownKindOnly: true }).action,
		"existing",
	);
	// A locked or hidden row is passed over, and a muted one for a sound.
	const switched = [row("t", "text"), row("i1", "image", [], { locked: true }), row("i2", "image", [], { hidden: true }), row("i3", "image")];
	assert.equal((at("t", 0, image, switched) as Json).trackId, "i3");
	const muted = [row("v", "video"), row("a1", "audio", [], { muted: true }), row("a2", "audio")];
	assert.equal((at("v", 0, { kind: "audio", hasSound: true }, muted) as Json).trackId, "a2");
	// Back to back is free.
	assert.equal(at("t", 3).action, "existing");
});

// ── save and load ───────────────────────────────────────────────────────────

test("an image the old drop put on a text row is saved as the image, on a row of its own, and loads back as one", async () => {
	open(template());
	const textRow = s().project.timeline.tracks.find((t) => t.type === "text");
	assert.equal(textRow?.id, "row-text");
	const mediaId = await imported("photo.png", "image/png", "https://cdn.test/photo.png");
	// What the drop on the lane did until now.
	const res = await s().addClip("row-text", mediaId, 1);
	assert.equal(res.success, true);

	const notices: ClipNotice[] = [];
	const edit = save(notices);
	const clips = savedClips(edit);
	assert.ok(!clips.some((c) => c.asset.type === "title" && c.asset.text === undefined), "no title without text");
	const photo = clips.find((c) => c.asset.src === "https://cdn.test/photo.png");
	assert.ok(photo, "the image is saved with its file");
	assert.equal(photo.asset.type, "image");
	assert.deepEqual(photo.openreelTrack, { id: "row-text-image", name: "Text 1 (image)" });
	const title = clips.find((c) => c.id === "title-1");
	assert.equal(title?.asset.text, "Hello there");
	assert.equal(title?.openreelTrack.id, "row-text", "the text row keeps its id");
	assert.ok(photo.ti > title.ti, "the image row is behind the title it was dropped on");
	assert.equal(notices.length, 1);
	assert.equal(notices[0].kind, "media-own-row");
	assert.match(notices[0].message, /An image on "Text 1" was saved on a row of its own: Text 1 holds titles only\./);

	// Reload: an image on an image row, the title as it was, no "Text".
	const reloadNotices: ClipNotice[] = [];
	open(edit, reloadNotices);
	assert.deepEqual(reloadNotices, []);
	const imageRow = s().project.timeline.tracks.find((t) => t.id === "row-text-image");
	assert.equal(imageRow?.type, "image");
	assert.equal(imageRow?.name, "Text 1 (image)");
	assert.equal(imageRow?.clips.length, 1);
	const item = s().getMediaItem(imageRow!.clips[0].mediaId);
	assert.equal(item?.type, "image");
	assert.equal(item?.originalUrl, "https://cdn.test/photo.png");
	const texts = Object.values((s().project as unknown as Json)._shotstack.textClipData) as Json[];
	assert.deepEqual(texts.map((t) => t.text), ["Hello there"]);
	assert.equal(s().project.timeline.tracks.find((t) => t.type === "text")?.id, "row-text");
	// And it stays put: the next save writes the same rows.
	assert.deepEqual(savedClips(save()).map((c) => [c.id, c.asset.type, c.openreelTrack.id]), savedClips(edit).map((c) => [c.id, c.asset.type, c.openreelTrack.id]));
});

test("a drop on a text row now lands on an image row, and survives save and reload as an image", async () => {
	open(template());
	const mediaId = await imported("photo.png", "image/png", "https://cdn.test/photo.png");
	const placed = await placeMediaOnLane("row-text", mediaId, 1);
	assert.equal(placed.ok, true);
	assert.equal(placed.newRow, true);
	assert.equal(placed.movedBecause, "Text 1 holds titles only");
	const tracks = s().project.timeline.tracks;
	const clip = tracks.flatMap((t) => t.clips).find((c) => c.mediaId === mediaId);
	assert.ok(clip);
	const landed = rowOf(clip.id);
	assert.equal(landed?.type, "image");
	assert.equal(landed?.id, placed.trackId);
	assert.deepEqual(tracks.map((t) => t.type), ["text", "image", "video"], "directly below the title, in front of the footage");
	assert.equal(tracks.find((t) => t.id === "row-text")?.clips.length, 0, "nothing on the text row");
	// The new row and its clip are one undo step.
	await quiet(() => s().undo());
	assert.deepEqual(s().project.timeline.tracks.map((t) => t.type), ["text", "video"]);
	await quiet(() => s().redo());
	assert.deepEqual(s().project.timeline.tracks.map((t) => t.type), ["text", "image", "video"]);

	const notices: ClipNotice[] = [];
	const edit = save(notices);
	assert.deepEqual(notices, [], "nothing to say: it is on a row that holds it");
	open(edit);
	const reloaded = s().project.timeline.tracks.find((t) => t.id === placed.trackId);
	assert.equal(reloaded?.type, "image");
	assert.equal(s().getMediaItem(reloaded!.clips[0].mediaId)?.originalUrl, "https://cdn.test/photo.png");
	assert.equal(reloaded!.clips[0].startTime, 1);
});

test("a drag from the library onto a free image row goes there; a sound dropped on footage goes to the audio row", async () => {
	open(template([{ clips: [{ id: "still-1", asset: { type: "image", src: "https://cdn.test/a.png" }, start: 0, length: 2, openreelTrack: { id: "row-image", name: "Image 1" } }] }]));
	const photo = await imported("b.png", "image/png", "https://cdn.test/b.png");
	const onTitle = await placeMediaOnLane("row-text", photo, 2);
	assert.equal(onTitle.trackId, "row-image", "free from 2 s on the nearest image row");
	assert.equal(onTitle.newRow, undefined);
	const song = await imported("song.mp3", "audio/mpeg", "https://cdn.test/song.mp3");
	const onFootage = await placeMediaOnLane("row-video", song, 0);
	assert.equal(onFootage.ok, true);
	assert.equal(s().project.timeline.tracks.find((t) => t.id === onFootage.trackId)?.type, "audio");
	assert.equal(s().project.timeline.tracks.at(-1)?.id, onFootage.trackId, "a new audio row is appended");
	const edit = save();
	const songClip = savedClips(edit).find((c) => c.asset.src === "https://cdn.test/song.mp3");
	assert.equal(songClip?.asset.type, "audio");
});

test("a file on a graphics or captions row, or a sound on a picture row, is saved as the file", async () => {
	open(template());
	const graphicsRow = await s().addTrack("graphics", 0);
	assert.equal(graphicsRow.success, true);
	const graphicsId = s().project.timeline.tracks[0].id;
	const captionsRow = await s().addTrack("captions");
	assert.equal(captionsRow.success, true);
	const captionsId = s().project.timeline.tracks.at(-1)!.id;
	const still = await imported("logo.png", "image/png", "https://cdn.test/logo.png");
	const clip = await imported("clip.mp4", "video/mp4", "https://cdn.test/clip.mp4");
	const song = await imported("song.mp3", "audio/mpeg", "https://cdn.test/song.mp3");
	await s().addClip(graphicsId, still, 0);
	await s().addClip(captionsId, clip, 0);
	await s().addClip("row-video", song, 8);

	const notices: ClipNotice[] = [];
	const clips = savedClips(save(notices));
	const bySrc = (src: string) => clips.find((c) => c.asset.src === src);
	assert.equal(bySrc("https://cdn.test/logo.png")?.asset.type, "image", "not a shape");
	assert.equal(bySrc("https://cdn.test/logo.png")?.asset.shape, undefined);
	assert.equal(bySrc("https://cdn.test/clip.mp4")?.asset.type, "video", "not dropped with the captions row");
	assert.equal(bySrc("https://cdn.test/song.mp3")?.asset.type, "audio", "not a video of an audio file");
	assert.equal(bySrc("https://cdn.test/song.mp3")?.openreelTrack.id, "row-video-audio");
	assert.deepEqual(notices.map((n) => n.kind), ["media-own-row", "media-own-row", "media-own-row"]);
	// The footage stays on its row.
	assert.equal(bySrc("https://cdn.test/footage.mp4")?.openreelTrack.id, "row-video");
});

test("a title saved with no text loads empty and is said; a file saved as a shape loads as the file", () => {
	const notices: ClipNotice[] = [];
	open(
		template([
			{ clips: [{ id: "clip-1795136206678-1", asset: { type: "title" }, start: 1, length: 5, openreelTrack: { id: "row-t2", name: "Text Track" } }] },
			{
				clips: [
					{ id: "clip-1795136206678-2", asset: { type: "shape", src: "https://cdn.test/sticker.png" }, start: 0, length: 5, openreelTrack: { id: "row-g", name: "Graphics 1" } },
					{ id: "shape-1", asset: { type: "shape", shape: "circle", circle: { radius: 40 }, fill: { color: "#ff0000" } }, start: 0, length: 5, openreelTrack: { id: "row-g", name: "Graphics 1" } },
				],
			},
		]),
		notices,
	);
	const shot = (s().project as unknown as Json)._shotstack;
	assert.equal(shot.textClipData["clip-1795136206678-1"].text, "", "kept empty, not filled in with \"Text\"");
	assert.equal(shot.textClipData["title-1"].text, "Hello there");
	const restoredRow = s().project.timeline.tracks.find((t) => t.clips.some((c) => c.id === "clip-1795136206678-2"));
	assert.equal(restoredRow?.type, "image");
	assert.equal(restoredRow?.id, "row-g-image");
	assert.equal(s().getMediaItem(restoredRow!.clips[0].mediaId)?.originalUrl, "https://cdn.test/sticker.png");
	assert.equal(shot.shapeClipData["shape-1"].shapeType, "circle", "a real shape is untouched");
	assert.equal(shot.shapeClipData["clip-1795136206678-2"], undefined);
	assert.equal(s().project.timeline.tracks.find((t) => t.type === "graphics")?.id, "row-g", "the graphics row keeps its id");
	assert.deepEqual(notices.map((n) => [n.kind, n.clipId]), [
		["title-without-text", "clip-1795136206678-1"],
		["media-restored", "clip-1795136206678-2"],
	]);
	assert.match(notices[0].message, /A title on "Text Track" at 1s was saved with no text\. It is kept empty instead of being filled in with "Text"\./);
	assert.match(notices[1].message, /An image on "Graphics 1" had been saved as a shape/);
	// An explicitly empty title is a title someone emptied: kept, nothing said.
	const quietNotices: ClipNotice[] = [];
	open(template([{ clips: [{ id: "empty", asset: { type: "title", text: "" }, start: 0, length: 2 }] }]), quietNotices);
	assert.equal((s().project as unknown as Json)._shotstack.textClipData.empty.text, "");
	assert.deepEqual(quietNotices, []);
	// The saved restore writes the image, not a shape.
	open(template([{ clips: [{ id: "c2", asset: { type: "shape", src: "https://cdn.test/sticker.png" }, start: 0, length: 5, openreelTrack: { id: "row-g", name: "Graphics 1" } }] }]));
	const again = savedClips(save()).find((c) => c.id === "c2");
	assert.equal(again?.asset.type, "image");
	assert.equal(again?.openreelTrack.id, "row-g-image");
});

test("editor_add_media with a text row's trackId puts the image on an image row and says so", async () => {
	open(template());
	served.set("https://cdn.test/still.png", { type: "image/png", bytes: 1500 });
	const res = (await quiet(() =>
		editorAddMedia({ kind: "image", src: "https://cdn.test/still.png", trackId: "row-text", start: 1, duration: 3 }),
	)) as Json;
	assert.equal(res.ok, true);
	assert.notEqual(res.trackId, "row-text");
	assert.equal(s().project.timeline.tracks.find((t) => t.id === res.trackId)?.type, "image");
	assert.match(res.trackNote, /^trackId row-text was not used: Text 1 holds titles only\. The image is on a new image row "Image 1" \(.+\)\.$/);
	assert.equal(s().project.timeline.tracks.find((t) => t.id === "row-text")?.clips.length, 0);
	// A video asked for on a text row goes to the footage row, free after 8 s.
	// (A video add fetches every video's bytes, the template's footage too.)
	served.set("https://cdn.test/take.mp4", { type: "video/mp4", bytes: 4000 });
	served.set("https://cdn.test/footage.mp4", { type: "video/mp4", bytes: 4000 });
	const video = (await quiet(() =>
		editorAddMedia({ kind: "video", src: "https://cdn.test/take.mp4", trackId: "row-text", start: 8, duration: 2 }),
	)) as Json;
	assert.equal(video.trackId, "row-video");
	assert.match(video.trackNote, /The video is on the video row "Video 1" \(row-video\)\./);
	// A matching row is used as named, with nothing said.
	const onRow = (await quiet(() =>
		editorAddMedia({ kind: "image", src: "https://cdn.test/still.png", trackId: res.trackId, start: 5, duration: 1 }),
	)) as Json;
	assert.equal(onRow.trackId, res.trackId);
	assert.equal(onRow.trackNote, undefined);
	const saved = savedClips(save());
	assert.equal(saved.filter((c) => c.asset.type === "title").length, 1, "only the real title");
});

test("both lane drops place through the planner", () => {
	const lane = read("packages/actioneditor-editor/editor/timeline/TrackLane.tsx");
	// Several files go end to end from the drop, not all at its time.
	assert.match(lane, /const placed = await placeMediaOnLane\(track\.id, newItem\.id, at\);/);
	assert.match(lane, /at \+= droppedClipLength\(newItem\)/);
	assert.doesNotMatch(lane, /await addClip\(track\.id/);
	const timeline = read("packages/actioneditor-editor/editor/Timeline.tsx");
	const drop = timeline.slice(timeline.indexOf("const handleDropMedia"), timeline.indexOf("const { moveClip }"));
	assert.match(drop, /placeMediaOnLane\(trackId, mediaId, startTime\)/);
	assert.doesNotMatch(drop, /await addClip\(trackId/);
	// The editor shows what the load and the save said.
	const host = read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	assert.match(host, /onClipNotice: \(notice\) => loadNotices\.push\(notice\)/);
	assert.match(read("lib/editor/project-edit.ts"), /onClipNotice: \(notice\) => notices\.push\(notice\)/);
	assert.match(host, /reportClipNotices\(loadNotices\)/);
	assert.match(host, /reportClipNotices\(notices\)/);
});

// ── What happens while a file is read ───────────────────────────────────────

/** Reads a file as the editor does, and answers when the decoder is let go. */
function slowDecoder(): { asked: Promise<void>; go: () => void } {
	const read = bridge.importFile as (file: File) => Promise<unknown>;
	let go = () => {};
	let heard = () => {};
	const asked = new Promise<void>((resolve) => {
		heard = resolve;
	});
	bridge.importFile = async (file: File) => {
		heard();
		await new Promise<void>((resolve) => {
			go = resolve;
		});
		return read(file);
	};
	return {
		asked,
		go: () => {
			bridge.importFile = read;
			go();
		},
	};
}

const loadTemplate = (id: string) => {
	const project = quiet(() => shotstackToOpenReel(template(), { projectId: id } as never));
	useProjectStore.setState({ project: project as never, editorInitialized: true } as never);
	s().actionHistory.clear();
};
const footage = () => s().project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.mediaId);
const clipFile = () => new File([new Uint8Array(2_000)], "clip.mp4", { type: "video/mp4" });

test("what is changed while a file is read stays: an import and a replacement put back nothing old", async () => {
	for (const what of ["import", "replace"] as const) {
		loadTemplate("one");
		const clip = footage();
		assert.ok(clip);
		const decoder = slowDecoder();
		const reading = what === "import" ? s().importMedia(clipFile()) : s().replaceMediaAsset(clip.mediaId, clipFile());
		await decoder.asked;
		// Somebody goes on working: a clip is moved, and made lighter on the canvas.
		assert.equal((await s().moveClip(clip.id, 3)).success, true);
		s().updateClipTransform(clip.id, { opacity: 0.5 });
		decoder.go();
		assert.equal((await reading).success, true, what);
		assert.deepEqual([footage()?.startTime, footage()?.transform.opacity], [3, 0.5], what);
		const items = s().project.mediaLibrary.items;
		assert.equal(items.length, what === "import" ? 2 : 1);
		assert.ok(items.some((item) => item.name === "clip.mp4"), `${what}: the file is in the library`);
	}
});

test("another template is opened while a file is read: it stays open, and gets nothing of the file", async () => {
	for (const what of ["import", "replace"] as const) {
		loadTemplate("one");
		const clip = footage();
		assert.ok(clip);
		const decoder = slowDecoder();
		const reading = what === "import" ? s().importMedia(clipFile()) : s().replaceMediaAsset(clip.mediaId, clipFile());
		await decoder.asked;
		loadTemplate("two");
		const before = s().project;
		decoder.go();
		const answer = await reading;
		assert.equal(answer.success, false, what);
		assert.match(answer.error?.message ?? "", /^Another template was opened while the file was being read/);
		assert.equal(s().project, before, `${what}: the template opened since`);
	}
});

test("a file added while another is still being read: each place gets its own", async () => {
	const ways: Array<(file: File) => Promise<{ name: string } | null | undefined>> = [
		// From this computer, and by an AI app.
		importLocalFile,
		async (file) => s().getMediaItem(await importAndGetMediaId(useProjectStore as never, file)),
	];
	for (const add of ways) {
		loadTemplate("one");
		const read = bridge.importFile;
		const decoder = slowDecoder();
		const first = add(clipFile());
		await decoder.asked;
		bridge.importFile = read;
		const second = await add(new File([new Uint8Array(2_000)], "picture.png", { type: "image/png" }));
		decoder.go();
		assert.deepEqual([(await first)?.name, second?.name], ["clip.mp4", "picture.png"]);
	}
});

test("whoever adds a file finds it by the id the import answers with, never as the newest in the library", () => {
	const sources = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "app", "components", "lib", "packages"], {
		encoding: "utf8",
	})
		.split("\0")
		.filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path));
	const adding = sources.map((path) => [path, read(path)]).filter(([, text]) => text.includes("importMedia("));
	assert.ok(adding.length > 20, "the files that add media");
	for (const [path, text] of adding) {
		assert.doesNotMatch(text, /\bitems\s*\.find\(\s*\(?(\w+)\)? => !\w+\.has\(\1\.id\)/, `${path}: the first one that was not there before`);
		assert.doesNotMatch(text, /\b(\w*[iI]tems)(?:\[(?:[\w.]+\.)?\1\.length - 1\]|\??\.at\(-1\))/, `${path}: the last one`);
	}
});
