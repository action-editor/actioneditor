/**
 * ai-director/interpreter.ts — Turn a chat message into a validated list of
 * {@link EditOp}s for the AI video director.
 *
 * The first attempt is the storyboard's `Patch` schema, held by the decoder on
 * every tier (see storyboard-schema.ts): reorder, rewrite, remove, and add map
 * straight onto deck ops. Anything the patch cannot say (styles, themes, MCP
 * tools, pipeline settings) falls to the older pipe-delimited op grammar, which
 * we parse + hard-validate against the current deck, retrying up to twice with
 * an error hint. If the model is unavailable or never returns valid ops, a small
 * deterministic heuristic handles the most common commands; failing that we emit
 * a single `clarify` no-op so the chat asks a question rather than guessing.
 *
 * Never throws.
 */

import { cleanLlmText } from "../video-template/text-clean";
import { completeDirectorPrompt, directorToolCatalogText } from "./director-runtime";
import { THEME_PRESETS } from "../video-template/themes";
import type { PdfRagIndex } from "../video-template/pdf-rag";
import {
	type CompactDeck,
	type EditOp,
	type EditOpName,
	EDIT_OP_NAMES,
	isHexColor,
} from "./ops";
import { coercePipelineSetting, describeAllowedPaths } from "./pipeline-settings-schema";
import { matchHelpFacts } from "../help/knowledge";
import { PATCH_SCHEMA, type Patch, validatePatch } from "./storyboard-schema";
import { completeStructuredWith } from "./structured";

const MAX_RETRIES = 2;
const VALID_THEME_IDS = THEME_PRESETS.map((t) => t.id);

export interface InterpretTurn {
	role: "user" | "assistant";
	content: string;
}

export interface InterpretOptions {
	message: string;
	deck: CompactDeck | null;
	/** Last couple of turns for light context. */
	history?: InterpretTurn[];
	/** Optional PDF grounding for "use the doc to…" requests. */
	rag?: PdfRagIndex | null;
	signal?: AbortSignal;
}

export interface InterpretResult {
	ops: EditOp[];
	/** Where the ops came from (telemetry / debugging). */
	source: "llm" | "heuristic" | "clarify";
}

// ─── Public entry ─────────────────────────────────────────────────────────────

/**
 * Interpret a chat message into ops. When there's no deck yet, the first
 * actionable message is treated as `create_from_source` (the session layer owns
 * the actual build).
 */
export async function interpretMessage(opts: InterpretOptions): Promise<InterpretResult> {
	const message = opts.message.trim();
	if (!message) return { ops: [{ op: "clarify", message: "What would you like to do?" }], source: "clarify" };

	// Product-help questions ("what's ripple delete?") — even before a deck exists,
	// and even when the wording contains an edit verb like "delete".
	if (matchHelpFacts(message).length > 0) {
		return { ops: [{ op: "answer", query: message }], source: "heuristic" };
	}

	// No deck yet → first turn builds from source.
	if (!opts.deck || opts.deck.slideCount === 0) {
		return { ops: [{ op: "create_from_source", topic: message }], source: "heuristic" };
	}

	// Questions / feedback requests are answered conversationally (no edit). The
	// session layer turns this into a spoken/written reply via answer.ts.
	if (classifyIntent(message) === "ask") {
		return { ops: [{ op: "answer", query: message }], source: "heuristic" };
	}

	if (patchCanSay(message)) {
		try {
			const patched = await interpretWithPatch(opts);
			if (patched.length > 0) return { ops: patched, source: "llm" };
		} catch (err) {
			console.warn("[ai-director] patch interpret failed:", err);
		}
	}
	try {
		const llm = await interpretWithLlm(opts);
		if (llm.length > 0) return { ops: llm, source: "llm" };
	} catch (err) {
		console.warn("[ai-director] interpret failed:", err);
	}

	// LLM unavailable or unhelpful → deterministic best-effort.
	const heuristic = heuristicInterpret(message, opts.deck);
	if (heuristic.length > 0) return { ops: heuristic, source: "heuristic" };

	return {
		ops: [
			{
				op: "clarify",
				message:
					"I couldn't turn that into an edit. Try e.g. \"change slide 2 heading to …\", \"make the background dark blue\", or \"reorder slides 3,1,2\".",
			},
		],
		source: "clarify",
	};
}

