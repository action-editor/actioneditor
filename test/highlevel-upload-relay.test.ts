/**
 * The upload relay: a browser's file for HighLevel goes to our own route with
 * a signed ticket, and the server streams it on with the location's token
 * (integrations/highlevel/upload-relay.ts). These tests run the real pieces:
 * the ticket, the multipart framing, the streamed request (against an HTTP
 * server on this machine standing in for HighLevel) and the route's checks.
 */

import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

process.env.GHL_SHARED_SECRET = "test-secret-for-upload-tickets";

import { GhlUploadRefusedError, resolveGhlUploadHandoff, streamToGhlMediaLibrary } from "../integrations/highlevel/media-upload";
import { relayUpload } from "../integrations/highlevel/routes/media/upload";
import {
	frameMultipartFile,
	framedStream,
	GHL_UPLOAD_MAX_BYTES,
	GHL_UPLOAD_RELAY_PATH,
	ghlUploadRelayUrl,
	readGhlUploadTicket,
	signGhlUploadTicket,
} from "../integrations/highlevel/upload-relay";

const HOUR = 60 * 60 * 1000;
const ticketFor = (over: Partial<Parameters<typeof signGhlUploadTicket>[0]> = {}) => ({
	userId: "user-1",
	locationId: "loc-own",
	folderId: "folder-1",
	maxBytes: null,
	...over,
});

function bytes(n: number, seed = 7): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(n);
	for (let i = 0; i < n; i++) out[i] = (i * 31 + seed) & 0xff;
	return out;
}

/** A stream that hands out `data` in pieces, as a request body arrives. */
function streamOf(data: Uint8Array, piece = 64 * 1024): ReadableStream<Uint8Array> {
	let at = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (at >= data.byteLength) return controller.close();
			controller.enqueue(data.subarray(at, Math.min(at + piece, data.byteLength)));
			at += piece;
		},
	});
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A multipart body, read back as the form a server would see. */
function parseForm(body: Uint8Array, contentType: unknown): Promise<FormData> {
	return new Response(body as Uint8Array<ArrayBuffer>, { headers: { "content-type": String(contentType) } }).formData();
}

// ── The ticket ──────────────────────────────────────────────────────────────

test("a ticket reads back as it was signed, and only until it runs out", () => {
	const now = 1_800_000_000_000;
	const raw = signGhlUploadTicket(ticketFor({ maxBytes: 4096 }), now);
	assert.deepEqual(readGhlUploadTicket(raw, now + HOUR - 1), ticketFor({ maxBytes: 4096 }));
	assert.equal(readGhlUploadTicket(raw, now + HOUR + 1), null, "an hour later it is refused");
});

test("a ticket that was changed, or signed for something else, is refused", async () => {
	const raw = signGhlUploadTicket(ticketFor());
	const [payload, sig] = raw.split(".");
	const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), u: "user-2" })).toString("base64url");
	assert.equal(readGhlUploadTicket(`${forged}.${sig}`), null, "another account's id under the same signature");
	assert.equal(readGhlUploadTicket(`${payload}.${sig.slice(0, -2)}xx`), null);
	assert.equal(readGhlUploadTicket(""), null);
	assert.equal(readGhlUploadTicket(null), null);

	// Other things this install signs with the same secret are not tickets.
	const { signState } = await import("../lib/ghl/sso");
	assert.equal(readGhlUploadTicket(signState({ a: 1, u: "user-1", s: "s3", r: {} })), null, "an account store's upload_ref");
	assert.equal(readGhlUploadTicket(signState({ k: "ghl-upload", u: "user-1", l: "loc", f: null, b: null })), null, "no expiry");
});

test("the address a route answers is a path on this site, with the ticket and nothing of HighLevel's", () => {
	const url = ghlUploadRelayUrl(ticketFor());
	assert.ok(url.startsWith(`${GHL_UPLOAD_RELAY_PATH}?ticket=`));
	assert.ok(!/leadconnector|Bearer|token=/.test(url));
	assert.deepEqual(readGhlUploadTicket(new URL(url, "https://site.test").searchParams.get("ticket")), ticketFor());
});

// ── What an upload route answers ────────────────────────────────────────────

