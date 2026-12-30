/**
 * What the user wants, before any model writes anything.
 *
 * Regexes first: a slideshow, a clip, a post, an edit, a
 * question. They cover almost every message and cost nothing. Only a message
 * none of them reads goes to one schema-held completion over the `Intent`
 * enum, so a 4B never chooses among five hundred tools to work out what the
 * chat is for.
 */

import type { StructuredCompleteFn } from "./structured";
import { completeStructuredWith, StructuredOutputError } from "./structured";
import { asksHow, givesOrder, politeOrder } from "./phrasing";
import { deckTargetSeconds, wantsSlideDeck } from "./slide-deck";
import { INTENT_SCHEMA, type DetectedIntent, validateIntent } from "./storyboard-schema";

export interface IntentContext {
	/** Tool notes from earlier turns. A thread in progress is not a new request. */
	transcript?: string;
	/** Files picked or selected under Sources. */
	hasFiles?: boolean;
	/** A page, feed item, or pasted text is already in hand. */
	hasTextSources?: boolean;
	/** A pipeline is chosen, so a render or post has somewhere to go. */
	hasPipeline?: boolean;
}

/** The user wants a video made, so the wizard (not the help text) answers. Moved from the chat. */
export function wantsPipeline(text: string): boolean {
	const t = text.toLowerCase();
	if (/\bpipeline\b/.test(t)) return true;
	return (
		(/\b(make|create|build|generate|produce|set ?up|start)\b/.test(t) &&
			/\b(video|clip|reel|short|deck|slideshow)s?\b/.test(t)) ||
		// Spanish: "crea un video", "haz unos clips", "arma una presentación".
		(/\b(haz|hazme|crea|créame|creame|genera|arma|produce|configura|empieza)\b/.test(t) &&
			/\b(videos?|clips?|reels?|shorts?|presentaci[oó]n(es)?)\b/.test(t))
	);
}

const PLATFORM =
	/\b(tiktok|instagram|reels?|youtube|shorts|x|twitter|linkedin|facebook|threads|pinterest)\b/i;
const EDIT_VERB =
	/\b(change|set|make|add|remove|delete|move|swap|replace|rename|trim|cut|crop|speed|slow|zoom|recolor|restyle|shorten|lengthen|bold|caption|subtitle|mute|fade|translate|turn)\b/i;
const EDIT_OBJECT =
	/\b(slide|clip|scene|text|title|heading|caption|subtitle|color|colour|font|track|layer|audio|music|sound|background|logo|transition|frame|timeline|template)s?\b/i;
/** Motion graphics over the video (floating clips, keyword pops, lower thirds): an edit, done with the editor's graphic tools. */
const GRAPHICS =
	/\b(add (some |the |motion )?graphics|motion graphics|graphics pass|auto graphics|animate|floating clips?|swirl|pop in|b-?roll)\b/i;
