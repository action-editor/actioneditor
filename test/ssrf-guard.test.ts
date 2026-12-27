/**
 * Server reads of an address someone else chose (a tool argument, a row a
 * user wrote, a job result a tab reported) go through the public-address
 * guard: lib/rss/public-url.ts checks the address and sends the request to
 * the address it checked, and lib/util/url-bytes.ts follows redirects by hand,
 * checking each, and caps what it reads.
 *
 * These tests hold the guard's edges (every spelling of a private address,
 * redirects, a name that resolves differently the second time, schemes,
 * credentials, the cap on a body with no Content-Length) and the callers that
 * were reading with a plain fetch. No network: names resolve to what a test
 * says and every socket goes to a local server (test/helpers/public-net.ts);
 * fetch, used only for an address of our own, is stubbed.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { OWN_CLOUD_REDIRECT } from "../lib/fleet/own-cloud-hosts";
import { saladControlUrl } from "../lib/fleet/worker-heartbeat";
import { imageSizeFromBytes, probeComposeImageSize } from "../lib/image/compose";
import { fetchDocumentText, isOwnDocumentAddress, MAX_DOCUMENT_BYTES } from "../lib/mcp/create-document";
import { addDocumentFromUrl, DocumentUrlError } from "../lib/mcp/document-from-url";
import { assertPublicHttpUrl, isPrivateIp, PublicUrlRefused, requestPublicUrl } from "../lib/rss/public-url";
import { isGhlUrl, isOwnSupabaseStorageUrl } from "../lib/storage/urls";
import {
	publicFetch,
	readStoredOrPublicUrlBytes,
	readTrustedOrPublicUrlBytes,
	UrlReadError,
} from "../lib/util/url-bytes";
import { withStandInNet } from "./helpers/public-net";

const OWN_SUPABASE = "https://own.example.test";
process.env.PUBLIC_SUPABASE_URL = OWN_SUPABASE;
delete process.env.SUPABASE_URL;
delete process.env.PUBLIC_SUPABASE_ANON_KEY;

const realFetch = globalThis.fetch;
const noNetwork = (async (input: unknown) => {
	throw new Error(`no network in this test: ${String(input)}`);
}) as typeof fetch;
globalThis.fetch = noNetwork;

/** Runs `fn` with fetch answering from `respond`, and gives back the addresses it was asked. */
async function withFetch<T>(respond: (url: string, init?: RequestInit) => Response, fn: (asked: string[]) => Promise<T>): Promise<T> {
	const asked: string[] = [];
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		asked.push(String(input));
		return respond(String(input), init);
	}) as typeof fetch;
	try {
		return await fn(asked);
	} finally {
		globalThis.fetch = noNetwork;
	}
}

const answers =
	(status: number, headers: Record<string, string>, body: string | Uint8Array = "") =>
	(_req: IncomingMessage, res: ServerResponse) => {
		res.writeHead(status, headers);
		res.end(body);
	};

const refused = (err: unknown) => err instanceof UrlReadError && err.reason === "refused";

// ── The address check ───────────────────────────────────────────────────────

