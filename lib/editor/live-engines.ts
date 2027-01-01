/**
 * openreel-live-engines.ts — resolve every live engine that owns persistable
 * state into the option bag `buildExtensionsFromEngines` takes.
 *
 * There are two save paths: the interactive editor host, and
 * `saveProjectAsTemplate` (MCP + pipeline saves). They each used to carry their
 * own literal engine list, which is how a feature could persist when a human
 * saved and silently vanish when an agent saved. Adding an engine here covers
 * both by construction.
 *
 * Browser-only. Engine imports are dynamic so server-rendered callers of the
 * save modules don't drag the engine bundle in.
 */

import type { BuildExtensionsOptions } from "./ext-sync";

export type LiveEngineOptions = Omit<
	BuildExtensionsOptions,
	"project" | "existing"
>;

/**
 * Best-effort: an engine that isn't up yet resolves to null/undefined, and
 * `buildExtensionsFromEngines` treats that as "no source for this bucket" —
 * which carries previously-saved data forward rather than clearing it.
 */
export async function collectLiveEngines(): Promise<LiveEngineOptions> {
	return readLiveEngines(await loadLiveEngineModules());
}

/** The modules the engines live in; null for one that is not available here (SSR, teardown). */
export interface LiveEngineModules {
	store: typeof import("@/packages/actioneditor-editor/stores/engine-store") | null;
	core: typeof import("@actioneditor/core") | null;
}

export async function loadLiveEngineModules(): Promise<LiveEngineModules> {
	const [store, core] = await Promise.all([
		import("@/packages/actioneditor-editor/stores/engine-store").catch(() => null),
		import("@actioneditor/core").catch(() => null),
	]);
	return { store, core };
}

/** `collectLiveEngines` with its modules in hand: in one step, for a page that is closing (lib/editor/project-edit.ts). */
export function readLiveEngines({ store, core }: LiveEngineModules): LiveEngineOptions {
	const opts: LiveEngineOptions = {};

	try {
		if (!store) throw new Error("no engine store");
		const state = store.useEngineStore.getState();
		opts.titleEngine = state.getTitleEngine?.() ?? null;
		opts.graphicsEngine = state.getGraphicsEngine?.() ?? null;
		opts.maskEngine = state.maskEngine ?? null;
	} catch {
		/* engine store unavailable (SSR / teardown) — leave the buckets unset */
	}

	try {
		if (!core) throw new Error("no engines");
		const {
			getParticleEngine,
			getSpeedEngine,
			// Get-or-create; the plain getter returns null until something has
			// constructed the singleton.
			initializeBackgroundRemovalEngine,
			getAdjustmentLayerEngine,
			getNestedSequenceEngine,
			getMotionTrackingEngine,
			getPhotoEngine,
			getAllColorGradingSettings,
			serializeColorGradingMap,
			sceneEngine,
		} = core;
		opts.sceneEngine = sceneEngine;
		opts.particleEngine = getParticleEngine();
		opts.speedEngine = getSpeedEngine();
		opts.backgroundRemovalEngine = initializeBackgroundRemovalEngine();
		opts.adjustmentLayerEngine = getAdjustmentLayerEngine();
		opts.nestedSequenceEngine = getNestedSequenceEngine();
		opts.motionTrackingEngine = getMotionTrackingEngine();
		opts.photoEngine = getPhotoEngine();
		// Grading has no engine object; it's a module-level store, and its LUT has
		// to be base64'd on the way out because a raw Uint8Array isn't JSON.
		opts.colorGradingSource = {
			getAllColorGrading: () =>
				serializeColorGradingMap(getAllColorGradingSettings()),
		};
	} catch {
		/* core bundle unavailable */
	}

	return opts;
}
