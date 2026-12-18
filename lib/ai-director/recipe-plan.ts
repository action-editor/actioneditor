/**
 * A video planned from a style recipe (style-recipes.ts).
 *
 * Two model calls at most: one to choose a recipe the footage can fill, or
 * to write a new one in the same shape, and one to fill its slots, each with
 * a moment of the sources, a text slide, or a generated shot. The rules then
 * run on the pick whatever the model said: evidence slots play real footage
 * or stay empty, no moment plays twice, a slot that follows another is about
 * the same thing, and generated fills are used only where they are allowed.
 * Every clip slot keeps the moments that could take its place.
 */

import { isTypedLinkKind, type LinkKind } from "@/lib/clip/links/types";
import type { SlidePlanItem } from "../template/components/slide-plan";
import {
	type BrandBoardOptions,
	type BrandClipPlan,
	BRAND_BEATS,
	brandBoard,
	planBrandClip,
	sharesSubject,
	statesFinancialClaim,
} from "./brand-clip-board";
import type { BeatCandidate, EvidenceSource } from "./beat-board";
import { type FootageSpan, footageIn, footageServes, footageSupplyOf, stillFor } from "./footage-kinds";
import { completeStructuredWith, type StructuredCompleteFn, StructuredOutputError } from "./structured";
import {
	fillableRecipes,
	fitRecipe,
	GENERATED_FILLS,
	HOOK_BODY_PAYOFF_ID,
	normalizeRecipe,
	type RecipeFit,
	type RecipeSlot,
	type RecipeSupply,
	recipeById,
	recipeFromRequest,
	recipeMenu,
	SLOT_FILLS,
	type SlotFill,
	type SlotFootage,
	type StyleRecipe,
} from "./style-recipes";

const MAX_PER_SLOT = 6;
const MAX_ALTERNATES = 3;
const DEFAULT_SECONDS: [number, number] = [3, 15];
/** On-screen words over a clip stay up this long. */
const OVERLAY_SECONDS = 4;

// ─── What the sources hold ───────────────────────────────────────────────────

/**
 * Kinds of footage the sources hold. A file with a vision index is read from
 * it (footage-kinds.ts); one without is judged from the evidence gathered.
 */
export function recipeSupply(
	sources: readonly EvidenceSource[],
	generated: boolean,
	footageBySource: ReadonlyArray<readonly FootageSpan[] | undefined> = [],
): RecipeSupply {
	const footage = new Set<SlotFootage>();
	sources.forEach((s, i) => {
		if (s.words.length >= 20) footage.add("talking");
		const indexed = footageBySource[i];
		if (indexed?.length) {
			// Speech comes from the transcript; the index says what is in frame while it plays.
			for (const kind of footageSupplyOf(indexed)) if (kind !== "talking") footage.add(kind);
			return;
		}
		if (s.entities.some((e) => e.kind === "person")) {
			footage.add("face");
			footage.add("person");
		}
		if (s.entities.some((e) => e.kind === "product" || e.kind === "logo")) footage.add("product");
		// On-screen text through much of a file is a screen recording or slides.
		const textSeconds = s.textLines.reduce((sum, t) => sum + Math.max(0, t.t1 - t.t0), 0);
		if (s.textLines.length >= 6 && (!s.durationSec || textSeconds >= s.durationSec * 0.2)) footage.add("screen");
		if (s.visionHits.length > 0) footage.add("broll");
	});
	return { footage, generated };
}

// ─── Candidates per slot ─────────────────────────────────────────────────────

function overlap(a: BeatCandidate, b: BeatCandidate): boolean {
	return a.source === b.source && a.fromSec < b.toSec && b.fromSec < a.toSec;
}

/** One end of a saved link, on the planner's own sources. */
export interface SlotLinkEnd {
	/** Index into the sources list. */
	source: number;
	fromSec: number;
	toSec: number;
}

/** A saved link between two moments of the sources (lib/clip/links). Typed kinds lead from `a` to `b`. */
export interface SlotLink {
	a: SlotLinkEnd;
	b: SlotLinkEnd;
	kind: LinkKind;
	strength: number;
}

/** What the board is built from beside the transcripts. */
export interface RecipeBoardOptions extends BrandBoardOptions {
	/** Saved links between moments of these sources; a slot that follows another plays the linked moment first. */
	links?: readonly SlotLink[];
	/** Per source, what each stretch shows, from its vision index. */
	footage?: ReadonlyArray<readonly FootageSpan[] | undefined>;
}

function sameMoment(end: SlotLinkEnd, c: { source: number; fromSec: number; toSec: number }): boolean {
	if (end.source !== c.source) return false;
	const shared = Math.min(end.toSec, c.toSec) - Math.max(end.fromSec, c.fromSec);
	const shorter = Math.min(end.toSec - end.fromSec, c.toSec - c.fromSec);
	return shorter > 0 && shared / shorter >= 0.6;
}

/** The typed link that leads from one moment to another, if one is saved. */
export function linkBetween(
	links: readonly SlotLink[] | undefined,
	from: { source: number; fromSec: number; toSec: number },
	to: { source: number; fromSec: number; toSec: number },
): SlotLink | null {
	for (const l of links ?? []) {
		if (!isTypedLinkKind(l.kind) || l.kind === "contradiction") continue;
		if (sameMoment(l.a, from) && sameMoment(l.b, to)) return l;
		// "The same point" has no direction.
		if (l.kind === "same_point" && sameMoment(l.b, from) && sameMoment(l.a, to)) return l;
	}
	return null;
}

/** Two moments a build found to be about the same thing, in any way. */
function looselyLinked(links: readonly SlotLink[] | undefined, x: BeatCandidate, y: BeatCandidate): boolean {
	return (links ?? []).some(
		(l) => l.kind !== "contradiction" && ((sameMoment(l.a, x) && sameMoment(l.b, y)) || (sameMoment(l.b, x) && sameMoment(l.a, y))),
	);
}

