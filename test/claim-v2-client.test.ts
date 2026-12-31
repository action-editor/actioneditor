/**
 * The machine side of claim v2 (workers/ai-image-video/src/claim-v2-client.mjs):
 * the claim request and reply against the route's own types and parser
 * (lib/fleet/claim-v2.ts, lib/fleet/claim-v2-flags.ts), the renew contract
 * PATCH /api/worker/jobs { jobId, renew: { epoch, progress? } } →
 * { state, leaseUntil }, the fallback to today's beat, release and finish,
 * and the files the transcribe image and the runtime pack must carry.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type ClaimedJobV2, type ClaimV2Reply, parseClaimV2Body } from "../lib/fleet/claim-v2";
import { claimV2ReplyFor } from "../lib/fleet/claim-v2-flags";
import type { MachineView } from "../lib/fleet/types";
import { buildWorkerRuntimePack } from "../lib/fleet/worker-runtime-pack";
import { laneLeaseMs } from "../lib/mcp/job-lanes";
import {
	BEAT_EVERY_MS,
	CLAIM_LONG_POLL_MS,
	CLAIM_MAX_WAIT_MS,
	RENEW_EVERY_MS,
	RENEW_RETRY_MS,
	RENEW_STATES,
	claimResult,
	claimV2FromPending,
	createClaimV2Client,
	jobFromClaim,
	leaseEpochOf,
	renewIntervalMs,
	renewOutcome,
	renewStopsJob,
	withLeaseEpoch,
} from "../workers/ai-image-video/src/claim-v2-client.mjs";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

type Call = { url: string; init?: RequestInit; body: Record<string, unknown> };
type Reply = { status?: number; body?: unknown; throws?: Error };

function fakeFetch(replies: (call: Call) => Reply | Promise<Reply>) {
	const calls: Call[] = [];
	const fetchImpl = async (url: string, init?: RequestInit) => {
		const call = { url, init, body: init?.body ? JSON.parse(String(init.body)) : {} };
		calls.push(call);
		const r = await replies(call);
		if (r.throws) throw r.throws;
		const status = r.status ?? 200;
		return { ok: status >= 200 && status < 300, status, json: async () => r.body ?? {} } as unknown as Response;
	};
	return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

async function flush() {
	for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

/** Timers that fire only when the test advances the clock. */
function fakeClock(start = 1_000_000) {
	let t = start;
	let nextId = 1;
	const timers = new Map<number, { at: number; fn: () => void }>();
	return {
		now: () => t,
		setTimeout: ((fn: () => void, ms = 0) => {
			const id = nextId++;
			timers.set(id, { at: t + Math.max(0, ms), fn });
			return id;
		}) as unknown as typeof setTimeout,
		clearTimeout: ((id: number) => {
			timers.delete(id);
		}) as unknown as typeof clearTimeout,
		pending: () => [...timers.values()].map((x) => x.at - t).sort((a, b) => a - b),
		async advance(ms: number) {
			const end = t + ms;
			for (;;) {
				let id = -1;
				let next: { at: number; fn: () => void } | null = null;
				for (const [k, timer] of timers) {
					if (timer.at <= end && (!next || timer.at < next.at)) {
						next = timer;
						id = k;
					}
				}
				if (!next) break;
				t = next.at;
				timers.delete(id);
				next.fn();
				await flush();
			}
			t = end;
			await flush();
		},
	};
}

function clientWith(fetchImpl: typeof fetch, clock = fakeClock(), over: Record<string, unknown> = {}) {
	return createClaimV2Client({
		appBaseUrl: "https://app.example/",
		controlToken: "tok",
		instanceId: "salad-transcribe-1",
		runnerKind: "salad_transcribe",
		fetch: fetchImpl,
		now: clock.now,
		setTimeout: clock.setTimeout,
		clearTimeout: clock.clearTimeout,
		...over,
	});
}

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