test("the handoff carries no token, whatever the token lookup returned", async () => {
	const handoff = await resolveGhlUploadHandoff(
		{ internalUserId: "user-1", locationId: "loc-own", companyId: "co-1", sizeBytes: 4096 },
		{ resolveAuth: async () => ({ token: "secret-location-token", parentId: "folder-1" }) },
	);
	assert.deepEqual(Object.keys(handoff).sort(), ["company_id", "folder_id", "location_id", "shared", "target", "upload_url"]);
	assert.ok(!JSON.stringify(handoff).includes("secret-location-token"));
	assert.ok(!/leadconnector/.test(handoff.upload_url), "the address is ours, not HighLevel's");
	assert.equal(handoff.target, "ghl");
	assert.equal(handoff.folder_id, "folder-1");
	// What the address lets its holder do is what was asked for, as this account.
	assert.deepEqual(readGhlUploadTicket(new URL(handoff.upload_url, "https://site.test").searchParams.get("ticket")), {
		userId: "user-1",
		locationId: "loc-own",
		folderId: "folder-1",
		maxBytes: 4096,
	});
});

// ── The framing ─────────────────────────────────────────────────────────────

test("the framed stream is a multipart form a parser reads back, byte for byte", async () => {
	const file = bytes(300_000);
	const frame = frameMultipartFile(
		[
			["hosted", "false"],
			["name", '17_take "one".mp4'],
			["parentId", "folder-1"],
		],
		{ field: "file", filename: 'take "one"\r\n.mp4', contentType: "video/mp4", sizeBytes: file.byteLength },
	);
	const sent = await drain(framedStream(frame, streamOf(file), file.byteLength));
	assert.equal(sent.byteLength, frame.totalBytes, "the length said ahead is the length sent");

	const form = await parseForm(sent, frame.contentType);
	assert.equal(form.get("hosted"), "false");
	assert.equal(form.get("name"), '17_take "one".mp4');
	assert.equal(form.get("parentId"), "folder-1");
	const part = form.get("file") as File;
	assert.equal(part.type, "video/mp4");
	// On the wire the name is one escaped line (it cannot end its header or add
	// one); a parser gives the original back.
	assert.ok(new TextDecoder().decode(frame.prefix).includes('filename="take %22one%22%0D%0A.mp4"\r\nContent-Type: video/mp4\r\n\r\n'));
	assert.equal(part.name, 'take "one"\r\n.mp4');
	assert.deepEqual(new Uint8Array(await part.arrayBuffer()), file);
});

test("a body shorter or longer than it said fails the stream", async () => {
	const frame = frameMultipartFile([], { field: "file", filename: "a.bin", contentType: "application/octet-stream", sizeBytes: 1000 });
	await assert.rejects(drain(framedStream(frame, streamOf(bytes(900), 100), 1000)), /ended at 900 bytes of 1000/);
	await assert.rejects(drain(framedStream(frame, streamOf(bytes(1500), 100), 1000)), /larger than the 1000 bytes/);
});

test("a content type that is not one plain line is sent as bytes", () => {
	const frame = frameMultipartFile([], { field: "file", filename: "a.bin", contentType: "video/mp4\r\nX-Injected: 1", sizeBytes: 1 });
	const head = new TextDecoder().decode(frame.prefix);
	assert.ok(head.includes("Content-Type: application/octet-stream\r\n"));
	assert.ok(!head.includes("X-Injected"));
});

// ── The streamed request, against a server on this machine ──────────────────

interface Received {
	url: string;
	headers: IncomingHttpHeaders;
	body: Buffer;
}