const LINK_SAYS: Partial<Record<LinkKind, string>> = {
	question_answer: "answers",
	claim_proof: "proves",
	setup_payoff: "pays off",
	same_point: "makes the same point as",
};

function excerptOf(source: EvidenceSource, fromSec: number, toSec: number): string {
	return source.words
		.filter((w) => w.start >= fromSec - 0.05 && w.end <= toSec + 0.05)
		.map((w) => w.text)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * The moments each slot could play: whole lines and stretches from the brand
 * board (clip ideas first, a question with its answer, topic hits lifted) and
 * both ends of every saved typed link, kept when their length suits the slot.
 * A moment that shows the kind of footage the slot asks for ranks higher, and
 * so does one a saved link leads to from the slot before. A slot that takes
 * only a text slide still gets moments: one may play beside the words.
 * Numbered from 1 per slot.
 */
export function slotCandidates(
	recipe: StyleRecipe,
	sources: EvidenceSource[],
	opts: RecipeBoardOptions = {},
): BeatCandidate[][] {
	const board = brandBoard(sources, { ...opts, maxPerBeat: 10 }).candidates;
	const pool: BeatCandidate[] = [];
	const add = (c: BeatCandidate) => {
		if (!pool.some((p) => p.source === c.source && Math.abs(p.fromSec - c.fromSec) < 0.2 && Math.abs(p.toSec - c.toSec) < 0.2)) pool.push(c);
	};
	for (const beat of [BRAND_BEATS.body, BRAND_BEATS.hook, BRAND_BEATS.payoff]) for (const c of board[beat] ?? []) add(c);
	for (const l of opts.links ?? []) {
		if (!isTypedLinkKind(l.kind) || l.kind === "contradiction") continue;
		for (const end of [l.a, l.b]) {
			const source = sources[end.source];
			if (!source || end.toSec <= end.fromSec || pool.some((p) => sameMoment(end, p))) continue;
			const excerpt = excerptOf(source, end.fromSec, end.toSec);
			if (excerpt) add({ id: 0, source: end.source, fromSec: end.fromSec, toSec: end.toSec, why: "a linked moment", score: 0.5 + l.strength * 0.3, excerpt });
		}
	}
	const out: BeatCandidate[][] = [];
	recipe.slots.forEach((slot, index) => {
		if (!slot.fills.includes("clip") && !slot.fills.includes("slide")) {
			out.push([]);
			return;
		}
		const [lo, hi] = slot.seconds ?? DEFAULT_SECONDS;
		const before = slot.follows && index > 0 ? out[index - 1] : [];
		const fits = pool
			.filter((c) => {
				const len = c.toSec - c.fromSec;
				return len >= lo * 0.5 && len <= hi * 1.4;
			})
			.map((c) => {
				let score = c.score;
				let why = c.why;
				const indexed = opts.footage?.[c.source];
				if (indexed?.length && slot.footage !== "any") {
					score += footageServes(footageIn(indexed, c.fromSec, c.toSec), slot.footage) ? 0.15 : -0.2;
				}
				for (const prev of before) {
					const link = linkBetween(opts.links, prev, c);
					if (!link) continue;
					score += 0.25 + link.strength * 0.1;
					why = `${why}; ${LINK_SAYS[link.kind] ?? "follows"} ${clock(prev.fromSec)}`;
					break;
				}
				return { ...c, score, why };
			})
			.sort((a, b) => b.score - a.score)
			.slice(0, MAX_PER_SLOT);
		out.push(fits.map((c, i) => ({ ...c, id: i + 1 })));
	});
	return out;
}

// ─── Choosing the recipe ─────────────────────────────────────────────────────

export const RECIPE_CHOICE_SYSTEM =
	"You choose the format for a short social video from a list, or write a new one when none fits. Reply with JSON only.";

export function recipeChoicePrompt(request: string, fits: readonly RecipeFit[], supply: RecipeSupply): string {
	const have = [...supply.footage].join(", ") || "none";
	return `REQUEST: ${request.trim().slice(0, 400)}\n\nFOOTAGE ON HAND: ${have}. Generated shots are ${supply.generated ? "allowed" : "not allowed"}.\n\nFORMATS (slots in play order; ? marks one that may be left out):\n${recipeMenu([...fits])}\n\nChoose the format that suits the request and the footage. If none does, set "recipe" to "new" and write one: 2 to 7 slots, each with a role, a one-sentence brief, the fills it allows (${SLOT_FILLS.join(", ")}), and "evidence": true when the slot shows a customer, a result or a price (real footage only). Reply with JSON only: {"recipe":"${fits[0]?.recipe.id ?? HOOK_BODY_PAYOFF_ID}"} or {"recipe":"new","invented":{"name":"...","summary":"...","slots":[{"role":"...","brief":"...","fills":["clip","slide"],"evidence":false}]}}`;
}

export function recipeChoiceSchema(fits: readonly RecipeFit[]): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			recipe: { type: "string", enum: [...fits.map((f) => f.recipe.id), "new"] },
			invented: {
				type: "object",
				properties: {
					name: { type: "string" },
					summary: { type: "string" },
					slots: {
						type: "array",
						minItems: 2,
						maxItems: 7,
						items: {
							type: "object",
							properties: {
								role: { type: "string" },
								brief: { type: "string" },
								fills: { type: "array", items: { type: "string", enum: [...SLOT_FILLS] } },
								evidence: { type: "boolean" },
							},
							required: ["role", "brief", "fills"],
						},
					},
				},
				required: ["name", "slots"],
			},
		},
		required: ["recipe"],
	};
}

/** The reply as a recipe the supply can fill. Throws with the reason when it is not one. */
export function recipeFromChoice(raw: unknown, fits: readonly RecipeFit[], supply: RecipeSupply): StyleRecipe {
	if (!raw || typeof raw !== "object") throw new Error("the reply was not an object");
	const r = raw as Record<string, unknown>;
	if (r.recipe === "new") {
		const made = normalizeRecipe(r.invented);
		if (!made) throw new Error("the new format needs a name and 2 to 7 slots with roles");
		const fit = fitRecipe(made, supply);
		if (!fit.fillable) throw new Error(`nothing here can fill: ${fit.open.join(", ")}. Allow a slide or use footage on hand`);
		return made;
	}
	const got = fits.find((f) => f.recipe.id === r.recipe);
	if (!got) throw new Error(`"${String(r.recipe)}" is not on the list`);
	return got.recipe;
}

