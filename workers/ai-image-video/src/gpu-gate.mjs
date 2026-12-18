/**
 * gpu-gate.mjs — A GPU instance proves its GPU before it takes work.
 *
 * The generative features (the talking portrait, the WebGPU language models) are the whole reason
 * to pay for a GPU class, and every one of them has a fallback that still returns
 * a file: a CPU-only node answers an image-animation job with a Ken Burns pan and
 * calls it success. Nothing errors, so a container group placed on a node whose
 * GPU is unusable — wrong driver, adapter that never initializes, GPU already
 * claimed — looks healthy while quietly degrading every job it serves.
 *
 * So when WORKER_GPU=1, this runs the existing self-test at boot and holds
 * readiness until it passes. A failure is not the end of the process: the same
 * probe runs again until the GPU answers. SaladCloud still replaces a replica
 * that never becomes ready. Clore keeps the rental, so a driver that shows up
 * late can pass without a new order. A CPU group (WORKER_GPU=0) is unaffected.
 */

import { config } from "./config.mjs";
import { ensureNvidiaGlUserspace } from "./nvidia-gl-install.mjs";
import { withTimeout } from "./with-timeout.mjs";

/** Adapter startup races Chrome's GPU process; a cold node deserves a retry. */
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = config.gpuGateRetryDelayMs;

/**
 * Per-attempt bound, so the loop below always reaches a verdict.
 *
 * The self-test bounds its own probes, and this is the layer under that: whatever
 * else stops answering — the launch, the dynamic import, a probe timeout that
 * itself wedges — must not be able to leave the gate at "pending", because
 * "pending" is the state with no deadline attached to it.
 */
const ATTEMPT_TIMEOUT_MS = config.gpuGateAttemptTimeoutMs;

const state = {
	/** "not-applicable" | "pending" | "pass" | "fail" */
	status: config.gpuEnabled ? "pending" : "not-applicable",
	attempts: 0,
	failures: [],
	adapter: null,
	checkedAt: null,
	/**
	 * Process start, which is what the window below is measured against.
	 *
	 * Deliberately not the moment the verdict became "fail": the self-test spends three
	 * attempts and two 15s retry delays before giving up, so a window measured from the
	 * failure puts the deadline at boot + selftest + window. That is upwards of 210s,
	 * past the 180s at which SaladCloud was observed to recycle an unready instance —
	 * the deadline would never arrive and the bound would be decorative. Measuring from
	 * boot makes "ready by" a fixed, predictable time no matter how slow the probe is.
	 */
	bootedAt: Date.now(),
	/** When the verdict became "fail", for the log line only. */
	failedAt: null,
};

/**
 * Whether an unverified gate has waited long enough to start serving anyway.
 *
 * Staying unready is a request to be replaced, and it is the correct request when this
 * node's GPU is broken and the next node's is not. It stops being correct when every
 * node fails, because then the request is granted forever: each replacement
 * re-downloads a multi-GB image, runs the same failing test, and asks again, so the
 * group never becomes routable and never does any work. Bounding the window costs a
 * genuinely broken node a couple of minutes of degraded service and puts a floor under
 * the loop.
 */
function degradedGraceElapsed() {
	if (config.gpuGateDegradeAfterMs <= 0) return false;
	return Date.now() - state.bootedAt >= config.gpuGateDegradeAfterMs;
}

/** How long the window above has left, or Infinity when it is switched off. */
function msUntilDegrade() {
	if (config.gpuGateDegradeAfterMs <= 0) return Number.POSITIVE_INFINITY;
	return state.bootedAt + config.gpuGateDegradeAfterMs - Date.now();
}

/** No proven GPU: either the probe said no, or it never said anything. */
function unverified() {
	return state.status === "pending" || state.status === "fail";
}

/** Current verdict, for /readyz and the controller's status payload. */
export function gpuGateStatus() {
	return {
		...state,
		// Distinguished from a pass, because the difference is exactly what an
		// operator looking at a group that "works" needs to see: every generative
		// feature is quietly taking its non-GPU path. Covers a gate still at
		// "pending" past the window, which is a hung probe rather than a slow one.
		servingDegraded: unverified() && degradedGraceElapsed(),
	};
}

