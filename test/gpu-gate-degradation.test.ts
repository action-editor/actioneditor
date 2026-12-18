/**
 * A GPU instance that fails its self-test asks to be replaced by failing readiness.
 * That is right when this node's GPU is broken and the next one's is not, and wrong when
 * every node fails — the request is then granted forever, and each replacement
 * re-downloads a multi-GB image, runs the same failing probe, and asks again. The group
 * never becomes routable and never does any work.
 *
 * Observed in production: instances booted (they registered presence from inside the
 * headless Chrome), lived 3–9 minutes, and were recycled, while the Container Gateway
 * returned 503 because nothing was ever ready.
 *
 * So the unready window is bounded. These tests pin both halves — that a window still
 * exists to get a bad node replaced, and that it ends.
 *
 * Every case runs in a subprocess. config.mjs reads its env at module scope and the gate
 * imports it statically, so a cache-busted import of the gate would silently keep
 * whichever GPU_GATE_DEGRADE_AFTER_MS the first import in this file happened to see —
 * which is exactly the mistake that made an earlier draft of these tests pass a case it
 * was not testing.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

interface Verdict {
	status: string;
	degraded: boolean;
	allows: boolean;
}

/**
 * Boot the gate in a child process with `env`, force it to `status`, optionally wait,
 * and report what it would tell a readiness probe.
 */
function verdict(
	env: Record<string, string>,
	opts: { status?: string; waitMs?: number; bootedMsAgo?: number } = {},
): Verdict {
	const { status, waitMs = 0, bootedMsAgo = 0 } = opts;
	const script = `
		const g = await import("./workers/ai-image-video/src/gpu-gate.mjs");
		${status ? `g.resetGpuGateForTests(${JSON.stringify(status)}, { bootedMsAgo: ${bootedMsAgo} });` : ""}
		${waitMs > 0 ? `await new Promise((r) => setTimeout(r, ${waitMs}));` : ""}
		const s = g.gpuGateStatus();
		process.stdout.write(JSON.stringify({
			status: s.status,
			degraded: s.servingDegraded,
			allows: g.gpuGateAllowsTraffic(),
		}));
	`;
	const out = execFileSync(
		process.execPath,
		["--input-type=module", "-e", script],
		{
			cwd: ROOT,
			encoding: "utf8",
			env: {
				...process.env,
				WORKER_APP_BASE_URL: "https://app.example",
				WORKER_TOKEN_SECRET: "secret",
				SALAD_CONTROL_TOKEN: "token",
				WORKER_GPU: "1",
				...env,
			},
		},
	);
	return JSON.parse(out) as Verdict;
}

test("a pending gate does not serve while the window is open", () => {
	// A verdict that hasn't arrived is not permission to serve: taking GPU work on an
	// unproven node is the silent degradation the gate exists to prevent.
	const immediate = verdict(
		{ GPU_GATE_DEGRADE_AFTER_MS: "10000" },
		{ status: "pending" },
	);
	assert.deepEqual(immediate, {
		status: "pending",
		degraded: false,
		allows: false,
	});
});

test("a pending gate is bounded too, because a hung probe never becomes a failure", () => {
	// The hole this closes, seen in production on 2026-08-09: the group was stopped and
	// started, the fresh container answered /healthz but returned 503 from /readyz for
	// 20+ minutes, and SaladCloud recycled it — each replacement re-pulling the 6.2GB
	// image. The bound added the day before only covered "fail", and this instance never
	// got that far: a wedged driver answers requestDevice()/mapAsync() by never settling,
	// so the gate sat at "pending", which had no deadline attached to it at all.
	//
	// Serving degraded is recoverable and visible in /readyz. Asking to be replaced
	// forever is neither.
	const after = verdict(
		{ GPU_GATE_DEGRADE_AFTER_MS: "120" },
		{ status: "pending", waitMs: 250 },
	);
	assert.equal(
		after.allows,
		true,
		"a gate with no verdict must still start serving rather than loop forever",
	);
	assert.equal(
		after.degraded,
		true,
		"and say so: an unverified GPU is as reportable as a failed one",
	);
	// Not rewritten to "fail" — the instance genuinely does not know, and a fake verdict
	// would erase the difference between a broken GPU and a probe that hung.
	assert.equal(after.status, "pending");
});

test("a passing gate serves immediately and is not flagged degraded", () => {
	const v = verdict({ GPU_GATE_DEGRADE_AFTER_MS: "50" }, { status: "pass" });
	assert.deepEqual(v, { status: "pass", degraded: false, allows: true });
});

