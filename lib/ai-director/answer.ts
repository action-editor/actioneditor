/**
 * ai-director/answer.ts — Conversational feedback / Q&A for the AI video chat
 * director.
 *
 * When the interpreter ([interpreter.ts](./interpreter.ts)) classifies a message
 * as a question or a request for feedback (rather than an edit), the session
 * layer ([session.ts](./session.ts)) calls {@link answerQuestion} to produce a
 * short, plain-text reply grounded in the current deck (and the source document
 * when available). The reply is shown in the chat and — when the user has enabled
 * spoken updates — read aloud with the selected Kokoro voice.
 *
 * Like the interpreter, this prefers the in-browser LLM but degrades to a
 * deterministic summary so Q&A still works when the model is unloaded. Never
 * throws.
 */

import { cleanLlmText } from "../video-template/text-clean";
import { completeDirectorPrompt } from "./director-runtime";
import type { PdfRagIndex } from "../video-template/pdf-rag";
import { matchHelpFacts } from "../help/knowledge";
import { readDeckSpec } from "./ops";
import { withDirectorLanguage } from "./reply-language";
import type { DeckSpecExt } from "../editor/extensions";
import type { InterpretTurn } from "./interpreter";

const MAX_REPLY_CHARS = 700;

export interface AnswerOptions {
	message: string;
	/** Last couple of turns for light context. */
	history?: InterpretTurn[];
	/** Optional PDF grounding for "what does the doc say…" questions. */
	rag?: PdfRagIndex | null;
	signal?: AbortSignal;
}

/** Produce a conversational reply to a question / feedback request. */
export async function answerQuestion(opts: AnswerOptions): Promise<string> {
	const fact = matchHelpFacts(opts.message)[0];
	if (fact) return clamp(fact.answer);

	const spec = readDeckSpec();

	try {
		const reply = await answerWithLlm(spec, opts);
		const clean = cleanLlmText(reply);
		if (clean) return clamp(clean);
	} catch (err) {
		console.warn("[ai-director] answer LLM failed:", err);
	}

	return clamp(deterministicAnswer(spec, opts.message));
}

// ─── LLM path ─────────────────────────────────────────────────────────────────

async function answerWithLlm(
	spec: DeckSpecExt | null,
	opts: AnswerOptions,
): Promise<string> {
	const grounding = opts.rag && opts.rag.size > 0 ? opts.rag.retrieve(opts.message, 700) : "";
	const deckText = spec ? describeDeckForPrompt(spec) : "No video has been built yet.";
	const history = (opts.history ?? [])
		.slice(-2)
		.map((t) => `${t.role === "user" ? "User" : "You"}: ${t.content}`)
		.join("\n");

	const prompt = [
		"CURRENT VIDEO:",
		deckText,
		"",
		grounding ? `REFERENCE (from the source document):\n${grounding}\n` : "",
		history ? `RECENT:\n${history}\n` : "",
		`USER: ${opts.message}`,
		"",
		"Answer the user's question or give the feedback they asked for, based on the",
		"current video above. Be concise (1-3 sentences). When you suggest changes,",
		"phrase them as commands they can give you next (e.g. 'change slide 2 heading",
		"to …'). Plain text only — no markdown, no lists, no preamble.",
	]
		.filter(Boolean)
		.join("\n");

	return completeDirectorPrompt({
		prompt,
		maxTokens: 220,
		temperature: 0.4,
		systemPrompt: withDirectorLanguage(SYSTEM_PROMPT),
		signal: opts.signal,
	});
}

const SYSTEM_PROMPT =
	"You are a friendly, concise video editing assistant. You help the user reason " +
	"about and improve a slide-based video. Answer questions and give actionable " +
	"feedback in plain conversational text.";

function describeDeckForPrompt(spec: DeckSpecExt): string {
	const lines = spec.slides.map(
		(s) =>
			`#${s.index} [${s.kind}] heading="${clampField(s.heading)}" body="${clampField(s.body)}"`,
	);
	return [
		`Topic: ${spec.topic || "(untitled)"} · Theme: ${spec.themeId} · ${spec.slides.length} slides · ~${Math.round(
			totalDuration(spec),
		)}s`,
		...lines,
	].join("\n");
}

