/**
 * Links between notes, worked out from what is already known about them:
 * the words said, the people and things seen, who is talking, and how the
 * stretch looks. No model here; the typed links come from typed.ts.
 */

import {
	type ClipLink,
	type LinkKind,
	type LinkNote,
	type LinkNoteInfo,
	noteKey,
	noteOverlap,
	sameFile,
} from "./types";
import { cosine } from "@/lib/linking/similarity";
import { contentWords } from "@/lib/linking/text";

/** Content words of a text, stemmed; the rule lives in lib/linking/text.ts. */
export { contentWords };

/** Cosine of two vectors; the one in lib/linking/similarity.ts. */
export { cosine };

export function meanVector(vectors: ReadonlyArray<readonly number[]>): number[] | null {
	if (vectors.length === 0) return null;
	const n = vectors[0].length;
	const out = new Array<number>(n).fill(0);
	let used = 0;
	for (const v of vectors) {
		if (v.length !== n) continue;
		for (let i = 0; i < n; i++) out[i] += v[i];
		used += 1;
	}
	if (used === 0) return null;
	for (let i = 0; i < n; i++) out[i] /= used;
	return out;
}

function noteText(n: LinkNoteInfo): string {
	return [n.title, n.text].filter(Boolean).join(". ");
}

/** A named person, not "Speaker 2" or "Voice A". */
export function namedSpeaker(speaker: string | undefined): string | null {
	const s = (speaker ?? "").trim();
	if (!s) return null;
	if (/^(speaker|voice|person|unknown|host|guest)\b[\s#_-]*[a-z0-9]{0,2}$/i.test(s)) return null;
	return s;
}

export interface LooseLinkOptions {
	/** Least shared-word score for a topic link. */
	topicFloor?: number;
	/** Least cosine between stretch vectors for a look link. */
	lookFloor?: number;
	/** Same-file stretches sharing more than this of the shorter one are one moment, not two. */
	maxOverlap?: number;
}

export const TOPIC_FLOOR = 0.2;
/**
 * CLIP windows (0.8 until 2026-11-14, set on the retired box model, whose
 * unrelated stretches sat under 0.5). CLIP's band is narrower and higher: on
 * stored windows of three cuts of an ad, two 10 s stretches of different shots
 * scored a median 0.84 and 0.90 at the third quartile, the same footage 0.997
 * or more; over eight videos the best frame in another video had a median
 * 0.73 and 0.905 at the ninetieth percentile. So 0.9: under the same footage
 * and a near-repeat of a shot, over two different shots of one video.
 */
export const LOOK_FLOOR = 0.9;
/** Above this shared-word score two stretches are making the same point. */
export const SAME_POINT_FLOOR = 0.62;

function quoteWords(words: string[]): string {
	return words
		.slice(0, 3)
		.map((w) => `"${w}"`)
		.join(", ");
}

function ordered(a: LinkNote, b: LinkNote): [LinkNote, LinkNote] {
	return noteKey(a) <= noteKey(b) ? [a, b] : [b, a];
}

function bare(n: LinkNote): LinkNote {
	return { provider: n.provider, fileId: n.fileId, t0: n.t0, t1: n.t1 };
}

/**
 * Every loose link between `notes` and (`notes` plus `others`). Word weights
 * come from the whole set, so a word every note uses counts for little.
 */
export function looseLinks(
	notes: readonly LinkNoteInfo[],
	others: readonly LinkNoteInfo[] = [],
	opts: LooseLinkOptions = {},
): ClipLink[] {
	const topicFloor = opts.topicFloor ?? TOPIC_FLOOR;
	const lookFloor = opts.lookFloor ?? LOOK_FLOOR;
	const maxOverlap = opts.maxOverlap ?? 0.3;

	const all = [...notes, ...others];
	const words = all.map((n) => [...new Set(contentWords(noteText(n)))]);
	const df = new Map<string, number>();
	for (const ws of words) for (const w of ws) df.set(w, (df.get(w) ?? 0) + 1);
	const idf = (w: string): number => Math.log(1 + all.length / (df.get(w) ?? 1));
	const norm = words.map((ws) => Math.sqrt(ws.reduce((s, w) => s + idf(w) ** 2, 0)));

	const out: ClipLink[] = [];
	const seen = new Set<string>();
	const push = (a: LinkNote, b: LinkNote, kind: LinkKind, strength: number, why: string) => {
		const [x, y] = ordered(a, b);
		const key = `${noteKey(x)}|${noteKey(y)}|${kind}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ a: bare(x), b: bare(y), kind, strength: Math.max(0, Math.min(1, strength)), why });
	};

	for (let i = 0; i < notes.length; i++) {
		for (let j = 0; j < all.length; j++) {
			if (i === j) continue;
			const a = all[i];
			const b = all[j];
			// Each pair inside `notes` once; pairs with `others` from the note's side.
			if (j < notes.length && j < i) continue;
			if (noteKey(a) === noteKey(b)) continue;
			if (noteOverlap(a, b) > maxOverlap) continue;

			// Topic: the words both use, rare ones counting most.
			if (norm[i] > 0 && norm[j] > 0) {
				const setB = new Set(words[j]);
				const shared = words[i].filter((w) => setB.has(w));
				if (shared.length >= 2) {
					const score = shared.reduce((s, w) => s + idf(w) ** 2, 0) / (norm[i] * norm[j]);
					if (score >= topicFloor) {
						const top = [...shared].sort((x, y) => idf(y) - idf(x));
						if (score >= SAME_POINT_FLOOR) {
							push(a, b, "same_point", score, `Says much the same: ${quoteWords(top)}.`);
						} else {
							push(a, b, "topic", score, `Both about ${quoteWords(top)}.`);
						}
					}
				}
			}

			// People, logos and products in both.
			if (a.entities?.length && b.entities?.length) {
				const inB = new Set(b.entities.map((e) => e.toLowerCase()));
				const shared = [...new Set(a.entities.filter((e) => inB.has(e.toLowerCase())))];
				if (shared.length > 0) {
					const strength = Math.min(1, 0.4 + 0.2 * shared.length);
					push(a, b, "entity", strength, `Both show ${shared.slice(0, 3).join(", ")}.`);
				}
			}

			// The same named person talking, in another video.
			const sa = namedSpeaker(a.speaker);
			if (sa && !sameFile(a, b) && sa.toLowerCase() === namedSpeaker(b.speaker)?.toLowerCase()) {
				push(a, b, "speaker", 0.5, `${sa} is talking in both.`);
			}

			// How the stretch looks.
			const look = cosine(a.embedding, b.embedding);
			if (look >= lookFloor) {
				push(a, b, "look", (look - lookFloor) / (1 - lookFloor) * 0.5 + 0.5, "The two stretches look alike.");
			}
		}
	}
	return out;
}

export interface KeepOptions {
	/** Links kept per note to stretches of its own file. */
	sameFile?: number;
	/** Links kept per note to other files. */
	acrossFiles?: number;
	/** The notes whose quotas count (a build's own file). Every note's when absent. */
	of?: readonly LinkNote[];
}

/**
 * The strongest links per note, counted apart for its own file and for other
 * files, so a busy file does not crowd out everything else the note relates to.
 * A link is kept when either end that counts wants it.
 */
export function keepTopLinks(links: readonly ClipLink[], opts: KeepOptions = {}): ClipLink[] {
	const perSame = opts.sameFile ?? 6;
	const perAcross = opts.acrossFiles ?? 8;
	const counted = opts.of ? new Set(opts.of.map(noteKey)) : null;
	const byNote = new Map<string, ClipLink[]>();
	for (const link of links) {
		for (const end of [link.a, link.b]) {
			const key = noteKey(end);
			if (counted && !counted.has(key)) continue;
			const list = byNote.get(key);
			if (list) list.push(link);
			else byNote.set(key, [link]);
		}
	}
	const keep = new Set<ClipLink>();
	for (const list of byNote.values()) {
		const sorted = [...list].sort((x, y) => y.strength - x.strength);
		let same = 0;
		let across = 0;
		for (const link of sorted) {
			if (sameFile(link.a, link.b)) {
				if (same < perSame) {
					keep.add(link);
					same += 1;
				}
			} else if (across < perAcross) {
				keep.add(link);
				across += 1;
			}
		}
	}
	return links.filter((l) => keep.has(l));
}

/** A topic many notes share: an entry point into them. */
export interface TopicHub {
	/** The word the notes share, as said. */
	topic: string;
	notes: LinkNoteInfo[];
	/** How many files the notes come from. */
	files: number;
}

/**
 * Entry points into a set of notes: the content words that several notes
 * share, most notes first. A word nearly every note uses says nothing and is
 * left out; so is one only a single note uses.
 */
export function topicHubs(notes: readonly LinkNoteInfo[], opts: { max?: number; minNotes?: number } = {}): TopicHub[] {
	const max = opts.max ?? 12;
	const minNotes = opts.minNotes ?? 2;
	const byWord = new Map<string, Set<number>>();
	notes.forEach((n, i) => {
		for (const w of new Set(contentWords(noteText(n)))) {
			if (/^\d+$/.test(w)) continue;
			const set = byWord.get(w);
			if (set) set.add(i);
			else byWord.set(w, new Set([i]));
		}
	});
	const ceiling = Math.max(minNotes, Math.ceil(notes.length * 0.6));
	const hubs: TopicHub[] = [];
	for (const [word, set] of byWord) {
		if (set.size < minNotes || (notes.length > 4 && set.size > ceiling)) continue;
		const members = [...set].map((i) => notes[i]).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
		hubs.push({ topic: word, notes: members, files: new Set(members.map((n) => `${n.provider}\u0000${n.fileId}`)).size });
	}
	hubs.sort((a, b) => b.files - a.files || b.notes.length - a.notes.length || a.topic.localeCompare(b.topic));
	// Two words that gather the very same notes are one hub.
	const seen = new Set<string>();
	const out: TopicHub[] = [];
	for (const hub of hubs) {
		const key = hub.notes.map(noteKey).sort().join("|");
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(hub);
		if (out.length >= max) break;
	}
	return out;
}

/** The links of one note, seen from it. */
export function linksOf(
	note: LinkNote,
	links: readonly ClipLink[],
): Array<{ other: LinkNote; link: ClipLink; outgoing: boolean }> {
	const key = noteKey(note);
	const out: Array<{ other: LinkNote; link: ClipLink; outgoing: boolean }> = [];
	for (const link of links) {
		if (noteKey(link.a) === key) out.push({ other: link.b, link, outgoing: true });
		else if (noteKey(link.b) === key) out.push({ other: link.a, link, outgoing: false });
	}
	return out.sort((x, y) => y.link.strength - x.link.strength);
}
