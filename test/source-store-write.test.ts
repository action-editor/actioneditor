/**
 * Dual write
 * over the records test's 30-minute file, with the turbopuffer stand-in
 * (test/helpers/text-store.ts) and the identity functions' model
 * (test/helpers/identity-db.ts):
 *
 *   - SOURCE_STORE_WRITE off: no hook reaches the database or the store;
 *   - on: a pass's hook marks the file due and writes the records its rows
 *     make, as the builders make them, under its canonical id;
 *   - a second write changes nothing;
 *   - a store failure keeps the rows and the file due, and the sweep writes it
 *     once its wait is over;
 *   - a re-index with fewer rows removes the records it no longer makes;
 *   - the records are made from the file's first address that holds rows, and
 *     a pass on a part at an offset writes the whole file from every
 *     part's rows (the split cases: test/source-store-split-write.test.ts);
 *   - with SOURCE_CARD_VECTORS on too, a write queues the cards' first meaning
 *     job (the rest: test/source-store-card-vectors.test.ts);
 *   - deleting the last address removes the records, one of two does not;
 *   - a move forgets the old address, or keeps the records where identity
 *     joined the two.
 *
 * Records are compared one at a time (sameRecords): a whole-list deepEqual
 * that fails over thousands of records runs the process out of memory.
 * No network.
 *
 *   pnpm exec tsx --test test/source-store-write.test.ts
 */

import { ns, TEST_STORE_ACCOUNT } from "./helpers/store-account";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { SupabaseClient } from "@supabase/supabase-js";
import { addAlias } from "../lib/source/identity";
import { identityGone } from "../lib/source/identity-write";
import { forgetFile } from "../lib/source/store/forget";
import { storeFileKey } from "../lib/source/store/look";
import { PEOPLE_DIM, PERSON_NAMESPACE, SPEAKER_NAMESPACE, speakerId } from "../lib/source/store/people";
import { buildFileRecords, type EntityTagIn, type FileRows, recordFile, type SourceRecord } from "../lib/source/store/records";
import { CARD_NAMESPACE, TEXT_NAMESPACE } from "../lib/source/store/records/namespaces";
import type { CardRecord, RecordKind } from "../lib/source/store/records/types";
import { recordsAddressGone, recordsAfterPass, recordsBeforeForget, recordsBeforeForgetFiles, recordsMoved } from "../lib/source/store/records-hooks";
import { rekeyMovedFile } from "../lib/source/store/rekey";
import { turbopufferStore } from "../lib/source/store/store/tpuf";
import { CARD_MEANING_DIM } from "../lib/source/store/store/types";
import { resetStoreBreaker, type StoreFetch } from "../lib/source/store/turbopuffer";
import { MARK_GRACE_MS, markRecordsDue, RECORD_MARKS, retryDelayMs, sweepRecordMarks, writeFileRecords } from "../lib/source/store/write";
import { persistEntityTags } from "../lib/source/vision/entity-tags";
import { identityDb } from "./helpers/identity-db";
import { memoryDb, withStore } from "./helpers/look-store";
import { ADDRESS, type Fixture, fixture, OPTS, rowsOf } from "./helpers/source-store-fixture";
import { type TextStoreRequest, textStore } from "./helpers/text-store";

type Rec = Record<string, unknown>;
type Address = { provider: string; fileId: string };

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const ENV = { TURBOPUFFER_API_KEY: "test-key" };
/** A My Files copy of the same bytes, joined to the file by identity. */
const COPY = { provider: "SharedStorage", fileId: "user_2f9/my-files/talk.mp4" };
/** The fixture's file after a HighLevel move gave it a new media id. */
const MOVED = { provider: ADDRESS.provider, fileId: "66f2a9c4e1b7d30012ab99ff" };

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const aliasKey = (a: Address) => `${a.provider}\u0000${a.fileId}`;
const clone = <T>(rows: readonly T[]): T[] => rows.map((r) => structuredClone(r));
const unit = (axis: number, dim = CARD_MEANING_DIM) => Array.from({ length: dim }, (_, i) => (i === axis ? 1 : 0));

// Identity's own write sites stay off here: the records' writer names the addresses it writes.
delete process.env.SOURCE_IDENTITY_WRITE;

/** The rows the database keeps for the fixture's file. */
function tablesOf(fx: Fixture): Record<string, Rec[]> {
	return {
		source_vision_index: clone([fx.index]),
		external_media_transcripts: [
			{
				provider: ADDRESS.provider,
				provider_file_id: ADDRESS.fileId,
				transcript_status: "done",
				transcript_json: structuredClone(fx.transcript),
				clip_analysis_json: clone(fx.ideas),
				clip_analysis_status: "done",
				clip_analysis_updated_at: String(fx.index.indexed_at),
			},
		],
		source_card_builds: clone([fx.cardBuild]),
		source_speaker_turns: clone(fx.turns),
		source_moments: clone(fx.moments),
		source_text_regions: clone(fx.textRegions),
		source_object_tags: clone(fx.objectTags),
		source_entity_tags: clone(fx.entityTags),
		source_face_embeddings: clone(fx.faces),
		source_appearance_embeddings: clone(fx.appearance),
		source_speakers: clone(fx.speakers),
		source_cards: clone(fx.cards),
		source_card_signposts: clone(fx.cardSignposts),
		clip_links: clone(fx.links),
		[RECORD_MARKS]: [],
	};
}

