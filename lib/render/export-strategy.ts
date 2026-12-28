/**
 * Adaptive export strategy: pick the best export path per machine, classify
 * failures, and retry failed clips at reduced resolution / CPU decode mode.
 *
 * The "best path" for a machine is discovered lazily during a generation run:
 * the first clip probes the configured starting strategy and steps down on GPU
 * failures (device loss / stalls). Whatever finally succeeds is remembered in
 * memory for the rest of the run, so later clips skip straight to the working
 * configuration. Memory is per-run (call {@link resetRun} at run start).
 */

import {
	exportProjectToBlob,
	type ExportOptions,
	type ExportResult,
	planProjectVideoExport,
} from "../editor/automation";

export type ExportRenderMode = "auto" | "cpu";

export interface ExportStrategy {
	/** Multiplier (0..1) applied to the base export dimensions. */
	scale: number;
	/** Decode strategy: "auto" (WebCodecs/GPU) or "cpu" (HTMLVideoElement). */
	renderMode: ExportRenderMode;
}

/** Result of an adaptive export, augmented with the resolution/bitrate actually used. */
export interface FallbackExportResult extends ExportResult {
	/**
	 * Encoded frame dimensions, as the engine reports writing them: the
	 * request held to the encoder ceiling, × the winning strategy's scale.
	 */
	effectiveWidth: number;
	effectiveHeight: number;
	/** Frame rate the engine wrote (30 where the ceiling held a faster request). */
	effectiveFrameRate: number;
	/** Video bitrate the encoder was given for the winning attempt (kbps). */
	effectiveBitrateKbps: number;
	/**
	 * The winning strategy's resolution scale, against the size the ceiling
	 * allows (1 = no step down). A capped render at full allowed size is 1.
	 */
	scale: number;
	/** The size and frame rate the caller asked for, before the ceiling. */
	requested: { width: number; height: number; frameRate: number };
	/**
	 * True when the encoder ceiling (export-size.ts), not a failure, made the
	 * file smaller or slower than `requested`.
	 */
	capped: boolean;
	/** Why, one line per rule, e.g. "videos over 2 minutes export at up to 1080p30". */
	capReasons: string[];
	/** The picture's length as encoded: frames / frame rate. */
	videoDurationSec: number;
	/**
	 * Every attempt the ladder gave up on before this one, oldest first. Empty
	 * when the first attempt won. Carried into job results so a render that
	 * came out smaller than asked says why, instead of only a surprising size.
	 */
	attempts: FailedExportAttempt[];
	/**
	 * A fast export was asked for (`copyJoin`) and the video was encoded the
	 * normal way instead: why, in a sentence. A fast export that ran reports
	 * `output.copyJoin`.
	 */
	copyJoinSkipped?: string;
}

/** One attempt the fallback ladder abandoned. */
export interface FailedExportAttempt {
	strategy: string;
	width: number;
	height: number;
	cause: ExportFailureKind;
	error: string;
	/** Wall-clock time the attempt ran before failing. */
	ms: number;
}

// ─── Resolution-aware bitrate ────────────────────────────────────────────────
//
// `recommendedVideoBitrateKbps` and the encoder-capability probes moved to
// `@actioneditor/core` (`device/encode-probe.ts`) so the export dialog can label a
// resolution using the same answer this ladder acts on, instead of guessing
// from a device tier. They are imported lazily here, matching how
// `pickInitialStrategy` below already reaches for core: this module sits in a
// static import graph that is not guaranteed to be browser-only.

export type ExportFailureKind = "gpu" | "encoder" | "other";

/** Options for {@link exportWithFallback} — width/height/renderMode are managed by the strategy. */
export type FallbackExportOptions = Omit<
	ExportOptions,
	"width" | "height" | "renderMode"
>;

// ─── Per-run memory ──────────────────────────────────────────────────────────

let learnedStrategy: ExportStrategy | null = null;
const failedStrategies = new Set<string>();

function strategyKey(s: ExportStrategy): string {
	return `${s.renderMode}@${s.scale.toFixed(2)}`;
}

/** Clear learned/failed strategies. Call once at the start of a generation run. */
export function resetRun(): void {
	learnedStrategy = null;
	failedStrategies.clear();
	// The encoder probe cache lives in core now (shared with the export dialog's
	// device ceiling), so clearing it is best-effort rather than synchronous. It
	// still has to happen: a probe that failed because the GPU hiccuped must not
	// stick for the whole session. Every probe this guards is awaited long after
	// this microtask settles, and core being absent means nothing was cached.
	void import("@actioneditor/core")
		.then((m) => m.resetEncodeProbeCache())
		.catch(() => {
			/* non-browser graph — no probes have run */
		});
}

