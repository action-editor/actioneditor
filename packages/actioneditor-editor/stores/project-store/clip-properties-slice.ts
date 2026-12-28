/**
 * A clip's properties: transform, blending, emphasis, 3D rotation and perspective, swapping its
 * media, merge fields and timing.
 * A slice of the project store (../project-store.ts).
 */
import type {
  Project,
  Clip,
  Transform,
  ClipTimingPolicy,
} from "@actioneditor/core";
import { v4 as uuidv4 } from "uuid";
import { useEngineStore } from "../engine-store";
import { useShotstackMetadataStore } from "../shotstack-metadata-store";
import {
  mergeToken,
  normalizeMergeKey,
  wholeMergeKey,
} from "@/lib/bulk-generate/merge-keys";
import type {
  ClipMergeInfo,
  ClipMergeKind,
  ProjectState,
  ProjectStoreContext,
} from "./state";
import { beginPropertySnapshot } from "./clip-history";
import type { StoreSetter } from "./photo-helpers";

function findClipById(project: Project, clipId: string): Clip | undefined {
  for (const track of project.timeline.tracks) {
    const clip = track.clips.find((c) => c.id === clipId);
    if (clip) return clip;
  }
  return undefined;
}

function countClipsUsingMedia(project: Project, mediaId: string): number {
  let count = 0;
  for (const track of project.timeline.tracks) {
    for (const clip of track.clips) if (clip.mediaId === mediaId) count++;
  }
  return count;
}

/** Rewrite `{{ FROM }}` to `{{ TO }}`, including tokens inside larger strings. */
function renameTokensInString(value: string, from: string, to: string): string {
  if (!value || !value.includes("{{")) return value;
  return value.replace(
    /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g,
    (whole, key: string) =>
      normalizeMergeKey(key) === from ? mergeToken(to) : whole,
  );
}

/**
 * Read a clip's merge binding.
 *
 * The clip's own value is always real content, bound or not — that content is the
 * fallback. A legacy template that stored the token in place of the content is
 * still recognised, and its fallback comes off the merge entry.
 */
function readClipMergeInfo(
  state: { project: Project },
  clipId: string,
): ClipMergeInfo | null {
  const fallbackFor = (key: string): string => {
    const entries = useShotstackMetadataStore.getState().metadata.merge ?? [];
    const hit = entries.find((m) => normalizeMergeKey(m.find) === key);
    return String(hit?.replace ?? "");
  };

  const clip = findClipById(state.project, clipId);
  if (clip) {
    const media = state.project.mediaLibrary.items.find(
      (m) => m.id === clip.mediaId,
    );
    // A 3D model has no substitutable src, so it is not a merge target.
    if (!media || media.type === "model") return null;
    const url = media.originalUrl ?? "";
    const legacyKey = wholeMergeKey(url);
    const key = normalizeMergeKey(clip.mergeKey) || legacyKey;
    return {
      clipId,
      kind: media.type,
      key: key || null,
      fallback: legacyKey ? fallbackFor(legacyKey) : url,
    };
  }

  const textClip = useEngineStore.getState().getTitleEngine()?.getTextClip(clipId);
  if (textClip) {
    const text = textClip.text ?? "";
    const legacyKey = wholeMergeKey(text);
    const key = normalizeMergeKey(textClip.mergeKey) || legacyKey;
    return {
      clipId,
      kind: "text",
      key: key || null,
      fallback: legacyKey ? fallbackFor(legacyKey) : text,
    };
  }

  return null;
}

/**
 * Set or clear a clip's merge binding, whichever engine owns the clip.
 *
 * Media clips fork their library item first: several clips can share one item,
 * and binding must not drag the others along.
 */
