import assert from "node:assert/strict";
import { test } from "node:test";
import {
	adoptFromOf,
	argsWithResume,
	claimBody,
	createSaladJobLoop,
	pickJobs,
	RELEASE_HOLD_MS,
	resumeOf,
	shouldReportError,
	V2_RETRY_MS,
	WAKE_MIN_GAP_MS,
	withResume,
} from "../workers/ai-image-video/src/salad-job-loop.mjs";
import { JobCancelledError, jobSignal } from "../workers/ai-image-video/src/job-cancel.mjs";
import { readFileSync } from "node:fs";

type Call = { url: string; init?: RequestInit };

function fakeFetch(replies: (call: Call) => { status?: number; body?: unknown }) {
	const calls: Call[] = [];
	const fetchImpl = async (url: string, init?: RequestInit) => {
		const call = { url, init };
		calls.push(call);
		const r = replies(call);
		const status = r.status ?? 200;
		return {
			ok: status >= 200 && status < 300,
			status,
			json: async () => r.body ?? {},
		} as unknown as Response;
	};
	return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

const noTimers = {
	setTimeout: (() => 0) as unknown as typeof setTimeout,
	clearTimeout: () => {},
	setInterval: (() => 0) as unknown as typeof setInterval,
	clearInterval: () => {},
};

function loopWith(overrides: Record<string, unknown>, fetchImpl: typeof fetch) {
	return createSaladJobLoop({
		name: "t",
		instanceId: "salad-vision-new",
		appBaseUrl: "https://app.example/",
		controlToken: "tok",
		heartbeatParams: () => ({ family: "vision", gpuMode: "llm", maxContexts: "1" }),
		pendingKeys: ["comfyJobs"],
		ready: async () => ({ ok: true }),
		run: async () => {},
		fetch: fetchImpl,
		exit: () => {},
		log: () => {},
		warn: () => {},
		upSec: () => 5,
		...noTimers,
		...overrides,
	});
}

test("the claim names the holder it adopts from", () => {
	assert.equal(adoptFromOf({ args: { __adoptFrom: "salad-vision-old" } }), "salad-vision-old");
	assert.equal(adoptFromOf({ adoptFrom: "x" }), "x");
	assert.equal(adoptFromOf({ args: {} }), null);
	assert.deepEqual(claimBody({ jobId: "j", args: { __adoptFrom: "old" } }, "new", { progress: 5 }), {
		jobId: "j",
		status: "running",
		claimed_by: "new",
		adoptFrom: "old",
		progress: { progress: 5 },
	});
	assert.deepEqual(claimBody({ jobId: "j", args: {} }, "new"), { jobId: "j", status: "running", claimed_by: "new" });
});

test("pending jobs are read from the named keys, once each", () => {
	const body = { comfyJobs: [{ jobId: "a" }, { jobId: "a" }, { jobId: "b" }], transcribeJobs: [{ jobId: "c" }] };
	assert.deepEqual(pickJobs(body, ["comfyJobs"]).map((j) => j.jobId), ["a", "b"]);
	assert.deepEqual(pickJobs(body, ["transcribeJobs", "comfyJobs"]).map((j) => j.jobId), ["c", "a", "b"]);
	assert.deepEqual(pickJobs(null, ["comfyJobs"]), []);
});

test("a dying box and a cancelled job never write error", () => {
	assert.equal(shouldReportError({ stopping: true, error: new Error("x") }), false);
	assert.equal(shouldReportError({ stopping: false, error: new JobCancelledError() }), false);
	assert.equal(shouldReportError({ stopping: false, error: new Error("x") }), true);
});

test("a non-2xx PATCH is a reply, never a claim", async () => {
	const { calls, fetchImpl } = fakeFetch(() => ({ status: 401, body: { error: "unauthorized" } }));
	const loop = loopWith({}, fetchImpl);
	const reply = await loop.patchJob({ jobId: "j", status: "running" });
	assert.deepEqual(reply, { ok: false, status: 401, error: "unauthorized" });
	assert.equal(calls.length, 1);
	assert.match(calls[0].url, /\/api\/worker\/jobs\?instanceId=salad-vision-new$/);
	const sent = JSON.parse(String(calls[0].init?.body));
	assert.equal(sent.instance_id, "salad-vision-new");
	assert.equal((calls[0].init?.headers as Record<string, string>).Authorization, "Bearer tok");
	assert.ok(calls[0].init?.signal, "every fetch carries a timeout signal");
});

test("the tick claims with adoptFrom, runs, beats, and finishes without error on success", async () => {
	const patches: Array<Record<string, unknown>> = [];
	const { calls, fetchImpl } = fakeFetch((call) => {
		if (call.url.includes("/api/worker/pending")) {
			return {
				body: {
					comfyJobs: [
						{ jobId: "j1", tool: "source_index_vision", args: { __adoptFrom: "salad-vision-old" } },
						{ jobId: "j2", tool: "set_generate_room", args: {} },
					],
					transcribeJobs: [{ jobId: "t1" }],
				},
			};
		}
		if (call.url.includes("/api/worker/jobs")) {
			patches.push(JSON.parse(String(call.init?.body)));
			return { body: { ok: true } };
		}
		return { body: {} };
	});
	const ran: string[] = [];
	let pendingSeen: unknown = null;
	const loop = loopWith(
		{
			accept: (job: { tool: string }) => job.tool === "source_index_vision",
			onPending: (body: unknown) => {
				pendingSeen = body;
			},
			run: async (job: { jobId: string }) => {
				ran.push(job.jobId);
			},
		},
		fetchImpl,
	);
	await loop.tick();
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(ran, ["j1"], "only accepted jobs run");
	assert.ok(pendingSeen && (pendingSeen as { transcribeJobs: unknown[] }).transcribeJobs.length === 1);
	const claim = patches.find((p) => p.jobId === "j1" && p.status === "running");
	assert.ok(claim);
	assert.equal(claim.adoptFrom, "salad-vision-old");
	assert.equal(claim.claimed_by, "salad-vision-new");
	assert.ok(!patches.some((p) => p.status === "error"), "no error patch on success");
	assert.ok(calls.some((c) => c.url.includes("/api/worker/pending?") && c.url.includes("instanceId=salad-vision-new")));
	assert.equal(loop.activeCount(), 0);
});

test("a skipped claim does not run the job; a failure writes error once", async () => {
	const patches: Array<Record<string, unknown>> = [];
	const { fetchImpl } = fakeFetch((call) => {
		if (call.url.includes("/api/worker/pending")) {
			return { body: { comfyJobs: [{ jobId: "j1", tool: "media_understand", args: {} }] } };
		}
		if (call.url.includes("/api/worker/jobs")) {
			const body = JSON.parse(String(call.init?.body));
			patches.push(body);
			if (body.status === "running" && body.progress?.phase === "claimed" && body.jobId === "j1" && patches.length === 1) {
				return { body: { ok: true, skipped: true } };
			}
			return { body: { ok: true } };
		}
		return { body: {} };
	});
	let runs = 0;
	const loop = loopWith(
		{
			run: async () => {
				runs += 1;
				throw new Error("boom");
			},
		},
		fetchImpl,
	);
	await loop.tick();
	await new Promise((r) => setImmediate(r));
	assert.equal(runs, 0, "a skipped claim never runs");
	// Second tick: the claim is accepted, the run fails, error is written.
	await loop.tick();
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(runs, 1);
	const errors = patches.filter((p) => p.status === "error");
	assert.equal(errors.length, 1);
	assert.equal(errors[0].error, "boom");
});

test("SIGTERM saves open jobs, exits 0 and leaves the row running", async () => {
	const patches: Array<Record<string, unknown>> = [];
	const { fetchImpl } = fakeFetch((call) => {
		if (call.url.includes("/api/worker/pending")) {
			return { body: { comfyJobs: [{ jobId: "j1", tool: "source_index_moments", args: {} }] } };
		}
		if (call.url.includes("/api/worker/jobs")) {
			patches.push(JSON.parse(String(call.init?.body)));
			return { body: { ok: true } };
		}
		return { body: {} };
	});
	let release: () => void = () => {};
	const saved: string[] = [];
	let exitCode: number | null = null;
	const loop = loopWith(
		{
			run: () => new Promise<void>((resolve) => {
				release = resolve;
			}),
			onShutdown: async (job: { jobId: string }) => {
				saved.push(job.jobId);
			},
			exit: (code: number) => {
				exitCode = code;
			},
			setTimeout: ((fn: () => void) => {
				fn();
				return 0;
			}) as unknown as typeof setTimeout,
		},
		fetchImpl,
	);
	await loop.tick();
	await new Promise((r) => setImmediate(r));
	assert.equal(loop.activeCount(), 1);
	await loop.stop("SIGTERM");
	assert.deepEqual(saved, ["j1"]);
	assert.equal(exitCode, 0);
	assert.equal(loop.stopping, true);
	release();
	await new Promise((r) => setImmediate(r));
	assert.ok(!patches.some((p) => p.status === "error"), "the dying box never fails the job");
	assert.ok(!patches.some((p) => p.status === "done"));
});

test("a beat answered lost stops the job without writing error, and failed beats are logged", async () => {
	const patches: Array<Record<string, unknown>> = [];
	let beatReply: { status?: number; body?: unknown } = { status: 503, body: { error: "busy" } };
	const { fetchImpl } = fakeFetch((call) => {
		if (call.url.includes("/api/worker/pending")) {
			return { body: { comfyJobs: [{ jobId: "j1", tool: "source_index_speakers", args: {} }] } };
		}
		const body = JSON.parse(String(call.init?.body));
		patches.push(body);
		if (body.progress?.phase === "claimed") return { body: { ok: true } };
		return beatReply;
	});
	let beatFn: (() => void) | null = null;
	const warnings: string[] = [];
	const logs: string[] = [];
	let stoppedBy: unknown = null;
	const loop = loopWith(
		{
			setInterval: ((fn: () => void) => {
				beatFn = fn;
				return 1;
			}) as unknown as typeof setInterval,
			warn: (...a: unknown[]) => warnings.push(a.join(" ")),
			log: (...a: unknown[]) => logs.push(a.join(" ")),
			run: () =>
				new Promise((_resolve, reject) => {
					const signal = jobSignal();
					signal?.addEventListener("abort", () => {
						stoppedBy = signal.reason;
						reject(signal.reason);
					});
				}),
		},
		fetchImpl,
	);
	await loop.tick();
	assert.equal(loop.activeCount(), 1);
	assert.ok(beatFn, "a beat timer runs");
	(beatFn as unknown as () => void)();
	await new Promise((r) => setTimeout(r, 5));
	assert.ok(
		warnings.some((w) => /claim beat failed \(http 503: busy\) for j1: 1 in a row, last good \d+s ago/.test(w)),
		warnings.join("\n"),
	);
	beatReply = { body: { ok: true, skipped: true, lost: true } };
	(beatFn as unknown as () => void)();
	await new Promise((r) => setTimeout(r, 5));
	assert.ok(stoppedBy instanceof JobCancelledError, "the job's signal fired");
	assert.ok(warnings.some((w) => /j1 is held by another box now/.test(w)));
	assert.ok(logs.some((l) => /stopped: another box holds it/.test(l)));
	assert.equal(loop.activeCount(), 0);
	assert.ok(!patches.some((p) => p.status === "error"), "no error write for a lost job");
});

test("a busy box polls less often: idle 15 s, part busy 45 s, full 60 s", async () => {
	const { BUSY_POLL_MS, nextPollMs } = await import("../workers/ai-image-video/src/drain-policy.mjs");
	assert.equal(BUSY_POLL_MS, 60_000);
	assert.equal(nextPollMs({ active: 0, capacity: 2, baseMs: 15_000 }), 15_000);
	assert.equal(nextPollMs({ active: 1, capacity: 2, baseMs: 15_000 }), 45_000);
	assert.equal(nextPollMs({ active: 2, capacity: 2, baseMs: 15_000 }), 60_000);
	assert.equal(nextPollMs({ active: 1, capacity: 1, baseMs: 15_000, busyMs: 90_000 }), 90_000);
	// A busy interval shorter than the base never polls faster than idle.
	assert.equal(nextPollMs({ active: 1, capacity: 1, baseMs: 30_000, busyMs: 5_000 }), 30_000);
});

test("a full loop arms the long poll, and a finished job wakes a poll within a second", async () => {
	const delays: number[] = [];
	let finish: () => void = () => {};
	const { fetchImpl } = fakeFetch((call) => {
		if (call.url.includes("/api/worker/pending")) {
			return { body: { comfyJobs: [{ jobId: "j1", tool: "source_index_vision", args: {} }] } };
		}
		return { body: { ok: true } };
	});
	const loop = loopWith(
		{
			setTimeout: ((_fn: () => void, ms: number) => {
				delays.push(ms);
				return delays.length;
			}) as unknown as typeof setTimeout,
			run: () =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		},
		fetchImpl,
	);
	await loop.tick();
	await new Promise((r) => setImmediate(r));
	assert.equal(loop.activeCount(), 1);
	loop.start();
	await new Promise((r) => setImmediate(r));
	await new Promise((r) => setImmediate(r));
	assert.equal(delays.at(-1), 60_000, "one slot, taken: the long poll");
	finish();
	await new Promise((r) => setImmediate(r));
	await new Promise((r) => setImmediate(r));
	assert.equal(loop.activeCount(), 0);
	assert.equal(delays.at(-1), 1_000, "the freed slot asks again soon");
	process.removeAllListeners("SIGTERM");
	process.removeAllListeners("SIGINT");
});

// ─── Claim v2 (routing design §3.3 to §3.5) ─────────────────────────────────

// biome-ignore lint/suspicious/noExplicitAny: the fixtures read loose JSON bodies the loop sent
type Json = Record<string, any>;
type Reply = { status?: number; body?: unknown; throws?: Error };

async function flush() {
	for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
}

/** Timers that fire only when the test advances the clock; `now` is the same clock. */
function loopClock(start = 5_000_000) {
	let t = start;
	let nextId = 1;
	const timers = new Map<number, { at: number; fn: () => void; every?: number }>();
	return {
		now: () => t,
		setTimeout: ((fn: () => void, ms = 0) => {
			const id = nextId++;
			timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn });
			return id;
		}) as unknown as typeof setTimeout,
		clearTimeout: ((id: number) => {
			timers.delete(id);
		}) as unknown as typeof clearTimeout,
		setInterval: ((fn: () => void, ms: number) => {
			const id = nextId++;
			timers.set(id, { at: t + ms, fn, every: ms });
			return id;
		}) as unknown as typeof setInterval,
		clearInterval: ((id: number) => {
			timers.delete(id);
		}) as unknown as typeof clearInterval,
		/** Move the clock without firing anything (the loop's own poll timer included). */
		jump(ms: number) {
			t += ms;
			for (const timer of timers.values()) timer.at += ms;
		},
		async advance(ms: number) {
			const end = t + ms;
			for (;;) {
				let id = -1;
				let next: { at: number; fn: () => void; every?: number } | null = null;
				for (const [k, timer] of timers) {
					if (timer.at <= end && (!next || timer.at < next.at)) {
						next = timer;
						id = k;
					}
				}
				if (!next) break;
				t = next.at;
				if (next.every) next.at = t + next.every;
				else timers.delete(id);
				next.fn();
				await flush();
			}
			t = end;
			await flush();
		},
	};
}

