/**
 * The source store's outage breaker (lib/source/store/turbopuffer.ts, plan
 * F4). After STORE_BREAKER_FAILURES failed requests in a row, reads fail at
 * once with a StoreUnavailableError for STORE_BREAKER_HOLD_MS; then one read
 * tries the store, and its answer closes the breaker. Writes are always
 * sent. A search names the look-alike pass the breaker skipped in
 * `notSearched`, as it names a held text matcher (rpc-timeout-retry.ts).
 * No network and no waiting: the store's fetch is a fake and the clock is
 * the test's.
 *
 *   pnpm exec tsx --test test/source-store-breaker.test.ts
 */

import "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ReachableSet } from "../lib/media/search/reachable";
import { type MediaSearchDeps, mediaSearch } from "../lib/media/search/search";
import { findSimilar } from "../lib/media/search/similar";
import { type ReachableKey, reachableKeyOf, type VisualOutcome } from "../lib/media/search/types";
import { LOOK_DIM, lookRecords, putLookWindows, searchLookWindows } from "../lib/source/store/look";
import {
	isStoreRetryable,
	isStoreUnavailable,
	resetStoreBreaker,
	STORE_BREAKER_FAILURES,
	STORE_BREAKER_HOLD_MS,
	STORE_BREAKER_WINDOW_MS,
	STORE_TRIAL_LOST_MS,
	type StoreFetch,
	StoreUnavailableError,
	storeBreakerStatus,
	storeQuery,
	storeReadsHeld,
	storeUpsert,
} from "../lib/source/store/turbopuffer";
import { readSegmentCentrality } from "../lib/source/vision/centrality";
import { finishSegmentSearch, searchSegmentsAcrossFiles } from "../lib/source/vision/segments";
import { memoryDb, recordStore, withStore } from "./helpers/look-store";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
const ON = { TURBOPUFFER_API_KEY: "k" };
const QUERY = { rank_by: ["id", "asc"], limit: 10 };
const unit = (i: number) => Array.from({ length: LOOK_DIM }, (_, k) => (k === i ? 1 : 0));

let at = 0;
/** A closed breaker with no failures, on the test's clock. */
function fresh(): void {
	at = 1_700_000_000_000;
	resetStoreBreaker({ now: () => at });
}

/** A store whose every request gets `answer`; `calls` is every URL it was sent. */
function fakeStore(answer: () => Response | Promise<Response>) {
	const calls: string[] = [];
	const fetch: StoreFetch = async (url) => {
		calls.push(url);
		return answer();
	};
	return { calls, fetch };
}
const answering = (status: number, body: string) => () => new Response(body, { status });
const ok = () => fakeStore(answering(200, JSON.stringify({ rows: [] })));
const down = () => fakeStore(answering(503, "unavailable"));
const timedOut = () =>
	fakeStore(() => {
		throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
	});

const query = (fetch: StoreFetch) => storeQuery("ns", [QUERY], { env: ON, fetch });
const write = (fetch: StoreFetch) => storeUpsert("ns", [{ id: "a" }], {}, { env: ON, fetch });
/** What a call that must fail threw. */
const failure = (p: Promise<unknown>): Promise<Error> =>
	p.then(
		() => {
			throw new Error("expected the call to fail");
		},
		(e: unknown) => e as Error,
	);

/** Open the breaker with failed reads. */
async function open(): Promise<void> {
	const store = down();
	for (let i = 0; i < STORE_BREAKER_FAILURES; i++) await failure(query(store.fetch));
	assert.equal(storeBreakerStatus().state, "open");
}

async function withoutKey<T>(fn: () => Promise<T>): Promise<T> {
	const had = process.env.TURBOPUFFER_API_KEY;
	delete process.env.TURBOPUFFER_API_KEY;
	try {
		return await fn();
	} finally {
		if (had !== undefined) process.env.TURBOPUFFER_API_KEY = had;
	}
}

const reasonOf = (v: VisualOutcome | undefined) => (v && "reason" in v ? v.reason : "");

/* ------------------------------------------------------------------ */
/*  The breaker                                                        */
/* ------------------------------------------------------------------ */