async function fakeHighLevel(answer: (r: Received) => { status: number; json: unknown }) {
	const received: Received[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const r = { url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) };
			received.push(r);
			const out = answer(r);
			res.writeHead(out.status, { "content-type": "application/json" });
			res.end(JSON.stringify(out.json));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		received,
		apiBase: `http://127.0.0.1:${port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

test("the server streams the file to HighLevel with the token, and a length ahead of it", async () => {
	const hl = await fakeHighLevel(() => ({ status: 200, json: { fileId: "media-1", url: "https://assets.test/take.mp4" } }));
	try {
		// Larger than one read, so it is the stream that is exercised.
		const file = bytes(3 * 1024 * 1024 + 17);
		const asked: Array<{ internalUserId: string; locationId: string; parentId?: string | null }> = [];
		const stored = await streamToGhlMediaLibrary(
			{
				internalUserId: "user-1",
				locationId: "loc-own",
				name: "17_take.mp4",
				filename: "take.mp4",
				contentType: "video/mp4",
				body: streamOf(file),
				sizeBytes: file.byteLength,
				parentId: "folder-9",
			},
			{
				apiBase: hl.apiBase,
				resolveAuth: async (p) => {
					asked.push(p);
					return { token: "location-token", parentId: p.parentId ?? null };
				},
			},
		);
		assert.deepEqual(stored, {
			mediaId: "media-1",
			url: "https://assets.test/take.mp4",
			name: "17_take.mp4",
			locationId: "loc-own",
			raw: { fileId: "media-1", url: "https://assets.test/take.mp4" },
		});
		assert.equal(asked[0].internalUserId, "user-1", "the token is looked up as the ticket's account");

		const [got] = hl.received;
		assert.equal(got.url, "/medias/upload-file?altId=loc-own&altType=location");
		assert.equal(got.headers.authorization, "Bearer location-token");
		assert.equal(got.headers.version, "2021-07-28");
		assert.equal(got.headers["content-length"], String(got.body.byteLength), "a length, not a chunked body");
		assert.equal(got.headers["transfer-encoding"], undefined);

		const form = await parseForm(got.body, got.headers["content-type"]);
		assert.equal(form.get("hosted"), "false");
		assert.equal(form.get("name"), "17_take.mp4");
		assert.equal(form.get("parentId"), "folder-9");
		const part = form.get("file") as File;
		assert.equal(part.name, "take.mp4");
		assert.equal(part.type, "video/mp4");
		assert.deepEqual(new Uint8Array(await part.arrayBuffer()), file);
	} finally {
		await hl.close();
	}
});

test("HighLevel's refusal comes back with its status, and a stored file with no URL is not a failure", async () => {
	let status = 422;
	const hl = await fakeHighLevel(() => (status === 200 ? { status, json: { fileId: "media-2" } } : { status, json: { message: "type not allowed" } }));
	const send = () =>
		streamToGhlMediaLibrary(
			{ internalUserId: "u", locationId: "loc", name: "a.xyz", filename: "a.xyz", contentType: "application/octet-stream", body: streamOf(bytes(10)), sizeBytes: 10 },
			{ apiBase: hl.apiBase, resolveAuth: async () => ({ token: "t", parentId: null }) },
		);
	try {
		await assert.rejects(send(), (err: unknown) => err instanceof GhlUploadRefusedError && err.status === 422 && /type not allowed/.test(err.message));
		status = 200;
		const stored = await send();
		assert.equal(stored.mediaId, "media-2");
		assert.equal(stored.url, "");
		const form = await parseForm(hl.received[1].body, hl.received[1].headers["content-type"]);
		assert.equal(form.get("parentId"), null, "no folder is sent when there is none (an empty one is not the same)");
	} finally {
		await hl.close();
	}
});

// ── The route ───────────────────────────────────────────────────────────────

type StreamArgs = Parameters<typeof streamToGhlMediaLibrary>[0];

function relayRequest(opts: {
	ticket?: string | null;
	query?: Record<string, string>;
	body?: Uint8Array | FormData | null;
	headers?: Record<string, string>;
}): Request {
	const url = new URL(`https://site.test${GHL_UPLOAD_RELAY_PATH}`);
	if (opts.ticket !== null) url.searchParams.set("ticket", opts.ticket ?? signGhlUploadTicket(ticketFor()));
	for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
	const body = opts.body === undefined ? bytes(2048) : opts.body;
	return new Request(url, {
		method: "POST",
		headers: {
			...(body instanceof FormData ? {} : { "content-type": "video/mp4" }),
			...(body instanceof Uint8Array ? { "content-length": String(body.byteLength) } : {}),
			...(opts.headers ?? {}),
		},
		body: body as BodyInit | null,
		duplex: "half",
	} as RequestInit);
}

/** Stands in for the streamed upload: reads the body it was given, as HighLevel would. */
function recordingStream() {
	const calls: Array<StreamArgs & { read: Uint8Array }> = [];
	const stream = (async (params: StreamArgs) => {
		calls.push({ ...params, read: await drain(params.body) });
		return { mediaId: "media-1", url: "https://assets.test/a.mp4", name: params.name, locationId: params.locationId, raw: { token: "must-not-be-answered" } };
	}) as typeof streamToGhlMediaLibrary;
	return { calls, stream };
}

