/**
 * The v2 claim wrapper (lib/fleet/claim-v2.ts) and its flag and reply-field
 * helpers (lib/fleet/claim-v2-flags.ts), routing design §3.3 / T9, with a
 * fake `rpc()` and fake reads. The SQL itself is proven against PostgreSQL
 * separately (claim_mcp_jobs_v2 in PGlite) and its text is checked by
 * test/claim-rpc-migration.test.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	CLAIM_V2_CLORE_MAX_WAIT_MS,
	CLAIM_V2_MAX_WAIT_MS,
	CLAIM_V2_PREREQUISITE_HOLD_MS,
	type ClaimMetrics,
	type ClaimRpcRow,
	type ClaimV2Deps,
	claimJobsV2,
	claimLanesFor,
	claimPeekSize,
	claimWaitCapMs,
	graceSpecFor,
	onClaimMetrics,
	parseClaimV2Body,
	type RefusedJob,
} from "../lib/fleet/claim-v2";
import {
	claimV2Configured,
	claimV2Enabled,
	claimV2ReplyFor,
	claimV2ReplyForInstance,
	machineLoopLanes,
	pageClaimsLane,
} from "../lib/fleet/claim-v2-flags";
import type { MachineView, PendingJob } from "../lib/fleet/types";
import {
	BOX_GRACE_MS,
	graceMsFor,
	LANE_TOOLS,
	type Lane,
	LANES,
	lanesForRunner,
	laneForTool,
	laneLeaseMs,
	pageClaims,
	RUNNER_KINDS,
	type RunnerKind,
	runnerKindsFor,
	TAB_OFFER_GRACE_MS,
	TRANSCRIBE_LEASE_MS,
} from "../lib/mcp/job-lanes";
import { isBlockedByDependency, type JobQueueItem, jobQueueItemFromRow } from "../lib/mcp/job-queue";

const T0 = Date.parse("2026-11-08T12:00:00.000Z");

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "salad",
		status: "ready",
		enabled: true,
		controlUrl: null,
		controlToken: null,
		maxContexts: 1,
		gpuMode: "idle",
		contexts: 0,
		lastSeenAt: T0,
		priceUsdPerHour: null,
		gpuModel: "RTX 3090",
		gpuArch: "ampere",
		gpuCount: 1,
		vramGb: 24,
		cpuCores: 8,
		cpuModel: null,
		countryCode: null,
		features: {},
		expireAt: null,
		retireAt: null,
		commissionedAt: T0,
		commissionSeconds: 1200,
		spot: false,
		imageTag: null,
		appVersion: null,
		notes: null,
		...partial,
	};
}

const COMFY_WEIGHTS = {
	comfy_install: "pass",
	comfy_txt2img: "pass",
	comfy_image_edit: "pass",
	comfy_i2v: "pass",
	comfy_talking_scene: "pass",
} as const;

const transcribeBox = (over: Partial<MachineView> = {}) =>
	machine({
		instanceId: "salad-transcribe-1",
		imageFamily: "transcribe",
		imageTag: "transcribe-sha-1",
		features: { stt_whisper: "pass" },
		...over,
	});
// The vision server always heartbeats gpu_mode "llm" (workers/vision/src/server.mjs).
const visionBox = (over: Partial<MachineView> = {}) =>
	machine({
		instanceId: "salad-vision-1",
		imageFamily: "vision",
		imageTag: "vision-sha-abc1234",
		gpuMode: "llm",
		features: { llm_qwen38_vision: "pass", vision_index: "pass", face_compare: "pass", speakers: "pass" },
		...over,
	});
const comfyBox = (over: Partial<MachineView> = {}) =>
	machine({
		instanceId: "clore-france",
		provider: "clore",
		providerServerId: "118024",
		imageFamily: "ai-image-video",
		imageTag: "ai-image-video",
		features: { ...COMFY_WEIGHTS },
		...over,
	});
const editorBox = (over: Partial<MachineView> = {}) =>
	machine({
		instanceId: "clore-editor",
		provider: "clore",
		providerServerId: "80994",
		imageFamily: "browser-editor",
		imageTag: "browser-editor-sha-1",
		llmTier: "qwen9b",
		features: { llm_qwen9b: "pass", webgpu_adapter: "pass", stt_whisper: "pass" },
		...over,
	});

const ENV = {
	JOB_CLAIM_V2_FAMILIES: "transcribe, vision ai-image-video,browser-editor",
	PUBLIC_SUPABASE_URL: "https://proj.supabase.co",
	PUBLIC_SUPABASE_ANON_KEY: "anon-key",
	WORKER_APP_BASE_URL: "https://app.example",
};

// ─── A fake claim_mcp_jobs_v2 ───────────────────────────────────────────────

interface Row {
	id: string;
	user_id: string;
	tool: string;
	args: Record<string, unknown>;
	lane: Lane;
	status: "pending" | "running" | "paused" | "done" | "error";
	created_at: string;
	updated_at: string;
	queue_position: number | null;
	instance_id: string | null;
	lease_epoch: number;
	not_before: number | null;
	result: unknown;
}

function row(id: string, tool: string, args: Record<string, unknown>, over: Partial<Row> = {}): Row {
	const lane = laneForTool(tool, args);
	assert.ok(lane, `no lane for ${tool}`);
	return {
		id,
		user_id: "u1",
		tool,
		args,
		lane,
		status: "pending",
		created_at: new Date(T0 - 5 * 60_000).toISOString(),
		updated_at: new Date(T0 - 5 * 60_000).toISOString(),
		queue_position: null,
		instance_id: null,
		lease_epoch: 0,
		not_before: null,
		result: null,
		...over,
	};
}

interface Call {
	fn: string;
	params: Record<string, unknown>;
}

/**
 * Lanes, exclusions, ids and the limit, as the RPC applies them; grace, pins
 * and the fair order are the SQL's and are not modelled here (the peek
 * returns rows in insertion order).
 */
