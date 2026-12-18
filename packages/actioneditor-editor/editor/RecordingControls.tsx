import React from "react";
import { Square, Pause, Play, X, Minimize2 } from "lucide-react";
import { useTranslations } from "use-intl";
import { useRecorderStore } from "../stores/recorder-store";
import { formatDuration } from "../services/screen-recorder";

interface RecordingControlsProps {
  onStop: () => void;
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
}

export const RecordingControls: React.FC<RecordingControlsProps> = ({
  onStop,
  onPause,
  onResume,
  onCancel,
}) => {
  const t = useTranslations("pipelineSources.recordingControls");
  const {
    status,
    duration,
    isControlsMinimized,
    minimizeControls,
    expandControls,
  } = useRecorderStore();

  const isPaused = status === "paused";

  if (isControlsMinimized) {
    return (
      <button
        onClick={expandControls}
        className="fixed bottom-6 right-6 z-(--layer-recording) flex items-center gap-2 px-4 py-2 bg-red-9 rounded-full shadow-2xl hover:bg-red-10 transition-all group"
      >
        <div className="w-3 h-3 bg-gray-1 rounded-full animate-pulse" />
        <span className="text-2 font-bold text-white">
          {formatDuration(duration)}
        </span>
      </button>
    );
  }

  return (
    <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-(--layer-recording)">
      <div className="flex items-center gap-4 px-6 py-4 bg-background-secondary/95 backdrop-blur-xl border border-border rounded-2xl shadow-2xl">
        <div className="flex items-center gap-3">
          <div
            className={`w-3 h-3 rounded-full ${
              isPaused ? "bg-warning" : "bg-error animate-pulse"
            }`}
          />
          <span className="text-4 font-mono font-bold text-text-primary min-w-ui-80">
            {formatDuration(duration)}
          </span>
        </div>

        <div className="w-px h-8 bg-border" />

        <div className="flex items-center gap-2">
          {isPaused ? (
            <button
              onClick={onResume}
              className="p-3 bg-primary hover:bg-primary-hover rounded-xl transition-colors"
              title={t("resume")}
            >
              <Play size={20} className="text-white" />
            </button>
          ) : (
            <button
              onClick={onPause}
              className="p-3 bg-warning/20 hover:bg-warning/30 rounded-xl transition-colors"
              title={t("pause")}
            >
              <Pause size={20} className="text-warning" />
            </button>
          )}

          <button
            onClick={onStop}
            className="p-3 bg-red-9 hover:bg-red-10 rounded-xl transition-colors"
            title={t("stop")}
          >
            <Square size={20} className="text-white fill-white" />
          </button>

          <button
            onClick={onCancel}
            className="p-3 bg-background-tertiary hover:bg-background-elevated rounded-xl transition-colors"
            title={t("cancel")}
          >
            <X size={20} className="text-text-muted" />
          </button>
        </div>

        <div className="w-px h-8 bg-border" />

        <button
          onClick={minimizeControls}
          className="p-2 text-text-muted hover:text-text-primary rounded-lg hover:bg-background-tertiary transition-colors"
          title={t("minimize")}
        >
          <Minimize2 size={16} />
        </button>
      </div>
    </div>
  );
};
