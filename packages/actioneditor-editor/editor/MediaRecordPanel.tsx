import React, { useState, useRef, useCallback, useEffect } from "react";
import {
  Mic,
  Monitor,
  Camera,
  Volume2,
  Download,
  ExternalLink,
  Loader2,
  Check,
  RotateCcw,
  Upload,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { useProjectStore } from "../stores/project-store";
import { toast } from "../stores/notification-store";
import type { RecordingSourceDestination } from "../services/recording-persist";
import { openArtifactRecorder } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { saveBlobToComputer } from "../services/save-to-computer";

type RecordingMode = "mic" | "system" | "screen" | "webcam";

interface ModeConfig {
  mode: RecordingMode;
  icon: React.FC<{ size?: number; className?: string }>;
}

/** Each mode's label is pipelineSources.recordPanel.modes.<mode>. */
const MODES: ModeConfig[] = [
  { mode: "mic", icon: Mic },
  { mode: "system", icon: Volume2 },
  { mode: "screen", icon: Monitor },
  { mode: "webcam", icon: Camera },
];

const MODE_ICONS: Record<RecordingMode, string> = {
  mic: "🎙️",
  system: "🔊",
  screen: "🖥️",
  webcam: "📷",
};

interface StreamInfo {
  mode: RecordingMode;
  filename: string;
  mimeType: string;
  bytesReceived: number;
  chunks: ArrayBuffer[];
}

/**
 * Build the recorder URL. When possible we mint a short-lived recorder token,
 * which the recorder sends with its uploads, so a take reaches this account even
 * where the editor's cookie is not available (an embedded frame). Falls back to
 * the plain /recorder URL if the token endpoint isn't available.
 */
async function buildRecorderUrl(
  modes: RecordingMode[],
  pipelineId?: string | null,
): Promise<string> {
  const modesParam = modes.join(",");
  // A guest has no library to file into: the recorder streams the takes back
  // here and offers to save them on this computer, with no folder picker.
  if (!getEditorHost().storage.account) return `/recorder?modes=${modesParam}&guest=1`;
  try {
    // Seed the recorder's destination picker with the current library folder so
    // it opens pointed where the editor is, and the take is added to the library
    // (Assets panel) as well as stored. pipelineId, when set, also selects the finished take as a source
    // on that pipeline.
    let projectId: string | null = null;
    let folderId: string | null = null;
    try {
      const { useProjectMediaStore, libraryUrl } = await import("../stores/project-media-store");
      // Any value asks the recorder to add the take to the account library.
      projectId = libraryUrl() ? "library" : null;
      folderId = useProjectMediaStore.getState().currentFolderId ?? null;
    } catch {
      // Store unavailable — persist-to-project is best effort.
    }
    const res = await fetch("/api/recorder/token", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId,
        folderId,
        pipelineId: pipelineId || undefined,
      }),
    });
    if (res.ok) {
      const data = (await res.json()) as { available?: boolean; token?: string };
      if (data.available && data.token) {
        return `/recorder/authorize?token=${encodeURIComponent(data.token)}&modes=${modesParam}`;
      }
    }
  } catch {
    // Fall through to the unauthenticated URL.
  }
  return `/recorder?modes=${modesParam}`;
}

/**
 * Open the recorder window *synchronously*, before the URL is known.
 *
 * Minting the recorder token is a fetch, and a `window.open` that happens after
 * an `await` has lost the user gesture, so every browser's popup blocker rejects
 * it. So the window is opened blank on the click and navigated once the URL
 * arrives — which is also what keeps `window.opener` intact, and with it the
 * postMessage channel this panel receives the recording over.
 */
function openRecorderPopup(): Window | null {
  const w = 700;
  const h = 550;
  const left = Math.round((screen.availWidth - w) / 2);
  const top = Math.round((screen.availHeight - h) / 2);
  return window.open(
    "about:blank",
    "media-recorder",
    `width=${w},height=${h},left=${left},top=${top},menubar=no,toolbar=no,scrollbars=no`,
  );
}

interface MediaRecordPanelProps {
  onOpenScreenRecorder?: () => void;
  /**
   * When set, the recorder token binds the take to this pipeline so
   * `/api/recorder/complete` selects it as a source.
   */
  pipelineId?: string | null;
}

