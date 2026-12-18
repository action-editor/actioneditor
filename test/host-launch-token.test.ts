import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { test } from "node:test";
import {
	decodeLaunchTokenUnverified,
	isEd25519PublicKey,
	LAUNCH_TOKEN_CLOCK_SKEW_SEC,
	type LaunchTokenPayload,
	verifyLaunchToken,
} from "../integrations/hosts/launch-token";

const AUD = "https://www.actioneditor.com";
const SITE = "https://blog.example.com";
const NOW = Math.floor(Date.parse("2026-11-17T12:00:00Z") / 1000);

function keyPair() {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	// The raw 32-byte key, base64 — what sodium_crypto_sign_publickey + base64_encode give.
	const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
	return { privateKey, publicB64: raw.toString("base64") };
}

function payload(over: Partial<LaunchTokenPayload> = {}): LaunchTokenPayload {
	return {
		app: "wordpress",
		iss: "site-1",
		url: SITE,
		sub: "42",
		role: "editor",
		caps: ["actioneditor_use", "actioneditor_use_cloud"],
		tier: "site",
		aud: AUD,
		iat: NOW - 5,
		exp: NOW + 115,
		jti: randomBytes(18).toString("base64url"),
		...over,
	};
}

/** Same construction as the PHP snippet: sign the ASCII of the base64url body. */
function mint(privateKey: KeyObject, p: unknown): string {
	const body = Buffer.from(JSON.stringify(p)).toString("base64url");
	const sig = sign(null, Buffer.from(body, "ascii"), privateKey).toString("base64url");
	return `${body}.${sig}`;
}

test("a well-formed token verifies and decodes", () => {
	const k = keyPair();
	const p = payload();
	const token = mint(k.privateKey, p);
	const res = verifyLaunchToken(token, { publicKey: k.publicB64, audience: AUD, hostAppId: "wordpress", externalId: SITE, nowSec: NOW });
	assert.deepEqual(res, { ok: true, payload: p });
	assert.equal(decodeLaunchTokenUnverified(token)?.iss, "site-1");
	assert.equal(isEd25519PublicKey(k.publicB64), true);
	assert.equal(isEd25519PublicKey("AAAA"), false);
	// url-safe base64 of the public key is accepted too.
	const urlSafe = Buffer.from(k.publicB64, "base64").toString("base64url");
	assert.equal(verifyLaunchToken(token, { publicKey: urlSafe, audience: [AUD], hostAppId: "wordpress", externalId: SITE, nowSec: NOW }).ok, true);
});

test("forged: another key, edited payload, swapped signature", () => {
	const k = keyPair();
	const attacker = keyPair();
	const token = mint(attacker.privateKey, payload());
	assert.deepEqual(verifyLaunchToken(token, { publicKey: k.publicB64, audience: AUD, hostAppId: "wordpress", externalId: SITE, nowSec: NOW }), {
		ok: false,
		error: "bad_signature",
	});

	const good = mint(k.privateKey, payload({ tier: "free" }));
	const [, sig] = good.split(".");
	const elevated = `${Buffer.from(JSON.stringify(payload({ tier: "own" }))).toString("base64url")}.${sig}`;
	assert.equal(verifyLaunchToken(elevated, { publicKey: k.publicB64, audience: AUD, hostAppId: "wordpress", externalId: SITE, nowSec: NOW }).ok, false);

	const truncated = `${good.split(".")[0]}.${Buffer.alloc(10).toString("base64url")}`;
	assert.deepEqual(verifyLaunchToken(truncated, { publicKey: k.publicB64, audience: AUD, hostAppId: "wordpress", externalId: SITE, nowSec: NOW }), {
		ok: false,
		error: "bad_signature",
	});
});

