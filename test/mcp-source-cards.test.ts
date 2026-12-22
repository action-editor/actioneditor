/**
 * `source_cards` (lib/mcp/tools/source-cards.ts, lib/mcp/source-cards.ts):
 * findCards, openCard, evidenceIn and makeSequence reach a caller through
 * one MCP tool, with the order held in code. Covered here:
 *   - the guided order: a cut needs find's answer string, takes only refs
 *     that answer showed, names every pick it leaves out, and refuses a
 *     string that is tampered with, another person's or old;
 *   - the gate: a file the person does not reach is never read or named;
 *   - an outage, a store that is off and a gate that fails answer with what
 *     was not searched instead of failing;
 *   - files whose records are not current are named and left out;
 *   - the cut list is the clip-spans shape.
 * The store is the bundle over the records test's file
 * (test/helpers/source-store-fixture.ts) or turbopuffer's stand-in
 * (test/helpers/text-store.ts); the reach listing, the identity and the
 * marks table are fakes. No database, no network.
 *
 *   pnpm exec tsx --test test/mcp-source-cards.test.ts
 */

import "./helpers/store-account";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { bodySpan, normalizeClipSpans } from "../lib/bulk-generate/clip-spans";
import { getTool } from "../lib/mcp/registry";
import {
	ANSWER_TTL_MS,
	aboutKeys,
	answerString,
	cutOp,
	EVIDENCE_MAX_SEC,
	evidenceOp,
	FILES_PASS,
	findOp,
	heldAnswer,
	openOp,
	resetSourceCardsAsks,
	type SourceCardsDeps,
	STORE_ASKS_PER_MINUTE,
	setSourceCardsDefaults,
} from "../lib/mcp/source-cards";
import { McpToolError } from "../lib/mcp/types";
import type { ReachableSet } from "../lib/media/search/reachable";
import { type ReachableKey, reachableKeyOf } from "../lib/media/search/types";
import { addressKey, type CanonicalRef, type SourceAddress } from "../lib/source/identity";
import { type GateDeps, type GateOptions, StoreGateError, storeGate } from "../lib/source/store/gate";
import { splitWrittenNote } from "../lib/source/store/mark-note";
import type { CardRecord } from "../lib/source/store/records/types";
import { bundleStore, findCards, localId, makeSequence, RECORDS_PASS, type SourceStore, sealScope } from "../lib/source/store/store";
import { turbopufferStore } from "../lib/source/store/store/tpuf";
import { resetStoreBreaker, STORE_BREAKER_FAILURES } from "../lib/source/store/turbopuffer";
import { ADDRESS, CANONICAL, fixtureRecords, OTHER, OTHER_CANONICAL } from "./helpers/source-store-fixture";
import { textStore } from "./helpers/text-store";

const USER = "user-1";
/** Reaches only OTHER. */
const STRANGER = "user-2";
/** Reaches only the second part of the talk, uploaded in parts. */
const PART_USER = "user-3";
const HIDDEN = { provider: "Drive", fileId: "drive-file-nobody-shared" };
const HIDDEN_CANONICAL = "5f0e2d1c-3b4a-4c5d-9e8f-7a6b5c4d3e2f";
const PART2 = { provider: "HighLevel", fileId: "the-talk-part-2" };
const SECRET = "test-secret-for-answers";
const NOW = 1_800_000_000_000;
const ENV = { SOURCE_STORE_WRITE: "1", TURBOPUFFER_API_KEY: "test-key" };
const WRITTEN = "2026-12-01T10:00:00.000Z";

/** A reach set as listReachableKeys makes one. */
function reachOf(files: Array<SourceAddress & { name?: string }>): ReachableSet {
	const keys = new Map<string, ReachableKey>();
	const names: ReachableSet["names"] = new Map();
	for (const f of files) {
		const key = reachableKeyOf(f.provider, f.fileId);
		keys.set(key, { provider: f.provider, fileId: f.fileId, sourceId: "src", via: "myfiles", ...(f.name ? { name: f.name } : {}) });
		names.set(key, { name: f.name || f.fileId, sourceId: "src" });
	}
	return { keys, providers: files.map((f) => f.provider), fileIds: files.map((f) => f.fileId), truncated: false, names };
}

