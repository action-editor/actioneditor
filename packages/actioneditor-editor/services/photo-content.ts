/**
 * photo-content.ts — where a photo layer's pixels live between sessions.
 *
 * `PhotoLayer.content` is an `ImageBitmap`: not JSON, not structured-cloneable
 * into a history entry, and not something a template can carry. So pixels go to
 * the same IndexedDB blob store the media library uses, keyed by a media id, and
 * the saved project keeps only that id. That is the split that makes photo
 * editing survive a reload, an undo, and a template round trip.
 *
 * The in-memory cache is what makes undo feel instant: stepping back through a
 * retouch stroke resolves from memory, and only a genuine reload pays for the
 * decode.
 */

import type { PhotoProject } from "@actioneditor/core";
import { loadMediaBlob, saveMediaBlob } from "./media-storage";

/** Decoded layer pixels, keyed by the id they are stored under. */
const bitmapCache = new Map<string, ImageBitmap>();

/** PNG, because layers have transparency and a photo edit should not lose it. */
const CONTENT_TYPE = "image/png";

function contentId(): string {
  return `photo-layer-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Put a layer's pixels in the blob store and return the id they are under.
 *
 * A new id every time, deliberately: pixels are immutable once stored, so an
 * undo can point back at the previous id and get the previous pixels. Reusing
 * one id per layer would overwrite the state undo needs.
 */
export async function persistLayerBitmap(
  projectId: string,
  bitmap: ImageBitmap,
): Promise<string> {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No 2D context for layer pixels");
  ctx.drawImage(bitmap, 0, 0);
  const blob = await canvas.convertToBlob({ type: CONTENT_TYPE });

  const id = contentId();
  await saveMediaBlob(projectId, id, blob, {
    duration: 0,
    width: bitmap.width,
    height: bitmap.height,
    frameRate: 0,
    codec: CONTENT_TYPE,
    sampleRate: 0,
    channels: 0,
    fileSize: blob.size,
  });
  bitmapCache.set(id, bitmap);
  return id;
}

/** Decode stored pixels, from memory when possible. */
export async function loadLayerBitmap(
  contentMediaId: string,
): Promise<ImageBitmap | null> {
  const cached = bitmapCache.get(contentMediaId);
  if (cached) return cached;
  try {
    const blob = await loadMediaBlob(contentMediaId);
    if (!blob) return null;
    const bitmap = await createImageBitmap(blob);
    bitmapCache.set(contentMediaId, bitmap);
    return bitmap;
  } catch (err) {
    console.warn("[photo] Could not decode layer pixels", contentMediaId, err);
    return null;
  }
}

/** Pixels already in memory, for a synchronous restore during undo. */
export function cachedLayerBitmap(
  contentMediaId: string,
): ImageBitmap | undefined {
  return bitmapCache.get(contentMediaId);
}

/**
 * Which layers of `projects` are missing their pixels — what hydration has to
 * fetch after a load or an undo that stepped back to an older stroke.
 */
export function unhydratedLayers(
  projects: Iterable<PhotoProject>,
): Array<{ projectId: string; layerId: string; contentMediaId: string }> {
  const missing: Array<{
    projectId: string;
    layerId: string;
    contentMediaId: string;
  }> = [];
  for (const project of projects) {
    for (const layer of project.layers) {
      if (!layer.content && layer.contentMediaId) {
        missing.push({
          projectId: project.id,
          layerId: layer.id,
          contentMediaId: layer.contentMediaId,
        });
      }
    }
  }
  return missing;
}

/** Drop the in-memory cache, on project close. Stored blobs are untouched. */
export function clearLayerBitmapCache(): void {
  for (const bitmap of bitmapCache.values()) bitmap.close();
  bitmapCache.clear();
}
