/**
 * The first records-backed readers (lib/source/store/read.ts, readers.ts;
 * plan D5, "First reader switches: what is built"): over the baselines'
 * synthetic files (rows in the in-memory database, their records in the
 * turbopuffer fake), each reader's records answer is its rows answer; a file
 * whose records are not known to be current, a store that fails, a gate that
 * refuses or a part reached alone answers from rows and is counted; the
 * shadow logs a seeded mismatch and nothing on equality; a split upload's
 * information-only note reads rows with a split shadow until
 * SOURCE_STORE_READ_SPLIT names the reader, and its other notes read rows
 * whatever it says; with the flags off nothing of the store, the marks or the
 * gate is touched. No network.
 *
 *   pnpm exec tsx --test test/source-store-read.test.ts
 */

import "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildStamps, CARD_RULES, ensureFileCards, loadCardLinks, loadFileCards, loadFileWords } from "../lib/cards/store";
import { storedLinksOfFile } from "../lib/clip/links/store";
import { StoreGateError } from "../lib/source/store/gate";
import { markNote, splitWrittenNote } from "../lib/source/store/mark-note";
import {
	differingPaths,
	Fallback,
	isFallback,
	LOG_PER_MINUTE,
	type ReadDeps,
	readThrough,
	recordsCurrent,
	resetStoreReadCounts,
	SUMMARY_EVERY_MS,
	setReadDefaults,
	storeReadCounts,
} from "../lib/source/store/read";
import { STORE_READERS, storeReaderWanted, storeReadOn, storeShadowOn, storeSplitOn, storeSplitReader } from "../lib/source/store/read-flags";
import { cardLinksFromStore, cardsFromStore, fileLinksFromStore, visionWindowFromStore, wordsFromStore } from "../lib/source/store/readers";
import { checkRecords, RECORD_SHAPES, type SourceRecord } from "../lib/source/store/records";
import { sealScope, type SourceStore, type StoreScope } from "../lib/source/store/store";
import { turbopufferStore } from "../lib/source/store/store/tpuf";
import { resetStoreBreaker, sourceStoreWriteOn } from "../lib/source/store/turbopuffer";
import { loadVisionOverview, loadVisionWindow } from "../lib/source/vision/details";
import type { VisionDetailRows } from "../lib/source/vision/details-shape";
import { MOMENT_KINDS, MOMENT_TEXT, WINDOW_TABLE_ROWS, WINDOW_TAG_ROWS, WINDOW_TURN_ROWS, windowOfRows } from "../lib/source/vision/details-window";
import { buildRecords, dumpTables, type FileDump, refOf, scopeOf } from "../scripts/store-baselines/dump";
import { fakeDb } from "../scripts/store-baselines/fake-db";
import { syntheticFiles } from "../scripts/store-baselines/synthetic";
import { textStore } from "./helpers/text-store";

const USER = "synthetic";
const KEY = { TURBOPUFFER_API_KEY: "test-key" };
/** Records written after every row the fixture holds. */
const WRITTEN = "2099-01-01T00:00:00.000Z";
const FLAGS = ["TURBOPUFFER_API_KEY", "SOURCE_STORE_WRITE", "SOURCE_STORE_READ", "SOURCE_STORE_READ_SHADOW", "SOURCE_STORE_READ_SPLIT"] as const;
const saved = Object.fromEntries(FLAGS.map((k) => [k, process.env[k]]));

/** Nothing these tests run saves rows, so the write flag (which the reads need) starts no write. */
function flags(read: string, shadow = "", split = ""): void {
	process.env.TURBOPUFFER_API_KEY = "test-key";
	process.env.SOURCE_STORE_WRITE = "1";
	process.env.SOURCE_STORE_READ = read;
	process.env.SOURCE_STORE_READ_SHADOW = shadow;
	process.env.SOURCE_STORE_READ_SPLIT = split;
}

