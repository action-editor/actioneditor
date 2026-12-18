import React, { useEffect, useId, useRef } from "react";
import { openArtifactRecorder } from "@/lib/editor/session";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import {
  Monitor,
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  Camera,
  Circle,
  Settings,
  AlertCircle,
  ExternalLink,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { useRecorderStore } from "../stores/recorder-store";
import {
  ScreenRecorderService,
  type VideoResolution,
  type FrameRate,
  type WebcamResolution,
} from "../services/screen-recorder";
import { RecordingCountdown } from "./RecordingCountdown";
import { RecordingControls } from "./RecordingControls";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@actioneditor/ui";

interface ScreenRecorderProps {
  isOpen: boolean;
  onClose: () => void;
  onRecordingComplete: (screenBlob: Blob, webcamBlob?: Blob) => void;
}

/** Label and description are pipelineSources.screenRecorder.resolutions.<value>. */
const RESOLUTION_OPTIONS: { value: VideoResolution }[] = [
  { value: "720p" },
  { value: "1080p" },
  { value: "1440p" },
  { value: "4k" },
];

const FRAMERATE_OPTIONS: { value: FrameRate; label: string }[] = [
  { value: 30, label: "30 fps" },
  { value: 60, label: "60 fps" },
];

const WEBCAM_RESOLUTION_OPTIONS: { value: WebcamResolution; label: string }[] =
  [
    { value: "480p", label: "480p" },
    { value: "720p", label: "720p" },
    { value: "1080p", label: "1080p" },
  ];

export const ScreenRecorder: React.FC<ScreenRecorderProps> = ({
  isOpen,
  onClose,
  onRecordingComplete,
}) => {
  const t = useTranslations("pipelineSources.screenRecorder");
  const fieldId = useId();
  const {
    status,
    options,
    webcamStream,
    error,
    setVideoOption,
    setAudioOption,
    setWebcamOption,
    requestPermissions,
    startRecording,
    stopRecording,
    cancelRecording,
    pauseRecording,
    resumeRecording,
    reset,
  } = useRecorderStore();

  const webcamVideoRef = useRef<HTMLVideoElement>(null);
  const isSupported = ScreenRecorderService.isSupported();
  const features = ScreenRecorderService.getSupportedFeatures();

  useEffect(() => {
    if (webcamVideoRef.current && webcamStream) {
      webcamVideoRef.current.srcObject = webcamStream;
    }
  }, [webcamStream]);

  useEffect(() => {
    if (!isOpen) {
      if (status === "idle" || status === "error") {
        reset();
      }
    }
  }, [isOpen, status, reset]);

  const handleStartRecording = async () => {
    const hasPermissions = await requestPermissions();
    if (hasPermissions) {
      await startRecording();
    }
  };

  const handleStopRecording = async () => {
    const result = await stopRecording();
    if (result) {
      onRecordingComplete(result.screenBlob, result.webcamBlob);
      onClose();
    }
  };

  const handleCancel = () => {
    cancelRecording();
    onClose();
  };

  if (!isOpen) return null;

  if (status === "countdown") {
    return <RecordingCountdown />;
  }

  if (status === "recording" || status === "paused") {
    return (
      <RecordingControls
        onStop={handleStopRecording}
        onPause={pauseRecording}
        onResume={resumeRecording}
        onCancel={handleCancel}
      />
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && handleCancel()}>
      <DialogContent className="max-w-2xl p-0 gap-0 bg-background-secondary border-border overflow-hidden">
        <DialogHeader className="p-4 border-b border-border bg-background-tertiary space-y-0">
          <div className="flex items-center gap-3">
            <Circle size={20} className="text-error fill-error animate-pulse" />
            <DialogTitle className="text-4 font-bold text-text-primary">
              {t("title")}
            </DialogTitle>
          </div>
        </DialogHeader>

        <div className="p-6 space-y-6">
          {!isSupported && (
            <div className="flex items-start gap-3 p-4 bg-error/10 border border-error/30 rounded-lg">
              <AlertCircle
                size={20}
                className="text-error flex-shrink-0 mt-0.5"
              />
              <div>
                <p className="text-2 font-medium text-error">
                  {t("notSupported")}
                </p>
                <p className="text-1 text-text-muted mt-1">
                  {t("notSupportedBody")}
                </p>
              </div>
            </div>
          )}

          {error && (
            <div className="flex items-start gap-3 p-4 bg-error/10 border border-error/30 rounded-lg">
              <AlertCircle
                size={20}
                className="text-error flex-shrink-0 mt-0.5"
              />
              <div>
                <p className="text-2 font-medium text-error">
                  {t("recordingError")}
                </p>
                <p className="text-1 text-text-muted mt-1">{error}</p>
              </div>
            </div>
          )}

          {error && /permission|disallowed/i.test(error) && (() => { try { return window.self !== window.top; } catch { return true; } })() && (
            <div className="flex items-start gap-3 p-4 bg-yellow-9/10 border border-yellow-8/30 rounded-lg">
              <ExternalLink size={20} className="text-yellow-11 flex-shrink-0 mt-0.5" />
              <div>
                <p className="text-2 font-medium text-yellow-11">
                  {t("embedBlocked")}
                </p>
                <p className="text-1 text-text-muted mt-1">
                  {t("embedBlockedBody")}
                </p>
                <button
                  onClick={() => {
                    // The Claude artifact cannot hold the recorder page: it opens on the live site.
                    if (isClaudeArtifact()) {
                      openArtifactRecorder(["screen"]);
                      return;
                    }
                    const url = `/recorder?modes=screen`;
                    const w = 700, h = 550;
                    const left = Math.round((screen.availWidth - w) / 2);
                    const top = Math.round((screen.availHeight - h) / 2);
                    const popup = window.open(url, "media-recorder", `width=${w},height=${h},left=${left},top=${top},menubar=no,toolbar=no`);
                    if (!popup) return;

                    // Use postMessage instead of BroadcastChannel (partitioned in iframes)
                    const chunks: ArrayBuffer[] = [];
                    let mimeType = "video/webm";
                    const handler = (evt: MessageEvent) => {
                      // Only the recorder this opened, on this origin.
                      if (evt.source !== popup || evt.origin !== window.location.origin) return;
                      const d = evt.data;
                      if (!d || typeof d.type !== "string") return;
                      if (d.type === "stream-init" && d.streams?.[0]) {
                        mimeType = d.streams[0].mimeType || mimeType;
                      } else if (d.type === "stream-chunk") {
                        chunks.push(d.data);
                      } else if (d.type === "stream-done") {
                        window.removeEventListener("message", handler);
                        if (chunks.length > 0) {
                          const blob = new Blob(chunks, { type: mimeType });
                          onRecordingComplete(blob);
                        }
                        onClose();
                      } else if (d.type === "recorder-closed") {
                        window.removeEventListener("message", handler);
                      }
                    };
                    window.addEventListener("message", handler);
                  }}
                  className="mt-2 flex items-center gap-2 px-4 py-2 bg-yellow-9 hover:bg-yellow-10 text-white text-1 font-medium rounded-lg transition-colors"
                >
                  <ExternalLink size={14} />
                  {t("openRecorder")}
                </button>
              </div>
            </div>
          )}

          <div className="space-y-4">
            <div className="flex items-center gap-2 text-2 font-medium text-text-primary">
              <Monitor size={16} />
              <span>{t("videoSettings")}</span>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label htmlFor={`${fieldId}-resolution`} className="block text-1 text-text-muted mb-2">
                  {t("resolution")}
                </label>
                <Select
                  value={options.video.resolution}
                  onValueChange={(v) => setVideoOption("resolution", v as VideoResolution)}
                  disabled={!isSupported}
                >
                  <SelectTrigger id={`${fieldId}-resolution`} className="w-full bg-background-tertiary border-border text-text-primary">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-background-secondary border-border">
                    {RESOLUTION_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {t(`resolutions.${opt.value}.label`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-10px text-text-muted mt-1">
                  {RESOLUTION_OPTIONS.some((o) => o.value === options.video.resolution)
                    ? t(`resolutions.${options.video.resolution}.desc`)
                    : null}
                </p>
              </div>

              <div>
                <label htmlFor={`${fieldId}-frame-rate`} className="block text-1 text-text-muted mb-2">
                  {t("frameRate")}
                </label>
                <Select
                  value={String(options.video.frameRate)}
                  onValueChange={(v) => setVideoOption("frameRate", parseInt(v) as FrameRate)}
                  disabled={!isSupported}
                >
                  <SelectTrigger id={`${fieldId}-frame-rate`} className="w-full bg-background-tertiary border-border text-text-primary">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-background-secondary border-border">
                    {FRAMERATE_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={String(opt.value)}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>

          <div className="space-y-4">
            <div className="flex items-center gap-2 text-2 font-medium text-text-primary">
              <Settings size={16} />
              <span>{t("audioSettings")}</span>
            </div>

            <div className="flex gap-4">
              <button
                onClick={() =>
                  setAudioOption("systemAudio", !options.audio.systemAudio)
                }
                disabled={!isSupported || !features.systemAudio}
                className={`flex-1 flex items-center justify-center gap-2 p-3 rounded-lg border transition-all ${
                  options.audio.systemAudio
                    ? "bg-primary/10 border-primary text-primary"
                    : "bg-background-tertiary border-border text-text-secondary hover:border-text-muted"
                } ${(!isSupported || !features.systemAudio) && "opacity-50 cursor-not-allowed"}`}
              >
                {options.audio.systemAudio ? (
                  <Volume2 size={18} />
                ) : (
                  <VolumeX size={18} />
                )}
                <span className="text-2">{t("systemAudio")}</span>
              </button>

              <button
                onClick={() =>
                  setAudioOption("microphone", !options.audio.microphone)
                }
                disabled={!isSupported}
                className={`flex-1 flex items-center justify-center gap-2 p-3 rounded-lg border transition-all ${
                  options.audio.microphone
                    ? "bg-primary/10 border-primary text-primary"
                    : "bg-background-tertiary border-border text-text-secondary hover:border-text-muted"
                } ${!isSupported && "opacity-50 cursor-not-allowed"}`}
              >
                {options.audio.microphone ? (
                  <Mic size={18} />
                ) : (
                  <MicOff size={18} />
                )}
                <span className="text-2">{t("microphone")}</span>
              </button>
            </div>

            {!features.systemAudio && (
              <p className="text-10px text-text-muted">
                {t("systemAudioOnly")}
              </p>
            )}
          </div>

          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-2 font-medium text-text-primary">
                <Camera size={16} />
                <span>{t("webcamRecording")}</span>
              </div>
              <button
                onClick={() =>
                  setWebcamOption("enabled", !options.webcam.enabled)
                }
                disabled={!isSupported || !features.webcam}
                className={`relative w-12 h-6 rounded-full transition-colors ${
                  options.webcam.enabled
                    ? "bg-primary"
                    : "bg-background-tertiary"
                } ${(!isSupported || !features.webcam) && "opacity-50 cursor-not-allowed"}`}
              >
                <div
                  className={`absolute top-1 w-4 h-4 bg-gray-1 rounded-full transition-transform ${
                    options.webcam.enabled ? "translate-x-7" : "translate-x-1"
                  }`}
                />
              </button>
            </div>

            {options.webcam.enabled && (
              <div className="flex gap-4">
                <div className="flex-1">
                  <label htmlFor={`${fieldId}-webcam-resolution`} className="block text-1 text-text-muted mb-2">
                    {t("webcamResolution")}
                  </label>
                  <Select
                    value={options.webcam.resolution}
                    onValueChange={(v) => setWebcamOption("resolution", v as WebcamResolution)}
                  >
                    <SelectTrigger id={`${fieldId}-webcam-resolution`} className="w-full bg-background-tertiary border-border text-text-primary">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-background-secondary border-border">
                      {WEBCAM_RESOLUTION_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {webcamStream && (
                  <div className="w-32 h-24 bg-background-tertiary rounded-lg overflow-hidden border border-border">
                    <video
                      ref={webcamVideoRef}
                      autoPlay
                      muted
                      playsInline
                      className="w-full h-full object-cover"
                    />
                  </div>
                )}
              </div>
            )}

            <p className="text-10px text-text-muted">
              {t("webcamSeparate")}
            </p>
          </div>
        </div>

        <div className="flex items-center justify-between p-4 border-t border-border bg-background-tertiary">
          <p className="text-1 text-text-muted">
            {t("countdownNote")}
          </p>

          <div className="flex gap-3">
            <button
              onClick={handleCancel}
              className="px-4 py-2 text-2 text-text-secondary hover:text-text-primary transition-colors"
            >
              {t("cancel")}
            </button>
            <button
              onClick={handleStartRecording}
              disabled={!isSupported || status === "requesting"}
              className="flex items-center gap-2 px-6 py-2 bg-red-9 hover:bg-red-10 text-white font-bold rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {status === "requesting" ? (
                <>
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>{t("requestingAccess")}</span>
                </>
              ) : (
                <>
                  <Circle size={14} className="fill-current" />
                  <span>{t("startRecording")}</span>
                </>
              )}
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
