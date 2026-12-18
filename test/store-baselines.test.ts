/**
 * The store baselines, the 20-video trial and the small-model check
 * (scripts/store-baselines.ts, store-trial-20.ts, store-small-model.ts; plan
 * F12, Stage 4 row 4.6), on synthetic data only: the comparison and its
 * thresholds, the in-memory database the row readers run over, the fixed
 * queries, the row readers against the records readers on three synthetic
 * files, a dump written and read back, the organization guard, and the
 * small-model harness with a scripted stand-in. No network, no database.
 *
 *   pnpm exec tsx --test test/store-baselines.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bundleStore, findCards, makeSequence } from "../lib/source/store/store";
import { compareAnswer, compareSets, THRESHOLDS } from "../scripts/store-baselines/compare";
import { buildRecords, dumpDb, type FileDump, readDump, refOf, scopeOf, writeDump } from "../scripts/store-baselines/dump";
import { fakeDb } from "../scripts/store-baselines/fake-db";
import { assertDevOrganization, checkOrganization, LIVE_ROWS_MAX, OrgGuardError } from "../scripts/store-baselines/org-guard";
import { MAX_SEARCHES, planQueries } from "../scripts/store-baselines/queries";
import { recordsAnswer } from "../scripts/store-baselines/records-reader";
import { pooled, rowsAnswer } from "../scripts/store-baselines/rows-reader";
import {
	type Answer,
	type AnswerSet,
	cardsAnswer,
	detailsAnswer,
	type Hit,
	hitsAnswer,
	hubsAnswer,
	linksAnswer,
	type Reader,
	wordsAnswer,
} from "../scripts/store-baselines/shapes";
import {
	type Ask,
	BRIEFS,
	CALL_SCHEMA,
	checkCut,
	GUIDED_SCHEMA,
	llamaServerAsk,
	parseCall,
	runBrief,
	SEARCH_FIRST_SCHEMA,
	SYSTEM,
	scriptedAsk,
} from "../scripts/store-baselines/small-model";
import { syntheticFiles } from "../scripts/store-baselines/synthetic";

// ─── helpers ────────────────────────────────────────────────────────────────

type Entry = [query: string, reader: Reader, answer: Answer | null, error?: string];

const set = (reader: AnswerSet["reader"], entries: readonly Entry[]): AnswerSet => ({
	reader,
	via: "test",
	at: "2026-11-16T00:00:00.000Z",
	answers: entries.map(([query, r, answer, error]) => ({ query, reader: r, answer, ms: 1, ...(error ? { error } : {}) })),
});

const hit = (file: string, t0: number, t1: number, score?: number): Hit => ({ file, t0, t1, ...(score !== undefined ? { score } : {}) });

let three: Promise<FileDump[]> | null = null;
/** Three synthetic files (30, 4 and 10 minutes), made once. */
function threeFiles(): Promise<FileDump[]> {
	if (!three) three = syntheticFiles(3);
	return three;
}

// ─── the comparison ─────────────────────────────────────────────────────────

test("transcript: every word with its times, or the query fails", () => {
	const words = [
		{ text: "so", start: 0, end: 0.4 },
		{ text: "the", start: 0.4, end: 0.6 },
		{ text: "price", start: 0.6, end: 1.1 },
	];
	const same = compareAnswer(wordsAnswer(words), wordsAnswer(words));
	assert.deepEqual(same.metrics, { recall: 1, precision: 1 });
	const moved = compareAnswer(wordsAnswer(words), wordsAnswer(words.map((w, i) => (i === 1 ? { ...w, start: 0.402 } : w))));
	assert.equal(moved.metrics.recall, 0.667);
	const report = compareSets(set("rows", [["t", "transcript", wordsAnswer(words)]]), set("records", [["t", "transcript", wordsAnswer(words.slice(0, 2))]]));
	assert.equal(report.pass, false);
	assert.equal(report.results[0].metrics.precision, 1);
	assert.equal(report.results[0].metrics.recall, 0.667);
});