const VISION_LANES = ["vision_llm", "vision_index", "speakers"];
/** What an app from before the wake socket went still sends; the loop ignores it. */
const WAKE = {
	url: "wss://proj.supabase.co/realtime/v1/websocket",
	apikey: "anon-key",
	topics: VISION_LANES.map((l) => `lane:${l}`),
};

function claimJob(over: Json = {}): Json {
	return {
		jobId: "j1",
		tool: "source_index_vision",
		args: {},
		userId: "u1",
		lane: "vision_index",
		leaseMs: 120_000,
		epoch: 7,
		experienceId: null,
		pipelineId: null,
		...over,
	};
}

/** A vision loop on claim v2 against a fake app: /pending turns v2 on, /claim answers from a queue. */
function v2Harness(over: Record<string, unknown> = {}) {
	const clock = loopClock();
	const calls: Array<{ method: string; path: string; body: Json; at: number }> = [];
	const logs: string[] = [];
	const warnings: string[] = [];
	const state = {
		wake: null as Json | null,
		lanes: VISION_LANES,
		pendingJobs: [] as Json[],
		claimV2: (): Json => ({ enabled: true, runnerKind: "salad_vision", lanes: state.lanes, wake: state.wake }),
		claims: [] as Array<Reply | ((body: Json) => Reply)>,
		// The renew branch as T14 specifies it; every other write as today.
		patch: (body: Json): Reply => (body.renew ? { body: { state: "ok", leaseUntil: null } } : { body: { ok: true } }),
	};
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		const u = new URL(url);
		const body = init?.body ? JSON.parse(String(init.body)) : {};
		calls.push({ method: init?.method ?? "GET", path: u.pathname, body, at: clock.now() });
		let r: Reply;
		if (u.pathname === "/api/worker/pending") r = { body: { comfyJobs: state.pendingJobs, claimV2: state.claimV2() } };
		else if (u.pathname === "/api/worker/claim") {
			const next = state.claims.shift();
			r = typeof next === "function" ? next(body) : (next ?? { body: { v2: true, jobs: [], wake: state.wake, lanes: state.lanes } });
		} else if (u.pathname === "/api/worker/jobs") r = state.patch(body);
		else r = { body: { ok: true } };
		if (r.throws) throw r.throws;
		const status = r.status ?? 200;
		return { ok: status >= 200 && status < 300, status, json: async () => r.body ?? {} } as unknown as Response;
	}) as unknown as typeof fetch;
	const loop = createSaladJobLoop({
		name: "t",
		instanceId: "salad-vision-new",
		appBaseUrl: "https://app.example/",
		controlToken: "tok",
		heartbeatParams: () => ({ family: "vision", gpuMode: "llm", maxContexts: "1" }),
		pendingKeys: ["comfyJobs"],
		runnerKind: "salad_vision",
		ready: async () => ({ ok: true }),
		run: async () => {},
		fetch: fetchImpl,
		exit: () => {},
		log: (...a: unknown[]) => logs.push(a.join(" ")),
		warn: (...a: unknown[]) => warnings.push(a.join(" ")),
		now: clock.now,
		upSec: () => 5,
		setTimeout: clock.setTimeout,
		clearTimeout: clock.clearTimeout,
		setInterval: clock.setInterval,
		clearInterval: clock.clearInterval,
		...over,
	});
	const of = (path: string) => calls.filter((c) => c.path === path);
	const patches = () => of("/api/worker/jobs").map((c) => c.body);
	const claimReply = (jobs: Json[]): Reply => ({
		body: { v2: true, runnerKind: "salad_vision", lanes: ["vision_index"], wake: state.wake, jobs },
	});
	return { clock, calls, logs, warnings, state, loop, of, patches, claimReply };
}

