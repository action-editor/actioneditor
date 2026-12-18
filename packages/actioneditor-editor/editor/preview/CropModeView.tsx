import { useTranslations } from "use-intl";
import React, { useState, useRef, useEffect } from "react";
import { Check, X, Maximize2 } from "lucide-react";
import type { Clip } from "@actioneditor/core";

interface CropModeViewProps {
  clip: Clip;
  videoSrc: string;
  mediaType: "video" | "image";
  currentTime: number;
  canvasWidth: number;
  canvasHeight: number;
  onCropChange: (crop: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => void;
  onComplete: () => void;
  onCancel: () => void;
}

type DragHandle =
  | "nw"
  | "ne"
  | "sw"
  | "se"
  | "n"
  | "s"
  | "e"
  | "w"
  | "center"
  | null;

const ASPECT_RATIOS = [
  { label: "Free", value: null },
  { label: "9:16", value: 9 / 16 },
  { label: "16:9", value: 16 / 9 },
  { label: "1:1", value: 1 },
  { label: "4:3", value: 4 / 3 },
  { label: "3:4", value: 3 / 4 },
];

export const CropModeView: React.FC<CropModeViewProps> = ({
  clip,
  videoSrc,
  mediaType,
  currentTime,
  canvasWidth,
  canvasHeight,
  onCropChange,
  onComplete,
  onCancel,
}) => {
  const t = useTranslations("editorMisc.cropMode");
  const containerRef = useRef<HTMLDivElement>(null);
  const videoDisplayRef = useRef<HTMLVideoElement>(null);
  const imageDisplayRef = useRef<HTMLImageElement>(null);
  const initialCrop = clip.transform.crop || {
    x: 0,
    y: 0,
    width: 1,
    height: 1,
  };

  const [crop, setCrop] = useState(initialCrop);
  const [isDragging, setIsDragging] = useState(false);
  const [dragHandle, setDragHandle] = useState<DragHandle>(null);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [cropStart, setCropStart] = useState(initialCrop);
  const [lockedAspect, setLockedAspect] = useState<number | null>(null);
  const [videoSize, setVideoSize] = useState({ width: 0, height: 0 });
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    setIsLoading(true);

    if (mediaType === "image") {
      const image = imageDisplayRef.current;
      if (!image) return;

      const handleLoad = () => {
        if (image.naturalWidth > 0 && image.naturalHeight > 0) {
          setVideoSize({
            width: image.naturalWidth,
            height: image.naturalHeight,
          });
          setIsLoading(false);
        }
      };

      const handleError = () => {
        console.error("[CropModeView] Image load error");
        setIsLoading(false);
      };

      image.addEventListener("load", handleLoad);
      image.addEventListener("error", handleError);
      image.src = videoSrc;

      return () => {
        image.removeEventListener("load", handleLoad);
        image.removeEventListener("error", handleError);
      };
    } else {
      const video = videoDisplayRef.current;
      if (!video) return;

      const handleLoadedMetadata = () => {
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          setVideoSize({
            width: video.videoWidth,
            height: video.videoHeight,
          });
          setIsLoading(false);
        }
      };

      const handleError = () => {
        console.error("[CropModeView] Video load error");
        setIsLoading(false);
      };

      video.addEventListener("loadedmetadata", handleLoadedMetadata);
      video.addEventListener("error", handleError);
      video.src = videoSrc;
      video.currentTime = currentTime;

      return () => {
        video.removeEventListener("loadedmetadata", handleLoadedMetadata);
        video.removeEventListener("error", handleError);
      };
    }
  }, [videoSrc, currentTime, mediaType]);

  // The crop box and its handles followed mouse events only, so a finger could
  // not crop. They follow pointer events now and are `touch-action: none`: a
  // press with the main button (a finger or a pen counts) by the first pointer
  // drags, a second finger is ignored, and a press the browser takes away ends
  // the drag as a release does.
  const dragPointerRef = useRef<number | null>(null);

  const handlePointerDown = (e: React.PointerEvent, handle: DragHandle) => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.stopPropagation();
    dragPointerRef.current = e.pointerId;
    setIsDragging(true);
    setDragHandle(handle);
    setDragStart({ x: e.clientX, y: e.clientY });
    setCropStart(crop);
  };

  // The press's mouse event, as before: no text selection, and no further.
  const stopMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleMouseMove = (e: PointerEvent) => {
    if (e.pointerId !== dragPointerRef.current) return;
    if (!isDragging || !dragHandle || !containerRef.current) return;

    const deltaX = (e.clientX - dragStart.x) / (videoSize.width * scale);
    const deltaY = (e.clientY - dragStart.y) / (videoSize.height * scale);

    let newCrop = { ...cropStart };

    if (dragHandle === "center") {
      newCrop.x = Math.max(
        0,
        Math.min(1 - cropStart.width, cropStart.x + deltaX),
      );
      newCrop.y = Math.max(
        0,
        Math.min(1 - cropStart.height, cropStart.y + deltaY),
      );
    } else if (dragHandle === "nw") {
      const minDeltaX = -cropStart.x;
      const maxDeltaX = cropStart.width - 0.05;
      const minDeltaY = -cropStart.y;
      const maxDeltaY = cropStart.height - 0.05;
      const clampedDeltaX = Math.max(minDeltaX, Math.min(deltaX, maxDeltaX));
      const clampedDeltaY = Math.max(minDeltaY, Math.min(deltaY, maxDeltaY));

      if (lockedAspect) {
        const avgDelta = (clampedDeltaX + clampedDeltaY) / 2;
        newCrop.x = cropStart.x + avgDelta;
        newCrop.y = cropStart.y + avgDelta;
        newCrop.width = cropStart.width - avgDelta;
        newCrop.height = cropStart.height - avgDelta;
      } else {
        newCrop.x = cropStart.x + clampedDeltaX;
        newCrop.y = cropStart.y + clampedDeltaY;
        newCrop.width = cropStart.width - clampedDeltaX;
        newCrop.height = cropStart.height - clampedDeltaY;
      }
    } else if (dragHandle === "ne") {
      const minDeltaY = -cropStart.y;
      const maxDeltaY = cropStart.height - 0.05;
      const clampedDeltaY = Math.max(minDeltaY, Math.min(deltaY, maxDeltaY));

      if (lockedAspect) {
        const avgDelta = (-deltaX + clampedDeltaY) / 2;
        newCrop.y = cropStart.y + avgDelta;
        newCrop.width = cropStart.width - avgDelta;
        newCrop.height = cropStart.height - avgDelta;
      } else {
        newCrop.y = cropStart.y + clampedDeltaY;
        newCrop.width = Math.min(1 - cropStart.x, cropStart.width + deltaX);
        newCrop.height = cropStart.height - clampedDeltaY;
      }
    } else if (dragHandle === "sw") {
      const minDeltaX = -cropStart.x;
      const maxDeltaX = cropStart.width - 0.05;
      const clampedDeltaX = Math.max(minDeltaX, Math.min(deltaX, maxDeltaX));

      if (lockedAspect) {
        const avgDelta = (clampedDeltaX - deltaY) / 2;
        newCrop.x = cropStart.x + avgDelta;
        newCrop.width = cropStart.width - avgDelta;
        newCrop.height = cropStart.height - avgDelta;
      } else {
        newCrop.x = cropStart.x + clampedDeltaX;
        newCrop.width = cropStart.width - clampedDeltaX;
        newCrop.height = Math.min(1 - cropStart.y, cropStart.height + deltaY);
      }
    } else if (dragHandle === "se") {
      if (lockedAspect) {
        const avgDelta = (deltaX + deltaY) / 2;
        newCrop.width = Math.min(
          1 - cropStart.x,
          Math.max(0.1, cropStart.width + avgDelta),
        );
        newCrop.height = Math.min(
          1 - cropStart.y,
          Math.max(0.1, cropStart.height + avgDelta),
        );
      } else {
        newCrop.width = Math.min(
          1 - cropStart.x,
          Math.max(0.1, cropStart.width + deltaX),
        );
        newCrop.height = Math.min(
          1 - cropStart.y,
          Math.max(0.1, cropStart.height + deltaY),
        );
      }
    } else if (dragHandle === "n") {
      const minDelta = -cropStart.y;
      const maxDelta = cropStart.height - 0.05;
      const clampedDelta = Math.max(minDelta, Math.min(deltaY, maxDelta));
      newCrop.y = cropStart.y + clampedDelta;
      newCrop.height = cropStart.height - clampedDelta;
    } else if (dragHandle === "s") {
      newCrop.height = Math.min(
        1 - cropStart.y,
        Math.max(0.1, cropStart.height + deltaY),
      );
    } else if (dragHandle === "w") {
      const minDelta = -cropStart.x;
      const maxDelta = cropStart.width - 0.05;
      const clampedDelta = Math.max(minDelta, Math.min(deltaX, maxDelta));
      newCrop.x = cropStart.x + clampedDelta;
      newCrop.width = cropStart.width - clampedDelta;
    } else if (dragHandle === "e") {
      newCrop.width = Math.min(
        1 - cropStart.x,
        Math.max(0.1, cropStart.width + deltaX),
      );
    }

    newCrop.width = Math.max(0.05, Math.min(1, newCrop.width));
    newCrop.height = Math.max(0.05, Math.min(1, newCrop.height));
    newCrop.x = Math.max(0, Math.min(1 - newCrop.width, newCrop.x));
    newCrop.y = Math.max(0, Math.min(1 - newCrop.height, newCrop.y));

    setCrop(newCrop);
  };

  const displaySize =
    videoSize.width > 0 && canvasWidth > 0 && canvasHeight > 0
      ? (() => {
          const videoAspect = videoSize.width / videoSize.height;
          const canvasAspect = canvasWidth / canvasHeight;

          let width: number;
          let height: number;

          if (videoAspect > canvasAspect) {
            width = canvasWidth;
            height = canvasWidth / videoAspect;
          } else {
            height = canvasHeight;
            width = canvasHeight * videoAspect;
          }

          return { width, height };
        })()
      : { width: canvasWidth, height: canvasHeight };

  const scale = videoSize.width > 0 ? displaySize.width / videoSize.width : 1;

  const cropPixels =
    videoSize.width > 0
      ? {
          x: crop.x * videoSize.width * scale,
          y: crop.y * videoSize.height * scale,
          width: crop.width * videoSize.width * scale,
          height: crop.height * videoSize.height * scale,
        }
      : { x: 0, y: 0, width: 0, height: 0 };

  const handleMouseUp = (e: PointerEvent) => {
    if (e.pointerId !== dragPointerRef.current) return;
    dragPointerRef.current = null;
    if (isDragging && dragHandle) {
      onCropChange(crop);
    }
    setIsDragging(false);
    setDragHandle(null);
  };

  // Registered with the same dependencies as when this followed the mouse, so
  // a release commits what it did before; Apply commits the crop on screen.
  useEffect(() => {
    if (isDragging) {
      window.addEventListener("pointermove", handleMouseMove);
      window.addEventListener("pointerup", handleMouseUp);
      window.addEventListener("pointercancel", handleMouseUp);
      return () => {
        window.removeEventListener("pointermove", handleMouseMove);
        window.removeEventListener("pointerup", handleMouseUp);
        window.removeEventListener("pointercancel", handleMouseUp);
      };
    }
  }, [
    isDragging,
    dragHandle,
    dragStart,
    cropStart,
    lockedAspect,
    videoSize,
    scale,
  ]);

  const handleAspectRatio = (ratio: number | null) => {
    setLockedAspect(ratio);
    if (ratio) {
      const currentAspect = crop.width / crop.height;
      let newCrop;
      if (currentAspect > ratio) {
        const newWidth = crop.height * ratio;
        newCrop = {
          ...crop,
          x: crop.x + (crop.width - newWidth) / 2,
          width: newWidth,
        };
      } else {
        const newHeight = crop.width / ratio;
        newCrop = {
          ...crop,
          y: crop.y + (crop.height - newHeight) / 2,
          height: newHeight,
        };
      }
      setCrop(newCrop);
      onCropChange(newCrop);
    }
  };

  const handleReset = () => {
    const resetCrop = { x: 0, y: 0, width: 1, height: 1 };
    setCrop(resetCrop);
    setLockedAspect(null);
    onCropChange(resetCrop);
  };

  return (
    <div className="absolute inset-0 z-10 bg-background-secondary flex flex-col">
      {/* Top toolbar */}
      <div className="flex items-center justify-between p-3 bg-background border-b border-border">
        <div className="flex items-center gap-3">
          <span className="text-1 font-medium text-text-primary">
            {t("title")}
          </span>
          <div className="flex items-center gap-1">
            {ASPECT_RATIOS.map((ratio) => (
              <button
                key={ratio.label}
                onClick={() => handleAspectRatio(ratio.value)}
                disabled={isLoading}
                className={`px-2.5 py-1 text-1 rounded transition-colors ${
                  lockedAspect === ratio.value
                    ? "bg-primary text-primary-foreground font-medium"
                    : "bg-background-tertiary text-text-secondary hover:bg-background-secondary"
                }`}
              >
                {ratio.value === null ? t("free") : ratio.label}
              </button>
            ))}
          </div>
          <button
            onClick={handleReset}
            disabled={isLoading}
            className="p-1 text-text-muted hover:bg-background-secondary rounded transition-colors"
            title={t("reset")}
          >
            <Maximize2 size={14} />
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={onCancel}
            className="px-3 py-1.5 text-1 bg-background-tertiary hover:bg-background-secondary text-text-primary rounded transition-colors flex items-center gap-1.5"
          >
            <X size={14} />
            {t("cancel")}
          </button>
          <button
            onClick={() => {
              onCropChange(crop);
              onComplete();
            }}
            disabled={isLoading}
            className="px-3 py-1.5 text-1 bg-primary hover:bg-primary/90 text-gray-12 font-medium rounded transition-colors flex items-center gap-1.5"
          >
            <Check size={14} />
            {t("apply")}
          </button>
        </div>
      </div>

      {/* Video container */}
      <div className="flex-1 flex items-center justify-center p-4 overflow-hidden relative">
        {isLoading && (
          <div className="absolute inset-0 flex items-center justify-center bg-background-secondary">
            <div className="text-text-muted text-2">{t("loading")}</div>
          </div>
        )}

        <div
          ref={containerRef}
          className="relative"
          style={{
            width: displaySize.width,
            height: displaySize.height,
            opacity: isLoading ? 0 : 1,
          }}
        >
          {mediaType === "image" ? (
            <img
              ref={imageDisplayRef}
              className="w-full h-full"
              style={{ objectFit: "contain" }}
              alt={t("previewAlt")}
            />
          ) : (
            <video
              ref={videoDisplayRef}
              className="w-full h-full"
              style={{ objectFit: "contain" }}
              muted
              playsInline
              preload="metadata"
            />
          )}

          {!isLoading && videoSize.width > 0 && (
            <>
              {/* Dark overlay outside crop area */}
              <svg
                className="absolute inset-0 pointer-events-none"
                width={displaySize.width}
                height={displaySize.height}
              >
                <defs>
                  <mask id="crop-mask">
                    <rect
                      x="0"
                      y="0"
                      width={displaySize.width}
                      height={displaySize.height}
                      fill="white"
                    />
                    <rect
                      x={cropPixels.x}
                      y={cropPixels.y}
                      width={cropPixels.width}
                      height={cropPixels.height}
                      fill="black"
                    />
                  </mask>
                </defs>
                <rect
                  x="0"
                  y="0"
                  width={displaySize.width}
                  height={displaySize.height}
                  fill="black"
                  opacity="0.6"
                  mask="url(#crop-mask)"
                />
              </svg>

              {/* Crop box */}
              {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer drag of the crop box on the preview canvas; the keyboard sets the crop with the crop toolbar's aspect-ratio and Reset buttons */}
              <div
                className="absolute border-2 border-white pointer-events-auto cursor-move touch-none"
                style={{
                  left: cropPixels.x,
                  top: cropPixels.y,
                  width: cropPixels.width,
                  height: cropPixels.height,
                }}
                onPointerDown={(e) => handlePointerDown(e, "center")}
                onMouseDown={stopMouseDown}
              >
                {/* Rule of thirds grid */}
                <svg
                  className="absolute inset-0 pointer-events-none"
                  width="100%"
                  height="100%"
                >
                  <line
                    x1="33.33%"
                    y1="0"
                    x2="33.33%"
                    y2="100%"
                    stroke="white"
                    strokeWidth="1"
                    opacity="0.5"
                  />
                  <line
                    x1="66.66%"
                    y1="0"
                    x2="66.66%"
                    y2="100%"
                    stroke="white"
                    strokeWidth="1"
                    opacity="0.5"
                  />
                  <line
                    x1="0"
                    y1="33.33%"
                    x2="100%"
                    y2="33.33%"
                    stroke="white"
                    strokeWidth="1"
                    opacity="0.5"
                  />
                  <line
                    x1="0"
                    y1="66.66%"
                    x2="100%"
                    y2="66.66%"
                    stroke="white"
                    strokeWidth="1"
                    opacity="0.5"
                  />
                </svg>

                {/* Corner handles. Under a finger each takes a press 8px
                    further out than it is drawn. */}
                {["nw", "ne", "sw", "se"].map((handle) => (
                  // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer drag of a crop corner handle; the keyboard sets the crop with the crop toolbar's aspect-ratio and Reset buttons
                  <div
                    key={handle}
                    className="absolute w-4 h-4 bg-gray-1 border-2 border-gray-8 rounded-sm cursor-nwse-resize pointer-events-auto touch-none hover:bg-primary transition-colors"
                    style={{
                      top: handle.includes("n") ? -8 : undefined,
                      bottom: handle.includes("s") ? -8 : undefined,
                      left: handle.includes("w") ? -8 : undefined,
                      right: handle.includes("e") ? -8 : undefined,
                    }}
                    onPointerDown={(e) =>
                      handlePointerDown(e, handle as DragHandle)
                    }
                    onMouseDown={stopMouseDown}
                  >
                    <span
                      className="absolute -inset-2 hidden pointer-coarse:block"
                      aria-hidden="true"
                    />
                  </div>
                ))}

                {/* Edge handles */}
                {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer drag of a crop edge handle; the keyboard sets the crop with the crop toolbar's aspect-ratio and Reset buttons */}
                <div
                  className="absolute w-16 h-4 bg-gray-1 border-2 border-gray-8 rounded-sm cursor-ns-resize pointer-events-auto touch-none hover:bg-primary transition-colors -top-2 left-1/2 -translate-x-1/2"
                  onPointerDown={(e) => handlePointerDown(e, "n")}
                  onMouseDown={stopMouseDown}
                >
                  <span
                    className="absolute -inset-y-2 inset-x-0 hidden pointer-coarse:block"
                    aria-hidden="true"
                  />
                </div>
                {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer drag of a crop edge handle; the keyboard sets the crop with the crop toolbar's aspect-ratio and Reset buttons */}
                <div
                  className="absolute w-16 h-4 bg-gray-1 border-2 border-gray-8 rounded-sm cursor-ns-resize pointer-events-auto touch-none hover:bg-primary transition-colors -bottom-2 left-1/2 -translate-x-1/2"
                  onPointerDown={(e) => handlePointerDown(e, "s")}
                  onMouseDown={stopMouseDown}
                >
                  <span
                    className="absolute -inset-y-2 inset-x-0 hidden pointer-coarse:block"
                    aria-hidden="true"
                  />
                </div>
                {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer drag of a crop edge handle; the keyboard sets the crop with the crop toolbar's aspect-ratio and Reset buttons */}
                <div
                  className="absolute w-4 h-16 bg-gray-1 border-2 border-gray-8 rounded-sm cursor-ew-resize pointer-events-auto touch-none hover:bg-primary transition-colors -left-2 top-1/2 -translate-y-1/2"
                  onPointerDown={(e) => handlePointerDown(e, "w")}
                  onMouseDown={stopMouseDown}
                >
                  <span
                    className="absolute -inset-x-2 inset-y-0 hidden pointer-coarse:block"
                    aria-hidden="true"
                  />
                </div>
                {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer drag of a crop edge handle; the keyboard sets the crop with the crop toolbar's aspect-ratio and Reset buttons */}
                <div
                  className="absolute w-4 h-16 bg-gray-1 border-2 border-gray-8 rounded-sm cursor-ew-resize pointer-events-auto touch-none hover:bg-primary transition-colors -right-2 top-1/2 -translate-y-1/2"
                  onPointerDown={(e) => handlePointerDown(e, "e")}
                  onMouseDown={stopMouseDown}
                >
                  <span
                    className="absolute -inset-x-2 inset-y-0 hidden pointer-coarse:block"
                    aria-hidden="true"
                  />
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
