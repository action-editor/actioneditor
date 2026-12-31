/**
 * A worker token acts only as its own machine, and only on jobs that machine
 * may serve. A person's own machine (own GPU, desktop app, RunPod, Space,
 * Modal) holds its control token, so without these checks anyone could finish,
 * fail or take over another user's job by its id, read another user's
 * transcript through the language box, run support@'s fleet tools, make the
 * server read an internal address into My Files, or sign a box page in as
 * someone else.
 *
 *   pnpm exec tsx --test test/worker-token-binding.test.ts
 *
 * Supabase is a fetch stub answering PostgREST by table.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import type { AppRequest } from "@/src/web/http";

process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.SALAD_CONTROL_TOKEN = "shared-operator-token";
process.env.WORKER_TOKEN_SECRET = "worker-binding-test-secret";
process.env.GHL_SHARED_SECRET = "ghl-binding-test-secret";

// ─── PostgREST stub ──────────────────────────────────────────────────────────

type Row = Record<string, unknown>;
const tables: Record<string, Row[]> = {};
const writes: Array<{ method: string; table: string; url: string }> = [];
/** Whether the route wrote (PATCH) the table. */
const patched = (table: string) => writes.some((w) => w.method === "PATCH" && w.table === table);

function matches(row: Row, params: URLSearchParams): boolean {
	for (const [key, raw] of params) {
		if (["select", "limit", "order", "offset", "on_conflict", "columns"].includes(key)) continue;
		const value = row[key];
		if (raw.startsWith("eq.")) {
			if (String(value) !== raw.slice(3)) return false;
		} else if (raw.startsWith("in.(")) {
			const list = raw.slice(4, -1).split(",").map((s) => s.replace(/^"|"$/g, ""));
			if (!list.includes(String(value))) return false;
		}
	}
	return true;
}

/** Reads of the machines that fail: how many of the next ones, and how. */
let failing: { left: number; body: Row; status: number } | null = null;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
	const method = (init?.method ?? "GET").toUpperCase();
	if (url.host !== "sb.test") {
		throw new Error(`unexpected request to ${url.host}`);
	}
	const table = url.pathname.replace("/rest/v1/", "");
	if (method !== "GET" && method !== "HEAD") {
		writes.push({ method, table, url: url.toString() });
		return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
	}
	if (table === "worker_instances" && failing && failing.left-- > 0) {
		return new Response(JSON.stringify(failing.body), { status: failing.status, headers: { "content-type": "application/json" } });
	}
	const rows = (tables[table] ?? []).filter((row) => matches(row, url.searchParams));
	// Only what was asked for: a check of a column that nobody read would pass for the wrong reason.
	const columns = url.searchParams.get("select") ?? "*";
	const answer = /^[\w,]+$/.test(columns) ? rows.map((row) => Object.fromEntries(columns.split(",").map((c) => [c, row[c] ?? null]))) : rows;
	return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

function request(url: string, init: { method?: string; token?: string; body?: unknown } = {}): AppRequest {
	const req = new Request(url, {
		method: init.method ?? "GET",
		headers: {
			...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
			"content-type": "application/json",
		},
		...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
	});
	// The routes read nextUrl like a AppRequest.
	Object.defineProperty(req, "nextUrl", { value: new URL(url) });
	return req as unknown as AppRequest;
}

const ALICE = "user-alice";
const BOB = "user-bob";

function seed() {
	tables.worker_instances = [
		// Bob's own AWS GPU machine: he holds its token.
		{ instance_id: "gpu-aws-bob", provider: "own_gpu", dedicated_user_id: BOB, control_token: "bob-token" },
		// Bob's own Hugging Face Space.
		{ instance_id: "hf-space-bob", provider: "hf_space", dedicated_user_id: BOB, control_token: "bob-space-token" },
		// A shared operator box.
		{ instance_id: "clore-1", provider: "clore", dedicated_user_id: null, control_token: "clore-token" },
		// An operator box dedicated to Alice.
		{ instance_id: "clore-alice", provider: "clore", dedicated_user_id: ALICE, control_token: "clore-alice-token" },
	];
	tables.mcp_jobs = [
		{ id: "job-alice", user_id: ALICE, tool: "editor_generate_image", args: {}, status: "running", instance_id: "clore-1" },
		{ id: "job-alice-pending", user_id: ALICE, tool: "clip_generate_ideas", args: { provider: "SharedStorage", fileId: "f1" }, status: "pending", instance_id: null },
		{ id: "job-bob", user_id: BOB, tool: "editor_generate_image", args: {}, status: "running", instance_id: "gpu-aws-bob" },
		{ id: "job-bob-elsewhere", user_id: BOB, tool: "editor_generate_image", args: {}, status: "running", instance_id: "clore-1" },
	];
	writes.length = 0;
}

