/**
 * video-template/deck-planner.ts — Turn source content into a slide deck.
 *
 * Two-stage generation (like presenton) with grog3Pro's anti-filler prompting:
 *   1. Outline: ask the LLM for N slide titles (fallback to preset structures).
 *   2. Per-slide copy: one plain-text LLM call per slide, grounded in PDF-RAG.
 *
 * Plain-text field-by-field generation (no JSON) keeps local models reliable —
 * the same approach as lib/social/meta-llm.ts. All LLM output is scrubbed with
 * cleanLlmText(). The whole thing degrades gracefully to source-text chunking
 * when the LLM is unavailable.
 */

import { acquireLlm, type LlmLease } from "../browser-ai/llm-session";
import { BrowserLLMEngine } from "../llm/engine";
import type { CompletionOptions } from "../llm/backends/types";
import type { PdfRagIndex } from "./pdf-rag";
import { cleanLlmText, cleanAndClamp, splitIntoChunks } from "./text-clean";
import type {
	IngestedContent,
	LayoutTemplate,
	PlannedSlide,
	VideoTemplateSettings,
} from "./types";

// Content layout rotations used when assigning templates deterministically.
const CONTENT_LAYOUTS_SVG: LayoutTemplate[] = [
	"text-left-svg-right",
	"svg-left-text-right",
	"svg-top-text-bottom",
];
const CONTENT_LAYOUTS_IMG: LayoutTemplate[] = [
	"image-top-text-bottom",
	"text-top-image-bottom",
];

// Deterministic outline fallbacks by slide count (ported from grog3Pro).
const PRESET_STRUCTURES: Record<number, string[]> = {
	3: ["Introduction", "Key Points", "Takeaways"],
	4: ["Introduction", "Why It Matters", "How It Works", "Takeaways"],
	5: ["Introduction", "Background", "Key Insight", "In Practice", "Takeaways"],
	6: ["Introduction", "The Problem", "The Approach", "Key Benefits", "Real Examples", "Takeaways"],
	7: ["Introduction", "Background", "The Problem", "The Approach", "Key Benefits", "Examples", "Takeaways"],
	8: ["Introduction", "Background", "The Problem", "Objectives", "The Approach", "Key Benefits", "Examples", "Takeaways"],
};

function presetStructure(n: number): string[] {
	if (PRESET_STRUCTURES[n]) return PRESET_STRUCTURES[n];
	const base = [
		"Introduction", "Background", "The Problem", "The Approach",
		"Key Benefits", "Examples", "Best Practices", "Takeaways",
	];
	if (n <= base.length) return base.slice(0, n);
	const out = [...base];
	while (out.length < n) out.push(`Key Point ${out.length - base.length + 1}`);
	return out;
}

