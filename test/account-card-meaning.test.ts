/**
 * Card meaning vectors on an install with no search store: where they are
 * kept (lib/source/store/records-hooks.ts cardMeaningPlace), the key a
 * browser files an account file's vectors under and the hits it may send to
 * be placed (lib/cards/meaning.ts), and the setup page's test of an
 * install's own turbopuffer key (integrations/turbopuffer).
 *
 *   pnpm exec tsx --test test/account-card-meaning.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkTurbopufferSetup } from "../integrations/turbopuffer";
import { accountMeaningKey, BROWSER_MEANING_HITS_MAX, readAccountMeaningKey, readBrowserMeaningHits } from "../lib/cards/meaning";
import { cardMeaningOwner } from "../lib/source/store/card-vectors-own";
import { cardMeaningPlace, sourceCardVectorsOn } from "../lib/source/store/records-hooks";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("vectors go to the store with a key, to the browser without one, nowhere when the switch is off", () => {
	const on = { SOURCE_CARD_VECTORS: "1", SOURCE_STORE_WRITE: "1" };
	assert.equal(cardMeaningPlace({ ...on, TURBOPUFFER_API_KEY: "k" }), "store");
	assert.equal(cardMeaningPlace(on), "browser");
	assert.equal(cardMeaningPlace({ ...on, TURBOPUFFER_API_KEY: "  " }), "browser");
	assert.equal(cardMeaningPlace({ SOURCE_STORE_WRITE: "1", TURBOPUFFER_API_KEY: "k" }), "off");
	assert.equal(cardMeaningPlace({ ...on, SOURCE_CARD_VECTORS: "0" }), "off");
	// The store's own switch says the same as before.
	assert.equal(sourceCardVectorsOn({ ...on, TURBOPUFFER_API_KEY: "k" }), true);
	assert.equal(sourceCardVectorsOn(on), false);
});

test("an account's owner name is steady, its own, and not its id", () => {
	const a = cardMeaningOwner("11111111-1111-4111-8111-111111111111");
	assert.equal(a, cardMeaningOwner("11111111-1111-4111-8111-111111111111"));
	assert.notEqual(a, cardMeaningOwner("22222222-2222-4222-8222-222222222222"));
	assert.match(a, /^[0-9a-f]{24}$/);
	assert.ok(!a.includes("1111"));
});

test("an account file's key reads back, whatever its file id holds", () => {
	const owner = cardMeaningOwner("u");
	for (const file of [
		{ provider: "HighLevel", fileId: "6aebcf4434f579147392c7ab" },
		{ provider: "GoogleDrive", fileId: "folder:a/b:c d.mp4" },
	]) {
		assert.deepEqual(readAccountMeaningKey(accountMeaningKey(owner, file)), { owner, ...file });
	}
	// A file on This computer, or anything else, is not one.
	assert.equal(readAccountMeaningKey("local_123"), null);
	assert.equal(readAccountMeaningKey("acct:nothex:HighLevel:x"), null);
	// Another account's key never reads as this one's.
	assert.notEqual(readAccountMeaningKey(accountMeaningKey(cardMeaningOwner("other"), { provider: "HighLevel", fileId: "x" }))?.owner, owner);
});

test("hits a tab sends are checked one by one", () => {
	const good = { provider: "HighLevel", fileId: "f1", t0: 1, t1: 4.5, score: 0.42, snippet: "  lunch   with a friend " };
	assert.deepEqual(readBrowserMeaningHits([good]), [{ ...good, snippet: "lunch with a friend" }]);
	assert.deepEqual(readBrowserMeaningHits("nope"), []);
	for (const bad of [
		{ ...good, provider: "" },
		{ ...good, provider: "Local" },
		{ ...good, fileId: 7 },
		{ ...good, t0: -1 },
		{ ...good, t1: 0.5 },
		{ ...good, score: 3 },
		{ ...good, score: "NaN" },
		null,
	]) {
		assert.deepEqual(readBrowserMeaningHits([bad]), [], JSON.stringify(bad));
	}
	assert.equal(readBrowserMeaningHits(Array.from({ length: 500 }, () => good)).length, BROWSER_MEANING_HITS_MAX);
	assert.equal(readBrowserMeaningHits([{ ...good, snippet: "x".repeat(900) }])[0].snippet.length, 240);
});

test("the test button asks turbopuffer in the install's region and never echoes the key", async () => {
	const asked: Array<{ url: string; auth: string }> = [];
	const answer = (status: number) =>
		(async (url: string | URL | Request, init?: RequestInit) => {
			asked.push({ url: String(url), auth: String((init?.headers as Record<string, string>)?.Authorization) });
			return new Response("{}", { status });
		}) as typeof fetch;
	assert.deepEqual(await checkTurbopufferSetup({ env: {} }), { ok: false, code: "turbopufferNotSet", detail: "TURBOPUFFER_API_KEY is not set." });
	const ok = await checkTurbopufferSetup({ env: { TURBOPUFFER_API_KEY: "secret-key" }, fetch: answer(200) });
	assert.equal(ok.ok, true);
	assert.equal(asked[0].url, "https://aws-us-east-1.turbopuffer.com/v1/namespaces?page_size=1");
	assert.equal(asked[0].auth, "Bearer secret-key");
	const refused = await checkTurbopufferSetup({ env: { TURBOPUFFER_API_KEY: "secret-key", TURBOPUFFER_REGION: "gcp-us-central1" }, fetch: answer(401) });
	assert.equal(refused.ok, false);
	assert.equal(refused.code, "turbopufferRefused");
	assert.ok(asked[1].url.startsWith("https://gcp-us-central1.turbopuffer.com/"));
	for (const out of [ok, refused]) assert.ok(!JSON.stringify(out).includes("secret-key"));
	// A region that is not a host name part never gets the key.
	const before = asked.length;
	const bad = await checkTurbopufferSetup({ env: { TURBOPUFFER_API_KEY: "secret-key", TURBOPUFFER_REGION: "evil.example/x" }, fetch: answer(200) });
	assert.equal(bad.code, "turbopufferBadRegion");
	assert.equal(asked.length, before);
});

test("with no store the routes hand the work to the browser, and the browser never sends a vector", () => {
	const vectors = read("app/api/cards/vectors/route.ts");
	assert.match(vectors, /keep: "browser", owner: cardMeaningOwner\(userId\)/);
	// The file is checked before the owner name is given.
	assert.ok(vectors.indexOf("assertFileReachable") < vectors.indexOf('keep: "browser"'));
	const search = read("app/api/cards/search/route.ts");
	assert.match(search, /readBrowserMeaningHits\(body\.hits\)/);
	assert.match(search, /placeHits\(picked, await recentReachableKeys\(supabase, userId, within\)\)/);
	const client = read("packages/actioneditor-editor/services/account-meaning-search.ts");
	assert.match(client, /ask\(\{ words, hits, \.\.\.\(possible \? \{ possible: true \} : \{\}\), \.\.\.withinBody\(within\) \}, signal\)/);
	const kept = read("packages/actioneditor-editor/services/account-card-meaning.ts");
	// No vector is posted to the site. The one POST asks for, or confirms, an upload address in the person's own folder
	// (lib/cards/vector-copies.ts); the copy itself goes straight to their storage.
	assert.equal(kept.match(/method: "POST"/g)?.length, 1);
	const call = kept.slice(kept.indexOf("async function copyCall"), kept.indexOf("interface CopyListing"));
	assert.match(call, /fetch\("\/api\/cards\/vectors\/copy"/);
	// What it is called with: an action, and on confirm the ticket and a count. Never the copy.
	assert.deepEqual(kept.match(/copyCall\(file, \{[^}]*\}/g), ['copyCall(file, { action: "offer" }', 'copyCall(file, { action: "confirm", ticket: offer.ticket, cards: copy.rows.length }']);
	assert.match(kept, /sendDirectUpload\(offer as unknown as DirectUploadAddress, new Blob\(\[JSON\.stringify\(copy\)\]/);
	assert.doesNotMatch(read("app/api/cards/vectors/copy/route.ts"), /body\.copy/);
	// One search path for the search box and the Director.
	assert.match(read("packages/actioneditor-editor/editor/SourceSearch.tsx"), /searchAccountCardsByMeaning/);
	assert.match(read("lib/ai-director/run-mcp-tool.ts"), /searchAccountCardsByMeaning/);
});
