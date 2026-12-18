/**
 * A file listed under Sources put on the timeline, whatever its provider and
 * type (packages/actioneditor-editor/services/source-timeline-add.ts): the drag's
 * payload, what each type goes in as (source-file-kind.ts), the drop decision,
 * which rows can be dragged at all, and the add itself for an account's cloud
 * rows (by the stand-in fetch below: which addresses are read, what the
 * template keeps, what is uploaded) and for files on This computer (the real
 * local-sources and media stores over an IndexedDB held in memory). The project
 * store is a small stand-in where the real one would decode media, which Node
 * cannot; the timeline's drop handlers are checked by their source.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { installMemoryIndexedDb, quietly } from "./helpers/memory-indexeddb";


installMemoryIndexedDb();

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const add = () => import("../packages/actioneditor-editor/services/source-timeline-add");
const kinds = () => import("../packages/actioneditor-editor/services/source-file-kind");
const sources = () => import("../packages/actioneditor-editor/services/local-sources");
const media = () => import("../packages/actioneditor-editor/services/media-storage");

// ── A project store, as the add reads it ─────────────────────────────────

interface Clip {
	id: string;
	mediaId: string;
	startTime: number;
	duration: number;
	inPoint: number;
	outPoint: number;
}
interface Track {
	id: string;
	name: string;
	type: string;
	clips: Clip[];
}

const META = { duration: 4, width: 64, height: 64, frameRate: 30, codec: "h264", sampleRate: 0, channels: 0 };
const kindOfFile = (file: File) =>
	/\.(glb|gltf|vrm)$/i.test(file.name)
		? "model"
		: file.type.startsWith("audio/")
			? "audio"
			: file.type.startsWith("image/")
				? "image"
				: "video";

function fakeStore(projectId: string, tracks: Track[] = []) {
	const groups: string[] = [];
	const calls = {
		imports: [] as Array<{ name: string; type: string; text?: string; id?: string; stored?: boolean }>,
		newRows: [] as Array<{ mediaId: string; start?: number }>,
		objects: [] as Array<{ mediaId: string; name: string }>,
		lotties: [] as Array<{ animationJson?: unknown; startTime?: number; trackId?: string }>,
		srts: [] as string[],
	};
	const state = {
		project: {
			id: projectId,
			mediaLibrary: { items: [] as Array<{ id: string; name: string; type: string; blob: Blob; originalUrl?: string; metadata: { duration?: number; fileSize?: number } }> },
			timeline: { tracks: [...tracks], subtitles: [] as Array<{ text: string }> },
		},
		editorInitializing: false,
		generationInProgress: false,
		actionHistory: { beginGroup: (label: string) => void groups.push(label), endGroup: () => {} },
		async importMedia(file: File, o: { id?: string; originalUrl?: string; stored?: boolean } = {}) {
			calls.imports.push({ name: file.name, type: file.type, ...o });
			const id = o.id ?? randomUUID();
			if (o.stored !== true) {
				const { saveMediaBlob } = await media();
				await saveMediaBlob(projectId, id, file, { ...META, fileSize: file.size });
			}
			const type = kindOfFile(file);
			state.project.mediaLibrary.items.push({
				id,
				name: file.name,
				type,
				blob: file,
				...(o.originalUrl ? { originalUrl: o.originalUrl } : {}),
				metadata: { duration: type === "image" || type === "model" ? undefined : 4, fileSize: file.size },
			});
			return { success: true, actionId: id };
		},
		async addClipToNewTrack(mediaId: string, startTime?: number) {
			calls.newRows.push({ mediaId, start: startTime });
			const item = state.project.mediaLibrary.items.find((i) => i.id === mediaId);
			if (!item) return { success: false, error: { message: "Media item not found" } };
			const duration = item.metadata.duration ?? 5;
			state.project.timeline.tracks.unshift({
				id: randomUUID(),
				name: `New ${item.type}`,
				type: item.type,
				clips: [{ id: randomUUID(), mediaId, startTime: startTime ?? 0, duration, inPoint: 0, outPoint: duration }],
			});
			return { success: true };
		},
		async trimClip() {
			return { success: true };
		},
		async addObject3DClipFromMedia(mediaId: string, name: string) {
			calls.objects.push({ mediaId, name });
			const track = { id: randomUUID(), name: "3D object 1", type: "object3d", clips: [] };
			state.project.timeline.tracks.push(track);
			return { id: `object-${randomUUID()}`, trackId: track.id, startTime: 0, duration: 10 };
		},
		async createLottieClip(params: { animationJson?: unknown; startTime?: number; trackId?: string }) {
			calls.lotties.push(params);
			let trackId = params.trackId ?? state.project.timeline.tracks.find((t) => t.type === "graphics")?.id;
			if (!trackId) {
				trackId = randomUUID();
				state.project.timeline.tracks.unshift({ id: trackId, name: "Graphics 1", type: "graphics", clips: [] });
			}
			return { id: `lottie-${randomUUID()}`, trackId, startTime: params.startTime ?? 0, duration: 2 };
		},
		async importSRT(srt: string) {
			calls.srts.push(srt);
			const cues = srt.split(/\n\s*\n/).filter((block) => block.includes("-->"));
			for (const cue of cues) state.project.timeline.subtitles.push({ text: cue.split("\n").slice(2).join(" ") });
			if (cues.length && !state.project.timeline.tracks.some((t) => t.type === "captions")) {
				state.project.timeline.tracks.push({ id: "captions-row", name: "Captions", type: "captions", clips: [] });
			}
			return { success: cues.length > 0, errors: [] };
		},
	};
	return { store: { getState: () => state }, state, calls, groups };
}

/** A library tile's drop on a row: the clip on that row, as placeMediaOnLane does for a row that can hold it. */
function fakeLane(state: ReturnType<typeof fakeStore>["state"]) {
	const drops: Array<{ lane: string; mediaId: string; start: number }> = [];
	return {
		drops,
		placeOnLane: async (lane: string, mediaId: string, start: number) => {
			drops.push({ lane, mediaId, start });
			const track = state.project.timeline.tracks.find((t) => t.id === lane);
			if (!track) return { ok: false, error: "no row" };
			track.clips.push({ id: randomUUID(), mediaId, startTime: start, duration: 4, inPoint: 0, outPoint: 4 });
			return { ok: true, trackId: lane, trackName: track.name };
		},
	};
}

