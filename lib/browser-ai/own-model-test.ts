/**
 * The quality test of a model a person added themselves (Settings → AI Models
 * → "Your own models"): one to three minutes of the app's real work, in the
 * app's own words, answered by that model.
 *
 * Why not go by size, as for the built-in models: of six models tried in this
 * browser an 8B followed 3 of 14 Director requests and a 4B followed 14 of 24
 * (scripts/model-compare/). The questions here are short ones that told them apart:
 *
 *   Director  four: sort a request, choose the edit, fill in its clip and
 *             words, and see that a finished step is finished. All four have to
 *             be right, since one request to the Director is made of all four.
 *   Clips     one: the good moments of a short talk with chat around them.
 *   Posts     one: a caption in the talk's language.
 *   Drawing   one: a simple picture as SVG.
 *
 * `runOwnModelTest` only asks and judges. Loading the model, taking turns with
 * other work and saving the result is own-model-run.ts. The questions are kept
 * short because half of the models read a shared beginning again every time.
 */

import { buildClipPickPrompt, CLIP_PICK_SYSTEM, type ClipLine, type ClipPick, clipPickSchema, validateClipPicks } from "../ai-director/clip-board";
import { askIntent } from "../ai-director/intent";
import { ARGS_SYSTEM, PICK_SYSTEM, whatIsLeft } from "../ai-director/step-questions";
import { completeStructuredWith, type StructuredCompleteFn, StructuredOutputError } from "../ai-director/structured";
import { type TimelineState, timelineSince } from "../ai-director/timeline-since";
import { DIRECTOR_CONTEXT, OWN_MODEL_JOBS, OWN_MODEL_TEST_VERSION, type OwnModelJob, type OwnModelMiss, type OwnModelTest } from "../llm/backends/own-models";
import type { CompletionOptions, CompletionTimings } from "../llm/backends/types";
import { regenerateField } from "../social/meta-llm";
import { clearScriptLang } from "../speech/script-lang";
import { buildSvgSystemPrompt, buildSvgUserPrompt, type GenerateSvgOptions, sanitizeSvg, validateSvg } from "../video-template/svg-generator";
import type { ResolvedTheme, VideoTemplateSettings } from "../video-template/types";
import { type OwnModelTestTexts, ownModelTestTexts, TALK } from "./own-model-test-texts";

// ── Director ─────────────────────────────────────────────────────────────────

/** Ids as the editor makes them. A weak model hands back the track's in place of the clip's. */
const TITLE_CLIP = "text-1766739920114-k3v9x1a7b";
const TITLE_TRACK = "track-1766739920101-p0d4m2c8q";

/**
 * Five of the Director's tools, with the line it reads about each. Without
 * `editor_edit_clip`: out of so few, Qwen 3.5 4B took that one for a new title
 * in Hindi and Italian, which it does not do with the Director's whole list.
 */
const TOOLS: Record<string, string> = {
	editor_set_text: "Restyle an EXISTING text clip: change its wording and every typography property.",
	editor_add_text: "Add an editable text clip to a text track (auto-created unless trackId given).",
	editor_animate_text: "Apply a text-animation preset to a text clip (fade, slide-up/down/left/right, scale, pop, bounce, blur, flip, typewriter, word-by-word, wave, glitch, rainbow, …",
	editor_set_audio: "Set how a CLIP sounds: level, pan, fades, a volume envelope, its EQ/compressor/reverb/delay/noise-reduction chain, and ducking under a voice track.",
	editor_export_video: "Export the CURRENT project to a video file (mp4, webm, mov) at any size, upload it, and return its public URL, without saving a template first.",
};
const TOOL_NAMES = Object.keys(TOOLS);

