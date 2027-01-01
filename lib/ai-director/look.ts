/**
 * look.ts — "What is in this video?" asked of the Director.
 *
 * The Director makes videos, but a question about what a video or a picture
 * shows is for the vision model: media_understand on a vision box, or the
 * picture model in the tab, a guest's included. The regex runs before the
 * pipeline wizard and the storyboard flows, so a question with a media link
 * is never read as "make a video from this page", and a guest with no
 * pipeline is not walked into one.
 *
 * "Find the shot with the coffee cup" and "where does she say free shipping"
 * are searches, not looks: media_search over the picked files, the
 * pipeline's Sources or everything, answered as a list of moments without a
 * model call (detectFindRequest, runFindTurn).
 */

import { getEditorHost } from "@/packages/editor-host";
import { tokenizeQuery } from "../media/search/fuse";
import {
	type FileResult,
	type MatchSource,
	type MediaSearchOutput,
	type MomentHit,
	sourceForProvider,
	type VisualOutcome,
} from "../media/search/types";
import { coarseSampleTimes } from "../vision/clip-fallback";
import { waitForJobResult } from "./background-jobs";
import type { DirectorClipFile } from "./clip-sources";
import type { DirectorAgentTurn } from "./turn";
import { invokeDirectorServerTool } from "./run-mcp-tool";

export type LookMode = "describe" | "ask" | "compare" | "ocr" | "objects";

export interface LookRequest {
	mode: LookMode;
	question?: string;
	videoUrl?: string;
	images?: string[];
	/** A file on This computer (guest Sources), by id. */
	fileId?: string;
	provider?: string;
	/**
	 * The picked account file the look is over, so media_understand keeps what
	 * it saw (describe, ask, a timeline) as moments a search can find. Never a
	 * file on This computer: those stay in the browser.
	 */
	file?: { provider: string; fileId: string; sourceId?: string };
	/** A scene timeline of the video: a caption per time plus the cuts inside `windows`. */
	clipTimeline?: true;
	windows?: Array<{ fromSec: number; toSec: number }>;
	/** "at 3s and 12s": the seconds to look at (four or fewer in a plain look, more as a timeline). */
	times?: number[];
	/** "every 5 seconds": sample the video at this spacing, a caption per sample (a timeline). */
	everySec?: number;
	/**
	 * "Is this the same person?" over two or more pictures: the face compare
	 * (editor_compare_media, YuNet + AuraFace) answers, not the picture model,
	 * which called two different presidents the same person.
	 */
	face?: true;
}

