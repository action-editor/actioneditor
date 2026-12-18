/**
 * Whether a name the vision index read off a video ("Marco from
 * Foldhome.com") is likely the person an avatar is named for ("Marco
 * Bellini"). Pure; only ever a suggestion, which a person accepts or
 * rejects in the avatar panel.
 */

const NOT_NAMES = new Set(["the", "mr", "mrs", "ms", "dr", "prof", "sir", "ceo", "founder", "host", "guest", "speaker", "official"]);

/** The name part of a label: what comes before "from", "of", "at", a comma or a bracket. */
export function nameTokens(label: string): string[] {
	const head = label
		.toLowerCase()
		.split(/\s+(?:from|of|at|with|on|-|–|—|\|)\s+|[,(@]/)[0];
	return head
		.split(/[^a-z0-9'À-ɏ]+/)
		.map((t) => t.replace(/'s$/, ""))
		.filter((t) => t.length >= 2 && !NOT_NAMES.has(t));
}

/** 0 when the label is not this name; up to 1 when it is the whole of it. */
export function nameMatch(avatarName: string, label: string): number {
	const name = nameTokens(avatarName);
	const seen = nameTokens(label);
	if (name.length === 0 || seen.length === 0) return 0;
	if (seen.every((t) => name.includes(t))) return Math.max(0.5, seen.length / name.length);
	// The video gives more of the name than the avatar does ("Marco" for "Marco Bellini").
	if (name.every((t) => seen.includes(t))) return 0.7;
	return 0;
}

/** The sentence in which a speaker gives this name as their own, if they do. */
export function selfIntroduction(text: string | undefined, avatarName: string): string | null {
	if (!text) return null;
	const name = nameTokens(avatarName);
	const m = /\b(?:my name is|my name's|i'm|i am|this is|it's)\s+([a-zÀ-ɏ']+)(?:\s+([a-zÀ-ɏ']+))?/i.exec(text);
	if (!m) return null;
	const said = [m[1], m[2]].filter(Boolean).map((t) => t.toLowerCase());
	if (!name.includes(said[0])) return null;
	const at = Math.max(0, m.index - 20);
	return text.slice(at, m.index + m[0].length + 40).trim();
}
