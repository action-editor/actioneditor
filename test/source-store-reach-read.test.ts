/**
 * The second records-backed readers (plan D5: search, similar, hubs, related;
 * "Second reader switches: what is built"), over the baselines' synthetic
 * files: rows in the in-memory database, their records in the in-memory
 * bundle store. A request over a mixed reach answers the current files from
 * records and every other file from rows in one answer, and the rows' search
 * functions are never asked about a current file; a fully current reach asks
 * them nothing. A store that does not answer, or a write that begins while
 * the records are read, sends files to rows, counted; the passes not searched
 * are still named; with the flags off nothing of the store, the marks or the
 * gate is touched. Hubs count every signpost on records where the rows stop
 * at 12,000. Captions and on-screen text match, rank and cut as PostgreSQL
 * does (english-text.ts), checked against PostgreSQL's own answers. No
 * network.
 *
 *   pnpm exec tsx --test test/source-store-reach-read.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { scopeSignpostsRead } from "../lib/cards/signpost-read";
import { groupSignposts, hubRecordRows, hubsAnswerOf, relatedAnswerOf, relatedOverRecords } from "../lib/cards/signpost-records";
import { relatedByCards, scopeSignposts } from "../lib/cards/store";
import { HUB_SIGNPOST_KINDS, isUnnamedVoice } from "../lib/linking/registry";
import type { ReachableSet, ReachGap } from "../lib/media/search/reachable";
import { englishStem, isEnglishStop } from "../lib/media/search/english-stem";
import {
	queryText,
	type TextConfig,
	tsDoc,
	tsHeadline,
	tsMatches,
	tsRankCd,
	vectorText,
	websearchQuery,
	websearchStoreFilter,
	websearchStoreWords,
	wordReadMisses,
} from "../lib/media/search/english-text";
import { type RecordsSearchInput, searchRecords, wordForms, wordRoot } from "../lib/media/search/records";
import { contentQuery, contentTokens, type MediaSearchDeps, mediaSearch, queryParts } from "../lib/media/search/search";
import { type FindSimilarDeps, findSimilar, sharedReread } from "../lib/media/search/similar";
import { type MatchSource, type MomentHit, type ReachableKey, reachableKeyOf } from "../lib/media/search/types";
import { compareAnswer } from "../lib/source/store/baselines/compare";
import { splitWrittenNote } from "../lib/source/store/mark-note";
import {
	afterReply as reachAfterReply,
	everyFileCurrent,
	markCurrent,
	type ReachDeps,
	reachCount,
	reachLog,
	resetStoreReachCounts,
	setReachDefaults,
	shadowReport,
	shadowVerdict,
	storeReachCounts,
} from "../lib/source/store/reach-read";
import {
	afterReply as readAfterReply,
	count,
	LOG_PER_MINUTE,
	logSampled,
	recordsCurrent,
	resetStoreReadCounts,
	SUMMARY_EVERY_MS,
	storeReadCounts,
} from "../lib/source/store/read";
import { voiceKeyAt } from "../lib/source/store/readers";
import type { SourceRecord } from "../lib/source/store/records/types";
import { bundleStore, RECORDS_PASS, type SourceStore, type StoreScope } from "../lib/source/store/store";
import { buildRecords, dumpTables, type FileDump, scopeOf, trialCanonical } from "../scripts/store-baselines/dump";
import { fakeDb } from "../scripts/store-baselines/fake-db";
import { syntheticFiles } from "../scripts/store-baselines/synthetic";

const USER = "synthetic";
const WRITTEN = "2099-01-01T00:00:00.000Z";
const REWRITTEN = "2099-01-02T00:00:00.000Z";
const FLAGS = ["TURBOPUFFER_API_KEY", "SOURCE_STORE_WRITE", "SOURCE_STORE_READ", "SOURCE_STORE_READ_SHADOW", "SOURCE_STORE_READ_SPLIT"] as const;
const saved = Object.fromEntries(FLAGS.map((k) => [k, process.env[k]]));
const TEXT_RPCS = ["search_moments", "search_text_regions", "search_tags"];

function flags(read: string, shadow = ""): void {
	process.env.TURBOPUFFER_API_KEY = "test-key";
	process.env.SOURCE_STORE_WRITE = "1";
	process.env.SOURCE_STORE_READ = read;
	process.env.SOURCE_STORE_READ_SHADOW = shadow;
}

afterEach(() => {
	for (const k of FLAGS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	setReachDefaults({});
	resetStoreReachCounts();
});

type Row = Record<string, unknown>;

interface World {
	files: FileDump[];
	scope: StoreScope;
	store: SourceStore;
	rows: Record<string, Row[]>;
}

/** Files' rows in the database, their records in the store. */
async function worldOf(files: FileDump[]): Promise<World> {
	const built = await buildRecords(files);
	const store = bundleStore();
	for (const b of built) await store.putRecords(b.records);
	return { files, scope: scopeOf(built), store, rows: dumpTables(files) as Record<string, Row[]> };
}

const make = async (n: number): Promise<World> => worldOf(await syntheticFiles(n));

let three: Promise<World> | null = null;
const world = () => {
	three ??= make(3);
	return three;
};

const idOf = (w: World, i: number) => w.files[i].address.fileId;
const markOf = (f: FileDump, at = WRITTEN): Row => ({ provider: f.address.provider, provider_file_id: f.address.fileId, records_at: at, due_at: null, error: null });

interface Client {
	db: SupabaseClient;
	tables: string[];
	rpcs: Array<{ fn: string; params: Row }>;
	/** `.in()` filters by table: which files a rows read named. */
	ins: Array<{ table: string; column: string; values: unknown[] }>;
}

/**
 * The world's rows behind a client that keeps every table, `in` filter and
 * RPC asked. `current` picks the files with a current mark; `after` replaces
 * the marks from the second read of them on (a write that began meanwhile).
 */
function client(w: World, current: (i: number) => boolean, opts: { rpc?: (fn: string, params: Row) => Row[]; after?: Row[]; note?: (i: number) => string | null } = {}): Client {
	const marks = w.files.flatMap((f, i) => (current(i) ? [{ ...markOf(f), error: opts.note?.(i) ?? null }] : []));
	const first = fakeDb({ ...w.rows, source_record_marks: marks });
	const later = opts.after ? fakeDb({ source_record_marks: opts.after }) : first;
	const tables: string[] = [];
	const rpcs: Client["rpcs"] = [];
	const ins: Client["ins"] = [];
	let markReads = 0;
	const db = {
		from: (table: string) => {
			tables.push(table);
			const source = table === "source_record_marks" && markReads++ > 0 ? later : first;
			const q = source.client.from(table) as unknown as { in: (column: string, values: unknown[]) => unknown };
			const inner = q.in.bind(q);
			q.in = (column: string, values: unknown[]) => {
				ins.push({ table, column, values: [...values] });
				return inner(column, values);
			};
			return q;
		},
		rpc: async (fn: string, params: Row) => {
			rpcs.push({ fn, params });
			return { data: opts.rpc?.(fn, params) ?? [], error: null };
		},
	} as unknown as SupabaseClient;
	return { db, tables, rpcs, ins };
}

/** A store whose calls are counted. */
function counted(store: SourceStore): { store: SourceStore; calls: string[] } {
	const calls: string[] = [];
	const proxy = new Proxy(store, {
		get(target, prop) {
			const v = Reflect.get(target, prop);
			return typeof v === "function"
				? (...args: unknown[]) => {
						calls.push(String(prop));
						return v.apply(target, args);
					}
				: v;
		},
	});
	return { store: proxy, calls };
}

