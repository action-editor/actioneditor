"use client";

import { useTranslations } from "use-intl";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { v4 as uuidv4 } from "uuid";
import { Film, Loader2, StopCircle } from "lucide-react";
import { Button } from "@actioneditor/ui";
import { useProjectStore } from "../../stores/project-store";
import { toast } from "../../stores/notification-store";
import {
  generateI2V,
  type I2VProgress,
} from "../../services/browser-i2v/client";
import { loadMediaBlob } from "../../services/media-storage";
import {
  LibraryFileAttachButtons,
  type LibrarySourceHint,
} from "../LibraryFilePicker";
import { fileFromStillUrl } from "../save-stills-to-folder";

type Status = "ready" | "running" | "error";

export const BrowserI2VPanel: React.FC<{
  /** Library still to start from, for the callers that opened this about one. */
  initialMediaId?: string;
  /** Pipeline Sources, as one-click picks — same list Storyline hops use. */
  sourceFiles?: LibrarySourceHint[];
}> = ({ initialMediaId, sourceFiles }) => {
  const t = useTranslations("editorMisc.browserI2V");
  const [status, setStatus] = useState<Status>("ready");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  /** Which library image is the source, so the picker shows what is in use. */
  const [sourceMediaId, setSourceMediaId] = useState("");
  /** Sources URL in use, so Choose from Sources can highlight / unpick it. */
  const [sourceUrl, setSourceUrl] = useState("");
  const [sourceLoading, setSourceLoading] = useState(false);
  const [strengthX, setStrengthX] = useState(12);
  const [strengthY, setStrengthY] = useState(8);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  /** The library slot the running generation will fill, so an abort can drop it. */
  const pendingIdRef = useRef<string | null>(null);
  /** Mirrors `preview` so unmount can revoke it without re-running the effect. */
  const previewRef = useRef<string | null>(null);
  const project = useProjectStore((s) => s.project);
  const addPlaceholderMedia = useProjectStore((s) => s.addPlaceholderMedia);
  const replacePlaceholderMedia = useProjectStore((s) => s.replacePlaceholderMedia);
  const mediaItems = useProjectStore((s) => s.project?.mediaLibrary.items ?? []);

  const showPreview = useCallback((url: string | null) => {
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    previewRef.current = url;
    setPreview(url);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    };
  }, []);

  const onProgress = useCallback((p: I2VProgress) => {
    setProgress([p.message || p.phase, p.pct != null ? `${p.pct}%` : ""].filter(Boolean).join(" · "));
  }, []);

  /**
   * Pull the blob from IndexedDB rather than trusting `item.blob`, which is null
   * for anything the project loaded from storage rather than imported this
   * session — most of the library, in a reopened project.
   */
  const applyStill = useCallback(
    (f: File, from: { mediaId?: string; url?: string } = {}) => {
      setFile(f);
      setSourceMediaId(from.mediaId ?? "");
      setSourceUrl(from.url ?? "");
      showPreview(URL.createObjectURL(f));
    },
    [showPreview],
  );

  const clearStill = useCallback(() => {
    setFile(null);
    setSourceMediaId("");
    setSourceUrl("");
    showPreview(null);
  }, [showPreview]);

  const pickFromLibrary = useCallback(
    async (mediaId: string) => {
      const item = mediaItems.find((m) => m.id === mediaId);
      if (!item) return;
      const blob = item.blob ?? (await loadMediaBlob(mediaId));
      if (!blob) {
        toast.error(t("assetUnavailable"), t("unreadable"));
        return;
      }
      const f = new File([blob], item.name, { type: blob.type || "image/png" });
      applyStill(f, { mediaId });
    },
    [mediaItems, applyStill, t],
  );

  /**
   * Sources hands over a URL. The warp needs pixels, so download here (CORS,
   * then the cookie proxy).
   */
  const pickFromSourceUrl = useCallback(
    async (url: string, name?: string) => {
      if (url === sourceUrl) {
        clearStill();
        return;
      }
      setSourceLoading(true);
      try {
        const f = await fileFromStillUrl(url, name || "source");
        applyStill(f, { url });
      } catch (e) {
        toast.error(
          t("loadFailed"),
          e instanceof Error ? e.message : t("unreadable"),
        );
      } finally {
        setSourceLoading(false);
      }
    },
    [sourceUrl, applyStill, clearStill, t],
  );

  /**
   * Opened from a specific still, so start on it.
   *
   * Keyed on the id alone: re-running when the library array changes identity
   * would pull the picked image back to this one after the user chose another.
   */
  const pickRef = useRef(pickFromLibrary);
  pickRef.current = pickFromLibrary;
  useEffect(() => {
    if (!initialMediaId) return;
    void pickRef.current(initialMediaId);
  }, [initialMediaId]);

  const handleGenerate = useCallback(async () => {
    if (!project || !file) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setStatus("running");
    setError("");
    const mediaId = uuidv4();
    pendingIdRef.current = mediaId;
    const name = `local-motion-${Date.now()}.webm`;
    addPlaceholderMedia({
      id: mediaId,
      name,
      type: "video",
      fileHandle: null,
      blob: null,
      metadata: {
        duration: 0,
        // The still's own shape: known once it is drawn.
        width: 0,
        height: 0,
        frameRate: 6,
        codec: "vp9",
        sampleRate: 0,
        channels: 0,
        fileSize: 0,
      },
      thumbnailUrl: preview,
      waveformData: null,
      isPlaceholder: true,
      isPending: true,
    });

    try {
      const res = await generateI2V(
        {
          image: file,
          strengthX,
          strengthY,
          frames: 8,
          fps: 6,
          signal: controller.signal,
        },
        onProgress,
      );
      if (!res.ok) throw new Error(res.message);
      await replacePlaceholderMedia(mediaId, res.blob, name);
      pendingIdRef.current = null;
      setStatus("ready");
      setProgress(t("done"));
      toast.success(t("readyTitle"), t("readyBody"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pendingIdRef.current = null;
      setError(msg);
      setStatus("error");
      useProjectStore.getState().setGeneratedItemState(mediaId, false, true);
      toast.error(t("failedTitle"), msg);
    }
  }, [
    project,
    file,
    strengthX,
    strengthY,
    preview,
    addPlaceholderMedia,
    replacePlaceholderMedia,
    onProgress,
    t,
  ]);

  // Not filtered on `blob`: a reopened project has none in memory, and
  // `pickFromLibrary` reads those back out of IndexedDB.
  const images = mediaItems.filter(
    (m) => m.type === "image" && !m.isPending && !m.generationError,
  );

  return (
    <div className="space-y-3 min-w-0">
      <p className="text-10px text-text-muted">
        {t("intro")}
      </p>

      <div className="space-y-1.5">
        <span className="text-10px font-medium text-text-secondary">{t("stillImage")}</span>
        <LibraryFileAttachButtons
          title={t("chooseStill")}
          accept={["image"]}
          multiple={false}
          localAccept="image/*"
          embedded
          sourceFiles={sourceFiles}
          pickedUrls={sourceUrl ? [sourceUrl] : []}
          disabled={status === "running" || sourceLoading}
          onRemove={clearStill}
          onLibrary={(files) => {
            const first = files[0];
            if (first?.url) void pickFromSourceUrl(first.url, first.name);
          }}
          onLocal={(files) => {
            const f = files[0];
            if (!f) return;
            applyStill(f);
          }}
        />
        {sourceLoading ? (
          <p className="flex items-center gap-1 text-10px text-text-muted">
            <Loader2 size={10} className="animate-spin" /> {t("loadingStill")}
          </p>
        ) : null}
      </div>

      {images.length > 0 && (
        <label className="block space-y-1">
          <span className="text-10px font-medium text-text-secondary">{t("fromLibrary")}</span>
          <select
            className="w-full rounded-lg border border-border bg-background-secondary px-2 py-1.5 text-11px"
            value={sourceMediaId}
            onChange={(e) => e.target.value && void pickFromLibrary(e.target.value)}
          >
            <option value="">{t("selectImage")}</option>
            {images.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
      )}

      {preview && (
        <img src={preview} alt="" className="w-full rounded-lg border border-border aspect-square object-cover" />
      )}

      <div className="grid grid-cols-2 gap-2">
        <label className="block space-y-1">
          <span className="text-10px text-text-secondary">{t("xStrength")}</span>
          <input
            type="range"
            min={0}
            max={40}
            value={strengthX}
            onChange={(e) => setStrengthX(Number(e.target.value))}
            className="w-full"
          />
          <span className="text-9px text-text-muted">{strengthX}px</span>
        </label>
        <label className="block space-y-1">
          <span className="text-10px text-text-secondary">{t("yStrength")}</span>
          <input
            type="range"
            min={0}
            max={40}
            value={strengthY}
            onChange={(e) => setStrengthY(Number(e.target.value))}
            className="w-full"
          />
          <span className="text-9px text-text-muted">{strengthY}px</span>
        </label>
      </div>

      {progress && <p className="text-10px text-text-muted truncate">{progress}</p>}
      {error && <p className="text-10px text-red-11">{error}</p>}

      {status === "running" ? (
        <Button
          size="sm"
          variant="outline"
          className="w-full gap-2"
          onClick={() => {
            abortRef.current?.abort();
            // Nothing will fill the reserved library slot now.
            const pendingId = pendingIdRef.current;
            pendingIdRef.current = null;
            if (pendingId) void useProjectStore.getState().deleteMedia(pendingId);
            setStatus("ready");
            setProgress(t("aborted"));
          }}
        >
          <StopCircle size={14} /> {t("abort")}
        </Button>
      ) : (
        <Button size="sm" className="w-full gap-2" disabled={!file} onClick={handleGenerate}>
          <Film size={14} /> {t("generate")}
        </Button>
      )}
    </div>
  );
};

export default BrowserI2VPanel;
