/**
 * "Does the title cover her face?", asked about the video that is open. The
 * answer is on the canvas, so stills of it go to the picture model, and what it
 * sees is the reply. No model that runs in a browser got there by itself
 * (2026-12-30): they answered from the timeline, which knows no faces, or
 * searched the files. look.ts answers such a question about a file or a link.
 *
 * The words are read in English. In the app's other languages the message goes
 * on to the model.
 */

import { browserAiText } from "../i18n/page-text";
import { tabDirector } from "./artifact-tools";
import { detectFindRequest, detectSampling, runLookTurn } from "./look";
import { asksHow, givesOrderAnywhere, politeOrder } from "./phrasing";
import { withDirectorLanguage } from "./reply-language";
import { invokeDirectorServerTool, rawToolResult, runDirectorMcpTool } from "./run-mcp-tool";
import type { DirectorAgentTurn } from "./turn";

export interface CanvasLook {
	question: string;
	/** The seconds the message names. */
	times: number[];
	/** "At the start", "at the end". */
	edge?: "start" | "end";
	/** What it is about: the look happens while that is on screen. "whole": the video from start to end. */
	about: "title" | "text" | "captions" | "whole" | null;
}

/** How something appears: covered, unreadable, off the frame. */
const APPEARS = new RegExp(
	[
		"cover(?:s|ed|ing)?|hid(?:es?|den|ing)|block(?:s|ed|ing)?|overlap(?:s|ped|ping)?|obscur(?:es?|ed|ing)|behind|in front of|on top of|in the way",
		"readable|legible|visible|(?:easy|hard|possible|big enough|large enough) to (?:read|see)|cut[- ]?off|cropped|cent(?:er|re)ed|aligned|crooked|upside down|blurry|pixelated|in focus|washed out",
		"(?:off|out of|outside)(?: of)? (?:the )?(?:screen|frame|canvas|picture|edge)|off-?(?:screen|cent(?:er|re))",
		"too (?:small|tiny|big|large|huge|dark|bright|light|faint|low|high|close|wide|tall|thin|busy|blurry|crowded)",
	]
		.map((words) => `\\b(?:${words})\\b`)
		.join("|"),
	"i",
);
const LOOKS =
	/\bhow (?:does|do|did)\b[^.?!]*\blook\b|\bwhat (?:does|do)\b[^.?!]*\blook like\b|\b(?:does|do|is|are|if|whether)\b[^.?!]*\blook(?:s|ing)? (?:ok|okay|good|right|fine|nice|bad|wrong|odd|weird|off|clean|balanced|too)\b/i;
const SEEN = /\b(?:can|could|do|does|will|would) (?:you|we|i|people|viewers|someone|anyone)\b[^.?!]*\b(?:see|read|make out)\b|\bwhat colou?rs? (?:is|are)\b/i;
/** What there is at a time that is named: "What is on screen at 5 seconds?". What is heard then is not on the canvas. */
const AT_A_TIME = /\b(?:what(?:'s| is| are| do| does| happens)?|who(?:'s| is)?|is there|are there|how many|describe|look at)\b/i;
const HEARD = /\b(?:says?|said|saying|talk(?:s|ing)?|speak(?:s|ing)?|hear|sounds?|audio|music|voice|song|word for word)\b/i;
/** Something that can be on the canvas. */
const THING =
	/\b(?:titles?|headings?|headlines?|texts?|words?|letters?|captions?|subtitles?|logos?|watermark|faces?|heads?|eyes?|mouth|hands?|person|people|man|woman|speaker|presenter|products?|pictures?|photos?|images?|videos?|clips?|footage|frames?|background|graphics?|shapes?|stickers?|buttons?|names?|lower thirds?|canvas|screen|preview|shot|scene|slides?|edit|it|everything|anything|colou?rs?|fonts?)\b/i;
/** About the app, a file, a post or who can open it, not about what the canvas shows. */
const ELSEWHERE =
	/\b(?:export(?:s|ed|ing)?|render(?:s|ed|ing)?|download|upload|plans?|pric(?:e|es|ing)|costs?|pay|account|sign(?:ed)? (?:in|up)|formats?|licen[cs]e|subscription|credits?|settings?|menu|panel|toolbar|sidebar|inspector|timeline|tracks?|shortcut|keyboard|browser|app|action editor|feature|supports?|files?|folder|library|templates?|pipeline|public|private|online|everyone|others|other people|followers|share[ds]?|posted|published)\b/i;
