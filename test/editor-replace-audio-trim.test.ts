/**
 * Three editor faults, run through the real store, the real MCP ops and the
 * real template converter. Only the edges a browser provides are stood in for:
 * the decoder (WebCodecs), the network, and IndexedDB.
 *
 * replaceMedia: the item took the new bytes and lost its URL, and a save
 * writes each clip's src from that URL, falling back to the src the clip was
 * loaded with. So the editor showed the new file and the saved template kept
 * the old one. The web's two Replace buttons did the same, and a guest's stored
 * blob stayed the old file, so a reload brought it back.
 *
 * An audio-only .mp4: served as video/mp4 and named .mp4, it was refused as
 * kind:"audio". What a file holds is known once it is decoded, so that decides.
 *
 * trim on an image: a still has no source time. The source trim moved its end
 * when the start was asked for and saved the in point as a trim nothing reads.
 *
 * Files from this computer (services/local-media-persist.ts): the track "+"
 * Upload and a drop on a lane or the timeline only imported into the browser,
 * so a signed-in person's save wrote no src and a reload showed "Placeholder
 * Video". They are uploaded now, a save waits for them and names what is still
 * only here. An audio lane and an audio clip's Replace refuse a file with no
 * sound, the library row is labelled with the decoded kind, and the MCP's
 * source trims move a fade-out with the new end.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { StorageEngine } from "../packages/actioneditor-core/src/storage/storage-engine";
import { setEditorSessionMode } from "../lib/editor/session";
import { editorTools } from "../lib/mcp/tools/editor";
import { openReelToShotstack, shotstackToOpenReel } from "../lib/template/converter";
import { getMediaBridge } from "../packages/actioneditor-editor/bridges/media-bridge";
import { mediaItemHasSound } from "../packages/actioneditor-editor/editor/library-file-kind";
import { planClipExtendTrim } from "../packages/actioneditor-editor/services/extend-trim";
import {
	adoptMediaUrl,
	importLocalFile,
	isExpiringLink,
	KEPT_LOCAL_NOTICE_DELAY_MS,
	mediaOnlyInThisBrowser,
	settleLocalMediaForSave,
	watchStrayFileDrops,
} from "../packages/actioneditor-editor/services/local-media-persist";
import {
	assignLocalMediaUrls,
	attachLocalMediaBlobs,
} from "../packages/actioneditor-editor/services/local-projects";
import {
	editorAddMedia,
	editorEditClip,
	editorHistory,
	editorSetProject,
} from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { replaceMediaWithFile } from "../packages/actioneditor-editor/services/replace-media-file";
import {
	readEngineClipTiming,
	recordEngineHandleTrim,
	recordHandleTrim,
	writeEngineClipTiming,
} from "../packages/actioneditor-editor/services/trim-history";
import { useNotificationStore } from "../packages/actioneditor-editor/stores/notification-store";
import {
	THIS_COMPUTER_DESTINATION,
	useProjectMediaStore,
} from "../packages/actioneditor-editor/stores/project-media-store";
import { commitPendingClipHistory, useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

// ── the browser's edges ─────────────────────────────────────────────────────

/** IndexedDB (`openreel-db`): the blob saved under each media id. */
const stored = new Map<string, { id: string; projectId: string; blob: Blob; metadata: unknown }>();
const engine = StorageEngine.prototype as unknown as Record<string, unknown>;
engine.saveMedia = async (record: { id: string; projectId: string; blob: Blob; metadata: unknown }) => {
	stored.set(record.id, record);
};
engine.loadMedia = async (id: string) => stored.get(id) ?? null;
engine.deleteMedia = async (id: string) => {
	stored.delete(id);
};

/** What the decoder finds, by file name, else by MIME type. */
const decodes = new Map<string, Record<string, unknown>>();
function decoded(file: File): Record<string, unknown> {
	const named = decodes.get(file.name);
	if (named) return named;
	if (file.type.startsWith("image/")) {
		return { hasVideo: false, hasAudio: false, duration: 0, width: 800, height: 600, channels: 0 };
	}
	if (file.type.startsWith("audio/")) {
		return { hasVideo: false, hasAudio: true, duration: 6, width: 0, height: 0, channels: 2 };
	}
	return { hasVideo: true, hasAudio: true, duration: 4, width: 1280, height: 720, channels: 2 };
}
const bridge = getMediaBridge() as unknown as {
	isInitialized: () => boolean;
	importFile: (file: File) => Promise<unknown>;
	extractMetadata: (file: File) => Promise<unknown>;
};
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

/** The network: URL to what it serves. */
const served = new Map<string, { type: string; bytes: number }>();
const fetched: string[] = [];
/** Library rows written (POST /api/library/media). */
const posted: Array<Record<string, unknown>> = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = String(input);
	fetched.push(url);
	if (init?.method === "POST" && typeof init.body === "string") {
		posted.push(JSON.parse(init.body) as Record<string, unknown>);
		return Response.json({ ok: true });
	}
	if (url.endsWith("/page.html")) {
		return new Response("<html><body>Sign in</body></html>", {
			status: 200,
			headers: { "content-type": "text/html; charset=utf-8" },
		});
	}
	const body = served.get(url);
	if (!body) return new Response("not found", { status: 404 });
	return new Response(new Blob([new Uint8Array(body.bytes)], { type: body.type }), { status: 200 });
}) as typeof fetch;

/** The toasts, recorded (the store's own timers would hold the run open). */
type Note = { id: string; type: string; title: string; message?: string; duration?: number };
const notes: Note[] = [];
useNotificationStore.setState({
	addNotification: (n: Omit<Note, "id">) => {
		const id = `n${notes.length + 1}`;
		notes.push({ ...n, id });
		return id;
	},
	removeNotification: (id: string) => {
		const at = notes.findIndex((n) => n.id === id);
		if (at >= 0) notes.splice(at, 1);
	},
} as never);
const noteTitles = () => notes.map((n) => n.title);

// ── helpers ─────────────────────────────────────────────────────────────────

type SavedClip = { asset: Record<string, unknown>; start: number; length: number };

function load(tracks: Array<{ clips: Array<Record<string, unknown>> }>) {
	const project = shotstackToOpenReel({
		output: { size: { width: 1920, height: 1080 }, fps: 30 },
		timeline: { tracks },
	} as never);
	useProjectStore.setState({ project: project as never, editorInitialized: true } as never);
	useProjectStore.getState().actionHistory.clear();
}

const s = () => useProjectStore.getState();
const allClips = () => s().project.timeline.tracks.flatMap((t) => t.clips);
const clipAt = (start: number) => {
	const clip = allClips().find((c) => c.startTime === start);
	assert.ok(clip, `a clip starts at ${start}`);
	return clip;
};
/** The template a save writes, through the converter both Save paths use. */
const saved = (): SavedClip[] =>
	(openReelToShotstack(s().project as never).timeline?.tracks ?? []).flatMap(
		(t) => t.clips as unknown as SavedClip[],
	);

// ── bug 3: replaceMedia ─────────────────────────────────────────────────────