test("every spelling of a private, loopback or link-local address is refused before anything is sent", async () => {
	const addresses = [
		// Dotted, and the forms a URL folds into it: decimal, hex, octal, short.
		"http://127.0.0.1/",
		"http://2130706433/",
		"http://0x7f000001/",
		"http://0x7f.0.0.1/",
		"http://0177.0.0.1/",
		"http://127.1/",
		"http://127.0.0.1./",
		"http://0.0.0.0/",
		"http://0/",
		"http://10.0.0.8/",
		"http://172.16.0.1/",
		"http://172.31.255.254/",
		"http://192.168.1.1/",
		// Link-local, where a cloud's metadata service answers.
		"http://169.254.169.254/latest/meta-data/",
		"http://2852039166/latest/meta-data/",
		"http://0xa9fea9fe/",
		// Carrier-grade NAT.
		"http://100.64.0.1/",
		"http://100.127.255.254/",
		"http://255.255.255.255/",
		"http://224.0.0.1/",
		// IPv6: unspecified, loopback, unique-local, link-local, site-local, multicast.
		"http://[::]/",
		"http://[::1]/",
		"http://[0:0:0:0:0:0:0:1]/",
		"http://[fc00::1]/",
		"http://[fd12:3456:789a::1]/",
		"http://[fe80::1]/",
		"http://[fec0::1]/",
		"http://[ff02::1]/",
		// IPv4 carried in IPv6: mapped (both spellings), compatible, NAT64, 6to4, Teredo.
		"http://[::ffff:127.0.0.1]/",
		"http://[::ffff:7f00:1]/",
		"http://[::ffff:169.254.169.254]/",
		"http://[::ffff:a9fe:a9fe]/",
		"http://[::127.0.0.1]/",
		"http://[64:ff9b::7f00:1]/",
		"http://[64:ff9b::a9fe:a9fe]/",
		"http://[2002:7f00:1::]/",
		"http://[2001:0:7f00:1::1]/",
		// Names.
		"http://localhost/",
		"http://LOCALHOST/",
		"http://localhost./",
		"http://app.localhost/",
		"http://metadata.google.internal/computeMetadata/v1/",
		"http://metadata.google.internal./",
	];
	await withStandInNet(answers(200, {}, "secret"), {}, async (s) => {
		for (const address of addresses) {
			assert.throws(() => assertPublicHttpUrl(address), PublicUrlRefused, address);
			await assert.rejects(requestPublicUrl(address, {}, s.net), (e: unknown) => e instanceof PublicUrlRefused && e.because === "private", address);
			await assert.rejects(publicFetch(address, { net: s.net }), refused, address);
		}
		assert.deepEqual(s.connects, [], "no socket was opened");
		assert.deepEqual(s.asked, [], "nothing was asked");
		assert.deepEqual(s.lookups, [], "none of them is looked up: the address itself is refused");
	});
});

test("an address that is not plain http(s), or carries a user name or password, is refused", async () => {
	await withStandInNet(answers(200, {}, "secret"), { "media.example.test": ["93.184.216.7"] }, async (s) => {
		for (const address of ["file:///etc/passwd", "ftp://93.184.216.7/a", "gopher://93.184.216.7:70/_x", "data:text/plain,hi", "javascript:alert(1)", "//93.184.216.7/a", "not a url"]) {
			await assert.rejects(requestPublicUrl(address, {}, s.net), PublicUrlRefused, address);
			await assert.rejects(publicFetch(address, { net: s.net }), refused, address);
		}
		for (const address of ["https://user:pass@media.example.test/a", "https://user@media.example.test/a", "http://169.254.169.254@media.example.test/a"]) {
			await assert.rejects(
				requestPublicUrl(address, {}, s.net),
				(e: unknown) => e instanceof PublicUrlRefused && e.because === "credentials",
				address,
			);
		}
		assert.deepEqual(s.connects, []);
	});
});

test("a name is judged by every address it resolves to, and one private address refuses it", async () => {
	const names = {
		"mixed.example.test": ["93.184.216.7", "10.0.0.5"],
		"mapped.example.test": ["::ffff:10.0.0.5"],
		"meta.example.test": ["169.254.169.254"],
		"v6local.example.test": ["fd00::1"],
		"nat.example.test": ["100.64.0.9"],
	};
	await withStandInNet(answers(200, {}, "secret"), names, async (s) => {
		for (const name of Object.keys(names)) {
			await assert.rejects(publicFetch(`https://${name}/a`, { net: s.net }), refused, name);
		}
		await assert.rejects(publicFetch("https://nowhere.example.test/a", { net: s.net }), refused, "a name that does not resolve");
		assert.deepEqual(s.connects, [], "no socket was opened");
	});
	assert.equal(isPrivateIp("93.184.216.7"), false);
	assert.equal(isPrivateIp("2606:4700::1111"), false);
	assert.equal(isPrivateIp("fe80::1%eth0"), true, "an address with a zone is never public");
});

