import assert from "node:assert/strict";

process.env.GHL_SHARED_SECRET = "test-shared-secret-for-wordpress-cloud-gate";

import { test } from "node:test";
import {
	authorizeHostCloud,
	canReadHostJob,
	isOwnHostTranscript,
	readHostJobFollowingRetries,
	type HostCloudGrant,
	type HostCloudRefusal,
	type HostPlanGate,
	HOST_CLOUD_CAP,
	HOST_JOB_TAG_ARG,
	hostJobVisible,
	hostSessionForRead,
	hostSourceUrl,
	hostTranscriptFileId,
} from "../integrations/hosts/cloud-gate";
import { acceptsHostSession } from "../integrations/hosts/cloud-routes";
import { issueHostSession, HOST_SESSION_HEADER, type HostSession } from "../integrations/hosts/session";
import { createMemoryHostStore, type HostStore } from "../integrations/hosts/store";
import { createMemoryHostUsageStore, type HostUsageStore } from "../integrations/hosts/usage";

const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LINKED = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SITE = "11111111-1111-4111-8111-111111111111";
const OTHER_SITE = "22222222-2222-4222-8222-222222222222";
const PUBLIC_KEY = "c2l0ZS1wdWJsaWMta2V5LWZvci10ZXN0cw==";
const NOW_MS = Date.parse("2026-11-17T12:00:00Z");
const MONTH_START = Date.UTC(2026, 10, 1);

function setup(opts: { accountMode?: "site" | "site_plus_own" | "own"; authorCap?: number } = {}) {
	const store = createMemoryHostStore();
	store.connections.set(SITE, {
		id: SITE,
		hostAppId: "wordpress",
		externalId: "https://blog.example.com",
		name: "Blog",
		publicKey: PUBLIC_KEY,
		ownerUserId: OWNER,
		accountMode: opts.accountMode ?? "site_plus_own",
		rolePolicy: { author: { monthlyCredits: opts.authorCap ?? 5 } },
		createdAt: NOW_MS - 1000,
		updatedAt: NOW_MS - 1000,
		revokedAt: null,
		verifiedAt: NOW_MS - 1000,
		siteBilling: true,
		meta: {},
	});
	store.users.set(`${SITE}:7`, { connectionId: SITE, hostUserId: "7", userId: LINKED, role: "author", lastSeen: NOW_MS });
	const usage = createMemoryHostUsageStore();
	const planCalls: Array<{ billingUserId: string; feature: string }> = [];
	const planGate: HostPlanGate = async ({ billingUserId, feature }) => {
		planCalls.push({ billingUserId, feature });
		return { denied: null, note: (r) => r };
	};
	return { store, usage, planGate, planCalls };
}

function token(over: Partial<{ hostUserId: string; role: string; caps: string[]; tier: "free" | "site" | "own"; billingUserId: string | null }> = {}): string {
	const tier = over.tier ?? "site";
	const issued = issueHostSession(
		{
			hostAppId: "wordpress", connectionId: SITE,
			hostUserId: over.hostUserId ?? "7",
			role: over.role ?? "author",
			caps: over.caps ?? ["actioneditor_use", HOST_CLOUD_CAP],
			tier,
			billingUserId: over.billingUserId !== undefined ? over.billingUserId : tier === "own" ? LINKED : tier === "free" ? null : OWNER,
			sitePublicKey: PUBLIC_KEY,
		},
		{ nowMs: NOW_MS },
	);
	assert.ok(issued);
	return issued.token;
}

function req(tok?: string | null): Request {
	const headers = new Headers({ "content-type": "application/json" });
	if (tok !== undefined && tok !== null) headers.set(HOST_SESSION_HEADER, tok);
	return new Request("https://www.actioneditor.com/api/source-transcribe/offload", {
		method: "POST",
		headers,
		body: JSON.stringify({ fileId: "42" }),
	});
}

const OPTS = { cost: 1, feature: "cloud_compute" as const, where: "test", tool: "source_transcribe", trial: "cloud_transcribe" as const };

async function seedUsage(usage: HostUsageStore, credits: number, over: { hostUserId?: string; createdAt?: number } = {}) {
	await usage.insert({
		connectionId: SITE,
		hostUserId: over.hostUserId ?? "7",
		billingUserId: OWNER,
		tool: "source_transcribe",
		credits,
		jobId: null,
		createdAt: over.createdAt ?? NOW_MS - 60_000,
	});
}

function refused(r: HostCloudGrant | HostCloudRefusal | null): HostCloudRefusal {
	assert.ok(r && !r.ok, `expected a refusal, got ${r === null ? "null" : "a grant"}`);
	return r;
}

