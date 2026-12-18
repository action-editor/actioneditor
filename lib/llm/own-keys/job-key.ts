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

import { OwnKeyError } from "./client";
import { hasWorkflowKeyArg, OWN_KEY_JOB_USES } from "./job-tools";
import { isOwnKeyProviderId, isOwnKeyUse, type OwnKeyChoice, type OwnKeyRequest, type OwnKeyUse } from "./uses";

export interface JobKey extends OwnKeyChoice {
	/** The job's pass for the forwarding route. Not a key; it ends with the job. */
	pass: string;
	/** A HighLevel workflow's key (an agency's or a location's): when it fails, the job fails. */
	workflow?: true;
}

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
	return { pass: r.pass, use: r.use, provider: r.provider, model: r.model, ...(r.workflow === true ? { workflow: true as const } : {}) };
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
	return "The AI key connected for this HighLevel workflow could not be used. Check it in Action Editor's HighLevel settings, then run the step again.";
}

/** The job key that answers this kind of work on this page right now, or null. */
export function jobKeyFor(use: OwnKeyUse): JobKey | null {
	const stack = active.get(use);
	return stack?.length ? stack[stack.length - 1] : null;
}

/** Runs one job's handler with its key answering that kind of work. */
export async function withJobKey<T>(raw: unknown, run: () => Promise<T>): Promise<T> {
	const key = parseJobKey(raw);
	if (!key) return run();
	const { use, ...entry } = key;
	const stack = active.get(use) ?? [];
	stack.push(entry);
	active.set(use, stack);
	try {
		return await run();
	} finally {
		const i = stack.lastIndexOf(entry);
		if (i >= 0) stack.splice(i, 1);
		if (stack.length === 0) active.delete(use);
	}
}

/** One answer through the job's pass. Throws `OwnKeyError` as the tab's own route does. */
export async function completeViaJobKey(key: JobKey, request: OwnKeyRequest, signal?: AbortSignal): Promise<string> {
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
		throw new OwnKeyError(err instanceof Error ? err.message : "The answer could not be reached.", "unavailable", 502);
	}
	const json = (await res.json().catch(() => ({}))) as { text?: unknown; error?: unknown; code?: unknown };
	if (res.ok && typeof json.text === "string") return json.text;
	const code = typeof json.code === "string" ? json.code : "unavailable";
	throw new OwnKeyError(typeof json.error === "string" ? json.error : "The AI key did not answer.", code, res.status);
}

export function _resetJobKeysForTests(): void {
	active.clear();
}
