import React from "react";
import { useTranslations } from "use-intl";
import {
  Copy,
  Layers,
  Trash2,
  Scissors,
  Music,
  Sparkles,
  Volume2,
  Film,
  Image,
} from "lucide-react";
import type { Clip, Track } from "@actioneditor/core";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { toast } from "../../stores/notification-store";
import { rippleDeleteClipsAllTracks, rippleRefusalText } from "../../services/ripple-range";
import { shortcutLabel } from "../../services/keyboard-shortcuts";
import { ClipMoveMenuItems } from "./ClipMoveMenu";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
  ContextMenuLabel,
} from "@actioneditor/ui";

interface ClipContextMenuProps {
  clip: Clip;
  track: Track;
  onClose?: () => void;
}

export const ClipContextMenu: React.FC<ClipContextMenuProps> = ({
  clip,
  track,
  onClose,
}) => {
  const t = useTranslations("timeline.clipContextMenu");
  const {
    copyClips,
    duplicateClip,
    removeClip,
    rippleDeleteClip,
    splitClip,
    separateAudio,
    getMediaItem,
    copyEffects,
    pasteEffects,
    copiedEffects,
  } = useProjectStore();
  const { playheadPosition } = useTimelineStore();
  const allTracks = useProjectStore((s) => s.project.timeline.tracks);

  const isPlayheadOnClip =
    playheadPosition >= clip.startTime &&
    playheadPosition <= clip.startTime + clip.duration;

  const mediaItem = getMediaItem(clip.mediaId);
  const isVideo = track.type === "video";
  const isAudio = track.type === "audio";
  const isImage = track.type === "image";
  const isVideoWithAudio =
    isVideo &&
    mediaItem?.type === "video" &&
    mediaItem?.metadata?.channels &&
    mediaItem.metadata.channels > 0;

  const hasEffects = clip.effects && clip.effects.length > 0;
  const hasCopiedEffects = copiedEffects && copiedEffects.length > 0;

  const handleCopy = () => {
    copyClips([clip.id]);
    onClose?.();
  };

  const handleDuplicate = async () => {
    await duplicateClip(clip.id);
    onClose?.();
  };

  const handleDelete = async () => {
    await removeClip(clip.id);
    onClose?.();
  };

  const handleRippleDelete = async () => {
    await rippleDeleteClip(clip.id);
    onClose?.();
  };

  // The time this clip covers comes out of EVERY track: the voice, the music,
  // the captions and the markers after it all move left with the picture.
  const handleRippleDeleteAllTracks = async () => {
    const result = await rippleDeleteClipsAllTracks([clip.id]);
    if (result && !result.success) {
      toast.error(t("couldNotRippleDelete"), rippleRefusalText(result));
    }
    onClose?.();
  };

  const handleSplit = async () => {
    if (isPlayheadOnClip) {
      await splitClip(clip.id, playheadPosition);
    }
    onClose?.();
  };

  const handleSeparateAudio = async () => {
    await separateAudio(clip.id);
    onClose?.();
  };

  const handleCopyEffects = () => {
    copyEffects(clip.id);
    onClose?.();
  };

  const handlePasteEffects = async () => {
    await pasteEffects(clip.id);
    onClose?.();
  };

  const getClipTypeLabel = () => {
    if (isVideo) return t("videoClip");
    if (isAudio) return t("audioClip");
    if (isImage) return t("imageClip");
    return t("clip");
  };

  const getClipTypeIcon = () => {
    if (isVideo) return <Film className="mr-2 h-3 w-3 text-primary" />;
    if (isAudio) return <Volume2 className="mr-2 h-3 w-3 text-accent-11" />;
    if (isImage) return <Image className="mr-2 h-3 w-3 text-purple-11" />;
    return null;
  };

  return (
    <ContextMenuContent className="min-w-ui-220">
      <ContextMenuLabel className="flex items-center text-10px text-text-muted">
        {getClipTypeIcon()}
        {getClipTypeLabel()}
      </ContextMenuLabel>
      <ContextMenuSeparator />

      <ContextMenuItem onClick={handleCopy}>
        <Copy className="mr-2 h-4 w-4" />
        {t("copyClip")}
        <ContextMenuShortcut>{shortcutLabel("editing.copy")}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onClick={handleDuplicate}>
        <Layers className="mr-2 h-4 w-4" />
        {t("duplicateToNewTrack")}
        <ContextMenuShortcut>{shortcutLabel("editing.duplicate")}</ContextMenuShortcut>
      </ContextMenuItem>

      <ContextMenuSeparator />

      <ContextMenuItem onClick={handleSplit} disabled={!isPlayheadOnClip}>
        <Scissors className="mr-2 h-4 w-4" />
        {t("splitAtPlayhead")}
        <ContextMenuShortcut>{shortcutLabel("editing.split")}</ContextMenuShortcut>
      </ContextMenuItem>

      {(isVideo || isImage) && (
        <>
          <ContextMenuSeparator />
          <ContextMenuSub>
            <ContextMenuSubTrigger>
              <Sparkles className="mr-2 h-4 w-4" />
              {t("effects")}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem onClick={handleCopyEffects} disabled={!hasEffects}>
                {t("copyEffects")}
              </ContextMenuItem>
              <ContextMenuItem onClick={handlePasteEffects} disabled={!hasCopiedEffects}>
                {t("pasteEffects")}
              </ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
        </>
      )}

      {isVideoWithAudio && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onClick={handleSeparateAudio}>
            <Music className="mr-2 h-4 w-4" />
            {t("separateAudio")}
          </ContextMenuItem>
        </>
      )}

      {isAudio && (
        <>
          <ContextMenuSeparator />
          <ContextMenuSub>
            <ContextMenuSubTrigger>
              <Volume2 className="mr-2 h-4 w-4" />
              {t("audio")}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem onClick={handleCopyEffects} disabled={!hasEffects}>
                {t("copyAudioEffects")}
              </ContextMenuItem>
              <ContextMenuItem onClick={handlePasteEffects} disabled={!hasCopiedEffects}>
                {t("pasteAudioEffects")}
              </ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
        </>
      )}

      {!track.locked && (
        <ClipMoveMenuItems
          clipId={clip.id}
          name={mediaItem?.name ?? getClipTypeLabel()}
          startTime={clip.startTime}
          tracks={allTracks.filter(
            (other) => other.id !== track.id && other.type === track.type && !other.locked,
          )}
        />
      )}

      <ContextMenuSeparator />
      <ContextMenuItem onClick={handleRippleDelete} className="text-red-11">
        <Trash2 className="mr-2 h-4 w-4" />
        {t("rippleDelete")}
        <ContextMenuShortcut>{shortcutLabel("editing.rippleDelete")}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem
        onClick={handleRippleDeleteAllTracks}
        className="text-red-11"
      >
        <Trash2 className="mr-2 h-4 w-4" />
        {t("rippleDeleteAllTracks")}
        <ContextMenuShortcut>{shortcutLabel("editing.rippleDeleteAllTracks")}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onClick={handleDelete} className="text-red-11">
        <Trash2 className="mr-2 h-4 w-4" />
        {t("delete")}
        <ContextMenuShortcut>{shortcutLabel("editing.delete")}</ContextMenuShortcut>
      </ContextMenuItem>
    </ContextMenuContent>
  );
};
