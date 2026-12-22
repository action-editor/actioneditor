/**
 * Bundle section files (lib/source/store/bundle-files.ts): a file's records and vectors written as section files
 * under derived/{canonical id}/ and read back.
 *
 *   - round trip: records → sections → the same records, vectors at 32 bits;
 *   - a second write of the same records uploads nothing; a changed record
 *     uploads its section and the manifest, and the file it replaced goes
 *     only after the grace;
 *   - a write that stops before its manifest leaves the last bundle whole,
 *     and a bundle missing or holding a damaged section is refused;
 *   - every storage cap, usage sum and listing reads `{user id}/` names, so
 *     `derived/` is never counted or shown;
 *   - the vector sections are the by-file namespaces, read with every
 *     attribute their writers write;
 *   - the writer's hook: off by default, and a failure kept on the mark.
 *
 * No network.
 *
 *   pnpm exec tsx --test test/source-bundle-files.test.ts
 */

import { ns, TEST_STORE_ACCOUNT } from "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SCHEMA_SQL, SCHEMA_STATEMENTS } from "./helpers/schema-sql";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	afterRecordsWritten,
	BUNDLE_CLEANUP_GRACE_MS,
	BUNDLE_MAX_ATTEMPTS,
	BundleError,
	type BundleVectorSection,
	bundleFolder,
	cleanupPaths,
	DERIVED_PREFIX,
	deleteFileBundle,
	isDerivedPath,
	listBundleIds,
	MANIFEST_NAME,
	memoryBundleStorage,
	normalRecord,
	type RecordsBundleManifest,
	readFileBundle,
	recordsDigest,
	sourceBundleWriteOn,
	VECTOR_SECTIONS,
	VECTOR_SPECS,
	writeFileBundle,
} from "../lib/source/store/bundle-files";
import { storeFileKey } from "../lib/source/store/look";
import type { SegmentRecord, SourceRecord } from "../lib/source/store/records";
import { FILE_NAMESPACES } from "../lib/source/store/rekey";
import { resetStoreBreaker } from "../lib/source/store/turbopuffer";
import { RECORD_MARKS, type WrittenFile, type WrittenIo } from "../lib/source/store/write";
import { ENV, seedVectors, VECTOR_COUNTS, worldRecords } from "./helpers/bundle-world";
import { memoryDb, memoryStore as sharedMemoryStore } from "./helpers/look-store";
import { ADDRESS, CANONICAL } from "./helpers/source-store-fixture";


/** The namespaces the store's requests named, as sent: the account's own (helpers/store-account.ts). */
const sentTo = new Set<string>();
/** The helper's store behind the account's names: it is handed each request under the name the code gave, so it keeps its records by that. */
function memoryStore() {
	const store = sharedMemoryStore();
	const fetch: typeof store.fetch = (url, init) => {
		sentTo.add(/\/v2\/namespaces\/([^/?]+)/.exec(url)?.[1] ?? "");
		return store.fetch(url.replace(/(\/v2\/namespaces\/)a[0-9a-f]{24}-/, "$1"), init);
	};
	return { ...store, fetch };
}

type Rec = Record<string, unknown>;

const ROOT = process.cwd();
const FOLDER = `${DERIVED_PREFIX}${CANONICAL}`;
const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Records compared one at a time: a whole-list deepEqual over thousands of records is slow to fail. */
function sameRecords(got: readonly SourceRecord[], want: readonly SourceRecord[]) {
	assert.equal(got.length, want.length, "as many records");
	const sorted = [...want].sort(byId);
	for (const [i, r] of got.entries()) assert.deepEqual(r, normalRecord(sorted[i]), `record ${sorted[i].id}`);
}

async function world() {
	resetStoreBreaker();
	const store = memoryStore();
	await seedVectors(store.fetch);
	const records = await worldRecords();
	let clock = Date.parse("2026-11-16T12:00:00Z");
	const now = () => clock;
	const mem = memoryBundleStorage({ now });
	const opts = { env: ENV, fetch: store.fetch, storage: mem.storage, now };
	const file = { canonicalId: CANONICAL, source: ADDRESS };
	const tick = (ms: number) => {
		clock += ms;
	};
	return { store, records, mem, opts, file, tick };
}

