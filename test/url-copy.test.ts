/**
 * A copy of a file at a URL onto HighLevel reads the file's bytes on our server
 * and uploads them (`hosted: "false"` with a file part). HighLevel's import by
 * URL (`hosted: "true"` with a `fileUrl`) makes an entry whose address is still
 * the source URL, not a copy (seen on production 2026-11-18), so no path sends
 * one any more.
 *
 * These tests hold the reader (lib/util/url-bytes.ts: the cap, public addresses only,
 * each request sent to the address checked, redirects checked, failures named),
 * each copy (integrations/highlevel/url-copy.ts and uploadToGhlMediaLibraryByUrl), and what the
 * callers do when a copy fails. No network: a public-only read gets stand-ins
 * for the resolver and the socket (test/helpers/public-net.ts), which send
 * every request to a local server, and fetch, used only for an address of our
 * own, is stubbed.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { uploadToGhlMediaLibraryByUrl } from "../integrations/highlevel/media-upload";
import {
	type CopyEntry,
	highLevelCopyFields,
	uploadForUserByUrl,
	uploadToCampaignFolderByUrl,
	uploadToSharedGhlByUrl,
	type UrlCopyDeps,
} from "../integrations/highlevel/url-copy";
import { importMediaLinkServerSide } from "../lib/mcp/hosted-import";
import { readUrlBytes, URL_COPY_MAX_BYTES, UrlReadError } from "../lib/util/url-bytes";
import { requireHighLevelCopy } from "../integrations/highlevel/shared-storage";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";
import { type AccountUploadResult } from "../lib/storage/account-upload-result";
import { waitFor, withStandInNet } from "./helpers/public-net";

// This site's shared HighLevel location, as Action Editor's own sites set it.
process.env.GHL_SHARED_LOCATION_ID = SHARED_GHL_LOCATION_ID;

// Nothing here may reach a database or the network. The side writes after a
// copy (ledger, the storage rules' shadow check) find no Supabase and stop,
// and any fetch a test did not stub fails.
delete process.env.PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.STORAGE_USAGE_ENFORCE;
const noNetwork = (async (input: unknown) => {
	throw new Error(`no network in this test: ${String(input)}`);
}) as typeof fetch;
globalThis.fetch = noNetwork;

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const USER = "user-1";
const SOURCE = "http://93.184.216.7/media/clip.mp4";
const SUPABASE_SOURCE = "https://abc.supabase.co/storage/v1/object/public/post-media/user-1/p-1/posts/clip.mp4";
const SUPABASE_COPY = "https://abc.supabase.co/storage/v1/object/public/post-media/my-files/user-1/clip.mp4";
const HL_COPY = "https://files.leadconnectorhq.com/file/0123456789abcdef01234567/clip.mp4";
const OWN_LOCATION = "loc-own";

type Call = { url: string; init?: RequestInit };

/** Runs `fn` with fetch answering from `answer`, and hands it the calls made. */
async function withFetch<T>(
	answer: (url: string, init?: RequestInit) => Response | Promise<Response>,
	fn: (calls: Call[]) => Promise<T>,
): Promise<T> {
	const calls: Call[] = [];
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		calls.push({ url: String(input), init });
		return answer(String(input), init);
	}) as typeof fetch;
	try {
		return await fn(calls);
	} finally {
		globalThis.fetch = noNetwork;
	}
}

const failsWith = (reason: string) => (err: unknown) => {
	assert.ok(err instanceof UrlReadError, `a UrlReadError, not ${String(err)}`);
	assert.equal(err.reason, reason);
	return true;
};

/** A stand-in server that answers every request with `status`, `headers` and `body`. */
const answers =
	(status: number, headers: Record<string, string> = {}, body: Uint8Array | string = "") =>
	(_req: IncomingMessage, res: ServerResponse) => {
		res.writeHead(status, headers);
		res.end(body);
	};

const REFUSED = "the address does not resolve to a public http(s) address, so it was not read";

// ── The reader ──────────────────────────────────────────────────────────────