/** A fetch that answers from `routes` and records every address asked. A missing route is a refused request. */
function fakeFetch(routes: Record<string, () => Response>) {
	const calls: Array<{ url: string; init?: RequestInit }> = [];
	const fn = async (url: string, init?: RequestInit) => {
		calls.push({ url, init });
		const route = routes[url];
		if (!route) throw new TypeError("Failed to fetch");
		return route();
	};
	return { fn, calls };
}

const bytes = (body: string, type: string) => () => new Response(new Blob([body], { type }), { status: 200, headers: { "content-type": type } });
const json = (data: unknown) => () => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });

/** The Cloud Sources import's own steps, with what it keeps and uploads recorded. */
function cloudDeps(state: ReturnType<typeof fakeStore>["state"]) {
	const adopted: Array<{ mediaId: string; url: string }> = [];
	const copies: Array<{ mediaId: string; name: string }> = [];
	const followed: Array<{ mediaId: string; name: string }> = [];
	return {
		adopted,
		copies,
		followed,
		cloud: {
			importMedia: (file: File) => state.importMedia(file),
			adoptUrl: (mediaId: string, url: string) => void adopted.push({ mediaId, url }),
			persistCopy: (mediaId: string, file: File) => {
				copies.push({ mediaId, name: file.name });
				return Promise.resolve(null);
			},
			followCopy: (mediaId: string, file: File) => void followed.push({ mediaId, name: file.name }),
			// local-media-persist.ts isExpiringLink, which the real import is given: a shared link's file.
			isExpiring: (url: string) => new URL(url, "https://app.test").pathname.startsWith("/api/share-links/file/"),
		},
	};
}

const LOTTIE = { v: "5.7.4", fr: 30, ip: 0, op: 60, w: 100, h: 100, layers: [{ ty: 4 }] };
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
const SRT = "1\n00:00:00,500 --> 00:00:02,000\nHello there\n\n2\n00:00:02,500 --> 00:00:04,000\nSecond line\n";

// ── The drag's payload ───────────────────────────────────────────────────

test("the drag carries the row and nothing else, under its own type", async () => {
	const { encodeSourceDrag, parseSourceDrag, SOURCE_FILE_DRAG_TYPE } = await add();
	assert.equal(SOURCE_FILE_DRAG_TYPE, "application/x-action-editor-source-file");
	assert.notEqual(SOURCE_FILE_DRAG_TYPE, "application/json", "a library tile's { mediaId } drop is left alone");
	const ghl = { provider: "HighLevel", fileId: "f1", sourceId: "loc1", name: "walk.mp4", contentType: "video/mp4", url: "https://x.filesafe.space/walk.mp4" };
	assert.deepEqual(parseSourceDrag(encodeSourceDrag(ghl)), ghl);
	const local = parseSourceDrag(encodeSourceDrag({ provider: "Local", fileId: "l1", name: "a.mp4", url: "blob:http://localhost/1" }));
	assert.deepEqual(local, { provider: "Local", fileId: "l1", name: "a.mp4" }, "a This computer row's blob: address is not carried");
	assert.equal(parseSourceDrag(""), null);
	assert.equal(parseSourceDrag("not json"), null);
	assert.equal(parseSourceDrag('{"mediaId":"m1"}'), null, "a library tile's payload is not a row");
	assert.equal(parseSourceDrag("[1,2]"), null);
	assert.equal(parseSourceDrag('{"provider":"HighLevel"}'), null, "a row needs its name");
});

