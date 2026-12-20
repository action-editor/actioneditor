/**
 * The files a message names: "find the best moments in interview-169.mp4",
 * "clip interview-169". A name counts with its extension, or without it when
 * what is left is long enough not to be an ordinary word, and only as a whole
 * word (so "interview-1" does not name "interview-169.mp4").
 *
 * The tab Director (agent-loop.ts) works on those files alone, and a search
 * (look.ts) covers only them.
 */

import type { DirectorClipFile } from "./clip-sources";

/**
 * A name without its extension counts when it cannot be an ordinary word: it
 * has a digit, a dash, an underscore or a dot ("interview-169"), or is long.
 * "beach" alone does not name beach.mov: "find the beach shots" searches everything.
 */
function bareNameCounts(bare: string): boolean {
	return /[\d_.-]/.test(bare) || bare.length >= 12;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether `name` stands as a whole word in `text` (case ignored). */
function standsIn(text: string, name: string): boolean {
	if (!name) return false;
	return new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escapeRegExp(name)}(?=$|[^\\p{L}\\p{N}_-])`, "iu").test(text);
}

function bareName(name: string): string {
	return name.replace(/\.[a-z0-9]{2,5}$/i, "");
}

/** The files `text` names, in the order given; each file once. */
export function filesNamedIn(text: string, files: readonly DirectorClipFile[]): DirectorClipFile[] {
	const said = text.trim();
	if (!said || files.length === 0) return [];
	const seen = new Set<string>();
	const out: DirectorClipFile[] = [];
	for (const file of files) {
		const name = file.name?.trim() ?? "";
		if (!name || seen.has(file.fileId)) continue;
		const bare = bareName(name);
		if (standsIn(said, name) || (bare !== name && bareNameCounts(bare) && standsIn(said, bare))) {
			seen.add(file.fileId);
			out.push(file);
		}
	}
	return out;
}

/**
 * The message with the named files' names taken out, with the "in" or "from"
 * before them: "where she says free shipping in interview-169.mp4" becomes
 * "where she says free shipping", so the name is not searched for as words.
 */
export function withoutFileNames(text: string, named: readonly DirectorClipFile[]): string {
	let out = text;
	for (const file of named) {
		for (const name of [file.name, bareName(file.name)]) {
			if (!name) continue;
			out = out.replace(new RegExp(`\\s*(?:\\b(?:in|from|of|inside|within)\\s+)?(?:the\\s+)?(?:(?:video|file|clip|recording)\\s+)?${escapeRegExp(name)}(?:\\s+(?:video|file|clip|recording))?`, "giu"), "");
		}
	}
	return out.replace(/\s{2,}/g, " ").trim();
}