/** source_files as write.ts deletes it: refused (23503, the aliases' foreign key) while an address names the file. */
function sourceFiles(identity: ReturnType<typeof identityDb>) {
	return {
		delete: () => ({
			eq: async (column: string, canonicalId: string) => {
				assert.equal(column, "canonical_id");
				if ([...identity.aliases.values()].some((a) => a.canonical_id === canonicalId)) {
					return { data: null, error: { code: "23503", message: 'update or delete on table "source_files" violates a foreign key constraint' } };
				}
				identity.files.delete(canonicalId);
				return { data: null, error: null };
			},
		}),
	};
}

interface World {
	fx: Fixture;
	fake: ReturnType<typeof textStore>;
	identity: ReturnType<typeof identityDb>;
	mem: ReturnType<typeof memoryDb>;
	db: SupabaseClient;
	/** Every table and function the code asked the database for, in order. */
	asked: string[];
}

/** The namespaces the requests named, as sent: the account's own (helpers/store-account.ts). */
const sentTo = new Set<string>();
/** A store behind the account's names: it is handed each request under the name the code gave, so it keeps its records by that. */
function accountStore(): ReturnType<typeof textStore> {
	const store = textStore();
	const fetch: typeof store.fetch = (url, init) => {
		sentTo.add(/\/v2\/namespaces\/([^/?]+)/.exec(url)?.[1] ?? "");
		return store.fetch(url.replace(/(\/v2\/namespaces\/)a[0-9a-f]{24}-/, "$1"), init);
	};
	return { ...store, fetch };
}

const upsert = (fake: ReturnType<typeof textStore>, namespace: string, rows: Rec[]) =>
	fake.fetch(`https://aws-us-east-1.turbopuffer.com/v2/namespaces/${ns(namespace)}`, { method: "POST", body: JSON.stringify({ upsert_rows: rows }) });

/** The fixture's file in the database, its people and voices in the store as a vision index left them. */
async function world(): Promise<World> {
	const { fx } = await fixture();
	const fake = accountStore();
	const identity = identityDb();
	const mem = memoryDb(tablesOf(fx));
	const asked: string[] = [];
	const ids = identity.db as unknown as { rpc: (fn: string, args: Rec) => unknown; from: (table: string) => unknown };
	const rows = mem.client as { from: (table: string) => unknown };
	const db = {
		rpc: (fn: string, args: Rec) => {
			asked.push(`rpc ${fn}`);
			return ids.rpc(fn, args);
		},
		from: (table: string) => {
			asked.push(table);
			if (table === "source_file_aliases") return ids.from(table);
			if (table === "source_files") return sourceFiles(identity);
			return rows.from(table);
		},
	} as unknown as SupabaseClient;
	const key = await storeFileKey(ADDRESS.provider, ADDRESS.fileId);
	await upsert(fake, PERSON_NAMESPACE.face, clone(fx.facePeople));
	await upsert(fake, PERSON_NAMESPACE.appearance, clone(fx.appearancePeople));
	await upsert(
		fake,
		SPEAKER_NAMESPACE,
		[0, 1].map((voice) => ({ id: speakerId(key, voice), file: key, model: String(fx.index.speakers_model), speaker: voice, v: unit(voice, PEOPLE_DIM.face) })),
	);
	fake.requests.length = 0;
	resetStoreBreaker();
	return { fx, fake, identity, mem, db, asked };
}

/** Run with SOURCE_STORE_WRITE on or off, a store key set, and the store's requests sent to `fetch`. */
async function flag<T>(on: boolean, fetch: StoreFetch, fn: () => Promise<T>): Promise<T> {
	const was = process.env.SOURCE_STORE_WRITE;
	if (on) process.env.SOURCE_STORE_WRITE = "1";
	else delete process.env.SOURCE_STORE_WRITE;
	try {
		return await withStore(fetch, fn);
	} finally {
		if (was === undefined) delete process.env.SOURCE_STORE_WRITE;
		else process.env.SOURCE_STORE_WRITE = was;
	}
}

const canonicalOf = (w: World, a: Address = ADDRESS): string => {
	const id = w.identity.aliases.get(aliasKey(a))?.canonical_id;
	assert.ok(id, `${a.provider} ${a.fileId} names a file`);
	return id;
};

/** The records the builders make of these rows under `canonicalId`, in id order. */
async function built(w: World, canonicalId: string, rows: FileRows = rowsOf(w.fx), address: Address = ADDRESS): Promise<SourceRecord[]> {
	const file = await recordFile(canonicalId);
	return buildFileRecords(file, rows, { ...OPTS, address, momentsModel: String(w.fx.index.moments_model) }).sort(byId);
}

/** The fixture's rows once a move gave the file MOVED's id, as replace_storage_ref leaves them (none of the fixture's ideas or words names the id). */
const movedRows = (fx: Fixture): FileRows => JSON.parse(JSON.stringify(rowsOf(fx)).split(ADDRESS.fileId).join(MOVED.fileId)) as FileRows;

/** What the store holds of a file, as records, in id order. */
async function held(w: World, canonicalId: string): Promise<SourceRecord[]> {
	const out = await turbopufferStore({ env: ENV, fetch: w.fake.fetch }).fileRecords(canonicalId, { internal: true });
	assert.equal(out.complete, true);
	return out.items;
}

