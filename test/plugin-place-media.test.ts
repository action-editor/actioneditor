/**
 * A plugin puts a file from the open project's library on the timeline:
 * `editor.call("editor_add_media", { kind, mediaId })`, the one form of that
 * tool open to plugins (packages/actioneditor-editor/services/plugins/
 * editor-tools.ts). An address, a path, a file on This computer and an id the
 * project does not have are refused, and a refused call leaves the project and
 * the undo history as they were.
 *
 * Through the real handler, the real store and the real placing code
 * (services/mcp-editor-ops.ts). Only the browser's edges are stood in for: the
 * decoder, the network and IndexedDB, as in test/media-drop.test.ts.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { DesktopBridge, DesktopPluginInfo, DesktopPlugins } from "../lib/desktop/bridge";
import { setEditorSessionMode } from "../lib/editor/session";
import { StorageEngine } from "../packages/actioneditor-core/src/storage/storage-engine";
import { getMediaBridge } from "../packages/actioneditor-editor/bridges/media-bridge";
import { editorPlaceLibraryMedia } from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { PLUGIN_LIBRARY_MEDIA_ARGS, pluginLibraryMediaArgs } from "../packages/actioneditor-editor/services/plugins/editor-tools";
import { makePluginHandlers } from "../packages/actioneditor-editor/services/plugins/handlers";
import { PluginCallFailure } from "../packages/actioneditor-editor/services/plugins/line";
import { mediaListEntries } from "../packages/actioneditor-editor/services/plugins/media";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";

const ROOT = path.resolve(import.meta.dirname, "..");
const TOOL = "editor_add_media";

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
	if (file.type.startsWith("image/")) return { hasVideo: false, hasAudio: false, duration: 0, width: 800, height: 600, channels: 0 };
	if (file.type.startsWith("audio/")) return { hasVideo: false, hasAudio: true, duration: 6, width: 0, height: 0, channels: 2 };
	return { hasVideo: true, hasAudio: true, duration: 4, width: 1280, height: 720, channels: 2 };
}
const bridge = getMediaBridge() as unknown as Record<string, unknown>;
bridge.isInitialized = () => true;
bridge.extractMetadata = async (file: File) => decoded(file);
bridge.importFile = async (file: File) => ({
	success: true,
	hasWaveform: false,
	media: { metadata: { frameRate: 30, codec: "avc1", sampleRate: 48000, ...decoded(file) }, thumbnails: [], waveformData: null },
});

/** Every request the page makes. The guest's tool list is the one file it may read; a plugin's call must add nothing. */
const requests: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
	const url = String(input);
	requests.push(url);
	if (url === "/generated/director-browser-tools.json") {
		return new Response(fs.readFileSync(path.join(ROOT, "public/generated/director-browser-tools.json"), "utf8"), { status: 200, headers: { "Content-Type": "application/json" } });
	}
	return new Response("not found", { status: 404 });
}) as typeof fetch;

/** What was asked for besides the guest's tool list, which the page reads once from its own site. */
const fetched = () => requests.filter((url) => url !== "/generated/director-browser-tools.json");

const realLog = console.log;
const realWarn = console.warn;
async function quiet<T>(fn: () => T | Promise<T>): Promise<T> {
	console.log = () => {};
	console.warn = () => {};
	try {
		return await fn();
	} finally {
		console.log = realLog;
		console.warn = realWarn;
	}
}

const s = () => useProjectStore.getState();
const clips = () => s().project.timeline.tracks.flatMap((t) => t.clips.map((c) => ({ ...c, row: t.type })));
const steps = () => s().actionHistory.getHistoryEntries().length;
/** The project as a save would see it, for "nothing changed". */
const snapshot = () => JSON.stringify({ tracks: s().project.timeline.tracks, media: s().project.mediaLibrary.items.map((m) => m.id) });

async function imported(name: string, type: string): Promise<string> {
	const before = new Set(s().project.mediaLibrary.items.map((m) => m.id));
	const res = await quiet(() => s().importMedia(new File([new Uint8Array(900)], name, { type })));
	assert.equal(res.success, true);
	const item = s().project.mediaLibrary.items.find((m) => !before.has(m.id));
	assert.ok(item);
	return item.id;
}

// ── a plugin's line into the editor ─────────────────────────────────────────

