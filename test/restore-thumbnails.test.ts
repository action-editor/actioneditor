import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	itemsMissingThumbnails,
	watchMissingThumbnails,
	withThumbnails,
} from "../packages/actioneditor-editor/services/restore-thumbnails";
import { readSource } from "./helpers/read-source";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

type Item = {
	id: string;
	type: string;
	blob: Blob | null;
	thumbnailUrl: string | null;
	filmstripThumbnails?: { timestamp: number; url: string }[];
	isPlaceholder?: boolean;
};

const video = (id: string, blob: Blob | null, extra: Partial<Item> = {}): Item => ({
	id,
	type: "video",
	blob,
	thumbnailUrl: null,
	...extra,
});

test("only items with a file and no thumbnails of their own are drawn", () => {
	const a = new Blob(["a"]);
	const b = new Blob(["b"]);
	const drawn = new WeakMap<Blob, { timestamp: number; dataUrl: string }[]>();
	const items = [
		video("reopened", a),
		video("no-file", null),
		video("has-thumb", new Blob(["c"]), { thumbnailUrl: "data:x" }),
		video("placeholder", new Blob(["d"]), { isPlaceholder: true }),
		{ ...video("audio", new Blob(["e"])), type: "audio" },
		{ ...video("image", b), type: "image" },
	];
	assert.deepEqual(
		itemsMissingThumbnails(items, drawn).map((i) => i.id),
		["reopened", "image"],
	);
	// A file that gave no pictures is not tried again. One that gave some is no reason to leave an item without them.
	drawn.set(a, []);
	assert.deepEqual(itemsMissingThumbnails(items, drawn).map((i) => i.id), ["image"]);
	drawn.set(a, [{ timestamp: 0, dataUrl: "data:a" }]);
	assert.deepEqual(itemsMissingThumbnails(items, drawn).map((i) => i.id), ["reopened", "image"]);
});

test("drawn thumbnails go on the item only while it still has the file they were drawn from", () => {
	const blob = new Blob(["a"]);
	const thumbs = [
		{ timestamp: 0, dataUrl: "data:0" },
		{ timestamp: 1, dataUrl: "data:1" },
	];
	const out = withThumbnails([video("v", blob)], blob, thumbs);
	assert.equal(out?.[0].thumbnailUrl, "data:0");
	assert.deepEqual(out?.[0].filmstripThumbnails, [
		{ timestamp: 0, url: "data:0" },
		{ timestamp: 1, url: "data:1" },
	]);
	assert.equal(withThumbnails([video("v", new Blob(["other"]))], blob, thumbs), null);
	assert.equal(withThumbnails([video("v", blob, { thumbnailUrl: "data:own" })], blob, thumbs), null);
	assert.equal(withThumbnails([video("v", blob)], blob, []), null);
	// The same file, in a project that was put in the place of the first.
	assert.equal(withThumbnails([video("other-id", blob)], blob, thumbs)?.[0].thumbnailUrl, "data:0");
});

const projectStore = (...items: Item[]) => {
	let state = { project: { modifiedAt: 1, mediaLibrary: { items } } };
	const listeners = new Set<(s: typeof state) => void>();
	return {
		getState: () => state,
		setState: (patch: { project: never }) => {
			state = { ...state, ...(patch as { project: typeof state.project }) };
			for (const l of listeners) l(state);
		},
		subscribe: (l: (s: typeof state) => void) => {
			listeners.add(l);
			return () => listeners.delete(l);
		},
		load: (...next: Item[]) => {
			state = { project: { ...state.project, mediaLibrary: { items: next } } };
			for (const l of listeners) l(state);
		},
		pictures: () => state.project.mediaLibrary.items.map((item) => item.thumbnailUrl),
	};
};

test("the watcher draws a file present at load and one that lands later, each once, and leaves modifiedAt alone", async () => {
	const atLoad = new Blob(["load"]);
	const later = new Blob(["later"]);
	const store = projectStore(video("a", atLoad), video("b", null));
	const drawn: Blob[] = [];
	const stop = watchMissingThumbnails(store, async (blob) => {
		drawn.push(blob);
		return [{ timestamp: 0, dataUrl: `data:${drawn.length}` }];
	});
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(drawn, [atLoad]);
	assert.deepEqual(store.pictures(), ["data:1", null]);

	// A background download hands item b its file.
	store.load(store.getState().project.mediaLibrary.items[0], video("b", later));
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(drawn, [atLoad, later]);
	assert.deepEqual(store.pictures(), ["data:1", "data:2"]);
	assert.equal(store.getState().project.modifiedAt, 1);
	stop();
});

test("a project put in the place of another shows the pictures of the files it has in common, none drawn twice", async () => {
	const seen = new Blob(["seen"]);
	const broken = new Blob(["broken"]);
	const slow = new Blob(["slow"]);
	const store = projectStore(video("a", seen), video("b", broken), video("c", slow));
	const drawn: Blob[] = [];
	let finish = () => {};
	const stop = watchMissingThumbnails(store, async (blob) => {
		drawn.push(blob);
		if (blob === broken) throw new Error("cannot be read");
		if (blob === slow) {
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
		}
		return [{ timestamp: 0, dataUrl: `data:${blob === seen ? "seen" : "slow"}` }];
	});
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(store.pictures(), ["data:seen", null, null]);

	// What is brought back has the files that are here on items of its own, while the last file is still being drawn.
	store.load(video("a2", seen), video("b2", broken), video("c2", slow));
	finish();
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(store.pictures(), ["data:seen", null, "data:slow"]);
	assert.deepEqual(drawn, [seen, broken, slow]);
	stop();
});

test("each render of the preview composes and copies a canvas of its own, and a resize never swaps it for a display-sized one", () => {
	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	const observer = preview.slice(
		preview.indexOf("new ResizeObserver"),
		preview.indexOf("resizeObserver.observe(canvas)"),
	);
	assert.ok(observer.length > 0);
	assert.doesNotMatch(observer, /offscreenCanvasRef\.current\s*=/);
	const render = readSource("packages/actioneditor-editor/editor/preview/use-render-frame.ts");
	const direct = render.slice(render.indexOf("export function useRenderFrameDirectly("));
	assert.match(direct, /let offscreen = spareCanvasRef\.current;\s*spareCanvasRef\.current = null;/);
	assert.match(direct, /mainCtx\.drawImage\(offscreen, 0, 0\)/);
	assert.match(src("packages/actioneditor-editor/editor/EditorInterface.tsx"), /useRestoreThumbnails\(\);/);
});