// ─── Intent classification (edit vs. ask) ─────────────────────────────────────

const EDIT_VERB_RE =
	/\b(change|set|make|add|remove|delete|reorder|move|swap|replace|generate|rename|update|insert|put|recolor|restyle|capitalize|shorten|lengthen|bold|italic|underline)\b/;
const QUESTION_START_RE =
	/^(what|how|why|which|who|whom|whose|when|where|is|are|am|do|does|did|should|would|could|can|will|tell me|explain|summari[sz]e|describe|give me)\b/;
const FEEDBACK_RE =
	/\b(feedback|suggest|suggestion|suggestions|recommend|recommendation|review|critique|thoughts?|opinion|rate|advice|advise|improve|better|good enough|look right|makes sense)\b/;

/**
 * Decide whether a message is a content edit ("change slide 2 …") or a
 * question / feedback request ("what's on slide 2?", "any suggestions?").
 * Edit verbs win over question phrasing ("can you change …" → edit), so only
 * messages that read as questions/feedback *without* an explicit edit verb are
 * routed to the conversational answer path.
 */
export function classifyIntent(message: string): "edit" | "ask" {
	const t = message.toLowerCase().trim();
	const hasEditVerb = EDIT_VERB_RE.test(t);
	const isQuestion = /\?\s*$/.test(t) || QUESTION_START_RE.test(t);
	const isFeedback = FEEDBACK_RE.test(t);
	if (hasEditVerb) return "edit";
	if (isQuestion || isFeedback) return "ask";
	return "edit";
}

// ─── Patch path ───────────────────────────────────────────────────────────────

const STYLE_WORDS =
	/\b(colou?r|font|theme|background|gradient|size|bold|italic|underline|svg|icon|illustration|character|avatar|setting|default|future|pipeline|tool)\b/i;

/** A request about order, words, or which slides exist. Styles and settings use the op grammar. */
export function patchCanSay(message: string): boolean {
	return !STYLE_WORDS.test(message);
}

const PATCH_SYSTEM =
	"You edit a slide deck from the user's words. Reply with JSON only: a list of small, typed changes. Change only what they asked.";

/** The deck as the patch prompt shows it, 1-based like the storyboard card. */
export function buildPatchDeckPrompt(deck: CompactDeck, message: string): string {
	const rows = deck.slides.map((s) => `${s.i + 1}. [${s.kind}] "${s.heading}" — ${s.body}`).join("\n");
	return `DECK (${deck.slideCount} slides):
${rows}

USER: ${message}

Ops: reorder (index, to), rewrite (index, title, lines), remove (index), add (index to insert before or omit to append, title, lines). Slide numbers are 1-based as shown, in every op: an op does not renumber the slides for the next one.
Reply with JSON only: {"ops":[{"op":"rewrite","index":2,"title":"...","lines":["..."]}]}`;
}

/** Patch steps as deck ops. Steps the deck cannot take (formats, media, length) are left out. */
export function opsFromPatch(patch: Patch, deck: CompactDeck): EditOp[] {
	const max = deck.slideCount - 1;
	const inRange = (i: number | undefined): i is number => i != null && i - 1 >= 0 && i - 1 <= max;
	const ops: EditOp[] = [];
	for (const step of patch.ops) {
		switch (step.op) {
			case "reorder":
				if (inRange(step.index) && inRange(step.to)) ops.push({ op: "move_slide", index: step.index - 1, to: step.to - 1 });
				break;
			case "rewrite":
				if (inRange(step.index) && (step.title || step.lines?.length)) {
					ops.push({
						op: "edit_slide_text",
						index: step.index - 1,
						...(step.title ? { heading: step.title } : {}),
						...(step.lines?.length ? { body: step.lines.join("\n") } : {}),
					});
				}
				break;
			case "remove":
				if (inRange(step.index)) ops.push({ op: "remove_slide", index: step.index - 1 });
				break;
			case "add":
				ops.push({
					op: "add_slide",
					...(inRange(step.index) ? { at: step.index - 1 } : {}),
					...(step.title ? { heading: step.title } : {}),
					...(step.lines?.length ? { body: step.lines.join("\n") } : {}),
					...(step.spoken ? { narration: step.spoken } : {}),
				});
				break;
			default:
				break;
		}
	}
	return ops;
}

