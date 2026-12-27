/**
 * What the social copy of a video nobody speaks in is written from: the words
 * the video shows, or the slides that were planned for it.
 *
 * Pure: the server's text job and a page's own one both ask it.
 */

import { readableLines } from "@/lib/bulk-generate/local-post-copy";
import { groupForQueueItem } from "@/lib/clip/copy-context";
import { type GroundingChoice, MIN_GROUNDING_WORDS } from "@/lib/social/copy-text";
import type { PlannedSlide } from "@/lib/video-template/types";
import { plannedSlidesFromGroup } from "./planned-slides";

export function silentSlideshowTranscript(
	slides: Array<Pick<PlannedSlide, "heading" | "body" | "narration">> | undefined,
	ctaLine?: string,
): string {
	const parts: string[] = [];
	for (const slide of slides ?? []) {
		const heading = (slide.heading ?? "").trim();
		const spoken = (slide.narration ?? "").trim();
		const body = (slide.body ?? "").trim();
		if (heading) parts.push(heading);
		if (spoken && spoken !== heading) parts.push(spoken);
		else if (body) parts.push(body.replace(/\n+/g, ". "));
	}
	// A call to action is not what a video is about. On its own it came out as
	// "Short Clip With a Quick Call to Follow for More Videos" (2026-12-26).
	if (parts.length === 0) return "";
	const cta = (ctaLine ?? "").trim();
	if (cta && !parts.some((p) => p.includes(cta))) parts.push(cta);
	return parts.join(". ").replace(/\s+/g, " ").trim();
}

/** The slides of the video template this queue item was made with, or null when it has none. */
export function slidesGrounding(
	social: Record<string, unknown>,
	groups: Parameters<typeof groupForQueueItem>[1],
	ctaLine?: string,
): GroundingChoice | null {
	const group = groupForQueueItem(social, groups);
	const slides = group ? plannedSlidesFromGroup(group as Parameters<typeof plannedSlidesFromGroup>[0]) : [];
	const text = silentSlideshowTranscript(slides, ctaLine);
	if (!text) return null;
	const words = silentSlideshowTranscript(slides).split(/\s+/).length;
	return {
		text,
		basis: "idea",
		lowConfidence: words < MIN_GROUNDING_WORDS,
		note: "No transcript for this clip; the copy was written from the words on its slides.",
	};
}

/**
 * How a sentence asks for something, as a video's last one does. A step of a how-to begins with the
 * same verbs ("Follow these three steps", "Click Export"), so the next word counts too.
 */
const ASKS = new RegExp(
	`^(?:(?:and|then|now|so|please) )*(?:${[
		"(?:subscribe|comment|dm|sign up|learn more|read more|see more|find out more|link in)\\b",
		"follow(?: (?:us|me|for|along|to|and|our|my)\\b| @|[^\\p{L}\\p{N}]*$)",
		"(?:like|share)(?: (?:this|it|if|and|with)\\b|[^\\p{L}\\p{N}]*$)",
		"(?:tag (?:a|someone|us|me|your)|message (?:us|me))\\b",
		"(?:tap|click|swipe) (?:here|below|up|to|the link)\\b",
		"visit (?:us\\b|our\\b|\\S+\\.[a-z]{2})",
		"(?:shop|buy|order|book|call|join|register|download) (?:(?:us|it|yours) )?(?:now|today|here)\\b",
	].join("|")})`,
	"iu",
);

function plain(text: string): string {
	return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Words a person reads. Japanese, Chinese and Thai put no spaces between them: two signs count as one. */
function wordsIn(text: string): number {
	const unspaced = /[\p{sc=Han}\p{scx=Hira}\p{scx=Kana}\p{sc=Thai}]/gu;
	const letters = text.replace(/[^\p{L}\p{N}\p{M}]+/gu, " ");
	const signs = letters.match(unspaced)?.length ?? 0;
	return Math.ceil(signs / 2) + letters.replace(unspaced, " ").split(/\s+/).filter(Boolean).length;
}

/** How many words of a line say what the video is about: not what it asks for, nor the pipeline's own call to action. */
function tellingWords(line: string, ctaLine?: string): number {
	const cta = plain(ctaLine ?? "");
	let count = 0;
	for (const sentence of line.match(/.+?(?:[.!?…]+(?=\s|$)|[。！？]+|$)/gu) ?? []) {
		const said = plain(sentence);
		if (ASKS.test(sentence.trim()) || (cta && cta.includes(said))) continue;
		count += wordsIn(cta ? said.replace(cta, " ") : said);
	}
	return count;
}

/** The most text handed to the writer: a slide deck on the timeline can hold pages. */
const MAX_SHOWN_CHARS = 4000;

/**
 * The words a video shows (lib/bulk-generate/local-post-copy.ts textsInEdit of the template it was
 * made from), after the title and summary known of it. Null when it shows none, or only asks for a
 * follow. Few words are little to go on, and so are any words over speech that could not be read
 * (`unheard`): there they are a title, not what is said.
 */
export function shownWordsGrounding(
	texts: readonly string[],
	opts: { idea?: string; ctaLine?: string; unheard?: boolean } = {},
): GroundingChoice | null {
	const lines = readableLines(texts);
	const telling = lines.reduce((sum, line) => sum + tellingWords(line, opts.ctaLine), 0);
	if (telling === 0) return null;
	const idea = (opts.idea ?? "").trim();
	const known = plain(idea);
	const text = [idea, ...lines.filter((line) => !known.includes(plain(line)))]
		.filter(Boolean)
		.map((line) => (/[.!?…,:;。！？]["'”’)\]]*$/u.test(line) ? line : `${line}.`))
		.join(" ")
		.slice(0, MAX_SHOWN_CHARS);
	const lowConfidence = opts.unheard === true || telling < MIN_GROUNDING_WORDS;
	return {
		text,
		basis: "idea",
		lowConfidence,
		note: `No transcript for this clip; the copy was written from the words on the video.${lowConfidence ? " Check it against the video." : ""}`,
	};
}

/** The clip was cut out of a recording, where someone most likely speaks. */
export function isCutFromRecording(item: { source_spans?: unknown }, social: Record<string, unknown>): boolean {
	const check = social.render_check as { expectsFootage?: unknown } | null | undefined;
	return (
		(Array.isArray(item.source_spans) && item.source_spans.length > 0) ||
		!!social.clip_id ||
		!!social.source_ref ||
		social.gen_start_sec != null ||
		check?.expectsFootage === true
	);
}

/**
 * What to write from once `chooseCopyGrounding` has looked for speech. Speech stays. Without it: the
 * words on this video, then the slides planned for its template (the same for every row of a table,
 * so second), then the title and summary alone.
 */
export function silentGrounding(
	found: GroundingChoice,
	video: {
		item: { source_spans?: unknown };
		social: Record<string, unknown>;
		/** The texts on it, in the order it shows them. */
		shown: readonly string[];
		groups?: Parameters<typeof groupForQueueItem>[1];
		ctaLine?: string;
	},
): GroundingChoice {
	if (found.basis === "clip" || found.basis === "source") return found;
	const shown = shownWordsGrounding(video.shown, {
		idea: found.text,
		ctaLine: video.ctaLine,
		unheard: isCutFromRecording(video.item, video.social),
	});
	if (shown && !shown.lowConfidence) return shown;
	const slides = found.basis === "none" ? slidesGrounding(video.social, video.groups, video.ctaLine) : null;
	return slides && !slides.lowConfidence ? slides : (shown ?? slides ?? found);
}