const URL_RE = /https?:\/\/[^\s<>"'()\]]+/g;
const VIDEO_URL = /\.(mp4|mov|webm|m4v|mkv)(\?[^\s]*)?(#[^\s]*)?$/i;
/** A same-person question; "same product", "same place" and "what changed" stay with the picture model. */
const SAME_PERSON =
	/\b(same (person|people|face|faces|man|woman|guy|girl|boy|lady|individual|human|presenter|actor|actress|model)|(is|are) (it|this|that|he|she|they|these|those|both) (the )?same( person| people)?\b(?! (product|logo|place|room|setting|item|shirt|thing)))/i;
const IMAGE_URL = /\.(png|jpe?g|gif|webp|avif)(\?[^\s]*)?(#[^\s]*)?$/i;
const VIDEO_NAME = /\.(mp4|mov|webm|mkv|m4v|avi)$/i;
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|heic|avif)$/i;
/** The visual thing the question is about. */
const SUBJECT =
	/\b(video|clip|picture|photo|image|frame|screenshot|still|footage|scene|shot|thumbnail|recording)s?\b/i;
/** A question about what it shows, not a request to make something. */
const LOOK_ASK =
	/\b(describe|what('s| is| are| do you see| happens| is happening| is going on| can you see)|tell me (what|about)|is there|are there|how many|who is|who's|what colou?r|wearing|holding|look like|looks like|compare|the same|same (person|product|thing|place)|different)\b/i;
const MAKE =
	/\b(make|create|build|generate|produce|render|turn\b.*\binto|slideshow|slide ?deck|clip (it|this|that|the)|cut (it|this|that|the)|post|publish|schedule)\b/i;
/** On-screen text: the OCR mode. */
const OCR_ASK =
	/\b(read (the |all |any |out )?(text|words|captions?|sign|title)s?\b|transcribe (the |any )?(text|words)|what (text|words) (is|are)|(on.?screen|visible|written) (text|words)|what does (it|the (sign|screen|caption|title|text)) say|any (text|words) (on|in)\b|\bocr\b)/i;
/** Named things: the objects mode. */
const OBJECTS_ASK =
	/\b(what|which|list|name|identify) (the |all |any )?(objects|things|items|products|logos|brands|furniture)\b|\bobjects? (in|on|visible)\b|\b(products|logos|brands) (in|on|visible|shown)\b/i;
/** A caption per time plus the cuts: the scene timeline (video only). */
const TIMELINE_ASK =
	/\b(scene (timeline|cuts|changes|breakdown|list)|shot list|timeline of (the )?(scenes|shots)|where (are|do) the (scene )?(cuts|changes)|cut points|(find|detect|mark|list) (the )?(scene )?(cuts|changes))\b/i;
/** "When does the second title start?": the timeline of the open video has it, and no file does. */
const OF_THE_TIMELINE = /^(?:when|where|at what (?:time|second|point)) (?:does|do|will) (?:the|my|our|this|that) (?:\w+ ){0,2}(?:titles?|headings?|headlines?|texts?|captions?|clips?) (?:start|begin|end|stop|finish)\b/i;
/** "between 0 and 12 seconds", "from 5s to 20s": the windows to scan for cuts. */
const WINDOW_RE =
	/\b(?:between|from)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?\s+(?:and|to|-|–)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?\b/gi;
/** "every 5 seconds", "every 2s", "once every second": how often to sample a video. */
const EVERY_RE = /\b(?:once\s+)?every\s+(?:(\d+(?:\.\d+)?)\s*(?:s\b|secs?\b|seconds?\b)|(second|sec)\b)/i;
/** "at 3s, 10s and 20s", "at 12 seconds", "at 1.5 and 4": the moments to look at. */
const AT_RE =
	/\b(?:at|around|near)\s+(\d+(?:\.\d+)?\s*(?:s\b|secs?\b|seconds?\b|second marks?\b)?(?:\s*(?:,|and|&|\+)\s*\d+(?:\.\d+)?\s*(?:s\b|secs?\b|seconds?\b|second marks?\b)?)*)/i;
/** A plain look (describe / ask / ocr / objects) takes four stills at most; more becomes a timeline. */
const LOOK_MAX_TIMES = 4;

/** The sampling a message asks for over a video, if any. */
export function detectSampling(words: string): { everySec?: number; times?: number[] } {
	const every = EVERY_RE.exec(words);
	if (every) {
		const n = every[2] ? 1 : Number(every[1]);
		if (Number.isFinite(n) && n > 0) return { everySec: n };
	}
	const at = AT_RE.exec(words);
	if (at) {
		const times = [...at[1].matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0])).filter((t) => Number.isFinite(t) && t >= 0);
		const unique = [...new Set(times)].sort((a, b) => a - b).slice(0, 120);
		if (unique.length) return { times: unique };
	}
	return {};
}

const DESCRIBE_ONLY =
	/^(please |can you |could you )?(describe|summari[sz]e|tell me what('s| is) (in|happening in|going on in|shown in)|what('s| is| do you see) (in|happening in|going on in|shown in)|what does (it|this|the \w+) show)\b/i;

function stripUrls(text: string): string {
	return text.replace(URL_RE, " ").replace(/\s+/g, " ").trim();
}

function pickedMedia(files: DirectorClipFile[] | undefined): { video?: DirectorClipFile; images: DirectorClipFile[] } {
	const images: DirectorClipFile[] = [];
	let video: DirectorClipFile | undefined;
	for (const f of files ?? []) {
		const type = f.contentType ?? "";
		if (!video && (type.startsWith("video/") || VIDEO_NAME.test(f.name))) video = f;
		else if (type.startsWith("image/") || IMAGE_NAME.test(f.name)) images.push(f);
	}
	return { video, images: images.slice(0, 4) };
}

/** The vision question in a message, or null when it is anything else. */
export function detectLookRequest(text: string, files?: DirectorClipFile[]): LookRequest | null {
	const raw = text.trim();
	if (!raw || /^BACKGROUND JOB/.test(raw)) return null;
	// "Compare a.jpg with b.jpg: what changed?" — the punctuation after a link is prose, not the link.
	const urls = (raw.match(URL_RE) ?? []).map((u) => u.replace(/[.,:;!?]+$/, ""));
	const videoUrls = urls.filter((u) => VIDEO_URL.test(u));
	const imageUrls = urls.filter((u) => IMAGE_URL.test(u)).slice(0, 4);
	const words = stripUrls(raw);
	const timeline = TIMELINE_ASK.test(words);
	const kind: LookMode | null = OCR_ASK.test(words) ? "ocr" : OBJECTS_ASK.test(words) ? "objects" : null;
	if (!LOOK_ASK.test(words) && !kind && !timeline) return null;
	const hasMediaUrl = videoUrls.length > 0 || imageUrls.length > 0;
	if (!hasMediaUrl && !SUBJECT.test(words)) return null;
	// "Find the shot that looks like a sunset" or "is there a clip with the
	// logo" is a search over the files, not a question about the picked one.
	if (!hasMediaUrl && !timeline && !kind && detectFindRequest(raw, files ?? []) !== null) return null;
	// "Make a video about what's in this picture" is a request to make, not to
	// look; "make a scene timeline" is a look.
	if (MAKE.test(words) && !/\bdescribe\b/i.test(words) && !timeline) return null;

	const picked = pickedMedia(files);
	const mode: LookMode =
		(imageUrls.length >= 2 || (!hasMediaUrl && picked.images.length >= 2)) && /\b(compare|same|differ|match)/i.test(words)
			? "compare"
			: kind
				? kind
				: DESCRIBE_ONLY.test(words) || timeline
					? "describe"
					: "ask";
	const question = mode === "ask" ? words.replace(/[:\s]+$/, "") : undefined;
	// The timeline needs a video; over pictures the words are a plain look.
	const video = videoUrls[0] ?? (!hasMediaUrl && picked.video?.url) ?? null;
	const timelineOf = timeline && mode !== "compare" && (video || (!hasMediaUrl && picked.video?.provider === "Local"));
	const windows: Array<{ fromSec: number; toSec: number }> = [];
	if (timelineOf) {
		for (const m of words.matchAll(WINDOW_RE)) {
			const fromSec = Number(m[1]);
			const toSec = Number(m[2]);
			if (Number.isFinite(fromSec) && Number.isFinite(toSec) && toSec > fromSec) windows.push({ fromSec, toSec });
			if (windows.length >= 8) break;
		}
	}
	const face = mode === "compare" && SAME_PERSON.test(words) && !/\b(product|logo)\b/i.test(words);
	// "every 5 seconds" or "at 3s and 12s" over a video: a few moments stay a
	// plain look with `times`; a spacing, or more than four moments, is a
	// timeline (a caption per sample) since a look takes four stills at most.
	const hasVideo = Boolean(video) || (!hasMediaUrl && Boolean(picked.video));
	const sampling = hasVideo && mode !== "compare" ? detectSampling(words) : {};
	const sampledTimeline = sampling.everySec !== undefined || (sampling.times?.length ?? 0) > LOOK_MAX_TIMES;
	const asTimeline = timelineOf || sampledTimeline;
	const base = {
		mode,
		...(question ? { question } : {}),
		...(asTimeline ? { clipTimeline: true as const, ...(windows.length ? { windows } : {}) } : {}),
		...(sampling.everySec !== undefined ? { everySec: sampling.everySec } : {}),
		...(sampling.times?.length ? { times: sampling.times } : {}),
		...(face ? { face: true as const } : {}),
	};
	if (videoUrls.length && mode !== "compare") return { ...base, videoUrl: videoUrls[0] };
	if (imageUrls.length) return { ...base, images: imageUrls };
	if (mode === "compare" && picked.images.length >= 2) {
		const urls = picked.images.map((f) => f.url).filter((u): u is string => typeof u === "string" && u !== "");
		if (urls.length >= 2) return { ...base, images: urls };
		return { ...base, images: picked.images.map((f) => `local://${f.fileId}`) };
	}
	const file = picked.video ?? picked.images[0];
	if (!file) return null;
	if (file.url) {
		const ref =
			file.provider !== "Local"
				? { file: { provider: file.provider, fileId: file.fileId, ...(file.sourceId ? { sourceId: file.sourceId } : {}) } }
				: {};
		return file === picked.video ? { ...base, videoUrl: file.url, ...ref } : { ...base, images: [file.url], ...ref };
	}
	if (file.provider === "Local") return { ...base, fileId: file.fileId, provider: file.provider };
	return null;
}

function str(v: unknown, max = 2000): string {
	return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function yesNo(v: unknown): string {
	return v === true ? "yes" : "no";
}

/** The chat line for a media_understand result. */
export function lookReply(result: unknown): string {
	const r = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
	if (r.ok !== true) {
		const error = str(r.error) || "the vision model gave no answer";
		return `I couldn't read the pictures: ${error}`;
	}
	const s = (r.structured && typeof r.structured === "object" ? r.structured : {}) as Record<string, unknown>;
	const mode = str(r.mode);
	const timeline = timelineReply(r);
	if (timeline) return timeline;
	let body: string;
	if (mode === "ocr") {
		const text = str(s.text, 1200) || str(r.text, 1200);
		body = text ? `Text on screen: ${JSON.stringify(text)}.` : "No text on screen.";
	} else if (mode === "objects") {
		const groups = (["people", "products", "logos", "furniture", "other"] as const)
			.map((key) => {
				const list = Array.isArray(s[key]) ? (s[key] as unknown[]).map(String).filter(Boolean) : [];
				return list.length ? `${key[0].toUpperCase()}${key.slice(1)}: ${list.join(", ")}.` : "";
			})
			.filter(Boolean);
		body = groups.join(" ") || "Nothing it could name.";
	} else if (mode === "ask") {
		const answer = str(s.answer) || str(r.text);
		const evidence = str(s.evidence);
		body = evidence ? `${answer} (${evidence})` : answer;
	} else if (mode === "compare") {
		const differences = Array.isArray(s.differences) ? s.differences.map(String).filter(Boolean) : [];
		body = `Same person: ${yesNo(s.samePerson)}. Same product: ${yesNo(s.sameProduct)}.${differences.length ? ` Differences: ${differences.join("; ")}.` : " Nothing meaningful changed."}`;
	} else {
		const parts = [str(s.caption)];
		if (str(s.setting)) parts.push(`Setting: ${str(s.setting)}`);
		if (str(s.action)) parts.push(`Action: ${str(s.action)}`);
		if (str(s.mood)) parts.push(`Mood: ${str(s.mood)}`);
		if (str(s.camera)) parts.push(`Camera: ${str(s.camera)}`);
		body = parts.filter(Boolean).join(" ") || str(r.text) || "The vision model saw nothing it could name.";
	}
	const frames = Array.isArray(r.frames) ? r.frames : [];
	const times = frames
		.map((f) => (f && typeof f === "object" ? (f as { time?: unknown }).time : null))
		.filter((t): t is number => typeof t === "number")
		.map((t) => `${Math.round(t)}s`);
	const looked = frames.length
		? ` Looked at ${frames.length} frame${frames.length === 1 ? "" : "s"}${times.length ? ` (${times.join(", ")})` : ""}`
		: "";
	const where = r.where === "browser" ? " in your browser." : looked ? " on a vision box." : "";
	return `${body}${looked}${where}`.trim();
}

/**
 * The chat line for a face compare over the pictures asked about, in the order
 * they were given: the first picture with a face is the reference, and every
 * other is the same person (kept) or not (discarded for similarity).
 */
export function faceCompareReply(result: unknown, images?: string[]): string {
	const r = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
	if (r.ok !== true) {
		const error = str(r.error) || "the face model gave no answer";
		return `I couldn't compare the faces: ${error}`;
	}
	type Row = { url?: string; face?: unknown; reason?: unknown };
	const kept = Array.isArray(r.kept) ? (r.kept as Row[]) : [];
	const discarded = Array.isArray(r.discarded) ? (r.discarded as Row[]) : [];
	const byUrl = new Map<string, { keep: boolean; face: number | null; reason: string }>();
	for (const k of kept) if (typeof k.url === "string") byUrl.set(k.url, { keep: true, face: typeof k.face === "number" ? k.face : null, reason: "ok" });
	for (const d of discarded) if (typeof d.url === "string") byUrl.set(d.url, { keep: false, face: typeof d.face === "number" ? d.face : null, reason: str(d.reason) || "skipped" });
	const order = images?.length ? images : [...byUrl.keys()];
	const ordered = order.map((url, i) => ({ n: i + 1, url, row: byUrl.get(url) ?? null }));
	const reference = ordered.find((o) => o.row?.keep && o.row.face === null) ?? ordered.find((o) => o.row?.keep) ?? null;
	const others = ordered.filter((o) => o !== reference);
	const lines: string[] = [];
	let allSame = reference !== null && others.length > 0;
	for (const o of others) {
		const score = o.row?.face !== null && o.row?.face !== undefined ? ` (face match ${o.row.face.toFixed(2)})` : "";
		if (!o.row) {
			lines.push(`Picture ${o.n} was not scored.`);
			allSame = false;
		} else if (o.row.keep) {
			lines.push(`Picture ${o.n} is the same person as picture ${reference?.n ?? 1}${score}.`);
		} else if (o.row.reason === "similarity") {
			lines.push(`Picture ${o.n} is a different person${score}.`);
			allSame = false;
		} else if (o.row.reason === "no-face") {
			lines.push(`Picture ${o.n} has no face I could find.`);
			allSame = false;
		} else {
			lines.push(`Picture ${o.n} was skipped (${o.row.reason}).`);
			allSame = false;
		}
	}
	const where = r.where === "browser" ? " Compared in your browser." : " Compared on a vision box.";
	if (!reference) return `No face I could find in these pictures, so there is nothing to compare.${where}`;
	return `Same person: ${allSame ? "yes" : "no"}. ${lines.join(" ")}${where}`;
}

/** A scene timeline's chat line: one caption per time, then the cuts. Null for any other result. */
function timelineReply(r: Record<string, unknown>): string | null {
	const frames = Array.isArray(r.frames) ? (r.frames as unknown[]) : [];
	const captions = frames
		.filter((f): f is { t: number; description: string } => {
			const o = f as { t?: unknown; description?: unknown } | null;
			return !!o && typeof o === "object" && typeof o.t === "number" && typeof o.description === "string";
		})
		.map((f) => `${Math.round(f.t)}s: ${f.description.trim()}`);
	// A timeline always carries its cuts list; a plain look never does.
	if (!captions.length && !Array.isArray(r.sceneChanges)) return null;
	const cuts = (Array.isArray(r.sceneChanges) ? (r.sceneChanges as unknown[]) : [])
		.map((c) => (c && typeof c === "object" ? (c as { t?: unknown }).t : null))
		.filter((t): t is number => typeof t === "number")
		.map((t) => `${Math.round(t * 10) / 10}s`);
	const duration = typeof r.durationSec === "number" ? ` (${Math.round(r.durationSec)}s long)` : "";
	const where = r.where === "browser" ? " Read in your browser." : "";
	const body = captions.length ? captions.join(" | ") : "no still came out readable.";
	return `Scene timeline${duration}: ${body}${cuts.length ? ` Cuts at ${cuts.join(", ")}.` : " No cuts in the scanned windows."}${where}`;
}

/**
 * The caption times for a timeline asked over windows. A windows-only timeline
 * describes nothing (lib/clip/timeline.ts: the clip-idea refinement wants the
 * cuts alone), but a person asking in chat wants captions too, so the stills
 * come at the app's coarse spacing inside each window, 120 at most.
 */
export function windowCaptionTimes(windows: Array<{ fromSec: number; toSec: number }>): number[] {
	const times: number[] = [];
	for (const w of windows) {
		for (const t of coarseSampleTimes(w.toSec)) {
			if (t >= w.fromSec && !times.includes(t)) times.push(t);
			if (times.length >= 120) return times.sort((a, b) => a - b);
		}
	}
	return times.sort((a, b) => a - b);
}

/** media_understand's args for a look. */
export function lookArgs(look: LookRequest): Record<string, unknown> {
	return {
		mode: look.mode,
		...(look.question ? { question: look.question } : {}),
		...(look.clipTimeline ? { clipTimeline: true, keepImages: false } : {}),
		...(look.windows?.length ? { windows: look.windows, times: windowCaptionTimes(look.windows) } : {}),
		...(look.times?.length ? { times: look.times } : {}),
		...(look.everySec !== undefined ? { everySec: look.everySec } : {}),
		...(look.videoUrl ? { videoUrl: look.videoUrl } : {}),
		...(look.images ? { images: look.images } : {}),
		...(look.fileId ? { fileId: look.fileId } : {}),
		// A Local file never leaves the browser; detectLookRequest only sets this for an account's file.
		...(look.file && look.file.provider !== "Local" ? { file: look.file } : {}),
	};
}

/**
 * Answer a look request. A box hands back a running job, so the chat gets a
 * "looking" line and the BACKGROUND JOB note brings the answer; the tab (a
 * guest, or no vision box) answers in this turn.
 */
export async function runLookTurn(
	look: LookRequest,
	opts: { transcript: string; onStatus?: (text: string) => void },
): Promise<DirectorAgentTurn> {
	const base = { transcript: opts.transcript, waiting: false, slideDraft: null } as const;
	if (look.face && look.images && look.images.length >= 2) {
		opts.onStatus?.("Comparing the faces…");
		const faces = await invokeDirectorServerTool("editor_compare_media", { images: look.images, requireFace: true });
		if (!faces.ok) {
			return { ...base, reply: `I couldn't compare the faces: ${faces.error ?? "the face model did not answer"}` };
		}
		const result = (faces.result && typeof faces.result === "object" ? faces.result : {}) as Record<string, unknown>;
		if (result.status === "running" && typeof result.jobId === "string") {
			return {
				...base,
				reply: "Comparing the faces now. I'll say whether it is the same person in a moment.",
				backgroundJobs: [{ jobId: result.jobId, tool: "editor_compare_media" }],
			};
		}
		const reply = faceCompareReply(result, look.images);
		return { ...base, reply, transcript: [opts.transcript, `LOOKED (faces): ${reply.slice(0, 400)}`].filter(Boolean).join("\n") };
	}
	opts.onStatus?.("Looking at the pictures…");
	const res = await invokeDirectorServerTool("media_understand", lookArgs(look));
	if (!res.ok) {
		return { ...base, reply: `I couldn't look at that: ${res.error ?? "the vision model did not answer"}` };
	}
	const result = (res.result && typeof res.result === "object" ? res.result : {}) as Record<string, unknown>;
	if (result.status === "running" && typeof result.jobId === "string") {
		return {
			...base,
			reply: "Looking at it now. I'll say what it shows in a moment; you can ask something else meanwhile.",
			backgroundJobs: [{ jobId: result.jobId, tool: "media_understand" }],
		};
	}
	const reply = lookReply(result);
	return { ...base, reply, transcript: [opts.transcript, `LOOKED (${look.mode}): ${reply.slice(0, 400)}`].filter(Boolean).join("\n") };
}

// ── "Find the shot with the coffee cup": a search over the media ──────────────

export type FindScope = "picked" | "pipeline" | "all";

/** A search for a moment in the media, read off a chat message. */
export interface FindRequest {
	/** What to find, without the asking words: "coffee cup", "free shipping". */
	query: string;
	/** "looks like", "similar to", "resembles": match what the shots look like too (the looks-like pass). */
	visual: boolean;
	/** The files picked for this message, the pipeline's Sources, or every file the caller can reach. */
	scope: FindScope;
	/** The message named the place ("in my pipeline", "in this video"), so a miss does not widen past it. */
	pinned?: boolean;
}

/** What a shot is called in a search: "the shot with", "clips of", "the part where". */
const FIND_NOUN =
	"(?:shots?|clips?|videos?|moments?|parts?|scenes?|footage|bits?|sections?|spots?|segments?|frames?|files?|photos?|pictures?|images?|stills?|recordings?|b-?roll|takes?|places?|times?|points?|ones?|something|anything|stuff)";
/** Where the files live: "my videos", "the pipeline", "these clips". */
const STORE_WORDS =
	"files?|videos?|clips?|footage|sources?|media|library|uploads?|recordings?|photos?|pictures?|images?|content|stuff|pipeline";
const FIND_STORE = `(?:${STORE_WORDS})`;
/** Words between the verb and the noun: "the", "all the", "the exact", "every". */
const FIND_DET =
	"(?:\\s+(?:the|a|an|any|all|some|every|each|my|our|those|these|that|this|of|exact|first|last|other|specific|particular|main|best|one|few|couple))*";
/** A place said between the noun and the thing: "the moment in my files where …". */
const FIND_PLACE = `(?:\\s+(?:in|on|across|from|through|inside|among|within)\\s+(?:all\\s+(?:of\\s+)?|any\\s+of\\s+|each\\s+of\\s+)?(?:my|our|the|these|those|this|that)\\s+(?:pipeline(?:'s)?\\s+)?(?:${STORE_WORDS}|computer))?`;
/** What to report, asked after the search: "… and tell me the file and time". The reply lists both already. */
const FIND_TELL =
	/(?:\s*[,;]\s*(?:and\s+)?(?:then\s+)?|\s+(?:and|then)\s+(?:then\s+)?)(?:tell|show|give)\s+me\s+(?:(?:the|which|what)\s+)?(?:files?|videos?|clips?|names?|times?|timestamps?|time\s*codes?|moments?|where|when)\b(?:\s+(?:and|or|,)?\s*(?:the\s+)?(?:files?|videos?|clips?|names?|times?|timestamps?|time\s*codes?|moments?|it\s+is|it\s+happens|it'?s))*$/i;
/** What joins the noun to the thing: "with", "where", "that shows", "similar to". */
const FIND_LINK =
	"(?:(?:that|which|where)\\s+(?:has|have|had|shows?|showed|contains?|features?|includes?|mentions?)|with|of|where|when|in\\s+which|showing|featuring|containing|including|mentioning|about|having|on|at|that|which|similar\\s+to|resembling|like)";
const SAY_SUBJECT = "(?:he|she|they|i|we|you|it|someone|somebody|anyone|anybody|(?:the|my|our|this|that)\\s+[\\w'-]+|[\\w'-]+)";
const PRONOUN = "(?:he|she|they|i|we|you|it|someone|somebody|anyone|anybody)";
const SAY_VERB =
	"(?:says?|said|saying|mentions?|mentioned|mentioning|talks?\\s+about|talked\\s+about|talking\\s+about|speaks?\\s+about|spoke\\s+about|speaking\\s+about|brings?\\s+up|brought\\s+up|bringing\\s+up|discuss(?:es|ed|ing)?|explains?|explained|explaining|describes?|described|describing|pitch(?:es|ed|ing)?|asks?\\s+about|asked\\s+about|announces?|announced|announcing|promotes?|promoted|promoting)";
const SHOW_VERB =
	"(?:shows?(?:\\s+off)?|showed(?:\\s+off)?|showing(?:\\s+off)?|holds?(?:\\s+up)?|held(?:\\s+up)?|holding(?:\\s+up)?|uses?|used|using|wears?|wore|wearing|picks?\\s+up|picked\\s+up|picking\\s+up|points?\\s+(?:at|to)|pointed\\s+(?:at|to)|opens?|opened|opening|demonstrates?|demonstrated|demonstrating|demos?|unboxes|unboxed|unboxing)";
/** "where", "when", "at what point", and "where in the video". */
const WHEN_WORD = `(?:where|when|at\\s+what\\s+(?:point|time|moment|second|minute))(?:\\s+(?:in|on)\\s+(?:the|this|that|my|these|those)\\s+(?:${STORE_WORDS}))?`;

/** "Can you please", "I want to", "help me": words before the ask. */
const FIND_LEAD =
	/^(?:(?:hey|hi|ok(?:ay)?|so|now|and|also|alright)\b[\s,!.]*)*(?:(?:please|pls|kindly)\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|help\s+me\s+|i(?:\s+(?:want|need|would\s+like)|'d\s+like)\s+(?:you\s+)?to\s+|i'?m\s+trying\s+to\s+|let'?s\s+|go\s+(?:and\s+)?)?(?:please\s+)?/i;
/** A request to make or change something: the Director's flows, not a search. */
const FIND_MAKE =
	/^(?:make|create|build|generate|produce|render|edit|cut|trim|turn|post|publish|schedule|add|remove|delete|caption|narrate|export|upload|download|save|share|write|draft|plan|split|merge|combine|crop|resize|reframe|translate|transcribe|index|clip|replace|swap|use|put|insert|place|apply|set|change|fix|move|get\s+rid|get\s+(?:\S+\s+){1,3}(?:out|off)\s+(?:of|the))\b/i;
/** The same with a word of a search in front: "find and remove the pauses", "give the last clip a border", "show the photo with a white border", "bring up the volume". */
const FIND_AND_MAKE =
	/^(?:(?:find|search|look|locate)\s+(?:for\s+)?and\s+(?:remove|delete|cut|trim|take|get\s+rid|replace|swap|change|fix|mute|silence|blur|hide|crop|shorten|close|add|put|use|move)|give\s+(?!me\b|us\b)|show\s+(?!me\b|us\b).*\bwith\s.*\b(?:borders?|corners|shadows?|outlines?|frame|effects?|filters?|glow|(?:cross)?fades?|zoom|blur)$|(?:bring|pull)\s+up\s+the\s+(?:volume|sound|audio|music|voices?|brightness|contrast|colou?rs?)\b)/i;
/** A second step after the find ("… and add it to the timeline"): the model plans that. */
const FIND_THEN =
	/\b(?:and|then)\s+(?:then\s+)?(?:add|put|use|make|cut|trim|place|insert|move|drop|post|publish|caption|render|export|send|save|open|play|remove|delete|replace|swap|turn|create|build|generate|clip)\s+(?:it|them|that|this|those|these|one|to|into|onto|as|in)\b/i;
/** Footage from somewhere else, ideas to generate, or the app itself. */
const FIND_ELSEWHERE =
	/\b(?:stock|royalty[- ]free|pexels|pixabay|unsplash|giphy|getty|shutterstock|storyblocks)\b|\b(?:on|from)\s+(?:the\s+)?(?:web|internet)\b|\bon\s+(?:youtube|tiktok|instagram|google)\b|\b(?:clip|video|content|post)\s+ideas?\b|\b(?:button|menu|panel|toolbar|sidebar|dashboard|inspector|settings?|billing|subscription|checkout|password)\b/i;
const FIND_VISUAL = /\b(?:looks?|looking)\s+like\b|\bsimilar\s+to\b|\bresembl(?:es?|ing)\b/i;
/** Words that say how good or long a clip is, or where it goes: clip ideas, not a search. Or where it is: "show the photo at 5 seconds", "show me the last clip". */
const FIND_VAGUE = new Set([
	"best", "good", "great", "better", "top", "funny", "funniest", "viral", "interesting", "engaging", "highlight", "highlights",
	"hook", "hooks", "short", "shorter", "shortest", "long", "longer", "longest", "new", "newest", "latest", "recent", "old", "oldest",
	"more", "other", "similar", "same", "vertical", "horizontal", "square", "nice", "cool", "awesome", "epic", "strong", "strongest",
	"worst", "bad", "main", "key", "important", "exciting", "catchy", "trending", "clip", "clips", "video", "videos", "shot", "shots",
	"scene", "scenes", "footage", "file", "files", "moment", "moments", "part", "parts", "one", "ones", "something", "anything",
	"stuff", "everything", "thing", "things", "bit", "bits", "section", "sections", "tiktok", "youtube", "instagram", "reel", "reels",
	"shorts", "facebook", "twitter", "linkedin", "snapchat", "template", "templates", "pipeline", "pipelines", "project", "projects",
	"voice", "voices", "avatar", "avatars", "font", "fonts", "preset", "presets", "idea", "ideas",
	"first", "second", "third", "last", "next", "previous", "middle", "end", "beginning", "start", "seconds", "sec", "secs", "minute", "minutes",
	"left", "right", "bottom",
]);
const SCOPE_PIPELINE = /\bpipeline\b|\b(?:the|my|our)\s+sources\b|\bsources\s+tab\b/i;
const SCOPE_PICKED =
	/\b(?:this|that|these|those)\s+(?:video|clip|file|footage|recording|photo|picture|image|one|ones|videos|clips|files|recordings|photos|pictures|images)\b|\b(?:picked|selected|attached|chosen)\s+(?:files?|videos?|clips?|media|footage)\b|\bthe\s+ones?\s+i\s+(?:picked|selected|attached|chose)\b/i;
const SCOPE_ALL =
	/\b(?:all|any|every|each)\s+(?:of\s+)?(?:my|our|the)\s+(?:files?|videos?|clips?|footage|sources?|media|uploads?|recordings?|library|photos?|pictures?|images?|content)\b|\b(?:my|our)\s+(?:files?|videos?|clips?|footage|sources?|media|library|uploads?|recordings?|photos?|pictures?|images?|content)\b|\beverywhere\b|\bacross\s+(?:all|everything)\b|\bon\s+this\s+computer\b/i;
/** Scope words inside the query: "in my videos", "on this computer". */
const SCOPE_PHRASE = new RegExp(
	`\\b(?:in|on|across|from|through|inside|among|within)\\s+(?:all\\s+(?:of\\s+)?|any\\s+of\\s+|each\\s+of\\s+)?(?:my|our|the|these|those|this|that)\\s+(?:pipeline(?:'s)?\\s+)?(?:${STORE_WORDS}|computer)\\b|\\b(?:anywhere|everywhere)\\b`,
	"gi",
);

type FindMatch = { query: string; spoken?: boolean };

/** After "which video": the thing it shows, or null when the words ask something else ("which video should I use"). */
function whichRest(rest: string): FindMatch | null {
	const direct =
		/^(?:shows?|has|have|had|contains?|features?|includes?|mentions?|says?|talks?\s+about|(?:is|are|was)\s+about|with|showing|featuring|having)\s+(.+)$/i.exec(rest);
	if (direct) return { query: direct[1], spoken: /^(?:mentions?|says?|talks?)/i.test(rest) };
	const aux = /^(?:does|do|did|is|are|was|were|can\s+(?:i|we|you)\s+see)\s+(.+)$/i.exec(rest);
	if (!aux) return null;
	const said = new RegExp(`^${SAY_SUBJECT}\\s+${SAY_VERB}\\s+(.+)$`, "i").exec(aux[1]);
	if (said) return { query: said[1], spoken: true };
	const appears = /^(.+?)\s+(?:appears?|show\s+up|shows\s+up|come\s+up|comes\s+up|pop\s+up|pops\s+up|happens?|occurs?|in|on|at)$/i.exec(aux[1]);
	if (appears) return { query: appears[1] };
	const shown = new RegExp(`^(${SAY_SUBJECT})\\s+${SHOW_VERB}\\s+(.+)$`, "i").exec(aux[1]);
	if (shown) return { query: doerAndThing(shown[1], shown[2]) };
	return null;
}

/** "the chef" + "the knife" → "chef knife"; a pronoun doer drops out ("she" + "the product" → "product"). */
function doerAndThing(doer: string, thing: string): string {
	if (new RegExp(`^${PRONOUN}$`, "i").test(doer)) return thing;
	const bare = (t: string) => t.replace(/^(?:the|a|an|my|our|this|that|his|her|their|its)\s+/i, "");
	return `${bare(doer)} ${bare(thing)}`;
}

/** Each way of asking, most specific first. A match returns the raw query, before cleaning. */
const FIND_PATTERNS: Array<(words: string) => FindMatch | null> = [
	// "search my files for the logo reveal", "look through my videos for the beach"
	(w) => {
		const m = new RegExp(
			`^(?:search|look|dig|go|scan|check)\\s+(?:through\\s+|in\\s+|inside\\s+|across\\s+|over\\s+)?(?:all\\s+(?:of\\s+)?)?(?:my|our|the|these|those|this|that|every|each)\\s+(?:pipeline(?:'s)?\\s+)?${FIND_STORE}(?:\\s+on\\s+this\\s+computer)?\\s+(?:for|to\\s+find)\\s+(.+)$`,
			"i",
		).exec(w);
		return m ? { query: m[1] } : null;
	},
	// "find every time she says free shipping"
	(w) => {
		const m = new RegExp(
			`^(?:find|show|list|get|pull\\s+up|give|locate)(?:\\s+me)?${FIND_DET}\\s+${FIND_NOUN}${FIND_PLACE}\\s+(?:where\\s+|when\\s+|that\\s+)?${SAY_SUBJECT}\\s+${SAY_VERB}\\s+(.+)$`,
			"i",
		).exec(w);
		return m ? { query: m[1], spoken: true } : null;
	},
	// "find the shot with the coffee cup", "find clips of dogs", "show me the part where …"
	(w) => {
		const m = new RegExp(
			`^(?:find|search(?:\\s+for)?|look\\s+for|locate|pull\\s+up|bring\\s+up|get|grab|show|give)(?:\\s+me)?${FIND_DET}\\s+${FIND_NOUN}${FIND_PLACE}\\s+${FIND_LINK}\\s+(.+)$`,
			"i",
		).exec(w);
		return m ? { query: m[1] } : null;
	},
	// "find the logo in this video", "search for free shipping in my clips"
	(w) => {
		const m = new RegExp(
			`^(?:search\\s+for|search|look\\s+for|find|locate)\\s+(.+?)\\s+(?:in|across|through|inside|among|within)\\s+(?:all\\s+(?:of\\s+)?|any\\s+of\\s+|each\\s+of\\s+)?(?:my|our|the|these|those|this|that)\\s+(?:pipeline(?:'s)?\\s+)?${FIND_STORE}(?:\\s+on\\s+this\\s+computer)?$`,
			"i",
		).exec(w);
		return m ? { query: m[1] } : null;
	},
	// "where does she say free shipping", "when did the host talk about pricing"
	(w) => {
		const m = new RegExp(`^${WHEN_WORD}\\s+(?:does|did|do|is|was|are|were)\\s+${SAY_SUBJECT}\\s+${SAY_VERB}\\s+(.+)$`, "i").exec(w);
		return m ? { query: m[1], spoken: true } : null;
	},
	// "where does the dog appear"
	(w) => {
		const m = new RegExp(
			`^${WHEN_WORD}\\s+(?:does|did|do)\\s+(.+?)\\s+(?:appear|show\\s+up|come\\s+up|pop\\s+up|come\\s+on(?:\\s*-?\\s*screen)?|enter|happen|occur|start|begin)(?:\\s+(?:in|on)\\s+.+)?$`,
			"i",
		).exec(w);
		return m ? { query: m[1] } : null;
	},
	// "where does she hold up the product", "when does the chef use the knife"
	(w) => {
		const m = new RegExp(`^${WHEN_WORD}\\s+(?:does|did|do|is|was|are|were)\\s+(${SAY_SUBJECT})\\s+${SHOW_VERB}\\s+(.+)$`, "i").exec(w);
		return m ? { query: doerAndThing(m[1], m[2]) } : null;
	},
	// "where is free shipping mentioned", "when is the logo on screen"
	(w) => {
		const m = new RegExp(
			`^${WHEN_WORD}\\s+(?:is|are|was|were)\\s+(.+?)\\s+(?:mentioned|said|discussed|shown|visible|seen|on\\s*-?\\s*screen|spoken|talked\\s+about|brought\\s+up|named|featured|introduced|used|displayed)\\b.*$`,
			"i",
		).exec(w);
		return m ? { query: m[1] } : null;
	},
	// "where is the logo in this video", "when does the dog jump in my clips"
	(w) => {
		const m = new RegExp(
			`^${WHEN_WORD}\\s+(?:is|are|was|were|do\\s+(?:i|we|you)\\s+see|can\\s+(?:i|we|you)\\s+see|does|do|did)\\s+(.+?)\\s+(?:in|on)\\s+(?:all\\s+(?:of\\s+)?|any\\s+of\\s+)?(?:this|that|the|my|these|those|our)\\s+${FIND_STORE}\\b.*$`,
			"i",
		).exec(w);
		return m ? { query: m[1] } : null;
	},
	// "show me where the dog jumps", "find where she says hello"
	(w) => {
		const m = new RegExp(`^(?:show\\s+me|see|find(?:\\s+me)?)\\s+${WHEN_WORD}\\s+(.+)$`, "i").exec(w);
		return m ? { query: m[1] } : null;
	},
	// "which video shows the kitchen", "in which clip does the dog appear"
	(w) => {
		const m = new RegExp(
			`^(?:in\\s+|on\\s+)?which\\s+(?:of\\s+(?:my|our|the|these|those)(?:\\s+${FIND_STORE})?|${FIND_NOUN})\\s+(.+)$`,
			"i",
		).exec(w);
		return m ? whichRest(m[1]) : null;
	},
	// "is there a shot with the logo", "do we have footage of the beach"
	(w) => {
		const m = new RegExp(
			`^(?:is\\s+there|are\\s+there|do\\s+(?:i|we|you)\\s+have|have\\s+(?:i|we)\\s+got|did\\s+(?:i|we)\\s+(?:shoot|film|record|get|capture))\\s+(?:a|an|any|some)?\\s*${FIND_NOUN}\\s+${FIND_LINK}\\s+(.+)$`,
			"i",
		).exec(w);
		return m ? { query: m[1] } : null;
	},
	// "find beach footage", "find the coffee cup shots"
	(w) => {
		const m =
			/^(?:find|search\s+for|look\s+for|locate|pull\s+up|get|grab|show\s+me)(?:\s+(?:me|the|a|an|any|all|some|my|our))*\s+(.+?)\s+(?:shots?|clips?|footage|moments?|scenes?|b-?roll|videos?|photos?|pictures?|images?|stills?|frames?|recordings?)$/i.exec(
				w,
			);
		return m ? { query: m[1] } : null;
	},
];

/** The thing to find, without the asking words, scope words and articles around it. */
function cleanFindQuery(text: string, visual: boolean, spoken: boolean): string {
	let q = ` ${text} `.replace(/[“”"«»]/g, " ").replace(/(^|\s)['‘’]+|['‘’]+(?=\s|$)/g, "$1");
	if (visual) {
		const m = /\b(?:that\s+|which\s+)?(?:(?:looks?|looking)\s+like|(?:is\s+|are\s+)?similar\s+to|resembl(?:es?|ing))\b/i.exec(q);
		if (m) {
			const after = q.slice(m.index + m[0].length).trim();
			q = ` ${after || q.slice(0, m.index)} `;
		}
	}
	q = q.replace(SCOPE_PHRASE, " ");
	// What was said is the query, not who said it.
	q = q.replace(new RegExp(`^\\s*(?:${SAY_SUBJECT}\\s+)?(?:(?:is|was|are|were)\\s+)?${SAY_VERB}\\s+`, "i"), " ");
	if (!spoken) q = q.replace(new RegExp(`^\\s*${PRONOUN}\\s+(?:(?:is|was|are|were)\\s+)?${SHOW_VERB}\\s+`, "i"), " ");
	let before = "";
	while (before !== q) {
		before = q;
		q = q
			.replace(
				/^\s*(?:there\s+(?:is|are|was|were)|there's|you\s+(?:can\s+)?see|we\s+(?:can\s+)?see|i\s+(?:can\s+)?see|is|are|was|were|does|do|did|has|have|had|shows?|showing|contains?|containing|features?|featuring|includes?|including|mentions?|mentioning|with|of|about|where|when|that|which|like|the|a|an|some|any|all|every|each|this|these|those|my|our|his|her|their|its)\s+/i,
				" ",
			)
			.replace(
				/\s+(?:appears?|shows?\s+up|comes?\s+up|pops?\s+up|(?:is|are)\s+(?:shown|visible|on\s*-?\s*screen|mentioned|said|seen)|gets?\s+mentioned|happens?|occurs?|on\s*-?\s*screen|in\s+it|in\s+them|in|on|at|is|are)\s*$/i,
				" ",
			);
	}
	q = q.replace(/\s+/g, " ").trim();
	const generic = /\s+(?:one|ones|shots?|clips?|scenes?|footage|parts?|moments?|bits?)$/i;
	if (generic.test(q) && q.replace(generic, "").trim()) q = q.replace(generic, "").trim();
	return q.slice(0, 200);
}

function findScope(words: string, picked: readonly DirectorClipFile[]): Pick<FindRequest, "scope" | "pinned"> {
	const fallback: FindScope = picked.length ? "picked" : "pipeline";
	if (SCOPE_PIPELINE.test(words)) return { scope: "pipeline", pinned: true };
	if (SCOPE_PICKED.test(words)) return { scope: fallback, pinned: true };
	if (SCOPE_ALL.test(words)) return { scope: "all" };
	return { scope: fallback };
}

/**
 * A search for a moment in the media ("find the shot with the coffee cup",
 * "where does she say free shipping", "which video shows the kitchen"), or
 * null for anything else: a request to make or change something, a look at
 * a link or a picked file ("describe this video", "what is in this video",
 * the scene timeline), or a search for footage elsewhere. `picked` is the
 * files attached to the message; the search covers them when it says "this
 * video" or names no place, and the pipeline's Sources when none are picked.
 * A search that named no place widens to everything on a miss (runFindTurn).
 */
export function detectFindRequest(text: string, picked: readonly DirectorClipFile[] = []): FindRequest | null {
	const raw = text.trim();
	if (!raw || raw.length > 240 || /^BACKGROUND JOB/.test(raw) || /https?:\/\//i.test(raw)) return null;
	let words = raw
		.replace(FIND_LEAD, "")
		.replace(/^(?:i'?m|i\s+am|we'?re|we\s+are)\s+(?:looking|searching)\s+for\b/i, "look for")
		.trim();
	let before = "";
	while (before !== words) {
		before = words;
		words = words.replace(/[\s?.!,;:]+$/, "").replace(/\s+(?:please|for\s+me|thanks|thank\s+you)$/i, "");
		words = words.replace(FIND_TELL, "");
	}
	if (!words || /[.!?;]\s+\S/.test(words)) return null;
	if (FIND_MAKE.test(words) || FIND_AND_MAKE.test(words) || FIND_THEN.test(words) || FIND_ELSEWHERE.test(words)) return null;
	if (TIMELINE_ASK.test(words) || DESCRIBE_ONLY.test(words) || OF_THE_TIMELINE.test(words)) return null;
	for (const pattern of FIND_PATTERNS) {
		const match = pattern(words);
		if (!match) continue;
		const visual = !match.spoken && FIND_VISUAL.test(words);
		const query = cleanFindQuery(match.query, visual, Boolean(match.spoken));
		const tokens = tokenizeQuery(query);
		if (!tokens.length || tokens.every((t) => FIND_VAGUE.has(t) || /^\d+$/.test(t))) return null;
		return { query, visual, ...findScope(words, picked) };
	}
	return null;
}

// ── The search, and the reply ─────────────────────────────────────────────────

/** How long a find waits on the looks-like pass (an embedding job on an account) before it answers without it. */
export const FIND_VISUAL_WAIT_MS = 45_000;
/** Moments one find asks for. */
export const FIND_LIMIT = 12;
/** Lines one reply lists. */
export const FIND_MAX_LINES = 8;

type ServerToolCall = (tool: string, args: Record<string, unknown>) => Promise<{ ok: boolean; result?: unknown; error?: string }>;

export interface FindTurnContext {
	transcript: string;
	/** Files picked for this message: the search covers them when the scope is "picked". */
	picked?: readonly DirectorClipFile[];
	/** The pipeline whose Sources a "pipeline" search covers. */
	pipelineId?: string | null;
	onStatus?: (text: string) => void;
	/** The Director's server tool call (a guest's local tool); tests inject one. */
	invoke?: ServerToolCall;
	/** For the looks-like wait; tests inject a clock. */
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	/** Nobody signed in: the reply offers what the tab can do. Default: the host gives the Director no account tools (`!director.accountTools`). */
	guest?: boolean;
	/**
	 * An account's cards that mean what the search means, as moments. Default:
	 * this browser makes the search's vector and asks the account's cards
	 * (services/cards-meaning.ts), which is what the Sources search box does;
	 * it never asks to download the model. A guest's own search already
	 * covers its cards. Tests inject one.
	 */
	meaning?: (query: string, at: { pipelineId?: string | null; fileIds?: readonly string[] }) => Promise<MomentHit[]>;
}

/** The account's cards by meaning, from this browser. Empty outside a page, with no model here, or on any failure. */
async function accountMeaningMoments(query: string, at: { pipelineId?: string | null; fileIds?: readonly string[] }): Promise<MomentHit[]> {
	if (typeof window === "undefined") return [];
	try {
		const { searchAccountCardsByMeaning } = await import("@/packages/actioneditor-editor/services/account-meaning-search");
		// The reply lists each moment with its line, so a possible match (marked as one) is offered when nothing sure was found.
		return (await searchAccountCardsByMeaning(query, undefined, { possible: true, ...at })).moments;
	} catch {
		return [];
	}
}

/** media_search's args for a find: the picked files, or the pipeline, or neither for everything. */
export function findSearchArgs(
	req: FindRequest,
	ctx: { picked?: readonly DirectorClipFile[]; pipelineId?: string | null } = {},
): Record<string, unknown> {
	const picked = ctx.picked ?? [];
	// The server narrows to the files AND the pipeline when both are given, so
	// a picked file that is not on the pipeline would drop out: one or the other.
	return {
		q: req.query,
		...(req.scope === "picked" && picked.length ? { fileIds: [...new Set(picked.map((f) => f.fileId))] } : {}),
		...(req.scope === "pipeline" && ctx.pipelineId ? { pipelineId: ctx.pipelineId } : {}),
		...(req.visual ? { visual: true } : {}),
		limit: FIND_LIMIT,
	};
}

function record(v: unknown): Record<string, unknown> {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const MATCH_SOURCES: readonly MatchSource[] = ["name", "transcript", "caption", "ocr", "object", "entity", "visual", "meaning"];

function momentOf(v: unknown): MomentHit | null {
	const m = record(v);
	const provider = typeof m.provider === "string" ? m.provider : "";
	const fileId = typeof m.fileId === "string" ? m.fileId : "";
	const t0 = Number(m.t0);
	if (!fileId || !Number.isFinite(t0)) return null;
	const t1 = Number.isFinite(Number(m.t1)) ? Math.max(t0, Number(m.t1)) : t0;
	const matchedOn = (Array.isArray(m.matchedOn) ? m.matchedOn : []).filter((s): s is MatchSource =>
		MATCH_SOURCES.includes(s as MatchSource),
	);
	return {
		provider,
		fileId,
		sourceId: typeof m.sourceId === "string" ? m.sourceId : "",
		name: typeof m.name === "string" && m.name.trim() ? m.name : fileId,
		url: typeof m.url === "string" && m.url ? m.url : null,
		t0,
		t1,
		score: Number.isFinite(Number(m.score)) ? Number(m.score) : 0,
		matchedOn,
		snippet: typeof m.snippet === "string" ? m.snippet : "",
		stillUrl: typeof m.stillUrl === "string" && m.stillUrl ? m.stillUrl : null,
	};
}

function fileResultOf(v: unknown): FileResult | null {
	const r = record(v);
	const fileId = typeof r.fileId === "string" ? r.fileId : "";
	if (!fileId) return null;
	const matchedOn = MATCH_SOURCES.includes(r.matchedOn as MatchSource) ? (r.matchedOn as MatchSource) : "name";
	const source = ["shared", "ghl", "local"].includes(r.source as string) ? (r.source as FileResult["source"]) : "shared";
	return {
		id: typeof r.id === "string" && r.id ? r.id : fileId,
		source,
		fileId,
		name: typeof r.name === "string" && r.name.trim() ? r.name : fileId,
		url: typeof r.url === "string" && r.url ? r.url : null,
		matchedOn,
		provider: typeof r.provider === "string" ? r.provider : "",
		...(typeof r.snippet === "string" && r.snippet ? { snippet: r.snippet } : {}),
		...(Number.isFinite(Number(r.momentCount)) && r.momentCount !== null ? { momentCount: Number(r.momentCount) } : {}),
		...(Number.isFinite(Number(r.score)) && r.score !== null ? { score: Number(r.score) } : {}),
	};
}

function visualOf(v: unknown): VisualOutcome | undefined {
	const r = record(v);
	const model = typeof r.model === "string" ? r.model : "";
	const skippedFiles = Number.isFinite(Number(r.skippedFiles)) ? Number(r.skippedFiles) : 0;
	if (r.status === "running" && typeof r.jobId === "string" && r.jobId) return { status: "running", jobId: r.jobId, model, skippedFiles };
	if (r.status === "done") return { status: "done", model, skippedFiles };
	if (r.status === "none") return { status: "none", reason: typeof r.reason === "string" ? r.reason : "" };
	return undefined;
}

/**
 * Pure: a media_search result in its full shape, whatever came back. The
 * older tool returned `{ results }` alone (files matched by name or
 * transcript); that reads as files with no moments.
 */
export function mediaSearchOutputOf(value: unknown): MediaSearchOutput {
	const r = record(value);
	const moments = (Array.isArray(r.moments) ? r.moments : []).map(momentOf).filter((m): m is MomentHit => m !== null);
	const results = (Array.isArray(r.results) ? r.results : []).map(fileResultOf).filter((f): f is FileResult => f !== null);
	const visual = visualOf(r.visual);
	return { results, moments, ...(r.truncated === true ? { truncated: true } : {}), ...(r.moreMatches === true ? { moreMatches: true } : {}), ...(visual ? { visual } : {}) };
}

/** Pure: the moments a finished looks-like job carries (`moments`, or under `visual` / `result`). */
export function momentsIn(value: unknown): MomentHit[] {
	const r = record(value);
	for (const list of [r.moments, record(r.visual).moments, record(r.result).moments]) {
		if (Array.isArray(list)) return list.map(momentOf).filter((m): m is MomentHit => m !== null);
	}
	return [];
}

/**
 * Pure: `extra` moments (the looks-like pass) added to a search's, one per
 * file and start (tenths of a second), best first. A moment that came back
 * named by its id takes the name the search already had for that file.
 */
export function mergeFoundMoments(output: MediaSearchOutput, extra: readonly MomentHit[]): MediaSearchOutput {
	const names = new Map<string, { name: string; sourceId: string; url: string | null }>();
	for (const f of output.results) names.set(`${f.provider}::${f.fileId}`, { name: f.name, sourceId: "", url: f.url });
	for (const m of output.moments) names.set(`${m.provider}::${m.fileId}`, { name: m.name, sourceId: m.sourceId, url: m.url ?? null });
	const seen = new Set(output.moments.map((m) => `${m.provider}::${m.fileId}::${Math.round(m.t0 * 10)}`));
	const added: MomentHit[] = [];
	for (const m of extra) {
		const key = `${m.provider}::${m.fileId}::${Math.round(m.t0 * 10)}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const known = names.get(`${m.provider}::${m.fileId}`);
		added.push(
			known && (!m.name || m.name === m.fileId)
				? { ...m, name: known.name, sourceId: m.sourceId || known.sourceId, url: m.url ?? known.url }
				: m,
		);
	}
	if (!added.length) return output;
	const moments = [...output.moments, ...added].sort((a, b) => b.score - a.score || a.t0 - b.t0);
	const listed = new Set(output.results.map((f) => `${f.provider}::${f.fileId}`));
	const results = [...output.results];
	for (const m of added) {
		const key = `${m.provider}::${m.fileId}`;
		if (listed.has(key)) continue;
		listed.add(key);
		results.push({
			id: key,
			source: sourceForProvider(m.provider),
			fileId: m.fileId,
			name: m.name,
			url: m.url ?? null,
			matchedOn: m.matchedOn[0] ?? "visual",
			provider: m.provider,
			...(m.snippet ? { snippet: m.snippet } : {}),
			score: m.score,
		});
	}
	return { ...output, results, moments };
}

/** "0:42", "1:02:05": floor for a start, ceil for an end. */
function clockOf(sec: number, end = false): string {
	const s = Math.max(0, end ? Math.ceil(sec) : Math.floor(sec));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const pad = (n: number) => String(n).padStart(2, "0");
	return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** Pure: a moment's span as the chat shows it: "0:42–0:48", or "0:42" for one still. */
export function findSpan(t0: number, t1: number): string {
	const from = clockOf(t0);
	const to = clockOf(Math.max(t0, t1), true);
	return to === from || t1 - t0 < 0.5 ? from : `${from}–${to}`;
}

const MATCH_LABEL: Record<MatchSource, string> = {
	transcript: "spoken",
	caption: "caption",
	ocr: "on screen",
	object: "object",
	entity: "tagged",
	visual: "looks like",
	meaning: "means the same",
	name: "file name",
};

function matchLabels(sources: readonly MatchSource[]): string {
	return [...new Set(sources.map((s) => MATCH_LABEL[s]).filter(Boolean))].join(" + ");
}

function snippetText(text: string, max = 110): string {
	const plain = text
		.replace(/<\/?[a-z][^>]*>/gi, "")
		.replace(/\*\*/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

function oneLine(text: string, max = 80): string {
	const plain = text.replace(/\s+/g, " ").trim();
	return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

export interface FindReplyOptions {
	/** The words searched for, for the first line. */
	query?: string;
	/** Nobody signed in: the closing line offers what the tab does, and the hint points at Sources. */
	guest?: boolean;
	/** The looks-like pass is still running as this job. */
	visualPending?: string | null;
	/** Why the looks-like pass did not run or failed. */
	visualNote?: string | null;
	/** What was searched, for the first line: "in this pipeline's Sources", "across all your files". */
	where?: string;
	/** A first search over this place found nothing, and `where` is the wider one that ran next. */
	missedIn?: string | null;
	/** On a miss, say how to search everything. */
	everywhereHint?: boolean;
}

/**
 * Pure: the chat reply for a search. Moments best first, at most
 * FIND_MAX_LINES: "1. kitchen.mp4 0:42–0:48 — a man pours coffee (spoken +
 * caption)", then a closing line that offers to open one or keep it as a
 * clip idea. Files only, when the search matched names and no moments.
 * Nothing at all: says what makes a file searchable, unless the search was
 * cut short, which it says instead.
 */
export function findReply(output: unknown, opts: FindReplyOptions = {}): string {
	const out = mediaSearchOutputOf(output);
	const what = opts.query ? ` for “${oneLine(opts.query, 60)}”` : "";
	const notes: string[] = [];
	if (opts.visualPending) notes.push(`The looks-like pass is still running (job ${opts.visualPending}): its result is in the Jobs list when it finishes.`);
	if (opts.visualNote) notes.push(opts.visualNote);
	const cut = out.truncated ? "Some files were not searched: there were too many. Search a pipeline or attach files to narrow it." : "";
	const more = out.moreMatches ? "More matched than I ranked: more specific words will narrow it." : "";
	const where = opts.where ? ` ${opts.where}` : "";
	const missed = opts.missedIn ? [`Nothing ${opts.missedIn}, so I searched everything.`] : [];
	if (out.moments.length) {
		const shown = out.moments.slice(0, FIND_MAX_LINES);
		const lines = shown.map((m, i) => {
			const snippet = snippetText(m.snippet);
			const labels = matchLabels(m.matchedOn);
			return `${i + 1}. ${oneLine(m.name || m.fileId)} ${findSpan(m.t0, m.t1)}${snippet ? ` — ${snippet}` : ""}${labels ? ` (${labels})` : ""}`;
		});
		const n = out.moments.length;
		const head = `Found ${n} moment${n === 1 ? "" : "s"}${what}${where}${n > shown.length ? `, the best ${shown.length} here` : ""}:`;
		const close = opts.guest
			? "Say a number to open that moment."
			: "Say a number to open that moment, or to add it as a clip idea (clip_add_idea).";
		return [...missed, head, ...lines, ...notes, ...(cut ? [cut] : []), ...(more ? [more] : []), close].join("\n");
	}
	if (out.results.length) {
		const shown = out.results.slice(0, FIND_MAX_LINES);
		const lines = shown.map((f, i) => {
			const snippet = f.snippet ? snippetText(f.snippet) : "";
			return `${i + 1}. ${oneLine(f.name || f.fileId)}${snippet ? ` — ${snippet}` : ""} (${MATCH_LABEL[f.matchedOn] ?? "file name"})`;
		});
		const n = out.results.length;
		const head = `Found ${n} file${n === 1 ? "" : "s"}${what}${where}${n > shown.length ? `, the best ${shown.length} here` : ""}:`;
		return [...missed, head, ...lines, ...notes, ...(cut ? [cut] : []), ...(more ? [more] : []), "Say a number to open that file."].join("\n");
	}
	const quoted = opts.query ? ` “${oneLine(opts.query, 60)}”` : "";
	if (out.truncated) return [...missed, `Nothing matched${quoted} in the files searched.`, cut, ...notes].join(" ");
	// The looks-like pass may still find it: no advice on indexing yet.
	if (opts.visualPending) return [`Nothing matched${quoted} in words yet.`, ...notes].join(" ");
	const hint = opts.guest
		? "A file is searched by what is said once it is transcribed, and by what it shows once it is indexed: press Vision Index on it in Sources."
		: "A file is searched by what is said once it is transcribed (source_transcribe), and by what it shows once it is indexed (source_index_vision).";
	const everywhere = opts.everywhereHint && opts.query ? `To look everywhere, say “search all my files for ${oneLine(opts.query, 60)}”.` : "";
	return [...missed, `Nothing matched${quoted}${where}.`, ...(everywhere ? [everywhere] : []), hint, ...notes].join(" ");
}

/** The transcript line a follow-up ("add 2 as a clip idea") reads the ids from. */
function foundNote(query: string, out: MediaSearchOutput): string {
	const round = (t: number) => Math.round(t * 10) / 10;
	const items = out.moments.length
		? out.moments.slice(0, FIND_MAX_LINES).map((m, i) => ({
				n: i + 1,
				provider: m.provider,
				fileId: m.fileId,
				...(m.sourceId ? { sourceId: m.sourceId } : {}),
				name: oneLine(m.name, 80),
				t0: round(m.t0),
				t1: round(m.t1),
			}))
		: out.results.slice(0, FIND_MAX_LINES).map((f, i) => ({ n: i + 1, provider: f.provider, fileId: f.fileId, name: oneLine(f.name, 80) }));
	return items.length ? `FOUND (media_search “${oneLine(query, 80)}”): ${JSON.stringify(items)}` : "";
}

const IN_EVERYTHING = "across all your files";

/** What a search covers, in the words of the reply. Follows findSearchArgs: no pipeline id means everything. */
function findWhere(req: FindRequest, ctx: { picked?: readonly DirectorClipFile[]; pipelineId?: string | null }, guest: boolean): string {
	if (req.scope === "picked" && ctx.picked?.length) return "in the attached files";
	if (guest) return "on this computer";
	if (req.scope === "pipeline" && ctx.pipelineId) return "in this pipeline's Sources";
	return IN_EVERYTHING;
}

/**
 * Answer a find: one media_search over the picked files, the pipeline's
 * Sources, or everything, and the reply lists the moments and says which of
 * those it covered. A pipeline search that named no place and found nothing
 * runs once more over everything. With `visual`, a
 * looks-like job on an account is waited on for FIND_VISUAL_WAIT_MS and its
 * moments merged in; past that the reply says it is still running. No model
 * call. The reply waits on a follow-up ("2", "add 3 as a clip idea") with the
 * ids in the transcript.
 */
export async function runFindTurn(req: FindRequest, ctx: FindTurnContext): Promise<DirectorAgentTurn> {
	const invoke = ctx.invoke ?? invokeDirectorServerTool;
	const guest = ctx.guest ?? !getEditorHost().director.accountTools;
	const base = { transcript: ctx.transcript, waiting: false, slideDraft: null } as const;
	ctx.onStatus?.(`Searching for “${oneLine(req.query, 60)}”…`);
	const search = async (searchReq: FindRequest) => {
		const args = findSearchArgs(searchReq, ctx);
		// An account's cards by meaning, beside the server's search of the words: the server makes no vector.
		const meant = guest
			? Promise.resolve<MomentHit[]>([])
			: (ctx.meaning ?? accountMeaningMoments)(searchReq.query, {
					pipelineId: typeof args.pipelineId === "string" ? args.pipelineId : null,
					fileIds: Array.isArray(args.fileIds) ? (args.fileIds as string[]) : undefined,
				}).catch(() => []);
		const res = await invoke("media_search", args);
		if (!res.ok) return { failed: res.error ?? "the search did not answer" };
		let output = mergeFoundMoments(mediaSearchOutputOf(res.result), await meant);
		let visualPending: string | null = null;
		let visualNote: string | null = null;
		const visual = output.visual;
		if (visual?.status === "running") {
			ctx.onStatus?.("Matching what the shots look like…");
			const waited = await waitForJobResult(
				visual.jobId,
				async (jobId) => {
					const status = await invoke("mcp_job_status", { jobId });
					if (!status.ok) throw new Error(status.error ?? "The status check failed.");
					return status.result;
				},
				{ timeoutMs: FIND_VISUAL_WAIT_MS, sleep: ctx.sleep, now: ctx.now },
			);
			if (waited.done) output = mergeFoundMoments(output, momentsIn(waited.result));
			else if (waited.error) visualNote = `The looks-like pass failed: ${waited.error}`;
			else visualPending = waited.jobId;
		} else if (searchReq.visual && visual?.status === "none" && visual.reason) {
			visualNote = `The looks-like pass did not run: ${visual.reason}`;
		}
		return { output, visualPending, visualNote };
	};
	const failure = (error: string) => ({ ...base, reply: `I couldn't search for “${oneLine(req.query, 60)}”: ${error}` });

	let found = await search(req);
	if ("failed" in found) return failure(found.failed ?? "the search did not answer");
	let where = findWhere(req, ctx, guest);
	let missedIn: string | null = null;
	// Named no place and the pipeline has nothing: the Sources box would look
	// everywhere, so this does too, and the reply says so.
	const emptyNow = !found.output.moments.length && !found.output.results.length && !found.visualPending;
	if (emptyNow && req.scope === "pipeline" && !req.pinned && ctx.pipelineId && !guest) {
		ctx.onStatus?.("Nothing on this pipeline. Searching everything…");
		missedIn = where;
		const everywhere: FindRequest = { ...req, scope: "all" };
		const wider = await search(everywhere);
		if ("failed" in wider) return failure(wider.failed ?? "the search did not answer");
		found = wider;
		where = findWhere(everywhere, ctx, guest);
	}
	const { output, visualPending, visualNote } = found;
	const reply = findReply(output, {
		query: req.query,
		guest,
		visualPending,
		visualNote,
		where,
		missedIn,
		everywhereHint: !missedIn && where !== IN_EVERYTHING && !guest,
	});
	const note = foundNote(req.query, output);
	return {
		...base,
		reply,
		waiting: note !== "",
		transcript: [ctx.transcript, note].filter(Boolean).join("\n"),
	};
}
