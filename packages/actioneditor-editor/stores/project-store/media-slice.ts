/**
 * The media library: import, replace, rename and delete, placeholders while something generates,
 * and where an item came from.
 * A slice of the project store (../project-store.ts).
 */
import type { MediaItem, Action, SourceLineage } from "@actioneditor/core";
import { parentWindowForTrim, trimEscapesLineage } from "@actioneditor/core";
import { v4 as uuidv4 } from "uuid";
import {
  getMediaBridge,
  initializeMediaBridge,
} from "../../bridges/media-bridge";
import { autoSaveManager } from "../../services/auto-save";
import { saveMediaBlob, deleteMediaBlob } from "../../services/media-storage";
import { checkHeadroom, readDiskHeadroom } from "@actioneditor/core";
import type {
  ExtendTrimPlan,
  ImportMediaOptions,
  ProjectState,
  ProjectStoreContext,
  ReplaceMediaAssetOptions,
} from "./state";
import { blobsKeptOnThisComputer } from "./helpers";

/**
 * Extensions that import as a 3D model rather than as footage. `.vrm` is a GLB
 * with a humanoid rig, so it lands here too and the renderer reads the rig.
 */
export const MODEL_FILE_PATTERN = /\.(glb|gltf|vrm)$/i;

/** Another project came into the store while a file was read for the one before it. */
const PROJECT_GONE = {
  success: false as const,
  error: {
    code: "INVALID_PARAMS" as const,
    message: "Another template was opened while the file was being read. Open the one it is for and add it there.",
  },
};

export function createMediaSlice({
  set,
  get,
  commitProject,
}: ProjectStoreContext): Pick<
  ProjectState,
  | "importMedia"
  | "deleteMedia"
  | "replaceMediaAsset"
  | "renameMedia"
  | "getMediaItem"
  | "retargetClipMedia"
  | "setMediaSourceLineage"
  | "planExtendTrim"
  | "addMediaItem"
  | "addPlaceholderMedia"
  | "setGeneratedItemState"
  | "replacePlaceholderMedia"