const REACH: Record<string, ReachableSet> = {
	[USER]: reachOf([
		{ ...ADDRESS, name: "The talk" },
		{ ...OTHER, name: "Another cut" },
	]),
	[STRANGER]: reachOf([{ ...OTHER, name: "Another cut" }]),
	[PART_USER]: reachOf([{ ...PART2, name: "The talk (part 2)" }]),
};

/** Which canonical id and offset each address has. HIDDEN exists; nobody here reaches it. */
const IDENTITY = new Map<string, CanonicalRef>([
	[addressKey(ADDRESS), { canonicalId: CANONICAL, offsetMs: 0 }],
	[addressKey(PART2), { canonicalId: CANONICAL, offsetMs: 600_000 }],
	[addressKey(OTHER), { canonicalId: OTHER_CANONICAL, offsetMs: 0 }],
	[addressKey(HIDDEN), { canonicalId: HIDDEN_CANONICAL, offsetMs: 0 }],
]);

const gateCalls: Array<{ userId: string; opts: GateOptions }> = [];
function gateDeps(userId: string): GateDeps {
	return {
		reach: async () => REACH[userId] ?? reachOf([]),
		canonicalOfMany: async (_db, addresses) => {
			const out = new Map<string, CanonicalRef>();
			for (const a of addresses) {
				const ref = IDENTITY.get(addressKey(a));
				if (ref) out.set(addressKey(a), ref);
			}
			return out;
		},
		// The talk's second part starts at 10:00 only for the person who reached it as an upload in parts.
		partStarts: async (_db, ids) => new Map(userId === PART_USER && ids.includes(CANONICAL) ? [[CANONICAL, [600_000]]] : []),
		fileAliases: async () => ({ aliases: new Map(), cut: new Set() }),
		manifests: async () => new Map(),
	};
}
const gate: NonNullable<SourceCardsDeps["gate"]> = (db, userId, opts) => {
	gateCalls.push({ userId, opts });
	return storeGate(db, userId, opts, gateDeps(userId));
};

interface MarkRow {
	provider: string;
	provider_file_id: string;
	records_at: string | null;
	due_at: string | null;
	error: string | null;
}
const written = (a: SourceAddress, extra: Partial<MarkRow> = {}): MarkRow => ({ provider: a.provider, provider_file_id: a.fileId, records_at: WRITTEN, due_at: null, error: null, ...extra });

/** source_record_marks as a fake: rows by address, every read kept; `fail` refuses every read. */
function marksDb(rows: MarkRow[], opts: { fail?: boolean } = {}) {
	const reads: string[][] = [];
	const db = {
		from(table: string) {
			assert.equal(table, "source_record_marks", "only the marks are read from the database");
			let providers: string[] = [];
			let fileIds: string[] = [];
			const query = {
				select: () => query,
				in(column: string, values: string[]) {
					if (column === "provider") providers = values;
					else fileIds = values;
					return query;
				},
				// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable; the double has to be too.
				then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
					reads.push([...fileIds]);
					const answer = opts.fail
						? { data: null, error: { message: "the marks could not be read" } }
						: { data: rows.filter((r) => providers.includes(r.provider) && fileIds.includes(r.provider_file_id)), error: null };
					return Promise.resolve(answer).then(resolve, reject);
				},
			};
			return query;
		},
	};
	return { db: db as unknown as SupabaseClient, reads };
}

const CURRENT = [written(ADDRESS), written(OTHER), written(HIDDEN)];

interface World {
	keyA: string;
	keyB: string;
	keyHidden: string;
	talk: CardRecord[];
	bundle: SourceStore;
	all: Awaited<ReturnType<typeof fixtureRecords>>["records"];
}
let built: Promise<World> | null = null;
function world(): Promise<World> {
	built ??= (async () => {
		const a = await fixtureRecords(CANONICAL);
		const b = await fixtureRecords(OTHER_CANONICAL);
		const h = await fixtureRecords(HIDDEN_CANONICAL);
		const all = [...a.records, ...b.records, ...h.records];
		const bundle = bundleStore();
		await bundle.putRecords(all);
		return { keyA: a.file.key, keyB: b.file.key, keyHidden: h.file.key, talk: a.records.filter((r): r is CardRecord => r.kind === "card"), bundle, all };
	})();
	return built;
}