const puts = (mem: ReturnType<typeof memoryBundleStorage>) => mem.calls.filter((c) => c.op === "put").map((c) => c.path);
const manifestOf = (mem: ReturnType<typeof memoryBundleStorage>) =>
	JSON.parse(new TextDecoder().decode(mem.files.get(`${FOLDER}/${MANIFEST_NAME}`)?.body)) as RecordsBundleManifest;

// ─── Round trip ──────────────────────────────────────────────────────────────

test("records and vectors come back from their sections as they went in", async () => {
	const w = await world();
	const out = await writeFileBundle(w.file, w.records, w.opts);
	assert.equal(out.outcome, "written");
	assert.equal(out.records, w.records.length);
	assert.equal(out.vectors.read, true);
	assert.equal(out.vectors.rows, Object.values(VECTOR_COUNTS).reduce((s, n) => s + n, 0));

	// Every file under the folder: the manifest, one gzip a section, a rows file and a block a vector section.
	const paths = [...w.mem.files.keys()];
	assert.ok(paths.every((p) => p.startsWith(`${FOLDER}/`) && isDerivedPath(p)));
	const names = paths.map((p) => p.slice(FOLDER.length + 1)).sort();
	assert.ok(names.includes(MANIFEST_NAME));
	for (const s of ["file", "segments", "frames", "persons", "cards"]) assert.ok(names.some((n) => new RegExp(`^${s}\\.[0-9a-f]{16}\\.json\\.gz$`).test(n)), s);
	for (const s of VECTOR_SECTIONS) {
		assert.ok(names.some((n) => new RegExp(`^${s}\\.[0-9a-f]{16}\\.json\\.gz$`).test(n)), `${s} rows`);
		assert.ok(names.some((n) => new RegExp(`^${s}\\.[0-9a-f]{16}\\.0\\.f32$`).test(n)), `${s} vectors`);
	}

	const m = manifestOf(w.mem);
	assert.equal(m.canonical, CANONICAL);
	assert.equal(m.records.count, w.records.length);
	assert.equal(m.records.digest, await recordsDigest(w.records));
	assert.equal(m.vectors?.source, await storeFileKey(ADDRESS.provider, ADDRESS.fileId));
	assert.deepEqual(
		Object.fromEntries(VECTOR_SECTIONS.map((n) => [n, m.vectors?.counts[n]])),
		VECTOR_COUNTS,
	);

	const back = await readFileBundle(CANONICAL, { storage: w.mem.storage });
	assert.ok(back);
	assert.equal(back.current, true);
	sameRecords(back.records, w.records);

	// The vectors: every row the store holds, its vector at 32-bit precision.
	const sections: readonly BundleVectorSection[] = back.vectors?.sections ?? [];
	assert.equal(sections.length, VECTOR_SECTIONS.length);
	for (const name of VECTOR_SECTIONS) {
		const spec = VECTOR_SPECS[name];
		const held = w.store.records(spec.namespace).sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
		const section: BundleVectorSection | undefined = sections.find((s) => s.name === name);
		assert.ok(section, name);
		assert.equal(section.rows.length, held.length, name);
		section.rows.forEach((row, i) => {
			const want = { ...held[i], [spec.attribute]: (held[i][spec.attribute] as number[]).map(Math.fround) };
			assert.deepEqual(row, want, `${name} ${String(held[i].id)}`);
		});
	}
	assert.deepEqual(await listBundleIds({ storage: w.mem.storage }), [CANONICAL]);
});

test("records of another file, or an id named twice, are refused", async () => {
	const w = await world();
	const other = (await worldRecords("9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d"))[0];
	await assert.rejects(writeFileBundle(w.file, [...w.records, other], w.opts), BundleError);
	await assert.rejects(writeFileBundle(w.file, [...w.records, w.records[0]], w.opts), /named twice/);
	assert.equal(w.mem.files.size, 0);
});

// ─── Idempotent ──────────────────────────────────────────────────────────────