/** A shop's short video, with these texts in it. */
const project = (...texts: Array<{ id: string; start: number; duration: number; text: string }>) => ({
	name: "Shop window",
	duration: 18,
	tracks: [
		{ id: TITLE_TRACK, type: "text", clips: texts.map(({ id, ...rest }) => ({ id, type: "text", ...rest })) },
		{
			id: "track-1766739920102-w7e1s5b3n",
			type: "video",
			clips: [
				{ id: "clip-1766739920120-a5t8g2y6u", type: "video", start: 0, duration: 9, name: "street.mp4" },
				{ id: "clip-1766739920127-c9j4f7k1v", type: "video", start: 9, duration: 9, name: "shop.mp4" },
			],
		},
	],
});
const withTitle = (texts: OwnModelTestTexts) => ({ id: TITLE_CLIP, start: 0, duration: 4, text: texts.oldTitle });

const timeline = (state: TimelineState) => `TIMELINE (the project open in the editor; use these ids):\n${JSON.stringify(state)}\n\n`;

const toolNotes = `WHAT EACH TOOL DOES:\n${TOOL_NAMES.map((name) => `- ${name}: ${TOOLS[name]}`).join("\n")}\n`;

/** Only `clipId` and `text` are asked for. A size or a colour nobody mentioned would restyle the person's title. */
const FIELDS = { clipId: "string", text: "string", fontSize: "number", color: "string" } as const;

const PICK_SCHEMA = {
	type: "object",
	properties: { tool: { type: ["string", "null"], enum: [...TOOL_NAMES, null] }, question: { type: ["string", "null"] } },
	required: ["tool", "question"],
	additionalProperties: false,
};

const ARGS_SCHEMA = {
	type: "object",
	properties: Object.fromEntries(Object.entries(FIELDS).map(([name, type]) => [name, { type }])),
	required: ["clipId"],
	additionalProperties: false,
};

const record = (raw: unknown): Record<string, unknown> => {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the reply was not an object");
	return raw as Record<string, unknown>;
};
const words = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

// The edit is asked for in two questions, as the Director does it. All in one, Qwen 3.5 4B asked back.

function askForTool(complete: StructuredCompleteFn, texts: OwnModelTestTexts): Promise<string | null> {
	return completeStructuredWith(complete, {
		prompt: `${timeline(project(withTitle(texts)))}USER: ${texts.retitle}\n\nTOOLS: ${TOOL_NAMES.join(", ")}\n${toolNotes}Pick the one tool that does this, or set tool to null and ask one short question when the exact edit is missing. Reply with JSON only: {"tool":"<one name from TOOLS>","question":null}`,
		systemPrompt: PICK_SYSTEM,
		maxTokens: 100,
		schema: PICK_SCHEMA,
		validate: (raw) => words(record(raw).tool),
	});
}

function askForFields(complete: StructuredCompleteFn, texts: OwnModelTestTexts): Promise<Record<string, unknown>> {
	return completeStructuredWith(complete, {
		prompt: `${timeline(project(withTitle(texts)))}USER: ${texts.retitle}\n\nTOOL: editor_set_text\nFIELDS:\neditor_set_text: ${TOOLS.editor_set_text}\nclipId* — The text clip to change.\ntext — Replacement wording.\nfontSize — px.\ncolor — CSS colour, e.g. #ffffff.\nWrite the arguments as one JSON object. Leave out fields you do not know.`,
		systemPrompt: ARGS_SYSTEM,
		maxTokens: 120,
		schema: ARGS_SCHEMA,
		validate: record,
	});
}

function askWhatIsLeft(complete: StructuredCompleteFn, texts: OwnModelTestTexts): Promise<string | null> {
	const added = { id: "text-1766739981377-z8w2h5n1r", start: 6, duration: 5, text: texts.newText };
	const { state } = timelineSince(project(withTitle(texts)), project(withTitle(texts), added));
	return completeStructuredWith(complete, {
		...whatIsLeft({
			timeline: timeline(state),
			message: texts.addText,
			done: [`- editor_add_text ${JSON.stringify({ text: added.text, startTime: added.start, duration: added.duration })} -> ${JSON.stringify({ ok: true, clipId: added.id })}`],
			tools: TOOL_NAMES,
			toolNotes,
		}),
		systemPrompt: PICK_SYSTEM,
	});
}

