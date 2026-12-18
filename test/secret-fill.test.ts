/**
 * Filling a stored secret into a request the desktop app makes for a plugin
 * (lib/desktop/secret-fill.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fillSecrets, mentionsSecret, REDACTED, redactSecretBytes, redactSecrets, type SecretSpec } from "../lib/desktop/secret-fill";

const VALUE = "sk-live-9f8e7d6c5b4a";
const SPECS: SecretSpec[] = [
	{ name: "token", sendTo: ["hooks.example.com"] },
	{ name: "other", sendTo: ["api.example.org", "local:8188", "lan:192.168.1.20:8188"] },
];

function store(values: Record<string, string>) {
	const asked: string[] = [];
	return {
		asked,
		options: {
			specs: SPECS,
			read: (name: string) => {
				asked.push(name);
				return values[name] ?? null;
			},
		},
	};
}

/** Every string in a result, to prove a value is not in it. */
function everything(result: unknown): string {
	return JSON.stringify(result);
}

test("fills a header and a text body for a host in sendTo", () => {
	const s = store({ token: VALUE });
	const r = fillSecrets(
		{
			url: "https://hooks.example.com/upload?x=1",
			headers: { authorization: "Bearer {{secret:token}}", accept: "application/json" },
			body: '{"key":"{{secret:token}}","n":1}',
		},
		s.options,
	);
	assert.ok(r.ok);
	assert.deepEqual(r.headers, { authorization: `Bearer ${VALUE}`, accept: "application/json" });
	assert.equal(r.body, `{"key":"${VALUE}","n":1}`);
	assert.deepEqual(r.used, ["token"]);
	// Read once, however many times it is written.
	assert.deepEqual(s.asked, ["token"]);
});

test("a request with no placeholder is passed on and reads nothing", () => {
	const s = store({ token: VALUE });
	const r = fillSecrets({ url: "https://anywhere.example/x", headers: { a: "b" }, body: "plain" }, s.options);
	assert.ok(r.ok);
	assert.deepEqual(r.headers, { a: "b" });
	assert.equal(r.body, "plain");
	assert.deepEqual(r.used, []);
	assert.deepEqual(s.asked, []);
	const bare = fillSecrets({ url: "https://anywhere.example/x" }, s.options);
	assert.ok(bare.ok);
	assert.deepEqual(bare.headers, {});
	assert.equal(bare.body, undefined);
});

test("a body that is not text is passed on untouched", () => {
	const s = store({ token: VALUE });
	const handle = { handle: "file-1", note: "{{secret:token}}" };
	const r = fillSecrets({ url: "https://hooks.example.com/", body: handle }, s.options);
	assert.ok(r.ok);
	assert.equal(r.body, handle);
	assert.deepEqual(r.used, []);
});

test("a placeholder in the address is refused, encoded or not", () => {
	const s = store({ token: VALUE });
	for (const url of [
		"https://hooks.example.com/u?key={{secret:token}}",
		"https://hooks.example.com/{{secret:token}}/u",
		"https://hooks.example.com/u?key=%7B%7Bsecret:token%7D%7D",
		"https://hooks.example.com/u?key=%7b%7bSECRET%3atoken%7d%7d",
		"https://{{secret:token}}@hooks.example.com/",
	]) {
		const r = fillSecrets({ url, headers: {} }, s.options);
		assert.equal(r.ok, false, url);
		assert.equal(!r.ok && r.code, "in-url");
		assert.ok(!everything(r).includes(VALUE));
	}
	assert.deepEqual(s.asked, []);
});

test("a host that is not in sendTo is refused, naming the secret and never reading it", () => {
	const s = store({ token: VALUE });
	for (const url of [
		"https://evil.example/upload",
		"https://hooks.example.com.evil.example/upload",
		"https://sub.hooks.example.com/upload",
		"https://example.com/upload",
		"https://api.example.org/upload",
	]) {
		const r = fillSecrets({ url, headers: { authorization: "Bearer {{secret:token}}" } }, s.options);
		assert.equal(r.ok, false, url);
		assert.equal(!r.ok && r.code, "host");
		assert.equal(!r.ok && r.secret, "token");
		assert.match(!r.ok ? r.error : "", /"token"/);
		assert.ok(!everything(r).includes(VALUE));
	}
	assert.deepEqual(s.asked, []);
});

