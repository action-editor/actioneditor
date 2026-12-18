/**
 * A Lottie clip named by a media id draws after a save and an open.
 *
 * A clip draws its own document first, then the library item its `mediaId`
 * names, then its `url` (packages/actioneditor-editor/editor/preview/lottie-renderer.ts).
 * A save dropped the document of any clip with a media id or a URL
 * (lib/editor/ext-sync.ts withoutRedundantLottieJson, since 117085168,
 * 2026-09-13), on the idea that either brings it back. A media id does not: no
 * library item holds a Lottie (an import takes video, sound, pictures and 3D
 * models), so after an open the id names nothing and the clip drew nothing. A
 * `blob:` URL dies with the tab the same way. The agent's editor_add_lottie
 * takes a mediaId, and a motion graphic's LOTTIE value that is neither JSON nor
 * a URL is read as one (lib/template/components/graphics-recipes.ts).
 *
 * Now a save keeps the document unless the clip's URL fetches it again, and a
 * clip made from a media id or a URL that will not last reads its document when
 * it is made (lib/media/lottie-source.ts), or is not made.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { installMemoryIndexedDb, quietly } from "./helpers/memory-indexeddb";


installMemoryIndexedDb();

/** The core engines, through require as the store loads them: node's ESM loader cannot take the bundle. */
const coreModule = await import("@actioneditor/core");
const core = () => coreModule;

// biome-ignore lint/suspicious/noExplicitAny: saved edits and engine clips are read deep in the checks.
type Json = Record<string, any>;

const DOC = { v: "5.7.4", fr: 30, ip: 0, op: 45, w: 200, h: 200, nm: "dot", ddd: 0, assets: [], layers: [] };
const OTHER_DOC = { ...DOC, nm: "ring", op: 90 };
const ITEM = "media-item-lottie-1";
const ID = "lottie-reopen-project";

const EDIT = {
	timeline: {
		tracks: [
			{
				clips: [
					{
						id: "clip-v-1",
						asset: { type: "video", src: "https://cdn.test/harbor.mp4" },
						start: 0,
						length: 6,
						openreelTrack: { id: "track-v-1", name: "Video 1" },
					},
				],
			},
		],
	},
	output: { format: "mp4", size: { width: 1080, height: 1920 }, fps: 25 },
};

const ext = (edit: Json | null | undefined): Json => {
	const entry = (edit?.merge ?? []).find((m: Json) => m?.find === "__OPENREEL_EXT__");
	return entry?.replace ? JSON.parse(entry.replace) : {};
};

/** A graphics engine holding only these Lottie clips, as a save reads it. */
const lottieOnly = (clips: Json[]) => ({
	getAllShapeClips: () => [],
	getAllSVGClips: () => [],
	getAllStickerClips: () => [],
	getAllLottieClips: () => clips as never,
});

test("a save keeps a Lottie's document unless the clip's URL fetches it again", async () => {
	const { buildExtensionsFromEngines } = await import("../lib/editor/ext-sync");
	const clip = (id: string, extra: Json) => ({ id, type: "lottie", trackId: "g", startTime: 0, duration: 2, ...extra, animationJson: DOC });
	const built = buildExtensionsFromEngines({
		project: { timeline: { tracks: [] } },
		graphicsEngine: lottieOnly([
			clip("by-id", { mediaId: ITEM }),
			clip("tab-url", { url: "blob:http://localhost:3000/5d1f" }),
			clip("local-url", { url: "local://blob-7" }),
			clip("inline", {}),
			clip("remote", { url: "https://cdn.test/dot.json" }),
			clip("site-path", { url: "/lottie/dot.json" }),
			clip("id-and-remote", { mediaId: ITEM, url: "https://cdn.test/dot.json" }),
		]),
	});
	const saved = Object.fromEntries((built.lottieClips ?? []).map((c) => [c.id, c as Json]));
	for (const id of ["by-id", "tab-url", "local-url", "inline"]) {
		assert.deepEqual(saved[id].animationJson, DOC, `${id}: the document is the only copy, so the save keeps it`);
	}
	for (const id of ["remote", "site-path", "id-and-remote"]) {
		assert.equal(saved[id].animationJson, undefined, `${id}: the URL fetches it again, so the save leaves it out`);
		assert.ok(saved[id].url, `${id}: and keeps the URL`);
	}
	assert.equal(saved["by-id"].mediaId, ITEM, "the media id is kept as it was");
});