test("the same records again upload nothing; a changed record uploads its section, and the old file goes after the grace", async () => {
	const w = await world();
	await writeFileBundle(w.file, w.records, w.opts);
	const firstManifest = w.mem.files.get(`${FOLDER}/${MANIFEST_NAME}`)?.body;
	w.mem.calls.length = 0;
	w.tick(60_000);

	const again = await writeFileBundle(w.file, w.records, w.opts);
	assert.equal(again.outcome, "unchanged");
	assert.equal(again.vectors.read, false, "vectors are not read again while their stamp and counts hold");
	assert.deepEqual(puts(w.mem), []);
	assert.deepEqual(w.mem.files.get(`${FOLDER}/${MANIFEST_NAME}`)?.body, firstManifest, "the manifest is left as it was");
	// In another order the same records are the same bytes.
	const shuffled = [...w.records].reverse();
	assert.equal((await writeFileBundle(w.file, shuffled, w.opts)).outcome, "unchanged");

	// One segment changes: its section and the manifest are written; nothing else.
	const seg = w.records.findIndex((r) => r.kind === "segment");
	const changed = w.records.map((r, i) => (i === seg ? ({ ...r, text: `${(r as SegmentRecord).text} again` } as SourceRecord) : r));
	w.mem.calls.length = 0;
	const second = await writeFileBundle(w.file, changed, w.opts);
	assert.equal(second.outcome, "written");
	assert.deepEqual(second.sections.written, ["segments"]);
	assert.deepEqual(
		puts(w.mem).map((p) => p.slice(FOLDER.length + 1).split(".")[0]),
		["segments", "manifest"],
	);
	assert.equal(second.removed, 0, "the replaced section is kept while a reader may still read it");
	const segmentFiles = () => [...w.mem.files.keys()].filter((p) => p.startsWith(`${FOLDER}/segments.`));
	assert.equal(segmentFiles().length, 2);
	sameRecords((await readFileBundle(CANONICAL, { storage: w.mem.storage }))?.records ?? [], changed);

	// Past the grace, the next written bundle removes the file neither its manifest nor the one it replaced names.
	const current = manifestOf(w.mem).sections.segments?.path ?? "";
	const first = segmentFiles().find((p) => !p.endsWith(`/${current}`));
	w.tick(BUNDLE_CLEANUP_GRACE_MS + 1);
	const third = w.records.map((r, i) => (i === seg ? ({ ...r, text: `${(r as SegmentRecord).text} once more` } as SourceRecord) : r));
	const out3 = await writeFileBundle(w.file, third, w.opts);
	assert.equal(out3.outcome, "written");
	assert.equal(out3.removed, 1);
	assert.equal(segmentFiles().length, 2, "the last two manifests' segments files");
	assert.ok(first && !w.mem.files.has(first), "the first segments file went");
	sameRecords((await readFileBundle(CANONICAL, { storage: w.mem.storage }))?.records ?? [], third);
});

test("cleanup keeps what either manifest names, the manifest itself, young files and files of unknown age", () => {
	const keep = new Set(["d/a.1.json.gz"]);
	const listed = [
		{ path: "d/a.1.json.gz", at: 0 },
		{ path: "d/a.2.json.gz", at: 0 },
		{ path: "d/a.3.json.gz", at: 9 * 60_000 },
		{ path: "d/a.4.json.gz", at: null },
		{ path: `d/${MANIFEST_NAME}`, at: 0 },
	];
	assert.deepEqual(cleanupPaths(listed, keep, 10 * 60_000), ["d/a.2.json.gz"]);
});

test("vectors are read again when their counts change", async () => {
	const w = await world();
	await writeFileBundle(w.file, w.records, w.opts);
	// Another voice is saved: the count of the speakers namespace changes.
	const { putSpeakers } = await import("../lib/source/store/people");
	await putSpeakers(ADDRESS, [0, 1, 2].map((voice) => ({ voice, embedding: Array.from({ length: 512 }, (_, i) => (i === voice ? 1 : 0)) })), { env: ENV, fetch: w.store.fetch });
	w.mem.calls.length = 0;
	const out = await writeFileBundle(w.file, w.records, w.opts);
	assert.equal(out.vectors.read, true);
	assert.deepEqual(out.sections.written, ["speakers"]);
	const back = await readFileBundle(CANONICAL, { storage: w.mem.storage });
	assert.equal(back?.vectors?.sections.find((s) => s.name === "speakers")?.rows.length, 3);
});