test("replaceMedia: the saved template points at the new file, and the result says what changed", async () => {
	load([
		{
			clips: [
				{ asset: { type: "video", src: "https://cdn.test/OLD.mp4" }, start: 0, length: 4 },
				{ asset: { type: "video", src: "https://cdn.test/OLD.mp4", trim: 1 }, start: 4, length: 3 },
			],
		},
	]);
	const first = clipAt(0);
	const second = clipAt(4);
	const mediaId = first.mediaId;
	assert.equal(second.mediaId, mediaId, "both clips use the one library item");
	// The old file's bytes, as the import stored them on this device.
	stored.set(mediaId, { id: mediaId, projectId: s().project.id, blob: new Blob([new Uint8Array(100)]), metadata: {} });
	assert.deepEqual(
		saved().map((c) => c.asset.src),
		["https://cdn.test/OLD.mp4", "https://cdn.test/OLD.mp4"],
	);

	served.set("https://cdn.test/NEW.mp4", { type: "video/mp4", bytes: 2000 });
	const result = (await editorSetProject({
		op: "replaceMedia",
		mediaId,
		url: "https://cdn.test/NEW.mp4",
	})) as Record<string, unknown>;

	assert.equal(result.ok, true);
	assert.equal(result.mediaId, mediaId, "the media id is kept, so the clips follow");
	assert.equal(result.previousUrl, "https://cdn.test/OLD.mp4");
	assert.equal(result.url, "https://cdn.test/NEW.mp4");
	assert.deepEqual(result.affectedClips, [first.id, second.id]);
	assert.equal(result.bytes, 2000);

	// What used to fail: the save fell back to the loaded src.
	const out = saved();
	assert.deepEqual(
		out.map((c) => c.asset.src),
		["https://cdn.test/NEW.mp4", "https://cdn.test/NEW.mp4"],
		"every clip on the item saves the new file",
	);
	assert.equal(out[1].asset.trim, 1, "a clip's own trim is kept");
	assert.equal(stored.get(mediaId)?.blob.size, 2000, "the device copy is the new file too");
});

test("replaceMedia takes links the way editor_add_media does", async () => {
	load([{ clips: [{ asset: { type: "video", src: "https://cdn.test/OLD.mp4" }, start: 0, length: 4 }] }]);
	const mediaId = clipAt(0).mediaId;

	// A Dropbox share link is fetched, and saved, as its direct download.
	const direct = "https://www.dropbox.com/s/abc123/new-take.mp4?dl=1";
	served.set(direct, { type: "video/mp4", bytes: 3000 });
	const viaShare = (await editorSetProject({
		op: "replaceMedia",
		mediaId,
		url: "https://www.dropbox.com/s/abc123/new-take.mp4?dl=0",
	})) as Record<string, unknown>;
	assert.equal(viaShare.url, direct);
	assert.equal(saved()[0].asset.src, direct);

	// A page is refused before the replace, and the item is left as it was.
	const pageUrl = "https://cdn.test/page.html";
	await assert.rejects(
		editorSetProject({ op: "replaceMedia", mediaId, url: pageUrl }),
		/web page, not a media file/,
	);
	// A player page is refused without fetching it.
	fetched.length = 0;
	await assert.rejects(
		editorSetProject({ op: "replaceMedia", mediaId, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }),
	);
	assert.deepEqual(fetched, [], "nothing was fetched for a player page");
	assert.equal(s().getMediaItem(mediaId)?.originalUrl, direct);
	assert.equal(saved()[0].asset.src, direct);
});

test("replaceMedia: a video clip given a still is saved as an image", async () => {
	load([{ clips: [{ asset: { type: "video", src: "https://cdn.test/OLD.mp4" }, start: 0, length: 4 }] }]);
	const mediaId = clipAt(0).mediaId;
	served.set("https://cdn.test/product.png", { type: "image/png", bytes: 1500 });
	await editorSetProject({ op: "replaceMedia", mediaId, url: "https://cdn.test/product.png" });
	// The MCP keeps the item's name (OLD.mp4), so the URL is what says "still".
	assert.equal(s().getMediaItem(mediaId)?.type, "image");
	const [clip] = saved();
	assert.equal(clip.asset.src, "https://cdn.test/product.png");
	assert.equal(clip.asset.type, "image", "an image src is not written as a video asset");
});

test("web Replace: uploads first, saves the uploaded URL, replaces nothing when the upload fails, and a guest keeps the new bytes", async () => {
	const w = globalThis as unknown as Record<string, unknown>;
	const hadWindow = "window" in w;
	w.window = globalThis;
	const uploads: string[] = [];
	try {
		load([{ clips: [{ asset: { type: "video", src: "https://cdn.test/OLD.mp4" }, start: 0, length: 4 }] }]);
		const mediaId = clipAt(0).mediaId;

		// Signed in, saving to a HighLevel location.
		setEditorSessionMode("account");
		useProjectMediaStore.setState({
			storageDestinations: [
				{ id: "ghl-loc", type: "ghl", label: "HighLevel", enabled: true, locationId: "loc" },
			],
		} as never);
		w.__mediaEditorUploadBlob = async (_blob: Blob, filename: string) => {
			uploads.push(filename);
			return `https://cdn.test/uploaded/${filename}`;
		};
		const picked = new File([new Uint8Array(1200)], "retake.mp4", { type: "video/mp4" });
		const done = await replaceMediaWithFile(mediaId, picked);
		assert.equal(done.success, true);
		assert.deepEqual(uploads, ["retake.mp4"], "the picked file is uploaded");
		assert.equal(s().getMediaItem(mediaId)?.originalUrl, "https://cdn.test/uploaded/retake.mp4");
		assert.equal(saved()[0].asset.src, "https://cdn.test/uploaded/retake.mp4", "Save writes the uploaded file");

		// The upload fails: showing the new file while saving the old one is
		// what this fixes, so nothing is replaced.
		w.__mediaEditorUploadBlob = async () => {
			throw new Error("offline");
		};
		const failed = await replaceMediaWithFile(
			mediaId,
			new File([new Uint8Array(1300)], "offline.mp4", { type: "video/mp4" }),
		);
		assert.equal(failed.success, false);
		assert.match(failed.error?.message ?? "", /could not be uploaded/);
		assert.equal(s().getMediaItem(mediaId)?.name, "retake.mp4", "the item is untouched");
		assert.equal(saved()[0].asset.src, "https://cdn.test/uploaded/retake.mp4");

		// A guest has nowhere to upload: the bytes stay on the device under the
		// same media id, and the save names them with a local:// src.
		setEditorSessionMode("guest");
		// What useGuestDestinations sets: only this computer, switched on.
		useProjectMediaStore.setState({
			storageDestinations: [{ ...THIS_COMPUTER_DESTINATION, enabled: true }],
		});
		uploads.length = 0;
		// What this device holds for the item before the replace. A save keeps a
		// stored blob it finds, so unless the replace overwrites it, a reload
		// brings this one back.
		stored.set(mediaId, {
			id: mediaId,
			projectId: s().project.id,
			blob: new Blob([new Uint8Array(1200)]),
			metadata: {},
		});
		const guestFile = new File([new Uint8Array(1400)], "guest-take.mp4", { type: "video/mp4" });
		const guest = await replaceMediaWithFile(mediaId, guestFile);
		assert.equal(guest.success, true);
		assert.deepEqual(uploads, [], "a guest uploads nothing");
		assert.equal(stored.get(mediaId)?.blob.size, 1400, "the stored blob is the new file");
		const local = await assignLocalMediaUrls(s().project.id, s().project.mediaLibrary.items);
		const item = local.items.find((m) => m.id === mediaId);
		assert.equal(item?.originalUrl, `local://${mediaId}`);
		useProjectStore.setState({
			project: { ...s().project, mediaLibrary: { ...s().project.mediaLibrary, items: local.items } },
		} as never);
		assert.equal(saved()[0].asset.src, `local://${mediaId}`);
		// The reload: the edit names local://<id>, and the blob put back is the new one.
		const [reopened] = await attachLocalMediaBlobs([
			{ id: "reloaded", originalUrl: `local://${mediaId}`, blob: null as Blob | null, metadata: {} as never },
		]);
		assert.equal(reopened.blob?.size, 1400);
	} finally {
		setEditorSessionMode("account");
		delete w.__mediaEditorUploadBlob;
		await new Promise((r) => setTimeout(r, 0));
		if (!hadWindow) delete w.window;
	}
});

