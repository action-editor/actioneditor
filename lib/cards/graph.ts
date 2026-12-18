/**
 * A video's cards as a graph a person can walk: what was said (speech
 * cards), what each is filed under (signposts), and how one leads to
 * another (links). Pure, so the list, the graph view and the tests share it.
 *
 * Scene, appearance and text cards are not nodes: what they know is on the
 * speech cards as signposts, and a 70-minute file has two thousand of them.
 */

import { isUnnamedVoice, LINK_KINDS, LINKS, NODE_SIGNPOST_KINDS } from "../linking/registry";
import { typedWords } from "../linking/text";
import type { CardKind, CardRole, Signpost, SignpostKind } from "./types";

export interface GraphCard {
	kind: CardKind;
	t0: number;
	t1: number;
	speaker?: number | null;
	label?: string;
	text?: string;
	summary?: string;
	role?: CardRole;
	labelled?: boolean;
	signposts: Signpost[];
}

export interface GraphLink {
	a: { t0: number; t1: number };
	b: { t0: number; t1: number };
	kind: string;
	why?: string;
}

export type GraphNode =
	| { id: string; type: "card"; card: GraphCard }
	| { id: string; type: "signpost"; post: Signpost; cards: number };

export interface GraphEdge {
	from: string;
	to: string;
	/** A link kind, "next" for the card that follows in time, "under" for a card's signpost. */
	kind: string;
	why?: string;
}

export interface CardGraph {
	nodes: Map<string, GraphNode>;
	edges: GraphEdge[];
	/** Speech cards in time order. */
	speech: GraphCard[];
}

const ms = (sec: number) => Math.round(sec * 1000);

export function cardNodeId(card: { t0: number; t1: number }): string {
	return `c:${ms(card.t0)}-${ms(card.t1)}`;
}

export function postNodeId(post: { kind: string; key: string }): string {
	return `s:${post.kind}:${post.key}`;
}

/** What an edge is called on screen: a link by its kind, plus the two edges the graph adds itself. */
export const EDGE_LABEL: Record<string, string> = {
	next: "Next",
	...Object.fromEntries(LINK_KINDS.map((kind) => [kind, LINKS[kind].label])),
	under: "",
};

/** Signposts worth a node: on-screen words are a card's content, not a way through the video. */
const NODE_POSTS = NODE_SIGNPOST_KINDS;

/** What is said and who says it lead; what happens to be on screen follows. */
function postRank(post: Signpost): number {
	if (isUnnamedVoice(post)) return NODE_POSTS.length;
	return NODE_POSTS.indexOf(post.kind);
}

export function buildCardGraph(cards: readonly GraphCard[], links: readonly GraphLink[]): CardGraph {
	const speech = cards.filter((c) => c.kind === "speech").sort((a, b) => a.t0 - b.t0 || a.t1 - b.t1);
	const nodes = new Map<string, GraphNode>();
	const edges: GraphEdge[] = [];
	for (const card of speech) nodes.set(cardNodeId(card), { id: cardNodeId(card), type: "card", card });

	const joined = new Set<string>();
	for (const link of links) {
		const from = cardNodeId(link.a);
		const to = cardNodeId(link.b);
		if (from === to || !nodes.has(from) || !nodes.has(to)) continue;
		const key = `${from}>${to}>${link.kind}`;
		if (joined.has(key)) continue;
		joined.add(key);
		joined.add(`${from}>${to}`);
		edges.push({ from, to, kind: link.kind, why: link.why });
	}
	for (let i = 0; i + 1 < speech.length; i++) {
		const from = cardNodeId(speech[i]);
		const to = cardNodeId(speech[i + 1]);
		if (!joined.has(`${from}>${to}`)) edges.push({ from, to, kind: "next" });
	}
	for (const card of speech) {
		const seen = new Set<string>();
		for (const post of card.signposts) {
			if (!NODE_POSTS.includes(post.kind)) continue;
			const id = postNodeId(post);
			if (seen.has(id)) continue;
			seen.add(id);
			const node = nodes.get(id);
			if (node?.type === "signpost") node.cards += 1;
			else nodes.set(id, { id, type: "signpost", post, cards: 1 });
			edges.push({ from: cardNodeId(card), to: id, kind: "under" });
		}
	}
	return { nodes, edges, speech };
}

export interface Neighbour {
	node: GraphNode;
	edge: GraphEdge;
}

export interface Neighbourhood {
	focus: GraphNode;
	/** Cards that lead to the focus. */
	before: Neighbour[];
	/** Cards the focus leads to. */
	after: Neighbour[];
	/** A card's signposts, the ones fewest cards share first. */
	posts: Neighbour[];
	/** A signpost's cards in time order, one page of them. */
	cards: Neighbour[];
	/** How many cards a signpost has in all. */
	total: number;
}

const EDGE_ORDER = ["question_answer", "claim_proof", "setup_payoff", "response", "contradiction", "same_point", "continues", "next"];

