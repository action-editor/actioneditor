import React, { useCallback, useEffect, useState } from "react";
import { useProjectStore } from "../../stores/project-store";
import { toast } from "../../stores/notification-store";
import { useTranslations } from "use-intl";

interface AudioFadeSectionProps {
  clipId: string;
}

/**
 * Fade in / fade out for a clip's sound.
 *
 * The audio engine has always applied `clip.fade` in the preview and the
 * export, but nothing in the editor could set it: only the MCP's
 * editor_set_audio could. Both now call the store's setClipAudioFade, so the
 * edit is one undo step whichever way it is made.
 */
export const AudioFadeSection: React.FC<AudioFadeSectionProps> = ({
  clipId,
}) => {
  const t = useTranslations("inspector.audioFadeSection");
  const clip = useProjectStore((state) =>
    state.project.timeline.tracks
      .flatMap((t) => t.clips)
      .find((c) => c.id === clipId),
  );
  const setClipAudioFade = useProjectStore((state) => state.setClipAudioFade);

  const savedIn = clip?.fade?.fadeIn ?? 0;
  const savedOut = clip?.fade?.fadeOut ?? 0;
  const [fadeIn, setFadeIn] = useState(String(savedIn));
  const [fadeOut, setFadeOut] = useState(String(savedOut));

  // Follow the clip: undo, an MCP edit or selecting another clip changes it.
  useEffect(() => setFadeIn(String(savedIn)), [savedIn, clipId]);
  useEffect(() => setFadeOut(String(savedOut)), [savedOut, clipId]);

  const commit = useCallback(
    async (side: "fadeIn" | "fadeOut", raw: string) => {
      const saved = side === "fadeIn" ? savedIn : savedOut;
      const reset = side === "fadeIn" ? setFadeIn : setFadeOut;
      const value = Number.parseFloat(raw);
      if (!Number.isFinite(value) || value < 0) {
        reset(String(saved));
        return;
      }
      if (Math.abs(value - saved) < 1e-6) return;
      const result = await setClipAudioFade(clipId, { [side]: value });
      if (!result.success) {
        reset(String(saved));
        toast.error(
          t("setFailed"),
          result.error?.message ?? t("trackLocked"),
        );
      }
    },
    [clipId, savedIn, savedOut, setClipAudioFade, t],
  );

  if (!clip) return null;
  const max = Math.max(0, clip.duration);

  const field = (
    label: string,
    side: "fadeIn" | "fadeOut",
    value: string,
    setValue: (v: string) => void,
  ) => (
    <div className="flex-1">
      <label
        htmlFor={`audio-${side}-${clipId}`}
        className="text-9px text-text-muted"
      >
        {label}
      </label>
      <input
        id={`audio-${side}-${clipId}`}
        type="number"
        step="0.1"
        min="0"
        max={max}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={(e) => void commit(side, e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
        className="w-full px-2 py-1 text-10px bg-background-tertiary border border-border rounded"
      />
    </div>
  );

  return (
    <div className="flex gap-2 pb-3 mb-3 border-b border-border">
      {field(t("fadeIn"), "fadeIn", fadeIn, setFadeIn)}
      {field(t("fadeOut"), "fadeOut", fadeOut, setFadeOut)}
    </div>
  );
};