test("the host is matched whatever its letter case, and only on the usual https port", () => {
	const s = store({ token: VALUE });
	assert.ok(fillSecrets({ url: "https://HOOKS.Example.com:443/u", headers: { a: "{{secret:token}}" } }, s.options).ok);
	const otherPort = fillSecrets({ url: "https://hooks.example.com:8443/u", headers: { a: "{{secret:token}}" } }, s.options);
	assert.equal(!otherPort.ok && otherPort.code, "host");
	// sendTo is the manifest's spelling, exactly: the old "host:port" form names nothing.
	const oldSpelling = fillSecrets(
		{ url: "http://127.0.0.1:8188/prompt", body: "{{secret:k}}" },
		{ specs: [{ name: "k", sendTo: ["127.0.0.1:8188", "127.0.0.1", "localhost"] }], read: () => VALUE },
	);
	assert.equal(!oldSpelling.ok && oldSpelling.code, "host");
});

test("a local: secret is filled for a program on this computer, on that port only", () => {
	const s = store({ other: "local-key" });
	for (const url of [
		"http://127.0.0.1:8188/prompt",
		"http://localhost:8188/prompt",
		"http://LOCALHOST:8188/",
		"http://[::1]:8188/upload/image",
		"http://127.1:8188/",
	]) {
		const r = fillSecrets({ url, headers: { authorization: "Bearer {{secret:other}}" }, body: "k={{secret:other}}" }, s.options);
		assert.ok(r.ok, url);
		assert.equal(r.headers.authorization, "Bearer local-key");
		assert.equal(r.body, "k=local-key");
	}
	s.asked.length = 0;
	for (const url of [
		"http://127.0.0.1:8189/prompt",
		"http://127.0.0.1/prompt",
		"http://127.0.0.2:8188/",
		"http://0.0.0.0:8188/",
		"http://localhost.evil.com:8188/",
		// An https host, the same port or not: `local:` is this computer over http and nothing else.
		"https://comfy.example.com/prompt",
		"https://comfy.example.com:8188/prompt",
		"https://127.0.0.1:8188/prompt",
		"https://localhost:8188/prompt",
		"ws://127.0.0.1:8188/ws",
		"http://user@127.0.0.1:8188/",
	]) {
		const r = fillSecrets({ url, headers: { authorization: "Bearer {{secret:other}}" } }, s.options);
		assert.equal(r.ok, false, url);
		assert.equal(!r.ok && r.code, "host", url);
		assert.equal(!r.ok && r.secret, "other");
		assert.ok(!everything(r).includes("local-key"));
	}
	assert.deepEqual(s.asked, []);
});

test("a lan: secret is filled for that device and port on the home network, over http", () => {
	const s = store({ other: "lan-key" });
	for (const url of ["http://192.168.1.20:8188/prompt", "http://192.168.276:8188/", "http://0xc0a80114:8188/"]) {
		const r = fillSecrets({ url, headers: { a: "{{secret:other}}" } }, s.options);
		assert.ok(r.ok, url);
		assert.equal(r.headers.a, "lan-key");
	}
	s.asked.length = 0;
	for (const url of [
		"http://192.168.1.21:8188/",
		"http://192.168.1.20:8189/",
		"http://192.168.1.20/",
		"https://192.168.1.20:8188/",
		"http://[::ffff:192.168.1.20]:8188/",
		"http://8.8.8.8:8188/",
	]) {
		const r = fillSecrets({ url, headers: { a: "{{secret:other}}" } }, s.options);
		assert.equal(!r.ok && r.code, "host", url);
	}
	assert.deepEqual(s.asked, []);
});