> {
  return {
    // Media library actions
    importMedia: async (file: File, opts?: ImportMediaOptions) => {
      const { project } = get();
      // A file this browser already keeps is filed under its own id and src,
      // and its bytes are not written again (ImportMediaOptions).
      const itemId = opts?.id || uuidv4();
      const keptAs = opts?.originalUrl ? { originalUrl: opts.originalUrl } : {};
      const writeBytes = opts?.stored !== true;

      try {
        // Checked before decoding: the blob write comes last, so without this a
        // full disk meant a long decode, a library entry that looks fine, and a
        // media file that is simply absent after the next reload.
        const room = writeBytes
          ? checkHeadroom({
              requiredBytes: file.size,
              headroom: await readDiskHeadroom(),
              operation: `import ${file.name}`,
            })
          : { ok: true as const, message: "" };
        if (!room.ok) {
          return {
            success: false,
            error: {
              code: "STORAGE_FULL" as const,
              message: room.message,
              suggestion:
                "Free up disk space, or delete unused projects and media from this editor, then import again.",
            },
          };
        }

        // 3D models never reach the demuxer: it would fail to decode them and
        // report a broken import. They are stored as bytes and read by the
        // scene renderer, which is the only thing that knows what they are.
        if (MODEL_FILE_PATTERN.test(file.name)) {
          const modelItem: MediaItem = {
            id: itemId,
            ...keptAs,
            name: file.name,
            type: "model",
            fileHandle: null,
            blob: file,
            metadata: {
              duration: 0,
              width: 0,
              height: 0,
              frameRate: 0,
              codec: file.name.split(".").pop()?.toLowerCase() ?? "glb",
              sampleRate: 0,
              channels: 0,
              fileSize: file.size,
            },
            thumbnailUrl: null,
            waveformData: null,
            sourceFile: {
              name: file.name,
              size: file.size,
              lastModified: file.lastModified,
            },
          };

          const current = get().project;
          if (current.id !== project.id) return PROJECT_GONE;
          const projectWithModel = {
            ...current,
            mediaLibrary: {
              ...current.mediaLibrary,
              items: [...current.mediaLibrary.items, modelItem],
            },
            modifiedAt: Date.now(),
          };
          set({ project: projectWithModel });

          if (writeBytes) {
            try {
              await saveMediaBlob(
                projectWithModel.id,
                modelItem.id,
                file,
                modelItem.metadata,
              );
            } catch (err) {
              console.error("[ProjectStore] Failed to persist model blob:", err);
            }
          }

          get().actionHistory.push(
            {
              type: "media/import",
              id: uuidv4(),
              timestamp: Date.now(),
              params: { mediaItem: modelItem },
            },
            {
              type: "media/delete",
              id: uuidv4(),
              timestamp: Date.now(),
              params: { mediaId: modelItem.id },
            },
          );

          return { success: true, actionId: modelItem.id };
        }

        const mediaBridge = getMediaBridge();
        if (!mediaBridge.isInitialized()) {
          await initializeMediaBridge();
        }

        const isLargeFile = file.size > 50 * 1024 * 1024;
        const importResult = await mediaBridge.importFile(file, true, isLargeFile);

        if (!importResult.success || !importResult.media) {
          return {
            success: false,
            error: {
              code: "DECODE_ERROR" as const,
              message: importResult.error || "Failed to import media",
            },
          };
        }

        // Create a MediaItem from the processed media
        const processedMedia = importResult.media;

        // Get thumbnail URL from the first thumbnail if available
        // Also collect all thumbnails for filmstrip display
        let thumbnailUrl: string | null = null;
        const filmstripThumbnails: { timestamp: number; url: string }[] = [];

        if (
          processedMedia.thumbnails &&
          processedMedia.thumbnails.length > 0
        ) {
          // Process all thumbnails for filmstrip display
          for (const thumb of processedMedia.thumbnails) {
            let thumbUrl: string | null = null;

            // Check if dataUrl already exists
            if (thumb.dataUrl) {
              thumbUrl = thumb.dataUrl;
            } else if (thumb.canvas) {
              // Convert canvas to dataUrl
              try {
                if (thumb.canvas instanceof OffscreenCanvas) {
                  const blob = await thumb.canvas.convertToBlob({
                    type: "image/jpeg",
                    quality: 0.7,
                  });
                  thumbUrl = URL.createObjectURL(blob);
                } else if (thumb.canvas instanceof HTMLCanvasElement) {
                  thumbUrl = thumb.canvas.toDataURL("image/jpeg", 0.7);
                }
              } catch (e) {
                console.warn("Failed to convert thumbnail canvas to URL:", e);
              }
            }

            if (thumbUrl) {
              filmstripThumbnails.push({
                timestamp: thumb.timestamp,
                url: thumbUrl,
              });
            }
          }

          // Use first thumbnail as the main thumbnail
          if (filmstripThumbnails.length > 0) {
            thumbnailUrl = filmstripThumbnails[0].url;
          }
        }

        // Determine media type - check file MIME type first for images
        let mediaType: "video" | "audio" | "image";
        if (file.type.startsWith("image/")) {
          mediaType = "image";
        } else if (processedMedia.metadata.hasVideo) {
          mediaType = "video";
        } else if (processedMedia.metadata.hasAudio) {
          mediaType = "audio";
        } else {
          mediaType = "image";
        }

        const newMediaItem: MediaItem = {
          id: itemId,
          ...keptAs,
          name: file.name,
          type: mediaType,
          fileHandle: null,
          blob: file,
          metadata: {
            // Images have no inherent duration (like graphics), duration is set on the clip
            duration: processedMedia.metadata.duration || 0,
            width: processedMedia.metadata.width || 0,
            height: processedMedia.metadata.height || 0,
            frameRate: processedMedia.metadata.frameRate || 0,
            codec: processedMedia.metadata.codec || "",
            sampleRate: processedMedia.metadata.sampleRate || 0,
            channels: processedMedia.metadata.channels || 0,
            fileSize: file.size,
          },
          thumbnailUrl,
          waveformData: processedMedia.waveformData?.peaks || null,
          filmstripThumbnails:
            filmstripThumbnails.length > 0 ? filmstripThumbnails : undefined,
          sourceFile: { name: file.name, size: file.size, lastModified: file.lastModified },
        };

        // The project as it is by now. Until 2027-01 the one from before the file
        // was read went back, and what was changed in those seconds was gone.
        const current = get().project;
        if (current.id !== project.id) return PROJECT_GONE;
        const updatedProject = {
          ...current,
          mediaLibrary: {
            ...current.mediaLibrary,
            items: [...current.mediaLibrary.items, newMediaItem],
          },
          modifiedAt: Date.now(),
        };

        if (opts?.preview) autoSaveManager.carryProjectSaved(() => set({ project: updatedProject }));
        else set({ project: updatedProject });

        // The preflight above catches the common case, but a parallel import or
        // another tab can still consume the last of the quota between the check
        // and the write. The import stays — the media is decoded and usable this
        // session — but the user is told, because the difference only shows up
        // after a reload, when the file is gone and there is nothing to explain
        // it. A relink from the recorded sourceFile recovers it.
        const warnings: string[] = [];
        try {
          if (writeBytes) {
            await saveMediaBlob(
              updatedProject.id,
              newMediaItem.id,
              file,
              newMediaItem.metadata,
            );
          }
        } catch (err) {
          console.error("[ProjectStore] Failed to persist media blob:", err);
          warnings.push(
            (err as { code?: string })?.code === "QUOTA_EXCEEDED"
              ? `${file.name} is usable now but could not be saved to this browser — storage is full, so you will be asked to relink it after a reload. Free up disk space to keep it.`
              : `${file.name} is usable now but could not be saved to this browser, so you may be asked to relink it after a reload.`,
          );
        }

        // Record the finished item rather than the raw file so that redo puts back
        // this same id: the timeline's clips reference it, and the blob saved above
        // is keyed on it. Undo removes the library entry and leaves the stored blob
        // alone, which is what makes redo free.
        get().actionHistory.push(
          {
            type: "media/import",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { mediaItem: newMediaItem },
          },
          {
            type: "media/delete",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { mediaId: newMediaItem.id },
          },
        );

        if (isLargeFile && !thumbnailUrl) {
          setTimeout(async () => {
            try {
              const thumbs = await mediaBridge.generateThumbnailsForMedia(
                file,
                mediaType,
              );
              if (thumbs.length > 0) {
                const currentProject = get().project;
                const mediaIndex = currentProject.mediaLibrary.items.findIndex(
                  (m) => m.id === newMediaItem.id,
                );
                if (mediaIndex !== -1) {
                  const updatedItems = [...currentProject.mediaLibrary.items];
                  updatedItems[mediaIndex] = {
                    ...updatedItems[mediaIndex],
                    thumbnailUrl: thumbs[0].dataUrl,
                    filmstripThumbnails: thumbs.map((t) => ({
                      timestamp: t.timestamp,
                      url: t.dataUrl,
                    })),
                  };
                  set({
                    project: {
                      ...currentProject,
                      mediaLibrary: {
                        ...currentProject.mediaLibrary,
                        items: updatedItems,
                      },
                    },
                  });
                }
              }
            } catch {
              // Background thumbnail generation is best-effort
            }
          }, 100);
        }

        return {
          success: true,
          actionId: newMediaItem.id,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      } catch (error) {
        const storageError = error as { code?: string };
        if (storageError?.code === "QUOTA_EXCEEDED") {
          return {
            success: false,
            error: {
              code: "STORAGE_FULL" as const,
              message:
                error instanceof Error
                  ? error.message
                  : "Out of browser storage space.",
              suggestion:
                "Free up disk space, or delete unused projects and media from this editor, then import again.",
            },
          };
        }
        return {
          success: false,
          error: {
            code: "DECODE_ERROR" as const,
            message:
              error instanceof Error ? error.message : "Unknown import error",
          },
        };
      }
    },
    deleteMedia: async (mediaId: string) => {
      const { project, actionExecutor } = get();
      const action: Action = {
        type: "media/delete",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { mediaId },
      };
      const result = await actionExecutor.execute(action, project);
      if (result.success) {
        set({ project: { ...project } });
        // A file under This computer made of this blob, or another project
        // saved on this device, still needs it; the item leaves only the library.
        blobsKeptOnThisComputer(project.id)
          .then((kept) => (kept === null || kept.has(mediaId) ? undefined : deleteMediaBlob(mediaId)))
          .catch((err) =>
            console.warn("[ProjectStore] Failed to delete media blob:", err),
          );
      }
      return result;
    },
    replaceMediaAsset: async (
      mediaId: string,
      file: File,
      sourceFolder?: string,
      options?: ReplaceMediaAssetOptions,
    ) => {
      const { project } = get();
      const previous = project.mediaLibrary.items.find((m) => m.id === mediaId);
      const sameAsset = options?.relink === true;
      const inheritedLineage =
        options?.sourceLineage ?? (sameAsset ? previous?.sourceLineage : undefined);

      try {
        const mediaBridge = getMediaBridge();
        if (!mediaBridge.isInitialized()) {
          await initializeMediaBridge();
        }

        const importResult = await mediaBridge.importFile(file, true);

        if (!importResult.success || !importResult.media) {
          return {
            success: false,
            error: {
              code: "DECODE_ERROR" as const,
              message: importResult.error || "Failed to import media",
            },
          };
        }

        const processedMedia = importResult.media;

        let thumbnailUrl: string | null = null;
        const filmstripThumbnails: { timestamp: number; url: string }[] = [];

        if (
          processedMedia.thumbnails &&
          processedMedia.thumbnails.length > 0
        ) {
          for (const thumb of processedMedia.thumbnails) {
            let thumbUrl: string | null = null;

            if (thumb.dataUrl) {
              thumbUrl = thumb.dataUrl;
            } else if (thumb.canvas) {
              try {
                if (thumb.canvas instanceof OffscreenCanvas) {
                  const blob = await thumb.canvas.convertToBlob({
                    type: "image/jpeg",
                    quality: 0.7,
                  });
                  thumbUrl = URL.createObjectURL(blob);
                } else if (thumb.canvas instanceof HTMLCanvasElement) {
                  thumbUrl = thumb.canvas.toDataURL("image/jpeg", 0.7);
                }
              } catch (e) {
                console.warn("Failed to convert thumbnail canvas to URL:", e);
              }
            }

            if (thumbUrl) {
              filmstripThumbnails.push({
                timestamp: thumb.timestamp,
                url: thumbUrl,
              });
            }
          }

          if (filmstripThumbnails.length > 0) {
            thumbnailUrl = filmstripThumbnails[0].url;
          }
        }

        const updatedItem: MediaItem = {
          id: mediaId,
          name: file.name,
          type: processedMedia.metadata.hasVideo
            ? "video"
            : processedMedia.metadata.hasAudio
              ? "audio"
              : "image",
          fileHandle: null,
          blob: file,
          metadata: {
            duration: processedMedia.metadata.duration || 0,
            width: processedMedia.metadata.width || 0,
            height: processedMedia.metadata.height || 0,
            frameRate: processedMedia.metadata.frameRate || 0,
            codec: processedMedia.metadata.codec || "",
            sampleRate: processedMedia.metadata.sampleRate || 0,
            channels: processedMedia.metadata.channels || 0,
            fileSize: file.size,
          },
          thumbnailUrl,
          waveformData: processedMedia.waveformData?.peaks || null,
          filmstripThumbnails:
            filmstripThumbnails.length > 0 ? filmstripThumbnails : undefined,
          isPlaceholder: false,
          sourceFile: { name: file.name, size: file.size, lastModified: file.lastModified, folder: sourceFolder },
          // Identity, not pixels — so it survives a re-probe of the same
          // asset and must not survive a swap to different footage. Export
          // prepare states its lineage outright; a relink says "same asset,
          // new bytes" and inherits. A user picking an arbitrary file in
          // Replace gets neither: inherited lineage would point at a parent
          // that is not this footage, and the export scan would trust it and
          // skip an upscale the new footage needs.
          ...(inheritedLineage ? { sourceLineage: inheritedLineage } : {}),
          ...(options?.originalUrl ?? (sameAsset ? previous?.originalUrl : undefined)
            ? { originalUrl: options?.originalUrl ?? previous?.originalUrl }
            : {}),
          ...(sameAsset && previous?.alphaPacking
            ? { alphaPacking: previous.alphaPacking }
            : {}),
        };

        // As it is by now, as an import does.
        const current = get().project;
        if (current.id !== project.id) return PROJECT_GONE;
        const existingIndex = current.mediaLibrary.items.findIndex((item) => item.id === mediaId);
        const updatedItems = existingIndex !== -1
          ? current.mediaLibrary.items.map((item) => item.id === mediaId ? updatedItem : item)
          : [...current.mediaLibrary.items, updatedItem];

        set({
          project: {
            ...current,
            mediaLibrary: {
              items: updatedItems,
            },
            modifiedAt: Date.now(),
          },
        });

        // Different bytes under the same media id: store them, or the blob
        // saved for this id stays the old file and a reload of a local or
        // guest project brings the old picture back. A relink is the same
        // asset, whose stored blob is already right.
        if (!sameAsset) {
          try {
            await saveMediaBlob(project.id, mediaId, file, updatedItem.metadata);
          } catch (err) {
            console.warn("[ProjectStore] Failed to persist replaced blob:", err);
          }
        }

        return {
          success: true,
          actionId: uuidv4(),
        };
      } catch (error) {
        return {
          success: false,
          error: {
            code: "DECODE_ERROR" as const,
            message:
              error instanceof Error ? error.message : "Unknown import error",
          },
        };
      }
    },
    renameMedia: async (mediaId: string, name: string) => {
      const { project, actionExecutor } = get();
      const action: Action = {
        type: "media/rename",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { mediaId, name },
      };
      const result = await actionExecutor.execute(action, project);
      if (result.success) {
        commitProject(project);
      }
      return result;
    },
    getMediaItem: (mediaId: string) => {
      const { project } = get();
      return project.mediaLibrary.items.find((item) => item.id === mediaId);
    },
    retargetClipMedia: (
      clipId: string,
      mediaId: string,
      inPoint: number,
      outPoint: number,
    ) => {
      const { project } = get();
      if (!project.mediaLibrary.items.some((m) => m.id === mediaId)) {
        return false;
      }
      let found = false;
      const tracks = project.timeline.tracks.map((track) => {
        if (!track.clips.some((c) => c.id === clipId)) return track;
        found = true;
        return {
          ...track,
          clips: track.clips.map((clip) => {
            if (clip.id !== clipId) return clip;
            const nextIn = Math.max(0, inPoint);
            const nextOut = Math.max(nextIn, outPoint);
            return {
              ...clip,
              mediaId,
              inPoint: nextIn,
              outPoint: nextOut,
              // `duration` is timeline length after speed; the source window
              // changed but the clip must not jump or restretch.
              duration: clip.duration,
            };
          }),
        };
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
    setMediaSourceLineage: (mediaId: string, lineage: SourceLineage | null) => {
      const { project } = get();
      let found = false;
      const items = project.mediaLibrary.items.map((item) => {
        if (item.id !== mediaId) return item;
        found = true;
        if (!lineage) {
          const { sourceLineage: _dropped, ...rest } = item;
          return rest as MediaItem;
        }
        return { ...item, sourceLineage: lineage };
      });
      if (!found) return;
      set({
        project: {
          ...project,
          mediaLibrary: { ...project.mediaLibrary, items },
          modifiedAt: Date.now(),
        },
      });
    },
    planExtendTrim: (clipId: string, inPoint: number, outPoint: number) => {
      const local: ExtendTrimPlan = { kind: "local", inPoint, outPoint };
      const { project } = get();
      const clip = project.timeline.tracks
        .flatMap((t) => t.clips)
        .find((c) => c.id === clipId);
      if (!clip) return local;
      const media = project.mediaLibrary.items.find(
        (m) => m.id === clip.mediaId,
      );
      const lineage = media?.sourceLineage;
      if (!lineage) return local;
      if (!trimEscapesLineage(lineage, inPoint, outPoint)) return local;

      const parent = project.mediaLibrary.items.find(
        (m) => m.id === lineage.parentMediaId,
      );
      const window = parentWindowForTrim(
        lineage,
        inPoint,
        outPoint,
        parent?.metadata.duration ?? 0,
      );
      return {
        kind: "rematerialize",
        parentMediaId: lineage.parentMediaId,
        ...window,
      };
    },
    addMediaItem: (item: MediaItem) => {
      const { project } = get();
      const exists = project.mediaLibrary.items.some((m) => m.id === item.id);
      set({
        project: {
          ...project,
          mediaLibrary: {
            ...project.mediaLibrary,
            items: exists
              ? project.mediaLibrary.items.map((m) =>
                  m.id === item.id ? item : m,
                )
              : [...project.mediaLibrary.items, item],
          },
          modifiedAt: Date.now(),
        },
      });
    },
    addPlaceholderMedia: (item: MediaItem) => {
      const { project } = get();
      set({
        project: {
          ...project,
          mediaLibrary: {
            ...project.mediaLibrary,
            items: [...project.mediaLibrary.items, item],
          },
          modifiedAt: Date.now(),
        },
      });
    },
    setGeneratedItemState: (
      mediaId: string,
      isPending: boolean,
      generationError: boolean,
    ) => {
      const { project } = get();
      const updatedItems = project.mediaLibrary.items.map((item) =>
        item.id === mediaId ? { ...item, isPending, generationError } : item,
      );
      set({
        project: {
          ...project,
          mediaLibrary: { ...project.mediaLibrary, items: updatedItems },
          modifiedAt: Date.now(),
        },
      });
    },
    replacePlaceholderMedia: async (mediaId: string, blob: Blob, name: string) => {
      const { project } = get();
      if (!project) return;

      const mime = blob.type || (name.match(/\.webm$/i) ? "video/webm" : name.match(/\.(mp4|mov)$/i) ? "video/mp4" : name.match(/\.(wav|mp3|m4a|ogg)$/i) ? "audio/wav" : "image/png");
      const isVideo = mime.startsWith("video/");
      const isAudio = mime.startsWith("audio/");
      const mediaType: MediaItem["type"] = isVideo ? "video" : isAudio ? "audio" : "image";

      let thumbnailUrl: string | null = null;
      let width = 0;
      let height = 0;
      let duration = 0;
      let frameRate = 0;

      if (blob.size > 0 && mime.startsWith("image/")) {
        try {
          const bitmap = await createImageBitmap(blob);
          width = bitmap.width;
          height = bitmap.height;

          const THUMB_SIZE = 320;
          const scale = Math.min(THUMB_SIZE / bitmap.width, THUMB_SIZE / bitmap.height, 1);
          const tw = Math.round(bitmap.width * scale);
          const th = Math.round(bitmap.height * scale);

          const canvas = new OffscreenCanvas(tw, th);
          const ctx = canvas.getContext("2d")!;
          ctx.drawImage(bitmap, 0, 0, tw, th);
          bitmap.close();

          const thumbBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.75 });
          thumbnailUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(thumbBlob);
          });
        } catch (thumbErr) {
          console.warn("[ProjectStore] Placeholder image thumbnail failed:", thumbErr);
        }
      } else if (blob.size > 0 && isVideo) {
        try {
          const { videoBlobThumbnail } = await import("../../services/browser-ai/mux-frames");
          const meta = await videoBlobThumbnail(blob);
          thumbnailUrl = meta.thumbnailUrl;
          width = meta.width;
          height = meta.height;
          duration = meta.duration;
          frameRate = 8;
        } catch (thumbErr) {
          console.warn("[ProjectStore] Placeholder video thumbnail failed:", thumbErr);
        }
      } else if (blob.size > 0 && isAudio) {
        // Audio has no frame to sample, but it does have a length, and the
        // caller trims the clip to it — leaving this at 0 makes a landed
        // voiceover un-trimmable past its placeholder duration.
        const audioCtx = new AudioContext();
        try {
          const decoded = await audioCtx.decodeAudioData(await blob.arrayBuffer());
          duration = decoded.duration;
        } catch (durErr) {
          console.warn("[ProjectStore] Placeholder audio duration failed:", durErr);
        } finally {
          audioCtx.close().catch(() => {});
        }
      }

      const file = new File([blob], name, { type: mime });

      // The placeholder may already know where its bytes live (an imported
      // hop records the URL before fetching). Dropping it here saved the clip
      // with no src, and the next open asked the user to relink.
      const previous = get().project?.mediaLibrary.items.find((item) => item.id === mediaId);

      const updatedItem: MediaItem = {
        ...(previous?.originalUrl ? { originalUrl: previous.originalUrl } : {}),
        ...(previous?.sourceLineage ? { sourceLineage: previous.sourceLineage } : {}),
        id: mediaId,
        name,
        type: mediaType,
        fileHandle: null,
        blob: file,
        metadata: {
          duration,
          width,
          height,
          frameRate,
          codec: isVideo ? "vp9" : "",
          sampleRate: 0,
          channels: 0,
          fileSize: file.size,
        },
        thumbnailUrl,
        waveformData: null,
        isPlaceholder: false,
        isPending: false,
        generationError: false,
      };

      // The project as it is now, not as it was before the decode above: an
      // edit made meanwhile (a recipe patch, another clip moved) would be lost.
      const current = get().project ?? project;
      const updatedItems = current.mediaLibrary.items.map((item) =>
        item.id === mediaId ? updatedItem : item,
      );

      set({
        project: {
          ...current,
          mediaLibrary: { ...current.mediaLibrary, items: updatedItems },
          modifiedAt: Date.now(),
        },
      });

      try {
        await saveMediaBlob(project.id, mediaId, file, updatedItem.metadata);
      } catch (err) {
        console.error("[ProjectStore] Failed to persist placeholder result blob:", err);
      }
    },
  };
}