test("a split file's later parts' vectors are carried, each under its own key", async () => {
	const w = await world();
	const part = { provider: ADDRESS.provider, fileId: "66f2a9c4e1b7d30012ab45ce" };
	await seedVectors(w.store.fetch, part, 2);
	const total = Object.values(VECTOR_COUNTS).reduce((s, n) => s + n, 0);
	const split = { ...w.file, parts: [part] };
	const out = await writeFileBundle(split, w.records, w.opts);
	assert.equal(out.vectors.rows, 2 * total);
	const keys = [await storeFileKey(ADDRESS.provider, ADDRESS.fileId), await storeFileKey(part.provider, part.fileId)];
	const m = manifestOf(w.mem);
	assert.deepEqual(m.vectors?.keys, keys);
	assert.equal(m.vectors?.source, keys[0]);
	for (const name of VECTOR_SECTIONS) assert.equal(m.vectors?.counts[name], 2 * VECTOR_COUNTS[name], name);
	const back = await readFileBundle(CANONICAL, { storage: w.mem.storage });
	assert.deepEqual(back?.vectors?.keys, keys);
	assert.equal(back?.vectors?.sections.length, VECTOR_SECTIONS.length);
	for (const s of back?.vectors?.sections ?? []) assert.deepEqual([...new Set(s.rows.map((r) => String(r.file)))].sort(), [...keys].sort(), s.name);

	// Again: nothing read or uploaded.
	w.mem.calls.length = 0;
	const again = await writeFileBundle(split, w.records, w.opts);
	assert.equal(again.outcome, "unchanged");
	assert.equal(again.vectors.read, false);
	assert.deepEqual(puts(w.mem), []);

	// Without the part, the vectors are read again: the source's only.
	const whole = await writeFileBundle(w.file, w.records, w.opts);
	assert.equal(whole.vectors.read, true);
	assert.equal(whole.vectors.rows, total);
	assert.deepEqual(manifestOf(w.mem).vectors?.keys, [keys[0]]);
});

// ─── Half written ────────────────────────────────────────────────────────────

test("a write that stops before its manifest leaves the last bundle whole", async () => {
	const w = await world();
	await writeFileBundle(w.file, w.records, w.opts);
	const changed = w.records.map((r) => (r.kind === "segment" ? ({ ...r, text: `${(r as SegmentRecord).text}!` } as SourceRecord) : r));
	w.mem.faults.put = (path) => path.endsWith(MANIFEST_NAME);
	await assert.rejects(writeFileBundle(w.file, changed, w.opts), /storage refused/);
	assert.equal([...w.mem.files.keys()].filter((p) => p.startsWith(`${FOLDER}/segments.`)).length, 2, "the new section was written");
	const back = await readFileBundle(CANONICAL, { storage: w.mem.storage });
	sameRecords(back?.records ?? [], w.records);

	// A file's first write that stops before its manifest leaves no bundle at all.
	const fresh = { canonicalId: "trial:ghl:never-whole", source: null };
	await assert.rejects(writeFileBundle(fresh, [], w.opts));
	assert.equal(await readFileBundle(fresh.canonicalId, { storage: w.mem.storage }), null);
});

