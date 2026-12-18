import assert from "node:assert/strict";
import { test } from "node:test";
import {
	mintObsPlayerToken,
	mintObsPlayerUrl,
	verifyObsPlayerToken,
} from "../lib/livestream/obs-player-auth";

test("obs-player token mint/verify is purpose-locked", () => {
	process.env.WORKER_TOKEN_SECRET = process.env.WORKER_TOKEN_SECRET || "test-obs-secret";
	const { token, claims } = mintObsPlayerToken({
		userId: "user_1",
		playlistId: "pl_1",
	});
	assert.equal(claims.purpose, "obs-player");
	assert.equal(claims.userId, "user_1");
	assert.equal(claims.playlistId, "pl_1");
	assert.ok(claims.exp > Date.now());
	const verified = verifyObsPlayerToken(token);
	assert.ok(verified);
	assert.equal(verified.playlistId, "pl_1");
	assert.equal(verifyObsPlayerToken("nope"), null);
	assert.equal(verifyObsPlayerToken(`${token}x`), null);
});

test("authorize URL keeps token on the query string", () => {
	process.env.WORKER_TOKEN_SECRET = process.env.WORKER_TOKEN_SECRET || "test-obs-secret";
	const minted = mintObsPlayerUrl({
		appBaseUrl: "https://example.com/",
		userId: "user_1",
		playlistId: "pl_1",
	});
	assert.match(minted.url, /^https:\/\/example\.com\/live\/obs\/authorize\?token=/);
	assert.ok(minted.expiresAt);
});
