/**
 * Can a 3B-class model cut a video with two tools? Five briefs, each given to
 * a model that has only findCards and makeSequence, in the plan's shape
 * (Track D, "Shaped for small models"): it searches, reads the numbered
 * answer, and picks refs ("3" a card, "B" a clip); code resolves the times.
 *
 * Each turn is one schema-constrained JSON reply, {"tool": …, "args": …},
 * through lib/ai-director/structured.ts completeStructuredWith (parse,
 * validate, one retry with the reason), as the director's constrained turn
 * does. What is checked: every reply parses into a call of a known tool;
 * makeSequence picks only refs the last answer showed; and the cut list is
 * not empty, runs no longer than the brief (20% slack: the first span is
 * kept whole) and every span lies inside its file.
 *
 * Two modes. `free`: either tool at every turn, with every argument. `guided`:
 * the code holds the order (search first) and the card kinds filter is left
 * out, as the plan's "pick, don't compute" has it. With Llama 3.2 3B
 * (2026-11-16, two runs) free gave 0 of 5 and guided 5 of 5: free opened with
 * makeSequence on invented refs every time, and filtered speech away with
 * cardKinds "text".
 *
 * The model is reached through `Ask`: a scripted stand-in for the unit test,
 * or llama-server's OpenAI-compatible endpoint with the body the box sends
 * (workers/ai-image-video/src/llm-runtime.mjs: json_schema response_format named
 * "out", thinking off), which a local llama-server serves the catalog's GGUF
 * with. Nothing here starts a model.
 */

import { completeStructuredWith, StructuredOutputError } from "../../lib/ai-director/structured";
import { CARD_KINDS } from "../../lib/linking/registry";
import { type CardsAnswer, type CutList, findCards, makeSequence, type SourceStore, type StoreScope } from "../../lib/source/store/store";

export interface ChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

export interface ToolSpec {
	name: "findCards" | "makeSequence";
	description: string;
	parameters: Record<string, unknown>;
}

export interface AskOptions {
	/** JSON Schema the reply must follow (the decoder enforces it where it can). */
	schema?: Record<string, unknown>;
	maxTokens?: number;
	temperature?: number;
}

/** One reply of `model` to `messages`, as text. */
export type Ask = (model: string, messages: readonly ChatMessage[], tools: readonly ToolSpec[], opts?: AskOptions) => Promise<string>;

export interface Brief {
	id: string;
	text: string;
	/** The longest the cut may run, seconds. */
	maxSec: number;
	/** What the scripted stand-in searches for (a real model writes its own). */
	words: string;
}

/** Briefs for the synthetic files (podcast talks about a brand's first customers, its price and its growth). */
export const BRIEFS: readonly Brief[] = [
	{ id: "pricing", text: "A 30-second cut about putting the price on the page, using the strongest claim and one reaction.", maxSec: 30, words: "price on the page" },
	{ id: "first-customers", text: "A 45-second cut on how the first customers were found: the question, then the answer.", maxSec: 45, words: "first hundred customers waiting list" },
	{ id: "hardest-month", text: "A 20-second cut of the hardest month story.", maxSec: 20, words: "hardest month" },
	{ id: "short-videos", text: "A 60-second cut about short videos driving growth, with one supporting line from another moment.", maxSec: 60, words: "short videos growth" },
	{ id: "ten-customers", text: "A 30-second cut where the founder says to talk to ten customers every week, ending on a strong line.", maxSec: 30, words: "talk to ten customers every week" },
];

const FIND_ARGS = {
	type: "object",
	properties: {
		words: { type: "string" },
		count: { type: "integer", minimum: 1, maximum: 20 },
		as: { type: "string", enum: ["cards", "clips"] },
		cardKinds: { type: "array", items: { type: "string", enum: [...CARD_KINDS] } },
	},
	required: ["words"],
	additionalProperties: false,
} as const;

const SEQUENCE_ARGS = {
	type: "object",
	properties: {
		picks: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 8 },
		order: { type: "string", enum: ["given", "time"] },
		maxSec: { type: "number" },
	},
	required: ["picks"],
	additionalProperties: false,
} as const;

