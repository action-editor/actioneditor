/**
 * PhotoEditorSection.tsx — the surface that makes photo editing reachable.
 *
 * `PhotoLayersSection` and `RetouchingSection` were built, exported, and mounted
 * nowhere; retouching also had no canvas, so there was no way to say *where* to
 * heal. This section supplies both halves: it opens the selected image clip as a
 * layer stack, draws the composite so a click lands on a pixel, and puts the
 * result back on the clip.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image as ImageIcon, Layers as LayersIcon, Wand2 } from "lucide-react";
import { useTranslations } from "use-intl";
import type {
  AdjustmentType,
  CloneSource,
  PhotoBlendMode,
  RetouchingTool,
} from "@actioneditor/core";
import { getPhotoEngine, getRetouchingEngine } from "@actioneditor/core";
import { LabeledSlider as Slider } from "@actioneditor/ui";
import { useProjectStore } from "../../stores/project-store";
import { PhotoLayersSection } from "./PhotoLayersSection";
import { RetouchingSection } from "./RetouchingSection";

/**
 * The adjustments that render, in the order a person reaches for them.
 * Labels live in inspectorSections.photoEditorSection.adjustments.<type>.
 */
const ADJUSTMENTS: Array<{
  type: AdjustmentType;
  min: number;
  max: number;
  neutral: number;
}> = [
  { type: "exposure", min: -2, max: 2, neutral: 0 },
  { type: "brightness", min: -1, max: 1, neutral: 0 },
  { type: "contrast", min: 0, max: 2, neutral: 1 },
  { type: "saturation", min: 0, max: 2, neutral: 1 },
  { type: "temperature", min: -1, max: 1, neutral: 0 },
  { type: "highlights", min: -1, max: 1, neutral: 0 },
  { type: "shadows", min: -1, max: 1, neutral: 0 },
  { type: "vibrance", min: -1, max: 1, neutral: 0 },
];