test("a failed gate stays unready long enough to be replaced, then serves", () => {
	// The window has to exist: degrading immediately gives up the useful case, where a
	// broken node is swapped for a working one.
	const during = verdict(
		{ GPU_GATE_DEGRADE_AFTER_MS: "400" },
		{ status: "fail" },
	);
	assert.equal(during.allows, false, "unready while asking to be replaced");
	assert.equal(during.degraded, false);

	// And it has to end, or this is the production loop again.
	const after = verdict(
		{ GPU_GATE_DEGRADE_AFTER_MS: "120" },
		{ status: "fail", waitMs: 250 },
	);
	assert.equal(after.allows, true, "serves once the window closes");
	assert.equal(
		after.degraded,
		true,
		"and is flagged, because a group that silently starts working hides the GPU failure",
	);
	// Still a failure, not a pass: reporting a pass would erase the reason.
	assert.equal(after.status, "fail");
});

test("the strict behaviour is still available for a group that must never degrade", () => {
	const v = verdict(
		{ GPU_GATE_DEGRADE_AFTER_MS: "0" },
		{ status: "fail", waitMs: 150 },
	);
	assert.equal(
		v.allows,
		false,
		"0 disables degradation — unready forever, as before",
	);
	assert.equal(v.degraded, false);
});

test("withTimeout resolves normally, rejects on silence, and holds nothing open", () => {
	// The last clause matters: a pending timer that isn't unref'd keeps the worker alive
	// after everything it was watching has finished, so a container that should exit and
	// be restarted just sits there instead.
	const script = `
		const { withTimeout, TimeoutError } = await import("./workers/ai-image-video/src/with-timeout.mjs");
		const fast = await withTimeout(Promise.resolve("ok"), 5000, "fast");
		let caught = null;
		try {
			await withTimeout(new Promise(() => {}), 30, "hang");
		} catch (e) {
			caught = { name: e.name, message: e.message, isTimeout: e instanceof TimeoutError };
		}
		process.stdout.write(JSON.stringify({ fast, caught }));
	`;
	const started = Date.now();
	const out = execFileSync(
		process.execPath,
		["--input-type=module", "-e", script],
		{
			cwd: ROOT,
			encoding: "utf8",
			env: { ...process.env },
		},
	);
	const elapsed = Date.now() - started;
	const parsed = JSON.parse(out) as {
		fast: string;
		caught: { name: string; message: string; isTimeout: boolean };
	};
	assert.equal(parsed.fast, "ok", "a settled promise passes straight through");
	assert.equal(parsed.caught.isTimeout, true);
	assert.match(parsed.caught.message, /hang timed out after 30ms/);
	// The 5000ms timer from the first call must not have kept the process running.
	assert.ok(elapsed < 4_000, `the process exited promptly, took ${elapsed}ms`);
});

test("a CPU group is unaffected: it never claimed a GPU", () => {
	const v = verdict({ WORKER_GPU: "0" });
	assert.deepEqual(v, {
		status: "not-applicable",
		degraded: false,
		allows: true,
	});
});

test("the default window is bounded, and closes before an instance is recycled", () => {
	const config = read("workers/ai-image-video/src/config.mjs");
	const match = config.match(
		/gpuGateDegradeAfterMs: int\(process\.env\.GPU_GATE_DEGRADE_AFTER_MS, ([0-9_]+)\)/,
	);
	assert.ok(match, "the window is configurable, with a default");
	const ms = Number(match[1].replace(/_/g, ""));
	assert.ok(ms > 0, "a zero default would ship the unbounded loop");
	// Observed lifetimes before recycling were 180–540s. A default at or above the low
	// end never takes effect, because the instance is gone before the window closes,
	// which would make this whole change inert in the case that motivated it.
	assert.ok(
		ms < 180_000,
		`the default must close before SaladCloud recycles the instance, got ${ms}ms`,
	);

	// And it has to outlast the retry delays, or the window closes mid-probe and the
	// instance serves degraded while a verdict that would have passed was still coming.
	const gate = read("workers/ai-image-video/src/gpu-gate.mjs");
	const attempts = Number(gate.match(/MAX_ATTEMPTS\s*=\s*([0-9]+)/)?.[1]);
	const retry = Number(
		config
			.match(
				/gpuGateRetryDelayMs: int\(process\.env\.GPU_GATE_RETRY_DELAY_MS, ([0-9_]+)\)/,
			)?.[1]
			.replace(/_/g, ""),
	);
	assert.ok(
		ms > (attempts - 1) * retry,
		`the window (${ms}ms) must outlast the retry delays (${(attempts - 1) * retry}ms)`,
	);
});