async function depsWith(extra: Partial<SourceCardsDeps> = {}): Promise<SourceCardsDeps> {
	const { bundle } = await world();
	return { store: bundle, gate, env: ENV, secret: SECRET, now: () => NOW, ...extra };
}

/** Every string an answer carries. */
const said = (x: unknown) => JSON.stringify(x);

async function secrets(): Promise<string[]> {
	const { keyA, keyB, keyHidden } = await world();
	return [CANONICAL, OTHER_CANONICAL, HIDDEN_CANONICAL, keyA, keyB, keyHidden, HIDDEN.fileId];
}

beforeEach(() => {
	resetSourceCardsAsks();
	resetStoreBreaker();
});

test("find: numbered cards from the files the person reaches, with an answer string, and the same cards findCards gives", async () => {
	const { db } = marksDb(CURRENT);
	const deps = await depsWith();
	const out = await findOp(db, USER, { words: "why did you raise the price", count: 8 }, deps);
	assert.equal(out.cards.length, 8);
	assert.deepEqual(
		out.cards.map((c) => c.ref),
		["1", "2", "3", "4", "5", "6", "7", "8"],
	);
	assert.equal(out.complete, true);
	assert.equal(out.notSearched, undefined);
	assert.equal(typeof out.answer, "string");
	assert.match(out.text, /^Files: F1 /);
	assert.match(out.text, /Matched by words only: meaning search is not on here\./);
	assert.match(out.text, /To cut: op cut with this answer/);
	assert.equal(out.meaning, "off");

	// The narrowing to current files changed nothing: findCards over the two files gives the same cards.
	const { bundle, keyA, keyB } = await world();
	const direct = await findCards(
		bundle,
		sealScope({
			files: [
				{ key: keyA, canonical: CANONICAL, addresses: [{ ...ADDRESS, offsetMs: 0, name: "The talk" }] },
				{ key: keyB, canonical: OTHER_CANONICAL, addresses: [{ ...OTHER, offsetMs: 0, name: "Another cut" }] },
			],
		}),
		{ words: "why did you raise the price", count: 8, as: "cards" },
	);
	assert.deepEqual(out.cards, direct.cards);
	assert.deepEqual(out.files, direct.files);

	for (const secret of await secrets()) assert.ok(!said(out).includes(secret), `the answer carries ${secret}`);
	console.log(`answer string for 8 cards: ${String(out.answer).length} characters`);
});

