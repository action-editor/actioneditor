/**
 * The paid API's documents (/openapi.json, /llms.txt, /.well-known/x402) are made once per server and kept.
 * On Cloudflare's runtime a request cannot use an answer that another request made: only the first reader of
 * each server got them, and everybody after a 500 (seen live 2026-12-30: 4 of 15 reads).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

test("a document that was made for one reader is given to the next one as text", async (t) => {
	const shop = await import("../integrations/agentcash/routes/agent");
	for (const path of ["llms.txt", "openapi.json", ".well-known/x402", "health"]) {
		const get = () => shop.GET(new Request(`https://shop.example/api/agent/${path}`));
		const made = await get();
		const first = [made.status, made.headers.get("content-type"), await made.text()];
		assert.equal(first[0], 200, path);
		// Cloudflare's runtime refuses this for an answer another request made.
		const clone = t.mock.method(Response.prototype, "clone", () => assert.fail("the answer of another request is used"));
		for (let n = 0; n < 2; n++) {
			const res = await get();
			assert.deepEqual([res.status, res.headers.get("content-type"), await res.text()], first, path);
			assert.equal(res.headers.get("cache-control"), "public, s-maxage=300, stale-while-revalidate=3600", path);
		}
		clone.mock.restore();
	}
});