/** A node with what is one step from it. */
export function neighbourhood(graph: CardGraph, focusId: string, opts: { max?: number; page?: number } = {}): Neighbourhood | null {
	const focus = graph.nodes.get(focusId);
	if (!focus) return null;
	const max = opts.max ?? 12;
	const out: Neighbourhood = { focus, before: [], after: [], posts: [], cards: [], total: 0 };
	const rank = (e: GraphEdge) => {
		const at = EDGE_ORDER.indexOf(e.kind);
		return at < 0 ? EDGE_ORDER.length : at;
	};
	if (focus.type === "card") {
		for (const edge of graph.edges) {
			if (edge.kind === "under") {
				const post = edge.from === focusId ? graph.nodes.get(edge.to) : undefined;
				if (post) out.posts.push({ node: post, edge });
				continue;
			}
			if (edge.to === focusId) {
				const node = graph.nodes.get(edge.from);
				if (node) out.before.push({ node, edge });
			} else if (edge.from === focusId) {
				const node = graph.nodes.get(edge.to);
				if (node) out.after.push({ node, edge });
			}
		}
		out.before.sort((a, b) => rank(a.edge) - rank(b.edge));
		out.after.sort((a, b) => rank(a.edge) - rank(b.edge));
		out.before = out.before.slice(0, 5);
		out.after = out.after.slice(0, 5);
		// Topics and people first; within a kind, a signpost half the video is under says little about this card.
		const cardsOf = (n: Neighbour) => (n.node.type === "signpost" ? n.node.cards : 0);
		const rankOf = (n: Neighbour) => (n.node.type === "signpost" ? postRank(n.node.post) : 0);
		out.posts.sort((a, b) => rankOf(a) - rankOf(b) || cardsOf(a) - cardsOf(b));
		out.posts = out.posts.slice(0, 8);
		return out;
	}
	const under: Neighbour[] = [];
	for (const edge of graph.edges) {
		if (edge.kind !== "under" || edge.to !== focusId) continue;
		const node = graph.nodes.get(edge.from);
		if (node) under.push({ node, edge });
	}
	under.sort((a, b) => (a.node.type === "card" && b.node.type === "card" ? a.node.card.t0 - b.node.card.t0 : 0));
	out.total = under.length;
	const page = Math.max(0, Math.min(opts.page ?? 0, Math.max(0, Math.ceil(under.length / max) - 1)));
	out.cards = under.slice(page * max, page * max + max);
	return out;
}

/** The speech card playing at a time, or the nearest one. */
export function cardAt(graph: CardGraph, sec: number): string | null {
	let best: GraphCard | null = null;
	let gap = Number.POSITIVE_INFINITY;
	for (const card of graph.speech) {
		const d = sec < card.t0 ? card.t0 - sec : sec > card.t1 ? sec - card.t1 : 0;
		if (d < gap) {
			best = card;
			gap = d;
		}
		if (d === 0) break;
	}
	return best ? cardNodeId(best) : null;
}

/** The signposts of a video: topics, then people, then what is on screen; within a kind the ones with the most spoken cards first. */
export function graphSignposts(graph: CardGraph, kinds?: readonly SignpostKind[]): Array<Extract<GraphNode, { type: "signpost" }>> {
	return [...graph.nodes.values()]
		.filter((n): n is Extract<GraphNode, { type: "signpost" }> => n.type === "signpost" && (!kinds || kinds.includes(n.post.kind)))
		.sort((a, b) => postRank(a.post) - postRank(b.post) || b.cards - a.cards || a.post.label.localeCompare(b.post.label));
}

export interface CardSearch {
	q?: string;
	kinds?: readonly CardKind[];
	role?: CardRole | "";
	/** Only cards under this signpost (a node id from postNodeId). */
	post?: string;
}

/** What a card is called when it has no words of its own. */
export function cardTitle(card: GraphCard): string {
	return (card.summary || card.text || card.label || "").trim();
}

/** Cards that match every word typed, in time order. A word matches what was said, the summary, or a signpost. */
export function searchCards<T extends GraphCard>(cards: readonly T[], search: CardSearch = {}): T[] {
	const words = typedWords(search.q);
	const out: T[] = [];
	for (const card of cards) {
		if (search.kinds?.length && !search.kinds.includes(card.kind)) continue;
		if (search.role && card.role !== search.role) continue;
		if (search.post && !card.signposts.some((s) => postNodeId(s) === search.post)) continue;
		if (words.length > 0) {
			const hay = `${card.text ?? ""} ${card.summary ?? ""} ${card.label ?? ""} ${card.role ?? ""} ${card.signposts.map((s) => s.label).join(" ")}`.toLowerCase();
			if (!words.every((w) => hay.includes(w))) continue;
		}
		out.push(card);
	}
	return out.sort((a, b) => a.t0 - b.t0 || a.t1 - b.t1);
}