async function interpretWithPatch(opts: InterpretOptions): Promise<EditOp[]> {
	const deck = opts.deck!;
	const patch = await completeStructuredWith(
		(step) => completeDirectorPrompt({ ...step, signal: opts.signal }),
		{
			prompt: buildPatchDeckPrompt(deck, opts.message),
			systemPrompt: PATCH_SYSTEM,
			maxTokens: 400,
			temperature: 0.2,
			schema: PATCH_SCHEMA,
			validate: validatePatch,
		},
	);
	return opsFromPatch(patch, deck);
}

// ─── LLM path ─────────────────────────────────────────────────────────────────

async function interpretWithLlm(opts: InterpretOptions): Promise<EditOp[]> {
	const grounding =
		opts.rag && opts.rag.size > 0 ? opts.rag.retrieve(opts.message, 700) : "";
	const catalog = await directorToolCatalogText();
	const systemPrompt = catalog
		? `${SYSTEM_PROMPT}\nYou may also call this account's MCP tools. To learn fields: mcp_tool | tool=NAME | args={"__schema":true}\n${catalog}`
		: SYSTEM_PROMPT;

	let errorHint = "";
	for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
		if (opts.signal?.aborted) return [];
		try {
			const prompt = buildPrompt(opts, grounding, errorHint);
			const raw = await completeDirectorPrompt({
				prompt,
				maxTokens: 320,
				temperature: attempt === 0 ? 0.2 : 0.1,
				systemPrompt,
				signal: opts.signal,
			});
			const { ops, errors } = parseAndValidate(raw, opts.deck!);
			if (ops.length > 0) return ops;
			errorHint = errors[0] || "No valid op lines were found. Output at least one op line.";
		} catch (err) {
			console.warn(`[ai-director] interpret attempt ${attempt + 1} failed:`, err);
			errorHint = "Output only op lines in the exact format.";
		}
	}
	return [];
}

const SYSTEM_PROMPT =
	"You are a precise command interpreter for a video slide editor. You translate a " +
	"user's request into editor operations. Output ONLY operation lines, nothing else.";

function buildPrompt(opts: InterpretOptions, grounding: string, errorHint: string): string {
	const deck = opts.deck!;
	const deckLines = deck.slides
		.map((s) => `#${s.i} [${s.kind}] heading="${s.heading}" body="${s.body}"`)
		.join("\n");
	const history = (opts.history ?? [])
		.slice(-2)
		.map((t) => `${t.role === "user" ? "User" : "You"}: ${t.content}`)
		.join("\n");

	return [
		`DECK (topic="${deck.topic}", theme="${deck.themeId}", ${deck.slideCount} slides):`,
		deckLines,
		"",
		grounding ? `REFERENCE (from the source document):\n${grounding}\n` : "",
		history ? `RECENT:\n${history}\n` : "",
		`USER REQUEST: ${opts.message}`,
		"",
		"Reply with one operation per line using EXACTLY this pipe format (no JSON, no prose):",
		"  edit_slide_text | index=<n> | heading=<text> | body=<text>",
		"  set_text_style | index=<n> | target=<heading|body|both> | color=#rrggbb | size=<px>",
		"  add_slide | at=<n> | heading=<text> | body=<text>",
		"  remove_slide | index=<n>",
		"  move_slide | index=<n> | to=<n>",
		"  reorder_slides | order=<comma,separated,indices>",
		`  set_theme | themeId=<one of: ${VALID_THEME_IDS.join(", ")}>`,
		"  set_background | color=#rrggbb",
		"  set_background | gradient=#rrggbb,#rrggbb",
		"  generate_svg | index=<n> | concept=<short phrase>",
		"  add_character | kind=<avatar|talking-object> | subject=<noun> | position=<corner|side|center|full>",
		"  set_pipeline_setting | path=<dotpath> | value=<scalar>",
		"  mcp_tool | tool=<tool_name> | args=<json object>",
		"  answer | query=<restate the user's question if they're asking, not editing>",
		"  clarify | message=<a short question>",
		"",
		"Use set_pipeline_setting ONLY when the user wants to change defaults for FUTURE clips",
		'(e.g. "use 8 slides for all future videos", "make new clips professional"). Allowed paths:',
		`  ${describeAllowedPaths()}`,
		"If the user is asking a question or wants feedback rather than an edit, emit a single answer op.",
		"If the edit is missing which slide, which text, or what to change, emit a single clarify and nothing else.",
		"Rules: indices are 0-based as shown above, in every line: a line does not renumber the slides for the next one. Only emit ops needed for the request.",
		"Never put a | character inside a value. Omit fields you aren't changing.",
		errorHint ? `Your previous reply was rejected: ${errorHint}` : "",
		"OPERATIONS:",
	]
		.filter(Boolean)
		.join("\n");
}