test("failed requests in a row open the breaker; reads then fail at once, and nothing is sent", async () => {
	fresh();
	const store = down();
	for (let i = 0; i < STORE_BREAKER_FAILURES - 1; i++) {
		assert.match((await failure(query(store.fetch))).message, /^turbopuffer POST ns\/query 503: unavailable/);
		at += 5_000;
	}
	assert.equal(storeBreakerStatus().state, "closed", "one short of the run");
	await failure(query(store.fetch));
	const opened = at;
	assert.deepEqual(storeBreakerStatus(), { state: "open", failures: 0, retryAt: opened + STORE_BREAKER_HOLD_MS, trialOut: false });

	at += 1_000;
	const held = await failure(query(store.fetch));
	assert.ok(held instanceof StoreUnavailableError && isStoreUnavailable(held));
	assert.equal(held.code, "store_unavailable");
	assert.equal(held.retryAt, opened + STORE_BREAKER_HOLD_MS);
	assert.match(held.message, /^the vector store stopped answering .*; it is asked again in 29 s$/);
	assert.equal(isStoreRetryable(held), false, "a second try would fail the same way");
	assert.equal(store.calls.length, STORE_BREAKER_FAILURES, "the held read was not sent");
	// Every read goes through it, not only storeQuery's own callers.
	const search = searchLookWindows({ files: [{ provider: "HighLevel", fileId: "a" }], embedding: unit(0), limit: 5 }, { env: ON, fetch: store.fetch });
	assert.ok(isStoreUnavailable(await failure(search)));
	assert.equal(store.calls.length, STORE_BREAKER_FAILURES);
	assert.equal(storeReadsHeld()?.retryAt, opened + STORE_BREAKER_HOLD_MS, "a pass can ask before costly work");
});

test("timeouts, 429s and a store not reached count; refusals and spread-out failures do not, and an answered read ends the run", async () => {
	fresh();
	const kinds = [
		timedOut(),
		fakeStore(answering(429, "slow down")),
		fakeStore(() => {
			throw new TypeError("fetch failed");
		}),
	];
	for (const store of kinds) assert.equal(isStoreRetryable(await failure(query(store.fetch))), true);
	assert.equal(storeBreakerStatus().state, "open");

	// A refusal is the store answering: a bad key does not open it.
	fresh();
	const refused = fakeStore(answering(401, "bad key"));
	for (let i = 0; i < 5; i++) assert.match((await failure(query(refused.fetch))).message, / 401: bad key/);
	assert.deepEqual(storeBreakerStatus(), { state: "closed", failures: 0, retryAt: null, trialOut: false });

	// Failures further apart than the window are not a run.
	fresh();
	const store = down();
	for (let i = 0; i < 5; i++) {
		await failure(query(store.fetch));
		at += STORE_BREAKER_WINDOW_MS;
	}
	assert.equal(storeBreakerStatus().state, "closed");

	// A read the store answers between failures ends the run.
	fresh();
	await failure(query(store.fetch));
	await failure(query(store.fetch));
	assert.equal(storeBreakerStatus().failures, 2);
	assert.deepEqual(await query(ok().fetch), [[]]);
	assert.equal(storeBreakerStatus().failures, 0);
	await failure(query(store.fetch));
	await failure(query(store.fetch));
	assert.equal(storeBreakerStatus().state, "closed");
});

test("after the hold one read tries the store while the others still fail at once; its answer closes the breaker", async () => {
	fresh();
	await open();
	const later = ok();
	at += STORE_BREAKER_HOLD_MS - 1;
	assert.ok(isStoreUnavailable(await failure(query(later.fetch))));
	assert.equal(later.calls.length, 0);
	at += 1;
	assert.equal(storeReadsHeld(), null, "the hold is over: the next read is sent");
	assert.equal(storeBreakerStatus().state, "half-open");

	let answer: (r: Response) => void = () => {};
	const slow = fakeStore(
		() =>
			new Promise<Response>((resolve) => {
				answer = resolve;
			}),
	);
	const trial = query(slow.fetch);
	await Promise.resolve();
	assert.equal(slow.calls.length, 1, "the trial went out");
	assert.equal(storeBreakerStatus().trialOut, true);
	const meanwhile = await failure(query(later.fetch));
	assert.ok(isStoreUnavailable(meanwhile));
	assert.match(meanwhile.message, /trying it again now/);
	assert.equal(later.calls.length, 0, "one trial at a time");

	answer(new Response(JSON.stringify({ rows: [{ id: "x" }] }), { status: 200 }));
	assert.deepEqual(await trial, [[{ id: "x" }]]);
	assert.deepEqual(storeBreakerStatus(), { state: "closed", failures: 0, retryAt: null, trialOut: false });
	assert.deepEqual(await query(later.fetch), [[]]);
	assert.equal(later.calls.length, 1);
});

