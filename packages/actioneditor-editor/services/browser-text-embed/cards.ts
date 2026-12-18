/**
 * Card meaning vectors in this tab or an editor box's Chrome: the
 * `source_embed_cards` job with snowflake-arctic-embed-m-v2.0, the job's answer shape
 * (lib/text-embed/cards-job.ts; the box is workers/ai-image-video/src/embed-cards.mjs),
 * and a meaning search's words as a vector for a search the tab runs itself.
 * The relay offers the job here the way it offers CLIP's sentence windows
 * (lib/mcp/index-route.ts); the browser AI manager holds the model as the
 * `text-embed` family, so a device whose budget cannot hold it is refused
 * rather than pushed out of memory.
 */

import { DeviceRefusedError } from "@/lib/browser-ai/device-refused";
import type { LoadProgress } from "@/lib/browser-ai/model-manager";
import {
	EMBED_CARDS_MODEL,
	type EmbedCardsResult,
	embedCardsResult,
	MEANING_SEARCH_UNAVAILABLE,
	parseEmbedCardsArgs,
} from "@/lib/text-embed/cards-job";
import type { McpProgress } from "../mcp-relay-client";

async function leaseTextEmbed(priority: "background" | "interactive", reason: string, onProgress?: (p: LoadProgress) => void) {
	// A page without the editor shell's boot (a guest page before it mounts, a
	// box's headless page) has no families registered, and the manager leases
	// an unregistered family without loading it.
	const [{ acquire }, { registerDefaultFamilies }] = await Promise.all([
		import("@/lib/browser-ai/model-manager"),
		import("@/lib/browser-ai/families"),
	]);
	await registerDefaultFamilies();
	try {
		return await acquire("text-embed", { reason, priority, onProgress });
	} catch (err) {
		// The model could not load or be held here. A card job is background
		// work nobody pressed for, so no sign-up or upgrade prompt opens.
		throw new DeviceRefusedError(err instanceof Error ? err.message : String(err));
	}
}

/** The `source_embed_cards` job here: one vector per card text, packed as a box packs them. */
export async function embedCardsInTab(
	args: Record<string, unknown>,
	onProgress: McpProgress,
	signal?: AbortSignal,
): Promise<EmbedCardsResult> {
	const parsed = parseEmbedCardsArgs(args);
	if (!parsed.ok) throw new Error(parsed.error);
	const lease = await leaseTextEmbed("background", "card meaning vectors", (p) =>
		onProgress({ phase: "models", message: p.message ?? "Loading the text model…", progress: 20 }),
	);
	try {
		onProgress({ phase: "embed", message: `Embedding ${parsed.texts.length} card texts`, progress: 40 });
		const { embedTexts } = await import("./client");
		const { model, vectors } = await embedTexts(
			parsed.texts.map((t) => t.text),
			{ kind: parsed.kind, signal },
		);
		if (model !== EMBED_CARDS_MODEL) throw new Error(`the text model answered ${model}`);
		return embedCardsResult(parsed.texts, vectors, "browser");
	} finally {
		lease.release();
	}
}

/** A search's words as a vector, or why there is none: never thrown, so word search still answers. */
export type TabMeaningQuery =
	| { ok: true; model: string; vector: number[] }
	| { ok: false; unavailable: true; message: string; reason: string };

/** A meaning search's words as a vector in this tab. Never throws. */
export async function embedMeaningQueryInTab(text: string, opts: { signal?: AbortSignal } = {}): Promise<TabMeaningQuery> {
	// Embedded as typed: the tokenizer drops the spaces around it itself.
	const query = typeof text === "string" ? text : "";
	if (!query.trim()) return { ok: false, unavailable: true, message: MEANING_SEARCH_UNAVAILABLE, reason: "no words to search" };
	let lease: Awaited<ReturnType<typeof leaseTextEmbed>> | null = null;
	try {
		lease = await leaseTextEmbed("interactive", "meaning search");
		const { embedQuery } = await import("./client");
		const vector = await embedQuery(query, { signal: opts.signal });
		return { ok: true, model: EMBED_CARDS_MODEL, vector: Array.from(vector) };
	} catch (err) {
		return {
			ok: false,
			unavailable: true,
			message: MEANING_SEARCH_UNAVAILABLE,
			reason: err instanceof Error ? err.message : String(err),
		};
	} finally {
		lease?.release();
	}
}

/**
 * embedMeaningQueryInTab for a search nobody pressed a button for (a search
 * box as it is typed in): it never asks to download the model. With no
 * model on this computer there is no vector, and the search goes by words.
 */
export async function embedMeaningQueryQuietly(text: string, opts: { signal?: AbortSignal } = {}): Promise<TabMeaningQuery> {
	try {
		const [{ downloadAllowed }, { textEmbedDownloadTarget }] = await Promise.all([import("@/lib/browser-ai/download-consent"), import("@/lib/browser-ai/model-downloads")]);
		if (!(await downloadAllowed(textEmbedDownloadTarget()))) {
			return { ok: false, unavailable: true, message: MEANING_SEARCH_UNAVAILABLE, reason: "the meaning model is not on this computer" };
		}
	} catch (err) {
		return { ok: false, unavailable: true, message: MEANING_SEARCH_UNAVAILABLE, reason: err instanceof Error ? err.message : String(err) };
	}
	return embedMeaningQueryInTab(text, opts);
}
