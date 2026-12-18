/**
 * text-llm-answers.ts — The answers of a language job, kept by the server
 * between steps (table mcp_job_llm_answers).
 *
 * /api/worker/text-llm reruns the tool on every step and replays the answers
 * it has; the box used to carry them all and post them each step, and lost
 * them when the job parked on a scene timeline. Now each answer is stored
 * under a hash of its call key and the box posts only the newest one, with
 * the key the step gave it (promptKey).
 */

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { type LlmCompleteOpts, llmCallKey } from "@/lib/llm/complete-slot";

/** sha256 of the call key: the prompt and every option that changes the answer. */
export function answerKeyHash(prompt: string, opts?: LlmCompleteOpts): string {
	return createHash("sha256").update(llmCallKey(prompt, opts)).digest("hex");
}

const KEY = /^[0-9a-f]{64}$/;

export function isAnswerKey(value: unknown): value is string {
	return typeof value === "string" && KEY.test(value);
}

/** Every stored answer of the job, by key. */
export async function loadJobAnswers(supabase: SupabaseClient, jobId: string): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const PAGE = 500;
	for (let from = 0; ; from += PAGE) {
		const { data, error } = await supabase
			.from("mcp_job_llm_answers")
			.select("key_hash, text")
			.eq("job_id", jobId)
			.order("created_at", { ascending: true })
			.range(from, from + PAGE - 1);
		if (error) throw new Error(`mcp_job_llm_answers: ${error.message}`);
		for (const row of data ?? []) out.set(String(row.key_hash), String(row.text ?? ""));
		if (!data || data.length < PAGE) break;
	}
	return out;
}

/** Store one answer; a repeat of the same key keeps the first. */
export async function saveJobAnswer(
	supabase: SupabaseClient,
	jobId: string,
	keyHash: string,
	text: string,
): Promise<void> {
	const { error } = await supabase
		.from("mcp_job_llm_answers")
		.upsert({ job_id: jobId, key_hash: keyHash, text }, { onConflict: "job_id,key_hash", ignoreDuplicates: true });
	if (error) throw new Error(`mcp_job_llm_answers: ${error.message}`);
}

/** How far back a retry looks for earlier tries (a retry of a retry of ...). */
const MAX_RETRY_HOPS = 4;

/**
 * The tries before this job, nearest first. A retry is a new row; every retry
 * path marks the row it replaces with `args.__retryJobId` pointing at it
 * (worker/pending, lib/mcp/job-staleness.ts, lib/mcp/relay.ts).
 */
export async function earlierTries(
	supabase: SupabaseClient,
	job: { jobId: string; userId: string; tool: string },
): Promise<string[]> {
	const ids: string[] = [];
	let target = job.jobId;
	for (let hop = 0; hop < MAX_RETRY_HOPS; hop++) {
		const { data, error } = await supabase
			.from("mcp_jobs")
			.select("id")
			.eq("user_id", job.userId)
			.eq("tool", job.tool)
			.eq("args->>__retryJobId", target)
			.limit(1)
			.maybeSingle();
		if (error || !data?.id || ids.includes(String(data.id))) break;
		ids.push(String(data.id));
		target = String(data.id);
	}
	return ids;
}

/**
 * A retry starts where its earlier tries stopped: their answers are copied
 * onto this job. QA 2026-11-09: job 3f6bf056 failed after 39 answers and its
 * retry df7605d0 asked all of them again (22 min) before failing too. An
 * answer is keyed by the exact prompt and options, so one only replays where
 * the retry asks the same thing. Returns how many were copied.
 */
export async function seedAnswersFromEarlierTries(
	supabase: SupabaseClient,
	job: { jobId: string; userId: string; tool: string },
): Promise<number> {
	const tries = await earlierTries(supabase, job);
	let copied = 0;
	for (const id of tries) {
		const prior = await loadJobAnswers(supabase, id);
		const rows = [...prior].map(([key_hash, text]) => ({ job_id: job.jobId, key_hash, text }));
		for (let i = 0; i < rows.length; i += 200) {
			const { error } = await supabase
				.from("mcp_job_llm_answers")
				.upsert(rows.slice(i, i + 200), { onConflict: "job_id,key_hash", ignoreDuplicates: true });
			if (error) throw new Error(`mcp_job_llm_answers: ${error.message}`);
		}
		copied += rows.length;
	}
	return copied;
}
