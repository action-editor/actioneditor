/**
 * A person's copy of a file's index results in their own storage
 * (lib/source/vision/index-copy.ts).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CloudFileSections } from "../lib/source/export/cloud-bundle";
import type { StorageObjectRef, StorageWriter } from "../lib/storage/providers/writer";
import { hfKeepBucketParts } from "../lib/compute/hf-keep-index";
import {
	INDEX_COPY_MAX_BYTES,
	type IndexCopyDeps,
	type IndexCopyPlace,
	indexCopyFiles,
	indexCopyName,
	indexCopyPlaces,
	sameBucket,
	saveIndexCopiesAfterJob,
} from "../lib/source/vision/index-copy";

type Row = Record<string, unknown>;

/** A table of copies, as much of the client as the module uses. */
function fakeDb(rows: Row[] = []) {
	const db = {
		rows,
		from() {
			const filters: Array<[string, unknown]> = [];
			const q = {
				select: () => q,
				eq(column: string, value: unknown) {
					filters.push([column, value]);
					return q;
				},
				then(resolve: (v: { data: Row[]; error: null }) => void) {
					resolve({ data: rows.filter((r) => filters.every(([c, v]) => r[c] === v)), error: null });
				},
				async upsert(row: Row) {
					const at = rows.findIndex((r) => r.user_id === row.user_id && r.provider === row.provider && r.provider_file_id === row.provider_file_id && r.target === row.target);
					if (at >= 0) rows[at] = row;
					else rows.push(row);
					return { error: null };
				},
			};
			return q;
		},
	};
	return db as unknown as SupabaseClient & { rows: Row[] };
}

function fakePlace(target: "folder" | "backup", over: Partial<IndexCopyPlace> = {}, refOf: (name: string) => StorageObjectRef = (name) => ({ key: name })) {
	const wrote: Array<{ name: string; bytes: number; contentType: string }> = [];
	const removed: StorageObjectRef[] = [];
	const writer = {
		provider: "s3",
		async upload(_c: unknown, _l: unknown, file: { name: string; contentType: string; bytes: ArrayBuffer }) {
			wrote.push({ name: file.name, bytes: file.bytes.byteLength, contentType: file.contentType });
			return refOf(file.name);
		},
		async remove(_c: unknown, ref: StorageObjectRef) {
			removed.push(ref);
		},
	} as unknown as StorageWriter;
	const place: IndexCopyPlace = { target, provider: "s3", connectionId: "c1", location: { bucket: "mine" }, label: "My folder", writer, creds: {}, ...over };
	return { place, wrote, removed };
}

const SECTIONS: CloudFileSections = {
	file: { provider: "HighLevel", fileId: "f1", name: "Talk.mp4", vision: { status: "done" } },
	rows: { moments: [{ tSec: 1, caption: "A person at a desk" }] },
};

const JOB = { tool: "source_index_moments", userId: "u1", args: { files: [{ provider: "HighLevel", fileId: "f1", name: "Talk.mp4" }] } };

function depsOf(over: IndexCopyDeps = {}): IndexCopyDeps {
	return { sections: async () => SECTIONS, running: async () => new Set(), backup: async () => null, folder: async () => null, ...over };
}

test("a finished file's index is written as one zip to the folder and to the bucket", async () => {
	const folder = fakePlace("folder");
	const backup = fakePlace("backup", { provider: "huggingface", connectionId: "", location: { namespace: "me", bucket: "keep", prefix: "index/" }, label: "Hugging Face: me/keep/index" });
	const db = fakeDb();
	const out = await saveIndexCopiesAfterJob(db, JOB, depsOf({ folder: async () => folder.place, backup: async () => backup.place }));
	assert.equal(out.length, 1);
	assert.deepEqual(out[0].saved.map((s) => [s.target, s.saved]), [["folder", true], ["backup", true]]);
	assert.equal(folder.wrote.length, 1);
	assert.match(folder.wrote[0].name, /^Talk-[0-9a-f]{8}\.actioneditor\.zip$/);
	assert.equal(folder.wrote[0].contentType, "application/zip");
	assert.equal(backup.wrote[0].name, folder.wrote[0].name);
	assert.deepEqual(db.rows.map((r) => r.target).sort(), ["backup", "folder"]);
	// The zip is the export's own format.
	const { default: JSZip } = await import("jszip");
	assert.ok(folder.wrote[0].bytes > 100);
	const again = await saveIndexCopiesAfterJob(db, JOB, depsOf({ folder: async () => folder.place, zip: async (entries) => new JSZip().file("x", String(Object.keys(entries).length)).generateAsync({ type: "arraybuffer" }) }));
	assert.equal(again[0].saved.length, 1);
	// Written over in place: nothing is removed, and there is still one row a target.
	assert.equal(folder.removed.length, 0);
	assert.equal(db.rows.length, 2);
});

test("with nowhere to write, nothing about the file is read", async () => {
	let read = 0;
	const out = await saveIndexCopiesAfterJob(fakeDb(), JOB, depsOf({ sections: async () => (read++, SECTIONS), running: async () => (read++, new Set()) }));
	assert.deepEqual(out, []);
	assert.equal(read, 0);
});