test("cards: look cards at the same times are told apart by label, voice signposts by number only", () => {
	const cards = [
		{ kind: "look", t0: 1, t1: 2, label: "Acme", signposts: [{ kind: "brand", key: "acme" }] },
		{ kind: "look", t0: 1, t1: 2, label: "Jane Doe", signposts: [{ kind: "voice", key: "voice:ghl:abc123:2" }] },
	];
	const links = [{ a: { t0: 1, t1: 2 }, b: { t0: 5, t1: 6 }, kind: "answers", strength: 0.8 }];
	const asRecords = [cards[0], { ...cards[1], signposts: [{ kind: "voice", key: "voice:filekey:2" }] }];
	const same = compareAnswer(cardsAnswer(cards, links), cardsAnswer(asRecords, links));
	assert.deepEqual(same.metrics, { cardRecall: 1, cardPrecision: 1, posts: 1, linkRecall: 1, linkPrecision: 1, strengths: 1 });

	const lost = compareAnswer(cardsAnswer(cards, links), cardsAnswer(cards.slice(0, 1), links));
	assert.equal(lost.metrics.cardRecall, 0.5);
	assert.ok(lost.diffs.some((d) => d.includes("jane doe") && d.endsWith("missing")));

	const weaker = compareAnswer(cardsAnswer(cards, links), cardsAnswer(cards, [{ ...links[0], strength: 0.75 }]));
	assert.equal(weaker.metrics.strengths, 0);

	const otherPost = compareAnswer(cardsAnswer(cards, links), cardsAnswer([{ ...cards[0], signposts: [{ kind: "brand", key: "acme corp" }] }, cards[1]], links));
	assert.equal(otherPost.metrics.posts, 0.5);
});

test("links: pinned, hidden and cross-file links stay rows and are only counted", () => {
	const l = (origin: string, sameFile: boolean, t0: number) => ({ a: { t0, t1: t0 + 1 }, b: { t0: t0 + 10, t1: t0 + 11 }, kind: "supports", strength: 0.5, origin, sameFile });
	const answer = linksAnswer([l("auto", true, 1), l("pinned", true, 2), l("auto", false, 3)]);
	assert.equal(answer.reader, "links");
	if (answer.reader !== "links") return;
	assert.equal(answer.links.length, 1);
	assert.equal(answer.rowsOnly, 2);
	const got = compareAnswer(answer, linksAnswer([l("auto", true, 1)]));
	assert.deepEqual(got.metrics, { linkRecall: 1, linkPrecision: 1, strengths: 1 });
	assert.ok(got.notes[0].startsWith("2 pinned"));
});

test("details: both ends of the window are kept and labels are flattened", () => {
	const items = detailsAnswer(
		[
			{ part: "face", tSec: 10 },
			{ part: "text", tSec: 16, label: "  Price on   the PAGE " },
			{ part: "tag", tSec: 16.001, label: "late" },
			{ part: "object", tSec: 9.999, label: "early" },
		],
		10,
		16,
	);
	assert.deepEqual(items, { reader: "details", items: ["face|10000|", "text|16000|price on the page"] });
	const extra = compareAnswer(items, detailsAnswer([{ part: "face", tSec: 10 }, { part: "text", tSec: 16, label: "price on the page" }, { part: "moment", tSec: 12, label: "x" }], 10, 16));
	assert.deepEqual(extra.metrics, { recall: 1, precision: 0.667 });
});

test("search: moments a few seconds apart are the same; order is measured, never failed on", () => {
	const base = [hit("ghl::a", 0, 5000), hit("ghl::b", 10_000, 15_000), hit("ghl::c", 20_000, 25_000)];
	const moved = [hit("ghl::b", 10_000, 15_000), hit("ghl::a", 7000, 9000), hit("ghl::c", 20_500, 24_000)];
	const found = compareAnswer(hitsAnswer("search", base), hitsAnswer("search", moved));
	assert.equal(found.metrics.fileRecall, 1);
	assert.equal(found.metrics.momentRecall, 1);
	assert.equal(found.metrics.top1, 1);
	assert.equal(found.metrics.rankShift, 0.667);

	const lost = compareAnswer(hitsAnswer("search", base), hitsAnswer("search", [moved[0], moved[1], hit("ghl::d", 0, 1000)]));
	assert.equal(lost.metrics.fileRecall, 0.667);
	assert.equal(lost.metrics.momentRecall, 0.667);
	assert.ok(lost.diffs.some((d) => d.startsWith("#3 ghl::c") && d.endsWith("not found")));

	const far = compareAnswer(hitsAnswer("search", base.slice(0, 1)), hitsAnswer("search", [hit("ghl::a", 8001, 9000)]));
	assert.equal(far.metrics.momentRecall, 0, "8 s later is another moment");
});