afterEach(() => {
	for (const k of FLAGS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	setReadDefaults({});
	resetStoreReadCounts();
	resetStoreBreaker();
});

/** A store whose every call is kept. */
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

interface World {
	files: FileDump[];
	db: SupabaseClient;
	/** Tables each request named. */
	tables: string[];
	scope: StoreScope;
	store: SourceStore;
	fake: ReturnType<typeof textStore>;
	marks: Array<Record<string, unknown>>;
}

type Made = Omit<World, "tables" | "db" | "marks"> & { rows: Record<string, Array<Record<string, unknown>>> };
let made: Promise<Made> | null = null;

async function make(files: FileDump[]): Promise<Made> {
	const built = await buildRecords(files);
	const fake = textStore();
	const store = turbopufferStore({ fetch: fake.fetch, env: KEY });
	for (const b of built) await store.putRecords(b.records);
	return { files, scope: scopeOf(built), store, fake, rows: dumpTables(files) as Record<string, Array<Record<string, unknown>>> };
}

type Row = Record<string, unknown>;
const edgeId = (n: number) => `e0000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const BOX = { x: 80, y: 590, width: 520, height: 64 };
/** The window around the first file's edge rows (withEdges). */
const EDGES = { fromSec: 1750, toSec: 1756 };

/**
 * What the shapes before frame, card and link shape 2 lost, or made a reader
 * fall back on, added to the first file's rows: faces and looks with no box,
 * objects with no label, lines not read yet or read with spaces around them,
 * a line that started long before the window, times and ends below 1 ms, an
 * end at its start, a moment of a kind the previewer does not know, two
 * picture models at one time, a name a tag reader trims and cuts; a
 * 4,000-character card text that ends in a space, 15 signposts on one card,
 * labels and a summary as saved, an empty text; link texts of 159, 239 and
 * 240 characters with their spaces, and reasons a model wrote.
 */
function withEdges(f: FileDump): FileDump {
	const rows = f.rows as unknown as { vision: Record<string, Row[]>; cards: { cards: Row[]; signposts: Row[] }; links: Row[] };
	const v = rows.vision;
	const line = (n: number, fields: Row): Row => ({
		id: edgeId(n),
		t_end_sec: null,
		box: BOX,
		score: 0.9,
		frame_width: 1280,
		frame_height: 720,
		text: null,
		text_score: null,
		source: "index",
		...fields,
	});
	const moment = (n: number, fields: Row): Row => ({
		id: edgeId(n),
		t_end_sec: null,
		model: "edge-vlm",
		setting: null,
		action: null,
		mood: null,
		camera: null,
		structured: null,
		still_url: null,
		...fields,
	});
	const vision = {
		...v,
		faces: [
			...v.faces,
			{ id: edgeId(1), t_sec: 1752, box: null, embedding: null, model: "edge-face", speaker: null },
			{ id: edgeId(2), t_sec: 1753.0004, box: { x: 10, y: 10, width: 50, height: 50 }, embedding: null, model: "edge-face", speaker: 1 },
		],
		appearance: [...v.appearance, { id: edgeId(3), t_sec: 1752, box: null, embedding: null, model: "edge-look" }],
		objectTags: [
			...v.objectTags,
			{ id: edgeId(4), t_sec: 1752, label: null, score: 0.4, box: { x: 1, y: 2, width: 3, height: 4 } },
			{ id: edgeId(5), t_sec: 1752, label: "", score: 0.3, box: null },
		],
		textRegions: [
			...v.textRegions,
			line(6, { t_sec: 1752 }),
			line(7, { t_sec: 1753, t_end_sec: 1755.0004, text: "  SALE  ends   soon ", text_score: 0.97 }),
			line(8, { t_sec: 1754.0004, box: null, score: 0, frame_width: null, frame_height: null, text: "Read by a describe", source: "vlm" }),
			line(9, { t_sec: 1700, t_end_sec: 1751.5, text: "LOWER THIRD", text_score: 0.99 }),
			line(10, { t_sec: 1755, t_end_sec: 1755, text: "A blink", text_score: 0.9 }),
		],
		moments: [
			...v.moments,
			moment(11, { t_sec: 1751.25, t_end_sec: 1753.2345678, kind: "caption", caption: "  A caption  with spaces ", setting: "", mood: "calm" }),
			moment(12, { t_sec: 1754.5, t_end_sec: 1754.5, kind: "scene", caption: "A scene that ends where it starts", still_url: "blob:local-1" }),
			moment(13, { t_sec: 1753.0004, kind: "weird", caption: "A kind the previewer does not know" }),
			moment(14, { t_sec: 1752.5, kind: "ask", caption: "yes", structured: { question: "Is it on?", answer: "yes" } }),
			moment(15, { t_sec: 1755.5, kind: "caption", model: "qwen3vl-8b", caption: "the 8B's" }),
			moment(16, { t_sec: 1755.5, kind: "caption", model: "qwen2.5-vl-3b", caption: "the 3B's" }),
		],
		entityTags: [
			...v.entityTags,
			{ id: edgeId(17), t_sec: 1752.00049, kind: "Logo", label: "  Edge Brand  ", score: 0.9, box: null, source: "vlm" },
			{ id: edgeId(18), t_sec: 1753, kind: "product", label: "p".repeat(130), score: null, box: null, source: "vlm" },
		],
	};
	const speech = { id: edgeId(100), kind: "speech", t0_ms: 1_790_000, t1_ms: 1_795_000, speaker: 0, label: "", text: "word ".repeat(800), summary: "Two  spaces\nand a line break", role: "answer", labelled: true };
	const shown = { id: edgeId(101), kind: "text", t0_ms: 1_791_000, t1_ms: 1_793_000, speaker: null, label: "ON SCREEN ", text: null, summary: null, role: null, labelled: false };
	const blank = { id: edgeId(102), kind: "scene", t0_ms: 1_793_000, t1_ms: 1_794_000, speaker: null, label: "", text: "", summary: null, role: null, labelled: false };
	const posts: Row[] = Array.from({ length: 14 }, (_, i) => ({ card_id: speech.id, kind: "topic", key: `edge topic ${i + 1}`, label: `Edge topic ${i + 1} ` }));
	posts.push({ card_id: speech.id, kind: "person", key: `voice:${f.address.provider}:${f.address.fileId}:0`, label: "Speaker 1" });
	const inside = (l: Row) => l.origin !== "manual" && l.origin !== "hidden" && l.a_file_id === f.address.fileId && l.b_file_id === f.address.fileId;
	let cardLink = false;
	let ideaLink = false;
	const links = rows.links.map((l) => {
		if (!inside(l)) return l;
		if (!cardLink && l.basis === "card") {
			cardLink = true;
			return { ...l, why: "The other  speaker answers.\nIt fits. ", a_title: `${"T".repeat(158)} `, a_text: `${"x".repeat(238)} `, b_text: "y".repeat(240) };
		}
		if (!ideaLink && l.basis === "idea") {
			ideaLink = true;
			return { ...l, b_title: "t".repeat(160), why: " Both say it. " };
		}
		return l;
	});
	assert.ok(cardLink && ideaLink, "the first file has a card link and an idea link inside it");
	return {
		...f,
		rows: {
			...f.rows,
			vision,
			cards: { ...rows.cards, cards: [...rows.cards.cards, speech, shown, blank], signposts: [...rows.cards.signposts, ...posts] },
			links,
		} as unknown as FileDump["rows"],
	};
}

/**
 * Three synthetic files (the first with withEdges' rows), their records in
 * the turbopuffer fake, and a mark that says each file's records are current.
 */
async function world(
	mark: (file: FileDump) => Record<string, unknown> | null = () => ({ records_at: WRITTEN, due_at: null, error: null }),
	given?: Made,
): Promise<World> {
	made ??= (async () => {
		const files = (await syntheticFiles(3)).map((f, i) => (i === 0 ? withEdges(f) : f));
		return make(files);
	})();
	const w = given ?? (await made);
	const marks = w.files.flatMap((f) => {
		const m = mark(f);
		return m ? [{ provider: f.address.provider, provider_file_id: f.address.fileId, ...m }] : [];
	});
	const db = fakeDb({ ...w.rows, source_record_marks: marks });
	const tables: string[] = [];
	const client = {
		from: (table: string) => {
			tables.push(table);
			return db.client.from(table);
		},
		rpc: db.client.rpc.bind(db.client),
	} as unknown as SupabaseClient;
	return { files: w.files, scope: w.scope, store: w.store, fake: w.fake, db: client, tables, marks };
}

function deps(w: World, extra: Partial<ReadDeps> = {}): ReadDeps & { lines: string[]; gates: number } {
	const lines: string[] = [];
	const out = {
		store: w.store,
		gate: async () => {
			out.gates += 1;
			return w.scope;
		},
		log: (line: string) => lines.push(line),
		lines,
		gates: 0,
		...extra,
	};
	return out;
}

const withoutIds = <T extends { id?: string }>(cards: T[]) => cards.map(({ id: _id, ...c }) => c);
const wholeMs = (words: Array<{ text: string; start: number; end: number }>) => words.map((w) => [w.text, Math.round(w.start * 1000), Math.round(w.end * 1000)]);

// ─── Flags ───────────────────────────────────────────────────────────────────

test("the flags: comma or space lists, read at each call, a key and the records write needed, and read wins over the shadow", () => {
	assert.deepEqual([...STORE_READERS], ["transcript", "cards", "links", "details", "search", "similar", "related", "hubs"]);
	const env = { ...KEY, SOURCE_STORE_WRITE: "1", SOURCE_STORE_READ: " Transcript, cards ", SOURCE_STORE_READ_SHADOW: "cards links" };
	assert.equal(storeReadOn("transcript", env), true);
	assert.equal(storeReadOn("cards", env), true);
	assert.equal(storeShadowOn("cards", env), false, "a reader named in both reads records");
	assert.equal(storeShadowOn("links", env), true);
	assert.equal(storeReaderWanted("details", env), false);
	assert.equal(storeReaderWanted("cards", { SOURCE_STORE_WRITE: "1", SOURCE_STORE_READ: "cards" }), false, "no key, no reader");
	assert.equal(storeReaderWanted("cards", {}), false);
	// Without the records write no mark is kept, so records are never known current: rows, and the shadow may still run.
	for (const write of [undefined, "0", "false", ""]) {
		const off = { ...env, SOURCE_STORE_WRITE: write };
		assert.equal(storeReadOn("cards", off), false, `write ${String(write)}`);
		assert.equal(storeShadowOn("cards", off), true, "named in both, it shadows while the write is off");
		assert.equal(storeReadOn("cards", off), sourceStoreWriteOn(off));
	}
	assert.equal(storeReadOn("cards", { ...env, SOURCE_STORE_WRITE: " TRUE " }), sourceStoreWriteOn({ ...env, SOURCE_STORE_WRITE: " TRUE " }));
	// Split uploads: off unless named, and only for a reader of one file that answers from records at all.
	const split = { ...env, SOURCE_STORE_READ_SPLIT: "Cards, links search" };
	assert.equal(storeSplitOn("cards", env), false, "not named: off");
	assert.equal(storeSplitOn("cards", split), true);
	assert.equal(storeSplitOn("transcript", split), false, "read on, split not named");
	assert.equal(storeSplitOn("links", split), false, "named, but only shadowed");
	assert.equal(storeSplitOn("cards", { ...split, SOURCE_STORE_WRITE: "0" }), false, "no records write, no records read");
	assert.equal(storeSplitOn("search", { ...split, SOURCE_STORE_READ: "search" }), false, "a reader over a whole reach never takes it");
	assert.equal(storeSplitOn("details", { ...split, SOURCE_STORE_READ: "details", SOURCE_STORE_READ_SPLIT: "details" }), false, "details never takes it: part 1's rows hold only part 1's frames");
	assert.deepEqual(STORE_READERS.filter(storeSplitReader), ["transcript", "cards", "links"]);
	assert.equal(storeReaderWanted("details", { ...split, SOURCE_STORE_READ_SPLIT: "details" }), false, "it switches no reader on by itself");
});

// ─── Records answer as rows ──────────────────────────────────────────────────

test("each reader's records answer is its rows answer, file by file", async () => {
	flags("transcript,cards,links");
	const w = await world();
	const d = deps(w);
	setReadDefaults(d);
	for (const f of w.files) {
		const ref = refOf(f);
		const rowsWords = await loadFileWords(w.db, ref);
		const viaStore = await readThrough({ reader: "transcript", db: w.db, userId: USER, file: ref, serves: true, rows: () => loadFileWords(w.db, ref), records: wordsFromStore });
		assert.ok(rowsWords.length > 0);
		assert.deepEqual(wholeMs(viaStore), wholeMs(rowsWords), `${f.address.fileId}: words to the ms`);

		const build = (w.files.length && (f.rows.cards?.build as Record<string, unknown> | undefined)) || {};
		const stamp = [build.transcript_stamp, build.vision_stamp].map((s) => String(s ?? "")).join("|");
		const rowsCards = await loadFileCards(w.db, ref);
		assert.ok(rowsCards.length > 0);
		const storeCards = await readThrough({ reader: "cards", db: w.db, userId: USER, file: ref, serves: true, rows: async () => rowsCards.map((c) => ({ ...c, from: "rows" })), records: (ctx) => cardsFromStore(ctx, { rules: CARD_RULES, stamp }) });
		assert.deepEqual(storeCards, withoutIds(rowsCards), `${f.address.fileId}: cards in the rows' order, fields and signposts`);

		const rowsLinks = await loadCardLinks(w.db, ref);
		assert.deepEqual(await loadCardLinks(w.db, ref, { userId: USER }), rowsLinks, `${f.address.fileId}: card links`);
		const fromRecords = await readThrough({ reader: "cards", db: w.db, userId: USER, file: ref, serves: true, rows: async () => [], records: cardLinksFromStore });
		assert.deepEqual(fromRecords, rowsLinks);

		const before = storeReadCounts()["links records"] ?? 0;
		flags("transcript,cards");
		const linkRows = await storedLinksOfFile(w.db, USER, ref);
		flags("transcript,cards,links");
		const linkStore = await storedLinksOfFile(w.db, USER, ref);
		assert.ok(linkRows.length > 0);
		assert.deepEqual(linkStore, linkRows, `${f.address.fileId}: stored links, built ones from records merged with the rest`);
		assert.equal(storeReadCounts()["links records"], before + 1, `${f.address.fileId}: the links came from records: ${JSON.stringify(storeReadCounts())}`);

		if (f === w.files[0]) {
			// What fell back before shape 2 is answered from records (the counts above), the same as the rows.
			const long = storeCards.find((c) => c.text === "word ".repeat(800));
			assert.equal(long?.text?.length, 4000);
			assert.equal(long?.signposts.length, 15, "more than the 12 a card record kept before");
			assert.equal(long?.summary, "Two  spaces\nand a line break");
			assert.ok(storeCards.some((c) => c.label === "ON SCREEN ") && storeCards.some((c) => c.kind === "scene" && c.text === ""));
			assert.ok(rowsLinks.some((l) => l.why === "The other  speaker answers.\nIt fits. "));
			const edge = linkStore.find((s) => s.link.why === "The other  speaker answers.\nIt fits. ");
			assert.deepEqual([edge?.a.title?.length, edge?.a.text?.length, edge?.b.text?.length], [159, 239, 240]);
			assert.ok(linkStore.some((s) => s.b.title?.length === 160 && s.link.why === " Both say it. "));
		}
	}
	const counts = storeReadCounts();
	assert.equal(counts["transcript records"], 3);
	assert.equal(counts["cards records"], 9, JSON.stringify(counts));
	assert.ok(d.gates >= 15);
	assert.equal(d.lines.length, 0);
});

