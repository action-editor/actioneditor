/**
 * The HeyGen adapter (integrations/heygen/) against recorded answers: no real call is made.
 * The payloads are the samples and field lists of HeyGen's v3 docs and OpenAPI spec as read on
 * 2026-12-01 (developers.heygen.com).
 *
 * Run: npx tsx test/heygen-provider.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { generator } from "../integrations/heygen";
import manifest from "../integrations/heygen/manifest";
import { BROWSE_KINDS } from "../integrations/heygen/browse";
import { heygenError } from "../integrations/heygen/client";
import { parseStatus } from "../integrations/heygen/requests";
import { type ExternalStatus, type FetchLike, ProviderError, type ProviderModel } from "../lib/generators/types";

const KEY = "sk_V2_test_key_0123456789abcdef";
const SECRETS = { apiKey: KEY };
const CTX = { webhookUrl: "https://app.example.com/api/providers/webhook/tok_abc", idempotencyKey: "job 42/á" };

interface Call {
	method: string;
	url: URL;
	headers: Record<string, string>;
	body: Record<string, unknown> | null;
	raw: string;
}

type Answer = { status?: number; json?: unknown; headers?: Record<string, string>; text?: string } | Error;

/** A fetch that answers by "METHOD /path" (the longest matching prefix wins) and records every call. */
function fakeFetch(routes: Record<string, Answer | ((call: Call) => Answer)>): { fetchImpl: FetchLike; calls: Call[] } {
	const calls: Call[] = [];
	const fetchImpl: FetchLike = async (input, init) => {
		const url = new URL(input);
		const method = init?.method ?? "GET";
		const raw = typeof init?.body === "string" ? init.body : "";
		const call: Call = { method, url, headers: { ...(init?.headers as Record<string, string>) }, body: raw ? JSON.parse(raw) : null, raw };
		calls.push(call);
		const key = Object.keys(routes)
			.filter((k) => `${method} ${url.pathname}` === k)
			.concat(Object.keys(routes).filter((k) => k.endsWith("*") && `${method} ${url.pathname}`.startsWith(k.slice(0, -1))))
			.at(0);
		if (!key) throw new Error(`unexpected call ${method} ${url.pathname}`);
		const route = routes[key];
		const answer = typeof route === "function" ? route(call) : route;
		if (answer instanceof Error) throw answer;
		return new Response(answer.text ?? JSON.stringify(answer.json ?? {}), { status: answer.status ?? 200, headers: answer.headers });
	};
	return { fetchImpl, calls };
}

async function rejects(work: Promise<unknown>, code: string, message?: RegExp): Promise<ProviderError> {
	try {
		await work;
	} catch (err) {
		assert.ok(err instanceof ProviderError, `a ProviderError, not ${String(err)}`);
		assert.equal(err.code, code, err.message);
		if (message) assert.match(err.message, message);
		assert.ok(!err.message.includes(KEY), "the key is never in a message");
		return err;
	}
	assert.fail(`expected a ${code} error`);
}

