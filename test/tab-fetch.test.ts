/**
 * A feed or page read by the open tab (lib/rss/tab-fetch.ts): the desktop app
 * first, then a plain fetch, and what a Free account is told when neither
 * could (lib/rss/poll.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { freeFetchError } from "../lib/rss/poll";
import { TAB_CANNOT_READ, fetchPublicInTab, isBlockedTabHost, sameAsHeld, tabFetchTarget } from "../lib/rss/tab-fetch";

const FEED = "<rss><channel><title>t</title></channel></rss>";

function answering(body: string, init: ResponseInit & { url?: string } = {}): { calls: Array<{ url: string; init: RequestInit }>; fetchImpl: typeof fetch } {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fetchImpl = (async (url: string, reqInit: RequestInit) => {
		calls.push({ url, init: reqInit });
		const res = new Response(body, init);
		Object.defineProperty(res, "url", { value: init.url ?? url });
		return res;
	}) as unknown as typeof fetch;
	return { calls, fetchImpl };
}

const corsRefusal = (async () => {
	throw new TypeError("Failed to fetch");
}) as unknown as typeof fetch;

test("local and private hosts are refused before anything is sent", () => {
	for (const host of ["localhost", "a.localhost", "printer.local", "127.0.0.1", "10.1.2.3", "192.168.1.1", "172.16.0.1", "169.254.169.254", "[::1]", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "metadata.google.internal", ""]) {
		assert.equal(isBlockedTabHost(host), true, host);
	}
	for (const host of ["example.com", "172.32.0.1", "8.8.8.8", "feeds.example.org", "2606:4700::1111"]) {
		assert.equal(isBlockedTabHost(host), false, host);
	}
	assert.deepEqual(tabFetchTarget("ftp://example.com/x"), { error: "Feed URL must be http or https" });
	assert.deepEqual(tabFetchTarget("https://u:p@example.com/x"), { error: "A URL with a user name or password is not allowed" });
	assert.deepEqual(tabFetchTarget("not a url"), { error: "Not a valid URL" });
	assert.ok("url" in tabFetchTarget("https://example.com/feed.xml"));
});

test("a refused address reaches neither way", async () => {
	let asked = 0;
	const r = await fetchPublicInTab("http://127.0.0.1/feed", {}, {
		desktop: async () => {
			asked++;
			return { ok: true, body: FEED };
		},
		fetchImpl: answering(FEED).fetchImpl,
	});
	assert.equal(r.ok, false);
	assert.equal(r.error, "That host is not allowed");
	assert.equal(asked, 0);
});

test("the desktop app answers first and the page sends nothing", async () => {
	const direct = answering(FEED);
	const r = await fetchPublicInTab("https://example.com/feed", { etag: "\"a\"" }, {
		desktop: async (url, held) => {
			assert.equal(url, "https://example.com/feed");
			assert.deepEqual(held, { etag: "\"a\"", lastModified: null });
			return { ok: true, status: 200, body: FEED };
		},
		fetchImpl: direct.fetchImpl,
	});
	assert.equal(r.ok, true);
	assert.equal(r.via, "desktop");
	assert.equal(r.body, FEED);
	assert.equal(direct.calls.length, 0);
});

test("a plain fetch carries no cookies and no headers of its own", async () => {
	const direct = answering(FEED, { headers: { "content-type": "application/rss+xml", "last-modified": "Mon, 02 Nov 2026 10:00:00 GMT" } });
	const r = await fetchPublicInTab("https://example.com/feed", { etag: "\"a\"", lastModified: "Sun, 01 Nov 2026 10:00:00 GMT" }, { desktop: null, fetchImpl: direct.fetchImpl });
	assert.equal(r.ok, true);
	assert.equal(r.via, "direct");
	assert.equal(r.body, FEED);
	assert.equal(r.notModified, false);
	assert.equal(r.lastModified, "Mon, 02 Nov 2026 10:00:00 GMT");
	const sent = direct.calls[0].init;
	assert.equal(sent.credentials, "omit");
	assert.equal(sent.mode, "cors");
	// If-None-Match would make the browser ask permission first (a preflight).
	assert.equal(sent.headers, undefined);
});

test("the same Last-Modified or ETag as the copy held counts as not modified", async () => {
	const when = "Mon, 02 Nov 2026 10:00:00 GMT";
	const direct = answering(FEED, { headers: { "last-modified": when } });
	const r = await fetchPublicInTab("https://example.com/feed", { lastModified: when }, { desktop: null, fetchImpl: direct.fetchImpl });
	assert.equal(r.ok, true);
	assert.equal(r.notModified, true);
	assert.equal(r.body, "");
	assert.equal(sameAsHeld({ etag: "\"a\"" }, { etag: "\"a\"", lastModified: null }), true);
	// A readable ETag that differs wins over a matching date.
	assert.equal(sameAsHeld({ etag: "\"a\"", lastModified: when }, { etag: "\"b\"", lastModified: when }), false);
	assert.equal(sameAsHeld({}, { etag: null, lastModified: when }), false);
});

test("a site that does not allow a tab gives the one plain reason", async () => {
	const r = await fetchPublicInTab("https://example.com/feed", {}, { desktop: null, fetchImpl: corsRefusal });
	assert.deepEqual(r, { ok: false, error: TAB_CANNOT_READ });
});

test("the desktop app failing falls through to the plain fetch, and a site's own status is the reason kept", async () => {
	const direct = answering(FEED);
	const ok = await fetchPublicInTab("https://example.com/feed", {}, {
		desktop: async () => {
			throw new Error("ipc gone");
		},
		fetchImpl: direct.fetchImpl,
	});
	assert.equal(ok.via, "direct");

	const failed = await fetchPublicInTab("https://example.com/feed", {}, {
		desktop: async () => ({ ok: false, status: 404, error: "Feed returned HTTP 404" }),
		fetchImpl: corsRefusal,
	});
	assert.equal(failed.ok, false);
	assert.equal(failed.error, "Feed returned HTTP 404");
});

test("an HTTP error and a redirect to a private host are refusals", async () => {
	const gone = await fetchPublicInTab("https://example.com/feed", {}, { desktop: null, fetchImpl: answering("no", { status: 404 }).fetchImpl });
	assert.equal(gone.ok, false);
	assert.equal(gone.status, 404);
	const inward = await fetchPublicInTab("https://example.com/feed", {}, { desktop: null, fetchImpl: answering(FEED, { url: "http://192.168.0.1/admin" }).fetchImpl });
	assert.deepEqual(inward, { ok: false, error: "That host is not allowed" });
});

test("a Free account is pointed at the desktop app, and at no upgrade while nothing is on sale", () => {
	for (const what of ["feed", "website"] as const) {
		const tried = freeFetchError(what, true);
		assert.match(tried, /desktop app/);
		// No plan is sold since 2026-12-11 (lib/plan/tiers.ts UPGRADE_TIERS).
		assert.doesNotMatch(tried, /upgrade/);
		assert.match(tried, new RegExp(`could not read this ${what}`));
		const idle = freeFetchError(what, false);
		assert.match(idle, /desktop app/);
		assert.doesNotMatch(idle, /upgrade/);
		assert.doesNotMatch(idle, /could not read/);
	}
});

test("a document over the size asked for is refused, with the size in the reason; 5 MB when none is asked", async () => {
	const body = "x".repeat(6 * 1024 * 1024);
	const fetchImpl = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
	const small = await fetchPublicInTab("https://example.com/feed", {}, { desktop: null, fetchImpl });
	assert.equal(small.ok, false);
	assert.equal(small.error, "Feed is larger than 5 MB");
	const feed = await fetchPublicInTab("https://example.com/feed", { maxBytes: 50 * 1024 * 1024 }, { desktop: null, fetchImpl });
	assert.equal(feed.ok, true);
	assert.equal(feed.body?.length, body.length);
	const tight = await fetchPublicInTab("https://example.com/feed", { maxBytes: 2 * 1024 * 1024 }, { desktop: null, fetchImpl });
	assert.equal(tight.error, "Feed is larger than 2 MB");
});

test("the desktop app is told the size asked for", async () => {
	const seen: unknown[] = [];
	const desktop = async (_url: string, opts: unknown) => {
		seen.push(opts);
		return { ok: true, status: 200, body: "<rss/>" };
	};
	await fetchPublicInTab("https://example.com/feed", { maxBytes: 1234 }, { desktop, fetchImpl: null });
	await fetchPublicInTab("https://example.com/page", {}, { desktop, fetchImpl: null });
	assert.deepEqual(seen, [{ etag: null, lastModified: null, maxBytes: 1234 }, { etag: null, lastModified: null }]);
});