test("the request goes to the address that was checked, whatever the name answers a moment later", async () => {
	// Public on the first lookup, the metadata address on every later one.
	const rebinding = (nth: number) => (nth === 1 ? ["151.101.1.9"] : ["169.254.169.254"]);
	await withStandInNet(answers(200, {}, "public"), { "rebind.example.test": rebinding }, async (s) => {
		const res = await publicFetch("http://rebind.example.test:8080/a", { net: s.net });
		assert.equal(await res.text(), "public");
		assert.deepEqual(s.lookups, ["rebind.example.test"], "looked up once");
		assert.deepEqual(s.connects, [
			{ addresses: [{ address: "151.101.1.9", family: 4 }], port: 8080, hostname: "rebind.example.test", tls: false },
		]);
		// A second request looks the name up again, and that answer is checked too.
		await assert.rejects(publicFetch("http://rebind.example.test:8080/a", { net: s.net }), refused);
		assert.equal(s.connects.length, 1, "the private answer was never connected to");
	});
});

// ── Redirects ───────────────────────────────────────────────────────────────

test("each redirect is checked before it is followed: one to a private address stops the read", async () => {
	const targets = [
		"http://169.254.169.254/latest/meta-data/iam/security-credentials/",
		"http://127.0.0.1:5432/",
		"http://[::ffff:10.0.0.5]/",
		"http://2130706433/",
		"http://localhost/admin",
		"http://inside.example.test/",
		"file:///etc/passwd",
		"https://user:pass@media.example.test/b",
	];
	for (const target of targets) {
		await withStandInNet(
			answers(302, { location: target }),
			{ "media.example.test": ["93.184.216.7"], "inside.example.test": ["192.168.0.10"] },
			async (s) => {
				await assert.rejects(publicFetch("https://media.example.test/a", { net: s.net }), refused, target);
				await assert.rejects(readStoredOrPublicUrlBytes("https://media.example.test/a", { net: s.net }), refused, target);
				assert.equal(s.asked.length, 2, `only the first address was asked, once per read (${target})`);
				assert.ok(s.connects.every((c) => c.addresses[0].address === "93.184.216.7"), target);
			},
		);
	}
});

test("a chain of public redirects is followed, each hop looked up and checked, and it ends after five", async () => {
	await withStandInNet(
		(req, res) => {
			if (req.headers.host === "a.example.test") res.writeHead(301, { location: "https://b.example.test/next" }).end();
			else if (req.url === "/next") res.writeHead(307, { location: "/file.txt" }).end();
			else res.writeHead(200, { "content-type": "text/plain" }).end("hello");
		},
		{ "a.example.test": ["93.184.216.7"], "b.example.test": ["151.101.1.9"] },
		async (s) => {
			const read = await readStoredOrPublicUrlBytes("https://a.example.test/start", { net: s.net });
			assert.equal(new TextDecoder().decode(read.bytes), "hello");
			assert.deepEqual(s.lookups, ["a.example.test", "b.example.test", "b.example.test"]);
			assert.deepEqual(
				s.connects.map((c) => c.addresses[0].address),
				["93.184.216.7", "151.101.1.9", "151.101.1.9"],
			);
		},
	);
	await withStandInNet(answers(302, { location: "/again" }), { "loop.example.test": ["93.184.216.7"] }, async (s) => {
		await assert.rejects(publicFetch("https://loop.example.test/a", { net: s.net }), refused);
		assert.equal(s.asked.length, 6, "the first request and five redirects");
	});
});