// ── What each type goes in as ────────────────────────────────────────────

test("each type goes in as the library import would take it, and the rest is refused by its type", async () => {
	const { sourceAddKind } = await kinds();
	const kind = (name: string, type?: string, url?: string) => {
		const v = sourceAddKind(name, type, url);
		return v.ok ? v.kind : `refused: ${v.type}`;
	};
	assert.equal(kind("walk.mp4", "video/mp4"), "video");
	assert.equal(kind("walk.mov"), "video");
	assert.equal(kind("theme.mp3", "audio/mpeg"), "audio");
	assert.equal(kind("voice.wav"), "audio");
	assert.equal(kind("poster.png", "image/png"), "image");
	assert.equal(kind("spin.gif", "image/gif"), "image", "a GIF is a picture, as the library imports it");
	assert.equal(kind("logo.svg"), "svg");
	assert.equal(kind("logo", "image/svg+xml"), "svg", "by MIME type too, ahead of image/*");
	assert.equal(kind("confetti.json", "application/json"), "lottie");
	assert.equal(kind("confetti.lottie"), "lottie");
	assert.equal(kind("car.glb", "model/gltf-binary"), "model");
	assert.equal(kind("scene.gltf"), "model");
	assert.equal(kind("avatar.vrm"), "model");
	assert.equal(kind("talk.srt"), "captions");
	assert.equal(kind("talk.vtt"), "refused: WebVTT captions");
	assert.equal(kind("brief.pdf", "application/pdf"), "refused: a PDF");
	assert.equal(kind("brief.docx"), "refused: a Word document");
	assert.equal(kind("rows.csv", "text/csv"), "refused: a CSV file");
	assert.equal(kind("budget.xlsx"), "refused: a spreadsheet");
	assert.equal(kind("notes.txt", "text/plain"), "refused: a text file");
	assert.equal(kind("pack.zip", "application/zip"), "refused: a zip archive");
	assert.equal(kind("thing.xyz"), "refused: a .xyz file");
	assert.equal(kind("untitled"), "refused: a file of unknown type");
	// An episode's title has no extension: its enclosure type, or its address, says.
	assert.equal(kind("Episode 12", "audio/mpeg", "https://cdn.example.org/ep12"), "audio");
	assert.equal(kind("Episode 13", undefined, "https://cdn.example.org/ep13.mp4?x=1"), "video");
	assert.equal(kind("photo", undefined, "https://assets.cdn.filesafe.space/abc/media/123"), "image", "a HighLevel still with no extension");

	const pdf = sourceAddKind("brief.pdf");
	assert.ok(!pdf.ok);
	assert.equal(pdf.error, "brief.pdf is a PDF, which has no clip on the timeline.");
	const vtt = sourceAddKind("talk.vtt");
	assert.ok(!vtt.ok);
	assert.match(vtt.error, /captions import does not read: it takes SRT/);
});

test("This computer keeps 3D models and Lottie files, so they can be dragged from there", async () => {
	const { isLocalSourceFile } = await sources();
	for (const name of ["car.glb", "scene.gltf", "avatar.vrm", "confetti.json", "confetti.lottie", "logo.svg", "talk.srt"]) {
		assert.ok(isLocalSourceFile(name, ""), name);
	}
	assert.ok(!isLocalSourceFile("setup.exe", ""), "still not anything at all");
});

// ── The drop decision ────────────────────────────────────────────────────

test("where a drop puts each kind: the row as a tile's drop, a graphics row, the scene, the captions row", async () => {
	const { sourcePlacement } = await add();
	const video = { id: "v1", type: "video" };
	const graphics = { id: "g1", type: "graphics" };
	assert.deepEqual(sourcePlacement("video", video), { at: "lane", trackId: "v1" });
	assert.deepEqual(sourcePlacement("audio", video), { at: "lane", trackId: "v1" }, "the tile's plan moves it to a row that can hold it");
	assert.deepEqual(sourcePlacement("image", null), { at: "newRow" });
	assert.deepEqual(sourcePlacement("svg", graphics), { at: "graphics", trackId: "g1" });
	assert.deepEqual(sourcePlacement("svg", video), { at: "graphics" }, "not onto footage: the add's own graphics row");
	assert.deepEqual(sourcePlacement("lottie", graphics), { at: "graphics", trackId: "g1" });
	assert.deepEqual(sourcePlacement("lottie", null), { at: "graphics" });
	assert.deepEqual(sourcePlacement("model", video), { at: "scene" });
	assert.deepEqual(sourcePlacement("captions", graphics), { at: "captions" });
});