const transcribeBox = machine({
	instanceId: "salad-transcribe-1",
	imageFamily: "transcribe",
	imageTag: "transcribe-sha-1",
	features: { stt_whisper: "pass" },
});
// The vision server heartbeats gpu_mode "llm" (workers/vision/src/server.mjs).
const visionBox = machine({
	instanceId: "salad-vision-1",
	imageFamily: "vision",
	imageTag: "vision-sha-1",
	gpuMode: "llm",
	features: { llm_qwen38_vision: "pass", vision_index: "pass", speakers: "pass" },
});
const ENV = {
	JOB_CLAIM_V2_FAMILIES: "transcribe,vision",
	PUBLIC_SUPABASE_URL: "https://proj.supabase.co",
	PUBLIC_SUPABASE_ANON_KEY: "anon-key",
};

test("the pending reply's claimV2, as the app builds it, turns v2 on for the matching runner kind only", () => {
	const field = claimV2ReplyFor(transcribeBox, ENV);
	assert.ok(field?.enabled);
	// Through JSON, as the box reads it.
	const body = JSON.parse(JSON.stringify({ transcribeJobs: [], claimV2: field }));
	assert.deepEqual(claimV2FromPending(body, "salad_transcribe"), {
		enabled: true,
		runnerKind: "salad_transcribe",
		lanes: ["transcribe"],
	});
	const other = claimV2FromPending(body, "salad_vision");
	assert.equal(other?.enabled, false);
	assert.equal(other?.mismatch, true);
	assert.match(String(other?.reason), /salad_transcribe, not salad_vision/);
	assert.equal(claimV2FromPending(body, "")?.enabled, false, "a loop with no runner kind never moves");
	// The vision replica's lanes come from its features, not its gpu_mode.
	const vision = claimV2FromPending({ claimV2: claimV2ReplyFor(visionBox, ENV) }, "salad_vision");
	assert.equal(vision?.enabled, true);
	assert.deepEqual(vision?.lanes, ["vision_llm", "vision_index", "speakers"]);
	// Not listed: { enabled: false }. Nobody on v2: no field at all.
	assert.deepEqual(claimV2FromPending({ claimV2: claimV2ReplyFor(visionBox, { JOB_CLAIM_V2_FAMILIES: "transcribe" }) }, "salad_vision"), {
		enabled: false,
		reason: "this machine is not on v2",
	});
	assert.equal(claimV2FromPending(JSON.parse(JSON.stringify({ claimV2: claimV2ReplyFor(visionBox, {}) })), "salad_vision"), null);
	assert.equal(claimV2FromPending(null, "salad_vision"), null);
	// A reply from an app that still names a wake socket: the field is ignored.
	const old = claimV2FromPending(
		{ claimV2: { ...field, wake: { url: "wss://x/realtime/v1/websocket", apikey: "k", topics: ["lane:transcribe"] } } },
		"salad_transcribe",
	);
	assert.deepEqual(old, { enabled: true, runnerKind: "salad_transcribe", lanes: ["transcribe"] });
});

test("the claim body is what the route parses, clamped to its limits", async () => {
	const { calls, fetchImpl } = fakeFetch(() => ({ body: { v2: true, jobs: [] } }));
	const client = clientWith(fetchImpl);
	await client.claim({ limit: 2, waitMs: CLAIM_LONG_POLL_MS });
	assert.equal(calls[0].url, "https://app.example/api/worker/claim?instanceId=salad-transcribe-1");
	assert.equal(calls[0].init?.method, "POST");
	assert.equal((calls[0].init?.headers as Record<string, string>).Authorization, "Bearer tok");
	assert.ok(calls[0].init?.signal, "the claim carries a timeout");
	const parsed = parseClaimV2Body(calls[0].body, "salad-transcribe-1");
	assert.ok("request" in parsed);
	assert.deepEqual(parsed.request, {
		instanceId: "salad-transcribe-1",
		runnerKind: "salad_transcribe",
		lanes: null,
		limit: 2,
		waitMs: 10_000,
		textLlm: false,
	});
	await client.claim({ limit: 50, waitMs: 99_000, lanes: ["transcribe", "transcribe"], textLlm: true });
	assert.deepEqual(calls[1].body, {
		instanceId: "salad-transcribe-1",
		runnerKind: "salad_transcribe",
		limit: 10,
		waitMs: CLAIM_MAX_WAIT_MS,
		lanes: ["transcribe"],
		textLlm: true,
	});
	await client.claim({ limit: 0 });
	assert.equal(calls[2].body.limit, 1);
	assert.equal(calls[2].body.waitMs, 0);
	// A client with no runner kind lets the registry decide (T12's controller may).
	const anyKind = createClaimV2Client({ appBaseUrl: "https://app.example", controlToken: "tok", instanceId: "clore-1", fetch: fetchImpl });
	await anyKind.claim({});
	assert.equal("runnerKind" in calls[3].body, false);
});

