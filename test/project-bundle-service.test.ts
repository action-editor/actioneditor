/**
 * A project saved as one file and opened again, through a real zip
 * (packages/actioneditor-editor/services/project-bundle.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ProjectBundleError } from "../lib/project-bundle/format";
import { exportProjectBundle, importProjectBundle, type ProjectBundleFile, type ProjectBundleStore } from "../packages/actioneditor-editor/services/project-bundle";

const edit = {
	timeline: {
		tracks: [
			{ clips: [{ asset: { type: "video", src: "local://vid1" } }, { asset: { type: "video", src: "local://vid1" } }] },
			{ clips: [{ asset: { type: "audio", src: "disk://disk_0123456789abcdef" } }, { asset: { type: "image", src: "https://cdn.example/big.png" } }] },
			{ clips: [{ asset: { type: "video", src: "disk://disk_moved00000000000" } }] },
		],
	},
};

const files: Record<string, ProjectBundleFile> = {
	"local://vid1": { blob: new Blob(["video-bytes"], { type: "video/mp4" }), name: "clip.mp4", metadata: { duration: 12, width: 640 } },
	"disk://disk_0123456789abcdef": { blob: new Blob(["music"], { type: "audio/mpeg" }), name: "music.mp3" },
	"https://cdn.example/big.png": { blob: new Blob(["x".repeat(50)], { type: "image/png" }), name: "big.png" },
};

function fakeStore() {
	const projects: Array<{ id: string; name: string; edit: Record<string, unknown> }> = [];
	const media = new Map<string, { projectId: string; text: string; type: string; name: string; metadata: unknown }>();
	let n = 0;
	const store: ProjectBundleStore = {
		newProjectId: () => "local_imported01",
		newMediaId: () => `new${++n}`,
		writeProject: async (row) => {
			projects.push(structuredClone(row));
		},
		saveMedia: async (projectId, mediaId, file) => {
			if (file.name === "music.mp3" && failMusic.on) return false;
			media.set(mediaId, { projectId, text: await file.blob.text(), type: file.blob.type, name: file.name, metadata: file.metadata });
			return true;
		},
	};
	const failMusic = { on: false };
	return { store, projects, media, failMusic };
}

test("a project is saved as one file and opened as a new project with its media", async () => {
	const out = await exportProjectBundle({ name: "Spring: sale", edit }, { source: async (src) => files[src] ?? null, maxBytes: 40, now: Date.UTC(2026, 10, 17) });
	assert.equal(out.fileName, "Spring sale.aeproject.zip");
	assert.deepEqual(out.withoutBytes.map((r) => [r.src, r.missing]), [
		["https://cdn.example/big.png", "too-large"],
		["disk://disk_moved00000000000", "unavailable"],
	]);
	assert.ok(out.blob.size > 0);

	const t = fakeStore();
	const result = await importProjectBundle(out.blob, { store: t.store });
	assert.equal(result.id, "local_imported01");
	assert.equal(result.name, "Spring: sale");
	assert.equal(result.mediaKept, 2);
	assert.deepEqual(result.withoutBytes, [
		{ src: "https://cdn.example/big.png", name: "big.png" },
		{ src: "disk://disk_moved00000000000", name: "disk_moved00000000000" },
	]);
	assert.equal(t.projects.length, 2, "written once before the media and once after");
	assert.deepEqual(t.projects[0].edit, edit);
	const saved = t.projects[1].edit as typeof edit;
	assert.equal(saved.timeline.tracks[0].clips[0].asset.src, "local://new1");
	assert.equal(saved.timeline.tracks[0].clips[1].asset.src, "local://new1");
	assert.equal(saved.timeline.tracks[1].clips[0].asset.src, "local://new2");
	assert.equal(saved.timeline.tracks[1].clips[1].asset.src, "https://cdn.example/big.png", "a file without bytes keeps its src");
	assert.equal(saved.timeline.tracks[2].clips[0].asset.src, "disk://disk_moved00000000000");
	assert.deepEqual(t.media.get("new1"), { projectId: "local_imported01", text: "video-bytes", type: "video/mp4", name: "clip.mp4", metadata: { duration: 12, width: 640 } });
	assert.equal(t.media.get("new2")?.text, "music");
});

test("a file the store could not keep leaves its src as it was", async () => {
	const out = await exportProjectBundle({ name: "P", edit }, { source: async (src) => files[src] ?? null });
	const t = fakeStore();
	t.failMusic.on = true;
	const result = await importProjectBundle(out.blob, { store: t.store });
	const saved = t.projects.at(-1)?.edit as typeof edit;
	assert.equal(saved.timeline.tracks[1].clips[0].asset.src, "disk://disk_0123456789abcdef");
	assert.ok(result.withoutBytes.some((r) => r.name === "music.mp3"));
});

test("a file that is not a project file is refused with a sentence, and nothing is written", async () => {
	const t = fakeStore();
	await assert.rejects(importProjectBundle(new Blob(["not a zip"]), { store: t.store }), /cannot be opened as a zip/);
	const { default: JSZip } = await import("jszip");
	const other = new JSZip();
	other.file("notes.txt", "hello");
	await assert.rejects(importProjectBundle(await other.generateAsync({ type: "blob" }), { store: t.store }), ProjectBundleError);
	assert.equal(t.projects.length, 0);
});
