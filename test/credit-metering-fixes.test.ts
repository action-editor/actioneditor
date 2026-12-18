/**
 * Credit metering and plan gates decide correctly: a pipeline id pays only
 * for a member it was shared with, one transcription credit covers one piece
 * of media, a Free account whose credits cannot be read is refused rather
 * than let through, a paid plan is never told it used free credits, and
 * guided macros report the credits of the tool they run.
 *
 * Supabase is a fake PostgREST behind globalThis.fetch: tables are arrays of
 * rows filtered by `col=eq.value`, RPCs are functions.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

process.env.PUBLIC_SUPABASE_URL = "http://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";

type Row = Record<string, unknown>;

interface FakeDb {
	tables: Record<string, Row[]>;
	/** Tables whose reads answer 500. */
	failing: Set<string>;
	rpc: Record<string, (body: Row) => unknown>;
}

let db: FakeDb;
const realFetch = globalThis.fetch;

function freshDb(): FakeDb {
	return {
		tables: {
			user_entitlements: [],
			users: [],
			pipeline_configs: [],
			pipeline_shares: [],
			trial_credit_limits: [
				{ bucket: "comfy_generation", credit_limit: 5, counted_per: "user" },
				{ bucket: "director_video", credit_limit: 30, counted_per: "user" },
				{ bucket: "director_revision", credit_limit: 5, counted_per: "thread" },
				{ bucket: "cloud_transcribe", credit_limit: 30, counted_per: "user" },
				{ bucket: "vision_index", credit_limit: 30, counted_per: "user" },
			],
			trial_claims: [],
			mcp_jobs: [],
		},
		failing: new Set(),
		rpc: {
			trial_pool_balance: () => [{ credit_limit: 30, used: 0, remaining: 30, cycle_end: "2026-12-01T00:00:00Z" }],
			trial_credits_used: () => 0,
			claim_trial: () => false,
		},
	};
}

/** The value of a JSON path like `args->__directorTrial->>threadId` on a row. */
function pathValue(row: Row, key: string): unknown {
	const parts = key.split(/->>?/);
	let v: unknown = row;
	for (const p of parts) v = v && typeof v === "object" ? (v as Row)[p] : undefined;
	return v;
}

function matches(row: Row, params: URLSearchParams): boolean {
	for (const [key, raw] of params) {
		if (["select", "limit", "order", "offset"].includes(key)) continue;
		const v = pathValue(row, key);
		if (raw.startsWith("eq.")) {
			if (String(v) !== raw.slice(3)) return false;
		} else if (raw.startsWith("gte.")) {
			if (!(String(v) >= raw.slice(4))) return false;
		}
	}
	return true;
}

beforeEach(async () => {
	db = freshDb();
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		const path = url.pathname.replace(/^\/rest\/v1\//, "");
		if (path.startsWith("rpc/")) {
			const fn = db.rpc[path.slice(4)];
			if (!fn) return Response.json({ message: `no rpc ${path}` }, { status: 404 });
			const body = init?.body ? (JSON.parse(String(init.body)) as Row) : {};
			return Response.json(fn(body));
		}
		if (db.failing.has(path)) return Response.json({ message: `${path} is down` }, { status: 500 });
		const rows = (db.tables[path] ?? []).filter((r) => matches(r, url.searchParams));
		const method = (init?.method ?? "GET").toUpperCase();
		if (method === "HEAD") {
			return new Response(null, { status: 200, headers: { "content-range": `0-${rows.length - 1}/${rows.length}` } });
		}
		return Response.json(rows, { headers: { "content-range": `0-${rows.length - 1}/${rows.length}` } });
	}) as typeof fetch;
	const { clearEntitlementsCache } = await import("../lib/plan/entitlements-read");
	clearEntitlementsCache();
});

afterEach(() => {
	globalThis.fetch = realFetch;
	process.env.ENTITLEMENTS_ENFORCE = "0";
});

const PAID = ["cloud_compute", "comfy"];

function account(userId: string, features: string[]): void {
	db.tables.user_entitlements.push({
		user_id: userId,
		features,
		permanent_features: [],
		max_storage_bytes: 500 * 1024 * 1024,
		max_hosted_social_accounts: 0,
		storage_pool_owner_id: null,
		grace_tier: null,
		grace_until: null,
		uploads_blocked: false,
		trial_eligible: true,
	});
	db.tables.users.push({ id: userId, has_upgraded: features.length > 0 });
}

function pipeline(id: string, ownerId: string, sharedWith: string[] = []): void {
	db.tables.pipeline_configs.push({ id, user_id: ownerId });
	for (const userId of sharedWith) db.tables.pipeline_shares.push({ pipeline_id: id, user_id: userId, role: "editor" });
}

