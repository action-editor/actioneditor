/**
 * The one encryption helper for stored credentials (lib/credentials/seal.ts): what it seals opens
 * only with the same purpose and the same row, a rotated key still opens what the old one sealed,
 * an install without CREDENTIALS_KEY falls back to GHL_SHARED_SECRET, and one with neither says so.
 *
 * Run: npx tsx test/credentials-seal.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CredentialsKeyMissing, CredentialsUnreadable, canSeal, open, seal, sealedWithCurrentKey } from "../lib/credentials/seal";

const KEY = { CREDENTIALS_KEY: "key-one" };

test("what is sealed opens again, and is not readable as stored", () => {
	const stored = seal("p", "user-1:heygen", "sk-live-abcdef123456", KEY);
	assert.match(stored, /^v2\.k[0-9a-f]{8}\.[A-Za-z0-9_-]+$/);
	assert.ok(!stored.includes("sk-live"));
	assert.ok(!stored.includes("key-one"));
	assert.equal(open("p", "user-1:heygen", stored, KEY), "sk-live-abcdef123456");
	// A fresh iv each time: the same value sealed twice is two different strings.
	assert.notEqual(seal("p", "user-1:heygen", "sk-live-abcdef123456", KEY), stored);
	assert.equal(open("p", "a", seal("p", "a", "", KEY), KEY), "");
	assert.equal(open("p", "a", seal("p", "a", "clé ✓", KEY), KEY), "clé ✓");
});

test("a value does not open for another row, another purpose, or once changed", () => {
	const stored = seal("provider-credentials", "user-1:heygen", "secret", KEY);
	assert.throws(() => open("provider-credentials", "user-2:heygen", stored, KEY), CredentialsUnreadable);
	assert.throws(() => open("provider-credentials", "user-1:higgsfield", stored, KEY), CredentialsUnreadable);
	assert.throws(() => open("storage", "user-1:heygen", stored, KEY), CredentialsUnreadable);
	const [v, kid, payload] = stored.split(".");
	const flipped = `${v}.${kid}.${payload.slice(0, -2)}${payload.endsWith("AA") ? "BB" : "AA"}`;
	assert.throws(() => open("provider-credentials", "user-1:heygen", flipped, KEY), CredentialsUnreadable);
	for (const junk of ["", "v2", "v1.abc", "v2.kid", `v2.${kid}.`, `v2.${kid}.AAAA`, "plain text"]) {
		assert.throws(() => open("provider-credentials", "user-1:heygen", junk, KEY), CredentialsUnreadable, junk);
	}
});

test("another key does not open it", () => {
	const stored = seal("p", "a", "secret", KEY);
	assert.throws(() => open("p", "a", stored, { CREDENTIALS_KEY: "key-two" }), CredentialsUnreadable);
});

test("rotation: the previous key still opens, the new key seals", () => {
	const old = seal("p", "a", "secret", { CREDENTIALS_KEY: "key-one" });
	const rotated = { CREDENTIALS_KEY: "key-two", CREDENTIALS_KEY_PREVIOUS: "key-one" };
	assert.equal(open("p", "a", old, rotated), "secret");
	assert.equal(sealedWithCurrentKey(old, rotated), false);
	const again = seal("p", "a", "secret", rotated);
	assert.equal(sealedWithCurrentKey(again, rotated), true);
	assert.notEqual(again.split(".")[1], old.split(".")[1]);
	// Once the previous key is dropped, the re-sealed value still opens and the old one does not.
	assert.equal(open("p", "a", again, { CREDENTIALS_KEY: "key-two" }), "secret");
	assert.throws(() => open("p", "a", old, { CREDENTIALS_KEY: "key-two" }), CredentialsUnreadable);
});

test("with no CREDENTIALS_KEY the key comes from GHL_SHARED_SECRET, under its own kid", () => {
	const fallback = { GHL_SHARED_SECRET: "shared" };
	assert.equal(canSeal(fallback), true);
	const stored = seal("p", "a", "secret", fallback);
	assert.ok(stored.startsWith("v2.ghl."));
	assert.equal(open("p", "a", stored, fallback), "secret");
	assert.throws(() => open("p", "a", stored, { GHL_SHARED_SECRET: "other" }), CredentialsUnreadable);
	// CREDENTIALS_KEY set later: the fallback rows still open, new ones use the new key.
	const later = { GHL_SHARED_SECRET: "shared", CREDENTIALS_KEY: "key-one" };
	assert.equal(open("p", "a", stored, later), "secret");
	assert.equal(sealedWithCurrentKey(stored, later), false);
	assert.ok(!seal("p", "a", "secret", later).startsWith("v2.ghl."));
	// The same text as both secrets is still two different keys.
	const same = { GHL_SHARED_SECRET: "x", CREDENTIALS_KEY: "x" };
	assert.throws(() => open("p", "a", seal("p", "a", "secret", { GHL_SHARED_SECRET: "x" }), { CREDENTIALS_KEY: "x" }), CredentialsUnreadable);
	assert.equal(open("p", "a", seal("p", "a", "secret", { GHL_SHARED_SECRET: "x" }), same), "secret");
});

test("with neither secret set, sealing and opening throw the typed error", () => {
	for (const env of [{}, { CREDENTIALS_KEY: "", GHL_SHARED_SECRET: "  " }, { CREDENTIALS_KEY_PREVIOUS: "" }]) {
		assert.equal(canSeal(env), false);
		assert.throws(() => seal("p", "a", "secret", env), CredentialsKeyMissing);
		assert.throws(() => open("p", "a", "v2.ghl.AAAA", env), CredentialsKeyMissing);
		assert.equal(sealedWithCurrentKey("v2.ghl.AAAA", env), false);
	}
});
