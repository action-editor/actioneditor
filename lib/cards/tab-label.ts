/**
 * After a browser tab saves clip ideas of its own: read the file's speech
 * cards with the tab's model and send what it wrote to the server, the way a
 * box does at the end of its idea job. Client-side; never throws.
 */

import type { StructuredCompleteFn } from "@/lib/ai-director/structured";
import { labelCards } from "./label";
import { askSeams } from "./refine";
import type { Card } from "./types";

export interface TabCardFile {
	provider: string;
	fileId: string;
}

export async function labelCardsFromTab(
	files: readonly TabCardFile[],
	complete: StructuredCompleteFn,
	opts: { signal?: AbortSignal; maxCards?: number } = {},
): Promise<void> {
	for (const file of files) {
		try {
			const q = new URLSearchParams({ provider: file.provider, fileId: file.fileId });
			// Cuts first, so the summaries are written for the cards that stay.
			await checkSeamsFromTab(file, q, complete, opts).catch((err) => console.warn("[cards] tab cut check skipped:", err));
			const res = await fetch(`/api/cards?${q}`, { credentials: "same-origin" });
			if (!res.ok) continue;
			const body = (await res.json().catch(() => null)) as { cards?: Card[] } | null;
			const cards = (body?.cards ?? []).map((c) => ({ ...c, signposts: Array.isArray(c.signposts) ? c.signposts : [] }));
			const unread = cards.filter((c) => c.kind === "speech" && !c.labelled);
			// A small model on a long file would hold the tab for minutes; a box reads those.
			if (unread.length === 0 || unread.length > (opts.maxCards ?? 90)) continue;
			const result = await labelCards(file, cards, complete, {
				knownTopics: cards.flatMap((c) => c.signposts.filter((s) => s.kind === "topic").map((s) => s.label)),
				signal: opts.signal,
			});
			if (result.labelled === 0) continue;
			await fetch("/api/cards/label", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					provider: file.provider,
					fileId: file.fileId,
					labels: unread
						.filter((c) => c.labelled && c.summary)
						.map((c) => ({ t0: c.t0, t1: c.t1, summary: c.summary, role: c.role, topics: c.signposts.filter((s) => s.kind === "topic").map((s) => s.label) })),
					links: result.links.map((l) => ({ a: { t0: l.a.t0, t1: l.a.t1 }, b: { t0: l.b.t0, t1: l.b.t1 }, kind: l.kind, why: l.why })),
				}),
			});
		} catch (err) {
			console.warn("[cards] tab labels skipped:", err);
		}
	}
}

async function checkSeamsFromTab(
	file: TabCardFile,
	q: URLSearchParams,
	complete: StructuredCompleteFn,
	opts: { signal?: AbortSignal; maxCards?: number },
): Promise<void> {
	const res = await fetch(`/api/cards/seams?${q}`, { credentials: "same-origin" });
	if (!res.ok) return;
	const body = (await res.json().catch(() => null)) as { refined?: boolean; seams?: Array<{ lines: string[]; cut: number }> } | null;
	const seams = body?.seams ?? [];
	// Nothing to ask marks the file checked too, so it is not asked about again.
	if (body?.refined || seams.length > (opts.maxCards ?? 90)) return;
	const { answers, skipped } = seams.length ? await askSeams(seams, complete, { signal: opts.signal }) : { answers: [], skipped: 0 };
	if (opts.signal?.aborted || (seams.length > 0 && skipped === seams.length)) return;
	await fetch("/api/cards/seams", {
		method: "POST",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ provider: file.provider, fileId: file.fileId, answers }),
	});
}