test("no secret is sent to one of the app's own ports, whatever sendTo says", () => {
	const specs: SecretSpec[] = [{ name: "k", sendTo: ["local:47615", "local:47631", "local:47632", "lan:192.168.1.20:47615", "127.0.0.1"] }];
	for (const url of ["http://127.0.0.1:47615/api/x", "http://localhost:47631/", "http://[::1]:47632/mcp", "http://192.168.1.20:47615/"]) {
		const r = fillSecrets({ url, body: "{{secret:k}}" }, { specs, read: () => VALUE });
		assert.equal(r.ok, false, url);
		assert.ok(!everything(r).includes(VALUE));
	}
});

test("an unknown name is an error", () => {
	const s = store({ token: VALUE });
	const r = fillSecrets({ url: "https://hooks.example.com/", body: "{{secret:nope}}" }, s.options);
	assert.equal(!r.ok && r.code, "unknown");
	assert.equal(!r.ok && r.secret, "nope");
	// A name from Object.prototype is not a declared secret.
	const proto = fillSecrets({ url: "https://hooks.example.com/", body: "{{secret:constructor}}" }, s.options);
	assert.equal(!proto.ok && proto.code, "unknown");
	assert.deepEqual(s.asked, []);
});

test("a secret the user has not entered is an error", () => {
	const s = store({});
	const r = fillSecrets({ url: "https://hooks.example.com/", headers: { a: "{{secret:token}}" } }, s.options);
	assert.equal(!r.ok && r.code, "unset");
	assert.equal(!r.ok && r.secret, "token");
});

test("a secret is not sent in the clear off this computer", () => {
	const s = store({ token: VALUE, other: "local-key" });
	const r = fillSecrets({ url: "http://hooks.example.com/u", headers: { a: "{{secret:token}}" } }, s.options);
	assert.equal(!r.ok && r.code, "insecure");
	assert.match(!r.ok ? r.error : "", /only sent over https, or to a program on this computer or a device on your home network/);
	assert.deepEqual(s.asked, []);
	// Without a placeholder the scheme is the fetch layer's business, not this one's.
	assert.ok(fillSecrets({ url: "http://hooks.example.com/u", headers: { a: "b" } }, s.options).ok);
});

test("something that opens a placeholder and is not one is refused", () => {
	const s = store({ token: VALUE });
	for (const text of ["{{secret:}}", "{{secret:to ken}}", "{{secret:token", "{{SECRET:token}}", "{{secret:token}} and {{secret:../x}}", "{{secret:{{secret:token}}"]) {
		const r = fillSecrets({ url: "https://hooks.example.com/", body: text }, s.options);
		assert.equal(r.ok, false, text);
		assert.equal(!r.ok && r.code, "malformed", text);
		assert.ok(!everything(r).includes(VALUE), text);
	}
	const inName = fillSecrets({ url: "https://hooks.example.com/", headers: { "x-{{secret:token}}": "1" } }, s.options);
	assert.equal(!inName.ok && inName.code, "malformed");
});

test("a stored value is never read as a placeholder", () => {
	const s = store({ token: "{{secret:other}}", other: "second" });
	const r = fillSecrets({ url: "https://hooks.example.com/", body: "k={{secret:token}}" }, s.options);
	assert.ok(r.ok);
	assert.equal(r.body, "k={{secret:other}}");
	assert.deepEqual(r.used, ["token"]);
});

test("a value with a line break cannot go in a header, and can go in a body", () => {
	const s = store({ token: "abc\r\nx-injected: 1" });
	const header = fillSecrets({ url: "https://hooks.example.com/", headers: { a: "{{secret:token}}" } }, s.options);
	assert.equal(!header.ok && header.code, "value");
	assert.ok(!everything(header).includes("x-injected"));
	assert.ok(fillSecrets({ url: "https://hooks.example.com/", body: "{{secret:token}}" }, s.options).ok);
});

test("the first error wins and no error holds a value", () => {
	const s = store({ token: VALUE });
	const r = fillSecrets(
		{ url: "https://hooks.example.com/", headers: { a: "{{secret:token}}", b: "{{secret:other}}" }, body: "{{secret:nope}}" },
		s.options,
	);
	assert.equal(!r.ok && r.code, "host");
	assert.equal(!r.ok && r.secret, "other");
	assert.ok(!everything(r).includes(VALUE));
});

