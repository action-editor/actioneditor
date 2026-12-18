/**
 * linking/registry.ts: every kind of card, signpost and link, and the rules
 * that hang on the kind, as data.
 *
 * Adding a kind is one entry here. The rest of the app asks this file
 * ("does this kind link across files", "what is this link called") and does
 * not compare a kind with a string itself. No server imports.
 */

export const CARD_KINDS = ["speech", "scene", "appearance", "text", "gap"] as const;
export type CardKind = (typeof CARD_KINDS)[number];

/** What a speech card does in the talk. */
export const CARD_ROLES = ["question", "answer", "claim", "proof", "story", "number", "advice", "cta", "other"] as const;
export type CardRole = (typeof CARD_ROLES)[number];

export const SIGNPOST_KINDS = ["person", "topic", "product", "logo", "object", "place", "text"] as const;
export type SignpostKind = (typeof SIGNPOST_KINDS)[number];

export interface SignpostSpec {
	/**
	 * How two labels become the same key: "stems" meets across word order,
	 * plurals and tense; "plain" meets on the label as written, case aside.
	 */
	key: "stems" | "plain";
	/** Two cards under it are related, in one file or across files. */
	relates: boolean;
	/** Offered as a way in to a library (a hub). */
	hub: boolean;
	/** Its place among a card's signposts in the graph, first first; null when it gets no node. */
	node: number | null;
	/** Shown as a chip on a card. */
	chip: boolean;
}

export const SIGNPOSTS: Record<SignpostKind, SignpostSpec> = {
	topic: { key: "stems", relates: true, hub: true, node: 0, chip: true },
	person: { key: "plain", relates: true, hub: true, node: 1, chip: true },
	product: { key: "plain", relates: true, hub: true, node: 2, chip: true },
	logo: { key: "plain", relates: true, hub: true, node: 3, chip: true },
	// Where something happens and what is in frame describe a card; they do not tie two cards together.
	place: { key: "stems", relates: false, hub: true, node: 4, chip: true },
	object: { key: "plain", relates: false, hub: false, node: 5, chip: true },
	// On-screen words are a card's content, not a way through the video.
	text: { key: "plain", relates: false, hub: false, node: null, chip: false },
};

/** The kinds offered as hubs. */
export const HUB_SIGNPOST_KINDS: readonly SignpostKind[] = SIGNPOST_KINDS.filter((k) => SIGNPOSTS[k].hub);

/** The kinds that get a node in the graph, in the order they are shown. */
export const NODE_SIGNPOST_KINDS: readonly SignpostKind[] = SIGNPOST_KINDS.filter((k) => SIGNPOSTS[k].node !== null).sort(
	(a, b) => (SIGNPOSTS[a].node as number) - (SIGNPOSTS[b].node as number),
);

/** A voice nobody has named: one file's speaker, not a person known across a library. */
export function isUnnamedVoice(post: { kind?: string; key: string }): boolean {
	return (post.kind === undefined || post.kind === "person") && post.key.startsWith("voice:");
}

/** Cheap links, found without a model. */
export const LOOSE_LINK_KINDS = ["topic", "entity", "speaker", "look"] as const;

/** Typed links: `a` leads to `b` (the question to its answer, the claim to its proof). */
export const TYPED_LINK_KINDS = ["question_answer", "claim_proof", "setup_payoff", "same_point", "contradiction"] as const;

/** How one card leads to the next in the talk: a reply, or the same speaker picking up again. */
export const SEQUENCE_LINK_KINDS = ["response", "continues"] as const;

export const LINK_KINDS = [...LOOSE_LINK_KINDS, ...TYPED_LINK_KINDS, ...SEQUENCE_LINK_KINDS] as const;

export type LooseLinkKind = (typeof LOOSE_LINK_KINDS)[number];
export type TypedLinkKind = (typeof TYPED_LINK_KINDS)[number];
export type SequenceLinkKind = (typeof SEQUENCE_LINK_KINDS)[number];
export type LinkKind = (typeof LINK_KINDS)[number];

export interface LinkSpec {
	/** How it is found: by shared words or looks, by a model reading both, or from the order of the talk. */
	origin: "loose" | "typed" | "sequence";
	/** What it is called on screen. */
	label: string;
	/** The first end leads to the second, so a clip can open on one and land on the other. */
	leads: boolean;
	/** The pair in a few words, for a clip idea built on it ("a question and its answer"). */
	pair?: string;
	/** Typed links: what the first end does for the second, said from the first ("Asks the question this answers."). */
	fromFirst?: string;
	/** Typed links: the same, said of both ("The second answers the first."). */
	ofBoth?: string;
	/** Typed links: how the kind is described to the model that picks it. */
	ask?: string;
}

export const LINKS: Record<LinkKind, LinkSpec> = {
	topic: { origin: "loose", label: "Same topic", leads: false },
	entity: { origin: "loose", label: "Same person or thing", leads: false },
	speaker: { origin: "loose", label: "Same speaker", leads: false },
	look: { origin: "loose", label: "Looks alike", leads: false },
	question_answer: {
		origin: "typed",
		label: "Question → answer",
		leads: true,
		pair: "a question and its answer",
		fromFirst: "Asks the question this answers.",
		ofBoth: "The second answers the first.",
		ask: "the first asks a question and the second answers it",
	},
	claim_proof: {
		origin: "typed",
		label: "Claim → proof",
		leads: true,
		pair: "a claim and its proof",
		fromFirst: "Makes the claim this backs up.",
		ofBoth: "The second backs up the first.",
		ask: "the first makes a claim and the second gives proof or an example of it",
	},
	setup_payoff: {
		origin: "typed",
		label: "Setup → payoff",
		leads: true,
		pair: "a setup and its payoff",
		fromFirst: "Sets up what this lands.",
		ofBoth: "The second pays off the first.",
		ask: "the first sets something up and the second concludes or lands it",
	},
	same_point: {
		origin: "typed",
		label: "Same point",
		leads: false,
		fromFirst: "Makes the same point.",
		ofBoth: "Both make the same point.",
		ask: "both make the same point (either order)",
	},
	contradiction: {
		origin: "typed",
		label: "Contradicts",
		leads: false,
		fromFirst: "Says the opposite.",
		ofBoth: "The second says the opposite of the first.",
		ask: "the second says the first is wrong, or says the opposite",
	},
	response: { origin: "sequence", label: "Reply", leads: true, pair: "a question and the reply" },
	continues: { origin: "sequence", label: "Carries on", leads: false },
};

/** One field of every typed kind, as the lookup the prompt and reply code use. */
export function typedLinkText(field: "fromFirst" | "ofBoth" | "ask"): Record<TypedLinkKind, string> {
	return Object.fromEntries(TYPED_LINK_KINDS.map((k) => [k, LINKS[k][field] ?? ""])) as Record<TypedLinkKind, string>;
}