/** The defaults every reader of this group takes: the world's store, a gate that seals the world's scope, an inline `after`. */
function defaults(w: World, extra: Partial<ReachDeps> = {}): { calls: string[]; gates: number[]; lines: string[] } {
	const { store, calls } = counted(w.store);
	const gates: number[] = [];
	const lines: string[] = [];
	setReachDefaults({
		store,
		gate: async () => {
			gates.push(1);
			return w.scope;
		},
		after: async (work) => work(),
		log: (line) => lines.push(line),
		...extra,
	});
	return { calls, gates, lines };
}

function reachOf(w: World, gaps?: ReachGap[]): ReachableSet {
	const keys: ReachableKey[] = w.files.map((f, i) => ({ provider: f.address.provider, fileId: f.address.fileId, sourceId: "", name: `Talk ${i + 1}`, via: "project" }));
	return {
		keys: new Map(keys.map((k) => [reachableKeyOf(k.provider, k.fileId), k])),
		providers: keys.map((k) => k.provider),
		fileIds: keys.map((k) => k.fileId),
		truncated: false,
		names: new Map(keys.map((k) => [reachableKeyOf(k.provider, k.fileId), { name: k.name ?? k.fileId, sourceId: "" }])),
		...(gaps ? { gaps } : {}),
	};
}

const searchDeps = (reach: ReachableSet): MediaSearchDeps => ({ listReachableKeys: (async () => reach) as MediaSearchDeps["listReachableKeys"] });
const textRpcs = (c: Client) => c.rpcs.filter((r) => TEXT_RPCS.includes(r.fn));
const asked = (r: { params: Row }) => (r.params.p_file_ids as string[]) ?? [];
const resultIds = (out: { results: Array<{ fileId: string }> }) => new Set(out.results.map((r) => r.fileId));

/** A caption row of search_moments for a file. */
const momentRow = (w: World, i: number): Row => ({
	provider: w.files[i].address.provider,
	file_id: idOf(w, i),
	t0: 3,
	t1: 6,
	rank: 0.4,
	snippet: "two people talking into **microphones**",
	still_url: null,
	kind: "caption",
});

// ─── media_search ────────────────────────────────────────────────────────────

test("search, flags off: the rows answer, and nothing of the store, the marks or the gate is touched", async () => {
	flags("");
	const w = await world();
	const d = defaults(w);
	const c = client(w, () => true);
	const out = await mediaSearch(c.db, USER, { q: "microphone", sources: ["caption", "ocr", "object", "entity"] }, searchDeps(reachOf(w)));
	assert.equal(d.calls.length, 0, "no store call");
	assert.equal(d.gates.length, 0, "no gate");
	assert.ok(!c.tables.includes("source_record_marks"), "no mark read");
	assert.deepEqual(storeReachCounts(), {});
	assert.deepEqual(textRpcs(c).map((r) => r.fn).sort(), [...TEXT_RPCS].sort());
	for (const r of textRpcs(c)) assert.deepEqual(new Set(asked(r)), new Set(w.files.map((f) => f.address.fileId)), `${r.fn} asked of every file`);
	assert.ok(Array.isArray(out.moments));
});

test("search, a mixed reach: the current file from records, the rest from rows, one answer; the rows are never asked about it", async () => {
	flags("search");
	const w = await world();
	defaults(w);
	const c = client(w, (i) => i === 0, { rpc: (fn) => (fn === "search_moments" ? [momentRow(w, 1)] : []) });
	const gaps: ReachGap[] = [{ source: "myfiles", how: "failed", reason: "rate limited" }];
	const out = await mediaSearch(c.db, USER, { q: "microphone", sources: ["caption", "ocr", "object", "entity"] }, searchDeps(reachOf(w, gaps)));
	const text = textRpcs(c);
	assert.equal(text.length, 3, "each rows matcher ran once");
	for (const r of text) {
		assert.ok(!asked(r).includes(idOf(w, 0)), `${r.fn} never names the current file`);
		assert.deepEqual(new Set(asked(r)), new Set([idOf(w, 1), idOf(w, 2)]));
	}
	const coverage = c.rpcs.find((r) => r.fn === "search_file_coverage");
	assert.ok(coverage && asked(coverage).includes(idOf(w, 0)), "coverage still reads the whole reach from rows");
	const ids = resultIds(out);
	assert.ok(ids.has(idOf(w, 0)), "the current file is found in its records");
	assert.ok(ids.has(idOf(w, 1)), "a file answered by rows is in the same answer");
	assert.ok(out.moments.some((m) => m.fileId === idOf(w, 0) && m.matchedOn.includes("caption")));
	assert.deepEqual(out.notSearched, ["My Files"], "the passes not searched are named as before");
	const n = storeReachCounts();
	assert.equal(n["search records"], 1);
	assert.equal(n["search files: records"], 1);
	assert.equal(n["search files: rows"], 2);
	assert.equal(n["search files not current: no mark"], 2, "why they read rows: records, but no mark");
	assert.ok(c.tables.includes("source_record_marks"));
});

test("search, every reachable file current: the rows' text matchers ask nothing, transcripts included; objects on more frames than one read takes ask search_tags alone", async () => {
	flags("search");
	const w = await world();
	const d = defaults(w);
	const c = client(w, () => true);
	let transcriptCalls = 0;
	const deps: MediaSearchDeps = {
		...searchDeps(reachOf(w)),
		searchTranscripts: async () => {
			transcriptCalls += 1;
			return [];
		},
	};
	const out = await mediaSearch(c.db, USER, { q: "laptop", sources: ["transcript", "caption", "ocr", "object", "entity"] }, deps);
	assert.equal(textRpcs(c).length, 0, "no rows search function asked");
	assert.equal(transcriptCalls, 0, "no transcript search");
	assert.ok(!c.tables.includes("external_media_transcripts"), "no transcript row read");
	assert.ok(resultIds(out).size >= 1);
	const n = storeReachCounts();
	assert.equal(n["search files: records"], 3);
	assert.equal(n["search files: rows"], undefined);
	// The cost of the split: one store listing, one marks read now and one after (100 addresses a read), beside the matchers' own store queries (one each: four).
	assert.equal(c.tables.filter((t) => t === "source_record_marks").length, 2);
	assert.equal(d.calls.filter((x) => x === "search").length, 1 + 4);

	// A microphone is on 1,320 frames of the three files, past the 1,000 one read takes: search_tags cuts them, over these files only, counted.
	resetStoreReachCounts();
	const c2 = client(w, () => true);
	await mediaSearch(c2.db, USER, { q: "microphone", sources: ["transcript", "caption", "ocr", "object", "entity"] }, deps);
	assert.deepEqual(
		textRpcs(c2).map((r) => r.fn),
		["search_tags"],
	);
	assert.equal(asked(textRpcs(c2)[0]).length, 3);
	assert.equal(transcriptCalls, 0);
	assert.equal(storeReachCounts()["search tags: rows (capped)"], 1);
	assert.equal(storeReachCounts()["search files: records"], 3);
});

test("search: a store that does not answer, or a gate that refuses, sends the request to rows, counted", async () => {
	flags("search");
	const w = await world();
	const held: SourceStore = { ...w.store, search: async () => ({ complete: false, items: [], notSearched: [RECORDS_PASS], why: "held" }) };
	defaults(w, { store: held });
	const c = client(w, () => true, { rpc: (fn) => (fn === "search_moments" ? [momentRow(w, 1)] : []) });
	const out = await mediaSearch(c.db, USER, { q: "microphone", sources: ["caption", "ocr", "object", "entity"] }, searchDeps(reachOf(w)));
	for (const r of textRpcs(c)) assert.equal(asked(r).length, 3, `${r.fn} over the whole reach`);
	assert.ok(resultIds(out).has(idOf(w, 1)));
	assert.equal(storeReachCounts()["search rows: store"], 1);

	resetStoreReachCounts();
	defaults(w, {
		gate: async () => {
			const e = new Error("refused");
			e.name = "StoreGateError";
			throw e;
		},
	});
	const c2 = client(w, () => true);
	await mediaSearch(c2.db, USER, { q: "microphone", sources: ["caption"] }, searchDeps(reachOf(w)));
	assert.equal(storeReachCounts()["search rows: gate"], 1);
	assert.equal(asked(textRpcs(c2)[0]).length, 3);
});

