/**
 * Clip ideas and social copy run whole in the person's page on this box.
 * The controller
 * still claims the job and holds the seat; the page it opens for that person
 * runs the tool with its own model, and reads and saves through the job's
 * routes on the app. No prompt is built on the app's server.
 *
 * The pending route marks such a job `pageRun` (app/api/worker/pending). An
 * own AI key comes as `ownKey`, a one-job pass: the page sends each prompt
 * through the app's forwarding route and never sees the key.
 *
 * The app no longer steps these jobs (/api/worker/text-llm refuses them,
 * stage 4d). A page whose bundle has no `runJob` yet answers `{ ran: false }`,
 * and the controller puts the job back in the queue for the next poll, by
 * which time the page has reloaded the new bundle.
 *
 * A page opened before a publish asks for script files the publish removed
 * ("Failed to fetch dynamically imported module"), and the page's own recovery
 * may reload it under the job ("Execution context was destroyed"). Neither is
 * the job's fault: the page is reloaded onto the current build and the job run
 * once more. Three such failures in a row used to stop the machine getting
 * writing jobs at all (lib/fleet/lane-holds.ts).
 *
 * The page keeps the job's latest progress line in `window.__workerJobProgress`
 * (worker-bridge.ts runJob); it is read every few seconds and passed on, so
 * the job does not sit at its first line for the whole run.
 *
 * With no key, a person's own machine writes with a model on its processor (lib/fleet/
 * own-machine-language.ts), many minutes a job. So a cancel on the job's row reaches the page,
 * which stops the model, and the controller there goes on polling while the page writes
 * (createWritingLine): an edit still gets its page.
 */

import { JobCancelledError, onJobCancel } from "./job-cancel.mjs";

/** How often the page's progress line is read while its job runs. */
export const PAGE_PROGRESS_EVERY_MS = 4_000;

const STALE_PAGE_PATTERNS = [
	/ChunkLoadError/i,
	/Loading (CSS )?chunk [\w-]+ failed/i,
	/Failed to fetch dynamically imported module/i,
	/error loading dynamically imported module/i,
	/Importing a module script failed/i,
	/Failed to load chunk/i,
	/Execution context was destroyed/i,
];

/** The page ran an older build than the site serves, or was reloaded under the job: a reload fixes it. */
export function isStalePageError(err) {
	const text = `${err?.name ?? ""} ${err?.message ?? err ?? ""}`;
	return STALE_PAGE_PATTERNS.some((re) => re.test(text));
}

const PAGE_LANGUAGE_TOOLS = new Set(["clip_generate_ideas", "generate_social_meta"]);

/** Clip ideas and social copy: never stepped on a box any more, whatever the app's entry says. */
export function isPageLanguageTool(tool) {
	return PAGE_LANGUAGE_TOOLS.has(tool);
}

/** Whether this job can be handed to the page: a page-language tool, with a page to open. */
export function runsInPage(job) {
	return isPageLanguageTool(job?.tool) && typeof job.authorizeUrl === "string" && job.authorizeUrl.length > 0;
}

/**
 * Run the job in the person's page. `{ ran: false }` when the page cannot.
 * `onProgress` gets the page's progress lines while the job runs.
 *
 * @param {any} pool
 * @param {any} job
 * @param {{ onProgress?: (line: any) => unknown, progressEveryMs?: number }} [opts]
 */
export async function runLanguageJobInPage(pool, job, { onProgress, progressEveryMs = PAGE_PROGRESS_EVERY_MS } = {}) {
	// The page as it is, whatever pipeline it was opened for: the job names its own, and a page
	// opened again for that would lose its loaded model and close the person's editor sessions.
	const pipelineId = pool.has?.(job.userId) ? null : (job.pipelineId ?? null);
	const seat = { userId: job.userId, authorizeUrl: job.authorizeUrl, pipelineId };
	const payload = { jobId: job.jobId, tool: job.tool, args: job.args ?? {}, ownKey: job.ownKey ?? null };
	const run = () =>
		pool.evaluate(
			seat,
			async (handed) => {
				const bridge = window.__worker;
				if (!bridge || typeof bridge.runJob !== "function") return { ran: false };
				return { ran: true, result: await bridge.runJob(handed) };
			},
			payload,
		);
	const watch =
		typeof onProgress === "function" && typeof pool.evaluateOnExisting === "function"
			? setInterval(() => {
					pool
						.evaluateOnExisting(job.userId, (jobId) => window.__workerJobProgress?.[jobId] ?? null, job.jobId)
						.then((line) => {
							if (line && typeof line === "object") onProgress(line);
						})
						// No page yet, or it is reloading: the next read finds it.
						.catch(() => {});
				}, progressEveryMs)
			: null;
	// Cancelled from its row: the page is told to stop, and nothing here waits for it to.
	let stopWaiting = () => {};
	const cancelled = new Promise((_, reject) => {
		stopWaiting = onJobCancel(() => {
			if (typeof pool.evaluateOnExisting === "function") {
				pool.evaluateOnExisting(job.userId, (jobId) => window.__worker?.cancelJob?.(jobId), job.jobId).catch(() => {});
			}
			reject(new JobCancelledError());
		});
	});
	cancelled.catch(() => {});
	const runOnce = () => Promise.race([run(), cancelled]);
	try {
		try {
			return await runOnce();
		} catch (err) {
			if (!isStalePageError(err) || typeof pool.reloadPage !== "function") throw err;
			console.log(`[drain] ${job.tool} page is on an older build (${String(err?.message ?? err).slice(0, 120)}); reloading it and running once more`);
			await pool.reloadPage(job.userId);
			return await runOnce();
		}
	} finally {
		stopWaiting();
		if (watch) clearInterval(watch);
	}
}

/**
 * The writing job a person's own machine has under way. The controller starts it and comes back
 * to its poll at once; one at a time, and the app offers the next one again on a later poll.
 */
export function createWritingLine() {
	/** @type {string | null} */
	let current = null;
	return {
		/** The job under way, or null. */
		get jobId() {
			return current;
		},
		/** Start it unless one is under way. `run` reports its own failure. */
		start(jobId, run) {
			if (current !== null) return false;
			current = jobId;
			Promise.resolve()
				.then(run)
				.catch(() => {})
				.finally(() => {
					current = null;
				});
			return true;
		},
	};
}