test("a trial that fails holds reads for the whole time again; a trial lost past its time lets the next read try", async () => {
	fresh();
	await open();
	at += STORE_BREAKER_HOLD_MS;
	const store = down();
	await failure(query(store.fetch));
	assert.equal(store.calls.length, 1, "the trial was sent");
	assert.deepEqual(storeBreakerStatus(), { state: "open", failures: 0, retryAt: at + STORE_BREAKER_HOLD_MS, trialOut: false });
	const later = ok();
	at += STORE_BREAKER_HOLD_MS - 1;
	assert.ok(isStoreUnavailable(await failure(query(later.fetch))));
	at += 1;

	// A trial that never settles: after STORE_TRIAL_LOST_MS the next read tries instead.
	const hung = fakeStore(() => new Promise<Response>(() => {}));
	void query(hung.fetch).catch(() => {});
	assert.equal(hung.calls.length, 1);
	assert.ok(isStoreUnavailable(await failure(query(later.fetch))));
	at += STORE_TRIAL_LOST_MS;
	assert.deepEqual(await query(later.fetch), [[]]);
	assert.equal(storeBreakerStatus().state, "closed");
	assert.equal(later.calls.length, 1);
});

test("writes are always sent: not held back while reads are, and the store failing them counts toward opening the breaker", async () => {
	fresh();
	await open();
	const fine = fakeStore(answering(200, JSON.stringify({ status: "OK" })));
	assert.deepEqual(await write(fine.fetch), { rows: 1, requests: 1 });
	assert.equal(fine.calls.length, 1, "sent while reads are held");
	assert.equal(storeBreakerStatus().state, "open", "a write going through does not close it: the breaker guards reads");
	// A refused write fails the save with the store's own error, as before.
	const refused = await failure(write(down().fetch));
	assert.match(refused.message, /^turbopuffer POST ns 503: unavailable/);
	assert.equal(isStoreUnavailable(refused), false);
	await assert.rejects(
		putLookWindows("HighLevel", "f1", [{ t0: 0, t1: 4, embedding: unit(1) }], { env: ON, fetch: down().fetch }),
		/^Error: turbopuffer POST source-look-clip-v1 503/,
	);

	// Closed, failed writes open it for reads.
	fresh();
	for (let i = 0; i < STORE_BREAKER_FAILURES; i++) await failure(write(down().fetch));
	assert.equal(storeBreakerStatus().state, "open");
	assert.ok(isStoreUnavailable(await failure(query(ok().fetch))));

	// A 429 on a write is that namespace's write backlog: it says nothing about reads.
	fresh();
	for (let i = 0; i < 5; i++) await failure(write(fakeStore(answering(429, "slow down")).fetch));
	assert.deepEqual(storeBreakerStatus(), { state: "closed", failures: 0, retryAt: null, trialOut: false });

	// A write that goes through does not end a run of failed reads.
	fresh();
	await failure(query(down().fetch));
	await write(fine.fetch);
	await failure(query(down().fetch));
	assert.equal(storeBreakerStatus().failures, 2);
});

test("a namespace not made yet (404) is no rows and the store answering: it never counts, and it closes a half-open breaker", async () => {
	fresh();
	const none = fakeStore(answering(404, "namespace not found"));
	await failure(query(down().fetch));
	await failure(query(down().fetch));
	assert.deepEqual(await query(none.fetch), [[]]);
	assert.equal(storeBreakerStatus().failures, 0);
	for (let i = 0; i < 5; i++) assert.deepEqual(await query(none.fetch), [[]]);
	assert.equal(storeBreakerStatus().state, "closed");

	await open();
	at += STORE_BREAKER_HOLD_MS;
	const files = [{ provider: "HighLevel", fileId: "a" }];
	assert.deepEqual(await searchLookWindows({ files, embedding: unit(0), limit: 5 }, { env: ON, fetch: none.fetch }), []);
	assert.equal(storeBreakerStatus().state, "closed");
});

