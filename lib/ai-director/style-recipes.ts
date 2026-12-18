/**
 * Video styles as data. A recipe is an ordered list of slots; each slot says
 * what it is for, what kind of footage suits it, and how it may be filled.
 * The Director picks one, or writes its own in the same shape, and every
 * guard runs on built-in and invented recipes alike.
 */

import type { TypedLinkKind } from "@/lib/clip/links/types";
import { isTypedLinkKind } from "@/lib/clip/links/types";

/** How a slot gets its picture. */
export const SLOT_FILLS = ["clip", "video", "slide", "image", "animation"] as const;
export type SlotFill = (typeof SLOT_FILLS)[number];

/** Fills that are made rather than found. */
export const GENERATED_FILLS: readonly SlotFill[] = ["video", "image", "animation"];

/** What a clip in the slot should show. */
export const SLOT_FOOTAGE = ["talking", "screen", "product", "face", "person", "broll", "any"] as const;
export type SlotFootage = (typeof SLOT_FOOTAGE)[number];

export const RECIPE_FAMILIES = ["story", "creator", "sales"] as const;
export type RecipeFamily = (typeof RECIPE_FAMILIES)[number];

export interface RecipeSlot {
	/** Short name, unique in the recipe: "hook", "proof", "reason 2". */
	role: string;
	/** What the slot has to do, in a sentence. */
	brief: string;
	footage: SlotFootage;
	/** Allowed fills, most wanted first. */
	fills: SlotFill[];
	/**
	 * Shown as evidence (a customer, a result, a price). Real footage only: a
	 * made-up version would be a fake review, so the slot stays empty instead.
	 */
	evidence?: boolean;
	/** Rough length in seconds, [shortest, longest]. */
	seconds?: [number, number];
	/** The slot before leads to this one this way (the question to its answer). */
	follows?: TypedLinkKind;
	/** May be left out when nothing fits. */
	optional?: boolean;
}

export interface StyleRecipe {
	id: string;
	name: string;
	family: RecipeFamily;
	summary: string;
	slots: RecipeSlot[];
	/** What the on-screen text does in this style, when it matters. */
	text?: string;
	/** Written by the Director or a user, not shipped. */
	invented?: boolean;
}

export const MIN_RECIPE_SLOTS = 2;
export const MAX_RECIPE_SLOTS = 7;

const ANY: SlotFill[] = ["clip", "video", "image", "slide"];
const SHOT: SlotFill[] = ["clip", "video", "image"];
const SAID: SlotFill[] = ["clip", "slide"];
const REAL: SlotFill[] = ["clip"];

function slot(
	role: string,
	brief: string,
	footage: SlotFootage,
	fills: SlotFill[],
	more: Partial<Pick<RecipeSlot, "evidence" | "seconds" | "follows" | "optional">> = {},
): RecipeSlot {
	return { role, brief, footage, fills: more.evidence ? REAL : fills, ...more };
}

/** The spec every pipeline starts from. */
export const HOOK_BODY_PAYOFF_ID = "hook-body-payoff";

