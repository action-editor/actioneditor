/**
 * The vision-index families (`detector`, `dino`, `face-embed`, `ocr`): one
 * ORT-web worker holds all four (packages/actioneditor-editor/services/browser-vision-index),
 * so loading any one loads the set and unloading one drops the set. The
 * ledger keeps an entry per family so the budget sees what an index costs
 * by part; `noteUnloaded` keeps the siblings in step when one is evicted.
 */

import type { FamilySpec } from "../model-manager";
import { noteUnloaded } from "../model-manager";
import type { ModelFamily } from "../types";

const FAMILIES: readonly ModelFamily[] = ["detector", "dino", "face-embed", "ocr"];

function isLoaded(): boolean {
	try {
		const w = globalThis as unknown as { __ecVisionIndexLoaded?: () => boolean };
		return w.__ecVisionIndexLoaded?.() === true;
	} catch {
		return false;
	}
}

function visionIndexFamily(family: ModelFamily): FamilySpec {
	return {
		family,
		singleVariant: true,
		load: async (_variant, { onProgress, signal }) => {
			// Asked where the work started (browser-vision-index/client.ts); here only checked.
			const [{ guardDownload }, { visionIndexDownloadTarget }] = await Promise.all([import("../download-consent"), import("../model-downloads")]);
			await guardDownload(visionIndexDownloadTarget(), signal);
			const { loadVisionIndexModels } = await import("@/packages/actioneditor-editor/services/browser-vision-index/client");
			await loadVisionIndexModels({ onProgress, signal });
		},
		unload: async () => {
			const { unloadVisionIndex } = await import("@/packages/actioneditor-editor/services/browser-vision-index/client");
			await unloadVisionIndex();
			for (const sibling of FAMILIES) {
				if (sibling !== family) noteUnloaded(sibling);
			}
		},
		isLoaded: () => isLoaded(),
		// One copy per browser: every still goes through runShared (indexStill in the client).
		share: {},
	};
}

export const visionIndexFamilies: FamilySpec[] = FAMILIES.map(visionIndexFamily);
