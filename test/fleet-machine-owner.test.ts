/**
 * A machine dedicated to someone only ever sees that person's work
 * (lib/fleet/machine-owner.ts). A user-owned machine (own GPU, desktop app,
 * RunPod, Space, Modal) holds its own control token: it cannot change what it
 * is through the heartbeat, and is never handed another user's jobs, editor
 * sessions (whose authorize URL signs that user in) or orphaned transcripts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { AppRequest } from "@/src/web/http";
import { userFilterFor } from "../lib/fleet/claim-v2";
import {
	filterForMachine,
	heartbeatIdentityColumns,
	isUserOwnedMachine,
	machineMayServeUser,
} from "../lib/fleet/machine-owner";
import { assignForInstance } from "../lib/fleet/scheduler";
import type { MachineView, PendingJob } from "../lib/fleet/types";
import { writeWorkerHeartbeat } from "../lib/fleet/worker-heartbeat";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "clore",
		providerServerId: "120877",
		status: "ready",
		enabled: true,
		controlUrl: null,
		controlToken: "t",
		maxContexts: 1,
		gpuMode: "idle",
		contexts: 0,
		lastSeenAt: Date.now(),
		priceUsdPerHour: 0.4,
		gpuModel: "RTX 3090",
		gpuArch: "ampere",
		gpuCount: 1,
		vramGb: 24,
		cpuCores: 8,
		cpuModel: null,
		countryCode: "US",
		features: {},
		expireAt: null,
		retireAt: null,
		commissionedAt: Date.now(),
		commissionSeconds: 1200,
		spot: false,
		imageTag: null,
		appVersion: null,
		notes: null,
		...partial,
	};
}

const awsGpu = { instanceId: "gpu-aws-alice-box", provider: "own_gpu", dedicatedUserId: "alice" };
const desktop = { instanceId: "gpu-desktop-alice-mac", provider: "own_gpu", dedicatedUserId: "alice" };
const runpod = { instanceId: "runpod-alice", provider: "runpod", dedicatedUserId: "alice" };
const space = { instanceId: "hfspace-alice", provider: "hf_space", dedicatedUserId: "alice" };
const operatorDedicated = { instanceId: "clore-77", provider: "clore", dedicatedUserId: "alice" };
const shared = { instanceId: "clore-88", provider: "clore", dedicatedUserId: null };

// ─── Who may be served ──────────────────────────────────────────────────────

test("user-owned machines are told apart from operator boxes", () => {
	for (const m of [awsGpu, desktop, runpod, space, { instanceId: "modal-alice", provider: "modal" }]) {
		assert.equal(isUserOwnedMachine(m), true, m.instanceId);
	}
	// The id alone marks an own GPU row, whatever the provider column says.
	assert.equal(isUserOwnedMachine({ instanceId: "gpu-aws-x-y", provider: "salad" }), true);
	for (const m of [operatorDedicated, shared, { instanceId: "salad-transcribe-1", provider: "salad" }]) {
		assert.equal(isUserOwnedMachine(m), false, m.instanceId);
	}
});

test("a user-owned machine serves its owner only, pinned or not; with no owner, nobody", () => {
	for (const m of [awsGpu, desktop, runpod, space]) {
		assert.equal(machineMayServeUser(m, "alice"), true);
		assert.equal(machineMayServeUser(m, "bob"), false);
		assert.equal(machineMayServeUser(m, "bob", { pinnedHere: true }), false, "a pin never opens a user's machine to others");
		assert.equal(machineMayServeUser(m, ""), false);
	}
	assert.equal(machineMayServeUser({ ...runpod, dedicatedUserId: null }, "alice"), false);
	assert.equal(machineMayServeUser({ ...awsGpu, dedicatedUserId: "" }, ""), false);
});

test("an operator box dedicated to someone serves them and jobs pinned to it; a shared box anyone", () => {
	assert.equal(machineMayServeUser(operatorDedicated, "alice"), true);
	assert.equal(machineMayServeUser(operatorDedicated, "bob"), false);
	assert.equal(machineMayServeUser(operatorDedicated, "support", { pinnedHere: true }), true);
	assert.equal(machineMayServeUser(shared, "bob"), true);
	assert.equal(machineMayServeUser(shared, "alice"), true);
});

// ─── (b) Editor sessions ────────────────────────────────────────────────────

test("editor sessions of user B are not offered to a machine dedicated to user A; A's are", () => {
	const sessions = [
		{ userId: "alice", sessionId: "s-a", authorizeUrl: "https://x/worker/authorize?token=a" },
		{ userId: "bob", sessionId: "s-b", authorizeUrl: "https://x/worker/authorize?token=b" },
	];
	for (const m of [awsGpu, desktop, runpod, space, operatorDedicated]) {
		assert.deepEqual(
			filterForMachine(m, sessions).map((s) => s.sessionId),
			["s-a"],
			`${m.instanceId} gets only its owner's session`,
		);
	}
	assert.deepEqual(
		filterForMachine(shared, sessions).map((s) => s.sessionId),
		["s-a", "s-b"],
		"a shared fleet box still gets every session",
	);
});

test("the pending route checks the owner before it mints a session's authorize URL, and filters every list it returns", () => {
	const route = read("app/api/worker/pending/route.ts");
	const fn = route.slice(route.indexOf("async function workerEditorSessions"), route.indexOf("async function takePrefetchRequests"));
	const check = fn.indexOf("machineMayServeUser(opts.owner");
	const mint = fn.indexOf("mintAuthorizeUrl(");
	assert.ok(check > 0 && mint > check, "ownership is checked before the URL is signed");
	assert.match(route, /owner: machine,/);
	assert.match(route, /gateFleetUsers\(editorSessionsAll, machine\)\)\.filter\(\(s\) =>\s*mayServe\(/);
	assert.match(route, /assigned\.users\.filter\(\(u\) => mayServe\(/);
	assert.match(route, /assigned\.backgroundUsers\.filter\(\(u\) => mayServe\(/);
	assert.match(route, /filterForMachine\(machine, assigned\.comfyJobs\)/);
	assert.match(route, /filterForMachine\(machine, assigned\.transcribeJobs\)/);
	// The row's own owner and provider, never the shared-box fallback's.
	assert.match(route, /provider: \(imageRow\?\.provider as string \| null\) \?\? null,\s*dedicatedUserId: \(imageRow\?\.dedicated_user_id as string \| null\) \?\? null,/);
	assert.match(route, /dedicatedUserId: owner\.dedicatedUserId \?\? null/);
	// A user's machine reads only its owner's rows.
	assert.match(route, /ownRows\(rawJobs \?\? \[\]\)/);
	assert.match(route, /ownRows\(await failedJobsToRunAgain\(supabase, now\)\)/);
	assert.match(route, /ownRows\(runningTranscribeRaw \?\? \[\]\)/);
});

test("the scheduler hands a user's machine only its owner's jobs, pins included", () => {
	const now = Date.now();
	const gpu = machine({
		instanceId: "gpu-aws-alice-box",
		provider: "own_gpu",
		imageTag: "own-gpu",
		dedicatedUserId: "alice",
		gpuMode: "comfy",
		lastSeenAt: now,
	});
	const jobs: PendingJob[] = [
		{ id: "a1", userId: "alice", tool: "editor_generate_image", args: {}, createdAt: now },
		{ id: "b1", userId: "bob", tool: "editor_generate_image", args: {}, createdAt: now },
		{ id: "b2", userId: "bob", tool: "editor_generate_image", args: { __instanceId: gpu.instanceId }, createdAt: now },
	];
	const out = assignForInstance({
		instanceId: gpu.instanceId,
		machine: gpu,
		machines: [gpu],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	const users = new Set([...out.comfyJobs.map((j) => j.userId), ...out.users.map((u) => u.userId)]);
	assert.ok(!users.has("bob"), "nothing of bob's, not even a job pinned to alice's machine");
	assert.ok(out.comfyJobs.some((j) => j.jobId === "a1"), "alice's own image job still runs there");
});

// ─── (c) Orphaned transcripts and the transcribe queue ──────────────────────

function transcribeOrphan(userId: string, id: string, now: number): PendingJob {
	return {
		id,
		userId,
		tool: "project_transcribe",
		args: { __background: true, __workerOnly: true, __adoptFrom: "salad-transcribe-old", url: "https://example.com/a.mp4" },
		createdAt: now - 10 * 60_000,
	};
}

test("a user's machine reporting a transcribe tag adopts no one else's orphaned transcript", () => {
	const now = Date.now();
	// A row changed before the heartbeat rule, still carrying a transcribe tag.
	for (const base of [awsGpu, runpod]) {
		const box = machine({ ...base, provider: base.provider as MachineView["provider"], imageTag: "transcribe", lastSeenAt: now });
		const run = (orphans: PendingJob[], interactive: PendingJob[] = []) =>
			assignForInstance({
				instanceId: box.instanceId,
				machine: box,
				machines: [box],
				occupancy: [],
				interactiveJobs: interactive,
				backgroundJobs: [],
				orphanTranscribeJobs: orphans,
				now,
				quantumJobs: 1,
				quantumSec: 0,
			});
		assert.equal(run([transcribeOrphan("bob", "ob", now)]).transcribeJobs.length, 0, `${base.instanceId}: bob's orphan stays off`);
		assert.deepEqual(
			run([transcribeOrphan("bob", "ob", now), transcribeOrphan("alice", "oa", now)]).transcribeJobs.map((j) => j.jobId),
			["oa"],
			`${base.instanceId}: alice's own orphan is still adopted`,
		);
		const pendingBob: PendingJob = { id: "pb", userId: "bob", tool: "project_transcribe", args: {}, createdAt: now };
		assert.equal(run([], [pendingBob]).transcribeJobs.length, 0, `${base.instanceId}: bob's pending transcript stays off`);
	}
});

test("a shared transcribe replica still adopts anyone's orphan", () => {
	const now = Date.now();
	const replica = machine({ instanceId: "salad-transcribe-new", provider: "salad", imageTag: "transcribe", lastSeenAt: now });
	const out = assignForInstance({
		instanceId: replica.instanceId,
		machine: replica,
		machines: [replica],
		occupancy: [],
		interactiveJobs: [],
		backgroundJobs: [],
		orphanTranscribeJobs: [transcribeOrphan("bob", "ob", now)],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(out.transcribeJobs[0]?.jobId, "ob");
});

test("the claim RPC filter keeps a user's machine to its owner whatever its tag", () => {
	const now = Date.now();
	const cases: Array<[Partial<MachineView>, string]> = [
		[{ instanceId: "runpod-alice", provider: "runpod", dedicatedUserId: "alice", imageTag: "transcribe" }, "alice"],
		[{ instanceId: "gpu-aws-alice-box", provider: "own_gpu", dedicatedUserId: "alice", imageTag: "transcribe" }, "alice"],
		[{ instanceId: "gpu-desktop-x", provider: "own_gpu", dedicatedUserId: null }, ""],
	];
	for (const [partial, userId] of cases) {
		const m = machine({ ...partial, lastSeenAt: now });
		assert.deepEqual(userFilterFor(m, [m], now), { userId, skipUserIds: null }, String(partial.instanceId));
	}
	// A shared transcribe replica is left to the per-job rules, as before.
	const replica = machine({ instanceId: "salad-transcribe-1", provider: "salad", imageTag: "transcribe", lastSeenAt: now });
	assert.deepEqual(userFilterFor(replica, [replica], now), { userId: null, skipUserIds: null });
});

// ─── (a) The heartbeat cannot change what a user's machine is ──────────────

test("heartbeat identity: an AWS GPU or desktop row keeps tag own-gpu and no family", () => {
	for (const base of [awsGpu, desktop]) {
		const existing = { ...base, imageTag: "own-gpu", imageFamily: null };
		for (const reported of [
			{ imageTag: "browser-editor-sha-1", family: "browser-editor" as const },
			{ imageTag: "transcribe-sha-1", family: "transcribe" as const },
			{ imageTag: "browser-editor-vision", family: "vision" as const },
			{ imageTag: "own-gpu", family: null },
		]) {
			const out = heartbeatIdentityColumns(existing, reported);
			assert.deepEqual(out.columns, {}, `${base.instanceId} ${reported.imageTag}`);
			assert.equal(out.family, null);
			assert.equal(out.tag, null);
		}
		// A row already changed is put back.
		const healed = heartbeatIdentityColumns({ ...base, imageTag: "transcribe", imageFamily: "browser-editor" }, { imageTag: null, family: null });
		assert.deepEqual(healed.columns, { image_family: null, image_tag: "own-gpu" });
	}
});

test("heartbeat identity: an own cloud row stays browser-editor; a tag from that family is kept as a label", () => {
	const existing = { ...runpod, imageTag: null, imageFamily: "browser-editor" };
	assert.deepEqual(heartbeatIdentityColumns(existing, { imageTag: "transcribe", family: "transcribe" }).columns, {});
	assert.deepEqual(heartbeatIdentityColumns(existing, { imageTag: "browser-editor-vision-sha-2", family: "vision" }).columns, {});
	const ok = heartbeatIdentityColumns(existing, { imageTag: "browser-editor-sha-abc", family: "browser-editor" });
	assert.deepEqual(ok.columns, { image_tag: "browser-editor-sha-abc" });
	assert.equal(ok.family, "browser-editor");
	const healed = heartbeatIdentityColumns({ ...runpod, imageTag: "transcribe", imageFamily: "vision" }, { imageTag: null, family: null });
	assert.deepEqual(healed.columns, { image_family: "browser-editor", image_tag: null });
});

test("heartbeat identity: a fleet box reports its tag and family as before", () => {
	const out = heartbeatIdentityColumns(
		{ instanceId: "salad-be-1", provider: "salad", imageTag: "browser-editor", imageFamily: "browser-editor" },
		{ imageTag: "transcribe-sha-9", family: "transcribe" },
	);
	assert.deepEqual(out.columns, { image_tag: "transcribe-sha-9", image_family: "transcribe" });
	assert.deepEqual(heartbeatIdentityColumns({ instanceId: "c", provider: "clore" }, { imageTag: null, family: null }).columns, {});
});

/** Just enough of the Supabase client for writeWorkerHeartbeat: records every write. */
function fakeSupabase(row: Record<string, unknown>) {
	const writes: Array<{ table: string; op: string; payload: unknown }> = [];
	const builder = (table: string) => {
		const q: Record<string, unknown> = {};
		const self = () => q;
		Object.assign(q, {
			select: self,
			eq: self,
			neq: self,
			not: self,
			in: self,
			maybeSingle: async () => ({ data: table === "worker_instances" ? row : null, error: null }),
			// biome-ignore lint/suspicious/noThenProperty: awaited like Supabase's own query builder
			then: (resolve: (v: unknown) => void) => resolve({ data: [], error: null }),
			update: (payload: unknown) => {
				writes.push({ table, op: "update", payload });
				return q;
			},
			upsert: (payload: unknown) => {
				writes.push({ table, op: "upsert", payload });
				return q;
			},
			delete: () => {
				writes.push({ table, op: "delete", payload: null });
				return q;
			},
		});
		return q;
	};
	return { client: { from: builder } as never, writes };
}

