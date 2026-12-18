/**
 * The Higgsfield adapter (integrations/higgsfield/): how it signs a call, how each of
 * Higgsfield's errors and statuses reads in core's words, the body each frame-naming scheme
 * gets, strict validation, the webhook and idempotency on a submit, the estimate, the lists a
 * key can read, and the model table itself.
 *
 * Every answer here is one Higgsfield's documentation publishes (docs.higgsfield.ai, read
 * 2026-12-01). Nothing leaves the machine: `fetchImpl` is always the fake below.
 *
 * Run: npx tsx test/higgsfield-provider.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { generator } from "../integrations/higgsfield";
import { BROWSE_KINDS } from "../integrations/higgsfield/browse";
import { END_IMAGE, FRAME_FIELDS, MODEL_ROWS, modelRow, START_IMAGE } from "../integrations/higgsfield/catalog";
import { credentialsOf, downloadHeaders, higgsfieldError } from "../integrations/higgsfield/client";
import manifest from "../integrations/higgsfield/manifest";
import { allowedKeys, mimeOf, parseStatus, readInput, toModel, webhookFor } from "../integrations/higgsfield/requests";
import { type FetchLike, ProviderError, type ProviderErrorCode, type ProviderModel, type ProviderSecrets } from "../lib/generators/types";

const KEY_ID = "3f0c8a2e-5b7d-4e19-9a61-2c4d8e7f1a90";
const KEY_SECRET = "hfsk_0123456789abcdefSECRETa91f";
const SECRETS: ProviderSecrets = { keyId: KEY_ID, keySecret: KEY_SECRET };
const REQUEST_ID = "d7e6c0f3-6699-4f6c-bb45-2ad7fd9158ff";
const CTX = { webhookUrl: "https://app.example.com/api/providers/webhook/tok_9f2c", idempotencyKey: "0b0e9a4e-4b53-4d0c-a0f7-5a8f6f3f7c11" };
const IMG = "https://files.example.com/in/start.jpg";
const IMG2 = "https://files.example.com/in/end.jpg";

interface Seen {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: unknown;
	rawBody: string;
}

/** A vendor that answers each call from `answers` (in order; the last repeats) and remembers what it was sent. */
function vendor(...answers: Array<{ status?: number; json?: unknown; text?: string; headers?: Record<string, string> } | Error>) {
	const calls: Seen[] = [];
	let i = 0;
	const fetchImpl: FetchLike = async (url, init) => {
		const rawBody = typeof init?.body === "string" ? init.body : "";
		calls.push({
			url,
			method: init?.method ?? "GET",
			headers: { ...(init?.headers as Record<string, string>) },
			body: rawBody ? JSON.parse(rawBody) : undefined,
			rawBody,
		});
		const answer = answers[Math.min(i++, answers.length - 1)];
		if (answer instanceof Error) throw answer;
		const text = answer.text ?? (answer.json === undefined ? "" : JSON.stringify(answer.json));
		const status = answer.status ?? 200;
		return new Response(status === 202 || status === 204 ? null : text, { status, headers: answer.headers });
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

const model = (id: string): ProviderModel => {
	const row = modelRow(id);
	assert.ok(row, id);
	return toModel(row);
};

// ── The key ──────────────────────────────────────────────────────────────────

test("a call is signed as `Authorization: Key <id>:<secret>`, and the secret is nowhere else", async () => {
	const v = vendor({ status: 403, json: { detail: "Forbidden" } }, { json: [{ id: "s1", name: "Editorial", description: "A polished editorial image style.", preview_url: "https://cdn.example.com/soul-style-preview.jpg" }] });
	const account = await generator.verify(SECRETS, v.fetchImpl);
	assert.deepEqual(account, {}, "with no usage answer, nothing about the account comes back");
	// The usage call first; when it is refused for a reason that is not the key, the style list proves the key.
	assert.equal(v.calls.length, 2);
	assert.ok(v.calls[0].url.startsWith("https://api.higgsfield.ai/models/usage?"));
	assert.equal(v.calls[1].url, "https://api.higgsfield.ai/v1/text2image/soul-styles/v2");
	for (const call of v.calls) {
		assert.equal(call.method, "GET");
		assert.equal(call.headers.Authorization, `Key ${KEY_ID}:${KEY_SECRET}`);
		assert.ok(!call.url.includes(KEY_SECRET) && !call.url.includes(KEY_ID));
	}

	// A submit carries a URL, a body and several headers: the secret is in exactly one of them.
	const s = vendor({ json: { status: "queued", request_id: REQUEST_ID } });
	await generator.submit({ model: "higgsfield-ai/soul/v2/standard", input: { prompt: "a red fox in snow" } }, SECRETS, CTX, s.fetchImpl);
	const call = s.calls[0];
	assert.ok(!call.url.includes(KEY_SECRET) && !call.url.includes(KEY_ID));
	assert.ok(!call.rawBody.includes(KEY_SECRET) && !call.rawBody.includes(KEY_ID));
	for (const [name, value] of Object.entries(call.headers)) {
		if (name === "Authorization") continue;
		assert.ok(!value.includes(KEY_SECRET), `${name} carries the secret`);
	}
});

test("the pair pasted whole as id:secret into either box is split", () => {
	assert.deepEqual(credentialsOf({ keyId: `${KEY_ID}:${KEY_SECRET}`, keySecret: `${KEY_ID}:${KEY_SECRET}` }), { id: KEY_ID, secret: KEY_SECRET });
	assert.deepEqual(credentialsOf({ keyId: KEY_ID, keySecret: `${KEY_ID}:${KEY_SECRET}` }), { id: KEY_ID, secret: KEY_SECRET });
	assert.deepEqual(credentialsOf({ keyId: `${KEY_ID}:${KEY_SECRET}`, keySecret: KEY_SECRET }), { id: KEY_ID, secret: KEY_SECRET });
	assert.deepEqual(credentialsOf({ keyId: ` ${KEY_ID} `, keySecret: `${KEY_SECRET}\n` }), { id: KEY_ID, secret: KEY_SECRET });
	assert.throws(() => credentialsOf({ keyId: KEY_ID, keySecret: "" }), (e: unknown) => e instanceof ProviderError && e.code === "bad_key");
	assert.throws(() => credentialsOf({}), (e: unknown) => e instanceof ProviderError && e.code === "bad_key");
});

test("no call is made without both halves of the key", async () => {
	const v = vendor({ json: [] });
	await rejects(() => generator.verify({ keyId: KEY_ID }, v.fetchImpl), "bad_key");
	assert.equal(v.calls.length, 0);
});

test("the key is added to a download only on the API host itself", () => {
	assert.equal(downloadHeaders("https://cdn.example.com/video.mp4", SECRETS), undefined);
	assert.equal(downloadHeaders("https://cdn.higgsfield.ai/out/video.mp4", SECRETS), undefined);
	assert.equal(downloadHeaders("https://api.higgsfield.ai.evil.example/video.mp4", SECRETS), undefined);
	assert.equal(downloadHeaders("http://api.higgsfield.ai/files/video.mp4", SECRETS), undefined);
	assert.deepEqual(downloadHeaders("https://api.higgsfield.ai/files/video.mp4", SECRETS), { Authorization: `Key ${KEY_ID}:${KEY_SECRET}` });
});

// ── Errors ───────────────────────────────────────────────────────────────────

test("each Higgsfield error becomes one ProviderError code", async () => {
	const submit = (answer: Parameters<typeof vendor>[0]) =>
		generator.submit({ model: "higgsfield-ai/soul/v2/standard", input: { prompt: "a red fox" } }, SECRETS, CTX, vendor(answer).fetchImpl);
	const verify = (answer: Parameters<typeof vendor>[0]) => generator.verify(SECRETS, vendor(answer).fetchImpl);

	await rejects(() => verify({ status: 401, json: { detail: "Invalid credentials" } }), "bad_key");
	const expired = await rejects(
		() => verify({ status: 403, json: { code: "api_key_expired", detail: "This API key has expired.", expires_at: "2026-09-21T12:00:00Z" } }),
		"bad_key",
	);
	assert.match(expired.message, /expired/);
	await rejects(() => verify({ status: 403, json: { code: "api_key_disabled", detail: "This API key is disabled." } }), "bad_key");
	// A disabled key is a bad key on a submit too, not a low balance.
	await rejects(() => submit({ status: 403, json: { code: "api_key_disabled", detail: "This API key is disabled." } }), "bad_key");

	const broke = await rejects(() => submit({ status: 403, json: { detail: "Insufficient balance" } }), "no_credit");
	assert.equal(broke.status, 403);
	// The same 403 on a read is not about money and not about the key.
	await rejects(() => verify({ status: 403, json: { detail: "Verification required for this feature" } }), "unsupported");

	const full = await rejects(
		() =>
			submit({
				status: 429,
				headers: { "Retry-After": "30" },
				json: { detail: { code: "account_queue_full", message: "Too many queued generations for this account", retryable: true, limit: 40, retry_after_seconds: 30 } },
			}),
		"rate_limited",
	);
	assert.match(full.message, /30 seconds/);
	await rejects(() => submit({ status: 429, json: { detail: "Maximum number of concurrent requests (2) has been reached" } }), "rate_limited");

	await rejects(() => submit({ status: 404, json: { detail: "Not Found" } }), "not_found");
	await rejects(() => submit({ status: 423, json: { detail: "Model is temporarily blocked" } }), "unavailable");
	await rejects(() => submit({ status: 500, text: "<html>oops</html>" }), "unavailable");
	await rejects(() => submit({ status: 503, json: { detail: { code: "admission_control_unavailable", retryable: true } } }), "unavailable");
	await rejects(() => submit(new Error("connect ECONNREFUSED")), "unavailable");
	await rejects(() => submit(new DOMException("The operation timed out.", "TimeoutError")), "unavailable");
	await rejects(() => submit({ status: 200, text: "not json" }), "unavailable");

	const mismatch = await rejects(() => submit({ status: 422, json: { detail: "Idempotency-Key was already used with different request parameters" } }), "invalid_request");
	assert.match(mismatch.message, /Idempotency-Key was already used/);
	const listed = await rejects(
		() => submit({ status: 422, json: { detail: [{ loc: ["body", "aspect_ratio"], msg: "Input should be '9:16', '16:9' or '1:1'", type: "enum" }] } }),
		"invalid_request",
	);
	assert.equal(listed.message, "aspect_ratio: Input should be '9:16', '16:9' or '1:1'");
	await rejects(() => submit({ status: 400, json: { detail: "Input image could not be downloaded" } }), "invalid_request");
});

test("an error message never repeats the key, even when Higgsfield echoes it", () => {
	const err = higgsfieldError(400, { detail: `Bad header: Key ${KEY_ID}:${KEY_SECRET}` }, null, { secrets: [KEY_SECRET, KEY_ID] });
	assert.equal(err.code, "invalid_request");
	assert.ok(!err.message.includes(KEY_SECRET) && !err.message.includes(KEY_ID), err.message);
});

// ── Statuses ─────────────────────────────────────────────────────────────────

test("each Higgsfield status maps onto core's states", async () => {
	const poll = async (json: unknown, hintModel = "kling-video/v3.0/pro/image-to-video") => {
		const v = vendor({ json });
		const status = await generator.poll(REQUEST_ID, SECRETS, { model: hintModel }, v.fetchImpl);
		assert.equal(v.calls[0].url, `https://api.higgsfield.ai/requests/${REQUEST_ID}/status`);
		assert.equal(v.calls[0].method, "GET");
		return status;
	};
	assert.deepEqual(await poll({ status: "queued", request_id: REQUEST_ID }), { state: "queued" });
	assert.deepEqual(await poll({ status: "in_progress", request_id: REQUEST_ID }), { state: "running" });
	assert.deepEqual(await poll({ status: "completed", request_id: REQUEST_ID, video: { url: "https://cdn.example.com/video.mp4" } }), {
		state: "completed",
		outputs: [{ url: "https://cdn.example.com/video.mp4", mime: "video/mp4" }],
	});
	assert.deepEqual(
		await poll(
			{
				status: "completed",
				request_id: REQUEST_ID,
				expires_at: "2026-10-31T12:05:12.481Z",
				images: [{ url: "https://cdn.example.com/image-1.jpg" }, { url: "https://cdn.example.com/image-2.jpg" }],
			},
			"higgsfield-ai/soul/v2/standard",
		),
		{
			state: "completed",
			outputs: [
				{ url: "https://cdn.example.com/image-1.jpg", mime: "image/jpeg" },
				{ url: "https://cdn.example.com/image-2.jpg", mime: "image/jpeg" },
			],
		},
	);
	// The documented audio sample repeats one address under `audio` and `audios`: it is taken once.
	assert.deepEqual(
		await poll({ status: "completed", request_id: REQUEST_ID, audio: { url: "https://cdn.example.com/audio.mp3" }, audios: [{ url: "https://cdn.example.com/audio.mp3" }] }),
		{ state: "completed", outputs: [{ url: "https://cdn.example.com/audio.mp3", mime: "audio/mpeg" }] },
	);
	assert.deepEqual(await poll({ status: "failed", request_id: REQUEST_ID, error: "Generation failed" }), { state: "failed", message: "Generation failed" });
	assert.equal((await poll({ status: "nsfw", request_id: REQUEST_ID })).state, "nsfw");
	assert.equal((await poll({ status: "canceled", request_id: REQUEST_ID })).state, "canceled");
	// Finished with nothing to show is a failure, not an empty success.
	assert.equal((await poll({ status: "completed", request_id: REQUEST_ID, images: [] })).state, "failed");
	// A state this code has not met keeps the job waiting.
	assert.deepEqual(await poll({ status: "post_processing", request_id: REQUEST_ID }), { state: "running" });
});

test("a result's mime comes from its address, else from what kind of file it is", () => {
	assert.equal(mimeOf("https://cdn.example.com/a/b.png?sig=1", "image"), "image/png");
	assert.equal(mimeOf("https://cdn.example.com/a/b.webp", "image"), "image/webp");
	assert.equal(mimeOf("https://cdn.example.com/a/b", "image"), "image/jpeg");
	assert.equal(mimeOf("https://cdn.example.com/a/b", "video"), "video/mp4");
	assert.equal(mimeOf("https://cdn.example.com/a/b.mov", "video"), "video/quicktime");
	assert.equal(mimeOf("https://cdn.example.com/a/b", "image", "image/webp"), "image/webp");
	// The model's own kind comes first when a request returns more than one kind.
	const mixed = parseStatus({ status: "completed", images: [{ url: "https://cdn.example.com/cover.jpg" }], video: { url: "https://cdn.example.com/v.mp4" } }, "image");
	assert.equal(mixed.state === "completed" && mixed.outputs[0].mime, "image/jpeg");
	// An address that is not https is not a result.
	assert.equal(parseStatus({ status: "completed", video: { url: "http://cdn.example.com/v.mp4" } }).state, "failed");
});

test("a result on the API host is downloaded with the key in a header; one on a CDN with none", async () => {
	const onApi = await generator.poll(REQUEST_ID, SECRETS, { model: "x" }, vendor({ json: { status: "completed", video: { url: "https://api.higgsfield.ai/files/out.mp4" } } }).fetchImpl);
	assert.ok(onApi.state === "completed");
	assert.deepEqual(onApi.outputs[0].headers, { Authorization: `Key ${KEY_ID}:${KEY_SECRET}` });
	assert.ok(!onApi.outputs[0].url.includes(KEY_SECRET));
	const onCdn = await generator.poll(REQUEST_ID, SECRETS, { model: "x" }, vendor({ json: { status: "completed", video: { url: "https://cdn.example.com/out.mp4" } } }).fetchImpl);
	assert.ok(onCdn.state === "completed");
	assert.equal(onCdn.outputs[0].headers, undefined);
});

test("poll passes on a request Higgsfield does not know, and a refused key", async () => {
	await rejects(() => generator.poll(REQUEST_ID, SECRETS, { model: "x" }, vendor({ status: 404, json: { detail: "Not Found" } }).fetchImpl), "not_found");
	await rejects(() => generator.poll(REQUEST_ID, SECRETS, { model: "x" }, vendor({ status: 401, json: { detail: "Invalid credentials" } }).fetchImpl), "bad_key");
	// The id is one path segment whatever it holds.
	const v = vendor({ json: { status: "queued" } });
	await generator.poll("a/b?c", SECRETS, { model: "x" }, v.fetchImpl);
	assert.equal(v.calls[0].url, "https://api.higgsfield.ai/requests/a%2Fb%3Fc/status");
});

// ── Submit ───────────────────────────────────────────────────────────────────

test("submit posts to the model's path with the webhook in the query and the job id as Idempotency-Key", async () => {
	const v = vendor({
		json: {
			status: "queued",
			request_id: REQUEST_ID,
			status_url: `https://api.higgsfield.ai/requests/${REQUEST_ID}/status`,
			cancel_url: `https://api.higgsfield.ai/requests/${REQUEST_ID}/cancel`,
			expires_after: 604800,
		},
	});
	const out = await generator.submit(
		{ model: "bytedance/seedance-2.5/text-to-video", input: { prompt: "waves at dusk", duration: 8, aspect_ratio: "9:16" } },
		SECRETS,
		CTX,
		v.fetchImpl,
	);
	assert.deepEqual(out, { requestId: REQUEST_ID });
	const call = v.calls[0];
	const url = new URL(call.url);
	assert.equal(call.method, "POST");
	assert.equal(url.origin + url.pathname, "https://api.higgsfield.ai/bytedance/seedance-2.5/text-to-video");
	assert.equal(url.searchParams.get("hf_webhook"), CTX.webhookUrl);
	assert.ok(call.url.includes(`hf_webhook=${encodeURIComponent(CTX.webhookUrl)}`), "the webhook is URL-encoded");
	assert.equal(call.headers["Idempotency-Key"], CTX.idempotencyKey);
	assert.equal(call.headers["Content-Type"], "application/json");
	// The fields sit at the top level of the body (no `params` wrapper), with the row's defaults stated.
	assert.deepEqual(call.body, { prompt: "waves at dusk", duration: 8, resolution: "720p", bitrate_mode: "high", generate_audio: true, aspect_ratio: "9:16" });
});

test("a webhook Higgsfield would refuse is left off, and a key that is not visible ASCII is not sent", async () => {
	assert.equal(webhookFor("http://localhost:3000/api/providers/webhook/t"), undefined);
	assert.equal(webhookFor("https://localhost:3000/api/providers/webhook/t"), undefined);
	assert.equal(webhookFor("https://127.0.0.1/api/providers/webhook/t"), undefined);
	assert.equal(webhookFor("https://user:pw@app.example.com/hook"), undefined);
	assert.equal(webhookFor(CTX.webhookUrl), CTX.webhookUrl);
	const v = vendor({ json: { status: "queued", request_id: REQUEST_ID } });
	await generator.submit(
		{ model: "higgsfield-ai/soul/v2/standard", input: { prompt: "a red fox" } },
		SECRETS,
		{ webhookUrl: "http://localhost:3000/api/providers/webhook/t", idempotencyKey: "has a space" },
		v.fetchImpl,
	);
	assert.equal(v.calls[0].url, "https://api.higgsfield.ai/higgsfield-ai/soul/v2/standard");
	assert.equal(v.calls[0].headers["Idempotency-Key"], undefined);
});

test("submit refuses a bad request before any call, and an answer with no request id", async () => {
	const v = vendor({ json: { status: "queued" } });
	await rejects(() => generator.submit({ model: "higgsfield-ai/soul/v2/standard", input: {} }, SECRETS, CTX, v.fetchImpl), "invalid_request");
	await rejects(() => generator.submit({ model: "not/a/model", input: { prompt: "x" } }, SECRETS, CTX, v.fetchImpl), "invalid_request");
	await rejects(() => generator.submit({ model: "../estimate/x", input: { prompt: "x" } }, SECRETS, CTX, v.fetchImpl), "invalid_request");
	assert.equal(v.calls.length, 0);
	await rejects(() => generator.submit({ model: "higgsfield-ai/soul/v2/standard", input: { prompt: "a fox" } }, SECRETS, CTX, v.fetchImpl), "unavailable");
});

// ── Frames ───────────────────────────────────────────────────────────────────

test("start and end frames are sent under each model family's own field names", () => {
	const body = (id: string, input: Record<string, unknown>) => {
		const row = modelRow(id);
		assert.ok(row, id);
		const read = readInput(row, input);
		assert.ok(read.ok, read.ok ? "" : read.say);
		return read.body;
	};
	// Kling 3.0 Standard / Pro: image_url + last_image_url.
	assert.deepEqual(body("kling-video/v3.0/pro/image-to-video", { prompt: "she turns", [START_IMAGE]: IMG, [END_IMAGE]: IMG2 }), {
		image_url: IMG,
		last_image_url: IMG2,
		prompt: "she turns",
		sound: "on",
		duration: 5,
		cfg_scale: 0.5,
	});
	// Seedance, LTX, MiniMax H3, PixVerse, Wan 2.7 / 3.0, Kling 4.0: image_url + end_image_url.
	assert.deepEqual(body("bytedance/seedance-2.5/image-to-video", { [START_IMAGE]: IMG, [END_IMAGE]: IMG2 }), {
		image_url: IMG,
		end_image_url: IMG2,
		duration: 5,
		resolution: "720p",
		bitrate_mode: "high",
		generate_audio: true,
	});
	// Kling O3 / Omni first-last-frame: first_frame_url + last_frame_url.
	assert.deepEqual(body("kling-video/o3/first-last-frame", { prompt: "day to night", [START_IMAGE]: IMG, [END_IMAGE]: IMG2 }), {
		first_frame_url: IMG,
		last_frame_url: IMG2,
		prompt: "day to night",
		mode: "pro",
		sound: "off",
		duration: 5,
	});
	// A start frame only: image_url, and no end frame is offered.
	assert.deepEqual(body("kling-video/v2.6/pro/image-to-video", { prompt: "rain", [START_IMAGE]: IMG, duration: "10" }), {
		image_url: IMG,
		prompt: "rain",
		sound: "on",
		duration: 10,
		cfg_scale: 0.5,
	});
	const startOnly = modelRow("kling-video/v2.6/pro/image-to-video");
	assert.ok(startOnly);
	assert.ok(!allowedKeys(startOnly).has(END_IMAGE));
	assert.equal(readInput(startOnly, { prompt: "rain", [START_IMAGE]: IMG, [END_IMAGE]: IMG2 }).ok, false);

	// Every scheme in the table is one of the four, and the form's two names never reach the API.
	for (const row of MODEL_ROWS) {
		if (!row.frames) continue;
		const names = FRAME_FIELDS[row.frames.scheme];
		assert.ok(names, row.id);
		const read = readInput(row, { ...sample(row.id), [START_IMAGE]: IMG, ...(names.end ? { [END_IMAGE]: IMG2 } : {}) });
		assert.ok(read.ok, `${row.id}: ${read.ok ? "" : read.say}`);
		assert.equal(read.body[names.start], IMG, row.id);
		if (names.end) assert.equal(read.body[names.end], IMG2, row.id);
		assert.ok(!(START_IMAGE in read.body) && !(END_IMAGE in read.body), row.id);
	}
});

test("frames: a needed start image, an end image alone, and an address that is not public https", () => {
	const pro = modelRow("kling-video/v3.0/pro/image-to-video");
	assert.ok(pro);
	const say = (input: Record<string, unknown>) => {
		const read = readInput(pro, input);
		return read.ok ? null : read.say;
	};
	assert.match(say({ prompt: "x" }) ?? "", /start image is needed/i);
	assert.match(say({ prompt: "x", [START_IMAGE]: "http://files.example.com/a.jpg" }) ?? "", /https/);
	assert.match(say({ prompt: "x", [START_IMAGE]: "asset://abc" }) ?? "", /https/);
	assert.match(say({ prompt: "x", [START_IMAGE]: IMG, [END_IMAGE]: "data:image/png;base64,AAAA" }) ?? "", /https/);
	const grok = modelRow("xai/grok-imagine-video/v1.5/reference-to-video");
	assert.ok(grok);
	assert.equal(readInput(grok, { prompt: "a comet" }).ok, true, "Grok video takes a prompt alone");
});

// ── Validation ───────────────────────────────────────────────────────────────

test("validate is strict per model: a setting the model does not have is refused", () => {
	const soul = model("higgsfield-ai/soul/v2/standard");
	assert.equal(generator.validate({ model: soul.id, input: { prompt: "a red fox" } }, soul), null);
	assert.match(generator.validate({ model: soul.id, input: { prompt: "a red fox", duration: 5 } }, soul) ?? "", /no setting called "duration"/);
	assert.match(generator.validate({ model: soul.id, input: { prompt: "a red fox", image_url: IMG } }, soul) ?? "", /no setting called "image_url"/);
	// Kling has no seed; Soul does.
	const kling = model("kling-video/v3.0/pro/text-to-video");
	assert.match(generator.validate({ model: kling.id, input: { prompt: "x", seed: 7 } }, kling) ?? "", /no setting called "seed"/);
	assert.equal(generator.validate({ model: soul.id, input: { prompt: "x", seed: 7 } }, soul), null);

	assert.match(generator.validate({ model: soul.id, input: {} }, soul) ?? "", /Prompt is needed/);
	assert.match(generator.validate({ model: soul.id, input: { prompt: "   " } }, soul) ?? "", /Prompt is needed/);
	assert.match(generator.validate({ model: soul.id, input: { prompt: "x", aspect_ratio: "5:4" } }, soul) ?? "", /Aspect ratio must be one of/);
	assert.match(generator.validate({ model: soul.id, input: { prompt: "x", seed: 0 } }, soul) ?? "", /between 1 and 1000000/);
	assert.match(generator.validate({ model: soul.id, input: { prompt: "x", seed: 1.5 } }, soul) ?? "", /whole number/);
	assert.match(generator.validate({ model: soul.id, input: { prompt: "x", batch_size: 2 } }, soul) ?? "", /Images must be one of: 1, 4/);
	assert.match(generator.validate({ model: soul.id, input: { prompt: "x", enhance_prompt: "yes" } }, soul) ?? "", /on or off/);
	assert.match(generator.validate({ model: kling.id, input: { prompt: "x", duration: 16 } }, kling) ?? "", /between 3 and 15/);

	// A model that is not in the table, or a model object that is not the request's.
	assert.ok(generator.validate({ model: "nope/model", input: { prompt: "x" } }, soul));
	assert.ok(generator.validate({ model: kling.id, input: { prompt: "x" } }, soul));
	assert.ok(generator.validate({ model: soul.id, input: null as unknown as Record<string, unknown> }, soul));
});

test("validate: text lengths, rules between settings, lists and picks", () => {
	const z = model("z-image/turbo");
	assert.match(generator.validate({ model: z.id, input: { prompt: "x".repeat(801) } }, z) ?? "", /at most 800/);

	// Qwen: thinking needs the prompt extended.
	const qwen = model("alibaba/qwen-image-3/text-to-image");
	assert.equal(generator.validate({ model: qwen.id, input: { prompt: "x" } }, qwen), null);
	assert.match(generator.validate({ model: qwen.id, input: { prompt: "x", prompt_extend: false } }, qwen) ?? "", /Thinking needs Extend prompt/);
	assert.equal(generator.validate({ model: qwen.id, input: { prompt: "x", prompt_extend: false, enable_thinking: false } }, qwen), null);

	// Kling 4.0: HDR needs 1080p or 4k.
	const k4 = model("kling-video/v4.0/text-to-video");
	assert.match(generator.validate({ model: k4.id, input: { prompt: "x", dynamic_range: "hdr", resolution: "720p" } }, k4) ?? "", /HDR needs/);
	assert.equal(generator.validate({ model: k4.id, input: { prompt: "x", dynamic_range: "hdr", resolution: "4k" } }, k4), null);

	// A list of images: numbered in the form, one array for the API.
	const edit = modelRow("bytedance/seedream/v5.0/pro/edit");
	assert.ok(edit);
	assert.match((readInput(edit, { prompt: "make it night" }) as { say: string }).say, /Image is needed/);
	const two = readInput(edit, { prompt: "make it night", image_1: IMG, image_3: IMG2 });
	assert.ok(two.ok);
	assert.deepEqual(two.body.image_urls, [IMG, IMG2]);
	assert.ok(!("image_1" in two.body));
	const whole = readInput(edit, { prompt: "make it night", image_urls: [IMG, IMG2] });
	assert.ok(whole.ok);
	assert.deepEqual(whole.body.image_urls, [IMG, IMG2]);
	assert.equal(readInput(edit, { prompt: "x", image_urls: Array.from({ length: 11 }, () => IMG) }).ok, false);
	assert.equal(readInput(edit, { prompt: "x", image_urls: ["ftp://x/y.jpg"] }).ok, false);

	// Marketing Studio: enhancing with the preset needs the preset and the product image.
	const ms = modelRow("marketing-studio/image/flare");
	assert.ok(ms);
	assert.equal(readInput(ms, { prompt: "a mug" }).ok, true);
	assert.match((readInput(ms, { prompt: "a mug", enhance_prompt: true }) as { say: string }).say, /needs a preset/);
	assert.match((readInput(ms, { prompt: "a mug", enhance_prompt: true, preset_id: "p-1" }) as { say: string }).say, /product image/);
	assert.equal(readInput(ms, { prompt: "a mug", enhance_prompt: true, preset_id: "p-1", image_1: IMG }).ok, true);

	// A strength with nothing to apply it to is left out.
	const soul = modelRow("higgsfield-ai/soul/v2/standard");
	assert.ok(soul);
	const plain = readInput(soul, { prompt: "x", custom_reference_strength: 0.8 });
	assert.ok(plain.ok && !("custom_reference_strength" in plain.body));
	const withId = readInput(soul, { prompt: "x", custom_reference_id: "3eb3ad49-775d-40bd-b5e5-38b105108780", style_id: "464ea177-8d40-4940-8d9d-b438bab269c7" });
	assert.ok(withId.ok);
	assert.deepEqual(withId.body, {
		prompt: "x",
		aspect_ratio: "1:1",
		resolution: "720p",
		enhance_prompt: false,
		custom_reference_id: "3eb3ad49-775d-40bd-b5e5-38b105108780",
		custom_reference_strength: 1,
		style_id: "464ea177-8d40-4940-8d9d-b438bab269c7",
		batch_size: 1,
	});

	// Genjutsu Restyle needs its video and a style.
	const restyle = modelRow("higgsfield/genjutsu/restyle/v1.0");
	assert.ok(restyle);
	assert.match((readInput(restyle, { preset_id: "c2143317-f28d-4c3c-a0b8-39bd547e08a7" }) as { say: string }).say, /Video is needed/);
	assert.match((readInput(restyle, { video_url: "https://files.example.com/in.mp4" }) as { say: string }).say, /Style is needed/);

	// AI Influencer: one picked look becomes the `selection` object.
	const inf = modelRow("higgsfield/ai-influencer");
	assert.ok(inf);
	const picked = readInput(inf, { brief: "a chef", selection: "hair:long_wavy" });
	assert.ok(picked.ok);
	assert.deepEqual(picked.body.selection, { hair: ["long_wavy"] });
	assert.equal(readInput(inf, { selection: "nocolon" }).ok, false);
	const asObject = readInput(inf, { selection: { hair: ["long_wavy"], eyes: ["green"] } });
	assert.ok(asObject.ok);
	assert.deepEqual(asObject.body.selection, { hair: ["long_wavy"], eyes: ["green"] });
	assert.equal(readInput(inf, { selection: { hair: "long_wavy" } }).ok, false);
});

// ── Estimate ─────────────────────────────────────────────────────────────────

test("an estimate posts the submit's body to /estimate/<model id> and reads `usd`", async () => {
	const v = vendor({ json: { usd: "0.094" } });
	const req = { model: "higgsfield-ai/soul/v2/standard", input: { prompt: "a red fox", aspect_ratio: "16:9" } };
	assert.ok(generator.estimateCost);
	assert.deepEqual(await generator.estimateCost(req, SECRETS, v.fetchImpl), { amount: 0.094, unit: "USD" });
	assert.equal(v.calls[0].url, "https://api.higgsfield.ai/estimate/higgsfield-ai/soul/v2/standard");
	assert.equal(v.calls[0].method, "POST");
	assert.equal(v.calls[0].headers["Idempotency-Key"], undefined, "idempotency keys do not apply to estimates");
	const s = vendor({ json: { status: "queued", request_id: REQUEST_ID } });
	await generator.submit(req, SECRETS, CTX, s.fetchImpl);
	assert.deepEqual(v.calls[0].body, s.calls[0].body);

	// No readable price, or a model that is away: no estimate, not a failure.
	assert.equal(await generator.estimateCost(req, SECRETS, vendor({ json: { usd: "soon" } }).fetchImpl), null);
	assert.equal(await generator.estimateCost(req, SECRETS, vendor({ json: {} }).fetchImpl), null);
	assert.equal(await generator.estimateCost(req, SECRETS, vendor({ status: 404, json: { detail: "Not Found" } }).fetchImpl), null);
	assert.equal(await generator.estimateCost(req, SECRETS, vendor({ status: 503, json: {} }).fetchImpl), null);
	// A refused key and a refused input are still said.
	await rejects(() => generator.estimateCost?.(req, SECRETS, vendor({ status: 401, json: { detail: "Invalid credentials" } }).fetchImpl) as Promise<unknown>, "bad_key");
	await rejects(() => generator.estimateCost?.(req, SECRETS, vendor({ status: 422, json: { detail: "bad" } }).fetchImpl) as Promise<unknown>, "invalid_request");
	await rejects(() => generator.estimateCost?.({ model: req.model, input: { nope: 1 } }, SECRETS, vendor({ json: {} }).fetchImpl) as Promise<unknown>, "invalid_request");
});

// ── Cancel ───────────────────────────────────────────────────────────────────

test("cancel posts to the request's cancel path; a request that already started is not an error", async () => {
	assert.ok(generator.cancel);
	const ok = vendor({ status: 202 });
	await generator.cancel(REQUEST_ID, SECRETS, { model: "x" }, ok.fetchImpl);
	assert.equal(ok.calls[0].url, `https://api.higgsfield.ai/requests/${REQUEST_ID}/cancel`);
	assert.equal(ok.calls[0].method, "POST");
	await generator.cancel(REQUEST_ID, SECRETS, { model: "x" }, vendor({ status: 400, json: { detail: "Request is already processing" } }).fetchImpl);
	await rejects(() => generator.cancel?.(REQUEST_ID, SECRETS, { model: "x" }, vendor({ status: 401, json: { detail: "Invalid credentials" } }).fetchImpl) as Promise<unknown>, "bad_key");
	await rejects(() => generator.cancel?.(REQUEST_ID, SECRETS, { model: "x" }, vendor({ status: 404, json: { detail: "Not Found" } }).fetchImpl) as Promise<unknown>, "not_found");
});

// ── Browse ───────────────────────────────────────────────────────────────────

test("Soul IDs page by number, and say when one is not ready", async () => {
	const first = vendor({
		json: {
			total: 3,
			page: 1,
			page_size: 2,
			total_pages: 2,
			items: [
				{ id: "3eb3ad49-775d-40bd-b5e5-38b105108780", name: "Mara", status: "completed", model_version: "v2", thumbnail_url: "https://cdn.example.com/mara.jpg", created_at: "2026-11-20T10:00:00Z" },
				{ id: "9a1d7c55-0b0e-4a52-9d53-0f6f7f1a2b3c", name: "Jon", status: "in_progress" },
			],
		},
	});
	const page1 = await generator.browse({ kind: "soul_ids", limit: 2 }, SECRETS, first.fetchImpl);
	assert.equal(first.calls[0].url, "https://api.higgsfield.ai/v1/custom-references/list?page=1&page_size=2");
	assert.equal(first.calls[0].headers.Authorization, `Key ${KEY_ID}:${KEY_SECRET}`);
	assert.deepEqual(page1, {
		items: [
			{
				id: "3eb3ad49-775d-40bd-b5e5-38b105108780",
				kind: "soul_ids",
				name: "Mara",
				thumbnailUrl: "https://cdn.example.com/mara.jpg",
				createdAt: "2026-11-20T10:00:00Z",
				meta: { version: "v2" },
			},
			{ id: "9a1d7c55-0b0e-4a52-9d53-0f6f7f1a2b3c", kind: "soul_ids", name: "Jon", status: "in_progress" },
		],
		nextCursor: "2",
	});
	const second = vendor({ json: { total: 3, page: 2, page_size: 2, total_pages: 2, items: [{ id: "c", name: "Ada", status: "completed" }] } });
	const page2 = await generator.browse({ kind: "soul_ids", limit: 2, cursor: page1.nextCursor }, SECRETS, second.fetchImpl);
	assert.equal(second.calls[0].url, "https://api.higgsfield.ai/v1/custom-references/list?page=2&page_size=2");
	assert.equal(page2.items.length, 1);
	assert.equal(page2.nextCursor, undefined);
	// No more than the documented page size is asked for, and a cursor that is not a number starts over.
	const big = vendor({ json: { items: [] } });
	await generator.browse({ kind: "soul_ids", limit: 100, cursor: "abc" }, SECRETS, big.fetchImpl);
	assert.equal(big.calls[0].url, "https://api.higgsfield.ai/v1/custom-references/list?page=1&page_size=20");
});

test("styles and presets come as lists with previews; none is a file", async () => {
	const styles = vendor({
		json: [
			{ id: "st-1", name: "Editorial", description: "A polished editorial image style.", preview_url: "https://cdn.example.com/soul-style-preview.jpg" },
			{ id: "st-2", name: "Grunge", preview_url: "https://cdn.example.com/grunge.jpg" },
			{ id: "st-3", name: "Y2K" },
		],
	});
	const v2 = await generator.browse({ kind: "soul_styles_v2", limit: 2 }, SECRETS, styles.fetchImpl);
	assert.equal(styles.calls[0].url, "https://api.higgsfield.ai/v1/text2image/soul-styles/v2");
	assert.deepEqual(v2.items[0], { id: "st-1", kind: "soul_styles_v2", name: "Editorial", thumbnailUrl: "https://cdn.example.com/soul-style-preview.jpg" });
	assert.equal(v2.nextCursor, "2", "the whole list comes at once, so pages are cut from it");
	const rest = await generator.browse({ kind: "soul_styles_v2", limit: 2, cursor: "2" }, SECRETS, styles.fetchImpl);
	assert.deepEqual(rest, { items: [{ id: "st-3", kind: "soul_styles_v2", name: "Y2K" }] });
	const v1 = vendor({ json: [] });
	await generator.browse({ kind: "soul_styles" }, SECRETS, v1.fetchImpl);
	assert.equal(v1.calls[0].url, "https://api.higgsfield.ai/v1/text2image/soul-styles");

	const restyle = vendor({
		json: {
			model: "higgsfield/genjutsu/restyle/v1.0",
			items: [{ id: "c2143317-f28d-4c3c-a0b8-39bd547e08a7", name: "Cel-Shaded CG Anime", preview_url: "https://cdn.higgsfield.ai/restyle_presets/259d7ddb-4201-49f7-8a91-cee5bce28715.webp" }],
		},
	});
	const presets = await generator.browse({ kind: "restyle_presets" }, SECRETS, restyle.fetchImpl);
	assert.equal(restyle.calls[0].url, "https://api.higgsfield.ai/models/higgsfield/genjutsu/restyle/v1.0/presets");
	assert.deepEqual(presets.items, [
		{
			id: "c2143317-f28d-4c3c-a0b8-39bd547e08a7",
			kind: "restyle_presets",
			name: "Cel-Shaded CG Anime",
			thumbnailUrl: "https://cdn.higgsfield.ai/restyle_presets/259d7ddb-4201-49f7-8a91-cee5bce28715.webp",
		},
	]);

	const marketing = vendor({
		json: {
			total: 120,
			cursor: 50,
			items: [{ id: "mp-1", type: "ads", name: "Editorial product portrait", cover_image: null, metadata: { aspect_ratio: "3:4", group_name: "Editorial" }, format_slugs: [] }],
		},
	});
	const ms = await generator.browse({ kind: "marketing_presets", query: "editorial", limit: 50 }, SECRETS, marketing.fetchImpl);
	assert.equal(marketing.calls[0].url, "https://api.higgsfield.ai/marketing-studio/image/presets?search=editorial&size=50&cursor=0");
	assert.deepEqual(ms, {
		items: [{ id: "mp-1", kind: "marketing_presets", name: "Editorial product portrait", meta: { group: "Editorial", aspect: "3:4", type: "ads" } }],
		nextCursor: "50",
	});
	const last = vendor({ json: { total: 120, cursor: null, items: [] } });
	const end = await generator.browse({ kind: "marketing_presets", cursor: "100" }, SECRETS, last.fetchImpl);
	assert.equal(last.calls[0].url, "https://api.higgsfield.ai/marketing-studio/image/presets?size=24&cursor=100");
	assert.equal(end.nextCursor, undefined);
});

test("AI Influencer looks open by category, and an option's id is what the model takes", async () => {
	const options = {
		config_revision: "r1",
		categories: [
			{ key: "hair", label: "Hair", tiers: ["normal"], max: 1, options: [{ key: "long_wavy", label: "Long wavy", img: "https://cdn.example.com/hair.webp", color: null, tiers: ["normal", "freak"], slot: null, exclusive: false }] },
			{ key: "eyes", label: "Eyes", tiers: ["normal"], max: 1, options: [] },
		],
	};
	const v = vendor({ json: options });
	const top = await generator.browse({ kind: "influencer_options" }, SECRETS, v.fetchImpl);
	assert.equal(v.calls[0].url, "https://api.higgsfield.ai/models/higgsfield/ai-influencer/options");
	assert.deepEqual(top.items, [
		{ id: "hair", kind: "influencer_options", name: "Hair", isFolder: true },
		{ id: "eyes", kind: "influencer_options", name: "Eyes", isFolder: true },
	]);
	const inside = await generator.browse({ kind: "influencer_options", parentId: "hair" }, SECRETS, v.fetchImpl);
	assert.deepEqual(inside.items, [{ id: "hair:long_wavy", kind: "influencer_options", name: "Long wavy", thumbnailUrl: "https://cdn.example.com/hair.webp", meta: { types: "normal, freak" } }]);
	const row = modelRow("higgsfield/ai-influencer");
	assert.ok(row);
	const read = readInput(row, { selection: inside.items[0].id });
	assert.ok(read.ok);
	assert.deepEqual(read.body.selection, { hair: ["long_wavy"] });
	await rejects(() => generator.browse({ kind: "influencer_options", parentId: "nope" }, SECRETS, v.fetchImpl), "not_found");
});

test("past generations and files cannot be listed or imported, and the adapter says so", async () => {
	const v = vendor({ json: {} });
	for (const kind of ["videos", "generations", "assets", "files", ""]) {
		await rejects(() => generator.browse({ kind }, SECRETS, v.fetchImpl), "unsupported");
	}
	await rejects(() => generator.resolveImport({ kind: "soul_ids", id: "x" }, SECRETS, v.fetchImpl), "unsupported");
	assert.equal(v.calls.length, 0);
	await rejects(() => generator.browse({ kind: "soul_ids" }, SECRETS, vendor({ status: 401, json: { detail: "Invalid credentials" } }).fetchImpl), "bad_key");
});

// ── The manifest and the table ───────────────────────────────────────────────

test("the manifest declares what the adapter does", () => {
	const p = manifest.provider;
	assert.ok(p);
	assert.deepEqual(p.capabilities, ["image.generate", "video.generate", "account.browse"]);
	assert.deepEqual(p.credentialFields.map((f) => f.key), ["keyId", "keySecret"]);
	assert.equal(p.credentialFields.find((f) => f.key === "keySecret")?.secret, true);
	assert.equal(p.outputPolicy.trainingExcluded, true);
	assert.equal(p.outputPolicy.aiDisclosure, true);
	assert.match(p.outputPolicy.reason, /5\.2\(iv\)/);
	assert.deepEqual(p.browse.map((b) => b.kind).sort(), [...BROWSE_KINDS].sort());
	for (const b of p.browse) {
		assert.equal(b.importable, false, `${b.kind}: nothing listable is a file`);
		assert.equal(b.pickable, true, b.kind);
	}
});

/** A request that fills every required input of a row and leaves the rest to its defaults. */
function sample(id: string): Record<string, unknown> {
	const input: Record<string, unknown> = {};
	for (const field of model(id).fields) {
		if (!field.required) continue;
		if (field.type === "image") input[field.key] = IMG;
		else if (field.type === "video") input[field.key] = "https://files.example.com/in/clip.mp4";
		else if (field.type === "audio") input[field.key] = "https://files.example.com/in/voice.wav";
		else if (field.type === "browse") input[field.key] = "c2143317-f28d-4c3c-a0b8-39bd547e08a7";
		else if (field.type === "number") input[field.key] = field.min ?? 1;
		else input[field.key] = "a lighthouse at dawn";
	}
	// "At least one of these" (ModelRow.needOne): the first is given.
	for (const need of modelRow(id)?.needOne ?? []) input[need.keys[0]] = IMG;
	return input;
}

test("the model table: ids are unique, and every row's defaults pass its own validation", async () => {
	const ids = new Set<string>();
	for (const row of MODEL_ROWS) {
		assert.ok(!ids.has(row.id), `${row.id} is listed twice`);
		ids.add(row.id);
		assert.match(row.id, /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)+$/, `${row.id}: an endpoint path`);
		assert.ok(!row.id.startsWith("estimate/") && !row.id.startsWith("requests/") && !row.id.startsWith("v1/"), row.id);
	}
	const models = await generator.models(SECRETS, vendor(new Error("models() must not call Higgsfield")).fetchImpl);
	assert.equal(models.length, MODEL_ROWS.length);
	assert.ok(models.some((m) => m.output === "image") && models.some((m) => m.output === "video"));
	const kinds = new Set<string>(BROWSE_KINDS);

	for (const m of models) {
		const row = modelRow(m.id);
		assert.ok(row, m.id);
		assert.ok(m.label && m.about, m.id);

		// A form key is used once, and is one the request may carry.
		const keys = m.fields.map((f) => f.key);
		assert.equal(new Set(keys).size, keys.length, `${m.id}: a form key is listed twice`);
		const allowed = allowedKeys(row);
		for (const key of keys) assert.ok(allowed.has(key), `${m.id}.${key}`);

		for (const field of m.fields) {
			if (field.type === "select") {
				assert.ok(field.options && field.options.length > 0, `${m.id}.${field.key}: options`);
				if (field.default !== undefined) assert.ok(field.options.some((o) => o.value === field.default), `${m.id}.${field.key}: default is an option`);
			}
			if (field.type === "number" && typeof field.default === "number") {
				assert.ok(field.default >= (field.min ?? -Infinity) && field.default <= (field.max ?? Infinity), `${m.id}.${field.key}: default in range`);
			}
			if (field.type === "browse") assert.ok(field.browseKind && kinds.has(field.browseKind), `${m.id}.${field.key}: browse kind ${field.browseKind}`);
		}
		// Rules and `onlyWith` name inputs the row really has.
		for (const rule of row.rules ?? []) {
			assert.ok(allowed.has(rule.when[0]), `${m.id}: rule on ${rule.when[0]}`);
			assert.ok(allowed.has(rule.need), `${m.id}: rule needs ${rule.need}`);
		}
		for (const param of row.params) if (param.onlyWith) assert.ok(allowed.has(param.onlyWith), `${m.id}.${param.key}: onlyWith ${param.onlyWith}`);

		// The required inputs alone, everything else on its default.
		const input = sample(m.id);
		assert.equal(generator.validate({ model: m.id, input }, m), null, m.id);
		const read = readInput(row, input);
		assert.ok(read.ok, m.id);
		// What is sent is JSON with only the endpoint's own field names.
		for (const key of Object.keys(read.body)) assert.ok(!/^(start_image|end_image|image_\d+)$/.test(key), `${m.id}: form key ${key} reached the body`);
		assert.deepEqual(JSON.parse(JSON.stringify(read.body)), read.body, m.id);

		// The form's own starting values (strings for selects, as a page sends them) pass too.
		const fromForm: Record<string, unknown> = { ...input };
		for (const field of m.fields) if (field.default !== undefined && !(field.key in fromForm)) fromForm[field.key] = field.default;
		assert.equal(generator.validate({ model: m.id, input: fromForm }, m), null, `${m.id}: form defaults`);
		assert.deepEqual((readInput(row, fromForm) as { body: unknown }).body, read.body, `${m.id}: form defaults give the same body`);

		// And one setting it does not have is refused.
		assert.ok(generator.validate({ model: m.id, input: { ...input, not_a_setting: 1 } }, m), m.id);
	}
});