const grants = ["project.read", "project.write", "media.read", "media.import"];
const logged: string[] = [];
const handlers = makePluginHandlers({
	id: "com.example.clip-list",
	info: () => ({ id: "com.example.clip-list", name: "Clip list", version: "1.0.0", grants }) as unknown as DesktopPluginInfo,
	bridge: { version: "0.0.0", platform: "darwin" } as unknown as DesktopBridge,
	plugins: {} as unknown as DesktopPlugins,
	commands: () => [],
	setCommands: () => {},
	emit: () => {},
	log: (_level, text) => void logged.push(text),
	onClose: () => {},
	showPanel: () => {},
	hidePanel: () => {},
});
/** As the plugin's line calls it, in a page: the guest's tool list is only read where there is a `window`. */
async function call(args: Record<string, unknown>, tool = TOOL): Promise<Record<string, unknown>> {
	(globalThis as { window?: unknown }).window = globalThis;
	try {
		return await quiet(async () => (await handlers["editor.call"]?.({ tool, args })) as Record<string, unknown>);
	} finally {
		delete (globalThis as { window?: unknown }).window;
	}
}

/** The failure a call ends in: its code and its sentence. */
async function refusal(args: Record<string, unknown>): Promise<{ code: string; message: string }> {
	try {
		await call(args);
	} catch (err) {
		assert.ok(err instanceof PluginCallFailure, `not a plain refusal: ${String(err)}`);
		return { code: err.code, message: err.message };
	}
	assert.fail(`was not refused: ${JSON.stringify(args)}`);
}

let video = "";
let picture = "";
let sound = "";

test("setting up: a guest's editor with three files in its library and nothing on the timeline", async () => {
	setEditorSessionMode("guest");
	useProjectStore.setState({ editorInitialized: true } as never);
	video = await imported("take.mp4", "video/mp4");
	picture = await imported("cover.png", "image/png");
	sound = await imported("music.mp3", "audio/mpeg");
	s().actionHistory.clear();
	assert.deepEqual(clips(), []);
	// The ids a plugin holds are the ones media.list gives.
	assert.deepEqual(
		mediaListEntries(s().project.mediaLibrary.items).map((m) => [m.id, m.kind]),
		[
			[video, "video"],
			[picture, "image"],
			[sound, "audio"],
		],
	);
});

test("a file in the library goes on the timeline by its id, as one undo step named for the plugin", async () => {
	const before = steps();
	const placed = await call({ kind: "video", mediaId: video, start: 2 });
	assert.equal(placed.ok, true);
	assert.equal(placed.mediaId, video);
	assert.equal(placed.kind, "video");
	assert.equal(placed.name, "take.mp4");
	assert.equal(placed.start, 2);
	// Left out, the length is the file's.
	assert.equal(placed.duration, 4);
	const clip = clips().find((c) => c.id === placed.clipId);
	assert.ok(clip);
	assert.equal(clip.mediaId, video);
	assert.equal(clip.row, "video");
	assert.equal(clip.startTime, 2);
	assert.equal(placed.trackId, clip.trackId);

	// Several actions (the row, the clip, its time), one group, with the plugin's name.
	const made = s().actionHistory.getHistoryEntries().slice(before);
	assert.ok(made.length >= 2, "the add is more than one action");
	const groups = [...new Set(made.map((entry) => entry.groupId))];
	assert.equal(groups.length, 1);
	assert.ok(groups[0]);
	assert.equal(s().actionHistory.getGroupDescription(groups[0]), "Clip list: add media");

	// One undo takes all of it back, one redo puts it back; the file stays in the library.
	await quiet(() => s().undo());
	assert.deepEqual(clips(), []);
	assert.equal(steps(), before);
	assert.ok(s().getMediaItem(video));
	await quiet(() => s().redo());
	assert.deepEqual(clips().map((c) => [c.mediaId, c.startTime, c.duration]), [[video, 2, 4]]);
	assert.deepEqual(fetched(), [], "nothing was fetched");
});

test("the place, a part of the file and a named row are the tool's own arguments", async () => {
	const still = await call({ kind: "image", mediaId: picture, start: "1", duration: 3, x: 0.25, opacity: 0.5 });
	const image = clips().find((c) => c.id === still.clipId);
	assert.equal(image?.row, "image");
	assert.deepEqual([image?.startTime, image?.duration], [1, 3], "a number sent as text is read as the AI's is");
	assert.ok(logged.some((line) => line.startsWith(`editor.call ${TOOL}: `)), "and the repair is written in the plugin's log");

	// A range is held to the file: 4 s long, so 3 s in leaves 1 s.
	const part = await call({ kind: "video", mediaId: video, start: 10, trimStart: 3, duration: 30 });
	assert.deepEqual([part.trimStart, part.duration], [3, 1]);
	const cut = clips().find((c) => c.id === part.clipId);
	assert.deepEqual([cut?.inPoint, cut?.outPoint], [3, 4]);

	// A video's sound on an audio row, and on a row that is named.
	const first = await call({ kind: "audio", mediaId: sound, start: 0, duration: 2 });
	assert.equal(clips().find((c) => c.id === first.clipId)?.row, "audio");
	const second = await call({ kind: "audio", mediaId: video, start: 5, trackId: first.trackId });
	assert.equal(second.trackId, first.trackId);
	assert.deepEqual(fetched(), [], "nothing was fetched");
});