/** The same records in the same order, one at a time: a failure names the first difference. */
function sameRecords(actual: readonly SourceRecord[], expected: readonly SourceRecord[], what: string): void {
	const want = new Set(expected.map((r) => r.id));
	const got = new Set(actual.map((r) => r.id));
	const missing = expected.filter((r) => !got.has(r.id)).map((r) => r.id);
	const extra = actual.filter((r) => !want.has(r.id)).map((r) => r.id);
	assert.deepEqual(
		{ records: actual.length, missing: missing.slice(0, 3), extra: extra.slice(0, 3) },
		{ records: expected.length, missing: [], extra: [] },
		what,
	);
	actual.forEach((r, i) => {
		assert.equal(r.id, expected[i].id, `${what}: in id order`);
		assert.deepEqual(r, expected[i], `${what}: ${r.id}`);
	});
}

const noRecords = (records: readonly SourceRecord[], what: string) =>
	assert.equal(records.length, 0, `${what}: ${records.length} left, ${records.slice(0, 3).map((r) => r.id)}`);

const markOf = (w: World, a: Address = ADDRESS) => w.mem.tables[RECORD_MARKS].find((m) => m.provider === a.provider && m.provider_file_id === a.fileId);
/** Requests by method, namespace and path: a failure lists them without their bodies. */
const named = (requests: readonly TextStoreRequest[]) => requests.map((r) => `${r.method} ${r.namespace}${r.path}`);
/** A request that writes or removes records or card meaning vectors. */
const touchesRecords = (r: TextStoreRequest) => (r.namespace === TEXT_NAMESPACE || r.namespace === CARD_NAMESPACE) && r.path === "";
const removes = (r: TextStoreRequest) => touchesRecords(r) && (r.body.delete_by_filter !== undefined || r.body.deletes !== undefined);
/** What the text namespace holds, whole, to show nothing was rewritten. */
const textRows = (w: World) => JSON.stringify(w.fake.rows(TEXT_NAMESPACE));
const kinds = (records: readonly SourceRecord[]) => {
	const out: Partial<Record<RecordKind, number>> = {};
	for (const r of records) out[r.kind] = (out[r.kind] ?? 0) + 1;
	return out;
};

/** The console's warnings while `fn` runs. */
async function warnings<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
	const lines: string[] = [];
	const real = console.warn;
	console.warn = (...args: unknown[]) => {
		lines.push(args.map(String).join(" "));
	};
	try {
		return { value: await fn(), lines };
	} finally {
		console.warn = real;
	}
}

/** What replace_storage_ref does at a move (supabase/schema.sql): these columns name the new id. Marks and aliases are not in its list. */
function replaceStorageRef(tables: Record<string, Rec[]>, from: string, to: string): void {
	const columns: Record<string, string[]> = {
		external_media_transcripts: ["provider_file_id"],
		source_vision_index: ["provider_file_id"],
		source_face_embeddings: ["provider_file_id"],
		source_appearance_embeddings: ["provider_file_id"],
		source_entity_tags: ["provider_file_id"],
		source_object_tags: ["provider_file_id"],
		source_text_regions: ["provider_file_id"],
		source_moments: ["provider_file_id", "still_url"],
		source_speakers: ["provider_file_id"],
		source_speaker_turns: ["provider_file_id"],
		source_cards: ["provider_file_id"],
		source_card_signposts: ["provider_file_id", "key"],
		source_card_builds: ["provider_file_id"],
		clip_links: ["a_file_id", "b_file_id"],
	};
	for (const [table, names] of Object.entries(columns)) {
		for (const row of tables[table] ?? []) {
			for (const c of names) if (typeof row[c] === "string") row[c] = (row[c] as string).split(from).join(to);
		}
	}
}

// ─── Off ─────────────────────────────────────────────────────────────────────

test("with SOURCE_STORE_WRITE off no hook reaches the database or the store", async () => {
	const sent: string[] = [];
	const refuse: StoreFetch = async (url) => {
		sent.push(url);
		throw new Error(`no store request with the flag off: ${url}`);
	};
	const trap = new Proxy(
		{},
		{
			get: (_t, name) => {
				throw new Error(`no database call with the flag off: ${String(name)}`);
			},
		},
	) as SupabaseClient;
	await flag(false, refuse, async () => {
		await recordsAfterPass(trap, [ADDRESS], "test pass");
		await recordsBeforeForget(trap, { fileId: ADDRESS.fileId });
		await recordsBeforeForget(trap, { fileId: ADDRESS.fileId, providers: [ADDRESS.provider] });
		await recordsBeforeForgetFiles(trap, [ADDRESS]);
		await recordsAddressGone(trap, ADDRESS, "test delete");
		await recordsMoved(trap, ADDRESS.fileId, MOVED.fileId);
	});
	assert.deepEqual(sent, []);

	// Call sites, whole: their own work, and nothing of the records'.
	const w = await world();
	const movedKey = await storeFileKey(MOVED.provider, MOVED.fileId);
	await flag(false, w.fake.fetch, async () => {
		await persistEntityTags(w.db, { provider: ADDRESS.provider, fileId: ADDRESS.fileId, tags: [{ tSec: 30, kind: "person", label: "Jane Doe", score: 0.9 }] });
		await identityGone(w.db, COPY, { what: "test delete" });
		// A HighLevel move: the rows name the new id, then the store's address-keyed records follow it.
		replaceStorageRef(w.mem.tables, ADDRESS.fileId, MOVED.fileId);
		await rekeyMovedFile(w.db, ADDRESS.fileId, MOVED.fileId);
		assert.deepEqual([...new Set(w.fake.rows(PERSON_NAMESPACE.face).map((r) => r.file))], [movedKey]);
		await forgetFile(w.db, { fileId: MOVED.fileId, providers: [MOVED.provider] });
	});
	assert.ok(w.mem.tables.source_entity_tags.some((t) => t.label === "Jane Doe"));
	assert.equal(w.mem.tables.source_vision_index.length, 0, "the delete removed the rows");
	assert.equal(w.fake.rows(PERSON_NAMESPACE.face).length, 0, "and the store's people");
	assert.deepEqual(
		w.asked.filter((t) => t === RECORD_MARKS || t.startsWith("rpc ") || t.startsWith("source_file")),
		[],
	);
	assert.deepEqual(named(w.fake.requests.filter((r) => r.namespace === TEXT_NAMESPACE || r.namespace === CARD_NAMESPACE)), []);
	assert.equal(w.identity.calls.length, 0);
});