test("used lists each name once, in the order met", () => {
	const s = store({ token: VALUE, other: "o-key-123" });
	const specs: SecretSpec[] = [
		{ name: "token", sendTo: ["x.example"] },
		{ name: "other", sendTo: ["x.example"] },
	];
	const r = fillSecrets(
		{ url: "https://x.example/", headers: { a: "{{secret:other}}", b: "{{secret:token}} {{secret:other}}" }, body: "{{secret:token}}" },
		{ specs, read: s.options.read },
	);
	assert.ok(r.ok);
	assert.deepEqual(r.used, ["other", "token"]);
	assert.equal(r.redact(`sent ${VALUE} and o-key-123`), `sent ${REDACTED} and ${REDACTED}`);
	// The result can be logged whole only for its names: the function is not serialised.
	assert.ok(!JSON.stringify({ used: r.used, redact: r.redact }).includes(VALUE));
});

test("redactSecrets takes a value out as written, in an address and in JSON", () => {
	const value = 'p@ss "w/ord"&x';
	assert.equal(redactSecrets(`401: bad key ${value}.`, [value]), `401: bad key ${REDACTED}.`);
	assert.equal(redactSecrets(`GET /u?key=${encodeURIComponent(value)}`, [value]), `GET /u?key=${REDACTED}`);
	assert.equal(redactSecrets(JSON.stringify({ error: `no ${value}` }), [value]), `{"error":"no ${REDACTED}"}`);
	assert.equal(redactSecrets("nothing here", [value]), "nothing here");
	assert.equal(redactSecrets(`${VALUE}${VALUE}`, [VALUE]), `${REDACTED}${REDACTED}`);
});

test("redactSecrets ignores empty values and handles one value inside another", () => {
	assert.equal(redactSecrets("abc", ["", null, undefined]), "abc");
	assert.equal(redactSecrets("key abcdef and abc", ["abc", "abcdef"]), `key ${REDACTED} and ${REDACTED}`);
});

test("mentionsSecret", () => {
	assert.equal(mentionsSecret("Bearer {{secret:token}}"), true);
	assert.equal(mentionsSecret("Bearer {{Secret:token"), true);
	assert.equal(mentionsSecret("Bearer {secret:token}"), false);
});

test("redactSecretBytes takes a value out of an answer's bytes, in each spelling, and leaves the rest as it was", () => {
	const value = 'p@ss "w/ord"&x';
	const bytes = (text: string) => new TextEncoder().encode(text);
	const text = (data: Uint8Array) => new TextDecoder().decode(data);
	assert.equal(text(redactSecretBytes(bytes(`401: bad key ${value}.`), [value])), `401: bad key ${REDACTED}.`);
	assert.equal(text(redactSecretBytes(bytes(JSON.stringify({ echo: value, url: `/u?k=${encodeURIComponent(value)}` })), [value])), `{"echo":"${REDACTED}","url":"/u?k=${REDACTED}"}`);
	assert.equal(text(redactSecretBytes(bytes(`${VALUE}${VALUE} and ${VALUE}`), [VALUE])), `${REDACTED}${REDACTED} and ${REDACTED}`);
	assert.equal(text(redactSecretBytes(bytes("key abcdef and abc"), ["abc", "abcdef"])), `key ${REDACTED} and ${REDACTED}`);
	// Nothing found, or nothing to look for: the same array, not a copy.
	const plain = bytes("nothing here");
	assert.equal(redactSecretBytes(plain, [VALUE]), plain);
	assert.equal(redactSecretBytes(plain, ["", null, undefined]), plain);
	// Bytes that are not text stay as they were around the value.
	const binary = new Uint8Array([0, 255, 254, ...bytes(VALUE), 128, 0]);
	const cleaned = redactSecretBytes(binary, [VALUE]);
	assert.deepEqual([...cleaned.subarray(0, 3)], [0, 255, 254]);
	assert.deepEqual([...cleaned.subarray(-2)], [128, 0]);
	assert.equal(cleaned.length, 5 + bytes(REDACTED).length);
	assert.equal(redactSecretBytes(new Uint8Array(0), [VALUE]).length, 0);
});
