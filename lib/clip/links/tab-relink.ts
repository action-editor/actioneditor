/**
 * After a browser tab saves clip ideas of its own: have the server rebuild
 * the file's links, and type the pairs it proposes with the tab's model.
 * Client-side; never throws, since links are an extra.
 */

import type { TypedPair } from "./store";
import type { ClipLink } from "./types";

export interface RelinkFile {
	provider: string;
	fileId: string;
}

async function rebuild(file: RelinkFile, typed?: ClipLink[]): Promise<{ pairs?: TypedPair[] } | null> {
	const res = await fetch("/api/clip-links/rebuild", {
		method: "POST",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ provider: file.provider, fileId: file.fileId, ...(typed ? { typed } : {}) }),
	});
	if (!res.ok) return null;
	return (await res.json().catch(() => null)) as { pairs?: TypedPair[] } | null;
}

export async function relinkFromTab(
	files: readonly RelinkFile[],
	opts: {
		/** Asks the tab's model how each pair relates (clip-segment-detection-llm.ts typeClipLinkPairs). */
		typePairs?: (pairs: TypedPair[]) => Promise<ClipLink[]>;
		/** Let the ideas' own save land first. */
		delayMs?: number;
	} = {},
): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, opts.delayMs ?? 2500));
	for (const file of files) {
		try {
			const first = await rebuild(file);
			const pairs = first?.pairs ?? [];
			if (pairs.length === 0 || !opts.typePairs) continue;
			const typed = await opts.typePairs(pairs);
			if (typed.length > 0) await rebuild(file, typed);
		} catch (err) {
			console.warn("[clip-links] relink skipped:", err);
		}
	}
}
