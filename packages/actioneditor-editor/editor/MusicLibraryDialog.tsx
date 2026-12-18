"use client";

import { X } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useEffect } from "react";
import {
  EDITOR_MODAL_OVERLAY_CLASS,
  EditorModalPortal,
} from "./editor-modal-portal";
import { MusicLibraryPanel } from "./inspector/MusicLibraryPanel";

export interface MusicLibraryDialogProps {
  trackId: string;
  startTime: number;
  onClose: () => void;
  onPlaced?: (clipId: string | null) => void;
}

/**
 * **Music & sound effects…** — the library as a picker, for adding a sound to
 * a track that has nothing on it yet.
 *
 * The same panel lives in the Inspector on a selected audio clip, where it can
 * also swap that clip's sound. This dialog only adds, so the `+` on an audio
 * lane stays a way of putting something new on the timeline.
 */
export const MusicLibraryDialog: React.FC<MusicLibraryDialogProps> = ({
  trackId,
  startTime,
  onClose,
  onPlaced,
}) => {
  const t = useTranslations("editorDialogs.musicLibraryDialog");
  // Escape closes the dialog, the keyboard twin of a click on the backdrop.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
  <EditorModalPortal>
    {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: backdrop click closes; Escape closes via the keydown listener on document */}
    <div className={EDITOR_MODAL_OVERLAY_CLASS} onClick={onClose}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: stops clicks inside the card reaching the backdrop's close; not a control */}
      <div
        className="w-full max-w-md max-h-[80vh] overflow-hidden rounded-xl border border-border bg-background-secondary shadow-2xl flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-border">
          <div>
            <h3 className="text-2 font-semibold text-text-primary">
              {t("title")}
            </h3>
            <p className="text-10px text-text-muted">
              {t("subtitle", { seconds: startTime.toFixed(2) })}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-text-muted hover:text-text-primary hover:bg-background-elevated"
            aria-label={t("close")}
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          <MusicLibraryPanel
            trackId={trackId}
            insertTime={startTime}
            showHeader={false}
            listClassName="max-h-none"
            onAdded={onPlaced}
          />
        </div>
      </div>
    </div>
  </EditorModalPortal>
  );
};

export default MusicLibraryDialog;