test("search: a query whose words pass the store's query length reads rows, counted", async () => {
	flags("search");
	const w = await world();
	defaults(w);
	const c = client(w, () => true);
	// A pasted page: 2,000 words the store would be asked for, past turbopuffer's 8,192.
	const q = ["microphone", ...Array.from({ length: 2000 }, (_, i) => `w${i}x`)].join(" ");
	await mediaSearch(c.db, USER, { q, sources: ["caption"] }, searchDeps(reachOf(w)));
	assert.equal(storeReachCounts()["search rows: long query"], 1);
	assert.equal(asked(textRpcs(c)[0]).length, 3, "the rows answer the whole reach");

	// Names alone: no word read refuses the words, and the label terms pass what one read takes (one Glob a term, as many
	// bytes as a word query): the tags of the current files read rows, counted, and no tags read is sent.
	resetStoreReachCounts();
	const d = defaults(w);
	const c2 = client(w, () => true);
	await mediaSearch(c2.db, USER, { q, sources: ["entity"] }, searchDeps(reachOf(w)));
	assert.equal(storeReachCounts()["search tags: rows (long query)"], 1);
	assert.deepEqual(
		textRpcs(c2).map((r) => r.fn),
		["search_tags"],
	);
	assert.equal(asked(textRpcs(c2)[0]).length, 3);
	assert.equal(d.calls.filter((x) => x === "search").length, 1, "the store listing alone");
});

/** The world's store with one file's frame records read as made by older rules. */
function olderFrames(w: World, i: number): SourceStore {
	const file = [...w.scope.files.values()].find((f) => f.addresses.some((a) => a.fileId === idOf(w, i)))?.key;
	const older = (r: SourceRecord): SourceRecord => (r.kind === "frame" && r.file === file ? { ...r, rules: "frames-1" } : r);
	return new Proxy(w.store, {
		get(target, prop) {
			const v = Reflect.get(target, prop);
			if (typeof v !== "function") return v;
			if (prop === "search") {
				return async (...args: Parameters<SourceStore["search"]>) => {
					const got = await target.search(...args);
					return { ...got, items: got.items.map((h) => ({ ...h, record: older(h.record) })) };
				};
			}
			if (prop === "fileRecords") {
				return async (...args: Parameters<SourceStore["fileRecords"]>) => {
					const got = await target.fileRecords(...args);
					return { ...got, items: got.items.map(older) };
				};
			}
			return v.bind(target);
		},
	});
}

test("search: records made by other rules than this code reads send their file to rows in the same request", async () => {
	flags("search");
	const w = await world();
	defaults(w, { store: olderFrames(w, 0) });
	const c = client(w, (i) => i === 0);
	await mediaSearch(c.db, USER, { q: "microphone", sources: ["caption"] }, searchDeps(reachOf(w)));
	const calls = textRpcs(c);
	assert.equal(calls.length, 2, "the rest first, then the file given back");
	assert.deepEqual(asked(calls[1]), [idOf(w, 0)]);
	assert.equal(storeReachCounts()["search files: rows (shape)"], 1);
});

test("search: a write that begins while the records are read sends that file back to rows in the same request", async () => {
	flags("search");
	const w = await world();
	defaults(w);
	const c = client(w, (i) => i === 0, { after: [markOf(w.files[0], REWRITTEN)] });
	await mediaSearch(c.db, USER, { q: "microphone", sources: ["caption"] }, searchDeps(reachOf(w)));
	const calls = textRpcs(c);
	assert.equal(calls.length, 2, "the rest first, then the file given back");
	assert.deepEqual(asked(calls[1]), [idOf(w, 0)]);
	assert.equal(storeReachCounts()["search files: rows (changed)"], 1);
});

// ─── media_search: the records cut as the rows cut ───────────────────────────

/** A file holding only these vision rows, at an address of its own. */
function visionFile(name: string, vision: Record<string, Row[]>, durationSec: number): FileDump {
	const address = { provider: "ghl", fileId: `vision-${name}` };
	return { address, name: `Clip ${name}`, canonical: trialCanonical(address), rows: { vision } as unknown as FileDump["rows"], opts: { address, durationMs: durationSec * 1000 } };
}

/**
 * `files` files of `frames` frames 5 s apart (each frame's hits a moment of
 * their own), the k-th frame of them all holding the tags `tags(k)` makes.
 */
function taggedFiles(prefix: string, files: number, frames: number, tags: (k: number) => { objects?: Row[]; names?: Row[] }): FileDump[] {
	return Array.from({ length: files }, (_, f) => {
		const objectTags: Row[] = [];
		const entityTags: Row[] = [];
		for (let i = 0; i < frames; i++) {
			const made = tags(f * frames + i);
			for (const o of made.objects ?? []) objectTags.push({ t_sec: i * 5, ...o });
			for (const n of made.names ?? []) entityTags.push({ t_sec: i * 5, ...n });
		}
		return visionFile(`${prefix}-${f}`, { objectTags, entityTags }, frames * 5);
	});
}

/** The j-th of n scores, each its own: a step of 0.7 / n over 0.2..0.9 in an order unlike time's. */
const scoreAt = (j: number, n: number) => Number((0.2 + (0.7 * ((j * 7) % n)) / n).toFixed(6));

/**
 * search_tags as its SQL reads the world's rows (supabase/migrations/
 * supabase/schema.sql): an object whose label is a
 * term, a name whose lower-case label holds one (strpos), of the files asked,
 * best score first, then time, at most p_limit (1,000 at most).
 */
function searchTagsOf(w: World, params: Row): Row[] {
	const providers = params.p_providers as string[];
	const files = new Set((params.p_file_ids as string[]).map((id, i) => `${providers[i]}::${id}`));
	const terms = [...new Set((params.p_terms as string[]).map((t) => t.trim().toLowerCase()).filter(Boolean))];
	const from = params.p_from as number | null;
	const to = params.p_to as number | null;
	const mine = (r: Row) => files.has(`${r.provider}::${r.provider_file_id}`) && (from === null || Number(r.t_sec) >= from) && (to === null || Number(r.t_sec) <= to);
	const row = (r: Row, kind: unknown): Row => ({ provider: r.provider, file_id: r.provider_file_id, t_sec: r.t_sec, kind, label: r.label, score: r.score });
	const objects = (w.rows.source_object_tags ?? []).filter((r) => mine(r) && terms.includes(String(r.label))).map((r) => row(r, "object"));
	const names = (w.rows.source_entity_tags ?? []).filter((r) => mine(r) && terms.some((t) => String(r.label).toLowerCase().includes(t))).map((r) => row(r, r.kind));
	const limit = Math.max(1, Math.min(Number(params.p_limit ?? 200), 1000));
	return [...objects, ...names].sort((a, b) => Number(b.score) - Number(a.score) || Number(a.t_sec) - Number(b.t_sec)).slice(0, limit);
}

const everyFileOf = (w: World): Row => ({ p_providers: w.files.map((f) => f.address.provider), p_file_ids: w.files.map((f) => f.address.fileId), p_from: null, p_to: null, p_limit: 1000 });

/** searchRecords over every file of the world, asked as the split asks it. */
function recordsInput(w: World, q: string, sources: MatchSource[]): RecordsSearchInput {
	const text = contentQuery(q);
	const parts = queryParts(text);
	return { store: w.store, scope: w.scope, files: [...w.scope.files.values()], text, parts, tokens: contentTokens(parts), window: { from: null, to: null }, sources: new Set(sources), wantMoments: true };
}

