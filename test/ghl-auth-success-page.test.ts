/**
 * GET /api/ghl/auth/success writes `locationId` from the address into an HTML page on the
 * app's own origin, where the proxy's content policy does not reach (/api). Nothing from
 * the address may become markup, and the page carries its own policy.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { GET } from "../app/api/ghl/auth/success/route";
import type { AppRequest } from "../src/web/http";

const page = async (query: string) => {
	const url = `https://app.test/api/ghl/auth/success${query}`;
	const res = await GET({ url, nextUrl: new URL(url) } as unknown as AppRequest);
	return { res, html: await res.text() };
};

test("markup in locationId never reaches the page", async () => {
	for (const payload of [
		"<script>alert(document.domain)</script>",
		"</code><img src=x onerror=alert(1)>",
		'"><svg onload=alert(1)>',
		"abc&lt;script&gt;",
		"abc def",
		"a".repeat(65),
	]) {
		const { res, html } = await page(`?locationId=${encodeURIComponent(payload)}`);
		assert.equal(res.status, 200);
		assert.doesNotMatch(html, /<script|<img|<svg|onerror|onload/i, payload);
		assert.ok(!html.includes(payload), payload);
		assert.match(html, /Your sub-account has been connected successfully\./);
	}
});

test("a real location id is shown", async () => {
	const { html } = await page("?locationId=testSharedLocation01");
	assert.match(html, /Sub-account <code>testSharedLocation01<\/code> has been connected successfully\./);
	const pending = await page("?pending=true&companyId=%3Cscript%3E&locationId=%3Cscript%3E");
	assert.match(pending.html, /Action Editor Installed/);
	assert.doesNotMatch(pending.html, /<script/i);
});

test("the page sets its own content policy and may not be sniffed or framed", async () => {
	const { res } = await page("?locationId=abc");
	assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
	assert.equal(res.headers.get("x-content-type-options"), "nosniff");
	assert.equal(res.headers.get("x-frame-options"), "DENY");
	const csp = res.headers.get("content-security-policy") ?? "";
	assert.match(csp, /default-src 'none'/);
	assert.match(csp, /frame-ancestors 'none'/);
	assert.doesNotMatch(csp, /script-src/, "no script may run");
});
