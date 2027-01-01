/**
 * openreel-generation-queue.ts — FIFO mutex that serializes every
 * store-mutating "generation" run (clip generation, regeneration, transcript
 * regeneration) so they never interleave on the shared global `useProjectStore`.
 *
 * Why: the generation pipeline and the embedded OpenReel editor share one
 * global Zustand project store. Two concurrent runs — or a run racing the
 * editor's own load — corrupt the project (duplicate video tracks/captions).
 * Serializing all runs through a single in-memory queue removes the race.
 *
 * `withGenerationLock(fn)` is the high-level wrapper used by all callers. It:
 *   1. Acquires the FIFO slot (waits for any prior run to finish).
 *   2. Flips the store's `generationInProgress` flag → editor goes read-only.
 *   3. Waits (with timeout) for the editor host to finish its one-time load.
 *   4. Snapshots the editor session: project ref, engine clips and engine state,
 *      undo history, metadata, which template is open and its held version.
 *   5. Pauses editor autosave for the duration of the run.
 *   6. Runs `fn`.
 *   7. In `finally`: restores the snapshot, resumes autosave, releases the slot.
 *
 * The queue is per-JS-context (one browser tab). Separate tabs have separate
 * stores and write independent DB rows, so cross-tab runs don't collide.
 */

import {
	getOpenTemplateLineage,
	setOpenTemplateLineage,
} from "@/packages/actioneditor-editor/editor/open-template-lineage";
import {
	heldTemplateVersion,
	noteTemplateVersion,
} from "@/packages/actioneditor-editor/services/editor-session-realm";
import { boundTemplateFor } from "@/packages/actioneditor-editor/services/project-template-binding";

// ── Module-level FIFO mutex state ────────────────────────────────────────────

/** Tail of the promise chain. Each acquire awaits the previous run's release. */
let tail: Promise<void> = Promise.resolve();
/** Number of runs currently queued (waiting for the slot). */
let waiting = 0;
/** Number of runs currently holding the slot (0 or 1 — it's a mutex). */
let active = 0;

async function setStoreGenerationInProgress(value: boolean): Promise<void> {
	try {
		const [{ useProjectStore }, { autoSaveManager }] = await Promise.all([
			import("@/packages/actioneditor-editor/stores/project-store"),
			import("@/packages/actioneditor-editor/services/auto-save"),
		]);
		// What was changed in the last seconds is neither saved nor copied yet, and with the flag up it will not be.
		if (value) autoSaveManager.keepCopyNow();
		useProjectStore.getState().setGenerationInProgress?.(value);
	} catch {
		// Store may not be present (e.g. SSR / non-editor context) — ignore.
	}
}

/** How many runs are queued ahead, waiting for the slot (for UI feedback). */
export function getWaitingCount(): number {
	return waiting;
}

/** True while any run holds the generation slot. */
export function isGenerationActive(): boolean {
	return active > 0;
}

/**
 * Acquire the single generation slot (FIFO). Resolves once any prior run has
 * released. Returns a `release` function that MUST be called (in a `finally`).
 * `borrowsStore: false` for a holder that leaves the store's project as it is
 * (withGenerationSlot): the flag stays down and the editor editable.
 */
export async function acquireGenerationSlot(
	opts: { borrowsStore?: boolean } = {},
): Promise<() => void> {
	waiting++;
	const prev = tail;
	let releaseInner!: () => void;
	const done = new Promise<void>((resolve) => {
		releaseInner = resolve;
	});
	// The next acquirer will await this run's `done`.
	tail = prev.then(() => done);

	await prev;
	waiting--;
	active++;
	// Lowered, not left alone, for a holder that does not borrow the store: the
	// run before it lowers the flag a moment after it releases.
	await setStoreGenerationInProgress(opts.borrowsStore !== false);

	let released = false;
	return () => {
		if (released) return;
		released = true;
		active = Math.max(0, active - 1);
		if (active === 0) {
			// Queue drained → clear the flag (fire-and-forget).
			void setStoreGenerationInProgress(false);
		}
		releaseInner();
	};
}

/**
 * Run `fn` holding the generation slot without borrowing the store: no run is
 * swapping the store's project when it starts, and none starts until it ends.
 * No snapshot and no autosave pause. For the save a Generate run makes before
 * it reads its templates (packages/actioneditor-editor/editor/generate/save-before-generate.ts).
 */
export async function withGenerationSlot<T>(fn: () => Promise<T>): Promise<T> {
	const release = await acquireGenerationSlot({ borrowsStore: false });
	try {
		return await fn();
	} finally {
		release();
	}
}

// ── Editor snapshot/restore ──────────────────────────────────────────────────

