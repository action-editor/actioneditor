/**
 * Higgsfield: a person's own library file as an input, and what the account spent.
 *
 * - core's reader (lib/generators/input-file.ts) decides which addresses a vendor cannot fetch
 *   and reads them with the starter's own storage access;
 * - the adapter's upload (integrations/higgsfield/uploads.ts) sends those bytes to Higgsfield
 *   and puts the answered address in the request;
 * - `verify` sums the usage call's costs.
 *
 * No call leaves this process: Higgsfield and the storage are functions that answer payloads
 * shaped as docs.higgsfield.ai documents them (file-uploads, usage-and-billing).
 *
 * Run: `tsx test/higgsfield-uploads.test.ts`
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { generator, spentIn, usageWindow } from "../integrations/higgsfield";
import { MODEL_ROWS, modelRow } from "../integrations/higgsfield/catalog";
import { readInput, toModel } from "../integrations/higgsfield/requests";
import { uploadContentType, uploadInput, uploadUnreachableInputs } from "../integrations/higgsfield/uploads";
import { addressExpires, readProviderInput } from "../lib/generators/input-file";
import { type FetchLike, ProviderError, type ProviderErrorCode, type ProviderInputFile, type ProviderSecrets } from "../lib/generators/types";
import { type ReadUrlBytesOptions, UrlReadError } from "../lib/util/url-bytes";

const KEY_ID = "3f0c8a2e-5b7d-4e19-9a61-2c4d8e7f1a90";
const KEY_SECRET = "hfsk_0123456789abcdefSECRETa91f";
const SECRETS: ProviderSecrets = { keyId: KEY_ID, keySecret: KEY_SECRET };
const USER = "7a1d2c3b-0000-4000-8000-00000000aaaa";
const OTHER = "9e9e9e9e-0000-4000-8000-00000000bbbb";
const HOST = "abc.supabase.co";
const HOOK = "https://app.example.com/api/providers/webhook/tok_9f2c";

const UPLOAD_URL = "https://storage.example.com/uploads/file.png?X-Amz-Signature=abc";
const PUBLIC_URL = "https://cdn.higgsfield.ai/uploads/file.png";
const UPLOAD_ANSWER = { upload_url: UPLOAD_URL, upload_headers: { "Content-Type": "image/png", "x-amz-meta-a": "1" }, public_url: PUBLIC_URL, content_type: "image/png" };

function bytes(head: number[] | string, length = 32): ArrayBuffer {
	const out = new Uint8Array(length);
	const src = typeof head === "string" ? [...head].map((c) => c.charCodeAt(0)) : head;
	out.set(src);
	return out.buffer;
}
const PNG = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0]);
const MP4 = bytes([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const MOV = bytes([0, 0, 0, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]);
const WAV = bytes("RIFF\0\0\0\0WAVE");
const WEBP = bytes("RIFF\0\0\0\0WEBP");
const MP3 = bytes("ID3\x03\0\0\0\0\0\0\0\0");
const UNKNOWN = bytes([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

interface Seen {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: unknown;
	redirect?: string;
}

function vendor(...answers: Array<{ status?: number; json?: unknown } | Error>) {
	const calls: Seen[] = [];
	let i = 0;
	const fetchImpl: FetchLike = async (url, init) => {
		calls.push({
			url,
			method: init?.method ?? "GET",
			headers: { ...(init?.headers as Record<string, string>) },
			body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
			redirect: init?.redirect,
		});
		const answer = answers[Math.min(i++, answers.length - 1)];
		if (answer instanceof Error) throw answer;
		return new Response(answer.json === undefined ? "" : JSON.stringify(answer.json), { status: answer.status ?? 200 });
	};
	return { calls, fetchImpl };
}

async function rejects(run: () => Promise<unknown>, code: ProviderErrorCode): Promise<ProviderError> {
	try {
		await run();
	} catch (err) {
		assert.ok(err instanceof ProviderError, `threw ${String(err)}, not a ProviderError`);
		assert.equal(err.code, code, err.message);
		return err;
	}
	assert.fail(`did not throw ${code}`);
}

// ── The upload ───────────────────────────────────────────────────────────────

test("an upload's content type is what the bytes say, else what the storage said", () => {
	assert.equal(uploadContentType({ bytes: PNG, mime: "application/octet-stream" }), "image/png");
	assert.equal(uploadContentType({ bytes: JPEG, mime: null }), "image/jpeg");
	assert.equal(uploadContentType({ bytes: WEBP, mime: null }), "image/webp");
	assert.equal(uploadContentType({ bytes: WAV, mime: "audio/x-wav" }), "audio/wav");
	assert.equal(uploadContentType({ bytes: MP4, mime: null }), "video/mp4");
	assert.equal(uploadContentType({ bytes: UNKNOWN, mime: "image/jpg; charset=binary" }), "image/jpeg");
	assert.equal(uploadContentType({ bytes: UNKNOWN, mime: "audio/x-wav" }), "audio/wav");
	// Known files the upload does not take, whatever the storage called them.
	assert.equal(uploadContentType({ bytes: MOV, mime: "video/mp4" }), null);
	assert.equal(uploadContentType({ bytes: MP3, mime: "audio/wav" }), null);
	assert.equal(uploadContentType({ bytes: UNKNOWN, mime: "audio/mpeg" }), null);
	assert.equal(uploadContentType({ bytes: UNKNOWN, mime: null }), null);
});

test("an upload is two calls: the key asks for an address, and the bytes go there with no key", async () => {
	const v = vendor({ json: UPLOAD_ANSWER }, { status: 200 });
	const sent = await uploadInput(SECRETS, { bytes: PNG, mime: null }, v.fetchImpl);
	assert.equal(sent, PUBLIC_URL);
	assert.equal(v.calls.length, 2);

	const [ask, put] = v.calls;
	assert.equal(ask.url, "https://api.higgsfield.ai/files/generate-upload-url");
	assert.equal(ask.method, "POST");
	assert.equal(ask.headers.Authorization, `Key ${KEY_ID}:${KEY_SECRET}`);
	assert.deepEqual(ask.body, { content_type: "image/png" });

	assert.equal(put.url, UPLOAD_URL);
	assert.equal(put.method, "PUT");
	assert.deepEqual(put.headers, { "Content-Type": "image/png", "x-amz-meta-a": "1" });
	assert.equal(put.body, PNG);
	assert.equal(put.redirect, "manual");
	assert.ok(!JSON.stringify(put.headers).includes(KEY_SECRET) && !put.url.includes(KEY_SECRET));
});

test("the storage call never carries a credential, even when the answer asks for one", async () => {
	const v = vendor(
		{ json: { ...UPLOAD_ANSWER, upload_headers: { Authorization: "Key x:y", Cookie: "a=b", "hf-api-key": "x", Host: "evil.example.com", "x-ok": "1", "x-bad": "a\r\nb: c" } } },
		{ status: 200 },
	);
	await uploadInput(SECRETS, { bytes: PNG, mime: null }, v.fetchImpl);
	// With no content type among the answered headers, the one the address was made for is sent.
	assert.deepEqual(v.calls[1].headers, { "x-ok": "1", "Content-Type": "image/png" });
});

test("an upload is refused before any call for a file type Higgsfield does not take", async () => {
	const v = vendor(new Error("no call expected"));
	const err = await rejects(() => uploadInput(SECRETS, { bytes: MOV, mime: "video/quicktime" }, v.fetchImpl), "invalid_request");
	assert.match(err.message, /JPEG, PNG, WebP or GIF picture, a WAV sound or an MP4 video/);
	assert.equal(v.calls.length, 0);
});

test("an upload answer without a usable address, and a storage that refuses, are `unavailable`", async () => {
	for (const upload_url of [undefined, "http://storage.example.com/a", "https://127.0.0.1/a", "https://localhost/a", "https://user:pw@storage.example.com/a", "https://[::1]/a"]) {
		const v = vendor({ json: { ...UPLOAD_ANSWER, upload_url } });
		await rejects(() => uploadInput(SECRETS, { bytes: PNG, mime: null }, v.fetchImpl), "unavailable");
		assert.equal(v.calls.length, 1, `${upload_url}: nothing is sent to it`);
	}
	await rejects(() => uploadInput(SECRETS, { bytes: PNG, mime: null }, vendor({ json: { ...UPLOAD_ANSWER, public_url: "ftp://x/y" } }).fetchImpl), "unavailable");
	const sentOn = vendor({ json: UPLOAD_ANSWER }, { status: 307 });
	await rejects(() => uploadInput(SECRETS, { bytes: PNG, mime: null }, sentOn.fetchImpl), "unavailable");
	assert.equal(sentOn.calls.length, 2, "a file is not sent on to another address");
	await rejects(() => uploadInput(SECRETS, { bytes: PNG, mime: null }, vendor({ json: UPLOAD_ANSWER }, { status: 403 }).fetchImpl), "unavailable");
	await rejects(() => uploadInput(SECRETS, { bytes: PNG, mime: null }, vendor({ json: UPLOAD_ANSWER }, new Error("socket")).fetchImpl), "unavailable");
	// Higgsfield's own refusals keep their meaning.
	await rejects(() => uploadInput(SECRETS, { bytes: PNG, mime: null }, vendor({ status: 401, json: { detail: "Unauthorized" } }).fetchImpl), "bad_key");
	await rejects(() => uploadInput(SECRETS, { bytes: PNG, mime: null }, vendor({ status: 429, json: { detail: "slow down" } }).fetchImpl), "rate_limited");
});

// ── Which inputs of a request are uploaded ───────────────────────────────────

const PRIVATE = `https://${HOST}/storage/v1/object/sign/post-media-private/${USER}/a.png?token=t`;
const LASTING = "https://storage.googleapis.com/msgsndr/loc/media/a.png";

test("only the inputs core hands bytes for are uploaded, each address once, and the body takes the answered address", async () => {
	const row = modelRow("bytedance/seedance-2.5/reference-to-video");
	assert.ok(row);
	const read = readInput(row, { prompt: "a walk on the beach", image_1: PRIVATE, image_2: LASTING, image_3: PRIVATE });
	assert.ok(read.ok);
	assert.deepEqual(read.media, [
		{ key: "image_urls", index: 0 },
		{ key: "image_urls", index: 1 },
		{ key: "image_urls", index: 2 },
	]);
	const asked: string[] = [];
	const ctx = {
		readInput: async (address: string): Promise<ProviderInputFile | null> => {
			asked.push(address);
			return address === PRIVATE ? { bytes: PNG, mime: "image/png" } : null;
		},
	};
	const v = vendor({ json: UPLOAD_ANSWER }, { status: 200 });
	const uploaded = await uploadUnreachableInputs(read.body, read.media, SECRETS, ctx, v.fetchImpl);
	assert.equal(uploaded, 1);
	assert.deepEqual(asked, [PRIVATE, LASTING], "an address named twice is read once");
	assert.equal(v.calls.length, 2, "and uploaded once");
	assert.deepEqual(read.body.image_urls, [PUBLIC_URL, LASTING, PUBLIC_URL]);
});

test("submit uploads a start frame core cannot leave to Higgsfield, then posts the request with the new address", async () => {
	const v = vendor({ json: UPLOAD_ANSWER }, { status: 200 }, { json: { status: "queued", request_id: "d7e6c0f3-6699-4f6c-bb45-2ad7fd9158ff" } });
	const ctx = { webhookUrl: HOOK, idempotencyKey: "0b0e9a4e-4b53-4d0c-a0f7-5a8f6f3f7c11", readInput: async () => ({ bytes: JPEG, mime: null }) };
	const out = await generator.submit({ model: "kling-video/v2.5-turbo/pro/image-to-video", input: { prompt: "the fox turns", start_image: PRIVATE } }, SECRETS, ctx, v.fetchImpl);
	assert.equal(out.requestId, "d7e6c0f3-6699-4f6c-bb45-2ad7fd9158ff");
	assert.deepEqual(
		v.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`),
		["POST /files/generate-upload-url", "PUT /uploads/file.png", "POST /kling-video/v2.5-turbo/pro/image-to-video"],
	);
	assert.deepEqual(v.calls[0].body, { content_type: "image/jpeg" });
	const body = v.calls[2].body as Record<string, unknown>;
	assert.equal(body.image_url, PUBLIC_URL);
	assert.ok(!JSON.stringify(body).includes(PRIVATE), "the private address never reaches Higgsfield");
});

test("submit makes no upload call when core has no reader, or the reader says Higgsfield can fetch the file", async () => {
	for (const ctx of [{ webhookUrl: HOOK, idempotencyKey: "k1" }, { webhookUrl: HOOK, idempotencyKey: "k2", readInput: async () => null }]) {
		const v = vendor({ json: { status: "queued", request_id: "r1" } });
		await generator.submit({ model: "kling-video/v2.5-turbo/pro/image-to-video", input: { prompt: "the fox turns", start_image: LASTING } }, SECRETS, ctx, v.fetchImpl);
		assert.equal(v.calls.length, 1);
		assert.equal((v.calls[0].body as Record<string, unknown>).image_url, LASTING);
	}
});

test("a file core cannot read stops the submit before Higgsfield is asked for anything", async () => {
	const v = vendor(new Error("no call expected"));
	const ctx = {
		webhookUrl: HOOK,
		idempotencyKey: "k3",
		readInput: async (): Promise<ProviderInputFile | null> => {
			throw new ProviderError("invalid_request", "One of the files you chose could not be read.");
		},
	};
	await rejects(() => generator.submit({ model: "kling-video/v2.5-turbo/pro/image-to-video", input: { prompt: "p", start_image: PRIVATE } }, SECRETS, ctx, v.fetchImpl), "invalid_request");
	assert.equal(v.calls.length, 0);
});

// ── Core's reader ────────────────────────────────────────────────────────────

function storage() {
	const signed: Array<{ bucket: string; path: string; seconds: number }> = [];
	const reads: Array<{ url: string; opts: ReadUrlBytesOptions }> = [];
	let missing = false;
	const supabase = {
		storage: {
			from: (bucket: string) => ({
				createSignedUrl: async (path: string, seconds: number) => {
					signed.push({ bucket, path, seconds });
					if (missing) return { data: null, error: { message: "Object not found" } };
					return { data: { signedUrl: `https://${HOST}/storage/v1/object/sign/${bucket}/${path}?token=fresh` }, error: null };
				},
			}),
		},
	} as unknown as SupabaseClient;
	let fail: UrlReadError | null = null;
	const deps = {
		ownStorageHosts: [HOST],
		readUrlBytes: async (url: string, opts: ReadUrlBytesOptions = {}) => {
			reads.push({ url, opts });
			if (fail) throw fail;
			return { bytes: PNG, contentType: "image/png" };
		},
	};
	return {
		signed,
		reads,
		supabase,
		deps,
		setMissing: () => {
			missing = true;
		},
		failWith: (err: UrlReadError) => {
			fail = err;
		},
	};
}

test("a public, lasting address is left to the vendor: nothing is read", async () => {
	const s = storage();
	for (const address of [
		LASTING,
		"https://assets.cdn.filesafe.space/loc/media/a.mp4",
		`https://${HOST}/storage/v1/object/public/post-media/${USER}/a.png`,
		`https://${HOST}/storage/v1/object/public/post-media/${OTHER}/a.png`,
		"https://example.com/picture.jpg?size=large",
	]) {
		assert.equal(await readProviderInput(s.supabase, USER, address, {}, s.deps), null, address);
	}
	assert.equal(s.signed.length + s.reads.length, 0);
});

test("the starter's own private file is read through a fresh signed address, whatever the old one's token", async () => {
	const s = storage();
	const got = await readProviderInput(s.supabase, USER, `https://${HOST}/storage/v1/object/sign/post-media-private/${USER}/clips/a%20b.png?token=expired`, { timeoutMs: 5_000 }, s.deps);
	assert.deepEqual(got, { bytes: PNG, mime: "image/png" });
	assert.deepEqual(s.signed, [{ bucket: "post-media-private", path: `${USER}/clips/a b.png`, seconds: 120 }]);
	assert.equal(s.reads.length, 1);
	assert.match(s.reads[0].url, /token=fresh$/);
	assert.equal(s.reads[0].opts.publicOnly, false);
	assert.equal(s.reads[0].opts.timeoutMs, 5_000);
	assert.equal(s.reads[0].opts.cap, 100 * 1024 * 1024);
});

test("another account's private file is never signed for the starter: only its own address is tried, public-only", async () => {
	const s = storage();
	const address = `https://${HOST}/storage/v1/object/sign/post-media-private/${OTHER}/a.png?token=theirs`;
	await readProviderInput(s.supabase, USER, address, {}, s.deps);
	assert.equal(s.signed.length, 0, "no signed address is made for a path outside the starter's prefix");
	assert.equal(s.reads.length, 1);
	assert.equal(s.reads[0].url, address);
	assert.notEqual(s.reads[0].opts.publicOnly, false);

	// A path that climbs out of the starter's prefix is not theirs either.
	const t = storage();
	await readProviderInput(t.supabase, USER, `https://${HOST}/storage/v1/object/sign/post-media-private/${USER}/%2E%2E/${OTHER}/a.png?token=x`, {}, t.deps);
	assert.equal(t.signed.length, 0);
});

test("an address that expires is read through the public-only request", async () => {
	for (const address of [
		"https://bucket.s3.amazonaws.com/a.png?X-Amz-Signature=abc&X-Amz-Expires=900",
		"https://storage.googleapis.com/b/a.png?X-Goog-Signature=abc",
		"https://acct.blob.core.windows.net/c/a.png?sig=abc&se=2026-12-02",
		"https://d111.cloudfront.net/a.png?Expires=1&Signature=abc&Key-Pair-Id=K",
	]) {
		assert.ok(addressExpires(new URL(address)), address);
		const s = storage();
		assert.ok(await readProviderInput(s.supabase, USER, address, {}, s.deps), address);
		assert.equal(s.reads[0].url, address);
		assert.notEqual(s.reads[0].opts.publicOnly, false, address);
	}
	assert.ok(!addressExpires(new URL("https://example.com/a.png?sig=abc")));
});

test("an address the server cannot read is refused with a sentence", async () => {
	const s = storage();
	for (const address of ["local://media/abc", "blob:https://actioneditor.com/1b2c", "data:image/png;base64,AAAA", "http://example.com/a.png", "not an address", ""]) {
		const err = await rejects(() => readProviderInput(s.supabase, USER, address, {}, s.deps), "invalid_request");
		assert.match(err.message, /Add it to your library/, address);
	}
	assert.equal(s.signed.length + s.reads.length, 0);
});

test("a read that fails says why, and never names the file", async () => {
	const own = `https://${HOST}/storage/v1/object/sign/post-media-private/${USER}/a.png?token=t`;
	const gone = storage();
	gone.setMissing();
	await rejects(() => readProviderInput(gone.supabase, USER, own, {}, gone.deps), "invalid_request");

	const cases: Array<[UrlReadError, ProviderErrorCode, RegExp]> = [
		[new UrlReadError("too-large", "test"), "invalid_request", /over 100 MB/],
		[new UrlReadError("status", "test"), "invalid_request", /expired or the file is gone/],
		[new UrlReadError("refused", "test"), "invalid_request", /Add it to your library/],
		[new UrlReadError("unanswered", "test"), "unavailable", /Try again/],
	];
	for (const [failure, code, say] of cases) {
		const s = storage();
		s.failWith(failure);
		const err = await rejects(() => readProviderInput(s.supabase, USER, own, {}, s.deps), code);
		assert.match(err.message, say);
		assert.ok(!err.message.includes("a.png") && !err.message.includes(HOST));
	}
});

// ── What the account spent ───────────────────────────────────────────────────

const USAGE = {
	time_series: [
		{
			bucket: "2026-10-23T00:00:00Z",
			results: [
				{ model: "higgsfield-ai/soul/v2/standard", unit: "generation", quantity: "120", unit_price: "0.0940", cost: "11.2800", currency: "USD" },
				{ model: "kling-video/v3.0/pro/text-to-video", unit: "second", quantity: "50", unit_price: "0.0962", cost: "4.8100", currency: "USD" },
			],
		},
		{ bucket: "2026-10-24T00:00:00Z", results: [{ model: "higgsfield-ai/soul/v2/standard", unit: "generation", quantity: "1", unit_price: "0.0940", cost: "0.0940", currency: "USD" }] },
	],
	total: 2,
	page: 1,
	limit: 100,
};

test("the usage call asks for the last 30 whole days, a bucket a day", () => {
	assert.deepEqual(usageWindow(new Date("2026-12-01T15:30:00Z")), { start: "2026-11-02T00:00:00Z", end: "2026-12-02T00:00:00Z", timeframe: "day", limit: 100 });
});

test("spend is the sum of the documented `cost` strings; any other shape gives none", () => {
	assert.equal(spentIn(USAGE), 16.18);
	assert.equal(spentIn({ time_series: [], total: 0, page: 1, limit: 100 }), 0);
	assert.equal(spentIn([{ id: "s1" }]), undefined);
	assert.equal(spentIn({ time_series: [{ results: [{ cost: "abc" }] }] }), undefined);
	assert.equal(spentIn({ time_series: [{ results: [{ cost: "1.00", currency: "EUR" }] }] }), undefined);
});

test("verify answers what the account spent when the usage call answers, with one call", async () => {
	const v = vendor({ json: USAGE });
	assert.deepEqual(await generator.verify(SECRETS, v.fetchImpl), { spent: { amount: 16.18, unit: "USD", days: 30 } });
	assert.equal(v.calls.length, 1);
	const url = new URL(v.calls[0].url);
	assert.equal(url.pathname, "/models/usage");
	assert.equal(url.searchParams.get("timeframe"), "day");
	assert.equal(url.searchParams.get("limit"), "100");
	assert.equal(v.calls[0].headers.Authorization, `Key ${KEY_ID}:${KEY_SECRET}`);
});

test("verify: a refused key stops at once; any other usage failure falls back to the style list", async () => {
	const bad = vendor({ status: 401, json: { detail: "Unauthorized" } });
	await rejects(() => generator.verify(SECRETS, bad.fetchImpl), "bad_key");
	assert.equal(bad.calls.length, 1);

	const expired = vendor({ status: 403, json: { code: "api_key_expired", detail: "API key expired" } });
	await rejects(() => generator.verify(SECRETS, expired.fetchImpl), "bad_key");
	assert.equal(expired.calls.length, 1);

	for (const first of [{ status: 404, json: { detail: "Not Found" } }, { status: 500, json: {} }, new Error("socket")]) {
		const v = vendor(first, { json: [] });
		assert.deepEqual(await generator.verify(SECRETS, v.fetchImpl), {});
		assert.equal(v.calls.length, 2);
		assert.equal(v.calls[1].url, "https://api.higgsfield.ai/v1/text2image/soul-styles/v2");
	}
	// And a key the style list refuses is still refused.
	await rejects(() => generator.verify(SECRETS, vendor({ status: 404, json: {} }, { status: 401, json: {} }).fetchImpl), "bad_key");
});

// ── Rows added on 2026-12-01 ─────────────────────────────────────────────────

test("a model's published price rides in the line under its name", () => {
	const priced = MODEL_ROWS.filter((row) => row.price);
	assert.ok(priced.length > 40, `${priced.length} rows carry a price`);
	for (const row of priced) {
		assert.match(row.price ?? "", /\$\d|by tokens|by video tokens/, row.id);
		assert.ok((toModel(row).about ?? "").endsWith(`Higgsfield's list price: ${row.price}.`), row.id);
	}
	const none = modelRow("higgsfield-ai/soul/v2/standard");
	assert.ok(none && !none.price && !(toModel(none).about ?? "").includes("list price"));
});

test("video and audio references go out under the endpoint's own array names", () => {
	const row = modelRow("bytedance/seedance-2.5/reference-to-video");
	assert.ok(row);
	const CLIP = "https://files.example.com/in/clip.mp4";
	const VOICE = "https://files.example.com/in/voice.wav";
	const read = readInput(row, { prompt: "p", video_1: CLIP, audio_1: VOICE });
	assert.ok(read.ok);
	assert.deepEqual(read.body.video_urls, [CLIP]);
	assert.deepEqual(read.body.audio_urls, [VOICE]);
	assert.ok(!("image_urls" in read.body), "an empty reference list is left out");
	assert.deepEqual(read.media, [
		{ key: "video_urls", index: 0 },
		{ key: "audio_urls", index: 0 },
	]);

	// "Provide at least one nonempty reference array."
	const bare = readInput(row, { prompt: "p" });
	assert.ok(!bare.ok && /at least one reference/.test(bare.say));
	const wan = modelRow("wan/v2.7/reference-to-video");
	assert.ok(wan);
	const noRef = readInput(wan, { prompt: "p" });
	assert.ok(!noRef.ok && /reference image or video/.test(noRef.say));
});

test("motion control, a video edit and a series send the fields their pages document", () => {
	const IMG = "https://files.example.com/in/start.jpg";
	const CLIP = "https://files.example.com/in/clip.mp4";

	const motion = modelRow("kling-video/v3/motion-control/pro");
	assert.ok(motion);
	const m = readInput(motion, { image_url: IMG, video_url: CLIP });
	assert.ok(m.ok);
	assert.deepEqual(m.body, { image_url: IMG, video_url: CLIP, keep_original_sound: "yes", character_orientation: "video" });
	const noVideo = readInput(motion, { image_url: IMG });
	assert.ok(!noVideo.ok);

	const edit = modelRow("kling-video/o3/video-edit");
	assert.ok(edit);
	const e = readInput(edit, { prompt: "make it snow", video_1: CLIP });
	assert.ok(e.ok);
	assert.deepEqual(e.body, { prompt: "make it snow", video_urls: [CLIP], mode: "pro" });
	assert.ok(!("duration" in e.body), "the page: do not send a separate duration field");

	const series = modelRow("kling-image/v4.0/text-to-image/series");
	assert.ok(series);
	const none = readInput(series, { prompt: "a tea set" });
	assert.ok(!none.ok && /Pictures is needed/.test(none.say));
	const s = readInput(series, { prompt: "a tea set", series_amount: 4 });
	assert.ok(s.ok);
	assert.equal(s.body.series_amount, 4);
	assert.ok(!readInput(series, { prompt: "a tea set", series_amount: 11 }).ok);

	const cinema = modelRow("higgsfield/cinema-studio/4.0");
	assert.ok(cinema);
	const c = readInput(cinema, { prompt: "a chase", genre: "noir", camera_movement: "dolly-zoom" });
	assert.ok(c.ok);
	assert.equal(c.body.genre, "noir");
	assert.equal(c.body.camera_movement, "dolly-zoom");
	assert.ok(!("era" in c.body), "a choice left empty is not sent: the director makes it");
	assert.ok(!readInput(cinema, { prompt: "a chase", genre: "auto" }).ok, 'the page: the literal value "auto" is not accepted');
});