export const STYLE_RECIPES: StyleRecipe[] = [
	{
		id: HOOK_BODY_PAYOFF_ID,
		name: "Hook, body, payoff",
		family: "story",
		summary: "A line that stops the scroll, the stretch that delivers on it, and the line that lands it.",
		slots: [
			slot("hook", "One line that makes the viewer need the next one.", "talking", SAID, { seconds: [2, 8] }),
			slot("body", "The stretch that delivers what the hook promised.", "talking", REAL, { seconds: [15, 60] }),
			slot("payoff", "The line that lands the point or says what to do.", "talking", SAID, {
				seconds: [2, 10],
				follows: "setup_payoff",
				optional: true,
			}),
		],
	},
	{
		id: "question-answer",
		name: "Question, then answer",
		family: "story",
		summary: "Someone asks what the viewer is wondering; someone answers it.",
		slots: [
			slot("question", "The question, asked plainly.", "talking", SAID, { seconds: [2, 10] }),
			slot("answer", "The answer, whole.", "talking", REAL, { seconds: [10, 60], follows: "question_answer" }),
		],
	},
	{
		id: "key-points",
		name: "Key points",
		family: "story",
		summary: "A hook, then the points as a bullet list beside a frame of the video or a picture, then the takeaway.",
		slots: [
			slot("hook", "One line that says why these points matter.", "talking", SAID, { seconds: [2, 8] }),
			slot("points", "Two to four points as a bullet list, with the moment they come from or a picture beside them.", "any", ["slide", "animation"], {
				seconds: [5, 20],
			}),
			slot("more points", "The rest of the points, when there are more than four.", "any", ["slide", "animation"], {
				seconds: [5, 20],
				optional: true,
			}),
			slot("takeaway", "The line that sums it up or says what to do.", "talking", SAID, { seconds: [2, 10], optional: true }),
		],
		text: "Bullets in the speaker's own words, short enough to read at a glance.",
	},

	// Creator formats.
	{
		id: "screen-zoom",
		name: "Screen zoom-in",
		family: "creator",
		summary: "A casual shot in a real setting that pushes in on a screen to show what is on it.",
		slots: [
			slot("setting", "Where we are: a class, a meeting, a desk.", "broll", SHOT, { seconds: [2, 5] }),
			slot("push in", "Close on the screen.", "screen", SHOT, { seconds: [3, 10] }),
			slot("what it shows", "The thing on the screen worth seeing.", "screen", SHOT, { seconds: [5, 20] }),
		],
		text: "One caption as the hook, over the first shot.",
	},
	{
		id: "get-ready",
		name: "Get ready with me",
		family: "creator",
		summary: "Routine footage with a story or advice told over it.",
		slots: [
			slot("routine start", "The routine begins.", "person", SHOT, { seconds: [3, 8] }),
			slot("story", "The story or advice, told while the routine goes on.", "talking", ANY, { seconds: [15, 45] }),
			slot("wrap", "Where it leaves the viewer.", "person", ANY, { seconds: [3, 8], optional: true }),
		],
	},
	{
		id: "prove-the-quote-wrong",
		name: "Prove the quote wrong",
		family: "creator",
		summary: "Open on a dismissive claim, then list what proves it wrong.",
		slots: [
			slot("the quote", "The dismissive claim, on screen or said.", "any", ["slide", "clip"], { seconds: [2, 5] }),
			slot("point 1", "The first thing that proves it wrong.", "any", ANY, { seconds: [4, 12], follows: "contradiction" }),
			slot("point 2", "The second.", "any", ANY, { seconds: [4, 12] }),
			slot("point 3", "The third.", "any", ANY, { seconds: [4, 12], optional: true }),
			slot("closer", "The line that settles it.", "any", ["clip", "slide"], { seconds: [2, 6], optional: true }),
		],
		text: "The quote in quotation marks; each point numbered.",
	},
	{
		id: "react-then-reveal",
		name: "React, then reveal",
		family: "creator",
		summary: "A face reacting under a text hook, then a cut to what they are reacting to.",
		slots: [
			slot("reaction", "A face reacting.", "face", SHOT, { seconds: [2, 5] }),
			slot("reveal", "What they were reacting to.", "any", SHOT, { seconds: [5, 25], follows: "setup_payoff" }),
		],
		text: "The hook as text over the reaction.",
	},
	{
		id: "day-in-my-life",
		name: "Day in my life",
		family: "creator",
		summary: "Time-stamped moments in the order they happened.",
		slots: [
			slot("morning", "How the day starts.", "person", SHOT, { seconds: [3, 10] }),
			slot("midday", "The middle of the day.", "person", SHOT, { seconds: [3, 10] }),
			slot("afternoon", "Later on.", "person", SHOT, { seconds: [3, 10] }),
			slot("evening", "How it ends.", "person", SHOT, { seconds: [3, 10], optional: true }),
		],
		text: "A time stamp on every moment.",
	},
	{
		id: "while-it-does",
		name: "I do this while it does that",
		family: "creator",
		summary: "Two parts: something leisurely, and the chore being handled meanwhile.",
		slots: [
			slot("leisure", "The person doing something they enjoy.", "person", SHOT, { seconds: [3, 10] }),
			slot("the chore", "The chore being handled without them.", "screen", SHOT, { seconds: [5, 20] }),
			slot("result", "The chore, done.", "any", ANY, { seconds: [2, 8], follows: "setup_payoff", optional: true }),
		],
	},
	{
		id: "tried-it-for-days",
		name: "Tried it for a number of days",
		family: "creator",
		summary: "A day-by-day log of a challenge, ending in a verdict.",
		slots: [
			slot("day one", "The start and the first impression.", "any", ANY, { seconds: [4, 12] }),
			slot("middle days", "What changed along the way.", "any", ANY, { seconds: [4, 15] }),
			slot("verdict", "What they think now.", "talking", SAID, { seconds: [3, 12], follows: "setup_payoff" }),
		],
		text: "The day number on every part.",
	},
	{
		id: "third-person-narrator",
		name: "Third-person narrator",
		family: "creator",
		summary: "A witty narrator introduces the person; the person breaks the fourth wall.",
		slots: [
			slot("introduction", "The narrator introduces the person.", "person", SHOT, { seconds: [3, 8] }),
			slot("joke beat", "The narrator makes light of how they get by.", "person", SHOT, { seconds: [4, 12] }),
			slot("fourth wall", "The person looks at the camera and answers back.", "face", SHOT, { seconds: [2, 6] }),
		],
		text: "Narration over every part but the last.",
	},
	{
		id: "work-with-me",
		name: "Work with me",
		family: "creator",
		summary: "A calm, good-looking session that shows the features in use.",
		slots: [
			slot("setting", "The desk, the light, the mood.", "broll", SHOT, { seconds: [3, 8] }),
			slot("in use 1", "A feature in use.", "screen", SHOT, { seconds: [4, 15] }),
			slot("in use 2", "Another.", "screen", SHOT, { seconds: [4, 15] }),
			slot("wind down", "The session ends.", "broll", SHOT, { seconds: [2, 6], optional: true }),
		],
	},
	{
		id: "side-by-side",
		name: "Side-by-side comparison",
		family: "creator",
		summary: "The same task done the usual ways and then this way.",
		slots: [
			slot("the task", "What has to get done.", "any", ANY, { seconds: [2, 6] }),
			slot("the others", "How the usual options handle it.", "screen", SHOT, { seconds: [4, 15] }),
			slot("this one", "How this handles it.", "screen", SHOT, { seconds: [5, 20], follows: "contradiction" }),
		],
	},
	{
		id: "friend-reveal",
		name: "Friend reveal",
		family: "creator",
		summary: "A playful reveal that someone else is already using it.",
		slots: [
			slot("setup", "Something looks off about what the friend is doing.", "person", SHOT, { seconds: [3, 8] }),
			slot("reveal", "They are using it too.", "person", SHOT, { seconds: [3, 12], follows: "setup_payoff" }),
		],
	},
	{
		id: "ranking-use-cases",
		name: "Ranking the use cases",
		family: "creator",
		summary: "A countdown of the best or funniest uses.",
		slots: [
			slot("number 3", "The third best use.", "any", ANY, { seconds: [4, 12] }),
			slot("number 2", "The second best.", "any", ANY, { seconds: [4, 12] }),
			slot("number 1", "The best.", "any", ANY, { seconds: [5, 15] }),
		],
		text: "The rank number on every part.",
	},
	{
		id: "let-it-do-what",
		name: "I let it do what?",
		family: "creator",
		summary: "Something personal is handed over; the twist is how it went.",
		slots: [
			slot("the hand-off", "What was handed over, and why that is risky.", "any", ANY, { seconds: [3, 10] }),
			slot("what happened", "What it did.", "any", ANY, { seconds: [5, 20] }),
			slot("the twist", "How it turned out.", "any", ANY, { seconds: [3, 10], follows: "setup_payoff" }),
		],
	},
	{
		id: "ranking-alternatives",
		name: "Ranking the alternatives",
		family: "creator",
		summary: "A countdown of the options in a category, ending on the favourite.",
		slots: [
			slot("number 3", "An option that is fine.", "any", ANY, { seconds: [3, 10] }),
			slot("number 2", "A better one.", "any", ANY, { seconds: [3, 10] }),
			slot("number 1", "The favourite, and why.", "any", ANY, { seconds: [5, 15] }),
		],
		text: "The rank number on every part.",
	},
	{
		id: "it-can-do-that",
		name: "It can do that",
		family: "creator",
		summary: "A casual tutorial: one use, the steps, the result.",
		slots: [
			slot("the use", "What it can do, said plainly.", "any", ANY, { seconds: [2, 6] }),
			slot("the steps", "How to do it.", "screen", SHOT, { seconds: [8, 30] }),
			slot("the result", "What you end up with.", "any", ANY, { seconds: [3, 8], follows: "setup_payoff", optional: true }),
		],
	},

	// Sales formats.
	{
		id: "problem-agitate-solve",
		name: "Problem, agitate, solve",
		family: "sales",
		summary: "Name the pain, show why it gets worse, give the fix.",
		slots: [
			slot("the pain", "The problem, in the viewer's words.", "any", ANY, { seconds: [3, 8] }),
			slot("it gets worse", "What it costs to leave it.", "any", ANY, { seconds: [4, 12] }),
			slot("the fix", "What solves it.", "any", ANY, { seconds: [5, 20], follows: "setup_payoff" }),
		],
	},
	{
		id: "before-and-after",
		name: "Before and after",
		family: "sales",
		summary: "Life before, the switch, life after.",
		slots: [
			slot("before", "How it was.", "any", ANY, { seconds: [3, 10] }),
			slot("the switch", "What changed.", "any", ANY, { seconds: [3, 10] }),
			slot("after", "How it is now.", "any", REAL, { seconds: [4, 15], evidence: true, follows: "setup_payoff" }),
		],
	},
	{
		id: "objection-crusher",
		name: "Objection crusher",
		family: "sales",
		summary: "One objection, answered, with proof.",
		slots: [
			slot("the objection", "The doubt, said the way a buyer says it.", "any", ["slide", "clip"], { seconds: [2, 6] }),
			slot("the answer", "The answer to it.", "talking", SAID, { seconds: [5, 25], follows: "question_answer" }),
			slot("proof", "Someone or something that shows the answer holds.", "any", REAL, {
				seconds: [4, 15],
				evidence: true,
				follows: "claim_proof",
				optional: true,
			}),
		],
	},
	{
		id: "testimonial-stack",
		name: "Testimonial stack",
		family: "sales",
		summary: "Short lines from customers, one after another, then the offer.",
		slots: [
			slot("customer 1", "A customer says what it did for them.", "talking", REAL, { seconds: [3, 10], evidence: true }),
			slot("customer 2", "Another customer.", "talking", REAL, { seconds: [3, 10], evidence: true }),
			slot("customer 3", "A third.", "talking", REAL, { seconds: [3, 10], evidence: true, optional: true }),
			slot("the offer", "What to do next.", "any", ["slide", "clip"], { seconds: [2, 6] }),
		],
	},
	{
		id: "thirty-second-demo",
		name: "Thirty-second demo",
		family: "sales",
		summary: "The task, doing it, the result.",
		slots: [
			slot("the task", "What we are about to do.", "any", ["slide", "clip"], { seconds: [2, 5] }),
			slot("doing it", "The product doing it, start to finish.", "screen", REAL, { seconds: [10, 25], evidence: true }),
			slot("the result", "What came out.", "any", ["clip", "slide"], { seconds: [2, 6], follows: "setup_payoff", optional: true }),
		],
	},
	{
		id: "founder-story",
		name: "Founder story",
		family: "sales",
		summary: "Why it was built, the turning point, what it is now.",
		slots: [
			slot("why", "The problem the founder ran into.", "talking", REAL, { seconds: [5, 15], evidence: true }),
			slot("turning point", "The moment it changed.", "talking", ["clip", "slide", "image"], { seconds: [4, 12] }),
			slot("now", "What it is today.", "any", ANY, { seconds: [4, 12], follows: "setup_payoff" }),
		],
	},
	{
		id: "feature-benefit-proof",
		name: "Feature, benefit, proof",
		family: "sales",
		summary: "What it does, why the viewer cares, someone it worked for.",
		slots: [
			slot("feature", "What it does.", "any", ANY, { seconds: [3, 10] }),
			slot("benefit", "Why that matters to the viewer.", "any", ANY, { seconds: [3, 10] }),
			slot("proof", "Someone it worked for.", "talking", REAL, { seconds: [4, 15], evidence: true, follows: "claim_proof" }),
		],
	},
	{
		id: "old-way-new-way",
		name: "Us versus the old way",
		family: "sales",
		summary: "The old way, what it costs, the new way.",
		slots: [
			slot("the old way", "How people do it today.", "any", ANY, { seconds: [3, 10] }),
			slot("the cost", "What that costs them.", "any", ANY, { seconds: [3, 10] }),
			slot("the new way", "How it goes with this.", "any", ANY, { seconds: [5, 20], follows: "contradiction" }),
		],
	},
	{
		id: "myth-versus-fact",
		name: "Myth versus fact",
		family: "sales",
		summary: "A common belief, the fact, what to do about it.",
		slots: [
			slot("the myth", "What people believe.", "any", ["slide", "clip"], { seconds: [2, 6] }),
			slot("the fact", "What is true, from someone who knows.", "talking", REAL, {
				seconds: [5, 20],
				evidence: true,
				follows: "contradiction",
			}),
			slot("what to do", "The next step.", "any", ["slide", "clip"], { seconds: [2, 6], optional: true }),
		],
		text: "\"Myth\" and \"Fact\" as labels.",
	},
	{
		id: "rapid-fire-questions",
		name: "Rapid-fire questions",
		family: "sales",
		summary: "The questions buyers ask, each with a short answer.",
		slots: [
			slot("question 1", "The first question.", "any", ["slide", "clip"], { seconds: [1, 4] }),
			slot("answer 1", "Its answer.", "talking", REAL, { seconds: [3, 12], evidence: true, follows: "question_answer" }),
			slot("question 2", "The second question.", "any", ["slide", "clip"], { seconds: [1, 4] }),
			slot("answer 2", "Its answer.", "talking", REAL, { seconds: [3, 12], evidence: true, follows: "question_answer" }),
			slot("question 3", "The third question.", "any", ["slide", "clip"], { seconds: [1, 4], optional: true }),
			slot("answer 3", "Its answer.", "talking", REAL, {
				seconds: [3, 12],
				evidence: true,
				follows: "question_answer",
				optional: true,
			}),
		],
	},
	{
		id: "case-study",
		name: "Case study",
		family: "sales",
		summary: "The situation, what they did, the number.",
		slots: [
			slot("the situation", "Where the customer started.", "any", ANY, { seconds: [3, 10] }),
			slot("what they did", "What they changed.", "any", ANY, { seconds: [4, 15] }),
			slot("the number", "The result, stated by the source.", "talking", REAL, {
				seconds: [3, 10],
				evidence: true,
				follows: "claim_proof",
			}),
		],
	},
	{
		id: "three-reasons",
		name: "Three reasons",
		family: "sales",
		summary: "Three reasons, then what to do.",
		slots: [
			slot("reason 1", "The first reason.", "any", ANY, { seconds: [4, 12] }),
			slot("reason 2", "The second.", "any", ANY, { seconds: [4, 12] }),
			slot("reason 3", "The third.", "any", ANY, { seconds: [4, 12] }),
			slot("call to action", "What to do now.", "any", ["slide", "clip"], { seconds: [2, 5], optional: true }),
		],
		text: "Each reason numbered.",
	},
	{
		id: "value-stack",
		name: "Value stack",
		family: "sales",
		summary: "What you get, what each part is worth, the price.",
		slots: [
			slot("what you get", "Everything that is included.", "any", ANY, { seconds: [4, 15] }),
			slot("what it is worth", "What the parts would cost apart.", "any", ["clip", "slide"], { seconds: [3, 10] }),
			slot("the price", "The price, as the seller states it.", "talking", REAL, {
				seconds: [2, 8],
				evidence: true,
				follows: "setup_payoff",
			}),
		],
	},
	{
		id: "offer-and-deadline",
		name: "Offer and deadline",
		family: "sales",
		summary: "The offer, what is included, when it ends.",
		slots: [
			slot("the offer", "The offer, as the seller states it.", "talking", REAL, { seconds: [3, 10], evidence: true }),
			slot("what is included", "What comes with it.", "any", ANY, { seconds: [4, 15] }),
			slot("the deadline", "When it ends and what to do.", "any", ["clip", "slide"], { seconds: [2, 6] }),
		],
	},
	{
		id: "first-look",
		name: "First look",
		family: "sales",
		summary: "Opening it, the first impression, the verdict.",
		slots: [
			slot("opening it", "It comes out of the box, or opens for the first time.", "product", SHOT, { seconds: [3, 10] }),
			slot("first impression", "What stands out.", "any", ANY, { seconds: [4, 15] }),
			slot("verdict", "Worth it or not, and for whom.", "talking", SAID, { seconds: [3, 10], follows: "setup_payoff" }),
		],
	},
];

