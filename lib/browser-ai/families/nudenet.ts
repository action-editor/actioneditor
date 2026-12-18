/**
 * The `nudenet` family (name kept): the nudity check, Marqo/nsfw-image-detection-384
 * as ICIJ's ONNX, in its own ORT-web worker
 * (packages/actioneditor-editor/services/browser-nudenet), ~22 MB, wasm. It checks
 * images made on this device before they are saved or uploaded.
 */

import type { FamilySpec } from "../model-manager";

export const nudenetFamily: FamilySpec = {
	family: "nudenet",
	singleVariant: true,
	load: async (_variant, { onProgress, signal }) => {
		const { loadNudenet } = await import("@/packages/actioneditor-editor/services/browser-nudenet/client");
		await loadNudenet({ onProgress, signal });
	},
	unload: async () => {
		const { unloadNudenet } = await import("@/packages/actioneditor-editor/services/browser-nudenet/client");
		await unloadNudenet();
	},
	isLoaded: () => {
		try {
			const w = globalThis as unknown as { __ecNudenetLoaded?: () => boolean };
			return w.__ecNudenetLoaded?.() === true;
		} catch {
			return false;
		}
	},
	// One copy per browser: every entry point that runs the model goes through runShared.
	share: {},
};