test("the cards route's read: ensureFileCards with fromStore answers the saved cards, from records, as from rows", async () => {
	// The fixture's build stamp counts two words the rows' reader leaves out: make it the stamp of these rows, records and all.
	const first = await world();
	const ref = refOf(first.files[0]);
	const stamps = buildStamps(await loadFileWords(first.db, ref), await loadVisionOverview(first.db, USER, ref));
	const files = first.files.map((f, i) => {
		if (i > 0) return f;
		const build = { ...(f.rows.cards?.build as Record<string, unknown>), transcript_stamp: stamps.transcript, vision_stamp: stamps.vision };
		const rows = f.rows as unknown as Record<string, Record<string, unknown> | undefined>;
		return {
			...f,
			rows: { ...f.rows, cards: { ...f.rows.cards, build }, ...(rows.facts ? { facts: { ...rows.facts, cardBuild: build } } : {}) } as FileDump["rows"],
		};
	});
	const w = await world(undefined, await make(files));
	const rows = await ensureFileCards(w.db, USER, ref, { fromStore: true });
	assert.equal(rows.built, false, "the build stamps hold");
	assert.ok(rows.cards.every((c) => typeof c.id === "string" && c.id), "saved cards, from rows");
	flags("transcript,cards");
	setReadDefaults(deps(w));
	const fromStore = await ensureFileCards(w.db, USER, ref, { fromStore: true });
	assert.deepEqual({ ...fromStore, cards: withoutIds(fromStore.cards) }, { ...rows, cards: withoutIds(rows.cards) });
	assert.ok(fromStore.cards.every((c) => c.id === undefined), `the records have no row ids: ${JSON.stringify(storeReadCounts())}`);
	const counts = storeReadCounts();
	assert.equal(counts["transcript records"], 1, JSON.stringify(counts));
	assert.equal(counts["cards records"], 1);
	// Without fromStore (a caller that uses the ids), rows.
	const plain = await ensureFileCards(w.db, USER, ref);
	assert.ok(plain.cards.every((c) => typeof c.id === "string" && c.id));
	assert.equal(storeReadCounts()["cards records"], 1);
});