function setClipMergeKey(
  get: () => ProjectState,
  set: StoreSetter,
  clipId: string,
  kind: ClipMergeKind,
  key: string | null,
): boolean {
  if (kind === "text") {
    const titleEngine = useEngineStore.getState().getTitleEngine();
    if (!titleEngine?.getTextClip(clipId)) return false;
    titleEngine.updateTextClip(clipId, { mergeKey: key ?? null });
    set({ project: { ...get().project, modifiedAt: Date.now() } });
    return true;
  }

  const { project } = get();
  const clip = findClipById(project, clipId);
  if (!clip) return false;

  const sharers = countClipsUsingMedia(project, clip.mediaId);
  const forkMedia = key !== null && sharers > 1;
  const targetMediaId = forkMedia ? uuidv4() : clip.mediaId;

  let items = project.mediaLibrary.items;
  if (forkMedia) {
    const original = items.find((m) => m.id === clip.mediaId);
    if (!original) return false;
    items = [...items, { ...original, id: targetMediaId }];
  }

  const tracks = project.timeline.tracks.map((track) => ({
    ...track,
    clips: track.clips.map((c) => {
      if (c.id !== clipId) return c;
      const { mergeKey: _prev, ...rest } = c;
      const next = key ? { ...rest, mergeKey: key } : rest;
      return forkMedia ? { ...next, mediaId: targetMediaId } : next;
    }),
  }));

  set({
    project: {
      ...project,
      timeline: { ...project.timeline, tracks },
      ...(forkMedia ? { mediaLibrary: { ...project.mediaLibrary, items } } : {}),
      modifiedAt: Date.now(),
    },
  });
  return true;
}

export function createClipPropertiesSlice({
  set,
  get,
}: ProjectStoreContext): Pick<
  ProjectState,
  | "updateClipTransform"
  | "updateClipBlendMode"
  | "updateClipBlendOpacity"
  | "updateClipEmphasisAnimation"
  | "updateClipRotate3D"
  | "updateClipPerspective"
  | "updateClipTransformStyle"
  | "swapClipMedia"
  | "getClipMergeInfo"
  | "bindClipMergeField"
  | "unbindClipMergeField"
  | "renameClipMergeKeys"
  | "updateClipTiming"
