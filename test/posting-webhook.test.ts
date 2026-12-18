/**
 * The webhook publisher (integrations/webhook-publisher): the signature
 * against a known vector, what is refused before anything is sent (SSRF), what
 * an answer means, and what the publisher declares. No network: the checked
 * request and the resolver are stand-ins.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
	createWebhookConnect,
	createWebhookPublisher,
	signWebhookBody,
	WEBHOOK_PLATFORM,
	webhookAddress,
	webhookBody,
	webhookOutcome,
	webhookPublisher,
} from "../integrations/webhook-publisher";
import { postingAbility } from "../lib/posting/accounts";
import { activePublishers, ALL_PUBLISHERS, describePublisher, publisherFor } from "../lib/posting/publishers";
import { PublisherConnectError, type PublisherContext, type PublishRequest, publisherSchedules, publisherSupports } from "../lib/posting/types";
import { requestPublicUrl } from "../lib/rss/public-url";

const SECRET = "whsec_test_0123456789abcdef";
const URL_OK = "https://hooks.example.com/catch/abc123";

function request(over: Partial<PublishRequest> = {}): PublishRequest {
	return {
		idempotencyKey: "intent-1",
		account: { connectionId: "c1", platform: WEBHOOK_PLATFORM, externalAccountId: "acct", externalWorkspaceId: null, originId: null, hosting: "own" },
		post: {
			platform: WEBHOOK_PLATFORM,
			caption: "Hello.\n\n#one",
			text: "Hello.",
			hashtags: ["#one"],
			title: "A title",
			media: [{ url: "https://cdn.example.com/a.mp4", mime: "video/mp4", kind: "video" }],
			options: {},
		},
		scheduledFor: null,
		...over,
	};
}

const ctx = (stored: unknown = { url: URL_OK, secret: SECRET }): PublisherContext => ({ userId: "me", credentials: async () => stored });

test("the signature is sha256=<hex HMAC-SHA256 of the raw body>, as the README's vector", () => {
	// The vector in integrations/webhook-publisher/README.md (also what `openssl dgst -sha256 -hmac` gives).
	assert.equal(signWebhookBody(SECRET, '{"hello":"world"}'), "sha256=2f3d9684e5b3b318da822c57f3904835eec777571bd625d00897f7b7efed89c9");
	// RFC 4231, test case 2.
	assert.equal(
		signWebhookBody("Jefe", "what do ya want for nothing?"),
		"sha256=5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
	);
	assert.notEqual(signWebhookBody(SECRET, '{"hello":"world"}'), signWebhookBody(SECRET, '{"hello": "world"}'), "the raw bytes are signed, not the JSON's meaning");
});

test("a post is sent once, signed over the exact body, with the timestamp in the header and the body", async () => {
	const sent: Array<{ url: string; init: { method?: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal } }> = [];
	const publisher = createWebhookPublisher({
		now: () => 1_797_379_200_000,
		request: async (url, init = {}) => {
			sent.push({ url: String(url), init });
			return new Response(JSON.stringify({ id: 42, url: "https://example.com/p/42" }), { status: 200 });
		},
	});
	const outcome = await publisher.publish(request(), ctx());
	assert.equal(sent.length, 1);
	const { url, init } = sent[0];
	assert.equal(url, URL_OK);
	assert.equal(init.method, "POST");
	const raw = String(init.body);
	assert.equal(raw, webhookBody(request(), 1_797_379_200));
	assert.equal(init.headers?.["X-AE-Signature"], `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`);
	assert.equal(init.headers?.["X-AE-Timestamp"], "1797379200");
	assert.equal(init.headers?.["X-AE-Idempotency-Key"], "intent-1");
	assert.equal(init.headers?.["Content-Type"], "application/json");
	assert.ok(init.signal, "the request has a time limit");
	const body = JSON.parse(raw);
	assert.equal(body.version, 1);
	assert.equal(body.event, "post.publish");
	assert.equal(body.timestamp, 1_797_379_200);
	assert.deepEqual(body.post, request().post, "the resolved post goes as it is");
	assert.ok(!raw.includes(SECRET), "the secret is never in the body");

	assert.equal(outcome.state, "published");
	assert.ok(outcome.state === "published" && outcome.externalPostId === "42" && outcome.postUrl === "https://example.com/p/42");
	// What is kept on the receipt: a line of the post, never the address or the secret.
	const kept = JSON.stringify(outcome);
	assert.ok(!kept.includes(SECRET) && !kept.includes("abc123"));
	assert.equal((outcome.payload as { summary: string }).summary, "Hello.\n\n#one");
});

test("an address that is not public https is refused when it is saved", async () => {
	const connect = createWebhookConnect({ resolvesPublic: async () => true });
	const bad = [
		"http://hooks.example.com/x",
		"ftp://hooks.example.com/x",
		"https://localhost/x",
		"https://app.localhost/x",
		"https://127.0.0.1/x",
		"https://10.0.0.5/x",
		"https://192.168.1.10/x",
		"https://172.16.0.1/x",
		"https://169.254.169.254/latest/meta-data/",
		"https://metadata.google.internal/x",
		"https://[::1]/x",
		"https://[fe80::1]/x",
		"https://[fd00::1]/x",
		"https://[::ffff:127.0.0.1]/x",
		"https://0.0.0.0/x",
		"https://user:pass@hooks.example.com/x",
		"not a url",
		"",
	];
	for (const url of bad) {
		assert.throws(() => webhookAddress(url), PublisherConnectError, `${url} is refused`);
		await assert.rejects(connect.fromInput?.({ url, secret: SECRET }, { userId: "me" }) ?? Promise.resolve(), PublisherConnectError, url);
	}
	// A public name whose addresses are not public (the resolver says so) is refused too.
	const rebinding = createWebhookConnect({ resolvesPublic: async () => false });
	await assert.rejects(rebinding.fromInput?.({ url: URL_OK, secret: SECRET }, { userId: "me" }) ?? Promise.resolve(), /public internet/);
	// A short secret, or one with a space.
	await assert.rejects(connect.fromInput?.({ url: URL_OK, secret: "short" }, { userId: "me" }) ?? Promise.resolve(), PublisherConnectError);
	await assert.rejects(connect.fromInput?.({ url: URL_OK, secret: "has a space in it yes" }, { userId: "me" }) ?? Promise.resolve(), PublisherConnectError);

	const made = await connect.fromInput?.({ url: ` ${URL_OK} `, secret: SECRET }, { userId: "me" });
	assert.deepEqual(made?.stored, { url: URL_OK, secret: SECRET });
	assert.equal(made?.displayName, "hooks.example.com", "only the host is readable: the path can be a token");
	assert.ok(!JSON.stringify({ ...made, stored: null }).includes("abc123"));
	const accounts = await connect.listAccounts?.(made?.stored, made?.meta ?? {}, { userId: "me" });
	assert.deepEqual(accounts, [{ platform: "webhook", externalAccountId: made?.accountId, externalWorkspaceId: null, displayName: "hooks.example.com" }]);
});

test("the address is checked again when a post is sent, and nothing goes to a private one", async () => {
	let calls = 0;
	const publisher = createWebhookPublisher({
		request: async () => {
			calls++;
			return new Response("", { status: 200 });
		},
	});
	// A stored address that is no longer acceptable (edited in the database, or saved by an older check).
	for (const url of ["http://hooks.example.com/x", "https://169.254.169.254/x", "https://127.0.0.1/x", "https://localhost/x"]) {
		const outcome = await publisher.publish(request(), ctx({ url, secret: SECRET }));
		assert.equal(outcome.state, "failed", url);
	}
	assert.equal(calls, 0, "no request was made");

	// The real guard: a public name that resolves to a private address is refused before a socket opens.
	let connects = 0;
	const real = createWebhookPublisher({
		request: requestPublicUrl,
		net: {
			lookup: async () => [{ address: "10.0.0.7", family: 4 }],
			connect: (() => {
				connects++;
				throw new Error("must not connect");
			}) as never,
		},
	});
	const refused = await real.publish(request(), ctx());
	assert.ok(refused.state === "failed" && refused.code === "not_configured");
	assert.equal(connects, 0);

	// No stored address or secret.
	const none = await publisher.publish(request(), ctx(null));
	assert.ok(none.state === "failed" && none.code === "needs_reconnect");
	assert.equal(calls, 0);
});

test("an answer is read as the receipt", () => {
	assert.equal(webhookOutcome(200, "").state, "published");
	assert.equal(webhookOutcome(204, "").state, "published");
	assert.equal(webhookOutcome(200, "ok (not json)").state, "published");
	assert.equal(webhookOutcome(200, "[1,2]").state, "published");
	const full = webhookOutcome(201, JSON.stringify({ id: "p1", url: "https://example.com/p1", status: "published" }));
	assert.ok(full.state === "published" && full.externalPostId === "p1" && full.postUrl === "https://example.com/p1");
	assert.equal(webhookOutcome(202, '{"status":"accepted","id":7}').state, "accepted");
	const failed = webhookOutcome(200, '{"status":"failed","message":"No such board"}');
	assert.ok(failed.state === "failed" && failed.code === "provider" && failed.message === "No such board");
	// A link that is not http(s), and an id that is not a string or number, are dropped.
	const odd = webhookOutcome(200, '{"id":{"a":1},"url":"javascript:alert(1)"}');
	assert.ok(odd.state === "published" && odd.externalPostId === undefined && odd.postUrl === undefined);
	const long = webhookOutcome(200, JSON.stringify({ id: "x".repeat(500) }));
	assert.ok(long.state === "published" && long.externalPostId?.length === 200);

	for (const status of [301, 302, 307, 308]) {
		const r = webhookOutcome(status, "");
		assert.ok(r.state === "failed" && /redirect/.test(r.message), `${status} is not followed`);
	}
	const unauthorized = webhookOutcome(401, "");
	assert.ok(unauthorized.state === "failed" && unauthorized.code === "needs_reconnect");
	const limited = webhookOutcome(429, "");
	assert.ok(limited.state === "failed" && limited.code === "rate_limited");
	const broken = webhookOutcome(500, '{"id":"p1"}');
	assert.ok(broken.state === "failed" && broken.code === "provider");
});

test("no answer in time is not known, and is not sent again", async () => {
	let calls = 0;
	const publisher = createWebhookPublisher({
		request: async () => {
			calls++;
			throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
		},
	});
	assert.equal((await publisher.publish(request(), ctx())).state, "unknown");
	assert.equal(calls, 1);
	const down = createWebhookPublisher({
		request: async () => {
			throw new TypeError(`fetch failed for ${URL_OK}`);
		},
	});
	const outcome = await down.publish(request(), ctx());
	assert.ok(outcome.state === "failed" && outcome.code === "provider" && !outcome.message.includes("abc123"));
});

test("what the publisher declares: own only, two fields, posts now only", async () => {
	const p = webhookPublisher;
	assert.equal(p.id, "webhook-publisher");
	assert.ok(ALL_PUBLISHERS.includes(p));
	assert.deepEqual(p.levels(), { hosted: false, own: true });
	assert.equal(p.hosted, undefined);
	assert.equal(p.scheduling.native, false);
	assert.equal(p.scheduling.supported, false);
	assert.equal(publisherSchedules(p), false);
	assert.equal(p.reschedule, undefined);
	assert.equal(await p.cancel({} as never, { userId: "me" }), "failed");
	assert.deepEqual(
		p.connect?.credentialFields.map((f) => [f.key, f.secret]),
		[
			["url", false],
			["secret", true],
		],
	);
	assert.equal(p.connect?.ownAccount, undefined);
	assert.equal(p.connect?.connectUrl, undefined);
	assert.ok(publisherSupports(p, "webhook") && !publisherSupports(p, "x"));

	// A later time is refused by the publisher itself, whatever core does.
	let calls = 0;
	const counting = createWebhookPublisher({
		request: async () => {
			calls++;
			return new Response("", { status: 200 });
		},
	});
	const later = await counting.publish(request({ scheduledFor: "2030-01-01T00:00:00.000Z" }), ctx());
	assert.ok(later.state === "failed" && later.code === "unsupported");
	assert.equal(calls, 0);

	const info = await describePublisher(p, { userId: "me" }, {});
	assert.equal(info.canSchedule, false);
	assert.equal(info.canAddAccounts, false);
	assert.equal(info.ownAccount, null);
	assert.equal(info.credentialFields.length, 2);
	assert.equal(postingAbility({ publisher: p.id, platform: "webhook", hosting: "own", needsReconnect: false }, { env: {} }).canSchedule, false);

	// SOCIAL_PUBLISHERS removes it like any other.
	assert.equal(publisherFor("webhook-publisher", { SOCIAL_PUBLISHERS: "highlevel,upload-post" }), null);
	assert.ok(activePublishers({}).includes(p));
});

// ── Core refuses a later time for a publisher that only posts now ────────────

const FUTURE = "2099-01-01T12:00:00.000Z";

function hookAccount(id: string) {
	return {
		id,
		user_id: "u1",
		platform: WEBHOOK_PLATFORM,
		display_name: "hooks.example.com",
		origin_id: null,
		ghl_account_id: `webhook-publisher:${id}`,
		ghl_location_id: "webhook-publisher",
		publisher: "webhook-publisher",
		external_account_id: `acct-${id}`,
		external_workspace_id: null,
		hosting: "own",
		publisher_connection_id: null,
		status: "ok",
	};
}

test("the queue and the composer refuse to schedule through it, and send nothing early", async () => {
	const { fakeTables } = await import("./helpers/fake-tables");
	const { scheduleQueueItem } = await import("../lib/posting/queue");
	const { postToAccountNow } = await import("../lib/posting/direct");
	let calls = 0;
	const hook = createWebhookPublisher({
		request: async () => {
			calls++;
			return new Response("", { status: 200 });
		},
	});
	const db = fakeTables(
		{
			pipeline_queue: [{ id: "q1", user_id: "u1", status: "scheduled", scheduled_for: FUTURE, updated_at: "2026-01-01T00:00:00.000Z", sync_lock_until: null }],
			user_social_connections: [hookAccount("a")],
			publish_receipts: [],
		},
		{ publish_receipts: ["idempotency_key"] },
	);
	const res = await scheduleQueueItem(
		{
			id: "q1",
			user_id: "u1",
			status: "scheduled",
			source_video_url: "https://cdn.example.com/a.mp4",
			clip_title: "A clip",
			scheduled_for: FUTURE,
			selected_account_ids: ["a"],
			social_meta: { platforms: [{ platform: "all", description: "Hello." }] },
		},
		{ supabase: db.client, publishers: [hook], loadRules: async () => [] },
	);
	assert.match(res.error ?? "", /cannot schedule a post/);
	assert.equal(calls, 0, "nothing was sent early");
	assert.equal((db.tables.publish_receipts as unknown[]).length, 0, "and no intent was recorded");

	const direct = await postToAccountNow(
		{
			userId: "u1",
			connectionId: "a",
			source: "composer",
			item: { source_video_url: "https://cdn.example.com/a.mp4", clip_title: "A clip", social_meta: {} },
			intentId: "press-1",
			scheduledFor: FUTURE,
		},
		{ supabase: db.client, publishers: [hook] },
	);
	assert.ok(direct.outcome.state === "failed" && direct.outcome.code === "unsupported");
	assert.equal(direct.receiptId, null);
	assert.equal(calls, 0);
});
