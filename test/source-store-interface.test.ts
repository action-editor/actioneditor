/**
 * The source store's one interface (lib/source/store/store; plan Track D,
 * D1 and D6a; Stage 4 row 4.4) over the records test's file: the bundle
 * implementation and the turbopuffer one (through a stand-in for the store,
 * test/helpers/text-store.ts) hold the same records and must give the same
 * answers, for the raw reads and for findCards, openCard, evidenceIn and
 * makeSequence. Also: a second write is a no-op, resume ids, deletes, the
 * outage breaker, card meaning vectors, what an answer may name, and that
 * the bundle side reaches nothing server-only. No network.
 *
 *   pnpm exec tsx --test test/source-store-interface.test.ts
 */

import { ns, TEST_STORE_ACCOUNT } from "./helpers/store-account";
import assert from "node:assert/strict";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { TEXT_SCHEMA } from "../lib/source/store/records/namespaces";
import type { CardRecord, LinkRecord, RecordKind, SourceRecord } from "../lib/source/store/records/types";
import {
	type BundleStore,
	bundleStore,
	CARD_MEANING_DIM,
	type CardsAnswer,
	evidenceIn,
	findCards,
	LONG_WORDS,
	localId,
	MEANINGS_PASS,
	makeSequence,
	openCard,
	planSearch,
	type Read,
	RECORDS_PASS,
	readFilter,
	rowHolds,
	STORE_WORDS_BYTES,
	type SearchHit,
	type SearchQuery,
	type SourceStore,
	type StoreScope,
	StoreScopeError,
	StoreWriteError,
	sealScope,
	wordsFit,
} from "../lib/source/store/store";
import { CARD_STORE_SCHEMA, TEXT_FILES_PER_QUERY, TEXT_STORE_SCHEMA, type TurbopufferStore, turbopufferStore, WRITE_IF_CHANGED } from "../lib/source/store/store/tpuf";
import { resetStoreBreaker, STORE_BREAKER_FAILURES, STORE_BREAKER_HOLD_MS } from "../lib/source/store/turbopuffer";
import { ADDRESS, CANONICAL, DURATION_SEC, fixtureRecords, OTHER, OTHER_CANONICAL } from "./helpers/source-store-fixture";
import { passes, textStore } from "./helpers/text-store";

const ROOT = process.cwd();
const ENV = { TURBOPUFFER_API_KEY: "test-key" };
const MODEL = "bge-small-en-v1.5#fp32-cls-r1";
/** What the plan measured on this file. */
const PLAN_COUNTS: Record<RecordKind, number> = { file: 1, chapter: 4, segment: 439, frame: 1200, person: 8, card: 846, signpost: 46, link: 255, idea: 8 };

type Built = Awaited<ReturnType<typeof fixtureRecords>>;

interface World {
	a: Built;
	b: Built;
	all: SourceRecord[];
	scope: StoreScope;
	bundle: BundleStore;
	fake: ReturnType<typeof textStore>;
	tp: TurbopufferStore;
	stores: Array<[string, SourceStore]>;
}

const fileOf = (key: string, canonical: string, address: { provider: string; fileId: string }, name?: string) => ({
	key,
	canonical,
	addresses: [{ ...address, offsetMs: 0, ...(name ? { name } : {}) }],
});

/** The namespaces the requests named, as sent: the account's own (helpers/store-account.ts). */
const sentTo = new Set<string>();
/** The stand-in behind the account's names: it is handed each request under the name the code gave, so it keeps its records by that. */
function underAccount(fetch: (url: string, init: RequestInit) => Promise<Response>) {
	return (url: string, init: RequestInit) => {
		sentTo.add(/\/v2\/namespaces\/([^/?]+)/.exec(url)?.[1] ?? "");
		return fetch(url.replace(/(\/v2\/namespaces\/)a[0-9a-f]{24}-/, "$1"), init);
	};
}

