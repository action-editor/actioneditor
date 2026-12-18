/**
 * Account Data (Export → Account Data…, the toolbar's Import):
 * - every file that opens an IndexedDB database (or uses idb-keyval) is in the
 *   catalog or in its NOT_EXPORTED list, so a new store is never left out of
 *   the export without anyone deciding so;
 * - the file format brings a row back as it went out: Blobs and Files,
 *   typed arrays, Dates, Maps, Sets, odd numbers, a row's own `$t` field;
 *   video files stay out when asked and are counted, and a file handle's
 *   bytes come back as the row's `blob`;
 * - the file is a zip (a Claude artifact saves only common types): other zip
 *   tools read it, it reads back after being unzipped and zipped again, Zip64
 *   kicks in past 65,535 entries, and `.aedata` files from before still import;
 * - signed in, the account's records on our server go in under `server/`;
 * - the preferences never carry sign-in, device identity or raw keys.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import JSZip from "jszip";
import {
	ACCOUNT_DATA_CATEGORIES,
	exportableLocalStorageKey,
	keyInSpec,
	NOT_EXPORTED,
} from "../packages/actioneditor-editor/services/account-data/catalog";
import {
	type AccountDataManifest,
	ACCOUNT_DATA_FORMAT,
	AccountDataFileError,
	BinaryWriter,
	decodeValue,
	emptyLeftOut,
	encodeValue,
	type FileHandleLike,
	ACCOUNT_DATA_MAGIC,
	ACCOUNT_DATA_MANIFEST,
	readAccountDataFile,
	writeAccountDataFile,
} from "../packages/actioneditor-editor/services/account-data/file-format";
import { crc32, openZip, writeZip } from "../packages/actioneditor-editor/services/account-data/zip-store";

const ROOT = path.join(import.meta.dirname, "..");
const SCAN = ["app", "components", "lib", "packages", "src", "sites", "integrations"];

function sourceFiles(dir: string, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name.startsWith(".")) continue;
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) sourceFiles(full, out);
		else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(full);
	}
	return out;
}

test("every file that opens IndexedDB is in the Account Data catalog or NOT_EXPORTED", () => {
	const owners = new Set([
		...ACCOUNT_DATA_CATEGORIES.flatMap((c) => c.databases.map((d) => d.owner)),
		...NOT_EXPORTED.map((d) => d.owner),
	]);
	for (const owner of owners) assert.ok(existsSync(path.join(ROOT, owner)), `${owner} does not exist`);
	const self = "packages/actioneditor-editor/services/account-data/";
	const openers = SCAN.flatMap((d) => sourceFiles(path.join(ROOT, d)))
		.map((f) => path.relative(ROOT, f))
		.filter((f) => !f.startsWith(self))
		.filter((f) => {
			const text = readFileSync(path.join(ROOT, f), "utf8");
			return /indexedDB\.open\(/.test(text) || /from "idb-keyval"/.test(text);
		});
	assert.ok(openers.length > 10, "the scan found almost nothing");
	const missing = openers.filter((f) => !owners.has(f));
	assert.deepEqual(missing, [], "add these to services/account-data/catalog.ts, or to NOT_EXPORTED with the reason");
});

test("catalog: ids and database specs are unique", () => {
	const ids = ACCOUNT_DATA_CATEGORIES.map((c) => c.id);
	assert.equal(new Set(ids).size, ids.length);
	const specs = ACCOUNT_DATA_CATEGORIES.flatMap((c) => c.databases.map((d) => `${d.name} ${d.keyPrefixes?.join(",") ?? "*"}`));
	assert.equal(new Set(specs).size, specs.length, "a database is in two groups without key prefixes to split it");
	const shared = ACCOUNT_DATA_CATEGORIES.flatMap((c) => c.databases).filter((d) => d.name === "keyval-store");
	assert.ok(shared.every((d) => d.keyPrefixes?.length), "idb-keyval's shared store is split by key prefix");
	assert.ok(keyInSpec(shared[0], `${shared[0].keyPrefixes?.[0]}x`));
	assert.ok(!keyInSpec(shared[0], "other:x"));
});

test("preferences leave out sign-in, device identity and raw keys", () => {
	for (const key of [
		"sb-abc-auth-token",
		"ec_mcp_raw_keys",
		"ec.guest.id",
		"actionEditor.localAi.computer",
		"ae.node-link.spaces",
		"some.session.thing",
		"_ga",
		"ph_phc_x_posthog",
	]) {
		assert.equal(exportableLocalStorageKey(key), false, key);
	}
	for (const key of ["ec.directorModel", "ae.claude.choice", "ec.guest.graphics", "ec.guest.projects", "ae.transcribe.machine"]) {
		assert.equal(exportableLocalStorageKey(key), true, key);
	}
});

async function roundTrip(value: unknown, includeVideo: boolean, readHandle?: (h: FileHandleLike) => Promise<Blob | null>) {
	const out = new BinaryWriter();
	const leftOut = emptyLeftOut();
	const encoded = await encodeValue(value, out, { includeVideo, readHandle }, leftOut);
	const manifest: AccountDataManifest = {
		format: ACCOUNT_DATA_FORMAT,
		version: 1,
		exportedAt: new Date(0).toISOString(),
		includesVideo: includeVideo,
		categories: ["files"],
		databases: [
			{
				name: "db",
				version: 2,
				category: "files",
				stores: [{ name: "s", keyPath: "id", autoIncrement: false, indexes: [], records: [{ v: encoded }] }],
			},
		],
		localStorage: { a: "1" },
		binaries: out.refs,
		leftOut,
	};
	const file = await writeAccountDataFile(manifest, out);
	const read = await readAccountDataFile(file);
	assert.deepEqual(read.manifest.localStorage, { a: "1" });
	const back = await decodeValue(read.manifest.databases[0].stores[0].records[0].v, read.binary);
	return { back: back as Record<string, unknown>, leftOut, file };
}

test("a row comes back as it went out", async () => {
	const row = {
		id: "f1",
		$t: "a field of the row's own",
		when: new Date("2026-12-17T10:00:00Z"),
		blob: new File(["picture bytes"], "logo.png", { type: "image/png", lastModified: 1234 }),
		raw: new Blob(["xyz"], { type: "audio/wav" }),
		vectors: new Float32Array([1.5, -2, 3.25]),
		buffer: new Uint8Array([9, 8, 7]).buffer,
		tags: new Set(["a", "b"]),
		map: new Map<string, unknown>([["k", { deep: [1, undefined, Number.NaN, Number.POSITIVE_INFINITY] }]]),
		big: 12345678901234567890n,
		nested: { list: [{ n: 1 }, null, "s", true] },
	};
	const { back } = await roundTrip(row, true);
	assert.equal(back.id, "f1");
	assert.equal(back.$t, "a field of the row's own");
	assert.equal((back.when as Date).toISOString(), "2026-12-17T10:00:00.000Z");
	const file = back.blob as File;
	assert.equal(file.name, "logo.png");
	assert.equal(file.type, "image/png");
	assert.equal(file.lastModified, 1234);
	assert.equal(await file.text(), "picture bytes");
	assert.equal(await (back.raw as Blob).text(), "xyz");
	assert.equal((back.raw as Blob).type, "audio/wav");
	assert.ok(back.vectors instanceof Float32Array);
	assert.deepEqual([...(back.vectors as Float32Array)], [1.5, -2, 3.25]);
	assert.deepEqual([...new Uint8Array(back.buffer as ArrayBuffer)], [9, 8, 7]);
	assert.deepEqual([...(back.tags as Set<string>)], ["a", "b"]);
	const deep = ((back.map as Map<string, { deep: unknown[] }>).get("k") as { deep: unknown[] }).deep;
	assert.equal(deep[0], 1);
	assert.equal(deep[1], undefined);
	assert.ok(Number.isNaN(deep[2]));
	assert.equal(deep[3], Number.POSITIVE_INFINITY);
	assert.equal(back.big, 12345678901234567890n);
	assert.deepEqual(back.nested, { list: [{ n: 1 }, null, "s", true] });
});

test("video files stay out when asked, and are counted", async () => {
	const row = {
		id: "v",
		blob: new File(["movie"], "clip.mp4", { type: "video/mp4" }),
		untyped: new File(["movie"], "take.MOV"),
		poster: new Blob(["jpg"], { type: "image/jpeg" }),
	};
	const without = await roundTrip(row, false);
	assert.equal(without.leftOut.videos, 2);
	assert.ok(!("blob" in without.back) && !("untyped" in without.back));
	assert.equal(await (without.back.poster as Blob).text(), "jpg");
	const withVideo = await roundTrip(row, true);
	assert.equal(withVideo.leftOut.videos, 0);
	assert.equal(await (withVideo.back.blob as Blob).text(), "movie");
	assert.ok(withVideo.file.size > without.file.size);
});

test("a file handle's bytes come back as the row's blob; one it cannot read is counted", async () => {
	const handle = (name: string): FileHandleLike => ({
		kind: "file",
		name,
		getFile: async () => new File(["on disk"], name, { type: "text/plain" }),
	});
	const read = async (h: FileHandleLike) => (h.name === "locked.txt" ? null : h.getFile());
	const { back } = await roundTrip({ id: "h", name: "notes.txt", handle: handle("notes.txt") }, true, read);
	assert.equal(back.handle, undefined);
	assert.equal((back.blob as File).name, "notes.txt");
	assert.equal(await (back.blob as Blob).text(), "on disk");
	const locked = await roundTrip({ id: "l", handle: handle("locked.txt") }, true, read);
	assert.equal(locked.leftOut.unreadableFiles, 1);
	assert.equal(locked.back.blob, undefined);
	const video = await roundTrip({ id: "m", handle: handle("film.webm") }, false, read);
	assert.equal(video.leftOut.videos, 1);
});

function sampleManifest(out: BinaryWriter, encoded: unknown): AccountDataManifest {
	return {
		format: ACCOUNT_DATA_FORMAT,
		version: 1,
		exportedAt: new Date(0).toISOString(),
		includesVideo: true,
		categories: ["files"],
		databases: [
			{
				name: "db",
				version: 1,
				category: "files",
				stores: [{ name: "s", keyPath: "id", autoIncrement: false, indexes: [], records: [{ v: encoded as never }] }],
			},
		],
		localStorage: {},
		binaries: out.refs,
		leftOut: emptyLeftOut(),
	};
}

async function sampleExport() {
	const out = new BinaryWriter();
	const row = {
		id: "z",
		clip: new File(["moving pictures"], "Clip One.MP4", { type: "video/mp4" }),
		still: new Blob(["png bytes"], { type: "image/png" }),
		raw: new Uint8Array([1, 2, 3]),
	};
	const encoded = await encodeValue(row, out, { includeVideo: true }, emptyLeftOut());
	const manifest = sampleManifest(out, encoded);
	return { file: await writeAccountDataFile(manifest, out), manifest };
}

test("the export is a zip other tools read: the manifest first, each file under files/ with its own extension", async () => {
	const { file, manifest } = await sampleExport();
	assert.equal(file.type, "application/zip");
	assert.deepEqual(
		manifest.binaries.map((b) => b.entry),
		["files/0.mp4", "files/1.png", "files/2.bin"],
	);
	const zip = await JSZip.loadAsync(await file.arrayBuffer(), { checkCRC32: true });
	assert.deepEqual(Object.keys(zip.files), [ACCOUNT_DATA_MANIFEST, "files/0.mp4", "files/1.png", "files/2.bin"]);
	assert.equal(await zip.file("files/0.mp4")?.async("string"), "moving pictures");
	assert.equal(JSON.parse((await zip.file(ACCOUNT_DATA_MANIFEST)?.async("string")) ?? "{}").format, ACCOUNT_DATA_FORMAT);
	// Stored, not compressed: the zip is the files plus small headers.
	assert.ok(file.size < JSON.stringify(manifest).length + 15 + 9 + 3 + 600);
});

test("an export unzipped and zipped again (deflated, inside a folder) still imports", async () => {
	const { file } = await sampleExport();
	const original = await JSZip.loadAsync(await file.arrayBuffer());
	const again = new JSZip();
	for (const [name, entry] of Object.entries(original.files)) {
		again.file(`action-editor-data-2026-12-18/${name}`, await entry.async("uint8array"));
	}
	again.file("__MACOSX/action-editor-data-2026-12-18/._account-data.json", "resource fork");
	const rezipped = new Blob([await again.generateAsync({ type: "arraybuffer", compression: "DEFLATE" })]);
	const read = await readAccountDataFile(rezipped);
	const back = (await decodeValue(read.manifest.databases[0].stores[0].records[0].v, read.binary)) as Record<string, unknown>;
	assert.equal((back.clip as File).name, "Clip One.MP4");
	assert.equal((back.clip as File).type, "video/mp4");
	assert.equal(await (back.clip as Blob).text(), "moving pictures");
	assert.deepEqual([...(back.raw as Uint8Array)], [1, 2, 3]);
});

test("an .aedata file from before the zip still imports", async () => {
	const out = new BinaryWriter();
	const encoded = await encodeValue({ id: "old", note: new Blob(["kept"], { type: "text/plain" }) }, out, { includeVideo: true }, emptyLeftOut());
	const manifest = sampleManifest(out, encoded);
	for (const ref of manifest.binaries) delete ref.entry;
	const json = JSON.stringify(manifest);
	const legacy = new Blob([`${ACCOUNT_DATA_MAGIC}${String(new TextEncoder().encode(json).byteLength).padStart(12, "0")}\n`, json, ...out.parts]);
	const read = await readAccountDataFile(legacy);
	const back = (await decodeValue(read.manifest.databases[0].stores[0].records[0].v, read.binary)) as Record<string, unknown>;
	assert.equal(await (back.note as Blob).text(), "kept");
});

test("the zip writer adds Zip64 records past 65,535 entries, and other tools still read it", async () => {
	const files = Array.from({ length: 70_000 }, (_, i) => ({ name: `files/${i}.txt`, data: new Blob([String(i)]) }));
	const zip = await writeZip(files);
	const ours = await openZip(zip);
	assert.equal(ours.entries.size, 70_000);
	assert.equal(await (await ours.read(ours.entries.get("files/69999.txt")!)).text(), "69999");
	const theirs = await JSZip.loadAsync(await zip.arrayBuffer());
	assert.equal(await theirs.file("files/12345.txt")?.async("string"), "12345");
	assert.equal(await crc32(new Blob(["123456789"])), 0xcbf43926, "the standard CRC-32 check value");
});

test("a file that is not Account Data is refused", async () => {
	await assert.rejects(readAccountDataFile(new Blob(["PK\u0003\u0004 a zip"])), AccountDataFileError);
	const otherZip = await writeZip([{ name: "photo.jpg", data: new Blob(["jpg"]) }]);
	await assert.rejects(readAccountDataFile(otherZip), AccountDataFileError);
	await assert.rejects(readAccountDataFile(new Blob(["AEDATA1\n000000009999\n{}"])), AccountDataFileError);
	await assert.rejects(readAccountDataFile(new Blob(['AEDATA1\n000000000002\n{}'])), AccountDataFileError);
});

test("signed in, the account's server records go in the zip under server/ as the account export lays them out", async () => {
	const { readAccount, AccountSignedOutError } = await import("../packages/actioneditor-editor/services/account-export");
	const rows: Record<string, unknown[]> = { shotstack_templates: [{ id: "t1", name: "Intro" }], pipeline_configs: [] };
	const fakeFetch = (async (url: string) => {
		const q = new URL(url, "http://x").searchParams;
		const section = q.get("section");
		if (!section) return Response.json({ sections: [{ name: "shotstack_templates", group: "projects" }, { name: "pipeline_configs", group: "pipelines" }, { name: "users", group: "account" }] });
		if (section === "users") return new Response("no", { status: 500 });
		return Response.json({ rows: rows[section] ?? [], next: null });
	}) as typeof fetch;
	const { entries, manifest } = await readAccount({ includeFileData: true, fetch: fakeFetch, now: new Date("2026-12-18T00:00:00Z") });
	assert.deepEqual(
		manifest.sections.map((s) => [s.name, s.rows, s.error ?? ""]),
		[["shotstack_templates", 1, ""], ["pipeline_configs", 0, ""], ["users", 0, "could not be read"]],
	);
	assert.deepEqual(entries.map((e) => e.path), ["account/projects/shotstack_templates.json", "files/index.csv", "manifest.json", "README.txt"]);

	// Into the Account Data file, each under server/, named as it is.
	const out = new BinaryWriter();
	const server = {
		exportedAt: manifest.exportedAt,
		sections: manifest.sections,
		files: manifest.files,
		entries: entries.map((e) => ({ path: `server/${e.path}`, i: out.add(new Blob([e.content as string]), `server/${e.path}`) })),
	};
	const file = await writeAccountDataFile({ ...sampleManifest(out, null), server }, out);
	const theirs = await JSZip.loadAsync(await file.arrayBuffer());
	assert.deepEqual(JSON.parse((await theirs.file("server/account/projects/shotstack_templates.json")?.async("string")) ?? "[]"), rows.shotstack_templates);
	const read = await readAccountDataFile(file);
	assert.equal(read.manifest.server?.sections.length, 3);
	assert.match(await (await read.binary(read.manifest.server?.entries[0].i ?? -1)).text(), /Intro/);

	const signedOut = (async () => new Response("", { status: 401 })) as unknown as typeof fetch;
	await assert.rejects(readAccount({ includeFileData: true, fetch: signedOut }), AccountSignedOutError);
});