export const MediaRecordPanel: React.FC<MediaRecordPanelProps> = ({
  pipelineId,
}) => {
  const t = useTranslations("pipelineSources.recordPanel");
  const importMedia = useProjectStore((s) => s.importMedia);
  const [enabledModes, setEnabledModes] = useState<Set<RecordingMode>>(new Set(["mic"]));
  const [isPopupOpen, setIsPopupOpen] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [isReceiving, setIsReceiving] = useState(false);

  const popupWinRef = useRef<Window | null>(null);
  const pollRef = useRef<number | null>(null);
  const streamsRef = useRef<StreamInfo[]>([]);
  const [streamProgress, setStreamProgress] = useState<Array<{ mode: RecordingMode; bytes: number }>>([]);
  /**
   * The source folder the recorder window chose for this take. The recorder has
   * its own picker, so it — not this panel's storage-destination preferences —
   * decides where the bytes go. Null means it said nothing and the store's
   * standing destinations apply as before.
   */
  const destinationRef = useRef<RecordingSourceDestination | null>(null);
  /** The takes from the last session, so they can be put on this computer too. */
  const [lastTakes, setLastTakes] = useState<{ filename: string; blob: Blob }[]>([]);
  /** In the Claude artifact: the recorder tab is open, so the panel asks for the saved takes. */
  const [awaitingSavedTakes, setAwaitingSavedTakes] = useState(false);
  const takeInputRef = useRef<HTMLInputElement>(null);

  /**
   * The Claude artifact's way in for a take: the recorder ran on the live site
   * and saved it to this computer, and the person picks the file here. It goes
   * into the library like a dropped file, and from there to This computer.
   */
  const addSavedTakes = useCallback(async (files: FileList | null) => {
    const picked = Array.from(files ?? []);
    if (picked.length === 0) return;
    setIsImporting(true);
    for (const file of picked) {
      try {
        const added = await importMedia(file);
        if (!added.success) throw new Error(added.error?.message);
        toast.success(t("recordingImported"), file.name, { key: `recording:${file.name}` });
      } catch (err) {
        console.error("[MediaRecordPanel] Failed to add a saved recording:", err);
        toast.error(t("importFailed"), t("couldNotImport", { name: file.name }), { key: `recording:${file.name}` });
      }
    }
    setIsImporting(false);
    setAwaitingSavedTakes(false);
  }, [importMedia, t]);

  const toggleMode = useCallback((mode: RecordingMode) => {
    setEnabledModes((prev) => {
      const next = new Set(prev);
      if (next.has(mode)) next.delete(mode);
      else next.add(mode);
      return next;
    });
  }, []);

  // Assemble received chunks into files and import them
  const assembleAndImport = useCallback(async () => {
    const streams = streamsRef.current;
    const validStreams = streams.filter((s) => s.bytesReceived > 100);
    if (validStreams.length === 0) return;

    setIsImporting(true);
    const takes: { filename: string; blob: Blob }[] = [];

    for (const stream of validStreams) {
      try {
        // Strip codec params (e.g. "video/webm;codecs=vp9,opus" → "video/webm")
        // HighLevel's media API only recognizes base MIME types
        const baseMime = stream.mimeType.split(";")[0].trim();
        const blob = new Blob(stream.chunks, { type: baseMime });
        const mediaFile = new File([blob], stream.filename, { type: baseMime });
        const result = await importMedia(mediaFile);
        takes.push({ filename: stream.filename, blob });

        // Upload + persist to project media with user's destination preferences
        Promise.all([
          import("../services/recording-persist"),
          import("../stores/project-media-store"),
        ]).then(([{ uploadAndPersistRecording }, { useProjectMediaStore }]) => {
          const store = useProjectMediaStore.getState();
          const enabledDests = store.storageDestinations.filter((d) => d.enabled);
          uploadAndPersistRecording({
            blob,
            filename: stream.filename,
            contentType: baseMime,
            mediaItemId: result.actionId || undefined,
            storageDestinations: enabledDests,
            // The project library row still follows the editor, which is where
            // project context lives; only the upload folder comes from the
            // recorder.
            folderId: store.currentFolderId,
            sourceDestination: destinationRef.current,
          }).then(() => {
            useProjectMediaStore.getState().fetchProjectMedia();
          }).catch((err: unknown) => {
            console.warn("[MediaRecordPanel] Background upload+persist failed:", err);
          });
        });

        // Refused, and not thrown: the disk is full, or another template was opened meanwhile.
        if (!result.success) throw new Error(result.error?.message);
        // Keyed by file: the popup-closed poll can run this again while an
        // import is still going, and each pass used to add its own toast.
        toast.success(t("recordingImported"), stream.filename, {
          key: `recording:${stream.filename}`,
        });
      } catch (err) {
        console.error("[MediaRecordPanel] Failed to import recording:", err);
        toast.error(t("importFailed"), t("couldNotImport", { name: stream.filename }), {
          key: `recording:${stream.filename}`,
        });
      }
    }

    setLastTakes(takes);
    setIsImporting(false);
  }, [importMedia, t]);

  const cleanupPopup = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    popupWinRef.current = null;
    streamsRef.current = [];
    setStreamProgress([]);
    setIsReceiving(false);
  }, []);

  // Handle premature close: import whatever we received
  const handlePrematureClose = useCallback(async () => {
    const hadData = streamsRef.current.some((s) => s.bytesReceived > 100);
    if (hadData) {
      await assembleAndImport();
      toast.success(t("partialRecording"), t("closedEarly"), {
        key: "recording:partial",
      });
    }
    cleanupPopup();
    setIsPopupOpen(false);
  }, [assembleAndImport, cleanupPopup, t]);

  // Listen for postMessage from the recorder popup
  useEffect(() => {
    const handleMessage = async (event: MessageEvent) => {
      // Only the recorder window this panel opened, on this origin: any other
      // window or frame could otherwise feed chunks of its choosing into the import.
      if (!popupWinRef.current || event.source !== popupWinRef.current) return;
      if (event.origin !== window.location.origin) return;
      const data = event.data;
      if (!data || typeof data.type !== "string") return;

      if (data.type === "stream-init") {
        // Recording started — initialize receive buffers
        const infos: StreamInfo[] = data.streams.map((s: { mode: RecordingMode; filename: string; mimeType: string }) => ({
          mode: s.mode,
          filename: s.filename,
          mimeType: s.mimeType,
          bytesReceived: 0,
          chunks: [],
        }));
        streamsRef.current = infos;
        const dest = data.destination as RecordingSourceDestination | undefined;
        destinationRef.current =
          dest?.provider && dest.sourceId
            ? {
                provider: dest.provider,
                sourceId: dest.sourceId,
                folderId: dest.folderId ?? "",
              }
            : null;
        setIsReceiving(true);
        setStreamProgress(infos.map((s) => ({ mode: s.mode, bytes: 0 })));
      } else if (data.type === "stream-chunk") {
        const idx: number = data.streamIndex;
        const buf: ArrayBuffer = data.data;
        const stream = streamsRef.current[idx];
        if (stream) {
          stream.chunks.push(buf);
          stream.bytesReceived += buf.byteLength;
          setStreamProgress((prev) => {
            const next = [...prev];
            if (next[idx]) {
              next[idx] = { ...next[idx], bytes: stream.bytesReceived };
            }
            return next;
          });
        }
      } else if (data.type === "stream-done") {
        // All data streamed — assemble and import, but keep tracking the popup
        // (it may still be open showing the "done" screen)
        setIsReceiving(false);
        await assembleAndImport();
        // Clear stream buffers but keep poll + popupWinRef alive
        streamsRef.current = [];
        setStreamProgress([]);
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [assembleAndImport, cleanupPopup]);

  const handleOpenRecorder = useCallback(async () => {
    if (enabledModes.size === 0) return;

    // If popup is still open, just focus it
    if (isPopupOpen && popupWinRef.current && !popupWinRef.current.closed) {
      popupWinRef.current.focus();
      return;
    }

    // Clean up any previous state
    cleanupPopup();

    // The Claude artifact has no camera or microphone: the recorder opens on the
    // live site, in the browser, keeps the takes there to be saved to this
    // computer, and the panel then asks for the saved files.
    if (isClaudeArtifact()) {
      openArtifactRecorder(Array.from(enabledModes));
      setAwaitingSavedTakes(true);
      toast.info(t("openedOnSite"), t("openedOnSiteBody"));
      return;
    }

    // Claim the window on the click itself. Awaiting the token first would spend
    // the user gesture and get the popup blocked.
    const win = openRecorderPopup();
    const url = await buildRecorderUrl(Array.from(enabledModes), pipelineId);

    if (win && !win.closed) {
      // `replace` so the blank placeholder doesn't become a history entry the
      // recorder's own back button could return to.
      win.location.replace(url);
      popupWinRef.current = win;
      setIsPopupOpen(true);
      win.focus();

      // Poll for window close — the only reliable cross-window detection method
      pollRef.current = window.setInterval(() => {
        if (popupWinRef.current && popupWinRef.current.closed) {
          handlePrematureClose();
        }
      }, 500);
      return;
    }

    // Popup blocked.
    toast.error(
      t("couldNotOpen"),
      t("popupBlocked"),
    );
  }, [enabledModes, isPopupOpen, cleanupPopup, handlePrematureClose, pipelineId, t]);

  useEffect(() => {
    return () => {
      cleanupPopup();
    };
  }, [cleanupPopup]);

  return (
    <div data-tour="media-record" className="space-y-2">
      <h4 className="text-11px font-medium text-text-secondary flex items-center gap-1.5 px-1">
        {t("record")}
      </h4>

      {/* Multi-select mode toggles */}
      <div className="grid grid-cols-2 gap-1.5">
        {MODES.map(({ mode, icon: Icon }) => {
          const active = enabledModes.has(mode);
          return (
            <button
              key={mode}
              onClick={() => toggleMode(mode)}
              disabled={isPopupOpen}
              className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border transition-all text-10px ${
                active
                  ? "bg-red-9/10 border-red-8/50 text-red-11"
                  : "bg-background-tertiary border-border text-text-muted hover:border-text-secondary hover:text-text-secondary"
              } ${isPopupOpen ? "opacity-50 cursor-not-allowed" : ""}`}
            >
              <div className={`w-3.5 h-3.5 rounded border flex items-center justify-center flex-shrink-0 transition-colors ${
                active ? "bg-red-9 border-red-8" : "border-current"
              }`}>
                {active && <Check size={9} className="text-gray-12" />}
              </div>
              <Icon size={13} />
              <span className="truncate">{t(`modes.${mode}`)}</span>
            </button>
          );
        })}
      </div>

      {/* Per-stream receive progress */}
      {isReceiving && streamProgress.length > 0 && (
        <div className="space-y-1 px-1">
          <p className="text-9px text-green-11 font-medium flex items-center gap-1">
            <Loader2 size={10} className="animate-spin" />
            {t("receiving")}
          </p>
          {streamProgress.map((sp, i) => (
            <div key={i} className="flex items-center gap-1.5 text-9px text-text-muted">
              <span>{MODE_ICONS[sp.mode]}</span>
              <span className="flex-1 truncate">{t(`modes.${sp.mode}`)}</span>
              <span className="font-mono text-text-secondary">
                {sp.bytes > 1048576
                  ? `${(sp.bytes / 1048576).toFixed(1)} MB`
                  : `${(sp.bytes / 1024).toFixed(0)} KB`}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Open Recorder button */}
      <button
        onClick={handleOpenRecorder}
        disabled={enabledModes.size === 0 || isImporting}
        className={`w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg transition-colors text-11px font-medium ${
          isImporting
            ? "bg-background-tertiary text-text-muted cursor-not-allowed"
            : isPopupOpen
              ? "bg-amber-9 hover:bg-amber-10 text-white"
              : "bg-red-9 hover:bg-red-10 disabled:bg-background-tertiary disabled:text-text-muted text-white"
        }`}
      >
        {isImporting ? (
          <>
            <Loader2 size={14} className="animate-spin" />
            {t("importing")}
          </>
        ) : isPopupOpen ? (
          <>
            <RotateCcw size={13} />
            {t("focusWindow")}
          </>
        ) : (
          <>
            <ExternalLink size={13} />
            {enabledModes.size > 0 ? t("openRecorderCount", { count: enabledModes.size }) : t("openRecorder")}
          </>
        )}
      </button>

      {isClaudeArtifact() && (
        <div data-artifact-add-take className="space-y-1 px-1">
          {awaitingSavedTakes && (
            <p className="text-9px text-text-muted">{t("artifactSteps")}</p>
          )}
          <input
            ref={takeInputRef}
            type="file"
            accept="audio/*,video/*"
            multiple
            className="hidden"
            onChange={(e) => {
              void addSavedTakes(e.target.files);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            onClick={() => takeInputRef.current?.click()}
            disabled={isImporting}
            className={`w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg border text-11px font-medium transition-colors disabled:opacity-50 ${
              awaitingSavedTakes
                ? "bg-primary text-white border-primary hover:opacity-90"
                : "border-border text-text-secondary hover:text-text-primary hover:border-primary/50"
            }`}
          >
            <Upload size={13} />
            {t("addRecording")}
          </button>
        </div>
      )}

      {lastTakes.length > 0 && (
        <div data-recording-takes className="space-y-1 px-1">
          <p className="text-9px text-text-muted">
            {!getEditorHost().storage.account ? t("inLibraryGuest") : t("inLibrary")}
          </p>
          {lastTakes.map((take) => (
            <div key={take.filename} className="flex items-center gap-1.5 text-9px">
              <span className="flex-1 truncate text-text-secondary">{take.filename}</span>
              <button
                type="button"
                onClick={() => void saveBlobToComputer(take.blob, take.filename, { ask: true })}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-border text-text-secondary hover:text-text-primary hover:border-primary/50"
                title={t("saveToComputer")}
              >
                <Download size={10} /> {t("save")}
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => setLastTakes([])}
            className="text-9px text-text-muted hover:text-text-primary"
          >
            {t("dismiss")}
          </button>
        </div>
      )}

      {enabledModes.size === 0 && (
        <p className="text-9px text-text-muted text-center px-2">
          {t("selectSource")}
        </p>
      )}

      {enabledModes.size > 1 && !isPopupOpen && (
        <p className="text-9px text-text-muted text-center px-2">
          {t("separateFiles")}
        </p>
      )}
    </div>
  );
};

export default MediaRecordPanel;