test("a new clip reads its document from what names it, and is not made when nothing does", async () => {
	const { lottieSourceForNewClip } = await import("../lib/media/lottie-source");
	const reads: string[] = [];
	const read = async (url: string) => {
		reads.push(url);
		if (url === "https://cdn.test/item.json" || url.startsWith("blob:")) return OTHER_DOC;
		if (url === "https://cdn.test/not-lottie.json") return { hello: "world" };
		throw new Error("404");
	};
	const items: Record<string, Json> = {
		bytes: { blob: new Blob([JSON.stringify(DOC)], { type: "application/json" }) },
		remote: { originalUrl: "https://cdn.test/item.json" },
		picture: { blob: new Blob(["\x89PNG"], { type: "image/png" }), originalUrl: "https://cdn.test/still.png" },
		other: { originalUrl: "https://cdn.test/not-lottie.json" },
	};
	const get = (id: string) => items[id];

	assert.deepEqual(await lottieSourceForNewClip({ animationJson: DOC }, get, read), { animationJson: DOC }, "an inline document as it is");
	assert.deepEqual(
		await lottieSourceForNewClip({ url: "https://cdn.test/dot.json" }, get, read),
		{ url: "https://cdn.test/dot.json" },
		"a URL that lasts is fetched when the clip is drawn, not now",
	);
	assert.deepEqual(reads, []);

	assert.deepEqual(
		await lottieSourceForNewClip({ mediaId: "bytes" }, get, read),
		{ mediaId: "bytes", animationJson: DOC },
		"an item's bytes become the clip's own document",
	);
	assert.deepEqual(
		await lottieSourceForNewClip({ mediaId: "remote" }, get, read),
		{ mediaId: "remote", url: "https://cdn.test/item.json", animationJson: OTHER_DOC },
		"an item at a lasting address: the address becomes the clip's URL",
	);
	assert.deepEqual(
		await lottieSourceForNewClip({ url: "blob:http://localhost:3000/77" }, get, read),
		{ url: "blob:http://localhost:3000/77", animationJson: OTHER_DOC },
		"a URL that dies with the tab is read now",
	);
	for (const mediaId of ["names-nothing", "picture", "other"]) {
		assert.equal(await lottieSourceForNewClip({ mediaId }, get, read), null, `${mediaId}: no Lottie document, no clip`);
	}
});

test("a Lottie made from a media id opens drawing after a save", async () => {
	const { shotstackToOpenReel, openReelToShotstack } = await import("../lib/template/converter");
	const { reconstructTemplateGraphics } = await import("../lib/editor/reconstruct-template-graphics");
	const { syncExtensionsIntoProject } = await import("../lib/editor/ext-sync");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { graphicsEngine } = core();

	await quietly(async () => {
		// ── The session: footage, and a library item whose bytes are a Lottie. ──
		const session = shotstackToOpenReel(EDIT as never, { projectId: ID }) as unknown as Json;
		session.mediaLibrary.items.push({
			id: ITEM,
			name: "dot.json",
			type: "image",
			fileHandle: null,
			blob: new Blob([JSON.stringify(OTHER_DOC)], { type: "application/json" }),
			metadata: { duration: 0, width: 0, height: 0, frameRate: 0, codec: "", sampleRate: 0, channels: 0, fileSize: 1 },
			thumbnailUrl: null,
			waveformData: null,
		});
		useProjectStore.getState().loadProject(session as never);
		const store = useProjectStore.getState();

		// The agent's editor_add_lottie with an id and the document; then with an id alone.
		const both = await store.createLottieClip({ mediaId: "agent-named-id", animationJson: DOC as never, startTime: 0 });
		const byId = await store.createLottieClip({ mediaId: ITEM, startTime: 2 });
		assert.ok(both && byId, "both clips are made");
		assert.equal(graphicsEngine.getAllLottieClips().length, 2);

		// ── The editor's save: the blob from the live engine, then the edit. ──
		const project = useProjectStore.getState().project as unknown as Json;
		const toSave = { ...project, _shotstack: { ...project._shotstack, merge: [...(project._shotstack?.merge ?? [])] } };
		syncExtensionsIntoProject(toSave as never, { graphicsEngine: graphicsEngine as never });
		const edit = openReelToShotstack(toSave as never) as unknown as Json;
		const saved = Object.fromEntries((ext(edit).lottieClips ?? []).map((c: Json) => [c.id, c]));
		assert.deepEqual(saved[both?.id ?? ""]?.animationJson, DOC, "the row holds the first clip's document");
		assert.deepEqual(saved[byId?.id ?? ""]?.animationJson, OTHER_DOC, "and the second's");

		// ── Something else, then the template again. ──
		useProjectStore.getState().loadProject(shotstackToOpenReel({ timeline: { tracks: [] } } as never, { projectId: "blank" }) as never);
		assert.equal(graphicsEngine.getAllLottieClips().length, 0);
		const reopened = shotstackToOpenReel(edit as never, { projectId: ID }) as unknown as Json;
		await reconstructTemplateGraphics(reopened as never);
		useProjectStore.getState().loadProject(reopened as never);

		assert.equal(useProjectStore.getState().getMediaItem(ITEM), undefined, "after the open the id names nothing");
		const back = Object.fromEntries(graphicsEngine.getAllLottieClips().map((c) => [c.id, c as unknown as Json]));
		assert.deepEqual(back[both?.id ?? ""]?.animationJson, DOC, "the first clip has its document to draw");
		assert.deepEqual(back[byId?.id ?? ""]?.animationJson, OTHER_DOC, "and the second");
		assert.equal(back[byId?.id ?? ""]?.startTime, 2);
		assert.equal(byId?.duration, 3, "the second takes the document's own length, read when it was made");

		assert.equal(
			await useProjectStore.getState().createLottieClip({ mediaId: "names-nothing" }),
			null,
			"an id that names no Lottie makes no clip, rather than one that draws nothing",
		);
		assert.equal(graphicsEngine.getAllLottieClips().length, 2);
	});
});
