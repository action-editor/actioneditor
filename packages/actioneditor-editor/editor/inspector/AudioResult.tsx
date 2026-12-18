import React from "react";
import { useTranslations } from "use-intl";
import { Play, Pause, Plus, Download, FolderPlus, Volume2, Subtitles } from "lucide-react";

interface AudioResultProps {
  generatedAudio: Blob;
  voiceName: string;
  isPlaying: boolean;
  isGenerating: boolean;
  onTogglePlayback: () => void;
  onSaveToMedia: () => void;
  onAddToTimeline: () => void;
  onDownload: () => void;
}

export const AudioResult: React.FC<AudioResultProps> = ({
  generatedAudio,
  voiceName,
  isPlaying,
  isGenerating,
  onTogglePlayback,
  onSaveToMedia,
  onAddToTimeline,
  onDownload,
}) => {
  const t = useTranslations("inspector.audioResult");
  return (
    <div className="p-3 bg-background-tertiary rounded-lg border border-border space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-full bg-primary/20 flex items-center justify-center">
            <Volume2 size={14} className="text-primary" />
          </div>
          <div>
            <p className="text-10px font-medium text-text-primary">
              {t("voiceName", { name: voiceName })}
            </p>
            <p className="text-9px text-text-muted">
              {(generatedAudio.size / 1024).toFixed(1)} KB
            </p>
          </div>
        </div>
        <button
          onClick={onTogglePlayback}
          aria-label={isPlaying ? t("pause") : t("play")}
          className="w-8 h-8 rounded-full bg-primary flex items-center justify-center text-primary-foreground hover:opacity-90 transition-opacity"
        >
          {isPlaying ? (
            <Pause size={14} />
          ) : (
            <Play size={14} className="ml-0.5" />
          )}
        </button>
      </div>

      <div className="flex gap-2">
        <button
          onClick={onSaveToMedia}
          disabled={isGenerating}
          className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 bg-primary text-primary-foreground rounded-lg text-10px font-medium hover:opacity-90 transition-opacity disabled:opacity-50"
        >
          <FolderPlus size={12} />
          {t("saveToMedia")}
        </button>
        <button
          onClick={onAddToTimeline}
          disabled={isGenerating}
          className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 bg-background-secondary border border-border rounded-lg text-10px text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors disabled:opacity-50"
          title={t("addWithCaptionsTitle")}
        >
          <Subtitles size={12} />
          {t("addWithCaptions")}
        </button>
        <button
          onClick={onDownload}
          className="px-3 py-2 bg-background-secondary border border-border rounded-lg text-10px text-text-secondary hover:text-text-primary transition-colors"
          title={t("download")}
        >
          <Download size={12} />
        </button>
      </div>
    </div>
  );
};