/** The video from start to end: "Describe my video", "What is in this video?", "How does the video look?". */
const WHOLE_VIDEO = "(?:my|the|this|our) (?:whole |entire )?(?:video|edit|canvas|preview)";
const WHOLE = new RegExp(
	[
		`\\b(?:describe|look (?:at|through)|check|review|inspect|watch)\\b[^.?!]*\\b${WHOLE_VIDEO}\\b`,
		`\\bwhat (?:does|do) ${WHOLE_VIDEO} show\\b`,
		`\\bwhat(?:'s| is) (?:(?:happening|going on|shown|visible) )?(?:in|on) ${WHOLE_VIDEO}\\b`,
		`\\bhow (?:does|do|did) ${WHOLE_VIDEO} look\\b|\\b(?:does|is) ${WHOLE_VIDEO} look`,
	].join("|"),
	"i",
);
/** "Can the title go behind her?" asks for an edit, "Can people read it?" for a look. */
const ASKS = /^(?:is|are|was|were|does|do|did|will|(?:can|could|would) (?:you|we|i|they|people|viewers|someone|anyone)|what|how|who|has|have|isn'?t|aren'?t|doesn'?t|don'?t|which)\b/i;
const ASKS_WHAT_CAN_BE_DONE = /\bhow (?:does|do|did)\b[^.?!]*\blook (?:at|for|through|up)\b|\b(?:possible|able|way) to (?!read\b|see\b)|^(?:can|could|would) (?!you\b|we\b|i\b|they\b|people\b|viewers\b|someone\b|anyone\b)/i;
const TELLS_TO_LOOK = /^(?:please )?(?:(?:have|take) a look|look|check|see|tell me|describe|inspect)\b/i;

/** The seconds a message names, "0:12" included. */
function namedTimes(text: string): { times: number[]; edge?: "start" | "end" } {
	const clock = [...text.matchAll(/(?<![\d:.])(\d{1,2}):([0-5]\d)(?![\d:])/g)].filter((m) => m[0] !== "9:16").map((m) => Number(m[1]) * 60 + Number(m[2]));
	const at = detectSampling(text).times ?? [];
	const mark = /\b(\d+(?:\.\d+)?)[- ]?(?:s|secs?|seconds?)\s+(?:in|mark)\b|\bsecond (\d+)\b/i.exec(text);
	const first = /\bfirst (\d+(?:\.\d+)?|few) seconds?\b/i.exec(text);
	const times = clock.length ? clock : at.length ? at : mark ? [Number(mark[1] ?? mark[2])] : first ? [first[1] === "few" ? 1.5 : Number(first[1]) / 2] : [];
	if (times.length) return { times: [...new Set(times)].slice(0, 4) };
	if (/\b(?:at|in|near) the (?:very )?(?:start|beginning|opening)\b|\b(?:first|opening) (?:frame|shot)\b/i.test(text)) return { times: [], edge: "start" };
	if (/\b(?:at|in|near) the (?:very )?end(?:ing)?\b|\b(?:last|final) (?:frame|shot)\b/i.test(text)) return { times: [], edge: "end" };
	return { times: [] };
}

