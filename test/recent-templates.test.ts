/**
 * The auto-save's copy of a project put back in the editor (Recent Templates, for a project saved nowhere
 * else). It is JSON, where a file is `{}`, and a template opened again names its file by the id it was
 * stored under, not by its item's: the copy could not be put back at all. And its saves are its own: they
 * went over the template that was open. The real stores and engines; only the browser's databases are stood
 * in for.
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { StorageEngine } from "../packages/actioneditor-core/src/storage/storage-engine";
import { autoSaveManager } from "../packages/actioneditor-editor/services/auto-save";
import { saveTargetMismatch } from "../packages/actioneditor-editor/services/project-template-binding";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { useShotstackMetadataStore } from "../packages/actioneditor-editor/stores/shotstack-metadata-store";

const files = new Map<string, { id: string; projectId: string; blob: Blob }>();
const engine = StorageEngine.prototype as unknown as Record<string, unknown>;
engine.loadMedia = async (id: string) => files.get(id) ?? null;
engine.getMediaByProject = async (projectId: string) => [...files.values()].filter((f) => f.projectId === projectId);

const s = () => useProjectStore.getState();
const picture = (over: object) => ({
	name: "photo.png",
	type: "image",
	fileHandle: null,
	blob: new Blob(["in the tab"]),
	metadata: { duration: 0, width: 800, height: 600, frameRate: 0, codec: "", sampleRate: 0, channels: 0, fileSize: 10 },
	thumbnailUrl: "blob:gone-with-the-tab",
	waveformData: null,
	...over,
});

/** The auto-save's copy of a project with this library, put back while another template is open. */
async function putBack(items: object[], shotstack?: object): Promise<void> {
	s().createNewProject("The one before", { width: 1920, height: 1080, frameRate: 30 });
	const project = { ...s().project, id: "local_before", mediaLibrary: { items }, _shotstack: shotstack };
	const copy = JSON.stringify(project);
	s().createNewProject("The one open");
	autoSaveManager.recover = async () => JSON.parse(copy);
	assert.equal(await s().recoverFromAutoSave("a-copy"), true);
}

beforeEach(() => {
	files.clear();
	(globalThis as Record<string, unknown>).window = globalThis;
	delete (globalThis as Record<string, unknown>).__mediaEditorLocalTemplate;
});

test("a file is found under the id it was stored with, whichever project it was stored for", async () => {
	files.set("first", { id: "first", projectId: "local_before", blob: new Blob(["the first file"]) });
	files.set("other", { id: "other", projectId: "local_another", blob: new Blob(["a file of This computer"]) });
	await putBack([
		picture({ id: "after-a-reload", originalUrl: "local://first" }),
		picture({ id: "other" }),
	]);
	const [a, b] = s().project.mediaLibrary.items;
	assert.equal(await a.blob?.text(), "the first file");
	assert.equal(await b.blob?.text(), "a file of This computer");
});

test("a file that is not in this browser is missing, not an empty object in its place", async () => {
	await putBack([picture({ id: "web", originalUrl: "https://example.com/photo.png" })]);
	assert.equal(s().project.mediaLibrary.items[0].blob, null);
});

test("its saves go to its own template, with its own merge fields", async () => {
	useShotstackMetadataStore.getState().setMetadata({ merge: [{ find: "NAME", replace: "of the one open" }] } as never);
	const adopted: unknown[] = [];
	(globalThis as Record<string, unknown>).__mediaEditorLocalTemplate = {
		id: () => "local_open",
		adopt: (meta: unknown) => adopted.push(meta),
	};
	await putBack([], { merge: [{ find: "NAME", replace: "its own" }] });
	assert.deepEqual(saveTargetMismatch("local_before", "local_open"), ["local_before"]);
	assert.deepEqual(adopted, [{ id: "local_before", name: "The one before" }]);
	const merge = useShotstackMetadataStore.getState().getMetadata().merge as Array<{ find: string; replace: string }>;
	assert.equal(merge.find((m) => m.find === "NAME")?.replace, "its own");
});