export const TOOLS: readonly ToolSpec[] = [
	{
		name: "findCards",
		description: 'Search the videos for moments. Returns numbered cards (1, 2, …) and, with as "clips", lettered clips (A, B, …) made of linked cards.',
		parameters: FIND_ARGS,
	},
	{ name: "makeSequence", description: "Make the cut from the last findCards answer: picks are its card numbers and clip letters, in play order.", parameters: SEQUENCE_ARGS },
];

const callSchema = (tool: ToolSpec["name"], args: Record<string, unknown>) => ({
	type: "object",
	properties: { tool: { type: "string", enum: [tool] }, args },
	required: ["tool", "args"],
	additionalProperties: false,
});

/** One reply: either tool with its arguments, the card kinds filter included. */
export const CALL_SCHEMA: Record<string, unknown> = Object.freeze({ anyOf: [callSchema("findCards", FIND_ARGS), callSchema("makeSequence", SEQUENCE_ARGS)] });

/**
 * Guided (the plan's "pick, don't compute"): the code holds the order, the
 * model fills in the arguments. Before any answer only findCards is allowed;
 * after one, either tool. The card kinds filter is left out: given it, the 3B
 * model read "text" (on-screen text) as what is said and filtered every
 * speech card away (2026-11-16). Picks stay free text, so a ref the model
 * was never shown is still caught.
 */
const FIND_ARGS_GUIDED = { ...FIND_ARGS, properties: { words: FIND_ARGS.properties.words, count: FIND_ARGS.properties.count, as: FIND_ARGS.properties.as } };
export const SEARCH_FIRST_SCHEMA: Record<string, unknown> = Object.freeze(callSchema("findCards", FIND_ARGS_GUIDED));
export const GUIDED_SCHEMA: Record<string, unknown> = Object.freeze({ anyOf: [callSchema("findCards", FIND_ARGS_GUIDED), callSchema("makeSequence", SEQUENCE_ARGS)] });

/** `free`: either tool at every turn, every argument (what a model with the two tools sees). `guided`: as above. */
export type Mode = "free" | "guided";

/** The arguments are described, not shown by example: the 3B model copied example values word for word. */
export const SYSTEM = [
	'You cut short videos from a person\'s own videos. Reply with one JSON object only: {"tool": "findCards" or "makeSequence", "args": {…}}.',
	'findCards searches the videos. Its args: "words", a few words someone says in the moment you want; "as": "clips" to also get ready-made clips; "count", how many cards to show.',
	"Its answer numbers the cards 1, 2, 3 and so on, and letters the clips A, B, C.",
	'makeSequence makes the cut. Its args: "picks", the card numbers and clip letters to use from the last findCards answer, in play order; "maxSec", the longest the cut may run.',
	"Always search first. Pick only numbers and letters the last answer showed.",
].join("\n");

export type ToolCall =
	| { tool: "findCards"; args: { words: string; count?: number; as?: "cards" | "clips"; cardKinds?: string[] } }
	| { tool: "makeSequence"; args: { picks: string[]; order?: "given" | "time"; maxSec?: number } };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A parsed reply as a call, or an Error saying what is wrong with it. */