test("every pass that saves a file's rows calls a hook, and nothing but the hooks loads the writer", () => {
	const sites: Array<[string, RegExp, number]> = [
		// The index's finishes (a whole result, a chunked index, a batch's people, a face re-index's changed files).
		["lib/source/vision/persist.ts", /await recordsAfterPass\(/g, 4],
		["lib/source/vision/moments.ts", /await recordsAfterPass\(/g, 2],
		["lib/source/vision/speakers.ts", /await recordsAfterPass\(supabase, \[file\], "speakers"\)/g, 2],
		["lib/source/vision/entity-tags.ts", /await recordsAfterPass\(/g, 1],
		["lib/source/vision/reindex.ts", /await recordsAfterPass\(supabase, jobFiles\(job\.args\), "scene spans"\)/g, 1],
		["lib/cards/store.ts", /await recordsAfterPass\(/g, 2],
		["lib/clip/links/store.ts", /await recordsAfterPass\(supabase, \[file\], "links"\)/g, 2],
		["lib/fleet/transcribe-persist.ts", /await recordsAfterPass\(supabase, \[file\], "transcript"\)/g, 1],
		// Words copied from another upload of the same name: a library sibling's.
		["lib/pipeline/agent/existing-transcripts.ts", /if \(!error\) await recordsAfterPass\(opts\.supabase, \[\{ provider: opts\.provider, fileId: opts\.fileId \}\], "adopted transcript"\);/g, 1],
		// The clip-ideas save.
		["lib/clip/ideas-data.ts", /await recordsAfterPass\(/g, 1],
		["app/api/external-transcripts/route.ts", /await recordsAfterPass\(/g, 1],
		["lib/mcp/tools/transcripts.ts", /await recordsAfterPass\(/g, 1],
		["lib/mcp/tools/clips.ts", /await ideasSaved\(ctx, provider, fileId\);/g, 2],
		["lib/source/store/forget.ts", /await recordsBeforeForget(Files)?\(supabase, files?\);/g, 2],
		["lib/source/store/rekey.ts", /await recordsMoved\(supabase, oldId, newId\);/g, 1],
		["lib/source/identity-write.ts", /await recordsAddressGone\(db, address, opts\.what\);/g, 1],
	];
	for (const [path, re, n] of sites) {
		const source = read(path);
		assert.equal(source.match(re)?.length ?? 0, n, path);
		assert.doesNotMatch(source, /^import (?!type )[^;]*source-store\/write"/m, `${path} reaches the writer only through the hooks`);
	}
	// The face re-index rewrites only the files whose faces changed.
	assert.match(read("lib/source/vision/persist.ts"), /if \(outcome\.faces \|\| outcome\.legacyRows\) changed\.push\(ref\);/);
	// The tab's transcript save: a finished transcript or saved ideas, after the row is written.
	const route = read("app/api/external-transcripts/route.ts");
	assert.ok(route.indexOf('"tab transcript"') > route.indexOf("if (upsertError)"));
	// A delete's records go before its rows (lib/source/store/forget.ts), and a move's after the store's own records moved (rekey.ts).
	const forget = read("lib/source/store/forget.ts");
	assert.ok(forget.indexOf("await recordsBeforeForget(supabase, file);") < forget.indexOf("await indexedProviders("));
	assert.ok(forget.indexOf("await recordsBeforeForgetFiles(supabase, files);") < forget.indexOf("await fanOutExisting(f, () => clearStoreKeys([key], opts));"));
	assert.match(read("lib/source/store/rekey.ts"), /\} finally \{[^}]*await recordsMoved\(supabase, oldId, newId\);\s*\}/);
	const hooks = read("lib/source/store/records-hooks.ts");
	assert.doesNotMatch(hooks, /^import (?!type )[^;]*"\.\/write"/m);
	assert.equal(hooks.match(/await import\("\.\/write"\)/g)?.length, 5);
	assert.equal(hooks.match(/sourceStoreWriteOn\(\)/g)?.length, 5, "each hook checks the flag first");
	const upkeep = read("lib/fleet/upkeep.ts");
	assert.doesNotMatch(upkeep, /sweepRecordMarks|import\("@\/lib\/(source|storage|my-files)\//, "the upkeep pass reconciles no stored data");
	assert.ok(!existsSync(join(process.cwd(), "app/api/cron/source-store-backfill")), "no cron either: a lost write waits for the file's next pass");
});

// ─── On ──────────────────────────────────────────────────────────────────────

test("on, a pass's hook marks the file due, then writes the records its rows make under its canonical id", async () => {
	const w = await world();
	const before = Date.now();
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "test pass"));
	const canonical = canonicalOf(w);
	assert.equal(w.identity.calls.find((c) => c.fn === "source_file_ids")?.args.p_create, true, "the first ask names the address's file");
	assert.ok(w.identity.files.has(canonical));
	const expected = await built(w, canonical);
	assert.ok(expected.length > 2500);
	sameRecords(await held(w, canonical), expected, "the store");
	const key = (await recordFile(canonical)).key;
	assert.ok(w.fake.rows(TEXT_NAMESPACE).every((r) => r.file === key));
	// Every request, the seeding of the people and voices included, named the account's own namespaces, never the shared names.
	assert.ok(sentTo.has(ns(TEXT_NAMESPACE)) && sentTo.has(ns(PERSON_NAMESPACE.face)) && sentTo.has(ns(SPEAKER_NAMESPACE)));
	assert.ok([...sentTo].every((n) => n.startsWith(`a${TEST_STORE_ACCOUNT}-`)), [...sentTo].join(", "));
	// The writer changes no row of the file's: only its mark.
	assert.deepEqual([...new Set(w.mem.writes.map((x) => x.table))], [RECORD_MARKS]);
	const mark = markOf(w);
	assert.equal(mark?.due_at, null);
	assert.equal(mark?.next_try_at, null);
	assert.equal(mark?.attempts, 0);
	assert.equal(mark?.error, null);
	assert.ok(Date.parse(String(mark?.records_at)) >= before, "records_at is when the pass marked the rows it wrote");
});

test("a second write of unchanged rows writes nothing and removes nothing, in 14 small requests", async () => {
	const w = await world();
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "first"));
	const canonical = canonicalOf(w);
	const stored = textRows(w);
	const n = w.fake.requests.length;
	const again = await flag(true, w.fake.fetch, () => writeFileRecords(w.db, ADDRESS));
	assert.deepEqual(again, { address: ADDRESS, outcome: "written", canonicalId: canonical, records: (await built(w, canonical)).length, written: 0, removed: 0, refused: 0 });
	assert.ok(textRows(w) === stored, "the store's rows are as they were");
	// Three people reads, two conditional writes (2,000 records a request), one id listing per kind.
	assert.deepEqual(
		named(w.fake.requests.slice(n)).sort(),
		[
			`POST ${PERSON_NAMESPACE.appearance}/query`,
			`POST ${PERSON_NAMESPACE.face}/query`,
			`POST ${SPEAKER_NAMESPACE}/query`,
			...Array(9).fill(`POST ${TEXT_NAMESPACE}/query`),
			`POST ${TEXT_NAMESPACE}`,
			`POST ${TEXT_NAMESPACE}`,
		].sort(),
	);
	// The same through the hook.
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "again"));
	assert.ok(textRows(w) === stored, "the store's rows are as they were");
	assert.equal(markOf(w)?.due_at, null);
});

test("a hook site whole: new names on the file rewrite its frames, and the records match the rows it now holds", async () => {
	const w = await world();
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "first"));
	const canonical = canonicalOf(w);
	const before = await held(w, canonical);
	await flag(true, w.fake.fetch, () =>
		persistEntityTags(w.db, {
			provider: ADDRESS.provider,
			fileId: ADDRESS.fileId,
			tags: [
				{ tSec: 30, kind: "person", label: "Jane Doe", score: 0.9 },
				{ tSec: 1204, kind: "product", label: "Acme Laptop Stand", score: 0.8 },
			],
		}),
	);
	const base = rowsOf(w.fx);
	const now: FileRows = { ...base, vision: { ...base.vision, entityTags: w.mem.tables.source_entity_tags as unknown as EntityTagIn[] } };
	const after = await held(w, canonical);
	sameRecords(after, await built(w, canonical, now), "the store");
	assert.ok(!isDeepStrictEqual(after, before), "the frames' names changed");
	assert.equal(markOf(w)?.due_at, null);
});