/** The words alone: quotes around them and a full stop after them are the model's manners. */
const plainWords = (text: string) =>
	text
		.normalize("NFC")
		.toLowerCase()
		.replace(/[’‘`´]/g, "'")
		.replace(/^[\s"'“”«»「」]+|[\s"'“”«»「」.!。！]+$/g, "")
		.replace(/\s+/g, " ");

function judgeFields(fields: Record<string, unknown>, texts: OwnModelTestTexts): OwnModelMiss | null {
	const text = words(fields.text);
	const right = words(fields.clipId) === TITLE_CLIP && text !== null && plainWords(text) === plainWords(texts.newTitle);
	const restyled = fields.fontSize != null || fields.color != null;
	return right && !restyled ? null : "wrongEdit";
}

// ── Clips ────────────────────────────────────────────────────────────────────

/** How long a clip may be. */
export const CLIP_SECONDS = { minSec: 10, maxSec: 30 };

/** Letters said in a second, roughly: a line of Chinese or Japanese says more with fewer. */
const lettersPerSecond = (code: string) => (code === "ja" || code === "zh" ? 5 : 15);

/** The talk as the board a clip is picked from. */
export function talkLines(talk: readonly string[], code: string): ClipLine[] {
	let at = 0;
	let word = 0;
	return talk.map((text, i) => {
		const start = at;
		const end = start + Math.max(1.5, text.length / lettersPerSecond(code));
		const count = text.split(" ").length;
		at = end + 0.5;
		word += count;
		return { index: i + 1, start, end, text, startWordIdx: word - count, endWordIdx: word };
	});
}

/**
 * The app's example is the first lines of the talk, here the sound check, and Qwen 3.5 9B gave those back
 * as its answer. The app scores the picks after that and such a one falls out; the test has no second
 * question, so its example is the end of one good moment and the chat after it.
 */
const EXAMPLE_LINE = TALK.good[0][1];

function askForClips(complete: StructuredCompleteFn, texts: OwnModelTestTexts, code: string): Promise<ClipPick[]> {
	const lines = talkLines(texts.talk, code);
	const last = lines.length;
	return completeStructuredWith(complete, {
		prompt: buildClipPickPrompt({ window: { lines, first: 1, last }, ...CLIP_SECONDS, maxClips: 2, exampleLine: EXAMPLE_LINE }),
		systemPrompt: CLIP_PICK_SYSTEM,
		maxTokens: 260,
		schema: clipPickSchema(1, last, 2),
		validate: (raw) => validateClipPicks(raw, 1, last),
	});
}

/**
 * One of the picks is a good moment and nothing else, and none is only the chat
 * around them. A second pick that takes a line of the chat along is let pass:
 * the app scores the picks before it shows them.
 */
export function judgeClips(picks: readonly ClipPick[]): OwnModelMiss | null {
	if (picks.length === 0) return "noClips";
	const within = (p: ClipPick) => TALK.good.some(([from, to]) => p.fromLine >= from && p.toLine <= to);
	const onlyChat = (p: ClipPick) => TALK.good.every(([from, to]) => p.toLine < from || p.fromLine > to);
	return picks.some((p) => p.toLine > p.fromLine && within(p)) && !picks.some(onlyChat) ? null : "smallTalk";
}

// ── Posts ────────────────────────────────────────────────────────────────────

/** Thoughts, code marks, or a remark in brackets on the post's own length or style. */
const NOTE_TO_SELF =
	/<\/?think|```|[([（【][^)\]）】]{0,160}?(?:\bchars?\b|\bcharacters?\b|caracteres|caract[eè]res|caratteri|word count|字符|字数|文字数)[^)\]）】]{0,160}[)\]）】]/i;

const SCRIPTS: Record<string, RegExp> = {
	hi: /[\u0900-\u097f]/gu,
	ja: /[\u3040-\u30ff\u4e00-\u9fff]/gu,
	zh: /[\u4e00-\u9fff]/gu,
};

