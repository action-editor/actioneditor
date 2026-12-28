/**
 * The words that go with a video made on this device (a guest's, or a
 * pipeline saved on this device only): a title, a description and hashtags,
 * shown in Publish → To review where an account's queue item would show its
 * social copy.
 *
 * Written from what the video already says, with no model call, so a run
 * never waits on a download: an idea made by Generate Ideas Now gives its
 * title, hook and caption (lib/pipeline/agent/local-doc-ideas.ts); any other
 * template gives the text on its slides. The person edits them in the panel.
 */

import { contentTitle } from "@/lib/social/copy-text";
import { normalizeMergeKey } from "./merge-keys";

export interface LocalPostCopy {
	title: string;
	description: string;
	hashtags: string[];
}

const STOP = new Set(
	(
		"a an and are as at be been but by can do does for from has have how i if in into is it its just like " +
		"more most my no not of on or our out so than that the their them then there these they this to too up " +
		"us was we were what when where which who why will with you your about after before every each over " +
		"under while also very really make makes made get gets keep keeps let lets one two three four five"
	).split(" "),
);

/** Up to `max` hashtags from the words a text uses most, longest first on a tie. */
export function hashtagsFrom(text: string, max = 4): string[] {
	const counts = new Map<string, number>();
	for (const raw of text.toLowerCase().match(/\p{Script=Latin}[\p{Script=Latin}\p{M}\p{N}-]{3,}/gu) ?? []) {
		const word = raw.replace(/-+/g, "");
		if (word.length < 4 || STOP.has(word)) continue;
		counts.set(word, (counts.get(word) ?? 0) + 1);
	}
	return [...counts.entries()]
		.sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))
		.slice(0, max)
		.map(([w]) => `#${w}`);
}

/** "Hiring Your First Engineer" → "#HiringYourFirstEngineer", when it reads as a tag. */
export function titleHashtag(title: string): string | null {
	const words = title.match(/[\p{Script=Latin}\p{N}][\p{Script=Latin}\p{M}\p{N}]*/gu) ?? [];
	if (words.length === 0 || words.length > 4) return null;
	const tag = words.map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join("");
	return tag.length >= 4 && tag.length <= 30 ? `#${tag}` : null;
}

function uniqueTags(tags: Array<string | null>, max: number): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const t of tags) {
		if (!t) continue;
		const key = t.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(t);
		if (out.length >= max) break;
	}
	return out;
}

/** Copy for a video made from a Generate Ideas Now idea. */
export function postCopyFromIdea(idea: {
	title: string;
	hook: string;
	points: string[];
	caption: string;
}): LocalPostCopy {
	const description = [idea.caption || idea.hook].filter(Boolean).join("\n\n").trim();
	const body = [idea.title, idea.hook, ...idea.points].join(" ");
	return {
		title: idea.title.trim(),
		description,
		hashtags: uniqueTags([titleHashtag(idea.title), ...hashtagsFrom(body, 5)], 5),
	};
}

/** Text a merge field holds that is not a URL, a colour or a number. */
function isReadable(value: string): boolean {
	const v = value.trim();
	return v.length > 2 && !/^https?:\/\//i.test(v) && !/^#[0-9a-f]{3,8}$/i.test(v) && !/^[\d.\s:%-]+$/.test(v);
}

/** What of these texts a person reads, in the same order: no address, colour or number, and nothing twice. */
export function readableLines(texts: readonly string[]): string[] {
	const lines: string[] = [];
	for (const raw of texts) {
		const t = raw.replace(/\s+/g, " ").trim();
		if (!isReadable(t) || lines.some((l) => l.toLowerCase() === t.toLowerCase())) continue;
		lines.push(t);
	}
	return lines;
}

/**
 * Copy for any other template: the first readable text is the title, the
 * rest the description, in the order the video shows them.
 */
export function postCopyFromTexts(label: string, texts: readonly string[]): LocalPostCopy {
	const lines = readableLines(texts);
	const title = (lines[0] ?? label).slice(0, 100);
	const description = lines.slice(1, 5).join("\n");
	return {
		title,
		description,
		hashtags: uniqueTags([titleHashtag(contentTitle(title)), ...hashtagsFrom(lines.join(" "), 5)], 5),
	};
}

/** The texts a template edit shows, in timeline order: its merge defaults and plain text clips. A hidden track shows nothing. */
export function textsInEdit(edit: unknown, values: Record<string, string> = {}): string[] {
	const e = edit as {
		merge?: Array<{ find?: string; replace?: string }>;
		timeline?: { tracks?: Array<{ clips?: Array<{ start?: number; asset?: { text?: unknown; html?: unknown }; openreelTrack?: { hidden?: unknown } }> }> };
	} | null;
	if (!e) return [];
	const merge = new Map<string, string>();
	for (const m of e.merge ?? []) if (m.find) merge.set(normalizeMergeKey(m.find.replace(/[{}\s]/g, "")), String(m.replace ?? ""));
	for (const [k, v] of Object.entries(values)) merge.set(normalizeMergeKey(k), v);
	const found: Array<{ start: number; text: string }> = [];
	for (const track of e.timeline?.tracks ?? []) {
		for (const clip of track.clips ?? []) {
			if (clip.openreelTrack?.hidden === true) continue;
			const { text: plain, html } = clip.asset ?? {};
			const raw = typeof plain === "string" ? plain : typeof html === "string" ? html.replace(/<[^>]+>/g, " ") : "";
			if (!raw) continue;
			const text = raw.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, key: string) => merge.get(normalizeMergeKey(key)) ?? "");
			if (text.trim()) found.push({ start: Number(clip.start) || 0, text: text.trim() });
		}
	}
	return found.sort((a, b) => a.start - b.start).map((f) => f.text);
}

/** Title, description and hashtags as one block, for the clipboard. */
export function postCopyText(copy: LocalPostCopy): string {
	return [copy.title, copy.description, copy.hashtags.join(" ")].filter((s) => s.trim()).join("\n\n");
}