test("a late verdict still serves on time, because the deadline is boot-relative", () => {
	// The real shape of the failure: the probe spends most of the window before failing.
	// With a 300ms window and a boot 250ms ago, a fail-relative deadline would need
	// another 300ms — landing at 550ms, past the point SaladCloud would have recycled it.
	// A boot-relative deadline needs only the remaining 50ms.
	const soon = verdict(
		{ GPU_GATE_DEGRADE_AFTER_MS: "300" },
		{ status: "fail", bootedMsAgo: 250, waitMs: 120 },
	);
	assert.equal(soon.allows, true, "serves 370ms after boot, not 550ms");
	assert.equal(soon.degraded, true);

	// The window is still honoured — a fail early in the window does not serve at once.
	const early = verdict(
		{ GPU_GATE_DEGRADE_AFTER_MS: "400" },
		{ status: "fail", bootedMsAgo: 50 },
	);
	assert.equal(
		early.allows,
		false,
		"the bound is a floor, not an excuse to skip it",
	);
});

test("the window is measured from boot, not from when the probe gave up", () => {
	// This is the difference between a bound and a decoration. The self-test spends
	// MAX_ATTEMPTS launches plus two retry delays before failing, so a failure-relative
	// window puts the deadline at boot + probe + window — over 210s with the shipped
	// numbers, past the 180s kill, so it would never arrive.
	const gate = read("workers/ai-image-video/src/gpu-gate.mjs");
	const fn = gate.match(/function degradedGraceElapsed\(\)[^}]*\}/s)?.[0];
	assert.ok(fn, "the grace check exists");
	assert.match(
		fn,
		/state\.bootedAt/,
		"the deadline is relative to process start",
	);
	assert.ok(
		!/state\.failedAt/.test(fn),
		"a failure-relative deadline lands after SaladCloud has already recycled the instance",
	);
});

test("one reaped context does not de-rotate the instance", () => {
	// Measured on a live node: /readyz returned {"ready":false,"contexts":0} from our own
	// app for one or two ticks after every context recycle, SaladCloud pulled the
	// instance from the Container Gateway, and real requests got a gateway 503 for ~25s.
	// About 12% of probes. The pool was idle and perfectly able to launch a fresh
	// context, so the unreadiness was pure self-harm.
	const pool = read("workers/ai-image-video/src/context-pool.mjs");
	const threshold = Number(
		pool.match(/UNREADY_AFTER_FAILURES\s*=\s*([0-9]+)/)?.[1],
	);
	assert.ok(threshold >= 2, "a single reap must not make the instance unready");

	assert.match(
		pool,
		/consecutiveHealthFailures < UNREADY_AFTER_FAILURES/,
		"readiness compares against the threshold rather than zero",
	);

	// Ordering matters: unready must come before restart, or the container exits while
	// still advertising itself as ready and drops in-flight work.
	const config = read("workers/ai-image-video/src/config.mjs");
	const restartAt = Number(
		config
			.match(
				/maxBrowserFailures: int\(process\.env\.WORKER_MAX_BROWSER_FAILURES, ([0-9_]+)\)/,
			)?.[1]
			.replace(/_/g, ""),
	);
	assert.ok(
		threshold < restartAt,
		`unready (${threshold}) must trip before restart (${restartAt})`,
	);
});

/**
 * Boot the gate against a stub self-test and let the loop run to a verdict, reporting
 * how long it took. `selfTest` is source, evaluated in the child.
 */
function loopVerdict(
	env: Record<string, string>,
	selfTest: string,
): Verdict & { elapsedMs: number; failures: string[] } {
	const script = `
		const g = await import("./workers/ai-image-video/src/gpu-gate.mjs");
		const started = Date.now();
		await g.runGpuGateForTests(${selfTest});
		const elapsedMs = Date.now() - started;
		const s = g.gpuGateStatus();
		process.stdout.write(JSON.stringify({
			status: s.status,
			degraded: s.servingDegraded,
			allows: g.gpuGateAllowsTraffic(),
			failures: s.failures,
			elapsedMs,
		}));
	`;
	const out = execFileSync(
		process.execPath,
		["--input-type=module", "-e", script],
		{
			cwd: ROOT,
			encoding: "utf8",
			env: {
				...process.env,
				WORKER_APP_BASE_URL: "https://app.example",
				WORKER_TOKEN_SECRET: "secret",
				SALAD_CONTROL_TOKEN: "token",
				WORKER_GPU: "1",
				...env,
			},
		},
	);
	return JSON.parse(out);
}