test("a file with a pass still running waits for that pass, and another tool's job saves nothing", async () => {
	const folder = fakePlace("folder");
	const out = await saveIndexCopiesAfterJob(fakeDb(), JOB, depsOf({ folder: async () => folder.place, running: async () => new Set(["HighLevel::f1"]) }));
	assert.deepEqual(out, [{ file: "HighLevel::f1", saved: [], skipped: "running" }]);
	assert.equal(folder.wrote.length, 0);
	assert.deepEqual(await saveIndexCopiesAfterJob(fakeDb(), { ...JOB, tool: "source_transcribe" }, depsOf({ folder: async () => folder.place })), []);
});

test("a provider that makes a new object each time has the one before removed", async () => {
	let n = 0;
	const folder = fakePlace("folder", { provider: "google_drive" }, () => ({ fileId: `drive-${++n}` }));
	const db = fakeDb();
	const deps = depsOf({ folder: async () => folder.place });
	await saveIndexCopiesAfterJob(db, JOB, deps);
	await saveIndexCopiesAfterJob(db, JOB, deps);
	assert.deepEqual(folder.removed, [{ fileId: "drive-1" }]);
	assert.deepEqual(db.rows[0].ref, { fileId: "drive-2" });
});

test("a failed write to one place does not stop the other, and nothing throws", async () => {
	const folder = fakePlace("folder");
	(folder.place.writer as unknown as { upload: () => Promise<never> }).upload = async () => {
		throw new Error("the bucket is gone");
	};
	const backup = fakePlace("backup", { provider: "huggingface", connectionId: "" });
	const out = await saveIndexCopiesAfterJob(fakeDb(), JOB, depsOf({ folder: async () => folder.place, backup: async () => backup.place }));
	assert.deepEqual(out[0].saved.map((s) => s.saved), [false, true]);
	const none = await saveIndexCopiesAfterJob(fakeDb(), JOB, depsOf({ folder: async () => folder.place, sections: async () => ({ rows: {} }) }));
	assert.deepEqual(none, [{ file: "HighLevel::f1", saved: [], skipped: "nothing-saved" }]);
	const big = await saveIndexCopiesAfterJob(fakeDb(), JOB, depsOf({ folder: async () => backup.place, zip: async () => new ArrayBuffer(INDEX_COPY_MAX_BYTES + 1) }));
	assert.deepEqual(big, [{ file: "HighLevel::f1", saved: [], skipped: "too-large" }]);
	const broken = await saveIndexCopiesAfterJob(fakeDb(), JOB, depsOf({ folder: async () => backup.place, sections: async () => Promise.reject(new Error("db")) }));
	assert.equal((broken[0] as { skipped?: string }).skipped, "failed");
});

test("the places, the files and the name", async () => {
	const folder = fakePlace("folder", { provider: "huggingface", location: { namespace: null, bucket: "keep", prefix: "" } }).place;
	const backup = fakePlace("backup", { provider: "huggingface", location: { namespace: "me", bucket: "keep", prefix: "index/" } }).place;
	assert.equal(sameBucket(folder, backup), true);
	assert.equal(sameBucket({ ...folder, location: { namespace: "me", bucket: "other" } }, backup), false);
	assert.equal(sameBucket({ ...folder, provider: "s3" }, backup), false);
	// The bucket the folder is in gets one copy, and a place that cannot be read is left out.
	assert.deepEqual((await indexCopyPlaces(fakeDb(), "u1", { folder: async () => folder, backup: async () => backup })).map((p) => p.target), ["folder"]);
	assert.deepEqual((await indexCopyPlaces(fakeDb(), "u1", { folder: async () => Promise.reject(new Error("x")), backup: async () => backup })).map((p) => p.target), ["backup"]);
	assert.deepEqual(
		indexCopyFiles({ files: [{ provider: "HighLevel", fileId: "a", name: "A.mp4" }, { provider: "HighLevel", fileId: "a" }, { provider: "avatar", fileId: "x" }, { fileId: "b" }, null] }),
		[{ provider: "HighLevel", fileId: "a", name: "A.mp4" }],
	);
	const one = await indexCopyName({ provider: "HighLevel", fileId: "a" }, "My talk.mp4");
	const two = await indexCopyName({ provider: "HighLevel", fileId: "b" }, "My talk.mp4");
	assert.match(one, /^My talk-[0-9a-f]{8}\.actioneditor\.zip$/);
	assert.notEqual(one, two);
	assert.deepEqual(hfKeepBucketParts("me/keep"), { namespace: "me", bucket: "keep" });
	assert.equal(hfKeepBucketParts("keep"), null);
	assert.equal(hfKeepBucketParts(null), null);
});

test("both job finishes save the copy after the last captions piece", () => {
	for (const path of ["app/api/mcp/jobs/route.ts", "app/api/worker/jobs/route.ts"]) {
		const src = readFileSync(path, "utf8");
		assert.match(src, /!momentsContinue[^\n]*source_index_[^\n]*\{\s*const \{ saveIndexCopiesAfterJob \}/, path);
		assert.ok(src.indexOf("saveIndexCopiesAfterJob") > src.indexOf("finishReindexJob"), path);
	}
});