> {
  return {
    updateClipTransform: (
      clipId: string,
      transformUpdate: Partial<Transform>,
      options?: { keepCropKeyframes?: boolean },
    ) => {
      beginPropertySnapshot(clipId);
      const { project } = get();

      // Try timeline clips first
      let found = false;
      const newTracks = project.timeline.tracks.map((track) => {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex === -1) return track;

        found = true;
        const clip = track.clips[clipIndex];
        const newTransform = {
          ...clip.transform,
          ...transformUpdate,
          position: {
            ...clip.transform.position,
            ...(transformUpdate.position || {}),
          },
          scale: {
            ...clip.transform.scale,
            ...(transformUpdate.scale || {}),
          },
          anchor: {
            ...clip.transform.anchor,
            ...(transformUpdate.anchor || {}),
          },
        };

        // Another crop takes the place of one that moves (a reframe, a graphic's zoom): its keyframes
        // decide what is drawn, and the crop somebody set was not seen.
        const recropped =
          !options?.keepCropKeyframes &&
          "crop" in transformUpdate &&
          (["x", "y", "width", "height"] as const).some(
            (side) => transformUpdate.crop?.[side] !== clip.transform.crop?.[side],
          );
        const newClips = [...track.clips];
        newClips[clipIndex] = {
          ...clip,
          transform: newTransform,
          ...(recropped && {
            keyframes: clip.keyframes.filter((k) => !k.property.startsWith("crop.")),
          }),
        };

        return { ...track, clips: newClips };
      });

      if (found) {
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: newTracks },
            modifiedAt: Date.now(),
          },
        });
        return true;
      }

      // Try text clips
      const titleEngine = useEngineStore.getState().getTitleEngine();
      if (titleEngine) {
        const textClip = titleEngine.getTextClip(clipId);
        if (textClip) {
          const newTransform = {
            ...textClip.transform,
            ...transformUpdate,
            position: {
              ...textClip.transform.position,
              ...(transformUpdate.position || {}),
            },
            scale: {
              ...textClip.transform.scale,
              ...(transformUpdate.scale || {}),
            },
            anchor: {
              ...textClip.transform.anchor,
              ...(transformUpdate.anchor || {}),
            },
          };
          titleEngine.updateTextClip(clipId, { transform: newTransform });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      // Try shape/SVG clips
      const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
      if (graphicsEngine) {
        const shapeClip = graphicsEngine.getShapeClip(clipId);
        if (shapeClip) {
          const newTransform = {
            ...shapeClip.transform,
            ...transformUpdate,
            position: {
              ...shapeClip.transform.position,
              ...(transformUpdate.position || {}),
            },
            scale: {
              ...shapeClip.transform.scale,
              ...(transformUpdate.scale || {}),
            },
            anchor: {
              ...shapeClip.transform.anchor,
              ...(transformUpdate.anchor || {}),
            },
          };
          graphicsEngine.updateShapeClip(clipId, { transform: newTransform });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }

        const svgClip = graphicsEngine.getSVGClip(clipId);
        if (svgClip) {
          const newTransform = {
            ...svgClip.transform,
            ...transformUpdate,
            position: {
              ...svgClip.transform.position,
              ...(transformUpdate.position || {}),
            },
            scale: {
              ...svgClip.transform.scale,
              ...(transformUpdate.scale || {}),
            },
            anchor: {
              ...svgClip.transform.anchor,
              ...(transformUpdate.anchor || {}),
            },
          };
          graphicsEngine.updateSVGClip(clipId, { transform: newTransform });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }

        const pluginClip = graphicsEngine.getPluginClip(clipId);
        if (pluginClip) {
          const newTransform = {
            ...pluginClip.transform,
            ...transformUpdate,
            position: {
              ...pluginClip.transform.position,
              ...(transformUpdate.position || {}),
            },
            scale: {
              ...pluginClip.transform.scale,
              ...(transformUpdate.scale || {}),
            },
            anchor: {
              ...pluginClip.transform.anchor,
              ...(transformUpdate.anchor || {}),
            },
          };
          graphicsEngine.updatePluginClip(clipId, { transform: newTransform });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }

        // Stickers and Lottie live only in the graphics engine too; without
        // these the inspector's position and size controls did nothing to them.
        const engineClip = graphicsEngine.getStickerClip(clipId) ?? graphicsEngine.getLottieClip(clipId);
        if (engineClip) {
          const newTransform = {
            ...engineClip.transform,
            ...transformUpdate,
            position: {
              ...engineClip.transform.position,
              ...(transformUpdate.position || {}),
            },
            scale: {
              ...engineClip.transform.scale,
              ...(transformUpdate.scale || {}),
            },
            anchor: {
              ...engineClip.transform.anchor,
              ...(transformUpdate.anchor || {}),
            },
          };
          if (engineClip.type === "lottie") {
            graphicsEngine.updateLottieClip(clipId, { transform: newTransform });
          } else {
            graphicsEngine.updateStickerClip(clipId, { transform: newTransform });
          }
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      return false;
    },
    updateClipBlendMode: (clipId: string, blendMode) => {
      const { project } = get();

      // One call covers every clip kind below: the snapshot finds the clip
      // wherever it lives (timeline, TitleEngine, GraphicsEngine) and clones it
      // whole.
      beginPropertySnapshot(clipId);

      // Try regular timeline clips first
      let found = false;
      const newTracks = project.timeline.tracks.map((track) => {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex === -1) return track;

        found = true;
        const clip = track.clips[clipIndex];
        const newClips = [...track.clips];
        newClips[clipIndex] = { ...clip, blendMode };

        return { ...track, clips: newClips };
      });

      if (found) {
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: newTracks },
            modifiedAt: Date.now(),
          },
        });
        return true;
      }

      // Try text clips
      const titleEngine = useEngineStore.getState().getTitleEngine();
      if (titleEngine) {
        const textClip = titleEngine.getTextClip(clipId);
        if (textClip) {
          titleEngine.updateTextClip(clipId, { blendMode });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      // Try graphics clips
      const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
      if (graphicsEngine) {
        const shapeClip = graphicsEngine.getShapeClip(clipId);
        if (shapeClip) {
          graphicsEngine.updateShapeClip(clipId, { blendMode });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
        const svgClip = graphicsEngine.getSVGClip(clipId);
        if (svgClip) {
          graphicsEngine.updateSVGClip(clipId, { blendMode });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
        // Both are drawn with it. A Lottie is not, so it takes none.
        if (graphicsEngine.updateStickerClip(clipId, { blendMode }) ?? graphicsEngine.updatePluginClip(clipId, { blendMode })) {
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      return false;
    },
    updateClipBlendOpacity: (clipId: string, opacity: number) => {
      const { project } = get();

      if (opacity < 0 || opacity > 100) {
        console.error("Blend opacity must be between 0 and 100");
        return false;
      }

      beginPropertySnapshot(clipId);

      let found = false;
      const newTracks = project.timeline.tracks.map((track) => {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex === -1) return track;

        found = true;
        const clip = track.clips[clipIndex];
        const newClips = [...track.clips];
        newClips[clipIndex] = { ...clip, blendOpacity: opacity };

        return { ...track, clips: newClips };
      });

      if (found) {
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: newTracks },
            modifiedAt: Date.now(),
          },
        });
        return true;
      }

      const titleEngine = useEngineStore.getState().getTitleEngine();
      if (titleEngine) {
        const textClip = titleEngine.getTextClip(clipId);
        if (textClip) {
          titleEngine.updateTextClip(clipId, { blendOpacity: opacity });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
      if (graphicsEngine) {
        const shapeClip = graphicsEngine.getShapeClip(clipId);
        if (shapeClip) {
          graphicsEngine.updateShapeClip(clipId, { blendOpacity: opacity });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }

        const svgClip = graphicsEngine.getSVGClip(clipId);
        if (svgClip) {
          graphicsEngine.updateSVGClip(clipId, { blendOpacity: opacity });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
        if (
          graphicsEngine.updateStickerClip(clipId, { blendOpacity: opacity }) ??
          graphicsEngine.updatePluginClip(clipId, { blendOpacity: opacity })
        ) {
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      return false;
    },
    updateClipEmphasisAnimation: (clipId: string, emphasisAnimation) => {
      const { project } = get();

      beginPropertySnapshot(clipId);

      let found = false;
      const newTracks = project.timeline.tracks.map((track) => {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex === -1) return track;

        found = true;
        const clip = track.clips[clipIndex];
        const newClips = [...track.clips];
        newClips[clipIndex] = { ...clip, emphasisAnimation };

        return { ...track, clips: newClips };
      });

      if (found) {
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: newTracks },
            modifiedAt: Date.now(),
          },
        });
        return true;
      }

      const titleEngine = useEngineStore.getState().getTitleEngine();
      if (titleEngine) {
        const textClip = titleEngine.getTextClip(clipId);
        if (textClip) {
          titleEngine.updateTextClip(clipId, { emphasisAnimation });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
      if (graphicsEngine) {
        const shapeClip = graphicsEngine.getShapeClip(clipId);
        if (shapeClip) {
          graphicsEngine.updateShapeClip(clipId, { emphasisAnimation });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }

        const svgClip = graphicsEngine.getSVGClip(clipId);
        if (svgClip) {
          graphicsEngine.updateSVGClip(clipId, { emphasisAnimation });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }

        const stickerClip = graphicsEngine.getStickerClip(clipId);
        if (stickerClip) {
          graphicsEngine.updateStickerClip(clipId, { emphasisAnimation });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }

        // A Lottie and a clip-kind clip keep emphasis on the clip itself; the
        // preview and export both fold it in (graphicTransformAt).
        if (graphicsEngine.getLottieClip(clipId)) {
          graphicsEngine.updateLottieClip(clipId, { emphasisAnimation });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
        if (graphicsEngine.getPluginClip(clipId)) {
          graphicsEngine.updatePluginClip(clipId, { emphasisAnimation });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      return false;
    },
    updateClipRotate3D: (
      clipId: string,
      rotate3d: { x: number; y: number; z: number },
    ) => {
      const { project } = get();

      // Dragged, so the debounce is what keeps one gesture to one undo step.
      beginPropertySnapshot(clipId);

      let found = false;
      const newTracks = project.timeline.tracks.map((track) => {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex === -1) return track;

        found = true;
        const clip = track.clips[clipIndex];
        const newClips = [...track.clips];
        newClips[clipIndex] = {
          ...clip,
          transform: { ...clip.transform, rotate3d },
        };

        return { ...track, clips: newClips };
      });

      if (found) {
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: newTracks },
            modifiedAt: Date.now(),
          },
        });
        return true;
      }

      const titleEngine = useEngineStore.getState().getTitleEngine();
      if (titleEngine) {
        const textClip = titleEngine.getTextClip(clipId);
        if (textClip) {
          titleEngine.updateTextClip(clipId, {
            transform: { ...textClip.transform, rotate3d },
          });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
      if (graphicsEngine) {
        const shapeClip = graphicsEngine.getShapeClip(clipId);
        if (shapeClip) {
          graphicsEngine.updateShapeClip(clipId, {
            transform: { ...shapeClip.transform, rotate3d },
          });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }

        const svgClip = graphicsEngine.getSVGClip(clipId);
        if (svgClip) {
          graphicsEngine.updateSVGClip(clipId, {
            transform: { ...svgClip.transform, rotate3d },
          });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      return false;
    },
    updateClipPerspective: (clipId: string, perspective: number) => {
      const { project } = get();

      if (perspective < 0) {
        console.error("Perspective must be non-negative");
        return false;
      }

      beginPropertySnapshot(clipId);

      let found = false;
      const newTracks = project.timeline.tracks.map((track) => {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex === -1) return track;

        found = true;
        const clip = track.clips[clipIndex];
        const newClips = [...track.clips];
        newClips[clipIndex] = {
          ...clip,
          transform: { ...clip.transform, perspective },
        };

        return { ...track, clips: newClips };
      });

      if (found) {
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: newTracks },
            modifiedAt: Date.now(),
          },
        });
        return true;
      }

      const titleEngine = useEngineStore.getState().getTitleEngine();
      if (titleEngine) {
        const textClip = titleEngine.getTextClip(clipId);
        if (textClip) {
          titleEngine.updateTextClip(clipId, {
            transform: { ...textClip.transform, perspective },
          });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
      if (graphicsEngine) {
        const shapeClip = graphicsEngine.getShapeClip(clipId);
        if (shapeClip) {
          graphicsEngine.updateShapeClip(clipId, {
            transform: { ...shapeClip.transform, perspective },
          });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }

        const svgClip = graphicsEngine.getSVGClip(clipId);
        if (svgClip) {
          graphicsEngine.updateSVGClip(clipId, {
            transform: { ...svgClip.transform, perspective },
          });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      return false;
    },
    updateClipTransformStyle: (
      clipId: string,
      transformStyle: "flat" | "preserve-3d",
    ) => {
      beginPropertySnapshot(clipId);
      const { project } = get();

      let found = false;
      const newTracks = project.timeline.tracks.map((track) => {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex === -1) return track;

        found = true;
        const clip = track.clips[clipIndex];
        const newClips = [...track.clips];
        newClips[clipIndex] = {
          ...clip,
          transform: { ...clip.transform, transformStyle },
        };

        return { ...track, clips: newClips };
      });

      if (found) {
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: newTracks },
            modifiedAt: Date.now(),
          },
        });
        return true;
      }

      const titleEngine = useEngineStore.getState().getTitleEngine();
      if (titleEngine) {
        const textClip = titleEngine.getTextClip(clipId);
        if (textClip) {
          titleEngine.updateTextClip(clipId, {
            transform: { ...textClip.transform, transformStyle },
          });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
      if (graphicsEngine) {
        const shapeClip = graphicsEngine.getShapeClip(clipId);
        if (shapeClip) {
          graphicsEngine.updateShapeClip(clipId, {
            transform: { ...shapeClip.transform, transformStyle },
          });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }

        const svgClip = graphicsEngine.getSVGClip(clipId);
        if (svgClip) {
          graphicsEngine.updateSVGClip(clipId, {
            transform: { ...svgClip.transform, transformStyle },
          });
          set({ project: { ...project, modifiedAt: Date.now() } });
          return true;
        }
      }

      return false;
    },
    swapClipMedia: (clipId: string, newMediaId: string) => {
      const { project } = get();

      // Verify new media exists
      const newMedia = project.mediaLibrary.items.find((m) => m.id === newMediaId);
      if (!newMedia) return false;

      // The snapshot holds the old mediaId, so undo puts the original footage
      // back rather than leaving the clip pointing at the replacement.
      beginPropertySnapshot(clipId);

      let found = false;
      const newTracks = project.timeline.tracks.map((track) => {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex === -1) return track;

        found = true;
        const clip = track.clips[clipIndex];
        const newClips = [...track.clips];
        newClips[clipIndex] = {
          ...clip,
          mediaId: newMediaId,
        };

        return { ...track, clips: newClips };
      });

      if (found) {
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: newTracks },
            modifiedAt: Date.now(),
          },
        });
        return true;
      }
      return false;
    },
    getClipMergeInfo: (clipId: string) => readClipMergeInfo(get(), clipId),
    bindClipMergeField: (clipId: string, key: string) => {
      const normKey = normalizeMergeKey(key);
      if (!normKey) return null;

      const info = readClipMergeInfo(get(), clipId);
      if (!info) return null;
      // Re-binding to the same key is a no-op, but still report the fallback so
      // the caller can (re)register the merge entry.
      if (info.key === normKey) return info;

      // The clip keeps its authored content — that content *is* the fallback, so
      // the canvas stays readable and editing it later updates the default. Only
      // the binding is recorded here; save turns it into a `{{ TOKEN }}`.
      if (!setClipMergeKey(get, set, clipId, info.kind, normKey)) return null;
      return { ...info, key: normKey, fallback: info.fallback };
    },
    unbindClipMergeField: (clipId: string, fallback?: string) => {
      const info = readClipMergeInfo(get(), clipId);
      if (!info?.key) return null;
      // Nothing to restore: the clip has been showing its fallback all along, so
      // dropping the binding is all it takes to make it static again.
      if (!setClipMergeKey(get, set, clipId, info.kind, null)) return null;
      return { ...info, key: null, fallback: fallback ?? info.fallback };
    },
    renameClipMergeKeys: (from: string, to: string) => {
      const fromKey = normalizeMergeKey(from);
      const toKey = normalizeMergeKey(to);
      if (!fromKey || !toKey || fromKey === toKey) return 0;
      let count = 0;

      const titleEngine = useEngineStore.getState().getTitleEngine();
      for (const tc of titleEngine?.getAllTextClips() ?? []) {
        if (tc.mergeKey && normalizeMergeKey(tc.mergeKey) === fromKey) {
          titleEngine?.updateTextClip(tc.id, { mergeKey: toKey });
          count++;
        }
        // Mixed copy ("Hi {{ FIRST_NAME }}") carries the token inline, so the
        // string needs rewriting too.
        const next = renameTokensInString(tc.text ?? "", fromKey, toKey);
        if (next !== tc.text) {
          titleEngine?.updateText(tc.id, next);
          count++;
        }
      }

      const { project } = get();
      let changed = false;
      const tracks = project.timeline.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((c) => {
          if (!c.mergeKey || normalizeMergeKey(c.mergeKey) !== fromKey) return c;
          changed = true;
          count++;
          return { ...c, mergeKey: toKey };
        }),
      }));

      // A hand-authored token can also sit directly on a library URL.
      let mediaChanged = false;
      const items = project.mediaLibrary.items.map((m) => {
        const next = renameTokensInString(m.originalUrl ?? "", fromKey, toKey);
        if (!m.originalUrl || next === m.originalUrl) return m;
        mediaChanged = true;
        count++;
        return { ...m, originalUrl: next };
      });

      if (changed || mediaChanged) {
        set({
          project: {
            ...project,
            ...(changed ? { timeline: { ...project.timeline, tracks } } : {}),
            ...(mediaChanged
              ? { mediaLibrary: { ...project.mediaLibrary, items } }
              : {}),
            modifiedAt: Date.now(),
          },
        });
      }
      return count;
    },
    updateClipTiming: (clipId: string, timing: ClipTimingPolicy | null) => {
      // Titles are the most common `fill` / end-anchored clips there are, and
      // they live in the title engine rather than on a timeline track.
      const titleEngine = useEngineStore.getState().getTitleEngine();
      if (titleEngine?.getTextClip(clipId)) {
        titleEngine.updateTextClip(clipId, { timing: timing ?? null });
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      }

      const { project } = get();
      let found = false;
      const tracks = project.timeline.tracks.map((track) => {
        const idx = track.clips.findIndex((c) => c.id === clipId);
        if (idx === -1) return track;
        found = true;
        const clips = [...track.clips];
        const { timing: _prev, ...rest } = clips[idx];
        clips[idx] = timing ? { ...rest, timing } : rest;
        return { ...track, clips };
      });
      if (!found) return false;
      set({
        project: {
          ...project,
          timeline: { ...project.timeline, tracks },
          modifiedAt: Date.now(),
        },
      });
      return true;
    },
  };
}