test("expired, not yet valid, too long-lived", () => {
	const k = keyPair();
	const v = (p: LaunchTokenPayload) =>
		verifyLaunchToken(mint(k.privateKey, p), { publicKey: k.publicB64, audience: AUD, hostAppId: "wordpress", externalId: SITE, nowSec: NOW });
	assert.deepEqual(v(payload({ iat: NOW - 200, exp: NOW - LAUNCH_TOKEN_CLOCK_SKEW_SEC - 1 })), {
		ok: false,
		error: "expired",
	});
	assert.deepEqual(v(payload({ iat: NOW + 600, exp: NOW + 700 })), { ok: false, error: "not_yet_valid" });
	assert.deepEqual(v(payload({ iat: NOW, exp: NOW + 301 })), { ok: false, error: "lifetime_too_long" });
	assert.deepEqual(v(payload({ iat: NOW, exp: NOW })), { ok: false, error: "bad_claims" });
	// Within the skew either side is fine.
	assert.equal(v(payload({ iat: NOW + 30, exp: NOW + 120 })).ok, true);
});

test("wrong audience", () => {
	const k = keyPair();
	const token = mint(k.privateKey, payload({ aud: "https://evil.example" }));
	assert.deepEqual(verifyLaunchToken(token, { publicKey: k.publicB64, audience: AUD, hostAppId: "wordpress", externalId: SITE, nowSec: NOW }), {
		ok: false,
		error: "wrong_audience",
	});
});

test("malformed tokens and bad claims", () => {
	const k = keyPair();
	const opts = { publicKey: k.publicB64, audience: AUD, hostAppId: "wordpress", externalId: SITE, nowSec: NOW };
	for (const t of ["", "abc", "a.b.c", "!!!.???", 42, null, `${"a".repeat(5000)}.b`]) {
		assert.deepEqual(verifyLaunchToken(t, opts), { ok: false, error: "malformed" });
	}
	assert.equal(verifyLaunchToken(mint(k.privateKey, payload({ tier: "admin" as "free" })), opts).ok, false);
	// Any host's user id is printable ASCII without spaces, 1–128 chars (WordPress sends digits).
	assert.equal(verifyLaunchToken(mint(k.privateKey, payload({ sub: "usr_x1" })), opts).ok, true);
	assert.equal(verifyLaunchToken(mint(k.privateKey, payload({ sub: "x 1" })), opts).ok, false);
	assert.equal(verifyLaunchToken(mint(k.privateKey, payload({ sub: "" })), opts).ok, false);
	assert.equal(verifyLaunchToken(mint(k.privateKey, payload({ sub: "a".repeat(129) })), opts).ok, false);
	// The token names its host app, and it must be the connection's.
	assert.deepEqual(verifyLaunchToken(mint(k.privateKey, payload({ app: "framer" })), opts), { ok: false, error: "wrong_app" });
	assert.equal(verifyLaunchToken(mint(k.privateKey, payload({ jti: "short" })), opts).ok, false);
	assert.equal(verifyLaunchToken(mint(k.privateKey, [1, 2]), opts).ok, false);
	assert.equal(decodeLaunchTokenUnverified(mint(k.privateKey, { iss: "x" })), null);
	assert.deepEqual(verifyLaunchToken(mint(k.privateKey, payload()), { ...opts, publicKey: "bm90IGEga2V5" }), {
		ok: false,
		error: "bad_public_key",
	});
});

test("the url claim is required and must name the connected site", () => {
	const k = keyPair();
	const opts = { publicKey: k.publicB64, audience: AUD, hostAppId: "wordpress", externalId: SITE, nowSec: NOW };
	// Another spelling of the same address is the same site.
	for (const url of ["https://blog.example.com/", "https://Blog.Example.com", "https://blog.example.com:443"]) {
		assert.equal(verifyLaunchToken(mint(k.privateKey, payload({ url })), opts).ok, true, url);
	}
	// A clone of the database on another address keeps signing with the key: refused.
	for (const url of ["https://staging.blog.example.com", "https://blog.example.com/blog2", "http://blog.example.com", "nope"]) {
		assert.deepEqual(verifyLaunchToken(mint(k.privateKey, payload({ url })), opts), { ok: false, error: "wrong_site_url" }, url);
	}
	// Missing: not a token of this format at all.
	const { url: _drop, ...noUrl } = payload();
	assert.deepEqual(verifyLaunchToken(mint(k.privateKey, noUrl), opts), { ok: false, error: "bad_claims" });
	assert.equal(decodeLaunchTokenUnverified(mint(k.privateKey, noUrl)), null);
	assert.equal(verifyLaunchToken(mint(k.privateKey, payload({ url: "x".repeat(501) })), opts).ok, false);
});
