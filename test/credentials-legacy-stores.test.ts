/**
 * The three older credential stores (storage connections, link passwords, GPU
 * machine keys) now seal new values with lib/credentials/seal.ts, bound to
 * their row, and still read the older unbound `v1.` values.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isLegacyV1, sealLegacyV1 } from "../lib/credentials/legacy-v1";
import * as machine from "../lib/gpu/machine-connection";
import * as links from "../lib/share/links";
import * as storage from "../lib/storage/connections";

process.env.GHL_SHARED_SECRET = "test-secret";
process.env.PUBLIC_APP_URL = "https://app.test";
delete process.env.CREDENTIALS_KEY;
delete process.env.CREDENTIALS_KEY_PREVIOUS;

// The functions read the env when called, so setting it after the imports is enough.
describe("storage connections", () => {
	const aad = storage.storageCredentialsAad("user-1", "s3", "acct-1");
	it("round trips a v2 value bound to the row", () => {
		const ct = storage.encryptStoredCredentials({ secret: "s" }, aad);
		assert.match(ct, /^v2\./);
		assert.equal(isLegacyV1(ct), false);
		assert.deepEqual(storage.decryptStoredCredentials(ct, aad), { secret: "s" });
	});
	it("still reads an old v1 value", () => {
		const old = sealLegacyV1("storage-connection", JSON.stringify({ secret: "old" }), "test-secret");
		assert.ok(isLegacyV1(old));
		assert.deepEqual(storage.decryptStoredCredentials(old, aad), { secret: "old" });
		assert.deepEqual(storage.decryptStoredCredentials(storage.encryptStoredCredentials({ a: 1 })), { a: 1 });
	});
	it("a v2 value moved to another user's row does not open", () => {
		const ct = storage.encryptStoredCredentials({ secret: "s" }, aad);
		assert.throws(() => storage.decryptStoredCredentials(ct, storage.storageCredentialsAad("user-2", "s3", "acct-1")));
		assert.throws(() => storage.decryptStoredCredentials(ct));
	});
});

describe("link passwords", () => {
	const aad = links.linkPasswordAad("user-1", "https://www.dropbox.com/sh/abc");
	it("round trips a v2 value bound to the row", () => {
		const ct = links.encryptLinkPassword("hunter2", aad);
		assert.match(ct, /^v2\./);
		assert.equal(links.decryptLinkPassword(ct, aad), "hunter2");
	});
	it("still reads an old v1 value", () => {
		const old = sealLegacyV1("share-link-password", "old-pass", "test-secret");
		assert.equal(links.decryptLinkPassword(old, aad), "old-pass");
	});
	it("a v2 value moved to another user's row does not open", () => {
		const ct = links.encryptLinkPassword("hunter2", aad);
		assert.throws(() => links.decryptLinkPassword(ct, links.linkPasswordAad("user-2", "https://www.dropbox.com/sh/abc")));
	});
});

describe("GPU machine keys", () => {
	it("round trips a v2 value bound to the account", () => {
		const ct = machine.sealMachineKey("user-1", "lg_key");
		assert.match(ct, /^v2\./);
		assert.equal(machine.openMachineKey("user-1", ct), "lg_key");
	});
	it("still reads an old v1 value", () => {
		const old = machine.encryptMachineKey("lg_old");
		assert.ok(isLegacyV1(old));
		assert.equal(machine.openMachineKey("user-1", old), "lg_old");
	});
	it("a v2 value moved to another account does not open", () => {
		const ct = machine.sealMachineKey("user-1", "lg_key");
		assert.throws(() => machine.openMachineKey("user-2", ct));
	});
	it("a value sealed for one store does not open in another", () => {
		const ct = machine.sealMachineKey("user-1", "lg_key");
		assert.throws(() => links.decryptLinkPassword(ct, "user-1:gpu-machine"));
	});
});