const momentsOf = (out: { moments: MomentHit[] }) => out.moments.map((m) => [m.fileId, m.t0, m.t1, m.score, m.matchedOn.join("+"), m.snippet]);

/** A frame of the world as `fileId@seconds`. */
function frameAt(w: World, r: SourceRecord): string {
	return `${w.scope.files.get(r.file)?.addresses[0]?.fileId}@${r.t0_ms / 1000}`;
}

test("search, objects: a label on more frames than one read takes, across many files, is cut by search_tags for the current files, counted", async () => {
	// 12 files of 90 frames, each frame one "dog" of a score of its own: 1,080 frames hold the label, past the 1,000 a read takes.
	const n = 12 * 90;
	const w = await worldOf(taggedFiles("many", 12, 90, (k) => ({ objects: [{ label: "dog", score: scoreAt(k, n) }] })));
	const keep = searchTagsOf(w, { ...everyFileOf(w), p_terms: ["dog"] });
	assert.equal(keep.length, 1000, "search_tags keeps the best 1,000 of 1,080");
	// The defect: a read of the label is a sample in id order, and misses tags search_tags keeps.
	const sample = await w.store.search(w.scope, { labels: ["dog"], kinds: ["frame"], files: [...w.scope.files.keys()], limit: 1000 });
	assert.equal(sample.more, true);
	const sampled = new Set(sample.items.map((i) => frameAt(w, i.record)));
	assert.ok(keep.some((r) => !sampled.has(`${r.file_id}@${r.t_sec}`)), "an id-ordered read leaves out tags search_tags keeps");

	// Now: the cut cannot be made over records, so these files' tags are read from rows.
	const got = await searchRecords(recordsInput(w, "dog", ["object"]));
	assert.equal(got.tagsFromRows, "capped");
	assert.deepEqual(got.hits, []);
	assert.equal(got.queries, 1, "one store query");

	flags("");
	const rowsOnly = await mediaSearch(client(w, () => true, { rpc: (fn, p) => (fn === "search_tags" ? searchTagsOf(w, p) : []) }).db, USER, { q: "dog", sources: ["object"] }, searchDeps(reachOf(w)));
	flags("search");
	defaults(w);
	const c = client(w, () => true, { rpc: (fn, p) => (fn === "search_tags" ? searchTagsOf(w, p) : []) });
	const split = await mediaSearch(c.db, USER, { q: "dog", sources: ["object"] }, searchDeps(reachOf(w)));
	const tags = textRpcs(c);
	assert.deepEqual(
		tags.map((r) => r.fn),
		["search_tags"],
		"one search_tags read",
	);
	assert.deepEqual(new Set(asked(tags[0])), new Set(w.files.map((f) => f.address.fileId)), "of the current files");
	assert.equal(storeReachCounts()["search tags: rows (capped)"], 1);
	assert.equal(storeReachCounts()["search files: records"], 12, "the files still answer every other matcher from records");
	assert.ok(split.moments.length > 0);
	assert.deepEqual(momentsOf(split), momentsOf(rowsOnly), "the rows' answer");
});

test("search, objects and names under the read's cap but over search_tags' 1,000: the records cut as search_tags cuts, both kinds in one cut", async () => {
	// 4 files of 150 frames, each frame a "dog" and a name holding "dog" inside a word: 1,200 tags on 600 frames.
	const n = 4 * 150 * 2;
	const w = await worldOf(
		taggedFiles("cut", 4, 150, (k) => ({ objects: [{ label: "dog", score: scoreAt(2 * k, n) }], names: [{ kind: "logo", label: "Hotdog Express", score: scoreAt(2 * k + 1, n) }] })),
	);
	const keep = searchTagsOf(w, { ...everyFileOf(w), p_terms: ["dog"] });
	assert.equal(keep.length, 1000);
	assert.ok(new Set(keep.map((r) => r.kind)).size === 2, "objects and names share the cut");
	const got = await searchRecords(recordsInput(w, "dog", ["object", "entity"]));
	assert.equal(got.tagsFromRows, null);
	assert.equal(got.queries, 1);
	assert.equal(got.capped, true, "more matched than were kept");
	assert.deepEqual(
		got.hits.map((h) => [h.source, h.fileId, h.t0, h.score, h.snippet]),
		keep.map((r) => [r.kind === "object" ? "object" : "entity", r.file_id, r.t_sec, r.score, r.kind === "object" ? `object: ${r.label}` : `${r.kind}: ${r.label}`]),
		"the same tags in the same order",
	);

	// End to end: every file current, no rows function asked, the rows' answer.
	flags("");
	const rpc = (fn: string, p: Row) => (fn === "search_tags" ? searchTagsOf(w, p) : []);
	const rowsOnly = await mediaSearch(client(w, () => true, { rpc }).db, USER, { q: "dog", sources: ["object", "entity"] }, searchDeps(reachOf(w)));
	flags("search");
	defaults(w);
	const c = client(w, () => true, { rpc });
	const split = await mediaSearch(c.db, USER, { q: "dog", sources: ["object", "entity"] }, searchDeps(reachOf(w)));
	assert.equal(textRpcs(c).length, 0);
	assert.equal(storeReachCounts()["search files: records"], 4);
	assert.ok(!Object.keys(storeReachCounts()).some((k) => k.startsWith("search tags: rows")));
	assert.deepEqual(momentsOf(split), momentsOf(rowsOnly));
});

test("search, names: a name holding the word inside a longer word is found, as strpos finds it", async () => {
	const w = await worldOf([
		visionFile(
			"names",
			{
				entityTags: [
					{ t_sec: 10, kind: "logo", label: "Credit Card Co", score: 0.8 },
					{ t_sec: 20, kind: "person", label: "Fred Red", score: 0.7 },
					{ t_sec: 30, kind: "product", label: "Blue Mug", score: 0.9 },
				],
			},
			60,
		),
	]);
	// The defect: the store reads whole words, so a word read of the names finds "Fred Red" and not "Credit Card Co".
	const words = await w.store.search(w.scope, { text: "red", kinds: ["frame"], files: [...w.scope.files.keys()], limit: 1000 });
	assert.deepEqual(
		words.items.map((i) => i.record.t0_ms),
		[20_000],
	);
	const got = await searchRecords(recordsInput(w, "red", ["entity"]));
	assert.deepEqual(
		got.hits.map((h) => [h.source, h.t0, h.score, h.snippet]),
		[
			["entity", 10, 0.8, "logo: Credit Card Co"],
			["entity", 20, 0.7, "person: Fred Red"],
		],
	);
	assert.deepEqual(
		searchTagsOf(w, { ...everyFileOf(w), p_terms: ["red"] }).map((r) => [r.t_sec, r.label]),
		[
			[10, "Credit Card Co"],
			[20, "Fred Red"],
		],
		"what search_tags finds",
	);
});