/** The strategy that last succeeded this run, if any. */
export function getLearnedStrategy(): ExportStrategy | null {
	return learnedStrategy ? { ...learnedStrategy } : null;
}

// ─── Failure classification ──────────────────────────────────────────────────

/**
 * Map an export error to a coarse cause so the retry ladder can react: GPU
 * device loss/stall (drop resolution, then CPU), encoder/codec issues (one
 * smaller-resolution retry), or an unrelated bug ("other" — don't burn retries).
 */
export function classifyExportFailure(err: unknown): ExportFailureKind {
	// The export engine appends bracketed diagnostics ([diag …], [main …],
	// [probe …]) to a stall; they name the GPU and the encoder whatever failed,
	// so only the message proper is classified.
	const msg = (err instanceof Error ? err.message : String(err))
		.replace(/\s*\[(diag|main|probe)\b[^\]]*\]/g, "")
		.toLowerCase();
	if (
		msg.includes("stall") ||
		msg.includes("device lost") ||
		msg.includes("context lost") ||
		msg.includes("external instance") ||
		msg.includes("gpu") ||
		// Mass decode failure (black video) — handled like a GPU failure so the
		// ladder drops to CPU decode, then steps resolution down. Matches the
		// guard message in lib/editor/automation.ts (which on the CPU path no
		// longer contains "gpu").
		msg.includes("decode failed")
	) {
		return "gpu";
	}
	if (
		msg.includes("unsupported_codec") ||
		msg.includes("unsupported codec") ||
		msg.includes("encoder") ||
		msg.includes("webcodecs") ||
		// A frame that cannot be read back from the GPU, by the page or by the
		// encoder ("Can't readback frame textures"). Fewer pixels per frame
		// gets a render through where a full-size one could not.
		msg.includes("readback")
	) {
		return "encoder";
	}
	return "other";
}

/**
 * True when an export failure looks like a deep-seek / decode problem on a long
 * source: MediaBunny produced no frame at a deep timestamp, the HTMLVideoElement
 * fallback timed out loading/seeking the huge file, or the per-frame decode
 * guard tripped (mass frame-decode failure → black video). These are exactly the
 * failures that go away once the clip region is pre-trimmed into a short file, so
 * the caller can react by rebuilding the project from a short clip and retrying.
 *
 * Note this is broader than {@link classifyExportFailure}: a "Video load timeout"
 * classifies as "other" (the strategy ladder rightly gives up — switching GPU/CPU
 * or resolution won't help), yet it IS a deep-seek failure the short-clip path can
 * fix.
 */
export function isDeepSeekDecodeFailure(err: unknown): boolean {
	const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
	return (
		msg.includes("video load timeout") ||
		msg.includes("video load failed") ||
		msg.includes("decode failed") ||
		msg.includes("produced no frame") ||
		msg.includes("unseekable") ||
		msg.includes("out of range")
	);
}

// ─── Strategy selection ──────────────────────────────────────────────────────

function isWebGPUSupported(): boolean {
	return (
		typeof navigator !== "undefined" &&
		"gpu" in navigator &&
		(navigator as { gpu?: unknown }).gpu != null
	);
}

/**
 * Choose the starting strategy for a clip. Reuses this run's learned strategy if
 * one exists; otherwise biases toward CPU when WebGPU is absent and toward
 * reduced resolution on low-tier / weak-GPU Windows machines.
 */
