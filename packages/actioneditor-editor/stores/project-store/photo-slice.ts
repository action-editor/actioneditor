/**
 * Photo projects: layers, retouching, adjustments, flattening, and export to the media library.
 * A slice of the project store (../project-store.ts).
 */
import type {
  PhotoProject,
  PhotoEngine,
  CreateLayerOptions,
  PhotoBlendMode,
  RetouchingTool,
  AdjustmentType,
  AdjustmentParams,
} from "@actioneditor/core";
import {
  getPhotoAdjustmentEngine,
  getRetouchingEngine,
} from "@actioneditor/core";
import { photoExportName } from "../../services/local-media-names";
import { persistLayerBitmap } from "../../services/photo-content";
import type { ProjectState, ProjectStoreContext } from "./state";
import {
  type StoreSetter,
  mirrorPhotoProjects,
  requirePhotoEngine,
} from "./photo-helpers";

/** Apply one layer edit, store it on the engine, and mirror it. */
function mutatePhoto(
  set: StoreSetter,
  projectId: string,
  edit: (engine: PhotoEngine, project: PhotoProject) => PhotoProject | null,
): PhotoProject | null {
  const engine = requirePhotoEngine();
  if (!engine) return null;
  const project = engine.getProject(projectId);
  if (!project) {
    console.error(`Photo project ${projectId} not found`);
    return null;
  }
  const edited = edit(engine, project);
  if (!edited) return null;
  engine.setProject(edited);
  mirrorPhotoProjects(set, engine);
  return edited;
}

/**
 * Store a layer's new pixels and record where they went.
 *
 * Fire-and-forget from the actions: the edit is already visible, and the write
 * is what makes it survive a reload. Without the `contentMediaId` write-back the
 * layer would reload empty, which is the failure this whole path exists to stop.
 */
async function commitPhotoLayerPixels(
  set: StoreSetter,
  get: () => ProjectState,
  photoProjectId: string,
  layerId: string | undefined,
  bitmap: ImageBitmap,
): Promise<void> {
  if (!layerId) return;
  const engine = requirePhotoEngine();
  if (!engine) return;
  try {
    const contentMediaId = await persistLayerBitmap(get().project.id, bitmap);
    const project = engine.getProject(photoProjectId);
    if (!project) return;
    engine.setProject(
      engine.setLayerContent(project, layerId, bitmap, contentMediaId),
    );
    mirrorPhotoProjects(set, engine);
  } catch (err) {
    console.warn("[ProjectStore] Could not store layer pixels", err);
  }
}

export function createPhotoSlice({ set, get }: ProjectStoreContext): Pick<
  ProjectState,
  | "createPhotoProject"
  | "importPhotoForEditing"
  | "editMediaAsPhoto"
  | "addPhotoLayer"
  | "addPhotoLayerFromImage"
  | "removePhotoLayer"
  | "reorderPhotoLayers"
  | "setPhotoLayerVisibility"
  | "setPhotoLayerOpacity"
  | "setPhotoLayerBlendMode"
  | "selectPhotoLayer"
  | "duplicatePhotoLayer"
  | "renamePhotoLayer"
  | "setPhotoLayerLocked"
  | "applyPhotoRetouch"
  | "addPhotoAdjustment"
  | "updatePhotoAdjustment"
  | "removePhotoAdjustment"
  | "flattenPhotoProject"
  | "exportPhotoToMediaLibrary"
  | "getPhotoProject"