/** Runs that stay open until the test finishes or fails them, and record a cancel. */
function heldRuns() {
	const runs: Array<{
		job: Json;
		ctx: { patchJob: (b: Json) => Promise<Json> };
		finish: () => void;
		fail: (e: Error) => void;
		aborted: () => unknown;
	}> = [];
	const run = (job: Json, ctx: { patchJob: (b: Json) => Promise<Json> }) =>
		new Promise<void>((resolve, reject) => {
			let reason: unknown = null;
			const signal = jobSignal();
			signal?.addEventListener("abort", () => {
				reason = signal.reason;
				reject(signal.reason);
			});
			runs.push({ job, ctx, finish: resolve, fail: reject, aborted: () => reason });
		});
	return { runs, run };
}

/** What the box sends in a v1 scenario: two claims, a failure, a beat, a done write, an empty poll. */
async function v1Transcript(over: Record<string, unknown>, claimV2?: unknown) {
	const sent: string[] = [];
	const beats: Array<() => void> = [];
	let pendingCalls = 0;
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		const body = init?.body ? JSON.parse(String(init.body)) : null;
		if (body && typeof body.duration_ms === "number") body.duration_ms = "<ms>";
		sent.push(`${init?.method ?? "GET"} ${url}${body ? ` ${JSON.stringify(body)}` : ""}`);
		let reply: unknown = { ok: true };
		if (url.includes("/api/worker/pending")) {
			pendingCalls += 1;
			reply = {
				comfyJobs:
					pendingCalls === 1
						? [
								{ jobId: "j1", tool: "source_index_vision", args: { __adoptFrom: "salad-vision-old" } },
								{ jobId: "j2", tool: "media_understand", args: {} },
								{ jobId: "j3", tool: "set_generate_room", args: {} },
							]
						: [],
				...(claimV2 === undefined ? {} : { claimV2 }),
			};
		}
		return { ok: true, status: 200, json: async () => reply } as unknown as Response;
	}) as unknown as typeof fetch;
	let finishJ1: () => void = () => {};
	const loop = loopWith(
		{
			concurrency: 2,
			accept: (job: { tool: string }) => job.tool !== "set_generate_room",
			setInterval: ((fn: () => void) => {
				beats.push(fn);
				return beats.length;
			}) as unknown as typeof setInterval,
			run: (job: { jobId: string }, ctx: { patchJob: (b: unknown) => Promise<unknown> }) => {
				if (job.jobId === "j2") return Promise.reject(new Error("boom"));
				return new Promise<void>((resolve) => {
					finishJ1 = () => {
						void ctx.patchJob({ jobId: "j1", status: "done", result: { ok: true } }).then(() => resolve());
					};
				});
			},
			...over,
		},
		fetchImpl,
	);
	await loop.tick();
	await flush();
	beats[0]?.();
	await flush();
	finishJ1();
	await flush();
	await loop.tick();
	await flush();
	return { sent, loop };
}

