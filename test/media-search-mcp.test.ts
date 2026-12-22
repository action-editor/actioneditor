/**
 * media_search and media_find_similar: the search over the caller's reachable
 * files, the looks-like job it starts, the cross-file finish of that job, and
 * the tools' place in the registry and the guided catalog.
 *
 *   pnpm exec tsx --test test/media-search-mcp.test.ts
 */

import "./helpers/store-account";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { GUIDED_PRIMITIVE_TOOL_NAMES } from "../lib/mcp/guided-names";
import { allowMcpTool } from "../lib/mcp/link-catalog";
import type { DispatchOptions } from "../lib/mcp/relay";
import { getTool } from "../lib/mcp/registry";
import { McpToolError } from "../lib/mcp/types";
import { validateToolArgs } from "../lib/mcp/validate-args";
import {
	assertFileReachable,
	listReachableKeys,
	type ReachableSet,
} from "../lib/media/search/reachable";
import {
	contentQuery,
	MATCH_SOURCES,
	type MediaSearchDeps,
	mediaSearch,
	mediaSearchOptionsFromArgs,
	VISUAL_NEEDS_MOMENTS,
	visualQuery,
} from "../lib/media/search/search";
import { findSimilar } from "../lib/media/search/similar";
import { lookRecords, storeFileKey } from "../lib/source/store/look";
import { recordStore, vectorAt, withStore } from "./helpers/look-store";
import {
	clipEmbedTargets,
	describeSearchFailure,
	embedClipQueryDirect,
	isStatementTimeout,
	skippedFilesNote,
	visualSkipReason,
} from "../lib/media/search/visual-runner";
import { type ReachableKey, reachableKeyOf } from "../lib/media/search/types";
import type { TranscriptMatch } from "../lib/source/transcript-search";
import { finishSegmentSearch } from "../lib/source/vision/segments";

type Row = Record<string, unknown>;
type RpcHandler = (params: Row) => Row[] | { error: string };