let world: Promise<World> | null = null;
function setup(): Promise<World> {
	world ??= (async () => {
		resetStoreBreaker();
		const a = await fixtureRecords(CANONICAL);
		const b = await fixtureRecords(OTHER_CANONICAL);
		const all = [...a.records, ...b.records];
		const scope = sealScope({ files: [fileOf(a.file.key, CANONICAL, ADDRESS, "The talk"), fileOf(b.file.key, OTHER_CANONICAL, OTHER, "Another cut")] });
		const bundle = bundleStore();
		const fake = { ...textStore() };
		fake.fetch = underAccount(fake.fetch);
		const tp = turbopufferStore({ env: ENV, fetch: fake.fetch, textNamespace: "test-text", cardNamespace: "test-card" });
		await bundle.putRecords(all);
		await tp.putRecords(all);
		return { a, b, all, scope, bundle, fake, tp, stores: [["bundle", bundle], ["turbopuffer", tp]] };
	})();
	return world;
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const round = (n: number | null) => (n === null ? null : Math.round(n * 1e6) / 1e6);
/** A search answer with its scores rounded, for comparing two stores. */
const shown = (r: Read<SearchHit>) => ({ ...r, items: r.items.map((h) => ({ record: h.record, score: round(h.score) })) });
/** Every string an answer carries, for checking what it names. */
const said = (answer: unknown) => JSON.stringify(answer);

test("the fixture is the records test's file: 2,807 records of nine kinds", async () => {
	const { a, b } = await setup();
	const counts: Partial<Record<RecordKind, number>> = {};
	for (const r of a.records) counts[r.kind] = (counts[r.kind] ?? 0) + 1;
	assert.deepEqual(counts, PLAN_COUNTS);
	assert.equal(a.records.length, 2807);
	assert.notEqual(a.file.key, b.file.key);
	assert.equal(b.records.length, a.records.length, "the second file is the same rows under another canonical id");
	assert.equal(DURATION_SEC, 1800.04);
});

test("a write: every record once, 2,000 to a request, with the schema and the change condition", async () => {
	const { fake, all } = await setup();
	// Every request named the account's own namespace, never the shared name.
	assert.ok(sentTo.has(ns("test-text")));
	assert.ok([...sentTo].every((n) => n.startsWith(`a${TEST_STORE_ACCOUNT}-`)));
	const writes = fake.requests.filter((r) => r.namespace === "test-text" && r.path === "" && r.method === "POST");
	assert.deepEqual(
		writes.map((w) => (w.body.upsert_rows as unknown[]).length),
		[2000, 2000, 1614],
	);
	for (const w of writes) {
		assert.deepEqual(w.body.upsert_condition, WRITE_IF_CHANGED);
		assert.deepEqual(w.body.schema, JSON.parse(JSON.stringify(TEXT_STORE_SCHEMA)));
	}
	assert.deepEqual(Object.keys(TEXT_STORE_SCHEMA), [...Object.keys(TEXT_SCHEMA), "digest"], "the plan's schema and the digest");
	const held = fake.rows("test-text");
	assert.equal(held.length, all.length);
	assert.ok(held.every((r) => typeof r.digest === "string" && /^[0-9a-f]{16}$/.test(String(r.digest))));
});

test("a second write of the same records is a no-op in both stores; a changed record is written alone", async () => {
	const { bundle, tp, fake, all } = await setup();
	const before = JSON.stringify(fake.rows("test-text"));
	const again = await tp.putRecords(all);
	assert.deepEqual(again, { rows: all.length, requests: 3, written: 0, unchanged: all.length });
	assert.equal(JSON.stringify(fake.rows("test-text")), before, "the store holds exactly what it held");
	assert.deepEqual(await bundle.putRecords(all), { rows: all.length, requests: 0, written: 0, unchanged: all.length });

	const chapter = all.find((r) => r.kind === "chapter") as SourceRecord;
	const changed = { ...chapter, text: `${chapter.text} (renamed)` };
	assert.deepEqual(await tp.putRecords([changed]), { rows: 1, requests: 1, written: 1, unchanged: 0 });
	assert.deepEqual(await bundle.putRecords([changed]), { rows: 1, requests: 0, written: 1, unchanged: 0 });
	// Put it back, so later tests read the file as built.
	await tp.putRecords([chapter]);
	await bundle.putRecords([chapter]);
});

test("a write the shape rules or limits refuse sends nothing", async () => {
	const { tp, bundle, fake, a } = await setup();
	const sent = fake.requests.length;
	const card = a.records.find((r) => r.kind === "card") as CardRecord;
	for (const store of [tp, bundle]) {
		await assert.rejects(store.putRecords([card, card]), StoreWriteError, "an id twice");
		await assert.rejects(store.putRecords([{ ...card, t1_ms: card.t0_ms - 1 }]), StoreWriteError, "ends before it starts");
	}
	assert.equal(fake.requests.length, sent);
});

test("both stores give back every record exactly as built, by file key or canonical id", async () => {
	const { stores, a, b } = await setup();
	for (const [name, store] of stores) {
		for (const [built, canonical] of [
			[a, CANONICAL],
			[b, OTHER_CANONICAL],
		] as const) {
			const byKey = await store.fileRecords(built.file.key, { internal: true });
			assert.equal(byKey.complete, true, name);
			assert.deepEqual(byKey.items, [...built.records].sort(byId), `${name}: every record survives`);
			const byCanonical = await store.fileRecords(canonical, { internal: true });
			assert.deepEqual(byCanonical.items, byKey.items, `${name}: a canonical id reads the same file`);
		}
	}
});

test("both stores give the same answers to the same reads", async () => {
	const { bundle, tp, fake, scope, a, b } = await setup();
	const topic = (a.records.find((r) => r.kind === "card" && r.keys.some((k) => k.startsWith("topic:"))) as CardRecord).keys.find((k) => k.startsWith("topic:")) as string;
	const queries: Array<[string, SearchQuery]> = [
		["cards about the price", { text: "price on the page", kinds: ["card"], limit: 15 }],
		["any record about a mug", { text: "Acme mug logo", limit: 30 }],
		["on-screen text", { screen: "acme podcast", limit: 25 }],
		["words and screen summed", { text: "Jane", screen: "Jane Doe founder", limit: 20 }],
		["frames with a laptop in a stretch", { kinds: ["frame"], labels: ["Laptop"], time: { t0: 1_250_000, t1: 1_262_000 }, limit: 50 }],
		["cards under a topic", { kinds: ["card"], signposts: [topic], limit: 40 }],
		["speech cards, a listing past its limit", { kinds: ["card"], sub: ["speech"], limit: 25 }],
		["one file asked for, one key outside the scope", { text: "customers", files: [b.file.key, "0123456789abcdef0123"], limit: 10 }],
		["stretches of two files", { kinds: ["segment"], within: [{ file: a.file.key, t0: 60_000, t1: 75_000 }, { file: b.file.key, t0: 1_000_000, t1: 1_010_000 }], limit: 100 }],
		["words that are not words", { text: "!!! ...", limit: 10 }],
		["a person's lines", { kinds: ["segment"], signposts: [`voice:${a.file.key}:0`], time: { t0: 0, t1: 120_000 }, limit: 200 }],
		// A label holding a word anywhere (Glob): a name's word, a word inside an object's label, past the limit.
		["labels holding a word, objects and names", { kinds: ["frame"], labelsHolding: ["Mug", "phon"], limit: 60 }],
		["labels holding a word in a stretch", { kinds: ["frame"], labelsHolding: ["jane"], time: { t0: 0, t1: 300_000 }, limit: 50 }],
		["labels holding no word", { kinds: ["frame"], labelsHolding: ["zebra"], limit: 10 }],
		// Words each record must hold beside its ranking (ContainsAnyToken under And and Or).
		["captions holding every word", { kinds: ["frame"], text: "talking talk microphones microphone table", textHas: { all: [{ any: ["talking", "talk"] }, { any: ["microphones", "microphone"] }] }, limit: 30 }],
		[
			"on-screen lines holding one side of an or",
			{ screen: "jane acme episode", screenHas: { either: [{ all: [{ any: ["jane"] }, { any: ["acme"] }] }, { any: ["episode"] }] }, limit: 25 },
		],
		["words no record holds", { text: "acme mug", textHas: { all: [{ any: ["acme"] }, { any: ["zebra"] }] }, limit: 10 }],
	];
	for (const [what, q] of queries) {
		const x = await bundle.search(scope, q);
		const y = await tp.search(scope, q);
		assert.deepEqual(shown(y), shown(x), what);
		// The bundle reads the store's filter as the stand-in reads it.
		const plan = planSearch(scope, q);
		if (plan.files.length) {
			const filter = readFilter(plan.files, plan.conditions);
			for (const row of tp.backend === "turbopuffer" ? [...bundle.rows()] : []) assert.equal(rowHolds(row, filter), passes(row, filter), `${what}: ${row.id}`);
		}
	}
	const priced = await bundle.search(scope, queries[0][1]);
	assert.ok(priced.items.length === 15 && priced.more, "a word search finds more than it shows and says so");
	assert.ok(priced.items.every((h) => h.record.kind === "card" && (h.score ?? 0) > 0));
	const narrowed = await tp.search(scope, queries[7][1]);
	assert.equal(narrowed.dropped, 1, "a file key outside the scope is dropped and counted");
	assert.ok(narrowed.items.every((h) => h.record.file === b.file.key));
	assert.equal((await tp.search(scope, queries[9][1])).items.length, 0);
	const laptop = await tp.search(scope, queries[4][1]);
	assert.ok(laptop.items.length > 0 && laptop.items.every((h) => h.record.kind === "frame" && h.record.labels.includes("laptop")));

	// The label filter: a frame with a label holding one of the words, as strpos reads it; one Glob for each word.
	const holding = await bundle.search(scope, { kinds: ["frame"], labelsHolding: ["Mug", "phon"], limit: 10_000 });
	const holds = (r: SourceRecord) => r.kind === "frame" && r.labels.some((l) => l.includes("mug") || l.includes("phon"));
	assert.ok(holding.items.length > 0 && holding.items.every((h) => holds(h.record)));
	assert.equal(holding.items.length, a.records.filter(holds).length + b.records.filter(holds).length, "every frame holding one");
	assert.ok(holding.items.some((h) => h.record.kind === "frame" && h.record.labels.includes("acme mug")), "a name's word");
	assert.ok(holding.items.some((h) => h.record.kind === "frame" && h.record.labels.includes("microphone")), "inside an object's label");
	const sentFilters = async (q: SearchQuery): Promise<string[]> => {
		const from = fake.queries().length;
		await tp.search(scope, q);
		return fake.queries().slice(from).map((x) => JSON.stringify(x.filters));
	};
	const globs = await sentFilters({ kinds: ["frame"], labelsHolding: ["Mug", "phon"], limit: 5 });
	assert.ok(globs.length > 0);
	for (const f of globs) assert.ok(f.includes('["Or",[["labels","Glob","*mug*"],["labels","Glob","*phon*"]]]'), f);
	for (const store of [bundle, tp]) {
		for (const term of ["mu*", "m?g", "[m]ug", "mu\\g", "{mug,cup}"]) await assert.rejects(store.search(scope, { kinds: ["frame"], labelsHolding: [term] }), /glob character/);
	}
	// The word filter: each group one ContainsAnyToken, the groups under And and Or.
	const words = await sentFilters(queries[14][1]);
	assert.ok(words.length > 0);
	for (const f of words) assert.ok(f.includes('["And",[["text","ContainsAnyToken","talking talk"],["text","ContainsAnyToken","microphones microphone"]]]'), f);
	const both = await bundle.search(scope, queries[14][1]);
	assert.ok(both.items.length > 0);
	for (const h of both.items) {
		const said = new Set(h.record.text.toLowerCase().split(/[^a-z']+/));
		assert.ok((said.has("talking") || said.has("talk")) && (said.has("microphones") || said.has("microphone")), "every record holds a word of each group");
	}
	// A word group past the store's query length is not sent, as words past it are not.
	const longGroup = await tp.search(scope, { text: "acme", textHas: { any: ["acme", "x".repeat(STORE_WORDS_BYTES)] }, limit: 5 });
	assert.deepEqual(longGroup.notSearched, [RECORDS_PASS]);

	const someIds = [...a.records.slice(0, 3), ...b.records.slice(-2)].map((r) => r.id);
	for (const ids of [someIds, [...someIds, `${a.file.key}:sg:1-2`, "0123456789abcdef0123:f"]]) {
		assert.deepEqual(await tp.recordsById(scope, ids), await bundle.recordsById(scope, ids));
	}
	for (const kind of ["segment", "frame", "card", "idea"] as const) {
		const want = new Set(a.records.filter((r) => r.kind === kind).map((r) => r.id));
		assert.deepEqual(await tp.existingIds(a.file.key, kind), want, `resume ids: ${kind}`);
		assert.deepEqual(await bundle.existingIds(CANONICAL, kind), want);
	}
	const stretch = { scope, kinds: ["segment", "frame", "chapter"] as RecordKind[], t0: 600_000, t1: 640_000 };
	assert.deepEqual(await tp.fileRecords(a.file.key, stretch), await bundle.fileRecords(a.file.key, stretch));
});

test("the four operations give the same answers over both stores, sized for a small model", async () => {
	const { bundle, tp, scope, a } = await setup();
	const answers: Record<string, [unknown, unknown]> = {};
	const both = async (what: string, run: (s: SourceStore) => Promise<unknown>) => {
		const x = await run(bundle);
		const y = await run(tp);
		assert.deepEqual(y, x, what);
		answers[what] = [x, y];
		return x;
	};
	const found = (await both("findCards words", (s) => findCards(s, scope, { words: "why did you raise the price", count: 8 }))) as CardsAnswer;
	assert.equal(found.cards.length, 8);
	assert.deepEqual(
		found.cards.map((c) => c.ref),
		["1", "2", "3", "4", "5", "6", "7", "8"],
	);
	assert.ok(found.cards.every((c) => c.why.startsWith("says ")));
	assert.ok(found.text.length < 3500, `findCards text is ${found.text.length} characters`);
	const clips = (await both("findCards clips", (s) => findCards(s, scope, { words: "first customers waiting list", cardKinds: ["speech"], as: "clips", count: 10 }))) as CardsAnswer;
	assert.ok(clips.clips?.length);
	const topic = (a.records.find((r) => r.kind === "card" && r.keys.some((k) => k.startsWith("topic:"))) as CardRecord).keys.find((k) => k.startsWith("topic:")) as string;
	const hub = (await both("findCards hub", (s) => findCards(s, scope, { signposts: [topic], count: 6 }))) as CardsAnswer;
	assert.equal(hub.cards.length, 6);
	assert.ok(hub.cards.every((c) => c.why.startsWith("filed under topic:")));
	assert.ok(hub.more, "a hub with more cards says so");
	const times = hub.cards.filter((c) => c.file === hub.cards[0].file).map((c) => c.at[0]);
	assert.deepEqual(times, [...times].sort((x, y) => x - y), "a hub lists its cards in time order");

	const link = a.records.find((r): r is LinkRecord => r.kind === "link" && r.basis === "card" && r.link_kind === "continues") as LinkRecord;
	const card = a.records.find((r): r is CardRecord => r.kind === "card" && r.t0_ms === link.a[0] && r.t1_ms === link.a[1]) as CardRecord;
	const opened = (await both("openCard", (s) => openCard(s, scope, { ...ADDRESS, id: localId(card.id) }))) as Awaited<ReturnType<typeof openCard>>;
	assert.equal(opened.card?.id, localId(card.id));
	assert.ok(opened.links.some((l) => l.kind === "continues"));
	assert.ok(opened.evidence.some((g) => g.kind === "segment") && opened.evidence.some((g) => g.kind === "frame"));
	assert.ok(opened.text.length < 6000, `openCard text is ${opened.text.length} characters`);
	const missing = await openCard(bundle, scope, { ...ADDRESS, id: "csp:1-2" });
	assert.equal(missing.card, null);

	const evidence = (await both("evidenceIn", (s) => evidenceIn(s, scope, ADDRESS, 600, 630))) as Awaited<ReturnType<typeof evidenceIn>>;
	assert.deepEqual(evidence.at, [600, 630]);
	assert.deepEqual(evidence.file, { ref: "F1", provider: ADDRESS.provider, fileId: ADDRESS.fileId, name: "The talk" });
	const kinds = evidence.groups.map((g) => g.kind);
	for (const k of ["chapter", "segment", "frame", "card", "person"] as const) assert.ok(kinds.includes(k), `evidence holds ${k}`);
	assert.ok(evidence.groups.every((g) => g.items.length <= 8 && g.count >= g.items.length));
	assert.ok(evidence.text.length < 6000, `evidenceIn text is ${evidence.text.length} characters`);

	const cut = makeSequence(clips, [clips.clips?.[0]?.ref ?? "A", "2", "99"], { order: "time", maxSec: 90 });
	assert.deepEqual(makeSequence(answers["findCards clips"][1] as CardsAnswer, [clips.clips?.[0]?.ref ?? "A", "2", "99"], { order: "time", maxSec: 90 }), cut);
	assert.ok(cut.spans.length >= 1 && cut.spans.length <= 6);
	assert.deepEqual(cut.left.find((l) => l.ref === "99"), { ref: "99", why: "not in the answer" });
	assert.ok(cut.totalSec <= 90 + 1e-9);
	// The clip's own file is the first pick's; a span from the other file names it, one from its own does not.
	const firstFile = clips.files.find((f) => f.ref === clips.clips?.[0]?.file);
	assert.ok(firstFile);
	assert.deepEqual([cut.provider, cut.fileId], [firstFile.provider, firstFile.fileId]);
	for (const s of cut.spans) {
		assert.ok(s.startSec >= 0 && s.endSec <= DURATION_SEC && s.endSec > s.startSec);
		if (s.provider) assert.ok(s.provider !== firstFile.provider || s.providerFileId !== firstFile.fileId, "a span of the own file names no file");
	}

	console.log(`findCards text for a small model (${found.text.length} characters):\n${found.text}`);
	console.log(`evidenceIn 10:00–10:30 (${evidence.text.length} characters):\n${evidence.text}`);
});

test("makeSequence: picks in order, joined where close, at most six stretches, other files named", () => {
	const answer: Pick<CardsAnswer, "files" | "cards" | "clips"> = {
		files: [
			{ ref: "F1", provider: "HighLevel", fileId: "own" },
			{ ref: "F2", provider: "SharedStorage", fileId: "other" },
		],
		cards: [
			{ ref: "1", file: "F1", id: "csp:10000-20000", short: "s1", kind: "speech", at: [10, 20], text: "a", posts: [], why: "x" },
			{ ref: "2", file: "F1", id: "csp:20500-30000", short: "s2", kind: "speech", at: [20.5, 30], text: "b", posts: [], why: "x" },
			{ ref: "3", file: "F2", id: "csp:5000-9000", short: "s1", kind: "speech", at: [5, 9], text: "c", posts: [], why: "x" },
			{ ref: "4", file: "F1", id: "csp:100000-100200", short: "s9", kind: "speech", at: [100, 100.2], text: "d", posts: [], why: "x" },
		],
	};
	const cut = makeSequence(answer, ["1", "2", "3", "4"], { captions: false });
	assert.deepEqual(cut.spans, [
		{ startSec: 10, endSec: 30 },
		{ startSec: 5, endSec: 9, provider: "SharedStorage", providerFileId: "other" },
	]);
	assert.deepEqual([cut.startSec, cut.endSec, cut.totalSec], [10, 30, 24]);
	assert.deepEqual(cut.used, ["1", "2", "3"]);
	assert.deepEqual(cut.left, [{ ref: "4", why: "shorter than half a second" }]);
	assert.equal(cut.reframe, true);
	assert.equal(cut.captions, false);
	const capped = makeSequence(answer, ["3", "1"], { maxSec: 5 });
	assert.deepEqual(capped.spans, [{ startSec: 5, endSec: 9 }], "the first pick's file is the clip's own");
	assert.equal(capped.provider, "SharedStorage");
	assert.deepEqual(capped.left, [{ ref: "1", why: "past 5 s" }]);
	const many = makeSequence(
		{ files: answer.files, cards: Array.from({ length: 8 }, (_, i) => ({ ...answer.cards[0], ref: String(i + 1), at: [i * 10, i * 10 + 2] as [number, number] })) },
		["1", "2", "3", "4", "5", "6", "7", "8"],
	);
	assert.equal(many.spans.length, 6);
	assert.deepEqual(
		many.left.map((l) => l.ref),
		["7", "8"],
	);
});

test("an answer names files only by the address the person reached them by", async () => {
	const { bundle, scope, a, b } = await setup();
	const found = await findCards(bundle, scope, { words: "price customers mug", count: 12, as: "clips" });
	const card = a.records.find((r) => r.kind === "card") as CardRecord;
	const opened = await openCard(bundle, scope, { ...ADDRESS, id: card.id.slice(a.file.key.length + 1) });
	const evidence = await evidenceIn(bundle, scope, OTHER, 0, 60);
	for (const answer of [found, opened, evidence, makeSequence(found, ["1", "2"])]) {
		const text = said(answer);
		for (const secret of [CANONICAL, OTHER_CANONICAL, a.file.key, b.file.key]) assert.ok(!text.includes(secret), `an answer carries ${secret}`);
	}
	assert.deepEqual(
		new Set(found.files.map((f) => `${f.provider}/${f.fileId}`)),
		new Set([`${ADDRESS.provider}/${ADDRESS.fileId}`, `${OTHER.provider}/${OTHER.fileId}`]),
	);
});

test("a read takes a sealed scope, never a list of files; a file outside it is never read", async () => {
	const { bundle, tp, fake, a, b } = await setup();
	const forged = { files: new Map([[a.file.key, fileOf(a.file.key, CANONICAL, ADDRESS)]]), gaps: [], notSearched: [], dropped: 0, truncated: false, unnamed: 0 } as unknown as StoreScope;
	for (const store of [bundle, tp] as SourceStore[]) {
		await assert.rejects(store.search(forged, { text: "price" }), StoreScopeError);
		await assert.rejects(store.recordsById(forged, [a.records[0].id]), StoreScopeError);
		await assert.rejects(store.fileRecords(a.file.key, { scope: forged }), StoreScopeError);
		await assert.rejects(store.fileRecords(a.file.key, {} as never), StoreScopeError);
	}
	const onlyA = sealScope({ files: [fileOf(a.file.key, CANONICAL, ADDRESS)] });
	const sent = fake.queries().length;
	const outside = await tp.fileRecords(b.file.key, { scope: onlyA });
	assert.deepEqual(outside, { complete: true, dropped: 1, items: [] });
	assert.equal(fake.queries().length, sent, "nothing is asked about a file outside the scope");
	const hits = await tp.search(onlyA, { text: "customers price mug", limit: 200 });
	assert.ok(hits.items.length > 0 && hits.items.every((h) => h.record.file === a.file.key));
	assert.deepEqual(await tp.recordsById(onlyA, [b.records[0].id]), { complete: true, items: [] });
	for (const q of fake.queries().slice(sent)) assert.ok(!said(q).includes(b.file.key), "no query names a file outside the scope");
});

test("a file reached only in part is read only in that part, on that part's clock", async () => {
	const { bundle, tp, a } = await setup();
	const part2 = { provider: "HighLevel", fileId: "part-2" };
	const scope = sealScope({
		files: [{ key: a.file.key, canonical: CANONICAL, addresses: [{ ...part2, offsetMs: 600_000 }], ranges: [{ from: 600_000, to: 1_200_000 }] }],
	});
	for (const store of [bundle, tp] as SourceStore[]) {
		const all = await store.search(scope, { kinds: ["segment", "frame", "card", "file", "person"], limit: 10_000 });
		assert.ok(all.items.length > 0);
		assert.ok(all.items.every((h) => h.record.t0_ms >= 600_000 && h.record.t1_ms <= 1_200_000), "nothing from another part");
		assert.ok(!all.items.some((h) => h.record.kind === "file"), "the file record spans every part");
		assert.ok(!all.items.some((h) => h.record.kind === "person" && h.record.source === "voice"), "a voice's record spans its turns in every part");
		// A face or look cluster is placed at its thumbnail alone (its ranges are not saved, G1): one placed in the part is read.
		assert.ok(all.items.some((h) => h.record.kind === "person" && h.record.source !== "voice" && h.record.t0_ms === 600_000));
		const evidence = await evidenceIn(store, scope, part2, 10, 40);
		const said = evidence.groups.find((g) => g.kind === "segment");
		assert.ok(said?.items.every((i) => i.at[0] >= 9 && i.at[0] <= 40), "times on the part's own clock");
		const found = await findCards(store, scope, { words: "price customers", count: 5 });
		assert.ok(found.cards.every((c) => c.at[0] >= 0 && c.at[1] <= 600));
		assert.deepEqual(
			found.files.map((f) => f.fileId),
			found.cards.length ? ["part-2"] : [],
		);
	}
});

test("the breaker: failed reads report what was not searched; held reads send nothing; writes still go", async () => {
	const { tp, fake, scope, all } = await setup();
	let now = 1_800_000_000_000;
	resetStoreBreaker({ now: () => now });
	try {
		fake.failNext(STORE_BREAKER_FAILURES);
		for (let i = 0; i < STORE_BREAKER_FAILURES; i++) {
			const r = await tp.search(scope, { text: "price" });
			assert.equal(r.complete, false);
			assert.deepEqual(r.items, []);
			assert.deepEqual(r.notSearched, [RECORDS_PASS]);
			assert.match(r.why ?? "", /503/);
		}
		const sent = fake.requests.length;
		const held = await tp.search(scope, { text: "price" });
		assert.equal(fake.requests.length, sent, "a held read is not sent");
		assert.equal(held.complete, false);
		assert.deepEqual(held.notSearched, [RECORDS_PASS]);
		assert.match(held.why ?? "", /stopped answering/);
		const ops = await findCards(tp, scope, { words: "price" });
		assert.equal(ops.complete, false);
		assert.deepEqual(ops.cards, []);
		assert.match(ops.text, /Not searched: the source store/);
		const evidence = await evidenceIn(tp, scope, ADDRESS, 0, 30);
		assert.equal(evidence.complete, false);
		assert.match(evidence.text, /Not searched/);
		const internal = await tp.fileRecords(all[0].file, { internal: true, kinds: ["file"] });
		assert.equal(internal.complete, true, "a writer's read is part of a write and is sent");
		await assert.rejects(tp.existingIds(all[0].file, "frame").then(() => fake.failNext(1)).then(() => tp.existingIds(all[0].file, "frame")), /503/, "resume ids throw rather than answer none");
		const write = await tp.putRecords(all.slice(0, 5));
		assert.equal(write.unchanged, 5, "a write is sent while reads are held");

		now += STORE_BREAKER_HOLD_MS + 1;
		const trial = await tp.search(scope, { text: "price" });
		assert.equal(trial.complete, true, "after the hold one read tries the store, and it answers");
		fake.failNext(STORE_BREAKER_FAILURES);
		for (let i = 0; i < STORE_BREAKER_FAILURES; i++) await tp.search(scope, { text: "price" });
		assert.match((await tp.search(scope, { text: "price" })).why ?? "", /stopped answering/);
		resetStoreBreaker();
		const back = await tp.search(scope, { text: "price" });
		assert.equal(back.complete, true);
		assert.ok(back.items.length > 0);
	} finally {
		resetStoreBreaker();
	}
});

test("words past the store's query length are never sent: both stores answer them as not searched, alike, for every caller", async () => {
	const { bundle, tp, fake, scope } = await setup();
	resetStoreBreaker();
	assert.equal(STORE_WORDS_BYTES, 8_192, "turbopuffer's longest full-text query, in UTF-8 bytes");
	// Bytes, not characters, of the words as sent (trimmed).
	assert.equal(wordsFit("a".repeat(8_192)), true);
	assert.equal(wordsFit("a".repeat(8_193)), false);
	assert.equal(wordsFit(`  ${"a".repeat(8_192)}\n`), true);
	assert.equal(wordsFit("é".repeat(4_096)), true);
	assert.equal(wordsFit("é".repeat(4_097)), false, "4,097 characters, 8,194 bytes");
	assert.equal(wordsFit(undefined), true);

	const fits = `${"price ".repeat(1_365)}ab`; // 8,192 bytes
	const long = `${fits}c`;
	assert.deepEqual(
		[planSearch(scope, { text: fits }).long, planSearch(scope, { text: long }).long, planSearch(scope, { screen: long }).long, planSearch(scope, { text: "price", screen: long }).long],
		[false, true, true, true],
	);
	// Label terms, one Glob each, take no more than a word query: 1,365 terms of five characters joined by spaces are
	// 8,189 bytes and fit, 1,366 are 8,195 and do not.
	const terms = (n: number) => Array.from({ length: n }, (_, i) => `t${String(i).padStart(4, "0")}`);
	assert.deepEqual([planSearch(scope, { labelsHolding: terms(1_365) }).long, planSearch(scope, { labelsHolding: terms(1_366) }).long], [false, true]);

	for (const q of [
		{ text: long, limit: 10 },
		{ screen: long, kinds: ["frame"], limit: 10 },
		{ text: "price", screen: long, limit: 10 },
		{ labelsHolding: terms(1_366), kinds: ["frame"], limit: 10 },
	] as SearchQuery[]) {
		const sent = fake.queries().length;
		const x = await bundle.search(scope, q);
		const y = await tp.search(scope, q);
		assert.equal(fake.queries().length, sent, "nothing is sent");
		assert.deepEqual(y, x, "both stores answer alike");
		assert.deepEqual([x.complete, x.notSearched, x.why, x.items], [false, [RECORDS_PASS], LONG_WORDS, []]);
	}
	// A query at the length is sent, and both stores find the same.
	const sent = fake.queries().length;
	const atLength = await tp.search(scope, { text: fits, limit: 5 });
	assert.equal(fake.queries().length > sent, true);
	assert.equal(atLength.complete, true);
	assert.ok(atLength.items.length > 0);
	assert.deepEqual(shown(atLength), shown(await bundle.search(scope, { text: fits, limit: 5 })));

	// A caller that does not measure its words first (findCards takes a model's words as they come) is told.
	const cards = await findCards(tp, scope, { words: long });
	assert.deepEqual([cards.complete, cards.notSearched, cards.cards], [false, [RECORDS_PASS], []]);
	assert.match(cards.text, /Not searched: the source store/);
	// Not an outage: the breaker does not count it, and the next read is sent.
	for (let i = 0; i < STORE_BREAKER_FAILURES + 1; i++) await tp.search(scope, { text: long });
	assert.equal((await tp.search(scope, { text: "price" })).complete, true);
});

test("card meanings: 768 numbers under the card's id, nearest first, words alone still answer", async () => {
	const { bundle, tp, fake, scope, a } = await setup();
	assert.equal(CARD_MEANING_DIM, 768);
	assert.deepEqual((CARD_STORE_SCHEMA as Record<string, { type?: string }>).meaning, { type: "[768]f16", ann: true });
	const speech = a.records.filter((r): r is CardRecord => r.kind === "card" && r.card_kind === "speech").slice(0, 12);
	const unit = (i: number) => Array.from({ length: CARD_MEANING_DIM }, (_, k) => (k === i ? 1 : k === i + 1 ? 0.25 : 0));
	const rows = speech.map((card, i) => ({ card, vector: unit(i) }));
	for (const store of [bundle, tp] as SourceStore[]) {
		assert.deepEqual(await store.putCardVectors(rows, MODEL), { rows: 12, requests: store === tp ? 1 : 0, written: 12, unchanged: 0 });
		assert.equal((await store.putCardVectors(rows, MODEL)).written, 0, "again: a no-op");
		await assert.rejects(store.putCardVectors([{ card: speech[0], vector: [1, 2, 3] }], MODEL), StoreWriteError);
		await assert.rejects(store.putCardVectors(rows, " "), StoreWriteError);
		await assert.rejects(store.searchCardVectors(scope, { vector: [1], model: MODEL }), RangeError);
	}
	const write = fake.requests.find((r) => r.namespace === "test-card" && r.path === "");
	assert.ok(sentTo.has(ns("test-card")), "under the account's name");
	assert.equal(write?.body.distance_metric, "cosine_distance");
	const near = await tp.searchCardVectors(scope, { vector: unit(3), model: MODEL, limit: 3 });
	assert.deepEqual(near.items[0], { id: speech[3].id, file: a.file.key, similarity: near.items[0].similarity });
	assert.ok(Math.abs(near.items[0].similarity - 1) < 1e-9);
	const bnear = await bundle.searchCardVectors(scope, { vector: unit(3), model: MODEL, limit: 3 });
	assert.deepEqual(
		bnear.items.map((h) => [h.id, round(h.similarity)]),
		near.items.map((h) => [h.id, round(h.similarity)]),
	);
	assert.equal((await tp.searchCardVectors(scope, { vector: unit(3), model: "another-model" })).items.length, 0, "vectors of another name are never compared");

	const byMeaning = await findCards(tp, scope, { vector: { values: unit(5), model: MODEL }, count: 3 });
	assert.equal(byMeaning.cards[0].id, localId(speech[5].id));
	assert.match(byMeaning.cards[0].why, /^meaning 1\.00/);
	const fused = await findCards(tp, scope, { words: "price", vector: { values: unit(5), model: MODEL }, count: 8 });
	assert.deepEqual(await findCards(bundle, scope, { words: "price", vector: { values: unit(5), model: MODEL }, count: 8 }), fused);
	assert.ok(fused.cards.some((c) => c.id === localId(speech[5].id)));

	// A spoken card's second vector, of its sentence alone: a second row, one card to a search, at the higher score.
	const far = 700;
	for (const store of [bundle, tp] as SourceStore[]) {
		assert.equal((await store.putCardVectors([{ card: speech[7], part: "own", vector: unit(far) }], MODEL)).written, 1);
		assert.equal((await store.cardVectorStamps(CANONICAL)).has(`${speech[7].id}~own`), true);
		const own = await store.searchCardVectors(scope, { vector: unit(far), model: MODEL, limit: 3 });
		assert.deepEqual([own.items[0].id, round(own.items[0].similarity)], [speech[7].id, 1], "found by its sentence, under the card's id");
		const full = await store.searchCardVectors(scope, { vector: unit(7), model: MODEL, limit: 12 });
		assert.equal(full.items.filter((h) => h.id === speech[7].id).length, 1, "the card once");
		assert.ok(full.items.every((h) => !h.id.endsWith("~own")));
		assert.equal(round(full.items[0].similarity), 1, "and still by its fuller text");
	}
	assert.match((await findCards(tp, scope, { vector: { values: unit(far), model: MODEL }, count: 3 })).cards[0].why, /^meaning 1\.00/);

	// A store whose card namespace was never written: words alone answer, and the answer is whole.
	const fresh = turbopufferStore({ env: ENV, fetch: fake.fetch, textNamespace: "test-text", cardNamespace: "test-card-empty" });
	const wordsOnly = await findCards(fresh, scope, { words: "price", vector: { values: unit(5), model: MODEL }, count: 5 });
	assert.equal(wordsOnly.complete, true);
	assert.equal(wordsOnly.cards.length, 5);
	assert.ok(!(wordsOnly.notSearched ?? []).includes(MEANINGS_PASS));
});

test("delete: a file's records and meanings go, the other file's stay", async () => {
	const { bundle, tp, fake, a, b } = await setup();
	for (const store of [bundle, tp] as SourceStore[]) {
		const gone = await store.deleteFileRecords(CANONICAL);
		// Twelve cards' vectors and one card's second (its sentence alone).
		assert.equal(gone.deleted, a.records.length + 13);
		assert.equal((await store.existingIds(a.file.key, "frame")).size, 0);
		assert.equal((await store.existingIds(b.file.key, "frame")).size, 1200);
		assert.deepEqual(await store.deleteFileRecords(a.file.key), { deleted: 0 });
	}
	const fresh = turbopufferStore({ env: ENV, fetch: fake.fetch, textNamespace: "never-written", cardNamespace: "never-written-either" });
	assert.deepEqual(await fresh.deleteFileRecords(a.file.key), { deleted: 0 }, "a namespace nothing was written to has nothing to delete");
	assert.equal(TEXT_FILES_PER_QUERY > 0, true);
	world = null;
});

test("the bundle side reaches nothing server-only: its browser bundle pulls no Node module, Supabase, store client or gate", async () => {
	const nodeOnly = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
	const reachedNode: string[] = [];
	const result = await build({
		entryPoints: [join(ROOT, "lib/source/store/store/index.ts")],
		bundle: true,
		write: false,
		platform: "browser",
		format: "esm",
		target: "es2022",
		alias: { "@": ROOT },
		metafile: true,
		logLevel: "silent",
		absWorkingDir: ROOT,
		plugins: [
			{
				name: "node-only",
				setup(b) {
					b.onResolve({ filter: /.*/ }, (args) => {
						if (!nodeOnly.has(args.path)) return undefined;
						reachedNode.push(`${args.path} from ${relative(ROOT, args.importer)}`);
						return { path: args.path, external: true };
					});
				},
			},
		],
	});
	assert.deepEqual(reachedNode, []);
	const inputs = Object.keys(result.metafile.inputs);
	const denied = [
		/@supabase\//,
		/(^|\/)lib\/supabase\//,
		/(^|\/)lib\/source\/identity/,
		/(^|\/)lib\/media\/search\/(reachable|search|similar|visual-runner)\.ts$/,
		/(^|\/)lib\/source\/store\/(turbopuffer|look|people|rekey|forget|gate)\.ts$/,
		/(^|\/)lib\/source\/store\/store\/tpuf\.ts$/,
	];
	for (const input of inputs) for (const d of denied) assert.ok(!d.test(input), `${input} is reached`);
	const packages = new Set(inputs.filter((p) => p.includes("node_modules/")).map((p) => /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)\//.exec(p)?.[1]));
	assert.deepEqual([...packages], ["zod"]);
});