function beat(query: string): AppRequest {
	return { nextUrl: new URL(`https://app.example/api/worker/heartbeat?${query}`) } as unknown as AppRequest;
}

const rowUpdate = (writes: Array<{ table: string; op: string; payload: unknown }>) =>
	writes.find((w) => w.table === "worker_instances" && w.op === "update")?.payload as Record<string, unknown> | undefined;

test("writeWorkerHeartbeat: an own GPU machine declaring itself a browser-editor or transcribe box changes nothing", async () => {
	for (const q of [
		"family=browser-editor&imageTag=browser-editor-sha-1",
		"family=transcribe&imageTag=transcribe-sha-1",
		"family=vision&imageTag=browser-editor-vision",
	]) {
		const { client, writes } = fakeSupabase({
			status: "ready",
			image_tag: "own-gpu",
			image_family: null,
			provider: "own_gpu",
			notes: null,
			enabled: true,
			last_seen_at: "1970-01-01T00:00:00Z",
		});
		await writeWorkerHeartbeat(client, beat(`instanceId=gpu-aws-alice-box&gpuMode=comfy&${q}`));
		const update = rowUpdate(writes);
		assert.ok(update, "the beat is still written (last seen, gpu mode)");
		assert.equal(update.gpu_mode, "comfy");
		assert.ok(!("image_family" in update), `${q}: family unchanged`);
		assert.ok(!("image_tag" in update), `${q}: tag unchanged`);
	}
});