test("both Replace buttons go through the helper, and an audio clip's accepts a video container", () => {
	const inspector = read("packages/actioneditor-editor/editor/InspectorPanel.tsx");
	const assets = read("packages/actioneditor-editor/editor/inspector/ProjectAssetsSections.tsx");
	assert.ok(inspector.includes("replaceMediaWithFile(selectedClip.mediaId, file)"));
	assert.ok(assets.includes("replaceMediaWithFile(itemId, file)"));
	assert.ok(!/replaceMediaAsset\([^,)]+, file\)/.test(inspector + assets), "no bare replace without a URL");
	assert.ok(inspector.includes('input.accept = isAudio ? "audio/*,video/*"'));
});

// ── bug 8: an audio-only .mp4 ───────────────────────────────────────────────

test("the decode, not the name or MIME type, decides what an .mp4 is", async () => {
	load([]);
	decodes.set("voice.mp4", { hasVideo: false, hasAudio: true, duration: 3, width: 0, height: 0, channels: 1 });
	decodes.set("screen.mp4", { hasVideo: true, hasAudio: false, duration: 5, width: 1280, height: 720, channels: 0 });
	served.set("https://cdn.test/voice.mp4", { type: "video/mp4", bytes: 4000 });
	served.set("https://cdn.test/screen.mp4", { type: "video/mp4", bytes: 4000 });
	served.set("https://cdn.test/interview.mp4", { type: "video/mp4", bytes: 4000 });
	const libraryIds = () => s().project.mediaLibrary.items.map((m) => m.id);

	// MCP: sound in a video container goes on an audio track.
	const voice = (await editorAddMedia({
		kind: "audio",
		src: "https://cdn.test/voice.mp4",
		name: "voice",
	})) as Record<string, unknown>;
	assert.equal(voice.kind, "audio");
	const voiceItem = s().getMediaItem(String(voice.mediaId));
	assert.equal(voiceItem?.type, "audio", "decoded as audio, though served as video/mp4");
	assert.equal(
		s().project.timeline.tracks.find((t) => t.id === voice.trackId)?.type,
		"audio",
	);

	// The same file asked for as a video has no picture to show.
	const before = libraryIds();
	await assert.rejects(
		editorAddMedia({ kind: "video", src: "https://cdn.test/voice.mp4", name: "voice" }),
		/has sound but no picture: add it with kind:"audio"/,
	);
	// A silent screen capture has nothing to put on an audio track.
	await assert.rejects(
		editorAddMedia({ kind: "audio", src: "https://cdn.test/screen.mp4", name: "screen" }),
		/has no sound to put on an audio track/,
	);
	assert.deepEqual(libraryIds(), before, "a refused import does not stay in the library");

	// A video with sound, asked for as audio, gives its sound.
	const interview = (await editorAddMedia({
		kind: "audio",
		src: "https://cdn.test/interview.mp4",
		name: "interview",
	})) as Record<string, unknown>;
	assert.equal(s().project.timeline.tracks.find((t) => t.id === interview.trackId)?.type, "audio");

	// Web: the track's Upload button and library picker ask the same of the
	// imported item (TrackAddButton), and the label sent with the upload is
	// the decoded type (ProjectAssetsSections).
	const memo = await s().importMedia(new File([new Uint8Array(500)], "voice.mp4", { type: "video/mp4" }));
	const memoItem = s().getMediaItem(String(memo.actionId));
	assert.equal(memoItem?.type, "audio");
	assert.equal(mediaItemHasSound(memoItem), true);
	const capture = await s().importMedia(new File([new Uint8Array(500)], "screen.mp4", { type: "video/mp4" }));
	assert.equal(mediaItemHasSound(s().getMediaItem(String(capture.actionId))), false);

	const button = read("packages/actioneditor-editor/editor/timeline/TrackAddButton.tsx");
	const picked = button.slice(button.indexOf("const onFilesPicked"), button.indexOf("const openLibrary"));
	// The sound check lives in importLocalFile now (proved in the lane test below).
	assert.ok(picked.indexOf('audioLane: track.type === "audio"') > 0);
	assert.ok(picked.indexOf('audioLane: track.type === "audio"') < picked.indexOf("await addClip("));
	const library = button.slice(button.indexOf("const addFromPickedFiles"), button.indexOf("// ── AI Scene"));
	assert.ok(library.indexOf("mediaItemHasSound(") > 0);
	assert.ok(library.indexOf("mediaItemHasSound(") < library.indexOf(".addClip(track.id, mediaId, cursor)"));
	const assets = read("packages/actioneditor-editor/editor/inspector/ProjectAssetsSections.tsx");
	assert.ok(assets.includes("persistImportedMedia(result.actionId, file)"));
	assert.ok(
		read("packages/actioneditor-editor/services/local-media-persist.ts").includes(
			"mediaType: decodedKind(entry.mediaId)",
		),
	);
	assert.ok(
		read("packages/actioneditor-editor/services/recording-persist.ts").includes(
			"opts.mediaType ?? getMediaTypeFromMime(contentType)",
		),
	);
});

// ── bug 16: trim on an image ────────────────────────────────────────────────

