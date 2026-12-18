/**
 * The rules for a request the desktop app makes for a plugin
 * (lib/desktop/plugin-fetch.ts): who may ask, what may be sent, where the
 * connection may land, how a redirect is followed and what comes back.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	checkedHeaders,
	connectAddresses,
	declaredTooLarge,
	headersForHop,
	heldFileSizeRefusal,
	isForbiddenHeader,
	isHeldFileToken,
	nextHop,
	PLUGIN_FETCH_LIMITS,
	type PluginFetchParty,
	pluginFetchRefusal,
	pluginFetchRequest,
	responseHeadersForPlugin,
} from "../lib/desktop/plugin-fetch";
import { networkTargetOf, type PluginPermission } from "../lib/desktop/plugin-manifest";
import { isPrivateIp } from "../lib/rss/public-url";

const party = (permissions: string[], grants: string[] = permissions, enabled = true): PluginFetchParty => ({
	enabled,
	grants,
	manifest: { permissions: permissions as PluginPermission[] },
});

const WEBHOOK = party(["export.receive", "network:hooks.example.com", "network:local:8787", "network:lan:192.168.1.20:8188", "secrets"]);

// ---------------------------------------------------------------- headers

test("a plugin cannot set a header a page could not: who is asking, cookies, the connection", () => {
	const forbidden = ["Host", "cookie", "Cookie2", "Origin", "referer", "Content-Length", "Transfer-Encoding", "connection", "Proxy-Authorization", "Sec-Fetch-Site", "X-Forwarded-For", "X-HTTP-Method-Override", "Accept-Encoding", "Expect", "TE", "upgrade", "via", "set-cookie"];
	for (const name of forbidden) {
		assert.equal(isForbiddenHeader(name), true, name);
		const checked = checkedHeaders({ [name]: "x" });
		assert.equal(checked.ok, false, name);
		if (!checked.ok) assert.match(checked.error, /cannot be set by a plugin/);
	}
	for (const name of ["authorization", "content-type", "accept", "x-api-key", "user-agent", "if-none-match", "idempotency-key"]) assert.equal(isForbiddenHeader(name), false, name);
});

test("headers are names and one-line text values, lower-cased, within the limits", () => {
	const good = checkedHeaders({ Authorization: "Bearer {{secret:token}}", "X-Trace": " a " });
	assert.deepEqual(good.ok && { ...good.headers }, { authorization: "Bearer {{secret:token}}", "x-trace": "a" });
	assert.deepEqual(checkedHeaders(undefined), { ok: true, headers: {} });
	// A line break would start a second header, or a second request.
	for (const value of ["a\r\nHost: evil.example", "a\nb", "a\0b"]) assert.equal(checkedHeaders({ "x-a": value }).ok, false);
	assert.equal(checkedHeaders({ "bad name": "x" }).ok, false);
	assert.equal(checkedHeaders({ "x:y": "x" }).ok, false);
	assert.equal(checkedHeaders({ "x-a": 5 }).ok, false);
	assert.equal(checkedHeaders([["x-a", "b"]]).ok, false);
	assert.equal(checkedHeaders({ "X-A": "1", "x-a": "2" }).ok, false);
	assert.equal(checkedHeaders({ "x-a": "v".repeat(PLUGIN_FETCH_LIMITS.maxHeaderValueBytes + 1) }).ok, false);
	const many: Record<string, string> = {};
	for (let i = 0; i <= PLUGIN_FETCH_LIMITS.maxHeaders; i++) many[`x-${i}`] = "1";
	assert.equal(checkedHeaders(many).ok, false);
	// A name every object has is only a name.
	const proto = checkedHeaders(JSON.parse('{"__proto__":"x"}'));
	assert.equal(proto.ok, true);
});

test("the answer's headers reach the plugin without cookies", () => {
	const headers = new Headers([
		["Content-Type", "application/json"],
		["Set-Cookie", "session=abc"],
		["X-Rate", "1"],
		["x-rate", "2"],
	]);
	assert.deepEqual(responseHeadersForPlugin(headers as unknown as Iterable<[string, string]>), { "content-type": "application/json", "x-rate": "1, 2" });
});

// ---------------------------------------------------------------- the request's shape

test("a request is an address, one of a few methods, and a body that is text, bytes or a held file", () => {
	const get = pluginFetchRequest({ url: "https://hooks.example.com/a" });
	assert.deepEqual(get, { ok: true, request: { url: "https://hooks.example.com/a", method: "GET", headers: {}, body: null } });
	const post = pluginFetchRequest({ url: "https://hooks.example.com/a", method: "post", headers: { "Content-Type": "text/plain" }, body: { kind: "text", text: "hi" } });
	assert.equal(post.ok && post.request.method, "POST");
	assert.deepEqual(post.ok && post.request.body, { kind: "text", text: "hi" });
	const bytes = pluginFetchRequest({ url: "https://hooks.example.com/a", method: "PUT", body: { kind: "bytes", bytes: new Uint8Array([1, 2, 3]).buffer } });
	assert.equal(bytes.ok && bytes.request.body?.kind === "bytes" && bytes.request.body.bytes.byteLength, 3);
	const file = pluginFetchRequest({ url: "https://hooks.example.com/a", method: "POST", body: { kind: "file", file: "0123456789abcdef0123456789abcdef" } });
	assert.equal(file.ok, true);

	const refused: unknown[] = [
		null,
		"https://hooks.example.com/",
		{},
		{ url: "" },
		{ url: 5 },
		{ url: `https://hooks.example.com/${"a".repeat(3000)}` },
		{ url: "https://hooks.example.com/", method: "CONNECT" },
		{ url: "https://hooks.example.com/", method: "TRACE" },
		{ url: "https://hooks.example.com/", method: 5 },
		{ url: "https://hooks.example.com/", headers: { host: "other.example" } },
		// A GET carries nothing.
		{ url: "https://hooks.example.com/", body: { kind: "text", text: "x" } },
		{ url: "https://hooks.example.com/", method: "POST", body: "text" },
		{ url: "https://hooks.example.com/", method: "POST", body: { kind: "blob" } },
		{ url: "https://hooks.example.com/", method: "POST", body: { kind: "bytes", bytes: "abc" } },
		// A held file is named by the app's own token, never by a path.
		{ url: "https://hooks.example.com/", method: "POST", body: { kind: "file", file: "/etc/passwd" } },
		{ url: "https://hooks.example.com/", method: "POST", body: { kind: "file", file: "../0123456789abcdef0123456789abcdef" } },
		{ url: "https://hooks.example.com/", method: "POST", body: { kind: "text", text: "x".repeat(PLUGIN_FETCH_LIMITS.maxInlineBodyBytes + 1) } },
	];
	for (const raw of refused) assert.equal(pluginFetchRequest(raw).ok, false, JSON.stringify(raw)?.slice(0, 120));
});

test("a held file's token is 32 hex digits and nothing else", () => {
	assert.equal(isHeldFileToken("0123456789abcdef0123456789abcdef"), true);
	for (const bad of ["", "0123456789ABCDEF0123456789ABCDEF", "0123456789abcdef0123456789abcde", "0123456789abcdef0123456789abcdef0", "../../etc/passwd", "h1_abc", 5, null]) assert.equal(isHeldFileToken(bad), false);
});

test("a file handed over has a size, within the limit", () => {
	assert.equal(heldFileSizeRefusal(10, 100), null);
	assert.equal(heldFileSizeRefusal(100, 100), null);
	for (const bad of [0, -1, 1.5, Number.NaN, "10", null, 101]) assert.ok(heldFileSizeRefusal(bad, 100), String(bad));
	assert.match(heldFileSizeRefusal(5 * 1024 ** 3, PLUGIN_FETCH_LIMITS.maxFileBodyBytes) ?? "", /larger than 4 GB/);
});

// ---------------------------------------------------------------- who may ask

test("a plugin reaches only what its manifest names and the user approved", () => {
	const ok = (url: string) => assert.equal(pluginFetchRefusal({ party: WEBHOOK, url }), null, url);
	ok("https://hooks.example.com/upload?x=1");
	ok("http://127.0.0.1:8787/upload");
	ok("http://localhost:8787/");
	ok("http://192.168.1.20:8188/prompt");

	const no = (url: string, pattern = /no permission|may not send/) => {
		const refusal = pluginFetchRefusal({ party: WEBHOOK, url });
		assert.equal(refusal?.code, "refused", url);
		assert.match(refusal?.error ?? "", pattern, url);
	};
	no("https://evil.example.com/");
	no("https://hooks.example.com.evil.example/");
	no("https://sub.hooks.example.com/");
	// https only for a named host, and only on its own port.
	no("http://hooks.example.com/");
	no("https://hooks.example.com:8443/");
	// Another port, another device, another spelling of somewhere else.
	no("http://127.0.0.1:8788/");
	no("http://192.168.1.21:8188/");
	no("http://192.168.1.20:8189/");
	no("http://10.0.0.1:8188/");
	no("http://169.254.169.254/latest/meta-data/");
	no("http://[::ffff:127.0.0.1]:8787/");
	no("https://127.0.0.1:8787/");
	no("https://hooks.example.com@evil.example.com/", /user name or a password/);
	no("https://user:pass@hooks.example.com/", /user name or a password/);
	no("file:///etc/passwd", /only make https/);
	no("ftp://hooks.example.com/", /only make https/);
	assert.equal(pluginFetchRefusal({ party: WEBHOOK, url: "not a url" })?.code, "failed");
});

test("the app's own ports are never reached, whatever the manifest and the grants say", () => {
	// A manifest naming one would not have parsed; a registry row altered by hand might hold it.
	const greedy = party(["network:local:47615", "network:local:47631", "network:local:47632", "network:local:51234", "network:lan:192.168.1.20:51234"]);
	for (const port of [47615, 47631, 47632]) assert.equal(pluginFetchRefusal({ party: greedy, url: `http://127.0.0.1:${port}/` })?.code, "refused", String(port));
	// The ports picked at start (the asset server's, the language model's) are passed in.
	assert.equal(pluginFetchRefusal({ party: greedy, url: "http://127.0.0.1:51234/library/x" }), null);
	assert.equal(pluginFetchRefusal({ party: greedy, url: "http://127.0.0.1:51234/library/x", reservedPorts: [51234] })?.code, "refused");
	assert.equal(pluginFetchRefusal({ party: greedy, url: "http://192.168.1.20:51234/", reservedPorts: [51234] })?.code, "refused");
});

test("the broker skipped: what the page claims is not asked, only the app's own list", () => {
	// A call made by hand over the bridge names a plugin and an address. Nothing else about the plugin
	// comes from the page: an unknown plugin, one that is off, a permission the manifest asks for but the
	// user did not approve, and one approved once and since dropped from the manifest are all refused.
	const url = "https://hooks.example.com/upload";
	assert.match(pluginFetchRefusal({ party: null, url })?.error ?? "", /not installed/);
	assert.match(pluginFetchRefusal({ party: party(["network:hooks.example.com"], ["network:hooks.example.com"], false), url })?.error ?? "", /switched off/);
	assert.equal(pluginFetchRefusal({ party: party(["network:hooks.example.com"], []), url })?.code, "refused");
	assert.equal(pluginFetchRefusal({ party: party([], ["network:hooks.example.com"]), url })?.code, "refused");
	assert.equal(pluginFetchRefusal({ party: party(["project.read"], ["project.read"]), url })?.code, "refused");
	// A permission for one place says nothing about another.
	assert.equal(pluginFetchRefusal({ party: party(["network:hooks.example.com"]), url: "https://api.example.com/" })?.code, "refused");
	assert.equal(pluginFetchRefusal({ party: party(["network:hooks.example.com"]), url }), null);
});

test("offline, only a program on this computer is reached", () => {
	assert.equal(pluginFetchRefusal({ party: WEBHOOK, url: "http://127.0.0.1:8787/upload", offline: true }), null);
	assert.match(pluginFetchRefusal({ party: WEBHOOK, url: "https://hooks.example.com/", offline: true })?.error ?? "", /offline/);
	assert.match(pluginFetchRefusal({ party: WEBHOOK, url: "http://192.168.1.20:8188/", offline: true })?.error ?? "", /offline/);
});

// ---------------------------------------------------------------- where the connection lands

const target = (url: string) => {
	const found = networkTargetOf(url);
	assert.ok(found, url);
	return found;
};

test("a program on this computer and a device at home are connected to as written, with no lookup", () => {
	const local = "http://localhost:8787/x";
	assert.deepEqual(connectAddresses(new URL(local), target(local), null, isPrivateIp), { ok: true, addresses: [{ address: "127.0.0.1", family: 4 }], port: 8787, tls: false });
	const v6 = "http://[::1]:8787/x";
	assert.deepEqual(connectAddresses(new URL(v6), target(v6), null, isPrivateIp), { ok: true, addresses: [{ address: "::1", family: 6 }], port: 8787, tls: false });
	const lan = "http://192.168.1.20:8188/x";
	assert.deepEqual(connectAddresses(new URL(lan), target(lan), null, isPrivateIp), { ok: true, addresses: [{ address: "192.168.1.20", family: 4 }], port: 8188, tls: false });
});

test("a named host that resolves to this computer or a private address is not connected to (DNS rebinding)", () => {
	const url = "https://hooks.example.com/upload";
	const resolve = (addresses: { address: string; family: number }[] | null) => connectAddresses(new URL(url), target(url), addresses, isPrivateIp);
	assert.deepEqual(resolve([{ address: "93.184.216.34", family: 4 }]), { ok: true, addresses: [{ address: "93.184.216.34", family: 4 }], port: 443, tls: true });
	assert.equal(resolve([{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }]).ok, true);
	const privates = ["127.0.0.1", "127.8.8.8", "0.0.0.0", "10.0.0.5", "172.16.3.4", "192.168.1.20", "169.254.169.254", "100.64.0.1", "::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "fe80::1", "fd00::1", "64:ff9b::7f00:1"];
	for (const address of privates) {
		const answer = resolve([{ address, family: address.includes(":") ? 6 : 4 }]);
		assert.equal(answer.ok, false, address);
		if (!answer.ok) assert.match(answer.error, /private network/);
	}
	// One private answer among public ones is enough: the socket could be sent to it.
	assert.equal(resolve([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }]).ok, false);
	// A name that does not resolve.
	for (const none of [null, []]) {
		const answer = resolve(none);
		assert.equal(answer.ok, false);
		if (!answer.ok) assert.match(answer.error, /could not be found/);
	}
	assert.equal(resolve([{ address: "93.184.216.34", family: 0 }]).ok, false);
});

// ---------------------------------------------------------------- redirects

test("a redirect is followed by hand: where it points, with which method, and five at most", () => {
	const from = "https://hooks.example.com/a/b";
	assert.deepEqual(nextHop({ url: from, method: "GET", status: 200, location: null, hop: 0 }), { kind: "answer" });
	// A redirect status with nowhere to go is the answer.
	assert.deepEqual(nextHop({ url: from, method: "GET", status: 302, location: null, hop: 0 }), { kind: "answer" });
	assert.deepEqual(nextHop({ url: from, method: "GET", status: 304, location: "/x", hop: 0 }), { kind: "answer" });
	assert.deepEqual(nextHop({ url: from, method: "GET", status: 302, location: "../c?d=1#frag", hop: 0 }), { kind: "follow", url: "https://hooks.example.com/c?d=1", method: "GET", keepBody: true, sameOrigin: true });
	assert.deepEqual(nextHop({ url: from, method: "GET", status: 301, location: "https://evil.example.com/", hop: 0 }), { kind: "follow", url: "https://evil.example.com/", method: "GET", keepBody: true, sameOrigin: false });
	// As a browser: a POST sent on by 301, 302 or 303 becomes a GET with no body; 307 and 308 keep both.
	for (const status of [301, 302, 303]) {
		const hop = nextHop({ url: from, method: "POST", status, location: "/done", hop: 0 });
		assert.deepEqual(hop, { kind: "follow", url: "https://hooks.example.com/done", method: "GET", keepBody: false, sameOrigin: true });
	}
	for (const status of [307, 308]) {
		const hop = nextHop({ url: from, method: "POST", status, location: "/again", hop: 0 });
		assert.equal(hop.kind === "follow" && hop.method, "POST");
		assert.equal(hop.kind === "follow" && hop.keepBody, true);
	}
	assert.equal((nextHop({ url: from, method: "PUT", status: 302, location: "/x", hop: 0 }) as { method: string }).method, "PUT");
	assert.equal((nextHop({ url: from, method: "PUT", status: 303, location: "/x", hop: 0 }) as { method: string }).method, "GET");
	assert.equal((nextHop({ url: from, method: "HEAD", status: 303, location: "/x", hop: 0 }) as { method: string }).method, "HEAD");
	// The fifth redirect is followed; a sixth is not.
	assert.equal(nextHop({ url: from, method: "GET", status: 302, location: "/x", hop: 4 }).kind, "follow");
	const tooMany = nextHop({ url: from, method: "GET", status: 302, location: "/x", hop: 5 });
	assert.equal(tooMany.kind, "refuse");
	assert.equal(PLUGIN_FETCH_LIMITS.maxRedirects, 5);
	assert.equal(nextHop({ url: from, method: "GET", status: 302, location: "http://[bad", hop: 0 }).kind, "refuse");
});

test("what a redirect carries on: no body's headers after a POST became a GET, no authorization to another origin", () => {
	const headers = { authorization: "Bearer {{secret:token}}", "content-type": "application/json", "content-language": "en", "x-trace": "1" };
	assert.deepEqual(headersForHop(headers, { keepBody: true, sameOrigin: true }), headers);
	assert.deepEqual(headersForHop(headers, { keepBody: false, sameOrigin: true }), { authorization: "Bearer {{secret:token}}", "x-trace": "1" });
	assert.deepEqual(headersForHop(headers, { keepBody: true, sameOrigin: false }), { "content-type": "application/json", "content-language": "en", "x-trace": "1" });
});

// ---------------------------------------------------------------- sizes

test("an answer that says it is too large is refused before it is read", () => {
	assert.equal(declaredTooLarge("100", 100), false);
	assert.equal(declaredTooLarge("101", 100), true);
	assert.equal(declaredTooLarge(` ${PLUGIN_FETCH_LIMITS.maxResponseBytes + 1} `, PLUGIN_FETCH_LIMITS.maxResponseBytes), true);
	// No length, or one that is not a number: the body is counted as it arrives instead.
	for (const unknown of [null, "", "abc", "-5", "1e9"]) assert.equal(declaredTooLarge(unknown, 100), false);
	assert.equal(PLUGIN_FETCH_LIMITS.maxResponseBytes, 25 * 1024 * 1024);
	assert.equal(PLUGIN_FETCH_LIMITS.timeoutMs, 30_000);
});