// ─── Parsing + validation ─────────────────────────────────────────────────────

interface ParseOut {
	ops: EditOp[];
	errors: string[];
}

export function parseAndValidate(raw: string, deck: CompactDeck): ParseOut {
	const ops: EditOp[] = [];
	const errors: string[] = [];
	const maxIndex = deck.slideCount - 1;

	const text = raw.replace(/```[a-z]*\n?/gi, "").replace(/```/g, "");
	for (const lineRaw of text.split(/\r?\n/)) {
		const line = lineRaw.trim();
		if (!line || !line.includes("|")) {
			// Allow a bare op with no args (e.g. "clarify").
			if (!EDIT_OP_NAMES.includes(line as EditOpName)) continue;
		}
		const parts = line.split("|").map((p) => p.trim()).filter(Boolean);
		if (parts.length === 0) continue;
		const name = parts[0].toLowerCase().replace(/[^a-z_]/g, "") as EditOpName;
		if (!EDIT_OP_NAMES.includes(name)) continue;
		const args = parseArgs(parts.slice(1));

		const built = buildOp(name, args, maxIndex, errors);
		if (built) ops.push(built);
	}
	return { ops, errors };
}

function parseArgs(parts: string[]): Record<string, string> {
	const args: Record<string, string> = {};
	for (const p of parts) {
		const eq = p.indexOf("=");
		if (eq <= 0) continue;
		const key = p.slice(0, eq).trim().toLowerCase();
		const val = p.slice(eq + 1).trim();
		args[key] = val;
	}
	return args;
}

function num(v: string | undefined): number | undefined {
	if (v == null) return undefined;
	const n = Number.parseInt(v.replace(/[^\d-]/g, ""), 10);
	return Number.isFinite(n) ? n : undefined;
}

function inRange(i: number | undefined, max: number): i is number {
	return typeof i === "number" && i >= 0 && i <= max;
}