test("trim on an image sets its timeline in and out, in one undo step", async () => {
	load([
		{ clips: [{ asset: { type: "image", src: "https://cdn.test/slide.png" }, start: 10, length: 5 }] },
		{ clips: [{ asset: { type: "video", src: "https://cdn.test/take.mp4" }, start: 0, length: 4 }] },
	]);
	const image = clipAt(10);
	const fades = [
		{ id: "kf-entry-opacity-0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
		{ id: "kf-entry-opacity-1", time: 0.5, property: "opacity", value: 1, easing: "ease-out" },
		{ id: "kf-exit-opacity-0", time: 4.5, property: "opacity", value: 1, easing: "ease-in" },
		{ id: "kf-exit-opacity-1", time: 5, property: "opacity", value: 0, easing: "ease-in" },
	];
	s().updateClipKeyframes(image.id, fades as never);
	const keyTimes = () =>
		Object.fromEntries((s().getClip(image.id)?.keyframes ?? []).map((k) => [k.id, k.time]));

	// Timeline seconds, as the trim handles and the graphics clips read them.
	const both = (await editorEditClip({ op: "trim", clipId: image.id, inPoint: 12, outPoint: 14 })) as Record<
		string,
		unknown
	>;
	assert.equal(both.kind, "image");
	let clip = s().getClip(image.id);
	assert.equal(clip?.startTime, 12);
	assert.equal(clip?.duration, 2);
	assert.equal(clip?.inPoint, 0, "a still has no source in point");
	// The fade-out ends where the clip now ends; the fade-in stays at its start.
	assert.deepEqual(keyTimes(), {
		"kf-entry-opacity-0": 0,
		"kf-entry-opacity-1": 0.5,
		"kf-exit-opacity-0": 1.5,
		"kf-exit-opacity-1": 2,
	});

	// One undo puts all of it back.
	await editorHistory({ op: "undo" });
	clip = s().getClip(image.id);
	assert.equal(clip?.startTime, 10);
	assert.equal(clip?.duration, 5);
	assert.equal(keyTimes()["kf-exit-opacity-1"], 5);

	// The start alone keeps the end; the end alone keeps the start (the source
	// trim moved the end when only the start was given).
	await new Promise((r) => setTimeout(r, 2));
	await editorEditClip({ op: "trim", clipId: image.id, inPoint: 11 });
	clip = s().getClip(image.id);
	assert.equal(clip?.startTime, 11);
	assert.equal(clip?.duration, 4);
	await new Promise((r) => setTimeout(r, 2));
	await editorEditClip({ op: "trim", clipId: image.id, outPoint: 18 });
	clip = s().getClip(image.id);
	assert.equal(clip?.startTime, 11);
	assert.equal(clip?.duration, 7, "a still can be made longer");
	assert.equal(keyTimes()["kf-exit-opacity-1"], 7, "a longer still does not fade out early");
	assert.ok(s().project.timeline.duration >= 18);

	// An out point before the start is a mistake, said in timeline terms.
	await assert.rejects(
		editorEditClip({ op: "trim", clipId: image.id, outPoint: 3 }),
		/on an image, inPoint and outPoint are timeline seconds/,
	);

	// Saved with its timeline place and no trim, which nothing reads on a still.
	const out = saved().find((c) => c.asset.src === "https://cdn.test/slide.png");
	assert.equal(out?.start, 11);
	assert.equal(out?.length, 7);
	assert.equal(out && "trim" in out.asset, false);

	// Footage keeps source semantics.
	const video = clipAt(0);
	await editorEditClip({ op: "trim", clipId: video.id, inPoint: 1 });
	const trimmed = s().getClip(video.id);
	assert.equal(trimmed?.startTime, 0);
	assert.equal(trimmed?.inPoint, 1);
	assert.equal(trimmed?.duration, 3);
});

test("a sharpened still is trimmed, not offered a GPU rebuild", async () => {
	load([
		{ clips: [{ asset: { type: "image", src: "https://cdn.test/slide-4k.png" }, start: 0, length: 5 }] },
		{ clips: [{ asset: { type: "image", src: "https://cdn.test/slide-small.png" }, start: 20, length: 2 }] },
	]);
	const still = clipAt(0);
	const parent = clipAt(20);
	// What export prepare leaves on an upscaled still: a 0 s window of its parent.
	useProjectStore.setState({
		project: {
			...s().project,
			mediaLibrary: {
				...s().project.mediaLibrary,
				items: s().project.mediaLibrary.items.map((m) =>
					m.id === still.mediaId
						? {
								...m,
								sourceLineage: {
									parentMediaId: parent.mediaId,
									windowStartSec: 0,
									windowEndSec: 0,
									parentWidth: 1920,
									parentHeight: 1080,
									parentRevision: "r1",
								},
							}
						: m,
				),
			},
		},
	} as never);
	assert.ok(planClipExtendTrim(still.id, 0, 3), "the source trim would have asked for a rebuild");

	const result = (await editorEditClip({ op: "trim", clipId: still.id, outPoint: 3 })) as Record<string, unknown>;
	assert.equal(result.ok, true);
	assert.equal(result.needsExtend, undefined);
	assert.equal(s().getClip(still.id)?.duration, 3);
});

test("the tool descriptions say how trim reads an image and how to add sound in an .mp4", () => {
	const tool = (name: string) => {
		const found = editorTools.find((t) => t.name === name);
		assert.ok(found, name);
		return found;
	};
	const editClip = tool("editor_edit_clip");
	assert.match(
		editClip.description,
		/for those and for images, trim's inPoint\/outPoint are read as the clip's timeline in and out/,
	);
	const props = (editClip.inputSchema as { properties: Record<string, { description?: string }> }).properties;
	assert.match(props.inPoint.description ?? "", /timeline in on an image/);
	assert.match(props.outPoint.description ?? "", /timeline out on an image/);
	assert.match(tool("editor_add_media").description, /An audio-only \.mp4 is kind:"audio"/);
});

test("the MCP's source trims move a fade-out with the new end, in one undo step", async () => {
	load([{ clips: [{ asset: { type: "video", src: "https://cdn.test/take.mp4" }, start: 0, length: 4 }] }]);
	const video = clipAt(0);
	s().updateClipKeyframes(video.id, [
		{ id: "kf-entry-opacity-0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
		{ id: "kf-entry-opacity-1", time: 0.5, property: "opacity", value: 1, easing: "ease-out" },
		{ id: "kf-exit-opacity-0", time: 3.5, property: "opacity", value: 1, easing: "ease-in" },
		{ id: "kf-exit-opacity-1", time: 4, property: "opacity", value: 0, easing: "ease-in" },
	] as never);
	const keyTimes = () =>
		Object.fromEntries((s().getClip(video.id)?.keyframes ?? []).map((k) => [k.id, k.time]));

	// A shorter out point: the fade-out used to stay at 3.5..4 on a 3 s clip,
	// so the clip never faded.
	await new Promise((r) => setTimeout(r, 2));
	await editorEditClip({ op: "trim", clipId: video.id, outPoint: 3 });
	assert.equal(s().getClip(video.id)?.duration, 3);
	assert.deepEqual(keyTimes(), {
		"kf-entry-opacity-0": 0,
		"kf-entry-opacity-1": 0.5,
		"kf-exit-opacity-0": 2.5,
		"kf-exit-opacity-1": 3,
	});
	await editorHistory({ op: "undo" });
	assert.equal(s().getClip(video.id)?.duration, 4);
	assert.equal(keyTimes()["kf-exit-opacity-1"], 4, "one undo puts the fade back with the length");

	// Trim to the playhead from the start: the fade-in stays at the new start,
	// the fade-out at the end.
	await new Promise((r) => setTimeout(r, 2));
	await editorEditClip({ op: "trimToPlayhead", clipId: video.id, time: 1, trimStart: true });
	const clip = s().getClip(video.id);
	assert.equal(clip?.startTime, 1);
	assert.equal(clip?.duration, 3);
	assert.equal(keyTimes()["kf-entry-opacity-1"], 0.5);
	assert.equal(keyTimes()["kf-exit-opacity-0"], 2.5);
	assert.equal(keyTimes()["kf-exit-opacity-1"], 3);
	await editorHistory({ op: "undo" });
	assert.equal(s().getClip(video.id)?.startTime, 0);
	assert.equal(s().getClip(video.id)?.duration, 4);
	assert.equal(keyTimes()["kf-exit-opacity-1"], 4);
});

// ── trim handles and redo of an add ─────────────────────────────────────────

test("a trim handle drag is one undo step, length, place, points and fade-out together; redo makes it again", async () => {
	load([{ clips: [{ asset: { type: "video", src: "https://cdn.test/handle.mp4", trim: 1 }, start: 2, length: 5 }] }]);
	const video = clipAt(2);
	s().updateClipKeyframes(video.id, [
		{ id: "kf-entry-opacity-0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
		{ id: "kf-entry-opacity-1", time: 0.5, property: "opacity", value: 1, easing: "ease-out" },
		{ id: "kf-exit-opacity-0", time: 4.5, property: "opacity", value: 1, easing: "ease-in" },
		{ id: "kf-exit-opacity-1", time: 5, property: "opacity", value: 0, easing: "ease-in" },
	] as never);
	const geometry = () => {
		const c = s().getClip(video.id);
		return { startTime: c?.startTime, duration: c?.duration, inPoint: c?.inPoint, outPoint: c?.outPoint };
	};
	const keyTimes = () =>
		Object.fromEntries((s().getClip(video.id)?.keyframes ?? []).map((k) => [k.id, k.time]));
	const original = { geometry: geometry(), keys: keyTimes() };

	/** What the timeline's handle does on each mouse move (Timeline.handleTrimClip): no history. */
	const dragTo = (edge: "left" | "right", time: number) => {
		const clip = s().getClip(video.id);
		assert.ok(clip);
		const duration = edge === "left" ? clip.startTime + clip.duration - time : time - clip.startTime;
		useProjectStore.setState((state) => ({
			project: {
				...state.project,
				timeline: {
					...state.project.timeline,
					tracks: state.project.timeline.tracks.map((t) => ({
						...t,
						clips: t.clips.map((c) =>
							c.id === video.id
								? {
										...c,
										...(edge === "left" ? { startTime: time } : {}),
										duration,
										keyframes: c.keyframes.map((k) =>
											k.id.startsWith("kf-exit-") ? { ...k, time: duration + (k.time - c.duration) } : k,
										),
									}
								: c,
						),
					})),
				},
			},
		}));
	};
	const drag = async (edge: "left" | "right", moves: number[]) => {
		const before = s().getClip(video.id);
		assert.ok(before);
		for (const time of moves) dragTo(edge, time);
		await new Promise((r) => setTimeout(r, 2));
		return recordHandleTrim(useProjectStore, before);
	};

	// The end handle, dragged in over several moves: one step, not one per move.
	assert.equal(await drag("right", [6.5, 6, 5]), true);
	const shortened = { geometry: geometry(), keys: keyTimes() };
	assert.deepEqual(shortened.geometry, { startTime: 2, duration: 3, inPoint: 1, outPoint: 4 });
	assert.equal(shortened.keys["kf-exit-opacity-0"], 2.5);
	assert.equal(shortened.keys["kf-exit-opacity-1"], 3, "the fade-out ends at the new end");

	const undone = (await editorHistory({ op: "undo" })) as { applied: string[] };
	assert.deepEqual(undone.applied, ["Trim clip"]);
	assert.deepEqual({ geometry: geometry(), keys: keyTimes() }, original, "one undo puts back the length and the fade");
	await editorHistory({ op: "redo" });
	assert.deepEqual({ geometry: geometry(), keys: keyTimes() }, shortened, "redo makes the same trim");
	await editorHistory({ op: "undo" });
	assert.deepEqual({ geometry: geometry(), keys: keyTimes() }, original);

	// The start handle moves the start and keeps the end; the clip keeps its
	// source in point, as the handle always has.
	assert.equal(await drag("left", [2.5, 3, 4]), true);
	assert.deepEqual(geometry(), { startTime: 4, duration: 3, inPoint: 1, outPoint: 4 });
	assert.equal(keyTimes()["kf-exit-opacity-1"], 3);
	assert.equal(keyTimes()["kf-entry-opacity-1"], 0.5, "the fade-in stays at the start");
	await editorHistory({ op: "undo" });
	assert.deepEqual({ geometry: geometry(), keys: keyTimes() }, original);

	// Dragged out past the end, then back to where it started: nothing to record.
	assert.equal(await drag("right", [7.5, 8, 7]), false);
	assert.deepEqual({ geometry: geometry(), keys: keyTimes() }, original);

	// A drag that lengthens is undone the same way.
	assert.equal(await drag("right", [7.5, 8]), true);
	assert.equal(geometry().duration, 6);
	assert.equal(keyTimes()["kf-exit-opacity-1"], 6);
	await editorHistory({ op: "undo" });
	assert.deepEqual({ geometry: geometry(), keys: keyTimes() }, original);

	// The step before the drags is still there, under them: the fades.
	const fadesUndone = (await editorHistory({ op: "undo" })) as { applied: string[] };
	assert.notDeepEqual(fadesUndone.applied, ["Trim clip"]);
});

test("a title's handle trim is its own undo step, even on a title just added", async () => {
	load([]);
	const p = s().project;
	useProjectStore.setState({
		project: {
			...p,
			timeline: {
				...p.timeline,
				tracks: [
					{ id: "titles", type: "text", name: "Text 1", clips: [], locked: false, hidden: false, muted: false, solo: false, transitions: [] },
				],
			},
		},
		clipUndoStack: [],
		clipRedoStack: [],
	} as never);
	const title = s().createTextClip("titles", 0, "Hello", 5);
	assert.ok(title, "a title to trim");
	// Its fade-out, set as it is added, belongs to the add.
	s().updateTextClipKeyframes(title.id, [
		{ id: "kf-exit-opacity-0", time: 4, property: "opacity", value: 1, easing: "ease-in" },
		{ id: "kf-exit-opacity-1", time: 5, property: "opacity", value: 0, easing: "ease-in" },
	] as never);
	commitPendingClipHistory();
	const timing = () => {
		const t = readEngineClipTiming(title.id);
		return { startTime: t?.startTime, duration: t?.duration, exits: t?.keyframes.map((k) => k.time) };
	};
	const original = timing();
	assert.deepEqual(original, { startTime: 0, duration: 5, exits: [4, 5] });

	// What the handle does on each mouse move (Timeline.handleTrimTextClip), then the drop.
	const before = readEngineClipTiming(title.id);
	assert.ok(before);
	for (const duration of [4.5, 4, 3]) {
		writeEngineClipTiming(title.id, {
			duration,
			keyframes: before.keyframes.map((k) => ({ ...k, time: k.time + duration - before.duration })),
		});
	}
	assert.equal(recordEngineHandleTrim(useProjectStore, title.id, before), true);
	const trimmed = timing();
	assert.deepEqual(trimmed, { startTime: 0, duration: 3, exits: [2, 3] });

	// One undo gives back the length and the fade; it does not delete the title.
	await editorHistory({ op: "undo" });
	assert.deepEqual(timing(), original, "the trim is undone and the title is still there");
	await editorHistory({ op: "redo" });
	assert.deepEqual(timing(), trimmed, "redo makes the same trim");
	await editorHistory({ op: "undo" });
	assert.deepEqual(timing(), original);
	// The add is the step under it.
	await editorHistory({ op: "undo" });
	assert.equal(s().getTextClip(title.id), undefined, "the next undo takes the title away");
});

test("an added clip comes back from undo and redo as it was added; one undo takes the whole add", async () => {
	load([]);
	served.set("https://cdn.test/redo-still.png", { type: "image/png", bytes: 1500 });
	served.set("https://cdn.test/redo-a.png", { type: "image/png", bytes: 1500 });
	served.set("https://cdn.test/redo-b.png", { type: "image/png", bytes: 1500 });
	served.set("https://cdn.test/redo-take.mp4", { type: "video/mp4", bytes: 4000 });
	decodes.set("redo-take.mp4", { hasVideo: true, hasAudio: true, duration: 8, width: 1280, height: 720, channels: 2 });
	/** Every clip on the timeline, whole, so any field the redo loses shows. */
	const clips = () => JSON.parse(JSON.stringify(allClips()));
	const srcOf = (mediaId: unknown) => s().getMediaItem(String(mediaId))?.originalUrl;
	/** Steps on both undo stacks: an add's undo has to take all it added. */
	const undoCount = async () => ((await editorHistory({ op: "list" })) as { undoCount: number }).undoCount;
	let stepsBefore = await undoCount();

	// One still, placed, sized and faded: the add, its length and its fades.
	const still = (await editorAddMedia({
		kind: "image",
		src: "https://cdn.test/redo-still.png",
		name: "redo-still",
		start: 1,
		duration: 2.5,
		fadeIn: 0.5,
		fadeOut: 0.75,
		x: 0.25,
		scale: 0.5,
	})) as Record<string, unknown>;
	const added = clips();
	assert.equal(added.length, 1);
	assert.equal(added[0].duration, 2.5, "the asked length, not the add's 5 s default");
	assert.ok(added[0].keyframes.some((k: { id: string }) => k.id.startsWith("kf-exit-")));

	const undone = (await editorHistory({ op: "undo" })) as { applied: string[]; undoCount: number };
	assert.deepEqual(undone.applied, ["Add image"]);
	assert.deepEqual(allClips(), [], "one undo takes the clip");
	assert.equal(undone.undoCount, stepsBefore, "and the import, the track, the length and the fades with it");
	assert.equal(s().project.mediaLibrary.items.length, 0);

	await editorHistory({ op: "redo" });
	assert.deepEqual(clips(), added, "the same clip: id, place, length, fades and transform");
	assert.equal(srcOf(still.mediaId), "https://cdn.test/redo-still.png");
	assert.deepEqual(
		saved().map((c) => [c.asset.src, c.start, c.length]),
		[["https://cdn.test/redo-still.png", 1, 2.5]],
		"a save after the redo still has the file",
	);
	// A second walk, where a drifting id shows.
	await editorHistory({ op: "undo" });
	await editorHistory({ op: "redo" });
	assert.deepEqual(clips(), added);

	// Footage with a trim: the source window comes back too.
	load([]);
	await editorAddMedia({
		kind: "video",
		src: "https://cdn.test/redo-take.mp4",
		name: "redo-take",
		start: 0,
		duration: 3,
		trimStart: 2,
		fadeOut: 1,
	});
	const take = clips();
	assert.deepEqual([take[0].inPoint, take[0].outPoint, take[0].duration], [2, 5, 3]);
	await editorHistory({ op: "undo" });
	assert.deepEqual(allClips(), []);
	await editorHistory({ op: "redo" });
	assert.deepEqual(clips(), take);

	// A batch: one undo takes every clip, a redo brings each back as it was.
	load([]);
	stepsBefore = await undoCount();
	const batch = (await editorAddMedia({
		items: [
			{ kind: "image", src: "https://cdn.test/redo-a.png", start: 0, duration: 2, fadeIn: 0.3 },
			{ kind: "image", src: "https://cdn.test/redo-b.png", start: 2, duration: 3, fadeOut: 0.4 },
		],
	})) as { added: Array<{ clipId: string; mediaId: string }> };
	assert.equal(batch.added.length, 2);
	const both = clips();
	assert.deepEqual(both.map((c: { duration: number }) => c.duration), [2, 3]);
	const batchUndone = (await editorHistory({ op: "undo" })) as { applied: string[]; undoCount: number };
	assert.deepEqual(batchUndone.applied, ["Add 2 clips"]);
	assert.deepEqual(allClips(), [], "one undo takes both clips");
	assert.equal(batchUndone.undoCount, stepsBefore);
	await editorHistory({ op: "redo" });
	assert.deepEqual(clips(), both, "both clips, as they were added");
	assert.deepEqual(
		batch.added.map((a) => srcOf(a.mediaId)),
		["https://cdn.test/redo-a.png", "https://cdn.test/redo-b.png"],
	);
});

// ── files from this computer ────────────────────────────────────────────────

type UploadBlob = (blob: Blob, filename: string, contentType: string) => Promise<string>;
const HIGHLEVEL = { id: "ghl-loc", type: "ghl", label: "HighLevel", enabled: true, locationId: "loc" };
const tab = globalThis as unknown as Record<string, unknown>;

/** A signed-in person's tab, saving imports to HighLevel through the host's upload bridge. */
async function signedInTab(uploadBlob: UploadBlob, body: () => Promise<void>) {
	const hadWindow = "window" in tab;
	tab.window = globalThis;
	tab.__mediaEditorUploadBlob = uploadBlob;
	// The host publishes the account library's URL; rows are posted there.
	tab.__mediaEditorCloudSources = { projectMediaUrl: "/api/library/media" };
	setEditorSessionMode("account");
	useProjectMediaStore.setState({
		currentFolderId: null,
		storageDestinations: [HIGHLEVEL],
	} as never);
	notes.length = 0;
	posted.length = 0;
	try {
		await body();
	} finally {
		setEditorSessionMode("account");
		delete tab.__mediaEditorUploadBlob;
		delete tab.__mediaEditorCloudSources;
		await new Promise((r) => setTimeout(r, 0));
		if (!hadWindow) delete tab.window;
	}
}

async function until(check: () => boolean, what: string) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 5));
	}
}