test("publicFetch sends a POST's body once: a 303 is followed with a GET and no body", async () => {
	await withStandInNet(
		(req, res) => {
			if (req.method === "POST") res.writeHead(303, { location: "/done" }).end();
			else res.writeHead(200, {}).end("ok");
		},
		{ "wake.example.test": ["93.184.216.7"] },
		async (s) => {
			const res = await publicFetch("https://wake.example.test/wake", {
				method: "POST",
				headers: { "content-type": "application/json", "x-wake-secret": "s3cret" },
				body: '{"instanceId":"i"}',
				net: s.net,
			});
			assert.equal(await res.text(), "ok");
			assert.deepEqual(
				s.asked.map((a) => [a.method, a.path, a.body]),
				[
					["POST", "/wake", '{"instanceId":"i"}'],
					["GET", "/done", ""],
				],
			);
		},
	);
});

// ── Addresses of our own ────────────────────────────────────────────────────

test("our own storage is told from a look-alike by its whole origin", () => {
	const path = "/storage/v1/object/public/post-media/u/my-files/a.pdf";
	assert.equal(isOwnSupabaseStorageUrl(`${OWN_SUPABASE}${path}`), true);
	for (const lookalike of [
		`https://own.example.test.evil.example${path}`,
		`https://evil.example/own.example.test${path}`,
		`https://own.example.test@evil.example${path}`,
		`https://evil.example${path}`,
		`http://own.example.test${path}`,
		`https://own.example.test:8443${path}`,
		`https://xown.example.test${path}`,
		`https://project.supabase.co${path}`,
		`${OWN_SUPABASE}/functions/v1/anything`,
	]) {
		assert.equal(isOwnSupabaseStorageUrl(lookalike), false, lookalike);
	}
});

test("a HighLevel address is HighLevel's domain or a name under it, never a look-alike", () => {
	for (const real of [
		"https://assets.cdn.filesafe.space/loc/media/a.png",
		"https://files.leadconnectorhq.com/file/0123456789abcdef01234567/a.png",
		"https://cdn.msgsndr.com/location/abc",
		"https://MSGSNDR.com/x",
		"https://services.leadconnectorhq.com/medias",
	]) {
		assert.equal(isGhlUrl(real), true, real);
	}
	for (const lookalike of [
		"https://msgsndr.com.evil.example/a.png",
		"https://notmsgsndr.com/a.png",
		"https://evilmsgsndr.com.example.org/a",
		"https://filesafe.space.evil.example/a.png",
		"https://evil.example/files.leadconnectorhq.com/a.png",
		"https://leadconnectorhq.com.evil.example/a.png",
		"https://xfilesafe.space/a.png",
		"http://169.254.169.254/msgsndr.com",
	]) {
		assert.equal(isGhlUrl(lookalike), false, lookalike);
	}
});

test("an address of our own is asked as given, and a redirect that leaves it is checked like any other", async () => {
	const own = `${OWN_SUPABASE}/storage/v1/object/public/post-media/u/my-files/notes.txt`;
	// Our own storage answering with a redirect to an internal address: refused, never asked.
	for (const target of ["http://169.254.169.254/latest/", "http://127.0.0.1:9000/x", "http://inside.example.test/x"]) {
		await withStandInNet(answers(200, {}, "secret"), { "inside.example.test": ["10.1.2.3"] }, async (s) => {
			await withFetch(
				() => new Response(null, { status: 302, headers: { location: target } }),
				async (asked) => {
					await assert.rejects(readTrustedOrPublicUrlBytes(own, isOwnDocumentAddress, { net: s.net }), refused, target);
					await assert.rejects(readStoredOrPublicUrlBytes(own, { net: s.net }), refused, target);
					assert.deepEqual(asked, [own, own], "fetch asked our own address only");
				},
			);
			assert.deepEqual(s.connects, [], target);
		});
	}
	// To a public address: followed, through the checked request.
	await withStandInNet(answers(200, { "content-type": "text/plain" }, "from the provider"), { "cdn.example.test": ["151.101.1.9"] }, async (s) => {
		await withFetch(
			(_url, init) => {
				assert.equal(init?.redirect, "manual", "a redirect from our own address is read by hand");
				return new Response(null, { status: 302, headers: { location: "https://cdn.example.test/file.txt" } });
			},
			async () => {
				const read = await readTrustedOrPublicUrlBytes(own, isOwnDocumentAddress, { net: s.net });
				assert.equal(new TextDecoder().decode(read.bytes), "from the provider");
			},
		);
		assert.deepEqual(s.connects.map((c) => c.addresses[0].address), ["151.101.1.9"]);
	});
	// A look-alike of our own storage is not ours: it goes through the check, and fetch is never used.
	await withStandInNet(answers(200, {}, "x"), { "own.example.test.evil.example": ["10.0.0.1"] }, async (s) => {
		const lookalike = "https://own.example.test.evil.example/storage/v1/object/public/post-media/u/my-files/notes.txt";
		await assert.rejects(readTrustedOrPublicUrlBytes(lookalike, isOwnDocumentAddress, { net: s.net }), refused);
		await assert.rejects(readStoredOrPublicUrlBytes(lookalike, { net: s.net }), refused);
		assert.deepEqual(s.connects, []);
	});
});