test("the route uploads as the ticket's account, into the ticket's location and folder", async () => {
	const { calls, stream } = recordingStream();
	const file = bytes(2048);
	const res = await relayUpload(relayRequest({ body: file, query: { name: "17_a.mp4", filename: "a.mp4", size: "2048" } }), {
		stream,
		sharedLocationId: () => "loc-shared",
	});
	assert.equal(res.status, 200);
	const answer = (await res.json()) as Record<string, unknown>;
	const { receipt, ...rest } = answer;
	assert.deepEqual(rest, { url: "https://assets.test/a.mp4", fileId: "media-1", name: "17_a.mp4", location_id: "loc-own" }, "HighLevel's raw answer is not passed on");
	// A signed receipt of what was stored, for a caller with no session (an upload link) to have it recorded.
	const { readGhlUploadReceipt, signGhlUploadReceipt } = await import("../integrations/highlevel/upload-relay");
	assert.deepEqual(readGhlUploadReceipt(String(receipt)), {
		userId: "user-1",
		locationId: "loc-own",
		mediaId: "media-1",
		url: "https://assets.test/a.mp4",
		name: "17_a.mp4",
		sizeBytes: 2048,
	});
	assert.equal(readGhlUploadReceipt(`${String(receipt).slice(0, -2)}xx`), null, "a changed receipt is refused");
	const stale = signGhlUploadReceipt({ userId: "u", locationId: "l", mediaId: "m", url: "https://a/b", name: "", sizeBytes: 1 }, Date.now() - 2 * 60 * 60 * 1000);
	assert.equal(readGhlUploadReceipt(stale), null, "a receipt runs out after an hour");
	assert.equal(calls.length, 1);
	const [call] = calls;
	assert.equal(call.internalUserId, "user-1");
	assert.equal(call.locationId, "loc-own");
	assert.equal(call.parentId, "folder-1");
	assert.equal(call.name, "17_a.mp4");
	assert.equal(call.filename, "a.mp4");
	assert.equal(call.contentType, "video/mp4");
	assert.equal(call.sizeBytes, 2048);
	assert.deepEqual(call.read, file);
});

test("without a good ticket nothing is uploaded: missing, expired, tampered", async () => {
	const { calls, stream } = recordingStream();
	const old = signGhlUploadTicket(ticketFor(), Date.now() - 2 * HOUR);
	for (const ticket of [null, "", "abc.def", old]) {
		const res = await relayUpload(relayRequest({ ticket }), { stream });
		assert.equal(res.status, 401, `ticket ${String(ticket).slice(0, 12)}`);
	}
	assert.equal(calls.length, 0);
});

test("a query cannot change who or where: only the ticket says", async () => {
	const { calls, stream } = recordingStream();
	const res = await relayUpload(relayRequest({ query: { user_id: "user-2", location_id: "loc-shared", altId: "loc-shared", name: "a.mp4" } }), {
		stream,
		sharedLocationId: () => "loc-shared",
	});
	assert.equal(res.status, 200);
	assert.equal(calls[0].internalUserId, "user-1");
	assert.equal(calls[0].locationId, "loc-own");
});

test("in the shared location a folder must be the account's own", async () => {
	const { calls, stream } = recordingStream();
	const ticket = signGhlUploadTicket(ticketFor({ locationId: "loc-shared", folderId: "root-user-1" }));
	const checked: Array<[string, string]> = [];
	const deps = {
		stream,
		sharedLocationId: () => "loc-shared",
		isOwnSharedFolder: async (userId: string, folderId: string) => {
			checked.push([userId, folderId]);
			return folderId === "sub-of-user-1";
		},
	};

	const other = await relayUpload(relayRequest({ ticket, query: { parent_id: "root-user-2" } }), deps);
	assert.equal(other.status, 403, "another account's folder is refused");
	assert.equal(calls.length, 0, "and nothing was sent with the shared token");

	const own = await relayUpload(relayRequest({ ticket, query: { parent_id: "sub-of-user-1" } }), deps);
	assert.equal(own.status, 200);
	assert.equal(calls[0].parentId, "sub-of-user-1");
	assert.deepEqual(checked, [
		["user-1", "root-user-2"],
		["user-1", "sub-of-user-1"],
	]);

	// The ticket's own folder needs no lookup, and is what an upload naming none gets.
	const root = await relayUpload(relayRequest({ ticket, query: { parent_id: "root-user-1" } }), deps);
	const none = await relayUpload(relayRequest({ ticket }), deps);
	assert.equal(root.status, 200);
	assert.equal(none.status, 200);
	assert.equal(calls[1].parentId, "root-user-1");
	assert.equal(calls[2].parentId, "root-user-1");
	assert.equal(checked.length, 2);

	// A check that cannot be made is not a yes.
	const down = await relayUpload(relayRequest({ ticket, query: { parent_id: "x" } }), {
		...deps,
		isOwnSharedFolder: async () => {
			throw new Error("HighLevel is down");
		},
	});
	assert.equal(down.status, 502);
	assert.equal(calls.length, 3);
});

