/**
 * A trial of the source store's interface (lib/source/store/store) against
 * the turbopuffer organization the local key belongs to (the Dev one), in two
 * namespaces of its own (trial-store-<stamp>-text and -card) that it deletes
 * at the end, whatever happens. It writes the records test's file (a seeded
 * 30-minute talk: 2,807 records), runs every operation and prints sizes and
 * timings, then measures what the plan needs to know: how long a filter of
 * 400 to 20,000 file keys takes, whether a second write is skipped and
 * unbilled, whether BM25 scores depend on the filter, and how close the
 * bundle's BM25 is to the store's. Never prints the key.
 *
 *   pnpm exec tsx scripts/source-store-trial.ts
 */
import { config } from "dotenv";

config({ path: ".env.local" });

import { randomBytes } from "node:crypto";
import type { CardRecord, SourceRecord } from "../lib/source/store/records/types";
import {
	bundleStore,
	CARD_MEANING_DIM,
	evidenceIn,
	findCards,
	localId,
	makeSequence,
	openCard,
	recordRows,
	type SearchQuery,
	type ScopeFile,
	type SourceStore,
	sealScope,
	type StoreScope,
} from "../lib/source/store/store";
import { TEXT_FILES_PER_QUERY, turbopufferStore } from "../lib/source/store/store/tpuf";
import { resetStoreBreaker, type StoreFetch, storeRequest } from "../lib/source/store/turbopuffer";
import { useTrialAccount } from "./store-account";
import { ADDRESS, CANONICAL, fixtureRecords, OTHER, OTHER_CANONICAL } from "../test/helpers/source-store-fixture";

type Json = Record<string, unknown>;

interface Call {
	what: string;
	method: string;
	status: number;
	ms: number;
	sent: number;
	got: number;
	json: Json | null;
}

const calls: Call[] = [];
/** The real fetch, keeping each request's size, time and answer. The key is in a header and is never kept. */
const loggedFetch: StoreFetch = async (url, init) => {
	const started = performance.now();
	const res = await fetch(url, init);
	const text = await res.clone().text();
	let json: Json | null = null;
	try {
		json = JSON.parse(text) as Json;
	} catch {
		json = null;
	}
	calls.push({
		what: new URL(url).pathname.replace(/^\/v2\/namespaces\//, ""),
		method: init.method ?? "GET",
		status: res.status,
		ms: performance.now() - started,
		sent: typeof init.body === "string" ? Buffer.byteLength(init.body) : 0,
		got: Buffer.byteLength(text),
		json,
	});
	return res;
};

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
const ms = (n: number) => `${Math.round(n)} ms`;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** Run one step: its time, and the requests it sent. */
async function step<T>(label: string, run: () => Promise<T>, describe: (out: T) => string = () => ""): Promise<T> {
	const from = calls.length;
	const started = performance.now();
	const out = await run();
	const took = performance.now() - started;
	const mine = calls.slice(from);
	const sent = mine.reduce((s, c) => s + c.sent, 0);
	const got = mine.reduce((s, c) => s + c.got, 0);
	const server = mine.map((c) => Math.round(c.ms)).join("+");
	console.log(`${label}: ${ms(took)}; ${mine.length} request${mine.length === 1 ? "" : "s"}${mine.length ? ` (${server} ms), sent ${kb(sent)}, got ${kb(got)}` : ""}${describe(out) ? `; ${describe(out)}` : ""}`);
	return out;
}

/** A seeded unit vector of CARD_MEANING_DIM numbers. */
function seededVector(seed: number): number[] {
	let s = seed >>> 0 || 1;
	const next = () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return ((s >>> 0) / 0xffffffff) * 2 - 1;
	};
	const v = Array.from({ length: CARD_MEANING_DIM }, next);
	const n = Math.hypot(...v);
	return v.map((x) => x / n);
}

const fakeFile = (i: number): ScopeFile => ({
	key: randomBytes(10).toString("hex"),
	canonical: `trial-fake-${i}`,
	addresses: [{ provider: "trial", fileId: `fake-${i}`, offsetMs: 0 }],
});

const overlap = (a: readonly string[], b: readonly string[]) => a.filter((x) => b.includes(x)).length;