export function recipeById(id: string | null | undefined, extra: StyleRecipe[] = []): StyleRecipe | null {
	if (!id) return null;
	const want = id.trim().toLowerCase();
	return [...extra, ...STYLE_RECIPES].find((r) => r.id === want) ?? null;
}

function slug(s: string): string {
	return s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
}

function cleanText(v: unknown, max: number): string {
	return typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function cleanSeconds(v: unknown): [number, number] | undefined {
	if (!Array.isArray(v) || v.length !== 2) return undefined;
	const lo = Number(v[0]);
	const hi = Number(v[1]);
	if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo <= 0 || hi < lo) return undefined;
	return [Math.min(lo, 120), Math.min(hi, 180)];
}

/**
 * A recipe someone wrote (the Director, a user, an MCP caller) brought into
 * the shipped shape, or null when it cannot be one. Evidence slots are held
 * to real footage whatever the writer asked for.
 */
export function normalizeRecipe(raw: unknown): StyleRecipe | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const name = cleanText(r.name, 60);
	if (!name) return null;
	const rawSlots = Array.isArray(r.slots) ? r.slots : [];
	const slots: RecipeSlot[] = [];
	const seen = new Set<string>();
	for (const item of rawSlots) {
		if (!item || typeof item !== "object") continue;
		const s = item as Record<string, unknown>;
		let role = cleanText(s.role, 40).toLowerCase();
		if (!role) continue;
		if (seen.has(role)) role = `${role} ${slots.length + 1}`;
		seen.add(role);
		const evidence = s.evidence === true;
		const asked = Array.isArray(s.fills)
			? s.fills.filter((f): f is SlotFill => (SLOT_FILLS as readonly string[]).includes(f as string))
			: [];
		const fills = evidence ? REAL : asked.length > 0 ? [...new Set(asked)] : ANY;
		const footage = (SLOT_FOOTAGE as readonly string[]).includes(s.footage as string)
			? (s.footage as SlotFootage)
			: "any";
		const out: RecipeSlot = { role, brief: cleanText(s.brief, 200) || role, footage, fills };
		if (evidence) out.evidence = true;
		const seconds = cleanSeconds(s.seconds);
		if (seconds) out.seconds = seconds;
		if (isTypedLinkKind(s.follows) && slots.length > 0) out.follows = s.follows;
		if (s.optional === true) out.optional = true;
		slots.push(out);
		if (slots.length === MAX_RECIPE_SLOTS) break;
	}
	if (slots.length < MIN_RECIPE_SLOTS) return null;
	// A recipe of nothing but optional slots is no recipe.
	if (slots.every((s) => s.optional)) slots[0].optional = undefined;
	const family = (RECIPE_FAMILIES as readonly string[]).includes(r.family as string)
		? (r.family as RecipeFamily)
		: "story";
	const id = slug(cleanText(r.id, 60) || name);
	if (!id) return null;
	const out: StyleRecipe = {
		id,
		name,
		family,
		summary: cleanText(r.summary, 240) || name,
		slots: slots.map((s) => {
			const copy = { ...s };
			if (copy.optional === undefined) delete copy.optional;
			return copy;
		}),
	};
	const text = cleanText(r.text, 200);
	if (text) out.text = text;
	if (r.invented !== false) out.invented = true;
	return out;
}