> {
  return {
    // Photo editing actions
    //
    // The PhotoEngine owns the open projects, the same way the mask and
    // particle engines own theirs — that is what lets one capture serve save,
    // undo, and the panel. `photoProjects` here is a mirror of that state, so
    // React re-renders; `mutatePhoto` keeps the two in step and is the only
    // way these actions write.

    createPhotoProject: (width?: number, height?: number, name?: string) => {
      const photoEngine = requirePhotoEngine();
      if (!photoEngine) return null;
      const created = photoEngine.setProject(
        photoEngine.createProject(width, height, name),
      );
      mirrorPhotoProjects(set, photoEngine);
      return created;
    },
    importPhotoForEditing: (image: ImageBitmap, name?: string) => {
      const photoEngine = requirePhotoEngine();
      if (!photoEngine) return null;

      const blank = photoEngine.createProject(
        image.width,
        image.height,
        name || "Photo Edit",
      );
      const withPhoto = photoEngine.importPhoto(blank, image, name);
      photoEngine.setProject(withPhoto);
      mirrorPhotoProjects(set, photoEngine);
      // Store the pixels behind the base layer, so the project is reloadable
      // from the moment it exists rather than from the first retouch.
      void commitPhotoLayerPixels(
        set,
        get,
        withPhoto.id,
        withPhoto.layers[0]?.id,
        image,
      );
      return withPhoto;
    },
    /**
     * Open a media-library image as a layered photo project.
     *
     * The entry point that matters in practice: an image is already on the
     * timeline, and editing it means layers over those pixels.
     */
    editMediaAsPhoto: async (mediaId: string) => {
      const engine = requirePhotoEngine();
      // Reopening the same image returns the stack already on it, so a second
      // click doesn't silently start a parallel edit.
      const existing = engine
        ?.getAllProjects()
        .find((p) => p.sourceMediaId === mediaId);
      if (existing) return existing;

      const item = get().project.mediaLibrary.items.find(
        (i) => i.id === mediaId,
      );
      if (!item?.blob) {
        console.error(`[ProjectStore] No pixels for media ${mediaId}`);
        return null;
      }
      try {
        const bitmap = await createImageBitmap(item.blob);
        const opened = get().importPhotoForEditing(bitmap, item.name);
        if (!opened || !engine) return opened;
        const linked = engine.setProject({
          ...engine.getProject(opened.id)!,
          sourceMediaId: mediaId,
        });
        mirrorPhotoProjects(set, engine);
        return linked;
      } catch (err) {
        console.error("[ProjectStore] Could not decode image", err);
        return null;
      }
    },
    addPhotoLayer: (projectId: string, options?: CreateLayerOptions) =>
      mutatePhoto(set, projectId, (engine, project) =>
        engine.addLayer(project, options),
      ),
    /**
     * Add a layer whose pixels come from an image.
     *
     * The pixels are stored as they are added, because a layer added with
     * `content` alone has no `contentMediaId` and would come back empty after
     * a reload — the same trap `importPhotoForEditing` closes for the base
     * layer.
     */
    addPhotoLayerFromImage: async (
      projectId: string,
      image: ImageBitmap,
      options?: Omit<CreateLayerOptions, "content" | "contentMediaId">,
    ) => {
      const photoEngine = requirePhotoEngine();
      if (!photoEngine) return null;
      const project = photoEngine.getProject(projectId);
      if (!project) return null;

      const before = new Set(project.layers.map((l) => l.id));
      const updated = photoEngine.setProject(
        photoEngine.addLayer(project, {
          ...options,
          name: options?.name ?? "Layer",
          type: "image",
          content: image,
        }),
      );
      mirrorPhotoProjects(set, photoEngine);
      const added = updated.layers.find((l) => !before.has(l.id));
      if (added) {
        void commitPhotoLayerPixels(set, get, projectId, added.id, image);
      }
      return updated;
    },
    removePhotoLayer: (projectId: string, layerId: string) =>
      mutatePhoto(set, projectId, (engine, project) =>
        engine.removeLayer(project, layerId),
      ),
    reorderPhotoLayers: (
      projectId: string,
      fromIndex: number,
      toIndex: number,
    ) =>
      mutatePhoto(set, projectId, (engine, project) => {
        const result = engine.reorderLayers(project, fromIndex, toIndex);
        if (!result.success) {
          console.error(`Failed to reorder layers: ${result.error}`);
          return null;
        }
        return { ...project, layers: result.layers };
      }),
    setPhotoLayerVisibility: (
      projectId: string,
      layerId: string,
      visible?: boolean,
    ) =>
      mutatePhoto(set, projectId, (engine, project) =>
        engine.setLayerVisibility(project, layerId, visible),
      ),
    setPhotoLayerOpacity: (
      projectId: string,
      layerId: string,
      opacity: number,
    ) =>
      mutatePhoto(set, projectId, (engine, project) =>
        engine.setLayerOpacity(project, layerId, opacity),
      ),
    setPhotoLayerBlendMode: (
      projectId: string,
      layerId: string,
      blendMode: PhotoBlendMode,
    ) =>
      mutatePhoto(set, projectId, (engine, project) =>
        engine.setLayerBlendMode(project, layerId, blendMode),
      ),
    selectPhotoLayer: (projectId: string, layerId: string) =>
      mutatePhoto(set, projectId, (engine, project) =>
        engine.selectLayer(project, layerId),
      ),
    duplicatePhotoLayer: (projectId: string, layerId: string) =>
      mutatePhoto(set, projectId, (engine, project) =>
        engine.duplicateLayer(project, layerId),
      ),
    renamePhotoLayer: (projectId: string, layerId: string, name: string) =>
      mutatePhoto(set, projectId, (engine, project) =>
        engine.renameLayer(project, layerId, name),
      ),
    setPhotoLayerLocked: (
      projectId: string,
      layerId: string,
      locked: boolean,
    ) =>
      mutatePhoto(set, projectId, (engine, project) =>
        engine.setLayerLocked(project, layerId, locked),
      ),
    /**
     * Run a retouch tool and write the result back onto the layer.
     *
     * The engines returned a new `ImageBitmap` that nothing consumed, so spot
     * heal, clone stamp and red-eye all "worked" and changed nothing. The
     * write-back is this action.
     */
    applyPhotoRetouch: async (
      projectId: string,
      layerId: string,
      tool: RetouchingTool,
      point: { x: number; y: number },
      radius?: number,
    ) => {
      const photoEngine = requirePhotoEngine();
      if (!photoEngine) return null;
      const project = photoEngine.getProject(projectId);
      const layer = project?.layers.find((l) => l.id === layerId);
      if (!project || !layer) {
        console.error(`[ProjectStore] No photo layer ${layerId}`);
        return null;
      }
      if (layer.locked) return project;
      if (!layer.content) {
        console.error("[ProjectStore] Cannot retouch a layer with no pixels");
        return null;
      }

      const retouching = getRetouchingEngine();
      const size = radius ?? retouching.getBrushConfig().size / 2;
      let retouched: ImageBitmap;
      try {
        if (tool === "spotHeal") {
          retouched = await retouching.spotHeal(
            layer.content,
            point.x,
            point.y,
            size,
          );
        } else if (tool === "cloneStamp") {
          retouched = await retouching.cloneStamp(
            layer.content,
            point.x,
            point.y,
            size,
          );
        } else {
          retouched = await retouching.removeRedEye(
            layer.content,
            point.x,
            point.y,
            size,
          );
        }
      } catch (err) {
        console.error("[ProjectStore] Retouch failed", err);
        return null;
      }

      const updated = photoEngine.setProject(
        photoEngine.setLayerContent(project, layerId, retouched, null),
      );
      mirrorPhotoProjects(set, photoEngine);
      // New pixels, so a new stored id: undo steps back to the previous one.
      void commitPhotoLayerPixels(set, get, projectId, layerId, retouched);
      return updated;
    },
    addPhotoAdjustment: (
      projectId: string,
      layerId: string,
      type: AdjustmentType,
      params: AdjustmentParams[AdjustmentType],
    ) =>
      mutatePhoto(set, projectId, (_engine, project) => {
        const adjustments = getPhotoAdjustmentEngine();
        return adjustments.addAdjustmentToLayer(
          project,
          layerId,
          adjustments.createAdjustment(type, params),
        );
      }),
    updatePhotoAdjustment: (
      projectId: string,
      layerId: string,
      adjustmentId: string,
      params: Record<string, unknown>,
    ) =>
      mutatePhoto(set, projectId, (_engine, project) =>
        getPhotoAdjustmentEngine().updateAdjustment(
          project,
          layerId,
          adjustmentId,
          params,
        ),
      ),
    removePhotoAdjustment: (
      projectId: string,
      layerId: string,
      adjustmentId: string,
    ) =>
      mutatePhoto(set, projectId, (_engine, project) =>
        getPhotoAdjustmentEngine().removeAdjustmentFromLayer(
          project,
          layerId,
          adjustmentId,
        ),
      ),
    flattenPhotoProject: async (projectId: string) => {
      const photoEngine = requirePhotoEngine();
      if (!photoEngine) return null;
      const project = photoEngine.getProject(projectId);
      if (!project) return null;

      const flattened = photoEngine.setProject(
        await photoEngine.flattenLayers(project),
      );
      mirrorPhotoProjects(set, photoEngine);
      const baked = flattened.layers[0];
      if (baked?.content) {
        void commitPhotoLayerPixels(
          set,
          get,
          projectId,
          baked.id,
          baked.content,
        );
      }
      return flattened;
    },
    /**
     * Render the composite into the media library.
     *
     * This is the output path the feature never had: layers and retouching
     * only reach a rendered frame once the composite is a normal image media
     * item that can go on a track.
     */
    exportPhotoToMediaLibrary: async (projectId: string) => {
      const photoEngine = requirePhotoEngine();
      if (!photoEngine) return null;
      const project = photoEngine.getProject(projectId);
      if (!project) return null;

      try {
        const blob = await photoEngine.renderCompositeBlob(project);
        const file = new File([blob], photoExportName(project.name), {
          type: blob.type || "image/png",
        });
        const before = new Set(
          get().project.mediaLibrary.items.map((i) => i.id),
        );
        await get().importMedia(file);
        return (
          get().project.mediaLibrary.items.find((i) => !before.has(i.id)) ??
          null
        );
      } catch (err) {
        console.error("[ProjectStore] Could not export the composite", err);
        return null;
      }
    },
    getPhotoProject: (projectId: string) => {
      const { photoProjects } = get();
      return photoProjects.get(projectId) || null;
    },
  };
}