async function main() {
	if (!(process.env.TURBOPUFFER_API_KEY ?? "").trim()) {
		console.log("No TURBOPUFFER_API_KEY in .env.local: the trial cannot run.");
		return;
	}
	resetStoreBreaker();
	useTrialAccount();
	const stamp = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
	const textNamespace = `trial-store-${stamp}-text`;
	const cardNamespace = `trial-store-${stamp}-card`;
	const store = turbopufferStore({ fetch: loggedFetch, textNamespace, cardNamespace });
	console.log(`Region ${(process.env.TURBOPUFFER_REGION ?? "aws-us-east-1").trim()}; namespaces ${textNamespace} and ${cardNamespace}`);

	try {
		const a = await fixtureRecords(CANONICAL);
		const b = await fixtureRecords(OTHER_CANONICAL);
		const rowBytes = Buffer.byteLength(JSON.stringify(recordRows(a.records)));
		console.log(`\nThe file: ${a.records.length} records, ${kb(rowBytes)} as store rows (${Math.round(rowBytes / a.records.length)} bytes a record)`);
		const scopeA = sealScope({ files: [{ key: a.file.key, canonical: CANONICAL, addresses: [{ ...ADDRESS, offsetMs: 0, name: "The talk" }] }] });

		// ── writes ──────────────────────────────────────────────────────────
		console.log("\nWrites");
		/** What the requests since `from` were billed: bytes written, and bytes queried (a conditional write is billed a query). */
		const billed = (from: number) =>
			calls
				.slice(from)
				.map((c) => {
					const billing = c.json?.billing as Json | undefined;
					if (!billing) return "not reported";
					const queried = (billing.query as Json | undefined)?.billable_logical_bytes_queried;
					return `${billing.billable_logical_bytes_written} bytes written${queried !== undefined ? ` + ${Number(queried) / 1e9} GB queried` : ""}`;
				})
				.join("; ");
		let from = calls.length;
		await step("first write", () => store.putRecords(a.records), (r) => `${r.written} written; billed ${billed(from)}`);
		from = calls.length;
		await step("the same records again", () => store.putRecords(a.records), (r) => `${r.written} written, ${r.unchanged} unchanged; billed ${billed(from)}`);
		const chapter = a.records.find((r) => r.kind === "chapter") as SourceRecord;
		from = calls.length;
		await step("one record changed", () => store.putRecords([{ ...chapter, text: `${chapter.text} (renamed)` }]), (r) => `${r.written} written; billed ${billed(from)}`);
		await step("and put back", () => store.putRecords([chapter]), (r) => `${r.written} written`);

		// ── raw reads ───────────────────────────────────────────────────────
		console.log("\nReads");
		const bundle = bundleStore();
		await bundle.putRecords(a.records);
		await step("fileRecords, the whole file (a writer's read)", () => store.fileRecords(a.file.key, { internal: true }), (r) => `${r.items.length} records, complete ${r.complete}`);
		await step("fileRecords, 10:00 to 10:30 in a scope", () => store.fileRecords(a.file.key, { scope: scopeA, t0: 600_000, t1: 630_000 }), (r) => `${r.items.length} records`);
		await step("existingIds, frames (resume)", () => store.existingIds(a.file.key, "frame"), (r) => `${r.size} ids`);
		await step("existingIds, cards", () => store.existingIds(a.file.key, "card"), (r) => `${r.size} ids`);
		const queries: Array<[string, SearchQuery]> = [
			["words over every kind", { text: "why did you raise the price", limit: 20 }],
			["words over cards", { text: "first customers waiting list", kinds: ["card"], limit: 20 }],
			["on-screen text", { screen: "acme podcast", limit: 20 }],
			["a listing: speech cards", { kinds: ["card"], sub: ["speech"], limit: 200 }],
			["frames with a laptop in a stretch", { kinds: ["frame"], labels: ["laptop"], time: { t0: 1_200_000, t1: 1_320_000 }, limit: 100 }],
		];
		const parity: string[] = [];
		for (const [label, q] of queries) {
			const got = await step(`search, ${label}`, () => store.search(scopeA, q), (r) => `${r.items.length} hits${r.more ? ", more" : ""}`);
			const want = await bundle.search(scopeA, q);
			const ids = (r: typeof got) => r.items.slice(0, 10).map((h) => h.record.id);
			const scoreGap = got.items
				.map((h) => {
					const twin = want.items.find((w) => w.record.id === h.record.id);
					return twin && h.score !== null && twin.score !== null ? Math.abs(h.score - twin.score) / Math.max(1e-9, Math.abs(twin.score)) : null;
				})
				.filter((x): x is number => x !== null);
			parity.push(
				`${label}: top 10 shared ${overlap(ids(got), ids(want))}/${Math.min(10, want.items.length)}, same order ${JSON.stringify(ids(got)) === JSON.stringify(ids(want))}${scoreGap.length ? `, score gap at most ${(Math.max(...scoreGap) * 100).toFixed(2)}%` : ""}`,
			);
		}
		console.log("\nThe bundle's answers beside the store's (one file in each):");
		for (const line of parity) console.log(`  ${line}`);

		// ── the four operations ─────────────────────────────────────────────
		console.log("\nOperations");
		const tokens = (text: string) => `${text.length} characters (~${Math.round(text.length / 4)} tokens)`;
		const found = await step("findCards, words", () => findCards(store, scopeA, { words: "why did you raise the price", count: 8 }), (r) => `${r.cards.length} cards, ${r.links.length} links, text ${tokens(r.text)}, JSON ${kb(JSON.stringify(r).length)}`);
		const clips = await step("findCards, as clips", () => findCards(store, scopeA, { words: "first customers waiting list price", cardKinds: ["speech"], count: 12, as: "clips" }), (r) => `${r.cards.length} cards, ${r.clips?.length ?? 0} clips, text ${tokens(r.text)}`);
		const topic = (a.records.find((r) => r.kind === "card" && r.keys.some((k) => k.startsWith("topic:"))) as CardRecord).keys.find((k) => k.startsWith("topic:")) as string;
		await step("findCards, a hub (signpost)", () => findCards(store, scopeA, { signposts: [topic], count: 8 }), (r) => `${r.cards.length} cards, text ${tokens(r.text)}`);
		const card = found.cards[0];
		await step("openCard", () => openCard(store, scopeA, { ...ADDRESS, id: card.id }), (r) => `${r.links.length} links, ${r.evidence.reduce((s, g) => s + g.count, 0)} records of evidence, text ${tokens(r.text)}`);
		await step("evidenceIn 10:00–10:30", () => evidenceIn(store, scopeA, ADDRESS, 600, 630), (r) => `${r.groups.length} groups, text ${tokens(r.text)}`);
		const started = performance.now();
		const cut = makeSequence(clips, [clips.clips?.[0]?.ref ?? "A", "2", "3"], { order: "time", maxSec: 60 });
		console.log(`makeSequence: ${(performance.now() - started).toFixed(2)} ms, no requests; ${cut.spans.length} spans, ${cut.totalSec} s, text ${tokens(cut.text)}`);
		console.log(`\nWhat a small model reads from findCards:\n${found.text}`);

		// ── card meanings ───────────────────────────────────────────────────
		console.log("\nCard meanings");
		const cards = a.records.filter((r): r is CardRecord => r.kind === "card");
		const rows = cards.map((c, i) => ({ card: c, vector: seededVector(i + 1) }));
		const model = "trial-random-384";
		from = calls.length;
		await step(`putCardVectors, ${rows.length} cards`, () => store.putCardVectors(rows, model), (r) => `${r.written} written; billed ${billed(from)}`);
		from = calls.length;
		await step("the same vectors again", () => store.putCardVectors(rows, model), (r) => `${r.written} written, ${r.unchanged} unchanged; billed ${billed(from)}`);
		const probe = rows[17];
		await step("searchCardVectors", () => store.searchCardVectors(scopeA, { vector: probe.vector, model, limit: 10 }), (r) => `${r.items.length} hits, best similarity ${r.items[0]?.similarity.toFixed(4)}, is the probe ${r.items[0]?.id === probe.card.id}`);
		await step("findCards, words and meaning", () => findCards(store, scopeA, { words: "price", vector: { values: probe.vector, model }, count: 8 }), (r) => `${r.cards.length} cards, the probe ${r.cards.some((c) => c.id === localId(probe.card.id)) ? "in" : "not in"} them`);

		// ── how the filter grows with the files a person reaches ─────────────
		console.log("\nThe file filter: one word search over a scope of the real file and N empty ones (median of 3)");
		const real: ScopeFile = { key: a.file.key, canonical: CANONICAL, addresses: [{ ...ADDRESS, offsetMs: 0 }] };
		const fakes = Array.from({ length: 20_000 }, (_, i) => fakeFile(i));
		const sizes = [0, 400, 2_000, 5_000, 10_000, 20_000];
		const runs: Array<[string, SourceStore, number[]]> = [
			[`up to ${TEXT_FILES_PER_QUERY} files a query (the default)`, store, sizes],
			["2,000 files a query", turbopufferStore({ fetch: loggedFetch, textNamespace, cardNamespace, filesPerQuery: 2_000 }), sizes],
			["400 files a query", turbopufferStore({ fetch: loggedFetch, textNamespace, cardNamespace, filesPerQuery: 400 }), [2_000, 5_000]],
		];
		for (const [label, s, ns] of runs) {
			console.log(`  ${label}:`);
			for (const n of ns) {
				const scope: StoreScope = sealScope({ files: [real, ...fakes.slice(0, n)] });
				const times: number[] = [];
				let line = "";
				for (let i = 0; i < 3; i++) {
					const from = calls.length;
					const t = performance.now();
					const r = await s.search(scope, { text: "raise the price", kinds: ["card"], limit: 20 });
					times.push(performance.now() - t);
					const mine = calls.slice(from);
					line = r.complete
						? `${r.items.length} hits, ${mine.length} request${mine.length === 1 ? "" : "s"}, sent ${kb(mine.reduce((x, c) => x + c.sent, 0))}`
						: `not searched: ${r.why}`;
				}
				console.log(`    ${String(n + 1).padStart(6)} files: ${ms(median(times))} (${times.map((t) => Math.round(t)).join(", ")}); ${line}`);
			}
		}

		// ── do BM25 scores depend on the filter or the namespace? ───────────
		console.log("\nBM25 statistics");
		const priceQuery: SearchQuery = { text: "price", kinds: ["segment"], limit: 5 };
		const before = await store.search(scopeA, priceQuery);
		await step("second file written (the same rows under another key)", () => store.putRecords(b.records), (r) => `${r.written} written`);
		const scopeAB = sealScope({ files: [real, { key: b.file.key, canonical: OTHER_CANONICAL, addresses: [{ ...OTHER, offsetMs: 0 }] }] });
		const afterA = await store.search(scopeA, priceQuery);
		const afterAB = await store.search(scopeAB, { ...priceQuery, limit: 10 });
		const scoreOf = (r: typeof before, id: string) => r.items.find((h) => h.record.id === id)?.score ?? null;
		const id0 = before.items[0]?.record.id;
		if (id0) {
			console.log(`  one segment's score: file alone in the namespace ${scoreOf(before, id0)?.toFixed(4)}; with the second file written, filtered to the first ${scoreOf(afterA, id0)?.toFixed(4)}, filtered to both ${scoreOf(afterAB, id0)?.toFixed(4)}`);
		}
		const bundle2 = bundleStore();
		await bundle2.putRecords([...a.records, ...b.records]);
		const twinAB = await bundle2.search(scopeAB, { ...priceQuery, limit: 10 });
		if (id0) console.log(`  the bundle holding both files scores it ${scoreOf(twinAB, id0)?.toFixed(4)}`);

		// ── delete ──────────────────────────────────────────────────────────
		console.log("\nDelete");
		await step("deleteFileRecords, the first file", () => store.deleteFileRecords(CANONICAL), (r) => `${r.deleted} rows deleted (${a.records.length} records + ${rows.length} meanings expected)`);
		await step("existingIds after", () => store.existingIds(a.file.key, "card"), (r) => `${r.size} ids`);
		await step("the second file's records stay", () => store.existingIds(b.file.key, "card"), (r) => `${r.size} ids`);

		const total = calls.reduce((s, c) => s + c.sent, 0);
		console.log(`\n${calls.length} requests in all, ${kb(total)} sent; failures: ${calls.filter((c) => c.status >= 400 && c.status !== 404).length}`);
	} finally {
		for (const namespace of [textNamespace, cardNamespace]) {
			try {
				await storeRequest(namespace, "", undefined, { method: "DELETE" });
				console.log(`Deleted ${namespace}`);
			} catch (e) {
				const message = e instanceof Error ? e.message : String(e);
				console.log(/ 404: /.test(message) ? `${namespace} was never made` : `Could not delete ${namespace}: ${message.slice(0, 200)}`);
			}
		}
	}
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : e);
	process.exitCode = 1;
});
