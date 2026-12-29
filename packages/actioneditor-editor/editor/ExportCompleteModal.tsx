/**
 * Shown after a toolbar export uploads to a cloud destination.
 *
 * Local download is a button here (fresh user gesture) so it works inside the
 * embedding iframe — File System Access / a delayed <a download> after encode does not.
 * Generating social copy creates a reviewing queue row so the video lands in
 * Publish → To Review with title / description / hashtags.
 */

import { platformInfo } from "@/lib/posting/platforms";
import React, { useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { formatVideoSize, videoReducedNotice } from "@actioneditor/core";
import { Check, Download, Loader2, Sparkles, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { keepStill } from "@/lib/clip/still";
import { guestSignInHref } from "@/lib/editor/session";
import { getEditorHost, getExternalHost } from "@/packages/editor-host";
import { phoneRefusedMessage } from "@/lib/device/phone-local-ai";
import { OUTPUT_LANGUAGES } from "@/lib/translate/text";
import { shownWordsGrounding } from "@/lib/pipeline/agent/silent-copy";
import { withAiCopy } from "@/lib/posting/copy";
import { chooseCopyGrounding } from "@/lib/social/copy-text";
import type { PlatformMeta } from "@/lib/social/meta-llm";
import { planLineFor } from "@/lib/business/client";
import { planPostsLine } from "@/lib/business/plan";
import { brandWithPlan, type PipelineWriting, pipelineWriting } from "@/lib/social/pipeline-writing";
import { saveBlobToComputer } from "../services/save-to-computer";
import { MachineSaveButtons } from "./MachineSaveButtons";
import { PluginSendButtons } from "./PluginSendButtons";
import { desktopBridge } from "@/lib/desktop/bridge";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";

const PLATFORM_LABELS: Record<string, string> = {
  facebook: "Facebook",
  instagram: "Instagram",
  youtube: "YouTube",
  tiktok: "TikTok",
  linkedin: "LinkedIn",
  pinterest: "Pinterest",
  google_business: "Google Business",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatClock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * The video an export wrote, read back from the file, beside what was chosen.
 * The encoder holds a timeline over two minutes to 1080p30 and H.265/VP9/AV1
 * to 1080p (export-size.ts), so the two can differ; the modal says so rather
 * than leaving someone to find a 1080p file where they chose 4K.
 */
export interface ExportedVideoSummary {
  width: number;
  height: number;
  frameRate: number | null;
  durationSec: number | null;
  requested: { width: number; height: number; frameRate: number };
  /** Why the file differs from the request, one rule each; empty when not known. */
  reasons: string[];
}

export interface ExportCompletePipeline {
  id: string;
  name: string;
}

export interface ExportCompleteModalProps {
  blob: Blob;
  filename: string;
  /** Empty when nothing was uploaded (saved to this computer only). */
  uploadedUrl: string;
  /** The file was downloaded to this computer as well as, or instead of, uploaded. */
  savedLocally?: boolean;
  /**
   * Opened from a WordPress site: true when the file already reached its Media
   * Library, false when that save failed (the modal offers it again).
   */
  savedToWp?: boolean;
  pipelineId: string | null;
  pipelines: ExportCompletePipeline[];
  projectName: string;
  durationSec: number;
  /** Video exports: the file's size, rate and length, and what was chosen. */
  written?: ExportedVideoSummary;
  onClose: () => void;
  onQueued: (pipelineId: string) => void;
  onOpenPublish: (pipelineId: string) => void;
}

/**
 * What was said, from what the project already knows: the caption cues on the
 * timeline in order, else the Sources transcripts of the files from This
 * computer that are on it. Empty when neither exists.
 */
export async function transcriptAlreadyInProject(): Promise<string> {
  try {
    const { useProjectStore } = await import("../stores/project-store");
    const project = useProjectStore.getState().project;
    const cues = [...(project.timeline.subtitles ?? [])]
      .sort((a, b) => a.startTime - b.startTime)
      .map((s) => s.text.trim())
      .filter(Boolean);
    if (cues.length) return cues.join(" ").replace(/\s+/g, " ").trim();
    const { findLocalSourceForMedia, localTranscriptText } = await import("../services/local-sources");
    const onTimeline = new Set(project.timeline.tracks.flatMap((t) => t.clips.map((c) => (c as { mediaId?: string }).mediaId)));
    const parts: string[] = [];
    for (const item of project.mediaLibrary.items) {
      if (!onTimeline.has(item.id)) continue;
      const text = localTranscriptText(
        await findLocalSourceForMedia(item.id, { name: item.name, size: item.blob?.size ?? null }),
      );
      if (text) parts.push(text);
    }
    return parts.join("\n").trim();
  } catch {
    return "";
  }
}

/** The words the open project shows, in the order it shows them. A hidden track shows nothing. */
async function textsOnTimeline(): Promise<string[]> {
  try {
    const { useProjectStore } = await import("../stores/project-store");
    const { project, getAllTextClips } = useProjectStore.getState();
    const hidden = new Set(project.timeline.tracks.filter((track) => track.hidden).map((track) => track.id));
    return getAllTextClips()
      .filter((clip) => !hidden.has(clip.trackId))
      .sort((a, b) => a.startTime - b.startTime)
      .map((clip) => clip.text);
  } catch {
    return [];
  }
}

function getTemplateId(): string | null {
  if (typeof window === "undefined") return null;
  return window.location.pathname.match(/\/media\/editor\/([^/?#]+)/)?.[1] ?? null;
}

/**
 * Which player the preview needs. A GIF is an image as far as the browser is
 * concerned — `<img>` animates it — and a still is obviously not a video, so
 * both would otherwise land in the `<audio>` fallback and render a dead
 * transport bar.
 */
function previewKind(blob: Blob, filename: string): "video" | "image" | "audio" {
  if (blob.type.startsWith("video/") || /\.(mp4|webm|mov)$/i.test(filename)) {
    return "video";
  }
  if (blob.type.startsWith("image/") || /\.(gif|png|jpe?g|webp)$/i.test(filename)) {
    return "image";
  }
  return "audio";
}

export const ExportCompleteModal: React.FC<ExportCompleteModalProps> = ({
  blob,
  filename,
  uploadedUrl,
  savedLocally = false,
  savedToWp,
  pipelineId,
  pipelines,
  projectName,
  durationSec,
  written,
  onClose,
  onQueued,
  onOpenPublish,
}) => {
  const t = useTranslations("editorPanelsA.exportCompleteModal");
  const previewUrl = useMemo(() => URL.createObjectURL(blob), [blob]);
  // "1920×1080 · 30 fps · 3:58" for a video, and one amber sentence when that
  // is not what was chosen in the dialog.
  const writtenLine = written
    ? [
        formatVideoSize(written),
        written.durationSec ? formatClock(written.durationSec) : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const reducedNotice = written
    ? videoReducedNotice(written.requested, written, written.reasons)
    : null;
  useEffect(() => () => URL.revokeObjectURL(previewUrl), [previewUrl]);

  const kind = previewKind(blob, filename);
  // Review / social copy is a video workflow: it transcribes the upload and
  // writes a caption for it. A still or a GIF has nothing to transcribe, and
  // a file that only went to this computer has no URL for the server to read.
  const video = kind === "video" && Boolean(uploadedUrl);
  const signUp = getEditorHost().identity.promptForAccount;
  // Opened from an external host that keeps exports (a WordPress site's Media Library): it goes there.
  const externalHost = getExternalHost();
  const wpHost = externalHost?.saveExport ? externalHost : null;
  const [wpSaved, setWpSaved] = useState(savedToWp === true);
  const [wpProgress, setWpProgress] = useState<number | null>(null);
  const [wpError, setWpError] = useState<string | null>(null);
  const handleSaveToWp = async () => {
    if (wpProgress !== null) return;
    setWpError(null);
    setWpProgress(0);
    try {
      await wpHost?.saveExport?.(blob, filename, (sent, total) => setWpProgress(Math.round((sent / total) * 100)));
      setWpSaved(true);
    } catch (err) {
      setWpError(err instanceof Error ? err.message : t("wpSaveFailed"));
    } finally {
      setWpProgress(null);
    }
  };
  const [selectedPipelineId, setSelectedPipelineId] = useState(
    pipelineId ?? pipelines[0]?.id ?? "",
  );
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [queuedPipelineId, setQueuedPipelineId] = useState<string | null>(null);
  const [platforms, setPlatforms] = useState<PlatformMeta[]>([]);
  // Social copy written here, for an export that stayed on this computer.
  const [localPlatforms, setLocalPlatforms] = useState<string[]>(["tiktok", "instagram", "youtube"]);
  /** Two-letter code the copy is written in; "" follows the video. */
  const [localLanguage, setLocalLanguage] = useState("");
  const [localCopy, setLocalCopy] = useState<PlatformMeta[]>([]);
  const [localBusy, setLocalBusy] = useState(false);
  const [localPhase, setLocalPhase] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  /**
   * Captions without a server: transcribe the finished file in this tab and
   * write the copy with the local writing model. Nothing is queued anywhere;
   * the person copies what they want.
   */
  const handleWriteLocalCopy = async () => {
    if (localBusy || localPlatforms.length === 0) return;
    setLocalBusy(true);
    setLocalError(null);
    setLocalCopy([]);
    const url = URL.createObjectURL(blob);
    try {
      let spoken = "";
      let measuredDuration = durationSec;
      // The words are usually known already: the captions on the timeline, or
      // the Sources transcript of the files in it. Whisper is the last resort.
      const known = await transcriptAlreadyInProject();
      // A guest's phone loads the writing model, and Whisper when the words
      // are not known yet, only when its browser can hold them: past that the
      // browser closes the page, so it is told why before anything loads.
      const refused = !getEditorHost().compute.cloud
        ? ((known ? null : phoneRefusedMessage("whisper")) ?? phoneRefusedMessage("writing-llm"))
        : null;
      if (refused) {
        setLocalError(refused);
        return;
      }
      if (known) {
        spoken = known;
        setLocalPhase(t("usingCaptions"));
      } else {
        try {
          setLocalPhase(t("transcribingHere"));
          const { runSttOnVideo } = await import("@/lib/clip/pipeline");
          const res = await runSttOnVideo(url, {
            onLog: (line) => {
              if (line.startsWith("Local Browser ·")) setLocalPhase(line);
            },
            onStatusChange: () => {},
            apiBase: "",
            projectId: "",
          });
          spoken = (res.words ?? []).map((w) => w.word).join(" ").replace(/\s+/g, " ").trim();
          const last = res.words?.[res.words.length - 1];
          if (last) measuredDuration = Math.max(measuredDuration, last.end);
        } catch (err) {
          console.warn("[ExportCompleteModal] Local transcription skipped:", err);
        }
      }
      setLocalPhase(t("writingCopy"));
      const { generateSocialMeta } = await import("@/lib/social/meta-llm");
      // Nobody speaks in it: the words it shows say more than its name.
      const shown = spoken ? null : shownWordsGrounding(await textsOnTimeline());
      const transcript = spoken || shown?.text || projectName || filename;
      const generated = await generateSocialMeta({
        transcript,
        ...(shown ? { grounding: shown } : {}),
        durationSec: measuredDuration,
        clipTitle: projectName || filename,
        sourceName: projectName || filename,
        targetPlatforms: localPlatforms,
        ...(localLanguage ? { aiSettings: { language: localLanguage } } : {}),
        onPlatformComplete: (platform) =>
          setLocalPhase(t("wrotePlatform", { platform: PLATFORM_LABELS[platform] || platformInfo(platform).label })),
      });
      setLocalCopy(generated.platforms ?? []);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t("writeFailed"));
    } finally {
      URL.revokeObjectURL(url);
      setLocalBusy(false);
      setLocalPhase(null);
    }
  };

  const copyPlatform = async (p: PlatformMeta) => {
    const text = [p.title, p.description, (p.tags ?? []).map((tag) => (tag.startsWith("#") ? tag : `#${tag}`)).join(" ")]
      .filter(Boolean)
      .join("\n\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(p.platform);
      setTimeout(() => setCopied((c) => (c === p.platform ? null : c)), 2000);
    } catch {
      setLocalError(t("copyFailed"));
    }
  };

  // From a click, so Chrome can show a save dialog; elsewhere a plain download.
  const handleDownload = () => {
    void saveBlobToComputer(blob, filename, { ask: true });
  };

  const handleGenerate = async () => {
    if (!getEditorHost().libraries.account || !selectedPipelineId || busy) return;
    setBusy(true);
    setError(null);
    setPhase(t("preparing"));
    try {
      let transcript = "";
      let words: Array<{ text: string; start: number; end: number }> = [];
      let measuredDuration = durationSec;
      let heard = false;

      try {
        setPhase(t("transcribingForCopy"));
        const { runSttOnVideo } = await import("@/lib/clip/pipeline");
        const res = await runSttOnVideo(uploadedUrl, {
          onLog: (line) => {
            if (line.startsWith("Local Browser ·")) setPhase(line);
          },
          onStatusChange: () => {},
          apiBase: "",
          projectId: "",
        });
        heard = true;
        words = (res.words ?? []).map((w) => ({
          text: w.word,
          start: w.start,
          end: w.end,
        }));
        transcript = words
          .map((w) => w.text)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        if (words.length > 0) {
          measuredDuration = Math.max(measuredDuration, words[words.length - 1].end);
        }
      } catch (err) {
        console.warn("[ExportCompleteModal] Transcription skipped:", err);
      }

      setPhase(t("addingToReview"));
      const createRes = await fetch("/api/pipeline-queue", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipelineId: selectedPipelineId,
          status: "reviewing",
          sourceVideoUrl: uploadedUrl,
          sourceVideoName: projectName || filename,
          trimmedVideoUrl: uploadedUrl,
          startSec: 0,
          endSec: measuredDuration,
          clipTitle: projectName || filename,
          suggestedPlatform: "all",
          templateId: getTemplateId() || undefined,
          socialMeta: {
            transcript,
            generation_words: words,
            source: "editor-export",
          },
        }),
      });
      if (!createRes.ok) {
        const j = (await createRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(j.error || t("couldNotAddToReview", { status: createRes.status }));
      }
      const created = (await createRes.json()) as { item?: { id?: string } };
      const queueItemId = created.item?.id;
      if (!queueItemId) throw new Error(t("queueNoId"));
      void keepStill(queueItemId, uploadedUrl);

      onQueued(selectedPipelineId);

      // Without speech, the words the video shows. The project's name alone is not what it is
      // about: text written from it says so.
      const found = chooseCopyGrounding({ clipTranscript: transcript, ideaTitle: projectName || filename });
      const shown = found.basis === "clip" ? null : shownWordsGrounding(await textsOnTimeline(), { idea: found.text, unheard: !heard });
      const grounding = shown ?? found;
      if (grounding.basis === "none") {
        setQueuedPipelineId(selectedPipelineId);
        setPhase(null);
        setError(t("nothingToWriteFrom"));
        return;
      }

      setPhase(t("writingCopy"));
      let writing: PipelineWriting = {};
      let targetPlatforms: string[] | undefined;
      try {
        const cfgRes = await fetch("/api/pipeline-configs", {
          credentials: "include",
        });
        if (cfgRes.ok) {
          const { configs } = (await cfgRes.json()) as {
            configs?: Array<{
              id: string;
              generation_settings?: Record<string, unknown>;
            }>;
          };
          const config = configs?.find((c) => c.id === selectedPipelineId);
          const gs = (config?.generation_settings ?? {}) as Record<string, unknown>;
          writing = pipelineWriting(gs);
          writing.brandCopy = await brandWithPlan(writing.brandCopy, gs, (id) => planLineFor(id, planPostsLine));
          const profiles = gs.publishingProfiles as
            | Array<{ scope?: string; platform?: string }>
            | undefined;
          const fromProfiles = [
            ...new Set(
              (profiles ?? [])
                .filter(
                  (e) =>
                    (e.scope === "platform" || e.scope === "account") && e.platform,
                )
                .map((e) => e.platform as string),
            ),
          ];
          if (fromProfiles.length) targetPlatforms = fromProfiles;
        }
      } catch (err) {
        console.warn("[ExportCompleteModal] Pipeline settings skipped:", err);
      }

      const { generateSocialWhereItFits } = await import("@/lib/social/meta-client");
      const generated = await generateSocialWhereItFits({
        transcript: grounding.text,
        grounding,
        durationSec: measuredDuration,
        clipTitle: projectName || filename,
        sourceName: projectName || filename,
        ...writing,
        targetPlatforms,
        onPlatformComplete: (platform) =>
          setPhase(t("generatedPlatform", { platform: PLATFORM_LABELS[platform] || platformInfo(platform).label })),
      });

      const merged = withAiCopy(
        { transcript, generation_words: words, source: "editor-export" },
        generated as unknown as Record<string, unknown>,
        { clipTitle: projectName || filename },
      );
      const patchRes = await fetch("/api/pipeline-queue", {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: queueItemId, socialMeta: merged }),
      });
      if (!patchRes.ok) throw new Error(t("couldNotSaveCopy", { status: patchRes.status }));

      setPlatforms(generated.platforms ?? []);
      setQueuedPipelineId(selectedPipelineId);
      setPhase(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="max-w-lg p-0 gap-0 top-[8vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden"
        hideCloseButton
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <DialogTitle className="text-2 font-bold text-text-primary tracking-tight">
            {wpHost && wpSaved
              ? t("savedToWp")
              : savedLocally && !uploadedUrl
                ? t("savedToComputer")
                : t("exportReady")}
          </DialogTitle>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary"
            aria-label={t("close")}
          >
            <X size={14} />
          </button>
        </div>

        <div className="overflow-y-auto max-h-[72vh] px-5 py-4 space-y-4">
          {kind === "video" && (
            <video
              src={previewUrl}
              controls
              playsInline
              className="w-full max-h-ui-280 rounded-lg bg-black"
            />
          )}
          {kind === "image" && (
            <img
              src={previewUrl}
              alt={filename}
              className="w-full max-h-ui-280 object-contain rounded-lg bg-black"
            />
          )}
          {kind === "audio" && (
            <audio src={previewUrl} controls className="w-full" />
          )}
          <p className="text-11px text-text-muted text-center">
            {[filename, writtenLine, formatBytes(blob.size)].filter(Boolean).join(" • ")}
          </p>
          {reducedNotice && (
            <p
              data-export-reduced
              className="rounded-lg border border-amber-8/40 bg-amber-9/10 px-3 py-2 text-11px leading-relaxed text-amber-11"
            >
              {reducedNotice}
            </p>
          )}

          {wpHost && (
            <div data-wp-export className="space-y-2">
              {wpSaved ? (
                <p className="flex items-center justify-center gap-1.5 text-12px font-medium text-primary">
                  <Check size={12} />
                  {t("wpSavedIn", { site: wpHost.label })}
                </p>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSaveToWp()}
                  disabled={wpProgress !== null}
                  className="w-full h-10 rounded-lg bg-primary hover:bg-primary-hover disabled:opacity-50 disabled:pointer-events-none text-primary-foreground text-2 font-bold flex items-center justify-center gap-2"
                >
                  {wpProgress !== null && <Loader2 size={14} className="animate-spin" />}
                  {wpProgress !== null ? t("savingToWp", { percent: wpProgress }) : t("saveToWp")}
                </button>
              )}
              {wpError && <p className="text-11px text-error text-center">{wpError}</p>}
            </div>
          )}

          <MachineSaveButtons blob={blob} filename={filename} />
          <PluginSendButtons blob={blob} filename={filename} />

          <button
            type="button"
            onClick={handleDownload}
            className="w-full h-10 rounded-lg border border-border bg-background-tertiary hover:bg-background-elevated text-2 font-medium text-text-primary flex items-center justify-center gap-2"
          >
            <Download size={14} />
            {savedLocally ? t("downloadAgain") : t("downloadToComputer")}
          </button>
          {signUp && !wpHost && !desktopBridge()?.saveTo && !isClaudeArtifact() && (
            <p data-guest-export-note className="text-11px text-text-muted text-center">
              {t("guestNote")}{" "}
              <a href={guestSignInHref()} className="text-primary hover:underline">
                {t("signUpFree")}
              </a>
            </p>
          )}

          {kind === "video" && !uploadedUrl && (
            <div data-local-social-copy className="pt-3 border-t border-border space-y-3">
              <div className="flex items-center gap-1.5">
                <Sparkles size={11} className="text-primary" />
                <span className="text-10px font-medium text-text-muted uppercase tracking-wider">
                  {t("localHeading")}
                </span>
              </div>
              <p className="text-11px text-text-muted leading-relaxed">
                {t("localIntro")}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(PLATFORM_LABELS).map(([id, label]) => {
                  const on = localPlatforms.includes(id);
                  return (
                    <button
                      key={id}
                      type="button"
                      disabled={localBusy}
                      onClick={() =>
                        setLocalPlatforms((prev) => (on ? prev.filter((p) => p !== id) : [...prev, id]))
                      }
                      className={`px-2 py-1 rounded-md text-10px font-medium border transition-colors ${
                        on
                          ? "bg-primary/15 border-primary/40 text-primary"
                          : "bg-background-tertiary border-border text-text-muted hover:border-text-secondary"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <label className="flex items-center justify-between gap-2 text-10px text-text-muted">
                <span>{t("language")}</span>
                <select
                  value={localLanguage}
                  onChange={(e) => setLocalLanguage(e.target.value)}
                  disabled={localBusy}
                  className="h-7 rounded-md border border-border bg-background-tertiary px-2 text-10px text-text-primary"
                >
                  <option value="">{t("sameAsVideo")}</option>
                  {OUTPUT_LANGUAGES.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.name}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                onClick={() => void handleWriteLocalCopy()}
                disabled={localBusy || localPlatforms.length === 0}
                className="w-full h-10 rounded-lg bg-primary hover:bg-primary-hover disabled:opacity-50 disabled:pointer-events-none text-primary-foreground text-2 font-bold flex items-center justify-center gap-2"
              >
                {localBusy ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                {localBusy ? localPhase || t("working") : t("writeSocialCopy")}
              </button>
              {localError && <p className="text-11px text-error">{localError}</p>}
              {localCopy.length > 0 && (
                <div className="rounded-lg border border-border bg-background-tertiary/40 p-3 space-y-3">
                  {localCopy.map((p) => (
                    <div key={p.platform} className="space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-10px font-semibold uppercase tracking-wider text-text-muted">
                          {PLATFORM_LABELS[p.platform] || platformInfo(p.platform).label}
                        </p>
                        <button
                          type="button"
                          onClick={() => void copyPlatform(p)}
                          className="text-10px text-primary hover:underline"
                        >
                          {copied === p.platform ? t("copied") : t("copy")}
                        </button>
                      </div>
                      {p.title && <p className="text-12px font-medium text-text-primary">{p.title}</p>}
                      {p.description && (
                        <p className="text-11px text-text-secondary whitespace-pre-wrap">{p.description}</p>
                      )}
                      {p.tags?.length > 0 && (
                        <p className="text-10px text-text-muted">
                          {p.tags.map((tag) => (tag.startsWith("#") ? tag : `#${tag}`)).join(" ")}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {video && (
            <div className="pt-3 border-t border-border space-y-3">
              <div className="flex items-center gap-1.5">
                <Sparkles size={11} className="text-primary" />
                <span className="text-10px font-medium text-text-muted uppercase tracking-wider">
                  {t("reviewHeading")}
                </span>
              </div>
              <p className="text-11px text-text-muted leading-relaxed">
                {t("reviewIntro")}
              </p>

              {pipelines.length > 0 ? (
                <label className="block space-y-1">
                  <span className="text-10px font-medium text-text-muted uppercase tracking-wider">
                    {t("pipeline")}
                  </span>
                  <select
                    value={selectedPipelineId}
                    onChange={(e) => setSelectedPipelineId(e.target.value)}
                    disabled={busy || !!queuedPipelineId}
                    className="w-full h-9 px-2 rounded-md bg-background-tertiary border border-border text-1 text-text-primary"
                  >
                    {pipelines.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p className="text-11px text-text-muted">
                  {t("createPipelineHint")}
                </p>
              )}

              <button
                type="button"
                onClick={handleGenerate}
                disabled={
                  busy ||
                  !!queuedPipelineId ||
                  !getEditorHost().libraries.account ||
                  !selectedPipelineId
                }
                className="w-full h-10 rounded-lg bg-primary hover:bg-primary-hover disabled:opacity-50 disabled:pointer-events-none text-primary-foreground text-2 font-bold flex items-center justify-center gap-2"
              >
                {busy ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                {busy ? phase || t("working") : queuedPipelineId ? t("sentToReview") : t("generateSocialCopy")}
              </button>

              {error && <p className="text-11px text-error">{error}</p>}

              {queuedPipelineId && (
                <div className="rounded-lg border border-primary/30 bg-primary/10 p-3 space-y-2">
                  {platforms.length > 0 && (
                    <div className="flex items-center gap-1.5 text-11px font-medium text-primary">
                      <Check size={12} />
                      {t("inToReview")}
                    </div>
                  )}
                  {platforms.slice(0, 3).map((p) => (
                    <div key={p.platform} className="space-y-0.5">
                      <p className="text-10px font-semibold uppercase tracking-wider text-text-muted">
                        {PLATFORM_LABELS[p.platform] || platformInfo(p.platform).label}
                      </p>
                      {p.title && (
                        <p className="text-12px font-medium text-text-primary">{p.title}</p>
                      )}
                      {p.description && (
                        <p className="text-11px text-text-secondary line-clamp-3">
                          {p.description}
                        </p>
                      )}
                      {p.tags?.length > 0 && (
                        <p className="text-10px text-text-muted">
                          {p.tags.map((tag) => (tag.startsWith("#") ? tag : `#${tag}`)).join(" ")}
                        </p>
                      )}
                    </div>
                  ))}
                  <button
                    type="button"
                    onClick={() => onOpenPublish(queuedPipelineId)}
                    className="w-full h-9 rounded-md border border-primary/40 text-primary text-1 font-semibold hover:bg-primary/15"
                  >
                    {t("openPublish")}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default ExportCompleteModal;
