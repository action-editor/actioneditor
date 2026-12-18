/**
 * Search reads retry once on PostgREST's statement timeout
 * (lib/supabase/rpc-timeout-retry.ts): a cold-cache visual search ran past
 * 8 s on every QA try (2026-11-09), and the same call a moment later is fast.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	clearTimeoutHolds,
	isHeld,
	isStatementTimeout,
	rpcWithTimeoutHold,
	rpcWithTimeoutRetry,
} from "../lib/supabase/rpc-timeout-retry";

function fakeRpc(results: Array<{ data: unknown; error: { code?: string; message: string } | null }>) {
	const calls: string[] = [];
	return {
		calls,
		client: {
			rpc: async (fn: string) => {
				calls.push(fn);
				return results.shift() ?? { data: null, error: { message: "no more results" } };
			},
		} as never,
	};
}

const TIMEOUT = { code: "57014", message: "canceling statement due to statement timeout" };

test("isStatementTimeout matches the code or the message only", () => {
	assert.equal(isStatementTimeout(TIMEOUT), true);
	assert.equal(isStatementTimeout({ message: "canceling statement due to statement timeout" }), true);
	assert.equal(isStatementTimeout({ code: "42883", message: "function does not exist" }), false);
	assert.equal(isStatementTimeout(null), false);
});

test("a timeout is tried once more and the second answer is returned", async () => {
	const { calls, client } = fakeRpc([
		{ data: null, error: TIMEOUT },
		{ data: [{ t0: 1 }], error: null },
	]);
	const out = await rpcWithTimeoutRetry(client, "match_source_segments_any", {});
	assert.deepEqual(out, { data: [{ t0: 1 }], error: null });
	assert.equal(calls.length, 2);
});

test("a second timeout is returned, not retried forever", async () => {
	const { calls, client } = fakeRpc([
		{ data: null, error: TIMEOUT },
		{ data: null, error: TIMEOUT },
		{ data: [], error: null },
	]);
	const out = await rpcWithTimeoutRetry(client, "match_source_segments_clip_any", {});
	assert.equal(out.error?.code, "57014");
	assert.equal(calls.length, 2);
});

test("other errors are not retried", async () => {
	const { calls, client } = fakeRpc([{ data: null, error: { code: "42883", message: "nope" } }]);
	const out = await rpcWithTimeoutRetry(client, "match_source_segments", {});
	assert.equal(out.error?.message, "nope");
	assert.equal(calls.length, 1);
});

test("a text matcher that times out is not tried again, and is left alone for 30 s", async () => {
	clearTimeoutHolds();
	let at = 1_000;
	const now = () => at;
	const { calls, client } = fakeRpc([
		{ data: null, error: TIMEOUT },
		{ data: [{ t_sec: 4 }], error: null },
	]);
	const first = await rpcWithTimeoutHold(client, "search_tags", {}, { now });
	assert.equal(first.error?.code, "57014");
	assert.equal(calls.length, 1, "no second try");

	at += 29_000;
	const held = await rpcWithTimeoutHold(client, "search_tags", {}, { now });
	assert.equal(isHeld(held.error), true);
	assert.equal(calls.length, 1, "not sent while held");

	// Another function is not held by this one's timeout.
	const other = await rpcWithTimeoutHold(client, "search_moments", {}, { now });
	assert.deepEqual(other.data, [{ t_sec: 4 }]);

	at += 2_000;
	const { calls: later, client: laterClient } = fakeRpc([{ data: [], error: null }]);
	const after = await rpcWithTimeoutHold(laterClient, "search_tags", {}, { now });
	assert.equal(after.error, null);
	assert.equal(later.length, 1, "sent again once the hold is over");
	clearTimeoutHolds();
});

test("the text matchers hold after a timeout; the look-alike search is the store's and is tried once more", () => {
	const search = readFileSync(join(import.meta.dirname, "../lib/media/search/search.ts"), "utf8");
	for (const fn of ["search_moments", "search_text_regions", "search_tags", "search_file_coverage"]) {
		assert.ok(search.includes(`rpcWithTimeoutHold(ctx.supabase, "${fn}"`), fn);
	}
	assert.equal(search.includes("rpcWithTimeoutRetry"), false);
	// A pass that failed or was held is named in the answer, not dropped silently.
	assert.ok(search.includes("notSearched.push(label)"));
	// The look-alike windows are searched in the source store, not by a database function.
	const segments = readFileSync(join(import.meta.dirname, "../lib/source/vision/segments.ts"), "utf8");
	assert.equal(/\.rpc\(|rpcWithTimeoutRetry/.test(segments), false);
	const similar = readFileSync(join(import.meta.dirname, "../lib/media/search/similar.ts"), "utf8");
	assert.ok(similar.includes("if (!isStoreRetryable(e)) throw e;"), "find-similar tries the store once more");
});