const GRAPHICS_NAMED = /\b(motion graphics|add (some |the )?graphics|graphics pass|auto graphics|floating clips?|keyword pops?|lower thirds?)\b/i;
const HOW_TO = /\b(how (do|can|should|would) (i|we|you)|how to|what (is|are|does)|what's)\b/i;
/** "Animate this picture" is image-to-video, not a graphic. */
const ANIMATE_PICTURE = /\banimate (this |the |my |that )?(image|picture|photo|still|logo)\b/i;
/** "Look at the canvas", "how does the title look": a look at the video being edited, which a tool does (media_understand over the canvas). */
const LOOK_AT_EDIT =
	/\b(look(ing)? at|check|review|inspect|describe|screenshot( of)?)\b[^.?!]*\b(canvas|preview|frame|my (video|edit)|the (video|edit|result))\b|\bhow (does|do) (it|this|the (video|canvas|title|text|slide|caption|edit)s?) look\b/i;
const QUESTION_START =
	/^(what|how|why|which|who|when|where|is|are|do|does|did|should|would|could|can|will|tell me|explain|describe)\b/i;

/** A question by its first word. */
const ASKS = /^(?:(?:what|which|who|whose|when|where|why|how)\b|(?:does|did)\b|do\b.*\?\s*$)/i;

/** The message asks something and orders nothing. */
function isQuestion(text: string): boolean {
	if (givesOrder(text)) return false;
	return (
		ASKS.test(text) ||
		/\b(how (do|can|should) (i|we|you)|how to|what is|what's|what are|where (is|do)|can (i|you)|explain)\b/i.test(text) ||
		(QUESTION_START.test(text) && !EDIT_VERB.test(text))
	);
}

function wantsVoice(text: string): boolean | undefined {
	if (/\b(no voice|without (a )?voice|silent|no narration)\b/i.test(text)) return false;
	if (/\b(voice|narrat\w*|voiceover|voice-over|read (it|them) out|spoken)\b/i.test(text)) return true;
	return undefined;
}

/** The intent a regex can read, or null when a model has to. */
export function detectIntentHeuristic(request: string, ctx: IntentContext = {}): DetectedIntent | null {
	const text = request.trim();
	if (!text) return null;
	const order = politeOrder(text);
	if (order) return detectIntentHeuristic(order, ctx);
	// A URL's path says nothing about intent ("/post", "/clips").
	const lower = text.toLowerCase().replace(/https?:\/\/\S+/g, " ");
	const seconds = deckTargetSeconds(text) ?? undefined;
	const voice = wantsVoice(text);
	const base = (intent: DetectedIntent["intent"]): DetectedIntent => ({
		intent,
		...(seconds ? { lengthSeconds: seconds } : {}),
		...(voice !== undefined ? { wantsVoice: voice } : {}),
	});

	// Before every order below: they go by the words, and "How do I delete a clip?" has the words of one.
	if (asksHow(lower)) return base("question");
	if (wantsSlideDeck(text, undefined, { textSources: ctx.hasTextSources })) return base("slideshow");
	if (/\b(talking (video|avatar|head|clip)|avatar video|ai (talking|presenter|spokesperson))\b/i.test(lower)) {
		return base("talking_avatar");
	}
	if (/\b(step[- ]by[- ]step|screen (recording|steps|capture)|tutorial video|walkthrough video)\b/i.test(lower)) {
		return base("screen_steps");
	}
	if (/\b(b-?roll|voice ?over video|stock footage)\b/i.test(lower)) return base("broll_vo");
	if (
		/\b(post|publish|schedule|approve|queue it|share it)\b/i.test(lower) &&
		(PLATFORM.test(lower) || /\b(schedule|approve|posts?)\b/i.test(lower))
	) {
		return base("publish");
	}
	if (LOOK_AT_EDIT.test(lower)) return base("edit");
	// A named graphic ("floating clip", "motion graphics") before the clip branch reads "clip" as a cut.
	if (GRAPHICS_NAMED.test(lower) && !HOW_TO.test(lower)) return base("edit");
	if (
		/\b(clip|clips|clipping|best (moments?|parts?|bits?)|hooks?|highlights?|short-?form|shorts)\b/i.test(lower) &&
		/\b(clip|cut|find|pull|make|create|get|turn|extract|generate|the best)\b/i.test(lower) &&
		!EDIT_OBJECT.test(lower.replace(/\bclips?\b/g, "")) &&
		// "What happens when I delete a clip?" is about a clip on the timeline.
		!(ASKS.test(lower) && /\b(add|delete|move|mute|remove|rename|replace|split|swap|trim)\b/i.test(lower))
	) {
		return base("clip");
	}
	if (isQuestion(lower)) return base(/\?\s*$/.test(text) || QUESTION_START.test(text) ? "question" : "help");
	if (GRAPHICS.test(lower) && !ANIMATE_PICTURE.test(lower)) return base("edit");
	if (EDIT_VERB.test(lower) && EDIT_OBJECT.test(lower)) return base("edit");
	if (/\b(ai video|generate a video|animate|image to video)\b/i.test(lower)) return base("edit");
	return null;
}

const INTENT_SYSTEM =
	"You sort a request to a video studio assistant into one intent. Reply with JSON only.";

function buildIntentPrompt(request: string, ctx: IntentContext): string {
	const facts = [
		ctx.hasFiles ? "The user has source videos picked." : "No source video is picked.",
		ctx.hasPipeline ? "A pipeline is chosen." : "No pipeline is chosen yet.",
	].join(" ");
	return `${facts}
USER: ${request.trim()}

Intents: slideshow (a narrated slide video from notes, a page, or sources), talking_avatar (an AI presenter speaks a script), broll_vo (footage under a voiceover), clip_wrap (a clip of their video with an intro and outro), screen_steps (a step-by-step screen tutorial), clip (cut the best moments out of their video), edit (change something in an open video or plan, including adding motion graphics over it), publish (post, schedule, or approve a finished video), find (look in their own videos and files for a moment, a person, a thing or something said; put what to look for in sourceHint), question (they want an answer, not work), help (how to do something themselves).
Reply with JSON only: {"intent":"slideshow","lengthSeconds":45,"wantsVoice":true,"sourceHint":null}`;
}

/** The model's reading of a request. Throws `StructuredOutputError` when no usable answer came. */
export function askIntent(request: string, ctx: IntentContext, complete: StructuredCompleteFn): Promise<DetectedIntent> {
	return completeStructuredWith(complete, {
		prompt: buildIntentPrompt(request, ctx),
		systemPrompt: INTENT_SYSTEM,
		maxTokens: 80,
		temperature: 0.1,
		schema: INTENT_SCHEMA,
		validate: validateIntent,
	});
}

/**
 * Regex first, then one constrained completion. When even that fails, the
 * request is treated as an edit: the tool path asks its own question.
 */
export async function detectIntent(
	request: string,
	ctx: IntentContext,
	complete: StructuredCompleteFn,
): Promise<DetectedIntent> {
	const quick = detectIntentHeuristic(request, ctx);
	if (quick) return quick;
	try {
		return await askIntent(request, ctx, complete);
	} catch (err) {
		if (err instanceof StructuredOutputError) return { intent: "edit" };
		throw err;
	}
}
