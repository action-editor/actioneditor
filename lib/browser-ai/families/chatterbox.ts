/**
 * Chatterbox voice clone (~1.5 GB of weights in its own WebGPU worker).
 * `terminateChatterbox` is the only reliable unload: the worker owns the ORT
 * sessions, so dropping the worker drops the GPU buffers with it.
 */

import type { FamilySpec } from "../model-manager";

export const chatterboxFamily: FamilySpec = {
	family: "chatterbox",
	singleVariant: true,
	load: async (_variant, { onProgress }) => {
		const { loadChatterboxHere } = await import("../../tts/chatterbox-client");
		await loadChatterboxHere((p) => {
			const prog = p as { loaded?: number; total?: number; progress?: number; status?: string; file?: string };
			onProgress({
				loaded: prog.loaded,
				total: prog.total,
				pct: typeof prog.progress === "number" ? prog.progress / 100 : undefined,
				message: prog.file ? `Downloading ${prog.file}` : prog.status,
			});
		});
	},
	unload: async () => {
		const { terminateChatterbox } = await import("../../tts/chatterbox-client");
		terminateChatterbox();
	},
	isLoaded: () => {
		// Synchronous answer without pulling the module in: the manager's own
		// ledger is the source of truth once the family has loaded through it.
		return false;
	},
	// One copy per browser: speech goes through runOnGpuTrack (lib/tts/chatterbox-client.ts).
	share: {},
};
