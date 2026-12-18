/**
 * The labelling call: one batched read of a file's speech cards that gives
 * each a one-line summary, its role in the talk and its topics, and says
 * which cards lead to which (the question to its answer, the claim to its
 * proof). Run when clip ideas or an index are asked for, not at ingest.
 *
 * Pure: the caller supplies the model call.
 */

import { completeStructuredWith, type StructuredCompleteFn, StructuredOutputError } from "@/lib/ai-director/structured";
import { contentWords } from "@/lib/clip/links/score";
import { type ClipLink, TYPED_LINK_KINDS, type TypedLinkKind } from "@/lib/clip/links/types";
import { LINKS } from "@/lib/linking/registry";
import { addSignpost, type Card, CARD_ROLES, type CardRole, isCardRole, signpost } from "./types";

/** Cards read per call. */
export const LABEL_BATCH = 30;
const TEXT_SHOWN = 260;
const MAX_TOPICS = 3;

export const CARD_LABEL_SYSTEM =
	"You index a transcript that has been cut into numbered cards, one speaker's say each. For every card you write a short summary, say what the card does, and name its subjects. Then you list the cards that lead to another. Use only what the cards say. Reply with JSON only.";

function clock(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function cardLabelPrompt(cards: readonly Card[], knownTopics: readonly string[] = []): string {
	const rows = cards.map((c, i) => {
		const who = c.speaker != null ? ` [S${c.speaker + 1}]` : "";
		const text = (c.text ?? "").replace(/\s+/g, " ").trim();
		return `${i + 1}${who} ${clock(c.t0)}: "${text.length > TEXT_SHOWN ? `${text.slice(0, TEXT_SHOWN)}…` : text}"`;
	});
	const known = knownTopics.length ? `\n\nKNOWN TOPICS (use one of these, spelled the same, when it fits): ${knownTopics.slice(0, 40).join(", ")}` : "";
	return `CARDS, in the order they are said:\n${rows.join("\n")}${known}\n\nFor each card give:\n- "summary": what is said, in under 12 plain words.\n- "role": one of ${CARD_ROLES.join(", ")}. A question asks; an answer replies to one; a claim asserts something; a proof backs a claim with a result, an example or a number; a story tells what happened; a number states a figure; advice says what to do; cta asks the viewer to act.\n- "topics": 1 to ${MAX_TOPICS} subjects the card is about, 1 to 3 words each, lower case.\n\nThen "links": the pairs where one card leads to another, with "kind" one of ${TYPED_LINK_KINDS.join(", ")}. "from" is the question, the claim or the setup; "to" is its answer, proof or payoff. List only pairs that truly belong together; an empty list is fine.\n\nReply with JSON only: {"cards":[{"n":1,"summary":"...","role":"claim","topics":["..."]}],"links":[{"from":1,"to":2,"kind":"question_answer"}]}`;
}

export function cardLabelSchema(count: number): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			cards: {
				type: "array",
				minItems: count,
				maxItems: count,
				items: {
					type: "object",
					properties: {
						n: { type: "integer", minimum: 1, maximum: count },
						summary: { type: "string" },
						role: { type: "string", enum: [...CARD_ROLES] },
						topics: { type: "array", maxItems: MAX_TOPICS, items: { type: "string" } },
					},
					required: ["n", "summary", "role", "topics"],
				},
			},
			links: {
				type: "array",
				maxItems: count,
				items: {
					type: "object",
					properties: {
						from: { type: "integer", minimum: 1, maximum: count },
						to: { type: "integer", minimum: 1, maximum: count },
						kind: { type: "string", enum: [...TYPED_LINK_KINDS] },
					},
					required: ["from", "to", "kind"],
				},
			},
		},
		required: ["cards"],
	};
}

export interface CardLabel {
	summary: string;
	role: CardRole;
	topics: string[];
}

export interface CardLabelReply {
	/** One per card, in card order; null where the reply left a card out. */
	labels: Array<CardLabel | null>;
	/** 0-based card indices. */
	links: Array<{ from: number; to: number; kind: TypedLinkKind }>;
}