/**
 * Whether this instance may serve traffic. A pending gate is not ready: taking
 * jobs while we still don't know is how the silent-degradation case gets served.
 * A failed gate is not ready either, until it has spent the bounded window above
 * asking to be replaced.
 *
 * The window covers "pending" as well as "fail", and that is not a detail. A
 * driver that hangs instead of failing produces a verdict of neither — and when
 * only "fail" was bounded, that instance stayed unready for its whole life,
 * re-downloading a 6.2GB image on each replacement and never running a job. The
 * cost of getting this wrong is not symmetric: serving degraded is visible in
 * /readyz and fixable, whereas asking to be replaced forever is invisible from
 * the outside and looks exactly like a group that is merely slow to start.
 */
export function gpuGateAllowsTraffic() {
	if (state.status === "not-applicable" || state.status === "pass") return true;
	return unverified() && degradedGraceElapsed();
}

/**
 * Reset for tests; the real gate runs once per process.
 *
 * `bootedMsAgo` backdates the boot so a test can reproduce the case that matters: a
 * verdict that arrives late, after the self-test has already eaten most of the window.
 */
export function resetGpuGateForTests(
	status = "pending",
	{ bootedMsAgo = 0 } = {},
) {
	state.status = status;
	state.attempts = 0;
	state.failures = [];
	state.adapter = null;
	state.checkedAt = null;
	state.bootedAt = Date.now() - bootedMsAgo;
	state.failedAt = status === "fail" ? Date.now() : null;
}

/**
 * Run the self-test (in the background) and record the verdict. Call once at
 * startup; safe to call on a CPU group, where it does nothing.
 */
/** Resolves when the boot probe is no longer pending (pass, fail, or N/A). */
export function whenGpuGateSettled() {
	if (state.status !== "pending") return Promise.resolve(gpuGateStatus());
	return new Promise((resolve) => {
		const t = setInterval(() => {
			if (state.status !== "pending") {
				clearInterval(t);
				resolve(gpuGateStatus());
			}
		}, 250);
		t.unref?.();
	});
}

export function startGpuGate() {
	if (!config.gpuEnabled) return;
	// A loop that threw leaves no verdict, which reads as "still checking" forever.
	// Recording the crash as a failure gets it a deadline and a reason in /readyz.
	void run()
		.catch((e) => {
			state.status = "fail";
			state.failedAt = Date.now();
			state.failures = [`gate crashed: ${e?.message ?? e}`];
			console.error("[gpu-gate] self-test loop crashed:", e?.message ?? e);
		})
		.then(() => {
			if (state.status === "fail") scheduleGpuHeal();
		});
}

/**
 * Test seam. The case that broke production is a probe that never settles, and the
 * real self-test cannot be made to do that on demand — so the loop takes its
 * self-test as an argument, and `startGpuGate` supplies the real one.
 *
 * @param {(opts: { requireHardware: boolean }) => Promise<any>} [runSelfTest]
 */
export function runGpuGateForTests(runSelfTest) {
	return run(runSelfTest);
}

/** One later probe. The boot loop does not call this; startGpuGate schedules it. */
export function runGpuHealForTests(runSelfTest) {
	return healOnce(runSelfTest);
}

let healTimer = null;
let healInFlight = false;

function scheduleGpuHeal(runSelfTest) {
	if (healTimer || state.status !== "fail") return;
	const tick = () => {
		healTimer = null;
		void healOnce(runSelfTest)
			.then((status) => {
				if (status === "pass" || status === "not-applicable") return;
				healTimer = setTimeout(tick, config.gpuGateHealIntervalMs);
				healTimer.unref?.();
			})
			.catch((e) => {
				console.error("[gpu-gate] heal crashed:", e?.message ?? e);
				healTimer = setTimeout(tick, config.gpuGateHealIntervalMs);
				healTimer.unref?.();
			});
	};
	healTimer = setTimeout(tick, config.gpuGateHealIntervalMs);
	healTimer.unref?.();
}

async function healOnce(runSelfTest) {
	if (state.status === "pass" || state.status === "not-applicable") return state.status;
	if (healInFlight) return state.status;
	healInFlight = true;
	try {
		await ensureNvidiaGlUserspace().catch((e) => {
			console.warn("[gpu-gate] NVIDIA GL stage failed:", e?.message ?? e);
		});
		const runGpuSelfTest =
			runSelfTest ?? (await import("../scripts/gpu-selftest.mjs")).runGpuSelfTest;
		state.attempts += 1;
		let report;
		try {
			report = await withTimeout(
				runGpuSelfTest({
					requireHardware: process.env.REQUIRE_GPU_HARDWARE !== "0",
				}),
				ATTEMPT_TIMEOUT_MS,
				`gpu self-test heal ${state.attempts}`,
			);
		} catch (e) {
			report = { ok: false, failures: [`self-test threw: ${e?.message ?? e}`] };
		}
		state.checkedAt = new Date().toISOString();
		state.failures = report.failures ?? [];
		state.adapter = report.details?.adapter ?? null;
		if (report.ok) {
			state.status = "pass";
			state.failedAt = null;
			console.log(
				`[gpu-gate] GPU verified on heal attempt ${state.attempts}:`,
				JSON.stringify(state.adapter),
			);
			return state.status;
		}
		state.status = "fail";
		state.failedAt = state.failedAt ?? Date.now();
		console.warn(
			`[gpu-gate] heal attempt ${state.attempts} failed: ${state.failures.join("; ")}`,
		);
		return state.status;
	} finally {
		healInFlight = false;
	}
}