test("a bundle missing a section, or holding a damaged one, is refused as not complete", async () => {
	const w = await world();
	await writeFileBundle(w.file, w.records, w.opts);
	const m = manifestOf(w.mem);
	const frames = `${FOLDER}/${m.sections.frames?.path}`;
	const bytes = w.mem.files.get(frames)?.body as Uint8Array;

	await w.mem.storage.remove([frames]);
	await assert.rejects(readFileBundle(CANONICAL, { storage: w.mem.storage }), (e: unknown) => e instanceof BundleError && /missing: the bundle is not complete/.test(e.message));

	const damaged = new Uint8Array(bytes);
	damaged[damaged.length - 12] ^= 0xff;
	await w.mem.storage.put(frames, damaged, "application/gzip");
	await assert.rejects(readFileBundle(CANONICAL, { storage: w.mem.storage }), /not complete/);

	// A vector block cut short.
	await w.mem.storage.put(frames, bytes, "application/gzip");
	const block = `${FOLDER}/${m.vectors?.sections.look?.blocks[0].path}`;
	await w.mem.storage.put(block, (w.mem.files.get(block)?.body as Uint8Array).slice(0, 100), "application/octet-stream");
	await assert.rejects(readFileBundle(CANONICAL, { storage: w.mem.storage }), /not complete/);

	// A manifest whose record count is not the sections'.
	const lying = { ...m, records: { ...m.records, count: m.records.count + 1 } };
	await w.mem.storage.put(`${FOLDER}/${MANIFEST_NAME}`, new TextEncoder().encode(JSON.stringify(lying)), "application/json");
	await assert.rejects(readFileBundle(CANONICAL, { storage: w.mem.storage }), BundleError);
});

test("a bundle is deleted manifest first", async () => {
	const w = await world();
	await writeFileBundle(w.file, w.records, w.opts);
	const before = w.mem.files.size;
	w.mem.calls.length = 0;
	assert.deepEqual(await deleteFileBundle(CANONICAL, { storage: w.mem.storage }), { removed: before });
	const removes = w.mem.calls.filter((c) => c.op === "remove");
	assert.equal(removes[0].path, `${FOLDER}/${MANIFEST_NAME}`);
	assert.equal(w.mem.files.size, 0);
	assert.equal(await readFileBundle(CANONICAL, { storage: w.mem.storage }), null);
});

test("a folder is a canonical id, never a path", () => {
	assert.equal(bundleFolder(CANONICAL), `derived/${CANONICAL}`);
	assert.equal(bundleFolder("trial:ghl:66f2a9c4e1b7d30012ab45cd"), "derived/trial:ghl:66f2a9c4e1b7d30012ab45cd");
	for (const bad of ["", "../x", "a/b", "a/../../b", ".hidden", "x..y", "a b", "a\\b"]) assert.throws(() => bundleFolder(bad), BundleError, bad);
});

// ─── Where the bytes go ──────────────────────────────────────────────────────

