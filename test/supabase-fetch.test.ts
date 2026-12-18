/**
 * Server-side Supabase calls carry a deadline (REST and Auth, not Storage),
 * and a failed-fetch error object is printed with its fields.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fetchWithSupabaseDeadline, supabaseDeadlineFor, supabaseErrorMessage } from "../lib/supabase/fetch";

test("REST and Auth calls get a deadline, Storage does not", () => {
	assert.equal(supabaseDeadlineFor("https://x.supabase.co/rest/v1/users?select=id"), 90_000);
	assert.equal(supabaseDeadlineFor("https://x.supabase.co/auth/v1/admin/users", 5_000), 5_000);
	assert.equal(supabaseDeadlineFor("https://x.supabase.co/storage/v1/object/media/a.mp4"), null);
});

test("the wrapped fetch adds an abort signal to REST calls and leaves Storage alone", async () => {
	const seen: { url: string; signal: AbortSignal | null | undefined }[] = [];
	const wrapped = fetchWithSupabaseDeadline({
		baseFetch: async (input, init) => {
			seen.push({ url: String(input), signal: init?.signal });
			return new Response("ok");
		},
		restTimeoutMs: 50,
	});
	await wrapped("https://x.supabase.co/rest/v1/users");
	await wrapped("https://x.supabase.co/storage/v1/object/media/a.mp4");
	assert.ok(seen[0].signal instanceof AbortSignal);
	assert.equal(seen[1].signal, undefined);
});

test("a caller's own signal is kept alongside the deadline", async () => {
	const own = new AbortController();
	let got: AbortSignal | null | undefined;
	const wrapped = fetchWithSupabaseDeadline({
		baseFetch: async (_input, init) => {
			got = init?.signal;
			return new Response("ok");
		},
	});
	await wrapped("https://x.supabase.co/rest/v1/users", { signal: own.signal });
	assert.ok(got);
	assert.equal(got?.aborted, false);
	own.abort();
	assert.equal(got?.aborted, true);
});

test("supabaseErrorMessage reads a plain error object instead of printing [object Object]", () => {
	assert.equal(supabaseErrorMessage(new Error("boom")), "boom");
	assert.equal(
		supabaseErrorMessage({ message: "TypeError: fetch failed", details: "", hint: "", code: "" }),
		"TypeError: fetch failed",
	);
	assert.equal(supabaseErrorMessage({ message: "dup", code: "23505", details: "Key exists" }), "dup | 23505 | Key exists");
	assert.equal(supabaseErrorMessage({}), "[object Object]");
	assert.equal(supabaseErrorMessage("plain"), "plain");
});