interface EditorSnapshot {
	project: unknown;
	textClips: unknown[];
	shapeClips: unknown[];
	svgClips: unknown[];
	stickerClips: unknown[];
	lottieClips: unknown[];
	pluginClips: unknown[];
	clipUndoStack: unknown[];
	clipRedoStack: unknown[];
	metadata: ShotstackMetadata | null;
	lineage: ReturnType<typeof getOpenTemplateLineage>;
	/** The store's hold on the other engines and the history (holdEditorState). */
	putBack: (() => Promise<void>) | null;
	/** The template the project lives on, and the version of it this page holds. */
	templateId: string | null;
	heldVersion: string | null;
}

type ProjectStoreModule = typeof import("@/packages/actioneditor-editor/stores/project-store");
type EngineStoreModule = typeof import("@/packages/actioneditor-editor/stores/engine-store");
type MetadataStore = typeof import("@/packages/actioneditor-editor/stores/shotstack-metadata-store")["useShotstackMetadataStore"];
type ShotstackMetadata = ReturnType<ReturnType<MetadataStore["getState"]>["getMetadata"]>;

/**
 * Largest amount of time we will ever wait for an in-flight editor load before
 * giving up, even when `editorInitializing` is true. Prevents a wedged load
 * from stalling generation forever.
 */
const EDITOR_INIT_SAFETY_CAP_MS = 120_000;

/**
 * Wait until the editor host has finished its one-time `loadProject` (sets
 * `editorInitialized`). Resolves `true` if initialized, `false` on timeout.
 *
 * The short `timeoutMs` only applies when NO editor load is in flight
 * (`editorInitializing === false`) — e.g. headless/non-editor contexts where no
 * load will ever come. When the editor is genuinely mid-load (common on
 * low-powered machines), we keep waiting up to a large safety cap so the slow
 * load can never finish after the run starts and clobber its project.
 *
 * A machine's page (worker-boot.tsx) never opens the editor, so a run there does
 * not wait: it lost these 12 s on every video, and again on every reframed clip.
 */
function waitForEditorInitialized(
  ps: ProjectStoreModule["useProjectStore"],
  timeoutMs: number,
): Promise<boolean> {
  if (ps.getState().editorInitialized) return Promise.resolve(true);
  const machinePage = (globalThis as { __isSaladWorker?: boolean }).__isSaladWorker === true;
  if (machinePage && !ps.getState().editorInitializing) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const startedAt = Date.now();

    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub();
      resolve(value);
    };

    // When the short timer fires, only give up if no load is pending. If a load
    // is in flight, re-arm and keep waiting (bounded by the safety cap).
    const onTimeout = () => {
      if (settled) return;
      const state = ps.getState();
      if (state.editorInitialized) {
        finish(true);
        return;
      }
      const elapsed = Date.now() - startedAt;
      if (state.editorInitializing && elapsed < EDITOR_INIT_SAFETY_CAP_MS) {
        timer = setTimeout(onTimeout, timeoutMs);
        return;
      }
      finish(false);
    };

    let timer = setTimeout(onTimeout, timeoutMs);

    const unsub = ps.subscribe(
      (state) => state.editorInitialized,
      (initialized) => {
        if (initialized) finish(true);
      },
    );

    // Guard against a flip that happened between the check and subscribe.
    if (ps.getState().editorInitialized) finish(true);
  });
}

/**
 * Snapshot the editor session by reference. Zustand updates are immutable
 * (`createNewProject`/`addClipToNewTrack` replace the object), so keeping the
 * current `project` reference is safe and avoids cloning large media blobs.
 * Engine clips and undo stacks are captured so generation churn doesn't leak
 * into the user's editor session, and the store holds the rest of what a load
 * replaces: masks, particles, speed and the other engines, and the history.
 */
function takeEditorSnapshot(
	ps: ProjectStoreModule["useProjectStore"],
	es: EngineStoreModule["useEngineStore"],
	ms: MetadataStore | null,
): EditorSnapshot {
	// First: it moves edits still in their debounce window into the stacks read below.
	// This runs before the lock's try/finally, so a throw must not escape it and
	// keep the slot.
	let putBack: EditorSnapshot["putBack"] = null;
	try {
		putBack = ps.getState().holdEditorState?.() ?? null;
	} catch (err) {
		console.warn("[GenerationQueue] Failed to hold engine state:", err);
	}
	const state = ps.getState();
	const titleEngine = es.getState().getTitleEngine?.();
	const graphicsEngine = es.getState().getGraphicsEngine?.();
	const templateId = boundTemplateFor(state.project?.id);
	return {
		putBack,
		templateId,
		heldVersion: templateId ? heldTemplateVersion(templateId) : null,
		project: state.project,
		textClips: titleEngine?.getAllTextClips?.() ?? [],
		shapeClips: graphicsEngine?.getAllShapeClips?.() ?? [],
		svgClips: graphicsEngine?.getAllSVGClips?.() ?? [],
		stickerClips: graphicsEngine?.getAllStickerClips?.() ?? [],
		lottieClips: graphicsEngine?.getAllLottieClips?.() ?? [],
		pluginClips: graphicsEngine?.getAllPluginClips?.() ?? [],
		clipUndoStack: [...(state.clipUndoStack ?? [])],
		clipRedoStack: [...(state.clipRedoStack ?? [])],
		metadata: ms?.getState().getMetadata() ?? null,
		lineage: getOpenTemplateLineage(),
	};
}