test("a read returns the bytes and their type, asked of the address checked", async () => {
	await withStandInNet(answers(200, { "content-type": "video/mp4" }, new Uint8Array([1, 2, 3])), {}, async (s) => {
		const out = await readUrlBytes(SOURCE, { net: s.net });
		assert.deepEqual([...new Uint8Array(out.bytes)], [1, 2, 3]);
		assert.equal(out.contentType, "video/mp4");
		assert.deepEqual(s.lookups, [], "an IP address is its own answer");
		assert.deepEqual(s.connects, [
			{ addresses: [{ address: "93.184.216.7", family: 4 }], port: 80, hostname: "93.184.216.7", tls: false },
		]);
		assert.deepEqual(
			s.asked.map((a) => [a.method, a.path, a.headers.host, a.headers["accept-encoding"], a.headers.connection]),
			[["GET", "/media/clip.mp4", "93.184.216.7", "identity", "close"]],
		);
	});
});

test("a host name is looked up once, and the read goes to that answer, not to a later lookup's", async () => {
	// Public to the check and loopback a moment later: what a check before fetch let through.
	const rebinding = (nth: number) => (nth === 1 ? ["151.101.1.9"] : ["127.0.0.1"]);
	await withStandInNet(answers(200, {}, new Uint8Array([4, 2])), { "media.example.test": rebinding }, async (s) => {
		const out = await readUrlBytes("https://media.example.test/clip.mp4", { net: s.net });
		assert.equal(out.bytes.byteLength, 2);
		assert.deepEqual(s.lookups, ["media.example.test"]);
		assert.deepEqual(s.connects, [
			{ addresses: [{ address: "151.101.1.9", family: 4 }], port: 443, hostname: "media.example.test", tls: true },
		]);
		assert.equal(s.asked[0].headers.host, "media.example.test", "the Host header is the URL's host, not the address");
	});
});

test("an answer whose Content-Length is over the cap is refused before its body is read", async () => {
	const declared = 300 * 1024 * 1024;
	let hungUp = false;
	await withStandInNet(
		(_req, res) => {
			res.on("close", () => {
				hungUp = true;
			});
			res.writeHead(200, { "content-length": String(declared) });
			// One piece, then nothing until the reader hangs up.
			res.write(new Uint8Array(1024));
		},
		{},
		async (s) => {
			await assert.rejects(readUrlBytes(SOURCE, { net: s.net }), (err: unknown) => {
				failsWith("too-large")(err);
				assert.equal((err as UrlReadError).declared, declared);
				assert.match((err as Error).message, /over the 200 MB a copy reads into memory, so it was not copied/);
				return true;
			});
			await waitFor(() => hungUp);
		},
	);
	assert.equal(URL_COPY_MAX_BYTES, 200 * 1024 * 1024);
});

test("a body that passes the cap with no Content-Length is cancelled there", async () => {
	let pieces = 0;
	let hungUp = false;
	await withStandInNet(
		(_req, res) => {
			res.writeHead(200);
			const tick = setInterval(() => {
				if (hungUp) {
					clearInterval(tick);
				} else if (pieces >= 100) {
					clearInterval(tick);
					res.end();
				} else {
					pieces += 1;
					res.write(new Uint8Array(4).fill(7));
				}
			}, 2);
			res.on("close", () => {
				hungUp = true;
				clearInterval(tick);
			});
		},
		{},
		async (s) => {
			await assert.rejects(readUrlBytes(SOURCE, { cap: 10, net: s.net }), (err: unknown) => {
				failsWith("too-large")(err);
				assert.equal((err as UrlReadError).declared, null);
				return true;
			});
			await waitFor(() => hungUp);
		},
	);
	assert.ok(pieces < 100, `the read stopped at the cap (${pieces} of 100 pieces sent)`);
});

test("an address that is not public is never asked, and a name is looked up at most once", async () => {
	await withStandInNet(
		answers(200, {}, "secret"),
		{
			"private.example.test": ["10.0.0.5"],
			"mixed.example.test": ["93.184.216.7", "127.0.0.1"],
			"mapped.example.test": ["::ffff:169.254.169.254"],
		},
		async (s) => {
			for (const url of [
				"http://10.0.0.5/a.mp4",
				"http://127.0.0.1:54321/a.mp4",
				"http://169.254.169.254/latest/meta-data/",
				"http://localhost/a.mp4",
				"http://[::1]/a.mp4",
				"http://[::ffff:127.0.0.1]/a.mp4",
				"http://[fd00::1]/a.mp4",
				"http://0.0.0.0/a.mp4",
				"file:///etc/passwd",
				"ftp://93.184.216.7/a.mp4",
				"http://user:secret@93.184.216.7/a.mp4",
				"not a url",
			]) {
				await assert.rejects(
					readUrlBytes(url, { net: s.net }),
					(err: unknown) => {
						failsWith("refused")(err);
						assert.equal((err as Error).message, REFUSED, "names no URL");
						return true;
					},
					url,
				);
			}
			assert.deepEqual(s.lookups, [], "an IP address, a local name or a URL that is not http(s) needs no lookup");
			const names = ["private.example.test", "mixed.example.test", "mapped.example.test", "unknown.example.test"];
			for (const name of names) {
				await assert.rejects(readUrlBytes(`https://${name}/a.mp4`, { net: s.net }), failsWith("refused"), name);
			}
			assert.deepEqual(s.lookups, names);
			assert.deepEqual([s.connects, s.asked], [[], []], "nothing was connected to or asked");
		},
	);
});