/** The key travels only in the X-Api-Key header: not in a URL, a body or any other header. */
function assertKeyOnlyInHeader(calls: Call[]): void {
	assert.ok(calls.length > 0);
	for (const c of calls) {
		assert.equal(c.url.origin, "https://api.heygen.com");
		assert.match(c.url.pathname, /^\/v3\//, "v3 only");
		assert.equal(c.headers["X-Api-Key"], KEY);
		assert.ok(!c.url.toString().includes(KEY), "not in the URL");
		assert.ok(!c.raw.includes(KEY), "not in the body");
		for (const [name, value] of Object.entries(c.headers)) {
			if (name !== "X-Api-Key") assert.ok(!value.includes(KEY), `not in ${name}`);
		}
	}
}

// ── Recorded payloads ────────────────────────────────────────────────────────

const ME_WALLET = {
	data: {
		username: "maya_a1b2",
		email: "maya@example.com",
		first_name: "Maya",
		last_name: "Lopez",
		billing_type: "wallet",
		wallet: { currency: "usd", remaining_balance: 42.5, auto_reload: null },
		subscription: null,
		usage_based: null,
	},
};
const KEY_SELF_FULL = {
	data: { key_id: "key_1", key_name: "Editor", status: "active", scope_mode: "full", scopes: ["*:*"], expires_at: null, expires_in_seconds: null },
};

// /docs/avatar-looks sample.
const LOOKS_PAGE = {
	data: [
		{
			id: "look_def456",
			name: "Monica - Business Casual",
			avatar_type: "photo_avatar",
			group_id: "group_abc123",
			gender: "female",
			preview_image_url: "https://files.heygen.ai/look/preview_def456.jpg",
			preview_video_url: "https://files.heygen.ai/look/preview_def456.mp4",
			default_voice_id: "voice_xyz789",
			tags: ["business", "casual", "female"],
			supported_api_engines: ["heygen-avatar-6", "heygen-avatar-6-turbo", "avatar_iv", "avatar_v"],
			status: "completed",
		},
	],
	has_more: true,
	next_token: "eyJsYXN0X2lkIjoiNDU2In0",
};
const LOOK = { data: LOOKS_PAGE.data[0] };

const GROUPS_PAGE = {
	data: [
		{
			id: "group_abc123",
			name: "Monica",
			preview_image_url: "https://files.heygen.ai/group/abc.jpg",
			preview_video_url: null,
			gender: "female",
			created_at: 1793750400,
			looks_count: 3,
			default_voice_id: "voice_xyz789",
			consent_status: null,
			status: "completed",
		},
	],
	has_more: false,
	next_token: null,
};

const VOICES_PRIVATE = {
	data: [
		{
			voice_id: "voice_xyz789",
			mode: "instant",
			name: "My clone",
			language: "en",
			gender: "female",
			status: "ACTIVE",
			created_at: 1793750400,
			preview_audio_url: "https://files.heygen.ai/voice/preview.wav?Expires=1793760000",
			tags: [],
			locale: "en-US",
		},
		{ voice_id: "voice_pending", mode: "professional", name: "Training", status: "PENDING", created_at: 1793750500 },
	],
	has_more: false,
};

const VIDEO_DONE = {
	data: {
		id: "vid_1",
		title: "Welcome",
		status: "completed",
		created_at: 1793750400,
		completed_at: 1793750520,
		video_url: "https://resource2.heygen.ai/videos/vid_1/out.mp4?Expires=1793760000&Signature=x",
		thumbnail_url: "https://files.heygen.com/thumb/vid_1.jpg",
		gif_url: "https://files.heygen.com/gif/vid_1.gif",
		duration: 31.4,
		folder_id: null,
		video_page_url: "https://app.heygen.com/videos/vid_1",
	},
};

// /docs/models/avatar-6 sample.
const MODEL_VIDEO_DONE = {
	data: {
		video_id: "VIDEO_ID",
		status: "completed",
		model: "heygen-avatar-6",
		created_at: 1793750400,
		video_url: "https://resource2.heygen.ai/videos/.../VIDEO.mp4",
		duration: 12.6,
		width: 2880,
		height: 1620,
		aspect_ratio: "16:9",
	},
};

// /docs/templates-guide sample, in the shape of GET /v3/templates/{id}.
const TEMPLATE = {
	data: {
		id: "tpl_1",
		name: "Welcome video",
		thumbnail_url: "https://files.heygen.com/tpl/1.jpg",
		aspect_ratio: "16:9",
		variables: {
			name: { type: "text", content: "there" },
			tagline: { type: "text", content: "Welcome to HeyGen" },
			voiceover: { type: "voice", voice_id: "330290724a1b470fb63153f34d4c0183" },
			presenter: { type: "character", avatar_id: "Annie_expressive5_public" },
			background: { type: "image", asset: { type: "url", url: "https://example.com/office.jpg" }, fit: "cover" },
		},
		scene_ids: ["BSueuHJY"],
		scenes: [{ scene_id: "BSueuHJY", script: "Hi {{name}}, Welcome to HeyGen", variables: [{ name: "name", variable_type: "text" }] }],
	},
};

const error = (code: string, message: string, param?: string) => ({
	error: { code, message, ...(param ? { param } : {}), doc_url: "https://developers.heygen.com/docs/error-codes", request_id: "req_1" },
});

// ── Manifest ─────────────────────────────────────────────────────────────────

test("the manifest lists exactly the kinds the adapter browses, and real addresses", () => {
	const p = manifest.provider;
	assert.ok(p);
	assert.deepEqual([...p.browse.map((b) => b.kind)].sort(), [...BROWSE_KINDS].sort());
	assert.equal(p.keysUrl, "https://platform.heygen.com/api-keys");
	assert.deepEqual(p.credentialFields.map((f) => f.key), ["apiKey"]);
	assert.equal(p.outputPolicy.trainingExcluded, true);
	assert.equal(p.outputPolicy.aiDisclosure, true);
	assert.deepEqual(p.browse.filter((b) => b.importable).map((b) => b.kind), ["videos", "translations", "lipsyncs", "assets", "brand_kits"]);
	assert.deepEqual(p.browse.filter((b) => b.pickable).map((b) => b.kind), ["avatars", "voices"]);
	assert.equal(generator.id, manifest.id);
	assert.equal(generator.cancel, undefined, "HeyGen cannot cancel a job");
});

// ── verify ───────────────────────────────────────────────────────────────────

test("verify: the account's name and wallet balance, with the key only in its header", async () => {
	const { fetchImpl, calls } = fakeFetch({ "GET /v3/users/me": { json: ME_WALLET }, "GET /v3/api_keys/self": { json: KEY_SELF_FULL } });
	const account = await generator.verify(SECRETS, fetchImpl);
	assert.deepEqual(account, { label: "maya@example.com", accountId: "maya_a1b2", balance: { amount: 42.5, unit: "USD" } });
	assert.deepEqual(calls.map((c) => c.url.pathname).sort(), ["/v3/api_keys/self", "/v3/users/me"]);
	assertKeyOnlyInHeader(calls);
});

test("verify: subscription and usage-based balances", async () => {
	const subscription = {
		data: {
			username: "u1",
			email: null,
			first_name: "Sam",
			last_name: null,
			billing_type: "subscription",
			wallet: null,
			subscription: { plan: "creator", credits: { premium_credits: { remaining: 120, resets_at: "2027-01-01" }, add_on_credits: { remaining: 30, resets_at: "2027-01-01" } } },
			usage_based: null,
		},
	};
	let { fetchImpl } = fakeFetch({ "GET /v3/users/me": { json: subscription }, "GET /v3/api_keys/self": { json: KEY_SELF_FULL } });
	assert.deepEqual(await generator.verify(SECRETS, fetchImpl), { label: "Sam", accountId: "u1", balance: { amount: 150, unit: "credits" } });

	const usage = { data: { username: "u2", wallet: null, subscription: null, usage_based: { spending_current_usd: 12.5, spending_cap_usd: 100, included_credits: null, remaining_credits: null } } };
	({ fetchImpl } = fakeFetch({ "GET /v3/users/me": { json: usage }, "GET /v3/api_keys/self": { status: 500, json: {} } }));
	assert.deepEqual(await generator.verify(SECRETS, fetchImpl), { label: "u2", accountId: "u2", balance: { amount: 87.5, unit: "USD" } });
});

test("verify: a read-only or soon-expiring key is said on the label; an expired one is refused", async () => {
	const readOnly = { data: { key_name: "Viewer", status: "active", scope_mode: "read_only", scopes: ["*:read"], expires_in_seconds: 3 * 86_400 } };
	let { fetchImpl } = fakeFetch({ "GET /v3/users/me": { json: ME_WALLET }, "GET /v3/api_keys/self": { json: readOnly } });
	const account = await generator.verify(SECRETS, fetchImpl);
	assert.equal(account.label, "maya@example.com · read-only key: it can list but not generate · key expires in 3 days");

	const custom = { data: { key_name: "Lists", scope_mode: "custom", scopes: ["avatars:read", "videos:read"], expires_in_seconds: null } };
	({ fetchImpl } = fakeFetch({
		"GET /v3/users/me": { status: 403, json: error("insufficient_api_key_scope", "This endpoint requires account:read.") },
		"GET /v3/api_keys/self": { json: custom },
	}));
	const limited = await generator.verify(SECRETS, fetchImpl);
	assert.equal(limited.label, "Lists · this key cannot make videos (no videos:write) · this key cannot read the account (no account:read)");
	assert.equal(limited.balance, undefined);

	({ fetchImpl } = fakeFetch({ "GET /v3/users/me": { json: ME_WALLET }, "GET /v3/api_keys/self": { json: { data: { expires_in_seconds: 0 } } } }));
	await rejects(generator.verify(SECRETS, fetchImpl), "bad_key", /expired/);
});

test("verify: a refused key is bad_key, and no key at all makes no call", async () => {
	const { fetchImpl } = fakeFetch({ "GET /v3/*": { status: 401, json: error("unauthorized", `Invalid API key ${KEY}`) } });
	const err = await rejects(generator.verify(SECRETS, fetchImpl), "bad_key");
	assert.equal(err.status, 401);

	const none = fakeFetch({});
	await rejects(generator.verify({ apiKey: "  " }, none.fetchImpl), "bad_key");
	assert.equal(none.calls.length, 0);
});

// ── The one error mapping ────────────────────────────────────────────────────

test("every HeyGen failure maps to one of core's codes", async () => {
	const cases: [number, unknown, string][] = [
		[401, error("unauthorized", "Invalid key"), "bad_key"],
		[401, error("api_key_owner_workspace_access_revoked", "Owner left"), "bad_key"],
		[403, error("forbidden", "No"), "bad_key"],
		[403, error("insufficient_api_key_scope", "Requires videos:write"), "unsupported"],
		[403, error("resource_access_denied", "Not yours"), "unsupported"],
		[403, error("api_endpoint_disabled", "Off"), "unsupported"],
		[402, error("insufficient_credit", "Top up"), "no_credit"],
		[402, error("usage_limit_reached", "Cap"), "no_credit"],
		[404, error("video_not_found", "No such video"), "not_found"],
		[410, error("endpoint_retired", "v2 is gone"), "unsupported"],
		[429, error("rate_limit_exceeded", "Slow down"), "rate_limited"],
		[409, error("request_in_progress", "Still running"), "unavailable"],
		[500, error("internal_error", "Oops"), "unavailable"],
		[503, null, "unavailable"],
		[400, error("invalid_parameter", "Extra inputs are not permitted", "service_tier"), "invalid_request"],
		[400, error("download_failed", "Could not fetch the file"), "invalid_request"],
		[422, error("realistic_human_reference_not_allowed", "Enterprise only"), "invalid_request"],
	];
	for (const [status, body, code] of cases) {
		const { fetchImpl } = fakeFetch({ "GET /v3/videos": { status, json: body } });
		const err = await rejects(generator.browse({ kind: "videos" }, SECRETS, fetchImpl), code);
		assert.equal(err.status, status);
	}
	assert.equal(heygenError(400, error("invalid_parameter", "Extra inputs are not permitted", "service_tier"), null).message, "Extra inputs are not permitted (service_tier)");
	assert.match(heygenError(429, null, "12").message, /12 seconds/);
	assert.match(heygenError(403, error("insufficient_api_key_scope", "Requires videos:write"), null).message, /videos:write/);
});

test("a dropped connection, a timeout and an unreadable answer are unavailable, with nothing of the error passed on", async () => {
	let { fetchImpl } = fakeFetch({ "GET /v3/videos": new Error(`connect ECONNREFUSED with ${KEY}`) });
	let err = await rejects(generator.browse({ kind: "videos" }, SECRETS, fetchImpl), "unavailable");
	assert.ok(!err.message.includes("ECONNREFUSED"));

	({ fetchImpl } = fakeFetch({ "GET /v3/videos": new DOMException("The operation timed out", "TimeoutError") }));
	await rejects(generator.browse({ kind: "videos" }, SECRETS, fetchImpl), "unavailable");

	({ fetchImpl } = fakeFetch({ "GET /v3/videos": { status: 200, text: "<html>gateway</html>" } }));
	err = await rejects(generator.browse({ kind: "videos" }, SECRETS, fetchImpl), "unavailable");
	assert.equal(err.status, 200);
});

// ── browse ───────────────────────────────────────────────────────────────────

test("browse avatars: own groups as folders plus the public folder; a group opens into looks", async () => {
	const { fetchImpl, calls } = fakeFetch({ "GET /v3/avatars": { json: GROUPS_PAGE }, "GET /v3/avatars/looks": { json: LOOKS_PAGE } });
	const root = await generator.browse({ kind: "avatars", limit: 500 }, SECRETS, fetchImpl);
	assert.equal(calls[0].url.searchParams.get("ownership"), "private");
	assert.equal(calls[0].url.searchParams.get("limit"), "50", "HeyGen's maximum for avatars");
	assert.equal(calls[0].url.searchParams.get("token"), null);
	assert.deepEqual(root.items.map((i) => [i.id, i.isFolder]), [
		["public", true],
		["group:group_abc123", true],
	]);
	assert.equal(root.items[1].name, "Monica");
	assert.deepEqual(root.items[1].meta, { looks: 3, gender: "female" });
	assert.equal(root.items[1].createdAt, "2026-11-04T00:00:00.000Z");
	assert.equal(root.nextCursor, undefined);

	const looks = await generator.browse({ kind: "avatars", parentId: "group:group_abc123", limit: 24 }, SECRETS, fetchImpl);
	assert.equal(calls[1].url.pathname, "/v3/avatars/looks");
	assert.equal(calls[1].url.searchParams.get("group_id"), "group_abc123");
	assert.equal(calls[1].url.searchParams.get("limit"), "24");
	assert.equal(looks.nextCursor, "eyJsYXN0X2lkIjoiNDU2In0");
	assert.deepEqual(looks.items, [
		{
			id: "look_def456",
			kind: "avatars",
			name: "Monica - Business Casual",
			thumbnailUrl: "https://files.heygen.ai/look/preview_def456.jpg",
			previewUrl: "https://files.heygen.ai/look/preview_def456.mp4",
			meta: { type: "photo_avatar", gender: "female", engines: "heygen-avatar-6, heygen-avatar-6-turbo, avatar_iv, avatar_v", default_voice: true },
		},
	]);

	// The next page passes HeyGen's own token back and adds no folder.
	await generator.browse({ kind: "avatars", parentId: "group:group_abc123", cursor: looks.nextCursor }, SECRETS, fetchImpl);
	assert.equal(calls[2].url.searchParams.get("token"), "eyJsYXN0X2lkIjoiNDU2In0");

	const pub = await generator.browse({ kind: "avatars", parentId: "public" }, SECRETS, fetchImpl);
	assert.equal(calls[3].url.searchParams.get("ownership"), "public");
	assert.deepEqual(pub.items.map((i) => i.id), ["group:group_abc123"]);

	await rejects(generator.browse({ kind: "avatars", parentId: "elsewhere" }, SECRETS, fetchImpl), "not_found");
	assertKeyOnlyInHeader(calls);
});

test("browse voices: own voices with a preview, the public folder, and search in HeyGen's library", async () => {
	const { fetchImpl, calls } = fakeFetch({ "GET /v3/models/audio/voices": { json: VOICES_PRIVATE } });
	const mine = await generator.browse({ kind: "voices" }, SECRETS, fetchImpl);
	assert.equal(calls[0].url.searchParams.get("type"), "private");
	assert.equal(calls[0].url.searchParams.get("query"), null, "a filter on private voices is a 400 at HeyGen");
	assert.deepEqual(mine.items.map((i) => i.id), ["public", "voice_xyz789", "voice_pending"]);
	const clone = mine.items[1];
	assert.equal(clone.previewUrl, "https://files.heygen.ai/voice/preview.wav?Expires=1793760000");
	assert.equal(clone.mime, "audio/wav");
	assert.equal(clone.status, undefined);
	assert.deepEqual(clone.meta, { language: "en", locale: "en-US", gender: "female", mode: "instant" });
	assert.equal(mine.items[2].status, "pending");

	const found = await generator.browse({ kind: "voices", query: " british " }, SECRETS, fetchImpl);
	assert.equal(calls[1].url.searchParams.get("type"), "public");
	assert.equal(calls[1].url.searchParams.get("query"), "british");
	assert.ok(!found.items.some((i) => i.isFolder));

	await generator.browse({ kind: "voices", parentId: "public", limit: 1000 }, SECRETS, fetchImpl);
	assert.equal(calls[2].url.searchParams.get("type"), "public");
	assert.equal(calls[2].url.searchParams.get("limit"), "100");
});

test("browse videos: title search, paging, and an empty page with more to come is read past", async () => {
	let n = 0;
	const { fetchImpl, calls } = fakeFetch({
		"GET /v3/videos": () => {
			n++;
			if (n === 1) return { json: { data: [], has_more: true, next_token: "t2" } };
			return { json: { data: [VIDEO_DONE.data, { id: "vid_2", title: null, status: "processing", created_at: 1793750600 }], has_more: true, next_token: "t3" } };
		},
	});
	const page = await generator.browse({ kind: "videos", query: "Welcome", limit: 10 }, SECRETS, fetchImpl);
	assert.equal(calls.length, 2);
	assert.equal(calls[0].url.searchParams.get("title"), "Welcome");
	assert.equal(calls[0].url.searchParams.get("limit"), "10");
	assert.equal(calls[1].url.searchParams.get("token"), "t2");
	assert.equal(page.nextCursor, "t3");
	assert.deepEqual(page.items[0], {
		id: "vid_1",
		kind: "videos",
		name: "Welcome",
		thumbnailUrl: "https://files.heygen.com/thumb/vid_1.jpg",
		mediaUrl: VIDEO_DONE.data.video_url,
		mime: "video/mp4",
		durationSec: 31.4,
		createdAt: "2026-11-04T00:00:00.000Z",
	});
	assert.equal(page.items[1].name, "Untitled video");
	assert.equal(page.items[1].status, "processing");
	assert.equal(page.items[1].mediaUrl, undefined);
});

test("browse templates, translations, lipsyncs and brand kits", async () => {
	const { fetchImpl } = fakeFetch({
		"GET /v3/templates": { json: { data: [{ id: "tpl_1", name: "Welcome video", thumbnail_url: "https://files.heygen.com/tpl/1.jpg", aspect_ratio: "16:9", created_at: 1793750400 }], has_more: false } },
		"GET /v3/video-translations": {
			json: {
				data: [
					{ id: "tr_1", title: "Promo", status: "completed", output_language: "Spanish (Spain)", input_language: "English", duration: 20, video_url: "https://resource2.heygen.ai/tr/1.mp4", created_at: 1793750400 },
					{ id: "tr_2", title: null, status: "completed", output_language: "French", translate_audio_only: true, audio_url: "https://resource2.heygen.ai/tr/2.mp3" },
					{ id: "tr_3", status: "running" },
				],
				has_more: false,
			},
		},
		"GET /v3/lipsyncs": { json: { data: [{ id: "ls_1", title: "Dub", status: "completed", duration: 9, video_url: "https://resource2.heygen.ai/ls/1.mp4" }], has_more: false } },
		"GET /v3/brand-kits": { json: { data: [{ brand_kit_id: "bk_1", name: "Acme", logo_url: "https://files.heygen.com/logo.png", colors: ["#112233", "#445566", "#778899", "#aabbcc"] }], has_more: false } },
	});
	const templates = await generator.browse({ kind: "templates" }, SECRETS, fetchImpl);
	assert.deepEqual(templates.items[0].meta, { aspect_ratio: "16:9" });

	const tr = await generator.browse({ kind: "translations" }, SECRETS, fetchImpl);
	assert.deepEqual(tr.items.map((i) => [i.name, i.mime, i.status]), [
		["Promo", "video/mp4", undefined],
		["French", "audio/mpeg", undefined],
		["Translation", undefined, "running"],
	]);
	assert.deepEqual(tr.items[0].meta, { language: "Spanish (Spain)", from: "English", audio_only: false });

	const ls = await generator.browse({ kind: "lipsyncs" }, SECRETS, fetchImpl);
	assert.equal(ls.items[0].mediaUrl, "https://resource2.heygen.ai/ls/1.mp4");

	const kits = await generator.browse({ kind: "brand_kits" }, SECRETS, fetchImpl);
	assert.deepEqual(kits.items[0], {
		id: "bk_1",
		kind: "brand_kits",
		name: "Acme",
		thumbnailUrl: "https://files.heygen.com/logo.png",
		mediaUrl: "https://files.heygen.com/logo.png",
		mime: "image/png",
		meta: { colors: "#112233 #445566 #778899" },
	});
});

test("browse assets: the username comes from /v3/users/me once and rides in the cursor", async () => {
	const assets = {
		data: [
			{ id: "as_1", name: "office.jpg", type: "image", owner: "maya_a1b2", space_id: "sp_1", folder_id: null, uploaded_at: 1793750400, url: "https://files.heygen.ai/asset/as_1" },
			{ id: "as_2", name: "intro", type: "video", owner: "maya_a1b2", space_id: "sp_1", uploaded_at: 1793750400, url: "https://files.heygen.ai/asset/as_2.mp4" },
			{ id: "as_3", name: "Brand.ttf", type: "font", owner: "maya_a1b2", space_id: "sp_1", uploaded_at: 1793750400, url: "https://files.heygen.ai/asset/as_3" },
		],
		has_more: true,
		next_token: "tok&2",
	};
	const { fetchImpl, calls } = fakeFetch({ "GET /v3/users/me": { json: ME_WALLET }, "GET /v3/assets": { json: assets } });
	const first = await generator.browse({ kind: "assets" }, SECRETS, fetchImpl);
	assert.deepEqual(calls.map((c) => c.url.pathname), ["/v3/users/me", "/v3/assets"]);
	assert.equal(calls[1].url.searchParams.get("username"), "maya_a1b2");
	assert.deepEqual(first.items.map((i) => [i.mime, Boolean(i.thumbnailUrl), Boolean(i.previewUrl)]), [
		["image/jpeg", true, false],
		["video/mp4", false, true],
		["application/octet-stream", false, false],
	]);
	assert.ok(first.nextCursor);

	await generator.browse({ kind: "assets", cursor: first.nextCursor }, SECRETS, fetchImpl);
	assert.equal(calls.length, 3, "no second read of the account");
	assert.equal(calls[2].url.searchParams.get("username"), "maya_a1b2");
	assert.equal(calls[2].url.searchParams.get("token"), "tok&2");
});

test("browse: an unknown kind is unsupported, before any call", async () => {
	const { fetchImpl, calls } = fakeFetch({});
	await rejects(generator.browse({ kind: "folders" }, SECRETS, fetchImpl), "unsupported");
	await rejects(generator.browse({ kind: "constructor" }, SECRETS, fetchImpl), "unsupported");
	assert.equal(calls.length, 0);
});

// ── resolveImport ────────────────────────────────────────────────────────────

test("resolveImport reads the entry again for a fresh address", async () => {
	const { fetchImpl, calls } = fakeFetch({
		"GET /v3/videos/vid_1": { json: VIDEO_DONE },
		"GET /v3/videos/vid_2": { json: { data: { id: "vid_2", status: "processing" } } },
		"GET /v3/video-translations/tr_2": { json: { data: { id: "tr_2", status: "completed", title: null, audio_url: "https://resource2.heygen.ai/tr/2.mp3", duration: 12 } } },
		"GET /v3/lipsyncs/ls_1": { json: { data: { id: "ls_1", title: "Dub.mp4", status: "completed", video_url: "https://resource2.heygen.ai/ls/1.mp4" } } },
		"GET /v3/assets/as%2F1": { json: { data: { id: "as/1", name: "office.jpg", type: "image", url: "https://files.heygen.ai/asset/as_1" } } },
		"GET /v3/brand-kits/bk_1": { json: { data: { brand_kit_id: "bk_1", name: "Acme", status: "completed", logos: [{ logo_id: "l1", name: "Acme mark", url: "https://files.heygen.com/logo.png" }] } } },
		"GET /v3/brand-kits/bk_2": { json: { data: { brand_kit_id: "bk_2", name: "Bare", status: "completed", logos: [] } } },
	});
	assert.deepEqual(await generator.resolveImport({ kind: "videos", id: "vid_1" }, SECRETS, fetchImpl), {
		url: VIDEO_DONE.data.video_url,
		mime: "video/mp4",
		name: "Welcome.mp4",
		durationSec: 31.4,
	});
	await rejects(generator.resolveImport({ kind: "videos", id: "vid_2" }, SECRETS, fetchImpl), "unsupported", /no finished file/);
	assert.deepEqual(await generator.resolveImport({ kind: "translations", id: "tr_2" }, SECRETS, fetchImpl), {
		url: "https://resource2.heygen.ai/tr/2.mp3",
		mime: "audio/mpeg",
		name: "HeyGen translation.mp3",
		durationSec: 12,
	});
	assert.equal((await generator.resolveImport({ kind: "lipsyncs", id: "ls_1" }, SECRETS, fetchImpl)).name, "Dub.mp4");
	// An id is one path segment, whatever it holds.
	assert.deepEqual(await generator.resolveImport({ kind: "assets", id: "as/1" }, SECRETS, fetchImpl), {
		url: "https://files.heygen.ai/asset/as_1",
		mime: "image/jpeg",
		name: "office.jpg",
	});
	assert.deepEqual(await generator.resolveImport({ kind: "brand_kits", id: "bk_1" }, SECRETS, fetchImpl), {
		url: "https://files.heygen.com/logo.png",
		mime: "image/png",
		name: "Acme mark.png",
	});
	await rejects(generator.resolveImport({ kind: "brand_kits", id: "bk_2" }, SECRETS, fetchImpl), "unsupported", /no logo/);
	const before = calls.length;
	await rejects(generator.resolveImport({ kind: "avatars", id: "look_def456" }, SECRETS, fetchImpl), "unsupported");
	await rejects(generator.resolveImport({ kind: "voices", id: "voice_xyz789" }, SECRETS, fetchImpl), "unsupported");
	assert.equal(calls.length, before);
	assertKeyOnlyInHeader(calls);
});

// ── models and validate ──────────────────────────────────────────────────────

const MODEL_ROUTES = {
	"GET /v3/templates": { json: { data: [{ id: "tpl_1", name: "Welcome video" }], has_more: false } },
	"GET /v3/templates/tpl_1": { json: TEMPLATE },
	"GET /v3/video-translations/languages": { json: { data: { languages: ["English", "Spanish (Spain)", "Hindi (India)"], available_on_current_plan: ["English", "Spanish (Spain)"] } } },
};

async function models(): Promise<Map<string, ProviderModel>> {
	const { fetchImpl } = fakeFetch(MODEL_ROUTES);
	return new Map((await generator.models(SECRETS, fetchImpl)).map((m) => [m.id, m]));
}

test("models: the fixed ones, a translation language list from the account's plan, and one model per template", async () => {
	const { fetchImpl, calls } = fakeFetch(MODEL_ROUTES);
	const list = await generator.models(SECRETS, fetchImpl);
	assert.deepEqual(list.map((m) => m.id), [
		"avatar-video",
		"avatar-audio",
		"photo-video",
		"video-translation",
		"heygen-video-1:text",
		"heygen-video-1:image",
		"heygen-image-1",
		"template:tpl_1",
	]);
	assert.deepEqual(list.map((m) => m.output), ["video", "video", "video", "video", "video", "video", "image", "video"]);
	assertKeyOnlyInHeader(calls);

	const byId = new Map(list.map((m) => [m.id, m]));
	const kinds = new Set(manifest.provider?.browse.filter((b) => b.pickable).map((b) => b.kind));
	for (const m of list) {
		const keys = new Set<string>();
		for (const f of m.fields) {
			assert.ok(!keys.has(f.key), `${m.id}.${f.key} listed twice`);
			keys.add(f.key);
			if (f.type === "browse") assert.ok(f.browseKind && kinds.has(f.browseKind), `${m.id}.${f.key}: a pickable browse kind`);
			if (f.type === "select") {
				assert.ok((f.options ?? []).length > 0, `${m.id}.${f.key}: options`);
				if (f.default !== undefined) assert.ok(f.options?.some((o) => o.value === f.default), `${m.id}.${f.key}: default is an option`);
			}
		}
	}
	const avatar = byId.get("avatar-video");
	assert.equal(avatar?.fields.find((f) => f.key === "script")?.max, 5000);
	assert.deepEqual(avatar?.fields.find((f) => f.key === "engine")?.options?.map((o) => o.value), ["avatar_iv", "avatar_v", "heygen-avatar-6", "heygen-avatar-6-turbo", "avatar_iii"]);
	assert.deepEqual(byId.get("video-translation")?.fields.find((f) => f.key === "output_language")?.options?.map((o) => o.value), ["English", "Spanish (Spain)"]);

	const template = byId.get("template:tpl_1");
	assert.equal(template?.label, "Template: Welcome video");
	assert.deepEqual(template?.fields.map((f) => [f.key, f.type, f.browseKind ?? null, f.required ?? false]), [
		["var:name", "textarea", null, false],
		["var:tagline", "textarea", null, false],
		["var:voiceover", "browse", "voices", false],
		["var:presenter", "browse", "avatars", false],
		["var:background", "image", null, false],
		["captions", "boolean", null, false],
		["title", "text", null, false],
	]);
	assert.equal(template?.fields[0].default, "there");
});

test("models: a key that cannot read templates or languages still gets the fixed models; a refused key does not", async () => {
	let { fetchImpl } = fakeFetch({
		"GET /v3/templates": { status: 403, json: error("insufficient_api_key_scope", "Requires templates:read") },
		"GET /v3/video-translations/languages": { status: 503, json: {} },
	});
	const list = await generator.models(SECRETS, fetchImpl);
	assert.equal(list.length, 7);
	const language = list.find((m) => m.id === "video-translation")?.fields.find((f) => f.key === "output_language");
	assert.equal(language?.type, "text");

	({ fetchImpl } = fakeFetch({ "GET /v3/*": { status: 401, json: error("unauthorized", "Invalid key") } }));
	await rejects(generator.models(SECRETS, fetchImpl), "bad_key");
});

test("validate: required fields, documented limits and each model's own rules", async () => {
	const m = await models();
	const check = (model: string, input: Record<string, unknown>) => {
		const known = m.get(model);
		assert.ok(known, model);
		return generator.validate({ model, input }, known);
	};
	const ok = { avatar: "look_def456", script: "Hello there." };
	assert.equal(check("avatar-video", ok), null);
	assert.equal(check("avatar-video", { script: "Hi" }), "Avatar is needed.");
	assert.equal(check("avatar-video", { avatar: "look_def456", script: "  " }), "Script is needed.");
	assert.equal(check("avatar-video", { ...ok, script: "a".repeat(5000) }), null);
	assert.equal(check("avatar-video", { ...ok, script: "a".repeat(5001) }), "Script can be at most 5,000 characters. It has 5,001.");
	assert.equal(check("avatar-video", { ...ok, avatar: "group:group_abc123" }), "Avatar: open the folder and pick one entry in it.");
	assert.equal(check("avatar-video", { ...ok, voice: "public" }), "Voice: open the folder and pick one entry in it.");
	assert.equal(check("avatar-video", { ...ok, engine: "avatar_ix" }), "Engine: choose one of the listed values.");
	assert.equal(check("avatar-video", { ...ok, resolution: "2k" }), "Resolution: choose one of the listed values.");
	assert.equal(check("avatar-video", { ...ok, speed: 1.6 }), "Voice speed can be at most 1.5.");
	assert.equal(check("avatar-video", { ...ok, speed: "fast" }), "Voice speed must be a number.");
	assert.equal(check("avatar-video", { ...ok, background_color: "blue" }), "Background color must look like #1a2b3c.");
	assert.equal(check("avatar-video", { ...ok, background_color: "#1A2b3C" }), null);
	assert.equal(check("avatar-video", { ...ok, background_image: "http://example.com/a.png" }), "Background picture must be a file HeyGen can download over https.");
	assert.equal(check("avatar-video", { ...ok, script: 12 }), "Script must be text.");

	assert.equal(check("avatar-audio", { avatar: "look_def456" }), "Audio is needed.");
	assert.equal(check("avatar-audio", { avatar: "look_def456", audio: "https://cdn.example.com/a.mp3" }), null);

	const photo = { image: "https://cdn.example.com/face.jpg" };
	assert.equal(check("photo-video", photo), "Give a script to speak or an audio file.");
	assert.equal(check("photo-video", { ...photo, script: "Hi" }), "Choose a voice for the script.");
	assert.equal(check("photo-video", { ...photo, script: "Hi", voice: "v1", audio: "https://cdn.example.com/a.mp3" }), "Give a script or an audio file, not both.");
	assert.equal(check("photo-video", { ...photo, script: "Hi", voice: "v1" }), null);
	assert.equal(check("photo-video", { ...photo, audio: "https://cdn.example.com/a.mp3" }), null);
	assert.equal(check("photo-video", { ...photo, audio: "https://cdn.example.com/a.mp3", engine: "avatar_v" }), "Engine: choose one of the listed values.");

	assert.equal(check("video-translation", { video: "https://cdn.example.com/v.mp4", output_language: "Hindi (India)" }), "Language: choose one of the listed values.");
	assert.equal(check("video-translation", { video: "https://cdn.example.com/v.mp4", output_language: "English" }), null);

	assert.equal(check("heygen-video-1:text", { prompt: "A fox" }), null);
	assert.equal(check("heygen-video-1:text", { prompt: "A fox", duration: 4 }), "Length in seconds must be at least 5.");
	assert.equal(check("heygen-video-1:text", { prompt: "A fox", duration: 31 }), "Length in seconds can be at most 30.");
	assert.equal(check("heygen-video-1:text", { prompt: "A fox", duration: 7.5 }), "Length must be a whole number of seconds.");
	assert.equal(check("heygen-video-1:text", { prompt: "A fox", resolution: "1080p", aspect_ratio: "1:1" }), "At 1080p and 2k, HeyGen makes only 16:9 or 9:16 video from text.");
	assert.equal(check("heygen-video-1:text", { prompt: "A fox", resolution: "1080p", aspect_ratio: "9:16" }), null);
	assert.equal(check("heygen-video-1:text", { prompt: "a".repeat(16001) }), "Prompt can be at most 16,000 characters. It has 16,001.");
	assert.equal(check("heygen-video-1:image", { prompt: "It waves" }), "Picture is needed.");

	assert.equal(check("heygen-image-1", { identity_image: "https://cdn.example.com/me.jpg" }), "Scene picture is needed.");
	assert.equal(check("heygen-image-1", { identity_image: "https://cdn.example.com/me.jpg", reference_image: "https://cdn.example.com/s.jpg", num_images: 6 }), "Pictures can be at most 5.");

	assert.equal(check("template:tpl_1", {}), null, "every variable has the template's own value");
	assert.equal(check("template:tpl_1", { "var:name": "a".repeat(10001) }), "name can be at most 10,000 characters. It has 10,001.");
	assert.equal(check("template:tpl_1", { "var:background": "ftp://x/y.png" }), "background must be a file HeyGen can download over https.");
});

test("estimateCost: only HeyGen Image 1 has a price the request decides", async () => {
	assert.deepEqual(await generator.estimateCost?.({ model: "heygen-image-1", input: {} }, SECRETS), { amount: 0.28, unit: "USD" });
	assert.deepEqual(await generator.estimateCost?.({ model: "heygen-image-1", input: { num_images: 3 } }, SECRETS), { amount: 0.84, unit: "USD" });
	for (const model of ["avatar-video", "avatar-audio", "photo-video", "video-translation", "heygen-video-1:text", "template:tpl_1"]) {
		assert.equal(await generator.estimateCost?.({ model, input: {} }, SECRETS), null, model);
	}
});

// ── submit ───────────────────────────────────────────────────────────────────

const CREATED = { json: { data: { video_id: "vid_new", status: "waiting", output_format: "mp4" } } };
const CALLBACK = { callback_url: CTX.webhookUrl, callback_id: "ae-job_42__" };

test("submit avatar-video: the look is read first, then POST /v3/videos with the idempotency key and callback", async () => {
	const { fetchImpl, calls } = fakeFetch({ "GET /v3/avatars/looks/look_def456": { json: LOOK }, "POST /v3/videos": CREATED });
	const input = {
		avatar: "look_def456",
		script: " Hello! I am your Digital Twin. ",
		voice: "voice_xyz789",
		engine: "heygen-avatar-6",
		resolution: "1080p",
		aspect_ratio: "16:9",
		speed: 1.2,
		motion_prompt: "Smile warmly.",
		background_color: "#112233",
		remove_background: false,
		captions: true,
		title: "My First Digital Twin Video",
	};
	const out = await generator.submit({ model: "avatar-video", input }, SECRETS, CTX, fetchImpl);
	assert.deepEqual(out, { requestId: "vid_new" });
	assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /v3/avatars/looks/look_def456", "POST /v3/videos"]);
	const post = calls[1];
	assert.equal(post.headers["Idempotency-Key"], "ae-job_42__");
	assert.match(post.headers["Idempotency-Key"], /^[A-Za-z0-9_:.-]{1,255}$/);
	assert.equal(post.headers["Content-Type"], "application/json");
	assert.deepEqual(post.body, {
		type: "avatar",
		avatar_id: "look_def456",
		script: "Hello! I am your Digital Twin.",
		voice_id: "voice_xyz789",
		voice_settings: { speed: 1.2 },
		title: "My First Digital Twin Video",
		aspect_ratio: "16:9",
		resolution: "1080p",
		engine: { type: "heygen-avatar-6" },
		background: { type: "color", value: "#112233" },
		caption: { file_format: "srt", style: "default" },
		motion_prompt: "Smile warmly.",
		...CALLBACK,
	});
	assertKeyOnlyInHeader(calls);
});

test("submit avatar-video: the fewest fields, and no callback when core's address is not https", async () => {
	const { fetchImpl, calls } = fakeFetch({ "GET /v3/avatars/looks/look_def456": { json: LOOK }, "POST /v3/videos": CREATED });
	await generator.submit({ model: "avatar-video", input: { avatar: "look_def456", script: "Hi" } }, SECRETS, { webhookUrl: "http://localhost:3000/api/providers/webhook/t", idempotencyKey: "" }, fetchImpl);
	assert.deepEqual(calls[1].body, { type: "avatar", avatar_id: "look_def456", script: "Hi" });
	assert.equal(calls[1].headers["Idempotency-Key"], undefined);
});

test("submit avatar-video: an engine the look does not support, an unready look and a missing voice stop before the render", async () => {
	const iii = { data: { ...LOOK.data, supported_api_engines: ["avatar_iii"], default_voice_id: null } };
	let { fetchImpl, calls } = fakeFetch({ "GET /v3/avatars/looks/look_def456": { json: iii }, "POST /v3/videos": CREATED });
	const base = { avatar: "look_def456", script: "Hi", voice: "v1" };
	await rejects(generator.submit({ model: "avatar-video", input: { ...base, engine: "avatar_v" } }, SECRETS, CTX, fetchImpl), "invalid_request", /does not work with Avatar V\. It works with: Avatar III\./);
	await rejects(generator.submit({ model: "avatar-video", input: base }, SECRETS, CTX, fetchImpl), "invalid_request", /Choose an engine for this avatar\. It works with: Avatar III\./);
	await rejects(generator.submit({ model: "avatar-video", input: { avatar: "look_def456", script: "Hi", engine: "avatar_iii" } }, SECRETS, CTX, fetchImpl), "invalid_request", /no default voice/);
	assert.ok(!calls.some((c) => c.method === "POST"), "nothing was sent to render");
	// From an audio file no voice is needed.
	await generator.submit({ model: "avatar-audio", input: { avatar: "look_def456", audio: "https://cdn.example.com/a.mp3", engine: "avatar_iii" } }, SECRETS, CTX, fetchImpl);
	assert.deepEqual(calls.at(-1)?.body, { type: "avatar", avatar_id: "look_def456", audio_url: "https://cdn.example.com/a.mp3", engine: { type: "avatar_iii" }, ...CALLBACK });

	({ fetchImpl, calls } = fakeFetch({ "GET /v3/avatars/looks/look_def456": { json: { data: { ...LOOK.data, status: "pending_consent" } } }, "POST /v3/videos": CREATED }));
	await rejects(generator.submit({ model: "avatar-video", input: base }, SECRETS, CTX, fetchImpl), "invalid_request", /not ready at HeyGen yet \(pending consent\)/);

	({ fetchImpl, calls } = fakeFetch({ "GET /v3/avatars/looks/gone": { status: 404, json: error("avatar_not_found", "No such look") }, "POST /v3/videos": CREATED }));
	await rejects(generator.submit({ model: "avatar-video", input: { ...base, avatar: "gone" } }, SECRETS, CTX, fetchImpl), "invalid_request", /Pick the avatar again/);

	// A key that cannot read avatars is not blocked: the render request decides.
	({ fetchImpl, calls } = fakeFetch({ "GET /v3/avatars/looks/look_def456": { status: 403, json: error("insufficient_api_key_scope", "Requires avatars:read") }, "POST /v3/videos": CREATED }));
	assert.deepEqual(await generator.submit({ model: "avatar-video", input: base }, SECRETS, CTX, fetchImpl), { requestId: "vid_new" });
});

test("submit photo-video: a picture with a script and voice, or with audio", async () => {
	const { fetchImpl, calls } = fakeFetch({ "POST /v3/videos": CREATED });
	await generator.submit({ model: "photo-video", input: { image: "https://cdn.example.com/face.jpg", script: "Hi", voice: "v1", background_image: "https://cdn.example.com/bg.png" } }, SECRETS, CTX, fetchImpl);
	assert.deepEqual(calls[0].body, {
		type: "image",
		image: { type: "url", url: "https://cdn.example.com/face.jpg" },
		script: "Hi",
		voice_id: "v1",
		background: { type: "image", url: "https://cdn.example.com/bg.png" },
		...CALLBACK,
	});
	await generator.submit({ model: "photo-video", input: { image: "https://cdn.example.com/face.jpg", audio: "https://cdn.example.com/a.wav", engine: "heygen-avatar-6-turbo" } }, SECRETS, CTX, fetchImpl);
	assert.deepEqual(calls[1].body, {
		type: "image",
		image: { type: "url", url: "https://cdn.example.com/face.jpg" },
		audio_url: "https://cdn.example.com/a.wav",
		engine: { type: "heygen-avatar-6-turbo" },
		...CALLBACK,
	});
	assert.equal(calls.length, 2, "no look to read");
	await rejects(generator.submit({ model: "photo-video", input: { image: "https://cdn.example.com/face.jpg" } }, SECRETS, CTX, fetchImpl), "invalid_request");
	await rejects(generator.submit({ model: "photo-video", input: { image: "data:image/png;base64,AAAA", script: "Hi", voice: "v1" } }, SECRETS, CTX, fetchImpl), "invalid_request", /https/);
	assert.equal(calls.length, 2);
});

test("submit a template: its variables by type, the template's own text where none was typed, the id from data.id", async () => {
	const { fetchImpl, calls } = fakeFetch({
		"GET /v3/templates/tpl_1": { json: TEMPLATE },
		"POST /v3/templates/tpl_1": { json: { data: { id: "vid_tpl", status: "pending" } } },
	});
	const input = {
		"var:name": "Alex",
		"var:voiceover": "330290724a1b470fb63153f34d4c0183",
		"var:presenter": "Annie_expressive5_public",
		"var:background": "https://example.com/office.jpg",
		"var:unknown": "dropped",
		captions: true,
		title: "Welcome video for Alex",
	};
	assert.deepEqual(await generator.submit({ model: "template:tpl_1", input }, SECRETS, CTX, fetchImpl), { requestId: "vid_tpl" });
	assert.equal(calls[1].headers["Idempotency-Key"], "ae-job_42__");
	assert.deepEqual(calls[1].body, {
		variables: {
			name: { type: "text", content: "Alex" },
			tagline: { type: "text", content: "Welcome to HeyGen" },
			voiceover: { type: "voice", voice_id: "330290724a1b470fb63153f34d4c0183" },
			presenter: { type: "character", avatar_id: "Annie_expressive5_public" },
			background: { type: "image", asset: { type: "url", url: "https://example.com/office.jpg" } },
		},
		title: "Welcome video for Alex",
		caption: true,
		...CALLBACK,
	});

	await generator.submit({ model: "template:tpl_1", input: {} }, SECRETS, CTX, fetchImpl);
	assert.deepEqual(calls[3].body, { variables: { name: { type: "text", content: "there" }, tagline: { type: "text", content: "Welcome to HeyGen" } }, ...CALLBACK });

	const gone = fakeFetch({ "GET /v3/templates/nope": { status: 404, json: error("template_not_found", "No such template") } });
	await rejects(generator.submit({ model: "template:nope", input: {} }, SECRETS, CTX, gone.fetchImpl), "not_found");
});

test("submit translation, HeyGen Video 1 and HeyGen Image 1", async () => {
	const { fetchImpl, calls } = fakeFetch({
		"POST /v3/video-translations": { json: { data: { video_translation_ids: ["tr_new"], warnings: null } } },
		"POST /v3/models/videos": { status: 202, json: { data: { video_id: "mv_new", status: "pending" } } },
		"POST /v3/models/images": { status: 202, json: { data: { generation_id: "gen_new", status: "pending" } } },
	});
	assert.deepEqual(
		await generator.submit({ model: "video-translation", input: { video: "https://cdn.example.com/v.mp4", output_language: "Spanish (Spain)", mode: "precision", translate_audio_only: true } }, SECRETS, CTX, fetchImpl),
		{ requestId: "tr_new" },
	);
	assert.deepEqual(calls[0].body, {
		video: { type: "url", url: "https://cdn.example.com/v.mp4" },
		output_languages: ["Spanish (Spain)"],
		mode: "precision",
		translate_audio_only: true,
		...CALLBACK,
	});

	assert.deepEqual(await generator.submit({ model: "heygen-video-1:text", input: { prompt: "A fox in snow", duration: 5, aspect_ratio: "16:9" } }, SECRETS, CTX, fetchImpl), { requestId: "mv_new" });
	assert.deepEqual(calls[1].body, { model: "heygen-video-1", mode: "text_to_video", prompt: "A fox in snow", duration: 5, aspect_ratio: "16:9", ...CALLBACK });

	await generator.submit({ model: "heygen-video-1:image", input: { prompt: "It waves", image: "https://cdn.example.com/p.png", resolution: "1080p" } }, SECRETS, CTX, fetchImpl);
	assert.deepEqual(calls[2].body, {
		model: "heygen-video-1",
		mode: "image_to_video",
		prompt: "It waves",
		image: { type: "url", url: "https://cdn.example.com/p.png" },
		resolution: "1080p",
		...CALLBACK,
	});
	await rejects(generator.submit({ model: "heygen-video-1:text", input: { prompt: "A fox", duration: 45 } }, SECRETS, CTX, fetchImpl), "invalid_request");

	assert.deepEqual(
		await generator.submit(
			{ model: "heygen-image-1", input: { identity_image: "https://cdn.example.com/me1.jpg", identity_image_3: "https://cdn.example.com/me3.jpg", reference_image: "https://cdn.example.com/scene.jpg", aspect_ratio: "4:5", num_images: 2 } },
			SECRETS,
			CTX,
			fetchImpl,
		),
		{ requestId: "gen_new" },
	);
	// This endpoint takes no callback, and HeyGen refuses a field it does not know.
	assert.deepEqual(calls[3].body, {
		model: "heygen-image-1",
		mode: "identity_remix",
		identity_images: [
			{ type: "url", url: "https://cdn.example.com/me1.jpg" },
			{ type: "url", url: "https://cdn.example.com/me3.jpg" },
		],
		reference_images: [{ type: "url", url: "https://cdn.example.com/scene.jpg" }],
		aspect_ratio: "4:5",
		num_images: 2,
	});
	assert.equal(calls[3].headers["Idempotency-Key"], "ae-job_42__");
	assertKeyOnlyInHeader(calls);
});

test("submit: no credit, an answer with no id, and an unknown model", async () => {
	let { fetchImpl } = fakeFetch({ "POST /v3/videos": { status: 402, json: error("insufficient_credit", "Top up your wallet") } });
	const photo = { image: "https://cdn.example.com/face.jpg", audio: "https://cdn.example.com/a.wav" };
	await rejects(generator.submit({ model: "photo-video", input: photo }, SECRETS, CTX, fetchImpl), "no_credit", /bought separately/);

	({ fetchImpl } = fakeFetch({ "POST /v3/videos": { json: { data: {} } } }));
	await rejects(generator.submit({ model: "photo-video", input: photo }, SECRETS, CTX, fetchImpl), "unavailable");

	const none = fakeFetch({});
	await rejects(generator.submit({ model: "tts", input: {} }, SECRETS, CTX, none.fetchImpl), "unsupported");
	await rejects(generator.poll("x", SECRETS, { model: "tts" }, none.fetchImpl), "unsupported");
	assert.equal(none.calls.length, 0);
});

// ── poll ─────────────────────────────────────────────────────────────────────

test("poll asks the path that belongs to the model", async () => {
	const { fetchImpl, calls } = fakeFetch({
		"GET /v3/videos/vid_1": { json: VIDEO_DONE },
		"GET /v3/models/videos/VIDEO_ID": { json: MODEL_VIDEO_DONE },
		"GET /v3/models/images/gen_1": {
			json: {
				data: {
					generation_id: "gen_1",
					status: "completed",
					model: "heygen-image-1",
					num_images: 2,
					created_at: 1793750400,
					images: [
						{ image_id: "i1", image_url: "https://resource2.heygen.ai/img/i1.png", width: 1024, height: 1280, seed: 1 },
						{ image_id: "i2", image_url: "https://resource2.heygen.ai/img/i2.jpg", width: 1024, height: 1280, seed: 2 },
					],
				},
			},
		},
		"GET /v3/video-translations/tr_1": { json: { data: { id: "tr_1", status: "completed", video_url: "https://resource2.heygen.ai/tr/1.mp4", audio_url: "https://resource2.heygen.ai/tr/1.mp3", duration: 20 } } },
		"GET /v3/video-translations/tr_2": { json: { data: { id: "tr_2", status: "completed", audio_url: "https://resource2.heygen.ai/tr/2.mp3", duration: 12 } } },
	});
	const done: ExternalStatus = {
		state: "completed",
		outputs: [{ url: VIDEO_DONE.data.video_url, mime: "video/mp4", durationSec: 31.4, thumbnailUrl: "https://files.heygen.com/thumb/vid_1.jpg" }],
	};
	for (const model of ["avatar-video", "avatar-audio", "photo-video", "template:tpl_1"]) {
		assert.deepEqual(await generator.poll("vid_1", SECRETS, { model }, fetchImpl), done, model);
	}
	assert.deepEqual(await generator.poll("VIDEO_ID", SECRETS, { model: "heygen-video-1:text" }, fetchImpl), {
		state: "completed",
		outputs: [{ url: "https://resource2.heygen.ai/videos/.../VIDEO.mp4", mime: "video/mp4", durationSec: 12.6, width: 2880, height: 1620 }],
	});
	assert.deepEqual(await generator.poll("gen_1", SECRETS, { model: "heygen-image-1" }, fetchImpl), {
		state: "completed",
		outputs: [
			{ url: "https://resource2.heygen.ai/img/i1.png", mime: "image/png", width: 1024, height: 1280 },
			{ url: "https://resource2.heygen.ai/img/i2.jpg", mime: "image/jpeg", width: 1024, height: 1280 },
		],
	});
	assert.deepEqual(await generator.poll("tr_1", SECRETS, { model: "video-translation" }, fetchImpl), {
		state: "completed",
		outputs: [{ url: "https://resource2.heygen.ai/tr/1.mp4", mime: "video/mp4", durationSec: 20 }],
	});
	assert.deepEqual(await generator.poll("tr_2", SECRETS, { model: "video-translation" }, fetchImpl), {
		state: "completed",
		outputs: [{ url: "https://resource2.heygen.ai/tr/2.mp3", mime: "audio/mpeg", durationSec: 12 }],
	});
	assert.deepEqual(calls.map((c) => c.url.pathname), [
		"/v3/videos/vid_1",
		"/v3/videos/vid_1",
		"/v3/videos/vid_1",
		"/v3/videos/vid_1",
		"/v3/models/videos/VIDEO_ID",
		"/v3/models/images/gen_1",
		"/v3/video-translations/tr_1",
		"/v3/video-translations/tr_2",
	]);
	assertKeyOnlyInHeader(calls);

	const gone = fakeFetch({ "GET /v3/videos/nope": { status: 404, json: error("video_not_found", "No such video") } });
	await rejects(generator.poll("nope", SECRETS, { model: "avatar-video" }, gone.fetchImpl), "not_found");
});

test("every HeyGen status maps onto core's states", () => {
	const video = (data: Record<string, unknown>) => parseStatus("video", data);
	assert.deepEqual(video({ status: "pending" }), { state: "queued" });
	assert.deepEqual(video({ status: "waiting" }), { state: "queued" }, "the create answer's word");
	assert.deepEqual(video({ status: "queued" }), { state: "queued" }, "the batch status read's word");
	assert.deepEqual(video({ status: "processing" }), { state: "running" });
	assert.deepEqual(parseStatus("translation", { status: "running" }), { state: "running" });
	assert.deepEqual(video({ status: "something_new" }), { state: "running" });
	assert.deepEqual(video({}), { state: "running" });
	assert.deepEqual(video({ status: "completed" }), { state: "running" }, "finished with no address yet: read again");

	// Burned-in captions: the captioned render is the file that was asked for.
	assert.deepEqual(video({ status: "completed", video_url: "https://r.heygen.ai/a.mp4", captioned_video_url: "https://r.heygen.ai/a_cap.mp4", duration: 3 }), {
		state: "completed",
		outputs: [{ url: "https://r.heygen.ai/a_cap.mp4", mime: "video/mp4", durationSec: 3 }],
	});
	assert.deepEqual(video({ status: "completed", video_url: "https://r.heygen.ai/a.webm?Expires=1" }), {
		state: "completed",
		outputs: [{ url: "https://r.heygen.ai/a.webm?Expires=1", mime: "video/webm" }],
	});

	assert.deepEqual(video({ status: "failed", failure_code: "download_failed", failure_message: "Could not fetch\n the audio file." }), { state: "failed", message: "Could not fetch the audio file." });
	assert.deepEqual(video({ status: "failed", failure_code: "insufficient_credit" }), { state: "failed", message: "The HeyGen account ran out of API credit." });
	assert.deepEqual(video({ status: "failed", failure_code: "odd_new_code" }), { state: "failed", message: "HeyGen could not make this (odd_new_code)." });
	assert.deepEqual(video({ status: "failed" }), { state: "failed", message: "HeyGen could not make this." });
	assert.deepEqual(video({ status: "failed", failure_code: "content_policy_violation", failure_message: "Blocked by policy" }), { state: "nsfw", message: "Blocked by policy" });
	assert.deepEqual(parseStatus("model_video", { status: "failed", failure_code: "moderation_rejected" }), { state: "nsfw", message: "HeyGen's content check refused this." });
	assert.deepEqual(parseStatus("model_video", { status: "cancelled" }), { state: "canceled", message: "HeyGen cancelled this." });
	assert.deepEqual(parseStatus("model_video", { status: "failed", failure_code: "generation_cancelled" }), { state: "canceled", message: "HeyGen cancelled this." });
	assert.deepEqual(parseStatus("model_image", { status: "failed", failure_code: "no_face_detected" }), { state: "failed", message: "HeyGen found no face in the picture." });
	assert.deepEqual(parseStatus("model_image", { status: "cancelled", failure_code: "generation_cancelled", failure_message: "Stopped" }), { state: "canceled", message: "Stopped" });
	assert.deepEqual(parseStatus("model_image", { status: "pending", images: [] }), { state: "queued" });
});
