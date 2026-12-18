/**
 * engine-project-state.ts — move state between the runtime engine singletons and
 * the saved `Project`.
 *
 * Several features keep their state in a module-level engine rather than on the
 * project: masks, particles, variable speed, background removal, adjustment
 * layers and compound clips. Each needs the same two things — load on project
 * open, collect on save — and each call site used to spell out its own literal
 * list, so a feature could persist through one save path and vanish through
 * another. Both directions live here so adding an engine covers every path.
 *
 * Every engine access is guarded: an engine that isn't up yet must not stop a
 * project from opening or a save from completing.
 */

import {
	getAdjustmentLayerEngine,
	// Get-or-create; the plain `getBackgroundRemovalEngine` returns null until
	// something has constructed the singleton.
	initializeBackgroundRemovalEngine,
	getMotionTrackingEngine,
	getNestedSequenceEngine,
	getPhotoEngine,
	getParticleEngine,
	getSpeedEngine,
	getAllColorGradingSettings,
	loadColorGradingSettings,
	graphicsEngine,
	sceneEngine,
	type Project,
} from "@actioneditor/core";
import { getBeatSyncBridge } from "../bridges/beat-sync-bridge";
import { autoSaveManager } from "../services/auto-save";
import { useEngineStore } from "./engine-store";

/** The engine-owned slice of a project, as saved. */
export type EngineProjectState = Pick<
	Project,
	| "masks"
	| "particles"
	| "speed"
	| "backgroundRemoval"
	| "adjustmentLayers"
	| "nestedSequences"
	| "colorGrading"
	| "motionTracking"
	| "photoProjects"
	| "sceneClips"
	| "object3dClips"
>;

function guard(label: string, fn: () => void): void {
	try {
		fn();
	} catch (err) {
		console.error(`[project-store] Failed to load ${label}`, err);
	}
}

/**
 * Load engine state from a project being opened.
 *
 * Every engine is loaded unconditionally, including with empty data: skipping
 * the empty case is how a previous project's masks or particles leak into the
 * next one as stray artifacts.
 *
 * Masks resolve asynchronously (the engine is lazily constructed with the
 * project dimensions); the promise returned settles once they are in. They
 * land a few microtasks after the load, which is not an edit: a project marked
 * loaded in between still counts as saved once they are in.
 */
export function hydrateEnginesFromProject(project: Project): Promise<void> {
	const masks = useEngineStore
		.getState()
		.getMaskEngine()
		.then((maskEngine) => {
			autoSaveManager.carryProjectSaved(() => {
				maskEngine.resize(project.settings.width, project.settings.height);
				maskEngine.loadMasks(project.masks ?? []);
			});
		})
		.catch((err) => {
			console.error("[project-store] Failed to load masks", err);
		});

	guard("particles", () => getParticleEngine().loadEffects(project.particles ?? []));
	guard("speed", () => getSpeedEngine().loadSpeedData(project.speed ?? []));
	guard("background removal", () =>
		initializeBackgroundRemovalEngine().loadSettings(
			project.backgroundRemoval ?? {},
		),
	);
	guard("adjustment layers", () =>
		getAdjustmentLayerEngine().loadLayers(project.adjustmentLayers ?? []),
	);
	guard("nested sequences", () =>
		getNestedSequenceEngine().loadState(
			project.nestedSequences ?? { compounds: [], instances: [] },
		),
	);
	guard("colour grading", () =>
		loadColorGradingSettings(project.colorGrading ?? {}),
	);
	guard("motion tracking", () =>
		getMotionTrackingEngine().loadState(
			project.motionTracking ?? { tracks: [], attachments: [] },
		),
	);
	// Layer metadata only; the pixels are fetched from the blob store afterwards
	// by the store, which is the side that can reach IndexedDB.
	guard("photo projects", () =>
		getPhotoEngine().loadState(project.photoProjects ?? []),
	);
	guard("3D scenes", () => {
		sceneEngine.loadSceneClips(project.sceneClips ?? []);
		sceneEngine.loadObjectClips(project.object3dClips ?? []);
	});
	// Shapes and SVGs reach the engine through their `_shotstack` sidebands,
	// but Lottie and stickers have none, so these are their only way back in —
	// `reconstruct-template-graphics` fills them from the extension blob.
	//
	// Load-only, deliberately. `collectEngineProjectState` does not gather them
	// back, because everything it lists must also have an undo recorder, and
	// GraphicsEngine has no change signal to drive one. The template save reads
	// these straight off the live engine in `openreel-ext-sync` instead.
	guard("lottie", () =>
		graphicsEngine.loadLottieClips(project.lottieClips ?? []),
	);
	guard("stickers", () =>
		graphicsEngine.loadStickerClips(project.stickerClips ?? []),
	);
	guard("plugin clips", () =>
		graphicsEngine.loadPluginClips(project.pluginClips ?? []),
	);
	// Beat markers are the one item stored on the timeline rather than the project
	// root, so they ride along here instead of in EngineProjectState — the save side
	// is the bridge writing them into the timeline as they change.
	guard("beat markers", () =>
		getBeatSyncBridge().hydrateFromProject(project.timeline),
	);
	return masks;
}

function read<T>(label: string, fn: () => T, fallback: T): T {
	try {
		return fn() ?? fallback;
	} catch (err) {
		console.error(`[project-store] Failed to collect ${label}`, err);
		return fallback;
	}
}

/**
 * `project` with what the engines hold laid over it, as a save would write it.
 * For anything that reads the project to decide what a frame is made of (the
 * fast export's plan and its saved chunks): a mask or a grade only the engine
 * knows about would otherwise be missed.
 */
export function withEngineProjectState<T extends object>(project: T): T & EngineProjectState {
	return { ...project, ...collectEngineProjectState() };
}

/** Collect engine state for a save. */
export function collectEngineProjectState(): EngineProjectState {
	return {
		masks: read(
			"masks",
			() => useEngineStore.getState().maskEngine?.getAllMasks() ?? [],
			[],
		),
		particles: read("particles", () => getParticleEngine().getAllEffects(), []),
		speed: read("speed", () => getSpeedEngine().getAllSpeedData(), []),
		backgroundRemoval: read(
			"background removal",
			() => initializeBackgroundRemovalEngine().getAllSettings(),
			{},
		),
		adjustmentLayers: read(
			"adjustment layers",
			() => getAdjustmentLayerEngine().getAllLayers(),
			[],
		),
		nestedSequences: read(
			"nested sequences",
			() => getNestedSequenceEngine().serializeState(),
			{ compounds: [], instances: [] },
		),
		colorGrading: read("colour grading", () => getAllColorGradingSettings(), {}),
		motionTracking: read(
			"motion tracking",
			() => getMotionTrackingEngine().serializeState(),
			{ tracks: [], attachments: [] },
		),
		photoProjects: read(
			"photo projects",
			() => getPhotoEngine().serializeState(),
			[],
		),
		sceneClips: read("3D scenes", () => sceneEngine.getAllSceneClips(), []),
		object3dClips: read(
			"3D objects",
			() => sceneEngine.getAllObjectClips(),
			[],
		),
	};
}
