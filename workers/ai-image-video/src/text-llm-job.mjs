/**
 * Clip ideas and social copy on the language box.
 * Prompts are built by the app (the same ones Chrome used). Each answer is a
 * localhost llama-server call, so the model stays loaded.
 */

import { completeLlm } from "./llm-runtime.mjs";

const TEXT_TOOLS = new Set([
	"clip_generate_ideas",
	"generate_social_meta",
	"director_ask",
]);

export function isQwen38TextTool(tool) {
	return TEXT_TOOLS.has(tool);
}

/** Gateway and rate-limit replies: the step never ran, or ran and can run again. */
const TRANSIENT_STATUS = new Set([408, 429, 502, 503, 504]);
const STEP_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

/**
 * One step request, sent again when the connection drops ("fetch failed") or
 * the gateway answers 408/429/502/503/504. Safe to repeat: the server keeps
 * answers by (job, key) and ignores a duplicate, and it reruns the tool from
 * the saved answers on every step. QA 2026-11-09 (job a117b753): one dropped
 * connection between the box and Vercel ended a run 38 minutes and 57 answers
 * in.
 */
export async function postStep(url, init, delaysMs = STEP_RETRY_DELAYS_MS) {
	for (let attempt = 0; ; attempt++) {
		const wait = delaysMs[attempt];
		try {
			const res = await fetch(url, { ...init, signal: AbortSignal.timeout(120_000) });
			const data = await res.json().catch(() => ({}));
			if (res.ok || !TRANSIENT_STATUS.has(res.status) || wait == null) return { res, data };
			console.warn(`[text-llm] step answered ${res.status}; trying again in ${wait / 1000}s`);
		} catch (err) {
			if (wait == null) throw err;
			const cause = err?.cause?.code ?? err?.cause?.message ?? "";
			console.warn(`[text-llm] step failed (${err?.message ?? err}${cause ? `: ${cause}` : ""}); trying again in ${wait / 1000}s`);
		}
		await new Promise((r) => setTimeout(r, wait));
	}
}

/**
 * Step the job through /api/worker/text-llm until it is done, parks on a
 * scene timeline or yields. The server keeps the answers by job
 * (mcp_job_llm_answers): each step posts only the newest answer, under the
 * promptKey the server gave its prompt, so the request stays small and the
 * answers outlast a timeline wait. A server that gives no promptKey (older
 * app) gets every answer each step, as before.
 */
export async function runQwen38TextJob(job, opts) {
	const seeded = Array.isArray(job.args?.__qwenCompletions) ? job.args.__qwenCompletions : [];
	/** Answers the server cannot key (older app): posted whole every step. */
	const unkeyed = [...seeded];
	/** The newest answer, posted once with its key. */
	let answer = null;
	const complete = typeof opts.complete === "function" ? opts.complete : completeLlm;
	let fresh = 0;
	const instanceId = opts.instanceId;
	for (let step = 0; step < 800; step++) {
		const { res, data } = await postStep(
			`${opts.appBaseUrl}/api/worker/text-llm?instanceId=${encodeURIComponent(instanceId)}`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${opts.controlToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					tool: job.tool,
					args: job.args ?? {},
					userId: job.userId,
					...(job.jobId ? { jobId: job.jobId } : {}),
					...(answer ? { answer } : {}),
					completions: unkeyed,
				}),
			},
			opts.stepRetryDelaysMs,
		);
		if (!res.ok) {
			throw new Error(
				typeof data.error === "string" ? data.error : `text-llm ${res.status}`,
			);
		}
		// The server stored it (it answered this step after reading it).
		answer = null;
		if (data.done) return data.result ?? { ok: true };
		if (data.defer === true && typeof data.visionJobId === "string" && data.visionJobId) {
			return { deferred: true, visionJobId: data.visionJobId };
		}
		if (typeof data.prompt !== "string" || !data.prompt.trim()) {
			throw new Error("text-llm step returned no prompt");
		}
		// One fresh answer, then the next waiting user. Nobody waiting: keep going.
		if (fresh >= 1 && data.othersWaiting === true) {
			return { yielded: true, completions: unkeyed };
		}
		const out = await complete({
			prompt: data.prompt,
			systemPrompt:
				typeof data.systemPrompt === "string" ? data.systemPrompt : undefined,
			maxTokens: typeof data.maxTokens === "number" ? data.maxTokens : undefined,
			temperature:
				typeof data.temperature === "number" ? data.temperature : undefined,
			thinking: data.thinking === true,
			schema:
				data.schema && typeof data.schema === "object" && !Array.isArray(data.schema)
					? data.schema
					: undefined,
		});
		const text = typeof out === "string" ? out : String(out?.text ?? "");
		if (job.jobId && typeof data.promptKey === "string" && data.promptKey) {
			answer = { key: data.promptKey, text };
		} else {
			unkeyed.push({
				prompt: data.prompt,
				systemPrompt: data.systemPrompt ?? null,
				maxTokens: data.maxTokens ?? null,
				temperature: data.temperature ?? null,
				thinking: data.thinking === true,
				schema: data.schema ?? null,
				text,
			});
		}
		fresh += 1;
	}
	throw new Error("text-llm exceeded 800 steps");
}