test("a self-test that never settles still produces a verdict", () => {
	// The production shape: not an error, just silence. Before the attempt bound this
	// loop never returned, so the gate stayed "pending" for the life of the instance.
	const v = loopVerdict(
		{
			GPU_GATE_ATTEMPT_TIMEOUT_MS: "150",
			GPU_GATE_RETRY_DELAY_MS: "20",
			GPU_GATE_DEGRADE_AFTER_MS: "100000",
		},
		"() => new Promise(() => {})",
	);
	assert.equal(
		v.status,
		"fail",
		"a hang has to resolve to a verdict, not to nothing",
	);
	assert.ok(
		v.elapsedMs < 5_000,
		`the loop must give up on its own, took ${v.elapsedMs}ms`,
	);
	assert.ok(
		v.failures.some((f) => /timed out/.test(f)),
		`the reason names the timeout, got ${JSON.stringify(v.failures)}`,
	);
});

test("the loop concludes before the degraded-serving window closes", () => {
	// A verdict that lands after the deadline it is measured against is the same bug as
	// a fail-relative deadline: the instance is already being recycled by then. With a
	// window this tight the loop must stop retrying rather than spend it all sleeping.
	const v = loopVerdict(
		{ GPU_GATE_ATTEMPT_TIMEOUT_MS: "80", GPU_GATE_DEGRADE_AFTER_MS: "400" },
		"() => new Promise(() => {})",
	);
	assert.equal(v.status, "fail");
	assert.ok(
		v.elapsedMs < 400,
		`the verdict must land inside the window, took ${v.elapsedMs}ms`,
	);
	assert.ok(
		v.failures.some((f) => /window closes first/.test(f)),
		`and say why it stopped early, got ${JSON.stringify(v.failures)}`,
	);
});

test("a crashing gate is a failure, not a permanent pending", () => {
	// startGpuGate fires the loop and forgets it, so a throw used to leave the status at
	// its initial "pending" with nothing to move it.
	const v = loopVerdict(
		{
			GPU_GATE_ATTEMPT_TIMEOUT_MS: "150",
			GPU_GATE_RETRY_DELAY_MS: "20",
			GPU_GATE_DEGRADE_AFTER_MS: "100000",
		},
		"() => { throw new Error('driver exploded'); }",
	);
	assert.equal(v.status, "fail");
	assert.ok(
		v.failures.some((f) => /driver exploded/.test(f)),
		`the thrown reason survives, got ${JSON.stringify(v.failures)}`,
	);
});

test("a single hung attempt cannot outlast the window on the shipped numbers", () => {
	const config = read("workers/ai-image-video/src/config.mjs");
	const num = (re: RegExp) =>
		Number(config.match(re)?.[1]?.replace(/_/g, "") ?? Number.NaN);
	const window = num(
		/gpuGateDegradeAfterMs: int\(process\.env\.GPU_GATE_DEGRADE_AFTER_MS, ([0-9_]+)\)/,
	);
	const attempt = num(
		/gpuGateAttemptTimeoutMs: int\(process\.env\.GPU_GATE_ATTEMPT_TIMEOUT_MS, ([0-9_]+)\)/,
	);
	assert.ok(attempt > 0, "the attempt bound has a default");
	assert.ok(
		attempt < window,
		`one hung attempt (${attempt}ms) must not consume the whole window (${window}ms)`,
	);
});

