import { useTranslations } from "use-intl";
import React, { useMemo } from "react";
import { useEngineStore } from "../../stores/engine-store";
import { useProjectStore } from "../../stores/project-store";

interface LottieSectionProps {
  clipId: string;
}

/** Seconds the Bodymovin document itself runs for, when the JSON is at hand. */
function nativeDuration(
  json: { fr?: number; ip?: number; op?: number } | undefined,
): number | null {
  if (!json?.fr || !json.op) return null;
  return (json.op - (json.ip ?? 0)) / json.fr;
}

/**
 * Playback controls for a Lottie clip.
 *
 * Placement, timing and opacity are the ordinary graphics-clip controls above;
 * what is specific here is the relationship between the animation's own length
 * and the clip's — a 2-second animation on a 10-second clip either repeats or
 * sits on its last frame, and that is the one thing worth being explicit about.
 */
export const LottieSection: React.FC<LottieSectionProps> = ({ clipId }) => {
  const t = useTranslations("inspector.lottieSection");
  const getGraphicsEngine = useEngineStore((state) => state.getGraphicsEngine);
  const updateLottieClip = useProjectStore((state) => state.updateLottieClip);
  const modifiedAt = useProjectStore((state) => state.project.modifiedAt);

  const clip = useMemo(
    // biome-ignore lint/correctness/useExhaustiveDependencies: the engine is a
    // singleton; modifiedAt is the signal that its contents changed.
    () => getGraphicsEngine()?.getLottieClip(clipId),
    [clipId, getGraphicsEngine, modifiedAt],
  );

  if (!clip) return null;

  const authored = nativeDuration(
    clip.animationJson as { fr?: number; ip?: number; op?: number } | undefined,
  );
  const effective = authored ? authored / (clip.playbackRate || 1) : null;
  const source =
    clip.url ?? (clip.mediaId ? t("sourceMediaLibrary") : t("sourceEmbeddedJson"));

  return (
    <div className="space-y-3">
      <label className="flex items-center justify-between gap-2">
        <span className="text-10px text-text-secondary">{t("loop")}</span>
        <input
          type="checkbox"
          checked={clip.loop}
          onChange={(event) =>
            updateLottieClip(clipId, { loop: event.target.checked })
          }
          className="accent-primary"
        />
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-10px text-text-secondary">{t("speed")}</span>
        <div className="flex items-center gap-1">
          <input
            type="number"
            min={0.1}
            max={10}
            step={0.1}
            value={Number(clip.playbackRate.toFixed(2))}
            onChange={(event) =>
              updateLottieClip(clipId, {
                playbackRate: Math.min(
                  10,
                  Math.max(0.1, Number.parseFloat(event.target.value) || 1),
                ),
              })
            }
            className="w-16 px-2 py-1 text-10px font-mono text-text-primary bg-background-tertiary border border-border rounded text-right outline-none focus:border-primary"
          />
          <span className="text-10px text-text-muted w-4">×</span>
        </div>
      </label>

      {effective !== null && (
        <div className="space-y-1">
          <p className="text-9px text-text-muted">
            {t("playsThrough", { seconds: effective.toFixed(2) })}{" "}
            {clip.duration > effective + 0.01
              ? clip.loop
                ? t("longerRepeats")
                : t("longerHolds")
              : clip.duration < effective - 0.01
                ? t("shorterCut")
                : t("matches")}
          </p>
          <button
            type="button"
            onClick={() => updateLottieClip(clipId, { duration: effective })}
            className="px-2 py-1 text-10px rounded border border-border bg-background-tertiary hover:border-primary transition-colors"
          >
            {t("fitClip")}
          </button>
        </div>
      )}

      <p className="text-9px text-text-muted truncate" title={source}>
        {t("source", { source })}
      </p>
    </div>
  );
};