test("the order is held in code: cut needs find's answer, takes only what it showed, and names every pick left out", async () => {
	const { db } = marksDb(CURRENT);
	const deps = await depsWith();
	await assert.rejects(cutOp(USER, { picks: ["1", "2"] }, deps), (e: unknown) => e instanceof McpToolError && /run find first/.test(e.message));

	const found = await findOp(db, USER, { words: "first customers waiting list", as: "clips", count: 10 }, deps);
	assert.ok(found.answer && found.clips?.length);
	const first = found.clips[0].ref;
	const picks = [first, "2", "99", "1A", "Z", "#3"];
	const cut = await cutOp(USER, { answer: found.answer, picks, order: "time", maxSec: 90 }, deps);
	// The answer string cuts exactly as the answer it came from.
	const direct = makeSequence(found, picks, { order: "time", maxSec: 90 });
	assert.deepEqual(
		{ spans: cut.spans, used: cut.used, left: cut.left, totalSec: cut.totalSec, provider: cut.provider, fileId: cut.fileId, text: cut.text },
		{ spans: direct.spans, used: direct.used, left: direct.left, totalSec: direct.totalSec, provider: direct.provider, fileId: direct.fileId, text: direct.text },
	);
	for (const unseen of ["99", "1A", "Z"]) assert.deepEqual(cut.left.find((l) => l.ref === unseen), { ref: unseen, why: "not in the answer" }, `${unseen} was never shown`);
	assert.ok(cut.used.includes(first) && cut.used.includes("3"));
	assert.match(cut.text, /Left out 99: not in the answer\./);

	// A pick may also be a card's id or short id from the answer, when one card has it.
	const card = found.cards[1];
	const sameShort = found.cards.filter((c) => c.short === card.short).length;
	const byShort = await cutOp(USER, { answer: found.answer, picks: [card.short] }, deps);
	if (sameShort === 1) assert.deepEqual(byShort.used, [card.ref]);
	else assert.deepEqual(byShort.left, [{ ref: card.short, why: "names more than one card in the answer" }]);
	const byId = await cutOp(USER, { answer: found.answer, picks: `card ${card.ref}, ${found.cards[0].id}` }, deps);
	assert.ok(byId.used.includes(card.ref));

	// Another person's string, a changed one, an old one, one signed elsewhere: refused, never guessed from.
	await assert.rejects(cutOp(STRANGER, { answer: found.answer, picks: ["1"] }, deps), /cannot be used/);
	const [v, body, mac] = found.answer.split(".");
	const flipped = `${v}.${body.slice(0, 10)}${body[10] === "A" ? "B" : "A"}${body.slice(11)}.${mac}`;
	await assert.rejects(cutOp(USER, { answer: flipped, picks: ["1"] }, deps), /cannot be used/);
	await assert.rejects(cutOp(USER, { answer: found.answer, picks: ["1"] }, { ...deps, now: () => NOW + ANSWER_TTL_MS + 1 }), /more than a day old/);
	await assert.rejects(cutOp(USER, { answer: found.answer, picks: ["1"] }, { ...deps, secret: "another-secret" }), /cannot be used/);
	await assert.rejects(cutOp(USER, { answer: "1,2,3", picks: ["1"] }, deps), /cannot be used/);
	await assert.rejects(cutOp(USER, { answer: found.answer, picks: [] }, deps), /picks/);

	// With no signing secret there is no answer string, and nothing to cut from.
	const unsigned = await findOp(db, USER, { words: "price" }, { ...deps, secret: null });
	assert.equal(unsigned.answer, null);
	assert.ok(unsigned.cards.length > 0);
	await assert.rejects(cutOp(USER, { answer: found.answer, picks: ["1"] }, { ...deps, secret: null }), /not available/);
});

test("the cut list is the clip-spans shape: joined spans pass normalizeClipSpans, one stretch is a clip idea's own range", async () => {
	const { db } = marksDb(CURRENT);
	const deps = await depsWith();
	const found = await findOp(db, USER, { words: "price customers mug", count: 12 }, deps);
	assert.ok(found.answer);
	const files = new Set(found.cards.map((c) => c.file));
	assert.equal(files.size, 2, "the answer holds cards of both files");
	const picks = ["1", "4", "7", "10"];
	const cut = await cutOp(USER, { answer: found.answer, picks }, deps);
	assert.ok(cut.spans.length >= 2);
	assert.deepEqual(normalizeClipSpans(cut.spans), cut.spans, "the joined-idea shape, as written");
	const body = bodySpan(cut.spans);
	assert.deepEqual([cut.startSec, cut.endSec], [body?.startSec, body?.endSec], "startSec/endSec are the body span, as an idea's start_sec/end_sec");
	const own = found.files.find((f) => f.provider === cut.provider && f.fileId === cut.fileId);
	assert.ok(own, "the clip's own file is an address the answer named");
	for (const s of cut.spans) {
		if (!s.provider) continue;
		assert.ok(found.files.some((f) => f.provider === s.provider && f.fileId === s.providerFileId), "another file's span names an address the answer named");
	}
	assert.equal(cut.nextStep, undefined, "no tool takes a joined cut yet");

	const one = await cutOp(USER, { answer: found.answer, picks: ["1"] }, deps);
	assert.equal(one.spans.length, 1);
	assert.deepEqual(one.nextStep?.args, { provider: one.provider, fileId: one.fileId, start_sec: one.startSec, end_sec: one.endSec });
	assert.equal(one.nextStep?.tool, "clip_add_idea");
	assert.ok(one.nextStep?.askUser, "keeping it is asked, not done");
	for (const secret of await secrets()) assert.ok(!said([cut, one]).includes(secret), `a cut carries ${secret}`);
});

