/**
 * lib/mcp/retryable.ts — Classify browser-runtime job failures as retryable.
 *
 * A browser tab can fail a job for reasons that are about the *environment*, not
 * the request: a blocked/again model download (huggingface.co 403), a flaky
 * network, a WebGPU/WASM init hiccup, or a tab that got backgrounded/closed
 * mid-render. Those succeed when re-run on the always-on SaladCloud worker
 * (which has models baked in and stays foregrounded), so we retry them there.
 *
 * We deliberately do NOT retry deterministic/user errors (bad args, "not found",
 * validation) — re-running those just wastes GPU time and duplicates output.
 */

const RETRYABLE_PATTERNS: RegExp[] = [
	/forbidden access to file/i, // HF 403 on a model file
	/huggingface\.co/i, // any HF fetch failure
	/failed to fetch/i,
	// Node's (undici) wording for a dropped connection; a box's step to the
	// app failed this way 38 minutes into a clip-ideas run (QA 2026-11-09).
	/\bfetch failed\b/i,
	/\bund_err_/i,
	/network ?error/i,
	/load failed/i,
	/err_/i, // chromium net errors (ERR_CONNECTION_*, ERR_NETWORK_*)
	/timed? ?out/i,
	/stopped responding/i, // server idle-watchdog stall
	/no browser took this job/i, // never claimed: no tab was there (lib/mcp/page-runner.ts)
	/no cloud editor took this job/i, // never claimed by the box it was pinned to; another may be free
	/no progress/i,
	/transcript could not be saved/i, // the pieces it saved before are not heard again
	/model (failed to load|load failed)/i,
	/timestamped speech model failed to load/i,
	/download/i, // "could not download …"
	/webgpu|wasm|out of memory|device lost/i, // GPU/WASM init
	// A WebGPU readback aborted under the page (2026-11-09, social copy on a
	// box Chrome): "Failed to execute 'mapAsync' on 'GPUBuffer': Buffer was
	// unmapped before mapping was resolved."
	/gpubuffer|mapasync/i,
	// The tab's own model stood still, or its graphics chip was reset, and did so again after it was
	// loaded anew (lib/llm/backends/answer-stall.ts): the device's trouble, not the request's.
	/stopped answering on this device/i,
	/\b(429|502|503|504)\b/, // transient HTTP
	/econn(reset|refused)|socket hang ?up/i,
];

// Always retry these — the request is fine, it just hit the WRONG browser
// surface: a tab with a different pipeline's Generate section mounted, or no
// Generate section at all. Re-running on the always-on worker (which mounts the
// job's pipeline from its args) fixes it. Checked BEFORE the non-retryable list
// so the generic "can't run" copy in these messages doesn't block failover.
const FORCE_RETRYABLE_PATTERNS: RegExp[] = [
	/different pipeline/i, // another pipeline's Generate tab claimed the job
	/generate section for this pipeline/i, // no/other Generate tab mounted
	/generate tab and retry/i,
	// A tab left open across a deploy asks for chunks the new deploy no longer
	// serves, so every lazily-imported handler in it throws. Nothing about the
	// request is wrong — the same call succeeds on the worker (and in a reloaded
	// tab), and the tab takes itself out of the rotation once it sees one of
	// these. Forced, because the message also carries "load"/"failed" wording
	// that the non-retryable list would otherwise reject.
	/failed to load chunk/i,
	/chunkloaderror/i,
	/loading chunk \d+ failed/i,
	/error loading dynamically imported module/i,
	/failed to fetch dynamically imported module/i,
	// Leftover worker Chrome claimed a Comfy-only tool (compose / mesh / Wan).
	/runs on the GPU worker, not in this tab/i,
	// A tab holding an editor session found, as the render began, that loading
	// the saved template would replace that session's work (an edit ran after
	// the claim): the render is fine in another tab or on a cloud editor.
	/here would replace that session's project/i,
	/claimed by the ComfyUI controller/i,
	// The worker's Chrome went away mid-job: Playwright's own wording when the
	// box's page, context or browser closed, crashed or navigated under a
	// page.evaluate (workers/ai-image-video/src/controller.mjs runSidecarJob writes the
	// raw message as the job error). Nothing about the request is wrong; social
	// copy failed this way on 2026-11-09 and a hand resubmit succeeded. Forced,
	// because the evaluate prefix can wrap any text the lists below would reject.
	/target page, context or browser has been closed/i,
	/\btarget (?:closed|crashed)\b/i,
	/\bpage crashed\b/i,
	/browser has (?:been closed|disconnected)/i,
	/execution context was destroyed/i,
	/session closed\. most likely the page has been closed/i,
];

// Never retry these even if a broad pattern above also matches.
const NON_RETRYABLE_PATTERNS: RegExp[] = [
	/is required\b/i,
	/not found/i,
	/no completed transcript/i,
	/unsupported|invalid\b/i,
	/can'?t run\b/i, // "This browser session can't run <tool>"
];

/**
 * The sentence a tab job fails with when the person answered "Not now" to a
 * model download (DownloadConsentError in lib/browser-ai/download-consent.ts).
 * Unanchored: a poll may have appended its own words to the row's error.
 */
const DECLINED_DOWNLOAD = / was not downloaded(?: \(about [^)]*\))?, so it did not load\./;

/** A person said no to the download in their tab; nothing failed. */
export function isDeclinedDownloadError(message?: string | null): boolean {
	return !!message && DECLINED_DOWNLOAD.test(message);
}

/**
 * After a "Not now", the job is sent to the cloud only for a plan with cloud
 * processing (the owner's call, 2026-11-20): a Free account's no ends the job
 * with that sentence. `lacksCloud` is asked only for a declined download.
 */
export async function declinedDownloadEndsJob(
	message: string | null | undefined,
	lacksCloud: () => Promise<boolean>,
): Promise<boolean> {
	return isDeclinedDownloadError(message) && (await lacksCloud());
}

export function isRetryableBrowserError(message?: string | null): boolean {
	if (!message) return false;
	if (FORCE_RETRYABLE_PATTERNS.some((re) => re.test(message))) return true;
	if (NON_RETRYABLE_PATTERNS.some((re) => re.test(message))) return false;
	return RETRYABLE_PATTERNS.some((re) => re.test(message));
}
