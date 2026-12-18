/**
 * The desktop app's project library on disk (lib/desktop/node/library.ts),
 * run against a temporary folder.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DiskLibrary, folderNameFor, isLibraryId, VERSION_SPACING_MS, VERSIONS_KEPT } from "../lib/desktop/node/library";

function temp(): { root: string; lib: DiskLibrary; done(): void } {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "ae-library-"));
	return { root, lib: new DiskLibrary(root), done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const T0 = Date.UTC(2026, 10, 17, 8, 0, 0);
const MIN = 60 * 1000;

test("ids and folder names", () => {
	assert.equal(isLibraryId("local_abc123"), true);
	for (const bad of ["", "ab", "../etc", "a/b_cdef", "local_abc.json", "-leading", 7, null]) assert.equal(isLibraryId(bad), false, String(bad));
	assert.equal(folderNameFor('My: "ad" <v2>/final?.', "local_0123456789"), "My ad v2 final (456789)");
	assert.equal(folderNameFor("   ", "local_0123456789"), "Untitled (456789)");
	assert.equal(folderNameFor("x".repeat(200), "local_0123456789").length, 60 + " (456789)".length);
});

test("a project is written as files, read back, listed newest first, and survives a new library object", () => {
	const t = temp();
	try {
		const a = t.lib.write({ id: "local_aaaaaa01", name: "First", edit: { timeline: { tracks: [] } } }, T0);
		t.lib.write({ id: "local_bbbbbb02", name: "Second", edit: { n: 2 }, savedToAccountId: "acct-1" }, T0 + MIN);
		assert.equal(a.createdAt, T0);
		const dir = path.join(t.root, "Projects", "First (aaaa01)");
		assert.deepEqual(fs.readdirSync(dir).sort(), ["project.json", "template.json"]);
		assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "template.json"), "utf8")), { timeline: { tracks: [] } });
		assert.equal(fs.readdirSync(path.join(t.root, "Projects")).some((n) => n.includes(".partial")), false);

		const again = new DiskLibrary(t.root);
		assert.deepEqual(again.list(), [
			{ id: "local_bbbbbb02", name: "Second", updatedAt: T0 + MIN, savedToAccountId: "acct-1" },
			{ id: "local_aaaaaa01", name: "First", updatedAt: T0, savedToAccountId: null },
		]);
		assert.deepEqual(again.read("local_aaaaaa01"), { id: "local_aaaaaa01", name: "First", edit: { timeline: { tracks: [] } }, createdAt: T0, updatedAt: T0, savedToAccountId: null });
		assert.equal(again.read("local_missing9"), null);
		assert.equal(again.read("../../etc/passwd"), null);
		assert.throws(() => again.write({ id: "../x", name: "x", edit: {} }), /not a project id/);
	} finally {
		t.done();
	}
});

test("saving keeps the account link, renaming moves the folder, and a folder renamed by hand is still found", () => {
	const t = temp();
	try {
		t.lib.write({ id: "local_cccccc03", name: "Ad", edit: { v: 1 }, savedToAccountId: "acct-9" }, T0);
		const saved = t.lib.write({ id: "local_cccccc03", name: "Ad", edit: { v: 2 } }, T0 + MIN);
		assert.equal(saved.savedToAccountId, "acct-9");
		assert.equal(saved.createdAt, T0);
		t.lib.rename("local_cccccc03", "Ad: final", T0 + 2 * MIN);
		assert.deepEqual(fs.readdirSync(path.join(t.root, "Projects")), ["Ad final (cccc03)"]);
		fs.renameSync(path.join(t.root, "Projects", "Ad final (cccc03)"), path.join(t.root, "Projects", "Client work"));
		assert.equal(t.lib.read("local_cccccc03")?.name, "Ad: final");
		assert.deepEqual(t.lib.read("local_cccccc03")?.edit, { v: 2 });
	} finally {
		t.done();
	}
});

test("earlier saves are kept: one per ten minutes at most, ten at most, none for an unchanged save", () => {
	const t = temp();
	try {
		const id = "local_dddddd04";
		t.lib.write({ id, name: "V", edit: { v: 0 } }, T0);
		assert.deepEqual(t.lib.versions(id), []);
		t.lib.write({ id, name: "V", edit: { v: 0 } }, T0 + MIN);
		assert.deepEqual(t.lib.versions(id), [], "an unchanged save keeps nothing");
		t.lib.write({ id, name: "V", edit: { v: 1 } }, T0 + 2 * MIN);
		assert.equal(t.lib.versions(id).length, 1);
		t.lib.write({ id, name: "V", edit: { v: 2 } }, T0 + 3 * MIN);
		assert.equal(t.lib.versions(id).length, 1, "a second save inside ten minutes keeps nothing more");
		for (let i = 3; i < 3 + VERSIONS_KEPT + 4; i++) t.lib.write({ id, name: "V", edit: { v: i } }, T0 + 2 * MIN + (i - 2) * VERSION_SPACING_MS);
		const kept = t.lib.versions(id);
		assert.equal(kept.length, VERSIONS_KEPT);
		assert.ok(kept[0].savedAt > kept[kept.length - 1].savedAt, "newest first");
		const dir = path.join(t.root, "Projects", "V (dddd04)", "versions");
		assert.equal(fs.readdirSync(dir).length, VERSIONS_KEPT);
	} finally {
		t.done();
	}
});

test("restoring an earlier save puts it back and keeps what it replaced", () => {
	const t = temp();
	try {
		const id = "local_eeeeee05";
		t.lib.write({ id, name: "R", edit: { v: "old" } }, T0);
		t.lib.write({ id, name: "R", edit: { v: "new" } }, T0 + MIN);
		const [version] = t.lib.versions(id);
		const before = t.lib.versions(id).length;
		const restored = t.lib.restoreVersion(id, version.name, T0 + 2 * MIN);
		assert.deepEqual(restored?.edit, { v: "old" });
		assert.equal(restored?.updatedAt, T0 + 2 * MIN);
		assert.equal(t.lib.versions(id).length, before + 1, "the replaced edit is kept even inside ten minutes");
		const dir = path.join(t.root, "Projects", "R (eeee05)", "versions");
		assert.ok(fs.readdirSync(dir).some((n) => fs.readFileSync(path.join(dir, n), "utf8") === '{"v":"new"}'));
		assert.equal(t.lib.restoreVersion(id, "../project.json"), null);
		assert.equal(t.lib.restoreVersion(id, "20260101T000000000Z.json"), null);
	} finally {
		t.done();
	}
});

test("a project's own media is saved beside it, copied with a clone, and a removed project is moved, not erased", () => {
	const t = temp();
	try {
		const id = "local_ffffff06";
		t.lib.write({ id, name: "M", edit: { v: 1 } }, T0);
		assert.deepEqual(t.lib.saveMedia(id, "media_000001", Buffer.from("voice"), { name: "voice.wav", type: "audio/wav", metadata: { duration: 2.5 } }), { size: 5 });
		const media = t.lib.media(id, "media_000001");
		assert.equal(media?.size, 5);
		assert.equal(media?.name, "voice.wav");
		assert.deepEqual(media?.metadata, { duration: 2.5 });
		assert.equal(fs.readFileSync(media?.file ?? "", "utf8"), "voice");
		assert.equal(t.lib.media(id, "../../links"), null);
		assert.equal(t.lib.saveMedia("local_nothere7", "media_000001", Buffer.from("x")), null);

		const copy = t.lib.clone(id, "local_gggggg07", undefined, T0 + MIN);
		assert.equal(copy?.name, "M (copy)");
		assert.equal(t.lib.media("local_gggggg07", "media_000001")?.size, 5);
		assert.equal(t.lib.clone(id, "local_gggggg07"), null, "an id already in use is refused");

		assert.equal(t.lib.remove(id, T0 + 2 * MIN), true);
		assert.equal(t.lib.read(id), null);
		assert.deepEqual(t.lib.list().map((p) => p.id), ["local_gggggg07"]);
		const removed = fs.readdirSync(path.join(t.root, ".removed"));
		assert.equal(removed.length, 1);
		assert.ok(fs.existsSync(path.join(t.root, ".removed", removed[0], "media", "media_000001.bin")));
		assert.equal(t.lib.remove(id), false);
	} finally {
		t.done();
	}
});

test("a file used in place is remembered by path, reports when it has gone, and can be pointed at its new place", () => {
	const t = temp();
	try {
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ae-footage-"));
		const clip = path.join(outside, "clip.mp4");
		fs.writeFileSync(clip, "12345678");
		const link = t.lib.link(clip);
		assert.match(link.id, /^disk_[0-9a-f]{16}$/);
		assert.equal(link.size, 8);
		assert.equal(link.missing, false);
		assert.equal(t.lib.link(clip).id, link.id, "the same file gets the same id");
		assert.equal(fs.readdirSync(t.root).includes("clip.mp4"), false, "the file is not copied into the library");
		assert.throws(() => t.lib.link(outside), /not a file/);

		const moved = path.join(outside, "renamed.mp4");
		fs.renameSync(clip, moved);
		assert.equal(t.lib.linked(link.id)?.missing, true);
		assert.equal(t.lib.linked("disk_unknown00000000"), null);
		const again = t.lib.relink(link.id, moved);
		assert.equal(again?.id, link.id);
		assert.equal(again?.missing, false);
		assert.equal(again?.name, "renamed.mp4");
		assert.equal(t.lib.relink("disk_unknown00000000", moved), null);
		fs.rmSync(outside, { recursive: true, force: true });
	} finally {
		t.done();
	}
});