// ── The document import (source_add_from_url { mediaType: "document" }) ─────

/** addDocumentFromUrl as the tool calls it, on a stand-in network. */
function importDocument(fetchUrl: string, name: string, net: Parameters<typeof readStoredOrPublicUrlBytes>[1]) {
	const uploads: string[] = [];
	const work = addDocumentFromUrl(
		{ userId: "u1", fetchUrl, name },
		{
			read: (url) => readStoredOrPublicUrlBytes(url, { cap: MAX_DOCUMENT_BYTES, timeoutMs: 5_000, ...net }),
			upload: async (p) => {
				uploads.push(p.filename);
				return { url: `https://assets.cdn.filesafe.space/loc/media/${p.filename}`, ghl: { mediaId: "m1" } };
			},
		},
	);
	return { work, uploads };
}

test("the document import reads a public file and refuses an internal address, directly or by redirect", async () => {
	await withStandInNet(answers(200, { "content-type": "text/plain" }, "quarterly notes"), { "docs.example.test": ["93.184.216.7"] }, async (s) => {
		const { work, uploads } = importDocument("https://docs.example.test/notes.txt", "notes", { net: s.net });
		const added = await work;
		assert.equal(added.format, "text");
		assert.equal(added.charCount, "quarterly notes".length);
		assert.deepEqual(uploads, ["notes.txt"]);
	});

	const refusedImport = (e: unknown) => e instanceof DocumentUrlError && e.status === 422 && /not a public internet address/.test(e.message);
	for (const address of [
		"http://169.254.169.254/latest/meta-data/iam/security-credentials/role.txt",
		"http://localhost:3000/api/admin/session.txt",
		"http://127.0.0.1:54321/rest/v1/users.csv",
		"http://[::1]:8080/notes.md",
		"http://10.0.0.12/internal.pdf",
	]) {
		await withStandInNet(answers(200, { "content-type": "text/plain" }, "secret"), {}, async (s) => {
			const { work, uploads } = importDocument(address, "leak.txt", { net: s.net });
			await assert.rejects(work, refusedImport, address);
			assert.deepEqual(s.connects, [], address);
			assert.deepEqual(uploads, [], "nothing was stored");
		});
	}
	await withStandInNet(
		answers(302, { location: "http://169.254.169.254/latest/user-data.txt" }),
		{ "docs.example.test": ["93.184.216.7"] },
		async (s) => {
			const { work, uploads } = importDocument("https://docs.example.test/notes.txt", "notes", { net: s.net });
			await assert.rejects(work, refusedImport);
			assert.equal(s.asked.length, 1, "the redirect was not followed");
			assert.deepEqual(uploads, []);
		},
	);
});