/** The question about what the open video shows, or null when the message is anything else. */
export function detectCanvasLook(message: string): CanvasLook | null {
	const text = message.trim();
	if (!text || text.length > 400 || /https?:\/\//i.test(text)) return null;
	const words = politeOrder(text) ?? text;
	if (!(ASKS.test(text) || TELLS_TO_LOOK.test(words))) return null;
	if (asksHow(text) || ASKS_WHAT_CAN_BE_DONE.test(text) || givesOrderAnywhere(words) || ELSEWHERE.test(text) || !THING.test(text)) return null;
	const at = namedTimes(text);
	const timed = (at.times.length > 0 || at.edge !== undefined) && AT_A_TIME.test(text) && !HEARD.test(text);
	const whole = WHOLE.test(text);
	if (!APPEARS.test(text) && !LOOKS.test(text) && !SEEN.test(text) && !timed && !whole) return null;
	// "Is there a clip where the title covers her face?" is a search.
	if (detectFindRequest(text, [])) return null;
	const about = /\b(?:title|heading|headline)\b/i.test(text) ? "title" : /\b(?:captions?|subtitles?)\b/i.test(text) ? "captions" : /\b(?:texts?|words?|letters?|titles|fonts?)\b/i.test(text) ? "text" : whole ? "whole" : null;
	return { question: text, ...at, about };
}

interface Row {
	kind?: string;
	start: number;
	duration: number;
}

/** What `editor_state` says, as far as a look needs it. */
export interface CanvasState {
	duration?: number;
	tracks?: Array<{ type?: string; hidden?: boolean; clips?: Row[] }>;
}

const round = (t: number): number => Math.max(0, Math.round(t * 10) / 10);
/** A text that comes in and goes out is whole in the middle of its time. A long one is looked at twice: what is behind it moves. */
const within = (row: Row): number[] => (row.duration > 6 ? [round(row.start + row.duration / 3), round(row.start + (row.duration * 2) / 3)] : [round(row.start + row.duration / 2)]);

/**
 * The seconds to look at, three at most. A time the message names wins; then
 * the one the person has on screen, while the thing they ask about is there;
 * then that thing's own time. Null when it is not in the project: then it is no
 * question about this video.
 */
export function canvasTimes(look: CanvasLook, state: CanvasState, playhead: number): number[] | null {
	const rows = (state.tracks ?? [])
		.filter((track) => !track.hidden && track.type !== "audio")
		.flatMap((track) => track.clips ?? [])
		.sort((a, b) => a.start - b.start);
	if (!rows.length) return null;
	const end = state.duration || Math.max(...rows.map((row) => row.start + row.duration));
	const kind = look.about === "captions" ? "caption" : look.about === "title" || look.about === "text" ? "text" : null;
	const asked = kind ? rows.filter((row) => row.kind === kind) : rows;
	if (!asked.length) return null;
	if (look.times.length) return look.times.map((t) => round(Math.min(t, Math.max(0, end - 0.1)))).slice(0, 4);
	if (look.edge) return [round(look.edge === "start" ? Math.min(1, end / 4) : end - Math.min(0.5, end / 4))];
	if (look.about === "whole") return [...new Set([end / 6, end / 2, (end * 5) / 6].map(round))];
	const subject = look.about === "title" ? asked.slice(0, 1) : asked;
	// At 0 the playhead was never moved, and what fades in is not there yet.
	if (playhead > 0 && subject.some((row) => playhead >= row.start && playhead < row.start + row.duration)) return [round(playhead)];
	if (!kind) return [round(end / 2)];
	if (kind === "caption") return [round(asked[Math.floor(asked.length / 2)].start + asked[Math.floor(asked.length / 2)].duration / 2)];
	return [...new Set(subject.flatMap(within))].slice(0, 3);
}

const clock = (t: number): string => {
	const s = Math.floor(t);
	const tenth = Math.round((t - s) * 10);
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}${tenth ? `.${tenth}` : ""}`;
};

const said = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** Answers a question about the open video with a look at it, or null when the message is none. */
export async function runCanvasLookTurn(
	request: string,
	opts: { transcript: string; onStatus?: (text: string) => void },
): Promise<DirectorAgentTurn | null> {
	const look = detectCanvasLook(request);
	if (!look) return null;
	const run = await runDirectorMcpTool("editor_state", {}, { detailLimit: 8000 });
	if (!run.ok) return null;
	const { useTimelineStore } = await import("@/packages/actioneditor-editor/stores/timeline-store");
	const times = canvasTimes(look, (rawToolResult(run) ?? {}) as CanvasState, useTimelineStore.getState().playheadPosition);
	if (!times) return null;
	const base = { waiting: false, slideDraft: null } as const;
	const failed = (reason: string): DirectorAgentTurn => ({ ...base, transcript: opts.transcript, reply: browserAiText("look.failed", { reason }) });
	const question = withDirectorLanguage(look.question);
	opts.onStatus?.("Looking at the video…");
	if (!tabDirector()) {
		// An account's picture tool is on the server: it gets the stills by address.
		const images: string[] = [];
		for (const time of times) {
			const still = await runDirectorMcpTool("editor_render_preview", { time, format: "jpg", width: 768 });
			const url = said((rawToolResult(still) as { imageUrl?: unknown } | undefined)?.imageUrl);
			if (!still.ok || !url) return failed(still.ok ? "the preview has no picture" : still.summary);
			images.push(url);
		}
		return runLookTurn({ mode: "ask", question, images }, opts);
	}
	const res = await invokeDirectorServerTool("media_understand", { mode: "ask", question, canvasTimes: times });
	const seen = (res.ok ? res.result : {}) as { ok?: boolean; error?: unknown; text?: unknown; structured?: { answer?: unknown; evidence?: unknown } | null };
	const answer = said(seen.structured?.answer);
	if (!answer) return failed(res.error ?? (said(seen.error) || "the picture model gave no answer"));
	const evidence = said(seen.structured?.evidence);
	const reply = [answer, evidence && !answer.includes(evidence) ? evidence : "", browserAiText("look.lookedAt", { times: times.map(clock).join(", ") })]
		.filter(Boolean)
		.map((part) => (/[.!?…。！？।]$/.test(part) ? part : `${part}.`))
		.join(" ");
	return { ...base, reply, transcript: [opts.transcript, `LOOKED (the video at ${times.join(" s and ")} s): ${answer} ${evidence}`.slice(0, 400)].filter(Boolean).join("\n") };
}