export function parseCall(raw: unknown): ToolCall {
	if (!isObj(raw)) throw new Error("the reply must be a JSON object");
	const args = raw.args;
	if (!isObj(args)) throw new Error('"args" must be an object');
	if (raw.tool === "findCards") {
		if (typeof args.words !== "string" || !args.words.trim()) throw new Error('findCards needs "words"');
		const count = args.count === undefined ? undefined : Number(args.count);
		if (count !== undefined && !(Number.isInteger(count) && count >= 1 && count <= 20)) throw new Error('"count" must be a whole number from 1 to 20');
		if (args.as !== undefined && args.as !== "cards" && args.as !== "clips") throw new Error('"as" must be "cards" or "clips"');
		const kinds = args.cardKinds;
		if (kinds !== undefined && !(Array.isArray(kinds) && kinds.every((k) => (CARD_KINDS as readonly unknown[]).includes(k)))) {
			throw new Error(`"cardKinds" must be some of ${CARD_KINDS.join(", ")}`);
		}
		return {
			tool: "findCards",
			args: { words: args.words, ...(count ? { count } : {}), ...(args.as ? { as: args.as } : {}), ...(Array.isArray(kinds) ? { cardKinds: kinds as string[] } : {}) },
		};
	}
	if (raw.tool === "makeSequence") {
		const picks = args.picks;
		if (!Array.isArray(picks) || !picks.length || !picks.every((p) => typeof p === "string" || typeof p === "number")) throw new Error('makeSequence needs "picks", a list of numbers and letters');
		if (args.order !== undefined && args.order !== "given" && args.order !== "time") throw new Error('"order" must be "given" or "time"');
		const maxSec = args.maxSec === undefined ? undefined : Number(args.maxSec);
		if (maxSec !== undefined && !(Number.isFinite(maxSec) && maxSec > 0)) throw new Error('"maxSec" must be a number of seconds');
		return { tool: "makeSequence", args: { picks: picks.map(String), ...(args.order ? { order: args.order } : {}), ...(maxSec ? { maxSec } : {}) } };
	}
	throw new Error('"tool" must be findCards or makeSequence');
}

