/** Connect links for a person's own Upload-Post or HighLevel (lib/posting/connect-link.ts). */
import assert from "node:assert/strict";
import test from "node:test";

process.env.GHL_SHARED_SECRET ||= "test-secret-for-connect-links";

test("a connect link names one connection and cannot be forged or edited", async () => {
	const { connectLinkToken, connectLinkUrl, readConnectLinkToken } = await import("../lib/posting/connect-link");
	const token = connectLinkToken({ v: 1, k: "publisher", u: "user-1", c: "conn-1" });
	assert.deepEqual(readConnectLinkToken(token), { v: 1, k: "publisher", u: "user-1", c: "conn-1" });
	assert.deepEqual(readConnectLinkToken(encodeURIComponent(token)), { v: 1, k: "publisher", u: "user-1", c: "conn-1" });

	const [payload, sig] = token.split(".");
	const swapped = Buffer.from(JSON.stringify({ v: 1, k: "publisher", u: "user-2", c: "conn-1" })).toString("base64url");
	assert.equal(readConnectLinkToken(`${swapped}.${sig}`), null, "another user's id with this signature is refused");
	assert.equal(readConnectLinkToken(`${payload}.x${sig}`), null);
	assert.equal(readConnectLinkToken("user-1"), null, "a bare user id is not a link");
	assert.equal(readConnectLinkToken(connectLinkToken({ v: 1, k: "highlevel", u: "user-1", l: "" } as never)), null);

	assert.match(connectLinkUrl(token, "https://www.actioneditor.com"), /^https:\/\/www\.actioneditor\.com\/connect\/own\//);
});