test("with no key a read is unavailable (typed, nothing sent, the breaker untouched) and a write fails as it always has", async () => {
	fresh();
	const store = ok();
	const err = await failure(storeQuery("ns", [QUERY], { env: {}, fetch: store.fetch }));
	assert.ok(isStoreUnavailable(err));
	assert.equal((err as StoreUnavailableError).retryAt, null);
	assert.match(err.message, /not set up on this server \(TURBOPUFFER_API_KEY is not set\)/);
	assert.equal(isStoreRetryable(err), false);
	const files = [{ provider: "HighLevel", fileId: "a" }];
	const search = searchLookWindows({ files, embedding: unit(0), limit: 5 }, { env: {}, fetch: store.fetch });
	assert.ok(isStoreUnavailable(await failure(search)), "never an empty answer");
	const saved = await failure(storeUpsert("ns", [{ id: "a" }], {}, { env: {}, fetch: store.fetch }));
	assert.equal(saved.message, "TURBOPUFFER_API_KEY is not set");
	assert.equal(isStoreUnavailable(saved), false);
	assert.equal(store.calls.length, 0);
	assert.deepEqual(storeBreakerStatus(), { state: "closed", failures: 0, retryAt: null, trialOut: false });
	// The clip pre-score runs without how typical each window is.
	const none = await withoutKey(() => readSegmentCentrality({} as SupabaseClient, { provider: "HighLevel", fileId: "a" }));
	assert.deepEqual(none, []);
});

test("a read that is part of a write (failFast: false) is sent while reads are held, and its answer closes the breaker", async () => {
	fresh();
	await open();
	const store = ok();
	assert.deepEqual(await storeQuery("ns", [QUERY], { env: ON, fetch: store.fetch, failFast: false }), [[]]);
	assert.equal(store.calls.length, 1);
	assert.equal(storeBreakerStatus().state, "closed");
});

test("one policy for the one retry: a timeout is worth one more try, which the breaker answers at once when that timeout opened it", async () => {
	fresh();
	await failure(query(down().fetch));
	await failure(query(down().fetch));
	const slow = timedOut();
	const first = await failure(query(slow.fetch));
	assert.equal(isStoreRetryable(first), true);
	assert.equal(storeBreakerStatus().state, "open", "the third failure in a row");
	const second = await failure(query(slow.fetch));
	assert.ok(isStoreUnavailable(second));
	assert.equal(isStoreRetryable(second), false, "and that one is not tried again");
	assert.equal(slow.calls.length, 1);
});

/* ------------------------------------------------------------------ */
/*  The passes that read the store                                     */
/* ------------------------------------------------------------------ */

const USER = "viewer";
const BEACH: ReachableKey = { provider: "HighLevel", fileId: "a", sourceId: "conn-1", name: "Beach.mp4", url: null, via: "pipeline" };
const SELF: ReachableKey = { provider: "HighLevel", fileId: "self-1", sourceId: "conn-1", name: "Keynote.mp4", via: "pipeline" };
const OTHER: ReachableKey = { provider: "HighLevel", fileId: "other-1", sourceId: "conn-1", name: "Park.mp4", via: "pipeline" };

function reachSet(keys: ReachableKey[]): ReachableSet {
	return {
		keys: new Map(keys.map((k) => [reachableKeyOf(k.provider, k.fileId), k])),
		providers: keys.map((k) => k.provider),
		fileIds: keys.map((k) => k.fileId),
		truncated: false,
		names: new Map(keys.map((k) => [reachableKeyOf(k.provider, k.fileId), { name: k.name || k.fileId, sourceId: k.sourceId, url: k.url ?? null }])),
	};
}

/** A database with one CLIP-indexed file, whose caption search finds it. */
function searchDb(): SupabaseClient {
	const db = memoryDb({ source_segment_index: [{ provider: "HighLevel", provider_file_id: "a", status: "done", model: "clip_vit_b32" }] });
	return {
		...(db.client as object),
		rpc: async (fn: string) => ({
			data:
				fn === "search_moments"
					? [{ provider: "HighLevel", file_id: "a", t0: 1, t1: 3, rank: 0.5, snippet: "a **dog** on the sand", still_url: null }]
					: [],
			error: null,
		}),
	} as unknown as SupabaseClient;
}