test("a claim reply's jobs come back held, with their epoch, lease and resume", async () => {
	const job: ClaimedJobV2 = {
		jobId: "j1",
		tool: "source_transcribe",
		args: { url: "https://x/a.mp3", resume: { chunksDone: 2, transcript: { words: [{ w: "hi" }] } } },
		userId: "u1",
		lane: "transcribe",
		leaseMs: laneLeaseMs("transcribe"),
		epoch: 3,
		pipelineId: null,
		adoptedFrom: "salad-transcribe-0",
		resume: { chunksDone: 2, transcript: { words: [{ w: "hi" }] } },
	};
	const reply: ClaimV2Reply = {
		v2: true,
		runnerKind: "salad_transcribe",
		lanes: ["transcribe"],
		jobs: [job],
	};
	const { fetchImpl } = fakeFetch(() => ({ body: reply }));
	const out = await clientWith(fetchImpl).claim({ limit: 1 });
	assert.equal(out.ok, true);
	assert.equal(out.v2, true);
	assert.equal(out.runnerKind, "salad_transcribe");
	assert.deepEqual(out.lanes, ["transcribe"]);
	assert.equal("wake" in out, false);
	assert.equal(out.jobs.length, 1);
	assert.equal(out.jobs[0].jobId, "j1");
	assert.equal(out.jobs[0].epoch, 3);
	assert.equal(out.jobs[0].leaseMs, 180_000);
	assert.equal(out.jobs[0].lane, "transcribe");
	assert.equal(out.jobs[0].adoptedFrom, "salad-transcribe-0");
	assert.deepEqual(out.jobs[0].resume, job.resume);
	assert.deepEqual(out.jobs[0].args, job.args);

	const refused: ClaimV2Reply = { v2: false, jobs: [], reason: "this machine is not on v2" };
	const no = claimResult({ ok: true, status: 200, body: refused });
	assert.equal(no.v2, false);
	assert.equal(no.reason, "this machine is not on v2");
	assert.deepEqual(no.jobs, []);
	const failed = claimResult({ ok: false, status: 500, body: { v2: true, jobs: [job] }, error: "boom" });
	assert.equal(failed.v2, false, "only a 2xx counts");
	assert.deepEqual(failed.jobs, []);
	assert.equal(failed.error, "boom");
	assert.equal(jobFromClaim({ tool: "x" }), null);
	assert.deepEqual(jobFromClaim({ jobId: "a", args: [1], leaseEpoch: "2", leaseMs: "nope" }), {
		jobId: "a",
		args: {},
		leaseEpoch: "2",
		epoch: 2,
		leaseMs: null,
		lane: null,
	});
});

