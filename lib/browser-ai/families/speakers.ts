/**
 * The `speakers` family: the who-is-talking voice separator, sherpa-onnx built
 * for the browser (public/lib/sherpa-speakers/) with the box's two model
 * files (6 MB segmentation, 40 MB TitaNet), in its own wasm worker
 * (packages/actioneditor-editor/services/browser-speakers). A job used to open its own
 * separator and close it at the end, outside the ledger; it now loads here,
 * once per browser, and the job lets it go when nothing else uses it.
 */

import type { FamilySpec } from "../model-manager";

export const speakersFamily: FamilySpec = {
	family: "speakers",
	singleVariant: true,
	load: async (_variant, { onProgress, signal }) => {
		// Asked where the work started (browser-speakers/client.ts); here only checked.
		// The Claude artifact carries the two models (scripts/artifact/build.mjs): nothing to ask.
		if (!(await import("@/lib/llm/backends/claude-plan-backend")).isClaudeArtifact()) {
			const [{ guardDownload }, { speakersDownloadTarget }] = await Promise.all([import("../download-consent"), import("../model-downloads")]);
			await guardDownload(speakersDownloadTarget(), signal);
		}
		const { loadSpeakerModels } = await import("@/packages/actioneditor-editor/services/browser-speakers/client");
		await loadSpeakerModels({ onProgress, signal });
	},
	unload: async () => {
		const { unloadSpeakerModels } = await import("@/packages/actioneditor-editor/services/browser-speakers/client");
		unloadSpeakerModels();
	},
	isLoaded: () => {
		try {
			const w = globalThis as unknown as { __ecSpeakersLoaded?: () => boolean };
			return w.__ecSpeakersLoaded?.() === true;
		} catch {
			return false;
		}
	},
	// One copy per browser: separate and voiceprints go through runShared.
	share: {},
};
