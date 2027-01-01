/**
 * A guest's library media that no clip uses is kept as a This computer file
 * (packages/actioneditor-editor/services/guest-library-keep.ts): what is kept, that
 * nothing is kept or copied twice, that a save lists it and an open puts it
 * back, and that the sweep and a removal from This computer free the right
 * blobs. The stores are the real modules over an IndexedDB held in memory.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { MediaMetadata } from "@actioneditor/core";
import { failWrites, installMemoryIndexedDb, quietly } from "./helpers/memory-indexeddb";
import { readSource } from "./helpers/read-source";


const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

installMemoryIndexedDb();

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

/**
 * Waits for work the store starts and does not await (a blob delete after a media delete), up to
 * 5 s. A fixed wait fails when the machine is busy; this returns as soon as `done` says so.
 */
async function until(done: () => Promise<boolean>): Promise<void> {
	for (let i = 0; i < 250 && !(await done()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

const META = { duration: 2, width: 64, height: 64, frameRate: 30, codec: "h264", sampleRate: 0, channels: 0 };

interface TestItem {
	id: string;
	name: string;
	type: string;
	blob: Blob | null;
	metadata: Partial<MediaMetadata> | null;
	originalUrl?: string;
	isPlaceholder?: boolean;
	isPending?: boolean;
	generationError?: boolean;
}

/** A library item as the editor holds one after an import: its bytes on it, the tab's blob: URL. */
function item(id: string, body: string, extra: Partial<TestItem> = {}): TestItem {
	const blob = new Blob([body], { type: "video/mp4" });
	return {
		id,
		name: `${id}.mp4`,
		type: "video",
		blob,
		metadata: { ...META, fileSize: blob.size },
		originalUrl: `blob:http://localhost/${id}`,
		...extra,
	};
}

const project = (id: string, items: unknown[], clipMediaIds: string[] = []) => ({
	id,
	mediaLibrary: { items: items as never[] },
	timeline: { tracks: [{ clips: clipMediaIds.map((mediaId) => ({ mediaId })) }] },
});

const keepModule = () => import("../packages/actioneditor-editor/services/guest-library-keep");
const sources = () => import("../packages/actioneditor-editor/services/local-sources");
const media = () => import("../packages/actioneditor-editor/services/media-storage");
const projects = () => import("../packages/actioneditor-editor/services/local-projects");

async function storeBlob(projectId: string, id: string, body: string) {
	const { saveMediaBlob } = await media();
	const blob = new Blob([body], { type: "video/mp4" });
	await saveMediaBlob(projectId, id, blob, { ...META, fileSize: blob.size });
}

// ── The rule ─────────────────────────────────────────────────────────────

test("what is kept: library items no clip uses, by id or by blob, with their bytes in hand", async () => {
	const { libraryOnlyItems } = await keepModule();
	const items = [
		item("used", "a"),
		item("same-blob", "a", { originalUrl: "local://used" }),
		item("loose", "b"),
		item("placeholder", "c", { isPlaceholder: true }),
		item("pending", "d", { isPending: true }),
		item("failed", "e", { generationError: true }),
		item("no-bytes", "f", { blob: null }),
		item("empty", "", {}),
		{ ...item("model", "g"), type: "model", name: "chair.glb", blob: new Blob(["glb"], { type: "model/gltf-binary" }) },
	];
	const tracks = [{ clips: [{ mediaId: "used" }] }];
	assert.deepEqual(
		libraryOnlyItems(items, tracks).map((i) => i.id),
		["loose", "model"],
		"a clip's item and one on the same blob stay with the project; placeholders, runs and empty items are not files; a 3D model no object uses is kept like any other file",
	);
	assert.deepEqual(
		libraryOnlyItems(items, tracks, ["model"]).map((i) => i.id),
		["loose"],
		"a model a 3D object uses stays with the project, as a clip's item does",
	);
	assert.deepEqual(libraryOnlyItems(items, []).map((i) => i.id), ["used", "same-blob", "loose", "model"]);
});

test("no duplicates: a file kept for the blob, one it came from, or one of the same name and size is not kept again", async () => {
	const { planLibraryKeep, fileForItem, keptFileFor } = await keepModule();
	const a = item("a", "aaaa");
	const fromFile = item("b", "bbbb");
	const sameName = item("c", "cccc");
	const plain = item("d", "dddd");
	const files = [
		{ id: "f1", name: "x.mp4", size: 99, mediaIds: [], mediaBlobId: "a" },
		{ id: "f2", name: "other.mp4", size: 1, mediaIds: ["b"], mediaBlobId: null },
		{ id: "f3", name: "c.mp4", size: 4, mediaIds: [], mediaBlobId: null },
	];
	assert.equal(fileForItem(a, files)?.id, "f1", "by the blob it is");
	assert.equal(fileForItem(fromFile, files)?.id, "f2", "by the item made from it");
	assert.equal(fileForItem(sameName, files)?.id, "f3", "by name and size");
	assert.equal(fileForItem(plain, files), null);
	assert.equal(fileForItem({ ...item("e", ""), name: "c.mp4", metadata: null }, files), null, "a size of 0 matches no name");

	const plan = planLibraryKeep({ items: [a, fromFile, sameName, plain], tracks: [], files });
	assert.deepEqual(plan.keep.map((k) => [k.item.id, k.blobId]), [["d", "d"]]);
	assert.deepEqual(plan.present.map((i) => i.id), ["a", "b", "c"]);

	// The same file imported twice, and two items on one blob: one file each time.
	const twice = item("t2", "dddd", { name: "d.mp4" });
	const onBlob = item("t3", "zz", { originalUrl: "local://d" });
	const again = planLibraryKeep({ items: [plain, twice, onBlob], tracks: [], files: [] });
	assert.deepEqual(again.keep.map((k) => k.item.id), ["d"]);
	assert.deepEqual(again.sameAs.map((i) => i.id), ["t2", "t3"]);

	// Kept once, planned again: nothing new (what a repeated save sees).
	const afterKeep = planLibraryKeep({ items: [plain], tracks: [], files: [keptFileFor(plain, "d")] });
	assert.deepEqual(afterKeep.keep, []);
	assert.deepEqual(afterKeep.present.map((i) => i.id), ["d"]);

	// A file removed from This computer this session is not kept again.
	assert.deepEqual(planLibraryKeep({ items: [plain], tracks: [], files: [], released: new Set(["d"]) }).keep, []);
	// On a clip: not a library-only item at all.
	assert.deepEqual(planLibraryKeep({ items: [plain], tracks: [{ clips: [{ mediaId: "d" }] }], files: [] }).keep, []);
});

test("a save lists kept library items once; an open puts back only what is stored, on This computer and missing", async () => {
	const { libraryEntriesFor, restorableEntries, projectHasBlob } = await keepModule();
	const items = [item("k1", "aa"), item("k1-copy", "aa", { originalUrl: "local://k1" }), item("not-kept", "bb"), item("on-clip", "cc")];
	const tracks = [{ clips: [{ mediaId: "on-clip" }] }];
	assert.deepEqual(libraryEntriesFor(items, tracks, new Set(["k1", "on-clip"])), [{ blobId: "k1", name: "k1.mp4", type: "video" }]);

	const entries = [
		{ blobId: "by-blob", name: "one.mp4", type: "video" as const },
		{ blobId: "by-link", name: "two.png", type: "image" as const },
		{ blobId: "by-name", name: "three.wav", type: "audio" as const },
		{ blobId: "gone-file", name: "four.mp4", type: "video" as const },
		{ blobId: "gone-blob", name: "five.mp4", type: "video" as const },
		{ blobId: "in-library", name: "six.mp4", type: "video" as const },
		{ blobId: "by-blob", name: "one.mp4", type: "video" as const },
	];
	const files = [
		{ id: "1", name: "renamed.mp4", size: 5, mediaIds: [], mediaBlobId: "by-blob" },
		{ id: "2", name: "x.png", size: 5, mediaIds: ["by-link"], mediaBlobId: null },
		{ id: "3", name: "three.wav", size: 7, mediaIds: [], mediaBlobId: null },
		{ id: "4", name: "five.mp4", size: 3, mediaIds: [], mediaBlobId: "gone-blob" },
		{ id: "5", name: "six.mp4", size: 3, mediaIds: [], mediaBlobId: "in-library" },
	];
	const stored = new Map([
		["by-blob", 5],
		["by-link", 5],
		["by-name", 7],
		["gone-file", 4],
		["in-library", 3],
	]);
	const back = restorableEntries({ entries, items: [{ id: "new-id", originalUrl: "local://in-library" }], files, stored });
	assert.deepEqual(back.map((e) => e.blobId), ["by-blob", "by-link", "by-name"]);
	assert.ok(projectHasBlob([{ id: "x", originalUrl: "local://b1" }], "b1"));
	assert.ok(projectHasBlob([{ id: "b1" }], "b1"));
	assert.ok(!projectHasBlob([{ id: "b10", originalUrl: "local://b10" }], "b1"));
});

test("a saved edit names a blob only by its whole id, at any depth", async () => {
	const { editNamesBlob } = await projects();
	const edit = { timeline: { tracks: [{ clips: [{ asset: { src: "local://abc-1" } }] }] }, merge: [{ find: "X", replace: JSON.stringify({ src: "local://deep" }) }] };
	assert.ok(editNamesBlob(edit, "abc-1"));
	assert.ok(editNamesBlob(edit, "deep"), "a merge field's JSON counts");
	assert.ok(!editNamesBlob(edit, "abc"), "a longer id is another blob");
	assert.ok(!editNamesBlob(edit, ""));
	assert.ok(!editNamesBlob(null, "abc-1"));
});

test("the sweep's plan keeps a blob a This computer file is and frees the other orphans", async () => {
	const { planOrphanSweep } = await import("../packages/actioneditor-editor/services/media-orphan-sweep");
	const records = ["live", "kept", "orphan"].map((id) => ({ id, projectId: "p", blob: new Blob([id]), metadata: {} as never }));
	const plain = planOrphanSweep({ liveMediaIds: ["live"], recoverableMediaIds: [], records });
	assert.deepEqual(plain.orphanIds.sort(), ["kept", "orphan"]);
	const guarded = planOrphanSweep({ liveMediaIds: ["live", ...new Set(["kept"])], recoverableMediaIds: [], records });
	assert.deepEqual(guarded.orphanIds, ["orphan"]);
});

// ── On this device: the real stores over IndexedDB in memory ─────────────

test("a library-only import becomes one This computer file on its own blob: nothing copied, repeated saves add no rows", async () => {
	const keep = await keepModule();
	const { listLocalSourceLinks, readLocalSource, getLocalFile } = await sources();
	const { loadProjectMedia } = await media();
	const P = "local_keep000000000001";
	await storeBlob(P, "imp-1", "IMPORTED"); // what importMedia writes
	const p = project(P, [item("imp-1", "IMPORTED")]);
	const listed = await quietly(() => keep.keepLibraryForSave(p));
	assert.deepEqual(listed, [{ blobId: "imp-1", name: "imp-1.mp4", type: "video" }]);
	const files = (await listLocalSourceLinks())?.filter((f) => f.mediaBlobId === "imp-1") ?? [];
	assert.equal(files.length, 1);
	const record = await readLocalSource(files[0].id);
	assert.equal(record?.blob, undefined, "the record holds no bytes of its own");
	assert.deepEqual(record?.mediaIds, ["imp-1"]);
	assert.equal(await (await getLocalFile(files[0].id))?.text(), "IMPORTED", "This computer reads the editor's blob");
	assert.equal((await loadProjectMedia(P)).length, 1, "one copy of the bytes");

	assert.deepEqual(await quietly(() => keep.keepLibraryForSave(p)), listed);
	assert.equal(await quietly(() => keep.keepLibraryOnThisComputer(p)), 0);
	assert.equal((await listLocalSourceLinks())?.filter((f) => f.mediaBlobId === "imp-1").length, 1, "a second save adds no file");
	assert.equal((await loadProjectMedia(P)).length, 1);
});

test("bytes held only in memory wait between saves; the save writes them once and keeps the file", async () => {
	const keep = await keepModule();
	const { listLocalSourceLinks } = await sources();
	const { loadMediaBlob, loadProjectMedia } = await media();
	const P = "local_keep000000000002";
	const p = project(P, [item("mem-1", "IN MEMORY")]);
	assert.equal(await quietly(() => keep.keepLibraryOnThisComputer(p)), 1, "waits: an import may still be writing it");
	assert.equal((await listLocalSourceLinks())?.some((f) => f.mediaBlobId === "mem-1"), false);
	assert.equal(await loadMediaBlob("mem-1"), null, "nothing written between saves");
	assert.deepEqual(await quietly(() => keep.keepLibraryForSave(p)), [{ blobId: "mem-1", name: "mem-1.mp4", type: "video" }]);
	assert.equal(await (await loadMediaBlob("mem-1"))?.text(), "IN MEMORY");
	assert.equal((await loadProjectMedia(P)).length, 1);
	assert.equal((await listLocalSourceLinks())?.filter((f) => f.mediaBlobId === "mem-1").length, 1);
});

test("a full disk or a refused write is said once, plainly, and the save does not list what was not kept", async () => {
	const keep = await keepModule();
	const { listLocalSourceLinks } = await sources();
	const { loadMediaBlob } = await media();
	const { useNotificationStore } = await import("../packages/actioneditor-editor/stores/notification-store");
	const raised: Array<{ title: string; message?: string; key?: string }> = [];
	const realAdd = useNotificationStore.getState().addNotification;
	useNotificationStore.setState({
		addNotification: (n) => {
			raised.push({ title: n.title, message: n.message, key: n.key });
			return "spy";
		},
	});
	const P = "local_keep000000000009";
	const storage = Object.getOwnPropertyDescriptor(navigator, "storage");
	try {
		// No room: bytes held only in memory cannot be written, so nothing is kept.
		Object.defineProperty(navigator, "storage", { configurable: true, value: { estimate: async () => ({ usage: 0, quota: 1 }) } });
		const full = project(P, [item("full-1", "NO ROOM")]);
		assert.deepEqual(await quietly(() => keep.keepLibraryForSave(full)), [], "not listed: nothing on This computer holds it");
		assert.equal(await loadMediaBlob("full-1"), null);
		assert.equal((await listLocalSourceLinks())?.some((f) => f.mediaBlobId === "full-1"), false);
		assert.equal(raised.length, 1);
		assert.equal(raised[0].title, "Not kept on This computer");
		assert.equal(raised[0].key, "guest-library-keep", "one toast, replaced rather than stacked");
		assert.match(raised[0].message ?? "", /^full-1\.mp4 will not be in this project's library after a reload\. Not enough browser storage to keep full-1\.mp4 on This computer\./);
		await quietly(() => keep.keepLibraryForSave(full));
		assert.equal(raised.length, 1, "said once; tried again quietly at the next save");
		if (storage) Object.defineProperty(navigator, "storage", storage);
		else Reflect.deleteProperty(navigator, "storage");

		// This computer refuses the record: the bytes the import wrote stay where they are.
		await storeBlob(P, "refused-1", "REFUSED");
		const refused = project(P, [item("refused-1", "REFUSED")]);
		failWrites.add("openreel-local-sources/files");
		assert.deepEqual(await quietly(() => keep.keepLibraryForSave(refused)), []);
		failWrites.delete("openreel-local-sources/files");
		assert.equal(raised.length, 2);
		assert.equal(raised[1].message, "refused-1.mp4 will not be in this project's library after a reload. This browser did not save it.");
		assert.equal(await (await loadMediaBlob("refused-1"))?.text(), "REFUSED", "nothing was lost from the project");

		// Once there is room again, the next save keeps both and lists them.
		assert.deepEqual(
			(await quietly(() => keep.keepLibraryForSave(project(P, [item("full-1", "NO ROOM"), item("refused-1", "REFUSED")]))))?.map((e) => e.blobId),
			["full-1", "refused-1"],
		);
		assert.equal(raised.length, 2, "no toast when it works");
	} finally {
		failWrites.clear();
		if (storage) Object.defineProperty(navigator, "storage", storage);
		else Reflect.deleteProperty(navigator, "storage");
		useNotificationStore.setState({ addNotification: realAdd });
	}
});

test("an item from a file on This computer is not stored again, by its link or its name and size", async () => {
	const keep = await keepModule();
	const { addLocalFiles, linkLocalSourceMedia, listLocalSourceLinks } = await sources();
	const P = "local_keep000000000003";
	const { added } = await addLocalFiles([new File(["PNGDATA"], "beach.png", { type: "image/png" })]);
	assert.equal(added.length, 1);
	const before = (await listLocalSourceLinks())?.length ?? 0;
	const sameFile = { ...item("lib-png", "PNGDATA"), name: "beach.png", type: "image", blob: new Blob(["PNGDATA"], { type: "image/png" }) };
	await storeBlob(P, "lib-png", "PNGDATA");
	const linked = item("lib-linked", "OTHER BYTES");
	await storeBlob(P, "lib-linked", "OTHER BYTES");
	await linkLocalSourceMedia(added[0].id, "lib-linked");
	const listed = await quietly(() => keep.keepLibraryForSave(project(P, [sameFile, linked])));
	assert.deepEqual(
		listed?.map((e) => e.blobId),
		["lib-png", "lib-linked"],
		"both are on This computer, so the project lists them",
	);
	assert.equal((await listLocalSourceLinks())?.length, before, "and no file was added for either");
});

test("an open puts the listed items back on the same blobs; a file removed there leaves the project", async () => {
	const keep = await keepModule();
	const { writeLocalTemplate, readLocalTemplate, cloneLocalTemplate } = await projects();
	const { listLocalSourceLinks, deleteLocalSource } = await sources();
	const { loadMediaBlob } = await media();
	const P = "local_keep000000000004";
	await storeBlob(P, "back-1", "BACK ONE");
	await storeBlob(P, "back-2", "BACK TWO");
	const listed = await quietly(() => keep.keepLibraryForSave(project(P, [item("back-1", "BACK ONE"), item("back-2", "BACK TWO")])));
	assert.equal(listed?.length, 2);
	await writeLocalTemplate({ id: P, name: "Kept", edit: { timeline: { tracks: [] } }, library: listed });

	// A rename or another save without a list keeps the one the row has; a copy takes it along.
	await writeLocalTemplate({ id: P, name: "Kept 2", edit: { timeline: { tracks: [] } } });
	assert.deepEqual((await readLocalTemplate(P))?.library, listed);
	const copy = await cloneLocalTemplate(P);
	assert.deepEqual(copy?.library, listed);

	const back = await keep.restoreKeptLibrary([], P);
	assert.deepEqual(back.map((i) => [i.id, i.originalUrl]), [
		["back-1", "local://back-1"],
		["back-2", "local://back-2"],
	]);
	assert.equal(await (back[0] as { blob: Blob }).blob.text(), "BACK ONE");
	assert.equal((await keep.restoreKeptLibrary(back, P)).length, 2, "an item already back is not added twice");

	// The file of back-2 is removed from This computer with no editor open: its blob is freed, and the project leaves it out.
	const file2 = (await listLocalSourceLinks())?.find((f) => f.mediaBlobId === "back-2");
	assert.ok(file2);
	await quietly(() => deleteLocalSource(file2.id));
	assert.equal(await loadMediaBlob("back-2"), null, "removing the file frees its bytes");
	assert.deepEqual((await keep.restoreKeptLibrary([], P)).map((i) => i.id), ["back-1"]);
	assert.equal(await (await loadMediaBlob("back-1"))?.text(), "BACK ONE");
});

test("removing a file from This computer keeps the blob while the open project or a saved clip has it", async () => {
	const keep = await keepModule();
	const { listLocalSourceLinks, deleteLocalSource } = await sources();
	const { loadMediaBlob } = await media();
	const { writeLocalTemplate } = await projects();
	const P = "local_keep000000000005";
	await storeBlob(P, "open-1", "OPEN ONE");
	await storeBlob(P, "clip-1", "CLIP ONE");
	await storeBlob(P, "gen-1", "GEN ONE");
	const p = project(P, [item("open-1", "OPEN ONE"), item("clip-1", "CLIP ONE"), item("gen-1", "GEN ONE")]);
	await quietly(() => keep.keepLibraryForSave(p));
	const fileOf = async (blobId: string) => (await listLocalSourceLinks())?.find((f) => f.mediaBlobId === blobId);

	// The guest's editor is open on the project, its library still holding open-1.
	let state: { project: ReturnType<typeof project>; generationInProgress?: boolean } = {
		project: project(P, [item("open-1", "OPEN ONE")]),
	};
	const listeners = new Set<(s: typeof state, prev: typeof state) => void>();
	const stop = keep.watchGuestLibrary({
		getState: () => state as never,
		subscribe: (l) => {
			listeners.add(l as never);
			return () => listeners.delete(l as never);
		},
	});
	try {
		const open1 = await fileOf("open-1");
		assert.ok(open1);
		await quietly(() => deleteLocalSource(open1.id));
		assert.equal(await (await loadMediaBlob("open-1"))?.text(), "OPEN ONE", "the open library still has it");
		const saved = await quietly(() => keep.keepLibraryForSave(state.project));
		assert.deepEqual(saved, [], "but the next save does not list it");
		assert.equal(await fileOf("open-1"), undefined, "and it is not kept again this session");

		// A project saved here has a clip on clip-1.
		await writeLocalTemplate({ id: "local_keep00000000005b", name: "Uses it", edit: { timeline: { tracks: [{ clips: [{ asset: { src: "local://clip-1" } }] }] } } });
		const clip1 = await fileOf("clip-1");
		assert.ok(clip1);
		await quietly(() => deleteLocalSource(clip1.id));
		assert.equal(await (await loadMediaBlob("clip-1"))?.text(), "CLIP ONE", "a saved clip still needs it");

		// While a generation run has the store, the guest's own project is out of view: nothing is freed.
		state = { ...state, generationInProgress: true };
		const gen1 = await fileOf("gen-1");
		assert.ok(gen1);
		await quietly(() => deleteLocalSource(gen1.id));
		assert.equal(await (await loadMediaBlob("gen-1"))?.text(), "GEN ONE");
	} finally {
		stop();
	}
});

test("a guest's sweep keeps the blobs files on This computer are and frees the rest; an account's frees as before", async () => {
	const session = await import("../lib/editor/session");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { addLocalMediaBlob } = await sources();
	const { loadMediaBlob } = await media();
	const P = "local_keep000000000006";
	await storeBlob(P, "sw-kept", "KEPT");
	await storeBlob(P, "sw-orphan", "ORPHAN");
	await storeBlob(P, "sw-live", "LIVE");
	assert.ok(await addLocalMediaBlob({ mediaBlobId: "sw-kept", name: "kept.mp4", size: 4, type: "video/mp4" }));
	const base = useProjectStore.getState().project;
	const withLibrary = (id: string, items: TestItem[]) => ({
		...base,
		id,
		mediaLibrary: { ...base.mediaLibrary, items: items as never[] },
	});
	session.setEditorSessionMode("guest");
	try {
		useProjectStore.setState({ project: withLibrary(P, [item("sw-live", "LIVE")]) });
		const plan = await quietly(() => useProjectStore.getState().sweepOrphanMediaBlobs());
		assert.deepEqual(plan.orphanIds, ["sw-orphan"]);
		assert.equal(await loadMediaBlob("sw-orphan"), null);
		assert.equal(await (await loadMediaBlob("sw-kept"))?.text(), "KEPT", "the file on This computer still reads");
		assert.equal(await (await loadMediaBlob("sw-live"))?.text(), "LIVE");

		// Removed from the library, the item's blob stays while its file is on This computer.
		await storeBlob(P, "del-kept", "DEL KEPT");
		await storeBlob(P, "del-plain", "DEL PLAIN");
		assert.ok(await addLocalMediaBlob({ mediaBlobId: "del-kept", name: "dk.mp4", size: 8, type: "video/mp4" }));
		useProjectStore.setState({ project: withLibrary(P, [item("del-kept", "DEL KEPT"), item("del-plain", "DEL PLAIN")]) });
		await quietly(async () => {
			await useProjectStore.getState().deleteMedia("del-kept");
			await useProjectStore.getState().deleteMedia("del-plain");
			await until(async () => (await loadMediaBlob("del-plain")) === null);
			// del-kept's delete was asked for first, so it has been decided by now too.
			await settle();
		});
		assert.equal(useProjectStore.getState().project.mediaLibrary.items.length, 0);
		assert.equal(await (await loadMediaBlob("del-kept"))?.text(), "DEL KEPT");
		assert.equal(await loadMediaBlob("del-plain"), null);
	} finally {
		session.setEditorSessionMode("account");
	}

	// An account's template on the server: the sweep frees its orphans without asking This computer.
	const A = "tpl-account-0001";
	await storeBlob(A, "acc-orphan", "ACC");
	useProjectStore.setState({ project: withLibrary(A, []) });
	const plan = await quietly(() => useProjectStore.getState().sweepOrphanMediaBlobs());
	assert.deepEqual(plan.orphanIds, ["acc-orphan"]);
	assert.equal(await loadMediaBlob("acc-orphan"), null);
});

// ── The wiring ───────────────────────────────────────────────────────────

test("the guest editor keeps, lists and restores its library; accounts are untouched", () => {
	const host = src("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	assert.match(host, /if \(!guest\) return;\s*let stop[\s\S]*?watchGuestLibrary\(useProjectStore as never\)/, "the watch is the guest's only");
	assert.match(
		host,
		/if \(guest\) \{\s*\(orProject\.mediaLibrary[\s\S]*?await restoreKeptLibrary\(orProject\.mediaLibrary\.items, templateId\);/,
		"an open puts the kept items back",
	);
	assert.ok(host.indexOf("restoreKeptLibrary(orProject") < host.indexOf("projectStore.loadProject(opened"), "before the load, whose sweep sees them");
	assert.match(host, /const keptLibrary = guest\s*\? await keepLibraryForSave\(/, "a save keeps, for a guest only");
	assert.match(host, /\.\.\.\(keptLibrary \? \{ library: keptLibrary \} : \{\}\),/, "and lists them with the row");
	assert.ok(
		host.indexOf("await keepLocalFiles();") > 0 && host.indexOf("await keepLocalFiles();") < host.indexOf("await keepLibraryForSave("),
		"after the save wrote its blobs",
	);

	const automation = src("lib/editor/automation.ts");
	assert.match(automation, /const library = await keepLibraryForSave\(project, \{\s*generating: useProjectStore\.getState\(\)\.generationInProgress,/);
	assert.match(automation, /\.\.\.\(library \? \{ library \} : \{\}\),/);
	const loader = src("lib/ai-director/load-template-into-store.ts");
	assert.match(loader, /const localOnly = !getEditorHost\(\)\.storage\.account;[\s\S]*?if \(device && localOnly\) \{[\s\S]*?restoreKeptLibrary\(project\.mediaLibrary\.items, templateId\)/);

	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.match(
		store,
		/if \(getEditorHost\(\)\.storage\.account && !isLocalTemplateId\(projectId\)\) return unsaved;/,
		"an account's template reads only the changes that are not saved yet",
	);
	assert.match(
		store,
		/if \(!kept\) \{\s*console\.warn\("\[ProjectStore\] orphan sweep skipped: the files on This computer or the projects on this device could not be read/,
	);
	assert.match(store, /liveMediaIds: \[\.\.\.liveMediaIds, \.\.\.kept\]/);
	assert.match(store, /kept === null \|\| kept\.has\(mediaId\) \? undefined : deleteMediaBlob\(mediaId\)/);

	const local = src("packages/actioneditor-editor/services/local-sources.ts");
	const del = local.slice(local.indexOf("export async function deleteLocalSource"), local.indexOf("export interface LocalSourceLink"));
	assert.match(del, /if \(deleted && removed\) \{[\s\S]*?releaseLocalSourceFile\(linkOf\(removed\)\)/, "freed only once the file is gone");
	assert.match(local, /if \(row\.mediaBlobId\) \{\s*const blob = await loadMediaBlob\(row\.mediaBlobId\)/);

	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /str\(args\.provider\) === "Local" \? str\(args\.sourceFileId\) : ""[\s\S]{0,200}!getEditorHost\(\)\.storage\.account[\s\S]{0,120}linkLocalSourceMedia\(localFileId, mediaId\)/);

	const keepSrc = src("packages/actioneditor-editor/services/guest-library-keep.ts");
	assert.doesNotMatch(
		keepSrc,
		/from "[^"]*stores\/project-store"|import\("[^"]*stores\/project-store"\)/,
		"the store is handed in, so a bundle with the keep does not take the store along",
	);
	assert.doesNotMatch(keepSrc, /fetch\(|\/api\//, "nothing is sent anywhere");
});