export async function pickInitialStrategy(): Promise<ExportStrategy> {
	if (learnedStrategy) return { ...learnedStrategy };

	let scale = 1.0;
	let renderMode: ExportRenderMode = "auto";

	try {
		if (!isWebGPUSupported()) {
			// No WebGPU — the GPU decode path is unavailable/unreliable here.
			renderMode = "cpu";
		}
		const { getDeviceProfile } = await import("@actioneditor/core");
		const profile = await getDeviceProfile();
		const isWindows = profile.platform.os === "Windows";
		if (
			profile.overallTier === "low" ||
			(isWindows && profile.gpu.tier === "low")
		) {
			scale = 0.66;
		}
	} catch {
		const nav = navigator as { deviceMemory?: number };
		if (nav.deviceMemory != null && nav.deviceMemory < 4) scale = 0.66;
	}

	return { scale, renderMode };
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

/**
 * Compute the next strategy to try after a failure, or null to give up.
 * - gpu: switch to CPU decode immediately, preserving resolution. A GPU device
 *   loss (Windows TDR) kills the GPU process for the rest of the run, so the
 *   WebCodecs decoder can no longer produce frames — retrying in "auto" mode
 *   "succeeds" but yields black video (only the CPU-composited text/background
 *   survive). Once on CPU, step the resolution down for any further failures.
 * - encoder: one smaller-resolution retry (codec limits are often resolution-bound).
 * - other: give up (it's a real bug, not a capacity problem).
 */
function nextStrategy(
	current: ExportStrategy,
	kind: ExportFailureKind,
): ExportStrategy | null {
	if (kind === "other") return null;

	if (kind === "encoder") {
		if (current.scale > 0.5) {
			return { renderMode: current.renderMode, scale: round2(current.scale * 0.66) };
		}
		return null;
	}

	// kind === "gpu"
	if (current.renderMode === "auto") {
		// Drop straight to CPU decode (no WebCodecs/GPU process). Keep the current
		// resolution — the GPU is the problem, not the frame size.
		return { renderMode: "cpu", scale: current.scale };
	}

	// already CPU — the GPU is out of the picture; only resolution can help now.
	if (current.scale > 0.4) {
		return { renderMode: "cpu", scale: round2(current.scale * 0.66) };
	}
	return null;
}

function scaleDims(
	width: number,
	height: number,
	scale: number,
): { width: number; height: number } {
	const w = Math.max(2, Math.round((width * scale) / 2) * 2);
	const h = Math.max(2, Math.round((height * scale) / 2) * 2);
	return { width: w, height: h };
}

// ─── Pre-flight encoder capability probe ─────────────────────────────────────

/**
 * Largest resolution scale (≤1) the encoder can actually handle for these base
 * dims. Steps down through the quality-tier ratios (4K→1440p→1080p→720p short
 * side) so an over-ambitious quality (e.g. 4K on a device whose encoder tops out
 * at 1080p) starts at a resolution that works instead of burning a failed
 * attempt. Returns 1 when the base dims are fine (or the probe is unavailable).
 */
async function largestEncodableScale(
	baseWidth: number,
	baseHeight: number,
): Promise<number> {
	if (typeof VideoEncoder === "undefined") return 1;
	const { probeEncodable } = await import("@actioneditor/core");
	// Ratios of each tier's short side to 2160 (4K); also sensible for any base.
	const scales = [1, 0.667, 0.5, 0.333];
	for (const s of scales) {
		const { width, height } = scaleDims(baseWidth, baseHeight, s);
		if (await probeEncodable(width, height)) return s;
	}
	return 0.333;
}

// ─── Adaptive export ─────────────────────────────────────────────────────────

/**
 * The fast export (`copyJoin`): plan it on the project in the store, and when
 * the timeline allows it, write the file by copying. Returns the finished
 * result, or the sentence that says why the normal export has to run.
 */
async function exportByCopyJoin(
	baseWidth: number,
	baseHeight: number,
	opts: FallbackExportOptions,
	plan: Awaited<ReturnType<typeof planProjectVideoExport>>,
): Promise<{ result?: FallbackExportResult; skipped?: string }> {
	const { getExportEngine, recommendedVideoBitrateKbps } = await import("@actioneditor/core");
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const frameRate = plan.requested.frameRate;
	const bitrate = opts.bitrate ?? recommendedVideoBitrateKbps(baseWidth, baseHeight, frameRate);
	try {
		const engine = getExportEngine();
		await engine.initialize();
		const { withEngineProjectState } = await import(
			"@/packages/actioneditor-editor/stores/engine-project-state"
		);
		const planned = await engine.planVideoCopyJoin(withEngineProjectState(useProjectStore.getState().project), {
			width: baseWidth,
			height: baseHeight,
			codec: opts.codec,
			format: opts.format,
			bitrate,
			copyJoin: opts.copyJoin === "long" ? "auto" : opts.copyJoin,
		});
		if (!planned.ok) {
			const clip = planned.clipNotes[0]?.reason;
			return { skipped: clip ? `${planned.reason} (${clip})` : planned.reason };
		}
		const result = await exportProjectToBlob({
			...opts,
			width: baseWidth,
			height: baseHeight,
			frameRate,
			bitrate,
			renderMode: "auto",
		});
		const output = result.output;
		return {
			result: {
				...result,
				effectiveWidth: output?.width ?? baseWidth,
				effectiveHeight: output?.height ?? baseHeight,
				effectiveFrameRate: output?.frameRate ?? frameRate,
				effectiveBitrateKbps: output?.bitrateKbps ?? bitrate,
				scale: 1,
				attempts: [],
				requested: plan.requested,
				// A copy is not held by the ceiling; if the engine encoded after
				// all (the plan changed under it), its own account says so.
				capped: output?.capped === true,
				capReasons: output?.capReasons ?? [],
				videoDurationSec: output?.durationSec ?? plan.durationSec,
				...(output?.copyJoin
					? {}
					: { copyJoinSkipped: "The timeline changed before the export started." }),
			},
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`[ExportFallback] Fast export failed, encoding the normal way: ${message}`);
		return { skipped: `The fast export failed (${message}).` };
	}
}

/**
 * Export the current project, adapting per-machine. Starts from the run's
 * learned (or detected) strategy and steps down resolution / switches to CPU
 * decode on GPU failures, recording the winning strategy for subsequent clips.
 * Throws the last error if every viable strategy fails.
 *
 * `baseWidth`/`baseHeight` (and `opts.frameRate`) are the size asked for. The
 * encoder ceiling is applied here before anything else, and the result
 * reports both (`requested`, `effective*`, `capped`, `capReasons`), so a
 * caller passes the request as it came and reports the result's numbers.
 */
export async function exportWithFallback(
	baseWidth: number,
	baseHeight: number,
	opts: FallbackExportOptions = {},
	overrides: { initialRenderMode?: ExportRenderMode } = {},
): Promise<FallbackExportResult> {
	let strategy: ExportStrategy | null = await pickInitialStrategy();
	// Caller-forced initial decode mode (e.g. "cpu" for a clip taken deep into a
	// long source, where the WebCodecs/GPU decoder silently returns black frames
	// at the deep offset — the HTMLVideoElement path byte-range seeks reliably and
	// returns null on a bad seek, so a genuine failure is caught and the ladder /
	// short-clip fallback can react instead of shipping black video).
	// Always apply when requested — never leave a forced-cpu caller on "auto"
	// because pickInitialStrategy preferred WebGPU.
	if (overrides.initialRenderMode) {
		strategy = {
			...(strategy ?? { scale: 1, renderMode: "auto" }),
			renderMode: overrides.initialRenderMode,
		};
	}
	// The engine holds a timeline over two minutes to 1080p30, and VP9/AV1/H.265
	// to 1080p, whatever it is asked (export-size.ts). Plan that first, so the
	// probe, the ladder and the bitrate work on the size that can be written,
	// and the result says what was asked and why it was not: a "4k" render of a
	// four-minute timeline was probed, priced (45 Mbps) and reported at
	// 3840×2160 while the engine wrote 1920×1080.
	const plan = await planProjectVideoExport({
		width: baseWidth,
		height: baseHeight,
		frameRate: opts.frameRate,
		codec: opts.codec,
	});
	const allowedWidth = plan.width;
	const allowedHeight = plan.height;
	const frameRate = plan.frameRate;
	// Pre-flight: don't start above the largest resolution the encoder can handle
	// (e.g. 4K requested on a 1080p-capped encoder) — clamp the initial scale so
	// we skip a doomed full-res attempt. The runtime ladder below still backstops
	// GPU/encoder failures the static probe can't predict.
	if (strategy) {
		const encodableScale = await largestEncodableScale(allowedWidth, allowedHeight);
		if (encodableScale < strategy.scale) {
			strategy = { ...strategy, scale: encodableScale };
		}
	}
	const { bitrateForCappedExport, recommendedVideoBitrateKbps, exportFrameCount } =
		await import("@actioneditor/core");

	// Fast export first, at the size asked for and outside the ladder: copied
	// video is not encoded, so neither the ceiling nor a stepped-down scale
	// applies to it. Anything that stops it leaves the ladder below to run
	// the normal export, and the result says why.
	let copyJoinSkipped: string | undefined;
	// Nothing asked ("long"): a timeline of ten minutes or more tries "auto",
	// which only copies footage that already is the size and codec asked for,
	// and says nothing when it does not apply.
	const { FAST_EXPORT_LONG_SECONDS } = await import("@actioneditor/core");
	const fast =
		opts.copyJoin === "long"
			? plan.durationSec >= FAST_EXPORT_LONG_SECONDS
				? "auto"
				: undefined
			: opts.copyJoin;
	if (fast) {
		const copied = await exportByCopyJoin(baseWidth, baseHeight, { ...opts, copyJoin: fast }, plan);
		if (copied.result) return copied.result;
		if (opts.copyJoin !== "long") copyJoinSkipped = copied.skipped;
	}
	let lastErr: unknown;
	const maxAttempts = 6;
	const attempts: FailedExportAttempt[] = [];

	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		// Skip strategies already proven to fail this run.
		while (strategy && failedStrategies.has(strategyKey(strategy))) {
			strategy = nextStrategy(strategy, "gpu");
		}
		if (!strategy) break;

		const { width, height } = scaleDims(allowedWidth, allowedHeight, strategy.scale);
		// Resolution-aware bitrate: scale it to the *actual* encoded dimensions so
		// higher-res outputs aren't starved and low-res ones aren't over-spent.
		// A bitrate the caller chose was chosen for the size asked: it is fitted to
		// a smaller one as the engine does it, which only sees the size it is given.
		const bitrate = opts.bitrate
			? bitrateForCappedExport(opts.bitrate, plan.requested, { width, height, frameRate })
			: recommendedVideoBitrateKbps(width, height, frameRate);
		const startedAt = Date.now();
		try {
			const result = await exportProjectToBlob({
				...opts,
				copyJoin: undefined,
				width,
				height,
				frameRate,
				bitrate,
				renderMode: strategy.renderMode,
			});
			learnedStrategy = { ...strategy };
			if (attempt > 0) {
				console.warn(
					`[ExportFallback] Succeeded with ${strategyKey(strategy)} (${width}x${height}) after ${attempt} fallback(s)`,
				);
			}
			// The engine's own account wins: it applies the ceiling again with
			// the length it measures while encoding, which the plan matches but
			// cannot promise.
			const output = result.output;
			const capReasons = [
				...new Set([...plan.reasons, ...(output?.capReasons ?? [])]),
			];
			const effectiveFrameRate = output?.frameRate ?? frameRate;
			return {
				...result,
				effectiveWidth: output?.width ?? width,
				effectiveHeight: output?.height ?? height,
				effectiveFrameRate,
				effectiveBitrateKbps: output?.bitrateKbps ?? bitrate,
				scale: strategy.scale,
				attempts,
				requested: plan.requested,
				capped: plan.capped || output?.capped === true,
				capReasons,
				videoDurationSec:
					output?.durationSec ??
					exportFrameCount(plan.durationSec, effectiveFrameRate) /
						effectiveFrameRate,
				...(copyJoinSkipped ? { copyJoinSkipped } : {}),
			};
		} catch (err) {
			lastErr = err;
			const kind = classifyExportFailure(err);
			const message = err instanceof Error ? err.message : String(err);
			failedStrategies.add(strategyKey(strategy));
			attempts.push({
				strategy: strategyKey(strategy),
				width,
				height,
				cause: kind,
				error: message,
				ms: Date.now() - startedAt,
			});
			// An error, not a warning: the headless worker boxes keep only the
			// page's console errors, and a quietly downgraded render left no trace
			// of why the full size failed.
			console.error(
				`[ExportFallback] Attempt failed (${strategyKey(strategy)}, ${width}x${height}, cause=${kind}, ${Date.now() - startedAt}ms): ${message}`,
			);
			strategy = nextStrategy(strategy, kind);
			if (!strategy) break;
		}
	}

	// Every attempt failed: the thrown error carries each one, since a job that
	// ends here keeps only this message and the earlier attempts are what say
	// why the requested size never worked.
	const last =
		lastErr instanceof Error
			? lastErr.message
			: "Export failed after all fallback attempts";
	const trail = attempts
		.map(
			(a) =>
				`${a.strategy} ${a.width}x${a.height} (${a.cause}, ${a.ms}ms): ${a.error}`,
		)
		.join("\n");
	const error = new Error(trail ? `${last}\nAttempts:\n${trail}` : last);
	(error as Error & { attempts?: FailedExportAttempt[] }).attempts = attempts;
	throw error;
}