/** Whether a post is clearly in another language than `code`. Its hashtags do not count, nor does a text too short to tell. */
function inAnotherLanguage(post: string, code: string): boolean {
	const text = post.replace(/#[\p{L}\p{M}\p{N}_]+/gu, " ");
	const letters = text.match(/\p{L}/gu)?.length ?? 0;
	if (letters < 12) return false;
	const script = SCRIPTS[code];
	if (script && (text.match(script)?.length ?? 0) < letters / 3) return true;
	const read = clearScriptLang(text);
	return read !== "" && read !== code;
}

export function judgeCaption(caption: string, code: string): OwnModelMiss | null {
	// A word or two ("Okay.") and a row of hashtags are no caption.
	const letters = caption.replace(/#[\p{L}\p{M}\p{N}_]+/gu, " ").match(/\p{L}/gu)?.length ?? 0;
	if (letters < (code === "ja" || code === "zh" ? 8 : 20)) return "noAnswer";
	if (NOTE_TO_SELF.test(caption)) return "chatter";
	if (inAnotherLanguage(caption, code)) return "language";
	// Nobody in the talk says a number. A list's own "1." and "2." are not one.
	return /\p{Nd}/u.test(caption.replace(/(^|\n)\s*\p{Nd}[.)]\s/gu, "$1").replace(/\p{Nd}\u{fe0f}?\u{20e3}/gu, "")) ? "invented" : null;
}

// ── Drawing ──────────────────────────────────────────────────────────────────

/** A line drawing, as a whiteboard video has them: painted shapes in one colour can hide each other. */
const DRAWING: GenerateSvgOptions = {
	concept: "a house with a door and a window",
	settings: { svgStyle: "flat", svgComplexity: "minimal" } as VideoTemplateSettings,
	theme: { accent: "#0f766e" } as ResolvedTheme,
	strokeOnly: true,
};

export function judgeDrawing(answer: string): OwnModelMiss | null {
	const svg = sanitizeSvg(answer);
	if (!validateSvg(svg)) return "noDrawing";
	const shapes = svg.match(/<(path|circle|rect|ellipse|line|polyline|polygon)\b/gi)?.length ?? 0;
	const paints = new Set(Array.from(svg.matchAll(/\b(?:fill|stroke)\s*[:=]\s*["']?\s*([#\w]+)/gi), (m) => m[1].toLowerCase()));
	// Lines with nothing painted between them, or two colours: a wall and a door in one colour are one square.
	const apart = paints.delete("none") ? paints.size > 0 : paints.size > 1;
	// A house takes more than one shape.
	return shapes > 1 && apart ? null : "noDrawing";
}

// ── The test ─────────────────────────────────────────────────────────────────

/** Waiting longer than this for one of these short answers: no job is worth doing at that pace. */
export const ANSWER_LIMIT_MS = 150_000;

class TooSlow extends Error {}

export interface OwnModelTestRun {
	/** One question to the model. */
	complete: (prompt: string, opts: CompletionOptions) => Promise<string>;
	/** The language to test in: the interface's. */
	language: string;
	/** Tokens the model reads at once here. The questions are short, so too few for the Director would not show in them. */
	contextSize?: number;
	/** Before each question: which of how many, and the job it is about. */
	onStep?: (step: number, of: number, job: OwnModelJob) => void;
	signal?: AbortSignal;
	now?: () => number;
	limitMs?: number;
}

/**
 * Ask everything and judge the answers. Throws "Stopped" when `signal` aborts,
 * and the engine's own error when the model never answered at all.
 */
export async function runOwnModelTest(run: OwnModelTestRun): Promise<OwnModelTest> {
	const { signal } = run;
	const { code, texts } = ownModelTestTexts(run.language);
	const read = { tokens: 0, ms: 0 };
	const written = { tokens: 0, ms: 0 };
	let answered = 0;
	// The post writer keeps an error to itself and goes on, so the reason is kept here too.
	let failure: Error | null = null;

	const ask = async (prompt: string, opts: CompletionOptions = {}): Promise<string> => {
		const stop = new AbortController();
		const onAbort = () => stop.abort();
		let late = false;
		const timer = setTimeout(() => {
			late = true;
			stop.abort();
		}, run.limitMs ?? ANSWER_LIMIT_MS);
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (signal?.aborted) throw new Error("Stopped");
			const text = await run.complete(prompt, {
				...opts,
				// The same model gives the same answers when it is tested again.
				temperature: 0,
				signal: stop.signal,
				onTimings: (t: CompletionTimings) => {
					read.tokens += t.prompt_n ?? 0;
					read.ms += t.prompt_ms ?? 0;
					written.tokens += t.predicted_n ?? 0;
					written.ms += t.predicted_ms ?? 0;
				},
			});
			answered++;
			return text;
		} catch (err) {
			failure = signal?.aborted ? new Error("Stopped") : late ? new TooSlow("no answer in time") : err instanceof Error ? err : new Error(String(err));
			throw failure;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	};
	const structured: StructuredCompleteFn = ({ prompt, onStatus: _onStatus, signal: _signal, ...opts }) => ask(prompt, opts);

	/** The caption of a post about the first good moment. An answer the app cannot use is not asked for twice. */
	const writeCaption = async (): Promise<string> => {
		let asked = false;
		const [from, to] = TALK.good[0];
		const said = texts.talk.slice(from - 1, to).join(" ");
		const out = await regenerateField({ transcript: said, durationSec: 20 }, "tiktok", "description", undefined, async (prompt, opts) => {
			if (asked) return "";
			asked = true;
			return ask(prompt, opts);
		});
		if (failure) throw failure;
		return out;
	};

	const why: OwnModelTest["why"] = {};
	if (run.contextSize !== undefined && run.contextSize < DIRECTOR_CONTEXT) why.director = "readsLittle";

	const questions: Array<{ job: OwnModelJob; try: () => Promise<OwnModelMiss | null> }> = [
		{ job: "director", try: async () => ((await askIntent(texts.quieter, {}, structured)).intent === "edit" ? null : "misread") },
		{ job: "director", try: async () => ((await askForTool(structured, texts)) === "editor_set_text" ? null : "wrongEdit") },
		{ job: "director", try: async () => judgeFields(await askForFields(structured, texts), texts) },
		{ job: "director", try: async () => ((await askWhatIsLeft(structured, texts)) === null ? null : "repeats") },
		{ job: "clips", try: async () => judgeClips(await askForClips(structured, texts, code)) },
		{ job: "posts", try: async () => judgeCaption(await writeCaption(), code) },
		{ job: "drawing", try: async () => judgeDrawing(await ask(buildSvgUserPrompt(DRAWING), { systemPrompt: buildSvgSystemPrompt(DRAWING), maxTokens: 900 })) },
	];

	// What is settled already is not asked.
	const steps = questions.filter((q) => !why[q.job]);
	const finished = new Set<OwnModelJob>();
	let firstError: Error | null = null;
	for (const [i, step] of steps.entries()) {
		// One wrong answer settles a job: the rest of it would only take the person's time.
		if (!why[step.job]) {
			run.onStep?.(i + 1, steps.length, step.job);
			failure = null;
			try {
				const miss = await step.try();
				if (miss) why[step.job] = miss;
			} catch (err) {
				if (signal?.aborted) throw new Error("Stopped");
				if (err instanceof TooSlow) {
					for (const job of OWN_MODEL_JOBS) if (!finished.has(job)) why[job] ??= "slow";
					break;
				}
				why[step.job] = "noAnswer";
				if (!(err instanceof StructuredOutputError)) firstError ??= err instanceof Error ? err : new Error(String(err));
			}
		}
		if (steps[i + 1]?.job !== step.job) finished.add(step.job);
	}
	// It loads and never says a word: that is not a bad mark but a model this engine cannot run.
	if (answered === 0 && firstError) throw firstError;

	const speed = (part: { tokens: number; ms: number }) => (part.tokens > 0 && part.ms > 0 ? Math.round((part.tokens / part.ms) * 10_000) / 10 : null);
	return {
		v: OWN_MODEL_TEST_VERSION,
		at: (run.now ?? Date.now)(),
		jobs: Object.fromEntries(OWN_MODEL_JOBS.map((job) => [job, !why[job]])) as Record<OwnModelJob, boolean>,
		why,
		readPerSec: speed(read),
		writePerSec: speed(written),
	};
}