// ─── Deterministic fallback ───────────────────────────────────────────────────

function deterministicAnswer(spec: DeckSpecExt | null, message: string): string {
	if (!spec || spec.slides.length === 0) {
		return "There's no video yet. Tell me what it should be about and I'll build the first draft.";
	}
	const m = message.toLowerCase();
	const count = spec.slides.length;
	const dur = Math.round(totalDuration(spec));

	// "how many slides"
	if (/how many|number of/.test(m) && /slide/.test(m)) {
		return `This video has ${count} slide${count === 1 ? "" : "s"}.`;
	}
	// "how long" / duration
	if (/(how long|duration|length|run ?time)/.test(m)) {
		return `The video runs about ${dur} second${dur === 1 ? "" : "s"} across ${count} slide${
			count === 1 ? "" : "s"
		}.`;
	}
	// "what's on slide N" / "slide N"
	const slideMatch = m.match(/slide\s*#?\s*(\d+)/);
	if (slideMatch) {
		const idx = Number.parseInt(slideMatch[1], 10) - 1;
		const s = spec.slides.find((x) => x.index === idx);
		if (s) {
			const body = s.body ? ` Body: "${clampField(s.body)}".` : "";
			return `Slide ${idx + 1} (${s.kind}) heading: "${clampField(s.heading)}".${body}`;
		}
		return `There's no slide ${idx + 1} — the deck has ${count} slide${count === 1 ? "" : "s"}.`;
	}

	// Feedback / suggestions / general
	if (/(feedback|suggest|recommend|improve|better|review|critique|thoughts?|opinion)/.test(m)) {
		const tips = buildSuggestions(spec);
		const base = `You have ${count} slide${count === 1 ? "" : "s"} (~${dur}s).`;
		return tips.length ? `${base} ${tips.join(" ")}` : `${base} It looks solid — tell me what you'd like to change.`;
	}

	// Default: summarize the deck.
	const headings = spec.slides
		.slice(0, 6)
		.map((s) => `${s.index + 1}) ${clampField(s.heading) || "(untitled)"}`)
		.join("; ");
	const more = count > 6 ? `; …and ${count - 6} more` : "";
	return `This ${dur}s video on "${spec.topic || "your topic"}" has ${count} slide${
		count === 1 ? "" : "s"
	}: ${headings}${more}.`;
}

/** A couple of deterministic, actionable critiques of the deck. */
function buildSuggestions(spec: DeckSpecExt): string[] {
	const tips: string[] = [];
	const noBody = spec.slides.filter((s) => s.kind === "content" && !s.body.trim());
	if (noBody.length) {
		tips.push(
			`Slide${noBody.length === 1 ? "" : "s"} ${noBody
				.map((s) => s.index + 1)
				.join(", ")} ${noBody.length === 1 ? "has" : "have"} no body text — add a supporting line.`,
		);
	}
	const longHeading = spec.slides.find((s) => s.heading.length > 60);
	if (longHeading) {
		tips.push(`Slide ${longHeading.index + 1}'s heading is long; consider shortening it.`);
	}
	const noSvg = spec.slides.filter((s) => s.kind === "content" && !s.svgClipId && !s.imageClipId);
	if (noSvg.length >= Math.ceil(spec.slides.length / 2)) {
		tips.push("Several slides have no visual — try \"add a graphic to slide N\" for variety.");
	}
	if (spec.slides.length < 3) {
		tips.push("It's quite short — adding a slide or two would give it more substance.");
	}
	return tips.slice(0, 2);
}

// ─── helpers ──────────────────────────────────────────────────────────────────

function totalDuration(spec: DeckSpecExt): number {
	return spec.slides.reduce((max, s) => Math.max(max, s.startTime + s.duration), 0);
}

function clampField(s: string | undefined, max = 80): string {
	const t = (s ?? "").replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max)}…` : t;
}

function clamp(s: string): string {
	const t = s.trim();
	return t.length > MAX_REPLY_CHARS ? `${t.slice(0, MAX_REPLY_CHARS)}…` : t;
}