function granted(r: HostCloudGrant | HostCloudRefusal | null): HostCloudGrant {
	assert.ok(r?.ok, `expected a grant, got ${r === null ? "null" : JSON.stringify(r.ok ? null : r.body)}`);
	return r;
}

/** A store and usage ledger that fail the test if anything reads them. */
const untouchable = new Proxy({} as HostStore & HostUsageStore, {
	get() {
		throw new Error("touched storage for a request without the header");
	},
});

test("no header: the gate and the read check return null without touching storage or the plan gate", async () => {
	let planned = false;
	const planGate: HostPlanGate = async () => {
		planned = true;
		return { denied: null, note: (r) => r };
	};
	assert.equal(await authorizeHostCloud(req(), OPTS, { store: untouchable, usage: untouchable, planGate, nowMs: NOW_MS }), null);
	assert.equal(await hostSessionForRead(req(), { store: untouchable, nowMs: NOW_MS }), null);
	assert.equal(planned, false);
});

test("a junk, forged or empty header is 401 even though a cookie route would have run", async () => {
	const { store, usage, planGate } = setup();
	for (const bad of ["junk", "", `${token()}x`, token().replace(/\.[^.]+$/, ".AAAA")]) {
		const r = refused(await authorizeHostCloud(req(bad), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
		assert.equal(r.status, 401, bad);
		assert.deepEqual(r.body, { error: "unauthorized" });
		const read = await hostSessionForRead(req(bad), { store, nowMs: NOW_MS });
		assert.ok(read && !read.ok && read.status === 401);
	}
	assert.equal(usage.rows.size, 0);
});

test("tier free: 403, nothing reserved, no plan check", async () => {
	const { store, usage, planGate, planCalls } = setup();
	const r = refused(await authorizeHostCloud(req(token({ tier: "free" })), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
	assert.equal(r.status, 403);
	assert.equal(r.body.code, "host_tier_free");
	assert.equal(planCalls.length, 0);
	assert.equal(usage.rows.size, 0);
	const read = await hostSessionForRead(req(token({ tier: "free" })), { store, nowMs: NOW_MS });
	assert.ok(read && !read.ok && read.status === 403);
});

test("missing actioneditor_use_cloud, or the visitor id 0: 403", async () => {
	const { store, usage, planGate } = setup();
	const noCap = refused(await authorizeHostCloud(req(token({ caps: ["actioneditor_use"] })), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
	assert.equal(noCap.status, 403);
	assert.equal(noCap.body.code, "host_cap_missing");
	const visitor = refused(await authorizeHostCloud(req(token({ hostUserId: "0" })), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
	assert.equal(visitor.status, 403);
	assert.equal(usage.rows.size, 0);
});

test("role cap: allowed up to exactly the limit, refused past it (402)", async () => {
	// cap 5. used 3 + 1 (just under), used 4 + 1 (exactly at): allowed.
	for (const used of [3, 4]) {
		const { store, usage, planGate } = setup();
		await seedUsage(usage, used);
		const g = granted(await authorizeHostCloud(req(token()), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
		assert.equal(g.billingUserId, OWNER);
		assert.equal(await usage.sumCredits({ connectionId: SITE, hostUserId: "7", sinceMs: MONTH_START }), used + 1, "the credit is reserved");
	}
	// used 5 + 1, used 4 + 2: refused; nothing reserved.
	for (const [used, cost] of [
		[5, 1],
		[4, 2],
	]) {
		const { store, usage, planGate, planCalls } = setup();
		await seedUsage(usage, used);
		const r = refused(await authorizeHostCloud(req(token()), { ...OPTS, cost }, { store, usage, planGate, nowMs: NOW_MS }));
		assert.equal(r.status, 402);
		assert.equal(r.body.code, "host_role_cap_full");
		assert.equal(r.body.cap, 5);
		assert.equal(r.body.used, used);
		assert.equal(r.body.requested, cost);
		assert.equal(planCalls.length, 0, "refused before the plan gate");
		assert.equal(await usage.sumCredits({ connectionId: SITE, hostUserId: "7", sinceMs: MONTH_START }), used);
	}
});

test("role cap counts only this WordPress user's rows of this month", async () => {
	const { store, usage, planGate } = setup({ authorCap: 2 });
	await seedUsage(usage, 10, { hostUserId: "8" });
	await seedUsage(usage, 10, { createdAt: MONTH_START - 1 });
	await seedUsage(usage, 1);
	granted(await authorizeHostCloud(req(token()), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
});

test("a role with no limit set (no entry, no default) runs on the owner's plan, which alone decides", async () => {
	const { store, usage, planGate, planCalls } = setup();
	await seedUsage(usage, 500);
	const g = granted(await authorizeHostCloud(req(token({ role: "contributor" })), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
	assert.equal(g.billingUserId, OWNER);
	assert.equal(planCalls.length, 1, "the owner's plan gate is still asked");
});

test("tier own: the site cap does not apply and no ledger row is written; the linked account's plan is checked", async () => {
	const { store, usage, planGate, planCalls } = setup({ authorCap: 0 });
	await seedUsage(usage, 99);
	const g = granted(await authorizeHostCloud(req(token({ tier: "own" })), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
	assert.equal(g.billingUserId, LINKED);
	assert.deepEqual(planCalls, [{ billingUserId: LINKED, feature: "cloud_compute" }]);
	await g.record(1, "33333333-3333-4333-8333-333333333333");
	assert.equal(usage.rows.size, 1, "only the seeded row");
});

test("revoked site: 401 for the gate and for reads", async () => {
	const { store, usage, planGate } = setup();
	const tok = token();
	const site = store.connections.get(SITE);
	assert.ok(site);
	site.revokedAt = NOW_MS - 1;
	assert.equal(refused(await authorizeHostCloud(req(tok), OPTS, { store, usage, planGate, nowMs: NOW_MS })).status, 401);
	const read = await hostSessionForRead(req(tok), { store, nowMs: NOW_MS });
	assert.ok(read && !read.ok && read.status === 401);
});

test("the billing account's plan gate still applies: denied → 403, the reservation never made", async () => {
	const { store, usage } = setup();
	const calls: string[] = [];
	const planGate: HostPlanGate = async ({ billingUserId }) => {
		calls.push(billingUserId);
		return { denied: Response.json({ error: "upgrade" }, { status: 402 }), note: (r) => r };
	};
	const r = refused(await authorizeHostCloud(req(token()), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
	assert.equal(r.status, 403);
	assert.equal(r.body.code, "host_plan");
	assert.deepEqual(calls, [OWNER]);
	assert.equal(usage.rows.size, 0);
});

test("record keeps the reservation against the job; release gives it back; each runs once", async () => {
	const { store, usage, planGate } = setup();
	const a = granted(await authorizeHostCloud(req(token()), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
	const [row] = [...usage.rows.values()];
	assert.equal(row.jobId, null);
	assert.equal(row.billingUserId, OWNER);
	const jobId = "44444444-4444-4444-8444-444444444444";
	await a.record(1, jobId);
	await a.release();
	assert.equal(usage.rows.get(row.id)?.jobId, jobId, "release after record is a no-op");

	const b = granted(await authorizeHostCloud(req(token()), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
	assert.equal(usage.rows.size, 2);
	await b.release();
	await b.record(1, jobId);
	assert.equal(usage.rows.size, 1, "released, and record after release writes nothing");
});

test("two requests racing for the last credit never both get it", async () => {
	const { store, usage, planGate } = setup();
	await seedUsage(usage, 4);
	const results = await Promise.all([1, 2, 3].map(() => authorizeHostCloud(req(token()), OPTS, { store, usage, planGate, nowMs: NOW_MS })));
	const grants = results.filter((r) => r?.ok);
	assert.ok(grants.length <= 1, `${grants.length} grants`);
	assert.ok((await usage.sumCredits({ connectionId: SITE, hostUserId: "7", sinceMs: MONTH_START })) <= 5);
});

test("an unreadable ledger refuses site-tier work (503) rather than spending blind", async () => {
	const { store, planGate } = setup();
	const broken: HostUsageStore = {
		sumCredits: async () => {
			throw new Error("relation does not exist");
		},
		insert: async () => {
			throw new Error("no");
		},
		update: async () => {},
		remove: async () => {},
	};
	const r = refused(await authorizeHostCloud(req(token()), OPTS, { store, usage: broken, planGate, nowMs: NOW_MS }));
	assert.equal(r.status, 503);
	assert.equal(r.body.code, "host_usage_unavailable");
});

test("a site table that cannot be read answers a JSON 503, not an unhandled error", async () => {
	const { store, usage, planGate } = setup();
	const tok = token();
	const down: HostStore = {
		...store,
		getConnection: async () => {
			throw new Error("wordpress store: read site failed: relation does not exist");
		},
	};
	const gate = refused(await authorizeHostCloud(req(tok), OPTS, { store: down, usage, planGate, nowMs: NOW_MS }));
	assert.equal(gate.status, 503);
	assert.equal(gate.body.code, "host_unavailable");
	const read = await hostSessionForRead(req(tok), { store: down, nowMs: NOW_MS });
	assert.ok(read && !read.ok && read.status === 503);
});

test("tagArgs puts this session's tag on the job and replaces one the caller sent", async () => {
	const { store, usage, planGate } = setup();
	const g = granted(await authorizeHostCloud(req(token()), OPTS, { store, usage, planGate, nowMs: NOW_MS }));
	const args = g.tagArgs({ fileId: "x", [HOST_JOB_TAG_ARG]: { host_connection_id: OTHER_SITE, host_user_id: "1" } });
	assert.deepEqual(args[HOST_JOB_TAG_ARG], { host_connection_id: SITE, host_user_id: "7" });
	assert.deepEqual(g.jobTag, { host_connection_id: SITE, host_user_id: "7" });
});

// ── Job read scoping ───────────────────────────────────────────────────────

const SESSION: HostSession = {
	hostAppId: "wordpress", connectionId: SITE,
	hostUserId: "7",
	role: "author",
	caps: [HOST_CLOUD_CAP],
	billingUserId: OWNER,
	tier: "site",
	expiresAt: NOW_MS + 3600_000,
};
const tagged = (site: string, user: string) => ({ [HOST_JOB_TAG_ARG]: { host_connection_id: site, host_user_id: user } });

test("canReadHostJob: only the billing account's row tagged with this site and WordPress user", () => {
	assert.equal(canReadHostJob(SESSION, { user_id: OWNER, args: tagged(SITE, "7") }), true);
	assert.equal(canReadHostJob(SESSION, { user_id: OWNER, args: { provider: "HighLevel" } }), false, "owner's untagged job");
	assert.equal(canReadHostJob(SESSION, { user_id: OWNER, args: tagged(SITE, "8") }), false, "another WordPress user's");
	assert.equal(canReadHostJob(SESSION, { user_id: OWNER, args: tagged(OTHER_SITE, "7") }), false, "another site's");
	assert.equal(canReadHostJob(SESSION, { user_id: LINKED, args: tagged(SITE, "7") }), false, "another account's row");
	assert.equal(canReadHostJob(SESSION, { user_id: OWNER, args: tagged(SITE, "7"), host_connection_id: OTHER_SITE }), false);
	assert.equal(canReadHostJob(SESSION, { user_id: OWNER, args: tagged(SITE, "7"), host_user_id: "8" }), false);
	assert.equal(canReadHostJob(SESSION, { user_id: OWNER, args: tagged(SITE, "7"), host_connection_id: SITE, host_user_id: "7" }), true);
	assert.equal(canReadHostJob({ ...SESSION, tier: "free", billingUserId: null }, { user_id: OWNER, args: tagged(SITE, "7") }), false);
	assert.equal(canReadHostJob(SESSION, null), false);
});

type Row = { id: string; user_id: string; status: string; args: Record<string, unknown>; result?: unknown };

/** Just enough of supabase-js for `from("mcp_jobs").select().eq().eq().maybeSingle()`. */
function fakeJobs(rows: Row[]) {
	return {
		from(table: string) {
			assert.equal(table, "mcp_jobs");
			const filters: Record<string, unknown> = {};
			const q = {
				select: () => q,
				eq(col: string, v: unknown) {
					filters[col] = v;
					return q;
				},
				async maybeSingle() {
					const row = rows.find((r) => Object.entries(filters).every(([k, v]) => (r as Record<string, unknown>)[k] === v));
					return { data: row ? { ...row } : null, error: null };
				},
			};
			return q;
		},
	};
}

const J = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

test("job reads: own job visible, owner's untagged and another WordPress user's are not found; a cookie read is unchanged", async () => {
	const rows: Row[] = [
		{ id: J(1), user_id: OWNER, status: "done", args: tagged(SITE, "7") },
		{ id: J(2), user_id: OWNER, status: "done", args: { provider: "HighLevel" } },
		{ id: J(3), user_id: OWNER, status: "done", args: tagged(SITE, "8") },
		// Errored and retried: the retry carries the tag (retries copy args).
		{ id: J(4), user_id: OWNER, status: "error", args: { ...tagged(SITE, "7"), __retryJobId: J(5) } },
		{ id: J(5), user_id: OWNER, status: "running", args: tagged(SITE, "7") },
		// The owner's untagged job pointing at a tagged one is still not found.
		{ id: J(6), user_id: OWNER, status: "error", args: { __retryJobId: J(1) } },
		// A tagged job whose retry is untagged reports nothing.
		{ id: J(7), user_id: OWNER, status: "error", args: { ...tagged(SITE, "7"), __retryJobId: J(2) } },
	];
	const db = fakeJobs(rows) as never;
	const read = (id: string) => readHostJobFollowingRetries<{ status: string }>(db, id, SESSION, "status");
	assert.equal((await read(J(1))).row?.status, "done");
	assert.equal((await read(J(2))).row, null);
	assert.equal((await read(J(3))).row, null);
	const retried = await read(J(4));
	assert.equal(retried.jobId, J(5));
	assert.equal(retried.row?.status, "running");
	assert.equal((await read(J(6))).row, null);
	assert.equal((await read(J(7))).row, null);
	assert.equal((await read("not-a-uuid")).row, null);
	assert.equal((await hostJobVisible(db, J(2), SESSION)).visible, false);
	assert.equal((await hostJobVisible(db, J(1), SESSION)).visible, true);
	assert.equal((await hostJobVisible(db, J(1), { ...SESSION, hostUserId: "8" })).visible, false);

	// The cookie path is the untouched readJobFollowingRetries: the owner reads every own job.
	const { readJobFollowingRetries } = await import("../lib/mcp/retry-chain");
	for (const id of [J(1), J(2), J(3)]) {
		assert.ok((await readJobFollowingRetries(db, id, OWNER, "status")).row, id);
	}
});

// ── Transcription helpers ──────────────────────────────────────────────────

test("transcript file ids are scoped to site + WordPress user", () => {
	const tag = { host_connection_id: SITE, host_user_id: "7" };
	assert.equal(hostTranscriptFileId(tag, "42"), `host:${SITE}:7:42`);
	assert.equal(hostTranscriptFileId(tag, 42), `host:${SITE}:7:42`);
	for (const bad of ["", "a/b", "a:b", "../x", "x".repeat(129), null, {}]) assert.equal(hostTranscriptFileId(tag, bad), null);
	assert.equal(isOwnHostTranscript(SESSION, "Host", `host:${SITE}:7:42`), true);
	assert.equal(isOwnHostTranscript(SESSION, "Host", `host:${SITE}:8:42`), false);
	assert.equal(isOwnHostTranscript(SESSION, "HighLevel", `host:${SITE}:7:42`), false);
	assert.equal(isOwnHostTranscript(SESSION, "WordPress", `wp:${SITE}:7:`), false);
});

test("the worker's source url must be https on the site's own origin, without the plugin's session token", () => {
	const site = "https://blog.example.com";
	const ok = hostSourceUrl("https://blog.example.com/wp-json/action-editor/v1/media/42/file?exp=1&sig=abc#x", site);
	assert.ok(ok.ok);
	assert.equal(ok.url, "https://blog.example.com/wp-json/action-editor/v1/media/42/file?exp=1&sig=abc");
	assert.ok(hostSourceUrl("https://blog.example.com/wp-content/uploads/2026/11/a.mp4", "https://blog.example.com/sub").ok);
	for (const bad of [
		"https://evil.example.com/a.mp4",
		"http://blog.example.com/a.mp4",
		"https://blog.example.com:8443/a.mp4",
		"https://user:pw@blog.example.com/a.mp4",
		`https://blog.example.com/wp-json/action-editor/v1/media/42/file?t=${"a".repeat(64)}`,
		`https://blog.example.com/x?anything=${"0f".repeat(32)}`,
		"https://blog.example.com/x?token=abc",
		"",
		"not a url",
	]) {
		assert.equal(hostSourceUrl(bad, site).ok, false, bad);
	}
	assert.equal(hostSourceUrl("https://localhost/a.mp4", "https://localhost").ok, false);
});

test("the editor sends the header only to the wired routes, and to job status by exact shape", () => {
	assert.equal(acceptsHostSession("/api/source-transcribe/offload"), true);
	assert.equal(acceptsHostSession(`/api/mcp/jobs/${J(1)}`), true);
	assert.equal(acceptsHostSession("/api/hosts/session"), true);
	for (const no of [
		"/api/mcp/jobs",
		"/api/mcp/jobs/queue",
		"/api/mcp/jobs/pause-all",
		`/api/mcp/jobs/${J(1)}/pause`,
		`/api/mcp/jobs/${J(1)}/resume`,
		"/api/mcp/invoke",
		"/api/ai-content/generate-image",
		"/api/external-transcripts",
	]) {
		assert.equal(acceptsHostSession(no), false, no);
	}
});