test("captions and on-screen lines: every frame read holds each word the query needs, so true matches ranked below a read of any one word are found", async () => {
	// 1,100 short frames hold one of the words (BM25 ranks them first); 5 hold both, in a long caption and a long line.
	const filler = Array.from({ length: 60 }, (_, i) => `filler${i}`).join(" ");
	const moments: Row[] = [];
	const textRegions: Row[] = [];
	for (let i = 0; i < 1100; i++) {
		moments.push({ t_sec: i * 2, kind: "caption", model: "qwen3vl-8b", caption: i % 2 ? "A red wall." : "A car." });
		textRegions.push({ t_sec: i * 2, text: i % 2 ? "SALE" : "SHOE", score: 0.9, text_score: 0.95, source: "index" });
	}
	const both = [3000, 3010, 3020, 3030, 3040];
	for (const t of both) {
		moments.push({ t_sec: t, kind: "caption", model: "qwen3vl-8b", caption: `A red car parked by ${filler}` });
		textRegions.push({ t_sec: t, text: `SALE ON EVERY SHOE ${filler.toUpperCase()}`, score: 0.9, text_score: 0.95, source: "index" });
	}
	const w = await worldOf([visionFile("words", { moments, textRegions }, 3100)]);
	const files = [...w.scope.files.keys()];
	const at = (items: ReadonlyArray<{ record: SourceRecord }>) => items.map((i) => i.record.t0_ms / 1000);

	// The defect: a read of any one word fills its cap with the short frames, and the frames holding both are past it.
	const anyCaption = await w.store.search(w.scope, { text: websearchStoreWords("red car").join(" "), kinds: ["frame"], files, limit: 1000 });
	assert.equal(anyCaption.more, true);
	assert.ok(!at(anyCaption.items).some((t) => both.includes(t)));
	const anyLine = await w.store.search(w.scope, { screen: websearchStoreWords("sale shoe", "simple").join(" "), kinds: ["frame"], files, limit: 400 });
	assert.equal(anyLine.more, true);
	assert.ok(!at(anyLine.items).some((t) => both.includes(t)));

	// The filter each read now carries: a spelling of each word.
	assert.deepEqual(websearchStoreFilter("sale shoe", "simple"), { all: [{ any: ["sale", "sale's"] }, { any: ["shoe", "shoe's"] }] });
	const captions = await searchRecords(recordsInput(w, "red car", ["caption"]));
	assert.deepEqual(
		captions.hits.map((h) => [h.source, h.t0]),
		both.map((t) => ["caption", t]),
	);
	assert.equal(captions.capped, false, "the read held only frames that can match: nothing was cut");
	assert.ok(captions.hits.every((h) => h.ranked && h.ranked.scale === 1 && h.ranked.rank > 0), "each hit carries its rank");
	const lines = await searchRecords(recordsInput(w, "sale shoe", ["ocr"]));
	assert.deepEqual(
		lines.hits.map((h) => [h.source, h.t0]),
		both.map((t) => ["ocr", t]),
	);
	assert.equal(lines.capped, false);
	assert.equal(captions.queries + lines.queries, 2, "one store query each");
});

test("the store filter of a query: a spelling of each word it needs, one side of an or, nothing under not", () => {
	const groups = (q: string, config?: TextConfig) => websearchStoreFilter(q, config);
	const red = groups("red car");
	assert.ok(red && "all" in red && red.all.length === 2);
	if (red && "all" in red) {
		const [r, c] = red.all as Array<{ any: string[] }>;
		for (const w of ["red", "reds", "red's"]) assert.ok(r.any.includes(w), w);
		for (const w of ["car", "cars", "car's"]) assert.ok(c.any.includes(w), w);
	}
	// 'red' | 'blue' & 'car': one of red, or blue and car.
	const either = groups("red or blue car");
	assert.ok(either && "either" in either && either.either.length === 2);
	if (either && "either" in either) {
		assert.ok("any" in either.either[0] && either.either[0].any.includes("red"));
		assert.ok("all" in either.either[1] && either.either[1].all.length === 2);
	}
	// A phrase needs each of its words; a word under not asks nothing.
	assert.deepEqual(groups('"sat on the mat"', "simple"), {
		all: [{ any: ["sat", "sat's"] }, { any: ["on", "on's"] }, { any: ["the", "the's"] }, { any: ["mat", "mat's"] }],
	});
	assert.deepEqual(groups("cat -dog", "simple"), { any: ["cat", "cat's"] });
	assert.equal(groups("the and of"), null);
	// A word the store keeps whole across an apostrophe stands for each part the parser makes of it.
	const isnt = groups("isn't", "simple");
	assert.ok(JSON.stringify(isnt).includes("isn't"));
	// Every word asked for is in the filter, and the filter asks for no other.
	for (const q of ["photograph close-up", "red or blue car", '"don\'t miss" sale']) {
		const flat = (f: ReturnType<typeof groups>): string[] => (!f ? [] : "any" in f ? [...f.any] : ("all" in f ? f.all : f.either).flatMap(flat));
		const inFilter = new Set(flat(groups(q)));
		const asked = new Set(websearchStoreWords(q));
		for (const word of inFilter) assert.ok(asked.has(word), `${q}: ${word}`);
	}
});

test("search, a mixed reach: captions of the records and of the rows are scored against one best, so the best rank is the top moment", async () => {
	flags("search");
	const w = await world();
	defaults(w);
	// The rows' caption of file 1 ranks 0.9, above any caption of file 0's records for the word (one or two mentions: 0.1, 0.2).
	const c = client(w, (i) => i === 0, { rpc: (fn) => (fn === "search_moments" ? [{ ...momentRow(w, 1), rank: 0.9 }] : []) });
	const out = await mediaSearch(c.db, USER, { q: "microphone", sources: ["caption"] }, searchDeps(reachOf(w)));
	const top = out.moments[0];
	assert.equal(top.fileId, idOf(w, 1), "the best rank first");
	const records = out.moments.filter((m) => m.fileId === idOf(w, 0));
	assert.ok(records.length > 0);
	assert.ok(
		records.every((m) => m.score < top.score),
		"the records' own best is no longer scored as the best of all",
	);
	assert.equal(out.moreMatches, undefined, "under the cap, nothing is left out");

	// Neither part at its cap, both together past it: file 0's records hold k captions of the word, the rows hand file 1's
	// 401 - k, each part under search_moments' 400. One read of both files would keep 400 by rank and say more matched;
	// so does the split, cutting the parts' hits together.
	const input = recordsInput(w, "microphone", ["caption"]);
	const own = await searchRecords({ ...input, files: input.files.filter((f) => f.addresses.some((a) => a.fileId === idOf(w, 0))) });
	const k = own.hits.length;
	assert.ok(k >= 2 && !own.capped, `file 0's records hold ${k} captions of the word`);
	const many = Array.from({ length: 401 - k }, (_, i) => ({ ...momentRow(w, 1), t0: 10 * i, t1: 10 * i + 2, rank: Number((0.95 - i * 0.001).toFixed(3)) }));
	const c2 = client(w, (i) => i === 0, { rpc: (fn) => (fn === "search_moments" ? many : []) });
	const cut = await mediaSearch(c2.db, USER, { q: "microphone", sources: ["caption"] }, searchDeps(reachOf(w)));
	assert.equal(cut.moreMatches, true, "one caption of the 401 is left out, as search_moments over both files leaves it");
});

// ─── media_find_similar ──────────────────────────────────────────────────────

test("similar, a mixed reach: the file's own labels and words from its records, a current file's from records, the rest from rows", async () => {
	flags("similar");
	const w = await world();
	defaults(w);
	const c = client(w, (i) => i < 2);
	const reach = reachOf(w);
	const self = [...reach.keys.values()][0];
	const deps: FindSimilarDeps = {
		assertFileReachable: async () => self,
		listReachableKeys: (async () => reach) as FindSimilarDeps["listReachableKeys"],
	};
	const out = await findSimilar(c.db, USER, { provider: self.provider, fileId: self.fileId, tSec: 3 }, deps);
	assert.deepEqual(
		c.rpcs.map((r) => r.fn).filter((fn) => fn === "search_tags" || fn === "search_moments").sort(),
		["search_moments", "search_tags"],
		"each signal asks rows once, for the file that is not current",
	);
	for (const r of c.rpcs.filter((x) => x.fn === "search_tags" || x.fn === "search_moments")) {
		assert.deepEqual(asked(r), [idOf(w, 2)], `${r.fn} asks rows of the one file that is not current`);
	}
	for (const table of ["source_object_tags", "source_entity_tags", "source_moments"]) assert.ok(!c.tables.includes(table), `${table} not read: the file's own come from its frames`);
	assert.ok(c.tables.includes("source_object_file_matches"), "the objects matched to the file are rows only");
	assert.ok(c.tables.includes("source_character_matches"), "same people is rows only");
	assert.ok(resultIds(out).has(idOf(w, 1)), "a current file is found in its records");
	const n = storeReachCounts();
	assert.equal(n["similar records"], 2, "labels and captions");
	assert.equal(n["similar files: records"], 2);
	assert.equal(n["similar files: rows"], 1);
	assert.equal(c.tables.filter((t) => t === "source_record_marks").length, 2, "the marks read once, then once again for both signals (each read them again before: 3)");
});