function searchDeps(more: Partial<MediaSearchDeps> = {}): MediaSearchDeps {
	return {
		listReachableKeys: async () => reachSet([BEACH]),
		searchTranscripts: async () => [],
		dispatchBrowserJob: async () => {
			throw new Error("no looks-like job in this test");
		},
		boxRunnerView: async () => null,
		jobStatus: async () => "running",
		embedClipQuery: async () => ({ embedding: unit(0) }),
		...more,
	};
}

const SEARCH = { q: "a dog on the beach", visual: true, sources: ["caption" as const, "visual" as const] };

test("media_search names the look-alike pass the breaker skipped, embeds no query for it, and the other passes still answer", async () => {
	fresh();
	await open();
	let embeds = 0;
	let queued = 0;
	const out = await mediaSearch(
		searchDb(),
		USER,
		SEARCH,
		searchDeps({
			embedClipQuery: async () => {
				embeds++;
				return { embedding: unit(0) };
			},
			dispatchBrowserJob: async () => {
				queued++;
				return null;
			},
		}),
	);
	assert.deepEqual(out.notSearched, ["visual"], "named as a held text matcher is");
	assert.equal(out.visual?.status, "none");
	assert.match(reasonOf(out.visual), /^the looks-like pass was skipped: the vector store stopped answering .*asked again in 30 s$/);
	assert.equal(embeds, 0, "no box embeds a query for a search that would not be sent");
	assert.equal(queued, 0);
	assert.ok(out.moments.some((m) => m.fileId === "a" && m.matchedOn.includes("caption")), "the caption pass still answers");

	// After the hold the next search is the trial: the store answers, the breaker closes and the pass runs.
	at += STORE_BREAKER_HOLD_MS;
	const store = recordStore(await lookRecords("HighLevel", "a", [{ t0: 0, t1: 4, embedding: unit(0) }]));
	const again = await withStore(store.fetch, () => mediaSearch(searchDb(), USER, SEARCH, searchDeps()));
	assert.equal(again.notSearched, undefined);
	assert.equal(again.visual?.status, "done");
	assert.ok(again.moments.some((m) => m.matchedOn.includes("visual")));
	assert.equal(storeBreakerStatus().state, "closed");
});

test("a look-alike search the store did not take is named too: skipped with no key here, failed when it timed out", async () => {
	fresh();
	const noKey = await withoutKey(() => mediaSearch(searchDb(), USER, SEARCH, searchDeps()));
	assert.deepEqual(noKey.notSearched, ["visual"]);
	assert.match(reasonOf(noKey.visual), /^the looks-like pass was skipped: the vector store is not set up on this server/);
	assert.ok(noKey.moments.some((m) => m.matchedOn.includes("caption")));

	const late = await withStore(timedOut().fetch, () => mediaSearch(searchDb(), USER, SEARCH, searchDeps()));
	assert.deepEqual(late.notSearched, ["visual"]);
	assert.equal(reasonOf(late.visual), "the looks-like pass failed: the look-alike store did not answer in time; try again");
	assert.equal(storeBreakerStatus().failures, 1, "the timeout counts toward the breaker");
});

test("a look-alike search job the breaker holds finishes as an error that says so, never as no hits", async () => {
	fresh();
	await open();
	const client = memoryDb({}).client as SupabaseClient;
	const embedded = { ok: true, embedding: unit(0) };
	const crossArgs = { crossFile: true, model: "clip_vit_b32", query: "x", providers: ["HighLevel"], fileIds: ["a"] };
	const oneArgs = { provider: "HighLevel", fileId: "a", model: "clip_vit_b32", query: "x" };
	const store = ok();
	const [cross, one] = await withStore(store.fetch, async () => [
		await finishSegmentSearch({ supabase: client, args: crossArgs, result: embedded }),
		await finishSegmentSearch({ supabase: client, args: oneArgs, result: embedded }),
	]);
	assert.equal(store.calls.length, 0);
	assert.equal(cross?.ok, false);
	assert.equal(cross?.storeUnavailable, true);
	assert.match(String(cross?.error), /stopped answering/);
	assert.equal(one?.ok, false, "a one-file search the store did not answer is not an empty one");
	assert.equal(one?.storeUnavailable, true);
	assert.deepEqual(one?.hits, []);
	// The cross-file search throws the typed error for its other callers (clip links).
	await withStore(store.fetch, () =>
		assert.rejects(searchSegmentsAcrossFiles({ supabase: client, providers: ["HighLevel"], fileIds: ["a"], embedding: unit(0) }), isStoreUnavailable),
	);

	// A plain failure is an error too, without the mark.
	fresh();
	const failed = await withStore(down().fetch, () => finishSegmentSearch({ supabase: client, args: oneArgs, result: embedded }));
	assert.equal(failed?.ok, false);
	assert.equal(failed?.storeUnavailable, undefined);
	assert.match(String(failed?.error), / 503: unavailable/);
});