test("a store failure keeps the rows and the file due, with one clear line; the sweep writes it once its wait is over", async () => {
	const w = await world();
	const rowsOnly = () => JSON.stringify(Object.entries(w.mem.tables).filter(([t]) => t !== RECORD_MARKS));
	const saved = rowsOnly();
	let down = true;
	const flaky: StoreFetch = (url, init) =>
		down && url.endsWith(`/v2/namespaces/${ns(TEXT_NAMESPACE)}`) && init.method === "POST"
			? Promise.resolve(new Response("upstream failed", { status: 503 }))
			: w.fake.fetch(url, init);
	const marked = Date.now();
	const { lines } = await warnings(() => flag(true, flaky, () => recordsAfterPass(w.db, [ADDRESS], "test pass")));
	assert.equal(lines.length, 1, lines.join("\n"));
	assert.match(
		lines[0],
		/^\[source-store\] records of ghl 66f2a9c4e1b7d30012ab45cd not written \(try 1\); the file stays due for the sweep: turbopuffer POST source-text-v1 503: upstream failed$/,
	);
	const failed = { ...markOf(w) };
	assert.ok(Date.parse(String(failed.due_at)) >= marked);
	assert.equal(failed.attempts, 1);
	assert.match(String(failed.error), /503/);
	assert.equal(Date.parse(String(failed.next_try_at)) - Date.parse(String(failed.updated_at)), retryDelayMs(1));
	assert.equal(retryDelayMs(1), 10 * 60_000);
	assert.equal(w.fake.rows(TEXT_NAMESPACE).length, 0, "nothing was written");
	assert.ok(rowsOnly() === saved, "the rows are as the pass saved them");

	// Before its wait is over the sweep leaves it.
	const early = await flag(true, w.fake.fetch, () => sweepRecordMarks(w.db, { budgetMs: 60_000, maxFiles: 20 }));
	assert.deepEqual(early, { files: 0, written: 0, skipped: 0, failed: 0, left: 0, errors: [] });
	// The store answers again.
	down = false;
	resetStoreBreaker();
	const later = () => Date.now() + retryDelayMs(1) + 1000;
	const swept = await flag(true, flaky, () => sweepRecordMarks(w.db, { budgetMs: 60_000, maxFiles: 20, now: later }));
	assert.deepEqual(swept, { files: 1, written: 1, skipped: 0, failed: 0, left: 0, errors: [] });
	const canonical = canonicalOf(w);
	sameRecords(await held(w, canonical), await built(w, canonical), "the store");
	const done = markOf(w);
	assert.equal(done?.due_at, null);
	assert.equal(done?.attempts, 0);
	assert.equal(done?.error, null);
	assert.equal(done?.records_at, failed.due_at, "records_at is when the rows it wrote were marked");
	assert.deepEqual(await flag(true, w.fake.fetch, () => sweepRecordMarks(w.db, { budgetMs: 60_000, maxFiles: 20, now: later })), {
		files: 0,
		written: 0,
		skipped: 0,
		failed: 0,
		left: 0,
		errors: [],
	});
});