test("the gate: a file the person does not reach is never read, cut or named", async () => {
	const { db, reads } = marksDb(CURRENT);
	const fake = textStore();
	const { all, keyHidden, talk } = await world();
	const tp = turbopufferStore({ env: ENV, fetch: fake.fetch, textNamespace: "cards-text", cardNamespace: "cards-card" });
	await tp.putRecords(all);
	const deps = await depsWith({ store: tp });
	const sent = fake.requests.length;

	const found = await findOp(db, USER, { words: "price customers", count: 20 }, deps);
	assert.ok(found.cards.length > 0);
	assert.ok(found.files.every((f) => f.fileId !== HIDDEN.fileId));
	// Asked for by name: dropped and counted, never named or looked up.
	const asked = await findOp(db, USER, { words: "price", ...HIDDEN }, deps);
	assert.deepEqual(asked.cards, []);
	assert.equal(asked.dropped, 1);
	assert.match(asked.text, /1 of the files asked for could not be read/);
	const card = talk[0];
	const opened = await openOp(db, USER, { ...HIDDEN, id: localId(card.id) }, deps);
	assert.equal(opened.card, null);
	const evidence = await evidenceOp(db, USER, { ...HIDDEN, fromSec: 0, toSec: 30 }, deps);
	assert.equal(evidence.file, null);
	for (const answer of [found, asked, opened, evidence]) for (const secret of await secrets()) assert.ok(!said(answer).includes(secret), `an answer carries ${secret}`);
	assert.ok(fake.requests.length > sent);
	for (const r of fake.requests.slice(sent)) assert.ok(!said(r.body).includes(keyHidden), "no query names the hidden file");
	assert.ok(reads.every((ids) => !ids.includes(HIDDEN.fileId)), "its mark is never read");

	// Someone who reaches only the other file: the talk's cards are not theirs to open, by pick or by id.
	assert.ok(found.answer);
	const talkPick = found.cards.find((c) => found.files.find((f) => f.ref === c.file)?.fileId === ADDRESS.fileId);
	assert.ok(talkPick);
	await assert.rejects(openOp(db, STRANGER, { answer: found.answer, pick: talkPick.ref }, deps), /cannot be used/, "an answer string is its person's");
	const byId = await openOp(db, STRANGER, { ...ADDRESS, id: talkPick.id }, deps);
	assert.equal(byId.card, null);
	assert.match(byId.text, /not in a file you can open/);
	const theirs = await findOp(db, STRANGER, { words: "price customers", count: 20 }, deps);
	assert.ok(theirs.cards.length > 0 && theirs.files.every((f) => f.fileId === OTHER.fileId));
});

test("open and evidence: a card of the answer by its number, or a card or stretch by its file", async () => {
	const { db } = marksDb(CURRENT);
	const deps = await depsWith();
	const found = await findOp(db, USER, { words: "why did you raise the price", count: 8 }, deps);
	assert.ok(found.answer);
	const opened = await openOp(db, USER, { answer: found.answer, pick: "1" }, deps);
	assert.equal(opened.card?.id, found.cards[0].id);
	assert.deepEqual(opened.card?.at, found.cards[0].at);
	assert.ok(opened.evidence.length > 0);
	const file = found.files.find((f) => f.ref === found.cards[0].file);
	assert.ok(file);
	const byId = await openOp(db, USER, { provider: file.provider, fileId: file.fileId, id: found.cards[0].id }, deps);
	assert.deepEqual(byId.card, opened.card);
	await assert.rejects(openOp(db, USER, { answer: found.answer, pick: "42" }, deps), /not a card in that answer/);
	await assert.rejects(openOp(db, USER, { answer: found.answer }, deps), /answer and pick together/);

	const stretch = await evidenceOp(db, USER, { answer: found.answer, pick: "2" }, deps);
	assert.deepEqual(stretch.at, found.cards[1].at);
	assert.ok(stretch.groups.some((g) => g.kind === "segment"));
	const long = await evidenceOp(db, USER, { ...ADDRESS, fromSec: 0, toSec: 5000 }, deps);
	assert.deepEqual(long.at, [0, EVIDENCE_MAX_SEC], "a long stretch is read in its first ten minutes");
	for (const secret of await secrets()) assert.ok(!said([opened, stretch, long]).includes(secret), `an answer carries ${secret}`);
});