test("renew answers: each state, today's lost and cancelled flags, a 400 and a reply with no state", () => {
	for (const state of RENEW_STATES) {
		assert.deepEqual(renewOutcome({ ok: true, status: 200, body: { state, leaseUntil: "2026-11-08T12:03:00Z" } }), {
			kind: "state",
			state,
			leaseUntil: "2026-11-08T12:03:00Z",
		});
	}
	assert.deepEqual(renewStopsJob("lost") && renewStopsJob("cancelled") && renewStopsJob("done") && renewStopsJob("missing"), true);
	assert.equal(renewStopsJob("ok") || renewStopsJob("error") || renewStopsJob("paused"), false);
	// A state on a non-2xx is still the answer.
	assert.equal(renewOutcome({ ok: false, status: 409, body: { state: "lost" } }).state, "lost");
	// Today's route answers a renew as a plain write: its flags still say who holds the row.
	assert.deepEqual(renewOutcome({ ok: true, status: 200, body: { ok: true, skipped: true, lost: true } }), {
		kind: "state",
		state: "lost",
		leaseUntil: null,
		legacy: true,
	});
	assert.equal(renewOutcome({ ok: true, status: 200, body: { ok: true, skipped: true, cancelled: true } }).state, "cancelled");
	assert.equal(renewOutcome({ ok: true, status: 200, body: { ok: true } }).kind, "unsupported");
	assert.equal(renewOutcome({ ok: true, status: 200, body: { ok: true, skipped: true, cancelled: false } }).kind, "unsupported");
	assert.equal(renewOutcome({ ok: true, status: 200, body: { state: "held" } }).kind, "unsupported");
	assert.deepEqual(renewOutcome({ ok: false, status: 400, body: { error: "renew.epoch required" }, error: "renew.epoch required" }), {
		kind: "unsupported",
		why: "http 400: renew.epoch required",
	});
	assert.deepEqual(renewOutcome({ ok: false, status: 503, body: {}, error: "busy" }), { kind: "failed", why: "http 503: busy" });
	assert.deepEqual(renewOutcome({ ok: false, status: 0, body: {}, error: "ETIMEDOUT" }), { kind: "failed", why: "no answer: ETIMEDOUT" });
});

test("a renew names the job's epoch and any progress, and needs an epoch to be sent", async () => {
	const { calls, fetchImpl } = fakeFetch(() => ({ body: { state: "ok", leaseUntil: "2026-11-08T12:03:00Z" } }));
	const client = clientWith(fetchImpl);
	const res = await client.renew({ jobId: "j1", epoch: 4 }, { progress: { progress: 40, message: "Cloud · Chunk 4 of 10" } });
	assert.equal(res.kind, "state");
	assert.equal(res.state, "ok");
	assert.equal(calls[0].url, "https://app.example/api/worker/jobs?instanceId=salad-transcribe-1");
	assert.equal(calls[0].init?.method, "PATCH");
	assert.deepEqual(calls[0].body, {
		jobId: "j1",
		renew: { epoch: 4, progress: { progress: 40, message: "Cloud · Chunk 4 of 10" } },
		instance_id: "salad-transcribe-1",
	});
	await client.renew({ jobId: "j1", epoch: 4 });
	assert.deepEqual(calls[1].body, { jobId: "j1", renew: { epoch: 4 }, instance_id: "salad-transcribe-1" });
	const none = await client.renew({ jobId: "j1" });
	assert.equal(none.kind, "unsupported");
	assert.equal(calls.length, 2, "no renew goes out with a made-up epoch");
});

test("the renew cadence is the site's 10 s check-in, or a third of a shorter lease", () => {
	assert.equal(RENEW_EVERY_MS, 10_000);
	assert.equal(renewIntervalMs(laneLeaseMs("transcribe")), 10_000);
	assert.equal(renewIntervalMs(laneLeaseMs("vision_llm")), 10_000);
	assert.equal(renewIntervalMs(laneLeaseMs("speakers")), 10_000);
	assert.equal(renewIntervalMs(undefined), 10_000);
	assert.equal(renewIntervalMs(600_000), 10_000);
	assert.equal(renewIntervalMs(15_000), 5_000);
	assert.equal(renewIntervalMs(1_500), 1_000);
	assert.equal(leaseEpochOf({ epoch: 3 }), 3);
	assert.equal(leaseEpochOf({ leaseEpoch: "4" }), 4);
	assert.equal(leaseEpochOf({ epoch: 0 }), 0);
	for (const bad of [{ epoch: -1 }, { epoch: 1.5 }, { epoch: "x" }, { epoch: null }, {}, null]) {
		assert.equal(leaseEpochOf(bad), null, JSON.stringify(bad));
	}
});