function gatedRequest(body: Row = {}): Request {
	return new Request("http://app.test/api/ai-content/compose", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

// ─── Bug 6: a pipeline id pays only for members it was shared with ─────────

test("bug 6: a paid stranger's pipeline id does not cover a free user's work", async () => {
	const { hasFeatureFor } = await import("../lib/plan/entitlements-read");
	account("free-a", []);
	account("paid-owner", PAID);
	pipeline("p-unshared", "paid-owner");
	assert.equal(await hasFeatureFor("free-a", "cloud_compute", { pipelineId: "p-unshared" }), false);
	assert.equal(await hasFeatureFor("free-a", "comfy", { pipelineId: "p-unshared" }), false);
});

test("bug 6: a free member the paid owner shared the pipeline with is still covered", async () => {
	const { hasFeatureFor } = await import("../lib/plan/entitlements-read");
	account("free-b", []);
	account("paid-owner", PAID);
	pipeline("p-shared", "paid-owner", ["free-b"]);
	assert.equal(await hasFeatureFor("free-b", "comfy", { pipelineId: "p-shared" }), true);
});

test("bug 6: enforced, a free user with no credits naming an unshared paid pipeline gets the 402", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { featureGateForRequest } = await import("../lib/plan/entitlements-read");
	account("free-c", []);
	account("paid-owner", PAID);
	pipeline("p-unshared", "paid-owner");
	db.rpc.trial_pool_balance = () => [{ credit_limit: 30, used: 30, remaining: 0, cycle_end: "2026-12-01T00:00:00Z" }];
	const res = await featureGateForRequest(
		gatedRequest({ pipelineId: "p-unshared" }),
		"free-c",
		"comfy",
		"test/compose",
		{ trial: "comfy_generation" },
	);
	assert.ok(res, "the request must be refused");
	assert.equal(res.status, 402);
});

test("bug 6: the vision tab route keeps a free user's job off the boxes despite a paid stranger's pipeline id", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { lacksCloudCompute } = await import("../lib/mcp/vision-tab-route");
	account("free-d", []);
	account("paid-owner", PAID);
	pipeline("p-unshared", "paid-owner");
	assert.equal(await lacksCloudCompute("free-d", { pipelineId: "p-unshared" }), true);
});

// ─── Bug 7: one transcription credit per piece of media ────────────────────

test("bug 7: one provider+fileId sent with five different urls is five credits", async () => {
	const { trialCreditsForJob } = await import("../lib/job/requirements");
	const refs = new Set(
		[1, 2, 3, 4, 5].map((n) => {
			const charges = trialCreditsForJob(
				"source_transcribe",
				{ provider: "url", fileId: "same", url: `https://cdn.example.com/video-${n}.mp4`, __trial: true },
				`job-${n}`,
			);
			assert.equal(charges?.length, 1);
			return charges?.[0]?.ref;
		}),
	);
	assert.equal(refs.size, 5);
});

test("bug 7: a re-signed link to the same media (query only) and a retry stay one credit", async () => {
	const { trialCreditsForJob } = await import("../lib/job/requirements");
	const ref = (url: string, job: string) =>
		trialCreditsForJob("source_transcribe", { provider: "HighLevel", fileId: "f1", url, __trial: true }, job)?.[0]?.ref;
	const a = ref("https://Media.Example.com/f1.mp4?sig=aaa&exp=1", "j1");
	assert.equal(ref("https://media.example.com/f1.mp4?sig=bbb&exp=2", "j2"), a);
	assert.equal(ref("https://media.example.com/f1.mp4?sig=aaa&exp=1", "j1"), a);
	// Refs stay short whatever the url, so the unique index on ref_id holds.
	const long = ref(`data:video/mp4;base64,${"A".repeat(20_000)}`, "j3");
	assert.ok(long && long.length < 200);
});

// ─── Bug 8: a known Free account whose credits cannot be read is refused ───

test("bug 8: enforced, a known Free user whose trial read fails gets the 402", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { featureGateForRequest } = await import("../lib/plan/entitlements-read");
	account("free-e", []);
	db.failing.add("trial_credit_limits");
	const res = await featureGateForRequest(gatedRequest(), "free-e", "comfy", "test/compose", {
		trial: "comfy_generation",
	});
	assert.ok(res, "a failed credit read must not let a known Free account through");
	assert.equal(res.status, 402);
});

test("bug 8: an entitlement read that fails still lets the request through (paid or unknown)", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { featureGateForRequest } = await import("../lib/plan/entitlements-read");
	db.failing.add("user_entitlements");
	const res = await featureGateForRequest(gatedRequest(), "unknown-u", "comfy", "test/compose", {
		trial: "comfy_generation",
	});
	assert.equal(res, null);
});