/** Saved styles on a pipeline: normalised, ids kept clear of the shipped ones. */
export function normalizeSavedRecipes(raw: unknown): StyleRecipe[] {
	if (!Array.isArray(raw)) return [];
	const out: StyleRecipe[] = [];
	const taken = new Set(STYLE_RECIPES.map((r) => r.id));
	for (const item of raw) {
		const r = normalizeRecipe(item);
		if (!r) continue;
		let id = r.id;
		for (let n = 2; taken.has(id); n++) id = `${r.id}-${n}`;
		taken.add(id);
		out.push({ ...r, id, invented: true });
		if (out.length === 24) break;
	}
	return out;
}

/** The pipeline's `agent.savedStyles` as recipes: objects, or JSON strings when set through pipeline_update_setting. */
export function savedRecipesFromSetting(raw: unknown): StyleRecipe[] {
	if (!Array.isArray(raw)) return [];
	return normalizeSavedRecipes(
		raw.map((item) => {
			if (typeof item !== "string") return item;
			try {
				return JSON.parse(item);
			} catch {
				return null;
			}
		}),
	);
}

/** What the sources in scope can offer a recipe. */
export interface RecipeSupply {
	/** Kinds of footage the analysed sources hold. "any" is implied by any of them. */
	footage: ReadonlySet<SlotFootage>;
	/** Generated fills may be used (the pipeline allows it). */
	generated: boolean;
}

