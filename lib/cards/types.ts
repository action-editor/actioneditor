/**
 * Cards: a file cut into stretches when it is ingested, each for one reason
 * (what one person says, a scene, something in frame, words on screen).
 * Cards of different kinds overlap; together they cover the whole file.
 * Each card is filed under signposts (a person, a topic, a product, a
 * place) and linked to others with a reason (lib/clip/links). Clip ideas
 * are then put together from cards and the links between them.
 *
 * Pure and client-safe.
 */

import { contentWords } from "@/lib/clip/links/score";

import { CARD_ROLES, type CardKind, type CardRole, SIGNPOST_KINDS, SIGNPOSTS, type SignpostKind } from "@/lib/linking/registry";

// The kinds and what hangs on them live in the registry; these are the old names for them.
export { CARD_KINDS, CARD_ROLES, SIGNPOST_KINDS } from "@/lib/linking/registry";
export type { CardKind, CardRole, SignpostKind } from "@/lib/linking/registry";

export interface Signpost {
	kind: SignpostKind;
	/** What makes two signposts the same one, across files. */
	key: string;
	/** As shown. */
	label: string;
}

export interface Card {
	kind: CardKind;
	/** Seconds on the file's clock. */
	t0: number;
	t1: number;
	/** Speech: the voice talking, when the who-is-talking pass has run. */
	speaker?: number | null;
	/** Appearance and text cards: the thing seen. Empty for the rest. */
	label?: string;
	/** Speech: the words. Scene: the caption. */
	text?: string;
	/** One line, from the labelling call. */
	summary?: string;
	role?: CardRole;
	/** True once the labelling call has read the card. */
	labelled?: boolean;
	signposts: Signpost[];
}

/** A card with the file it is in. */
export interface FileCard extends Card {
	provider: string;
	fileId: string;
	fileName?: string;
}

export function isCardRole(v: unknown): v is CardRole {
	return typeof v === "string" && (CARD_ROLES as readonly string[]).includes(v);
}

export function isSignpostKind(v: unknown): v is SignpostKind {
	return typeof v === "string" && (SIGNPOST_KINDS as readonly string[]).includes(v);
}

const ms = (sec: number) => Math.round(sec * 1000);

/** What makes a card the same card through a rebuild. */
export function cardKey(c: Pick<Card, "kind" | "t0" | "t1" | "label">): string {
	return `${c.kind}:${ms(c.t0)}-${ms(c.t1)}:${c.label ?? ""}`;
}

/**
 * The key two labels share when they name the same thing. Topics meet across
 * word order, plurals and tense ("pricing page", "price pages"); the rest
 * meet on the label as written, case aside.
 */
export function signpostKey(kind: SignpostKind, label: string): string {
	const plain = label.toLowerCase().replace(/\s+/g, " ").trim();
	if (SIGNPOSTS[kind].key !== "stems") return plain.slice(0, 120);
	// The shared stemmer leaves "page" beside "pag" (from "pages"); a key drops the final e so they meet.
	const stems = [...new Set(contentWords(plain).map((w) => (w.length > 3 && w.endsWith("e") ? w.slice(0, -1) : w)))].sort();
	return (stems.length ? stems.join(" ") : plain).slice(0, 120);
}

export function signpost(kind: SignpostKind, label: string): Signpost | null {
	const shown = label.replace(/\s+/g, " ").trim().slice(0, 80);
	const key = signpostKey(kind, shown);
	return shown && key ? { kind, key, label: shown } : null;
}

/** A voice with no name yet: a person signpost of its own file. */
export function voiceSignpost(provider: string, fileId: string, voice: number): Signpost {
	return { kind: "person", key: `voice:${provider}:${fileId}:${voice}`, label: `Speaker ${voice + 1}` };
}

export function addSignpost(card: Card, s: Signpost | null): void {
	if (!s || card.signposts.some((x) => x.kind === s.kind && x.key === s.key)) return;
	if (card.signposts.length < 12) card.signposts.push(s);
}

/** A person signpost a user has said is one of their avatars (lib/cards/people.ts). */
export interface PersonAlias {
	avatarId: string;
	name: string;
}

/** Signpost key → the avatar it is linked to, for one user. */
export type PersonAliases = ReadonlyMap<string, PersonAlias>;

export function avatarSignpostKey(avatarId: string): string {
	return `avatar:${avatarId}`;
}

/** The signpost as this user sees it: every name and voice linked to one avatar is that avatar. */
export function aliasSignpost<T extends Signpost>(s: T, aliases?: PersonAliases | null): T {
	if (s.kind !== "person" || !aliases) return s;
	const alias = aliases.get(s.key);
	return alias ? { ...s, key: avatarSignpostKey(alias.avatarId), label: alias.name } : s;
}
