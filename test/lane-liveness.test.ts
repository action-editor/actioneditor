/**
 * JOB_EXPIRY_V2: pending jobs expire by lane liveness (lib/fleet/lane-liveness.ts,
 * lib/mcp/job-staleness.ts), not after a fixed hour.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	jobExpireNoRunnerMs,
	jobExpiryV2Enabled,
	type LaneMachine,
	laneForTool,
	liveRunnerKinds,
	type PresenceRow,
	queueMachineWait,
	toolHasLiveRunner,
} from "../lib/fleet/lane-liveness";
import { WORKER_USER_AGENT } from "../lib/mcp/editor-session";
import { jobQueueItemFromRow, waitingOn } from "../lib/mcp/job-queue";
import { decorateQueueJob, type QueueRow } from "../lib/mcp/job-queue-server";
import {
	isPendingUnclaimed,
	pendingUnclaimedMessage,
	resolvePendingUnclaimedJob,
	type StaleJobRow,
	sweepStalledJobs,
} from "../lib/mcp/job-staleness";
import { SEGMENT_CLIP_MODEL } from "../lib/source/vision/segments";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const V2 = { JOB_EXPIRY_V2: "1", JOB_EXPIRE_NO_RUNNER_MS: undefined };
const V1 = { JOB_EXPIRY_V2: undefined, JOB_EXPIRE_NO_RUNNER_MS: undefined };

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
	const saved: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(env)) {
		saved[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

// ─── Fleet fixtures ─────────────────────────────────────────────────────────

function machine(over: Partial<LaneMachine> & { instanceId: string }): LaneMachine {
	return {
		provider: "salad",
		status: "ready",
		enabled: true,
		lastSeenAt: NOW - 30_000,
		imageTag: null,
		features: {},
		...over,
	};
}

const visionReplica = (over: Partial<LaneMachine> = {}) =>
	machine({
		instanceId: "salad-vision-1",
		imageFamily: "vision",
		imageTag: "vision-sha-4744332",
		features: { vision_index: "pass", llm_qwen38_vision: "pass", speakers: "pass" },
		...over,
	});

const fullEditor = (over: Partial<LaneMachine> = {}) =>
	machine({
		instanceId: "clore-80994",
		provider: "clore",
		imageFamily: "browser-editor",
		imageTag: "browser-editor-sha-917984f",
		llmTier: "qwen9b",
		features: { llm_qwen9b: "pass", webgpu_adapter: "pass", stt_whisper: "pass" },
		...over,
	});

const lightEditor = (over: Partial<LaneMachine> = {}) =>
	machine({
		instanceId: "clore-53032",
		provider: "clore",
		imageFamily: "browser-editor",
		imageTag: "browser-editor-sha-917984f",
		llmTier: "gemma270m",
		features: { llm_gemma270m: "pass" },
		...over,
	});

const comfyBox = (over: Partial<LaneMachine> = {}) =>
	machine({
		instanceId: "clore-106231",
		provider: "clore",
		imageFamily: "ai-image-video",
		imageTag: "ai-image-video-sha-4afcdc0",
		features: { comfy_install: "pass", comfy_i2v: "pass", comfy_txt2img: "pass" },
		...over,
	});

const DESKTOP = { tier: "high", cpuCores: 16, memoryGb: 32, webgpu: true, isMobile: false };
const PHONE = { tier: "mid", cpuCores: 6, memoryGb: 4, webgpu: false, isMobile: true };

function tab(over: PresenceRow = {}): PresenceRow {
	return {
		user_id: "user-1",
		device_id: "dev-desktop",
		user_agent: "Mozilla/5.0",
		last_seen_at: ago(30_000),
		disconnected_at: null,
		capabilities: DESKTOP,
		topic: null,
		...over,
	};
}

function job(over: Partial<StaleJobRow> & { id: string; tool: string }): StaleJobRow & Record<string, unknown> {
	const created = ago(3 * HOUR);
	return {
		user_id: "user-1",
		args: {},
		attempts: 0,
		progress: null,
		status: "pending",
		created_at: created,
		updated_at: created,
		instance_id: null,
		claimed_by: null,
		queue_position: null,
		...over,
	};
}

// ─── A PostgREST double that applies the filters ────────────────────────────

type Row = Record<string, unknown>;
type Filter = [string, unknown[]];
interface Statement {
	table: string;
	op: "select" | "update" | "insert";
	payload?: unknown;
	filters: Filter[];
}

function fakeDb(tables: Record<string, Row[]>, opts: { fail?: string[] } = {}) {
	const statements: Statement[] = [];
	let inserted = 0;
	const matches = (row: Row, filters: Filter[]) =>
		filters.every(([name, args]) => {
			const [col, a, b] = args as [string, unknown, unknown];
			const v = row[col];
			switch (name) {
				case "eq":
					return v === a;
				case "neq":
					return v !== a;
				case "lt":
					return typeof v === "string" && v < String(a);
				case "gte":
					return typeof v === "string" && v >= String(a);
				case "in":
					return (a as unknown[]).includes(v);
				case "is":
					return (v ?? null) === a;
				case "not":
					return a !== "in" || !String(b).slice(1, -1).split(",").includes(String(v));
				default:
					return true;
			}
		});
	const run = (stmt: Statement): { data: unknown; error: { message: string } | null } => {
		if (opts.fail?.includes(stmt.table)) return { data: null, error: { message: `${stmt.table} unavailable` } };
		tables[stmt.table] ??= [];
		const table = tables[stmt.table] as Row[];
		if (stmt.op === "insert") {
			inserted++;
			const row = { id: `retry-${inserted}`, ...(stmt.payload as Row) };
			table.push(row);
			return { data: [{ id: row.id }], error: null };
		}
		const hit = table.filter((row) => matches(row, stmt.filters));
		if (stmt.op === "update") {
			for (const row of hit) Object.assign(row, stmt.payload as Row);
			return { data: hit.map((row) => ({ id: row.id })), error: null };
		}
		let out = [...hit];
		const orders = stmt.filters.filter(([name]) => name === "order").map(([, args]) => String(args[0]));
		out.sort((x, y) => {
			for (const col of orders) {
				const xs = String(x[col] ?? "");
				const ys = String(y[col] ?? "");
				if (xs !== ys) return xs < ys ? -1 : 1;
			}
			return 0;
		});
		const range = stmt.filters.find(([name]) => name === "range");
		if (range) out = out.slice(Number(range[1][0]), Number(range[1][1]) + 1);
		const limit = stmt.filters.find(([name]) => name === "limit");
		if (limit) out = out.slice(0, Number(limit[1][0]));
		return { data: out, error: null };
	};
	const client = {
		from(table: string) {
			const stmt: Statement = { table, op: "select", filters: [] };
			statements.push(stmt);
			const builder: Record<string, unknown> = {};
			for (const name of ["select", "eq", "neq", "lt", "gte", "in", "is", "not", "or", "like", "order", "limit", "range"]) {
				builder[name] = (...args: unknown[]) => {
					if (name !== "select") stmt.filters.push([name, args]);
					return builder;
				};
			}
			builder.update = (payload: unknown) => {
				stmt.op = "update";
				stmt.payload = payload;
				return builder;
			};
			builder.insert = (payload: unknown) => {
				stmt.op = "insert";
				stmt.payload = payload;
				return builder;
			};
			builder.maybeSingle = () => {
				const res = run(stmt);
				return Promise.resolve({ data: Array.isArray(res.data) ? (res.data[0] ?? null) : res.data, error: res.error });
			};
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable; the double has to be too.
			builder.then = (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
				Promise.resolve(run(stmt)).then(onFulfilled, onRejected);
			return builder;
		},
	};
	return {
		client: client as never,
		statements,
		tables,
		of: (table: string, op: Statement["op"]) => statements.filter((s) => s.table === table && s.op === op),
	};
}

function fleetTables(machines: LaneMachine[], presence: PresenceRow[] = []): Record<string, Row[]> {
	return {
		worker_instances: machines.map((m) => ({
			instance_id: m.instanceId,
			provider: m.provider,
			status: m.status,
			enabled: m.enabled,
			last_seen_at: new Date(m.lastSeenAt).toISOString(),
			image_tag: m.imageTag,
			image_family: m.imageFamily ?? null,
			llm_tier: m.llmTier ?? null,
			dedicated_user_id: m.dedicatedUserId ?? null,
			lightning_jobs: null,
		})),
		machine_capabilities: machines.flatMap((m) =>
			Object.entries(m.features).map(([feature, status]) => ({ instance_id: m.instanceId, feature, status, detail: null })),
		),
		device_sessions: presence.map((p) => ({ ...p }) as Row),
	};
}

const lt = (stmt: Statement | undefined, col: string) =>
	stmt?.filters.find(([name, args]) => name === "lt" && args[0] === col)?.[1][1];

// ─── The four tests the design asks for ─────────────────────────────────────

test("a vision index job queued three hours waits while a vision replica is live", async () => {
	const row = job({ id: "job-index", tool: "source_index_vision" });
	const live = liveRunnerKinds([visionReplica()], [], NOW);
	await withEnv(V2, () => {
		assert.equal(toolHasLiveRunner(row.tool, row.args, live, { userId: "user-1", withinMs: 15 * MIN }), true);
		assert.equal(isPendingUnclaimed(row, NOW, live), false);
	});

	const db = fakeDb({ ...fleetTables([visionReplica()]), mcp_jobs: [job({ id: "job-index", tool: "source_index_vision" })] });
	const out = await withEnv(V2, () => sweepStalledJobs(db.client));
	assert.equal(out.pendingExpired, 0);
	assert.equal(out.pendingWaiting, 1);
	assert.equal(db.tables.mcp_jobs?.[0]?.status, "pending");
	assert.equal(db.of("mcp_jobs", "update").length, 0);
});

test("the same job fails once nothing that could index it has been seen for 20 minutes", async () => {
	const args = { __browserIndex: true, sourceId: "src-1" };
	const machines = [
		visionReplica({ lastSeenAt: NOW - 20 * MIN }),
		fullEditor({ lastSeenAt: NOW - 20 * MIN }),
		// Up, but neither indexes.
		comfyBox(),
		lightEditor(),
	];
	const presence = [
		tab({ last_seen_at: ago(20 * MIN) }),
		tab({ device_id: "dev-phone", capabilities: PHONE }),
		tab({ user_id: "user-2", device_id: "dev-other" }),
	];
	const live = liveRunnerKinds(machines, presence, NOW);
	const row = job({ id: "job-index", tool: "source_index_vision", args });
	await withEnv(V2, async () => {
		assert.equal(isPendingUnclaimed(row, NOW, live), true);
		// Seen 14 minutes ago is inside the window: it still waits.
		const recent = liveRunnerKinds([visionReplica({ lastSeenAt: NOW - 14 * MIN })], [], NOW);
		assert.equal(isPendingUnclaimed(row, NOW, recent), false);
		// So does the user's own desktop, seen a minute ago, for an index offered to the tab.
		const desk = liveRunnerKinds(machines, [tab({ last_seen_at: ago(MIN) })], NOW);
		assert.equal(isPendingUnclaimed(row, NOW, desk), false);

		const db = fakeDb({ ...fleetTables(machines, presence), mcp_jobs: [job({ id: "job-index", tool: "source_index_vision", args })] });
		const res = await resolvePendingUnclaimedJob(db.client, row, NOW, live);
		assert.equal(res.failed, true);
		assert.match(res.error, /^No vision machine that could run this job was online in the last 15m \(queued 180m\)\.$/);
		assert.equal(res.retryJobId, "retry-1", "one worker-only resubmit, as before");
		const [update] = db.of("mcp_jobs", "update");
		assert.equal(lt(update, "created_at"), new Date(NOW - 15 * MIN).toISOString(), "the guard is the no-runner window");
	});

	const db = fakeDb({ ...fleetTables(machines, presence), mcp_jobs: [job({ id: "job-index", tool: "source_index_vision", args })] });
	const out = await withEnv(V2, () => sweepStalledJobs(db.client));
	assert.equal(out.pendingExpired, 1);
	assert.equal(out.pendingRedispatched, 1);
	assert.equal(out.pendingWaiting, 0);
	assert.match(String(db.tables.mcp_jobs?.[0]?.error), /No vision machine/);
});

test("with JOB_EXPIRY_V2 off the pending rule is today's hour", async () => {
	const live = liveRunnerKinds([visionReplica()], [], NOW);
	for (const env of [V1, { JOB_EXPIRY_V2: "0" }]) {
		await withEnv(env, async () => {
			assert.equal(jobExpiryV2Enabled(), false);
			const old = job({ id: "j1", tool: "media_understand", created_at: ago(61 * MIN) });
			const young = job({ id: "j2", tool: "media_understand", created_at: ago(59 * MIN) });
			// A live runner changes nothing with the flag off.
			assert.equal(isPendingUnclaimed(old, NOW, live), true);
			assert.equal(isPendingUnclaimed(young, NOW, live), false);
			assert.equal(isPendingUnclaimed(job({ id: "j3", tool: "queue_qc_render", created_at: ago(11 * MIN) }), NOW), true);
			assert.equal(isPendingUnclaimed(job({ id: "j4", tool: "source_transcribe", created_at: ago(10 * HOUR) }), NOW), false);
		});
	}

	const db = fakeDb({ ...fleetTables([visionReplica()]), mcp_jobs: [job({ id: "job-old", tool: "media_understand" })] });
	const out = await withEnv(V1, () => sweepStalledJobs(db.client));
	assert.deepEqual(out, { scanned: 0, failed: 0, redispatched: 0, pendingExpired: 1, pendingRedispatched: 1 });
	const scan = db.statements.find((s) => s.table === "mcp_jobs" && s.filters.some(([n, a]) => n === "eq" && a[1] === "pending"));
	assert.ok(scan?.filters.some(([name]) => name === "limit"), "the old oldest-50 read");
	assert.ok(!scan?.filters.some(([name]) => name === "range" || name === "not"));
	// The resubmit's tab-fallback device read is today's; the liveness read asks by user list.
	const presenceByUsers = db.statements.filter(
		(s) => s.table === "device_sessions" && s.filters.some(([name, args]) => name === "in" && args[0] === "user_id"),
	);
	assert.equal(presenceByUsers.length, 0, "no liveness read");
	assert.match(String(db.tables.mcp_jobs?.[0]?.error), /^Queued for 180m without a machine claiming it\.$/);
});

test("a job waiting on a live job of its own user is still exempt", async () => {
	const dead = liveRunnerKinds([], [], NOW);
	await withEnv(V2, async () => {
		const parked = job({ id: "job-ideas", tool: "clip_generate_ideas", args: { __visionWait: "job-vision" } });
		const vision = job({ id: "job-vision", tool: "source_index_vision", status: "running" });
		assert.equal(isPendingUnclaimed(parked, NOW, dead), true, "no runner for its lane");
		const db = fakeDb({ mcp_jobs: [parked, vision] });
		const res = await resolvePendingUnclaimedJob(db.client, parked, NOW, dead);
		assert.equal(res.failed, false);
		assert.equal(db.of("mcp_jobs", "update").length, 0);

		// The render lane: the next render waits for the one running.
		const next = job({ id: "job-render-2", tool: "generate_run" });
		const running = job({ id: "job-render-1", tool: "template_render_video", status: "running" });
		const lane = fakeDb({ mcp_jobs: [next, running] });
		assert.equal((await resolvePendingUnclaimedJob(lane.client, next, NOW, dead)).failed, false);
		assert.equal(lane.of("mcp_jobs", "update").length, 0);
	});
});

// ─── The rest of the rule ───────────────────────────────────────────────────

test("a layout check keeps its ten minutes when no checking machine is up", async () => {
	const qc = job({ id: "job-qc", tool: "queue_qc_render", created_at: ago(11 * MIN) });
	await withEnv(V2, async () => {
		assert.equal(isPendingUnclaimed(qc, NOW, liveRunnerKinds([], [], NOW)), true);
		assert.equal(isPendingUnclaimed(job({ id: "q2", tool: "queue_qc_render", created_at: ago(9 * MIN) }), NOW, liveRunnerKinds([], [], NOW)), false);
		// A live replica with Qwen3-VL: it waits however long it has queued.
		const up = liveRunnerKinds([visionReplica()], [], NOW);
		assert.equal(isPendingUnclaimed(job({ id: "q3", tool: "queue_qc_render" }), NOW, up), false);
		assert.equal(
			pendingUnclaimedMessage(11 * MIN, "queue_qc_render", { windowMs: 10 * MIN }),
			"No checking machine came online in 11m, so the render was not checked.",
		);
	});
});

test("transcription never expires, and unmapped tools keep the hour", async () => {
	const dead = liveRunnerKinds([], [], NOW);
	await withEnv(V2, () => {
		for (const tool of ["source_transcribe", "project_transcribe", "editor_captions_from_audio"]) {
			assert.equal(isPendingUnclaimed(job({ id: tool, tool, created_at: ago(10 * HOUR) }), NOW, dead), false, tool);
		}
		assert.equal(laneForTool("social_plan_import"), null);
		assert.equal(isPendingUnclaimed(job({ id: "m1", tool: "social_plan_import", created_at: ago(30 * MIN) }), NOW, null), false);
		assert.equal(isPendingUnclaimed(job({ id: "m2", tool: "social_plan_import", created_at: ago(61 * MIN) }), NOW, null), true);
	});
});

test("without liveness a lane job waits for the sweep, and a failed fleet read keeps it waiting", async () => {
	await withEnv(V2, async () => {
		// mcp_job_status asks without liveness.
		assert.equal(isPendingUnclaimed(job({ id: "j", tool: "media_understand" }), NOW), false);

		const db = fakeDb(
			{
				...fleetTables([]),
				mcp_jobs: [
					job({ id: "job-lane", tool: "media_understand" }),
					job({ id: "job-server", tool: "social_plan_import", created_at: ago(2 * HOUR) }),
				],
			},
			{ fail: ["worker_instances"] },
		);
		const out = await sweepStalledJobs(db.client);
		assert.equal(out.pendingExpired, 1, "only the unmapped job, on its hour");
		const byId = new Map((db.tables.mcp_jobs ?? []).map((r) => [r.id, r]));
		assert.equal(byId.get("job-lane")?.status, "pending");
		assert.equal(byId.get("job-server")?.status, "error");
	});
});

test("the sweep pages past a waiting backlog, leaves transcription out, and reads liveness once", async () => {
	// 260 owners: their presence is read in chunks of 50.
	const backlog = Array.from({ length: 260 }, (_, i) =>
		job({
			id: `job-v${String(i).padStart(3, "0")}`,
			tool: "source_index_vision",
			user_id: `owner-${i}`,
			created_at: ago(5 * HOUR - i * 1_000),
		}),
	);
	const stt = job({ id: "job-stt", tool: "source_transcribe", created_at: ago(6 * HOUR) });
	// Newer than the whole backlog, in a lane with nothing up.
	const scene = job({ id: "job-scene", tool: "editor_animate_scene", user_id: "user-2", created_at: ago(HOUR) });
	const db = fakeDb({ ...fleetTables([visionReplica()]), mcp_jobs: [...backlog, stt, scene] });
	const out = await withEnv(V2, () => sweepStalledJobs(db.client));
	assert.equal(out.pendingExpired, 1);
	assert.equal(out.pendingWaiting, 260);
	const byId = new Map((db.tables.mcp_jobs ?? []).map((r) => [r.id, r]));
	assert.equal(byId.get("job-scene")?.status, "error");
	assert.match(String(byId.get("job-scene")?.error), /^No GPU machine that could run this job/);
	assert.equal(byId.get("job-stt")?.status, "pending");

	const pages = db.statements.filter((s) => s.table === "mcp_jobs" && s.filters.some(([name]) => name === "range"));
	assert.equal(pages.length, 2);
	assert.deepEqual(
		pages[0]?.filters.find(([name]) => name === "not")?.[1],
		["tool", "in", "(project_transcribe,source_transcribe,editor_captions_from_audio)"],
	);
	const firstUpdate = db.statements.findIndex((s) => s.table === "mcp_jobs" && s.op === "update");
	const reads = db.statements.slice(0, firstUpdate);
	assert.equal(reads.filter((s) => s.table === "worker_instances").length, 1, "one fleet read per sweep");
	assert.equal(reads.filter((s) => s.table === "device_sessions").length, 6, "presence in chunks of 50 users");
});

test("pins: a job pinned to a box or a device has only that runner", async () => {
	await withEnv(V2, () => {
		const fleet = [visionReplica(), fullEditor()];
		const live = liveRunnerKinds(fleet, [tab()], NOW);
		// Hard pins: a soft one lapses after JOB_SOFT_PIN_MS (test/job-lanes.test.ts).
		const pinnedDead = job({
			id: "p1",
			tool: "media_understand",
			args: { __instanceId: "clore-gone", __pinHard: true, mode: "describe" },
		});
		assert.equal(isPendingUnclaimed(pinnedDead, NOW, live), true, "the replica cannot take a job pinned elsewhere");
		const pinnedLive = job({
			id: "p2",
			tool: "media_understand",
			args: { __instanceId: "clore-80994", __pinHard: true, mode: "describe" },
		});
		assert.equal(isPendingUnclaimed(pinnedLive, NOW, live), false);

		const onDevice = job({ id: "p3", tool: "editor_add_text", args: { __deviceId: "dev-desktop" } });
		assert.equal(isPendingUnclaimed(onDevice, NOW, live), false);
		const goneDevice = liveRunnerKinds(fleet, [tab({ last_seen_at: ago(HOUR), disconnected_at: ago(40 * MIN) })], NOW);
		assert.equal(isPendingUnclaimed(onDevice, NOW, goneDevice), true, "the editor box cannot edit that tab's project");
	});
});

test("tab-only work waits for the user's desktop, not a box", async () => {
	await withEnv(V2, () => {
		const row = job({ id: "t1", tool: "source_index_vision", args: { __tabOnly: true } });
		assert.equal(isPendingUnclaimed(row, NOW, liveRunnerKinds([visionReplica(), fullEditor()], [], NOW)), true);
		assert.equal(isPendingUnclaimed(row, NOW, liveRunnerKinds([], [tab()], NOW)), false);
		assert.equal(isPendingUnclaimed(row, NOW, liveRunnerKinds([], [tab({ capabilities: PHONE })], NOW)), true);
	});
});

test("an owner held to a dedicated box is not served by the shared replicas", () => {
	const dedicated = comfyBox({ instanceId: "clore-dedicated", dedicatedUserId: "user-1" });
	const live = liveRunnerKinds([visionReplica(), dedicated], [], NOW);
	assert.deepEqual([...live.heldUsers], ["user-1"]);
	assert.equal(toolHasLiveRunner("source_index_vision", {}, live, { userId: "user-1" }), false);
	assert.equal(toolHasLiveRunner("source_index_vision", {}, live, { userId: "user-2" }), true);
	// Their own box still counts for its own lane.
	assert.equal(toolHasLiveRunner("editor_animate_scene", {}, live, { userId: "user-1" }), true);
	assert.equal(toolHasLiveRunner("editor_animate_scene", {}, live, { userId: "user-2" }), false);
});

test("runner coverage follows the pending scans", () => {
	const live = liveRunnerKinds(
		[visionReplica({ features: { vision_index: "pass" } }), lightEditor(), comfyBox(), machine({ instanceId: "salad-env", lastSeenAt: NOW })],
		[],
		NOW,
	);
	// The synthetic Salad row is always "seen now" and counts for nothing.
	assert.ok(!live.runners.some((r) => r.machine?.instanceId === "salad-env"));
	const has = (tool: string, args: Record<string, unknown> = {}) => toolHasLiveRunner(tool, args, live, { userId: "user-1" });
	assert.equal(has("source_index_vision"), true);
	assert.equal(has("source_index_speakers"), false, "this replica reports no voice models");
	assert.equal(has("media_understand", { mode: "describe" }), false, "nor Qwen3-VL");
	// This replica is on an image from before the CLIP files: it keeps the
	// index and is no runner for sentence windows or their search.
	assert.equal(has("source_search_vision", { model: SEGMENT_CLIP_MODEL }), false);
	assert.equal(has("source_search_vision"), false);
	assert.equal(has("source_index_segments"), false);
	const withClip = liveRunnerKinds([visionReplica({ features: { vision_index: "pass", segments_clip: "pass" } })], [], NOW);
	assert.equal(toolHasLiveRunner("source_search_vision", {}, withClip, { userId: "user-1" }), true, "a replica with the CLIP files searches");
	assert.equal(toolHasLiveRunner("source_index_segments", {}, withClip, { userId: "user-1" }), true);
	// Card meaning vectors have no runner among machines: only a person's
	// own tab makes them, whatever a replica on an older image still reports.
	assert.equal(has("source_embed_cards"), false);
	assert.equal(toolHasLiveRunner("source_embed_cards", {}, withClip, { userId: "user-1" }), false);
	const withText = liveRunnerKinds([visionReplica({ features: { vision_index: "pass", text_embed: "pass" } as never })], [], NOW);
	assert.equal(toolHasLiveRunner("source_embed_cards", {}, withText, { userId: "user-1" }), false, "a replica that still reports the retired text model embeds no cards");
	assert.equal(toolHasLiveRunner("source_embed_cards", { __browserIndex: true, __tabOnly: true }, withText, { userId: "user-1" }), false);
	assert.equal(toolHasLiveRunner("source_index_segments", {}, withText, { userId: "user-1" }), false, "and is no CLIP runner");
	assert.equal(has("editor_add_text"), true, "the light editor edits");
	assert.equal(has("editor_generate_portrait"), false, "but not the full editor's models");
	assert.equal(has("clip_generate_ideas"), false, "and runs no language model");
	assert.equal(has("editor_animate_scene"), true);
	const cordoned = liveRunnerKinds([comfyBox({ enabled: false }), comfyBox({ instanceId: "c2", status: "draining" })], [], NOW);
	assert.equal(toolHasLiveRunner("editor_animate_scene", {}, cordoned, { userId: "user-1" }), false);

	const editor = liveRunnerKinds([fullEditor()], [], NOW);
	assert.equal(toolHasLiveRunner("director_ask", {}, editor), true);
	assert.equal(toolHasLiveRunner("source_search_vision", { model: SEGMENT_CLIP_MODEL }, editor), true);
	assert.equal(toolHasLiveRunner("source_index_speakers", {}, editor), true, "the full editor's Chrome is the backup for who is talking");

	const desk = liveRunnerKinds([], [tab()], NOW);
	assert.equal(toolHasLiveRunner("director_ask", {}, desk, { userId: "user-1" }), false, "no tab handler");
	assert.equal(toolHasLiveRunner("generate_social_meta", {}, desk, { userId: "user-1" }), true);
	assert.equal(toolHasLiveRunner("generate_social_meta", {}, desk, { userId: "user-2" }), false, "someone else's tab");
	assert.equal(toolHasLiveRunner("generate_social_meta", { __workerOnly: true }, desk, { userId: "user-1" }), false);
	// A describe no box took is offered to the tab in place (lib/mcp/vision-fallback.ts).
	assert.equal(toolHasLiveRunner("media_understand", { mode: "describe", __sidecarJob: true }, desk, { userId: "user-1" }), true);
	assert.equal(toolHasLiveRunner("source_index_vision", {}, desk, { userId: "user-1" }), false, "the index needs the tab offer");
	const phone = liveRunnerKinds([], [tab({ capabilities: PHONE })], NOW);
	assert.equal(toolHasLiveRunner("generate_social_meta", {}, phone, { userId: "user-1" }), false);
	assert.equal(toolHasLiveRunner("editor_add_text", {}, phone, { userId: "user-1" }), true);
});

// ─── A language job handed to the 9B editor's loop (__comfyJob) ─────────────

const LANGUAGE_TOOLS = ["generate_social_meta", "clip_generate_ideas", "director_ask"];

test("a stamped language job counts the 9B editor box, whose controller runs it, and nothing else", () => {
	// The pending route stamps __comfyJob on every row it hands a machine's
	// loop, and the 9B editor's controller runs it outside any page (v1:
	// scheduler.ts pushComfy, workers/ai-image-video/src/controller.mjs).
	const nine = liveRunnerKinds([fullEditor()], [], NOW);
	for (const tool of LANGUAGE_TOOLS) {
		for (const args of [{}, { __comfyJob: true }, { __comfyJob: true, __workerOnly: true }, { __sidecarJob: true }]) {
			assert.equal(toolHasLiveRunner(tool, args, nine, { userId: "user-1" }), true, `${tool} ${JSON.stringify(args)}`);
		}
	}
	// Not the 4B tier or a 9B whose model failed; not the light editor, a
	// Comfy box, a vision replica, the user's tab or a box's worker page.
	const fourB = fullEditor({ llmTier: "qwen4b", features: { llm_qwen4b: "pass", webgpu_adapter: "pass", stt_whisper: "pass" } });
	const failed = fullEditor({ features: { llm_qwen9b: "fail", webgpu_adapter: "pass", stt_whisper: "pass" } });
	const pages = [tab(), tab({ device_id: "dev-worker", user_agent: WORKER_USER_AGENT })];
	const others = liveRunnerKinds([fourB, failed, lightEditor(), comfyBox(), visionReplica()], pages, NOW);
	for (const tool of LANGUAGE_TOOLS) {
		for (const args of [{ __comfyJob: true }, { __comfyJob: true, __workerOnly: true }]) {
			assert.equal(toolHasLiveRunner(tool, args, others, { userId: "user-1" }), false, `${tool} ${JSON.stringify(args)}`);
		}
	}
	// The user's tab still takes an unstamped one (it has no director_ask handler).
	assert.equal(toolHasLiveRunner("generate_social_meta", {}, others, { userId: "user-1" }), true);
	assert.equal(toolHasLiveRunner("director_ask", {}, others, { userId: "user-1" }), false);
	// The box's other lanes run in its Chrome page, which refuses the stamp.
	for (const tool of ["editor_add_text", "template_render_video", "source_transcribe", "media_understand"]) {
		assert.equal(toolHasLiveRunner(tool, {}, nine, { userId: "user-1" }), true, tool);
		assert.equal(toolHasLiveRunner(tool, { __comfyJob: true }, nine, { userId: "user-1" }), false, tool);
	}
});

test("JOB_EXPIRY_V2: a stamped language job waits while the 9B editor is up, and fails with the light editor alone", async () => {
	const args = { __comfyJob: true, __workerOnly: true };
	const row = job({ id: "job-meta", tool: "generate_social_meta", args });
	await withEnv(V2, async () => {
		assert.equal(isPendingUnclaimed(row, NOW, liveRunnerKinds([fullEditor()], [], NOW)), false);
		assert.equal(isPendingUnclaimed(row, NOW, liveRunnerKinds([lightEditor()], [tab()], NOW)), true);
		assert.equal(isPendingUnclaimed(row, NOW, liveRunnerKinds([fullEditor({ lastSeenAt: NOW - 20 * MIN })], [], NOW)), true);
		const ask = job({ id: "job-ask", tool: "director_ask", args: { __comfyJob: true } });
		assert.equal(isPendingUnclaimed(ask, NOW, liveRunnerKinds([fullEditor()], [], NOW)), false);

		const db = fakeDb({ ...fleetTables([fullEditor()]), mcp_jobs: [job({ id: "job-meta", tool: "generate_social_meta", args })] });
		const out = await sweepStalledJobs(db.client);
		assert.equal(out.pendingExpired, 0);
		assert.equal(out.pendingWaiting, 1);
		assert.equal(db.tables.mcp_jobs?.[0]?.status, "pending");
	});
	// With the flag off it is the hour, whoever is up.
	await withEnv(V1, () => {
		assert.equal(isPendingUnclaimed(row, NOW, liveRunnerKinds([fullEditor()], [], NOW)), true, "queued three hours");
		const young = job({ id: "job-young", tool: "generate_social_meta", args, created_at: ago(30 * MIN) });
		assert.equal(isPendingUnclaimed(young, NOW, liveRunnerKinds([lightEditor()], [], NOW)), false);
	});
});

test("lanes come from the pending-scan lists", () => {
	assert.equal(laneForTool("source_transcribe"), "transcribe");
	assert.equal(laneForTool("media_understand"), "vision_llm");
	assert.equal(laneForTool("source_index_moments"), "vision_llm");
	assert.equal(laneForTool("source_index_segments"), "vision_index");
	assert.equal(laneForTool("source_index_speakers"), "speakers");
	assert.equal(laneForTool("editor_compare_media"), "compare");
	assert.equal(laneForTool("set_generate_room"), "blender");
	assert.equal(laneForTool("editor_generate_image", { provider: "comfy" }), "comfy");
	assert.equal(laneForTool("editor_generate_image", { provider: "chrome" }), "editor");
	assert.equal(laneForTool("director_ask"), "language");
	assert.equal(laneForTool("template_render_video"), "render");
	assert.equal(laneForTool("editor_add_text"), "editor");
	assert.equal(laneForTool("template_author"), "editor");
	assert.equal(laneForTool("look_plan_ideas"), null);
	assert.equal(laneForTool(null), null);
});

test("the flags read the env", () => {
	assert.equal(jobExpiryV2Enabled({}), false);
	assert.equal(jobExpiryV2Enabled({ JOB_EXPIRY_V2: "1" }), true);
	assert.equal(jobExpiryV2Enabled({ JOB_EXPIRY_V2: " TRUE " }), true);
	assert.equal(jobExpiryV2Enabled({ JOB_EXPIRY_V2: "0" }), false);
	assert.equal(jobExpireNoRunnerMs({}), 15 * MIN);
	assert.equal(jobExpireNoRunnerMs({ JOB_EXPIRE_NO_RUNNER_MS: "300000" }), 5 * MIN);
	assert.equal(jobExpireNoRunnerMs({ JOB_EXPIRE_NO_RUNNER_MS: "10" }), MIN, "at least a minute");
	assert.equal(jobExpireNoRunnerMs({ JOB_EXPIRE_NO_RUNNER_MS: "soon" }), 15 * MIN);
});

test("the queue says which kind of machine a job waits for", async () => {
	const row = (over: Partial<QueueRow>): QueueRow => ({
		id: "job-q",
		tool: "source_index_vision",
		status: "pending",
		args: {},
		progress: null,
		queue_position: null,
		created_at: new Date(Date.now() - 5 * MIN).toISOString(),
		updated_at: new Date(Date.now() - 5 * MIN).toISOString(),
		started_at: null,
		...over,
	});
	const label = (r: QueueRow, siblings: QueueRow[] = []) => {
		const item = jobQueueItemFromRow(r);
		const items = [item, ...siblings.map((s) => jobQueueItemFromRow(s))];
		return decorateQueueJob(item, items, r).waitingOnLabel;
	};
	await withEnv(V2, () => {
		assert.equal(label(row({})), "a vision machine");
		assert.equal(label(row({ tool: "editor_animate_scene" })), "a GPU machine");
		assert.equal(label(row({ created_at: new Date().toISOString() })), null, "not in the first minute");
		assert.equal(label(row({ status: "running" })), null);
		assert.equal(label(row({ tool: "social_plan_import" })), null);
		// A job ahead of it is named instead.
		const running = row({ id: "job-r1", tool: "template_render_video", status: "running" });
		const next = row({ tool: "generate_run" });
		const ahead = waitingOn(jobQueueItemFromRow(next), [jobQueueItemFromRow(next), jobQueueItemFromRow(running)]);
		assert.ok(ahead, "the next render waits on the running one");
		assert.equal(label(next, [running]), ahead.label);
		assert.equal(
			queueMachineWait(
				{ tool: "clip_generate_ideas", status: "pending", args: { __visionWait: "job-v" }, createdAt: row({}).created_at },
				[{ id: "job-v", status: "running" }],
			),
			null,
			"parked on a live vision run",
		);
	});
	await withEnv(V1, () => {
		assert.equal(label(row({})), null);
	});
});

test("a person's own Space counts as a live runner for their keyed clip ideas and their transcripts, for them only", () => {
	const space = lightEditor({
		instanceId: "hfspace-user-1",
		provider: "hf_space",
		dedicatedUserId: "user-1",
	});
	const live = liveRunnerKinds([space], [], NOW);
	const ideas = { fileId: "f1", __comfyJob: true };
	// Handed to the Space's loop (stamped __comfyJob): still a runner, so the 15-minute expiry waits.
	assert.equal(toolHasLiveRunner("clip_generate_ideas", ideas, live, { userId: "user-1" }), true);
	assert.equal(toolHasLiveRunner("generate_social_meta", {}, live, { userId: "user-1" }), true);
	assert.equal(toolHasLiveRunner("source_transcribe", { fileId: "f1" }, live, { userId: "user-1" }), true);
	// Nobody else's work.
	assert.equal(toolHasLiveRunner("clip_generate_ideas", ideas, live, { userId: "user-2" }), false);
	assert.equal(toolHasLiveRunner("source_transcribe", { fileId: "f1" }, live, { userId: "user-2" }), false);
	// Other language work is still the 9B editor's.
	assert.equal(toolHasLiveRunner("director_ask", {}, live, { userId: "user-1" }), false);
});

test("a shared light editor takes no HighLevel workflow's keyed clip ideas and no one's transcripts", () => {
	const live = liveRunnerKinds([lightEditor()], [], NOW);
	// A workflow's writing runs on its scope's own machine only, never one of this site's.
	assert.equal(toolHasLiveRunner("clip_generate_ideas", { fileId: "f1", __workflowKey: "stamp" }, live, { userId: "user-1" }), false);
	assert.equal(toolHasLiveRunner("clip_generate_ideas", { fileId: "f1" }, live, { userId: "user-1" }), false);
	assert.equal(toolHasLiveRunner("source_transcribe", { fileId: "f1" }, live, { userId: "user-1" }), false);
});
