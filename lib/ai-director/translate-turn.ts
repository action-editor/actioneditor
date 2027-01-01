/**
 * A translation the message itself settles (translate-request.ts), run without a
 * model: the words change on the timeline and the reply says into what.
 */

import { browserAiText } from "../i18n/page-text";
import { getEditorHost } from "@/packages/editor-host";
import { onScreenNow } from "./open-video";
import { wordsMeant } from "./pointed-at";
import { invokeDirectorServerTool, rawToolResult, runDirectorMcpTool } from "./run-mcp-tool";
import { detectTranslateRequest, wordsOnTimeline } from "./translate-request";
import type { DirectorAgentTurn } from "./turn";

/** A post's title and text, written in the chat: "translate the title" after it may mean that one. */
const POST_TEXT = /(?:^|\s)#\p{L}|\b(?:title|description|caption|hashtags?)\s*:/iu;

/** An account's `translate` is the server's, which knows no timeline: this tab runs its own, like a guest's. */
async function translateHere(args: { clipIds: string[]; target: string; source?: string }): Promise<{ ok: boolean; result?: unknown; error?: string }> {
	if (!getEditorHost().director.accountTools) return invokeDirectorServerTool("translate", args);
	const [{ runExclusive }, { timelineTranslationNote, translateOnTimeline }] = await Promise.all([
		import("../browser-ai/work-gate"),
		import("@/packages/actioneditor-editor/services/timeline-translate"),
	]);
	try {
		const out = await runExclusive("llm-generate", { priority: "interactive", label: "translate" }, (signal) =>
			translateOnTimeline({ clips: args.clipIds, target: args.target, source: args.source, signal }),
		);
		return { ok: true, result: { note: timelineTranslationNote(out) } };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

/** Null when the message is no such request, or the timeline has none of the words it names. */
export async function runTranslateTurn(
	request: string,
	opts: { transcript: string; history?: ReadonlyArray<{ role: string; text: string }>; onStatus?: (text: string) => void },
): Promise<DirectorAgentTurn | null> {
	const ask = detectTranslateRequest(request);
	if (!ask) return null;
	const before = (opts.history ?? []).filter((turn) => turn.role !== "user").at(-1);
	if (before && POST_TEXT.test(before.text)) return null;
	const run = await runDirectorMcpTool("editor_state", {}, { detailLimit: 8000 });
	const there = (run.ok ? rawToolResult(run) : null) as { textClips?: unknown[]; subtitleCount?: number; tracks?: Array<{ clips?: Array<{ id: string }> }> } | null | undefined;
	const named = wordsOnTimeline(ask.words, { texts: there?.textClips?.length ?? 0, captions: there?.subtitleCount ?? 0 });
	if (!named) return null;
	const clipIds = getEditorHost().director.accountTools ? wordsMeant(request, named, (there?.tracks ?? []).flatMap(({ clips = [] }) => clips), await onScreenNow()) : named;
	opts.onStatus?.("Translating…");
	const args = { clipIds, target: ask.target, ...(ask.source ? { source: ask.source } : {}) };
	const done = await translateHere(args);
	const note = (done.result as { note?: unknown } | undefined)?.note;
	const reply = done.ok && typeof note === "string" && note ? note : browserAiText("translate.timelineFailed", { reason: done.error ?? "" });
	return { reply, transcript: [opts.transcript, `- translate ${JSON.stringify(args)} -> ${reply}`].filter(Boolean).join("\n"), waiting: false, slideDraft: null };
}
