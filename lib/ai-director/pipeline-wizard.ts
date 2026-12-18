/**
 * pipeline-wizard.ts — a small, curated question flow that walks a user through
 * setting up a video pipeline from the "AI Director and Help" chat panel.
 *
 * The questions map onto {@link VideoTemplateSettings} + the pipeline generation
 * settings the app already understands. The flow is deterministic (works with no
 * model loaded) but the phrasing of each question and the interpretation of a
 * free-text answer are upgraded by the in-browser LLM when it's ready — see
 * {@link phraseQuestion} and {@link interpretAnswer}.
 *
 * The final {@link buildResult} produces both:
 *  - `settings`: a full VideoTemplateSettings for a live DirectorSession, and
 *  - `generationSettings`: the object persisted to `pipeline_configs`.
 */

import { BrowserLLMEngine } from "@/lib/llm/engine";
import {
	DEFAULT_VIDEO_TEMPLATE_SETTINGS,
	type VideoTemplateSettings,
} from "@/lib/video-template/types";
import { THEME_PRESETS } from "@/lib/video-template/themes";

export interface WizardOption {
	label: string;
	value: string;
}

export interface WizardQuestion {
	id: string;
	kind: "text" | "choice";
	/** Deterministic fallback prompt (used verbatim when no model is loaded). */
	prompt: string;
	options?: WizardOption[];
}

export interface WizardState {
	index: number;
	answers: Record<string, string>;
}

export interface WizardResult {
	name: string;
	topic: string;
	settings: VideoTemplateSettings;
	generationSettings: Record<string, unknown>;
}

/** Theme choices, plus a "let the AI pick a palette" option (empty themeId). */
export const THEME_OPTIONS: WizardOption[] = [
	{ label: "Let AI pick", value: "auto" },
	...THEME_PRESETS.filter((t) => t.id !== "llm-generated").map((t) => ({
		label: t.name,
		value: t.id,
	})),
];

export const WIZARD_QUESTIONS: WizardQuestion[] = [
	{
		id: "topic",
		kind: "text",
		prompt:
			'What should the video be about? Give me a topic or a short description (e.g. "our new pricing plans").',
	},
	{
		id: "slideCount",
		kind: "choice",
		prompt: "How many slides should it have?",
		options: [
			{ label: "3 slides", value: "3" },
			{ label: "5 slides", value: "5" },
			{ label: "6 slides", value: "6" },
			{ label: "8 slides", value: "8" },
			{ label: "10 slides", value: "10" },
		],
	},
	{
		id: "tone",
		kind: "choice",
		prompt: "What tone should it strike?",
		options: [
			{ label: "Professional", value: "professional" },
			{ label: "Casual", value: "casual" },
			{ label: "Educational", value: "educational" },
			{ label: "Funny", value: "funny" },
			{ label: "Sales pitch", value: "sales_pitch" },
		],
	},
	{
		id: "aspectRatio",
		kind: "choice",
		prompt: "Which shape do you want?",
		options: [
			{ label: "Vertical · 9:16 (Reels/TikTok)", value: "9:16" },
			{ label: "Square · 1:1", value: "1:1" },
			{ label: "Widescreen · 16:9", value: "16:9" },
			{ label: "Portrait · 4:5", value: "4:5" },
		],
	},
	{
		id: "narration",
		kind: "choice",
		prompt: "Add spoken narration?",
		options: [
			{ label: "Yes, narrate it", value: "yes" },
			{ label: "No narration", value: "no" },
		],
	},
	{
		id: "captions",
		kind: "choice",
		prompt: "Burn in captions?",
		options: [
			{ label: "Yes, add captions", value: "yes" },
			{ label: "No captions", value: "no" },
		],
	},
	{
		id: "theme",
		kind: "choice",
		prompt: "Pick a look for the deck.",
		options: THEME_OPTIONS,
	},
];

export function createWizardState(): WizardState {
	return { index: 0, answers: {} };
}

export function currentQuestion(state: WizardState): WizardQuestion | null {
	return WIZARD_QUESTIONS[state.index] ?? null;
}

/** Record an answer for the current question and advance. Mutates + returns. */
export function recordAnswer(state: WizardState, answer: string): WizardState {
	const q = currentQuestion(state);
	if (q) state.answers[q.id] = answer;
	state.index += 1;
	return state;
}

export function isComplete(state: WizardState): boolean {
	return state.index >= WIZARD_QUESTIONS.length;
}

/**
 * Match a raw (typed) answer to one of a choice question's options. Returns the
 * option value, or null when nothing matches confidently.
 */