// ─── Flags off ───────────────────────────────────────────────────────────────

test("flags off: the rows answer, and no store, mark or gate call is made", async () => {
	for (const k of FLAGS) delete process.env[k];
	const w = await world();
	const watched = counted(w.store);
	const d = deps({ ...w, store: watched.store });
	setReadDefaults(d);
	const ref = refOf(w.files[0]);
	await ensureFileCards(w.db, USER, ref, { fromStore: true });
	await loadCardLinks(w.db, ref, { userId: USER });
	await storedLinksOfFile(w.db, USER, ref);
	await loadVisionWindow(w.db, USER, ref, { fromSec: 0, toSec: 60 });
	// A key alone switches nothing on.
	process.env.TURBOPUFFER_API_KEY = "test-key";
	await ensureFileCards(w.db, USER, ref, { fromStore: true });
	await storedLinksOfFile(w.db, USER, ref);
	assert.deepEqual(watched.calls, []);
	assert.equal(d.gates, 0);
	assert.ok(!w.tables.includes("source_record_marks"));
	assert.deepEqual(storeReadCounts(), {});
});

// ─── Not current, failed, refused ────────────────────────────────────────────

test("records not known to be current answer from rows, counted by why", async () => {
	flags("cards");
	const cases: Array<[string, Record<string, unknown> | null]> = [
		["no mark", null],
		["due", { records_at: WRITTEN, due_at: "2026-11-16T10:00:00.000Z", error: null }],
		["never written", { records_at: null, due_at: null, error: null }],
		["noted", { records_at: WRITTEN, due_at: null, error: "skipped: the address starts 600000 ms into its file, and parts are not written yet (C7)" }],
	];
	for (const [why, mark] of cases) {
		const w = await world(() => mark);
		const d = deps(w);
		const ref = refOf(w.files[0]);
		let recordsRead = false;
		const got = await readThrough(
			{
				reader: "cards",
				db: w.db,
				userId: USER,
				file: ref,
				serves: true,
				rows: async () => "rows",
				records: async () => {
					recordsRead = true;
					return "records";
				},
			},
			d,
		);
		assert.equal(got, "rows", why);
		assert.equal(recordsRead, false);
		assert.equal(d.gates, 0, "the gate is not asked for a file whose records are not current");
		assert.equal(storeReadCounts()[`cards rows: ${why}`], 1, JSON.stringify(storeReadCounts()));
	}
	// A row change after records_at: rows.
	const w = await world(() => ({ records_at: "2026-11-16T10:00:00.000Z", due_at: null, error: null }));
	const late = await readThrough(
		{ reader: "cards", db: w.db, userId: USER, file: refOf(w.files[0]), serves: true, rows: async () => "rows", records: async () => "records", changedAt: async () => [null, "2026-11-16T10:00:00.001Z"] },
		deps(w),
	);
	assert.equal(late, "rows");
	assert.equal(storeReadCounts()["cards rows: rows changed"], 1);
	assert.deepEqual(await recordsCurrent(w.db, refOf(w.files[0]), ["2026-11-16T09:59:59.999Z"]), { current: true, recordsAt: "2026-11-16T10:00:00.000Z" });
});

// ─── Split uploads ───────────────────────────────────────────────────────────

/** What every part's mark of a split file keeps after a write that read rows from all three parts and refused nothing. */
const SPLIT_NOTE = splitWrittenNote(3, 3);
/** What a split file's write leaves when its readers must read rows. */
const SPLIT_BLOCKING: Array<[string, string]> = [
	["a part held no rows", splitWrittenNote(2, 3)],
	["refused records", `${SPLIT_NOTE}; 1 record(s) refused by the shape rules: idea 7:1000-2000:ab12: slots.0.options.0.text: too_big (max 600)`],
	["another address's rows", `${SPLIT_NOTE}; made from the rows of ghl 66f2a9c4e1b7d30012ab45cd, the address read at its start`],
];
const markWith = (error: string | null) => () => ({ records_at: WRITTEN, due_at: null, error });