test("startRenewing renews on the cadence, retries 12 s after a failure, and stops on lost", async () => {
	const clock = fakeClock();
	const replies: Reply[] = [];
	const { calls, fetchImpl } = fakeFetch(() => replies.shift() ?? { body: { state: "ok" } });
	const client = clientWith(fetchImpl, clock);
	const states: string[] = [];
	const fails: Array<{ why: string; fails: number }> = [];
	const renewer = client.startRenewing(
		{ jobId: "j1", epoch: 2, leaseMs: 120_000 },
		{ onState: (s: string) => states.push(s), onFail: (f: { why: string; fails: number }) => fails.push(f) },
	);
	assert.equal(renewer.mode, "renew");
	assert.deepEqual(clock.pending(), [10_000], "the claim took the lease; the first renew is one check-in away");
	await clock.advance(9_999);
	assert.equal(calls.length, 0);
	await clock.advance(1);
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].body.renew, { epoch: 2 });
	assert.deepEqual(states, ["ok"]);
	replies.push({ status: 503, body: { error: "busy" } }, { throws: new Error("socket hang up") });
	await clock.advance(10_000);
	assert.equal(calls.length, 2);
	assert.deepEqual(fails.map((f) => [f.why, f.fails]), [["http 503: busy", 1]]);
	assert.deepEqual(clock.pending(), [RENEW_RETRY_MS]);
	await clock.advance(RENEW_RETRY_MS);
	assert.equal(calls.length, 3);
	assert.deepEqual(fails.map((f) => [f.why, f.fails]), [
		["http 503: busy", 1],
		["no answer: socket hang up", 2],
	]);
	await clock.advance(RENEW_RETRY_MS);
	assert.equal(calls.length, 4);
	assert.equal(renewer.fails, 0, "a good renew resets the count");
	assert.deepEqual(clock.pending(), [10_000]);
	replies.push({ body: { state: "lost", leaseUntil: null } });
	await clock.advance(10_000);
	assert.deepEqual(states, ["ok", "ok", "lost"]);
	assert.equal(renewer.mode, "stopped");
	assert.deepEqual(clock.pending(), [], "nothing renews a lost job");
});

test("cancelled, done and missing stop the renewer; error and paused keep it renewing", async () => {
	for (const state of ["cancelled", "done", "missing", "error", "paused"]) {
		const clock = fakeClock();
		const { calls, fetchImpl } = fakeFetch(() => ({ body: { state } }));
		const seen: string[] = [];
		const renewer = clientWith(fetchImpl, clock).startRenewing(
			{ jobId: "j", epoch: 1, leaseMs: 180_000 },
			{ onState: (s: string) => seen.push(s) },
		);
		await clock.advance(10_000);
		await clock.advance(10_000);
		const stops = state === "cancelled" || state === "done" || state === "missing";
		assert.equal(calls.length, stops ? 1 : 2, state);
		assert.equal(renewer.mode, stops ? "stopped" : "renew", state);
		assert.deepEqual(seen, stops ? [state] : [state, state]);
		renewer.stop();
	}
});

test("a route without the renew branch (a 400, or no state) gets the beat at once and every 10 s", async () => {
	for (const reply of [{ status: 400, body: { error: "unknown field renew" } }, { body: { ok: true } }] as Reply[]) {
		const clock = fakeClock();
		const { calls, fetchImpl } = fakeFetch(() => reply);
		let beats = 0;
		const unsupported: string[] = [];
		const renewer = clientWith(fetchImpl, clock).startRenewing(
			{ jobId: "j", epoch: 1, leaseMs: 180_000 },
			{
				beat: async () => {
					beats += 1;
				},
				onUnsupported: ({ why }: { why: string }) => unsupported.push(why),
			},
		);
		await clock.advance(10_000);
		assert.equal(calls.length, 1, "one renew, then beats");
		assert.equal(beats, 1, "the first beat goes at once");
		assert.equal(renewer.mode, "beat");
		assert.equal(unsupported.length, 1);
		await clock.advance(BEAT_EVERY_MS * 3);
		assert.equal(beats, 4);
		assert.equal(calls.length, 1, "no renew tried again for this job");
		renewer.stop();
		await clock.advance(BEAT_EVERY_MS * 3);
		assert.equal(beats, 4);
	}
	// A job with no epoch is beaten from the start.
	const clock = fakeClock();
	const { calls, fetchImpl } = fakeFetch(() => ({ body: { state: "ok" } }));
	let beats = 0;
	const renewer = clientWith(fetchImpl, clock).startRenewing(
		{ jobId: "j", leaseMs: 120_000 },
		{
			beat: () => {
				beats += 1;
			},
		},
	);
	assert.equal(renewer.mode, "beat");
	await clock.advance(BEAT_EVERY_MS);
	assert.equal(beats, 1);
	assert.equal(calls.length, 0);
});

