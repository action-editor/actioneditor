/**
 * Street Interview arguments for an account job. The interview box's own check
 * decides whether a side, a place, a clone recording, or a new background is
 * missing. The queued args stay flat so the box reads them the same way it
 * reads a job started on the GPU panel.
 */

import { seedFrom } from "@/lib/image/seed";
import { isChildRelatedPrompt } from "@/lib/image/gen";
import { resolveVideoSize } from "../../workers/gpu-panel/frame-size.mjs";
import { mcpInterview } from "../../workers/gpu-panel/mcp-jobs.mjs";
import { interviewOptions } from "../../workers/ai-image-video/src/interview.mjs";

const CHILD = "Child-related prompts are not allowed for image generation.";

type InterviewSide = {
	prompt: string;
	engine: string;
	voice: string;
	imageUrl: string;
	refAudioUrl: string;
};

type InterviewBeat = {
	who: string;
	text: string;
	motion: string;
	start: string;
	shot?: string;
	backgroundPrompt: string;
	backgroundUrl?: string;
	translation?: string;
};

function rejectChild(text: unknown) {
	if (isChildRelatedPrompt(String(text ?? ""))) throw new Error(CHILD);
}

/**
 * The two people's voices. A side with none named speaks in the panel's own (left af_heart, right
 * am_adam), never in the other side's: a call that named neither gave both people one voice.
 */
export function interviewVoices(left: unknown, right: unknown): { leftVoice: string; rightVoice: string } {
	const l = String(left ?? "").trim();
	const r = String(right ?? "").trim();
	return {
		leftVoice: l || (r === "af_heart" ? "am_adam" : "af_heart"),
		rightVoice: r || (l === "am_adam" ? "af_heart" : "am_adam"),
	};
}

export function interviewJobArgs(raw: Record<string, unknown>) {
	rejectChild(raw.leftPrompt);
	rejectChild(raw.rightPrompt);
	rejectChild(raw.backgroundPrompt);
	const rows = Array.isArray(raw.beats) ? raw.beats : [];
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		const beat = row as Record<string, unknown>;
		rejectChild(beat.text);
		rejectChild(beat.motion);
		rejectChild(beat.backgroundPrompt);
	}
	const parsed = mcpInterview({ ...raw, ...interviewVoices(raw.leftVoice, raw.rightVoice) }) as {
		left: InterviewSide;
		right: InterviewSide;
		background: { prompt: string; imageUrl: string };
		beats: InterviewBeat[];
	};
	// The frame: a ratio alone ("9:16") resolves to Wan's preset for it, explicit
	// pixels are capped to Wan's 832x480 canvas, nothing at all is 16:9.
	const frame = (resolveVideoSize({
		aspectRatio: raw.aspectRatio,
		width: raw.width,
		height: raw.height,
	}) ?? null) as { width: number; height: number } | null;
	const width = frame ? frame.width : 832;
	const height = frame ? frame.height : 480;
	return {
		leftPrompt: parsed.left.prompt,
		leftImageUrl: parsed.left.imageUrl,
		leftVoice: parsed.left.voice,
		leftEngine: parsed.left.engine,
		leftRefAudioUrl: parsed.left.refAudioUrl,
		rightPrompt: parsed.right.prompt,
		rightImageUrl: parsed.right.imageUrl,
		rightVoice: parsed.right.voice,
		rightEngine: parsed.right.engine,
		rightRefAudioUrl: parsed.right.refAudioUrl,
		backgroundPrompt: parsed.background.prompt,
		backgroundUrl: parsed.background.imageUrl,
		beats: parsed.beats.map((beat) => ({
			who: beat.who,
			text: beat.text,
			motion: beat.motion,
			start: beat.start,
			shot: beat.shot || "",
			backgroundPrompt: beat.backgroundPrompt,
			backgroundUrl: beat.backgroundUrl || "",
			translation: beat.translation || "",
		})),
		aspectRatio: String(raw.aspectRatio || "").trim() || (frame ? `${width}:${height}` : "16:9"),
		width,
		height,
		// The establishing shot, the J-cut, the plate candidates and the
		// fan-out across boxes; the worker reads these same keys.
		...interviewOptions(raw),
		// Read by the studio Space on the person's Hugging Face; a box picks its own.
		...(seedFrom(raw.seed) ? { seed: seedFrom(raw.seed) } : {}),
		// A redo: the earlier plate and opening clip, the lines to render
		// again (1-based) and the earlier result's clips for the rest.
		...(httpUrl(raw.plateUrl) ? { plateUrl: httpUrl(raw.plateUrl) } : {}),
		...(httpUrl(raw.openingUrl) ? { openingUrl: httpUrl(raw.openingUrl) } : {}),
		...(lineNumbers(raw.lines).length ? { lines: lineNumbers(raw.lines) } : {}),
		...(Array.isArray(raw.priorLines) && raw.priorLines.length ? { priorLines: raw.priorLines } : {}),
	};
}

function httpUrl(value: unknown): string {
	const text = String(value ?? "").trim();
	return /^https?:\/\//i.test(text) ? text : "";
}