test("a reader passes when its share of queries passes; a missing answer fails, a missing baseline skips", () => {
	const base = [hit("ghl::a", 0, 5000), hit("ghl::b", 10_000, 15_000)];
	const wrong = [hit("ghl::x", 0, 5000)];
	const queries = ["s1", "s2", "s3", "s4", "s5"];
	const baseline = set(
		"rows",
		queries.map((q): Entry => [q, "search", hitsAnswer("search", base)]),
	);
	const fourOfFive = compareSets(baseline, set("records", queries.map((q, i): Entry => [q, "search", hitsAnswer("search", i === 4 ? wrong : base)])));
	assert.equal(fourOfFive.readers[0].passed, 4);
	assert.equal(fourOfFive.readers[0].pass, true, `${THRESHOLDS.search.queries * 100}% of queries is enough`);
	const threeOfFive = compareSets(baseline, set("records", queries.map((q, i): Entry => [q, "search", hitsAnswer("search", i >= 3 ? wrong : base)])));
	assert.equal(threeOfFive.readers[0].pass, false);
	assert.equal(threeOfFive.pass, false);

	const gaps = compareSets(
		set("rows", [
			["a", "cards", cardsAnswer([], [])],
			["b", "cards", cardsAnswer([], [])],
			["c", "cards", null, "runs only against the live database"],
		]),
		set("records", [
			["a", "cards", null, "timed out"],
			["c", "cards", cardsAnswer([], [])],
		]),
	);
	assert.deepEqual(
		gaps.results.map((r) => r.pass),
		[false, null, null],
	);
	assert.ok(gaps.results[0].notes.includes("no answer: timed out"));
	assert.ok(gaps.results[1].notes.includes("not asked"));
	assert.equal(gaps.readers[0].pass, false);
});

test("related: the strengths must match even when ties fill the list with other files", () => {
	const base = [hit("ghl::a", 0, 1000, 0.76), hit("ghl::b", 0, 1000, 0.64), hit("ghl::c", 0, 1000, 0.64)];
	const tiesElsewhere = [hit("ghl::a", 0, 1000, 0.76), hit("ghl::d", 0, 1000, 0.64), hit("ghl::e", 0, 1000, 0.64)];
	const ties = compareSets(set("rows", [["r", "related", hitsAnswer("related", base)]]), set("records", [["r", "related", hitsAnswer("related", tiesElsewhere)]]));
	assert.equal(ties.results[0].metrics.strengthRecall, 1);
	assert.equal(ties.results[0].metrics.fileRecall, 0.333);
	assert.equal(ties.pass, true);
	const weaker = compareSets(
		set("rows", [["r", "related", hitsAnswer("related", base)]]),
		set("records", [["r", "related", hitsAnswer("related", base.map((h) => ({ ...h, score: 0.52 })))]]),
	);
	assert.equal(weaker.pass, false);
});

test("hubs: records may count more cards than the capped rows read, never fewer", () => {
	const hubs = [
		{ key: "place:studio", label: "Studio", cards: 100, files: 5 },
		{ key: "brand:acme", label: "Acme", cards: 40, files: 3 },
	];
	const more = compareAnswer(hubsAnswer(hubs), hubsAnswer([{ ...hubs[0], cards: 120 }, hubs[1]]));
	assert.deepEqual(more.metrics, { keyRecall: 1, counts: 1 });
	assert.deepEqual(more.notes, ["1 hubs count more cards on records"]);
	const fewer = compareSets(set("rows", [["h", "hubs", hubsAnswer(hubs)]]), set("records", [["h", "hubs", hubsAnswer([{ ...hubs[0], cards: 80 }, hubs[1]])]]));
	assert.equal(fewer.results[0].metrics.counts, 0.5);
	assert.equal(fewer.pass, false);
});

// ─── the in-memory database ─────────────────────────────────────────────────