test("setEpoch moves renews to the new lease, and an answer about the old one is dropped", async () => {
	const clock = fakeClock();
	let release: (r: Reply) => void = () => {};
	const { calls, fetchImpl } = fakeFetch((call) => {
		if ((call.body.renew as { epoch: number }).epoch === 1) {
			return new Promise<Reply>((r) => {
				release = r;
			});
		}
		return { body: { state: "ok" } };
	});
	const states: string[] = [];
	const renewer = clientWith(fetchImpl, clock).startRenewing(
		{ jobId: "j", epoch: 1, leaseMs: 180_000 },
		{ onState: (s: string) => states.push(s) },
	);
	await clock.advance(60_000);
	assert.equal(calls.length, 1);
	renewer.setEpoch(2);
	assert.equal(renewer.epoch, 2);
	release({ body: { state: "lost" } });
	await flush();
	assert.deepEqual(states, [], "the old epoch's lost does not stop the job");
	await clock.advance(0);
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[1].body.renew, { epoch: 2 });
	assert.deepEqual(states, ["ok"]);
	renewer.setEpoch("nope");
	assert.equal(renewer.epoch, 2);
	renewer.stop();
});

test("release and finish name the epoch; a release the route does not know is reported as such", async () => {
	const replies: Reply[] = [{ body: { state: "released" } }, { body: { ok: true } }, { body: { state: "lost" } }, { body: { ok: true } }];
	const { calls, fetchImpl } = fakeFetch(() => replies.shift() ?? { body: {} });
	const client = clientWith(fetchImpl);
	const job = { jobId: "j1", epoch: 5 };
	assert.deepEqual(await client.release(job, { notBeforeMs: 30_000, argsPatch: { __visionWait: "v1" } }), {
		released: true,
		state: "released",
		status: 200,
	});
	assert.deepEqual(calls[0].body, {
		jobId: "j1",
		release: { epoch: 5, notBeforeMs: 30_000, argsPatch: { __visionWait: "v1" } },
		instance_id: "salad-transcribe-1",
	});
	const sentRelease: unknown = calls[0].body.release;
	assert.notEqual(sentRelease, true, "never today's release: true (a clip-idea put-back)");
	assert.deepEqual(await client.release(job), { released: false, state: null, status: 200 });
	assert.deepEqual(calls[1].body.release, { epoch: 5 });
	assert.deepEqual(await client.release(job), { released: false, state: "lost", status: 200 });
	assert.deepEqual(await client.release({ jobId: "j2" }), { released: false, state: null, status: 0, error: "no lease epoch" });
	assert.equal(calls.length, 3);

	await client.finish(job, { status: "done", result: { text: "hi" }, durationMs: 1234.4 });
	assert.deepEqual(calls[3].body, {
		jobId: "j1",
		status: "done",
		result: { text: "hi" },
		duration_ms: 1234,
		leaseEpoch: 5,
		instance_id: "salad-transcribe-1",
	});
	const bad = await client.finish(job, { status: "running" });
	assert.equal(bad.ok, false);
	assert.equal(calls.length, 4);
});

