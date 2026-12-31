/**
 * The paid API's documents (/openapi.json, /llms.txt, /.well-known/x402) are made once per server and kept.
 * On Cloudflare's runtime a request cannot use an answer that another request made: only the first reader of
 * each server got them, and everybody after a 500 (seen live 2026-12-30: 4 of 15 reads).
 *
 * Nor can it wait for something that another request began and did not end. The payment library asked its payment
 * service once, for all: when a document was read first, its answer was sent before the service had said a word, and
 * every paid route of that server answered 500 from then on (seen live the same day). Our patch of the library
 * (patches/) has each request start it that finds it not started.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

// Keys that sign: without them the library does not get as far as asking.
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
Object.assign(process.env, {
	EVM_PAYEE_ADDRESS: `0x${"2".repeat(40)}`,
	CDP_API_KEY_ID: "11111111-1111-4111-8111-111111111111",
	CDP_API_KEY_SECRET: Buffer.concat([
		privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32),
		publicKey.export({ format: "der", type: "spki" }).subarray(-32),
	]).toString("base64"),
});

/** The questions to the payment service, and what it answers. */
let asked = 0;
let answer: () => Promise<Response> = () => assert.fail("nothing asks the payment service yet");
globalThis.fetch = (async (input: RequestInfo | URL) => {
	assert.match(String(input), /^https:\/\/api\.cdp\.coinbase\.com\/platform\/v2\/x402\/supported$/);
	asked += 1;
	return answer();
}) as typeof fetch;

test("a shop that one request began to start and did not end is started by the next one", async () => {
	const shop = await import("../integrations/agentcash/routes/agent");
	const get = (path: string) => shop.GET(new Request(`https://shop.example/api/agent/${path}`));
	assert.equal((await get("llms.txt")).status, 200, "a document waits for no payment service");
	// This one's request ends while the payment service is thinking.
	answer = () => new Promise(() => {});
	void get("health");
	for (let n = 0; n < 500 && !asked; n++) await sleep(10);
	answer = async () => Response.json({ kinds: [], extensions: [], signers: {} });
	assert.equal((await get("health")).status, 200);
	assert.equal(asked, 2);

	// From then on nobody starts it again. The library is asked itself: the shop keeps this answer.
	const { nextHandlers } = await import("@agentcash/router/next");
	const { router } = await import("../integrations/agentcash/router");
	const res = await nextHandlers(router).GET(new Request("https://shop.example/api/agent/health"));
	assert.deepEqual([res.status, asked], [200, 2]);
});

test("an error is not kept: the next reader gets an answer", async (t) => {
	const shop = await import("../integrations/agentcash/routes/agent");
	const get = () => shop.GET(new Request("https://shop.example/api/agent/openapi.json"));
	const json = t.mock.method(Response, "json", () => {
		throw new Error("made up");
	});
	const first = await get();
	assert.deepEqual([first.status, first.headers.get("cache-control")], [500, null]);
	json.mock.restore();
	assert.equal((await get()).status, 200);
});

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