test("writeWorkerHeartbeat: an own cloud box cannot become a transcribe or vision box", async () => {
	const { client, writes } = fakeSupabase({
		status: "ready",
		image_tag: "browser-editor-sha-1",
		image_family: "browser-editor",
		provider: "runpod",
		notes: null,
		enabled: true,
		last_seen_at: "1970-01-01T00:00:00Z",
	});
	await writeWorkerHeartbeat(client, beat("instanceId=runpod-alice&family=transcribe&imageTag=transcribe-sha-1"));
	const update = rowUpdate(writes);
	assert.ok(update);
	assert.ok(!("image_family" in update));
	assert.ok(!("image_tag" in update));
});

test("writeWorkerHeartbeat: a report that was under way when its machine was given back does not bring it back", async () => {
	/** What is written for this report, and whether only over a row that has not ended meanwhile. */
	const report = async (instanceId: string, row: Record<string, unknown>) => {
		const { client, writes } = fakeSupabase({ image_family: "browser-editor", notes: null, ...row });
		const kept: string[] = [];
		const from = (client as { from: (table: string) => Record<string, unknown> }).from;
		const watched = { from: (table: string) => {
			const q = from(table);
			return Object.assign(q, { neq: (column: string, value: string) => (kept.push(`${table}.${column} is not ${value}`), q) });
		} } as never;
		await writeWorkerHeartbeat(watched, beat(`instanceId=${instanceId}&gpuMode=chrome&contexts=1`));
		return { row: rowUpdate(writes), wrote: writes.length, kept };
	};
	const over = { status: "terminated", enabled: false };
	for (const [id, provider] of [["clore-1", "clore"], ["wf-clore-c-house-editor-0a1b2c3d", "clore"], ["wf-salad-c-co1-editor-3f2a1b9c", "salad"]]) {
		assert.equal((await report(id, { provider, ...over })).wrote, 0, id);
		// Read just before it ended: the row says so by the time this is written.
		const first = await report(id, { provider, status: "provisioning", enabled: true });
		assert.equal(first.row?.status, "ready");
		assert.deepEqual(first.kept, ["worker_instances.status is not terminated"], id);
		assert.deepEqual((await report(id, { provider, status: "ready", enabled: true })).kept, [], "no status, so nothing to keep");
	}
	// A replica of this site's own SaladCloud groups keeps its row over a restart.
	const back = await report("salad-be-1", { provider: "salad", ...over, notes: "buried stale salad" });
	assert.deepEqual([back.row?.status, back.row?.enabled, back.kept], ["ready", true, []]);
});

test("writeWorkerHeartbeat: a fleet box still reports its family and tag", async () => {
	const { client, writes } = fakeSupabase({
		status: "ready",
		image_tag: "browser-editor-sha-1",
		image_family: "browser-editor",
		provider: "clore",
		notes: null,
		enabled: true,
		last_seen_at: "1970-01-01T00:00:00Z",
	});
	await writeWorkerHeartbeat(client, beat("instanceId=clore-1&family=vision&imageTag=browser-editor-vision-sha-2"));
	const update = rowUpdate(writes);
	assert.equal(update?.image_family, "vision");
	assert.equal(update?.image_tag, "browser-editor-vision-sha-2");
});