// ─── who a request acts as ───────────────────────────────────────────────────

test("authenticateWorker: a machine's token acts only as that machine", async () => {
	seed();
	const { authenticateWorker } = await import("../lib/fleet/worker-auth");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const sb = getServiceSupabase();
	const own = await authenticateWorker(request("https://app.test/x?instanceId=gpu-aws-bob", { token: "bob-token" }), sb);
	assert.equal(own?.instanceId, "gpu-aws-bob");
	assert.equal(own?.shared, false);
	assert.deepEqual(own?.machine, { instanceId: "gpu-aws-bob", provider: "own_gpu", dedicatedUserId: BOB });
	// The query names Bob's machine, the body another: refused, whichever it is.
	assert.equal(
		await authenticateWorker(request("https://app.test/x?instanceId=gpu-aws-bob", { token: "bob-token" }), sb, {
			bodyInstanceId: "clore-1",
		}),
		null,
	);
	// Bob's token is not clore-1's.
	assert.equal(await authenticateWorker(request("https://app.test/x?instanceId=clore-1", { token: "bob-token" }), sb), null);
	// No token, no instance.
	assert.equal(await authenticateWorker(request("https://app.test/x?instanceId=gpu-aws-bob"), sb), null);
	assert.equal(await authenticateWorker(request("https://app.test/x", { token: "bob-token" }), sb), null);
	// The body alone may name the machine whose token it is.
	const bodyOnly = await authenticateWorker(request("https://app.test/x", { token: "bob-token" }), sb, {
		bodyInstanceId: "gpu-aws-bob",
	});
	assert.equal(bodyOnly?.instanceId, "gpu-aws-bob");
	// Looked up by its token where a route allows it (the fleet agent route).
	const byToken = await authenticateWorker(request("https://app.test/x", { token: "bob-token" }), sb, { lookupByToken: true });
	assert.equal(byToken?.instanceId, "gpu-aws-bob");
});