async function run(runSelfTest) {
	await ensureNvidiaGlUserspace().catch((e) => {
		console.warn("[gpu-gate] NVIDIA GL stage failed:", e?.message ?? e);
	});
	const runGpuSelfTest =
		runSelfTest ?? (await import("../scripts/gpu-selftest.mjs")).runGpuSelfTest;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		state.attempts = attempt;
		let report;
		try {
			// A GPU group with a software adapter is the case worth catching, so the
			// hardware requirement is the default here rather than opt-in.
			report = await withTimeout(
				runGpuSelfTest({
					requireHardware: process.env.REQUIRE_GPU_HARDWARE !== "0",
				}),
				ATTEMPT_TIMEOUT_MS,
				`gpu self-test attempt ${attempt}`,
			);
		} catch (e) {
			report = { ok: false, failures: [`self-test threw: ${e?.message ?? e}`] };
		}
		state.checkedAt = new Date().toISOString();
		state.failures = report.failures ?? [];
		state.adapter = report.details?.adapter ?? null;

		if (report.ok) {
			state.status = "pass";
			console.log(
				`[gpu-gate] GPU verified on attempt ${attempt}:`,
				JSON.stringify(state.adapter),
			);
			return;
		}

		console.warn(
			`[gpu-gate] attempt ${attempt}/${MAX_ATTEMPTS} failed: ${state.failures.join("; ")}`,
		);
		// Starting a retry that cannot finish inside the window would hand readiness a
		// verdict that arrives after the deadline it is measured against — the exact
		// mistake the boot-relative window was introduced to avoid. So the check is
		// against the delay *plus* an attempt, not just the delay: room to wait is not
		// room to wait and then probe. Concluding early costs one retry on a node that
		// was going to fail anyway.
		if (attempt < MAX_ATTEMPTS) {
			if (msUntilDegrade() <= RETRY_DELAY_MS + ATTEMPT_TIMEOUT_MS) {
				state.failures.push(
					`gave up after ${attempt}/${MAX_ATTEMPTS} attempts: the degraded-serving window closes first`,
				);
				break;
			}
			await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
		}
	}

	state.status = "fail";
	state.failedAt = Date.now();
	if (config.gpuGateDegradeAfterMs <= 0) {
		console.error(
			"[gpu-gate] this instance is configured as a GPU worker but has no usable GPU —" +
				" staying unready indefinitely (GPU_GATE_DEGRADE_AFTER_MS=0) so it is replaced" +
				" rather than serving degraded fallbacks",
		);
		return;
	}
	console.error(
		"[gpu-gate] this instance is configured as a GPU worker but has no usable GPU:" +
			` ${state.failures.join("; ")}`,
	);
	// Remaining, not the whole window: the self-test has already consumed part of it,
	// and a log line claiming the full duration would be wrong by minutes.
	const remainingMs = Math.max(
		0,
		state.bootedAt + config.gpuGateDegradeAfterMs - Date.now(),
	);
	console.error(
		`[gpu-gate] staying unready for another ${Math.round(remainingMs / 1000)}s so` +
			" SaladCloud can replace it with a node that has one. If it is still here after" +
			" that, it starts serving with every generative feature on its non-GPU fallback —" +
			" degraded output beats an instance that is replaced forever and never runs" +
			" anything. Set GPU_GATE_DEGRADE_AFTER_MS=0 to stay unready instead.",
	);
	// Announce the transition rather than leaving it to whoever next reads /readyz;
	// a group that silently starts working is how the underlying GPU failure gets
	// forgotten about.
	setTimeout(() => {
		if (state.status !== "fail") return;
		console.error(
			"[gpu-gate] grace elapsed — now serving DEGRADED (no GPU). Generative features" +
				" will return their non-GPU fallbacks. /readyz reports servingDegraded: true.",
		);
	}, remainingMs).unref?.();
}