export type SlotVerdict = "clip" | "slide" | "generated" | "open";

export interface RecipeFit {
	recipe: StyleRecipe;
	slots: Array<{ role: string; verdict: SlotVerdict }>;
	/** Every required slot has a way to be filled. */
	fillable: boolean;
	/** Slots that would have to be generated. */
	generated: number;
	/** Required slots nothing can fill, by role. */
	open: string[];
}

function hasFootage(supply: RecipeSupply, want: SlotFootage): boolean {
	if (supply.footage.size === 0) return false;
	if (want === "any") return true;
	if (supply.footage.has(want)) return true;
	// A face is a person; a talking head is both.
	if (want === "person") return supply.footage.has("face") || supply.footage.has("talking");
	if (want === "face") return supply.footage.has("talking");
	return false;
}

/** How each slot of a recipe would be filled from what the scope holds. */
export function fitRecipe(recipe: StyleRecipe, supply: RecipeSupply): RecipeFit {
	const slots: RecipeFit["slots"] = [];
	const open: string[] = [];
	let generated = 0;
	for (const s of recipe.slots) {
		let verdict: SlotVerdict = "open";
		if (s.fills.includes("clip") && hasFootage(supply, s.footage)) verdict = "clip";
		else if (!s.evidence && s.fills.includes("slide")) verdict = "slide";
		else if (!s.evidence && supply.generated && s.fills.some((f) => GENERATED_FILLS.includes(f))) {
			verdict = "generated";
			generated += 1;
		}
		if (verdict === "open" && !s.optional) open.push(s.role);
		slots.push({ role: s.role, verdict });
	}
	return { recipe, slots, fillable: open.length === 0, generated, open };
}