function fakeDb(rows: Row[], hooks: { afterClaim?: () => void; rpcError?: string } = {}) {
	const calls: Call[] = [];
	const out = (r: Row, adopted: boolean, prev: string, from: string | null): ClaimRpcRow => ({
		job_id: r.id,
		user_id: r.user_id,
		tool: r.tool,
		args: structuredClone(r.args),
		lane: r.lane,
		priority: 30,
		prev_status: prev,
		created_at: r.created_at,
		updated_at: r.updated_at,
		queue_position: r.queue_position,
		adopted,
		adopted_from: from,
		lease_epoch: r.lease_epoch,
		lease_until: null,
		progress: null,
		result: adopted ? r.result : null,
	});
	const rpc: ClaimV2Deps["rpc"] = async (fn, params) => {
		calls.push({ fn, params: structuredClone(params) });
		if (hooks.rpcError) return { data: null, error: { message: hooks.rpcError } };
		if (fn === "claim_mcp_jobs_v2") {
			const lanes = params.p_lanes as string[];
			const exclude = new Set((params.p_exclude_ids as string[] | null) ?? []);
			const ids = (params.p_job_ids as string[] | null | undefined) ?? null;
			const open = (r: Row) => r.status === "pending" || (params.p_adopt === true && r.status === "running");
			if (params.p_peek === true) {
				const picked = rows
					.filter((r) => lanes.includes(r.lane) && !exclude.has(r.id) && open(r))
					.slice(0, claimPeekSize(params.p_limit as number));
				return {
					data: picked.map((r) => out(r, r.status === "running", r.status, r.status === "running" ? r.instance_id : null)),
					error: null,
				};
			}
			const claimed: ClaimRpcRow[] = [];
			for (const id of ids ?? []) {
				if (claimed.length >= (params.p_limit as number)) break;
				const r = rows.find((x) => x.id === id);
				if (!r || !lanes.includes(r.lane) || !open(r)) continue;
				const prev = r.status;
				const from = r.status === "running" ? r.instance_id : null;
				r.status = "running";
				r.instance_id = params.p_instance_id as string;
				r.lease_epoch += 1;
				claimed.push(out(r, prev === "running", prev, from));
			}
			hooks.afterClaim?.();
			return { data: claimed, error: null };
		}
		if (fn === "release_mcp_job") {
			const r = rows.find((x) => x.id === params.p_job_id);
			if (!r || r.status !== "running" || r.instance_id !== params.p_owner || r.lease_epoch !== params.p_epoch) {
				return { data: "lost", error: null };
			}
			r.status = "pending";
			r.instance_id = null;
			r.not_before = T0 + (params.p_not_before_ms as number);
			return { data: "released", error: null };
		}
		return { data: null, error: { message: `no function ${fn}` } };
	};
	return { rows, calls, rpc };
}

interface Harness {
	deps: ClaimV2Deps;
	calls: Call[];
	rows: Row[];
	sleeps: number[];
	refused: RefusedJob[][];
	stamps: Array<{ jobId: string; args: Record<string, unknown>; owner: string; epoch: number }>;
	clock: { now: number };
}

function harness(
	machines: MachineView[],
	rows: Row[],
	over: Partial<ClaimV2Deps> = {},
	hooks: Parameters<typeof fakeDb>[1] = {},
): Harness {
	const db = fakeDb(rows, hooks);
	const clock = { now: T0 };
	const sleeps: number[] = [];
	const refused: RefusedJob[][] = [];
	const stamps: Harness["stamps"] = [];
	const deps: ClaimV2Deps = {
		rpc: db.rpc,
		loadMachines: async () => machines,
		loadPresence: async () => ({ online: new Set(), onlineWorker: new Set() }),
		loadQueue: async (userId): Promise<JobQueueItem[]> =>
			db.rows
				.filter((r) => r.user_id === userId && ["pending", "running", "paused"].includes(r.status))
				.map((r) => jobQueueItemFromRow({ ...r })),
		splitFleetJobs: async (jobs) => ({ allowed: jobs, refused: [] }),
		failRefusedJobs: async (list) => {
			refused.push(list);
			return list.length;
		},
		loadTranscribeResume: async () => null,
		stampCloneAudioUrls: async (_userId, args) => args,
		persistComfyStamp: async (jobId, args, owner, epoch) => {
			stamps.push({ jobId, args, owner, epoch });
		},
		mintUploadUrl: ({ jobId, appBaseUrl }) => `${appBaseUrl}/upload/${jobId}`,
		mintAuthorizeUrl: (opts) => {
			// The box page needs no experience: a claim never names one.
			assert.ok(!("experienceId" in opts), "an authorize link carries no experience id");
			return `${opts.appBaseUrl}/worker/authorize?u=${opts.userId}&i=${opts.instanceId}`;
		},
		now: () => clock.now,
		sleep: async (ms) => {
			sleeps.push(ms);
			clock.now += ms;
		},
		env: { ...ENV },
		...over,
	};
	return { deps, calls: db.calls, rows: db.rows, sleeps, refused, stamps, clock };
}

const claimCalls = (h: Harness) => h.calls.filter((c) => c.fn === "claim_mcp_jobs_v2");
const peeks = (h: Harness) => claimCalls(h).filter((c) => c.params.p_peek === true);
const claims = (h: Harness) => claimCalls(h).filter((c) => Array.isArray(c.params.p_job_ids));

// ─── The flag ───────────────────────────────────────────────────────────────

test("flag off: the claim answers v2:false without a read, and the pending reply has no claimV2", async () => {
	const h = harness([comfyBox()], [row("c1", "editor_generate_image", { provider: "comfy", prompt: "a cup" })], {
		env: {},
		loadMachines: async () => {
			throw new Error("read with the flag off");
		},
	});
	const reply = await claimJobsV2({ instanceId: "clore-france" }, h.deps);
	assert.equal(reply.v2, false);
	assert.deepEqual(reply.jobs, []);
	assert.equal("wake" in reply, false);
	assert.equal(h.calls.length, 0);
	assert.equal(claimV2Configured({}), false);
	assert.equal(claimV2Configured({ JOB_CLAIM_V2_FAMILIES: " , " }), false);
	assert.equal(claimV2ReplyFor(comfyBox(), {}), undefined);
	assert.equal(JSON.stringify({ llmOnly: false, claimV2: claimV2ReplyFor(comfyBox(), {}) }), '{"llmOnly":false}');
	const noReads = {
		from: () => {
			throw new Error("read with the flag off");
		},
	} as unknown as Parameters<typeof claimV2ReplyForInstance>[0];
	assert.equal(await claimV2ReplyForInstance(noReads, "clore-france", {}), undefined);
});