test("the sweep takes the oldest due files first, stops at its count and its budget, and leaves a file after 12 failed tries", async () => {
	const w = await world();
	const t0 = Date.parse("2026-11-16T09:00:00.000Z");
	const others = [1, 2, 3].map((n) => ({ provider: "HighLevel", fileId: `nothing-${n}` }));
	// Marked a minute apart, the last first.
	for (const [i, a] of [...others].reverse().entries()) await markRecordsDue(w.db, [a], { now: () => t0 + i * 60_000 });
	const at = () => t0 + MARK_GRACE_MS + 10 * 60_000;
	await flag(true, w.fake.fetch, async () => {
		assert.deepEqual(await sweepRecordMarks(w.db, { budgetMs: 0, maxFiles: 20, now: at }), { files: 0, written: 0, skipped: 0, failed: 0, left: 3, errors: [] });
		// Addresses with no rows: nothing to write, nothing removed, and no longer due.
		assert.deepEqual(await sweepRecordMarks(w.db, { budgetMs: 60_000, maxFiles: 2, now: at }), { files: 2, written: 0, skipped: 2, failed: 0, left: 0, errors: [] });
	});
	assert.deepEqual(
		others.map((a) => markOf(w, a)?.due_at === null),
		[false, true, true],
		"the two marked first went first",
	);
	assert.match(String(markOf(w, others[1])?.error), /^skipped: no address of the file holds rows/);
	assert.deepEqual(named(w.fake.requests.filter(touchesRecords)), []);
	// A file that failed 12 times waits for its next pass.
	Object.assign(markOf(w, others[0]) as Rec, { attempts: 12 });
	assert.deepEqual(await flag(true, w.fake.fetch, () => sweepRecordMarks(w.db, { budgetMs: 60_000, maxFiles: 20, now: at })), {
		files: 0,
		written: 0,
		skipped: 0,
		failed: 0,
		left: 0,
		errors: [],
	});
	await markRecordsDue(w.db, [others[0]], { now: at });
	assert.equal(markOf(w, others[0])?.attempts, 0, "a new pass starts the count again");
});

test("a re-index with fewer rows removes the records they no longer make, and a dropped card's meaning vector", async () => {
	const w = await world();
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "first"));
	const canonical = canonicalOf(w);
	const full = await built(w, canonical);
	// What a re-index found: captions to 15 minutes only, no ideas, one card fewer.
	const dropped = w.mem.tables.source_cards[5];
	w.mem.tables.source_moments = w.mem.tables.source_moments.filter((m) => Number(m.t_sec) < 900);
	w.mem.tables.source_cards = w.mem.tables.source_cards.filter((c) => c !== dropped);
	w.mem.tables.source_card_signposts = w.mem.tables.source_card_signposts.filter((s) => s.card_id !== dropped.id);
	w.mem.tables.external_media_transcripts[0].clip_analysis_json = [];
	const base = rowsOf(w.fx);
	const cards = base.cards as NonNullable<FileRows["cards"]>;
	const fewer: FileRows = {
		...base,
		vision: { ...base.vision, moments: (base.vision?.moments ?? []).filter((m) => Number((m as unknown as Rec).t_sec) < 900) },
		cards: {
			...cards,
			cards: cards.cards.filter((c) => (c as unknown as Rec).id !== dropped.id),
			signposts: (cards.signposts ?? []).filter((s) => (s as unknown as Rec).card_id !== dropped.id),
		},
		ideas: [],
	};
	const expected = await built(w, canonical, fewer);
	const kept = new Set(expected.map((r) => r.id));
	const gone = full.filter((r) => !kept.has(r.id));
	assert.equal(gone.filter((r) => r.kind === "idea").length, kinds(full).idea, "every idea goes");
	assert.ok(gone.some((r) => r.kind === "card"));
	// A meaning vector for a card that goes and for one that stays.
	const cardGone = gone.find((r) => r.kind === "card") as CardRecord;
	const cardKept = expected.find((r) => r.kind === "card") as CardRecord;
	await turbopufferStore({ env: ENV, fetch: w.fake.fetch }).putCardVectors(
		[cardGone, cardKept].map((card, i) => ({ card, vector: unit(i) })),
		"bge-small-test",
	);
	const result = await flag(true, w.fake.fetch, () => writeFileRecords(w.db, ADDRESS));
	assert.equal(result.outcome, "written");
	assert.equal(result.removed, gone.length);
	sameRecords(await held(w, canonical), expected, "the store");
	assert.deepEqual(
		w.fake.rows(CARD_NAMESPACE).map((r) => r.id),
		[cardKept.id],
	);
});

