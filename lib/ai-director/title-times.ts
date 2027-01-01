/**
 * "No title in the first 2 seconds", "hide the text after 10 seconds": a title is to go for a part of the time, and
 * stays for the rest. The whole title was deleted for it, and that told as done (Qwen 3.5 4B, 2026-12-31).
 *
 * Read only where every word is understood; what names a time and is not is asked back. Pure.
 */

import { looksIn } from "./asked-looks";
import { BESIDE, captionsNamed, HIDES, OFF } from "./captions-there";
import type { Row, Stretch } from "./closing-up";
import { saysATime, saysSomeSeconds } from "./part-of-time";
import { asksHow, asksSomething } from "./phrasing";
import { readPlaces, saysOnly } from "./place-words";
import type { Step } from "./plain-steps";
import { A_TEXT } from "./text-or-clip";
import { partsIn, timesIn } from "./times-said";
import { anyOf, saidWords } from "./translate-request";

const LEAST = 0.05;
const NOT_THERE = anyOf(
	"no|not|none|without|don t|do not|doesn t|shouldn t|should not|never|sin|ningun|sans|pas|aucun|senza|nessun|non|sem|nenhum|nao",
	"नहीं|मत|बिना|न हो|なし|無し|ない|出さないで|不要|别|別|没有|沒有|无|無|不(?=显示|顯示|出现|出現)",
);
/** "No title": whichever is seen then. "The title" is one of them. */
const NO_TITLE = new RegExp(`(?<!\\p{L})(?:no|any|zero|sin|ningun|sans|pas de|aucun|senza|nessun|sem|nenhum) (?:${A_TEXT.source})|(?:なし|無し|不要|没有|沒有|无|無|别|別|मत|नहीं|बिना)`, "u");
const SHOWN = anyOf(
	"show(?:n|s|ing)?|display(?:ed)?|appear(?:s|ing)?|seen|visible|have|there|be|muestr\\w*|mostr\\w*|aparezc\\w*|aparec\\w*|ve\\w*|affich\\w*|montr\\w*|apparai\\w*|voi\\w*|vis\\w*|appai\\w*|compai\\w*",
	"दिख[\\p{L}\\p{M}]*|आए|रहे|हो|表示(?:し|させ)?(?:て)?|出し?て?|見せ|显示|顯示|出现|出現|有",
);
const KNOWN = new RegExp([OFF, HIDES, NOT_THERE, SHOWN, A_TEXT, BESIDE].map(({ source }) => source).join("|"), "gu");
/** "The title and the first 2 seconds" are two things that go, "the title that starts at 3 seconds" is one of them. */
const BESIDE_THE_TIME = /(?<!\p{L})(?:and|y|et|ed?) (?:(?:the|los|las|les|i|gli|le|os|as) )?#p|#p (?:and|y|et|ed?)(?!\p{L})|(?:और|と|和|跟) ?#p|#p ?(?:और|と|和|跟)/u;
const WHICH_ONE = /(?<!\p{L})(?:that|which|que|qui|che)(?!\p{L})/u;
const UNTIL = anyOf("unti?ll?|till?|hasta|jusqu|fino|finche|ate", "तक|まで|直到|到");

const span = ({ start = 0, duration = 0 }: Row): Stretch => ({ start, end: start + duration });
const rounded = (value: number) => Math.round(value * 1000) / 1000;