test("bug 8: fleet gate holds (neither hands on nor fails) a known Free job whose trial read fails", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { splitFleetJobs } = await import("../lib/fleet/entitlement-gate");
	const notCovered = async () => false;
	const trialDown = async () => {
		throw new Error("trial_credit_usage timeout");
	};
	const job = { id: "j-held", userId: "free-f", tool: "editor_compose_image", args: {} };
	const out = await splitFleetJobs([job], { instanceId: "clore-1", dedicatedUserId: null }, notCovered, trialDown);
	assert.deepEqual(out.allowed, []);
	assert.deepEqual(out.refused, []);
});

test("bug 8: fleet gate still allows a job whose coverage read fails", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { splitFleetJobs } = await import("../lib/fleet/entitlement-gate");
	const coverageDown = async () => {
		throw new Error("503");
	};
	const job = { id: "j-open", userId: "paid-g", tool: "editor_compose_image", args: {} };
	const out = await splitFleetJobs([job], { instanceId: "clore-1", dedicatedUserId: null }, coverageDown, async () => false);
	assert.deepEqual(out.allowed, [job]);
});

// ─── Lead: a paid plan is never told it used free credits ──────────────────

test("lead: a lifetime account (cloud, no Comfy) is not told it used its free generations", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { featureGateForRequest } = await import("../lib/plan/entitlements-read");
	account("lifetime-h", ["cloud_compute"]);
	const res = await featureGateForRequest(gatedRequest(), "lifetime-h", "comfy", "test/compose", {
		trial: "comfy_generation",
	});
	assert.ok(res);
	assert.equal(res.status, 402);
	const body = (await res.json()) as { error: string; upgrade: { feature: string; trial?: unknown } };
	assert.equal(body.upgrade.feature, "comfy");
	assert.equal(body.upgrade.trial, undefined);
	assert.doesNotMatch(body.error, /free/i);
});

test("lead: a Free account out of credits is still told so", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { featureGateForRequest } = await import("../lib/plan/entitlements-read");
	account("free-i", []);
	db.rpc.trial_pool_balance = () => [{ credit_limit: 30, used: 30, remaining: 0, cycle_end: "2026-12-01T00:00:00Z" }];
	const res = await featureGateForRequest(gatedRequest(), "free-i", "comfy", "test/compose", {
		trial: "comfy_generation",
	});
	assert.ok(res);
	const body = (await res.json()) as { error: string; upgrade: { trial?: { bucket: string } } };
	assert.equal(body.upgrade.trial?.bucket, "comfy_generation");
	assert.match(body.error, /free generations/);
});

// ─── Bug 15: guided macros report the credits of the tool they run ─────────

test("bug 15: talking_scene on the guided catalog reports the generation credits", async () => {
	const { trialBucketForTool } = await import("../lib/job/requirements");
	assert.equal(trialBucketForTool("editor_animate_scene", {}), "comfy_generation");
	assert.equal(trialBucketForTool("talking_scene", { image: "https://x/a.png", script: "Hi" }), "comfy_generation");
	// Macros whose tools spend nothing stay quiet.
	for (const macro of ["narrate", "add_captions", "video_from_clips", "publish", "check_status", "undo"]) {
		assert.equal(trialBucketForTool(macro, {}), null, macro);
	}
});

// ─── Lead: a director turn named by the browser buys a bounded number of asks ─

test("lead: the director turn count reads this user's asks in that thread and turn", async () => {
	const { directorTurnAsks, DIRECTOR_ASKS_PER_TURN } = await import("../lib/plan/trial-credits");
	const now = Date.parse("2026-11-22T12:00:00Z");
	const ask = (userId: string, threadId: string, turn: number, at = "2026-11-22T11:00:00Z") => ({
		id: `${userId}-${threadId}-${turn}-${db.tables.mcp_jobs.length}`,
		user_id: userId,
		tool: "director_ask",
		created_at: at,
		args: { __directorTrial: { threadId, turn } },
	});
	for (let i = 0; i < 7; i++) db.tables.mcp_jobs.push(ask("u1", "t1", 1));
	db.tables.mcp_jobs.push(ask("u1", "t1", 2), ask("u1", "t2", 1), ask("u2", "t1", 1));
	db.tables.mcp_jobs.push(ask("u1", "t1", 1, "2026-09-01T00:00:00Z"));
	assert.equal(await directorTurnAsks("u1", { threadId: "t1", turn: 1 }, { now }), 7);
	assert.equal(await directorTurnAsks("u1", { threadId: "t1", turn: 2 }, { now }), 1);
	assert.ok(DIRECTOR_ASKS_PER_TURN >= 8 && DIRECTOR_ASKS_PER_TURN <= 50);
});