test("a pass on another address of the file makes the records from the first address that holds rows", async () => {
	const w = await world();
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "first"));
	const file = canonicalOf(w);
	const before = await held(w, file);
	const stored = textRows(w);
	assert.equal((await addAlias(w.db, ADDRESS, COPY)).outcome, "joined");
	// The copy has a transcript of its own (a tab transcribed it): fewer words, no ideas.
	w.mem.tables.external_media_transcripts.push({
		provider: COPY.provider,
		provider_file_id: COPY.fileId,
		transcript_status: "done",
		transcript_json: { ...structuredClone(w.fx.transcript), words: clone(w.fx.transcript.words.slice(0, 200)) },
		clip_analysis_json: null,
		clip_analysis_status: null,
		clip_analysis_updated_at: null,
	});
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [COPY], "tab transcript"));
	sameRecords(await held(w, file), before, "the records");
	assert.ok(textRows(w) === stored, "nothing rewritten: two addresses never take turns");
	assert.equal(markOf(w, COPY)?.due_at, null);
	assert.equal(markOf(w, COPY)?.error, "made from the rows of ghl 66f2a9c4e1b7d30012ab45cd, the file's first address with rows");
});

test("a pass on an address that starts into its file (a split part, C7) writes the whole file from every part's rows: a part with none changes nothing", async () => {
	const w = await world();
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "first"));
	const canonical = canonicalOf(w);
	const stored = textRows(w);
	const part = { provider: ADDRESS.provider, fileId: "66f2a9c4e1b7d30012ab77aa" };
	assert.equal((await addAlias(w.db, ADDRESS, part, { offsetMs: 600_000 })).outcome, "joined");
	const n = w.fake.requests.length;
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [part], "test pass"));
	// Part 1's rows alone make the records they made as a whole file: nothing written or removed.
	sameRecords(await held(w, canonical), await built(w, canonical), "the store");
	assert.ok(textRows(w) === stored, "nothing rewritten");
	assert.deepEqual(named(w.fake.requests.slice(n).filter(removes)), []);
	assert.equal(markOf(w, part)?.due_at, null);
	assert.equal(markOf(w, part)?.error, "a split file, written whole from 1 of its 2 part(s)");
});

test("with SOURCE_CARD_VECTORS on too, a records write queues nothing: card meaning vectors are made from a button, on a person's own machine", async () => {
	const w = await world();
	const env = { ...ENV, SOURCE_STORE_WRITE: "1", SOURCE_CARD_VECTORS: "1" };
	const result = await flag(true, w.fake.fetch, () => writeFileRecords(w.db, ADDRESS, { env, fetch: w.fake.fetch }));
	assert.equal(result.outcome, "written");
	assert.equal(w.mem.tables.mcp_jobs?.length ?? 0, 0, "no job");
	assert.deepEqual(
		Object.keys(markOf(w) ?? {}).filter((k) => k.startsWith("vectors_")),
		[],
		"no wait recorded",
	);
	assert.deepEqual(named(w.fake.requests.filter((r) => r.namespace === CARD_NAMESPACE)), []);
	assert.equal(markOf(w)?.due_at, null, "the records mark settled as before");
});

// ─── Deletes and moves ───────────────────────────────────────────────────────

test("deleting the file's last address removes its records, card vectors included, then the address and the identity row", async () => {
	const w = await world();
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "first"));
	const canonical = canonicalOf(w);
	const key = (await recordFile(canonical)).key;
	const card = (await held(w, canonical)).find((r) => r.kind === "card") as CardRecord;
	await turbopufferStore({ env: ENV, fetch: w.fake.fetch }).putCardVectors([{ card, vector: unit(0) }], "bge-small-test");
	// The steps' order, with the store's removal of the file's records among the database calls.
	const logged: StoreFetch = (url, init) => {
		if (url.endsWith(`/v2/namespaces/${ns(TEXT_NAMESPACE)}`) && String(init.body).includes('"delete_by_filter"')) w.asked.push("store: the file's records removed");
		return w.fake.fetch(url, init);
	};
	await flag(true, logged, () => forgetFile(w.db, { fileId: ADDRESS.fileId, providers: [ADDRESS.provider] }));
	noRecords(await held(w, canonical), "the store");
	assert.equal(w.fake.rows(CARD_NAMESPACE).filter((r) => r.file === key).length, 0, "and the card vectors");
	assert.equal(w.identity.aliases.size, 0);
	assert.equal(w.identity.files.has(canonical), false);
	assert.equal(markOf(w), undefined);
	assert.equal(w.mem.tables.source_vision_index.length, 0, "the delete went on to remove the rows");
	// The records went while the address still named the file (a failure in between is tried again), then the address, the identity row, and the rows.
	const steps = w.asked.slice(w.asked.indexOf("store: the file's records removed"));
	assert.equal(steps[0], "store: the file's records removed");
	const alias = steps.indexOf("rpc source_file_remove_alias");
	const identity = steps.indexOf("source_files");
	assert.ok(alias > 0 && identity > alias, steps.join(", "));
	assert.ok(steps.lastIndexOf("source_vision_index") > identity, "the index rows after both");
});