/** Top-level comma split of a PostgREST `or` expression. */
function splitTerms(expr: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let current = "";
	for (const ch of expr) {
		if (ch === "(") depth++;
		if (ch === ")") depth--;
		if (ch === "," && depth === 0) {
			out.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	if (current) out.push(current);
	return out;
}

function matchesTerm(row: Row, term: string): boolean {
	const group = /^(and|or)\((.*)\)$/.exec(term);
	if (group) {
		const parts = splitTerms(group[2]);
		return group[1] === "and"
			? parts.every((p) => matchesTerm(row, p))
			: parts.some((p) => matchesTerm(row, p));
	}
	const [column, op, ...rest] = term.split(".");
	const value = rest.join(".");
	const actual = row[column];
	switch (op) {
		case "eq":
			return actual != null && String(actual) === value;
		case "neq":
			return actual == null || String(actual) !== value;
		case "in":
			return value.slice(1, -1).split(",").includes(String(actual));
		case "is":
			return value === "null" ? actual == null : String(actual) === value;
		default:
			throw new Error(`mock: unsupported or-operator ${op}`);
	}
}

/**
 * A Supabase stand-in that applies the filters it is given and answers rpc
 * calls from per-function handlers, recording every call.
 */
function mockSupabase(tables: Record<string, Row[]>, rpcs: Record<string, RpcHandler> = {}) {
	const calls: Array<{ table: string; method: string; args: unknown[] }> = [];
	const rpcCalls: Array<{ fn: string; params: Row }> = [];
	const from = (table: string) => {
		const predicates: Array<(row: Row) => boolean> = [];
		let orderBy: string | null = null;
		let range: [number, number] | null = null;
		let limit: number | null = null;
		const builder: Record<string, unknown> = {};
		const chain =
			(method: string, apply?: (...args: unknown[]) => void) =>
			(...args: unknown[]) => {
				calls.push({ table, method, args });
				apply?.(...args);
				return builder;
			};
		builder.select = chain("select");
		builder.eq = chain("eq", (column, value) =>
			predicates.push((row) => row[column as string] === value),
		);
		builder.neq = chain("neq", (column, value) =>
			predicates.push((row) => row[column as string] !== value),
		);
		builder.in = chain("in", (column, values) =>
			predicates.push((row) => (values as unknown[]).includes(row[column as string])),
		);
		builder.is = chain("is", (column, value) =>
			predicates.push((row) =>
				value === null ? row[column as string] == null : row[column as string] === value,
			),
		);
		builder.or = chain("or", (expr) =>
			predicates.push((row) => splitTerms(expr as string).some((term) => matchesTerm(row, term))),
		);
		builder.textSearch = chain("textSearch", (column, q) =>
			predicates.push((row) =>
				String(q)
					.toLowerCase()
					.split(/\s+/)
					.filter(Boolean)
					.every((word) => String(row[column as string] ?? "").toLowerCase().includes(word)),
			),
		);
		builder.order = chain("order", (column) => {
			orderBy = column as string;
		});
		builder.range = chain("range", (a, b) => {
			range = [a as number, b as number];
		});
		builder.limit = chain("limit", (n) => {
			limit = n as number;
		});
		const run = (): Row[] => {
			let rows = (tables[table] ?? []).filter((row) => predicates.every((p) => p(row)));
			const key = orderBy;
			if (key) {
				rows = [...rows].sort((a, b) =>
					String(a[key]) < String(b[key]) ? -1 : String(a[key]) > String(b[key]) ? 1 : 0,
				);
			}
			if (range) rows = rows.slice(range[0], range[1] + 1);
			if (limit !== null) rows = rows.slice(0, limit);
			return rows;
		};
		builder.maybeSingle = () => Promise.resolve({ data: run()[0] ?? null, error: null });
		builder.single = builder.maybeSingle;
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable
		builder.then = (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
			Promise.resolve({ data: run(), error: null }).then(onFulfilled, onRejected);
		return builder;
	};
	const rpc = (fn: string, params: Row) => {
		rpcCalls.push({ fn, params });
		const handler = rpcs[fn];
		const out = handler ? handler(params) : [];
		if (!Array.isArray(out)) {
			return Promise.resolve({ data: null, error: { message: out.error } });
		}
		return Promise.resolve({ data: out, error: null });
	};
	return { client: { from, rpc } as unknown as SupabaseClient, calls, rpcCalls };
}

function reachSet(keys: ReachableKey[], truncated = false): ReachableSet {
	const map = new Map(keys.map((k) => [reachableKeyOf(k.provider, k.fileId), k]));
	return {
		keys: map,
		providers: keys.map((k) => k.provider),
		fileIds: keys.map((k) => k.fileId),
		truncated,
		names: new Map(
			keys.map((k) => [
				reachableKeyOf(k.provider, k.fileId),
				{ name: k.name || k.fileId, sourceId: k.sourceId, url: k.url ?? null },
			]),
		),
	};
}

const USER = "viewer";

const PIZZA: ReachableKey = {
	provider: "SharedStorage",
	fileId: "my-1",
	sourceId: "__shared_storage__",
	name: "Pizza night.mp4",
	url: "https://filesafe.test/my-1.mp4",
	via: "myfiles",
};
const INTERVIEW: ReachableKey = {
	provider: "HighLevel",
	fileId: "hl-1",
	sourceId: "conn-1",
	name: "Interview.mp4",
	url: null,
	via: "pipeline",
};
const BROLL: ReachableKey = {
	provider: "HighLevel",
	fileId: "hl-2",
	sourceId: "conn-1",
	name: "Broll.mp4",
	url: null,
	via: "pipeline",
};

function words(text: string, start: number, step = 0.5) {
	return text.split(" ").map((w, i) => ({ text: w, start: start + i * step, end: start + i * step + 0.4 }));
}

function transcriptMatch(key: ReachableKey, snippet: string): TranscriptMatch {
	return {
		provider: key.provider,
		sourceId: key.sourceId,
		fileId: key.fileId,
		name: key.name ?? key.fileId,
		accountName: key.provider,
		url: key.url ?? null,
		snippet,
	};
}

function deps(set: ReachableSet, more: Partial<MediaSearchDeps> = {}): MediaSearchDeps {
	return {
		listReachableKeys: async () => set,
		searchTranscripts: async () => [],
		dispatchBrowserJob: async () => {
			throw new Error("no looks-like job in this test");
		},
		boxRunnerView: async () => null,
		jobStatus: async () => "running",
		embedClipQuery: async () => ({ error: "no direct embed in this test" }),
		...more,
	};
}

/* ------------------------------------------------------------------ */
/*  mediaSearch                                                        */
/* ------------------------------------------------------------------ */

test("no reachable files: nothing back and no query of any index", async () => {
	const { client, calls, rpcCalls } = mockSupabase({});
	let dispatched = 0;
	let transcripts = 0;
	const out = await mediaSearch(
		client,
		USER,
		{ q: "dog", visual: true },
		deps(reachSet([], true), {
			searchTranscripts: async () => {
				transcripts++;
				return [];
			},
			dispatchBrowserJob: async () => {
				dispatched++;
				return null;
			},
		}),
	);
	assert.deepEqual(out.results, []);
	assert.deepEqual(out.moments, []);
	assert.equal(out.truncated, true, "a cut reachable set still says so");
	assert.equal(out.visual?.status, "none");
	assert.equal(rpcCalls.length, 0);
	assert.equal(calls.length, 0);
	assert.equal(transcripts, 0);
	assert.equal(dispatched, 0);
});

test("visual asked with moments off: a visual section says why, and no looks-like work runs", async () => {
	const { client, rpcCalls } = mockSupabase({});
	let dispatched = 0;
	let embedded = 0;
	const out = await mediaSearch(
		client,
		USER,
		{ q: "dog on a beach", visual: true, moments: false },
		deps(reachSet([PIZZA]), {
			dispatchBrowserJob: async () => {
				dispatched++;
				return null;
			},
			embedClipQuery: async () => {
				embedded++;
				return { error: "unused" };
			},
		}),
	);
	assert.deepEqual(out.moments, []);
	assert.equal(out.visual?.status, "none");
	assert.equal(out.visual && "reason" in out.visual ? out.visual.reason : "", VISUAL_NEEDS_MOMENTS);
	assert.equal(dispatched, 0);
	assert.equal(embedded, 0);
	assert.equal(rpcCalls.some((c) => String((c as { fn?: string }).fn ?? c).startsWith("match_source_segments")), false);
});

test("moments off without visual: no visual section", async () => {
	const { client } = mockSupabase({});
	const out = await mediaSearch(client, USER, { q: "dog", moments: false }, deps(reachSet([PIZZA])));
	assert.equal(out.visual, undefined);
});

test("a file that matches by name and by what is said is listed once, name first", async () => {
	const { client, rpcCalls } = mockSupabase({
		external_media_transcripts: [
			{
				provider: "SharedStorage",
				provider_file_id: "my-1",
				transcript_status: "done",
				transcript_json: { words: [...words("so tonight we make", 10), ...words("pizza with extra cheese", 12)] },
			},
			{
				provider: "HighLevel",
				provider_file_id: "hl-1",
				transcript_status: "done",
				transcript_json: { words: words("the best pizza in town is here", 40) },
			},
		],
	});
	const out = await mediaSearch(
		client,
		USER,
		{ q: "where does she say pizza" },
		deps(reachSet([PIZZA, INTERVIEW, BROLL]), {
			searchTranscripts: async ({ q }) => {
				assert.equal(q, "she pizza", "intent words are not searched for");
				return [transcriptMatch(PIZZA, "…pizza with…"), transcriptMatch(INTERVIEW, "…best pizza…")];
			},
		}),
	);
	const ids = out.results.map((r) => r.fileId);
	assert.deepEqual(ids, ["my-1", "hl-1"], "each file once, the name match first");
	assert.equal(out.results[0].matchedOn, "name");
	assert.equal(out.results[0].sourceId, "__shared_storage__");
	assert.equal(out.results[0].id, "shared:my-1");
	assert.equal(out.results[1].matchedOn, "transcript");
	assert.equal(out.results[1].momentCount, 1);

	const pizza = out.moments.find((m) => m.fileId === "my-1");
	assert.ok(pizza, "the spoken word is a moment");
	assert.equal(pizza.t0, 12);
	assert.deepEqual(pizza.matchedOn, ["transcript"]);
	assert.match(pizza.snippet, /\*\*pizza\*\*/);
	assert.equal(pizza.name, "Pizza night.mp4");
	const interview = out.moments.find((m) => m.fileId === "hl-1");
	assert.equal(interview?.t0, 41);

	// Every index query got the reachable set as parallel arrays.
	assert.ok(rpcCalls.length > 0);
	for (const call of rpcCalls) {
		assert.deepEqual(call.params.p_providers, ["SharedStorage", "HighLevel", "HighLevel"]);
		assert.deepEqual(call.params.p_file_ids, ["my-1", "hl-1", "hl-2"]);
	}
	assert.equal(out.truncated, false);
});

test("caption rows become moments, and agreeing sources rank above one alone", async () => {
	const { client } = mockSupabase(
		{
			external_media_transcripts: [
				{ provider: "HighLevel", provider_file_id: "hl-1", transcript_status: "done", transcript_json: { words: words("look at the red bicycle", 20) } },
			],
		},
		{
			search_moments: () => [
				{ provider: "HighLevel", file_id: "hl-1", t0: 21, t1: 23, rank: 0.4, snippet: "a **red** **bicycle** leans on a wall", still_url: "https://cdn.test/still-1.jpg", kind: "scene" },
				{ provider: "HighLevel", file_id: "hl-2", t0: 5, t1: 6, rank: 0.8, snippet: "a **red** **bicycle** at night", still_url: "https://cdn.test/still-2.jpg", kind: "caption" },
			],
		},
	);
	const out = await mediaSearch(
		client,
		USER,
		{ q: "red bicycle", sources: ["transcript", "caption"] },
		deps(reachSet([INTERVIEW, BROLL]), {
			searchTranscripts: async () => [transcriptMatch(INTERVIEW, "red bicycle")],
		}),
	);
	const both = out.moments.find((m) => m.fileId === "hl-1");
	assert.deepEqual(both?.matchedOn, ["transcript", "caption"]);
	assert.equal(both?.stillUrl, "https://cdn.test/still-1.jpg");
	const captionOnly = out.moments.find((m) => m.fileId === "hl-2");
	assert.deepEqual(captionOnly?.matchedOn, ["caption"]);
	assert.match(captionOnly?.snippet ?? "", /\*\*bicycle\*\*/);
	assert.ok((both?.score ?? 0) > (captionOnly?.score ?? 0), "agreement beats a stronger lone caption");
	assert.equal(out.moments[0].fileId, "hl-1");
	assert.equal(out.results[0].fileId, "hl-1");
});

test("on-screen text and tags are searched with the content words; entity names must hold one", async () => {
	const { client, rpcCalls } = mockSupabase(
		{},
		{
			search_text_regions: () => [
				{ provider: "HighLevel", file_id: "hl-1", t0: 2, t1: 4, rank: 0.2, snippet: "DOG GROOMING 50% OFF", score: 0.9 },
			],
			search_tags: () => [
				{ provider: "HighLevel", file_id: "hl-2", t_sec: 7, kind: "object", label: "dog", score: 0.8 },
				{ provider: "HighLevel", file_id: "hl-2", t_sec: 9, kind: "object", label: "cat", score: 0.9 },
				{ provider: "HighLevel", file_id: "hl-1", t_sec: 3, kind: "logo", label: "Dogfood Co", score: 0.7 },
				{ provider: "HighLevel", file_id: "hl-1", t_sec: 30, kind: "person", label: "Personal trainer", score: 0.7 },
			],
		},
	);
	const out = await mediaSearch(
		client,
		USER,
		{ q: "find the shot with the dogs", sources: ["ocr", "object", "entity"] },
		deps(reachSet([INTERVIEW, BROLL])),
	);
	const text = rpcCalls.find((c) => c.fn === "search_text_regions");
	assert.equal(text?.params.p_q, "dogs", "stopwords and intent words are not required on screen");
	const tags = rpcCalls.find((c) => c.fn === "search_tags");
	assert.deepEqual([...(tags?.params.p_terms as string[])].sort(), ["dog", "dogs"]);
	const sources = out.moments.flatMap((m) => m.matchedOn);
	assert.ok(sources.includes("ocr") && sources.includes("object") && sources.includes("entity"));
	assert.ok(!out.moments.some((m) => m.snippet.includes("cat")), "an object the query did not name is left out");
	assert.ok(!out.moments.some((m) => m.snippet.includes("Personal trainer")));
});

test("visual:true starts one cross-file job for the majority model and hands back its jobId", async () => {
	const { client } = mockSupabase({
		source_segment_index: [
			{ provider: "HighLevel", provider_file_id: "hl-1", status: "done", model: "clip_vit_b32" },
			{ provider: "HighLevel", provider_file_id: "hl-2", status: "done", model: "clip_vit_b32" },
			{ provider: "SharedStorage", provider_file_id: "my-1", status: "done", model: null },
			{ provider: "HighLevel", provider_file_id: "not-mine", status: "done", model: "clip_vit_b32" },
			{ provider: "HighLevel", provider_file_id: "hl-3", status: "running", model: null },
		],
	});
	const dispatched: DispatchOptions[] = [];
	const out = await mediaSearch(
		client,
		USER,
		{ q: "find the shot with a dog on the beach", visual: true, sources: ["visual"], limit: 20 },
		deps(reachSet([PIZZA, INTERVIEW, BROLL]), {
			dispatchBrowserJob: async (opts) => {
				dispatched.push(opts);
				return { status: "running", jobId: "job-visual" };
			},
		}),
	);
	assert.equal(dispatched.length, 1);
	const job = dispatched[0];
	assert.equal(job.tool, "source_search_vision");
	assert.equal(job.handoff, true);
	assert.equal(job.idleTimeoutMs, 5 * 60_000);
	assert.equal(job.hardCapMs, 6 * 60_000);
	assert.equal(job.args.crossFile, true);
	assert.equal(job.args.model, "clip_vit_b32", "the file with no CLIP windows is left out");
	assert.deepEqual(job.args.providers, ["HighLevel", "HighLevel"]);
	assert.deepEqual(job.args.fileIds, ["hl-1", "hl-2"]);
	assert.equal(job.args.query, "dog on the beach");
	assert.equal(job.args.preferContainer, true);
	assert.equal(job.claimTimeoutMs, 25_000, "a short claim budget");
	assert.deepEqual(out.visual, {
		status: "running",
		jobId: "job-visual",
		model: "clip_vit_b32",
		skippedFiles: 1,
		skippedNote: skippedFilesNote(1),
	});
	assert.deepEqual(out.moments, []);
});

test("visual:true finished inside the wait is fused into the moments, named", async () => {
	const { client } = mockSupabase({
		source_segment_index: [{ provider: "HighLevel", provider_file_id: "hl-2", status: "done", model: "clip_vit_b32" }],
	});
	const asked = new Array(512).fill(0.05);
	// The windows' vectors are in the source store, at these likenesses to the words.
	const store = recordStore(
		await lookRecords("HighLevel", "hl-2", [
			{ t0: 8, t1: 12, embedding: vectorAt(asked, 0.33, 1) },
			{ t0: 12, t1: 16, embedding: vectorAt(asked, 0.3, 2) },
		]),
	);
	const out = await withStore(store.fetch, () =>
		mediaSearch(
			client,
			USER,
			{ q: "sunset", visual: true, sources: ["visual"] },
			deps(reachSet([INTERVIEW, BROLL]), {
				// The tab answered before the result route swapped the embedding for moments.
				dispatchBrowserJob: async () => ({ ok: true, model: "clip_vit_b32", embedding: asked }),
			}),
		),
	);
	assert.equal(store.searches().length, 1);
	assert.deepEqual(out.visual, { status: "done", model: "clip_vit_b32", skippedFiles: 0 });
	assert.equal(out.moments.length, 1, "neighbouring windows are one moment");
	assert.equal(out.moments[0].name, "Broll.mp4");
	assert.deepEqual(out.moments[0].matchedOn, ["visual"]);
	assert.equal(out.moments[0].t0, 8);
	assert.equal(out.moments[0].t1, 16);
	assert.equal(out.results[0].fileId, "hl-2");
});

test("no sentence index anywhere: visual says so and no job starts", async () => {
	const { client } = mockSupabase({});
	let dispatched = 0;
	const out = await mediaSearch(
		client,
		USER,
		{ q: "sunset", visual: true },
		deps(reachSet([INTERVIEW]), {
			dispatchBrowserJob: async () => {
				dispatched++;
				return null;
			},
		}),
	);
	assert.equal(dispatched, 0);
	assert.deepEqual(out.visual, { status: "none", reason: "no file has a sentence index" });
});

test("moments:false lists files from names and whole-file transcripts and runs no index query", async () => {
	const { client, rpcCalls } = mockSupabase({});
	let dispatched = 0;
	const out = await mediaSearch(
		client,
		USER,
		{ q: "pizza", moments: false, visual: true },
		deps(reachSet([PIZZA, INTERVIEW, BROLL]), {
			searchTranscripts: async () => [transcriptMatch(INTERVIEW, "…best pizza…")],
			dispatchBrowserJob: async () => {
				dispatched++;
				return null;
			},
		}),
	);
	assert.equal(rpcCalls.length, 0);
	assert.equal(dispatched, 0);
	assert.deepEqual(out.moments, []);
	assert.deepEqual(
		out.results.map((r) => [r.fileId, r.matchedOn]),
		[
			["my-1", "name"],
			["hl-1", "transcript"],
		],
	);
	assert.equal(out.results[1].snippet, "…best pizza…");
	// Visual was asked for: the section says moments is off instead of vanishing.
	assert.equal(out.visual?.status, "none");
	assert.equal(out.visual && "reason" in out.visual ? out.visual.reason : "", VISUAL_NEEDS_MOMENTS);
});

test("a matcher that fails is left out and the rest still answer", async () => {
	const { client } = mockSupabase(
		{},
		{
			search_moments: () => ({ error: "function search_moments does not exist" }),
			search_text_regions: () => [{ provider: "HighLevel", file_id: "hl-1", t0: 1, t1: 2, rank: 1, snippet: "SALE", score: 1 }],
		},
	);
	const warn = console.warn;
	const warned: unknown[] = [];
	console.warn = (...args: unknown[]) => warned.push(args[0]);
	try {
		const out = await mediaSearch(client, USER, { q: "sale", sources: ["caption", "ocr"] }, deps(reachSet([INTERVIEW])));
		assert.deepEqual(out.moments.map((m) => m.matchedOn), [["ocr"]]);
	} finally {
		console.warn = warn;
	}
	assert.ok(warned.some((w) => String(w).includes("[media_search] caption failed")));
});

test("My Files that could not be listed are named as not searched; a cut is not", async () => {
	const { client } = mockSupabase({});
	const transcriptOnly = { q: "interview", sources: ["transcript" as const] };
	const failed: ReachableSet = {
		...reachSet([INTERVIEW]),
		gaps: [{ source: "myfiles", how: "failed", reason: "My Files: GHL files listing failed (429)" }],
	};
	assert.deepEqual((await mediaSearch(client, USER, transcriptOnly, deps(failed))).notSearched, ["My Files"]);

	// Nothing else to search: the answer is empty and still says why.
	const none = await mediaSearch(client, USER, transcriptOnly, deps({ ...reachSet([]), gaps: failed.gaps }));
	assert.deepEqual([none.results, none.notSearched], [[], ["My Files"]]);

	// Folders too deep to walk miss the same files every time: not "try again".
	const deep: ReachableSet = {
		...reachSet([INTERVIEW]),
		gaps: [{ source: "myfiles", how: "cut", reason: "folders more than 4 levels deep were not listed" }],
	};
	assert.equal((await mediaSearch(client, USER, transcriptOnly, deps(deep))).notSearched, undefined);
	assert.equal((await mediaSearch(client, USER, transcriptOnly, deps(reachSet([INTERVIEW])))).notSearched, undefined);

	// The listing a caller hands in (the search route's own walk) is the one the set is built from.
	const viaListing = await mediaSearch(client, USER, transcriptOnly, {
		...deps(reachSet([])),
		listReachableKeys: (supabase, userId, opts, given) =>
			listReachableKeys(supabase, userId, opts, {
				...given,
				listReachableFileRefs: async () => new Map(),
			}),
		ownSharedStorageListing: async () => ({
			files: [],
			fromIndex: false,
			complete: false,
			incomplete: "failed",
			asOf: null,
			reason: "a folder could not be listed: GHL files listing failed (429)",
		}),
	});
	assert.deepEqual(viaListing.notSearched, ["My Files"]);
});

test("names that start with the query come first, then by name", async () => {
	const { client } = mockSupabase({});
	const key = (fileId: string, name: string): ReachableKey => ({ provider: "HighLevel", fileId, sourceId: "c", name, via: "pipeline" });
	const out = await mediaSearch(
		client,
		USER,
		{ q: "launch", sources: ["name"] },
		deps(reachSet([key("a", "Our launch party.mp4"), key("b", "launch_teaser.mp4"), key("c", "Another LAUNCH.mov"), key("d", "Unrelated.mp4")])),
	);
	assert.deepEqual(out.results.map((r) => r.fileId), ["b", "c", "a"]);
});

/* ------------------------------------------------------------------ */
/*  Arguments and the query                                            */
/* ------------------------------------------------------------------ */

test("tool arguments: defaults, the old transcripts flag, a reversed span", () => {
	const plain = mediaSearchOptionsFromArgs({ q: " dog " });
	assert.equal(plain.q, "dog");
	assert.equal(plain.sources, undefined);
	assert.equal(plain.limit, 50);
	assert.equal(plain.moments, true);
	assert.equal(plain.visual, false);
	const old = mediaSearchOptionsFromArgs({ q: "dog", transcripts: false });
	assert.ok(old.sources && !old.sources.includes("transcript") && old.sources.includes("caption"));
	const listed = mediaSearchOptionsFromArgs({ q: "dog", sources: "caption, ocr,bogus", transcripts: true });
	assert.deepEqual(listed.sources, ["caption", "ocr", "transcript"]);
	const span = mediaSearchOptionsFromArgs({ q: "dog", fromSec: 30, toSec: 10, limit: 900, fileIds: ["f1", "f1", ""] });
	assert.equal(span.fromSec, 10);
	assert.equal(span.toSec, 30);
	assert.equal(span.limit, 200);
	assert.deepEqual(span.fileIds, ["f1"]);
});

test("the query loses the words that only say what kind of search it is", () => {
	assert.equal(contentQuery("where does she say pizza"), "she pizza");
	assert.equal(contentQuery('find the clip where he says "see you soon"'), 'the he "see you soon"');
	assert.equal(contentQuery("video"), "video", "nothing left: the query as given");
	assert.equal(visualQuery("find the shot with a dog on the beach"), "dog on the beach");
	assert.equal(visualQuery('"red car" -truck'), "red car");
});

/* ------------------------------------------------------------------ */
/*  The cross-file finish                                              */
/* ------------------------------------------------------------------ */

test("a crossFile job finishes as moments across its files, from one search of the source store", async () => {
	const { client, rpcCalls } = mockSupabase({});
	const asked = new Array(512).fill(0.02);
	const store = recordStore([
		...(await lookRecords("HighLevel", "a", [
			{ t0: 0, t1: 4, embedding: vectorAt(asked, 0.3, 1) },
			{ t0: 4, t1: 8, embedding: vectorAt(asked, 0.35, 2) },
		])),
		...(await lookRecords("HighLevel", "b", [{ t0: 40, t1: 44, embedding: vectorAt(asked, 0.175, 3) }])),
		// A file the job does not name is never part of the answer.
		...(await lookRecords("HighLevel", "someone-elses", [{ t0: 0, t1: 4, embedding: vectorAt(asked, 0.9, 4) }])),
	]);
	const done = await withStore(store.fetch, () =>
		finishSegmentSearch({
			supabase: client,
			args: { crossFile: true, model: "clip_vit_b32", query: "a dog", providers: ["HighLevel", "HighLevel"], fileIds: ["a", "b"], fromSec: 0, limit: 10 },
			result: { ok: true, model: "clip_vit_b32", embedding: asked },
		}),
	);
	assert.equal(rpcCalls.length, 0, "the database is not searched");
	assert.equal(store.searches().length, 1);
	const named = JSON.stringify(store.searches()[0].filters);
	assert.ok(named.includes(await storeFileKey("HighLevel", "a")) && named.includes(await storeFileKey("HighLevel", "b")));
	assert.ok(!named.includes("t0_ms"), "no end asked, no upper limit");
	assert.equal(done?.ok, true);
	assert.equal(done?.status, "done");
	assert.equal(done?.crossFile, true);
	assert.deepEqual(done?.hits, []);
	const moments = done?.moments as Array<{ fileId: string; t0: number; t1: number; score: number; matchedOn: string[]; snippet: string }>;
	assert.equal(moments.length, 2);
	assert.equal(moments[0].fileId, "a");
	assert.equal(moments[0].t1, 8);
	assert.ok(Math.abs(moments[0].score - 0.7) < 1e-9, "a full CLIP match scores the visual weight");
	assert.deepEqual(moments[0].matchedOn, ["visual"]);
	assert.equal(moments[0].snippet, 'looks like "a dog"');
	assert.ok(Math.abs(moments[1].score - 0.35) < 1e-9);
});

test("a crossFile job searches the source store; a retired-model job, a wrong-size query or a failed query is an error", async () => {
	const { client, rpcCalls } = mockSupabase({});
	const store = recordStore([]);
	await withStore(store.fetch, async () => {
		const clip = await finishSegmentSearch({
			supabase: client,
			args: { crossFile: true, model: "clip_vit_b32", query: "x", providers: ["HighLevel"], fileIds: ["a"] },
			result: { ok: true, embedding: new Array(512).fill(0.1) },
		});
		assert.equal(clip?.ok, true);
		assert.deepEqual(clip?.moments, []);

		// A job queued for the retired model before the change, answered by an old box.
		const retired = await finishSegmentSearch({
			supabase: client,
			args: { crossFile: true, model: "cosmos_embed1_224p", query: "x", providers: ["HighLevel"], fileIds: ["a"] },
			result: { ok: true, embedding: new Array(256).fill(0.1) },
		});
		assert.equal(retired?.ok, false);
		const wrong = await finishSegmentSearch({
			supabase: client,
			args: { crossFile: true, model: "clip_vit_b32", query: "x", providers: ["HighLevel"], fileIds: ["a"] },
			result: { ok: true, embedding: new Array(256).fill(0.1) },
		});
		assert.equal(wrong?.ok, false);
	});
	assert.equal(store.searches().length, 1, "no search for a retired model or a mismatched embedding");
	assert.equal(rpcCalls.length, 0, "the database's old search functions are never called");

	const failed = await withStore(
		async () => new Response("boom", { status: 500 }),
		() =>
			finishSegmentSearch({
				supabase: client,
				args: { crossFile: true, model: "clip_vit_b32", query: "x", providers: ["HighLevel"], fileIds: ["a"] },
				result: { ok: true, embedding: new Array(512).fill(0.1) },
			}),
	);
	assert.equal(failed?.ok, false);
	assert.match(String(failed?.error), /boom/);
});

test("a one-file job still finishes as hits, from that file's windows alone", async () => {
	const { client, rpcCalls } = mockSupabase({});
	const asked = new Array(512).fill(0.1);
	const store = recordStore([
		...(await lookRecords("HighLevel", "a", [{ t0: 1, t1: 5, embedding: vectorAt(asked, 0.3, 1) }])),
		...(await lookRecords("HighLevel", "b", [{ t0: 1, t1: 5, embedding: vectorAt(asked, 0.9, 2) }])),
	]);
	const done = await withStore(store.fetch, () =>
		finishSegmentSearch({
			supabase: client,
			args: { provider: "HighLevel", fileId: "a", model: "clip_vit_b32", query: "x" },
			result: { ok: true, embedding: asked },
		}),
	);
	assert.equal(rpcCalls.length, 0);
	assert.deepEqual(store.searches()[0].filters, ["file", "Eq", await storeFileKey("HighLevel", "a")]);
	const hits = done?.hits as Array<{ t0: number; t1: number; score: number }>;
	assert.deepEqual(hits.map((h) => [h.t0, h.t1]), [[1, 5]]);
	assert.ok(Math.abs(hits[0].score - 0.3) < 1e-9);
	assert.equal(done?.moments, undefined);
});

/* ------------------------------------------------------------------ */
/*  findSimilar                                                        */
/* ------------------------------------------------------------------ */

const SELF: ReachableKey = { provider: "HighLevel", fileId: "self-1", sourceId: "conn-1", name: "Keynote.mp4", via: "pipeline" };
const FACE: ReachableKey = { provider: "HighLevel", fileId: "face-file", sourceId: "conn-1", name: "Backstage.mp4", via: "pipeline" };
const OBJECT: ReachableKey = { provider: "HighLevel", fileId: "object-file", sourceId: "conn-1", name: "Park.mp4", via: "pipeline" };

function similarTables(): Record<string, Row[]> {
	return {
		source_character_matches: [
			{ from_provider: "HighLevel", from_file_id: "self-1", from_cluster_id: 0, to_provider: "HighLevel", to_file_id: "face-file", to_t_sec: 5, score: 0.83, kind: "face" },
			// Someone else's file the caller cannot reach.
			{ from_provider: "HighLevel", from_file_id: "stranger", from_cluster_id: 0, to_provider: "HighLevel", to_file_id: "self-1", to_t_sec: 2, score: 0.95, kind: "face" },
			// An avatar reference photo is not a file.
			{ from_provider: "avatar", from_file_id: "av-1::0", from_cluster_id: 0, to_provider: "HighLevel", to_file_id: "self-1", to_t_sec: 2, score: 0.9, kind: "face" },
		],
		source_object_tags: [
			{ provider: "HighLevel", provider_file_id: "self-1", t_sec: 3, label: "dog", score: 0.9 },
			{ provider: "HighLevel", provider_file_id: "self-1", t_sec: 3, label: "person", score: 0.99 },
		],
		source_segment_index: [
			{ provider: "HighLevel", provider_file_id: "self-1", status: "done", model: "clip_vit_b32" },
			{ provider: "HighLevel", provider_file_id: "face-file", status: "done", model: "clip_vit_b32" },
			{ provider: "HighLevel", provider_file_id: "object-file", status: "done", model: "cosmos_embed1_224p" },
		],
		source_segment_embeddings: [
			{ id: "w1", provider: "HighLevel", provider_file_id: "self-1", model: "clip_vit_b32", t0: 0, t1: 4 },
			{ id: "w2", provider: "HighLevel", provider_file_id: "self-1", model: "clip_vit_b32", t0: 4, t1: 8 },
		],
	};
}

const SIMILAR_RPCS: Record<string, RpcHandler> = {
	search_tags: () => [
		{ provider: "HighLevel", file_id: "object-file", t_sec: 7, kind: "object", label: "dog", score: 0.9 },
		{ provider: "HighLevel", file_id: "stranger", t_sec: 7, kind: "object", label: "dog", score: 0.9 },
	],
};

/** The file's own windows at 0–4 s and 4–8 s, and one in another file that looks like the second. */
async function similarStore() {
	const second = new Array(512).fill(0.2);
	return recordStore([
		...(await lookRecords("HighLevel", "self-1", [
			{ t0: 0, t1: 4, embedding: vectorAt(second, 0.5, 1) },
			{ t0: 4, t1: 8, embedding: second },
		])),
		...(await lookRecords("HighLevel", "face-file", [{ t0: 20, t1: 24, embedding: vectorAt(second, 0.91, 2) }])),
		...(await lookRecords("HighLevel", "object-file", [{ t0: 0, t1: 4, embedding: second }])),
	]);
}

test("findSimilar: an unreachable file is a 404 before anything is read", async () => {
	const { client, rpcCalls } = mockSupabase(similarTables(), SIMILAR_RPCS);
	let listed = 0;
	await assert.rejects(
		findSimilar(client, USER, { provider: "HighLevel", fileId: "stranger" }, {
			assertFileReachable: (supabase, userId, ref) =>
				assertFileReachable(supabase, userId, ref, {
					resolveMediaAccess: async () => null,
					getPipelineMembership: async () => null,
				}),
			listReachableKeys: async () => {
				listed++;
				return reachSet([SELF]);
			},
		}),
		(err: unknown) => err instanceof McpToolError && err.status === 404,
	);
	assert.equal(listed, 0);
	assert.equal(rpcCalls.length, 0);
});

test("findSimilar: caption terms come from every caption of the file, past any one page", async () => {
	const tables = similarTables();
	tables.source_moments = Array.from({ length: 2500 }, (_, i) => ({
		id: `m${i}`,
		provider: "HighLevel",
		provider_file_id: "self-1",
		t_sec: i * 4,
		// The word that describes most of the file first appears after two pages of rows.
		caption: i < 2100 ? "kitchen counter" : "lighthouse lighthouse",
	}));
	const { client, rpcCalls } = mockSupabase(tables, SIMILAR_RPCS);
	await findSimilar(client, USER, { provider: "HighLevel", fileId: "self-1" }, {
		assertFileReachable: async () => SELF,
		listReachableKeys: async () => reachSet([SELF, FACE, OBJECT]),
	});
	const search = rpcCalls.find((c) => c.fn === "search_moments");
	assert.match(String(search?.params.p_q), /lighthouse/);
});

test("findSimilar: the same person ranks first; this file and unreachable ones never appear", async () => {
	const { client, rpcCalls } = mockSupabase(similarTables(), SIMILAR_RPCS);
	const out = await findSimilar(client, USER, { provider: "HighLevel", fileId: "self-1" }, {
		assertFileReachable: async () => SELF,
		listReachableKeys: async () => reachSet([SELF, FACE, OBJECT]),
	});
	assert.deepEqual(out.results.map((r) => r.fileId), ["face-file", "object-file"]);
	assert.equal(out.results[0].matchedOn, "entity");
	assert.equal(out.results[0].snippet, "same person (face 0.83)");
	assert.equal(out.results[1].matchedOn, "object");
	const face = out.moments.find((m) => m.fileId === "face-file");
	assert.equal(face?.t0, 5, "the time in the other file");
	assert.ok(!out.moments.some((m) => m.fileId === "self-1" || m.fileId === "stranger"));
	const tags = rpcCalls.find((c) => c.fn === "search_tags");
	assert.deepEqual(tags?.params.p_file_ids, ["face-file", "object-file"]);
	assert.deepEqual(tags?.params.p_terms, ["dog"], "person is the face signal's job");
	assert.equal(out.visual, undefined);
});

test("findSimilar visual:true compares this file's own window at tSec with the same model's windows", async () => {
	const { client } = mockSupabase(similarTables(), SIMILAR_RPCS);
	const store = await similarStore();
	const out = await withStore(store.fetch, () =>
		findSimilar(client, USER, { provider: "HighLevel", fileId: "self-1", tSec: 6, visual: true }, {
			assertFileReachable: async () => SELF,
			listReachableKeys: async () => reachSet([SELF, FACE, OBJECT]),
		}),
	);
	const [call] = store.searches();
	assert.ok(call, "a CLIP index is compared with CLIP windows");
	assert.deepEqual(call.filters, ["file", "Eq", await storeFileKey("HighLevel", "face-file")], "only files indexed with the same model");
	const sent = (call.rank_by as [string, string, number[]])[2];
	assert.ok(Math.abs(sent[0] - 0.0441941738) < 1e-6, "the window holding tSec, normalized");
	assert.deepEqual(out.visual, {
		status: "done",
		model: "clip_vit_b32",
		skippedFiles: 1,
		skippedNote: skippedFilesNote(1),
	});
	const look = out.moments.find((m) => m.matchedOn.includes("visual"));
	assert.equal(look?.fileId, "face-file");
	assert.equal(look?.snippet, "looks like Keynote.mp4 at 0:06");
});

test("findSimilar: the caption at tSec is looked for in the other files' captions", async () => {
	const tables = similarTables();
	tables.source_character_matches = [];
	tables.source_object_tags = [];
	tables.source_moments = [
		{ provider: "HighLevel", provider_file_id: "self-1", t_sec: 0, t_end_sec: 4, caption: "A speaker on a stage", setting: "conference hall", action: "talking" },
		{ provider: "HighLevel", provider_file_id: "self-1", t_sec: 10, t_end_sec: 14, caption: "A golden retriever runs on the beach", setting: "beach at sunset", action: "running" },
	];
	const { client, rpcCalls } = mockSupabase(tables, {
		search_moments: () => [
			{ provider: "HighLevel", file_id: "object-file", t0: 30, t1: 33, rank: 0.4, snippet: "a **golden** **retriever** on the **beach**", still_url: "https://cdn.test/s.jpg", kind: "scene" },
			{ provider: "HighLevel", file_id: "self-1", t0: 10, t1: 14, rank: 0.9, snippet: "**golden** **retriever**", still_url: null, kind: "scene" },
		],
	});
	const out = await findSimilar(client, USER, { provider: "HighLevel", fileId: "self-1", tSec: 12 }, {
		assertFileReachable: async () => SELF,
		listReachableKeys: async () => reachSet([SELF, FACE, OBJECT]),
	});
	const call = rpcCalls.find((c) => c.fn === "search_moments");
	assert.equal(call?.params.p_q, "golden or retriever or runs or beach or sunset or running");
	assert.deepEqual(call?.params.p_file_ids, ["face-file", "object-file"]);
	assert.deepEqual(out.moments.map((m) => [m.fileId, m.matchedOn]), [["object-file", ["caption"]]]);
	assert.ok(Math.abs(out.moments[0].score - 0.9 * 0.75) < 1e-9, "three of four words: 0.75 of a caption match");
	assert.equal(out.moments[0].stillUrl, "https://cdn.test/s.jpg");
});

test("findSimilar: a source of the caller's files that could not be listed is named as not searched; a cut is not", async () => {
	const gaps: ReachableSet["gaps"] = [{ source: "myfiles", how: "failed", reason: "My Files: GHL files listing failed (429)" }];
	const failed: ReachableSet = { ...reachSet([SELF, FACE, OBJECT]), gaps };
	const find = (client: SupabaseClient, reach: ReachableSet, visual = false) =>
		findSimilar(client, USER, { provider: "HighLevel", fileId: "self-1", visual }, {
			assertFileReachable: async () => SELF,
			listReachableKeys: async () => reach,
		});
	const { client } = mockSupabase(similarTables(), SIMILAR_RPCS);
	const out = await find(client, failed);
	assert.deepEqual(out.results.map((r) => r.fileId), ["face-file", "object-file"], "the files that were listed are still compared");
	assert.deepEqual(out.notSearched, ["My Files"]);

	// Nothing else to compare: the answer is empty and still says why.
	const alone = await find(client, { ...reachSet([SELF]), gaps }, true);
	assert.deepEqual([alone.results, alone.moments, alone.notSearched], [[], [], ["My Files"]]);
	assert.deepEqual(alone.visual, { status: "none", reason: "no other file to compare" });

	// A signal that fails is named after the sources, as media_search names its passes.
	const broken = mockSupabase(similarTables(), { search_tags: () => ({ error: "statement timeout" }) });
	const warn = console.warn;
	console.warn = () => {};
	try {
		assert.deepEqual((await find(broken.client, failed)).notSearched, ["My Files", "labels"]);
	} finally {
		console.warn = warn;
	}

	// Folders too deep to walk miss the same files every time: not "try again". A whole listing names nothing.
	const deep: ReachableSet = {
		...reachSet([SELF, FACE, OBJECT]),
		gaps: [{ source: "myfiles", how: "cut", reason: "folders more than 4 levels deep were not listed" }],
	};
	assert.equal((await find(client, deep)).notSearched, undefined);
	assert.equal((await find(client, reachSet([SELF, FACE, OBJECT]))).notSearched, undefined);
	assert.equal((await find(client, reachSet([SELF]))).notSearched, undefined);
});

test("findSimilar visual:true without this file's own index says what to run", async () => {
	const tables = similarTables();
	tables.source_segment_index = [];
	const { client } = mockSupabase(tables, SIMILAR_RPCS);
	const out = await findSimilar(client, USER, { provider: "HighLevel", fileId: "self-1", visual: true }, {
		assertFileReachable: async () => SELF,
		listReachableKeys: async () => reachSet([SELF, FACE]),
	});
	assert.deepEqual(out.visual, {
		status: "none",
		reason: "index this file's sentences first (source_index_vision)",
	});
});

/* ------------------------------------------------------------------ */
/*  Looks-like runners and failures (QA 2026-11-08)                    */
/* ------------------------------------------------------------------ */

const CLIP_INDEX = {
	source_segment_index: [
		{ provider: "HighLevel", provider_file_id: "hl-1", status: "done", model: "clip_vit_b32" },
		{ provider: "HighLevel", provider_file_id: "hl-2", status: "done", model: "clip_vit_b32" },
		// Indexed before CLIP replaced the box model: left out, with a note.
		{ provider: "SharedStorage", provider_file_id: "my-1", status: "done", model: "cosmos_embed1_224p" },
	],
};

const RETIRED_NOTE = (n: number) => String(skippedFilesNote(n));

test("visual search of files indexed only with the retired model: nothing is embedded or queued, and the note says to index again", async () => {
	const { client } = mockSupabase({
		source_segment_index: [{ provider: "HighLevel", provider_file_id: "hl-1", status: "done", model: "cosmos_embed1_224p" }],
	});
	let dispatched = 0;
	let embeds = 0;
	const out = await mediaSearch(
		client,
		USER,
		{ q: "pizza", visual: true },
		deps(reachSet([PIZZA, INTERVIEW, BROLL]), {
			searchTranscripts: async () => [transcriptMatch(INTERVIEW, "…best pizza…")],
			embedClipQuery: async () => {
				embeds++;
				return { error: "x" };
			},
			dispatchBrowserJob: async () => {
				dispatched++;
				return null;
			},
		}),
	);
	assert.equal(dispatched, 0);
	assert.equal(embeds, 0);
	assert.deepEqual(out.visual, { status: "none", reason: RETIRED_NOTE(1) });
	assert.ok(out.results.some((r) => r.fileId === "hl-1"), "the transcript match still comes back");
});

test("visual search unclaimed inside the budget: dropped with the reason, not left pending", async () => {
	const { client } = mockSupabase(CLIP_INDEX);
	const dropped: Array<[string, string]> = [];
	const dispatched: DispatchOptions[] = [];
	const out = await mediaSearch(
		client,
		USER,
		{ q: "person to camera in an office", visual: true, sources: ["visual", "transcript"] },
		deps(reachSet([PIZZA, INTERVIEW, BROLL]), {
			searchTranscripts: async () => [transcriptMatch(INTERVIEW, "…office…")],
			boxRunnerView: async () => ({ live: 2, idle: 0 }),
			dispatchBrowserJob: async (opts) => {
				dispatched.push(opts);
				return { status: "running", jobId: "job-c69" };
			},
			jobStatus: async () => "pending",
			dropUnclaimedJob: async (id, why) => {
				dropped.push([id, why]);
				return true;
			},
		}),
	);
	assert.equal(dispatched.length, 1);
	assert.equal(dispatched[0].args.model, "clip_vit_b32");
	assert.deepEqual(dispatched[0].args.fileIds, ["hl-1", "hl-2"], "the retired-model file is not searched");
	assert.equal(dispatched[0].claimTimeoutMs, 25_000);
	assert.equal(dropped.length, 1);
	assert.equal(dropped[0][0], "job-c69");
	const reason =
		"looks-like part skipped: no machine free for the query embedding within 25 s (2 vision boxes are busy with other jobs and did not answer directly); open the app in a signed-in tab, or try again later";
	assert.equal(dropped[0][1], reason, "the job row says the same as the result");
	assert.deepEqual(out.visual, { status: "none", reason });
	assert.ok(out.results.some((r) => r.fileId === "hl-1"));
});

test("visual search claimed just after the budget: the handle is kept", async () => {
	const { client } = mockSupabase(CLIP_INDEX);
	const out = await mediaSearch(
		client,
		USER,
		{ q: "office", visual: true, sources: ["visual"] },
		deps(reachSet([PIZZA, INTERVIEW, BROLL]), {
			boxRunnerView: async () => ({ live: 1, idle: 1 }),
			dispatchBrowserJob: async () => ({ status: "running", jobId: "job-late" }),
			jobStatus: async () => "pending",
			// A runner claimed it between the read and the drop.
			dropUnclaimedJob: async () => false,
		}),
	);
	assert.equal(out.visual?.status, "running");
	assert.equal(out.visual && "jobId" in out.visual ? out.visual.jobId : null, "job-late");
	assert.equal(out.visual && "skippedFiles" in out.visual ? out.visual.skippedFiles : null, 1);
});

test("visual: a claimed job is never dropped", async () => {
	const { client } = mockSupabase(CLIP_INDEX);
	let drops = 0;
	const out = await mediaSearch(
		client,
		USER,
		{ q: "office", visual: true, sources: ["visual"] },
		deps(reachSet([PIZZA, INTERVIEW, BROLL]), {
			boxRunnerView: async () => ({ live: 1, idle: 1 }),
			dispatchBrowserJob: async () => ({ status: "running", jobId: "job-running" }),
			jobStatus: async () => "running",
			dropUnclaimedJob: async () => {
				drops++;
				return true;
			},
		}),
	);
	assert.equal(drops, 0);
	assert.equal(out.visual?.status, "running");
});

test("visualSkipReason / skippedFilesNote / describeSearchFailure", () => {
	assert.match(visualSkipReason({ live: 1, idle: 0 }), /1 vision box is busy with other jobs and did not answer directly/);
	assert.match(visualSkipReason({ live: 2, idle: 1 }), /no browser or box claimed the query embedding within 25 s/);
	assert.match(visualSkipReason({ live: 0, idle: 0 }), /no browser or box claimed the query embedding within 25 s/);
	assert.match(visualSkipReason(null), /within 25 s/);
	const timeout = new Error("match_source_segments_clip_any: canceling statement due to statement timeout");
	assert.equal(isStatementTimeout(timeout), true);
	assert.equal(describeSearchFailure(timeout), "the database timed out in match_source_segments_clip_any (over 8 s); try again");
	assert.equal(describeSearchFailure(new Error("boom, plainly")), "boom, plainly");
	assert.equal(describeSearchFailure(undefined), "unknown error");
	assert.equal(isStatementTimeout(new Error("boom")), false);
	assert.equal(skippedFilesNote(0), undefined);
	assert.equal(skippedFilesNote(1), "1 file was indexed with the retired looks-like model and left out; run the Vision Index on it again to include it");
	assert.match(String(skippedFilesNote(3)), /^3 files were indexed with the retired looks-like model and left out; run the Vision Index on them again/);
});

test("visual search with every box busy: the query is embedded on a box's control route, no job queued", async () => {
	const { client } = mockSupabase(CLIP_INDEX);
	let dispatched = 0;
	const embedded: string[] = [];
	const finishArgs: Array<Record<string, unknown>> = [];
	const vec = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0));
	const out = await mediaSearch(
		client,
		USER,
		{ q: "find the shot with a person to camera in an office", visual: true, sources: ["visual"] },
		deps(reachSet([PIZZA, INTERVIEW, BROLL]), {
			// 2026-11-09: both replicas held index jobs for hours.
			boxRunnerView: async () => ({ live: 2, idle: 0 }),
			embedClipQuery: async (q) => {
				embedded.push(q);
				return { embedding: vec };
			},
			finishSegmentSearch: async ({ args, result }) => {
				finishArgs.push({ ...args, embedding: (result as { embedding: number[] }).embedding });
				return {
					ok: true,
					status: "done",
					crossFile: true,
					moments: [
						{ provider: "HighLevel", fileId: "hl-2", t0: 12, t1: 16, score: 0.6, snippet: "office" },
						// Not reachable for this user: dropped.
						{ provider: "HighLevel", fileId: "nope", t0: 0, t1: 4, score: 0.6, snippet: "x" },
					],
				};
			},
			dispatchBrowserJob: async () => {
				dispatched++;
				return null;
			},
		}),
	);
	assert.equal(dispatched, 0, "no job waits behind an index");
	assert.deepEqual(embedded, ["person to camera in an office"]);
	assert.equal(finishArgs.length, 1);
	assert.equal(finishArgs[0].model, "clip_vit_b32");
	assert.equal(finishArgs[0].crossFile, true);
	assert.deepEqual(finishArgs[0].fileIds, ["hl-1", "hl-2"]);
	assert.equal((finishArgs[0].embedding as number[]).length, 512);
	assert.equal(out.visual?.status, "done");
	assert.equal(out.visual && "model" in out.visual ? out.visual.model : null, "clip_vit_b32");
	assert.ok(out.moments.some((m) => m.fileId === "hl-2" && m.matchedOn.includes("visual")));
	assert.ok(!out.moments.some((m) => m.fileId === "nope"));
});

test("visual search: a failed direct embed (older image, or no box) falls back to the queued job", async () => {
	const { client } = mockSupabase(CLIP_INDEX);
	const dispatched: DispatchOptions[] = [];
	let embeds = 0;
	const out = await mediaSearch(
		client,
		USER,
		{ q: "office", visual: true, sources: ["visual"] },
		deps(reachSet([PIZZA, INTERVIEW, BROLL]), {
			boxRunnerView: async () => ({ live: 0, idle: 0 }),
			embedClipQuery: async () => {
				embeds++;
				return { error: "the vision replica has no embed route yet (older image)" };
			},
			dispatchBrowserJob: async (opts) => {
				dispatched.push(opts);
				return { status: "running", jobId: "job-q" };
			},
			jobStatus: async () => "running",
		}),
	);
	assert.equal(embeds, 1, "the direct route is tried first for every search");
	assert.equal(dispatched.length, 1, "then a tab or an editor's Chrome may take the job");
	assert.equal(out.visual?.status, "running");
});

test("clipEmbedTargets: live boxes with the CLIP files and a control URL, busy ones included, one per URL", () => {
	const now = 1_000_000;
	const base = {
		imageTag: "vision-sha-x",
		enabled: true,
		status: "ready" as const,
		gpuMode: "llm" as const,
		features: { vision_index: "pass" as const, segments_clip: "pass" as const },
		lastSeenAt: now - 5_000,
		controlUrl: "https://gw.salad.cloud/",
		controlToken: "t",
	};
	const targets = clipEmbedTargets(
		[
			{ ...base, instanceId: "salad-vision-a" },
			{ ...base, instanceId: "salad-vision-b" },
			{ ...base, instanceId: "stale", lastSeenAt: now - 10 * 60_000, controlUrl: "https://stale" },
			{ ...base, instanceId: "older-image", features: { vision_index: "pass" as const }, controlUrl: "https://older" },
			{ ...base, instanceId: "editor", features: { webgpu_adapter: "pass" as const }, controlUrl: "https://editor" },
			{ ...base, instanceId: "no-url", controlUrl: null, controlToken: null },
			{ ...base, instanceId: "off", enabled: false, controlUrl: "https://off" },
		],
		now,
		(m) => m.controlToken ?? null,
	);
	assert.deepEqual(targets, [{ url: "https://gw.salad.cloud", token: "t" }]);
});

test("embedClipQueryDirect: 404 moves on, an answer from the retired model is refused, a 512-d CLIP one is used", async () => {
	const calls: string[] = [];
	const replies: Record<string, { status: number; body: unknown }> = {
		"https://old/control/embed-text": { status: 404, body: { error: "not found" } },
		// An image from before the change answers 256 numbers and names no model.
		"https://retired/control/embed-text": { status: 200, body: { ok: true, embedding: new Array(256).fill(0.0625) } },
		"https://short/control/embed-text": { status: 200, body: { ok: true, model: "clip_vit_b32", embedding: new Array(256).fill(0.0625) } },
		"https://new/control/embed-text": { status: 200, body: { ok: true, model: "clip_vit_b32", embedding: new Array(512).fill(0.01) } },
	};
	const fakeFetch = (async (url: string, init?: RequestInit) => {
		calls.push(url);
		assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer tok");
		assert.equal(JSON.parse(String(init?.body)).query, "office");
		assert.equal(JSON.parse(String(init?.body)).model, "clip_vit_b32");
		const r = replies[url];
		return new Response(JSON.stringify(r.body), { status: r.status });
	}) as typeof fetch;
	const ok = await embedClipQueryDirect(
		"office",
		[
			{ url: "https://old", token: "tok" },
			{ url: "https://retired", token: "tok" },
			{ url: "https://short", token: "tok" },
			{ url: "https://new", token: "tok" },
		],
		{ fetch: fakeFetch },
	);
	assert.ok("embedding" in ok && ok.embedding.length === 512);
	assert.equal(calls.length, 4);
	const none = await embedClipQueryDirect("office", [{ url: "https://old", token: "tok" }], { fetch: fakeFetch });
	assert.deepEqual(none, { error: "the vision replica has no embed route yet (older image)" });
	const retired = await embedClipQueryDirect("office", [{ url: "https://retired", token: "tok" }], { fetch: fakeFetch });
	assert.ok("error" in retired, "256 numbers with no model named are never searched with");
	const empty = await embedClipQueryDirect("office", []);
	assert.ok("error" in empty);
	const thrown = await embedClipQueryDirect("office", [{ url: "https://x", token: "tok" }], {
		fetch: (async () => {
			throw new Error("ECONNRESET");
		}) as typeof fetch,
	});
	assert.match("error" in thrown ? thrown.error : "", /did not answer \(ECONNRESET\)/);
});

test("findSimilar visual: a store that does not answer in time is tried once more, and then it works", async () => {
	const { client } = mockSupabase(similarTables(), SIMILAR_RPCS);
	let calls = 0;
	const store = await similarStore();
	const out = await withStore(store.fetch, () =>
		findSimilar(client, USER, { provider: "HighLevel", fileId: "self-1", tSec: 6, visual: true }, {
			assertFileReachable: async () => SELF,
			listReachableKeys: async () => reachSet([SELF, FACE, OBJECT]),
			searchSegmentsAcrossFiles: async () => {
				calls++;
				if (calls === 1) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
				return [{ provider: "HighLevel", fileId: "face-file", t0: 20, t1: 24, score: 0.91 }];
			},
		}),
	);
	assert.equal(calls, 2);
	assert.equal(out.visual?.status, "done");
	assert.ok(out.moments.some((m) => m.matchedOn.includes("visual")));
});

test("findSimilar visual: a failure says why, not just that it failed", async () => {
	const { client } = mockSupabase(similarTables(), SIMILAR_RPCS);
	const store = await similarStore();
	const look = (searchSegmentsAcrossFiles: () => Promise<never>) =>
		withStore(store.fetch, () =>
			findSimilar(client, USER, { provider: "HighLevel", fileId: "self-1", visual: true }, {
				assertFileReachable: async () => SELF,
				listReachableKeys: async () => reachSet([SELF, FACE, OBJECT]),
				searchSegmentsAcrossFiles,
			}),
		);
	let tries = 0;
	const timeout = await look(async () => {
		tries++;
		throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
	});
	assert.equal(tries, 2);
	assert.deepEqual(timeout.visual, {
		status: "none",
		reason: "the looks-like comparison failed: the look-alike store did not answer in time; try again",
	});
	// The other signals still come back.
	assert.ok(timeout.results.length > 0);
	let calls = 0;
	const other = await look(async () => {
		calls++;
		throw new Error("turbopuffer POST source-look-clip-v1/query 401: bad key");
	});
	assert.equal(calls, 1, "a refusal is not retried");
	assert.deepEqual(other.visual, {
		status: "none",
		reason: "the looks-like comparison failed: turbopuffer POST source-look-clip-v1/query 401: bad key",
	});
	// With the store down, the file's own windows cannot be read either: said, and the rest still answers.
	const down = await withStore(
		async () => new Response("unavailable", { status: 503 }),
		() =>
			findSimilar(client, USER, { provider: "HighLevel", fileId: "self-1", visual: true }, {
				assertFileReachable: async () => SELF,
				listReachableKeys: async () => reachSet([SELF, FACE, OBJECT]),
			}),
	);
	assert.equal(down.visual?.status, "none");
	assert.match(String((down.visual as { reason?: string }).reason), /503/);
	assert.ok(down.results.length > 0);
});

/* ------------------------------------------------------------------ */
/*  Registry and guided catalog                                        */
/* ------------------------------------------------------------------ */

test("media_search takes sources, fileIds, pipelineId and visual; media_find_similar exists", () => {
	const search = getTool("media_search");
	assert.ok(search?.handler);
	const props = search.inputSchema.properties as Record<string, { type?: unknown; default?: unknown; items?: { enum?: unknown[] } }>;
	for (const key of ["q", "sources", "fileIds", "pipelineId", "fromSec", "toSec", "limit", "moments", "visual", "transcripts"]) {
		assert.ok(props[key], `media_search declares ${key}`);
	}
	assert.ok(!props.experienceId, "media_search reads no experience id from the caller");
	assert.deepEqual(props.sources.items?.enum, [...MATCH_SOURCES]);
	assert.equal(props.limit.default, 50);
	assert.equal(props.visual.default, false);
	assert.equal(props.moments.default, true);
	assert.deepEqual(search.inputSchema.required, ["q"]);
	assert.match(search.description, /action-editor:\/\/skills\/media-search/);

	const similar = getTool("media_find_similar");
	assert.ok(similar?.handler);
	assert.deepEqual(similar.inputSchema.required, ["provider", "fileId"]);
	assert.ok(similar.inputSchema.properties?.tSec && similar.inputSchema.properties?.visual);
	assert.equal(similar.longRunning, undefined, "both answer in the call");
});

test("both are guided primitives", () => {
	for (const name of ["media_search", "media_find_similar"]) {
		assert.ok((GUIDED_PRIMITIVE_TOOL_NAMES as readonly string[]).includes(name), name);
		assert.ok(allowMcpTool("guided", name));
	}
});

test("argument repair accepts the calls a model makes", () => {
	const search = getTool("media_search");
	assert.ok(search);
	const ok = validateToolArgs(search, { q: "dog", sources: ["caption", "ocr"], fileIds: ["f1"], visual: true, limit: "20" });
	assert.ok(ok.ok, JSON.stringify(ok));
	if (ok.ok) assert.equal(ok.args.limit, 20);
	const renamed = validateToolArgs(search, { query: "dog" } as Row);
	assert.ok(renamed.ok && renamed.args.q === "dog", "query is read as q");
	const bad = validateToolArgs(search, { q: "dog", sources: ["smell"] });
	assert.ok(!bad.ok, "an unknown source is rejected");

	const similar = getTool("media_find_similar");
	assert.ok(similar);
	const call = validateToolArgs(similar, { provider: "HighLevel", fileId: "f1", tSec: "12.5", visual: "true" });
	assert.ok(call.ok && call.args.tSec === 12.5 && call.args.visual === true, JSON.stringify(call));
});

test("a matcher that fills its row cap says more matched, not that files were skipped", async () => {
	const rows = Array.from({ length: 400 }, (_, i) => ({ provider: "SharedStorage", file_id: "my-1", t0: i * 10, t1: i * 10 + 1, rank: 0.5, snippet: "you can", still_url: null, kind: "scene" }));
	const { client } = mockSupabase({}, { search_moments: () => rows });
	const out = await mediaSearch(client, USER, { q: "you can", sources: ["caption"] }, deps(reachSet([PIZZA])));
	assert.equal(out.moreMatches, true);
	assert.equal(out.truncated, false);
	const { client: few } = mockSupabase({}, { search_moments: () => rows.slice(0, 3) });
	assert.equal((await mediaSearch(few, USER, { q: "you can", sources: ["caption"] }, deps(reachSet([PIZZA])))).moreMatches, undefined);
});
