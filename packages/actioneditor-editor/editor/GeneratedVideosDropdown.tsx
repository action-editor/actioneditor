import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { ChevronDown, Clapperboard, Check } from "lucide-react";
import { useTranslations } from "use-intl";
import { useProjectStore } from "../stores/project-store";
import type { ReviewQueueItem } from "@/lib/clip/review-actions";
import { getEditorTemplateId } from "./editor-template-id";
import { getEditorHost } from "@/packages/editor-host";

/* ------------------------------------------------------------------ */
/*  Helpers (mirrors AspectRatioBar's route + ratio derivation)        */
/* ------------------------------------------------------------------ */

const RATIO_ORDER = ["9:16", "2:3", "4:5", "3:4", "1:1", "3:2", "4:3", "16:9"];
function ratioSortKey(ratio: string | null): number {
  if (!ratio) return RATIO_ORDER.length + 1;
  const i = RATIO_ORDER.indexOf(ratio);
  return i === -1 ? RATIO_ORDER.length : i;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

function ratioLabelFromDims(w?: number, h?: number): string | null {
  if (!w || !h) return null;
  const g = gcd(Math.round(w), Math.round(h)) || 1;
  return `${Math.round(w / g)}:${Math.round(h / g)}`;
}

function formatDate(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

interface GeneratedVideosDropdownProps {
  /** Called with the chosen queue row when a generated video is selected. */
  onSelect: (row: ReviewQueueItem) => void;
  /** The currently-active review row id, for highlighting. */
  activeId?: string | null;
}

/**
 * A dropdown listing every rendered video in the current clip's group (all
 * aspect ratios), plus the single-ratio fallback by template_id — mirroring
 * AspectRatioBar's fetch. Selecting a row lifts it to the editor so the Preview
 * can be swapped for a video player + Review card. Renders nothing until at
 * least one rendered row is found for the open template.
 */
export const GeneratedVideosDropdown: React.FC<GeneratedVideosDropdownProps> = ({
  onSelect,
  activeId,
}) => {
  const t = useTranslations("editorDialogs.generatedVideosDropdown");
  const templateId = useMemo(getEditorTemplateId, []);
  const [rows, setRows] = useState<ReviewQueueItem[]>([]);
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const projectSettings = useProjectStore((s) => s.project?.settings);
  const projectRatioLabel = useMemo(
    () => ratioLabelFromDims(projectSettings?.width, projectSettings?.height),
    [projectSettings?.width, projectSettings?.height],
  );

  useEffect(() => {
    if (!getEditorHost().libraries.account || !templateId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/pipeline-queue?limit=200", {
          credentials: "include",
        });
        if (!res.ok) return;
        const { items } = (await res.json()) as { items?: ReviewQueueItem[] };
        const all = items ?? [];

        const current = all.find((it) => it.template_id === templateId);
        if (!current) return;

        const groupId = (current.social_meta as { clip_group_id?: string } | undefined)
          ?.clip_group_id;

        let next: ReviewQueueItem[];
        if (groupId) {
          next = all.filter(
            (it) =>
              (it.social_meta as { clip_group_id?: string } | undefined)
                ?.clip_group_id === groupId && !!it.trimmed_video_url,
          );
        } else {
          next = current.trimmed_video_url ? [current] : [];
        }

        next.sort((a, b) => {
          const ra = (a.social_meta as { reframe_ratio?: string } | undefined)?.reframe_ratio ?? null;
          const rb = (b.social_meta as { reframe_ratio?: string } | undefined)?.reframe_ratio ?? null;
          const rk = ratioSortKey(ra) - ratioSortKey(rb);
          if (rk !== 0) return rk;
          // Newest first within the same ratio.
          return (b.created_at ?? "").localeCompare(a.created_at ?? "");
        });

        if (!cancelled) setRows(next);
      } catch (err) {
        console.warn("[GeneratedVideosDropdown] Failed to load generations:", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [templateId]);

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [open]);

  const handlePick = useCallback(
    (row: ReviewQueueItem) => {
      setOpen(false);
      onSelect(row);
    },
    [onSelect],
  );

  const ratioLabelFor = useCallback(
    (row: ReviewQueueItem): string => {
      const r = (row.social_meta as { reframe_ratio?: string } | undefined)?.reframe_ratio;
      if (r) return r;
      if (row.template_id === templateId && projectRatioLabel) return projectRatioLabel;
      return t("video");
    },
    [templateId, projectRatioLabel, t],
  );

  if (rows.length < 1) return null;

  return (
    <div
      ref={containerRef}
      className="relative shrink-0 flex items-center px-2 py-2"
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        title={t("review")}
        aria-label={t("count", { count: rows.length })}
        className={`
          flex items-center gap-1.5 px-2.5 py-1 rounded-md text-1 font-medium
          transition-all duration-150
          ${
            activeId
              ? "bg-primary/20 text-primary ring-1 ring-primary/40"
              : "text-text-secondary hover:text-text-primary hover:bg-background-tertiary"
          }
        `}
      >
        <Clapperboard size={13} />
        {/* The editor bar is an @container: below 42rem only the count shows. */}
        <span className="@2xl/editorbar:hidden tabular-nums">{rows.length}</span>
        <span className="hidden @2xl/editorbar:inline whitespace-nowrap">
          {t("count", { count: rows.length })}
        </span>
        <ChevronDown size={13} className={open ? "rotate-180 transition-transform" : "transition-transform"} />
      </button>

      {open && (
        <div className="absolute top-full right-0 mt-1 z-50 min-w-ui-240 max-h-ui-320 overflow-y-auto rounded-lg border border-border bg-background-secondary shadow-2xl py-1">
          {rows.map((row) => {
            const isActive = row.id === activeId;
            return (
              <button
                key={row.id}
                type="button"
                onClick={() => handlePick(row)}
                className={`
                  w-full flex items-center justify-between gap-3 px-3 py-2 text-left text-1
                  transition-colors
                  ${
                    isActive
                      ? "bg-primary/15 text-primary"
                      : "text-text-secondary hover:bg-background-tertiary hover:text-text-primary"
                  }
                `}
              >
                <span className="flex flex-col">
                  <span className="font-medium tabular-nums">{ratioLabelFor(row)}</span>
                  <span className="text-11px text-text-muted">{formatDate(row.created_at)}</span>
                </span>
                {isActive && <Check size={14} className="shrink-0" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default GeneratedVideosDropdown;