test("similar: a write that begins while the records are read sends that file back to rows in both signals, from one reread of the marks", async () => {
	flags("similar");
	const w = await world();
	defaults(w);
	// The file itself stays current; file 1's records were rewritten once the request had read its mark.
	const c = client(w, (i) => i < 2, { after: [markOf(w.files[0]), markOf(w.files[1], REWRITTEN)] });
	const reach = reachOf(w);
	const self = [...reach.keys.values()][0];
	const deps: FindSimilarDeps = {
		assertFileReachable: async () => self,
		listReachableKeys: (async () => reach) as FindSimilarDeps["listReachableKeys"],
	};
	await findSimilar(c.db, USER, { provider: self.provider, fileId: self.fileId, tSec: 3 }, deps);
	for (const fn of ["search_tags", "search_moments"]) {
		const calls = c.rpcs.filter((r) => r.fn === fn).map((r) => asked(r).join(","));
		assert.deepEqual(calls.sort(), [idOf(w, 1), idOf(w, 2)].sort(), `${fn}: the file that is not current, then the file given back`);
	}
	assert.equal(c.tables.filter((t) => t === "source_record_marks").length, 2, "one reread for both signals");
	const n = storeReachCounts();
	assert.equal(n["similar files: rows (changed or shape)"], 2, "each signal gives the file back");
	assert.equal(n["similar records"], 2);
	assert.equal(n["similar rows: changed"], undefined, "the file itself did not move");
});

test("similar's shared reread: one read after every signal of a round, a write during the later records read seen by both, no wait for a signal that failed", async () => {
	let reads = 0;
	let written = false;
	const shared = sharedReread(async () => {
		reads += 1;
		return new Set(written ? ["file-1"] : []);
	});
	const labelsTurn = shared.join();
	const captionsTurn = shared.join();
	let labelsAnswered = false;
	const labels = labelsTurn.moved().then((m) => {
		labelsAnswered = true;
		return m;
	});
	await new Promise((r) => setImmediate(r));
	assert.equal(labelsAnswered, false, "the first signal waits for the other's records read");
	assert.equal(reads, 0);
	written = true; // a write that began during the captions signal's records read
	const [a, b] = await Promise.all([labels, captionsTurn.moved()]);
	assert.equal(reads, 1, "one reread");
	assert.deepEqual([...a], ["file-1"]);
	assert.deepEqual([...b], ["file-1"]);
	// A signal joining once its round is over never takes a reread made before its own records.
	await shared.join().moved();
	assert.equal(reads, 2);

	// A signal that fails before its records read (done, never moved) holds nobody; nor does done twice.
	let failedReads = 0;
	const failed = sharedReread(async () => {
		failedReads += 1;
		return new Set();
	});
	const ok = failed.join();
	const broken = failed.join();
	broken.done();
	broken.done();
	assert.deepEqual([...(await ok.moved())], []);
	assert.equal(failedReads, 1);
	// Alone in its round: no wait.
	assert.deepEqual([...(await sharedReread(async () => new Set(["x"])).join().moved())], ["x"]);
	// A reread that fails fails every signal of the round alike (each then reads rows).
	const down = sharedReread(async () => {
		throw new Error("marks down");
	});
	const one = down.join();
	const two = down.join();
	const outcomes = await Promise.allSettled([one.moved(), two.moved()]);
	assert.deepEqual(
		outcomes.map((o) => o.status),
		["rejected", "rejected"],
	);
});

// ─── Hubs ────────────────────────────────────────────────────────────────────

test("hubs, a mixed reach under the rows' cap: the same hubs and counts as the rows, and the rows never read the current file", async () => {
	const w = await world();
	const files = w.files.map((f, i) => ({ provider: f.address.provider, fileId: f.address.fileId, name: `Talk ${i + 1}` }));
	const rowsClient = client(w, () => false);
	const rows = await scopeSignposts(rowsClient.db, files, { max: 12 });
	flags("hubs");
	defaults(w);
	const c = client(w, (i) => i === 0);
	const mixed = await scopeSignpostsRead(c.db, USER, files, { max: 12 });
	const shape = (hubs: typeof rows) => hubs.map((h) => [h.kind, h.key, h.cards, h.files, h.notes.length]);
	assert.deepEqual(shape(mixed), shape(rows));
	// A hub's label is its first card's (scopeSignposts): rows take it by card uuid, a mixed read from the rows half first. Either is a label its cards gave it.
	const spellings = new Map<string, Set<string>>();
	for (const r of w.rows.source_card_signposts ?? []) {
		const k = `${r.kind}:${r.key}`;
		spellings.set(k, (spellings.get(k) ?? new Set<string>()).add(String(r.label)));
	}
	for (const h of mixed) assert.ok(spellings.get(`${h.kind}:${h.key}`)?.has(h.label), `${h.kind}:${h.key} is labelled as one of its cards labels it`);
	for (const x of c.ins.filter((i) => i.table === "source_card_signposts" && i.column === "provider_file_id")) assert.ok(!x.values.includes(idOf(w, 0)));
	assert.equal(storeReachCounts()["hubs records"], 1);
	assert.equal(storeReachCounts()["hubs files: rows"], 2);
});

test("hubs past 12,000 signpost rows: the records count every card, the rows stop short, and the compare takes that as the rows' cap", async () => {
	const w = await make(24);
	const hub = new Set<string>(HUB_SIGNPOST_KINDS);
	const truth = new Map<string, Set<string>>();
	let total = 0;
	for (const r of w.rows.source_card_signposts ?? []) {
		if (!hub.has(String(r.kind))) continue;
		total += 1;
		if (isUnnamedVoice({ kind: String(r.kind), key: String(r.key) } as Parameters<typeof isUnnamedVoice>[0])) continue;
		const k = `${r.kind}:${r.key}`;
		const set = truth.get(k) ?? new Set<string>();
		set.add(String(r.card_id));
		truth.set(k, set);
	}
	assert.ok(total > 12_000, `the fixture passes the rows' cap (${total})`);
	const files = w.files.map((f) => ({ provider: f.address.provider, fileId: f.address.fileId }));
	const rows = await scopeSignposts(client(w, () => false).db, files, { max: 30 });
	const recs = groupSignposts((await hubRecordRows(w.store, everyFileCurrent(w.scope), HUB_SIGNPOST_KINDS)).rows, { max: 30 });
	const records = recs.map((g) => ({ ...g.post, cards: g.rows.length, files: g.files.size }));
	for (const h of records) assert.equal(h.cards, truth.get(`${h.kind}:${h.key}`)?.size, `${h.kind}:${h.key} counts every card`);
	const byKey = new Map(records.map((h) => [`${h.kind}:${h.key}`, h]));
	let short = 0;
	for (const h of rows) {
		const twin = byKey.get(`${h.kind}:${h.key}`);
		if (!twin) continue;
		assert.ok(twin.cards >= h.cards && twin.files >= h.files, "never fewer on records");
		if (twin.cards > h.cards) short += 1;
	}
	assert.ok(short > 0, "the rows undercount at least one hub");
	const verdict = shadowVerdict("hubs", hubsAnswerOf(rows), hubsAnswerOf(records));
	assert.notEqual(verdict.verdict, "below floors");
});