test("withLeaseEpoch adds the epoch to a job's last write only", () => {
	const done = { jobId: "j", status: "done", result: {} };
	assert.deepEqual(withLeaseEpoch(done, 3, "j"), { ...done, leaseEpoch: 3 });
	assert.deepEqual(withLeaseEpoch({ jobId: "j", status: "error", error: "x" }, 3), { jobId: "j", status: "error", error: "x", leaseEpoch: 3 });
	const running = { jobId: "j", status: "running", claimed_by: "me" };
	assert.equal(withLeaseEpoch(running, 3, "j"), running);
	const chunk = { jobId: "j", visionChunk: {} };
	assert.equal(withLeaseEpoch(chunk, 3, "j"), chunk);
	assert.equal(withLeaseEpoch(done, 3, "other"), done, "another job's write is left alone");
	assert.equal(withLeaseEpoch(done, null, "j"), done);
	const named = { jobId: "j", status: "done", leaseEpoch: 9 };
	assert.equal(withLeaseEpoch(named, 3, "j"), named);
	assert.equal(withLeaseEpoch(null, 3), null);
});

test("no call throws: no answer, a bad body, or no configuration", async () => {
	const { fetchImpl } = fakeFetch(() => ({ throws: Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } }) }));
	const client = clientWith(fetchImpl);
	const claim = await client.claim({});
	assert.equal(claim.ok, false);
	assert.equal(claim.status, 0);
	assert.equal(claim.error, "ECONNRESET");
	assert.equal(claim.v2, false);
	assert.equal((await client.renew({ jobId: "j", epoch: 1 })).kind, "failed");
	const odd = fakeFetch(() => ({ status: 200, body: ["not", "an", "object"] }));
	assert.equal((await clientWith(odd.fetchImpl).renew({ jobId: "j", epoch: 1 })).kind, "unsupported");
	const unset = createClaimV2Client({ appBaseUrl: "", controlToken: "", instanceId: "" });
	assert.deepEqual(await unset.patch({ jobId: "j" }), { ok: false, status: 0, body: {}, error: "not configured" });
});

test("the new modules import nothing, and the transcribe image, its workflow and the pack carry every loop module", () => {
	for (const file of ["workers/ai-image-video/src/claim-v2-client.mjs"]) {
		const src = read(file);
		assert.deepEqual([...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]), [], `${file} imports nothing`);
		assert.doesNotMatch(src, /\bimport\s*\(/, `${file} has no dynamic import`);
		assert.doesNotMatch(src, /\brequire\s*\(/, `${file} has no require`);
	}
	const loop = read("workers/ai-image-video/src/salad-job-loop.mjs");
	const loopImports = [...loop.matchAll(/from "\.\/([^"]+)"/g)].map((m) => m[1]);
	assert.deepEqual(loopImports, ["claim-v2-client.mjs", "drain-policy.mjs", "job-cancel.mjs", "wake-cadence.mjs"]);
	const docker = read("workers/transcribe/Dockerfile");
	const copy = docker.split("\n").find((l) => l.startsWith("COPY ") && l.includes("salad-job-loop.mjs"));
	assert.ok(copy, "the Dockerfile copies the loop");
	const wf = read(".github/workflows/build-transcribe.yml");
	const pack = new Set(buildWorkerRuntimePack(ROOT).files.map((f) => f.path));
	for (const name of ["salad-job-loop.mjs", ...loopImports]) {
		assert.ok(copy.includes(`workers/ai-image-video/src/${name} `), `the transcribe image copies ${name}`);
		assert.ok(wf.includes(`"workers/ai-image-video/src/${name}"`), `${name} triggers the transcribe build`);
		assert.ok(pack.has(`src/${name}`), `the runtime pack carries ${name}`);
	}
	assert.match(wf, /# The six ai-image-video files the Dockerfile copies\./);
	// The vision image copies all of workers/ai-image-video/src and rebuilds on any change there.
	assert.match(read(".github/workflows/build-vision.yml"), /"workers\/ai-image-video\/src\/\*\*"/);
	// Both servers name their runner kind (lib/mcp/job-lanes.ts runnerKindForMachine).
	assert.match(read("workers/transcribe/src/server.mjs"), /runnerKind: "salad_transcribe"/);
	assert.match(read("workers/vision/src/server.mjs"), /runnerKind: "salad_vision"/);
});