test("v1 stays byte for byte: a runner kind alone, claimV2 off, or claimV2 for another kind sends what v1 sends", async () => {
	const base = await v1Transcript({});
	assert.ok(base.sent.some((s) => s.startsWith("PATCH") && s.includes('"phase":"claimed"') && s.includes('"adoptFrom":"salad-vision-old"')));
	assert.ok(base.sent.some((s) => s.includes('"status":"error"') && s.includes('"error":"boom"')));
	assert.ok(base.sent.some((s) => s.includes('{"jobId":"j1","status":"running","claimed_by":"salad-vision-new"')), "a beat");
	assert.ok(base.sent.some((s) => s.includes('"status":"done"') && !s.includes("leaseEpoch")));
	assert.equal(base.sent.filter((s) => s.startsWith("GET https://app.example/api/worker/pending?")).length, 2);
	const onFor = { enabled: true, runnerKind: "salad_vision", lanes: ["vision_index"], wake: WAKE };
	for (const [label, over, field] of [
		["a runner kind, no claimV2 field", { runnerKind: "salad_vision" }, undefined],
		["a runner kind, claimV2 off", { runnerKind: "salad_vision" }, { enabled: false }],
		["no runner kind, claimV2 on", {}, onFor],
		["another runner kind, claimV2 on", { runnerKind: "salad_transcribe" }, onFor],
	] as const) {
		const run = await v1Transcript(over, field);
		assert.deepEqual(run.sent, base.sent, label);
		assert.equal(run.loop.claimState().v2, false, label);
		assert.ok(!run.sent.some((s) => s.includes("/api/worker/claim")), `${label}: no claim POST`);
	}
});