function buildOp(
	name: EditOpName,
	args: Record<string, string>,
	maxIndex: number,
	errors: string[],
): EditOp | null {
	switch (name) {
		case "edit_slide_text": {
			const index = num(args.index);
			if (!inRange(index, maxIndex)) {
				errors.push(`edit_slide_text index out of range (0-${maxIndex}).`);
				return null;
			}
			const heading = args.heading != null ? cleanLlmText(args.heading) : undefined;
			const body = args.body != null ? cleanLlmText(args.body) : undefined;
			if (heading == null && body == null) return null;
			return { op: "edit_slide_text", index, heading, body };
		}
		case "set_text_style": {
			const index = num(args.index);
			if (!inRange(index, maxIndex)) return null;
			const color = isHexColor(args.color) ? args.color : undefined;
			const size = num(args.size);
			const target = (["heading", "body", "both"].includes(args.target) ? args.target : "both") as
				| "heading"
				| "body"
				| "both";
			if (!color && !size && !args.font) return null;
			return { op: "set_text_style", index, target, color, font: args.font, size };
		}
		case "add_slide": {
			const at = num(args.at);
			return {
				op: "add_slide",
				at,
				heading: args.heading != null ? cleanLlmText(args.heading) : undefined,
				body: args.body != null ? cleanLlmText(args.body) : undefined,
				narration: args.narration != null ? cleanLlmText(args.narration) : undefined,
			};
		}
		case "remove_slide": {
			const index = num(args.index);
			if (!inRange(index, maxIndex)) return null;
			return { op: "remove_slide", index };
		}
		case "move_slide": {
			const index = num(args.index);
			const to = num(args.to);
			if (!inRange(index, maxIndex) || to == null) return null;
			return { op: "move_slide", index, to };
		}
		case "reorder_slides": {
			const order = (args.order ?? "")
				.split(",")
				.map((s) => num(s))
				.filter((n): n is number => inRange(n, maxIndex));
			if (order.length === 0) return null;
			return { op: "reorder_slides", order };
		}
		case "set_theme": {
			const themeId = (args.themeid ?? args.theme ?? "").trim();
			if (!VALID_THEME_IDS.includes(themeId)) {
				errors.push(`set_theme themeId must be one of: ${VALID_THEME_IDS.join(", ")}.`);
				return null;
			}
			return { op: "set_theme", themeId };
		}
		case "set_background": {
			if (args.gradient) {
				const [a, b] = args.gradient.split(",").map((s) => s.trim());
				if (isHexColor(a) && isHexColor(b)) return { op: "set_background", gradient: [a, b] };
				errors.push("set_background gradient needs two hex colors like #112233,#445566.");
				return null;
			}
			if (isHexColor(args.color)) return { op: "set_background", color: args.color };
			errors.push("set_background needs a hex color like #112233.");
			return null;
		}
		case "generate_svg": {
			const index = num(args.index);
			if (!inRange(index, maxIndex)) return null;
			const concept = cleanLlmText(args.concept ?? "");
			if (!concept) return null;
			return { op: "generate_svg", index, concept };
		}
		case "add_character": {
			const kind = args.kind === "avatar" ? "avatar" : "talking-object";
			const position = (["corner", "side", "center", "full"].includes(args.position)
				? args.position
				: undefined) as "corner" | "side" | "center" | "full" | undefined;
			return {
				op: "add_character",
				kind,
				subject: args.subject ? cleanLlmText(args.subject) : undefined,
				position,
				voiceId: args.voiceid || args.voice,
			};
		}
		case "set_pipeline_setting": {
			const path = (args.path ?? "").trim();
			const coerced = coercePipelineSetting(path, args.value ?? "");
			if (!coerced.ok) {
				errors.push(coerced.error);
				return null;
			}
			return { op: "set_pipeline_setting", path: coerced.path, value: coerced.value };
		}
		case "mcp_tool": {
			const tool = (args.tool ?? args.name ?? "").trim();
			if (!tool) {
				errors.push("mcp_tool needs a tool= name.");
				return null;
			}
			let parsedArgs: Record<string, unknown> = {};
			if (args.args) {
				try {
					parsedArgs = JSON.parse(args.args) as Record<string, unknown>;
				} catch {
					errors.push("mcp_tool args= must be valid JSON.");
					return null;
				}
			}
			return { op: "mcp_tool", tool, args: parsedArgs };
		}
		case "answer":
			return { op: "answer", query: cleanLlmText(args.query ?? args.message ?? "") };
		case "clarify":
			return { op: "clarify", message: cleanLlmText(args.message ?? "Could you clarify that?") };
		default:
			return null;
	}
}

// ─── Deterministic fallback ───────────────────────────────────────────────────

/**
 * Handle the most common commands without the LLM so the feature still works
 * when the model is unloaded or fails. Intentionally conservative.
 */
