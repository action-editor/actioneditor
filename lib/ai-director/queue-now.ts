/**
 * The review queue as it is now, for a question about it. Asked without it, a model in the browser said "your review
 * queue is currently empty" of one it had not seen (2026-12-30).
 */

import { said } from "./phrasing";
import { invokeDirectorServerTool } from "./run-mcp-tool";
import { plain } from "./translate-request";

const OF_THE_QUEUE =
	/\bqueue\b|\b(?:waiting|pending|left|ready|anything|any|which|what|how many)\b.*\b(?:review|approval|approved?|scheduled)\b|cola de revision|en revision|(?:por|para) aprobar|file de revision|en verification|a approuver|coda di revisione|in revisione|da approvare|fila de revisao|em revisao|para aprovar|रिव्यू|レビュー|承認待ち|审核|待审/;

const STATES: Record<string, string> = {
	pending: "being made",
	trimming: "being made",
	reviewing: "waiting for review",
	approved: "approved",
	scheduled: "scheduled",
	posting: "being posted",
	posted: "posted",
	failed: "not posted: it failed",
	rejected: "rejected",
};
/** Of one state: a model in the browser reads them in a few seconds. */
const NAMES = 8;

interface QueueItem {
	status?: string;
	clip_title?: string | null;
	title?: string | null;
	scheduled_for?: string | null;
}

/** What is in it, by state, as a note to answer from. Empty when the message is not about the queue. */
export async function queueNow(request: string, pipelineId?: string | null): Promise<string> {
	if (!OF_THE_QUEUE.test(plain(said(request)))) return "";
	const read = await invokeDirectorServerTool("queue_list", { limit: 50, ...(pipelineId ? { pipelineId } : {}) });
	const items = (read.result as { items?: QueueItem[] } | undefined)?.items;
	if (!read.ok || !Array.isArray(items)) return "REVIEW QUEUE: it could not be read just now.";
	const byState = new Map<string, string[]>();
	for (const item of items) {
		const state = STATES[item.status ?? ""] ?? item.status ?? "";
		const when = item.status === "scheduled" && item.scheduled_for ? ` for ${new Date(item.scheduled_for).toLocaleString()}` : "";
		byState.set(state, [...(byState.get(state) ?? []), `"${item.clip_title || item.title || "Untitled"}"${when}`]);
	}
	const lines = [...byState].map(([state, names]) => `- ${names.length} ${state}: ${names.slice(0, NAMES).join(", ")}${names.length > NAMES ? " and more" : ""}`);
	return `REVIEW QUEUE${pipelineId ? " of the open pipeline" : ""}, read just now:\n${lines.join("\n") || "- no video is in it"}`;
}