test("an address, a path and a file outside the project are refused, and nothing changes", async () => {
	const before = snapshot();
	const history = steps();
	const cases: Array<[Record<string, unknown>, string, string]> = [
		// An address where the tool takes one: the sentence every tool's address gets.
		[{ kind: "video", src: "https://evil.example/x.mp4" }, "refused", `${TOOL}: "src" would make the editor fetch an address. A plugin may not pass one; it adds a file with media.add.`],
		[{ kind: "video", mediaId: video, src: "/Users/someone/Movies/x.mp4" }, "refused", `${TOOL}: "src" would make the editor fetch an address. A plugin may not pass one; it adds a file with media.add.`],
		[{ kind: "video", mediaId: video, url: "https://evil.example/x.mp4" }, "refused", `${TOOL}: "url" would make the editor fetch an address. A plugin may not pass one; it adds a file with media.add.`],
		[{ kind: "video", items: [{ src: "https://evil.example/x.mp4" }] }, "refused", `${TOOL}: "items.0.src" would make the editor fetch an address. A plugin may not pass one; it adds a file with media.add.`],
		[{ kind: "video", mediaId: video, __serverOnly: true }, "refused", `${TOOL}: "__serverOnly" is one of the editor's own arguments and is not open to plugins.`],
	];
	// An address or a path where the id goes.
	const notAnId = `${TOOL}: "mediaId" is the id of a file in the open project, from media.list or media.add, not an address or a path. A plugin adds a file with media.add.`;
	for (const mediaId of ["https://evil.example/x.mp4", "http://127.0.0.1:8188/view", "//evil.example/x.mp4", "local://abc", "blob:https://app/abc", "file:///etc/passwd", "data:video/mp4;base64,AAAA", "/Users/someone/Movies/x.mp4", "C:\\Users\\someone\\x.mp4", "..\\x.mp4", "../x.mp4", "~/x.mp4", "media/x.mp4"]) {
		cases.push([{ kind: "video", mediaId }, "refused", notAnId]);
	}
	// A file that is not in the project: on This computer, in the person's storage, in a manifest.
	const closed = (key: string) => `${TOOL}: "${key}" is not open to plugins. A plugin places a file from the open project by its id: ${PLUGIN_LIBRARY_MEDIA_ARGS.join(", ")}.`;
	cases.push([{ kind: "video", provider: "Local", sourceFileId: "file-1" }, "refused", closed("provider")]);
	cases.push([{ kind: "video", mediaId: video, sourceFileId: "file-1" }, "refused", closed("sourceFileId")]);
	cases.push([{ kind: "video", mediaId: video, parts: [{ index: 0 }] }, "refused", closed("parts")]);
	cases.push([{ kind: "video", mediaId: video, items: [{ kind: "video" }] }, "refused", closed("items")]);
	cases.push([{ kind: "video", mediaId: video, name: "x" }, "refused", closed("name")]);
	// No id at all, and one that is not text.
	const needsId = `${TOOL} needs mediaId: the id of a file in the open project, from media.list or media.add.`;
	cases.push([{ kind: "video" }, "failed", needsId]);
	cases.push([{ kind: "video", mediaId: 7 }, "failed", needsId]);
	cases.push([{ kind: "video", mediaId: { id: video } }, "failed", needsId]);

	for (const [args, code, message] of cases) {
		assert.deepEqual(await refusal(args), { code, message }, JSON.stringify(args));
		assert.equal(snapshot(), before, `the project changed: ${JSON.stringify(args)}`);
		assert.equal(steps(), history, `the undo history changed: ${JSON.stringify(args)}`);
	}
	assert.deepEqual(fetched(), [], "nothing was fetched");
});