/** When titles are to be off the screen. "when": a time is said that cannot be read. Null: the message says something else. */
export function titlesOff(request: string, duration: number): Stretch[] | "when" | null {
	const off = offWhen(request, duration);
	return off && off !== "when" ? off.parts : off;
}
function offWhen(request: string, duration: number): { parts: Stretch[]; comesThen: boolean } | "when" | null {
	const words = saidWords(request);
	// "The title at 3 seconds" is told by it, as "the clip at 3 seconds" is.
	if (!A_TEXT.test(words) || captionsNamed(request) || !saysATime(words.replace(new RegExp(A_TEXT.source, "gu"), "clip"))) return null;
	if (looksIn(request).size || asksHow(request) || asksSomething(request) || readPlaces(request).named.length) return null;
	const times = timesIn(words);
	// "Delete the title at the start" says which one.
	if (!times.times.length && !saysSomeSeconds(request)) return null;
	const told = partsIn(times, duration);
	const text = (told?.text ?? words).replace(/\s+/g, " ");
	const says = text.replace(/#p|\d+/g, " ").replace(HIDES, " no ").trim();
	// "Delete the first 2 seconds, not the title": two things are said, and one of them is to stay.
	const off = OFF.test(says);
	if (off === NOT_THERE.test(says.replace(new RegExp(OFF.source, "gu"), " ")) || BESIDE_THE_TIME.test(text) || WHICH_ONE.test(text)) return null;
	if (!told) return "when";
	// "Don't show the title until 5 seconds" wants to see it from then on, "delete the title before 5 seconds" does not.
	const comesThen = told.how === "before" && (UNTIL.test(words) || !off || SHOWN.test(says) || words.search(HIDES) >= 0);
	return saysOnly(says, KNOWN) ? { parts: told.parts.map(([start, end]) => ({ start, end })), comesThen } : off ? "when" : null;
}

/** What such a message comes to. "none": no title is seen then. A stretch: a title is seen before and after it, and none can be cut in two. */
export function titleSteps(request: string, duration: number, rows: readonly Row[], { title, several }: { title?: string; several: boolean }): Step[] | "when" | "none" | Stretch | null {
	const told = offWhen(request, duration);
	if (!told || told === "when") return told;
	const off = told.parts;
	const seen = rows.filter((row) => row.kind === "text" && off.some(({ start, end }) => span(row).start < end - LEAST && span(row).end > start + LEAST));
	if (!seen.length) return "none";
	// Of two, "the title" is the one that is meant, or the one that is seen beside that time too.
	const stays = (row: Row) => off.every(({ start, end }) => span(row).start < start - LEAST || span(row).end > end + LEAST);
	const those = several || seen.length === 1 || NO_TITLE.test(saidWords(request)) ? seen : seen.some(({ id }) => id === title) ? seen.filter(({ id }) => id === title) : seen.filter(stays);
	if (!those.length || (those !== seen && those.length > 1)) return null;
	const steps: Step[] = [];
	for (const row of those) {
		let { start, end } = span(row);
		// It was over by then, and had been deleted.
		if (told.comesThen && those.length === 1 && off.length === 1 && end <= off[0].end + LEAST) {
			const from = off[0].end;
			const until = Math.min(duration, ...rows.filter((one) => one.id !== row.id && one.kind === "text" && one.track === row.track && span(one).end > from).map((one) => span(one).start));
			if (until - from < 0.5) return "when";
			const shorter = until - from < end - start - LEAST;
			return [
				{ tool: "editor_edit_clip", args: { op: "move", clipId: row.id, time: rounded(from) }, says: `${row.id} begins at ${rounded(from)} s now` },
				...(shorter ? [{ tool: "editor_edit_clip", args: { op: "trim", clipId: row.id, inPoint: rounded(from), outPoint: rounded(until) }, says: `it is seen until ${rounded(until)} s` }] : []),
			];
		}
		for (const gap of off) {
			if (gap.end <= start + LEAST || gap.start >= end - LEAST) continue;
			const [before, after] = [gap.start > start + LEAST, gap.end < end - LEAST];
			if (before && after) return gap;
			if (before) end = gap.start;
			else start = after ? gap.end : end;
		}
		steps.push(
			end - start <= LEAST
				? { tool: "editor_edit_clip", args: { op: "delete", clipIds: [row.id] }, says: `deleted ${row.id}, which was seen only then` }
				: { tool: "editor_edit_clip", args: { op: "trim", clipId: row.id, inPoint: rounded(start), outPoint: rounded(end) }, says: `${row.id} is seen from ${rounded(start)} to ${rounded(end)} s now` },
		);
	}
	return steps;
}
