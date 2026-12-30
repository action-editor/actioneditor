/**
 * How a message is put: an order, an order in the asking form, or a question
 * about how something is done. English word rules without imports, shared by the
 * sorting (intent.ts), the slideshow shortcut (slide-deck.ts) and the look at
 * the canvas (canvas-look.ts). They only settle what the words make plain; the
 * rest goes to the model.
 *
 * The two readings that went wrong before: "Can you make the title red?" was
 * answered with an explanation, and "How do I delete a clip?" could start an
 * edit because it holds the words of one.
 */

/** Before the real start: "Hey, …", "ok so …", "and now …". */
const LEAD_IN = "(?:(?:hey|hi|hello|ok|okay|so|and|but|then|now|also)\\b[,!]?\\s+)*";

/** "Can you …", "Could you please …", "Can we …", at the start or after a remark. */
const POLITE = new RegExp(
	`(^|[,.;!?]\\s*)${LEAD_IN}(?:please\\s+)?(?:(?:can|could|will|would)\\s+you|(?:can|could)\\s+we)\\s+(?:(?:please|kindly|just|also|now|then|maybe)\\s+)*`,
	"i",
);
/** About something in particular: "the title", "some music", "a logo". */
const IN_PARTICULAR =
	/\b(please|the|this|that|these|those|it|its|them|my|our|her|his|their|some|all|every|each|both|another|an?)\b|\b(add|put) (captions|subtitles|text|music|sound)\b/i;
/** About such things in general: "captions to a video", "translate videos". */
const IN_GENERAL =
	/\b(to|on|from|in|into|for|of|with) (an?|any|other) (\w+ )?(video|clip|file|photo|picture|image|project)s?\b|(?<!\b(the|my|our|her|his|their|these|those|all|both|two|three) (\w+ )?)\b(videos|files|photos|pictures|images|projects)\b/i;

/**
 * "Can you make the title red?" as the order it is: "make the title red". Null
 * when the message asks what can be done at all ("Can you translate videos?"),
 * or is not put that way.
 */
export function politeOrder(text: string): string | null {
	const asked = POLITE.exec(text);
	if (!asked) return null;
	const order = text.slice(asked.index + asked[0].length);
	if (!IN_PARTICULAR.test(order) || (IN_GENERAL.test(order) && !/\bplease\b/i.test(text))) return null;
	return `${text.slice(0, asked.index)}${asked[1]}${order}`.replace(/\s*\?\s*$/, "").trim() || null;
}

const ORDER_VERBS =
	"change|set|make|create|add|remove|delete|move|swap|replace|rename|trim|split|cut|crop|put|write|translate|turn|mute|fade|hide|blur";
/** An order from its first word, whatever follows: "Add a text that says how to bake bread". */
const ORDER_FIRST = new RegExp(`^${LEAD_IN}(?:(?:please|just)\\s+)*(?:${ORDER_VERBS})\\b(?! (?:off|out)\\b)`, "i");
/** One in the next sentence: "Is the title too small? Make it bigger". */
const ORDER_NEXT = new RegExp(`[.;!?]\\s+(?:(?:and|then|so|please|just|if so,?)\\s+)*(?:${ORDER_VERBS})\\b(?! (?:off|out)\\b)`, "i");
/** The same, or behind a condition: "When the music starts, add a title". */
const ORDER_AFTER = new RegExp(ORDER_NEXT.source.replace("[.;!?]", "[,.;!?]"), "i");
/** Put like a question, and none: "How about a red title?", "Why don't you add music", "Do a crossfade". */
const SUGGESTS = /^(?:(?:how|what) about|why (?:not|don'?t (?:you|we)))\b|^do\b(?!.*\?\s*$)/i;
/** How something is done: "How do I …", "Is there a way to …", "Can I …", "Tell me how to …". */
const ASKS_HOW = new RegExp(
	`^${LEAD_IN}(?:please\\s+)?(?:${[
		// Not "How does the title look?". Not a title for a video either: "How to tie a tie, as a slideshow".
		"how (?:do|does|can|could|should|would)\\b(?!.*\\blooks?\\b)",
		"how to\\b(?!.*[,:;–—-]\\s*.*\\b(?:slide ?shows?|slides?|deck|video|reel|short)s?\\b)",
		"is there an?y? (?:\\w+ )?way\\b",
		"what(?:'s| is) the (?:\\w+ )?way\\b",
		"(?:may|should) i\\b",
		// "Can I get a slideshow about our prices?" orders one.
		"(?:can|could) i\\b(?! (?:please )?(?:get|have)\\b)",
		"(?:tell|show|teach) me how\\b",
		"explain how\\b",
		"i(?:'m| am|'ve been| was)? (?:wondering|(?:don'?t|do not) (?:know|understand|see)|(?:want|need) to (?:know|learn|understand)|(?:would|'d) like to (?:know|learn|understand)) how\\b",
	].join("|")})`,
	"i",
);
/** Words the person quotes say nothing about what they want: a title can read "How to bake bread". */
const QUOTED = /["“„«「『][^"”“»」』]*["”“»」』]/g;

export function said(text: string): string {
	return text.replace(QUOTED, " ").trim();
}

/** The message tells the app to do something, also behind a question or a condition. */
export function givesOrder(text: string): boolean {
	const words = said(text);
	return ORDER_FIRST.test(words) || ORDER_AFTER.test(words) || SUGGESTS.test(words);
}

const ORDER_WITHIN = new RegExp(`\\b(?:and|then|so|or)\\s+(?:(?:then|please|just|also)\\s+)*(?:${ORDER_VERBS})\\b(?! (?:off|out)\\b)`, "i");

/** The same, or in the middle of a sentence: "Check if the title covers her face and move it if so". */
export function givesOrderAnywhere(text: string): boolean {
	return givesOrder(text) || ORDER_WITHIN.test(said(text));
}

/** The message asks how something is done and orders nothing: it is answered in words. */
export function asksHow(text: string): boolean {
	const words = said(text);
	return ASKS_HOW.test(words) && !ORDER_NEXT.test(words);
}