// ─── Filling the slots ───────────────────────────────────────────────────────

export interface RecipePickSlot {
	fill: SlotFill | null;
	/** 1-based candidate number when the fill is a clip. */
	candidate: number | null;
	/** On-screen words: a slide's text, or a short line over a clip or shot. */
	text: string;
	/** What a generated shot or picture shows. */
	prompt: string;
	/** Bullet points under a slide's words, or the lines an animation builds up. */
	lines?: string[];
	/** What a text slide shows next to its words: a generated picture, the numbered moment playing, or a still of it. */
	beside?: SlideBeside | null;
}

export const SLIDE_BESIDE = ["image", "clip", "frame"] as const;
export type SlideBeside = (typeof SLIDE_BESIDE)[number];

export interface RecipePick {
	slots: RecipePickSlot[];
	caption: string;
}

export const RECIPE_PICK_SYSTEM =
	"You assemble a short social video from a format's slots. Fill each slot with a numbered moment of the footage, an on-screen text slide, or a generated shot, as the slot allows. Use the speaker's own words for claims; never invent a customer, a result or a price. Reply with JSON only.";

function clock(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function allowedFills(slot: RecipeSlot, supply: RecipeSupply, hasCandidates: boolean): SlotFill[] {
	return slot.fills.filter((f) => {
		if (f === "clip") return hasCandidates;
		if (slot.evidence) return false;
		if (GENERATED_FILLS.includes(f)) return supply.generated;
		return true;
	});
}

export function recipePickPrompt(
	recipe: StyleRecipe,
	candidates: readonly BeatCandidate[][],
	sources: readonly EvidenceSource[],
	supply: RecipeSupply,
	opts: { request?: string; topic?: string; claimTone?: string } = {},
): string {
	const letter = (i: number) => String.fromCharCode(65 + i);
	const srcLines = sources.map((s, i) => `${letter(i)}: ${s.file.name}`).join("\n") || "(no footage; every slot is a text slide or a generated shot)";
	const blocks = recipe.slots.map((slot, i) => {
		const rows = candidates[i].map(
			(c) => `  ${c.id}. ${letter(c.source)} ${clock(c.fromSec)}–${clock(c.toSec)} — ${c.why}${c.excerpt ? ` | "${c.excerpt.slice(0, 90)}"` : ""}`,
		);
		const fills = allowedFills(slot, supply, rows.length > 0);
		const besideOnly = rows.length > 0 && !fills.includes("clip") ? " The moments below may only play beside a text slide." : "";
		const head = `SLOT ${i + 1} "${slot.role}"${slot.optional ? " (may be left out)" : ""}: ${slot.brief} Fill with: ${fills.join(", ") || "nothing available; answer null"}.${slot.evidence ? " Real footage only." : ""}${besideOnly}`;
		return `${head}\n${rows.length ? rows.join("\n") : "  (no footage for this slot)"}`;
	});
	const rules = [
		recipe.text ? `On-screen text in this format: ${recipe.text}` : "",
		opts.topic?.trim() ? `The video is about: ${opts.topic.trim().slice(0, 120)}.` : "",
		opts.claimTone?.trim() ? `${opts.claimTone.trim()} This applies to every line you write.` : "",
	].filter(Boolean);
	return `FORMAT: ${recipe.name}. ${recipe.summary}${opts.request ? `\nREQUEST: ${opts.request.trim().slice(0, 300)}` : ""}\n\nSOURCES:\n${srcLines}\n\n${blocks.join("\n\n")}\n\n${rules.join(" ")}\nFor each slot give "fill", then "candidate" (the number) for a clip, "text" for the on-screen words (under 10 words; required for a slide), and "prompt" for a generated video or image (what the shot shows, described plainly). A slide that makes several points takes "lines": 2 to 4 bullet points, each under 8 words, in the speaker's words where they are a claim. A slide may show something beside its words: "beside":"clip" plays the numbered "candidate" next to them, "beside":"frame" shows a still of it${supply.generated ? ', and "beside":"image" shows a generated picture described in "prompt"' : ""}. An animation builds its "lines" up one at a time, or counts up to a figure in "text". Prefer real moments; a moment marked as answering, proving or paying off an earlier one belongs right after it. Do not play one moment in two slots. Reply with JSON only: {"slots":[{"slot":1,"fill":"clip","candidate":1,"text":"","prompt":"","lines":[],"beside":null}],"caption":"..."}`;
}

export function recipePickSchema(recipe: StyleRecipe, candidates: readonly BeatCandidate[][]): Record<string, unknown> {
	const most = Math.max(1, ...candidates.map((c) => c.length));
	return {
		type: "object",
		properties: {
			slots: {
				type: "array",
				minItems: recipe.slots.length,
				maxItems: recipe.slots.length,
				items: {
					type: "object",
					properties: {
						slot: { type: "integer", minimum: 1, maximum: recipe.slots.length },
						fill: { type: ["string", "null"], enum: [...SLOT_FILLS, null] },
						candidate: { type: ["integer", "null"], minimum: 1, maximum: most },
						text: { type: "string" },
						prompt: { type: "string" },
						lines: { type: "array", maxItems: 4, items: { type: "string" } },
						beside: { type: ["string", "null"], enum: [...SLIDE_BESIDE, null] },
					},
					required: ["slot", "fill"],
				},
			},
			caption: { type: "string" },
		},
		required: ["slots", "caption"],
	};
}

export function validateRecipePick(raw: unknown, recipe: StyleRecipe, candidates: readonly BeatCandidate[][]): RecipePick {
	if (!raw || typeof raw !== "object") throw new Error("the reply was not an object");
	const r = raw as Record<string, unknown>;
	if (!Array.isArray(r.slots)) throw new Error("slots must be a list");
	const slots: RecipePickSlot[] = recipe.slots.map(() => ({ fill: null, candidate: null, text: "", prompt: "" }));
	const seen = new Set<number>();
	for (const item of r.slots) {
		if (!item || typeof item !== "object") continue;
		const s = item as Record<string, unknown>;
		const n = Number(s.slot);
		if (!Number.isInteger(n) || n < 1 || n > recipe.slots.length) throw new Error(`slot ${String(s.slot)} is not one of 1–${recipe.slots.length}`);
		if (seen.has(n)) continue;
		seen.add(n);
		const fill = (SLOT_FILLS as readonly string[]).includes(s.fill as string) ? (s.fill as SlotFill) : null;
		let candidate: number | null = null;
		if (fill === "clip") {
			const have = candidates[n - 1].length;
			if (typeof s.candidate !== "number" || !Number.isInteger(s.candidate) || s.candidate < 1 || s.candidate > have) {
				throw new Error(`slot ${n} has candidates 1–${have}, not ${String(s.candidate)}`);
			}
			candidate = s.candidate;
		}
		const lines = (Array.isArray(s.lines) ? s.lines : [])
			.filter((l): l is string => typeof l === "string")
			.map((l) => l.replace(/\s+/g, " ").trim().slice(0, 70))
			.filter(Boolean)
			.slice(0, 4);
		let beside = (SLIDE_BESIDE as readonly string[]).includes(s.beside as string) ? (s.beside as SlideBeside) : null;
		if (fill !== "slide") beside = null;
		if (beside === "clip" || beside === "frame") {
			// A slide beside a moment needs a real one; without it the slide stands alone.
			const have = candidates[n - 1].length;
			if (typeof s.candidate === "number" && Number.isInteger(s.candidate) && s.candidate >= 1 && s.candidate <= have) candidate = s.candidate;
			else beside = null;
		}
		slots[n - 1] = {
			fill,
			candidate,
			text: typeof s.text === "string" ? s.text.replace(/\s+/g, " ").trim().slice(0, 90) : "",
			prompt: typeof s.prompt === "string" ? s.prompt.replace(/\s+/g, " ").trim().slice(0, 300) : "",
			...(lines.length ? { lines } : {}),
			...(beside ? { beside } : {}),
		};
	}
	return { slots, caption: typeof r.caption === "string" ? r.caption.trim().slice(0, 300) : "" };
}

/** No model: the strongest unused moment for each slot that takes a clip. */
export function heuristicRecipePick(recipe: StyleRecipe, candidates: readonly BeatCandidate[][]): RecipePick {
	const used: BeatCandidate[] = [];
	const slots = recipe.slots.map((slot, i): RecipePickSlot => {
		const free = slot.fills.includes("clip") ? candidates[i].find((c) => !used.some((u) => overlap(u, c))) : undefined;
		if (!free) return { fill: null, candidate: null, text: "", prompt: "" };
		used.push(free);
		return { fill: "clip", candidate: free.id, text: "", prompt: "" };
	});
	return { slots, caption: "" };
}

// ─── The rules ───────────────────────────────────────────────────────────────

export interface GuardedRecipePick {
	pick: RecipePick;
	notes: string[];
	/** Required slots left with nothing to play. */
	open: string[];
}

function said(slot: RecipePickSlot, list: readonly BeatCandidate[]): string {
	if (slot.fill === "clip") return list.find((c) => c.id === slot.candidate)?.excerpt ?? "";
	return slot.text;
}

/**
 * The pick with the rules applied. A slot set to null is left out of the
 * video; a required one is also listed in `open`.
 */
export function guardRecipePick(
	recipe: StyleRecipe,
	pickIn: RecipePick,
	candidates: readonly BeatCandidate[][],
	supply: RecipeSupply,
	opts: { claimStrength?: number; links?: readonly SlotLink[] } = {},
): GuardedRecipePick {
	const notes: string[] = [];
	const open: string[] = [];
	const careful = (opts.claimStrength ?? 3) <= 2;
	const slots = pickIn.slots.map((s) => ({ ...s }));
	const playing: BeatCandidate[] = [];
	/** The moment each slot ended up playing, by slot index. */
	const playedBy = new Map<number, BeatCandidate>();
	const clipCount = slots.filter((s) => s.fill === "clip").length;

	recipe.slots.forEach((slot, i) => {
		const got = slots[i];
		const list = candidates[i];
		const allowed = allowedFills(slot, supply, list.length > 0);
		const drop = (why: string) => {
			slots[i] = { fill: null, candidate: null, text: "", prompt: "" };
			if (!slot.optional) open.push(slot.role);
			notes.push(why);
		};
		if (got.fill !== "slide") got.beside = null;

		// A fill the slot or the scope does not allow becomes the best one that is.
		if (got.fill && !allowed.includes(got.fill)) {
			const wanted = got.fill;
			const next = allowed.find((f) => f !== "slide" || got.text || got.lines?.length) ?? null;
			got.fill = next;
			if (next === "clip") got.candidate = list[0]?.id ?? null;
			if (slot.evidence && wanted !== "clip") {
				notes.push(`The ${slot.role} is shown as evidence, so it plays real footage or nothing.`);
			} else if (GENERATED_FILLS.includes(wanted) && !supply.generated) {
				notes.push(`Generated shots are not allowed here, so the ${slot.role} uses what the footage has.`);
			}
		}
		if (!got.fill) {
			// An optional slot left empty stays out; a required one takes a real moment if there is one.
			if (slot.optional) return;
			if (!allowed.includes("clip")) {
				drop(`Nothing on hand fills the ${slot.role}.`);
				return;
			}
			got.fill = "clip";
			got.candidate = list[0]?.id ?? null;
		}

		if (got.fill === "clip") {
			// A saved link from the slot before says the two belong together, whatever words they share.
			const before = i > 0 ? playedBy.get(i - 1) : undefined;
			const linked = (c: BeatCandidate): boolean => !!slot.follows && !!before && !!linkBetween(opts.links, before, c);
			const fits = (c: BeatCandidate): boolean => {
				if (playing.some((p) => overlap(p, c))) return false;
				if (careful && clipCount > 1 && statesFinancialClaim(c.excerpt)) return false;
				if (slot.follows && i > 0 && !linked(c)) {
					const words = said(slots[i - 1], candidates[i - 1]);
					if (words && !sharesSubject(words, c.excerpt)) return false;
				}
				return true;
			};
			const chosen = list.find((c) => c.id === got.candidate);
			const use = chosen && fits(chosen) ? chosen : (list.find((c) => linked(c) && fits(c)) ?? list.find(fits));
			if (!use) {
				const fallback = allowed.find((f) => f === "slide" && (got.text || got.lines?.length));
				if (fallback) {
					got.fill = "slide";
					got.candidate = null;
					notes.push(`No moment suits the ${slot.role} beside the others, so it is a text slide.`);
				} else {
					drop(`No moment suits the ${slot.role} beside the others, so it is left out.`);
				}
				return;
			}
			if (chosen && use !== chosen) notes.push(`The ${slot.role} uses another moment: the one picked clashed with the rest of the video.`);
			got.candidate = use.id;
			playing.push(use);
			playedBy.set(i, use);
			return;
		}

		if (got.fill === "slide") {
			if (!got.text && !got.lines?.length) {
				drop(`The ${slot.role} had no words to show.`);
				return;
			}
			if (got.beside === "image") {
				if (!supply.generated) {
					got.beside = null;
					notes.push(`Generated pictures are not allowed here, so the ${slot.role} is words alone.`);
				} else if (!got.prompt) got.prompt = got.text || (got.lines ?? []).join(". ");
			}
			if (got.beside === "clip" || got.beside === "frame") {
				const c = list.find((x) => x.id === got.candidate);
				// A still may repeat a moment that plays elsewhere; the moment itself may not play twice.
				if (!c || (got.beside === "clip" && playing.some((p) => overlap(p, c)))) {
					got.beside = null;
					got.candidate = null;
				} else if (got.beside === "clip") {
					playing.push(c);
					playedBy.set(i, c);
				}
			} else got.candidate = null;
			return;
		}
		if (got.fill === "animation") {
			if (!got.text && !got.lines?.length) got.text = got.prompt;
			if (!got.text && !got.lines?.length) drop(`The ${slot.role} had nothing to animate.`);
			return;
		}
		if (GENERATED_FILLS.includes(got.fill) && !got.prompt) {
			// A shot needs a description; the on-screen words are the next best thing.
			if (got.text) got.prompt = got.text;
			else drop(`The ${slot.role} had no description to generate from.`);
		}
	});

	return { pick: { slots, caption: pickIn.caption }, notes, open: [...new Set(open)] };
}

// ─── The storyboard ──────────────────────────────────────────────────────────

export interface RecipeSlotAlternate {
	/** Index into the sources list. */
	source: number;
	fromSec: number;
	toSec: number;
	text: string;
	why: string;
}

export interface RecipePlanSlot {
	role: string;
	fill: SlotFill;
	/** Index of the slide this slot became. */
	slide: number;
	/** Other moments that could play here, for a swap. Clip slots only. */
	alternates: RecipeSlotAlternate[];
}

export interface RecipePlan {
	recipe: StyleRecipe;
	slides: SlidePlanItem[];
	slots: RecipePlanSlot[];
	/** Required slots nothing could fill. */
	open: string[];
	notes: string[];
	caption: string;
	review: "model" | "heuristic";
	/** Slots that will be generated when the video is built. */
	generated: number;
}

function clipSlide(c: BeatCandidate, sources: readonly EvidenceSource[], role: string, text: string): SlidePlanItem {
	const source = sources[c.source];
	const base: SlidePlanItem = {
		format: "clip",
		title: "",
		lines: [],
		videoFrom: "source",
		videoUrl: source.file.url ?? "",
		fromSec: c.fromSec,
		toSec: c.toSec,
		beat: role,
		sourceRef: { provider: source.file.provider, fileId: source.file.fileId, name: source.file.name },
	};
	if (!text) return base;
	const length = c.toSec - c.fromSec;
	return {
		...base,
		format: "lower_third",
		title: text,
		...(length > OVERLAY_SECONDS + 2 ? { overlayAt: { startSec: 0, endSec: OVERLAY_SECONDS } } : {}),
	};
}

const WORDS_TO_SKIP = new Set(["about", "their", "there", "these", "those", "which", "while", "would", "could", "should", "every", "other"]);

/** The word of a line worth popping: its longest, short enough for the graphic. */
function keyWord(text: string): string {
	const words = text
		.replace(/[^\p{L}\p{N}' -]/gu, " ")
		.split(/\s+/)
		.filter((w) => w.length >= 4 && w.length <= 24 && !WORDS_TO_SKIP.has(w.toLowerCase()));
	return words.sort((a, b) => b.length - a.length)[0] ?? "";
}

/**
 * An animation slot as a slide with a motion graphic on it (graphics-catalog.ts):
 * lines build up one at a time, a figure counts up, and other words pop their key word.
 */
function animationSlide(role: string, text: string, lines: readonly string[]): SlidePlanItem {
	if (lines.length >= 2) {
		return {
			format: "section",
			title: text,
			lines: [],
			beat: role,
			graphics: [{ kind: "step_list", values: { ITEMS: lines.map((l) => l.slice(0, 40)) }, atSec: 0.4 }],
		};
	}
	const words = text || lines[0] || "";
	const figure = /[$€£]?\d[\d,.]*\s?(%|x|k|m|bn)?/i.exec(words)?.[0]?.trim();
	if (figure && figure.length <= 16) {
		const label = words.replace(figure, "").replace(/\s+/g, " ").trim();
		return {
			format: "section",
			title: label,
			lines: [],
			beat: role,
			graphics: [{ kind: "number_counter", values: { STAT: figure, ...(label ? { LABEL: label.slice(0, 40) } : {}) }, atSec: 0.3 }],
		};
	}
	const word = keyWord(words);
	return {
		format: "section",
		title: words,
		lines: [],
		beat: role,
		...(word ? { graphics: [{ kind: "keyword_pop", values: { TEXT: word }, atSec: 0.6 }] } : {}),
	};
}

function madeSlide(fill: SlotFill, role: string, text: string, prompt: string, lines: readonly string[] = []): SlidePlanItem {
	if (fill === "video") {
		return { format: "ai_video", title: text, lines: [], videoFrom: "ai", videoPrompt: prompt, beat: role };
	}
	if (fill === "image") {
		return { format: "full_image", title: text, lines: [], imageFrom: "ai", imagePrompt: prompt, beat: role };
	}
	if (fill === "animation") return animationSlide(role, text, lines);
	if (lines.length >= 2) return { format: "bullets", title: text, lines: [...lines], beat: role };
	if (lines.length === 1 && text) return { format: "title_body", title: text, lines: [...lines], beat: role };
	return { format: "title", title: text || lines[0] || "", lines: [], beat: role };
}

/** A text slide with something beside its words: the moment playing, a still of it, or a generated picture. */
function besideSlide(
	got: RecipePickSlot,
	role: string,
	c: BeatCandidate | undefined,
	sources: readonly EvidenceSource[],
	stills: ReadonlyArray<ReadonlyArray<readonly [number, string]> | undefined>,
): SlidePlanItem | null {
	const lines = [...(got.lines ?? [])];
	if (got.beside === "image") {
		return { format: "text_and_image", title: got.text, lines, imageFrom: "ai", imagePrompt: got.prompt, beat: role };
	}
	if (!c || (got.beside !== "clip" && got.beside !== "frame")) return null;
	const source = sources[c.source];
	const sourceRef = { provider: source.file.provider, fileId: source.file.fileId, name: source.file.name };
	const still = got.beside === "frame" ? stillFor(stills[c.source], c.fromSec, c.toSec) : null;
	if (still) {
		return { format: "text_and_image", title: got.text, lines, imageFrom: "source", mediaUrl: still, beat: role, sourceRef };
	}
	// No stored still of the moment (or the moment was asked for): it plays beside the words.
	return {
		format: "text_and_video",
		title: got.text,
		lines,
		videoFrom: "source",
		videoUrl: source.file.url ?? "",
		fromSec: c.fromSec,
		toSec: c.toSec,
		beat: role,
		sourceRef,
	};
}

/** The slides and slots a guarded pick makes, in play order. */
export function recipeStoryboard(
	recipe: StyleRecipe,
	pick: RecipePick,
	candidates: readonly BeatCandidate[][],
	sources: readonly EvidenceSource[],
	opts: { links?: readonly SlotLink[]; stills?: ReadonlyArray<ReadonlyArray<readonly [number, string]> | undefined> } = {},
): { slides: SlidePlanItem[]; slots: RecipePlanSlot[]; generated: number } {
	const slides: SlidePlanItem[] = [];
	const slots: RecipePlanSlot[] = [];
	let generated = 0;
	const playing = pick.slots
		.map((s, i) => (s.fill === "clip" || s.beside === "clip" ? candidates[i].find((c) => c.id === s.candidate) : undefined))
		.filter((c): c is BeatCandidate => !!c);
	recipe.slots.forEach((slot, i) => {
		const got = pick.slots[i];
		if (!got.fill) return;
		if (got.fill === "clip") {
			const c = candidates[i].find((x) => x.id === got.candidate);
			if (!c) return;
			// Moments a build linked to the one playing say much the same, so they are the first to swap in.
			const free = candidates[i].filter((x) => x.id !== c.id && !playing.some((p) => overlap(p, x)));
			const alternates = [...free.filter((x) => looselyLinked(opts.links, c, x)), ...free.filter((x) => !looselyLinked(opts.links, c, x))]
				.slice(0, MAX_ALTERNATES)
				.map((x) => ({ source: x.source, fromSec: x.fromSec, toSec: x.toSec, text: x.excerpt, why: x.why }));
			slots.push({ role: slot.role, fill: "clip", slide: slides.length, alternates });
			slides.push(clipSlide(c, sources, slot.role, got.text));
			return;
		}
		const beside =
			got.fill === "slide" && got.beside
				? besideSlide(got, slot.role, candidates[i].find((x) => x.id === got.candidate), sources, opts.stills ?? [])
				: null;
		if ((GENERATED_FILLS.includes(got.fill) && got.fill !== "animation") || (beside && got.beside === "image")) generated += 1;
		slots.push({ role: slot.role, fill: got.fill, slide: slides.length, alternates: [] });
		slides.push(beside ?? madeSlide(got.fill, slot.role, got.text, got.prompt, got.lines ?? []));
	});
	return { slides, slots, generated };
}

// ─── The plan ────────────────────────────────────────────────────────────────

export interface RecipePlanOptions extends RecipeBoardOptions {
	sources: EvidenceSource[];
	request: string;
	complete: StructuredCompleteFn;
	/** The style to use; chosen by the model when absent or "auto". */
	recipeId?: string | null;
	/** Styles saved on the pipeline. */
	saved?: StyleRecipe[];
	/** Whether generated shots may be used at all (the pipeline's scope). */
	generated?: boolean;
	topic?: string;
	claimTone?: string;
	claimStrength?: number;
	/** Per source, the stored stills as [seconds, url], for a slide that shows a frame beside its words. */
	stills?: ReadonlyArray<ReadonlyArray<readonly [number, string]> | undefined>;
	onStatus?: (text: string) => void;
	signal?: AbortSignal;
}

/** The three-beat joined clip (brand-clip-board.ts) in the shape every style's plan has. */
export function brandPlanAsRecipe(recipe: StyleRecipe, brand: BrandClipPlan, notes: readonly string[] = []): RecipePlan {
	const slots: RecipePlanSlot[] = [];
	const taken = new Set<number>();
	for (const part of brand.parts) {
		let slide = brand.slides.findIndex(
			(s, i) => !taken.has(i) && Math.abs((s.fromSec ?? -1) - part.fromSec) < 0.3 && Math.abs((s.toSec ?? -1) - part.toSec) < 0.3,
		);
		if (slide < 0) slide = brand.slides.findIndex((_s, i) => !taken.has(i));
		if (slide < 0) continue;
		taken.add(slide);
		slots.push({
			role: part.beat,
			fill: "clip",
			slide,
			alternates: (part.alternates ?? []).map((a) => ({ source: part.source, fromSec: a.fromSec, toSec: a.toSec, text: a.text, why: a.why })),
		});
	}
	const played = new Set(slots.map((s) => s.role));
	return {
		recipe,
		slides: brand.slides,
		slots,
		open: recipe.slots.filter((s) => !s.optional && !played.has(s.role)).map((s) => s.role),
		notes: [...notes, ...brand.notes],
		caption: brand.caption,
		review: brand.review,
		generated: 0,
	};
}

/**
 * Choose the recipe (named in the request, set on the pipeline, or picked by
 * the model, which may write a new one), fill its slots, apply the rules.
 * Throws when fewer than two slots can be filled.
 */
export async function planRecipeVideo(opts: RecipePlanOptions): Promise<RecipePlan> {
	const saved = opts.saved ?? [];
	const supply = recipeSupply(opts.sources, opts.generated ?? true, opts.footage);
	const fits = fillableRecipes(supply, saved);
	if (fits.length === 0) {
		throw new Error(
			opts.sources.length === 0
				? "No format can be filled without footage here. Pick videos under Sources and ask again."
				: "These sources can't fill any format yet. Transcribe or index them (source_transcribe, source_index_vision), then ask again.",
		);
	}
	const notes: string[] = [];

	let recipe = recipeFromRequest(opts.request, saved) ?? recipeById(opts.recipeId === "auto" ? null : opts.recipeId, saved);
	if (recipe && !fitRecipe(recipe, supply).fillable) {
		const fit = fitRecipe(recipe, supply);
		notes.push(`"${recipe.name}" needs footage these sources don't have (${fit.open.join(", ")}), so I chose another format.`);
		recipe = null;
	}
	if (!recipe) {
		opts.onStatus?.("Choosing a format…");
		try {
			recipe = await completeStructuredWith(opts.complete, {
				prompt: recipeChoicePrompt(opts.request, fits, supply),
				systemPrompt: RECIPE_CHOICE_SYSTEM,
				maxTokens: 420,
				temperature: 0.3,
				schema: recipeChoiceSchema(fits),
				signal: opts.signal,
				validate: (raw) => recipeFromChoice(raw, fits, supply),
			});
		} catch (err) {
			if (opts.signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
			recipe = fits[0].recipe;
			notes.push(`I couldn't settle on a format, so this uses "${recipe.name}".`);
		}
	}

	// Hook, body, payoff is the joined clip: its own board pairs a question with its answer and keeps the payoff near the body.
	if (recipe.id === HOOK_BODY_PAYOFF_ID && opts.sources.length > 0) {
		const brand = await planBrandClip({
			sources: opts.sources,
			targetSeconds: opts.targetSeconds,
			complete: opts.complete,
			claimTone: opts.claimTone,
			claimStrength: opts.claimStrength,
			ideas: opts.ideas,
			topicHits: opts.topicHits,
			speakerTurns: opts.speakerTurns,
			topic: opts.topic,
			onStatus: opts.onStatus,
			signal: opts.signal,
		});
		return brandPlanAsRecipe(recipe, brand, notes);
	}

	const candidates = slotCandidates(recipe, opts.sources, {
		targetSeconds: opts.targetSeconds,
		ideas: opts.ideas,
		topicHits: opts.topicHits,
		speakerTurns: opts.speakerTurns,
		links: opts.links,
		footage: opts.footage,
	});
	opts.onStatus?.(`Filling "${recipe.name}"…`);
	let pick: RecipePick;
	let review: RecipePlan["review"] = "model";
	const chosen = recipe;
	try {
		pick = await completeStructuredWith(opts.complete, {
			prompt: recipePickPrompt(chosen, candidates, opts.sources, supply, {
				request: opts.request,
				topic: opts.topic,
				claimTone: opts.claimTone,
			}),
			systemPrompt: RECIPE_PICK_SYSTEM,
			maxTokens: 160 + chosen.slots.length * 130,
			temperature: 0.3,
			schema: recipePickSchema(chosen, candidates),
			signal: opts.signal,
			validate: (raw) => validateRecipePick(raw, chosen, candidates),
		});
	} catch (err) {
		if (opts.signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
		pick = heuristicRecipePick(chosen, candidates);
		review = "heuristic";
	}
	const guarded = guardRecipePick(chosen, pick, candidates, supply, { claimStrength: opts.claimStrength, links: opts.links });
	const board = recipeStoryboard(chosen, guarded.pick, candidates, opts.sources, { links: opts.links, stills: opts.stills });
	if (board.slides.length < 2) {
		throw new Error(
			`I couldn't fill "${chosen.name}" from these sources${guarded.open.length ? ` (nothing for: ${guarded.open.join(", ")})` : ""}. Try another format, or add footage.`,
		);
	}
	return {
		recipe: chosen,
		slides: board.slides,
		slots: board.slots,
		open: guarded.open,
		notes: [...notes, ...guarded.notes],
		caption: guarded.pick.caption,
		review,
		generated: board.generated,
	};
}

// ─── The draft: what a swap needs ────────────────────────────────────────────

/** What the draft keeps beside its slides so a slot can be swapped later. */
export interface RecipeDraftMeta {
	id: string;
	name: string;
	/** The whole recipe when the Director wrote it, so it can be saved as a style. */
	invented?: StyleRecipe;
	slots: Array<{
		role: string;
		fill: SlotFill;
		slide: number;
		alternates: Array<{
			provider: string;
			fileId: string;
			name?: string;
			url?: string;
			fromSec: number;
			toSec: number;
			text: string;
		}>;
	}>;
}

export function recipeDraftMeta(plan: RecipePlan, sources: readonly EvidenceSource[]): RecipeDraftMeta {
	return {
		id: plan.recipe.id,
		name: plan.recipe.name,
		...(plan.recipe.invented ? { invented: plan.recipe } : {}),
		slots: plan.slots.map((s) => ({
			role: s.role,
			fill: s.fill,
			slide: s.slide,
			alternates: s.alternates.map((a) => {
				const file = sources[a.source].file;
				return {
					provider: file.provider,
					fileId: file.fileId,
					name: file.name,
					url: file.url,
					fromSec: a.fromSec,
					toSec: a.toSec,
					text: a.text,
				};
			}),
		})),
	};
}

export function parseRecipeDraftMeta(raw: unknown): RecipeDraftMeta | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.id !== "string" || typeof r.name !== "string" || !Array.isArray(r.slots)) return null;
	return raw as RecipeDraftMeta;
}

/** "swap the hook", "another payoff", "different proof": the slot a request wants changed. */
export function swapRequestSlot(request: string, meta: RecipeDraftMeta): number {
	const text = request.toLowerCase();
	if (!/\b(swap|another|different|change|replace|other|alternate|alternative)\b/.test(text)) return -1;
	let best = -1;
	let bestLen = 0;
	meta.slots.forEach((s, i) => {
		if (s.fill === "clip" && text.includes(s.role) && s.role.length > bestLen) {
			best = i;
			bestLen = s.role.length;
		}
	});
	return best;
}

/**
 * The draft's slides with one clip slot playing its next alternate; the
 * moment it replaced goes to the back of that slot's alternates, so asking
 * again walks through them. Null when the slot has none.
 */
export function swapRecipeSlot(
	slides: readonly SlidePlanItem[],
	meta: RecipeDraftMeta,
	slotIndex: number,
): { slides: SlidePlanItem[]; meta: RecipeDraftMeta; now: RecipeDraftMeta["slots"][number]["alternates"][number] } | null {
	const slot = meta.slots[slotIndex];
	const slide = slot ? slides[slot.slide] : undefined;
	if (!slot || !slide || slot.fill !== "clip" || slot.alternates.length === 0) return null;
	const [next, ...rest] = slot.alternates;
	const was = {
		provider: slide.sourceRef?.provider ?? next.provider,
		fileId: slide.sourceRef?.fileId ?? next.fileId,
		name: slide.sourceRef?.name,
		url: slide.videoUrl,
		fromSec: slide.fromSec ?? 0,
		toSec: slide.toSec ?? 0,
		text: "",
	};
	const swapped: SlidePlanItem = {
		...slide,
		videoUrl: next.url ?? slide.videoUrl,
		fromSec: next.fromSec,
		toSec: next.toSec,
		sourceRef: { provider: next.provider, fileId: next.fileId, ...(next.name ? { name: next.name } : {}) },
	};
	return {
		slides: slides.map((s, i) => (i === slot.slide ? swapped : s)),
		meta: {
			...meta,
			slots: meta.slots.map((s, i) => (i === slotIndex ? { ...s, alternates: [...rest, was] } : s)),
		},
		now: next,
	};
}

// ─── The request ─────────────────────────────────────────────────────────────

/** "Pick a style", "invent a format": the Director is asked to choose or write one. */
const CHOOSE_STYLE = /\b(pick|choose|suggest|invent|make up|come up with)\b[^.?!]{0,30}\b(style|format)\b/i;
/** A sales or pitch video with no style named: a style request only when there is footage to cut. */
const SALES_VIDEO =
	/\b(sales|pitch|promo|promotional)\s+(video|clip|reel|short)\b|\bpitch\b[^.?!]{0,30}\b(product|offer|service)\b/i;

export type RecipeAsk = "named" | "choose" | "sales" | null;

/** How the request asks for a style: by name, by asking for one to be chosen or written, or as a sales video. */
export function recipeAsk(request: string, saved: StyleRecipe[] = []): RecipeAsk {
	const named = recipeFromRequest(request, saved);
	if (named) {
		return /\b(make|create|build|cut|turn|give|do|want|video|clip|reel|short)\b/i.test(request) ? "named" : null;
	}
	if (CHOOSE_STYLE.test(request)) return "choose";
	return SALES_VIDEO.test(request) ? "sales" : null;
}

/** Whether the request asks for a video in a style: one it names, or one to be chosen or invented. */
export function wantsRecipeVideo(request: string, saved: StyleRecipe[] = []): boolean {
	return recipeAsk(request, saved) !== null;
}

/** The first line of the reply: the format, how it was filled, what was left out. */
export function describeRecipeLead(plan: RecipePlan): string {
	const clips = plan.slots.filter((s) => s.fill === "clip").length;
	const slides = plan.slots.filter((s) => s.fill === "slide" || s.fill === "animation").length;
	const parts = [
		clips ? `${clips} moment${clips === 1 ? "" : "s"} of footage` : "",
		slides ? `${slides} text slide${slides === 1 ? "" : "s"}` : "",
		plan.generated ? `${plan.generated} generated shot${plan.generated === 1 ? "" : "s"}` : "",
	].filter(Boolean);
	const format = plan.recipe.invented ? `a format I wrote for this, "${plan.recipe.name}"` : `"${plan.recipe.name}"`;
	const swaps = plan.slots.filter((s) => s.alternates.length > 0).map((s) => s.role);
	return [
		`This uses ${format}: ${parts.join(", ")}.`,
		plan.open.length ? `Left out, with nothing to fill it: ${plan.open.join(", ")}.` : "",
		...plan.notes,
		swaps.length ? `Say "swap the ${swaps[0]}" to try another moment there.` : "",
		plan.recipe.invented ? `Say "save this style" to keep the format on the pipeline.` : "",
	]
		.filter(Boolean)
		.join(" ");
}