export const PhotoEditorSection: React.FC<{
  clipId: string;
  mediaId: string;
}> = ({ clipId, mediaId }) => {
  const t = useTranslations("inspectorSections.photoEditorSection");
  const photoProjects = useProjectStore((s) => s.photoProjects);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [tool, setTool] = useState<RetouchingTool>("spotHeal");
  const [brush, setBrush] = useState(() => getRetouchingEngine().getBrushConfig());
  const [cloneSource, setCloneSource] = useState<CloneSource | null>(null);

  const photo = useMemo(
    () =>
      Array.from(photoProjects.values()).find((p) => p.sourceMediaId === mediaId) ??
      null,
    [photoProjects, mediaId],
  );
  const selectedLayer =
    photo && photo.selectedLayerIndex >= 0
      ? (photo.layers[photo.selectedLayerIndex] ?? null)
      : null;

  // Draw the composite, which is also what makes clicks meaningful: the canvas
  // is the only place a retouch coordinate can come from.
  useEffect(() => {
    if (!photo) return;
    let cancelled = false;
    void (async () => {
      try {
        const composite = await getPhotoEngine().renderComposite(photo);
        const canvas = canvasRef.current;
        if (cancelled || !canvas) {
          composite.close();
          return;
        }
        canvas.width = photo.width;
        canvas.height = photo.height;
        canvas.getContext("2d")?.drawImage(composite, 0, 0);
        composite.close();
      } catch (err) {
        console.warn("[photo] Could not draw the composite", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [photo]);

  const open = useCallback(async () => {
    setBusy("open");
    try {
      const opened = await useProjectStore.getState().editMediaAsPhoto(mediaId);
      setStatus(
        opened
          ? null
          : t("notLoaded"),
      );
    } finally {
      setBusy(null);
    }
  }, [mediaId, t]);

  /** Canvas click: set the clone source, or retouch at that pixel. */
  const onCanvasClick = useCallback(
    async (event: React.MouseEvent<HTMLCanvasElement>) => {
      if (!photo || !selectedLayer) return;
      const canvas = event.currentTarget;
      const rect = canvas.getBoundingClientRect();
      const x = Math.round(
        ((event.clientX - rect.left) / rect.width) * canvas.width,
      );
      const y = Math.round(
        ((event.clientY - rect.top) / rect.height) * canvas.height,
      );

      if (tool === "cloneStamp" && (event.altKey || !cloneSource)) {
        getRetouchingEngine().setCloneSource(x, y, selectedLayer.id);
        setCloneSource(getRetouchingEngine().getCloneSource());
        setStatus(t("cloneSourceSet"));
        return;
      }

      setBusy("retouch");
      try {
        const result = await useProjectStore
          .getState()
          .applyPhotoRetouch(photo.id, selectedLayer.id, tool, { x, y });
        setStatus(
          result
            ? null
            : selectedLayer.locked
              ? t("layerLocked")
              : t("retouchFailed"),
        );
      } finally {
        setBusy(null);
      }
    },
    [photo, selectedLayer, tool, cloneSource, t],
  );

  const setAdjustment = useCallback(
    (type: AdjustmentType, value: number) => {
      if (!photo || !selectedLayer) return;
      const store = useProjectStore.getState();
      const existing = selectedLayer.adjustments.find((a) => a.type === type);
      if (existing) {
        store.updatePhotoAdjustment(photo.id, selectedLayer.id, existing.id, {
          value,
        });
      } else {
        store.addPhotoAdjustment(photo.id, selectedLayer.id, type, { value });
      }
    },
    [photo, selectedLayer],
  );

  /** Render the composite into the library and point this clip at it. */
  const applyToClip = useCallback(async () => {
    if (!photo) return;
    setBusy("apply");
    try {
      const store = useProjectStore.getState();
      const item = await store.exportPhotoToMediaLibrary(photo.id);
      if (!item) {
        setStatus(t("compositeFailed"));
        return;
      }
      const swapped = store.swapClipMedia(clipId, item.id);
      setStatus(
        swapped
          ? t("clipUpdated")
          : t("renderedAs", { name: item.name }),
      );
    } finally {
      setBusy(null);
    }
  }, [photo, clipId, t]);

  if (!photo) {
    return (
      <div className="space-y-2">
        <p className="text-10px text-text-muted">
          {t("intro")}
        </p>
        <button
          onClick={open}
          disabled={!!busy}
          className="w-full flex items-center justify-center gap-1.5 py-2 text-10px bg-primary text-primary-foreground rounded hover:bg-primary/90 transition-colors disabled:opacity-50"
        >
          <LayersIcon size={12} />
          {busy === "open" ? t("opening") : t("editAsLayers")}
        </button>
        {status && <p className="text-9px text-text-muted">{status}</p>}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <canvas
          ref={canvasRef}
          onClick={onCanvasClick}
          className="w-full rounded border border-border bg-background-tertiary cursor-crosshair"
        />
        <p className="text-9px text-text-muted">
          {selectedLayer
            ? tool === "cloneStamp"
              ? t("cloneHint")
              : t("clickHint")
            : t("selectLayer")}
        </p>
      </div>

      <PhotoLayersSection
        layers={photo.layers}
        selectedLayerIndex={photo.selectedLayerIndex}
        onSelectLayer={(layerId) =>
          useProjectStore.getState().selectPhotoLayer(photo.id, layerId)
        }
        onToggleVisibility={(layerId) =>
          useProjectStore.getState().setPhotoLayerVisibility(photo.id, layerId)
        }
        onToggleLock={(layerId) => {
          const layer = photo.layers.find((l) => l.id === layerId);
          useProjectStore
            .getState()
            .setPhotoLayerLocked(photo.id, layerId, !layer?.locked);
        }}
        onSetOpacity={(layerId, opacity) =>
          useProjectStore
            .getState()
            .setPhotoLayerOpacity(photo.id, layerId, opacity)
        }
        onSetBlendMode={(layerId, blendMode: PhotoBlendMode) =>
          useProjectStore
            .getState()
            .setPhotoLayerBlendMode(photo.id, layerId, blendMode)
        }
        onReorderLayers={(from, to) =>
          useProjectStore.getState().reorderPhotoLayers(photo.id, from, to)
        }
        onAddLayer={() => useProjectStore.getState().addPhotoLayer(photo.id)}
        onDeleteLayer={(layerId) =>
          useProjectStore.getState().removePhotoLayer(photo.id, layerId)
        }
        onDuplicateLayer={(layerId) =>
          useProjectStore.getState().duplicatePhotoLayer(photo.id, layerId)
        }
      />

      {selectedLayer && (
        <div className="space-y-3 pt-3 border-t border-border">
          <span className="text-10px text-text-secondary font-medium">
            {t("adjustmentsTitle")}
          </span>
          {ADJUSTMENTS.map(({ type, min, max, neutral }) => {
            const current = selectedLayer.adjustments.find(
              (a) => a.type === type,
            );
            const value =
              typeof current?.params?.value === "number"
                ? (current.params.value as number)
                : neutral;
            return (
              <Slider
                key={type}
                label={t(`adjustments.${type}` as never)}
                value={value}
                onChange={(next) => setAdjustment(type, next)}
                min={min}
                max={max}
                step={0.01}
              />
            );
          })}
        </div>
      )}

      <div className="pt-3 border-t border-border">
        <RetouchingSection
          activeTool={tool}
          brushConfig={brush}
          cloneSource={cloneSource}
          onToolChange={setTool}
          onBrushSizeChange={(size) => {
            getRetouchingEngine().setBrushConfig({ size });
            setBrush(getRetouchingEngine().getBrushConfig());
          }}
          onBrushHardnessChange={(hardness) => {
            getRetouchingEngine().setBrushConfig({ hardness });
            setBrush(getRetouchingEngine().getBrushConfig());
          }}
          onBrushOpacityChange={(opacity) => {
            getRetouchingEngine().setBrushConfig({ opacity });
            setBrush(getRetouchingEngine().getBrushConfig());
          }}
          onBrushFlowChange={(flow) => {
            getRetouchingEngine().setBrushConfig({ flow });
            setBrush(getRetouchingEngine().getBrushConfig());
          }}
          onClearCloneSource={() => {
            getRetouchingEngine().clearCloneSource();
            setCloneSource(null);
          }}
        />
      </div>

      <div className="flex gap-2 pt-3 border-t border-border">
        <button
          onClick={async () => {
            setBusy("flatten");
            try {
              await useProjectStore.getState().flattenPhotoProject(photo.id);
            } finally {
              setBusy(null);
            }
          }}
          disabled={!!busy || photo.layers.length < 2}
          className="flex-1 flex items-center justify-center gap-1 py-1.5 text-9px text-text-secondary hover:text-text-primary bg-background-tertiary rounded transition-colors disabled:opacity-50"
        >
          <Wand2 size={10} />
          {busy === "flatten" ? t("flattening") : t("flatten")}
        </button>
        <button
          onClick={applyToClip}
          disabled={!!busy}
          className="flex-1 flex items-center justify-center gap-1 py-1.5 text-9px text-primary-foreground bg-primary rounded hover:bg-primary/90 transition-colors disabled:opacity-50"
        >
          <ImageIcon size={10} />
          {busy === "apply" ? t("rendering") : t("applyToClip")}
        </button>
      </div>
      {status && <p className="text-9px text-text-muted">{status}</p>}
    </div>
  );
};

export default PhotoEditorSection;