/** A file with its own CLIP window, a label that another file also has, and nothing else. */
function similarDb(): SupabaseClient {
	const db = memoryDb({
		source_segment_index: [
			{ provider: "HighLevel", provider_file_id: "self-1", status: "done", model: "clip_vit_b32" },
			{ provider: "HighLevel", provider_file_id: "other-1", status: "done", model: "clip_vit_b32" },
		],
		source_segment_embeddings: [{ id: "w1", provider: "HighLevel", provider_file_id: "self-1", model: "clip_vit_b32", t0: 0, t1: 4 }],
		source_object_tags: [{ provider: "HighLevel", provider_file_id: "self-1", t_sec: 3, label: "dog", score: 0.9 }],
	});
	return {
		...(db.client as object),
		rpc: async (fn: string) => ({
			data: fn === "search_tags" ? [{ provider: "HighLevel", file_id: "other-1", t_sec: 7, kind: "object", label: "dog", score: 0.9 }] : [],
			error: null,
		}),
	} as unknown as SupabaseClient;
}

test("media_find_similar names the look-alike comparison the breaker skipped, and does not try it again; the other signals still answer", async () => {
	fresh();
	await open();
	const store = ok();
	const reach = { assertFileReachable: async () => SELF, listReachableKeys: async () => reachSet([SELF, OTHER]) };
	const out = await withStore(store.fetch, () => findSimilar(similarDb(), USER, { provider: "HighLevel", fileId: "self-1", visual: true }, reach));
	assert.equal(store.calls.length, 0, "nothing was sent");
	assert.deepEqual(out.notSearched, ["visual"]);
	assert.match(reasonOf(out.visual), /^the looks-like comparison was skipped: the vector store stopped answering/);
	assert.ok(out.results.some((r) => r.fileId === "other-1" && r.matchedOn === "object"), "the label signal still answers");

	// Its one retry follows the breaker: a search it did not send is not tried again.
	fresh();
	let tries = 0;
	const windows = recordStore(await lookRecords("HighLevel", "self-1", [{ t0: 0, t1: 4, embedding: unit(0) }]));
	const held = await withStore(windows.fetch, () =>
		findSimilar(similarDb(), USER, { provider: "HighLevel", fileId: "self-1", visual: true }, {
			...reach,
			searchSegmentsAcrossFiles: async () => {
				tries++;
				throw new StoreUnavailableError("the vector store stopped answering; it is asked again in 30 s", at + STORE_BREAKER_HOLD_MS);
			},
		}),
	);
	assert.equal(tries, 1);
	assert.deepEqual(held.notSearched, ["visual"]);
	assert.equal(reasonOf(held.visual), "the looks-like comparison was skipped: the vector store stopped answering; it is asked again in 30 s");
});

test("the clip pre-score loses only its signal while reads are held, with nothing sent", async () => {
	fresh();
	await open();
	const store = ok();
	const out = await withStore(store.fetch, () => readSegmentCentrality({} as SupabaseClient, { provider: "HighLevel", fileId: "a" }));
	assert.deepEqual(out, []);
	assert.equal(store.calls.length, 0);
});

test("the unit chain runs this file, and the store module stays free of Node imports", () => {
	assert.match(read("package.json"), /tsx --test test\/source-store-breaker\.test\.ts/);
	assert.doesNotMatch(read("lib/source/store/turbopuffer.ts"), /from "node:/, "segments.ts is bundled for the browser too");
});