test("the flag lists families and runner kinds, any case, comma or space separated", () => {
	const env = { JOB_CLAIM_V2_FAMILIES: "Transcribe  CLORE_COMFY" };
	assert.equal(claimV2Enabled("transcribe", env), true);
	assert.equal(claimV2Enabled("clore_comfy", env), true);
	assert.equal(claimV2Enabled("vision", env), false);
	assert.equal(claimV2Enabled(null, env), false);
	assert.deepEqual(claimV2ReplyFor(transcribeBox(), env), {
		enabled: true,
		runnerKind: "salad_transcribe",
		lanes: ["transcribe"],
	});
	assert.equal(claimV2ReplyFor(comfyBox(), env)?.enabled, true, "listed by its runner kind");
	assert.deepEqual(claimV2ReplyFor(visionBox(), env), { enabled: false });
	assert.deepEqual(claimV2ReplyFor(undefined, env), { enabled: false });
	assert.deepEqual(claimV2ReplyFor(machine({ instanceId: "unknown-kind" }), env), { enabled: false });
});

test("the pending reply's claimV2 carries the runner kind and the loop's lanes, and no socket to listen on", () => {
	assert.deepEqual(claimV2ReplyFor(visionBox(), ENV), {
		enabled: true,
		runnerKind: "salad_vision",
		lanes: ["vision_llm", "vision_index", "speakers"],
	});
});

test("a machine the flag leaves out, an unknown one, or one claiming as another kind gets v2:false", async () => {
	const env = { ...ENV, JOB_CLAIM_V2_FAMILIES: "transcribe" };
	const h = harness([transcribeBox(), comfyBox()], [], { env });
	assert.deepEqual(await claimJobsV2({ instanceId: "clore-france" }, h.deps), {
		v2: false,
		jobs: [],
		reason: "this machine is not on v2",
	});
	assert.equal((await claimJobsV2({ instanceId: "nobody" }, h.deps)).reason, "unknown machine");
	const mismatch = await claimJobsV2({ instanceId: "salad-transcribe-1", runnerKind: "salad_vision" }, h.deps);
	assert.equal(mismatch.v2, false);
	assert.match(mismatch.reason ?? "", /salad_transcribe, not salad_vision/);
	assert.equal(h.calls.length, 0);
	const ok = await claimJobsV2({ instanceId: "salad-transcribe-1", runnerKind: "salad_transcribe" }, h.deps);
	assert.equal(ok.v2, true);
});

// ─── Lanes and grace per machine ────────────────────────────────────────────

test("lanes, grace and the RPC's parameters per machine", async () => {
	const cases: Array<{ box: MachineView; kind: RunnerKind; lanes: Lane[]; adopt: boolean; textLlm?: boolean }> = [
		{ box: transcribeBox(), kind: "salad_transcribe", lanes: ["transcribe"], adopt: true },
		{ box: visionBox(), kind: "salad_vision", lanes: ["vision_llm", "vision_index", "speakers"], adopt: true },
		{ box: comfyBox(), kind: "clore_comfy", lanes: ["compare", "comfy", "blender"], adopt: false },
		{ box: editorBox(), kind: "box_chrome", lanes: ["language"], adopt: false, textLlm: true },
	];
	for (const c of cases) {
		const h = harness([c.box], []);
		const reply = await claimJobsV2({ instanceId: c.box.instanceId, textLlm: c.textLlm }, h.deps);
		assert.equal(reply.v2, true, c.kind);
		assert.equal(reply.runnerKind, c.kind);
		assert.deepEqual(reply.lanes, c.lanes, c.kind);
		const first = peeks(h)[0]?.params;
		assert.ok(first, `${c.kind} peeked`);
		assert.equal(first.p_runner_kind, c.kind);
		assert.equal(first.p_instance_id, c.box.instanceId);
		assert.deepEqual(first.p_lanes, c.lanes);
		assert.equal(first.p_adopt, c.adopt, c.kind);
		assert.equal(first.p_page, false);
		assert.equal(first.p_limit, 1);
		assert.equal(first.p_user_id, null);
		assert.equal(first.p_skip_user_ids, null);
		assert.equal(first.p_exclude_ids, null);
		const grace = first.p_grace as Record<string, { plain: number; box_first: number; offered: number }>;
		assert.deepEqual(Object.keys(grace), c.lanes);
		for (const lane of c.lanes) {
			assert.deepEqual(grace[lane], {
				plain: graceMsFor(c.kind, lane, {}),
				box_first: graceMsFor(c.kind, lane, { __comfyJob: true }),
				offered: graceMsFor(c.kind, lane, { __browserIndex: true }),
			});
		}
	}
	// The numbers the pending route uses today: 15 s for a tab's turn, none for
	// box-only work and the sidecar lanes, 45 s for a job offered to the tab.
	assert.deepEqual(graceSpecFor("clore_comfy", ["comfy", "compare"]), {
		comfy: { plain: BOX_GRACE_MS, box_first: 0, offered: TAB_OFFER_GRACE_MS },
		compare: { plain: 0, box_first: 0, offered: TAB_OFFER_GRACE_MS },
	});
	assert.deepEqual(graceSpecFor("salad_transcribe", ["transcribe"]), {
		transcribe: { plain: 15_000, box_first: 0, offered: 45_000 },
	});
});

test("an editor box's loop asks for language only when it answers text jobs; a cordoned box asks for nothing", async () => {
	const quiet = harness([editorBox()], []);
	const reply = await claimJobsV2({ instanceId: "clore-editor" }, quiet.deps);
	assert.equal(reply.v2, true);
	assert.deepEqual(reply.lanes, []);
	assert.equal(quiet.calls.length, 0, "no lane, no RPC");
	const cordoned = harness([comfyBox({ enabled: false })], [row("c1", "editor_generate_image", { provider: "comfy" })]);
	const none = await claimJobsV2({ instanceId: "clore-france" }, cordoned.deps);
	assert.deepEqual(none.lanes, []);
	assert.deepEqual(none.jobs, []);
	assert.equal(cordoned.calls.length, 0);
	const asked = harness([comfyBox()], []);
	const narrowed = await claimJobsV2({ instanceId: "clore-france", lanes: ["blender", "transcribe", "nope"] }, asked.deps);
	assert.deepEqual(narrowed.lanes, ["blender"], "a lane the machine does not serve is dropped");
	assert.deepEqual(claimLanesFor("box_chrome", editorBox(), null, false), []);
	assert.deepEqual(claimLanesFor("box_chrome", editorBox(), null, true), ["language"]);
});

