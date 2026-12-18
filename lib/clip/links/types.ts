/**
 * Links between moments of analysed video: the notes are time ranges on a
 * file (a clip idea or an indexed moment), the links say how two of them
 * relate. Stored once per pair with no owner; who may see a link is decided
 * when it is read, from the files the viewer can reach.
 */

import { shareOfShorter } from "@/lib/linking/spans";

import { LINK_KINDS, type LinkKind, TYPED_LINK_KINDS, type TypedLinkKind } from "@/lib/linking/registry";

// The kinds and what hangs on them live in the registry; these are the old names for them.
export { LINK_KINDS, LOOSE_LINK_KINDS, SEQUENCE_LINK_KINDS, TYPED_LINK_KINDS } from "@/lib/linking/registry";
export type { LinkKind, LooseLinkKind, TypedLinkKind } from "@/lib/linking/registry";

export function isLinkKind(v: unknown): v is LinkKind {
	return typeof v === "string" && (LINK_KINDS as readonly string[]).includes(v);
}

export function isTypedLinkKind(v: unknown): v is TypedLinkKind {
	return typeof v === "string" && (TYPED_LINK_KINDS as readonly string[]).includes(v);
}

/** One end of a link: a stretch of one file. */
export interface LinkNote {
	provider: string;
	fileId: string;
	/** Seconds on the source clock. */
	t0: number;
	t1: number;
}

/** A note with what is known about it; the text is what links are judged on. */
export interface LinkNoteInfo extends LinkNote {
	title?: string;
	text?: string;
	/** 0..1, the idea's own score when the note is a clip idea. */
	score?: number;
	/** People, logos and products seen or named in the stretch. */
	entities?: string[];
	/** The tag kind (person, logo, product) each of `entities` was seen as, by its label in lower case. */
	entityKinds?: Record<string, string>;
	speaker?: string;
	/** Mean of the sentence-window vectors the stretch covers. */
	embedding?: number[] | null;
	fileName?: string;
}

export interface ClipLink {
	a: LinkNote;
	b: LinkNote;
	kind: LinkKind;
	/** 0..1. */
	strength: number;
	/** The sentence: why, for a person or a model to read. A link without one is not saved. */
	why: string;
	/**
	 * What the link is about, so two links of one kind between the same two
	 * moments differ (lib/linking/stored.ts names them). Set by the writers
	 * when they save a link; the readers leave it out, since the source
	 * store's link records do not carry it yet.
	 */
	subject?: string;
	/** What the link was made from (clip_links.evidence). Set and left out as `subject` is. */
	evidence?: Record<string, unknown> | null;
}

/** Who made a link: a build, or a person or agent who pinned it. */
export type LinkOrigin = "auto" | "manual" | "hidden";

/** The id of a note: the same string a liked clip of that stretch has (bulk-generate/liked-clips.ts). */
export function noteId(n: LinkNote): string {
	return `${n.provider}:${n.fileId}:${Math.round(n.t0 * 1000)}-${Math.round(n.t1 * 1000)}`;
}

/** A link seen from one of its ends. */
export interface RelatedNote {
	note: LinkNote & {
		id?: string;
		title?: string;
		text?: string;
		fileName?: string;
		score?: number;
		/** What a render needs to cut the moment from its file, when known. */
		sourceId?: string;
		url?: string;
	};
	/** Pinned by a person or an agent, so a rebuild keeps it. */
	pinned?: boolean;
	kind: LinkKind;
	strength: number;
	why: string;
	/** True when the asked-about note is the `a` end (it leads to this one). */
	outgoing: boolean;
	/** Same file as the asked-about note. */
	sameFile: boolean;
}

/** Which files a question about related content covers. */
export type LinkScope =
	| { kind: "account" }
	| { kind: "pipeline"; pipelineId: string };

export const LINK_SCOPE_KINDS = ["account", "pipeline"] as const;
export type LinkScopeKind = (typeof LINK_SCOPE_KINDS)[number];

export function fileKey(provider: string, fileId: string): string {
	return `${provider}\u0000${fileId}`;
}

export function noteKey(n: LinkNote): string {
	return `${n.provider}\u0000${n.fileId}\u0000${Math.round(n.t0 * 1000)}\u0000${Math.round(n.t1 * 1000)}`;
}

export function sameFile(a: LinkNote, b: LinkNote): boolean {
	return a.provider === b.provider && a.fileId === b.fileId;
}

/** Share of the shorter stretch the two cover together; 0 across files. */
export function noteOverlap(a: LinkNote, b: LinkNote): number {
	return sameFile(a, b) ? shareOfShorter(a, b) : 0;
}