test("claimV2 on: jobs come held from the claim route, the pending lists are left alone, and the last write carries leaseEpoch", async () => {
	const ran: Json[] = [];
	const h = v2Harness({
		run: async (job: Json, ctx: { patchJob: (b: Json) => Promise<unknown> }) => {
			ran.push(job);
			await ctx.patchJob({ jobId: job.jobId, status: "running", progress: { progress: 50 } });
			await ctx.patchJob({ jobId: job.jobId, status: "done", result: { files: 1 } });
		},
	});
	h.state.pendingJobs = [{ jobId: "v1job", tool: "source_index_vision", args: {} }];
	h.state.claims.push(h.claimReply([claimJob()]));
	await h.loop.tick();
	await flush();
	assert.equal(h.of("/api/worker/pending").length, 1);
	const claims = h.of("/api/worker/claim");
	assert.equal(claims.length, 1);
	assert.equal(claims[0].method, "POST");
	assert.deepEqual(claims[0].body, { instanceId: "salad-vision-new", runnerKind: "salad_vision", limit: 1, waitMs: 10_000 });
	assert.deepEqual(
		ran.map((j) => [j.jobId, j.lane, j.epoch, j.leaseMs]),
		[["j1", "vision_index", 7, 120_000]],
	);
	assert.deepEqual(h.patches(), [
		{ jobId: "j1", status: "running", progress: { progress: 50 }, instance_id: "salad-vision-new" },
		{ jobId: "j1", status: "done", result: { files: 1 }, leaseEpoch: 7, instance_id: "salad-vision-new" },
	]);
	assert.equal(h.loop.claimState().v2, true);
	assert.deepEqual(h.loop.claimState().lanes, ["vision_index"]);
	assert.equal(h.loop.lastPending().via, "claim");
	assert.ok(h.logs.some((l) => /claim v2 on as salad_vision \(vision_llm, vision_index, speakers\)/.test(l)), h.logs.join("\n"));
	assert.ok(h.logs.some((l) => /claimed source_index_vision j1 \(vision_index, epoch 7\)/.test(l)));
	// The next tick claims again without asking /pending.
	await h.loop.tick();
	await flush();
	assert.equal(h.of("/api/worker/pending").length, 1);
	assert.equal(h.of("/api/worker/claim").length, 2);

	// A failed run writes error once, with the epoch.
	const failing = v2Harness({
		run: async () => {
			throw new Error("boom");
		},
	});
	failing.state.claims.push(failing.claimReply([claimJob({ epoch: 3 })]));
	await failing.loop.tick();
	await flush();
	const errors = failing.patches().filter((p) => p.status === "error");
	assert.equal(errors.length, 1);
	assert.equal(errors[0].error, "boom");
	assert.equal(errors[0].leaseEpoch, 3);
	assert.equal(typeof errors[0].duration_ms, "number");
});