test("a dedicated box asks for its owner's jobs; a shared box skips owners held to their own box", async () => {
	const owned = comfyBox({ instanceId: "clore-owned", dedicatedUserId: "owner" });
	const shared = comfyBox();
	const h = harness([owned, shared], []);
	await claimJobsV2({ instanceId: "clore-owned" }, h.deps);
	assert.equal(peeks(h)[0]?.params.p_user_id, "owner");
	assert.equal(peeks(h)[0]?.params.p_skip_user_ids, null);
	const s = harness([owned, shared], []);
	await claimJobsV2({ instanceId: "clore-france" }, s.deps);
	assert.equal(peeks(s)[0]?.params.p_user_id, null);
	assert.deepEqual(peeks(s)[0]?.params.p_skip_user_ids, ["owner"]);
	// A box that stopped heartbeating no longer holds its owner.
	const gone = harness([comfyBox({ instanceId: "clore-owned", dedicatedUserId: "owner", lastSeenAt: T0 - 10 * 60_000 }), shared], []);
	await claimJobsV2({ instanceId: "clore-france" }, gone.deps);
	assert.equal(peeks(gone)[0]?.params.p_skip_user_ids, null);
	// A transcribe replica takes anyone's transcript (the scheduler checks it before the owner rule).
	const tr = harness([transcribeBox({ dedicatedUserId: "owner" }), owned], []);
	await claimJobsV2({ instanceId: "salad-transcribe-1" }, tr.deps);
	assert.equal(peeks(tr)[0]?.params.p_user_id, null);
	assert.equal(peeks(tr)[0]?.params.p_skip_user_ids, null);
});

test("a machine's loop never asks for a lane its pages claim; the split matches job-lanes.ts", () => {
	for (const kind of RUNNER_KINDS) {
		const loop = machineLoopLanes(kind);
		for (const lane of loop) {
			assert.ok(lanesForRunner(kind).includes(lane), `${kind} ${lane} is not one of its lanes`);
			assert.equal(pageClaimsLane(kind, lane), false);
		}
	}
	assert.deepEqual(machineLoopLanes("tab"), []);
	// A person's own light Space runs its owner's Blender work in its loop (studio-space-blender.md stage 4).
	assert.deepEqual(machineLoopLanes("box_chrome_light"), ["blender"]);
	assert.deepEqual(machineLoopLanes("box_chrome"), ["language"]);
	// A user's own GPU machine has no page: its loop takes its owner's
	// scenes and compares.
	assert.deepEqual(machineLoopLanes("own_gpu"), ["compare", "comfy"]);
	assert.equal(pageClaimsLane("own_gpu", "language"), false);
	assert.deepEqual(machineLoopLanes("salad_transcribe"), ["transcribe"]);
	assert.deepEqual(machineLoopLanes("salad_vision"), ["vision_llm", "vision_index", "speakers"]);
	assert.deepEqual(machineLoopLanes("clore_comfy"), ["compare", "comfy", "blender"]);
	// pageClaimsLane is job-lanes.ts pageClaims itself, not a copy.
	assert.equal(pageClaimsLane, pageClaims);
	// A realm pin (__sessionId, __deviceId) narrows no runner kind, as the
	// runner_kinds column never did: the realm is a claim-time rule (the RPC's
	// p_page check; machines skip interactive realm-pinned jobs).
	for (const lane of LANES) {
		const tool = LANE_TOOLS[lane][0];
		if (!tool) continue;
		const open = runnerKindsFor(tool, {});
		for (const realm of [{ __sessionId: "s1" }, { __deviceId: "d1" }]) {
			assert.deepEqual(runnerKindsFor(tool, realm), open, `${lane} ${JSON.stringify(realm)}`);
		}
	}
});