test("which rows can be dragged: an open editor, and for a guest only This computer and the tab's own feeds", async () => {
	const { sourceRowBlocked } = await add();
	const account = { guest: false, accountEditor: true, guestEditor: false };
	const guest = { guest: true, accountEditor: false, guestEditor: true };
	const nowhere = { guest: false, accountEditor: false, guestEditor: false };
	const ghl = { provider: "HighLevel", fileId: "f", name: "a.mp4", url: "https://x.filesafe.space/a.mp4" };
	assert.match(sourceRowBlocked(ghl, nowhere) ?? "", /No editor is open/);
	assert.equal(sourceRowBlocked(ghl, account), null);
	assert.equal(sourceRowBlocked({ ...ghl, provider: "SharedStorage" }, account), null);
	// Included Storage is gone: an old row of it is no source the timeline takes.
	assert.match(sourceRowBlocked({ ...ghl, provider: "IncludedStorage" }, account) ?? "", /no way onto the timeline/);
	assert.match(sourceRowBlocked({ provider: "HighLevel", fileId: "f", name: "a.mp4" }, account) ?? "", /no address/);
	assert.match(sourceRowBlocked({ ...ghl, provider: "GoogleDrive" }, account) ?? "", /no way onto the timeline/);
	assert.equal(sourceRowBlocked({ provider: "Local", fileId: "l", name: "a.mp4" }, guest), null);
	assert.equal(sourceRowBlocked({ provider: "Local", fileId: "l", name: "a.mp4" }, account), null);
	assert.match(sourceRowBlocked(ghl, guest) ?? "", /guest's editor takes files from This computer/);
	assert.equal(sourceRowBlocked({ provider: "Rss", fileId: "i", name: "Ep", url: "https://cdn.example.org/ep.mp3" }, guest), null);
	assert.match(sourceRowBlocked({ provider: "Rss", fileId: "i", name: "Ep", url: "/api/rss/media/1" }, guest) ?? "", /not at an address this tab can read/);
});

// ── An account's cloud rows ──────────────────────────────────────────────

const GHL_URL = "https://assets.cdn.filesafe.space/loc/media/walk.mp4";

test("a HighLevel video dropped on a row: read from its own address, kept by it, placed as a tile dropped there", async () => {
	const { addSourceFileToTimeline } = await add();
	const fake = fakeStore("tmpl-account-1", [{ id: "row-v", name: "Video 1", type: "video", clips: [] }]);
	const lane = fakeLane(fake.state);
	const net = fakeFetch({ [GHL_URL]: bytes("VIDEO", "video/mp4") });
	const persist = cloudDeps(fake.state);
	const parts: string[] = [];
	const added = await addSourceFileToTimeline(
		{ provider: "HighLevel", fileId: "ghl-1", sourceId: "loc", name: "walk.mp4", contentType: "video/mp4", url: GHL_URL },
		{ start: 3.5, lane: "row-v" },
		{
			store: fake.store,
			guest: () => false,
			playhead: () => 0,
			fetch: net.fn,
			cloud: persist.cloud,
			placeOnLane: lane.placeOnLane,
			partCount: async (provider, fileId) => {
				parts.push(`${provider}/${fileId}`);
				return 1;
			},
		},
	);
	assert.ok(added.ok, JSON.stringify(added));
	assert.equal(added.kind, "video");
	assert.equal(added.kept, "link");
	assert.equal(added.trackId, "row-v");
	assert.equal(added.start, 3.5);
	assert.deepEqual(net.calls.map((c) => c.url), [GHL_URL], "the file's own address, read once; no route of ours");
	assert.deepEqual(parts, ["HighLevel/ghl-1"], "asked whether it is split, as editor_add_media asks");
	assert.deepEqual(fake.calls.imports.map((i) => [i.name, i.type]), [["walk.mp4", "video/mp4"]]);
	assert.deepEqual(persist.adopted, [{ mediaId: added.mediaId, url: GHL_URL }], "the template keeps the row's address");
	assert.deepEqual(persist.copies, [], "nothing is uploaded");
	assert.deepEqual(lane.drops, [{ lane: "row-v", mediaId: added.mediaId, start: 3.5 }]);
	assert.deepEqual(fake.calls.newRows, [], "no new row: it went on the row dropped on");
	assert.deepEqual(fake.groups, ["Add walk.mp4"], "one undo step");
});

test("My Files and HighLevel: each read from the row's address and kept by it", async () => {
	const { addSourceFileToTimeline } = await add();
	for (const [provider, url, name, type] of [
		["SharedStorage", "https://storage.example-cdn.net/u1/files/talk.mp3", "talk.mp3", "audio/mpeg"],
		["HighLevel", "https://assets.cdn.filesafe.space/loc/still.png", "still.png", "image/png"],
	]) {
		const fake = fakeStore(`tmpl-${provider}`);
		const net = fakeFetch({ [url]: bytes("BYTES", type) });
		const persist = cloudDeps(fake.state);
		const added = await addSourceFileToTimeline(
			{ provider, fileId: `${provider}-1`, name, url },
			{ start: 6 },
			{ store: fake.store, guest: () => false, playhead: () => 0, fetch: net.fn, cloud: persist.cloud, partCount: async () => 0 },
		);
		assert.ok(added.ok, `${provider}: ${JSON.stringify(added)}`);
		assert.equal(added.kept, "link", provider);
		assert.deepEqual(net.calls.map((c) => c.url), [url], `${provider}: the row's own address only`);
		assert.deepEqual(persist.adopted, [{ mediaId: added.mediaId, url }], `${provider}: the template keeps that address`);
		assert.deepEqual(persist.copies, [], `${provider}: nothing uploaded`);
		assert.deepEqual(fake.calls.newRows, [{ mediaId: added.mediaId, start: 6 }], `${provider}: a new row at the drop's time`);
	}
});

test("a split source is refused before anything is read; a guest's editor never reaches an account's providers", async () => {
	const { addSourceFileToTimeline } = await add();
	const fake = fakeStore("tmpl-account-3");
	const net = fakeFetch({ [GHL_URL]: bytes("VIDEO", "video/mp4") });
	const persist = cloudDeps(fake.state);
	const ref = { provider: "SharedStorage", fileId: "big-1", name: "talk.mp4", url: GHL_URL };
	const split = await addSourceFileToTimeline(ref, {}, { store: fake.store, guest: () => false, playhead: () => 0, fetch: net.fn, cloud: persist.cloud, partCount: async () => 3 });
	assert.ok(!split.ok);
	assert.match(split.error, /split into 3 parts\. Open it in the preview and add a range/);
	assert.deepEqual(net.calls, [], "nothing was downloaded");
	assert.deepEqual(fake.calls.imports, []);

	let asked = 0;
	for (const provider of ["HighLevel", "SharedStorage"]) {
		const guest = await addSourceFileToTimeline(
			{ ...ref, provider, sourceId: "c" },
			{},
			{ store: fake.store, guest: () => true, playhead: () => 0, fetch: net.fn, cloud: persist.cloud, partCount: async () => {
				asked++;
				return 0;
			} },
		);
		assert.ok(!guest.ok);
		assert.match(guest.error, /^Sign in to add files from /);
	}
	assert.deepEqual(net.calls, [], "no request at all");
	assert.equal(asked, 0);
});

test("a guest's feed episode is read from the site by this tab, with no route of ours and no part lookup", async () => {
	const { addSourceFileToTimeline } = await add();
	const fake = fakeStore("local_guest_feed000001");
	const EP = "https://media.example.org/podcast/ep12.mp3";
	const net = fakeFetch({ [EP]: bytes("SOUND", "audio/mpeg") });
	const persist = cloudDeps(fake.state);
	let asked = 0;
	const added = await addSourceFileToTimeline(
		{ provider: "Rss", fileId: "item-12", sourceId: "rss:feed1", name: "Episode 12", contentType: "audio/mpeg", url: EP },
		{ start: 1 },
		{ store: fake.store, guest: () => true, playhead: () => 0, fetch: net.fn, cloud: persist.cloud, partCount: async () => {
				asked++;
				return 0;
			} },
	);
	assert.ok(added.ok, JSON.stringify(added));
	assert.equal(added.kind, "audio");
	assert.deepEqual(net.calls.map((c) => c.url), [EP]);
	assert.equal(asked, 0);
	assert.deepEqual(persist.adopted, [{ mediaId: added.mediaId, url: EP }]);

	// A site that does not let a page read it: said plainly, and nothing is added.
	const blocked = await addSourceFileToTimeline(
		{ provider: "Rss", fileId: "item-13", name: "Episode 13", contentType: "audio/mpeg", url: "https://blocked.example.org/ep13.mp3" },
		{},
		{ store: fake.store, guest: () => true, playhead: () => 0, fetch: net.fn, cloud: persist.cloud },
	);
	assert.ok(!blocked.ok);
	assert.match(blocked.error, /does not let this page read it\. Download it and add it to This computer instead\./);
	assert.equal(fake.state.project.mediaLibrary.items.length, 1);
});

test("a download that fails is said, and the import is not reached", async () => {
	const { addSourceFileToTimeline } = await add();
	const fake = fakeStore("tmpl-account-4");
	const net = fakeFetch({ [GHL_URL]: () => new Response("gone", { status: 404 }) });
	const persist = cloudDeps(fake.state);
	const added = await addSourceFileToTimeline(
		{ provider: "HighLevel", fileId: "g", name: "walk.mp4", url: GHL_URL },
		{},
		{ store: fake.store, guest: () => false, playhead: () => 0, fetch: net.fn, cloud: persist.cloud, partCount: async () => 0 },
	);
	assert.ok(!added.ok);
	assert.equal(added.error, "Download failed (HTTP 404)");
	assert.deepEqual(fake.calls.imports, []);
});

test("cloud models, SVGs, Lottie files and SRT captions each go in by their own add", async () => {
	const { addSourceFileToTimeline } = await add();
	const fake = fakeStore("tmpl-account-5", [{ id: "row-g", name: "Graphics 1", type: "graphics", clips: [] }]);
	const base = "https://files.example-storage.net/u1/";
	const net = fakeFetch({
		[`${base}car.glb`]: bytes("glTF-BINARY", "model/gltf-binary"),
		[`${base}logo.svg`]: bytes(SVG, "image/svg+xml"),
		[`${base}confetti.json`]: bytes(JSON.stringify(LOTTIE), "application/json"),
		[`${base}data.json`]: bytes('{"rows":[1,2]}', "application/json"),
		[`${base}talk.srt`]: bytes(SRT, "application/x-subrip"),
	});
	const persist = cloudDeps(fake.state);
	const svgs: Array<{ svg: string; start: number; trackId?: string }> = [];
	const deps = {
		store: fake.store,
		guest: () => false,
		playhead: () => 0,
		fetch: net.fn,
		cloud: persist.cloud,
		partCount: async () => 0,
		addSvg: async (args: { svg: string; start: number; trackId?: string }) => {
			svgs.push(args);
			return { clipId: "svg-1", trackId: args.trackId ?? "new-graphics", start: args.start, duration: 5 };
		},
	};
	const ref = (name: string) => ({ provider: "SharedStorage", fileId: name, name, url: `${base}${name}` });

	const model = await addSourceFileToTimeline(ref("car.glb"), { start: 4, lane: "row-g" }, deps);
	assert.ok(model.ok, JSON.stringify(model));
	assert.equal(model.kind, "model");
	assert.equal(model.kept, "link");
	assert.deepEqual(fake.calls.objects.map((o) => o.name), ["car.glb"], "an object in the 3D scene, as the library's add makes it");
	assert.deepEqual(persist.adopted.map((a) => a.url), [`${base}car.glb`]);

	const svg = await addSourceFileToTimeline(ref("logo.svg"), { start: 4, lane: "row-g" }, deps);
	assert.ok(svg.ok, JSON.stringify(svg));
	assert.equal(svg.kind, "svg");
	assert.equal(svg.kept, "inline");
	assert.deepEqual(svgs, [{ svg: SVG, start: 4, trackId: "row-g" }], "the markup, on the graphics row dropped on");

	const lottie = await addSourceFileToTimeline(ref("confetti.json"), { start: 6 }, deps);
	assert.ok(lottie.ok, JSON.stringify(lottie));
	assert.deepEqual(fake.calls.lotties, [{ animationJson: LOTTIE, startTime: 6 }], "the document into the project");
	const notLottie = await addSourceFileToTimeline(ref("data.json"), {}, deps);
	assert.ok(!notLottie.ok);
	assert.equal(notLottie.error, "data.json is JSON, but not a Lottie animation.");

	const captions = await addSourceFileToTimeline(ref("talk.srt"), { start: 9 }, deps);
	assert.ok(captions.ok, JSON.stringify(captions));
	assert.equal(captions.cueCount, 2);
	assert.equal(captions.trackId, "captions-row");
	assert.deepEqual(fake.calls.srts, [SRT], "the captions import, each cue at its own time");

	assert.equal(fake.calls.imports.length, 1, "only the model became a library item");
	assert.deepEqual(persist.copies, []);
});

test("a type with no clip is refused with its type named, before anything is read", async () => {
	const { addSourceFileToTimeline } = await add();
	const fake = fakeStore("tmpl-account-6");
	const net = fakeFetch({});
	for (const [name, said] of [
		["brief.pdf", "brief.pdf is a PDF, which has no clip on the timeline."],
		["rows.csv", "rows.csv is a CSV file, which has no clip on the timeline."],
		["pack.zip", "pack.zip is a zip archive, which has no clip on the timeline."],
	]) {
		const r = await addSourceFileToTimeline({ provider: "HighLevel", fileId: name, name, url: `https://x.filesafe.space/${name}` }, {}, { store: fake.store, guest: () => false, playhead: () => 0, fetch: net.fn, cloud: cloudDeps(fake.state).cloud });
		assert.ok(!r.ok);
		assert.equal(r.error, said);
	}
	assert.deepEqual(net.calls, []);
});

test("a row with no way onto the timeline is refused at the drop with its reason, before anything is read", async () => {
	const { addSourceFileToTimeline } = await add();
	const fake = fakeStore("tmpl-account-7");
	const net = fakeFetch({});
	const deps = { store: fake.store, guest: () => false, playhead: () => 0, fetch: net.fn, cloud: cloudDeps(fake.state).cloud };
	const unknown = await addSourceFileToTimeline({ provider: "Dropbox", fileId: "p1", name: "page.mp4", url: "https://example.com/page.mp4" }, {}, deps);
	assert.ok(!unknown.ok);
	assert.equal(unknown.error, "Files from Dropbox have no way onto the timeline.");
	const noAddress = await addSourceFileToTimeline({ provider: "HighLevel", fileId: "f1", name: "clip.mp4" }, {}, deps);
	assert.ok(!noAddress.ok);
	assert.equal(noAddress.error, "This file has no address to read it from.");
	assert.deepEqual(net.calls, []);
	assert.equal(fake.state.project.timeline.tracks.length, 0);
});

// ── Files on This computer ───────────────────────────────────────────────

const onDevice = { savesOnDevice: () => true, importForAccount: async () => { throw new Error("not an account"); } };

test("a This computer video dropped on a row: its bytes filed once, placed as a tile dropped there", async () => {
	const { addSourceFileToTimeline } = await add();
	const { addLocalFiles, readLocalSource } = await sources();
	const P = "local_drop000000000001";
	const { added: rows } = await quietly(() => addLocalFiles([new File(["HARBOR"], "harbor walk.mp4", { type: "video/mp4" })]));
	const fake = fakeStore(P, [{ id: "row-v", name: "Video 1", type: "video", clips: [] }]);
	const lane = fakeLane(fake.state);
	const net = fakeFetch({});
	const added = await quietly(() =>
		addSourceFileToTimeline({ provider: "Local", fileId: rows[0].id, name: "ignored" }, { start: 2.5, lane: "row-v" }, { store: fake.store, playhead: () => 0, fetch: net.fn, placeOnLane: lane.placeOnLane, local: onDevice }),
	);
	assert.ok(added.ok, JSON.stringify(added));
	assert.equal(added.name, "harbor walk.mp4", "the record's own name");
	assert.equal(added.kept, "local");
	assert.equal(added.local?.bytes, "moved", "one copy at rest");
	assert.deepEqual(lane.drops, [{ lane: "row-v", mediaId: added.mediaId, start: 2.5 }]);
	assert.equal((await readLocalSource(rows[0].id))?.mediaBlobId, added.mediaId);
	assert.deepEqual(net.calls, [], "nothing asked of any server");
});

test("This computer SVG, Lottie, SRT and 3D model files go in by their own adds, and a PDF is refused", async () => {
	const { addSourceFileToTimeline } = await add();
	const { addLocalFiles } = await sources();
	const P = "local_kinds00000000001";
	const { added: rows } = await quietly(() =>
		addLocalFiles([
			new File([SVG], "logo.svg", { type: "image/svg+xml" }),
			new File([JSON.stringify(LOTTIE)], "confetti.json", { type: "application/json" }),
			new File([SRT], "talk.srt", { type: "" }),
			new File(["glTF-BINARY"], "car.glb", { type: "model/gltf-binary" }),
			new File(["%PDF-1.4"], "brief.pdf", { type: "application/pdf" }),
		]),
	);
	const id = (name: string) => rows.find((r) => r.name === name)?.id ?? "";
	assert.equal(rows.length, 5, "This computer took every one");
	const fake = fakeStore(P);
	const svgs: string[] = [];
	const deps = {
		store: fake.store,
		playhead: () => 1,
		fetch: fakeFetch({}).fn,
		local: onDevice,
		addSvg: async (args: { svg: string; start: number }) => {
			svgs.push(args.svg);
			return { clipId: "svg-1", trackId: "g", start: args.start, duration: 5 };
		},
	};
	const local = (name: string) => ({ provider: "Local", fileId: id(name), name });

	const svg = await quietly(() => addSourceFileToTimeline(local("logo.svg"), {}, deps));
	assert.ok(svg.ok, JSON.stringify(svg));
	assert.equal(svg.start, 1, "at the playhead");
	assert.deepEqual(svgs, [SVG]);
	const lottie = await quietly(() => addSourceFileToTimeline(local("confetti.json"), { start: 3 }, deps));
	assert.ok(lottie.ok, JSON.stringify(lottie));
	assert.deepEqual(fake.calls.lotties, [{ animationJson: LOTTIE, startTime: 3 }]);
	const srt = await quietly(() => addSourceFileToTimeline(local("talk.srt"), {}, deps));
	assert.ok(srt.ok, JSON.stringify(srt));
	assert.equal(srt.cueCount, 2);
	const model = await quietly(() => addSourceFileToTimeline(local("car.glb"), { start: 7 }, deps));
	assert.ok(model.ok, JSON.stringify(model));
	assert.equal(model.kind, "model");
	assert.equal(model.local?.bytes, "moved");
	assert.deepEqual(fake.calls.objects.map((o) => o.name), ["car.glb"]);
	assert.deepEqual(fake.calls.imports.map((i) => i.name), ["car.glb"], "only the model is a library item");
	const pdf = await quietly(() => addSourceFileToTimeline(local("brief.pdf"), {}, deps));
	assert.ok(!pdf.ok);
	assert.equal(pdf.error, "brief.pdf is a PDF, which has no clip on the timeline.");
});

test("the Director's editor_add_media for a This computer SRT adds it as the button does", async () => {
	const { editorAddLocalMedia } = await import("../packages/actioneditor-editor/services/local-source-timeline");
	const { addLocalFiles } = await sources();
	const { added: rows } = await quietly(() => addLocalFiles([new File([SRT], "agent talk.srt", { type: "" })]));
	const fake = fakeStore("local_agent00000000001");
	const result = await quietly(() =>
		editorAddLocalMedia({ provider: "Local", sourceFileId: rows[0].id, kind: "audio" }, { store: fake.store as never, playhead: () => 0, ...onDevice }),
	);
	assert.equal(result.kind, "captions");
	assert.equal(result.cueCount, 2);
	assert.match(String(result.kindNote), /went on as captions, not audio/);
	assert.deepEqual(fake.calls.srts, [SRT]);
});

// ── The wiring, by its source ────────────────────────────────────────────

test("the lanes and the empty timeline read the row's drop first; the other drops are unchanged", () => {
	const lane = src("packages/actioneditor-editor/editor/timeline/TrackLane.tsx");
	const drop = lane.slice(lane.indexOf("const handleDrop = useCallback("));
	const mine = drop.indexOf("e.dataTransfer.getData(SOURCE_FILE_DRAG_TYPE)");
	assert.ok(mine > 0 && mine < drop.indexOf("e.dataTransfer.files && e.dataTransfer.files.length > 0"), "before the desktop file drop");
	assert.ok(mine < drop.indexOf('e.dataTransfer.getData("application/json")'), "and the library tile's");
	assert.match(drop, /dropSourceFile\(sourceRow, \{ start: snapResult\.time, lane: track\.id \}\);\s*return;/, "snapped as the tile's drop, on this row");
	const timeline = src("packages/actioneditor-editor/editor/Timeline.tsx");
	const outer = timeline.slice(timeline.indexOf("// A row dragged from Sources onto the empty timeline"));
	assert.match(outer, /dropSourceFile\(sourceRow, \{ start: snappedTime \}\);\s*return;\s*\}/);
	assert.ok(outer.indexOf("dropSourceFile(sourceRow") < outer.indexOf("// External OS file drop"), "before the desktop file drop");
	const button = src("packages/actioneditor-editor/editor/SourceAddToTimelineButton.tsx");
	assert.match(button, /e\.dataTransfer\.setData\(SOURCE_FILE_DRAG_TYPE, encodeSourceDrag\(file\)\);\s*e\.dataTransfer\.effectAllowed = "copy";/, "the drag start writes the row and reads nothing");
});