test("one renew every 10 s, the site's check-in (lease/3 when shorter), and a lost renew stops the job without an error write", async () => {
	for (const c of [
		{ label: "vision", lane: "vision_index", tool: "source_index_vision", leaseMs: 120_000, every: 10_000, over: {} },
		{
			label: "transcribe",
			lane: "transcribe",
			tool: "source_transcribe",
			leaseMs: 180_000,
			every: 10_000,
			over: { runnerKind: "salad_transcribe", pendingKeys: ["transcribeJobs"], instanceId: "salad-transcribe-1" },
		},
	]) {
		const held = heldRuns();
		const h = v2Harness({ run: held.run, ...c.over });
		const me = c.label === "transcribe" ? "salad-transcribe-1" : "salad-vision-new";
		if (c.label === "transcribe") {
			h.state.lanes = ["transcribe"];
			h.state.claimV2 = () => ({ enabled: true, runnerKind: "salad_transcribe", lanes: ["transcribe"], wake: null });
		}
		h.state.claims.push(h.claimReply([claimJob({ tool: c.tool, lane: c.lane, leaseMs: c.leaseMs })]));
		await h.loop.tick();
		await flush();
		assert.equal(h.loop.activeCount(), 1, c.label);
		assert.ok(!h.patches().some((p) => p.progress?.phase === "claimed"), `${c.label}: no claim PATCH`);
		const renews = () => h.patches().filter((p) => p.renew);
		await h.clock.advance(c.every - 1);
		assert.equal(renews().length, 0, c.label);
		await h.clock.advance(1);
		assert.deepEqual(renews(), [{ jobId: "j1", renew: { epoch: 7 }, instance_id: me }], c.label);
		await h.clock.advance(c.every);
		assert.equal(renews().length, 2, c.label);
		assert.ok(!h.patches().some((p) => p.status === "running"), `${c.label}: renews replace the claim beat`);
		h.state.patch = (b) => (b.renew ? { body: { state: "lost", leaseUntil: null } } : { body: { ok: true } });
		await h.clock.advance(c.every);
		assert.equal(renews().length, 3, c.label);
		assert.ok(held.runs[0].aborted() instanceof JobCancelledError, `${c.label}: the job's signal fired`);
		assert.equal(h.loop.activeCount(), 0, c.label);
		assert.ok(
			h.warnings.some((w) => /j1 is held by another box now \(last good renew \d+s ago\): stopping this copy/.test(w)),
			h.warnings.join("\n"),
		);
		assert.ok(h.logs.some((l) => /stopped: another box holds it/.test(l)), c.label);
		assert.ok(!h.patches().some((p) => p.status === "error"), `${c.label}: no error write for a lost job`);
		await h.clock.advance(c.every * 3);
		assert.equal(renews().length, 3, `${c.label}: nothing renews a lost job`);
	}
});

test("a renew answered cancelled cancels the job, done or missing stop it, and error or paused leave it running", async () => {
	for (const state of ["cancelled", "done", "missing", "error", "paused"]) {
		const held = heldRuns();
		const h = v2Harness({ run: held.run });
		h.state.claims.push(h.claimReply([claimJob()]));
		h.state.patch = (b) => (b.renew ? { body: { state } } : { body: { ok: true } });
		await h.loop.tick();
		await flush();
		await h.clock.advance(10_000);
		const stops = state !== "error" && state !== "paused";
		assert.equal(h.loop.activeCount(), stops ? 0 : 1, state);
		assert.ok(!h.patches().some((p) => p.status === "error"), `${state}: no error write`);
		if (state === "cancelled") {
			assert.ok(h.logs.some((l) => /j1 cancelled from its row/.test(l)), h.logs.join("\n"));
			assert.ok(held.runs[0].aborted() instanceof JobCancelledError);
		}
		if (state === "done" || state === "missing") {
			assert.ok(h.logs.some((l) => l.includes(`stopped: the row is ${state}`)), h.logs.join("\n"));
		}
		if (!stops) {
			await h.clock.advance(10_000);
			assert.equal(h.patches().filter((p) => p.renew).length, 2, `${state}: renews go on`);
			assert.equal(h.warnings.filter((w) => w.includes(`the row is ${state}; the job runs on`)).length, 1, `${state}: logged once`);
			held.runs[0].finish();
			await flush();
			assert.equal(h.loop.activeCount(), 0);
		}
	}
});

test("a renew the app does not know (a 400, or a reply with no state) falls back to the claim beat every 10 s", async () => {
	for (const reply of [{ status: 400, body: { error: "bad body" } }, { body: { ok: true, saved: true } }] as Reply[]) {
		const held = heldRuns();
		const h = v2Harness({ run: held.run });
		h.state.claims.push(h.claimReply([claimJob()]));
		h.state.patch = (b) => (b.renew ? reply : { body: { ok: true } });
		await h.loop.tick();
		await flush();
		await h.clock.advance(10_000);
		const beats = () => h.patches().filter((p) => p.status === "running" && p.claimed_by === "salad-vision-new");
		assert.equal(beats().length, 1, "a beat at once");
		assert.deepEqual(beats()[0], { jobId: "j1", status: "running", claimed_by: "salad-vision-new", instance_id: "salad-vision-new" });
		await h.clock.advance(10_000 * 2);
		assert.equal(beats().length, 3);
		assert.equal(h.patches().filter((p) => p.renew).length, 1, "no second renew for this job");
		assert.ok(h.logs.some((l) => /lease renew not on this app \(.+\) for j1: beating it every 10s instead/.test(l)), h.logs.join("\n"));
		held.runs[0].finish();
		await flush();
		await h.clock.advance(60_000);
		assert.equal(beats().length, 3, "the beats end with the job");
	}
});