test("a mark's note: only a split file written whole from every part, with nothing attached, is information", async () => {
	assert.equal(SPLIT_NOTE, "a split file, written whole from 3 of its 3 part(s)", "the text the marks already written carry");
	for (const none of [null, undefined, ""]) assert.equal(markNote(none), "none");
	for (const note of [SPLIT_NOTE, splitWrittenNote(1, 1), splitWrittenNote(12, 12)]) assert.equal(markNote(note), "information", note);
	const blocking = [
		...SPLIT_BLOCKING.map(([, note]) => note),
		splitWrittenNote(4, 3),
		"skipped: an avatar or object reference photo has no records",
		"skipped: no part of the split file holds rows; whatever records it has are kept until its last address is forgotten",
		"skipped: the address starts 600000 ms into its file, and parts are not written yet (C7)",
		"made from the rows of ghl 66f2a9c4e1b7d30012ab45cd, the file's first address with rows",
		"2 record(s) refused by the shape rules: card 3:0-1000:ab: label: too_big (max 200)",
		"turbopuffer 503: upstream failed",
		`${SPLIT_NOTE} `,
		` ${SPLIT_NOTE}`,
		`${SPLIT_NOTE};`,
		"a split file, written whole from 03 of its 3 part(s)",
		"a split file, written whole from 0 of its 0 part(s)",
		"A split file, written whole from 3 of its 3 part(s)",
		"a note",
	];
	for (const note of blocking) assert.equal(markNote(note), "blocking", note);

	// recordsCurrent: the information-only note is current only for a caller that asks, and the answer says so.
	const info = await world(markWith(SPLIT_NOTE));
	const ref = refOf(info.files[0]);
	assert.deepEqual(await recordsCurrent(info.db, ref), { current: false, why: "noted" });
	assert.deepEqual(await recordsCurrent(info.db, ref, [], { split: true }), { current: true, recordsAt: WRITTEN, split: true });
	assert.deepEqual(await recordsCurrent(info.db, ref, ["2099-01-01T00:00:00.001Z"], { split: true }), { current: false, why: "rows changed" });
	const plain = await world(markWith(null));
	assert.deepEqual(await recordsCurrent(plain.db, ref, [], { split: true }), { current: true, recordsAt: WRITTEN });
	for (const [why, note] of SPLIT_BLOCKING) {
		const w = await world(markWith(note));
		assert.deepEqual(await recordsCurrent(w.db, ref, [], { split: true }), { current: false, why: "noted" }, why);
	}
});

test("a split file whose note is information: rows and a split shadow after the reply until SOURCE_STORE_READ_SPLIT names the reader, then records", async () => {
	const w = await world(markWith(SPLIT_NOTE));
	const ref = refOf(w.files[0]);
	const rows = await loadCardLinks(w.db, ref);
	assert.ok(rows.length > 1);
	const pending: Array<() => Promise<void>> = [];
	const watched = counted(w.store);
	const d = deps({ ...w, store: watched.store }, { after: async (work) => void pending.push(work) });
	const plan = (records: typeof cardLinksFromStore = cardLinksFromStore) => ({
		reader: "cards" as const,
		db: w.db,
		userId: USER,
		file: ref,
		serves: true,
		rows: () => loadCardLinks(w.db, ref),
		records,
	});
	const seeded = plan(async (ctx) => {
		const links = await cardLinksFromStore(ctx);
		return Array.isArray(links) ? links.map((l, i) => (i === 1 ? { ...l, why: `${l.why} (seeded)` } : l)) : links;
	});

	// Off (the default): rows, and nothing of the gate or the store is asked before the reply.
	flags("cards");
	assert.deepEqual(await readThrough(plan(), d), rows);
	assert.equal(storeReadCounts()["cards rows: split"], 1, JSON.stringify(storeReadCounts()));
	assert.deepEqual([d.gates, watched.calls.length, pending.length], [0, 0, 1]);
	// After the reply the records are read as a request reads them, and compared.
	await pending.shift()?.();
	assert.equal(storeReadCounts()["cards split shadow: same"], 1, JSON.stringify(storeReadCounts()));
	assert.equal(d.gates, 1);
	assert.ok(watched.calls.length > 0);
	assert.equal(d.lines.length, 0);
	// A seeded mismatch: one line, under its own name, with the reader, the file key and the field only.
	assert.deepEqual(await readThrough(seeded, d), rows, "the split shadow never changes the answer");
	await pending.shift()?.();
	assert.equal(storeReadCounts()["cards split shadow: differs"], 1);
	assert.equal(d.lines.length, 1);
	assert.match(d.lines[0], /^\[source-store\] split shadow cards [0-9a-f]{20}: the records differ from the rows at \[1\]\.why$/);
	assert.ok(!d.lines[0].includes("seeded") && !d.lines[0].includes(ref.fileId) && !d.lines[0].includes(USER));
	assert.equal(storeReadCounts()["cards shadow: same"], undefined, "a split file is never counted as a plain shadow");
	// At most LOG_PER_MINUTE lines a minute, as every shadow line.
	const quiet = deps(w, { now: () => 120_000 });
	for (let i = 0; i < LOG_PER_MINUTE + 3; i++)
		await readThrough({ reader: "cards", db: w.db, userId: USER, file: ref, serves: true, rows: async () => [1], records: async () => [2] }, quiet);
	assert.equal(quiet.lines.length, LOG_PER_MINUTE);
	assert.ok(quiet.lines.every((line) => line.startsWith("[source-store] split shadow cards ")));
	assert.equal(storeReadCounts()["log suppressed"], 3);

	// A reader only shadowed compares its split files the same way.
	flags("", "cards");
	assert.deepEqual(await readThrough(plan(), d), rows);
	await pending.shift()?.();
	assert.equal(storeReadCounts()["cards split shadow: same"], 2);

	// On: the records answer (the seeded one shows it), and no shadow runs.
	flags("cards", "", "cards");
	assert.deepEqual(await readThrough(plan(), d), rows);
	const answered = await readThrough(seeded, d);
	assert.equal(answered[1]?.why, `${rows[1].why} (seeded)`);
	assert.equal(storeReadCounts()["cards records"], 2);
	assert.equal(pending.length, 0);
	// Named for another reader only: rows again.
	const held = storeReadCounts()["cards rows: split"] ?? 0;
	flags("cards", "", "transcript links");
	assert.deepEqual(await readThrough(seeded, d), rows);
	assert.equal(storeReadCounts()["cards rows: split"], held + 1);
});

