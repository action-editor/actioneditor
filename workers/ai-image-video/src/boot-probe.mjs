/**
 * The capability check, run by the box itself once after it is ready.
 *
 * The marks only a real Chrome can prove (webgpu_adapter, webgpu_f16,
 * webcodecs_h264, render_export, hw_decode_safe) are written by
 * capability-probe.mjs, and until now only when someone asked for it
 * (worker_test kind "probe"). A box rented again came up without them, and an
 * editor box with no webgpu_adapter mark is never handed a vision job
 * (lib/fleet/editor-vision-fallback.ts editorChromeSees). Two editor boxes
 * rented 2026-11-15 sat that way for a day.
 *
 * So, on the browser-editor image only (the controller starts this; the
 * ai-image-video box is left to a request): once per process, when the GPU gate has passed, the after-boot weights
 * are loaded, and the box is doing nothing, run the Chrome part of the check.
 * The Comfy workflows are left to a request: they start Comfy and take the
 * card for minutes. A try that throws is repeated a few times, spaced out.
 */

export const BOOT_PROBE_TICK_MS = 30_000;
export const BOOT_PROBE_RETRY_MS = 10 * 60_000;
export const BOOT_PROBE_MAX_TRIES = 3;

/** Payload states in which the box's own files are all there (or it loads none). */
const PAYLOAD_SETTLED = new Set(["ready", "n/a"]);

/**
 * Should the check start now? `state` is this module's own record;
 * `box` is what the box is doing at this moment.
 */
export function bootProbeDue(state, box, now) {
	if (state.done || state.running) return false;
	if (state.tries >= BOOT_PROBE_MAX_TRIES) return false;
	if (state.lastTryAt && now - state.lastTryAt < BOOT_PROBE_RETRY_MS) return false;
	if (box.gate !== "pass") return false;
	if (!PAYLOAD_SETTLED.has(box.payload)) return false;
	// The check opens a Chrome of its own: never beside a person's page, a job,
	// a language model on the card, Comfy, or a live stream.
	if (box.contexts !== 0 || box.activeJobs !== 0) return false;
	if (box.gpuMode !== "idle" && box.gpuMode !== "chrome") return false;
	if (box.llmPinned || box.livestream !== "off") return false;
	return true;
}

export function newBootProbeState() {
	return { done: false, running: false, tries: 0, lastTryAt: 0 };
}

/**
 * One look: start the check when it is due. `read` returns the box's state,
 * `run` runs the check and resolves when its marks are posted.
 */
export async function bootProbeTick(state, { read, run, now = Date.now, log = console }) {
	let box;
	try {
		box = await read();
	} catch {
		return false;
	}
	if (!bootProbeDue(state, box, now())) return false;
	state.running = true;
	state.tries += 1;
	state.lastTryAt = now();
	try {
		await run();
		state.done = true;
		log.log("[boot-probe] capability check posted");
	} catch (e) {
		log.warn("[boot-probe] capability check failed:", e?.message ?? e);
	} finally {
		state.running = false;
	}
	return true;
}

/** Look every BOOT_PROBE_TICK_MS until the check has run or the tries are spent. */
export function startBootProbe(deps) {
	const state = newBootProbeState();
	const timer = setInterval(() => {
		if (state.done || state.tries >= BOOT_PROBE_MAX_TRIES) {
			clearInterval(timer);
			return;
		}
		void bootProbeTick(state, deps);
	}, BOOT_PROBE_TICK_MS);
	timer.unref?.();
	return state;
}