test("files whose records are not current are named and left out; the rest still answer", async () => {
	const deps = await depsWith();
	// The other file is being written again.
	const due = marksDb([written(ADDRESS), written(OTHER, { due_at: WRITTEN })]);
	const out = await findOp(due.db, USER, { words: "price customers", count: 20 }, deps);
	assert.ok(out.cards.length > 0);
	assert.ok(out.files.every((f) => f.fileId === ADDRESS.fileId), "only the current file answers");
	assert.equal(out.complete, false);
	assert.deepEqual(out.notSearched, ['"Another cut" (being updated)']);
	assert.match(out.text, /Not searched: "Another cut" \(being updated\)\. The answer may miss what is there\./);
	assert.deepEqual(out.notInStore, { count: 1, files: [{ ...OTHER, name: "Another cut", why: "being updated" }] });

	const cases: Array<[string, MarkRow[], string]> = [
		["no mark", [written(ADDRESS)], "not in the store yet"],
		["never written", [written(ADDRESS), written(OTHER, { records_at: null })], "not in the store yet"],
		["a refusal note", [written(ADDRESS), written(OTHER, { error: "2 record(s) refused by the shape rules: x" })], "not current"],
	];
	for (const [what, rows, why] of cases) {
		const r = await findOp(marksDb(rows).db, USER, { words: "price" }, deps);
		assert.deepEqual(r.notInStore?.files.map((f) => f.why), [why], what);
		assert.ok(r.files.every((f) => f.fileId === ADDRESS.fileId), what);
	}
	// A marks read that fails: no file is taken as current.
	const failed = await findOp(marksDb(CURRENT, { fail: true }).db, USER, { words: "price" }, deps);
	assert.deepEqual(failed.cards, []);
	assert.deepEqual(failed.notInStore?.files.map((f) => f.why), ["could not be checked", "could not be checked"]);
	assert.match(failed.text, /No cards found\./);

	// A split upload written whole: searched only where the cards reader reads split uploads.
	const split = [written(ADDRESS, { error: splitWrittenNote(2, 2) }), written(OTHER)];
	const held = await findOp(marksDb(split).db, USER, { words: "price" }, deps);
	assert.deepEqual(held.notInStore?.files, [{ ...ADDRESS, name: "The talk", why: "a split upload" }]);
	const on = await findOp(marksDb(split).db, USER, { words: "price", count: 20 }, { ...deps, env: { ...ENV, SOURCE_STORE_READ: "cards", SOURCE_STORE_READ_SPLIT: "cards" } });
	assert.equal(on.notInStore, undefined);
	assert.ok(on.files.some((f) => f.fileId === ADDRESS.fileId));
	// A later part alone: named, never read.
	const part = await findOp(marksDb([written(PART2, { error: splitWrittenNote(2, 2) })]).db, PART_USER, { words: "price" }, deps);
	assert.deepEqual(part.cards, []);
	assert.deepEqual(part.notInStore?.files, [{ ...PART2, name: "The talk (part 2)", why: "part of a split upload" }]);

	// Opening a card of a file that is not current says so instead of reading it.
	const { talk } = await world();
	const opened = await openOp(due.db, USER, { ...OTHER, id: localId(talk[0].id) }, deps);
	assert.equal(opened.card, null);
	assert.deepEqual(opened.notSearched, ['"Another cut" (being updated)']);
	assert.equal(opened.dropped, undefined, "a file that is not current is not a file they cannot open");
	assert.doesNotMatch(opened.text, /not in a file you can open/);
});