test("the document import stops reading at the cap, with or without a Content-Length", async () => {
	const overCap = (e: unknown) => e instanceof DocumentUrlError && e.status === 413;
	// Declared: refused before the body is read.
	await withStandInNet(
		(_req, res) => {
			res.writeHead(200, { "content-type": "text/plain", "content-length": String(MAX_DOCUMENT_BYTES + 1) });
			res.write("x");
		},
		{ "docs.example.test": ["93.184.216.7"] },
		async (s) => {
			await assert.rejects(importDocument("https://docs.example.test/big.txt", "big", { net: s.net }).work, overCap);
		},
	);
	// Not declared (chunked): the read is cut off once it passes the cap, though the server never stops sending.
	let sent = 0;
	let hungUp = false;
	await withStandInNet(
		(_req, res) => {
			res.writeHead(200, { "content-type": "text/plain" });
			const chunk = Buffer.alloc(1024 * 1024, 0x61);
			const more = () => {
				if (hungUp) return;
				sent += chunk.byteLength;
				if (res.write(chunk)) setImmediate(more);
				else res.once("drain", more);
			};
			res.on("close", () => {
				hungUp = true;
			});
			more();
		},
		{ "docs.example.test": ["93.184.216.7"] },
		async (s) => {
			const { work, uploads } = importDocument("https://docs.example.test/endless.txt", "endless", { net: s.net });
			await assert.rejects(work, overCap);
			assert.deepEqual(uploads, []);
		},
	);
	assert.ok(sent > MAX_DOCUMENT_BYTES, "the server sent past the cap");
	assert.ok(sent < MAX_DOCUMENT_BYTES * 3, `the read stopped near the cap (${sent} bytes sent)`);
});

test("the document import reads our own storage as our own, and a look-alike host as anyone's", async () => {
	const staged = `${OWN_SUPABASE}/storage/v1/object/public/post-media/u1/p/posts/documents/abc.txt`;
	await withFetch(
		() => new Response("staged text", { headers: { "content-type": "text/plain" } }),
		async (asked) => {
			const added = await importDocument(staged, "abc", {}).work;
			assert.equal(added.charCount, "staged text".length);
			assert.deepEqual(asked, [staged]);
		},
	);
	await withStandInNet(answers(200, {}, "x"), { "own.example.test.evil.example": ["192.168.4.4"] }, async (s) => {
		const { work } = importDocument("https://own.example.test.evil.example/storage/v1/object/public/post-media/u1/abc.txt", "abc", { net: s.net });
		await assert.rejects(work, DocumentUrlError);
		assert.deepEqual(s.connects, []);
	});
});

test("a stored document's read does not follow a redirect to a private address", async () => {
	const url = "https://assets.cdn.filesafe.space/loc/media/notes.txt";
	await withStandInNet(
		answers(302, { location: "http://169.254.169.254/latest/meta-data/" }),
		{ "assets.cdn.filesafe.space": ["151.101.1.9"] },
		async (s) => {
			await assert.rejects(fetchDocumentText(url, { name: "notes.txt" }, s.net), /Could not read document/);
			assert.equal(s.asked.length, 1);
			assert.deepEqual(s.connects.map((c) => c.addresses[0].address), ["151.101.1.9"]);
		},
	);
	// A document with nothing in it reads as no text, not as a failure.
	await withStandInNet(answers(200, {}, ""), { "assets.cdn.filesafe.space": ["151.101.1.9"] }, async (s) => {
		assert.equal(await fetchDocumentText(url, { name: "notes.txt" }, s.net), "");
	});
});

// ── Other reads that took an address from a user ────────────────────────────

test("the server reads a compose image's size only through the reader it is given", async () => {
	// A 1x1 PNG header is enough for the size.
	const png = new Uint8Array(24);
	png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 3, 0, 0, 0, 4, 0]);
	assert.deepEqual(imageSizeFromBytes(png), { width: 768, height: 1024 });
	await withFetch(
		() => new Response(png),
		async (asked) => {
			assert.equal(await probeComposeImageSize("http://169.254.169.254/latest/meta-data/"), null);
			assert.deepEqual(asked, [], "with no reader, the server asks nothing");
			assert.deepEqual(await probeComposeImageSize("https://cdn.example.test/a.png", async () => png.buffer as ArrayBuffer), { width: 768, height: 1024 });
			assert.equal(
				await probeComposeImageSize("http://10.0.0.1/a.png", async () => {
					throw new UrlReadError("refused", "not public");
				}),
				null,
				"a refused read is no size, not an error",
			);
			assert.deepEqual(asked, []);
		},
	);
});