test("an id the project does not have is refused in a plain sentence, and nothing changes", async () => {
	const before = snapshot();
	const history = steps();
	const redo = s().actionHistory.getRedoEntries().length;
	const unknown = "There is no file with that id in the open project.";
	for (const mediaId of ["made-up-id", "00000000-0000-4000-8000-000000000000", `${video}x`, "x".repeat(500)]) {
		assert.deepEqual(await refusal({ kind: "video", mediaId }), { code: "failed", message: unknown }, mediaId);
	}
	// A real file with a row that is not there, or asked for as what it is not.
	assert.deepEqual(await refusal({ kind: "video", mediaId: video, trackId: "no-such-row" }), { code: "failed", message: "There is no track with that id in the open project." });
	assert.deepEqual(await refusal({ kind: "audio", mediaId: picture }), { code: "failed", message: "cover.png has no sound to put on an audio track." });
	assert.deepEqual(await refusal({ kind: "video", mediaId: sound }), { code: "failed", message: 'music.mp3 has sound but no picture: add it with kind:"audio".' });
	assert.deepEqual(await refusal({ kind: "image", mediaId: video }), { code: "failed", message: 'take.mp4 is a video: add it with kind:"video".' });
	// The schema's own words, as the AI gets them.
	assert.match((await refusal({ mediaId: video })).message, /^Invalid arguments for editor_add_media: .*kind/);
	assert.match((await refusal({ kind: "film", mediaId: video })).message, /^Invalid arguments for editor_add_media: /);

	assert.equal(snapshot(), before);
	assert.equal(steps(), history);
	assert.equal(s().actionHistory.getRedoEntries().length, redo);
	assert.deepEqual(fetched(), [], "nothing was fetched");

	// A slot waiting for a file is not a file: media.list leaves it out, and it cannot be placed.
	const project = s().project;
	useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items: [...project.mediaLibrary.items, { ...project.mediaLibrary.items[0], id: "slot-1", isPlaceholder: true }] } } } as never);
	assert.deepEqual(await refusal({ kind: "video", mediaId: "slot-1" }), { code: "failed", message: unknown });
	useProjectStore.setState({ project } as never);
});

test("without the permission, or with no project change allowed any more, the file is not placed", async () => {
	const before = snapshot();
	grants.splice(grants.indexOf("project.write"), 1);
	try {
		assert.deepEqual(await refusal({ kind: "video", mediaId: video }), { code: "refused", message: 'This plugin does not have the "project.write" permission.' });
	} finally {
		grants.push("project.write");
	}
	assert.equal(snapshot(), before);
});

test("the placing code itself: what it reads, and one undo step on its own", async () => {
	// Whatever else is in the arguments, only the id and the placement are read: no address reaches a request.
	const before = steps();
	const placed = await quiet(() => editorPlaceLibraryMedia({ mediaId: picture, src: "https://evil.example/x.png", provider: "Local", sourceFileId: "f", items: undefined, start: 20 }));
	assert.equal(placed.kind, "image");
	assert.equal(placed.duration, 5);
	assert.deepEqual(fetched(), []);
	const made = s().actionHistory.getHistoryEntries().slice(before);
	assert.equal(new Set(made.map((entry) => entry.groupId)).size, 1);
	await quiet(() => s().undo());
	assert.equal(steps(), before);
	await assert.rejects(quiet(() => editorPlaceLibraryMedia({ mediaId: "nope" })), /There is no file with that id in the open project\./);
	assert.equal(steps(), before);
});

test("the argument rule on its own: the id and the placement pass, in a fresh object", () => {
	const args = { kind: "image", mediaId: "a1b2", start: 1, duration: 2, trimStart: 0, trackId: "row-1", x: 0.5, y: 0.5, scale: 1, opacity: 1, fit: "cover", fadeIn: 0.2, fadeOut: 0.2, extra: undefined };
	const out = pluginLibraryMediaArgs(TOOL, args);
	assert.notEqual(out, args);
	assert.deepEqual(Object.keys(out).sort(), [...PLUGIN_LIBRARY_MEDIA_ARGS].sort());
	// Ids as the editor makes them.
	for (const mediaId of ["3f0e7a52-8a1c-4a0e-9d0b-0c9b4c1f2a77", "18c2f0a9d3b-5e6f7a8b", "media_1", "clip-9"]) assert.equal(pluginLibraryMediaArgs(TOOL, { mediaId }).mediaId, mediaId);
	assert.throws(() => pluginLibraryMediaArgs(TOOL, { mediaId: "a1b2", SRC: "x" }), (err: unknown) => err instanceof PluginCallFailure && err.code === "refused");
});