test("no one-render-per-user rule in v2: the wrapper checks prerequisites alone", () => {
	const source = readFileSync(join(process.cwd(), "lib/fleet/claim-v2.ts"), "utf8");
	const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
	assert.match(code, /import \{ isBlockedByDependency, type JobQueueItem, jobQueueItemFromRow \} from "@\/lib\/mcp\/job-queue";/);
	assert.doesNotMatch(code, /isBlockedByPrerequisite|renderLaneBlocker|isRenderLaneTool/);
	assert.equal((code.match(/isBlockedByDependency\(/g) ?? []).length, 2, "the judge and the post-claim re-check");
	// Two renders of one user, one running: neither holds the other back here.
	const running = jobQueueItemFromRow({
		id: "r1",
		tool: "template_render_video",
		status: "running",
		args: { templateId: "t1" },
		created_at: new Date(T0 - 60_000).toISOString(),
	});
	const pending = jobQueueItemFromRow({
		id: "r2",
		tool: "editor_export_video",
		status: "pending",
		args: { templateId: "t2" },
		created_at: new Date(T0).toISOString(),
	});
	assert.equal(isBlockedByDependency(pending, [running, pending]), false);
});

test("a vision replica's gpu_mode llm does not cost it its lanes; a cordoned transcribe replica keeps its lane", () => {
	assert.deepEqual(lanesForRunner("salad_vision", visionBox()), [], "lanesForRunner alone reads llm as language-only");
	assert.deepEqual(machineLoopLanes("salad_vision", visionBox()), ["vision_llm", "vision_index", "speakers"]);
	assert.deepEqual(machineLoopLanes("salad_vision", visionBox({ features: { llm_qwen38_vision: "pass" } })), ["vision_llm"]);
	assert.deepEqual(machineLoopLanes("salad_vision", visionBox({ enabled: false })), []);
	assert.deepEqual(machineLoopLanes("salad_transcribe", transcribeBox({ enabled: false, status: "degraded" })), ["transcribe"]);
});

// ─── Claims ─────────────────────────────────────────────────────────────────

test("reply shape: a transcript with its saved chunks, a lease of the lane's length and the epoch", async () => {
	const resume = { chunksDone: 3, transcript: { words: [] } };
	const h = harness(
		[transcribeBox()],
		[row("t1", "source_transcribe", { url: "https://example.com/a.mp4", provider: "HighLevel", fileId: "f", pipelineId: "p1" })],
		{ loadTranscribeResume: async () => resume },
	);
	const reply = await claimJobsV2({ instanceId: "salad-transcribe-1", limit: 1 }, h.deps);
	assert.deepEqual(Object.keys(reply).sort(), ["jobs", "lanes", "runnerKind", "v2"]);
	assert.equal(reply.v2, true);
	assert.equal(reply.jobs.length, 1);
	const [job] = reply.jobs;
	assert.deepEqual(job, {
		jobId: "t1",
		tool: "source_transcribe",
		args: { url: "https://example.com/a.mp4", provider: "HighLevel", fileId: "f", pipelineId: "p1", resume },
		userId: "u1",
		lane: "transcribe",
		leaseMs: TRANSCRIBE_LEASE_MS,
		epoch: 1,
		pipelineId: "p1",
		resume,
	});
	assert.equal(job.leaseMs, laneLeaseMs("transcribe"));
	assert.equal("adoptedFrom" in job, false);
	assert.equal("__adoptFrom" in job.args, false);
	assert.deepEqual(claims(h)[0]?.params.p_job_ids, ["t1"]);
	assert.equal(h.rows[0]?.status, "running");
	assert.equal(h.rows[0]?.instance_id, "salad-transcribe-1");
});

test("reply shape: an adopted vision pass names the holder it replaces and carries what that holder saved", async () => {
	const result = { partial: true, doneFiles: [{ provider: "supabase", fileId: "a" }], doneStills: { "supabase::b": 120 } };
	const h = harness(
		[visionBox()],
		[
			row(
				"v1",
				"source_index_vision",
				{ files: [{ provider: "supabase", fileId: "a" }, { provider: "supabase", fileId: "b" }] },
				{
					status: "running",
					instance_id: "salad-vision-old",
					lease_epoch: 3,
					created_at: new Date(T0 - 20 * 60_000).toISOString(),
					updated_at: new Date(T0 - 5 * 60_000).toISOString(),
					result,
				},
			),
		],
	);
	const reply = await claimJobsV2({ instanceId: "salad-vision-1" }, h.deps);
	assert.equal(reply.jobs.length, 1);
	const [job] = reply.jobs;
	const saved = { files: [{ provider: "supabase", fileId: "a" }], stills: { "supabase::b": 120 } };
	assert.equal(job.adoptedFrom, "salad-vision-old");
	assert.equal(job.epoch, 4);
	assert.equal(job.lane, "vision_index");
	assert.equal(job.leaseMs, laneLeaseMs("vision_index"));
	assert.deepEqual(job.resume, saved);
	assert.deepEqual(job.args.resume, saved);
	assert.equal(job.args.__comfyJob, true);
	assert.equal(job.uploadUrl, "https://app.example/upload/v1");
	assert.equal(job.authorizeUrl, null);
	assert.equal(h.stamps.length, 0, "an adopted row already carries what the box needs");
	assert.equal(peeks(h)[0]?.params.p_adopt, true);
});

test("a replica back from a restart takes its own quiet job back, naming itself", async () => {
	const h = harness(
		[visionBox()],
		[
			row("v1", "source_index_vision", { files: [{ provider: "supabase", fileId: "a" }] }, {
				status: "running",
				instance_id: "salad-vision-1",
				lease_epoch: 1,
				updated_at: new Date(T0 - 5 * 60_000).toISOString(),
			}),
		],
	);
	const reply = await claimJobsV2({ instanceId: "salad-vision-1" }, h.deps);
	assert.equal(reply.jobs.length, 1);
	assert.equal(reply.jobs[0].adoptedFrom, "salad-vision-1");
	assert.equal(reply.jobs[0].epoch, 2);
	assert.equal("resume" in reply.jobs[0], false, "nothing saved, nothing to resume");
});

test("a holder that is still beating is not adopted", async () => {
	const h = harness(
		[visionBox()],
		[
			row("v1", "source_index_vision", { files: [{ provider: "supabase", fileId: "a" }] }, {
				status: "running",
				instance_id: "salad-vision-old",
				updated_at: new Date(T0 - 10_000).toISOString(),
			}),
		],
	);
	const reply = await claimJobsV2({ instanceId: "salad-vision-1" }, h.deps);
	assert.deepEqual(reply.jobs, []);
	assert.equal(claims(h).length, 0, "judged out before any claim");
});

test("reply shape: a Comfy job is stamped __comfyJob on the reply and on the row, with an upload link", async () => {
	const h = harness([comfyBox()], [row("c1", "editor_generate_image", { provider: "comfy", prompt: "a red cup", experienceId: "exp-1" })]);
	const reply = await claimJobsV2({ instanceId: "clore-france" }, h.deps);
	assert.equal(reply.jobs.length, 1);
	const [job] = reply.jobs;
	assert.deepEqual(job, {
		jobId: "c1",
		tool: "editor_generate_image",
		args: { provider: "comfy", prompt: "a red cup", experienceId: "exp-1", __comfyJob: true },
		userId: "u1",
		lane: "comfy",
		leaseMs: laneLeaseMs("comfy"),
		epoch: 1,
		pipelineId: null,
		authorizeUrl: null,
		uploadUrl: "https://app.example/upload/c1",
	});
	assert.deepEqual(h.stamps, [{ jobId: "c1", args: job.args, owner: "clore-france", epoch: 1 }]);
});

test("a language job on the editor box gets the editor login, with no experience in it", async () => {
	const h = harness([editorBox()], [row("e1", "generate_social_meta", { pipelineId: "p1" })]);
	const reply = await claimJobsV2({ instanceId: "clore-editor", textLlm: true }, h.deps);
	assert.equal(reply.jobs.length, 1);
	assert.equal(reply.jobs[0].authorizeUrl, "https://app.example/worker/authorize?u=u1&i=clore-editor");
	assert.equal(reply.jobs[0].args.__comfyJob, true);
});

test("decoration failures never lose a claimed job", async () => {
	const h = harness([comfyBox()], [row("c1", "editor_generate_image", { provider: "comfy" })], {
		stampCloneAudioUrls: async () => {
			throw new Error("voices down");
		},
		mintUploadUrl: () => {
			throw new Error("WORKER_TOKEN_SECRET is required");
		},
		persistComfyStamp: async () => {
			throw new Error("write failed");
		},
		warn: () => {},
	});
	const reply = await claimJobsV2({ instanceId: "clore-france" }, h.deps);
	assert.equal(reply.v2, true);
	assert.equal(reply.jobs.length, 1);
	assert.equal(reply.jobs[0].uploadUrl, null);
	assert.equal(reply.jobs[0].args.__comfyJob, true);
});

test("a job this box cannot run is never claimed", async () => {
	// The scheduler leaves a Comfy job on a box without the graph's weights.
	const h = harness([comfyBox({ features: {} })], [row("c1", "editor_generate_image", { provider: "comfy" })]);
	const reply = await claimJobsV2({ instanceId: "clore-france" }, h.deps);
	assert.deepEqual(reply.jobs, []);
	assert.equal(claims(h).length, 0);
	assert.equal(h.rows[0]?.status, "pending");
});

test("a blocked prerequisite at judge time is skipped; one that started after the claim is released with not_before", async () => {
	// editor_generate_image → editor_animate_image on the same template.
	const before = harness(
		[comfyBox()],
		[
			row("g1", "editor_generate_image", { provider: "comfy", templateId: "t1" }, { status: "running", instance_id: "clore-other" }),
			row("a1", "editor_animate_image", { provider: "comfy", templateId: "t1" }),
		],
	);
	const skipped = await claimJobsV2({ instanceId: "clore-france" }, before.deps);
	assert.deepEqual(skipped.jobs, []);
	assert.equal(claims(before).length, 0);

	const rows = [row("a1", "editor_animate_image", { provider: "comfy", templateId: "t1" })];
	let metrics: ClaimMetrics | null = null;
	const after = harness(
		[comfyBox()],
		rows,
		{
			onMetrics: (m) => {
				metrics = m;
			},
		},
		{
			// The generate starts between the judge and the claim.
			afterClaim: () => {
				rows.push(row("g1", "editor_generate_image", { provider: "comfy", templateId: "t1" }, { status: "running", instance_id: "clore-other" }));
			},
		},
	);
	const released = await claimJobsV2({ instanceId: "clore-france" }, after.deps);
	assert.deepEqual(released.jobs, []);
	const release = after.calls.find((c) => c.fn === "release_mcp_job");
	assert.deepEqual(release?.params, {
		p_job_id: "a1",
		p_owner: "clore-france",
		p_epoch: 1,
		p_not_before_ms: CLAIM_V2_PREREQUISITE_HOLD_MS,
	});
	assert.equal(CLAIM_V2_PREREQUISITE_HOLD_MS, 30_000);
	assert.equal(rows[0]?.status, "pending");
	assert.equal(rows[0]?.not_before, T0 + 30_000);
	assert.equal(after.stamps.length, 0, "a released job is not stamped");
	assert.equal((metrics as ClaimMetrics | null)?.released, 1);
});

test("a refused job goes to failRefusedJobs and is not claimed; the next job is", async () => {
	const h = harness(
		[comfyBox()],
		[
			row("free", "editor_generate_image", { provider: "comfy" }, { user_id: "free-user" }),
			row("paid", "editor_generate_image", { provider: "comfy" }, { user_id: "paid-user" }),
		],
		{
			splitFleetJobs: async (jobs: PendingJob[]) => ({
				allowed: jobs.filter((j) => j.userId !== "free-user"),
				refused: jobs.filter((j) => j.userId === "free-user").map((job) => ({ job, feature: "comfy" as const })),
			}),
		},
	);
	const reply = await claimJobsV2({ instanceId: "clore-france" }, h.deps);
	assert.deepEqual(
		reply.jobs.map((j) => j.jobId),
		["paid"],
	);
	assert.equal(h.refused.length, 1);
	assert.deepEqual(
		h.refused[0]?.map((r) => [r.job.id, r.feature]),
		[["free", "comfy"]],
	);
	assert.deepEqual(claims(h)[0]?.params.p_job_ids, ["paid"]);
});

test("the user's own tab goes first: a young interactive job is held while it is online", async () => {
	const online = { online: new Set(["u1"]), onlineWorker: new Set<string>() };
	const asked: unknown[] = [];
	const young = harness(
		[transcribeBox()],
		[row("t1", "source_transcribe", { url: "https://x/a.mp4" }, { created_at: new Date(T0 - 30_000).toISOString() })],
		{
			loadPresence: async (...given) => {
				asked.push(given);
				return online;
			},
		},
	);
	assert.deepEqual((await claimJobsV2({ instanceId: "salad-transcribe-1" }, young.deps)).jobs, []);
	// The claiming machine is named: which pages could take its jobs depends on it (lib/mcp/page-runner.ts pagesSharingWorkWith).
	assert.deepEqual(asked, [[["u1"], T0, "salad-transcribe-1"]]);
	const old = harness(
		[transcribeBox()],
		[row("t1", "source_transcribe", { url: "https://x/a.mp4" }, { created_at: new Date(T0 - 130_000).toISOString() })],
		{ loadPresence: async () => online },
	);
	assert.equal((await claimJobsV2({ instanceId: "salad-transcribe-1" }, old.deps)).jobs.length, 1);
	// Background work waits only for the user's worker Chrome.
	const bg = harness(
		[transcribeBox()],
		[row("t1", "project_transcribe", { url: "https://x/a.mp4", __background: true }, { created_at: new Date(T0 - 30_000).toISOString() })],
		{ loadPresence: async () => online },
	);
	assert.equal((await claimJobsV2({ instanceId: "salad-transcribe-1" }, bg.deps)).jobs.length, 1);
});

test("limit: several jobs in claim order, spares sent for rows another runner takes first", async () => {
	const rows = ["a", "b", "c", "d", "e", "f", "g"].map((id) =>
		row(id, "editor_generate_image", { provider: "comfy" }, { user_id: `u-${id}` }),
	);
	const h = harness([comfyBox()], rows);
	const reply = await claimJobsV2({ instanceId: "clore-france", limit: 2 }, h.deps);
	assert.deepEqual(
		reply.jobs.map((j) => j.jobId),
		["a", "b"],
	);
	assert.deepEqual(claims(h)[0]?.params.p_job_ids, ["a", "b", "c", "d", "e", "f"], "the limit and four spares");
	assert.equal(claims(h)[0]?.params.p_limit, 2);
	// Another runner took a and b first: the spares fill the call.
	const raced = harness([comfyBox()], rows.map((r) => ({ ...r, status: "pending" as const, instance_id: null, lease_epoch: 0 })));
	const realRpc = raced.deps.rpc;
	raced.deps.rpc = async (fn, params) => {
		if (fn === "claim_mcp_jobs_v2" && Array.isArray(params.p_job_ids)) {
			for (const id of ["a", "b"]) {
				const r = raced.rows.find((x) => x.id === id);
				if (r) r.status = "running";
			}
		}
		return realRpc(fn, params);
	};
	const second = await claimJobsV2({ instanceId: "clore-france", limit: 2 }, raced.deps);
	assert.deepEqual(
		second.jobs.map((j) => j.jobId),
		["c", "d"],
	);
});

test("the peek looks past a head of jobs this box cannot take, up to three rounds", async () => {
	// 64 Blender jobs this box turns down, ahead of one picture: the second peek excludes the first 64.
	const box = comfyBox();
	const blenderRows: Row[] = [];
	for (let i = 0; i < 64; i++) blenderRows.push(row(`s${i}`, "object_bake_blender", { prompt: "x" }, { user_id: `u${i}` }));
	blenderRows.push(row("img", "editor_generate_image", { provider: "comfy" }));
	const noBlender = harness([comfyBox()], blenderRows, {
		splitFleetJobs: async (jobs) => ({ allowed: jobs.filter((j) => j.tool !== "object_bake_blender"), refused: [] }),
	});
	const found = await claimJobsV2({ instanceId: box.instanceId }, noBlender.deps);
	assert.deepEqual(
		found.jobs.map((j) => j.jobId),
		["img"],
	);
	assert.equal(peeks(noBlender).length, 2);
	assert.equal((peeks(noBlender)[1]?.params.p_exclude_ids as string[]).length, 64);

	// More of them than three rounds bring: the box takes nothing and asks no further.
	const deep: Row[] = [];
	for (let i = 0; i < 400; i++) deep.push(row(`d${i}`, "object_bake_blender", { prompt: "x" }, { user_id: `u${i}` }));
	deep.push(row("img", "editor_generate_image", { provider: "comfy" }));
	const refusing = harness([comfyBox()], deep, {
		splitFleetJobs: async (jobs) => ({ allowed: jobs.filter((j) => j.tool !== "object_bake_blender"), refused: [] }),
	});
	assert.deepEqual((await claimJobsV2({ instanceId: box.instanceId }, refusing.deps)).jobs, []);
	assert.equal(peeks(refusing).length, 3);
});

test("a person's own file is found behind hundreds of their workflow transcriptions, which wait for other machines", async () => {
	const file = (id: string, args: Record<string, unknown> = {}, user_id = "bob") =>
		row(id, "source_transcribe", { provider: "HighLevel", fileId: id, __workerOnly: true, ...args }, { user_id });
	const steps = (count: number, from = 0) => Array.from({ length: count }, (_, i) => file(`step${from + i}`, { __workflowMachine: { instance: "wf-clore-c-co1-editor" } }));
	/** What the machine is given, and how often it looked. Carol's file is none that it may take. */
	const ask = async (rows: Row[]) => {
		const h = harness([transcribeBox()], rows, {
			splitFleetJobs: async (jobs) => ({ allowed: jobs.filter((j) => j.userId !== "carol"), refused: [] }),
		});
		const { jobs } = await claimJobsV2({ instanceId: "salad-transcribe-1" }, h.deps);
		return [jobs.map((j) => j.jobId), peeks(h).length];
	};
	assert.deepEqual(await ask([...steps(250), file("own")]), [["own"], 4]);
	assert.deepEqual(await ask([...steps(63), file("carols", {}, "carol"), ...steps(300, 63), file("own")]), [["own"], 6], "the look with Carol's file is one of the three, the others are not");
	assert.deepEqual(await ask([...steps(2000), file("own")]), [[], 10], "it does not look for ever");
});

// ─── The long poll ──────────────────────────────────────────────────────────

test("waitMs: re-asks every 2 s and stops at the deadline", async () => {
	const h = harness([transcribeBox()], []);
	const reply = await claimJobsV2({ instanceId: "salad-transcribe-1", waitMs: 5_000 }, h.deps);
	assert.deepEqual(reply.jobs, []);
	assert.equal(reply.v2, true);
	assert.deepEqual(h.sleeps, [2_000, 2_000, 1_000]);
	assert.equal(h.clock.now, T0 + 5_000);
	assert.equal(peeks(h).length, 4, "at 0, 2, 4 and 5 s");
	const none = harness([transcribeBox()], []);
	await claimJobsV2({ instanceId: "salad-transcribe-1" }, none.deps);
	assert.deepEqual(none.sleeps, [], "no waitMs, one attempt");
	assert.equal(peeks(none).length, 1);
});

test("waitMs: at most 20 s, 10 s for the ai-image-video family", async () => {
	const long = harness([transcribeBox()], []);
	await claimJobsV2({ instanceId: "salad-transcribe-1", waitMs: 60_000 }, long.deps);
	assert.equal(
		long.sleeps.reduce((a, b) => a + b, 0),
		CLAIM_V2_MAX_WAIT_MS,
	);
	assert.ok(long.sleeps.every((ms) => ms <= 2_000));
	const clore = harness([comfyBox()], []);
	await claimJobsV2({ instanceId: "clore-france", waitMs: 25_000 }, clore.deps);
	assert.equal(
		clore.sleeps.reduce((a, b) => a + b, 0),
		CLAIM_V2_CLORE_MAX_WAIT_MS,
	);
	assert.equal(claimWaitCapMs(comfyBox()), 10_000);
	assert.equal(claimWaitCapMs(transcribeBox()), 20_000);
	assert.equal(claimWaitCapMs(editorBox()), 20_000);
});

test("waitMs: a job that turns up during the wait is claimed on the next step", async () => {
	const rows: Row[] = [];
	const h = harness([transcribeBox()], rows);
	const sleep = h.deps.sleep;
	h.deps.sleep = async (ms, signal) => {
		await sleep(ms, signal);
		if (h.sleeps.length === 2) rows.push(row("t1", "source_transcribe", { url: "https://x/a.mp4" }));
	};
	const reply = await claimJobsV2({ instanceId: "salad-transcribe-1", waitMs: 20_000 }, h.deps);
	assert.deepEqual(
		reply.jobs.map((j) => j.jobId),
		["t1"],
	);
	assert.deepEqual(h.sleeps, [2_000, 2_000]);
});

test("waitMs: a caller that went away stops the wait", async () => {
	const controller = new AbortController();
	const h = harness([transcribeBox()], []);
	const sleep = h.deps.sleep;
	h.deps.sleep = async (ms, signal) => {
		await sleep(ms, signal);
		controller.abort();
	};
	const reply = await claimJobsV2({ instanceId: "salad-transcribe-1", waitMs: 20_000, signal: controller.signal }, h.deps);
	assert.deepEqual(reply.jobs, []);
	assert.deepEqual(h.sleeps, [2_000]);
	assert.equal(peeks(h).length, 1);
});

// ─── Quiet ──────────────────────────────────────────────────────────────────

test("quiet: an idle machine is answered at once with how long, and any other answer ends an earlier quiet", async () => {
	const asked: Array<[string, number?]> = [];
	const quietDeps = (quietMs: number | null): Partial<ClaimV2Deps> => ({
		grantQuiet: async (m, _machines, upMs) => {
			asked.push([`grant ${m.instanceId}`, upMs]);
			return quietMs;
		},
		endQuiet: async (m) => void asked.push([`end ${m.instanceId}`]),
	});
	const claim = async (over: { quiet?: boolean; up?: number; waitMs?: number }, rows: Row[] = [], quietMs: number | null = 300_000, box = transcribeBox()) => {
		asked.length = 0;
		const h = harness([box], rows, quietDeps(quietMs));
		const reply = await claimJobsV2({ instanceId: "salad-transcribe-1", waitMs: 5_000, ...over }, h.deps);
		return { reply, sleeps: h.sleeps.length, asked: [...asked] };
	};
	const idle = { quiet: true, up: 90 };
	const told = await claim(idle);
	assert.deepEqual([told.reply.quietMs, told.reply.jobs, told.sleeps, told.asked], [300_000, [], 0, [["grant salad-transcribe-1", 90_000]]]);
	// Not now: it waits for work as ever.
	const waits = await claim(idle, [], null);
	assert.deepEqual(["quietMs" in waits.reply, waits.sleeps, waits.asked], [false, 3, [["grant salad-transcribe-1", 90_000], ["end salad-transcribe-1"]]]);
	const works = await claim(idle, [row("t1", "source_transcribe", { url: "https://x/a.mp4" })]);
	assert.deepEqual([works.reply.jobs.length, "quietMs" in works.reply, works.asked], [1, false, [["end salad-transcribe-1"]]]);
	// A machine that never says so gets the reply it always got.
	const older = await claim({});
	assert.deepEqual([older.reply, older.sleeps, older.asked], [{ v2: true, runnerKind: "salad_transcribe", lanes: ["transcribe"], jobs: [] }, 3, [["end salad-transcribe-1"]]]);
	// Turned off, with no lane to look in, it is quiet too.
	const off = await claim(idle, [], 60_000, editorBox({ instanceId: "salad-transcribe-1", enabled: false }));
	assert.deepEqual([off.reply.lanes, off.reply.quietMs], [[], 60_000]);
});

// ─── Errors and metrics ─────────────────────────────────────────────────────

test("an RPC error answers v2:false with the reason, so the runner polls /pending", async () => {
	const seen: ClaimMetrics[] = [];
	const h = harness(
		[transcribeBox()],
		[row("t1", "source_transcribe", { url: "https://x/a.mp4" })],
		{ onMetrics: (m) => void seen.push(m), warn: () => {} },
		{ rpcError: "function public.claim_mcp_jobs_v2 does not exist" },
	);
	const reply = await claimJobsV2({ instanceId: "salad-transcribe-1", waitMs: 10_000 }, h.deps);
	assert.equal(reply.v2, false);
	assert.match(reply.reason ?? "", /claim_mcp_jobs_v2 does not exist/);
	assert.deepEqual(h.sleeps, [], "no wait after an error");
	assert.match(seen[0]?.error ?? "", /does not exist/);
});

test("onClaimMetrics hears every claim request's counts until it unsubscribes", async () => {
	const heard: ClaimMetrics[] = [];
	const stop = onClaimMetrics((m) => {
		heard.push(m);
	});
	const failing = onClaimMetrics(() => {
		throw new Error("a listener that throws changes nothing");
	});
	try {
		const h = harness([transcribeBox()], [row("t1", "source_transcribe", { url: "https://x/a.mp4" })]);
		const reply = await claimJobsV2({ instanceId: "salad-transcribe-1", waitMs: 4_000 }, h.deps);
		assert.equal(reply.jobs.length, 1);
		assert.equal(heard.length, 1);
		const m = heard[0] as ClaimMetrics;
		assert.equal(m.instanceId, "salad-transcribe-1");
		assert.equal(m.runnerKind, "salad_transcribe");
		assert.equal(m.family, "transcribe");
		assert.deepEqual(m.lanes, ["transcribe"]);
		assert.equal(m.calls, 1);
		assert.equal(m.empty, 0);
		assert.equal(m.peeks, 1);
		assert.equal(m.judged, 1);
		assert.equal(m.claimed, 1);
		assert.equal(m.adopted, 0);
		assert.deepEqual(m.claimedByLane, { transcribe: 1 });
		assert.equal(m.waitMs, 0);
		const empty = harness([transcribeBox()], []);
		await claimJobsV2({ instanceId: "salad-transcribe-1", waitMs: 4_000 }, empty.deps);
		const e = heard[1] as ClaimMetrics;
		assert.equal(e.calls, 3);
		assert.equal(e.empty, 3);
		assert.equal(e.waitMs, 4_000);
	} finally {
		stop();
		failing();
	}
	const h = harness([transcribeBox()], []);
	await claimJobsV2({ instanceId: "salad-transcribe-1" }, h.deps);
	assert.equal(heard.length, 2, "unsubscribed");
});

// ─── The body ───────────────────────────────────────────────────────────────

test("the body: the query's instance wins, a different body instance is refused, numbers are clamped", () => {
	assert.deepEqual(parseClaimV2Body({ limit: 50, waitMs: 99_000, lanes: ["comfy", 3], runnerKind: " clore_comfy " }, "box-1"), {
		request: {
			instanceId: "box-1",
			runnerKind: "clore_comfy",
			lanes: ["comfy"],
			limit: 10,
			waitMs: 20_000,
			textLlm: false,
		},
	});
	assert.deepEqual(parseClaimV2Body({ instanceId: "box-2" }, "box-1"), { error: "instanceId in the body is not the query's" });
	assert.equal((parseClaimV2Body({ instanceId: "box-2", textLlm: true }, null) as { request: { instanceId: string; textLlm: boolean } }).request.instanceId, "box-2");
	assert.equal((parseClaimV2Body({ textLlm: "1" }, "box-1") as { request: { textLlm: boolean } }).request.textLlm, true);
	assert.deepEqual(parseClaimV2Body(null, null), { error: "instanceId required" });
	assert.deepEqual(parseClaimV2Body([], "box-1"), { error: "body must be an object" });
	const empty = parseClaimV2Body(null, "box-1") as { request: { limit: number; waitMs: number; lanes: unknown } };
	assert.equal(empty.request.limit, 1);
	assert.equal(empty.request.waitMs, 0);
	assert.equal(empty.request.lanes, null);
	assert.equal((parseClaimV2Body({ limit: 0, waitMs: -5 }, "b") as { request: { limit: number; waitMs: number } }).request.limit, 1);
	const quiet = (body: Record<string, unknown>) => {
		const { quiet, up } = (parseClaimV2Body(body, "b") as { request: { quiet?: boolean; up?: number } }).request;
		return [quiet, up];
	};
	assert.deepEqual([quiet({ quiet: true, up: 12 }), quiet({ quiet: true }), quiet({ quiet: "1", up: 12 }), quiet({ up: 12 })], [[true, 12], [undefined, undefined], [undefined, undefined], [undefined, undefined]]);
});
