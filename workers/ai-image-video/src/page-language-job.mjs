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
 */

const PAGE_LANGUAGE_TOOLS = new Set(["clip_generate_ideas", "generate_social_meta"]);

/** Clip ideas and social copy: never stepped on a box any more, whatever the app's entry says. */
export function isPageLanguageTool(tool) {
	return PAGE_LANGUAGE_TOOLS.has(tool);
}

/** Whether this job can be handed to the page: a page-language tool, with a page to open. */
export function runsInPage(job) {
	return isPageLanguageTool(job?.tool) && typeof job.authorizeUrl === "string" && job.authorizeUrl.length > 0;
}

/** Run the job in the person's page. `{ ran: false }` when the page cannot. */
export async function runLanguageJobInPage(pool, job) {
	return pool.evaluate(
		{ userId: job.userId, authorizeUrl: job.authorizeUrl, pipelineId: job.pipelineId ?? null },
		async (payload) => {
			const bridge = window.__worker;
			if (!bridge || typeof bridge.runJob !== "function") return { ran: false };
			return { ran: true, result: await bridge.runJob(payload) };
		},
		{ jobId: job.jobId, tool: job.tool, args: job.args ?? {}, ownKey: job.ownKey ?? null },
	);
}
