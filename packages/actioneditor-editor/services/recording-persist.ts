/**
 * recording-persist.ts — Upload recorded media and persist to library_items.
 *
 * Upload destinations are defined by StorageDestination[] from the project-media-store.
 * Possible targets:
 *   - GHL (user-owned HighLevel location)
 *   - App Storage (the site's shared HighLevel location, per-user folder)
 *
 * After uploading, posts the reference to the account library so the
 * recording is visible in the project-scoped media library across templates.
 */

import type { StorageDestination } from "../stores/project-media-store";
import { uploadToSource, type SourceProvider } from "./pipeline-source-upload";
import { uploadToAppStorage } from "@/lib/storage/app-upload";
import { getEditorHost } from "@/packages/editor-host";

/**
 * One exact place to put a recording, as chosen in the standalone recorder's own
 * destination picker.
 *
 * Overrides the store's storage-destination fan-out entirely. The fan-out answers
 * "which of my accounts should get a copy of everything I record", which is a
 * standing preference; this answers "put this take in that folder", which the user
 * just said out loud. Honouring both would file the take somewhere they didn't ask
 * for.
 */
export interface RecordingSourceDestination {
  provider: SourceProvider;
  sourceId: string;
  /** `""` is the source root. */
  folderId: string;
}

/**
 * How a provider is recorded in `library_items.source`, one of the values the
 * library route and the table's check take (supabase, ghl, url). My Files
 * is the shared HighLevel location, recorded as "ghl" with the HighLevel file
 * id, as the recorder page, upload links and lib/media/access.ts record it,
 * and as this file did until 73655761e (2026-05-18) made it "app-storage"
 * (this map since 92b848300, 2026-08-24), which the route refuses.
 */
export const PROVIDER_SOURCE: Record<SourceProvider, UploadResult["source"]> = {
  HighLevel: "ghl",
  SharedStorage: "ghl",
  // Never a recording destination: files on this computer are not uploaded.
  Local: "url",
};

interface CloudSources {
  projectMediaUrl: string | null;
  ghlLocationsUrl: string | null;
  sharedGhlUploadUrl: string | null;
}

interface UploadResult {
  url: string;
  source: "ghl" | "url" | "supabase";
  sourceId?: string;
}

function getCloudSources(): CloudSources | null {
  const w = window as unknown as Record<string, unknown>;
  return (w.__mediaEditorCloudSources as CloudSources | undefined) ?? null;
}

function getUploadBlobFn(): ((blob: Blob, filename: string, contentType: string) => Promise<string>) | null {
  const w = window as unknown as Record<string, unknown>;
  return (w.__mediaEditorUploadBlob as ((blob: Blob, filename: string, contentType: string) => Promise<string>) | undefined) ?? null;
}

function getMediaTypeFromMime(mime: string): "video" | "audio" | "image" {
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("image/")) return "image";
  return "video"; // default for recordings
}

// ── HighLevel upload (user-owned location) ──────────────────────────────────

/**
 * Try uploading to a user-owned HighLevel location via the uploadBlob bridge.
 * The bridge function routes through resolve-upload-target which picks the
 * correct GHL location based on the locationId.
 */
async function tryUploadToGhl(
  blob: Blob,
  filename: string,
  contentType: string,
  _locationId?: string,
): Promise<UploadResult | null> {
  const uploadBlob = getUploadBlobFn();
  if (!uploadBlob) return null;

  try {
    const url = await uploadBlob(blob, filename, contentType);
    if (!url) return null;

    const isGhl =
      url.includes("highlevel") ||
      url.includes("leadconnector") ||
      url.includes("gohighlevel");

    if (isGhl) {
      return { url, source: "ghl" };
    }

    // uploadBlob returned some other URL — still use it
    return { url, source: "ghl" };
  } catch (err) {
    console.warn("[recording-persist] GHL upload attempt failed:", err);
    return null;
  }
}

