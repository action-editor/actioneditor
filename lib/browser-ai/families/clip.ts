/**
 * The `clip` family: CLIP ViT-B/32's two towers in one worker
 * (packages/actioneditor-editor/services/browser-clip), used by the local vision
 * index so a search can match what a frame looks like.
 */

import type { FamilySpec } from "../model-manager";

export const clipFamily: FamilySpec = {
	family: "clip",
	singleVariant: true,
	load: async (_variant, { onProgress, signal }) => {
		// Asked where the work started (browser-clip/client.ts); here only checked.
		const [{ guardDownload }, { clipDownloadTarget }] = await Promise.all([import("../download-consent"), import("../model-downloads")]);
		await guardDownload(clipDownloadTarget(), signal);
		const { loadClipModel } = await import("@/packages/actioneditor-editor/services/browser-clip/client");
		await loadClipModel({ onProgress, signal });
	},
	unload: async () => {
		const { unloadClip } = await import("@/packages/actioneditor-editor/services/browser-clip/client");
		await unloadClip();
	},
	isLoaded: () => {
		// Synchronous by contract; the client module is only loaded once a load ran.
		try {
			const w = globalThis as unknown as { __ecClipLoaded?: () => boolean };
			return w.__ecClipLoaded?.() === true;
		} catch {
			return false;
		}
	},
	// One copy per browser: every entry point that runs the model goes through runShared.
	share: {},
};