export function matchChoice(q: WizardQuestion, raw: string): string | null {
	const s = raw.trim().toLowerCase();
	if (!s || !q.options) return null;
	for (const o of q.options) {
		if (o.value.toLowerCase() === s || o.label.toLowerCase() === s) return o.value;
	}
	for (const o of q.options) {
		const v = o.value.toLowerCase();
		const l = o.label.toLowerCase();
		if (s.includes(v) || l.includes(s) || s.includes(l)) return o.value;
	}
	// Common yes/no phrasings for boolean-style questions.
	if (q.options.some((o) => o.value === "yes")) {
		if (/^(y|yes|yeah|yep|sure|ok|okay|please|do)/.test(s)) return "yes";
		if (/^(n|no|nope|nah|skip|don'?t)/.test(s)) return "no";
	}
	// A bare number for the slide-count question.
	const num = s.match(/\d+/)?.[0];
	if (num && q.options.some((o) => /^\d+$/.test(o.value))) return num;
	return null;
}

/**
 * Rephrase a question conversationally with the loaded model. Falls back to the
 * curated prompt when the model isn't ready or errors.
 */
export async function phraseQuestion(
	q: WizardQuestion,
	priorAnswers: Record<string, string>,
): Promise<string> {
	const engine = BrowserLLMEngine.getInstance();
	if (engine.status !== "ready") return q.prompt;
	try {
		const topic = priorAnswers.topic ? ` The video is about "${priorAnswers.topic}".` : "";
		const optionsLine = q.options?.length
			? ` Do not list the options; they are shown as buttons.`
			: "";
		const prompt = `You are a friendly video-setup assistant. Rephrase the question below in ONE short, warm sentence (max 18 words).${topic}${optionsLine}\nQuestion: ${q.prompt}`;
		const out = await engine.complete(prompt, { maxTokens: 48, temperature: 0.4 });
		const line = out
			.split("\n")
			.map((s) => s.trim())
			.filter(Boolean)[0];
		return (line || q.prompt).replace(/^["']|["']$/g, "");
	} catch {
		return q.prompt;
	}
}

/**
 * Interpret a free-text answer to a choice question using the model, when the
 * deterministic {@link matchChoice} couldn't. Returns an option value or null.
 */
export async function interpretAnswer(
	q: WizardQuestion,
	raw: string,
): Promise<string | null> {
	const direct = matchChoice(q, raw);
	if (direct) return direct;
	if (q.kind !== "choice" || !q.options) return null;
	const engine = BrowserLLMEngine.getInstance();
	if (engine.status !== "ready") return null;
	try {
		const list = q.options.map((o) => `${o.value} = ${o.label}`).join("; ");
		const prompt = `Map the user's reply to exactly one option value. Reply with ONLY the value, nothing else.\nOptions: ${list}\nUser reply: "${raw}"\nValue:`;
		const out = await engine.complete(prompt, { maxTokens: 12, temperature: 0 });
		const guess = out.trim().toLowerCase().split(/\s+/)[0];
		const hit = q.options.find((o) => o.value.toLowerCase() === guess);
		return hit ? hit.value : matchChoice(q, out);
	} catch {
		return null;
	}
}

function clampInt(raw: string | undefined, min: number, max: number, fallback: number): number {
	const n = raw ? parseInt(raw, 10) : NaN;
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

/** Turn collected answers into DirectorSession settings + pipeline settings. */
export function buildResult(state: WizardState): WizardResult {
	const a = state.answers;
	const settings: VideoTemplateSettings = {
		...DEFAULT_VIDEO_TEMPLATE_SETTINGS,
		enabled: true,
		slideCount: clampInt(a.slideCount, 1, 20, DEFAULT_VIDEO_TEMPLATE_SETTINGS.slideCount),
		tone: (a.tone as VideoTemplateSettings["tone"]) || DEFAULT_VIDEO_TEMPLATE_SETTINGS.tone,
		aspectRatio:
			(a.aspectRatio as VideoTemplateSettings["aspectRatio"]) ||
			DEFAULT_VIDEO_TEMPLATE_SETTINGS.aspectRatio,
		narrationEnabled: a.narration
			? a.narration === "yes"
			: DEFAULT_VIDEO_TEMPLATE_SETTINGS.narrationEnabled,
		captionsEnabled: a.captions
			? a.captions === "yes"
			: DEFAULT_VIDEO_TEMPLATE_SETTINGS.captionsEnabled,
		themeId: a.theme && a.theme !== "auto" ? a.theme : "",
	};

	const topic = (a.topic || "").trim() || "Untitled Video";
	const name = topic.length > 40 ? `${topic.slice(0, 40)}…` : topic;

	return {
		name: name || "AI Pipeline",
		topic,
		settings,
		generationSettings: {
			videoTemplateGeneration: true,
			videoTemplate: settings,
		},
	};
}