test("the in-memory database answers the filters the row readers use, as PostgREST would", async () => {
	const db = fakeDb({
		t: [
			{ id: 1, a: "x", n: 3, s: null },
			{ id: 2, a: "Y", n: 1, s: "k" },
			{ id: 3, a: "x", n: 2, s: "m" },
		],
	});
	const ids = (r: { data: unknown }) => (Array.isArray(r.data) ? r.data : [r.data]).map((x) => (x as { id: number }).id);
	assert.deepEqual(ids(await db.client.from("t").select("id").eq("a", "x").order("n", { ascending: true })), [3, 1]);
	assert.deepEqual(ids(await db.client.from("t").select("*").or("a.eq.Y,and(n.gte.3,s.is.null)").order("id")), [1, 2]);
	assert.deepEqual(ids(await db.client.from("t").select("*").not("s", "is", null).order("id")), [2, 3]);
	assert.deepEqual(ids(await db.client.from("t").select("*").order("s", { ascending: true })), [2, 3, 1], "nulls last going up");
	assert.deepEqual(ids(await db.client.from("t").select("*").order("s", { ascending: false })), [1, 3, 2], "nulls first going down");
	assert.deepEqual(ids(await db.client.from("t").select("*").in("n", [1, 2]).order("id").range(1, 1)), [3]);
	assert.deepEqual(ids(await db.client.from("t").select("*").ilike("a", "y")), [2]);
	assert.deepEqual(ids(await db.client.from("t").select("*").or("s.not.is.null,n.lt.2").order("id")), [2, 3]);
	assert.deepEqual(ids(await db.client.from("t").select("*").match({ a: "x", n: 2 }).maybeSingle()), [3]);
	assert.equal((await db.client.from("t").select("*").eq("id", 9).maybeSingle()).data, null);
	assert.deepEqual((await db.client.from("missing").select("*")).data, []);
	assert.match(String((await db.client.from("t").select("*").or("n.near.3")).error?.message), /does not know the filter near/);
	assert.match(String((await db.client.rpc("search_moments")).error?.message), /not available offline/);
	assert.equal(db.stats.requests, 12);
	assert.deepEqual(db.stats.rpcs, ["search_moments"]);
});

test("pooled keeps the order and runs at most `size` at once", async () => {
	let running = 0;
	let most = 0;
	const out = await pooled([5, 1, 4, 2, 3], 2, async (n) => {
		running += 1;
		most = Math.max(most, running);
		await new Promise((r) => setTimeout(r, n));
		running -= 1;
		return n * 10;
	});
	assert.deepEqual(out, [50, 10, 40, 20, 30]);
	assert.equal(most, 2);
});

// ─── the fixed queries, the dump, rows against records ──────────────────────

test("the queries are the same for the same rows, with stable ids", async () => {
	const files = await threeFiles();
	const a = planQueries(files);
	const b = planQueries(structuredClone(files));
	assert.deepEqual(a, b);
	assert.equal(new Set(a.map((q) => q.id)).size, a.length);
	for (const n of ["01", "02", "03"]) for (const r of ["transcript", "cards", "links", "details-a", "details-b", "similar", "related"]) assert.ok(a.some((q) => q.id === `${n}-${r}`), `${n}-${r}`);
	const searches = a.filter((q) => q.reader === "search");
	assert.ok(searches.length >= 3 && searches.length <= MAX_SEARCHES);
	assert.equal(a[a.length - 1].id, "hubs");
	for (const q of a) if (q.reader === "details") assert.ok(q.toSec - q.fromSec === 6 && q.toSec <= (q.file.durationSec ?? 0));
});