test("an outage, a store that is off and a gate that fails: the answer says what was not searched, nothing throws", async () => {
	const { db } = marksDb(CURRENT);
	const fake = textStore();
	const { all } = await world();
	const tp = turbopufferStore({ env: ENV, fetch: fake.fetch, textNamespace: "outage-text", cardNamespace: "outage-card" });
	await tp.putRecords(all);
	const deps = await depsWith({ store: tp });
	try {
		// The listing fails.
		fake.failNext(1);
		const down = await findOp(db, USER, { words: "price" }, deps);
		assert.equal(down.complete, false);
		assert.deepEqual(down.cards, []);
		assert.ok(down.notSearched?.includes(RECORDS_PASS));
		assert.equal(down.answer, null);
		assert.match(down.text, /Not searched: the source store\. The answer may miss what is there\./);

		// The listing answers, then the search fails.
		const flaky = new Proxy(tp, {
			get(target, prop, receiver) {
				if (prop !== "search") return Reflect.get(target, prop, receiver);
				return async (...a: Parameters<SourceStore["search"]>) => {
					const r = await target.search(...a);
					if (a[1].kinds?.includes("file")) fake.failNext(1);
					return r;
				};
			},
		});
		const midway = await findOp(db, USER, { words: "price" }, { ...deps, store: flaky });
		assert.equal(midway.complete, false);
		assert.deepEqual(midway.cards, []);
		assert.match(midway.text, /Not searched: the source store/);

		// Held by the breaker: answered at once, nothing sent.
		fake.failNext(STORE_BREAKER_FAILURES);
		for (let i = 0; i < STORE_BREAKER_FAILURES; i++) await findOp(db, USER, { words: "price" }, deps);
		const sent = fake.requests.length;
		const held = await findOp(db, USER, { words: "price" }, deps);
		assert.equal(fake.requests.length, sent, "a held store is not asked");
		assert.match(held.why ?? "", /stopped answering/);
		const opened = await openOp(db, USER, { ...ADDRESS, id: "csp:1-2" }, deps);
		assert.equal(opened.card, null);
		assert.match(opened.text, /Not searched: the source store/);
		const evidence = await evidenceOp(db, USER, { ...ADDRESS, fromSec: 0, toSec: 30 }, deps);
		assert.equal(evidence.file, null);
		assert.match(evidence.text, /Not searched: the source store/);
	} finally {
		resetStoreBreaker();
	}

	// The store off here: nothing is listed or asked.
	gateCalls.length = 0;
	const off = await findOp(db, USER, { words: "price" }, { ...deps, env: { TURBOPUFFER_API_KEY: "test-key" } });
	assert.deepEqual(off.notSearched, [RECORDS_PASS]);
	assert.match(off.text, /Not searched: the source store/);
	assert.equal(gateCalls.length, 0, "with the store off the gate is not asked");

	// The gate could not list the person's files.
	const refused = await findOp(db, USER, { words: "price" }, { ...deps, gate: async () => Promise.reject(new StoreGateError("the identity read failed")) });
	assert.deepEqual(refused.notSearched, [FILES_PASS]);
	assert.match(refused.text, /Not searched: your files/);
	// A pipeline the person may not open is their answer, not a gap.
	await assert.rejects(
		findOp(db, USER, { words: "price", pipelineId: "p-1" }, { ...deps, gate: async () => Promise.reject(new McpToolError("Pipeline not found", 404)) }),
		/Pipeline not found/,
	);
});

test("store asks are counted per person: past the minute's budget the tool says to wait", async () => {
	const { db } = marksDb(CURRENT);
	let now = NOW;
	const deps = await depsWith({ env: { TURBOPUFFER_API_KEY: "test-key" }, now: () => now });
	for (let i = 0; i < STORE_ASKS_PER_MINUTE; i++) await findOp(db, USER, { words: "price" }, deps);
	await assert.rejects(findOp(db, USER, { words: "price" }, deps), (e: unknown) => e instanceof McpToolError && e.status === 429);
	await findOp(db, STRANGER, { words: "price" }, deps);
	now += 60_001;
	await findOp(db, USER, { words: "price" }, deps);
});

