import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	checkSetupToken,
	clientAddress,
	MIN_SETUP_TOKEN_LENGTH,
	resetSetupTokenAttempts,
	SETUP_ATTEMPT_LIMIT,
	SETUP_ATTEMPT_WINDOW_MS,
} from "../lib/setup/setup-token";

const GOOD = "a".repeat(64);
// The address as each platform's edge writes it (lib/util/client-ip.ts): Cloudflare's own
// header, and the hop the nearest proxy appended (what a plain Node server reads).
const req = (token?: string, ip = "203.0.113.5") =>
	new Request("https://x.test/api/setup/database", {
		headers: {
			...(token === undefined ? {} : { "x-setup-token": token }),
			"cf-connecting-ip": ip,
			"x-forwarded-for": `198.18.0.1, ${ip}`,
		},
	});

test("the right token of 32+ characters passes", () => {
	resetSetupTokenAttempts();
	assert.equal(checkSetupToken(req(GOOD), { SETUP_TOKEN: GOOD }), null);
	assert.equal(MIN_SETUP_TOKEN_LENGTH, 32);
});

test("a caller without the token cannot tell whether one is set", () => {
	resetSetupTokenAttempts();
	const none = checkSetupToken(req(), {});
	const noneSet = checkSetupToken(req(), { SETUP_TOKEN: GOOD });
	const wrongUnset = checkSetupToken(req("guess"), {});
	const wrongSet = checkSetupToken(req("guess"), { SETUP_TOKEN: GOOD });
	const short = checkSetupToken(req("guess"), { SETUP_TOKEN: "short" });
	for (const r of [none, noneSet, wrongUnset, wrongSet, short]) {
		assert.deepEqual(r, none);
		assert.equal(r?.status, 401);
		assert.equal(r?.body.code, "wrong_setup_token");
	}
	assert.ok(!JSON.stringify(none).includes("no_setup_token"));
});

test("a configured token that is too short counts as not set; its holder is told plainly", () => {
	resetSetupTokenAttempts();
	const short = "b".repeat(MIN_SETUP_TOKEN_LENGTH - 1);
	const r = checkSetupToken(req(short), { SETUP_TOKEN: short });
	assert.equal(r?.status, 503);
	assert.equal(r?.body.code, "short_setup_token");
	assert.match(r?.body.error ?? "", /shorter than 32/);
	assert.equal(checkSetupToken(req("c".repeat(32)), { SETUP_TOKEN: "c".repeat(32) }), null);
});

test("wrong tokens are limited per address, for a window", () => {
	resetSetupTokenAttempts();
	const env = { SETUP_TOKEN: GOOD };
	const t0 = 1_000_000;
	for (let i = 0; i < SETUP_ATTEMPT_LIMIT; i++) assert.equal(checkSetupToken(req("nope"), env, t0 + i)?.status, 401);
	assert.equal(checkSetupToken(req("nope"), env, t0 + 100)?.status, 429);
	// Even the right token waits: the address is out of tries.
	assert.equal(checkSetupToken(req(GOOD), env, t0 + 100)?.status, 429);
	// Another address is not affected.
	assert.equal(checkSetupToken(req(GOOD, "198.51.100.7"), env, t0 + 100), null);
	// After the window, tries again.
	assert.equal(checkSetupToken(req(GOOD), env, t0 + SETUP_ATTEMPT_WINDOW_MS + 10), null);
});

test("the right token does not spend tries", () => {
	resetSetupTokenAttempts();
	const env = { SETUP_TOKEN: GOOD };
	for (let i = 0; i < SETUP_ATTEMPT_LIMIT * 3; i++) assert.equal(checkSetupToken(req(GOOD), env, 5_000 + i), null);
});

test("client address: the header the platform writes, never the caller's first forwarded hop", () => {
	const both = new Request("https://x.test", { headers: { "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2" } });
	assert.equal(clientAddress(both, "workers", {}), "1.1.1.1");
	// Vercel passes cf-connecting-ip through as sent: not read there.
	assert.equal(clientAddress(both, "vercel", {}), "2.2.2.2");
	const chain = new Request("https://x.test", { headers: { "x-forwarded-for": "2.2.2.2, 3.3.3.3" } });
	// Behind a proxy: the hop the nearest proxy appended, not what the caller wrote first.
	assert.equal(clientAddress(chain, "other", {}), "3.3.3.3");
	assert.equal(clientAddress(new Request("https://x.test"), "other", {}), "unknown");
});

test("both setup routes use the shared check and no longer say whether a token is set", () => {
	for (const file of ["src/routes/api/setup/database.ts", "src/routes/api/setup/assets.ts"]) {
		const src = readFileSync(join(import.meta.dirname, "..", file), "utf8");
		assert.match(src, /checkSetupAccess\(request\)/, file);
		assert.ok(!src.includes("no_setup_token"), `${file}: no no_setup_token answer`);
		assert.ok(!/process\.env\.SETUP_TOKEN/.test(src), `${file}: reads the token only through the check`);
	}
	// The token header still goes through the counted check (lib/admin/session.ts).
	assert.match(readFileSync(join(import.meta.dirname, "../lib/admin/session.ts"), "utf8"), /checkSetupToken\(request\)/);
	assert.ok(!readFileSync(join(import.meta.dirname, "../src/screens/install-setup.tsx"), "utf8").includes("no_setup_token"));
});