/** Settles once the masks are back in their engine, which a load does a moment later. */
async function restoreEditorSnapshot(
	snap: EditorSnapshot,
	ps: ProjectStoreModule["useProjectStore"],
	es: EngineStoreModule["useEngineStore"],
	ms: MetadataStore | null,
): Promise<void> {
	// Before the stacks go back: the run's own open edit windows close onto the
	// run's history.
	let masks: Promise<void> | undefined;
	try {
		masks = snap.putBack?.();
	} catch (err) {
		console.warn("[GenerationQueue] Failed to restore engine state:", err);
	}
	const titleEngine = es.getState().getTitleEngine?.();
	const graphicsEngine = es.getState().getGraphicsEngine?.();
	try {
		titleEngine?.loadTextClips?.(snap.textClips as never);
		graphicsEngine?.loadShapeClips?.(snap.shapeClips as never);
		graphicsEngine?.loadSVGClips?.(snap.svgClips as never);
		graphicsEngine?.loadStickerClips?.(snap.stickerClips as never);
		graphicsEngine?.loadLottieClips?.(snap.lottieClips as never);
		graphicsEngine?.loadPluginClips?.((snap.pluginClips ?? []) as never);
	} catch (err) {
		console.warn("[GenerationQueue] Failed to restore engine clips:", err);
	}
	ps.setState({
		project: snap.project as never,
		clipUndoStack: snap.clipUndoStack as never,
		clipRedoStack: snap.clipRedoStack as never,
	});
	// A run that loads a template replaces the metadata too; the next save of the
	// restored project must not write that template's fields into this one.
	if (snap.metadata) ms?.getState().setMetadata(snap.metadata);
	// And which template is open: a run that loads an instance marks the session
	// as that instance, and the row-preview guard on a save reads this.
	setOpenTemplateLineage(snap.lineage);
	// The page keeps one held version, which the run's loads take; a save of the
	// open template names it.
	if (snap.templateId && heldTemplateVersion(snap.templateId) === null) {
		noteTemplateVersion(snap.templateId, snap.heldVersion);
	}
	// Autosave stays paused until they are in.
	await masks;
}

// ── High-level wrapper ───────────────────────────────────────────────────────

export interface GenerationLockOptions {
	/** Called once if this run had to queue behind others (waitingAhead > 0). */
	onWaiting?: (waitingAhead: number) => void;
	/** Max time to wait for the editor's one-time load before proceeding. */
	editorInitTimeoutMs?: number;
}

/**
 * Run a store-mutating generation `fn` with full coordination: FIFO
 * serialization, `generationInProgress` flag, editor snapshot/restore, and
 * autosave pause. Always restores + releases in `finally`, even on throw/abort,
 * so the queue can never stall.
 */
export async function withGenerationLock<T>(
	fn: () => Promise<T>,
	opts: GenerationLockOptions = {},
): Promise<T> {
	const waitingAhead = getWaitingCount();
	if (waitingAhead > 0) {
		try {
			opts.onWaiting?.(waitingAhead);
		} catch {
			/* ignore UI callback errors */
		}
	}

	const release = await acquireGenerationSlot();

	type AutoSaveManager =
		typeof import("@/packages/actioneditor-editor/services/auto-save")["autoSaveManager"];

	let ps: ProjectStoreModule["useProjectStore"] | null = null;
	let es: EngineStoreModule["useEngineStore"] | null = null;
	let ms: MetadataStore | null = null;
	let autoSave: AutoSaveManager | null = null;

	try {
		const projectMod = await import(
			"@/packages/actioneditor-editor/stores/project-store"
		);
		const engineMod = await import("@/packages/actioneditor-editor/stores/engine-store");
		const autoSaveMod = await import("@/packages/actioneditor-editor/services/auto-save");
		const metadataMod = await import("@/packages/actioneditor-editor/stores/shotstack-metadata-store");
		ms = metadataMod.useShotstackMetadataStore;
		ps = projectMod.useProjectStore;
		es = engineMod.useEngineStore;
		autoSave = autoSaveMod.autoSaveManager;
	} catch (err) {
		// Editor stores unavailable — run without snapshot coordination.
		console.warn("[GenerationQueue] Editor stores unavailable:", err);
	}

	let snapshot: EditorSnapshot | null = null;
	if (ps && es) {
		const initialized = await waitForEditorInitialized(
			ps,
			opts.editorInitTimeoutMs ?? 12000,
		);
		if (initialized) {
			snapshot = takeEditorSnapshot(ps, es, ms);
			autoSave?.pause?.();
		}
	}

	try {
		return await fn();
	} finally {
		if (snapshot && ps && es) {
			await restoreEditorSnapshot(snapshot, ps, es, ms);
		}
		autoSave?.resume?.();
		release();
	}
}
