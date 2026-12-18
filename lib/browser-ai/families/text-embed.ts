/**
 * The `text-embed` family: snowflake-arctic-embed-m-v2.0 (8-bit) in one worker
 * (packages/actioneditor-editor/services/browser-text-embed), used for card meaning
 * vectors (`source_embed_cards`) and a meaning search's words. The two files
 * come from the Hugging Face hub at one pinned revision, checked by SHA-256
 * and kept in Cache Storage, as a box bakes them.
 */

import type { FamilySpec } from "../model-manager";

export const textEmbedFamily: FamilySpec = {
	family: "text-embed",
	singleVariant: true,
	load: async (_variant, { onProgress, signal }) => {
		// Asked where the work started (browser-text-embed/client.ts); here only checked.
		const [{ guardDownload }, { textEmbedDownloadTarget }] = await Promise.all([import("../download-consent"), import("../model-downloads")]);
		await guardDownload(textEmbedDownloadTarget(), signal);
		const { loadTextEmbedModel } = await import("@/packages/actioneditor-editor/services/browser-text-embed/client");
		await loadTextEmbedModel({ onProgress, signal });
	},
	unload: async () => {
		const { unloadTextEmbed } = await import("@/packages/actioneditor-editor/services/browser-text-embed/client");
		await unloadTextEmbed();
	},
	isLoaded: () => {
		// Synchronous by contract; the client module is only loaded once a load ran.
		try {
			const w = globalThis as unknown as { __ecTextEmbedLoaded?: () => boolean };
			return w.__ecTextEmbedLoaded?.() === true;
		} catch {
			return false;
		}
	},
	// One copy per browser: every entry point that runs the model goes through runShared.
	share: {},
};