test("a redirect is checked before it is followed", async () => {
	await withStandInNet(answers(302, { location: "http://169.254.169.254/latest/meta-data/" }), {}, async (s) => {
		await assert.rejects(readUrlBytes(SOURCE, { net: s.net }), failsWith("refused"));
		assert.deepEqual(s.asked.map((a) => a.path), ["/media/clip.mp4"], "only the first address was asked");
		assert.equal(s.connects.length, 1);
	});

	// A redirect to a name that answers loopback by now: each lookup is checked.
	await withStandInNet(
		answers(302, { location: "http://media.example.test/next.mp4" }),
		{ "media.example.test": (nth) => (nth === 1 ? ["151.101.1.9"] : ["127.0.0.1"]) },
		async (s) => {
			await assert.rejects(readUrlBytes("http://media.example.test/clip.mp4", { net: s.net }), failsWith("refused"));
			assert.deepEqual(s.lookups, ["media.example.test", "media.example.test"]);
			assert.deepEqual(s.connects.map((c) => c.addresses), [[{ address: "151.101.1.9", family: 4 }]]);
		},
	);

	const next = "http://151.101.1.9/media/clip.mp4";
	await withStandInNet(
		(req, res) => {
			if (req.headers.host === "93.184.216.7") {
				res.writeHead(301, { location: next });
				res.end();
			} else {
				res.writeHead(200);
				res.end(new Uint8Array([9, 9]));
			}
		},
		{},
		async (s) => {
			const out = await readUrlBytes(SOURCE, { net: s.net });
			assert.equal(out.bytes.byteLength, 2);
			assert.deepEqual(s.connects.map((c) => c.addresses[0].address), ["93.184.216.7", "151.101.1.9"]);
			assert.deepEqual(s.asked.map((a) => [a.headers.host, a.path]), [
				["93.184.216.7", "/media/clip.mp4"],
				["151.101.1.9", "/media/clip.mp4"],
			]);
		},
	);

	let hop = 0;
	await withStandInNet(
		(_req, res) => {
			hop += 1;
			res.writeHead(307, { location: `http://151.101.1.9/hop-${hop}` });
			res.end();
		},
		{},
		async (s) => {
			await assert.rejects(readUrlBytes(SOURCE, { net: s.net }), (err: unknown) => {
				failsWith("refused")(err);
				assert.match((err as Error).message, /redirected more than 5 times/);
				return true;
			});
			assert.equal(s.asked.length, 6);
		},
	);
});

test("an answer that is not a success, no answer, and no bytes each fail with their reason", async () => {
	await withStandInNet(answers(404, {}, "gone"), {}, async (s) => {
		await assert.rejects(readUrlBytes(SOURCE, { net: s.net }), (err: unknown) => {
			failsWith("status")(err);
			assert.equal((err as UrlReadError).status, 404);
			assert.equal((err as Error).message, "the address answered 404");
			return true;
		});
	});
	await withStandInNet(
		(req) => {
			req.socket.destroy();
		},
		{},
		async (s) => {
			await assert.rejects(readUrlBytes(SOURCE, { net: s.net }), (err: unknown) => {
				failsWith("unanswered")(err);
				assert.equal((err as UrlReadError).detail, "fetch failed");
				assert.equal((err as Error).message, "the address did not answer (fetch failed)");
				return true;
			});
		},
	);
	await withStandInNet(answers(200, {}, new Uint8Array(0)), {}, async (s) => {
		await assert.rejects(readUrlBytes(SOURCE, { net: s.net }), failsWith("empty"));
	});
});