test("a renew that fails is logged and tried again 12 s later", async () => {
	const held = heldRuns();
	const h = v2Harness({ run: held.run });
	h.state.claims.push(h.claimReply([claimJob()]));
	let fail = true;
	h.state.patch = (b) =>
		b.renew ? (fail ? { status: 503, body: { error: "busy" } } : { body: { state: "ok" } }) : { body: { ok: true } };
	await h.loop.tick();
	await flush();
	await h.clock.advance(10_000);
	assert.ok(
		h.warnings.some((w) => /lease renew failed \(http 503: busy\) for j1: 1 in a row, last good 10s ago/.test(w)),
		h.warnings.join("\n"),
	);
	fail = false;
	await h.clock.advance(11_999);
	assert.equal(h.patches().filter((p) => p.renew).length, 1);
	await h.clock.advance(1);
	assert.equal(h.patches().filter((p) => p.renew).length, 2);
	assert.ok(h.logs.some((l) => /lease renew for j1 back after 1 failed/.test(l)));
	assert.equal(h.loop.activeCount(), 1);
	held.runs[0].finish();
	await flush();
});

test("every claim long-polls 10 s at the 15 s cadence, a reply's wake field opens nothing, and the site's wake claims within a second", async () => {
	const opened: string[] = [];
	const realSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
	(globalThis as { WebSocket?: unknown }).WebSocket = class {
		constructor(url: string) {
			opened.push(url);
		}
	};
	const h = v2Harness();
	h.state.wake = WAKE;
	h.loop.start();
	await flush();
	try {
		await h.clock.advance(30_000);
		const claims = () => h.of("/api/worker/claim");
		const t0 = claims()[0].at;
		assert.deepEqual(
			claims().map((c) => [c.at - t0, c.body.waitMs]),
			[
				[0, 10_000],
				[15_000, 10_000],
				[30_000, 10_000],
			],
		);
		assert.deepEqual(opened, [], "no socket, whatever the reply says");
		assert.equal("wake" in h.loop.claimState(), false);
		// POST /control/wake (the servers call loop.wake()): a claim a second later, not 15 s.
		await h.clock.advance(5_000);
		h.loop.wake();
		h.loop.wake();
		await h.clock.advance(WAKE_MIN_GAP_MS - 1);
		assert.equal(claims().length, 3);
		await h.clock.advance(1);
		assert.equal(claims().length, 4);
		assert.equal(claims()[3].at - t0, 36_000);
		assert.equal(claims()[3].body.waitMs, 10_000);
		await h.clock.advance(15_000);
		assert.equal(claims().length, 5, "then the cadence again");
	} finally {
		(globalThis as { WebSocket?: unknown }).WebSocket = realSocket;
		await h.loop.stop("test");
		process.removeAllListeners("SIGTERM");
		process.removeAllListeners("SIGINT");
	}
});

test("a claim route that says no or fails sends the loop back to /pending for 5 min", async () => {
	for (const refusal of [
		{
			reply: { body: { v2: false, jobs: [], wake: null, reason: "this machine is not on v2" } },
			why: /the claim route says no: this machine is not on v2/,
		},
		{ reply: { status: 500, body: { error: "boom" } }, why: /claim http 500: boom/ },
		{ reply: { throws: new Error("socket hang up") }, why: /claim failed: socket hang up/ },
	] as Array<{ reply: Reply; why: RegExp }>) {
		const ran: string[] = [];
		const h = v2Harness({
			run: async (job: Json) => {
				ran.push(job.jobId);
			},
		});
		h.state.pendingJobs = [{ jobId: "p1", tool: "source_index_vision", args: {} }];
		h.state.claims.push(refusal.reply);
		await h.loop.tick();
		await flush();
		assert.equal(h.loop.claimState().v2, false);
		assert.ok(
			h.warnings.some((w) => refusal.why.test(w) && /asking again in 5 min/.test(w)),
			h.warnings.join("\n"),
		);
		// The pending reply still says v2: within 5 min the loop takes its jobs the v1 way.
		await h.loop.tick();
		await flush();
		assert.equal(h.of("/api/worker/claim").length, 1);
		assert.ok(
			h.patches().some((p) => p.jobId === "p1" && p.progress?.phase === "claimed"),
			"a v1 claim PATCH",
		);
		assert.deepEqual(ran, ["p1"]);
		h.clock.jump(V2_RETRY_MS - 1);
		h.state.pendingJobs = [];
		await h.loop.tick();
		await flush();
		assert.equal(h.of("/api/worker/claim").length, 1, "still inside the 5 min");
		h.clock.jump(1);
		await h.loop.tick();
		await flush();
		assert.equal(h.of("/api/worker/claim").length, 2, "asked again after 5 min");
		assert.equal(h.loop.claimState().v2, true);
	}
});