test("an answer string holds exactly the refs, files and times it showed", async () => {
	const { db } = marksDb(CURRENT);
	const deps = await depsWith();
	const found = await findOp(db, USER, { words: "first customers waiting list", as: "clips", count: 10 }, deps);
	const token = await answerString(found, USER, SECRET, NOW);
	const held = await heldAnswer(token, USER, SECRET, NOW);
	assert.ok(!("refused" in held));
	assert.deepEqual(held.files, found.files.map(({ ref, provider, fileId }) => ({ ref, provider, fileId })));
	assert.deepEqual(
		held.cards.map(({ ref, file, at, id, short, kind }) => ({ ref, file, at, id, short, kind })),
		found.cards.map(({ ref, file, at, id, short, kind }) => ({ ref, file, at, id, short, kind })),
	);
	assert.deepEqual(
		held.clips?.map(({ ref, file, at, cards }) => ({ ref, file, at, cards })),
		found.clips?.map(({ ref, file, at, cards }) => ({ ref, file, at, cards })),
	);
	console.log(`answer string for ${found.cards.length} cards and ${found.clips?.length ?? 0} clips: ${token.length} characters`);
});

test("about: signposts by name, as the cards are filed", async () => {
	const { db } = marksDb(CURRENT);
	const deps = await depsWith();
	const { talk } = await world();
	const topic = talk.flatMap((c) => c.posts).find((p) => p.kind === "topic");
	assert.ok(topic);
	assert.deepEqual(aboutKeys([`topic: ${topic.label}`]), [`topic:${topic.key}`]);
	assert.deepEqual(aboutKeys([topic.label]), [`topic:${topic.key}`], "words alone are a topic");
	const listed = await findOp(db, USER, { about: [`topic: ${topic.label}`], count: 5 }, deps);
	assert.equal(listed.cards.length, 5);
	assert.ok(listed.cards.every((c) => c.why.startsWith("filed under topic:")));
	assert.equal(listed.meaning, undefined, "no words, no meaning search to speak of");
});

test("meaning search is tried only with card vectors on, and an answer says when it did not run", async () => {
	const { db } = marksDb(CURRENT);
	let asked = 0;
	const deps = await depsWith({
		env: { ...ENV, SOURCE_CARD_VECTORS: "1" },
		embed: async () => {
			asked += 1;
			return { ok: false, unavailable: true, message: "meaning search not available right now", reason: "no box" };
		},
	});
	const out = await findOp(db, USER, { words: "price" }, deps);
	assert.equal(asked, 1);
	assert.equal(out.meaning, "unavailable");
	assert.match(out.text, /Matched by words only: none of your browsers was open with the editor to read the search by meaning\./);
	assert.ok(out.cards.length > 0, "words alone still answer");
});

test("the tool: one server tool, four ops, no namespace or file list from a client", async () => {
	const tool = getTool("source_cards");
	assert.ok(tool?.handler);
	assert.equal(tool.runtime, "server");
	const props = tool.inputSchema.properties as Record<string, { enum?: string[] }>;
	assert.deepEqual(props.op.enum, ["find", "open", "evidence", "cut"]);
	for (const key of Object.keys(props)) assert.doesNotMatch(key, /namespace|^files$|fileIds|canonical/i, `${key} is not a client's to give`);
	assert.ok(tool.description.length < 600, `the description is ${tool.description.length} characters`);
	assert.deepEqual(tool.inputSchema.required, ["op"]);

	const { db } = marksDb(CURRENT);
	setSourceCardsDefaults(await depsWith());
	try {
		const ctx = { userId: USER, supabase: db as never };
		const found = (await tool.handler({ op: "find", words: "price", as: "clips", count: "5" }, ctx)) as Awaited<ReturnType<typeof findOp>>;
		assert.equal(found.op, "find");
		assert.equal(found.cards.length, 5);
		const cut = (await tool.handler({ op: "cut", answer: found.answer, pick: "1, 2" }, ctx)) as Awaited<ReturnType<typeof cutOp>>;
		assert.equal(cut.op, "cut");
		assert.ok(cut.used.length > 0);
		await assert.rejects(tool.handler({ op: "sequence" }, ctx), /op: find, open, evidence or cut/);
		await assert.rejects(tool.handler({ op: "find", provider: "ghl" }, ctx), /provider and fileId go together/);
	} finally {
		setSourceCardsDefaults({});
	}
});