test("a split file's other notes, and a part reached alone, read rows whatever SOURCE_STORE_READ_SPLIT says", async () => {
	const plain = (w: World) => {
		const state = { read: false };
		const plan = {
			reader: "cards" as const,
			db: w.db,
			userId: USER,
			file: refOf(w.files[0]),
			serves: true,
			rows: async () => "rows",
			records: async () => {
				state.read = true;
				return "records";
			},
		};
		return { plan, state };
	};
	for (const [why, note] of SPLIT_BLOCKING) {
		flags("cards", "", "cards");
		const w = await world(markWith(note));
		const d = deps(w);
		const { plan, state } = plain(w);
		assert.equal(await readThrough(plan, d), "rows", why);
		assert.equal(state.read, false, why);
		assert.equal(d.gates, 0, `${why}: the gate is not asked`);
		// Nor does a shadow read them: there is nothing to compare.
		flags("", "cards", "cards");
		assert.equal(await readThrough(plain(w).plan, deps(w)), "rows");
	}
	const counts = storeReadCounts();
	assert.equal(counts["cards rows: noted"], SPLIT_BLOCKING.length, JSON.stringify(counts));
	assert.equal(counts["cards shadow: rows only (noted)"], SPLIT_BLOCKING.length);

	// Reached in part (the gate's range for a part reached without part 1): rows, never a records read, flag on or off.
	const w = await world(markWith(SPLIT_NOTE));
	const ref = refOf(w.files[0]);
	const file = [...w.scope.files.values()].find((f) => f.addresses.some((a) => a.fileId === ref.fileId));
	assert.ok(file);
	const rows = await loadCardLinks(w.db, ref);
	const plan = { reader: "cards" as const, db: w.db, userId: USER, file: ref, serves: true, rows: () => loadCardLinks(w.db, ref), records: cardLinksFromStore };
	const ranged = deps(w, { gate: async () => sealScope({ files: [{ ...file, ranges: [{ from: 1_200_000, to: 2_400_000 }] }] }) });
	flags("cards", "", "cards");
	assert.deepEqual(await readThrough(plan, ranged), rows);
	assert.equal(storeReadCounts()["cards rows: part"], 1);
	flags("cards");
	assert.deepEqual(await readThrough(plan, ranged), rows);
	assert.equal(storeReadCounts()["cards rows: split"], 1);
	assert.equal(storeReadCounts()["cards split shadow: rows only (part)"], 1, "the split shadow compares no part");
	// An address past the file's start in a scope without ranges (no gate makes one): the readers refuse it themselves.
	const later = deps(w, { gate: async () => sealScope({ files: [{ ...file, addresses: file.addresses.map((a) => ({ ...a, offsetMs: 1_200_000 })) }] }) });
	flags("cards", "", "cards");
	assert.deepEqual(await readThrough(plan, later), rows);
	assert.equal(storeReadCounts()["cards rows: part"], 2);
});

test("a store that fails, a gate that refuses, a file not reached or reached in part: rows, never an empty answer", async () => {
	flags("cards");
	const w = await world();
	const ref = refOf(w.files[0]);
	const plan = (records = (ctx: Parameters<typeof cardsFromStore>[0]) => cardsFromStore(ctx, { rules: CARD_RULES })) => ({
		reader: "cards" as const,
		db: w.db,
		userId: USER,
		file: ref,
		serves: true,
		rows: () => loadFileCards(w.db, ref),
		records,
	});
	const rows = await loadFileCards(w.db, ref);

	// Turbopuffer answers 503: the read is skipped, the request reads rows, one line names the file key only.
	w.fake.failNext(1, 503);
	const d = deps(w);
	assert.deepEqual(await readThrough(plan(), d), rows);
	assert.equal(storeReadCounts()["cards rows: store"], 1, JSON.stringify(storeReadCounts()));
	assert.equal(d.lines.length, 1);
	assert.match(d.lines[0], /^\[source-store\] read cards [0-9a-f]{20}: answered from rows \(store\)$/);
	assert.ok(!d.lines[0].includes(ref.fileId) && !d.lines[0].includes(USER));
	resetStoreBreaker();

	// A throw from the store is the same.
	const throwing = await readThrough(
		plan(async () => {
			throw Object.assign(new Error("held"), { code: "store_unavailable" });
		}),
		deps(w),
	);
	assert.deepEqual(throwing, rows);

	// The gate refuses: no scope is safer than a wrong one.
	const refused = deps(w, { gate: () => Promise.reject(new StoreGateError("the split parts could not be read: timeout")) });
	assert.deepEqual(await readThrough(plan(), refused), rows);
	assert.equal(storeReadCounts()["cards rows: gate"], 1);

	// Not reachable through the asked address.
	const elsewhere = deps(w, { gate: async () => sealScope({ files: [] }) });
	assert.deepEqual(await readThrough(plan(), elsewhere), rows);
	assert.equal(storeReadCounts()["cards rows: unreached"], 1);

	// Reached in part (a later part alone): the answer is a whole file's, so rows.
	const file = [...w.scope.files.values()].find((f) => f.addresses.some((a) => a.fileId === ref.fileId));
	assert.ok(file);
	const part = deps(w, { gate: async () => sealScope({ files: [{ ...file, ranges: [{ from: 0, to: 60_000 }] }] }) });
	assert.deepEqual(await readThrough(plan(), part), rows);
	assert.equal(storeReadCounts()["cards rows: part"], 1);

	// The reader's own refusal.
	assert.deepEqual(await readThrough(plan(async () => new Fallback("cut")), deps(w)), rows);
	assert.equal(storeReadCounts()["cards rows: cut"], 1);

	// Records of another build are not these cards.
	assert.deepEqual(await readThrough(plan((ctx) => cardsFromStore(ctx, { rules: CARD_RULES, stamp: "0:0:2|" })), deps(w)), rows);
	assert.equal(storeReadCounts()["cards rows: another build"], 1);
});

test("a write that began during the read sends the request to rows", async () => {
	flags("cards");
	const w = await world();
	const ref = refOf(w.files[0]);
	let reads = 0;
	const db = {
		from: (table: string) => {
			if (table !== "source_record_marks") return w.db.from(table);
			reads += 1;
			const row = reads === 1 ? { records_at: WRITTEN, due_at: null, error: null } : { records_at: WRITTEN, due_at: "2026-11-16T10:00:00.000Z", error: null };
			const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: row, error: null }) };
			return q;
		},
	} as unknown as SupabaseClient;
	const got = await readThrough({ reader: "cards", db, userId: USER, file: ref, serves: true, rows: async () => "rows", records: async () => "records" }, deps(w));
	assert.equal(got, "rows");
	assert.equal(reads, 2);
	assert.equal(storeReadCounts()["cards rows: written meanwhile"], 1);
});

// ─── Shadow ──────────────────────────────────────────────────────────────────