test("a dump is written and read back as it was", async () => {
	const files = (await threeFiles()).slice(1);
	const queries = planQueries(files);
	const dir = mkdtempSync(join(tmpdir(), "store-baselines-"));
	try {
		const baseline = set("rows", [["02-transcript", "transcript", wordsAnswer([{ text: "hi", start: 0, end: 0.2 }])]]);
		writeDump(dir, { via: "synthetic", at: baseline.at, files: files.length }, files, queries, baseline);
		const back = readDump(dir);
		assert.deepEqual(back.files, JSON.parse(JSON.stringify(files)));
		assert.deepEqual(back.queries, queries);
		assert.deepEqual(back.baseline, baseline);
		assert.equal(back.meta.files, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("records built from the rows answer as the row readers do over the same rows", async () => {
	const files = await threeFiles();
	const queries = planQueries(files);
	const refs = files.map(refOf);
	const db = dumpDb(files);
	const rows = set("rows", []);
	rows.answers = await pooled(queries, 4, (q) => rowsAnswer({ db: db.client, userId: "synthetic", files: refs, offline: true }, q));
	const built = await buildRecords(files);
	assert.ok(built.every((b) => b.records.length > 0 && b.records.every((r) => !String(r.id).includes("ghl"))));
	const store = bundleStore();
	for (const b of built) await store.putRecords(b.records);
	const scope = scopeOf(built);
	const records = set("records", []);
	records.answers = await pooled(queries, 4, (q) => recordsAnswer({ store, scope }, q));

	const offline = rows.answers.filter((a) => a.reader === "search" || a.reader === "similar");
	assert.ok(offline.length > 0 && offline.every((a) => a.answer === null && /live database/.test(a.error ?? "")));
	assert.ok(records.answers.every((a) => a.answer !== null), records.answers.find((a) => !a.answer)?.error);

	const report = compareSets(rows, records);
	const by = new Map(report.readers.map((r) => [r.reader, r]));
	for (const reader of ["transcript", "cards", "links", "details"] as const) {
		const r = by.get(reader);
		assert.ok(r?.pass === true && r.passed === r.compared && r.compared > 0, `${reader}: ${JSON.stringify(r)}`);
	}
	assert.equal(by.get("related")?.pass, true);
	assert.equal(by.get("hubs")?.pass, true);
	assert.equal(by.get("search")?.pass, null, "search runs only against the live database");
	assert.equal(by.get("similar")?.pass, null);
	assert.equal(report.pass, true);
	assert.equal(db.stats.rpcs.length, 0, "no reader asked the offline database for an RPC");
});

// ─── the organization guard ─────────────────────────────────────────────────

const KEY = "tpuf_test_not_a_real_key";

function orgFetch(opts: { names: string[][]; rows?: Record<string, number>; listStatus?: number; metaStatus?: number; seen?: string[] }) {
	return async (url: string, init: RequestInit): Promise<Response> => {
		assert.equal((init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
		opts.seen?.push(url);
		const u = new URL(url);
		const meta = /\/v1\/namespaces\/([^/]+)\/metadata$/.exec(u.pathname);
		if (meta) {
			if (opts.metaStatus) return new Response("{}", { status: opts.metaStatus });
			return Response.json({ approx_row_count: opts.rows?.[meta[1]] ?? 0, approx_logical_bytes: 1000 });
		}
		if (opts.listStatus) return new Response('{"error":"unauthorized"}', { status: opts.listStatus });
		const page = Number(u.searchParams.get("cursor") ?? 0);
		const next = page + 1 < opts.names.length ? String(page + 1) : null;
		return Response.json({ namespaces: opts.names[page].map((id) => ({ id })), next_cursor: next });
	};
}

test("the guard tells Dev from production by what the live namespaces hold, and never shows the key", async () => {
	const env = { TURBOPUFFER_API_KEY: KEY };
	const dev = await checkOrganization({ env, fetch: orgFetch({ names: [["source-look-clip-v1", "source-face-v1", "trial-sources-text-v1"]] }) });
	assert.equal(dev.org, "dev");
	assert.equal(dev.liveRows, 0);
	assert.deepEqual(
		dev.live.map((n) => n.name),
		["source-look-clip-v1", "source-face-v1"],
	);
	await assertDevOrganization({ env, fetch: orgFetch({ names: [["source-look-clip-v1"]] }) });

	const seen: string[] = [];
	const prod = await checkOrganization({
		env,
		fetch: orgFetch({ names: [["a-namespace"], ["source-look-clip-v1", "source-face-people-v1"]], rows: { "source-look-clip-v1": LIVE_ROWS_MAX + 1 }, seen }),
	});
	assert.equal(prod.org, "production", "the second page's namespaces are read too");
	assert.ok(seen.some((u) => u.includes("cursor=1")));
	await assert.rejects(
		assertDevOrganization({ env, fetch: orgFetch({ names: [["source-look-clip-v1"]], rows: { "source-look-clip-v1": 250_000 } }) }),
		(e: unknown) => e instanceof OrgGuardError && /production's/.test(e.message) && !e.message.includes(KEY),
	);

	for (const unknown of [
		await checkOrganization({ env: {}, fetch: orgFetch({ names: [[]] }) }),
		await checkOrganization({ env, fetch: orgFetch({ names: [[]], listStatus: 401 }) }),
		await checkOrganization({ env, fetch: orgFetch({ names: [["source-speaker-v1"]], metaStatus: 500 }) }),
		await checkOrganization({ env, fetch: async () => Promise.reject(new Error("offline")) }),
	]) {
		assert.equal(unknown.org, "unknown", unknown.why);
		assert.ok(!JSON.stringify(unknown).includes(KEY));
	}
	await assert.rejects(assertDevOrganization({ env, fetch: orgFetch({ names: [[]], listStatus: 403 }) }), /not known/);
});

// ─── the small-model check ──────────────────────────────────────────────────

async function briefContext() {
	const built = await buildRecords(await threeFiles());
	const store = bundleStore();
	for (const b of built) await store.putRecords(b.records);
	const durations = new Map(built.map((b) => [`${b.ref.provider}::${b.ref.fileId}`, b.ref.durationSec ?? 0]));
	return { store, scope: scopeOf(built), durations };
}

test("a call is parsed strictly: a known tool, its arguments in range", () => {
	assert.deepEqual(parseCall({ tool: "findCards", args: { words: "price", count: 8, as: "clips" } }), {
		tool: "findCards",
		args: { words: "price", count: 8, as: "clips" },
	});
	assert.deepEqual(parseCall({ tool: "makeSequence", args: { picks: [2, "B"], maxSec: 30 } }), { tool: "makeSequence", args: { picks: ["2", "B"], maxSec: 30 } });
	assert.throws(() => parseCall({ tool: "deleteFiles", args: {} }), /findCards or makeSequence/);
	assert.throws(() => parseCall({ tool: "findCards", args: { words: "x", count: 50 } }), /1 to 20/);
	assert.throws(() => parseCall({ tool: "findCards", args: { words: "x", cardKinds: ["gossip"] } }), /cardKinds/);
	assert.throws(() => parseCall({ tool: "makeSequence", args: { picks: [] } }), /picks/);
	assert.throws(() => parseCall(["findCards"]), /JSON object/);
});

test("the scripted stand-in cuts all five briefs from refs it was shown", async () => {
	const ctx = await briefContext();
	for (const brief of BRIEFS) {
		const r = await runBrief(scriptedAsk(), "scripted", brief, ctx);
		assert.equal(r.pass, true, `${brief.id}: ${r.problems.join("; ")}`);
		assert.deepEqual(
			r.turns.map((t) => t.tool),
			["findCards", "makeSequence"],
		);
		assert.equal(r.parsed, 2);
		assert.equal(r.asks, 2, "the fenced reply parses on the first try");
		assert.ok(r.cut && r.cut.spans.length > 0 && r.cut.totalSec > 0 && r.cut.totalSec <= brief.maxSec * 1.2);
		assert.deepEqual(r.unknownRefs, []);
	}
});

test("a model that picks refs it was never shown, answers in prose or skips the search is caught", async () => {
	const ctx = await briefContext();
	const invented = await runBrief(scriptedAsk(BRIEFS, { invent: true }), "scripted", BRIEFS[0], ctx);
	assert.equal(invented.pass, false);
	assert.deepEqual(invented.unknownRefs, ["99"]);
	assert.ok(invented.problems.some((p) => p.includes("did not show: 99")));
	assert.ok(invented.problems.includes("the cut is empty"));

	const prose: Ask = async () => "Sure! I would use the strongest claim about pricing.";
	const talked = await runBrief(prose, "prose", BRIEFS[0], ctx);
	assert.equal(talked.pass, false);
	assert.equal(talked.asks, 2, "one retry with the reason");
	assert.equal(talked.turns[0].ok, false);
	assert.match(talked.problems[0], /no usable call/);

	const hasty: Ask = async () => JSON.stringify({ tool: "makeSequence", args: { picks: ["1"] } });
	const skipped = await runBrief(hasty, "hasty", BRIEFS[0], ctx);
	assert.equal(skipped.pass, false);
	assert.ok(skipped.problems.some((p) => p.includes("makeSequence before any findCards")));
});

test("guided mode lets the first reply only search, without the card kinds filter; free mode offers both tools throughout", async () => {
	const ctx = await briefContext();
	const seen: Array<Record<string, unknown> | undefined> = [];
	const scripted = scriptedAsk();
	const recording: Ask = async (model, messages, tools, opts) => {
		seen.push(opts?.schema);
		return scripted(model, messages, tools, opts);
	};
	const guided = await runBrief(recording, "scripted", BRIEFS[2], ctx, { mode: "guided" });
	assert.equal(guided.pass, true);
	assert.equal(guided.mode, "guided");
	assert.deepEqual(seen, [SEARCH_FIRST_SCHEMA, GUIDED_SCHEMA]);
	assert.ok(!JSON.stringify(SEARCH_FIRST_SCHEMA).includes("makeSequence"));
	assert.ok(!JSON.stringify(GUIDED_SCHEMA).includes("cardKinds"));
	seen.length = 0;
	const free = await runBrief(recording, "scripted", BRIEFS[2], ctx);
	assert.equal(free.mode, "free");
	assert.deepEqual(seen, [CALL_SCHEMA, CALL_SCHEMA]);
	assert.ok(JSON.stringify(CALL_SCHEMA).includes("cardKinds"));
	assert.ok(!/what to look for|\["2", "B"\]/.test(SYSTEM), "the prompt describes the arguments instead of showing values a small model copies");
});

test("a cut is checked against the brief's length and the files' lengths", async () => {
	const ctx = await briefContext();
	const answer = await findCards(ctx.store, ctx.scope, { words: "price on the page", count: 8, as: "clips" });
	const cut = makeSequence(answer, ["1"], { maxSec: 30 });
	assert.deepEqual(checkCut(cut, answer, 30, ctx.durations), { ok: true, problems: [] });
	const file = `${cut.provider}::${cut.fileId}`;
	const past = checkCut({ ...cut, spans: [{ startSec: 10, endSec: (ctx.durations.get(file) ?? 0) + 5 }] }, answer, 30, ctx.durations);
	assert.ok(past.problems.some((p) => p.includes("past the file's")));
	assert.ok(checkCut({ ...cut, totalSec: 40 }, answer, 30, ctx.durations).problems.some((p) => p.includes("runs 40 s")));
	assert.ok(checkCut({ ...cut, spans: [{ ...cut.spans[0], provider: "ghl", providerFileId: "elsewhere" }] }, answer, 30, ctx.durations).problems[0].includes("did not show"));
});

test("llama-server is asked with the box's body, and a refused schema is dropped once", async () => {
	const bodies: Array<Record<string, unknown>> = [];
	const stub: typeof fetch = async (input, init) => {
		assert.equal(String(input), "http://127.0.0.1:8089/v1/chat/completions");
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		bodies.push(body);
		if (body.response_format) return new Response('{"error":{"message":"failed to parse grammar"}}', { status: 400 });
		return Response.json({ choices: [{ message: { content: '{"tool":"findCards","args":{"words":"price"}}' } }] });
	};
	const stats = { replies: 0, droppedSchema: 0 };
	const ask = llamaServerAsk("http://127.0.0.1:8089/", { fetch: stub, stats });
	const reply = await ask("llama3.2-3b-instruct", [{ role: "user", content: "hi" }], [], { schema: { type: "object" }, maxTokens: 300, temperature: 0.2 });
	assert.equal(reply, '{"tool":"findCards","args":{"words":"price"}}');
	assert.deepEqual(bodies[0].response_format, { type: "json_schema", json_schema: { name: "out", schema: { type: "object" } } });
	assert.deepEqual(bodies[0].chat_template_kwargs, { enable_thinking: false });
	assert.equal(bodies[0].max_tokens, 300);
	assert.equal(bodies[0].model, "llama3.2-3b-instruct");
	assert.equal(bodies[1].response_format, undefined);
	assert.deepEqual(stats, { replies: 1, droppedSchema: 1 });
});