function titleCase(s: string): string {
	return s
		.replace(/[*#_`]+/g, "")
		.trim()
		.replace(/\s+/g, " ")
		.replace(/\b\w/g, (c) => c.toUpperCase());
}

interface VerbosityProfile {
	sentences: string;
	maxChars: number;
	maxTokens: number;
}

function verbosityProfile(v: VideoTemplateSettings["verbosity"]): VerbosityProfile {
	switch (v) {
		case "concise":
			return { sentences: "1-2 short sentences", maxChars: 200, maxTokens: 140 };
		case "text-heavy":
			return { sentences: "3-4 sentences", maxChars: 420, maxTokens: 320 };
		default:
			return { sentences: "2-3 sentences", maxChars: 300, maxTokens: 220 };
	}
}

export interface PlanDeckOptions {
	content: IngestedContent;
	settings: VideoTemplateSettings;
	/** Built PDF-RAG index (size 0 when no PDF / RAG disabled). */
	rag?: PdfRagIndex | null;
	onProgress?: (fraction: number, message: string) => void;
}

/**
 * Plan a full slide deck (title + content + outro). Never throws — on LLM
 * failure it falls back to deterministic structure + source-text chunks.
 */
export async function planDeck(opts: PlanDeckOptions): Promise<PlannedSlide[]> {
	// Hold the writing model for the whole plan so a stage in the middle does
	// not find it swapped out; the planner has deterministic fallbacks without it.
	let lease: LlmLease | null = null;
	try {
		lease = await acquireLlm({ task: "contentWriting", reason: "deck planner" });
	} catch {
		/* non-critical — planner has deterministic fallbacks */
	}
	try {
		return await planDeckWith(opts, lease);
	} finally {
		lease?.release();
	}
}

/** What the planner asks: the lease (this device's model or the account's own key). */
type Asker = { complete(prompt: string, options?: CompletionOptions): Promise<string> };

async function planDeckWith(opts: PlanDeckOptions, lease: LlmLease | null): Promise<PlannedSlide[]> {
	const llmReady = lease !== null;
	const { content, settings, rag, onProgress } = opts;
	const topic = content.topic || "Untitled";
	const nContent = Math.max(1, Math.min(20, settings.slideCount));
	const profile = verbosityProfile(settings.verbosity);

	const engine: Asker = lease ?? BrowserLLMEngine.getInstance();

	// Combined source context (clamped) for non-RAG grounding.
	const sourceContext = [content.pdfText ?? "", ...content.textBlocks]
		.filter(Boolean)
		.join("\n\n")
		.slice(0, 6000);

	// ── Stage 1: outline ──────────────────────────────────────────────────
	onProgress?.(0.05, "Planning outline…");
	let titles: string[] = [];
	if (llmReady) {
		try {
			titles = await generateOutline(engine, topic, nContent, settings, sourceContext);
		} catch (err) {
			console.warn("[video-template] Outline generation failed; using preset:", err);
		}
	}
	if (titles.length < nContent) {
		const preset = presetStructure(nContent);
		for (const t of preset) {
			if (titles.length >= nContent) break;
			if (!titles.includes(t)) titles.push(t);
		}
	}
	titles = titles.slice(0, nContent);

	// Source-text chunks used as fallback body copy when the LLM is unavailable.
	const fallbackChunks = sourceContext ? splitIntoChunks(sourceContext, profile.maxChars) : [];

	// ── Stage 2: per-slide copy ───────────────────────────────────────────
	const slides: PlannedSlide[] = [];

	if (settings.includeTitleSlide) {
		const subtitle = llmReady
			? cleanAndClamp(await safeComplete(engine, titleSlidePrompt(topic, settings), 60), 90)
			: "";
		slides.push({
			kind: "title",
			heading: titleCase(topic),
			body: subtitle || "",
			narration: `${titleCase(topic)}.${subtitle ? ` ${subtitle}.` : ""}`,
		});
	}

	for (let i = 0; i < titles.length; i++) {
		const heading = titleCase(titles[i]);
		onProgress?.(0.1 + (i / titles.length) * 0.6, `Writing slide ${i + 1}/${titles.length}: ${heading}`);

		let body = "";
		if (llmReady) {
			const ref = rag && rag.size > 0 ? rag.retrieve(`${topic} ${heading}`) : "";
			body = cleanAndClamp(
				await safeComplete(engine, contentSlidePrompt(topic, heading, settings, profile, ref), profile.maxTokens),
				profile.maxChars,
			);
		}
		if (!body) {
			body = fallbackChunks[i % Math.max(1, fallbackChunks.length)] || heading;
			body = cleanAndClamp(body, profile.maxChars);
		}

		slides.push({
			kind: "content",
			heading,
			body,
			narration: body || heading,
		});
	}

	if (settings.includeOutroSlide) {
		slides.push({
			kind: "outro",
			heading: "Thanks for Watching",
			body: "",
			narration: "Thanks for watching.",
		});
	}

	// ── Assign images round-robin to content slides ───────────────────────
	if (content.images.length > 0) {
		const contentSlides = slides.filter((s) => s.kind === "content");
		for (let i = 0; i < contentSlides.length; i++) {
			contentSlides[i].imageUrl = content.images[i % content.images.length].url;
		}
		// Title slide gets the first image too, if available.
		const title = slides.find((s) => s.kind === "title");
		if (title && !title.imageUrl) title.imageUrl = content.images[0].url;
	}

	// ── Assign layout templates (+ optional SVG concepts) per slide ───────
	await assignLayouts(slides, settings, rag, engine, llmReady);

	onProgress?.(0.7, "Deck planned");
	return slides;
}

/**
 * Assign a {@link LayoutTemplate} to every slide and, when SVG graphics are
 * enabled, a short `svgConcept` describing an illustration. Deterministic when
 * the LLM is unavailable. Never throws.
 */
async function assignLayouts(
	slides: PlannedSlide[],
	settings: VideoTemplateSettings,
	rag: PdfRagIndex | null | undefined,
	engine: Asker,
	llmReady: boolean,
): Promise<void> {
	const svgOn = !!settings.svgGraphicsEnabled;
	const titleOnly = settings.svgPlacement === "title-only";

	let imgIdx = 0;
	let svgIdx = 0;
	for (let i = 0; i < slides.length; i++) {
		const s = slides[i];
		if (s.kind === "title") {
			s.layout = "title";
			if (svgOn) s.svgConcept = await conceptFor(s, settings, rag, engine, llmReady);
			continue;
		}
		if (s.kind === "outro") {
			s.layout = "outro";
			continue;
		}

		const hasImage = !!s.imageUrl;
		const wantSvg = svgOn && !titleOnly;

		if (wantSvg) {
			s.svgConcept = await conceptFor(s, settings, rag, engine, llmReady);
			s.layout = hasImage
				? CONTENT_LAYOUTS_IMG[imgIdx++ % CONTENT_LAYOUTS_IMG.length]
				: CONTENT_LAYOUTS_SVG[svgIdx++ % CONTENT_LAYOUTS_SVG.length];
		} else if (hasImage) {
			s.layout = CONTENT_LAYOUTS_IMG[imgIdx++ % CONTENT_LAYOUTS_IMG.length];
		} else {
			s.layout = "centered";
		}
	}
}

/** Produce a one-line illustration concept for a slide. */
async function conceptFor(
	slide: PlannedSlide,
	settings: VideoTemplateSettings,
	rag: PdfRagIndex | null | undefined,
	engine: Asker,
	llmReady: boolean,
): Promise<string> {
	const fallback = `${slide.heading} icon`.toLowerCase();
	if (!llmReady) return fallback;
	try {
		const ref = rag && rag.size > 0 ? rag.retrieve(slide.heading) : "";
		const refBlock = ref
			? `Stay consistent with this material: """${ref.slice(0, 400)}"""\n`
			: "";
		const out = await engine.complete(
			`${refBlock}Describe ONE simple ${settings.svgStyle || "flat"} illustration that visually represents ` +
				`the slide "${slide.heading}" in a video about "${settings.tone}" topic. ` +
				`Reply with a short noun phrase (max 8 words), no punctuation, no commentary.`,
			{ maxTokens: 40, temperature: 0.6 },
		);
		const cleaned = cleanAndClamp(cleanLlmText(out || ""), 80);
		return cleaned || fallback;
	} catch {
		return fallback;
	}
}

// ─── Prompts ─────────────────────────────────────────────────────────────────

async function generateOutline(
	engine: Asker,
	topic: string,
	n: number,
	settings: VideoTemplateSettings,
	sourceContext: string,
): Promise<string[]> {
	const ctx = sourceContext
		? `Use this source material as the basis:\n"""${sourceContext.slice(0, 2000)}"""\n\n`
		: "";
	const prompt =
		`${ctx}You are planning a ${settings.tone.replace("_", " ")} ${settings.language} video about "${topic}".\n` +
		`Write exactly ${n} short slide titles (3 to 6 words each).\n` +
		`Rules: one title per line, no numbering, no punctuation at the end, no extra commentary.`;
	const out = await engine.complete(prompt, { maxTokens: 200, temperature: 0.5 });
	return (out || "")
		.split("\n")
		.map((l) => cleanLlmText(l))
		.map((l) => l.replace(/^[\d.)\-\s]+/, "").trim())
		.filter((l) => l.length >= 2 && l.length <= 80);
}

function titleSlidePrompt(topic: string, settings: VideoTemplateSettings): string {
	return (
		`Write a single short ${settings.language} subtitle line (max 8 words) for the opening slide ` +
		`of a ${settings.tone.replace("_", " ")} video about "${topic}". ` +
		`Reply with ONLY the line, no quotes, no extra words.`
	);
}

function contentSlidePrompt(
	topic: string,
	heading: string,
	settings: VideoTemplateSettings,
	profile: VerbosityProfile,
	ref: string,
): string {
	const refBlock = ref
		? `You have reference material. Stay close to its concepts and terminology; do not mention the source.\n` +
		  `REFERENCE:\n"""${ref}"""\n\n`
		: "";
	return (
		`${refBlock}You are a ${settings.tone.replace("_", " ")} narrator writing ${settings.language} copy ` +
		`for the slide titled "${heading}" in a video about "${topic}".\n\n` +
		`STRICT RULES:\n` +
		`- Do NOT start with phrases like "Sure", "Certainly", "Here is", "In this slide".\n` +
		`- Do NOT explain what you are doing or add meta-comments.\n` +
		`- Do NOT use bullet points, lists, or headings.\n` +
		`- Write ${profile.sentences} of clear, engaging spoken-style prose.\n\n` +
		`Begin immediately with the content:`
	);
}

async function safeComplete(
	engine: Asker,
	prompt: string,
	maxTokens: number,
): Promise<string> {
	try {
		return await engine.complete(prompt, { maxTokens, temperature: 0.6 });
	} catch (err) {
		console.warn("[video-template] LLM completion failed:", err);
		return "";
	}
}