test("shadow: rows answer; a seeded mismatch logs the reader, the file key and the field, never a value; equal answers log nothing", async () => {
	flags("", "cards");
	const w = await world();
	const ref = refOf(w.files[0]);
	const rows = await loadCardLinks(w.db, ref);
	const d = deps(w);
	const same = await readThrough({ reader: "cards", db: w.db, userId: USER, file: ref, serves: true, rows: () => loadCardLinks(w.db, ref), records: cardLinksFromStore }, d);
	assert.deepEqual(same, rows);
	assert.equal(d.lines.length, 0);
	assert.equal(storeReadCounts()["cards shadow: same"], 1);

	const seeded = await readThrough(
		{
			reader: "cards",
			db: w.db,
			userId: USER,
			file: ref,
			serves: true,
			rows: () => loadCardLinks(w.db, ref),
			records: async (ctx) => {
				const links = await cardLinksFromStore(ctx);
				return Array.isArray(links) ? links.map((l, i) => (i === 1 ? { ...l, why: `${l.why} (seeded)` } : l)) : links;
			},
		},
		d,
	);
	assert.deepEqual(seeded, rows, "the shadow never changes the answer");
	assert.equal(d.lines.length, 1);
	assert.match(d.lines[0], /^\[source-store\] shadow cards [0-9a-f]{20}: the records differ from the rows at \[1\]\.why$/);
	assert.ok(!d.lines[0].includes("seeded") && !d.lines[0].includes(ref.fileId));
	assert.equal(storeReadCounts()["cards shadow: differs"], 1);

	// At most LOG_PER_MINUTE lines a minute per instance.
	const quiet = deps(w, { now: () => 120_000 });
	for (let i = 0; i < LOG_PER_MINUTE + 5; i++)
		await readThrough({ reader: "cards", db: w.db, userId: USER, file: ref, serves: true, rows: async () => [1], records: async () => [2] }, quiet);
	assert.equal(quiet.lines.length, LOG_PER_MINUTE);
	assert.equal(storeReadCounts()["log suppressed"], 5);
});

test("an instance logs its counts at most once every SUMMARY_EVERY_MS, naming readers and reasons only", async () => {
	flags("cards");
	const w = await world(() => null);
	let now = 1_000_000;
	const d = deps(w, { now: () => now });
	const ref = refOf(w.files[0]);
	const read = () => readThrough({ reader: "cards", db: w.db, userId: USER, file: ref, serves: true, rows: async () => "rows", records: async () => "records" }, d);
	await read();
	now += SUMMARY_EVERY_MS - 1;
	await read();
	assert.equal(d.lines.length, 0);
	now += 1;
	await read();
	assert.deepEqual(d.lines, ["[source-store] reads in the last 10 min: cards rows: no mark 3"]);
	now += 60_000;
	await read();
	assert.equal(d.lines.length, 1, "the next line waits another SUMMARY_EVERY_MS");
	assert.equal(storeReadCounts()["cards rows: no mark"], 4, "the counts themselves keep adding up");
});

test("details: each window's records answer is its rows answer, the cases shape 2 added included", async () => {
	const w = await world();
	const d = deps(w);
	setReadDefaults(d);
	const check = checkRecords((await buildRecords(w.files)).flatMap((b) => b.records));
	assert.deepEqual(check.problems.slice(0, 3), [], "every record the edge rows make passes the shape rules");
	let asked = 0;
	for (const f of w.files) {
		const ref = refOf(f);
		const end = (f.opts.durationMs ?? 0) / 1000;
		const windows: Array<[number, number]> = [
			[0, 6],
			[12, 18],
			[end / 2, end / 2 + 6],
			[end - 6, end],
			[0, Math.min(end, 900)],
		];
		if (f === w.files[0]) windows.push([EDGES.fromSec, EDGES.toSec], [1749, 1755.0004], [1751.5, 1753.2345678]);
		for (const [fromSec, toSec] of windows) {
			const at = `${f.address.fileId} ${fromSec}–${toSec}`;
			flags("transcript,cards,links");
			const rows = await loadVisionWindow(w.db, USER, ref, { fromSec, toSec });
			flags("details");
			const records = await loadVisionWindow(w.db, USER, ref, { fromSec, toSec });
			asked += 1;
			assert.equal(storeReadCounts()["details records"], asked, `${at}: from records: ${JSON.stringify(storeReadCounts())}`);
			assert.deepEqual(records, rows, at);
		}
	}
	assert.equal(d.lines.length, 0);

	// The edge rows, as the previewer shows them, from records.
	flags("details");
	const got = await loadVisionWindow(w.db, USER, refOf(w.files[0]), EDGES);
	assert.equal(storeReadCounts()["details records"], asked + 1);
	assert.ok(got.faces.some((x) => x.box === null && x.tSec === 1752), "a face with no box");
	assert.ok(got.faces.some((x) => x.tSec === 1753.0004 && x.speaker === 1), "a face at a time below 1 ms");
	assert.ok(got.appearance?.some((x) => x.box === null), "a look with no box");
	assert.equal(got.objects.filter((x) => x.label === "" && x.tSec === 1752).length, 2, "objects with no label");
	assert.ok(got.text.some((x) => x.text === null && x.tSec === 1752 && x.box), "a line not read yet");
	assert.ok(got.text.some((x) => x.text === "  SALE  ends   soon " && x.tEndSec === 1755.0004), "a line as read, its end below 1 ms");
	assert.ok(got.text.some((x) => x.text === "Read by a describe" && x.tSec === 1754.0004 && x.box === null));
	assert.ok(got.text.some((x) => x.text === "LOWER THIRD" && x.tSec === 1700), "a line that started long before the window");
	assert.ok(got.text.some((x) => x.text === "A blink" && x.tEndSec === 1755), "an end at its start");
	assert.ok(got.moments.some((x) => x.tEndSec === 1753.2345678 && x.caption === "  A caption  with spaces " && x.setting === undefined && x.mood === "calm"));
	assert.ok(got.moments.some((x) => x.tSec === 1753.0004 && x.kind === "caption" && x.caption === "A kind the previewer does not know"));
	assert.ok(got.moments.some((x) => x.kind === "scene" && x.tEndSec === 1754.5 && x.stillUrl === "blob:local-1"));
	assert.deepEqual(
		got.moments.filter((x) => x.tSec === 1755.5).map((x) => x.caption),
		["the 3B's", "the 8B's"],
		"two models at one time, in the model order the rows give",
	);
	assert.ok(got.tags.some((x) => x.tSec === 1752.00049 && x.kind === "logo" && x.label === "Edge Brand"));
	assert.ok(got.tags.some((x) => x.kind === "product" && x.label.length === 120 && x.score === 0));
	assert.ok((got.turns?.length ?? 0) > 0, "the voices' turns in the window");
});

test("details: with the shadow flag the rows answer and the records are compared after the reply", async () => {
	flags("", "details");
	const w = await world();
	const d = deps(w);
	setReadDefaults(d);
	const ref = refOf(w.files[0]);
	const answered = await loadVisionWindow(w.db, USER, ref, EDGES);
	for (const k of FLAGS) delete process.env[k];
	assert.deepEqual(await loadVisionWindow(w.db, USER, ref, EDGES), answered, "the shadow never changes the answer");
	const counts = storeReadCounts();
	assert.equal(counts["details shadow: same"], 1, JSON.stringify(counts));
	assert.equal(d.lines.length, 0);
});