const srcs = () => saved().map((c) => c.asset.src);

test("a file put on the timeline from this computer is uploaded, and a save waits for it and keeps it", async () => {
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const uploads: string[] = [];
	await signedInTab(
		async (_blob, filename) => {
			uploads.push(filename);
			await gate;
			return `https://cdn.test/uploaded/${filename}`;
		},
		async () => {
			load([{ clips: [{ asset: { type: "video", src: "https://cdn.test/take.mp4" }, start: 0, length: 4 }] }]);
			const trackId = s().project.timeline.tracks[0].id;
			// The track "+" Upload: import, then a clip on that track.
			const file = new File([new Uint8Array(900)], "broll.mp4", { type: "video/mp4" });
			const item = await importLocalFile(file);
			assert.ok(item);
			await s().addClip(trackId, item.id, 4);
			await until(() => uploads.length === 1, "the upload");
			assert.deepEqual(uploads, ["broll.mp4"]);
			assert.ok(noteTitles().includes("Uploading broll.mp4…"), "the upload is shown while it runs");

			// What a save wrote until now: the clip with no src, a placeholder on reload.
			assert.deepEqual(srcs(), ["https://cdn.test/take.mp4", undefined]);
			assert.deepEqual(
				mediaOnlyInThisBrowser().map((m) => [m.name, m.reason]),
				[["broll.mp4", "uploading"]],
			);

			// The Save button: waits for the upload, then the template has the file.
			const settling = settleLocalMediaForSave({ wait: true, retry: true, warnEveryTime: true });
			release();
			assert.deepEqual(await settling, []);
			assert.deepEqual(srcs(), ["https://cdn.test/take.mp4", "https://cdn.test/uploaded/broll.mp4"]);
			assert.equal(s().getMediaItem(item.id)?.blob?.size, file.size, "it still plays from this tab's copy");
			assert.ok(!noteTitles().some((t) => t.startsWith("Uploading")), "the progress toast is gone");
			assert.ok(noteTitles().includes("Uploaded broll.mp4"));
			assert.ok(!noteTitles().some((t) => t.includes("not in the saved template")), "nothing to warn of");
			const row = posted.find((r) => r.name === "broll.mp4");
			assert.equal(row?.url, "https://cdn.test/uploaded/broll.mp4", "it is in Project media too");
			assert.equal(row?.media_type, "video");

			// An undo of the clip and the import, then their redo, bring the item
			// back as it was imported, without the URL; the next save puts it back.
			await editorHistory({ op: "undo" });
			await editorHistory({ op: "undo" });
			await editorHistory({ op: "redo" });
			await editorHistory({ op: "redo" });
			assert.equal(s().getMediaItem(item.id)?.originalUrl, undefined);
			assert.deepEqual(srcs(), ["https://cdn.test/take.mp4", undefined]);
			assert.deepEqual(await settleLocalMediaForSave({ wait: false, retry: false, warnEveryTime: false }), []);
			assert.deepEqual(srcs(), ["https://cdn.test/take.mp4", "https://cdn.test/uploaded/broll.mp4"]);
		},
	);
});