test("a read that takes too long is given up, from opening the connection to the last byte", async () => {
	// No answer at all.
	await withStandInNet(
		() => {},
		{},
		async (s) => {
			await assert.rejects(readUrlBytes(SOURCE, { timeoutMs: 50, net: s.net }), (err: unknown) => {
				failsWith("unanswered")(err);
				assert.match((err as Error).message, /^the address did not answer \(/);
				return true;
			});
		},
	);
	// The headers, then a body that stops.
	await withStandInNet(
		(_req, res) => {
			res.writeHead(200, { "content-length": "100" });
			res.write(new Uint8Array(10));
		},
		{},
		async (s) => {
			await assert.rejects(readUrlBytes(SOURCE, { timeoutMs: 50, net: s.net }), (err: unknown) => {
				failsWith("unanswered")(err);
				assert.match((err as Error).message, /^the address stopped answering \(/);
				return true;
			});
		},
	);
	// A connection that never opens: the request is never written out.
	// AbortSignal.timeout does not keep the process alive on its own.
	const alive = setTimeout(() => {}, 5_000);
	try {
		const stalled = new Duplex({
			read() {
				// Nothing ever arrives.
			},
			write() {
				// Never written: the callback is not called.
			},
		});
		await assert.rejects(readUrlBytes(SOURCE, { timeoutMs: 50, net: { connect: () => stalled } }), failsWith("unanswered"));
		assert.equal(stalled.destroyed, true, "its socket was closed");
	} finally {
		clearTimeout(alive);
	}
});

test("a body the server compresses although asked not to is read as the file's own bytes", async () => {
	const file = new Uint8Array(4096).map((_, i) => i % 251);
	await withStandInNet(
		answers(200, { "content-encoding": "gzip", "content-type": "audio/wav" }, gzipSync(file)),
		{},
		async (s) => {
			const out = await readUrlBytes(SOURCE, { net: s.net });
			assert.deepEqual(new Uint8Array(out.bytes), file);
			assert.equal(out.contentType, "audio/wav");
			assert.equal(s.asked[0].headers["accept-encoding"], "identity");
		},
	);
});

test("publicOnly false reads an address of our own as given (the move back's ledger URL)", async () => {
	const own = "http://127.0.0.1:54321/storage/v1/object/public/post-media/x.mp4";
	await withFetch(
		() => new Response(new Uint8Array([5])),
		async (calls) => {
			const out = await readUrlBytes(own, { publicOnly: false });
			assert.equal(out.bytes.byteLength, 1);
			assert.deepEqual(calls.map((c) => [c.url, c.init?.redirect]), [[own, undefined]]);
		},
	);
});

// ── The check on HighLevel's answer ────────────────────────────────────────

test("an answer that is not HighLevel's own address fails, once the entry it made is deleted", async () => {
	const dropped: string[] = [];
	const drop = async (id: string) => {
		dropped.push(id);
	};
	assert.equal(await requireHighLevelCopy({ url: HL_COPY, mediaId: "m-1" }, "Copy", drop), HL_COPY);
	assert.deepEqual(dropped, []);

	await assert.rejects(
		requireHighLevelCopy({ url: SOURCE, mediaId: "m-2" }, "Copy", drop),
		/Copy: HighLevel did not return a CDN URL \(http:\/\/93\.184\.216\.7\/media\/clip\.mp4\), so the file was not copied onto storage; the entry it made \(m-2\) was deleted/,
	);
	assert.deepEqual(dropped, ["m-2"]);

	await assert.rejects(
		requireHighLevelCopy({ url: SOURCE, mediaId: "m-3" }, "Copy", async () => {
			throw new Error("GHL media delete failed (429): Too many requests");
		}),
		/HighLevel would not delete the entry it made \(m-3\): GHL media delete failed \(429\)/,
	);
	await assert.rejects(
		requireHighLevelCopy({ url: SOURCE, mediaId: "" }, "Copy", drop),
		/HighLevel gave no media id for the entry it made, so it could not be deleted/,
	);
	assert.deepEqual(dropped, ["m-2"], "nothing to delete without an id");
});

// ── The copies ──────────────────────────────────────────────────────────────

/** What a copy reads: four bytes of `contentType`, or the failure given. */
function reader(answer: { contentType?: string | null; fail?: Error } = {}) {
	const urls: string[] = [];
	const read: typeof readUrlBytes = async (url) => {
		urls.push(url);
		if (answer.fail) throw answer.fail;
		return { bytes: new Uint8Array([1, 2, 3, 4]).buffer, contentType: answer.contentType === undefined ? "video/mp4" : answer.contentType };
	};
	return { read, urls };
}

type Sent = { to: string; filename: string; contentType: string; bytes: number[] };

/** Doubles of the byte uploaders, which record what they were sent and answer as told. */
function uploaders(answers: {
	own?: Partial<AccountUploadResult> | null;
	shared?: Partial<AccountUploadResult> | Error;
	campaign?: { mediaId: string; url: string } | Error;
	refuseDelete?: boolean;
}) {
	const sent: Sent[] = [];
	const dropped: CopyEntry[] = [];
	const supabase: Array<{ filename: string; contentType: string; bytes: number[]; cause: unknown; kind?: string }> = [];
	const bytesOf = (b: ArrayBuffer) => [...new Uint8Array(b)];
	const deps: UrlCopyDeps = {
		tryUserGhlUpload: async (_user, filename, contentType, bytes) => {
			if (answers.own === undefined || answers.own === null) return null;
			sent.push({ to: "own", filename, contentType, bytes: bytesOf(bytes) });
			return { url: HL_COPY, storage: "ghl", ghl: { mediaId: "m-own", locationId: OWN_LOCATION }, ...answers.own };
		},
		uploadToSharedGhl: async (_user, filename, contentType, bytes) => {
			sent.push({ to: "shared", filename, contentType, bytes: bytesOf(bytes) });
			if (answers.shared instanceof Error) throw answers.shared;
			return { url: HL_COPY, storage: "ghl", ghl: { mediaId: "m-shared", locationId: SHARED_GHL_LOCATION_ID }, ...answers.shared };
		},
		uploadToCampaignFolder: async ({ filename, contentType, bytes }) => {
			sent.push({ to: "campaigns", filename, contentType, bytes: bytesOf(bytes) });
			if (answers.campaign instanceof Error) throw answers.campaign;
			return answers.campaign ?? { mediaId: "m-campaign", url: HL_COPY };
		},
		// Stands in for the folder the person chose in their own storage.
		keepInOwnFolder: async (input) => {
			supabase.push({ filename: input.filename, contentType: input.contentType, bytes: bytesOf(input.bytes), cause: input.cause });
			return { url: SUPABASE_COPY, storage: "supabase", supabase: { bucket: "post-media", path: "my-files/user-1/clip.mp4" } };
		},
		dropEntry: async (entry) => {
			dropped.push(entry);
			if (answers.refuseDelete) throw new Error("GHL media delete failed (429): Too many requests");
		},
	};
	return { deps, sent, dropped, supabase };
}

test("a copy for a user reads the file once and uploads its bytes to their own location", async () => {
	const r = reader();
	const up = uploaders({ own: {} });
	const out = await uploadForUserByUrl({ internalUserId: USER, filename: "clip.mp4", fileUrl: SOURCE }, { ...up.deps, readUrlBytes: r.read });
	assert.equal(out.url, HL_COPY);
	assert.deepEqual(out.ghl, { mediaId: "m-own", locationId: OWN_LOCATION });
	assert.deepEqual(r.urls, [SOURCE]);
	assert.deepEqual(up.sent, [{ to: "own", filename: "clip.mp4", contentType: "video/mp4", bytes: [1, 2, 3, 4] }]);
	assert.deepEqual([up.dropped, up.supabase], [[], []]);
});

test("the user's location answering with a link: its entry is deleted, and the shared location copies", async () => {
	const r = reader();
	const up = uploaders({ own: { url: SOURCE, ghl: { mediaId: "m-link", locationId: OWN_LOCATION } }, shared: {} });
	const out = await uploadForUserByUrl({ internalUserId: USER, filename: "clip.mp4", fileUrl: SOURCE }, { ...up.deps, readUrlBytes: r.read });
	assert.equal(out.url, HL_COPY);
	assert.equal(out.ghl?.locationId, SHARED_GHL_LOCATION_ID);
	assert.deepEqual(up.dropped, [{ internalUserId: USER, locationId: OWN_LOCATION, mediaId: "m-link" }]);
	assert.deepEqual(up.sent.map((s) => [s.to, s.bytes.length]), [["own", 4], ["shared", 4]]);
	assert.deepEqual(r.urls, [SOURCE], "read once for both tries");
});

test("no location of their own: the bytes go to their folder of the shared location", async () => {
	const r = reader({ contentType: null });
	const up = uploaders({ shared: {} });
	const out = await uploadForUserByUrl({ internalUserId: USER, filename: "clip.mp4", fileUrl: SOURCE }, { ...up.deps, readUrlBytes: r.read });
	assert.equal(out.url, HL_COPY);
	assert.deepEqual(up.sent, [{ to: "shared", filename: "clip.mp4", contentType: "application/octet-stream", bytes: [1, 2, 3, 4] }]);
});

test("the shared location answering with a link: its entry is deleted and the bytes go to Supabase", async () => {
	const up = uploaders({ shared: { url: SOURCE, ghl: { mediaId: "m-link", locationId: SHARED_GHL_LOCATION_ID } } });
	const out = await uploadForUserByUrl(
		{ internalUserId: USER, filename: "clip.mp4", fileUrl: SOURCE },
		{ ...up.deps, readUrlBytes: reader().read },
	);
	assert.deepEqual([out.storage, out.url], ["supabase", SUPABASE_COPY]);
	assert.deepEqual(up.dropped, [{ internalUserId: USER, locationId: SHARED_GHL_LOCATION_ID, mediaId: "m-link" }]);
	assert.equal(up.supabase.length, 1);
	assert.deepEqual(up.supabase[0].bytes, [1, 2, 3, 4], "the bytes already read, not the URL");
	assert.match(String((up.supabase[0].cause as Error).message), /did not return a CDN URL[\s\S]*the entry it made \(m-link\) was deleted/);
});

test("a file already in our Supabase stays there when shared HighLevel fails", async () => {
	const up = uploaders({ shared: new Error("Shared GHL media upload failed (503): down") });
	await assert.rejects(
		uploadForUserByUrl({ internalUserId: USER, filename: "render.mp4", fileUrl: SUPABASE_SOURCE }, { ...up.deps, readUrlBytes: reader().read }),
		/Shared GHL media upload failed \(503\)/,
	);
	assert.deepEqual(up.supabase, [], "no second Supabase copy");
});

test("a file that cannot be read is copied nowhere", async () => {
	for (const fail of [
		new UrlReadError("too-large", "the address answers with 314572800 bytes, over the 200 MB a copy reads into memory, so it was not copied", { declared: 314572800 }),
		new UrlReadError("refused", "the address does not resolve to a public http(s) address, so it was not read"),
		new UrlReadError("status", "the address answered 403", { status: 403 }),
	]) {
		const up = uploaders({ own: {}, shared: {} });
		const r = reader({ fail });
		await assert.rejects(
			uploadForUserByUrl({ internalUserId: USER, filename: "clip.mp4", fileUrl: SOURCE }, { ...up.deps, readUrlBytes: r.read }),
			(err: unknown) => err === fail,
		);
		await assert.rejects(uploadToSharedGhlByUrl(USER, "clip.mp4", SOURCE, { ...up.deps, readUrlBytes: r.read }), (err: unknown) => err === fail);
		await assert.rejects(
			uploadToCampaignFolderByUrl({ filename: "clip.mp4", fileUrl: SOURCE }, { ...up.deps, readUrlBytes: r.read }),
			(err: unknown) => err === fail,
		);
		assert.deepEqual([up.sent, up.supabase, up.dropped], [[], [], []], fail.reason);
	}
});

test("a copy into the shared location uploads the bytes, and a link answer is deleted and fails", async () => {
	const ok = uploaders({ shared: {} });
	const out = await uploadToSharedGhlByUrl(USER, "clip.mp4", SOURCE, { ...ok.deps, readUrlBytes: reader().read });
	assert.equal(out.url, HL_COPY);
	assert.deepEqual(ok.sent.map((s) => [s.to, s.contentType, s.bytes]), [["shared", "video/mp4", [1, 2, 3, 4]]]);

	const link = uploaders({ shared: { url: SOURCE, ghl: { mediaId: "m-link", locationId: SHARED_GHL_LOCATION_ID } } });
	await assert.rejects(uploadToSharedGhlByUrl(USER, "clip.mp4", SOURCE, { ...link.deps, readUrlBytes: reader().read }), /the entry it made \(m-link\) was deleted/);
	assert.deepEqual(link.dropped, [{ internalUserId: USER, locationId: SHARED_GHL_LOCATION_ID, mediaId: "m-link" }]);

	const stuck = uploaders({ shared: { url: SOURCE, ghl: { mediaId: "m-stuck", locationId: SHARED_GHL_LOCATION_ID } }, refuseDelete: true });
	await assert.rejects(
		uploadToSharedGhlByUrl(USER, "clip.mp4", SOURCE, { ...stuck.deps, readUrlBytes: reader().read }),
		/HighLevel would not delete the entry it made \(m-stuck\)/,
	);
});

test("a campaign copy hands the bytes it read to the campaign folder upload", async () => {
	const up = uploaders({});
	const out = await uploadToCampaignFolderByUrl({ filename: "ref.mp4", fileUrl: SOURCE }, { ...up.deps, readUrlBytes: reader({ contentType: "video/quicktime" }).read });
	assert.deepEqual(out, { mediaId: "m-campaign", url: HL_COPY });
	assert.deepEqual(up.sent, [{ to: "campaigns", filename: "ref.mp4", contentType: "video/quicktime", bytes: [1, 2, 3, 4] }]);
});

test("a Media Library copy uploads the bytes, and a link answer is deleted and fails", async () => {
	const sent: Array<{ locationId: string; contentType: string; bytes: number }> = [];
	const dropped: string[] = [];
	const deps = (url: string) => ({
		readUrlBytes: reader().read,
		uploadToGhlMediaLibrary: async (p: { locationId: string; filename: string; contentType: string; bytes: ArrayBuffer }) => {
			sent.push({ locationId: p.locationId, contentType: p.contentType, bytes: p.bytes.byteLength });
			return { mediaId: "m-lib", url, name: p.filename, locationId: p.locationId, raw: { fileId: "m-lib", url } };
		},
		dropEntry: async (id: string) => {
			dropped.push(id);
		},
	});
	const params = { internalUserId: USER, locationId: OWN_LOCATION, filename: "render.mp4", fileUrl: SUPABASE_SOURCE };
	const out = await uploadToGhlMediaLibraryByUrl(params, deps(HL_COPY));
	assert.equal(out.url, HL_COPY);
	assert.deepEqual(sent, [{ locationId: OWN_LOCATION, contentType: "video/mp4", bytes: 4 }]);
	assert.deepEqual(dropped, []);

	await assert.rejects(uploadToGhlMediaLibraryByUrl(params, deps(SUPABASE_SOURCE)), /Media Library copy: HighLevel did not return a CDN URL[\s\S]*\(m-lib\) was deleted/);
	assert.deepEqual(dropped, ["m-lib"]);

	sent.length = 0;
	await assert.rejects(
		uploadToGhlMediaLibraryByUrl(params, { ...deps(HL_COPY), readUrlBytes: reader({ fail: new UrlReadError("empty", "no bytes") }).read }),
		UrlReadError,
	);
	assert.deepEqual(sent, [], "nothing uploaded");
});

test("every uploader a copy uses sends a file part with hosted false, and no code sends hosted true", () => {
	const whop = read("integrations/highlevel/shared-storage.ts");
	const library = read("integrations/highlevel/media-upload.ts");
	const body = (src: string, name: string) => {
		const start = src.indexOf(`export async function ${name}(`);
		assert.ok(start >= 0, name);
		const end = src.indexOf("\nexport ", start + 1);
		return src.slice(start, end < 0 ? undefined : end);
	};
	for (const [src, name] of [
		[whop, "tryUserGhlUpload"],
		[whop, "uploadToSharedGhl"],
		[whop, "uploadToCampaignFolder"],
		[library, "uploadToGhlMediaLibrary"],
	] as const) {
		const fn = body(src, name);
		assert.match(fn, /form\.append\("hosted", "false"\);/, name);
		assert.match(fn, /form\.append\(\s*"file",\s*new Blob\(\[(params\.)?bytes\]/, name);
		assert.doesNotMatch(fn, /append\("fileUrl"/, name);
	}

	// Whole tree, comments aside: a hosted import is only ever a link.
	const offenders: string[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
			const rel = `${dir}/${entry.name}`;
			if (entry.isDirectory()) {
				if (entry.name !== "node_modules" && !entry.name.startsWith(".")) walk(rel);
			} else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) {
				const src = read(rel);
				if (
					/append\(\s*["']hosted["']\s*,\s*["']true["']/.test(src) ||
					/["']?hosted["']?\s*:\s*["']true["']\s*,?\s*$/m.test(src) ||
					/append\(\s*["']fileUrl["']/.test(src)
				) {
					offenders.push(rel);
				}
			}
		}
	};
	for (const dir of ["lib", "app", "scripts", "packages/actioneditor-editor", "workers/gpu-panel"]) walk(dir);
	assert.deepEqual(offenders, []);
});

// ── What callers do with a copy that did not happen ────────────────────────

test("a confirmed render records only a copy on HighLevel's own address as its HighLevel file", () => {
	assert.equal(highLevelCopyFields({ url: SUPABASE_COPY, storage: "supabase", supabase: { bucket: "post-media", path: "p" } }), null);
	assert.equal(highLevelCopyFields({ url: SUPABASE_SOURCE, storage: "ghl", ghl: { mediaId: "m-link", locationId: SHARED_GHL_LOCATION_ID } }), null);
	assert.deepEqual(highLevelCopyFields({ url: HL_COPY, storage: "ghl", ghl: { mediaId: "m-1", locationId: SHARED_GHL_LOCATION_ID } }), {
		ghl_url: HL_COPY,
		ghl_media_id: "m-1",
		ghl_location_id: SHARED_GHL_LOCATION_ID,
	});

	// A render is no longer uploaded to Supabase first, so the confirm routes copy
	// nothing from the browser's file_url.
	const route = read("app/api/editor/shotstack/confirm-upload/route.ts");
	assert.doesNotMatch(route, /uploadForUserByUrl|highLevelCopyFields/);
	const presigned = read("lib/upload/presigned.ts");
	assert.doesNotMatch(presigned, /copyUrlToHighLevel/);
	// A confirm that names none of the places a render can go is a page from before then.
	assert.match(
		presigned,
		/if \(!body\.upload_ref && !body\.output_token && !\(body\.ghl_direct && body\.ghl_url\)\) \{[\s\S]{0,200}code: "reload"/,
	);
});

test("a link import reports a copy as hosted, and anything else as the link it is", async () => {
	const answer = (result: AccountUploadResult | Error) => ({
		uploadForUserByUrl: async () => {
			if (result instanceof Error) throw result;
			return result;
		},
	});
	const params = { internalUserId: USER, fileUrl: SOURCE, filename: "clip.mp4" };

	const copied = await importMediaLinkServerSide(params, answer({ url: HL_COPY, storage: "ghl", ghl: { mediaId: "m-1", locationId: SHARED_GHL_LOCATION_ID } }));
	assert.deepEqual([copied.url, copied.hosted, copied.storage, copied.mediaId], [HL_COPY, true, "ghl", "m-1"]);

	const fallback = await importMediaLinkServerSide(params, answer({ url: SUPABASE_COPY, storage: "supabase", supabase: { bucket: "post-media", path: "p" } }));
	assert.deepEqual([fallback.url, fallback.hosted, fallback.storage], [SUPABASE_COPY, true, "supabase"], "a copy in our Supabase is a copy");

	for (const link of [
		{ url: SOURCE, storage: "ghl", ghl: { mediaId: "m-link", locationId: SHARED_GHL_LOCATION_ID } },
		{ url: SUPABASE_SOURCE, storage: "ghl", ghl: { mediaId: "m-link", locationId: SHARED_GHL_LOCATION_ID } },
		{ url: SOURCE, storage: "supabase" },
	] as AccountUploadResult[]) {
		const out = await importMediaLinkServerSide(params, answer(link));
		assert.deepEqual([out.url, out.hosted, out.mediaId, out.copy], [SOURCE, false, undefined, undefined], link.url);
		assert.match(String(out.warning), /Could not copy the file into your storage \(storage answered with a link/);
	}

	const tooLarge = await importMediaLinkServerSide(
		params,
		answer(new UrlReadError("too-large", "the address answers with 314572800 bytes, over the 200 MB a copy reads into memory, so it was not copied")),
	);
	assert.deepEqual([tooLarge.url, tooLarge.hosted], [SOURCE, false]);
	assert.match(String(tooLarge.warning), /over the 200 MB a copy reads into memory/);
});
