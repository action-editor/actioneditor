import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { anonClientIp, readBodyCapped, readJsonCapped, WindowLimiter } from "../lib/guest/anon-limits";

describe("anonClientIp", () => {
	it("uses lib/util/client-ip.ts and never trusts the leftmost forwarded hop", () => {
		const prev = { VERCEL: process.env.VERCEL, CLIENT_IP_HEADER: process.env.CLIENT_IP_HEADER };
		delete process.env.VERCEL;
		delete process.env.CLIENT_IP_HEADER;
		try {
			assert.equal(anonClientIp(new Headers({ "x-forwarded-for": "6.6.6.6, 3.3.3.3" })), "3.3.3.3");
			assert.equal(anonClientIp(new Headers()), "unknown");
		} finally {
			if (prev.VERCEL !== undefined) process.env.VERCEL = prev.VERCEL;
			if (prev.CLIENT_IP_HEADER !== undefined) process.env.CLIENT_IP_HEADER = prev.CLIENT_IP_HEADER;
		}
	});
});

describe("WindowLimiter", () => {
	it("limits a key within the window and frees it after", () => {
		const l = new WindowLimiter(2, 1000);
		assert.equal(l.limited("a", 0), false);
		assert.equal(l.limited("a", 1), false);
		assert.equal(l.limited("a", 2), true);
		assert.equal(l.limited("a", 2000), false);
	});

	it("evicts the least recently used key, not the whole table", () => {
		const l = new WindowLimiter(1, 60_000, 3);
		l.limited("victim", 0);
		assert.equal(l.limited("victim", 1), true);
		// Flooding new keys cannot reset a busy key's count once it is recently used.
		for (let i = 0; i < 2; i++) l.limited(`flood${i}`, 2);
		assert.equal(l.limited("victim", 3), true);
	});
});

describe("readBodyCapped", () => {
	it("reads a small body and refuses a large one", async () => {
		const small = new Request("https://x/", { method: "POST", body: '{"a":1}' });
		assert.equal(await readBodyCapped(small, 100), '{"a":1}');
		const big = new Request("https://x/", { method: "POST", body: "x".repeat(5000) });
		assert.equal(await readBodyCapped(big, 100), null);
		const json = await readJsonCapped(new Request("https://x/", { method: "POST", body: "nope" }), 100);
		assert.deepEqual(json, { ok: false, reason: "invalid" });
	});
});

describe("the anonymous routes use the limits", () => {
	for (const file of [
		"app/api/guest/events/route.ts",
		"app/api/browser-ai/crash-report/route.ts",
		"app/api/browser-ai/telemetry/route.ts",
	]) {
		it(file, () => {
			const src = readFileSync(file, "utf8");
			assert.match(src, /anonClientIp\(request\.headers\)/);
			assert.match(src, /readJsonCapped\(request, MAX_BODY_BYTES\)/);
			assert.doesNotMatch(src, /request\.json\(\)/);
		});
	}
});