test("the window's records answer only where no read cap of the rows could have cut it, with the rows' own mapping", () => {
	const empty = { moments: [], textRegions: [], objectTags: [], entityTags: [], faces: [], appearance: [] };
	const window = { fromSec: 0, toSec: 6, momentsFromSec: 0 };
	const tags = (n: number) => Array.from({ length: n }, (_, i) => ({ t_sec: 1, kind: "person", label: `p${i}`, score: 0.5 }));
	assert.ok("rows" in windowOfRows({ ...empty, entityTags: tags(WINDOW_TAG_ROWS) }, [], window, true));
	assert.deepEqual(windowOfRows({ ...empty, entityTags: tags(WINDOW_TAG_ROWS + 1) }, [], window, true), { cap: "window tags at the cap" });
	const turns = (n: number) => Array.from({ length: n }, (_, i) => ({ voice: 0, start_sec: i / 1000, end_sec: i / 1000 + 1 }));
	assert.ok("rows" in windowOfRows(empty, turns(WINDOW_TURN_ROWS), window, true));
	assert.deepEqual(windowOfRows(empty, turns(WINDOW_TURN_ROWS + 1), window, true), { cap: "window turns at the cap" });
	const faces = (n: number) => Array.from({ length: n }, () => ({ t_sec: 1, box: null }));
	assert.ok("rows" in windowOfRows({ ...empty, faces: faces(WINDOW_TABLE_ROWS) }, [], window, true));
	assert.deepEqual(windowOfRows({ ...empty, faces: faces(WINDOW_TABLE_ROWS + 1) }, [], window, true), { cap: "window rows at the cap" });
	// On-screen text only when the index lets it be read (loadTextRegions reads none otherwise).
	const lines = { ...empty, textRegions: [{ t_sec: 1, t_end_sec: null, box: null, score: 0, text: "x", source: "vlm" }] };
	const text = (readable: boolean) => (windowOfRows(lines, [], window, readable) as { rows: VisionDetailRows }).rows.text.length;
	assert.deepEqual([text(false), text(true)], [0, 1]);
	// The copies of moments.ts momentFromDb's rules.
	const moments = readFileSync(join(process.cwd(), "lib/source/vision/moments.ts"), "utf8");
	assert.deepEqual([...MOMENT_KINDS], JSON.parse(/const KINDS = new Set<string>\((\[[^\]]*\])\);/.exec(moments)?.[1] ?? "null"));
	assert.deepEqual([...MOMENT_TEXT], JSON.parse(/const TEXT_FIELDS = (\[[^\]]*\]) as const;/.exec(moments)?.[1] ?? "null"));
});

// ─── Pieces ──────────────────────────────────────────────────────────────────

test("differingPaths names fields and positions only, treats a field set to undefined as left out, and stops at max", () => {
	assert.deepEqual(differingPaths({ a: 1, b: [1, 2], c: undefined }, { a: 1, b: [1, 2] }), []);
	assert.deepEqual(differingPaths({ a: 1, b: [1, 2, 3] }, { a: 2, b: [1, 5] }), ["a", "b.length", "b[1]"]);
	assert.deepEqual(differingPaths([{ x: "secret" }], [{ y: "secret" }]), ["[0].x", "[0].y"]);
	assert.equal(differingPaths(Array.from({ length: 20 }, (_, i) => i), Array.from({ length: 20 }, (_, i) => -i - 1), 4).length, 4);
	assert.deepEqual(differingPaths(Number.NaN, Number.NaN), []);
});

test("a record marked cut, a record of an older shape, or an address that does not read the whole file from its start: that reader reads rows", async () => {
	const w = await world();
	const file = [...w.scope.files.values()].find((f) => f.addresses.some((a) => a.fileId === w.files[0].address.fileId));
	assert.ok(file);
	const ctx = { store: w.store, scope: w.scope, file, address: file.addresses[0] };
	/** The context with a store whose records `change` alters as they are read. */
	const seeded = (change: (r: SourceRecord) => SourceRecord) => ({
		...ctx,
		store: new Proxy(w.store, {
			get(target, prop) {
				if (prop !== "fileRecords") return Reflect.get(target, prop);
				return async (...args: Parameters<SourceStore["fileRecords"]>) => {
					const read = await target.fileRecords(...args);
					return { ...read, items: read.items.map(change) };
				};
			},
		}),
	});
	const why = (got: unknown) => (isFallback(got) ? got.why : "answered");
	const window = { ...EDGES, momentsFromSec: EDGES.fromSec - 30 };
	const readers = (at: typeof ctx) =>
		Promise.all([
			wordsFromStore(at),
			cardsFromStore(at, { rules: CARD_RULES }),
			cardLinksFromStore(at),
			fileLinksFromStore(at),
			visionWindowFromStore(at, window, { textReadable: true }),
		]).then((all) => all.map(why));
	assert.deepEqual(await readers(ctx), ["answered", "answered", "answered", "answered", "answered"]);

	// A card past CARD_POSTS_MAX signposts, a link value past LINK_LIMITS (no writer makes one): rows.
	const cut = seeded((r) => (r.kind === "card" || r.kind === "link" ? ({ ...r, cut: true } as SourceRecord) : r));
	assert.deepEqual(await readers(cut), ["answered", "cut", "cut", "cut", "answered"]);

	// The files written before shape 2 hold frame, card, signpost and link records of shape 1: their readers read rows
	// (fileRecordsOf checks every record it reads), the transcript (segment shape 1, unchanged) still answers.
	assert.deepEqual([RECORD_SHAPES.segment, RECORD_SHAPES.frame, RECORD_SHAPES.card, RECORD_SHAPES.signpost, RECORD_SHAPES.link], [1, 2, 2, 2, 2]);
	const old = seeded((r) => (["frame", "card", "signpost", "link"].includes(r.kind) ? ({ ...r, shape: 1 } as SourceRecord) : r));
	assert.deepEqual(await readers(old), ["answered", "shape", "shape", "shape", "shape"]);

	// A split upload's later part (an address past the file's start) or a scope that reaches only some parts: the records
	// are the whole file's on part 1's clock, so they would answer with the neighbours' words, cards, links and frames.
	// Every reader reads rows, before the store is asked.
	const watched = counted(w.store);
	const later = { ...ctx, store: watched.store, address: { ...ctx.address, offsetMs: 1000 } };
	assert.deepEqual(await readers(later), ["part", "part", "part", "part", "part"]);
	const ranged = { ...ctx, store: watched.store, file: { ...ctx.file, ranges: [{ from: 0, to: 60_000 }] } };
	assert.deepEqual(await readers(ranged), ["part", "part", "part", "part", "part"]);
	assert.deepEqual(watched.calls, []);
	assert.equal(why(await visionWindowFromStore(ctx, { ...window, toSec: Number.NaN }, { textReadable: true })), "window");
});
