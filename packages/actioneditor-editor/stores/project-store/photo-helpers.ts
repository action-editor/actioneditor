/**
 * The photo editor's engine, and the store's mirror of its projects.
 * Part of the project store (../project-store.ts).
 */
import type { PhotoEngine } from "@actioneditor/core";
import { getPhotoEngine as getCorePhotoEngine } from "@actioneditor/core";
import { useEngineStore } from "../engine-store";
import {
  cachedLayerBitmap,
  loadLayerBitmap,
  unhydratedLayers,
} from "../../services/photo-content";
import { useProjectStore } from "../project-store";
import type { ProjectState } from "./state";

// ── Photo projects ───────────────────────────────────────────────────────────
/**
 * The PhotoEngine holds the open photo projects; the store mirrors them so
 * components re-render. Every write goes through here, so the two cannot drift.
 */
export type StoreSetter = (partial: Partial<ProjectState>) => void;

export function requirePhotoEngine(): PhotoEngine | null {
  const engine =
    useEngineStore.getState().getPhotoEngine() ?? getCorePhotoEngine();
  if (!engine) console.error("PhotoEngine not initialized");
  return engine;
}

export function mirrorPhotoProjects(set: StoreSetter, engine: PhotoEngine): void {
  // A fresh Map: Zustand compares by reference, and mutating the old one in
  // place notifies nobody.
  set({
    photoProjects: new Map(engine.getAllProjects().map((p) => [p.id, p])),
  });
}

/**
 * Mirror the engine's photo projects into the store and fetch their pixels.
 *
 * Called after a project loads: `hydrateEnginesFromProject` puts the layer
 * metadata back, and this is the half that needs IndexedDB, which is why it
 * lives here rather than in `engine-project-state`.
 */
export function adoptPhotoProjectsFromEngine(): void {
  const engine = requirePhotoEngine();
  if (!engine) return;
  mirrorPhotoProjects(useProjectStore.setState, engine);
  void hydratePhotoPixels();
}

/**
 * Put pixels back on layers that have an id but no bitmap — after a project load
 * or an undo that stepped back to an earlier stroke.
 */
export async function hydratePhotoPixels(): Promise<void> {
  const engine = requirePhotoEngine();
  if (!engine) return;
  const missing = unhydratedLayers(engine.getAllProjects());
  if (missing.length === 0) return;

  for (const { projectId, layerId, contentMediaId } of missing) {
    const bitmap =
      cachedLayerBitmap(contentMediaId) ??
      (await loadLayerBitmap(contentMediaId));
    if (!bitmap) continue;
    const project = engine.getProject(projectId);
    if (!project) continue;
    // No id argument: hydration is not an edit, and the pixels are already
    // stored under the id the layer names.
    engine.setProject(engine.setLayerContent(project, layerId, bitmap));
  }
  mirrorPhotoProjects(useProjectStore.setState, engine);
}