test("a claim that hands back a job this box runs keeps the run under the new epoch", async () => {
	const held = heldRuns();
	const h = v2Harness({ run: held.run, concurrency: 2 });
	h.state.claims.push(h.claimReply([claimJob()]));
	await h.loop.tick();
	await flush();
	h.state.claims.push(h.claimReply([claimJob({ epoch: 8, adoptedFrom: "salad-vision-new" })]));
	await h.loop.tick();
	await flush();
	assert.equal(held.runs.length, 1, "no second copy");
	assert.equal(h.loop.activeCount(), 1);
	assert.ok(h.logs.some((l) => /j1 claimed again under epoch 8 \(was 7\): the run goes on/.test(l)), h.logs.join("\n"));
	await h.clock.advance(10_000);
	assert.deepEqual(
		h.patches()
			.filter((p) => p.renew)
			.map((p) => p.renew),
		[{ epoch: 8 }],
	);
	await held.runs[0].ctx.patchJob({ jobId: "j1", status: "done", result: {} });
	assert.equal(h.patches().at(-1)?.leaseEpoch, 8);
	held.runs[0].finish();
	await flush();
});

test("a claimed job this box cannot run goes back: with a hold when it cannot run here, without one when no slot is free", async () => {
	const ran: string[] = [];
	const h = v2Harness({
		accept: (job: Json) => job.tool !== "media_understand",
		run: async (job: Json) => {
			ran.push(job.jobId);
		},
	});
	h.state.claims.push(
		h.claimReply([
			claimJob({ jobId: "a", tool: "media_understand", lane: "vision_llm" }),
			claimJob({ jobId: "b" }),
			claimJob({ jobId: "c", epoch: 2 }),
		]),
	);
	await h.loop.tick();
	await flush();
	assert.deepEqual(ran, ["b"]);
	assert.deepEqual(
		h
			.patches()
			.filter((p) => p.release)
			.map((p) => [p.jobId, p.release]),
		[
			["a", { epoch: 7, notBeforeMs: RELEASE_HOLD_MS }],
			["c", { epoch: 2 }],
		],
	);
	// Today's route has no release branch ({ ok: true }): logged, and the lease lapses.
	assert.ok(h.logs.some((l) => /a release not taken \(http 200\): its lease lapses instead/.test(l)), h.logs.join("\n"));
});

test("SIGTERM on v2 saves open jobs, stops renewing and exits 0 without an error write", async () => {
	const held = heldRuns();
	const saved: string[] = [];
	let exitCode: number | null = null;
	const h = v2Harness({
		run: held.run,
		onShutdown: async (job: Json) => {
			saved.push(job.jobId);
		},
		exit: (code: number) => {
			exitCode = code;
		},
	});
	h.state.wake = WAKE;
	h.state.claims.push(h.claimReply([claimJob()]));
	await h.loop.tick();
	await flush();
	assert.equal(h.loop.activeCount(), 1);
	await h.loop.stop("SIGTERM");
	assert.deepEqual(saved, ["j1"]);
	assert.equal(exitCode, 0);
	await h.clock.advance(200_000);
	assert.equal(h.patches().filter((p) => p.renew).length, 0, "the lease lapses for the next box to adopt");
	held.runs[0].fail(new Error("killed"));
	await flush();
	assert.ok(!h.patches().some((p) => p.status === "error"), "the dying box never fails the job");
	assert.equal(h.of("/api/worker/claim").length, 1);
});

test("resume is read from args.resume or from job.resume, and both servers use it", () => {
	const saved = { chunksDone: 2, transcript: { words: [{ w: "a" }] } };
	assert.deepEqual(resumeOf({ args: { resume: saved } }), saved);
	assert.deepEqual(resumeOf({ args: {}, resume: saved }), saved);
	assert.equal(resumeOf({ args: {} }), null);
	const offered = { jobId: "j", args: { url: "u", resume: saved } };
	assert.equal(argsWithResume(offered), offered.args, "args.resume as today: the same object");
	const claimed = { jobId: "j", args: { url: "u" }, resume: saved };
	assert.deepEqual(argsWithResume(claimed), { url: "u", resume: saved });
	assert.deepEqual(claimed.args, { url: "u" }, "the job itself is not changed");
	assert.deepEqual(argsWithResume({ jobId: "j" }), {});
	assert.deepEqual(argsWithResume({ jobId: "j", resume: saved }), { resume: saved });
	const plain = { jobId: "j", args: { url: "u" } };
	assert.equal(argsWithResume(plain), plain.args);
	assert.equal(withResume(plain), plain);
	assert.equal(withResume(offered), offered);
	assert.deepEqual(withResume(claimed).args, { url: "u", resume: saved });
	const both = { jobId: "j", args: { resume: { chunksDone: 1 } }, resume: saved };
	assert.equal(withResume(both), both, "args.resume wins when both are there");
	const transcribe = readFileSync("workers/transcribe/src/server.mjs", "utf8");
	assert.match(transcribe, /const args = argsWithResume\(job\);/);
	assert.match(transcribe, /runnerKind: "salad_transcribe"/);
	const vision = readFileSync("workers/vision/src/server.mjs", "utf8");
	assert.match(vision, /run: async \(claimed, ctx\) => \{[\s\S]{0,120}const job = withResume\(claimed\);/);
	assert.match(vision, /runnerKind: "salad_vision"/);
});