/** A pick as makeSequence reads it. */
export const pickRef = (p: string) => String(p).trim().replace(/^#/, "").toUpperCase();

/** The refs an answer showed: its card numbers and clip letters. */
export const shownRefs = (answer: Pick<CardsAnswer, "cards" | "clips">) => [...answer.cards.map((c) => c.ref), ...(answer.clips ?? []).map((c) => c.ref)];

export interface CutCheck {
	ok: boolean;
	problems: string[];
}

/** A cut list is usable: not empty, no longer than asked (20% slack), every span inside a file of the answer. */
export function checkCut(cut: CutList, answer: Pick<CardsAnswer, "files">, maxSec: number, durations: ReadonlyMap<string, number>): CutCheck {
	const problems: string[] = [];
	if (!cut.spans.length) problems.push("the cut is empty");
	if (cut.totalSec <= 0 && cut.spans.length) problems.push("the cut has no length");
	if (cut.totalSec > maxSec * 1.2) problems.push(`the cut runs ${cut.totalSec} s for a ${maxSec} s brief`);
	const files = new Set(answer.files.map((f) => `${f.provider}::${f.fileId}`));
	for (const [i, s] of cut.spans.entries()) {
		const file = s.provider && s.providerFileId ? `${s.provider}::${s.providerFileId}` : `${cut.provider}::${cut.fileId}`;
		if (!files.has(file)) problems.push(`span ${i + 1} is in a file the answer did not show`);
		const length = durations.get(file);
		if (!(s.startSec >= 0 && s.endSec > s.startSec)) problems.push(`span ${i + 1} runs ${s.startSec}–${s.endSec}`);
		else if (length !== undefined && s.endSec > length + 0.05) problems.push(`span ${i + 1} ends at ${s.endSec} s, past the file's ${length} s`);
	}
	return { ok: problems.length === 0, problems };
}

export interface Turn {
	tool?: string;
	/** The reply parsed into a call (after the one retry, if it needed one). */
	ok: boolean;
	/** The call as parsed, to read what the model asked for. */
	call?: ToolCall;
	/** For findCards: how many cards and clips the answer showed. */
	shown?: { cards: number; clips: number };
	/** Model replies this turn took (1, or 2 with the retry). */
	asks: number;
	ms: number;
	why?: string;
}

export interface BriefResult {
	brief: string;
	model: string;
	mode: Mode;
	turns: Turn[];
	/** Replies asked for, replies that parsed into a valid call. */
	asks: number;
	parsed: number;
	shown: string[];
	picks: string[];
	unknownRefs: string[];
	cut: Pick<CutList, "spans" | "totalSec" | "used" | "left" | "text"> | null;
	problems: string[];
	pass: boolean;
	ms: number;
}

export interface BriefContext {
	store: SourceStore;
	scope: StoreScope;
	/** Each file's length in seconds, by `${provider}::${fileId}`. */
	durations: ReadonlyMap<string, number>;
}

/** One brief, at most `maxTurns` model turns, `free` unless said. */
export async function runBrief(ask: Ask, model: string, brief: Brief, ctx: BriefContext, opts: { maxTurns?: number; mode?: Mode } = {}): Promise<BriefResult> {
	const mode = opts.mode ?? "free";
	const started = performance.now();
	const history: ChatMessage[] = [];
	let pending = `Brief: ${brief.text}\nThe cut should run at most ${brief.maxSec} seconds.`;
	let answer: CardsAnswer | null = null;
	const out: BriefResult = { brief: brief.id, model, mode, turns: [], asks: 0, parsed: 0, shown: [], picks: [], unknownRefs: [], cut: null, problems: [], pass: false, ms: 0 };
	for (let turn = 0; turn < (opts.maxTurns ?? 3) && !out.cut; turn++) {
		let asks = 0;
		let lastRaw = "";
		const t0 = performance.now();
		const complete = async (o: { prompt: string; systemPrompt?: string; schema?: Record<string, unknown>; maxTokens?: number; temperature?: number }) => {
			asks += 1;
			lastRaw = await ask(model, [{ role: "system", content: o.systemPrompt ?? SYSTEM }, ...history, { role: "user", content: o.prompt }], TOOLS, {
				schema: o.schema,
				maxTokens: o.maxTokens,
				temperature: o.temperature,
			});
			return lastRaw;
		};
		let call: ToolCall;
		try {
			const schema = mode === "free" ? CALL_SCHEMA : answer ? GUIDED_SCHEMA : SEARCH_FIRST_SCHEMA;
			call = await completeStructuredWith(complete, { prompt: pending, systemPrompt: SYSTEM, schema, maxTokens: 300, temperature: 0.2, validate: parseCall });
		} catch (e) {
			if (!(e instanceof StructuredOutputError)) throw e;
			out.asks += asks;
			out.turns.push({ ok: false, asks, ms: Math.round(performance.now() - t0), why: e.message });
			out.problems.push(`turn ${turn + 1}: no usable call (${e.message})`);
			break;
		}
		out.asks += asks;
		out.parsed += 1;
		history.push({ role: "user", content: pending }, { role: "assistant", content: lastRaw });
		if (call.tool === "findCards") {
			answer = await findCards(ctx.store, ctx.scope, { words: call.args.words, count: call.args.count ?? 8, as: call.args.as ?? "clips", ...(call.args.cardKinds ? { cardKinds: call.args.cardKinds as never } : {}) });
			out.shown = shownRefs(answer);
			pending = `findCards answer:\n${answer.text}\n\nNow call makeSequence with the numbers or letters to use, or findCards again with other words.`;
			out.turns.push({ tool: "findCards", ok: true, call, shown: { cards: answer.cards.length, clips: answer.clips?.length ?? 0 }, asks, ms: Math.round(performance.now() - t0) });
			continue;
		}
		out.turns.push({ tool: "makeSequence", ok: true, call, asks, ms: Math.round(performance.now() - t0) });
		if (!answer) {
			out.problems.push(`turn ${turn + 1}: makeSequence before any findCards`);
			pending = "Call findCards first.";
			continue;
		}
		out.picks = call.args.picks;
		const shown = new Set(out.shown);
		out.unknownRefs = call.args.picks.filter((p) => !shown.has(pickRef(p)));
		if (out.unknownRefs.length) out.problems.push(`picked refs the answer did not show: ${out.unknownRefs.join(", ")}`);
		const cut = makeSequence(answer, call.args.picks, { order: call.args.order, maxSec: call.args.maxSec ?? brief.maxSec });
		out.cut = { spans: cut.spans, totalSec: cut.totalSec, used: cut.used, left: cut.left, text: cut.text };
		out.problems.push(...checkCut(cut, answer, brief.maxSec, ctx.durations).problems);
	}
	if (!out.cut && !out.problems.length) out.problems.push(`no makeSequence within ${opts.maxTurns ?? 3} turns`);
	out.pass = !!out.cut && out.problems.length === 0 && out.parsed === out.turns.length;
	out.ms = Math.round(performance.now() - started);
	return out;
}

/**
 * A deterministic stand-in: searches the brief's words for clips, then picks
 * the first clip and the first card the answer showed. `invent` makes it pick
 * a ref it was never shown (to prove the check catches it).
 */
export function scriptedAsk(briefs: readonly Brief[] = BRIEFS, opts: { invent?: boolean } = {}): Ask {
	return async (_model, messages) => {
		const first = messages.find((m) => m.role === "user" && m.content.startsWith("Brief: "))?.content ?? "";
		const brief = briefs.find((b) => first.includes(b.text));
		const last = messages[messages.length - 1]?.content ?? "";
		if (!last.startsWith("findCards answer:")) return JSON.stringify({ tool: "findCards", args: { words: brief?.words ?? first.slice(7, 67), as: "clips", count: 8 } });
		const cards = [...last.matchAll(/^(\d+)\. F\d+ /gm)].map((m) => m[1]);
		const at = last.indexOf("\nClips:\n");
		const clips = at >= 0 ? [...last.slice(at).matchAll(/^([A-Z]+)\. cards /gm)].map((m) => m[1]) : [];
		const picks = opts.invent ? ["99"] : clips.length ? [clips[0], ...cards.slice(0, 1)] : cards.slice(0, 2);
		return `\`\`\`json\n${JSON.stringify({ tool: "makeSequence", args: { picks, order: "time", maxSec: brief?.maxSec ?? 30 } })}\n\`\`\``;
	};
}

/**
 * llama-server's chat endpoint, with the request body the box sends
 * (workers/ai-image-video/src/llm-runtime.mjs): the schema as a json_schema
 * response_format named "out", thinking off, and a schema the server rejects
 * (400) dropped once so the prompt alone has to do, counted in `stats`.
 */
export function llamaServerAsk(baseUrl: string, opts: { fetch?: typeof fetch; timeoutMs?: number; stats?: { replies: number; droppedSchema: number } } = {}): Ask {
	return async (model, messages, _tools, o = {}) => {
		const body: Record<string, unknown> = {
			model,
			messages,
			temperature: o.temperature ?? 0.2,
			max_tokens: o.maxTokens ?? 300,
			chat_template_kwargs: { enable_thinking: false },
			...(o.schema ? { response_format: { type: "json_schema", json_schema: { name: "out", schema: o.schema } } } : {}),
		};
		for (;;) {
			const res = await (opts.fetch ?? fetch)(`${baseUrl.replace(/\/+$/, "")}/v1/chat/completions`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(opts.timeoutMs ?? 180_000),
			});
			const text = await res.text();
			if (res.status === 400 && body.response_format) {
				delete body.response_format;
				if (opts.stats) opts.stats.droppedSchema += 1;
				continue;
			}
			if (!res.ok) throw new Error(`llama-server ${res.status}: ${text.slice(0, 200)}`);
			if (opts.stats) opts.stats.replies += 1;
			const json = JSON.parse(text) as { choices?: Array<{ message?: { content?: string } }> };
			return String(json.choices?.[0]?.message?.content ?? "");
		}
	};
}

/** Lines for a run of briefs. */
export function briefsText(results: readonly BriefResult[]): string {
	const lines: string[] = [];
	for (const r of results) {
		lines.push(
			`${r.pass ? "pass" : "FAIL"} ${r.brief} (${r.model}, ${r.mode}): ${r.turns.map((t) => `${t.tool ?? "?"}${t.ok ? "" : " ✗"}${t.asks > 1 ? " (retried)" : ""}`).join(" → ")}; ${r.parsed}/${r.turns.length} calls parsed, ${r.asks} replies; picks ${r.picks.join(", ") || "none"}${r.cut ? `; cut ${r.cut.spans.length} spans, ${r.cut.totalSec} s` : ""}; ${(r.ms / 1000).toFixed(1)} s`,
		);
		for (const p of r.problems) lines.push(`    ${p}`);
	}
	for (const mode of [...new Set(results.map((r) => r.mode))]) {
		const mine = results.filter((r) => r.mode === mode);
		lines.push(`${mode}: ${mine.filter((r) => r.pass).length}/${mine.length} briefs gave a valid cut from refs they were shown.`);
	}
	return lines.join("\n");
}