function lineNumbers(value: unknown): number[] {
	const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,]+/) : [];
	return [...new Set(list.map((n) => Math.floor(Number(n))).filter((n) => Number.isFinite(n) && n >= 1))].sort((a, b) => a - b);
}

export type InterviewJobRow = {
	id: string;
	tool: string;
	status: string;
	args: Record<string, unknown> | null;
	result: Record<string, unknown> | null;
};

/**
 * With keep: which lines of the new list come from the earlier result, as
 * {newIndex: priorIndex} counted from 0. Every other line renders. Lines
 * named in `lines` (1-based) render even when keep names them.
 */
export function parseKeep(value: unknown): Map<number, number> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const keep = new Map<number, number>();
	for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
		const next = Math.floor(Number(key));
		const prior = Math.floor(Number(raw));
		if (Number.isFinite(next) && next >= 0 && Number.isFinite(prior) && prior >= 0) keep.set(next, prior);
	}
	return keep;
}

/**
 * The arguments for rendering some lines of a finished interview again:
 * the earlier job's people, place and options with its stills, plate and
 * opening clip in place of drawing them, every other line's clips kept
 * from its result, and any new words for the lines named. Rendering line 3
 * of a twelve-line piece again is then one line's work, not twelve.
 *
 * Two shapes. `lines` alone keeps the line count and renders the lines
 * named. `keep` ({newIndex: priorIndex}) with a new `beats` list lets lines
 * be added, inserted, removed or rewritten: each kept line's clips move to
 * their new place and every line not kept renders. The loader may hand back
 * a saved interview as well as a job (interviewRowFromRecord).
 */
export async function interviewRedoArgs(
	raw: Record<string, unknown>,
	loadJob: (jobId: string) => Promise<InterviewJobRow | null>,
) {
	const jobId = String(raw.fromJobId ?? "").trim();
	if (!jobId) throw new Error("fromJobId names the finished interview to redo lines of.");
	const keep = parseKeep(raw.keep);
	const named = lineNumbers(raw.lines);
	if (!keep && !named.length) throw new Error("lines names which lines to render again, counted from 1.");
	const row = await loadJob(jobId);
	if (!row) throw new Error("That interview job was not found.");
	if (row.tool !== "editor_interview") throw new Error("That job is not a Street Interview.");
	if (row.status !== "done") throw new Error("That interview has not finished; redo lines of a finished one.");
	const result = row.result ?? {};
	const stills = (result.stills && typeof result.stills === "object" ? result.stills : {}) as Record<string, unknown>;
	const earlier = (Array.isArray(result.lines) ? result.lines : []) as { index?: unknown; clips?: unknown }[];
	if (!earlier.length) {
		throw new Error("That interview was made before lines could be kept; render it again in full.");
	}
	const previous = row.args ?? {};
	const base: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(previous)) {
		if (key.startsWith("__") || key === "lines" || key === "priorLines" || key === "plateUrl" || key === "openingUrl" || key === "instanceId") continue;
		base[key] = value;
	}
	const beats = Array.isArray(raw.beats) && raw.beats.length ? raw.beats : base.beats;
	const count = Array.isArray(beats) ? beats.length : 0;
	let lines = named;
	let priorLines: unknown[] = earlier;
	if (keep) {
		if (!count) throw new Error("keep goes with beats: the new list of lines.");
		const byIndex = new Map<number, { index?: unknown; clips?: unknown }>();
		for (const line of earlier) byIndex.set(Math.floor(Number(line?.index)), line);
		const kept: unknown[] = [];
		const render: number[] = [];
		for (let i = 0; i < count; i++) {
			const prior = keep.get(i);
			const line = prior === undefined ? undefined : byIndex.get(prior);
			const clips = Array.isArray(line?.clips) ? line.clips.filter((clip) => clip && typeof clip.url === "string" && clip.url) : [];
			if (prior !== undefined && !clips.length) {
				throw new Error(`Line ${prior + 1} of the earlier interview has no clips to keep; render it again.`);
			}
			if (line && clips.length && !named.includes(i + 1)) {
				kept.push({ ...line, index: i, clips: clips.map((clip) => ({ ...clip, line: i })) });
			} else {
				render.push(i + 1);
			}
		}
		if (!render.length) throw new Error("Every line is kept as it was; change a line, add one, or name one to render again.");
		lines = render;
		priorLines = kept;
	} else {
		const prior = Array.isArray(base.beats) ? base.beats.length : 0;
		if (count !== prior) {
			throw new Error(`The redo keeps ${prior} line${prior === 1 ? "" : "s"}; pass the same number of beats with the new words on the lines named, or keep to add and remove lines.`);
		}
	}
	for (const n of lines) {
		if (n > count) throw new Error(`Line ${n} is past the end; this interview has ${count} line${count === 1 ? "" : "s"}.`);
	}
	return interviewJobArgs({
		...base,
		beats,
		leftImageUrl: httpUrl(stills.left) || base.leftImageUrl,
		rightImageUrl: httpUrl(stills.right) || base.rightImageUrl,
		backgroundUrl: httpUrl(stills.background) || base.backgroundUrl,
		plateUrl: httpUrl(stills.plate),
		openingUrl: httpUrl(result.openingUrl),
		priorLines,
		lines,
	});
}