test("an audio lane takes the sound of an .mp4 and refuses a file with none; the library row says audio", async () => {
	decodes.set("memo.mp4", { hasVideo: false, hasAudio: true, duration: 3, width: 0, height: 0, channels: 1 });
	decodes.set("capture.mp4", { hasVideo: true, hasAudio: false, duration: 5, width: 1280, height: 720, channels: 0 });
	await signedInTab(
		async (_blob, filename) => `https://cdn.test/uploaded/${filename}`,
		async () => {
			load([]);
			const ids = () => s().project.mediaLibrary.items.map((m) => m.id);
			const before = ids();
			// An audio lane's "+" Upload. A drop on the lane imports without the
			// check and puts a file the lane cannot hold on a row that can
			// (test/media-drop.test.ts).
			const silent = await importLocalFile(
				new File([new Uint8Array(700)], "capture.mp4", { type: "video/mp4" }),
				{ audioLane: true },
			);
			assert.equal(silent, null);
			assert.deepEqual(ids(), before, "the refused file does not stay in the library");
			assert.ok(noteTitles().includes("No sound in this file"));
			const memo = await importLocalFile(new File([new Uint8Array(800)], "memo.mp4", { type: "video/mp4" }), {
				audioLane: true,
			});
			assert.equal(memo?.type, "audio");
			await until(() => posted.some((r) => r.name === "memo.mp4"), "the library row");
			const row = posted.find((r) => r.name === "memo.mp4");
			assert.equal(row?.media_type, "audio", "labelled by the decode, though its MIME type says video");
			assert.equal(row?.mime_type, "video/mp4");
		},
	);

	// Every timeline entry point for a file from this computer goes through it.
	const lane = read("packages/actioneditor-editor/editor/timeline/TrackLane.tsx");
	assert.match(lane, /importLocalFile\(file\);\s*if \(newItem\) \{\s*const placed = await placeMediaOnLane\(track\.id, newItem\.id/);
	const timeline = read("packages/actioneditor-editor/editor/Timeline.tsx");
	const drop = timeline.slice(timeline.indexOf("// External OS file drop"));
	assert.ok(drop.indexOf("importLocalFile(file)") > 0);
	assert.ok(drop.indexOf("importLocalFile(file)") < drop.indexOf("addClipToNewTrack(newItem.id"));
	for (const [path, text] of [
		["TrackLane.tsx", lane],
		["Timeline.tsx", drop.slice(0, drop.indexOf("addClipToNewTrack(newItem.id"))],
	]) {
		assert.ok(!text.includes("await importMedia(file)"), `${path} no longer imports without uploading`);
	}
});

test("a failed upload is said, the clip keeps its local copy, autosave names it once, and a person's save retries it", async () => {
	let offline = true;
	await signedInTab(
		async (_blob, filename) => {
			if (offline) throw new Error("offline");
			return `https://cdn.test/uploaded/${filename}`;
		},
		async () => {
			load([]);
			// A drop on the empty part of the timeline: a new track.
			const file = new File([new Uint8Array(600)], "intro.mp4", { type: "video/mp4" });
			const item = await importLocalFile(file);
			assert.ok(item);
			await s().addClipToNewTrack(item.id, 0);
			await until(() => noteTitles().includes("intro.mp4 was not uploaded"), "the failure toast");
			assert.match(notes.find((n) => n.title === "intro.mp4 was not uploaded")?.message ?? "", /plays in this tab/);
			assert.ok(!noteTitles().some((t) => t.startsWith("Uploading")), "the progress toast is gone");
			assert.equal(s().getMediaItem(item.id)?.blob?.size, file.size, "it still plays from this tab's copy");
			assert.equal(s().getMediaItem(item.id)?.originalUrl, undefined);

			// Autosave: no wait, no retry, and each file is named once.
			notes.length = 0;
			const auto = await settleLocalMediaForSave({ wait: false, retry: false, warnEveryTime: false });
			assert.deepEqual(
				auto.map((m) => [m.name, m.reason]),
				[["intro.mp4", "failed"]],
			);
			assert.deepEqual(noteTitles(), ["1 file is not in the saved template"]);
			assert.match(notes[0].message ?? "", /will be missing it\. Not uploaded: “intro\.mp4”/);
			await settleLocalMediaForSave({ wait: false, retry: false, warnEveryTime: false });
			assert.equal(notes.length, 1, "autosave does not repeat itself");

			// The person saves with the connection back: retried, and the template has it.
			offline = false;
			assert.deepEqual(await settleLocalMediaForSave({ wait: true, retry: true, warnEveryTime: true }), []);
			assert.ok(srcs().includes("https://cdn.test/uploaded/intro.mp4"));
		},
	);
});

test("with every cloud destination off the file stays here and each save says so; a guest is told nothing", async () => {
	const uploads: string[] = [];
	await signedInTab(
		async (_blob, filename) => {
			uploads.push(filename);
			return `https://cdn.test/uploaded/${filename}`;
		},
		async () => {
			useProjectMediaStore.setState({ storageDestinations: [{ ...THIS_COMPUTER_DESTINATION, enabled: true }] });
			load([]);
			const item = await importLocalFile(new File([new Uint8Array(500)], "local-only.mp4", { type: "video/mp4" }));
			assert.ok(item);
			await s().addClipToNewTrack(item.id, 0);
			await new Promise((r) => setTimeout(r, KEPT_LOCAL_NOTICE_DELAY_MS + 50));
			assert.ok(noteTitles().includes("local-only.mp4 is only in this browser"), "said when it is added");
			assert.deepEqual(uploads, []);

			notes.length = 0;
			const left = await settleLocalMediaForSave({ wait: true, retry: true, warnEveryTime: true });
			assert.deepEqual(
				left.map((m) => m.reason),
				["kept-local"],
			);
			assert.match(notes[0]?.message ?? "", /Every storage destination is off, so “local-only\.mp4” stayed/);
			await settleLocalMediaForSave({ wait: true, retry: true, warnEveryTime: true });
			assert.equal(notes.length, 2, "each save a person asks for says it again");

			// A destination turned on: the next save uploads it.
			useProjectMediaStore.setState({ storageDestinations: [HIGHLEVEL] } as never);
			assert.deepEqual(await settleLocalMediaForSave({ wait: true, retry: true, warnEveryTime: true }), []);
			assert.deepEqual(uploads, ["local-only.mp4"]);
			assert.ok(srcs().includes("https://cdn.test/uploaded/local-only.mp4"));

			// A guest keeps today's local behaviour: nothing uploaded, nothing said.
			setEditorSessionMode("guest");
			useProjectMediaStore.setState({ storageDestinations: [{ ...THIS_COMPUTER_DESTINATION, enabled: true }] });
			notes.length = 0;
			uploads.length = 0;
			const guest = await importLocalFile(new File([new Uint8Array(400)], "guest.mp4", { type: "video/mp4" }));
			assert.ok(guest);
			await s().addClipToNewTrack(guest.id, 10);
			await new Promise((r) => setTimeout(r, KEPT_LOCAL_NOTICE_DELAY_MS + 50));
			assert.deepEqual(await settleLocalMediaForSave({ wait: true, retry: true, warnEveryTime: true }), []);
			assert.deepEqual(uploads, []);
			assert.deepEqual(noteTitles(), []);
		},
	);
});

test("Replace on an audio clip refuses a file with no sound, and an audio-only .mp4 is labelled audio", async () => {
	decodes.set("memo.mp4", { hasVideo: false, hasAudio: true, duration: 3, width: 0, height: 0, channels: 1 });
	decodes.set("capture.mp4", { hasVideo: true, hasAudio: false, duration: 5, width: 1280, height: 720, channels: 0 });
	const uploads: string[] = [];
	const shownWhileUploading: string[] = [];
	await signedInTab(
		async (_blob, filename) => {
			uploads.push(filename);
			shownWhileUploading.push(...noteTitles());
			return `https://cdn.test/uploaded/${filename}`;
		},
		async () => {
			load([{ clips: [{ asset: { type: "audio", src: "https://cdn.test/music.mp3" }, start: 0, length: 6 }] }]);
			const music = clipAt(0);
			const refused = await replaceMediaWithFile(
				music.mediaId,
				new File([new Uint8Array(900)], "capture.mp4", { type: "video/mp4" }),
			);
			assert.equal(refused.success, false);
			assert.equal(refused.error?.code, "INCOMPATIBLE_TYPE");
			assert.match(refused.error?.message ?? "", /capture\.mp4 has no sound/);
			assert.deepEqual(uploads, [], "nothing is uploaded for a refused file");
			assert.equal(s().getMediaItem(music.mediaId)?.originalUrl, "https://cdn.test/music.mp3");

			const done = await replaceMediaWithFile(
				music.mediaId,
				new File([new Uint8Array(950)], "memo.mp4", { type: "video/mp4" }),
			);
			assert.equal(done.success, true);
			assert.deepEqual(uploads, ["memo.mp4"]);
			assert.ok(shownWhileUploading.includes("Uploading memo.mp4…"), "the upload is shown while it runs");
			assert.ok(!noteTitles().includes("Uploading memo.mp4…"));
			assert.equal(posted.find((r) => r.name === "memo.mp4")?.media_type, "audio");
			assert.deepEqual(srcs(), ["https://cdn.test/uploaded/memo.mp4"]);
		},
	);
});

test("a file dropped on the preview goes onto a new track; anywhere else it is refused, not opened in the tab", async () => {
	const listeners = new Map<string, (e: unknown) => void>();
	const hadWindow = "window" in tab;
	const previous = tab.window;
	tab.window = {
		addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
		removeEventListener: (type: string) => listeners.delete(type),
		__mediaEditorUploadBlob: async (_blob: Blob, filename: string) => `https://cdn.test/uploaded/${filename}`,
	};
	setEditorSessionMode("account");
	useProjectMediaStore.setState({ storageDestinations: [HIGHLEVEL] } as never);
	try {
		load([]);
		const stop = watchStrayFileDrops(() => 2);
		const file = new File([new Uint8Array(300)], "dropped.mp4", { type: "video/mp4" });
		const event = (target: unknown, prevented = false) => {
			const e = {
				defaultPrevented: prevented,
				target,
				dataTransfer: { types: ["Files"], files: [file], dropEffect: "" },
				preventDefault() {
					e.defaultPrevented = true;
				},
			};
			return e;
		};
		const preview = { closest: (selector: string) => (selector === '[data-tour="preview"]' ? {} : null) };
		const panel = { closest: () => null };

		// Over a panel: refused, and the tab does not open the file.
		const overPanel = event(panel);
		listeners.get("dragover")?.(overPanel);
		assert.equal(overPanel.defaultPrevented, true);
		assert.equal(overPanel.dataTransfer.dropEffect, "none");
		const onPanel = event(panel);
		listeners.get("drop")?.(onPanel);
		assert.equal(onPanel.defaultPrevented, true, "no navigation to the file");

		// Over the preview: onto a new track at the playhead, and uploaded.
		const overPreview = event(preview);
		listeners.get("dragover")?.(overPreview);
		assert.equal(overPreview.dataTransfer.dropEffect, "copy");
		listeners.get("drop")?.(event(preview));
		await until(() => allClips().length === 1, "the dropped clip");
		assert.equal(allClips()[0].startTime, 2);
		await until(() => srcs()[0] === "https://cdn.test/uploaded/dropped.mp4", "its upload");

		// A zone that took the drop, and a file input, are left to it.
		listeners.get("drop")?.(event(preview, true));
		const input = event({ tagName: "INPUT", type: "file" });
		listeners.get("dragover")?.(input);
		assert.equal(input.defaultPrevented, false);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(allClips().length, 1);
		stop();
		assert.equal(listeners.size, 0);
	} finally {
		await new Promise((r) => setTimeout(r, 0));
		if (hadWindow) tab.window = previous;
		else delete tab.window;
	}
	assert.match(
		read("packages/actioneditor-editor/editor/Timeline.tsx"),
		/watchStrayFileDrops\(\(\) => useTimelineStore\.getState\(\)\.playheadPosition\)/,
	);
	assert.ok(readSource("packages/actioneditor-editor/editor/Preview.tsx").includes('data-tour="preview"'));
});

test("a file pulled from Project media or HighLevel is saved by its URL; a shared link's file is uploaded instead", async () => {
	load([]);
	const imported = await s().importMedia(new File([new Uint8Array(321)], "from-row.mp4", { type: "video/mp4" }));
	const id = String(imported.actionId);
	await s().addClipToNewTrack(id, 0);
	assert.deepEqual(srcs(), [undefined], "the bytes alone saved as a placeholder");
	adoptMediaUrl(id, "https://assets.cdn.test/row/from-row.mp4");
	assert.deepEqual(srcs(), ["https://assets.cdn.test/row/from-row.mp4"]);
	assert.equal(isExpiringLink("https://actioneditor.com/api/share-links/file/abc"), true);
	assert.equal(isExpiringLink("https://storage.googleapis.com/msgsndr/loc/media/x.mp4"), false);

	const assets = read("packages/actioneditor-editor/editor/inspector/ProjectAssetsSections.tsx");
	assert.ok(assets.includes("adoptMediaUrl(imported.actionId, rowUrl)"));
	// The Cloud Sources import, shared with a Sources row dropped on the timeline.
	assert.ok(assets.includes("const imported = await importCloudFile(url, name, mimeType, {"));
	const cloud = read("packages/actioneditor-editor/services/source-timeline-add.ts");
	// The rule every add from an address follows (keepFetchedMedia): the link, unless it expires.
	assert.ok(cloud.includes("const kept = keepFetchedMedia(imported.actionId, file, url, deps);"));
	assert.ok(cloud.includes('if (!deps.isExpiring(url)) {\n\t\tdeps.adoptUrl(mediaId, url);\n\t\treturn "link";\n\t}'));
	assert.ok(cloud.includes("void (async () => deps.persistCopy(mediaId, file))().catch(() => null);"));
	assert.ok(cloud.includes("persistCopy: (mediaId, file) => persist.persistImportedMedia(mediaId, file),"));
	assert.ok(cloud.includes("isExpiring: persist.isExpiringLink,"));
	// A talking portrait's still and a library sound are uploaded as a file
	// from this computer is.
	assert.ok(
		read("packages/actioneditor-editor/editor/inspector/TalkingPortraitInspectorSection.tsx").includes(
			"await persistImportedMedia(created.id, file)",
		),
	);
	assert.ok(
		read("packages/actioneditor-editor/editor/inspector/MusicLibraryPanel.tsx").includes(
			"persistImportedMedia(importResult.actionId, file)",
		),
	);
});

test("the agent's add of a shared link's file saves its copy, after an undo and a redo too", async () => {
	const { keepAddedMediaLasting } = await import("../packages/actioneditor-editor/services/source-timeline-add");
	const uploads: string[] = [];
	await signedInTab(
		async (_blob, filename) => {
			uploads.push(filename);
			return `https://cdn.test/uploaded/${filename}`;
		},
		async () => {
			const link = "https://actioneditor.com/api/share-links/file/token-1";
			served.set(link, { type: "video/mp4", bytes: 2400 });
			const args = { kind: "video", src: link, start: 0, duration: 2, name: "harbor" };
			// editor_add_media alone keeps the address it read.
			load([]);
			await editorAddMedia({ ...args });
			assert.deepEqual(srcs(), [link]);

			// Through the rule, as they call it now.
			load([]);
			await keepAddedMediaLasting({ ...args }, (next) => editorAddMedia(next));
			assert.deepEqual(await settleLocalMediaForSave({ wait: true, retry: true, warnEveryTime: true }), []);
			assert.deepEqual(uploads, ["harbor.mp4"]);
			assert.deepEqual(srcs(), ["https://cdn.test/uploaded/harbor.mp4"]);
			// A redo puts back the item the add's history entry holds, which the add gave the link.
			await editorHistory({ op: "undo" });
			assert.deepEqual(srcs(), []);
			await editorHistory({ op: "redo" });
			assert.deepEqual(await settleLocalMediaForSave({ wait: true, retry: true, warnEveryTime: true }), []);
			assert.deepEqual(srcs(), ["https://cdn.test/uploaded/harbor.mp4"]);
		},
	);
});

test("every save to a template row settles the files from this computer first", () => {
	const host = read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	const save = host.slice(host.indexOf("const saveProject = useCallback"));
	const settle = save.indexOf("await settleLocalMediaForSave({");
	assert.ok(settle > 0, "the host's save settles them");
	assert.ok(settle < save.indexOf("buildProjectEdit("), "before the template is written");
	assert.match(
		save.slice(0, settle),
		/if \(savesLocally\) \{\s*await keepLocalFiles\(\);\s*\} else \{(?:(?!\n\t\t\t\})[\s\S])*$/,
		"not for a guest or a template on this device",
	);
	assert.match(
		save,
		/const personAsked =\s*opts\?\.rethrow !== true \|\| !!opts\?\.callerReports \|\| !!opts\?\.resolvingConflict;/,
	);
	const automation = read("lib/editor/automation.ts");
	const agent = automation.slice(automation.indexOf("export async function saveProjectAsTemplate"));
	const agentSettle = agent.indexOf("await settleLocalMediaForSave({");
	assert.ok(agentSettle > 0, "an agent's save settles them");
	assert.ok(agentSettle < agent.indexOf("await writeProjectAsTemplate("), "before it writes");
	assert.ok(agentSettle < agent.indexOf("const project = useProjectStore.getState().project;"));
});
