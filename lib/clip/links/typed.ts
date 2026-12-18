/**
 * Typed links: how two moments relate, beyond being alike. One model call
 * over a short numbered list of pairs; whoever has a model passes its
 * completion function in.
 */

import {
	completeStructuredWith,
	type StructuredCompleteFn,
	StructuredOutputError,
} from "@/lib/ai-director/structured";
import type { TypedPair } from "./store";
import { LINKS, TYPED_LINK_KINDS } from "@/lib/linking/registry";
import { type ClipLink, isTypedLinkKind, type LinkNote } from "./types";

export const TYPED_LINK_SYSTEM =
	"You label how two moments of video relate. Judge only from the words given. Reply with JSON only.";

function clip(text: string | undefined, max: number): string {
	return (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

export function typedLinkPrompt(pairs: readonly TypedPair[]): string {
	const rows = pairs.map((p, i) => {
		const side = (label: string, n: TypedPair["a"]) =>
			`  ${label}${n.title ? ` (${clip(n.title, 60)})` : ""}: "${clip(n.text, 220)}"`;
		return `PAIR ${i + 1}\n${side("A", p.a)}\n${side("B", p.b)}`;
	});
	const kinds = TYPED_LINK_KINDS.map((k) => `- ${k}: ${LINKS[k].ask}`).join("\n");
	return `${rows.join("\n\n")}\n\nRELATIONS:\n${kinds}\n- none: they are merely on a similar subject, or unrelated\n\nFor each pair give the relation and which moment comes first in it ("A" or "B"). Most pairs are "none"; name a relation only when the words show it. Reply with JSON only: {"links":[{"pair":1,"kind":"none","first":"A"}]}`;
}

export function typedLinkSchema(count: number): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			links: {
				type: "array",
				maxItems: count,
				items: {
					type: "object",
					properties: {
						pair: { type: "integer", minimum: 1, maximum: Math.max(1, count) },
						kind: { type: "string", enum: [...TYPED_LINK_KINDS, "none"] },
						first: { type: "string", enum: ["A", "B"] },
					},
					required: ["pair", "kind", "first"],
					additionalProperties: false,
				},
			},
		},
		required: ["links"],
		additionalProperties: false,
	};
}

function bare(n: LinkNote): LinkNote {
	return { provider: n.provider, fileId: n.fileId, t0: n.t0, t1: n.t1 };
}


/** The reply as links, `a` leading to `b`. Unknown pairs and "none" are dropped. */
export function typedLinksFromReply(raw: unknown, pairs: readonly TypedPair[]): ClipLink[] {
	if (!raw || typeof raw !== "object") throw new Error("the reply was not an object");
	const list = (raw as { links?: unknown }).links;
	if (!Array.isArray(list)) throw new Error("links must be a list");
	const out: ClipLink[] = [];
	const seen = new Set<number>();
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		const n = Number(r.pair);
		if (!Number.isInteger(n) || n < 1 || n > pairs.length || seen.has(n)) continue;
		seen.add(n);
		if (!isTypedLinkKind(r.kind)) continue;
		const pair = pairs[n - 1];
		const bFirst = r.first === "B";
		const first = bFirst ? pair.b : pair.a;
		const second = bFirst ? pair.a : pair.b;
		// An answer comes after its question when both are in one file.
		if (
			r.kind === "question_answer" &&
			first.provider === second.provider &&
			first.fileId === second.fileId &&
			second.t0 < first.t0
		) {
			continue;
		}
		out.push({ a: bare(first), b: bare(second), kind: r.kind, strength: 0.8, why: LINKS[r.kind].fromFirst ?? "" });
	}
	return out;
}

/** Ask once how the pairs relate. An unreadable reply means no typed links, not a failure. */
export async function typePairsWith(
	complete: StructuredCompleteFn,
	pairs: readonly TypedPair[],
	signal?: AbortSignal,
): Promise<ClipLink[]> {
	if (pairs.length === 0) return [];
	try {
		return await completeStructuredWith(complete, {
			prompt: typedLinkPrompt(pairs),
			systemPrompt: TYPED_LINK_SYSTEM,
			maxTokens: 40 + pairs.length * 28,
			temperature: 0.1,
			schema: typedLinkSchema(pairs.length),
			signal,
			validate: (raw) => typedLinksFromReply(raw, pairs),
		});
	} catch (err) {
		if (signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
		return [];
	}
}