// ─── Related ─────────────────────────────────────────────────────────────────

test("related: voice keys read back by the address, and the records rank as the rows with and without aliases", async () => {
	assert.equal(voiceKeyAt("voice:file-key-1:3", { provider: "ghl", fileId: "abc" }), "voice:ghl:abc:3");
	assert.equal(voiceKeyAt("jane doe", { provider: "ghl", fileId: "abc" }), "jane doe");
	const w = await world();
	const db = client(w, () => false).db;
	const files = w.files.map((f, i) => ({ provider: f.address.provider, fileId: f.address.fileId, name: `Talk ${i + 1}` }));
	const note = { provider: files[0].provider, fileId: files[0].fileId, t0: 0, t1: 60, fileName: files[0].name };
	const voice = `voice:${files[0].provider}:${files[0].fileId}:0`;
	const aliases = new Map([
		["jane doe", { avatarId: "a1", name: "Jane" }],
		[voice, { avatarId: "a1", name: "Jane" }],
	]);
	const reasons: string[][] = [];
	for (const a of [null, aliases]) {
		const rows = await relatedByCards(db, note, files, 12, a);
		const records = await relatedOverRecords(w.store, everyFileCurrent(w.scope), note, 12, a);
		assert.ok(rows.length > 0, "the moment has related cards");
		const got = compareAnswer(relatedAnswerOf(rows), relatedAnswerOf(records));
		assert.equal(got.metrics.strengthRecall, 1, `strengths ${a ? "with" : "without"} aliases`);
		assert.deepEqual(
			records.map((r) => r.strength),
			rows.map((r) => r.strength),
			"the same strength at every rank",
		);
		// Cards filed under as many of the note's signposts tie: rows break the tie by card uuid, records by record id (a record keeps no uuid), so a tied rank can hold another card. A card on both sides gives the same reason.
		const why = new Map(rows.map((r) => [r.note.id, r.why]));
		const both = records.filter((r) => why.has(r.note.id));
		assert.ok(both.length > 0);
		for (const r of both) assert.equal(r.why, why.get(r.note.id), "its signposts named in the rows' order");
		reasons.push(rows.map((r) => r.why));
	}
	// The aliases are in play: the name (and the voice) are read as the avatar, named as the avatar is.
	assert.ok(reasons[0].some((why) => why.includes('"Jane Doe"')));
	assert.ok(!reasons[1].some((why) => why.includes('"Jane Doe"')));
});

// ─── Marks, words, the headline, the shadow line ─────────────────────────────

test("the reach readers keep counts, a summary line and a log window of their own, apart from the first readers' (one tally code for both)", async () => {
	resetStoreReadCounts();
	resetStoreReachCounts();
	let now = 5_000_000;
	const lines: string[] = [];
	const d = { log: (l: string) => lines.push(l), now: () => now };
	reachCount("similar", "records", d);
	reachCount("similar", "files: records", d, 0);
	reachCount("similar", "files: rows", d, 3);
	assert.deepEqual(storeReachCounts(), { "similar files: rows": 3, "similar records": 1 }, "n 0 counts nothing, n counts n");
	assert.deepEqual(storeReadCounts(), {}, "the first readers' counts are theirs");
	now += SUMMARY_EVERY_MS;
	reachCount("similar", "records", d);
	assert.deepEqual(lines, ["[source-store] reach reads in the last 10 min: similar files: rows 3, similar records 2"]);
	count("cards", "records", d);
	assert.deepEqual(storeReadCounts(), { "cards records": 1 });
	assert.equal(storeReachCounts()["cards records"], undefined);
	// Each group's own LOG_PER_MINUTE a minute; the rest counted as suppressed in that group only.
	const logged: string[] = [];
	const q = { log: (l: string) => logged.push(l), now: () => now };
	for (let i = 0; i < LOG_PER_MINUTE + 2; i++) reachLog(`reach line ${i}`, q);
	assert.equal(logged.length, LOG_PER_MINUTE);
	assert.equal(storeReachCounts()["log suppressed"], 2);
	logSampled("a first reader's line", q);
	assert.equal(logged.at(-1), "a first reader's line", "the reach window does not hold the first readers' lines");
	assert.equal(storeReadCounts()["log suppressed"], undefined);
	// After the reply: the first readers' afterReply lets a failure through (readThrough counts it), the reach readers' never throws.
	const fails = async () => {
		throw new Error("work failed");
	};
	await assert.rejects(readAfterReply(fails, {}), /work failed/);
	await assert.rejects(readAfterReply(async () => undefined, { after: fails }), /work failed/);
	await reachAfterReply(fails, {});
	await reachAfterReply(async () => undefined, { after: fails });
	let ran = 0;
	await reachAfterReply(async () => {
		ran += 1;
	}, {});
	assert.equal(ran, 1, "outside a request the work runs now");
	resetStoreReadCounts();
});

test("markCurrent gives recordsCurrent's answer for every mark, and reads every note as one that keeps rows", async () => {
	const rows: Array<Row | null> = [
		null,
		{ records_at: WRITTEN, due_at: "2099-01-03T00:00:00.000Z", error: null },
		{ records_at: null, due_at: null, error: null },
		{ records_at: WRITTEN, due_at: null, error: "a note" },
		{ records_at: WRITTEN, due_at: null, error: null },
		{ records_at: WRITTEN, due_at: null, error: "" },
		{ records_at: WRITTEN, due_at: null, error: splitWrittenNote(3, 3) },
		{ records_at: WRITTEN, due_at: null, error: splitWrittenNote(2, 3) },
		{ records_at: WRITTEN, due_at: null, error: `${splitWrittenNote(3, 3)}; 1 record(s) refused by the shape rules: card 3:0-1000:ab: label: too_big (max 200)` },
	];
	process.env.SOURCE_STORE_READ_SPLIT = "transcript cards links details search similar related hubs";
	for (const row of rows) {
		const db = fakeDb({ source_record_marks: row ? [{ provider: "p", provider_file_id: "f", ...row }] : [] }).client;
		const want = await recordsCurrent(db, { provider: "p", fileId: "f" });
		const got = markCurrent(row as Parameters<typeof markCurrent>[0]);
		assert.deepEqual(got, want);
		if (row?.records_at && row.error) assert.deepEqual(got, { current: false, why: "noted" }, String(row.error));
	}
});

test("search: a split file's note sends its file to rows, an information-only one too, whatever SOURCE_STORE_READ_SPLIT names", async () => {
	flags("search");
	process.env.SOURCE_STORE_READ_SPLIT = "search transcript";
	const w = await world();
	defaults(w);
	const c = client(w, () => true, { note: (i) => [splitWrittenNote(3, 3), splitWrittenNote(2, 3), null][i] ?? null });
	const out = await mediaSearch(c.db, USER, { q: "microphone", sources: ["caption", "ocr", "object", "entity"] }, searchDeps(reachOf(w)));
	for (const r of textRpcs(c)) assert.deepEqual(new Set(asked(r)), new Set([idOf(w, 0), idOf(w, 1)]), `${r.fn} asks of the two noted files`);
	assert.ok(resultIds(out).has(idOf(w, 2)), "the file with no note answers from its records");
	const n = storeReachCounts();
	assert.equal(n["search files not current: noted"], 2, JSON.stringify(n));
	assert.equal(n["search files: records"], 1);
	assert.equal(n["search files: rows"], 2);
});

