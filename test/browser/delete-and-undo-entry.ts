/**
 * Browser bundle entry for deleting clips and taking it back, on the real
 * store, engines and undo stacks: a clip changed and deleted straight after
 * (inside the 600 ms an edit waits before it becomes an undo step), a clip
 * changed some time after it was added, and editor_edit_clip over several
 * clips at once.
 */
import { type Clip, sceneEngine, type Track } from "@actioneditor/core";
import { waitForEditorReady } from "../../lib/editor/automation";
import { countdownClipKind } from "../../packages/actioneditor-editor/plugins/builtin/countdown";
import { editorEditClip } from "../../packages/actioneditor-editor/services/mcp-editor-ops";
import { commitPendingClipHistory, useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";

const store = () => useProjectStore.getState();
const moment = (ms = 8) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than the 600 ms in which a change to a new clip is still part of adding it. */
const WHILE = 650;

export type Kind = "title" | "shape" | "drawing" | "sticker" | "lottie" | "countdown" | "video" | "caption" | "scene";

function clip(id: string, trackId: string, startTime: number, duration: number): Clip {
	return {
		id,
		mediaId: `media-${id}`,
		trackId,
		startTime,
		duration,
		inPoint: 0,
		outPoint: duration,
		effects: [],
		audioEffects: [],
		transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
		volume: 1,
		keyframes: [],
	} as Clip;
}

function track(id: string, type: Track["type"], clips: Clip[] = [], extra: Partial<Track> = {}): Track {
	return { id, type, name: id, clips, transitions: [], locked: false, hidden: false, muted: false, solo: false, ...extra } as Track;
}

/** Three video clips end to end, a sound, a locked row, a captions row and an empty row each for titles and graphics. */
async function open() {
	await waitForEditorReady();
	store().createNewProject("delete and undo", { width: 1080, height: 1920, frameRate: 30 });
	const { project } = store();
	const media = (id: string, type: "video" | "audio") => ({
		id: `media-${id}`,
		name: `${id}.${type === "video" ? "mp4" : "mp3"}`,
		type,
		metadata: { width: 1920, height: 1080, duration: 60, frameRate: 30 },
		blob: null,
		fileHandle: null,
	});
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: {
				...project.mediaLibrary,
				items: [media("one", "video"), media("two", "video"), media("three", "video"), media("song", "audio"), media("kept", "video")] as never,
			},
			timeline: {
				...project.timeline,
				duration: 12,
				tracks: [
					track("titles", "text"),
					track("graphics", "graphics"),
					track("captions", "captions"),
					track("main", "video", [clip("one", "main", 0, 4), clip("two", "main", 4, 4), clip("three", "main", 8, 4)]),
					track("music", "audio", [clip("song", "music", 0, 12)]),
					track("locked", "video", [clip("kept", "locked", 0, 2)], { locked: true }),
				],
			},
		},
	});
}

/**
 * A clip of this kind at second 1 (the video clip is the project's second): one that was there when the
 * project was opened, with no steps behind it, or (`fresh`) one just added, its creation the last step.
 */
async function add(kind: Kind, fresh = false): Promise<string> {
	let id = "";
	if (kind === "title") id = store().createTextClip("titles", 1, "Winter sale", 2)?.id ?? "";
	else if (kind === "shape") id = store().createShapeClip("graphics", 1, "rectangle", 2)?.id ?? "";
	else if (kind === "drawing") id = store().importSVG('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>', "graphics", 1, 2)?.id ?? "";
	else if (kind === "sticker") {
		id =
			store().createStickerClip({
				...clip("sticker-1", "graphics", 1, 2),
				type: "sticker",
				imageUrl: "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==",
			} as never)?.id ?? "";
	} else if (kind === "lottie") {
		id = (await store().createLottieClip({ animationJson: { v: "5.7.0", fr: 30, ip: 0, op: 60, w: 100, h: 100, layers: [] }, startTime: 1, duration: 2, trackId: "graphics" }))?.id ?? "";
	} else if (kind === "countdown") {
		id = (await store().createPluginClip({ kind: countdownClipKind.kind, startTime: 1, duration: 2, trackId: "graphics" }))?.id ?? "";
	} else if (kind === "caption") {
		id = "caption-1";
		await store().addSubtitle({ id, text: "Hello there", startTime: 1, endTime: 3 } as never);
	} else if (kind === "scene") {
		id = (await store().addScene3DTrack())?.id ?? "";
	} else id = "two";
	if (!id) throw new Error(`no ${kind} was made`);
	await moment(fresh ? WHILE : undefined);
	commitPendingClipHistory();
	if (fresh) return id;
	store().actionHistory.clear();
	useProjectStore.setState({ clipUndoStack: [], clipRedoStack: [] });
	await moment();
	return id;
}

/** Where a clip is: its start, or for the video clip (whose start is a timeline action) how far it was pushed sideways. Null when it is gone. */
function place(kind: Kind, id: string): number | null {
	if (kind === "video") return store().getClip(id)?.transform.position.x ?? null;
	if (kind === "caption") return store().project.timeline.subtitles.find((s) => s.id === id)?.startTime ?? null;
	if (kind === "scene") return sceneEngine.getSceneClip(id)?.startTime ?? null;
	const found = store().getTextClip(id) ?? store().getShapeClip(id) ?? store().getSVGClip(id) ?? store().getStickerClip(id) ?? store().getLottieClip(id) ?? store().getPluginClip(id);
	return found?.startTime ?? null;
}