export function cardLabelsFromReply(raw: unknown, count: number): CardLabelReply {
	if (!raw || typeof raw !== "object") throw new Error("the reply was not an object");
	const r = raw as Record<string, unknown>;
	if (!Array.isArray(r.cards)) throw new Error("cards must be a list");
	const labels: Array<CardLabel | null> = Array.from({ length: count }, () => null);
	for (const item of r.cards) {
		const c = (item ?? {}) as Record<string, unknown>;
		const n = Number(c.n);
		if (!Number.isInteger(n) || n < 1 || n > count || labels[n - 1]) continue;
		const summary = typeof c.summary === "string" ? c.summary.replace(/\s+/g, " ").trim().slice(0, 140) : "";
		if (!summary) continue;
		const topics = (Array.isArray(c.topics) ? c.topics : [])
			.filter((t): t is string => typeof t === "string")
			.map((t) => t.toLowerCase().replace(/[^\p{L}\p{N}' -]/gu, " ").replace(/\s+/g, " ").trim())
			.filter((t) => t.length >= 2 && t.split(" ").length <= 4)
			.slice(0, MAX_TOPICS);
		labels[n - 1] = { summary, role: isCardRole(c.role) ? c.role : "other", topics };
	}
	if (labels.filter(Boolean).length < Math.ceil(count / 2)) throw new Error(`the reply labelled fewer than half of the ${count} cards`);
	const links: CardLabelReply["links"] = [];
	const seen = new Set<string>();
	for (const item of Array.isArray(r.links) ? r.links : []) {
		const l = (item ?? {}) as Record<string, unknown>;
		const from = Number(l.from);
		const to = Number(l.to);
		if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < 1 || from > count || to > count || from === to) continue;
		if (!(TYPED_LINK_KINDS as readonly string[]).includes(l.kind as string)) continue;
		const kind = l.kind as TypedLinkKind;
		// An answer does not come before its question.
		if (kind === "question_answer" && to < from) continue;
		const key = `${Math.min(from, to)}:${Math.max(from, to)}`;
		if (seen.has(key)) continue;
		seen.add(key);
		links.push({ from: from - 1, to: to - 1, kind });
	}
	return { labels, links };
}


/** No model: a summary from the card's first words and topics from its rarest words in the file. */
export function heuristicLabels(cards: readonly Card[]): Array<CardLabel | null> {
	const counts = new Map<string, number>();
	const perCard = cards.map((c) => [...new Set(contentWords(c.text ?? ""))]);
	for (const words of perCard) for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
	return cards.map((c, i) => {
		const text = (c.text ?? "").replace(/\s+/g, " ").trim();
		if (!text) return null;
		const topics = perCard[i]
			.filter((w) => (counts.get(w) ?? 0) >= 2 && w.length >= 4 && !/^\d+$/.test(w))
			.sort((a, b) => (counts.get(a) ?? 0) - (counts.get(b) ?? 0))
			.slice(0, 2);
		return { summary: text.split(" ").slice(0, 12).join(" "), role: c.role ?? "other", topics };
	});
}

export interface LabelResult {
	/** Speech cards read by the model. */
	labelled: number;
	/** Speech cards that fell back to the no-model labels. */
	fallback: number;
	links: ClipLink[];
}

/**
 * Label every speech card of a file in place, a batch at a time, and return
 * the typed links the model found. A batch whose reply cannot be read gets
 * the no-model labels, so no card is left without a summary.
 */
export async function labelCards(
	file: { provider: string; fileId: string },
	cards: Card[],
	complete: StructuredCompleteFn,
	opts: { knownTopics?: readonly string[]; signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {},
): Promise<LabelResult> {
	const speech = cards.filter((c) => c.kind === "speech" && !c.labelled && (c.text ?? "").trim());
	const known = [...(opts.knownTopics ?? [])];
	const links: ClipLink[] = [];
	let labelled = 0;
	let fallback = 0;
	const apply = (card: Card, label: CardLabel | null, byModel: boolean) => {
		if (!label) return;
		card.summary = label.summary;
		card.role = label.role;
		card.labelled = byModel;
		for (const topic of label.topics) {
			addSignpost(card, signpost("topic", topic));
			if (!known.includes(topic)) known.push(topic);
		}
	};
	for (let at = 0; at < speech.length; at += LABEL_BATCH) {
		if (opts.signal?.aborted) break;
		const batch = speech.slice(at, at + LABEL_BATCH);
		try {
			const reply = await completeStructuredWith(complete, {
				prompt: cardLabelPrompt(batch, known),
				systemPrompt: CARD_LABEL_SYSTEM,
				maxTokens: 200 + batch.length * 70,
				temperature: 0.2,
				schema: cardLabelSchema(batch.length),
				signal: opts.signal,
				validate: (raw) => cardLabelsFromReply(raw, batch.length),
			});
			const guess = heuristicLabels(batch);
			batch.forEach((card, i) => {
				apply(card, reply.labels[i] ?? guess[i], !!reply.labels[i]);
				if (reply.labels[i]) labelled += 1;
				else fallback += 1;
			});
			for (const l of reply.links) {
				const a = batch[l.from];
				const b = batch[l.to];
				links.push({
					a: { provider: file.provider, fileId: file.fileId, t0: a.t0, t1: a.t1 },
					b: { provider: file.provider, fileId: file.fileId, t0: b.t0, t1: b.t1 },
					kind: l.kind,
					strength: 0.8,
					why: LINKS[l.kind].ofBoth ?? "",
				});
			}
		} catch (err) {
			if (opts.signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
			heuristicLabels(batch).forEach((label, i) => apply(batch[i], label, false));
			fallback += batch.length;
		}
		opts.onProgress?.(Math.min(speech.length, at + LABEL_BATCH), speech.length);
	}
	return { labelled, fallback, links };
}