/** Recipes the scope can fill, the ones needing the least generating first. */
export function fillableRecipes(supply: RecipeSupply, extra: StyleRecipe[] = []): RecipeFit[] {
	return [...extra, ...STYLE_RECIPES]
		.map((r) => fitRecipe(r, supply))
		.filter((f) => f.fillable)
		.sort((a, b) => a.generated - b.generated);
}

/** One line per recipe, for a prompt. */
export function recipeMenu(fits: RecipeFit[]): string {
	return fits
		.map((f) => {
			const slots = f.recipe.slots.map((s) => `${s.role}${s.optional ? "?" : ""}`).join(" > ");
			const made = f.generated > 0 ? ` (${f.generated} generated)` : "";
			return `- ${f.recipe.id}: ${f.recipe.summary} [${slots}]${made}`;
		})
		.join("\n");
}

/** A request that names a style ("make a testimonial stack", "ranking video"). */
export function recipeFromRequest(request: string, extra: StyleRecipe[] = []): StyleRecipe | null {
	const text = ` ${request.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
	let best: StyleRecipe | null = null;
	let bestLen = 0;
	for (const r of [...extra, ...STYLE_RECIPES]) {
		for (const label of [r.name, r.id.replace(/-/g, " ")]) {
			const needle = ` ${label.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
			if (needle.trim().length >= 6 && text.includes(needle) && needle.length > bestLen) {
				best = r;
				bestLen = needle.length;
			}
		}
	}
	return best;
}