test("a Salad box cannot name a private address as its control address", () => {
	assert.equal(saladControlUrl("salad-vision-1", "https://group.salad.cloud/"), "https://group.salad.cloud");
	for (const address of [
		"http://169.254.169.254/latest",
		"http://127.0.0.1:8080",
		"http://localhost:3000",
		"http://10.0.0.5",
		"http://[::1]:9000",
		"http://2130706433",
		"https://user:pass@group.salad.cloud",
		"file:///etc/passwd",
	]) {
		assert.equal(saladControlUrl("salad-vision-1", address), null, address);
	}
});

test("the reads that took a user's address no longer use a plain fetch", () => {
	const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
	const code = (path: string) =>
		read(path)
			.split("\n")
			.filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
			.join("\n");
	for (const path of [
		"lib/mcp/document-from-url.ts",
		"lib/mcp/create-document.ts",
		"lib/pipeline/agent/gather-sources.ts",
		"lib/ai-content/collage-server.ts",
		"lib/storage/generated-save-to.ts",
		"integrations/highlevel/file-generated.ts",
		"integrations/highlevel/media-relocate.ts",
		"integrations/highlevel/shared-ledger-sync.ts",
	]) {
		assert.doesNotMatch(code(path), /(^|[^.\w])fetch\(/, `${path} reads with a plain fetch`);
		assert.doesNotMatch(code(path), /publicOnly:\s*false/, `${path} turns the public-address check off`);
	}
	// The tool gives the import a guarded read, never fetch itself.
	const tool = code("lib/mcp/tools/sources.ts");
	assert.match(tool, /read: \(url\) => readStoredOrPublicUrlBytes\(url, \{ cap: MAX_DOCUMENT_BYTES/);
	assert.doesNotMatch(tool, /^\s*fetch,\s*$/m);
	// The server's callers of the compose size probe pass the guarded reader.
	assert.match(code("lib/mcp/relay.ts"), /keepSceneComposeFields\(\{\s*read: readComposeImage,/);
	assert.match(code("lib/ai-content/compose.ts"), /probeComposeImageSize\(images\[0\] \?\? "", readComposeImage\)/);
	assert.match(code("lib/ai-content/compose.ts"), /keepSceneComposeFields\(\{\s*read: readComposeImage,/);
	// The person's own Space is never followed through a redirect, and a wake goes through the guard.
	// Not "error": the site's runtime refuses that word before it sends anything.
	assert.equal(OWN_CLOUD_REDIRECT, "manual");
	assert.match(code("lib/translate/on-fleet.ts"), /redirect: OWN_CLOUD_REDIRECT as RequestRedirect,/);
	assert.match(code("lib/website/own-machine.ts"), /redirect: OWN_CLOUD_REDIRECT,/);
	assert.match(code("lib/fleet/own-cloud.ts"), /return publicFetch\(url, init\);/);
});

test("no call of the server's says redirect: \"error\", which the site's host refuses before anything is sent", () => {
	const said = ["app", "lib", "integrations"].flatMap((folder) =>
		readdirSync(join(process.cwd(), folder), { recursive: true, encoding: "utf8" })
			.filter((file) => /\.tsx?$/.test(file) && /redirect:\s*["']error["']/.test(readFileSync(join(process.cwd(), folder, file), "utf8")))
			.map((file) => join(folder, file)),
	);
	assert.deepEqual(said, []);
});

test.after(() => {
	globalThis.fetch = realFetch;
});