test("a location of the account's own takes any of its folders", async () => {
	const { calls, stream } = recordingStream();
	const ticket = signGhlUploadTicket(ticketFor({ folderId: null }));
	const res = await relayUpload(relayRequest({ ticket, query: { parent_id: "their-folder" } }), {
		stream,
		sharedLocationId: () => "loc-shared",
		isOwnSharedFolder: async () => {
			throw new Error("not asked for an own location");
		},
	});
	assert.equal(res.status, 200);
	assert.equal(calls[0].parentId, "their-folder");
});

test("size: required, true to the request, within the ticket and HighLevel's cap", async () => {
	const { calls, stream } = recordingStream();
	const sized = signGhlUploadTicket(ticketFor({ maxBytes: 1000 }));

	const over = await relayUpload(relayRequest({ ticket: sized, body: bytes(1001) }), { stream });
	assert.equal(over.status, 413, "more than the target was asked for");
	const within = await relayUpload(relayRequest({ ticket: sized, body: bytes(1000) }), { stream });
	assert.equal(within.status, 200);

	const differs = await relayUpload(relayRequest({ body: bytes(500), query: { size: "400" } }), { stream });
	assert.equal(differs.status, 400);

	const huge = await relayUpload(relayRequest({ body: bytes(8), headers: { "content-length": String(GHL_UPLOAD_MAX_BYTES + 1) } }), { stream });
	assert.equal(huge.status, 413);

	// A streamed request with no length and no size said.
	const unsized = new Request(`https://site.test${GHL_UPLOAD_RELAY_PATH}?ticket=${encodeURIComponent(signGhlUploadTicket(ticketFor()))}`, {
		method: "POST",
		headers: { "content-type": "video/mp4" },
		body: streamOf(bytes(100)),
		duplex: "half",
	} as RequestInit);
	assert.equal((await relayUpload(unsized, { stream })).status, 411);

	assert.equal(calls.length, 1, "only the upload within its size reached HighLevel");
});

test("a multipart form (a tab from before the relay) is refused, not stored as the file", async () => {
	const { calls, stream } = recordingStream();
	const form = new FormData();
	form.append("hosted", "false");
	form.append("file", new Blob([bytes(64)]), "a.mp4");
	const res = await relayUpload(relayRequest({ body: form, query: { size: "64" } }), { stream });
	assert.equal(res.status, 400);
	assert.equal(calls.length, 0);
});

test("HighLevel's refusals: its status for the file, 502 for our own token", async () => {
	const refuse = (status: number) =>
		(async () => {
			throw new GhlUploadRefusedError(status, "no");
		}) as unknown as typeof streamToGhlMediaLibrary;
	assert.equal((await relayUpload(relayRequest({}), { stream: refuse(422) })).status, 422);
	assert.equal((await relayUpload(relayRequest({}), { stream: refuse(413) })).status, 413);
	// The caller's ticket was good; a 401 would tell the tab to sign in again.
	assert.equal((await relayUpload(relayRequest({}), { stream: refuse(401) })).status, 502);
	const failed = await relayUpload(relayRequest({}), {
		stream: (async () => {
			throw new Error("User does not have access to this GHL location");
		}) as unknown as typeof streamToGhlMediaLibrary,
	});
	assert.equal(failed.status, 502, "an account that lost its grant after the ticket was signed");
});

test("the route end to end: bytes in, the same bytes at HighLevel, no token in the answer", async () => {
	const hl = await fakeHighLevel(() => ({ status: 200, json: { fileId: "media-7", url: "https://assets.test/e2e.mp4", token: "echoed" } }));
	try {
		const file = bytes(1024 * 1024 + 3);
		const res = await relayUpload(relayRequest({ body: file, query: { name: "9_e2e.mp4", filename: "e2e.mp4" } }), {
			sharedLocationId: () => "loc-shared",
			stream: (params) =>
				streamToGhlMediaLibrary(params, { apiBase: hl.apiBase, resolveAuth: async (p) => ({ token: "secret-location-token", parentId: p.parentId ?? null }) }),
		});
		const text = await res.text();
		assert.equal(res.status, 200);
		const { receipt: _receipt, ...answer } = JSON.parse(text) as Record<string, unknown>;
		assert.deepEqual(answer, { url: "https://assets.test/e2e.mp4", fileId: "media-7", name: "9_e2e.mp4", location_id: "loc-own" });
		assert.ok(!/secret-location-token|echoed/.test(text));
		const [got] = hl.received;
		assert.equal(got.headers.authorization, "Bearer secret-location-token");
		const form = await parseForm(got.body, got.headers["content-type"]);
		assert.deepEqual(new Uint8Array(await (form.get("file") as File).arrayBuffer()), file);
		assert.equal(form.get("parentId"), "folder-1");
	} finally {
		await hl.close();
	}
});