test("deleting one of two addresses keeps the records", async () => {
	// The copy goes: the records were made from the first address's rows, and nothing is rewritten.
	const w = await world();
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "first"));
	const canonical = canonicalOf(w);
	const expected = await built(w, canonical);
	assert.equal((await addAlias(w.db, ADDRESS, COPY)).outcome, "joined");
	const n = w.fake.requests.length;
	await flag(true, w.fake.fetch, () => identityGone(w.db, COPY, { what: "test delete" }));
	sameRecords(await held(w, canonical), expected, "the store");
	assert.deepEqual(named(w.fake.requests.slice(n).filter(touchesRecords)), [], "no record written or removed");
	assert.deepEqual([...w.identity.aliases.keys()], [aliasKey(ADDRESS)]);
	assert.ok(w.identity.files.has(canonical));

	// The first address goes while the copy, which holds no rows, still names the bytes: the records describe them, and stay.
	const v = await world();
	await flag(true, v.fake.fetch, () => recordsAfterPass(v.db, [ADDRESS], "first"));
	const file = canonicalOf(v);
	const before = await held(v, file);
	await addAlias(v.db, ADDRESS, COPY);
	await flag(true, v.fake.fetch, () => forgetFile(v.db, { fileId: ADDRESS.fileId, providers: [ADDRESS.provider] }));
	sameRecords(await held(v, file), before, "the store");
	assert.deepEqual([...v.identity.aliases.keys()], [aliasKey(COPY)]);
	assert.ok(v.identity.files.has(file));
	assert.equal(markOf(v), undefined, "the deleted address's mark went");
	const copy = markOf(v, COPY);
	assert.equal(copy?.due_at, null);
	assert.match(String(copy?.error), /^skipped: no address of the file holds rows/);
});

test("a move with identity off: the old address is forgotten, and the new one written as a file of its own", async () => {
	// HighLevel's order (integrations/highlevel/media-relocate.ts): the rows name the new id, the store's records follow it, then the original goes.
	const w = await world();
	await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "first"));
	const old = canonicalOf(w);
	replaceStorageRef(w.mem.tables, ADDRESS.fileId, MOVED.fileId);
	await flag(true, w.fake.fetch, async () => {
		await rekeyMovedFile(w.db, ADDRESS.fileId, MOVED.fileId);
		await identityGone(w.db, ADDRESS, { what: "HighLevel move" });
	});
	const moved = canonicalOf(w, MOVED);
	assert.notEqual(moved, old);
	noRecords(await held(w, old), "the old file");
	assert.equal(w.identity.aliases.has(aliasKey(ADDRESS)), false);
	assert.equal(w.identity.files.has(old), false);
	// The people and voices moved with the address's key, so the person records are whole.
	sameRecords(await held(w, moved), await built(w, moved, movedRows(w.fx), MOVED), "the new file");
	assert.equal(markOf(w), undefined);
	assert.equal(markOf(w, MOVED)?.due_at, null);
});

for (const [order, steps] of [
	["HighLevel's: the rekey, then the original goes", ["rekey", "gone"]],
	["the other order: the original goes, then the rekey", ["gone", "rekey"]],
] as const) {
	test(`a move identity joined (${order}) keeps the records under the file's id and removes none`, async () => {
		const w = await world();
		await flag(true, w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "first"));
		const file = canonicalOf(w);
		const ids = (await held(w, file)).map((r) => r.id);
		// identityCopied, then replace_storage_ref.
		assert.equal((await addAlias(w.db, ADDRESS, MOVED)).outcome, "joined");
		replaceStorageRef(w.mem.tables, ADDRESS.fileId, MOVED.fileId);
		const n = w.fake.requests.length;
		await flag(true, w.fake.fetch, async () => {
			for (const step of steps) {
				if (step === "rekey") await rekeyMovedFile(w.db, ADDRESS.fileId, MOVED.fileId);
				else await identityGone(w.db, ADDRESS, { what: "test move" });
			}
		});
		assert.deepEqual([...w.identity.aliases.keys()], [aliasKey(MOVED)]);
		assert.equal(canonicalOf(w, MOVED), file);
		assert.ok(w.identity.files.has(file));
		const now = await held(w, file);
		assert.ok(
			isDeepStrictEqual(
				now.map((r) => r.id),
				ids,
			),
			"the same records",
		);
		sameRecords(now, await built(w, file, movedRows(w.fx), MOVED), "made from the new address's rows");
		assert.deepEqual(named(w.fake.requests.slice(n).filter(removes)), [], "nothing removed");
		assert.equal(markOf(w), undefined);
		assert.equal(markOf(w, MOVED)?.due_at, null);
	});
}
