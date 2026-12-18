/**
 * The `translate` family: one opus-mt pair or M2M100 at a time in the
 * translation worker (packages/actioneditor-editor/services/browser-translate). The
 * variant is the hub model's short id, so the size table's "opus-mt" and
 * "m2m100" prefixes match it.
 */

import type { FamilySpec } from "../model-manager";

export const translateFamily: FamilySpec = {
	family: "translate",
	singleVariant: true,
	load: async (variant, { onProgress, signal }) => {
		if (!variant) throw new Error("A translation needs a language pair.");
		// The question was asked where the text came from (translateInTab); this
		// load, maybe for another tab, only checks that someone said yes.
		const [{ guardDownload }, { translateDownloadTarget }] = await Promise.all([import("../download-consent"), import("../model-downloads")]);
		await guardDownload(translateDownloadTarget(variant), signal);
		const { loadTranslateModel } = await import("@/packages/actioneditor-editor/services/browser-translate/client");
		await loadTranslateModel(variant, { onProgress, signal });
	},
	unload: async () => {
		const { unloadTranslate } = await import("@/packages/actioneditor-editor/services/browser-translate/client");
		await unloadTranslate();
	},
	isLoaded: (variant) => {
		// Synchronous by contract; the client module is only loaded once a load ran.
		try {
			const w = globalThis as unknown as { __ecTranslateLoaded?: () => string | null };
			const loaded = w.__ecTranslateLoaded?.() ?? null;
			return loaded !== null && (variant === null || loaded === variant);
		} catch {
			return false;
		}
	},
	// One copy per browser: translateInTab, the only entry point that runs the
	// model, goes through runShared.
	share: {},
};