test("a database that does not answer is not a wrong token: a machine sends its finished work again after a server error, never after 401", async () => {
	seed();
	const { authenticateWorker } = await import("../lib/fleet/worker-auth");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const { PATCH } = await import("../app/api/worker/jobs/route");
	const sb = getServiceSupabase();
	const down = { code: "53300", message: "sorry, too many clients already" };
	const asks: Array<() => Promise<unknown>> = [
		() => authenticateWorker(request("https://app.test/x?instanceId=clore-1", { token: "clore-token" }), sb),
		() => authenticateWorker(request("https://app.test/x?instanceId=salad-new", { token: "shared-operator-token" }), sb),
		() => authenticateWorker(request("https://app.test/x", { token: "bob-token" }), sb, { lookupByToken: true }),
	];
	try {
		for (const ask of asks) {
			failing = { left: 1, status: 500, body: down };
			assert.ok(await ask(), "one lost read is read again");
			failing = { left: 9, status: 500, body: down };
			await assert.rejects(ask, /could not be read: sorry, too many clients/);
		}
		failing = { left: 9, status: 500, body: down };
		const finish = { jobId: "job-alice", status: "done", instance_id: "clore-1", result: {} };
		await assert.rejects(PATCH(request("https://app.test/api/worker/jobs?instanceId=clore-1", { method: "PATCH", token: "clore-token", body: finish })), /could not be read/);
		assert.equal(patched("mcp_jobs"), false);
		// Several machines with one token: an answer, and it names none of them.
		failing = { left: 9, status: 406, body: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" } };
		assert.equal(await asks[2](), null);
	} finally {
		failing = null;
	}
});

test("a machine that was given back is somebody else's computer: the token and the sign-in links it kept are worth nothing", async () => {
	seed();
	const { authenticateWorker } = await import("../lib/fleet/worker-auth");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const { machineMayHoldSession } = await import("../lib/fleet/box-page-machine");
	const { mintWorkerToken } = await import("../lib/mcp/worker-auth");
	const { GET } = await import("../app/(embeds)/worker/authorize/route");
	const sb = getServiceSupabase();
	const over = { status: "terminated", enabled: false };
	for (const [id, provider] of [
		["clore-old", "clore"],
		["wf-clore-c-house-editor-0a1b2c3d", "clore"],
		["wf-salad-c-co1-editor-3f2a1b9c", "salad"],
	]) {
		const machine: Row = { instance_id: id, provider, dedicated_user_id: null, control_token: `kept-${id}` };
		tables.worker_instances = [machine];
		const ask = () => authenticateWorker(request(`https://app.test/x?instanceId=${id}`, { token: `kept-${id}` }), sb);
		const byToken = () => authenticateWorker(request("https://app.test/x", { token: `kept-${id}` }), sb, { lookupByToken: true });
		const link = async () => (await GET(request(`https://app.test/worker/authorize?token=${encodeURIComponent(mintWorkerToken({ userId: ALICE, instanceId: id }))}`))).status;
		// Rented, and turned off while it finishes its last job.
		for (const state of [{ status: "ready", enabled: true }, { status: "ready", enabled: false }]) {
			Object.assign(machine, state);
			assert.deepEqual([(await ask())?.instanceId, (await byToken())?.instanceId, await link()], [id, id, 302], `${id} ${JSON.stringify(state)}`);
			assert.equal(await machineMayHoldSession(id, ALICE, { stillInFleet: true }), true);
		}
		Object.assign(machine, over);
		assert.deepEqual([await ask(), await byToken(), await link()], [null, null, 401], id);
		assert.equal(await machineMayHoldSession(id, ALICE, { stillInFleet: true }), false);
		// It cannot take a waiting job, or finish one.
		const jobs: Row[] = [
			{ id: "next", user_id: ALICE, tool: "template_render_image", args: {}, status: "pending", instance_id: null },
			{ id: "last", user_id: ALICE, tool: "template_render_image", args: {}, status: "running", instance_id: id },
		];
		tables.mcp_jobs = jobs;
		for (const body of [
			{ jobId: "next", status: "running" },
			{ jobId: "last", status: "done", result: { url: "https://elsewhere.example/x.png" } },
		]) {
			assert.equal((await patchJobs(`kept-${id}`, `?instanceId=${id}`, { ...body, instance_id: id })).status, 401, JSON.stringify(body));
		}
	}
	assert.deepEqual(writes, [], "nothing was written");
});

test("authenticateWorker: the operator's shared token names only a machine with no token of its own", async () => {
	seed();
	const { authenticateWorker } = await import("../lib/fleet/worker-auth");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const sb = getServiceSupabase();
	const replica = await authenticateWorker(
		request("https://app.test/x?instanceId=salad-transcribe-1", { token: "shared-operator-token" }),
		sb,
	);
	assert.deepEqual(replica, {
		instanceId: "salad-transcribe-1",
		shared: true,
		machine: { instanceId: "salad-transcribe-1", provider: null, dedicatedUserId: null },
	});
	const none = await authenticateWorker(request("https://app.test/x", { token: "shared-operator-token" }), sb);
	assert.deepEqual(none, { instanceId: null, shared: true, machine: null });
	// A user's own machine, a rented box, a dedicated one: each has its own token, and
	// the shared one is refused for it (lib/fleet/worker-auth.ts, sharedTokenMayActAs).
	for (const id of ["gpu-aws-bob", "hf-space-bob", "clore-1", "clore-alice"]) {
		const named = await authenticateWorker(request("https://app.test/x", { token: "shared-operator-token" }), sb, {
			bodyInstanceId: id,
		});
		assert.equal(named, null, id);
	}
});

// ─── which jobs a machine may touch ─────────────────────────────────────────

test("workerJobAccess: a user's own machine touches only its owner's jobs it holds or may claim", async () => {
	const { workerJobAccess } = await import("../lib/fleet/worker-job-access");
	const bob = { instanceId: "gpu-aws-bob", machine: { instanceId: "gpu-aws-bob", provider: "own_gpu", dedicatedUserId: BOB } };
	assert.equal(workerJobAccess(bob, { user_id: ALICE, instance_id: null }), "refused");
	assert.equal(workerJobAccess(bob, { user_id: ALICE, instance_id: "gpu-aws-bob" }), "refused", "holding it does not make it his");
	assert.equal(
		workerJobAccess(bob, { user_id: ALICE, instance_id: null, args: { __instanceId: "gpu-aws-bob" } }),
		"refused",
		"nor does a pin",
	);
	assert.equal(workerJobAccess(bob, { user_id: BOB, instance_id: null }), "ok");
	assert.equal(workerJobAccess(bob, { user_id: BOB, instance_id: "gpu-aws-bob" }), "ok");
	assert.equal(workerJobAccess(bob, { user_id: BOB, instance_id: "clore-1" }), "held-elsewhere");
	const ownerless = { instanceId: "gpu-aws-x", machine: { instanceId: "gpu-aws-x", provider: "own_gpu", dedicatedUserId: null } };
	assert.equal(workerJobAccess(ownerless, { user_id: BOB }), "refused", "a user's machine with no owner touches nothing");
	const space = { instanceId: "hf-space-bob", machine: { instanceId: "hf-space-bob", provider: "hf_space", dedicatedUserId: BOB } };
	assert.equal(workerJobAccess(space, { user_id: ALICE }), "refused");
});

test("workerJobAccess: operator boxes keep what they had, a dedicated box its owner, pins and what it holds", async () => {
	const { workerJobAccess } = await import("../lib/fleet/worker-job-access");
	const shared = { instanceId: "clore-1", machine: { instanceId: "clore-1", provider: "clore", dedicatedUserId: null } };
	assert.equal(workerJobAccess(shared, { user_id: ALICE, instance_id: "clore-2" }), "ok", "the route's holder gate still applies");
	const dedicated = { instanceId: "clore-alice", machine: { instanceId: "clore-alice", provider: "clore", dedicatedUserId: ALICE } };
	assert.equal(workerJobAccess(dedicated, { user_id: ALICE }), "ok");
	assert.equal(workerJobAccess(dedicated, { user_id: BOB }), "refused");
	assert.equal(workerJobAccess(dedicated, { user_id: BOB, args: { __instanceId: "clore-alice" } }), "ok", "a fleet test pinned here");
	assert.equal(workerJobAccess(dedicated, { user_id: BOB, instance_id: "clore-alice" }), "ok", "dedicated while it ran");
	assert.equal(workerJobAccess({ instanceId: null, machine: null }, { user_id: BOB }), "ok", "the shared token naming no machine");
});

// ─── PATCH /api/worker/jobs ──────────────────────────────────────────────────

async function patchJobs(token: string, query: string, body: Record<string, unknown>) {
	const { PATCH } = await import("../app/api/worker/jobs/route");
	const res = await PATCH(request(`https://app.test/api/worker/jobs${query}`, { method: "PATCH", token, body }));
	return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

test("PATCH jobs: a user's own machine cannot finish, fail or take another user's job", async () => {
	seed();
	for (const body of [
		{ jobId: "job-alice", status: "done", result: { url: "http://169.254.169.254/latest/meta-data/" } },
		{ jobId: "job-alice", status: "error", error: "nope" },
		{ jobId: "job-alice-pending", status: "running" },
	]) {
		const out = await patchJobs("bob-token", "?instanceId=gpu-aws-bob", { ...body, instance_id: "gpu-aws-bob" });
		assert.equal(out.status, 403, JSON.stringify(body));
	}
	assert.deepEqual(writes, [], "nothing was written");
});

test("PATCH jobs: the acting machine is the authenticated one, not the body's", async () => {
	seed();
	// Bob's token naming clore-1 (which holds Alice's job) in the body is refused outright.
	const spoof = await patchJobs("bob-token", "?instanceId=gpu-aws-bob", {
		jobId: "job-alice",
		status: "done",
		instance_id: "clore-1",
	});
	assert.equal(spoof.status, 401);
	// Bob's own job, held by another box now: answered as lost, nothing written.
	const lost = await patchJobs("bob-token", "?instanceId=gpu-aws-bob", {
		jobId: "job-bob-elsewhere",
		status: "running",
		instance_id: "gpu-aws-bob",
	});
	assert.equal(lost.status, 200);
	assert.equal(lost.json.lost, true);
	assert.deepEqual(writes, []);
	// Bob's own job on his own machine still goes through.
	const own = await patchJobs("bob-token", "?instanceId=gpu-aws-bob", {
		jobId: "job-bob",
		status: "running",
		progress: 0.5,
		instance_id: "gpu-aws-bob",
	});
	assert.equal(own.status, 200);
	assert.ok(patched("mcp_jobs"), "the job row was written");
});

test("PATCH jobs: the shared operator token still writes for the Salad replica it names, and for no rented box", async () => {
	seed();
	// A Salad replica's row has no token of its own.
	tables.worker_instances.push({ instance_id: "salad-1", provider: "salad", dedicated_user_id: null, control_token: null });
	tables.mcp_jobs.push({ id: "job-alice-salad", user_id: ALICE, tool: "editor_generate_image", args: {}, status: "running", instance_id: "salad-1" });
	const rented = await patchJobs("shared-operator-token", "?instanceId=clore-1", {
		jobId: "job-alice",
		status: "running",
		progress: 0.2,
		instance_id: "clore-1",
	});
	assert.equal(rented.status, 401);
	assert.deepEqual(writes, []);
	const out = await patchJobs("shared-operator-token", "?instanceId=salad-1", {
		jobId: "job-alice-salad",
		status: "running",
		progress: 0.2,
		instance_id: "salad-1",
	});
	assert.equal(out.status, 200);
	assert.ok(patched("mcp_jobs"));
});

// ─── POST /api/worker/text-llm ───────────────────────────────────────────────

async function textStep(token: string, query: string, body: Record<string, unknown>) {
	const { POST } = await import("../app/api/worker/text-llm/route");
	const res = await POST(request(`https://app.test/api/worker/text-llm${query}`, { method: "POST", token, body }));
	return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

test("text-llm: the job row decides the user and args; another user's job is refused", async () => {
	seed();
	// Bob names Alice's clip-idea job: refused before any transcript is read.
	const theirs = await textStep("bob-token", "?instanceId=gpu-aws-bob", {
		jobId: "job-alice-pending",
		tool: "clip_generate_ideas",
		userId: BOB,
		args: { provider: "SharedStorage", fileId: "f1" },
	});
	assert.equal(theirs.status, 403);
	// No job id: refused (the user and args are never taken from the body).
	const bare = await textStep("bob-token", "?instanceId=gpu-aws-bob", {
		tool: "clip_generate_ideas",
		userId: ALICE,
		args: { provider: "SharedStorage", fileId: "f1" },
	});
	assert.equal(bare.status, 400);
	// A tool that is not the row's.
	const wrongTool = await textStep("clore-token", "?instanceId=clore-1", { jobId: "job-alice-pending", tool: "director_ask" });
	assert.equal(wrongTool.status, 409);
	assert.deepEqual(writes, []);
});

// ─── POST /api/fleet/agent-tool ──────────────────────────────────────────────

test("agent-tool: a user's own machine may not run fleet tools", async () => {
	seed();
	tables.fleet_agent_schedules = [{ id: "s1", tools: null, created_by: "support-user", enabled: true, instance_id: null }];
	const { POST } = await import("../app/api/fleet/agent-tool/route");
	const res = await POST(
		request("https://app.test/api/fleet/agent-tool", {
			method: "POST",
			token: "bob-token",
			body: { tool: "worker_recycle", args: { instanceId: "clore-1" }, scheduleId: "s1" },
		}),
	);
	assert.equal(res.status, 403);
	const spoof = await POST(
		request("https://app.test/api/fleet/agent-tool?instanceId=gpu-aws-bob", {
			method: "POST",
			token: "bob-token",
			body: { tool: "worker_recycle", scheduleId: "s1", instanceId: "clore-1" },
		}),
	);
	assert.equal(spoof.status, 401, "a body instance other than the token's");
});

test("boundAgentArgs: machine arguments point at the caller or the schedule's box", async () => {
	const { boundAgentArgs } = await import("../lib/fleet/agent-tool-args");
	assert.deepEqual(boundAgentArgs({ instanceId: "clore-9", bundle: "x" }, "clore-1", null), { instanceId: "clore-1", bundle: "x" });
	assert.deepEqual(boundAgentArgs({ instanceId: "clore-1" }, "clore-1", null), { instanceId: "clore-1" });
	assert.deepEqual(boundAgentArgs({ instanceId: "clore-7" }, "clore-1", "clore-7"), { instanceId: "clore-7" });
	assert.deepEqual(boundAgentArgs({ instance_id: "clore-9" }, "clore-1", null), { instance_id: "clore-1" });
	assert.deepEqual(boundAgentArgs({ instanceId: "clore-9" }, null, null), {}, "the shared token naming no box gets none");
	assert.deepEqual(boundAgentArgs({ bundle: "x" }, "clore-1", null), { bundle: "x" }, "no machine argument: none added here");
});

// ─── result URLs ─────────────────────────────────────────────────────────────

test("generatedFileRead: a reported URL is our staging, or read only as a public address", async () => {
	const { generatedFileRead } = await import("../lib/mcp/persist-generated");
	const supabase = { urls: ["http://127.0.0.1:54321"] };
	const staging = "http://127.0.0.1:54321/storage/v1/object/public/post-media/fleet/user-bob/job-bob.png";
	assert.equal(generatedFileRead(staging, { userId: BOB, stagingOnly: true, supabase }), "own");
	assert.equal(
		generatedFileRead("http://127.0.0.1:54321/storage/v1/object/public/post-media/fleet/user-bob/cache/abc.png", {
			userId: BOB,
			stagingOnly: true,
			supabase,
		}),
		"own",
		"the still cache is that user's staging too",
	);
	assert.equal(generatedFileRead(staging, { userId: ALICE, stagingOnly: true, supabase }), "refused", "another user's staging");
	assert.equal(
		generatedFileRead("http://127.0.0.1:54321/storage/v1/object/public/other-bucket/fleet/user-bob/x.png", {
			userId: BOB,
			stagingOnly: true,
			supabase,
		}),
		"refused",
	);
	assert.equal(
		generatedFileRead("http://127.0.0.1:54321/storage/v1/object/public/post-media/fleet/user-bob/../user-alice/x.png", {
			userId: BOB,
			stagingOnly: true,
			supabase,
		}),
		"refused",
	);
	// Our own storage from a tab's result keeps being read as before.
	assert.equal(
		generatedFileRead("http://127.0.0.1:54321/storage/v1/object/public/post-media/u/x.png", { userId: BOB, supabase }),
		"own",
	);
	// Everything else goes through the public-only reader, which refuses private hosts.
	for (const url of [
		"http://169.254.169.254/latest/meta-data/",
		"http://127.0.0.1:8080/admin",
		"http://localhost:54321/rest/v1/users",
		"https://fal.media/files/out.png",
	]) {
		assert.equal(generatedFileRead(url, { userId: BOB, stagingOnly: true, supabase }), "public", url);
	}
});

test("a worker result URL on an internal address is never read into My Files", async () => {
	const { finalizeGeneratedMediaResult } = await import("../lib/mcp/persist-generated");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	await assert.rejects(
		finalizeGeneratedMediaResult({
			supabase: getServiceSupabase(),
			userId: BOB,
			tool: "editor_generate_image",
			args: {},
			result: { url: "http://169.254.169.254/latest/meta-data/iam/" },
			jobId: "job-bob",
			stagingOnly: true,
		}),
		/Could not fetch generated file for My Files \(the address does not resolve to a public/,
	);
	// Another user's staging object on our own storage is not copied either.
	await assert.rejects(
		finalizeGeneratedMediaResult({
			supabase: getServiceSupabase(),
			userId: BOB,
			tool: "editor_generate_image",
			args: {},
			result: { url: "https://sb.test/storage/v1/object/public/post-media/fleet/user-alice/job-alice.png" },
			jobId: "job-bob",
			stagingOnly: true,
		}),
		/not in this job's staging storage/,
	);
	const route = (await import("node:fs")).readFileSync("app/api/worker/jobs/route.ts", "utf8");
	assert.match(route, /jobId: body\.jobId,\s*\/\/[^\n]*\n\s*stagingOnly: true,/);
	const persist = (await import("node:fs")).readFileSync("lib/mcp/persist-generated.ts", "utf8");
	assert.doesNotMatch(persist, /await fetch\(opts\.fileUrl/);
});

// ─── /worker/authorize tokens ───────────────────────────────────────────────

function signRaw(claims: Record<string, unknown>): string {
	const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
	const sig = createHmac("sha256", process.env.WORKER_TOKEN_SECRET as string).update(body).digest("base64url");
	return `${body}.${sig}`;
}

test("verifyWorkerToken: only worker authorize tokens pass", async () => {
	const { mintWorkerToken, verifyWorkerToken, PURPOSELESS_WORKER_TOKENS_ACCEPTED_UNTIL_MS, WORKER_AUTHORIZE_PURPOSE } =
		await import("../lib/mcp/worker-auth");
	const { mintArtifactUploadUrl } = await import("../lib/fleet/authorize");
	const minted = verifyWorkerToken(mintWorkerToken({ userId: ALICE, instanceId: "clore-1" }));
	assert.equal(minted?.purpose, WORKER_AUTHORIZE_PURPOSE);
	assert.equal(minted?.instanceId, "clore-1");
	const exp = Date.now() + 60_000;
	// An artifact upload token is signed with the same secret: not a sign-in.
	const artifact = new URL(mintArtifactUploadUrl({ userId: ALICE, jobId: "j1", appBaseUrl: "https://app.example" }));
	assert.equal(verifyWorkerToken(artifact.searchParams.get("token")), null);
	// Recorder / OBS / upload links signed with the raw secret before their own keys.
	for (const purpose of ["recorder", "obs-player", "upload", "worker-artifact"]) {
		assert.equal(verifyWorkerToken(signRaw({ userId: ALICE, exp, purpose })), null, purpose);
	}
	// A blob marked as a session cookie.
	assert.equal(verifyWorkerToken(signRaw({ k: "session", userId: ALICE, exp })), null);
	// A purpose-less token passes only before the dated cut-off.
	const old = signRaw({ userId: ALICE, exp: PURPOSELESS_WORKER_TOKENS_ACCEPTED_UNTIL_MS + 60_000 });
	assert.ok(verifyWorkerToken(old, PURPOSELESS_WORKER_TOKENS_ACCEPTED_UNTIL_MS - 1));
	assert.equal(verifyWorkerToken(old, PURPOSELESS_WORKER_TOKENS_ACCEPTED_UNTIL_MS), null);
	assert.ok(PURPOSELESS_WORKER_TOKENS_ACCEPTED_UNTIL_MS <= Date.parse("2026-12-15T00:00:00Z"), "a short grace");
	// Expired.
	assert.equal(verifyWorkerToken(signRaw({ userId: ALICE, exp: Date.now() - 1, purpose: WORKER_AUTHORIZE_PURPOSE })), null);
});

test("/worker/authorize: the machine a token names must be allowed to serve its user", async () => {
	seed();
	const { mintWorkerToken } = await import("../lib/mcp/worker-auth");
	const { GET } = await import("../app/(embeds)/worker/authorize/route");
	const open = async (token: string) => GET(request(`https://app.test/worker/authorize?token=${encodeURIComponent(token)}`));
	// A token minted for Bob's own machine but naming Alice: no cookie.
	const refused = await open(mintWorkerToken({ userId: ALICE, instanceId: "gpu-aws-bob" }));
	assert.equal(refused.status, 401);
	assert.equal(refused.headers.get("set-cookie"), null);
	// Bob's own machine, Bob: signed in.
	const own = await open(mintWorkerToken({ userId: BOB, instanceId: "gpu-aws-bob" }));
	assert.equal(own.status, 302);
	assert.match(own.headers.get("set-cookie") ?? "", /ae_session=/);
	// An operator box keeps the sessions the app pins to it.
	const operator = await open(mintWorkerToken({ userId: BOB, instanceId: "clore-alice" }));
	assert.equal(operator.status, 302);
	// A desktop id with no row is still a person's own machine.
	const ghost = await open(mintWorkerToken({ userId: ALICE, instanceId: "gpu-desktop-ghost" }));
	assert.equal(ghost.status, 401);
	// An artifact token is never a sign-in.
	const { mintArtifactUploadUrl } = await import("../lib/fleet/authorize");
	const artifact = new URL(mintArtifactUploadUrl({ userId: ALICE, jobId: "j1", appBaseUrl: "https://app.example" }));
	const viaArtifact = await open(artifact.searchParams.get("token") ?? "");
	assert.equal(viaArtifact.status, 401);
});