export function heuristicInterpret(message: string, deck: CompactDeck): EditOp[] {
	const m = message.toLowerCase();
	const slideIdx = matchSlideIndex(m, deck);

	// Pipeline-default changes (affect FUTURE clips) take precedence when the
	// user explicitly scopes the request to future/all clips.
	if (FUTURE_SCOPE_RE.test(m)) {
		const ps = heuristicPipelineSetting(m);
		if (ps) return [ps];
	}

	// background / theme color
	const hex = m.match(/#([0-9a-f]{6})/i)?.[0];
	const colorWord = matchColorWord(m);
	if (/\b(background|bg|backdrop)\b/.test(m)) {
		if (hex) return [{ op: "set_background", color: hex }];
		if (colorWord) return [{ op: "set_background", color: colorWord }];
	}
	for (const id of VALID_THEME_IDS) {
		if (m.includes(id.replace(/-/g, " ")) || m.includes(id)) {
			if (/\btheme\b/.test(m)) return [{ op: "set_theme", themeId: id }];
		}
	}

	// remove slide
	if (slideIdx != null && /\b(remove|delete|drop)\b/.test(m)) {
		return [{ op: "remove_slide", index: slideIdx }];
	}

	// edit heading/body text: "change slide 2 heading to X"
	if (slideIdx != null) {
		const headingMatch = message.match(/heading\s*(?:to|:)\s*(.+)$/i);
		const bodyMatch = message.match(/(?:body|text)\s*(?:to|:)\s*(.+)$/i);
		if (headingMatch) return [{ op: "edit_slide_text", index: slideIdx, heading: cleanLlmText(headingMatch[1]) }];
		if (bodyMatch) return [{ op: "edit_slide_text", index: slideIdx, body: cleanLlmText(bodyMatch[1]) }];
	}

	// reorder: "reorder slides 3,1,2"
	const reorder = m.match(/reorder[^0-9]*([0-9,\s]+)/);
	if (reorder) {
		const order = reorder[1]
			.split(/[,\s]+/)
			.map((s) => Number.parseInt(s, 10))
			.filter((n) => Number.isFinite(n))
			// Accept 1-based human input, normalize to 0-based.
			.map((n) => n - 1)
			.filter((n) => n >= 0 && n < deck.slideCount);
		if (order.length > 0) return [{ op: "reorder_slides", order }];
	}

	// add character: "add a talking coin", "add an avatar"
	if (/\b(add|make|create)\b/.test(m) && /\b(avatar|presenter|character|talking|mascot)\b/.test(m)) {
		if (m.includes("avatar")) return [{ op: "add_character", kind: "avatar" }];
		const subj = m.match(/talking\s+([a-z]+)/)?.[1];
		return [{ op: "add_character", kind: "talking-object", subject: subj }];
	}

	return [];
}

const FUTURE_SCOPE_RE =
	/\b(all\s+(future|upcoming|new)\s+(clips?|videos?)|future\s+(clips?|videos?)|going forward|from now on|by default|every\s+(clip|video)|all\s+(clips?|videos?))\b/;

/** Map a future-scoped request to a single pipeline-setting op (best effort). */
function heuristicPipelineSetting(m: string): EditOp | null {
	const mk = (path: string, raw: unknown): EditOp | null => {
		const c = coercePipelineSetting(path, raw);
		return c.ok ? { op: "set_pipeline_setting", path: c.path, value: c.value } : null;
	};

	const sc = m.match(/(\d+)\s*slides?/);
	if (sc) return mk("videoTemplate.slideCount", sc[1]);

	const ar = m.match(/\b(9:16|1:1|16:9|4:5)\b/);
	if (ar) return mk("videoTemplate.aspectRatio", ar[1]);

	if (/\bnarration\b/.test(m)) {
		if (/\b(no|disable|without|turn off|remove)\b/.test(m)) return mk("videoTemplate.narrationEnabled", false);
		if (/\b(enable|with|turn on|add)\b/.test(m)) return mk("videoTemplate.narrationEnabled", true);
	}
	if (/\b(caption|captions|subtitle|subtitles)\b/.test(m)) {
		if (/\b(no|disable|without|turn off|remove)\b/.test(m)) return mk("videoTemplate.captionsEnabled", false);
		if (/\b(enable|with|turn on|add)\b/.test(m)) return mk("videoTemplate.captionsEnabled", true);
	}
	for (const tone of ["casual", "professional", "funny", "educational"]) {
		if (m.includes(tone)) return mk("videoTemplate.tone", tone);
	}
	return null;
}

const COLOR_WORDS: Record<string, string> = {
	black: "#0a0a0a",
	white: "#f5f5f5",
	red: "#dc2626",
	orange: "#ea580c",
	yellow: "#eab308",
	green: "#16a34a",
	blue: "#2563eb",
	"dark blue": "#1e3a8a",
	navy: "#172554",
	purple: "#7c3aed",
	pink: "#db2777",
	teal: "#0d9488",
	gray: "#4b5563",
	grey: "#4b5563",
};

function matchColorWord(m: string): string | null {
	for (const [word, hex] of Object.entries(COLOR_WORDS)) {
		if (m.includes(word)) return hex;
	}
	return null;
}

function matchSlideIndex(m: string, deck: CompactDeck): number | null {
	// "slide 2" → human 1-based → 0-based index, clamped to deck size.
	const match = m.match(/slide\s*#?\s*(\d+)/);
	if (!match) return null;
	const human = Number.parseInt(match[1], 10);
	if (!Number.isFinite(human)) return null;
	const idx = human - 1;
	return idx >= 0 && idx < deck.slideCount ? idx : null;
}