// ── App Storage upload (shared GHL location) ────────────────────────────────

/**
 * Upload to the shared GHL location (App Storage / My Files).
 *
 * The direct-to-GHL sequence and its proxy fallback live in the shared helper,
 * because every other upload site in the app needs the same thing and a
 * recording is the largest file any of them handles.
 */
async function tryUploadToAppStorage(
  blob: Blob,
  filename: string,
  contentType: string,
  made = false,
): Promise<UploadResult | null> {
  const sources = getCloudSources();
  try {
    const { url, mediaId, storage } = await uploadToAppStorage({
      blob,
      filename,
      contentType,
      kind: "recording",
      ...(made ? { made: true } : {}),
      proxyUrl: sources?.sharedGhlUploadUrl ?? undefined,
    });
    // Recorded as where the bytes went: the shared HighLevel location, or
    // Supabase when HighLevel was failing or refused the type.
    return storage === "supabase"
      ? { url, source: "supabase" }
      : { url, source: "ghl", sourceId: mediaId ?? undefined };
  } catch (err) {
    console.warn("[recording-persist] App Storage upload failed:", err);
    return null;
  }
}

/**
 * Upload a recorded blob using the user's storage destination preferences
 * and persist to project media items.
 *
 * If storageDestinations are specified, uploads to ALL enabled destinations.
 * If not specified, uses App Storage as fallback.
 *
 * Returns the first successful upload URL, or null if all failed.
 *
 * A take already in the project (a recorder passes its media id) is tracked
 * like every file from this computer (services/local-media-persist.ts): a save
 * of the template waits for its upload, and a failure is said and held so a
 * later save can retry it.
 */
export function uploadAndPersistRecording(
  opts: Parameters<typeof uploadAndPersist>[0],
): Promise<string | null> {
  const run = uploadAndPersist(opts);
  const mediaId = opts.mediaItemId;
  if (mediaId) {
    // The rule uploadAndPersist applies: a chosen folder, else any enabled
    // destination off this device (none named means App Storage).
    const sent =
      !!opts.sourceDestination ||
      !opts.storageDestinations ||
      opts.storageDestinations.some((d) => d.enabled && d.type !== "local");
    void import("./local-media-persist")
      .then(({ trackMediaUpload }) =>
        trackMediaUpload(mediaId, opts.blob, opts.filename, run, sent),
      )
      .catch(() => {});
  }
  return run;
}