test("every Sources row, the feed episodes, the previewer and the Cloud Sources panel use the one add", () => {
	const tab = src("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(tab, /const timelineFile = sourceFileRef\(provider, sourceId, item\);\s*const drag = sourceRowDragProps\(timelineFile\);/);
	assert.equal((tab.match(/\{\.\.\.drag\}>/g) ?? []).length, 2, "the list row and the grid tile");
	assert.match(tab, /<SourceAddToTimelineButton file=\{timelineFile\} \/>/);
	assert.doesNotMatch(tab, /LocalAddToTimelineButton/);
	const rss = src("packages/actioneditor-editor/editor/RssFeedsSection.tsx");
	assert.match(rss, /\{\.\.\.sourceRowDragProps\(timelineFile\)\}/);
	assert.match(rss, /<SourceAddToTimelineButton file=\{timelineFile\} \/>/);
	const preview = src("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx");
	assert.match(preview, /<SourceAddToTimelineButton\s*file=\{sourceFileRef\(file\.provider, file\.sourceId, \{/);
	const assets = src("packages/actioneditor-editor/editor/inspector/ProjectAssetsSections.tsx");
	assert.match(assets, /const imported = await importCloudFile\(url, name, mimeType, \{/);
	const kit = src("packages/actioneditor-editor/services/source-timeline-add.ts");
	assert.match(kit, /adoptUrl: persist\.adoptMediaUrl,/);
	assert.match(kit, /isExpiring: persist\.isExpiringLink,/);
});