/** Move it to `to`, the kind of edit that waits before it becomes an undo step. */
function move(kind: Kind, id: string, to: number) {
	if (kind === "video") store().updateClipTransform(id, { position: { x: to, y: 0 } });
	else if (kind === "caption") store().updateSubtitle(id, { startTime: to, endTime: to + 2 });
	else if (kind === "scene") store().updateSceneClip(id, { startTime: to });
	else store().updateEngineClipTiming(id, { startTime: to });
}

async function remove(kind: Kind, id: string) {
	if (kind === "title") store().deleteTextClip(id);
	else if (kind === "shape") store().deleteShapeClip(id);
	else if (kind === "drawing") store().deleteSVGClip(id);
	else if (kind === "sticker") store().deleteStickerClip(id);
	else if (kind === "lottie") store().deleteLottieClip(id);
	else if (kind === "countdown") store().deletePluginClip(id);
	else if (kind === "caption") store().removeSubtitle(id);
	else if (kind === "scene") store().deleteSceneClip(id);
	else await store().removeClip(id);
}

/** Moved to 5, taken away at once by `how`, then two steps back and two forward: where the clip is after each. */
async function movedThenGone(kind: Kind, how: (id: string) => unknown = (id) => remove(kind, id), fresh = false) {
	await open();
	const id = await add(kind, fresh);
	const at: Array<number | null> = [place(kind, id)];
	move(kind, id, 5);
	await moment();
	await how(id);
	at.push(place(kind, id));
	for (const step of [store().undo, store().undo, store().redo, store().redo]) {
		await moment();
		await step();
		at.push(place(kind, id));
	}
	return at;
}

/**
 * Do this in this order, then take every step back and do every one again: where the title is (null: not
 * there) and how many clips the video row has, after all of it and after each step.
 */
async function backAndForth(doing: Array<"title" | "move" | "clip" | "wait">) {
	await open();
	let id = "";
	const now = () => ({ title: place("title", id), clips: store().project.timeline.tracks.find((t) => t.id === "main")?.clips.length });
	for (const what of doing) {
		if (what === "title") id = store().createTextClip("titles", 1, "Winter sale", 2)?.id ?? "";
		else if (what === "move") move("title", id, 5);
		else if (what === "clip") await store().addClip("main", "media-two", 20);
		else await moment(WHILE);
		await moment();
	}
	const done = now();
	const back: Array<ReturnType<typeof now>> = [];
	while (back.length < 9 && (await store().undo()).success) back.push(now());
	const forth: Array<ReturnType<typeof now>> = [];
	while (forth.length < 9 && (await store().redo()).success) forth.push(now());
	return { done, back, forth };
}

const HOW: Record<string, (id: string) => unknown> = {
	rippleDelete: (id) => store().rippleDeleteClip(id),
	removeTrack: () => store().removeTrack("main"),
	removeCaptions: (id) => store().removeSubtitles([id]),
	tool: (id) => editorEditClip({ op: "delete", clipId: id }),
};

/** The timeline, a list a row: each clip and title with its start, in the order they play. */
function rows() {
	const titles = store().getAllTextClips();
	return Object.fromEntries(
		store().project.timeline.tracks.map((t) => [
			t.id,
			[...t.clips, ...titles.filter((c) => c.trackId === t.id)]
				.sort((a, b) => a.startTime - b.startTime || a.id.localeCompare(b.id))
				.map((c) => `${c.id}@${Math.round(c.startTime * 100) / 100}`),
		]),
	);
}

/** Every video and sound clip's volume. */
const volumes = () => Object.fromEntries(store().project.timeline.tracks.flatMap((t) => t.clips.map((c) => [c.id, c.volume])));

/** Run the tool: the timeline before, after, one undo later and one redo after that. "title-1" stands for the first title made. */
async function edit(args: Record<string, unknown>, options: { titles?: number } = {}) {
	await open();
	const titles: string[] = [];
	for (let i = 0; i < (options.titles ?? 0); i++) titles.push(await add("title"));
	const real = (value: unknown): unknown => (Array.isArray(value) ? value.map(real) : typeof value === "string" ? value.replace(/^title-(\d)$/, (_, n) => titles[Number(n) - 1]) : value);
	const before = rows();
	let result: unknown = null;
	let error = "";
	try {
		result = await editorEditClip(Object.fromEntries(Object.entries(args).map(([key, value]) => [key, real(value)])));
	} catch (err) {
		error = err instanceof Error ? err.message : String(err);
	}
	const after = rows();
	const loud = volumes();
	await moment();
	await store().undo();
	const undone = rows();
	const loudUndone = volumes();
	await moment();
	await store().redo();
	return { before, after, undone, redone: rows(), result, error, titles, volumes: loud, volumesUndone: loudUndone };
}

declare global {
	interface Window {
		__deleteTest: {
			movedThenGone: (kind: Kind, how?: string, fresh?: boolean) => Promise<Array<number | null>>;
			backAndForth: typeof backAndForth;
			edit: typeof edit;
		};
	}
}

window.__deleteTest = { movedThenGone: (kind, how, fresh) => movedThenGone(kind, how ? HOW[how] : undefined, fresh), backAndForth, edit };