/** Each function's body in supabase/schema.sql, by name. */
function schemaFunctionBodies(): Map<string, string> {
	const out = new Map<string, string>();
	for (const statement of SCHEMA_STATEMENTS) {
		const name = /^CREATE OR REPLACE FUNCTION "public"\."(\w+)"\(/.exec(statement)?.[1];
		const body = /\bAS (\$\w*\$)([\s\S]*)\1;\s*$/.exec(statement)?.[2];
		if (name && body) out.set(name, `${out.get(name) ?? ""}${body}`);
	}
	return out;
}

/** A LIKE pattern as a regular expression (% and _; the patterns here escape nothing). */
const likeRe = (pattern: string) => new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".")}$`);

test("every storage cap, usage sum and listing reads names under a user's prefix, so derived/ is never counted or shown", () => {
	const readers = [...schemaFunctionBodies()].filter(([, body]) => /storage\.objects/i.test(body));
	assert.deepEqual(readers.map(([name]) => name).sort(), [
		"get_pool_storage_usage",
		"get_user_storage_stats",
		"get_user_storage_usage",
		"list_user_storage_files",
		"resolve_user_storage_object",
	]);
	const user = "3f6c1d2e-8b4a-4c9f-a1e7-5d0b2c9e7f41";
	const other = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
	// The name filters each function applies, with the arguments its callers pass (a user's id, or `${id}/`).
	const patterns: Record<string, string[]> = {
		"o.name like p_user_prefix || '%'": [`${user}/%`],
		"o.name like p_user_id::text || '/%'": [`${user}/%`],
		"o.name like any (array(select u::text || '/%' from unnest(p_user_ids) as u))": [`${user}/%`, `${other}/%`],
	};
	for (const [name, body] of readers) {
		const filters = [...body.matchAll(/o\.name\s+like\s+[^\n]+/gi)].map((m) => m[0].replace(/\s+/g, " ").trim());
		assert.ok(filters.length > 0, `${name} filters storage.objects by name`);
		for (const filter of filters) assert.ok(filter in patterns, `${name} filters names with ${filter}`);
		// Every read of storage.objects in the body is under such a filter: as many name filters as reads.
		assert.equal(filters.length, [...body.matchAll(/from\s+storage\.objects/gi)].length, `${name}: one name filter a read`);
	}
	const bundlePaths = [`derived/${CANONICAL}/${MANIFEST_NAME}`, `derived/${CANONICAL}/segments.0123456789abcdef.json.gz`, `derived/${user}/look.0123456789abcdef.0.f32`];
	for (const like of Object.values(patterns).flat()) {
		for (const path of bundlePaths) assert.equal(likeRe(like).test(path), false, `${like} matches ${path}`);
		assert.equal(likeRe(like).test(like.replace(/%$/, "x.mp4")), true, `${like} matches a user's own file`);
	}

	// The callers pass a user's id, or a prefix made of one and a slash.
	const callers = [
		"lib/storage/post-media.ts",
		"lib/storage/quota.ts",
		"lib/storage/usage.ts",
		"lib/storage/pool.ts",
	];
	for (const file of callers) {
		const src = readFileSync(join(ROOT, file), "utf8");
		for (const m of src.matchAll(/(p_user_prefix):\s*([^,\n]+)/g)) {
			const value = m[2].trim();
			const template = /^`\$\{[\w.]+\}\/`$/.test(value);
			const named = /^\w+$/.test(value) && new RegExp(`const ${value}\\s*=\\s*\`\\$\\{[\\w.]+\\}/\`;`).test(src);
			assert.ok(template || named, `${file}: ${m[1]} is ${value}`);
		}
		for (const m of src.matchAll(/p_user_id:\s*([^,\n]+)/g)) assert.match(m[1].trim(), /^(userId|ownerId|user\.user_id)$/, `${file}: p_user_id is ${m[1]}`);
		for (const m of src.matchAll(/p_user_ids:\s*([^,\n]+)/g)) assert.match(m[1].trim(), /^\[\.\.\.memberIds\]$/, `${file}: p_user_ids is ${m[1]}`);
	}

	// Nothing counts storage.objects behind the app's back, and the bundle writer keeps no ledger row.
	assert.doesNotMatch(SCHEMA_SQL, /create\s+(or\s+replace\s+)?trigger[^;]*\bon\s+"?storage"?\."?objects/i);
	const writer = readFileSync(join(ROOT, "lib/source/store/bundle-files.ts"), "utf8");
	assert.doesNotMatch(writer, /from\(\s*["'](storage_objects|provider_file_index)["']/);
	assert.match(writer, /export const BUNDLE_BUCKET = POST_MEDIA_BUCKET_PRIVATE;/);
	assert.match(writer, /export const DERIVED_PREFIX = "derived\/";/);
});

// ─── Vectors ─────────────────────────────────────────────────────────────────

test("the vector sections are the by-file namespaces, read with every attribute their writers write", async () => {
	assert.deepEqual(VECTOR_SECTIONS.map((n) => VECTOR_SPECS[n].namespace).sort(), [...FILE_NAMESPACES].sort());
	const store = memoryStore();
	await seedVectors(store.fetch);
	for (const name of VECTOR_SECTIONS) {
		const spec = VECTOR_SPECS[name];
		// Written under the account's own name (helpers/store-account.ts), never the shared one.
		assert.ok(sentTo.has(ns(spec.namespace)), name);
		const rows = store.records(spec.namespace);
		assert.ok(rows.length > 0, name);
		assert.ok([...sentTo].every((n) => n.startsWith(`a${TEST_STORE_ACCOUNT}-`)), [...sentTo].join(", "));
		const allowed = new Set(["id", ...Object.keys(spec.schema)]);
		for (const row of rows) for (const key of Object.keys(row)) assert.ok(allowed.has(key), `${name}: the writers write ${key}, which the bundle would not read`);
		assert.equal(String((spec.schema as Record<string, { type?: string }>)[spec.attribute]?.type), `[${spec.dim}]f16`, name);
	}
});

// ─── The writer's hook ───────────────────────────────────────────────────────

function marksDb(rows: Rec[] = []) {
	const mem = memoryDb({ [RECORD_MARKS]: rows });
	return { mem, db: mem.client as SupabaseClient };
}

test("the records writer's extension point hands the hook what it takes, as they are", () => {
	// A compile-time check (the type check reads this file): write.ts's afterRecordsWritten forwards its arguments unchanged.
	const wire: (file: WrittenFile, records: readonly SourceRecord[], io: WrittenIo) => Promise<unknown> = afterRecordsWritten;
	assert.equal(typeof wire, "function");
});

test("the hook is off by default and writes nothing", async () => {
	assert.equal(sourceBundleWriteOn({}), false);
	assert.equal(sourceBundleWriteOn({ SOURCE_BUNDLE_WRITE: "0" }), false);
	assert.equal(sourceBundleWriteOn({ SOURCE_BUNDLE_WRITE: "true" }), true);
	const w = await world();
	const { mem, db } = marksDb();
	assert.equal(await afterRecordsWritten(w.file, w.records, { ...w.opts, db }), null);
	assert.equal(w.mem.calls.length, 0);
	assert.equal(mem.writes.length, 0);
});

test("the hook writes the bundle and notes it on the source address's mark", async () => {
	const w = await world();
	const { mem, db } = marksDb([{ provider: ADDRESS.provider, provider_file_id: ADDRESS.fileId, due_at: null, attempts: 0, bundle_attempts: 2, bundle_error: "earlier" }]);
	const out = await afterRecordsWritten(w.file, w.records, { ...w.opts, env: { ...ENV, SOURCE_BUNDLE_WRITE: "1" }, db });
	assert.equal(out?.outcome, "written");
	const mark = mem.tables[RECORD_MARKS][0];
	assert.equal(mark.bundle_at, new Date(w.opts.now()).toISOString());
	assert.equal(mark.bundle_error, null);
	assert.equal(mark.bundle_attempts, 0);
	assert.equal(mark.due_at, null, "the records' columns are the writer's");
});

test("a failed bundle write is kept on the mark and sets the file due again, until the limit", async () => {
	const w = await world();
	w.mem.faults.put = () => true;
	const env = { ...ENV, SOURCE_BUNDLE_WRITE: "1" };
	const { mem, db } = marksDb([{ provider: ADDRESS.provider, provider_file_id: ADDRESS.fileId, due_at: null, next_try_at: null, attempts: 0, bundle_attempts: 0 }]);
	const out = await afterRecordsWritten(w.file, w.records, { ...w.opts, env, db });
	assert.equal(out?.outcome, "failed");
	assert.match(String(out?.error), /storage refused/);
	let mark = mem.tables[RECORD_MARKS][0];
	assert.equal(mark.bundle_attempts, 1);
	assert.match(String(mark.bundle_error), /storage refused/);
	assert.equal(mark.due_at, new Date(w.opts.now()).toISOString(), "due again: the sweep writes the records, then the bundle");

	// At the limit the file waits for its next pass.
	mark.due_at = null;
	mark.bundle_attempts = BUNDLE_MAX_ATTEMPTS - 1;
	await afterRecordsWritten(w.file, w.records, { ...w.opts, env, db });
	mark = mem.tables[RECORD_MARKS][0];
	assert.equal(mark.bundle_attempts, BUNDLE_MAX_ATTEMPTS);
	assert.equal(mark.due_at, null);

	// A hook whose database fails too still returns, never throws.
	const broken = { from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "down" } }) }) }) }) }) } as unknown as SupabaseClient;
	const quiet = await afterRecordsWritten(w.file, w.records, { ...w.opts, env, db: broken });
	assert.equal(quiet?.outcome, "failed");
});