async function uploadAndPersist(opts: {
  blob: Blob;
  filename: string;
  contentType: string;
  mediaItemId?: string;
  /**
   * What the file is once decoded, when the caller knows. The MIME type says
   * "video" for every .mp4, including one that holds only sound. A "model" is
   * uploaded the same way and gets no library row.
   */
  mediaType?: "video" | "audio" | "image" | "model";
  storageDestinations?: StorageDestination[];
  folderId?: string | null;
  /**
   * An exact folder the user picked in the recorder. Replaces the storage
   * destination fan-out rather than adding to it.
   */
  sourceDestination?: RecordingSourceDestination | null;
  /**
   * The editor template this file is an export of: kept on its library row
   * (source_meta.export_of_template), so a member's page can play a template's
   * latest export and show a finished video's template picture.
   */
  exportOfTemplate?: string | null;
  /**
   * The file is an export from the editor, not something recorded or added:
   * My Files sends it to the folder the person chose for what they make.
   */
  made?: boolean;
}): Promise<string | null> {
  const { blob, filename, contentType, mediaItemId, storageDestinations, folderId } = opts;

  // Nowhere to upload: a guest, or a person whose only destination is this
  // computer. The bytes are already in the project library on this device,
  // so there is nothing to do and nothing to warn about.
  if (!opts.sourceDestination) {
    if (!getEditorHost().storage.account) return null;
    if (storageDestinations && storageDestinations.every((d) => !d.enabled || d.type === "local")) {
      return null;
    }
  }

  const sources = getCloudSources();

  const results: UploadResult[] = [];

  if (opts.sourceDestination) {
    const { provider, sourceId, folderId: parentFolderId } = opts.sourceDestination;
    try {
      const up = await uploadToSource({
        provider,
        sourceId,
        parentFolderId,
        file: new File([blob], filename, { type: contentType }),
      });
      results.push({
        // HighLevel can store a file and return no URL (skipped below).
        url: up.url ?? "",
        source: PROVIDER_SOURCE[provider],
        sourceId: up.fileId,
      });
    } catch (err) {
      console.warn("[recording-persist] Upload to chosen destination failed:", err);
    }
  }

  const destinations = opts.sourceDestination
    ? []
    : storageDestinations ?? [
        { id: "app-storage", type: "app-storage" as const, label: "My Files", enabled: true },
      ];

  for (const dest of destinations) {
    if (!dest.enabled) continue;

    try {
      if (dest.type === "ghl") {
        const ghlResult = await tryUploadToGhl(blob, filename, contentType, dest.locationId);
        if (ghlResult) {
          results.push(ghlResult);
          console.log(`[recording-persist] Uploaded to HighLevel (${dest.label}): ${ghlResult.url}`);
        }
      } else if (dest.type === "app-storage") {
        const appResult = await tryUploadToAppStorage(blob, filename, contentType, opts.made === true);
        if (appResult) {
          results.push(appResult);
          console.log(`[recording-persist] Uploaded to App Storage: ${appResult.url}`);
        }
      }
    } catch (err) {
      console.warn(`[recording-persist] Upload to ${dest.label} failed:`, err);
    }
  }

  if (results.length === 0) {
    console.warn("[recording-persist] All upload attempts failed — recording only available locally");
    return null;
  }

  // The first upload that came back with a URL is the one the template keeps.
  const primaryResult = results.find((r) => !!r.url) || results[0];

  // ── Persist each result to library_items ──────────────────────
  // The account library, as the host publishes it. It lists video, sound and
  // pictures (library_items.media_type): a 3D model has no row there, and the
  // template keeps its address on the object (lib/editor/engine-clips-reopen.ts). By
  // its MIME type a model was labelled a video.
  const mediaType = opts.mediaType ?? getMediaTypeFromMime(contentType);
  const projectMediaUrl = mediaType === "model" ? null : sources?.projectMediaUrl || null;

  if (projectMediaUrl) {
    for (const result of results) {
      // HighLevel can store a file and return no URL; the route needs one.
      if (!result.url) continue;
      try {
        const res = await fetch(projectMediaUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            source: result.source,
            source_id: result.sourceId || null,
            name: filename,
            media_type: mediaType,
            url: result.url,
            mime_type: contentType,
            file_size: blob.size,
            folder_id: folderId || null,
            ...(opts.exportOfTemplate ? { source_meta: { export_of_template: opts.exportOfTemplate } } : {}),
          }),
        });

        if (res.ok) {
          console.log(`[recording-persist] Persisted to project media: ${filename} → ${result.source}`);
        } else {
          const err = await res.json().catch(() => ({}));
          console.warn("[recording-persist] Failed to persist:", (err as { error?: string }).error);
        }
      } catch (err) {
        console.warn("[recording-persist] Error persisting to project media:", err);
      }
    }
  }

  // ── Update the in-memory media item's originalUrl ───────────────────
  if (mediaItemId && primaryResult.url) {
    try {
      const { useProjectStore } = await import("../stores/project-store");
      const { project } = useProjectStore.getState();
      const item = project.mediaLibrary.items.find((m) => m.id === mediaItemId);
      if (item) {
        const items = project.mediaLibrary.items as Array<typeof item>;
        const idx = items.indexOf(item);
        if (idx >= 0) {
          items[idx] = { ...item, originalUrl: primaryResult.url } as typeof item;
        }
      }
    } catch {
      // Best effort — non-critical
    }
  }

  return primaryResult.url;
}