test("words: the roots the rows' stemmer joins, and the spellings a BM25 query asks for", () => {
	for (const [a, b] of [
		["microphones", "microphone"],
		["talking", "talk"],
		["sitting", "sit"],
		["agreed", "agree"],
		["studies", "study"],
	]) {
		assert.equal(wordRoot(a), wordRoot(b), `${a} and ${b}`);
	}
	assert.notEqual(wordRoot("bus"), wordRoot("bu"));
	assert.ok(wordForms("microphone").includes("microphones"));
	assert.ok(wordForms("talking").includes("talk"));
});

// The expected values below are PostgreSQL's own answers for the same strings
// (to_tsvector, websearch_to_tsquery, @@, ts_rank_cd, ts_headline and
// ts_lexize('english_stem'), taken with PGlite 0.5.12, PostgreSQL 18.6).

test("english_stem: Snowball's english stemmer, word for word as PostgreSQL's", () => {
	const cases: Array<[string, string]> = [
		["photographs", "photograph"],
		["photographer", "photograph"],
		["photographed", "photograph"],
		["added", "add"],
		["hopping", "hop"],
		["upping", "up"],
		["skies", "sky"],
		["generously", "generous"],
		["communication", "communic"],
		["news", "news"],
		["dying", "die"],
		["inning", "inning"],
		["microphones", "microphon"],
		["studies", "studi"],
		["agreed", "agre"],
		["happily", "happili"],
		["relational", "relat"],
		["sitting", "sit"],
	];
	for (const [word, stem] of cases) assert.equal(englishStem(word), stem, word);
	assert.ok(isEnglishStop("the") && isEnglishStop("don") && !isEnglishStop("cat"));
});

test("to_tsvector and websearch_to_tsquery: the same lexemes, positions and query as PostgreSQL", () => {
	const vectors: Array<[string, TextConfig, string]> = [
		["A close-up shot of the man's t-shirt in 2024", "english", "'2024':14 'close':3 'close-up':2 'man':8 'shirt':12 'shot':5 't-shirt':10"],
		[
			"SALE 50% off: Don't miss it! www.shop.com/deals",
			"simple",
			"'/deals':10 '50':2 'don':4 'it':7 'miss':6 'off':3 'sale':1 't':5 'www.shop.com':9 'www.shop.com/deals':8",
		],
		["Two people sit at a wooden table talking into microphones", "english", "'microphon':10 'peopl':2 'sit':3 'tabl':7 'talk':8 'two':1 'wooden':6"],
	];
	for (const [text, config, want] of vectors) assert.equal(vectorText(tsDoc(text, config)), want, text);
	const queries: Array<[string, TextConfig, string]> = [
		["close-up shot", "english", "'close-up' <-> 'close' & 'shot'"],
		['"sat on the mat"', "english", "'sat' <3> 'mat'"],
		["red or blue car", "english", "'red' | 'blue' & 'car'"],
		["-dog cat", "english", "!'dog' & 'cat'"],
		["cats or", "english", "'cat'"],
		["a or b", "english", "'b'"],
		['"don\'t miss" sale', "simple", "'don' <-> 't' <-> 'miss' & 'sale'"],
	];
	for (const [text, config, want] of queries) assert.equal(queryText(websearchQuery(text, config)), want, text);
	assert.equal(websearchQuery("the and of"), null);
});

test("@@, ts_rank_cd and ts_headline (MaxWords 18, MinWords 8) as search_moments and search_text_regions ask for them", () => {
	const cases: Array<[string, string, TextConfig, boolean, number, string]> = [
		["the cat sat on the mat with a cat", "cat mat", "english", true, 0.058333334, "**cat** sat on the **mat** with a **cat**"],
		["close-up of a cat", "close-up or cat", "english", true, 0.2, "**close**-up of a **cat**"],
		["A man walks a dog past a red car on a quiet street while a woman waits at the corner", "dog or car or woman", "english", true, 0.3, "**dog** past a red **car** on a quiet"],
		[
			"A dog sleeps in the first part of a long sentence that goes on and on and on without another match until finally a car, a woman and a dog appear together near the gate",
			"dog or car or woman",
			"english",
			true,
			0.4,
			"**car**, a **woman** and a **dog** appear together",
		],
		["The scene ends with a car", "car", "english", true, 0.1, "The scene ends with a **car**"],
		["the cat sat on a mat by the dog in 2024 with 3 toys", "cat or dog", "english", true, 0.2, "**cat** sat on a mat by the **dog**"],
		[
			"Two people sit at a wooden table talking into microphones in a podcast studio with warm lights",
			"microphones or podcast or studio or talking",
			"english",
			true,
			0.4,
			"**talking** into **microphones** in a **podcast** **studio** with",
		],
		["Nothing here matches at all in this caption", "zebra", "english", false, 0, "Nothing here matches at all in this caption"],
		// A stop word holds its place: "by" stands in for "on the".
		["the cat sat by the mat", '"sat on the mat"', "english", true, 0.033333335, "the cat **sat** by the **mat**"],
		["SALE 50% off: Don't miss it!", '"don\'t miss" sale', "simple", true, 0.033333335, "**SALE** 50% off: **Don**'**t** **miss** it!"],
	];
	for (const [text, query, config, matches, rank, headline] of cases) {
		const doc = tsDoc(text, config);
		const q = websearchQuery(query, config);
		assert.equal(tsMatches(doc, q), matches, `${query} on ${text}`);
		assert.equal(tsRankCd(doc, q), rank, `${query} on ${text}`);
		assert.equal(tsHeadline(doc, q), headline, `${query} on ${text}`);
	}
});

test("the store words: every spelling the stemmer joins, a hyphenated word by its parts, nothing under not", () => {
	const words = websearchStoreWords("photograph close-up -dog");
	for (const w of ["photograph", "photographs", "photographer", "photographer's", "photographed", "close", "closing", "closed"]) assert.ok(words.includes(w), w);
	for (const w of ["close-up", "up", "dog", "closeing"]) assert.ok(!words.includes(w), w);
	assert.ok(websearchStoreWords("isn't it").includes("isn't"));
	assert.deepEqual(websearchStoreWords("the and of"), []);
	// A query that can hold on a text without the words a read asks for is answered from rows.
	const misses = (q: string) => wordReadMisses(websearchQuery(q), q);
	assert.equal(misses("-dog"), true);
	assert.equal(misses("cat or -dog"), true);
	assert.equal(misses("up-to"), true, "a hyphenated word of stop words: the store keeps only its parts");
	assert.equal(misses("up-to or date"), true);
	assert.equal(misses("cat -dog"), false);
	assert.equal(misses("up-to date"), false);
	assert.equal(misses("close-up shot"), false);
	assert.equal(misses('"sat on the mat" or dog'), false);
});

test("the shadow: one line of metrics when the answers differ, none when they agree; never a name or a key", () => {
	const lines: string[] = [];
	const deps: ReachDeps = { log: (l) => lines.push(l) };
	const hit = (file: string, t0: number) => ({ file, t0, t1: t0 + 1000, label: "caption", score: 0.5 });
	const rows = { reader: "search" as const, hits: [hit("ghl::secret-file-a", 0), hit("ghl::secret-file-b", 5000)] };
	assert.equal(shadowReport("search", rows, rows, { current: 1, files: 3 }, deps), "same");
	assert.equal(lines.length, 0);
	const records = { reader: "search" as const, hits: [hit("ghl::secret-file-c", 0)] };
	assert.equal(shadowReport("search", rows, records, { current: 1, files: 3 }, deps), "below floors");
	assert.equal(lines.length, 1);
	assert.match(lines[0], /^\[source-store\] shadow search: 1 of 3 files from records; fileRecall 0, momentRecall 0, top1 0, rankShift 0 \(below floors\)$/);
	assert.ok(!lines[0].includes("secret"));
	assert.deepEqual(storeReachCounts(), { "search shadow: below floors": 1, "search shadow: same": 1 });
});