test("every GPU probe is bounded, and a wedged browser is killed", () => {
	// page.evaluate has no default timeout, so an unbounded probe is an unbounded gate.
	const selftest = read("workers/ai-image-video/scripts/gpu-selftest.mjs");
	for (const probe of ["probeAdapter", "probeComputePass", "probeEncoders"]) {
		assert.match(
			selftest,
			new RegExp(`withTimeout\\(\\s*${probe}\\(page\\)`),
			`${probe} runs unbounded — a hung driver would never return a verdict`,
		);
	}
	assert.match(
		selftest,
		/chromium\.launch\(\{[^}]*timeout: Math\.max\(1, deadline - Date\.now\(\)\)/s,
		"the launch draws on the same budget rather than its own timeout",
	);
	// The self-test is retried, so a close that hangs leaks a Chrome (and its VRAM)
	// per attempt on the node that is already in trouble.
	assert.match(selftest, /kill\("SIGKILL"\)/, "a close that hangs escalates");
	assert.match(
		selftest,
		/WORKER_NO_CHROME === "1"[\s\S]*chrome: "skipped"/,
		"the 3090 image checks nvidia-smi and does not launch Playwright",
	);

	// The inner budget has to fire before the caller's bound, or the caller abandons a
	// call that is still holding a browser — and an abandoned promise never runs the
	// `finally` that closes it.
	const num = (src: string, re: RegExp) =>
		Number(src.match(re)?.[1]?.replace(/_/g, "") ?? Number.NaN);
	const budget = num(
		selftest,
		/BUDGET_MS = envMs\("GPU_SELFTEST_BUDGET_MS", ([0-9_]+)\)/,
	);
	const close = num(
		selftest,
		/CLOSE_TIMEOUT_MS = envMs\("GPU_SELFTEST_CLOSE_TIMEOUT_MS", ([0-9_]+)\)/,
	);
	const attempt = num(
		read("workers/ai-image-video/src/config.mjs"),
		/gpuGateAttemptTimeoutMs: int\(process\.env\.GPU_GATE_ATTEMPT_TIMEOUT_MS, ([0-9_]+)\)/,
	);
	assert.ok(
		budget + close < attempt,
		`the self-test must return (${budget}+${close}ms) before the gate gives up on it (${attempt}ms)`,
	);

	const gate = read("workers/ai-image-video/src/gpu-gate.mjs");
	assert.match(
		gate,
		/withTimeout\(\s*runGpuSelfTest\(/,
		"and the gate bounds the whole attempt, under the per-probe bounds",
	);
});

test("the failure reason reaches the log and the probe, not just an exit code", () => {
	// While nothing is ready the gateway answers with its own 503 and our JSON never
	// leaves the container, so the reason the GPU failed is invisible until an instance
	// serves. That makes these the only two channels that ever carry it.
	const gate = read("workers/ai-image-video/src/gpu-gate.mjs");
	assert.match(
		gate,
		/state\.failures\.join\("; "\)/,
		"the log names the failures",
	);
	assert.match(
		gate,
		/GPU_GATE_DEGRADE_AFTER_MS=0/,
		"and points at the switch that restores the strict behaviour",
	);

	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /servingDegraded: true/);
	assert.match(rest, /failures: gpu\.failures/);
});

test("a failed GPU probe is tried again and a later pass becomes ready", () => {
	const script = `
		const g = await import("./workers/ai-image-video/src/gpu-gate.mjs");
		await g.runGpuGateForTests(async () => ({ ok: false, failures: ["no adapter"] }));
		const failed = g.gpuGateStatus();
		if (failed.status !== "fail") throw new Error("expected fail, got " + failed.status);
		await g.runGpuHealForTests(async () => ({
			ok: true,
			failures: [],
			details: { adapter: { name: "RTX 3060" } },
		}));
		const healed = g.gpuGateStatus();
		process.stdout.write(JSON.stringify({
			status: healed.status,
			degraded: healed.servingDegraded,
			allows: g.gpuGateAllowsTraffic(),
		}));
	`;
	const out = execFileSync(
		process.execPath,
		["--input-type=module", "-e", script],
		{
			cwd: ROOT,
			encoding: "utf8",
			env: {
				...process.env,
				WORKER_APP_BASE_URL: "https://app.example",
				WORKER_TOKEN_SECRET: "secret",
				SALAD_CONTROL_TOKEN: "token",
				WORKER_GPU: "1",
				GPU_GATE_DEGRADE_AFTER_MS: "60000",
				GPU_GATE_ATTEMPT_TIMEOUT_MS: "1000",
				GPU_GATE_RETRY_DELAY_MS: "1",
			},
		},
	);
	const healed = JSON.parse(out.trim().split("\n").pop() ?? "") as Verdict;
	assert.equal(healed.status, "pass");
	assert.equal(healed.allows, true);
	assert.equal(healed.degraded, false);
	assert.match(
		read("workers/ai-image-video/src/gpu-gate.mjs"),
		/if \(state\.status === "fail"\) scheduleGpuHeal\(\)/,
	);
});
