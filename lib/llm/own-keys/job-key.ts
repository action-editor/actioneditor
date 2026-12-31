/**
 * A queued job's own AI key, as the page running the job sees it: a pass, never the key
 * (./job-pass.ts makes and checks it).
 *
 * The job's claim brings `{ pass, provider, model }` for the kind of work the job is. While the
 * job runs, the page's prompts for that kind of work go to `/api/llm/own-key/job-complete` with
 * the pass; our server opens the key for each one. This is the one way a key answers on a box
 * page (`./page.ts` refuses the account's and the device's keys there).
 *
 * Kept per kind of work while the job's handler runs (`withJobKey`). A page runs one job of a
 * kind at a time; if two overlap, the later one's pass answers until it ends, then the earlier
 * one's again. Browser-safe: fetch only.
 */

import { publicSite } from "@/lib/site/public-site";
import { OwnKeyError } from "./client";
import { hasWorkflowKeyArg, isHouseKeyRef, OWN_KEY_JOB_USES, WORKFLOW_KEY_ARG, type WorkflowKeyRef, workflowKeyNote } from "./job-tools";
import { isOwnKeyProviderId, isOwnKeyUse, type OwnKeyChoice, type OwnKeyRequest, type OwnKeyUse } from "./uses";

export interface JobKey extends OwnKeyChoice {
	/** The job's pass for the forwarding route. Not a key; it ends with the job. */
	pass: string;
	/** A HighLevel workflow's key (an agency's or a location's): when it fails, the job fails. */
	workflow?: true;
	/** Beside `workflow`: this site's own key, for a paid run. The line the step reports names no key the person connected. */
	house?: true;
	/**
	 * A workflow's key that failed during this job, with the line the step reports. Every later
	 * prompt fails with it at once, and the job ends with it (`withJobKey`), whatever the work
	 * did with the failed prompt: stock copy or pause-cut ideas are never a workflow's result.
	 */
	failed?: OwnKeyError;
}

const PROVIDER_NAMES: Record<string, string> = { anthropic: "Claude", openai: "OpenAI", gemini: "Gemini" };

/** The claim's field that carries it. */
export const JOB_KEY_ARG = "__ownKeyPass";

const active = new Map<OwnKeyUse, JobKey[]>();

/** What a claim carries, or null when it is not a well-formed job key. */
export function parseJobKey(raw: unknown): (JobKey & { use: OwnKeyUse }) | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.pass !== "string" || !r.pass || !isOwnKeyUse(r.use) || !isOwnKeyProviderId(r.provider)) return null;
	// Only the kinds of work a queued job is (clip ideas, social copy); never the Director's.
	if (!Object.values(OWN_KEY_JOB_USES).includes(r.use)) return null;
	if (typeof r.model !== "string" || !r.model) return null;
	return {
		pass: r.pass,
		use: r.use,
		provider: r.provider,
		model: r.model,
		...(r.workflow === true ? { workflow: true as const } : {}),
		...(r.house === true ? { house: true as const } : {}),
	};
}

/**
 * Why a page must not run this job, or null. A job a HighLevel workflow queued on its key runs
 * only through that key's pass: with no pass (the key was removed, or its stamp did not check
 * out) the job fails, and is never answered by a model on the machine (W2).
 */
export function workflowJobWithoutKey(args: Record<string, unknown> | null | undefined, raw: unknown): string | null {
	if (!hasWorkflowKeyArg(args)) return null;
	const key = parseJobKey(raw);
	if (key?.workflow) return null;
	// Read as it is: a page cannot check a stamp, and this only picks the words.
	const stamp = args?.[WORKFLOW_KEY_ARG] as WorkflowKeyRef | null | undefined;
	if (typeof stamp?.id === "string" && isHouseKeyRef(stamp)) return `${publicSite().name}'s AI could not be used. Nothing was charged.`;
	return `The AI key connected for this HighLevel workflow could not be used. Check it in ${publicSite().name}'s HighLevel settings, then run the step again.`;
}

/** The job key that answers this kind of work on this page right now, or null. */
export function jobKeyFor(use: OwnKeyUse): JobKey | null {
	const stack = active.get(use);
	return stack?.length ? stack[stack.length - 1] : null;
}

/**
 * The failure a HighLevel workflow's key met during the job running this kind of work here, or
 * null. For code that catches a failed prompt and goes on with a stand-in (stock copy, ideas cut
 * at pauses): it throws this instead, so nothing of the kind is saved for a workflow.
 */
export function workflowKeyFailed(use: OwnKeyUse): OwnKeyError | null {
	const key = jobKeyFor(use);
	return (key?.workflow && key.failed) || null;
}

/**
 * Runs one job's handler with its key answering that kind of work. A HighLevel workflow's job
 * whose key failed on any prompt fails with the key's line, even when the handler went on.
 */
export async function withJobKey<T>(raw: unknown, run: () => Promise<T>): Promise<T> {
	const key = parseJobKey(raw);
	if (!key) return run();
	const { use, ...parsed } = key;
	const entry: JobKey = parsed;
	const stack = active.get(use) ?? [];
	stack.push(entry);
	active.set(use, stack);
	try {
		const result = await run();
		if (entry.workflow && entry.failed) throw entry.failed;
		return result;
	} finally {
		const i = stack.lastIndexOf(entry);
		if (i >= 0) stack.splice(i, 1);
		if (stack.length === 0) active.delete(use);
	}
}

/**
 * Runs questions that are an extra to a job whose result is saved: one the key fails on ends them, and not
 * the job. Throws what `run` throws.
 */
export async function asExtra<T>(use: OwnKeyUse, run: () => Promise<T>): Promise<T> {
	const key = jobKeyFor(use);
	const failedBefore = key?.failed;
	try {
		return await run();
	} finally {
		if (key) key.failed = failedBefore;
	}
}

/** One answer through the job's pass. Throws `OwnKeyError` as the tab's own route does. */
export async function completeViaJobKey(key: JobKey, request: OwnKeyRequest, signal?: AbortSignal): Promise<string> {
	if (key.workflow && key.failed) throw key.failed;
	// A workflow's key: the failure is kept on the job with the line its step reports (W2).
	const failure = (err: OwnKeyError): OwnKeyError => {
		if (!key.workflow) return err;
		key.failed = new OwnKeyError(workflowKeyNote(err.code, key.house ? null : (PROVIDER_NAMES[key.provider] ?? "AI")), err.code, err.status);
		return key.failed;
	};
	let res: Response;
	try {
		res = await fetch("/api/llm/own-key/job-complete", {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.pass}` },
			body: JSON.stringify(request),
			signal,
		});
	} catch (err) {
		if (signal?.aborted) throw new Error("Stopped");
		throw failure(new OwnKeyError(err instanceof Error ? err.message : "The answer could not be reached.", "unavailable", 502));
	}
	const json = (await res.json().catch(() => ({}))) as { text?: unknown; error?: unknown; code?: unknown };
	if (res.ok && typeof json.text === "string") return json.text;
	const code = typeof json.code === "string" ? json.code : "unavailable";
	// A request that was stopped (499) is nobody's failure.
	if (signal?.aborted) throw new Error("Stopped");
	throw failure(new OwnKeyError(typeof json.error === "string" ? json.error : "The AI key did not answer.", code, res.status));
}

export function _resetJobKeysForTests(): void {
	active.clear();
}
