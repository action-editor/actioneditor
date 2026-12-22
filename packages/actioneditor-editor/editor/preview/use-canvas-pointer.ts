/**
 * Pointer input on the preview canvas, called by Preview.tsx: a click selects what is
 * drawn under it, and a drag moves or resizes the selected clip.
 */
import type React from "react";
import {
  useCallback,
  type RefObject,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { CanvasEdit } from "../../bridges/motion-path-bridge";
import {
  type TextClip,
  type ShapeClip,
  type SVGClip,
  type StickerClip,
  type Subtitle,
  type Track,
  type Transform,
  sceneEngine,
  isImageTrackType,
  type CanvasFit,
  drawnMediaBox,
  type Keyframe,
  type MediaItem,
  type ProjectSettings,
  type Clip,
} from "@actioneditor/core";
import {
  GRAPHIC_BASE_PX,
  graphicHitBox,
  isFrameSizedGraphic,
  pointInHitBox,
  textHitBox,
} from "./hit-boxes";
import type {
  HandlePosition,
  InteractionMode,
  ClipTransform,
  GraphicClipUnion,
} from "./types";
import { getAnimatedTransform } from "./canvas-renderers";
import type { SelectionItem } from "../../stores/ui-store";

/** A move or resize writes to the store at most this often (ms): about 30 times a second. */
export const STORE_UPDATE_THROTTLE_MS = 32;

export interface CanvasClickDeps {
  allShapeClips: GraphicClipUnion[];
  allSubtitles: Subtitle[];
  allTextClips: TextClip[];
  canvasFitForClip: (
    clipId: string,
    transform: { fitMode?: string } | undefined,
  ) => CanvasFit;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  clearSelection: () => void;
  cropMode: boolean;
  interactionMode: InteractionMode;
  isPlaying: boolean;
  maskDrawMode: boolean;
  mediaItems: MediaItem[];
  motionPathMode: boolean;
  overlayRef: RefObject<HTMLDivElement | null>;
  playheadPosition: number;
  selectItem: (
    item: SelectionItem,
    addToSelection?: boolean,
    options?: { focusInspector?: boolean },
  ) => void;
  settings: ProjectSettings;
  timelineTracks: Track[];
}

/**
 * Canvas click-to-select: hit-test all visible clips at the playhead.
 * Also a tap on the selected clip's box (SelectionOverlay), which sits over
 * the canvas and passes the release point here.
 */
export function useCanvasClick({
  allShapeClips,
  allSubtitles,
  allTextClips,
  canvasFitForClip,
  canvasRef,
  clearSelection,
  cropMode,
  interactionMode,
  isPlaying,
  maskDrawMode,
  mediaItems,
  motionPathMode,
  overlayRef,
  playheadPosition,
  selectItem,
  settings,
  timelineTracks,
}: CanvasClickDeps) {
  return useCallback(
    (e: { clientX: number; clientY: number }) => {
      if (isPlaying || cropMode || motionPathMode || maskDrawMode) return;
      if (interactionMode !== "none") return;

      const canvas = canvasRef.current;
      const overlay = overlayRef.current;
      if (!canvas || !overlay) return;

      const canvasRect = canvas.getBoundingClientRect();
      const canvasWidth = settings.width;
      const canvasHeight = settings.height;

      // Compute display scaling (canvas CSS size vs logical canvas size)
      const canvasAspect = canvasWidth / canvasHeight;
      const elementAspect = canvasRect.width / canvasRect.height;
      let actualWidth: number;
      let actualHeight: number;
      let letterboxOffsetX = 0;
      let letterboxOffsetY = 0;

      if (elementAspect > canvasAspect) {
        actualHeight = canvasRect.height;
        actualWidth = actualHeight * canvasAspect;
        letterboxOffsetX = (canvasRect.width - actualWidth) / 2;
      } else {
        actualWidth = canvasRect.width;
        actualHeight = actualWidth / canvasAspect;
        letterboxOffsetY = (canvasRect.height - actualHeight) / 2;
      }

      const displayScale = actualWidth / canvasWidth;

      // Convert click position to normalized canvas coordinates (0–1)
      const clickCanvasX =
        (e.clientX - canvasRect.left - letterboxOffsetX) / actualWidth;
      const clickCanvasY =
        (e.clientY - canvasRect.top - letterboxOffsetY) / actualHeight;

      // Ignore clicks outside the actual canvas area
      if (
        clickCanvasX < 0 ||
        clickCanvasX > 1 ||
        clickCanvasY < 0 ||
        clickCanvasY > 1
      )
        return;

      const time = playheadPosition;

      // Helper: check if a point is inside a clip's bounding box
      // posX/posY are the clip's center in normalized coords (0–1)
      // scaleX/scaleY are relative to canvas dimensions
      const hitTest = (
        posX: number,
        posY: number,
        scaleX: number,
        scaleY: number,
      ): boolean => {
        const halfW = (Math.abs(scaleX) * canvasWidth) / 2 / canvasWidth;
        const halfH = (Math.abs(scaleY) * canvasHeight) / 2 / canvasHeight;
        return (
          clickCanvasX >= posX - halfW &&
          clickCanvasX <= posX + halfW &&
          clickCanvasY >= posY - halfH &&
          clickCanvasY <= posY + halfH
        );
      };

      // Check text clips (rendered on top of shapes/video)
      for (let i = allTextClips.length - 1; i >= 0; i--) {
        const tc = allTextClips[i];
        if (time < tc.startTime || time >= tc.startTime + tc.duration) continue;
        // The title where and as large as it is drawn now, the box its
        // selection handles sit on. Tested as the whole canvas at scale 1, a
        // title took every click, whatever was under the pointer.
        const box = textHitBox(
          tc.text ?? "",
          tc.style,
          getAnimatedTransform(
            tc.transform as ClipTransform,
            tc.keyframes,
            Math.min(Math.max(time - tc.startTime, 0), tc.duration),
          ),
          { width: canvasWidth, height: canvasHeight },
        );
        if (pointInHitBox(box, clickCanvasX, clickCanvasY)) {
          selectItem({ type: "text-clip", id: tc.id, trackId: tc.trackId });
          return;
        }
      }

      // Check shape/SVG clips
      for (let i = allShapeClips.length - 1; i >= 0; i--) {
        const sc = allShapeClips[i] as {
          id: string;
          type?: string;
          startTime: number;
          duration: number;
          trackId: string;
          transform: { position: { x: number; y: number }; scale: { x: number; y: number } };
          keyframes?: Keyframe[];
        };
        if (time < sc.startTime || time >= sc.startTime + sc.duration) continue;
        // As for a title: a graphic is 200 px scaled, not the canvas scaled;
        // a Lottie or clip-kind clip is a share of the canvas.
        const box = graphicHitBox(
          getAnimatedTransform(
            sc.transform as ClipTransform,
            sc.keyframes,
            Math.min(Math.max(time - sc.startTime, 0), sc.duration),
          ),
          { width: canvasWidth, height: canvasHeight },
          isFrameSizedGraphic(sc),
        );
        if (pointInHitBox(box, clickCanvasX, clickCanvasY)) {
          selectItem({ type: "shape-clip", id: sc.id, trackId: sc.trackId });
          return;
        }
      }

      // Everything a 3D object can sit in front of: media, then captions.
      const selectBeneath = () => {
      // Check video/image clips (rendered below text/shapes in z-order)
      const videoTracks = timelineTracks.filter(
        (t) => (t.type === "video" || isImageTrackType(t.type)) && !t.hidden,
      );
      // Check in reverse track order (higher tracks render on top)
      for (let ti = videoTracks.length - 1; ti >= 0; ti--) {
        const track = videoTracks[ti];
        for (const clip of track.clips) {
          if (time < clip.startTime || time >= clip.startTime + clip.duration)
            continue;
          const transform = clip.transform || {
            position: { x: 0, y: 0 },
            scale: { x: 1, y: 1 },
          };
          // The picture as it is drawn (fitted, in its fit box, cropped), the
          // same box the selection handles sit on: a click beside a boxed or
          // contained picture is not a click on it.
          const media = mediaItems.find((m) => m.id === clip.mediaId);
          const drawn = drawnMediaBox(
            transform,
            media?.metadata
              ? { width: media.metadata.width, height: media.metadata.height }
              : null,
            { width: canvasWidth, height: canvasHeight },
            canvasFitForClip(clip.id, transform),
          );
          if (
            hitTest(
              drawn.cx / canvasWidth,
              drawn.cy / canvasHeight,
              drawn.width / canvasWidth,
              drawn.height / canvasHeight,
            )
          ) {
            selectItem({
              type: "clip",
              id: clip.id,
              trackId: track.id,
            });
            return;
          }
        }
      }

      // Check subtitles (rendered in bottom/center/top region of canvas)
      const activeSubtitles = allSubtitles.filter(
        (sub) => time >= sub.startTime && time < sub.endTime,
      );
      if (activeSubtitles.length > 0) {
        // Subtitles occupy roughly the bottom 30% of the canvas (or top/center depending on position)
        for (const sub of activeSubtitles) {
          const subPosition = sub.style?.position || "bottom";
          let hitRegion = false;
          if (subPosition === "bottom" && clickCanvasY >= 0.7) {
            hitRegion = true;
          } else if (subPosition === "top" && clickCanvasY <= 0.3) {
            hitRegion = true;
          } else if (
            subPosition === "center" &&
            clickCanvasY >= 0.3 &&
            clickCanvasY <= 0.7
          ) {
            hitRegion = true;
          }
          // Also check if click is in horizontal center (subtitles are centered)
          if (hitRegion && clickCanvasX >= 0.1 && clickCanvasX <= 0.9) {
            selectItem({ type: "subtitle", id: sub.id });
            return;
          }
        }
      }

      // No clip hit — clear selection
      clearSelection();
      };

      // A 3D object, where its own surface is drawn: selected as the timeline
      // selects it (a plain clip; it is placed in metres from the Inspector).
      // Asked only while a scene is on screen, since the answer needs the
      // renderer and so comes a moment later.
      if (sceneEngine.getActiveScenes({ tracks: timelineTracks }, time).length > 0) {
        void import("./scene3d-preview")
          .then(({ pickSceneObjectAt }) =>
            pickSceneObjectAt(
              { tracks: timelineTracks },
              time,
              clickCanvasX * canvasWidth,
              clickCanvasY * canvasHeight,
              canvasWidth,
              canvasHeight,
            ),
          )
          .then((hit) => {
            if (hit) selectItem({ type: "clip", id: hit.id, trackId: hit.trackId });
            else selectBeneath();
          })
          .catch(() => selectBeneath());
        return;
      }
      selectBeneath();
    },
    [
      isPlaying,
      cropMode,
      motionPathMode,
      interactionMode,
      settings.width,
      settings.height,
      playheadPosition,
      allTextClips,
      allShapeClips,
      allSubtitles,
      timelineTracks,
      mediaItems,
      canvasFitForClip,
      selectItem,
      clearSelection,
      // Refs and state setters are the same every render: listed for the lint, they never re-run this.
      canvasRef,
      overlayRef,
    ],
  );
}

export interface CanvasPointerMoveDeps {
  activeHandle: HandlePosition | null;
  activeShapeClip: { id: string; transform: Transform } | null;
  activeTextClip: TextClip | null;
  applyCanvasMoveSnap: (
    cxNorm: number,
    cyNorm: number,
    opts: { excludeId: string | null; altKey: boolean },
  ) => { cx: number; cy: number; guideXs: number[]; guideYs: number[] };
  clipAtPlayhead: Clip | null;
  clipBounds: {
    x: number;
    y: number;
    width: number;
    height: number;
    centerX: number;
    centerY: number;
    displayScale: number;
    baseWidth: number;
    baseHeight: number;
    frameHeight: number;
  } | null;
  interactionMode: InteractionMode;
  interactionPointerIdRef: RefObject<number | null>;
  interactionStartRef: RefObject<{
    x: number;
    y: number;
    transform: { x: number; y: number; scaleX: number; scaleY: number };
    edit?: CanvasEdit | null;
  } | null>;
  interactionTargetIdRef: RefObject<string | null>;
  interactionTargetType: "clip" | "text-clip" | "shape-clip" | null;
  lastStoreUpdateRef: RefObject<number>;
  lockAspectRatio: boolean;
  pendingTransformRef: RefObject<{
    clipId: string;
    transform: {
      position?: { x: number; y: number };
      scale?: { x: number; y: number };
    };
  } | null>;
  rafIdRef: RefObject<number | null>;
  restingPartOf: (
    clipId: string,
    next: {
      position?: { x: number; y: number };
      scale?: { x: number; y: number };
    },
  ) => { position?: { x: number; y: number }; scale?: { x: number; y: number } } | null;
  selectedClip: Clip | null;
  setLiveTransform: Dispatch<SetStateAction<{
    position: { x: number; y: number };
    scale: { x: number; y: number };
  } | null>>;
  settings: ProjectSettings;
  shapeClipBounds: {
    x: number;
    y: number;
    width: number;
    height: number;
    centerX: number;
    centerY: number;
    displayScale: number;
    frameHeight: number;
    isShapeClip: boolean;
    baseWidth: number;
    baseHeight: number;
  } | null;
  textClipBounds: {
    x: number;
    y: number;
    width: number;
    height: number;
    centerX: number;
    centerY: number;
    displayScale: number;
    frameHeight: number;
    isTextClip: boolean;
  } | null;
  updateActiveGuides: (guideXs: number[], guideYs: number[]) => void;
  updateClipTransform: (
    clipId: string,
    transform: Partial<Transform>,
  ) => boolean;
  updateShapeTransform: (
    clipId: string,
    transform: Partial<Transform>,
  ) => ShapeClip | SVGClip | StickerClip | null;
  updateTextTransform: (
    clipId: string,
    transform: Partial<Transform>,
  ) => TextClip | null;
}

/**
 * Moves or resizes the clip being dragged on the canvas.
 * Pointer events, not mouse events: a finger dragging a handle sends no
 * mousemove. A pointer other than the one that started the move is ignored.
 */
export function useCanvasPointerMove({
  activeHandle,
  activeShapeClip,
  activeTextClip,
  applyCanvasMoveSnap,
  clipAtPlayhead,
  clipBounds,
  interactionMode,
  interactionPointerIdRef,
  interactionStartRef,
  interactionTargetIdRef,
  interactionTargetType,
  lastStoreUpdateRef,
  lockAspectRatio,
  pendingTransformRef,
  rafIdRef,
  restingPartOf,
  selectedClip,
  setLiveTransform,
  settings,
  shapeClipBounds,
  textClipBounds,
  updateActiveGuides,
  updateClipTransform,
  updateShapeTransform,
  updateTextTransform,
}: CanvasPointerMoveDeps) {
  return useCallback(
    (e: React.PointerEvent) => {
      if (interactionMode === "none" || !interactionStartRef.current) return;
      if (
        interactionPointerIdRef.current !== null &&
        e.pointerId !== interactionPointerIdRef.current
      )
        return;

      if (
        interactionTargetType === "text-clip" &&
        textClipBounds &&
        activeTextClip
      ) {
        const deltaX = e.clientX - interactionStartRef.current.x;
        const deltaY = e.clientY - interactionStartRef.current.y;
        const { displayScale } = textClipBounds;

        let newTransform: {
          position?: { x: number; y: number };
          scale?: { x: number; y: number };
        } = {};

        if (interactionMode === "move") {
          const rawX =
            interactionStartRef.current.transform.x +
            deltaX / displayScale / settings.width;
          const rawY =
            interactionStartRef.current.transform.y +
            deltaY / displayScale / settings.height;
          // Text position is the normalized 0-1 element center.
          const snap = applyCanvasMoveSnap(rawX, rawY, {
            excludeId: activeTextClip.id,
            altKey: e.altKey,
          });
          updateActiveGuides(snap.guideXs, snap.guideYs);
          newTransform = { position: { x: snap.cx, y: snap.cy } };
        } else if (interactionMode === "resize" && activeHandle) {
          const startTransform = interactionStartRef.current.transform;
          let newScaleX = startTransform.scaleX;
          let newScaleY = startTransform.scaleY;

          const scaleDeltaX = deltaX / displayScale / 100;
          const scaleDeltaY = deltaY / displayScale / 100;

          switch (activeHandle) {
            case "e":
            case "se":
            case "ne":
              newScaleX = Math.max(0.1, startTransform.scaleX + scaleDeltaX);
              if (lockAspectRatio) newScaleY = newScaleX;
              break;
            case "w":
            case "sw":
            case "nw":
              newScaleX = Math.max(0.1, startTransform.scaleX - scaleDeltaX);
              if (lockAspectRatio) newScaleY = newScaleX;
              break;
            case "s":
              newScaleY = Math.max(0.1, startTransform.scaleY + scaleDeltaY);
              if (lockAspectRatio) newScaleX = newScaleY;
              break;
            case "n":
              newScaleY = Math.max(0.1, startTransform.scaleY - scaleDeltaY);
              if (lockAspectRatio) newScaleX = newScaleY;
              break;
          }

          newTransform = {
            position: { x: startTransform.x, y: startTransform.y },
            scale: { x: newScaleX, y: newScaleY },
          };
        }

        if (!rafIdRef.current) {
          rafIdRef.current = requestAnimationFrame(() => {
            const now = performance.now();
            if (
              now - lastStoreUpdateRef.current >= STORE_UPDATE_THROTTLE_MS &&
              interactionTargetIdRef.current
            ) {
              lastStoreUpdateRef.current = now;
              const rest = restingPartOf(
                interactionTargetIdRef.current,
                newTransform,
              );
              if (rest) updateTextTransform(interactionTargetIdRef.current, rest);
            }
            rafIdRef.current = null;
          });
        }
        return;
      }

      if (
        interactionTargetType === "shape-clip" &&
        shapeClipBounds &&
        activeShapeClip
      ) {
        const deltaX = e.clientX - interactionStartRef.current.x;
        const deltaY = e.clientY - interactionStartRef.current.y;
        const { displayScale } = shapeClipBounds;

        let newTransform: {
          position?: { x: number; y: number };
          scale?: { x: number; y: number };
        } = {};

        if (interactionMode === "move") {
          const rawX =
            interactionStartRef.current.transform.x +
            deltaX / displayScale / settings.width;
          const rawY =
            interactionStartRef.current.transform.y +
            deltaY / displayScale / settings.height;
          // Shape position is the normalized 0-1 element center. Grid + canvas
          // center + other-item alignment are all handled by the shared helper.
          const snap = applyCanvasMoveSnap(rawX, rawY, {
            excludeId: activeShapeClip.id,
            altKey: e.altKey,
          });
          updateActiveGuides(snap.guideXs, snap.guideYs);
          newTransform = { position: { x: snap.cx, y: snap.cy } };
        } else if (interactionMode === "resize" && activeHandle) {
          const startTransform = interactionStartRef.current.transform;
          let newScaleX = startTransform.scaleX;
          let newScaleY = startTransform.scaleY;

          // A handle sits half the box from the centre, so dragging it by
          // half of what scale 1 spans adds 1 to the scale.
          const { baseWidth, baseHeight } = shapeClipBounds;
          const scaleDeltaX = deltaX / displayScale / (baseWidth / 2);
          const scaleDeltaY = deltaY / displayScale / (baseHeight / 2);
          // A frame-sized box may be a thin bar (a progress bar is 6% tall).
          const minScale = baseWidth === GRAPHIC_BASE_PX ? 0.1 : 0.01;
          // The lock keeps the box's own shape, not a square.
          const yPerX =
            startTransform.scaleX !== 0
              ? startTransform.scaleY / startTransform.scaleX
              : 1;

          switch (activeHandle) {
            case "e":
            case "se":
            case "ne":
              newScaleX = Math.max(minScale, startTransform.scaleX + scaleDeltaX);
              if (lockAspectRatio) newScaleY = newScaleX * yPerX;
              break;
            case "w":
            case "sw":
            case "nw":
              newScaleX = Math.max(minScale, startTransform.scaleX - scaleDeltaX);
              if (lockAspectRatio) newScaleY = newScaleX * yPerX;
              break;
            case "s":
              newScaleY = Math.max(minScale, startTransform.scaleY + scaleDeltaY);
              if (lockAspectRatio) newScaleX = newScaleY / yPerX;
              break;
            case "n":
              newScaleY = Math.max(minScale, startTransform.scaleY - scaleDeltaY);
              if (lockAspectRatio) newScaleX = newScaleY / yPerX;
              break;
          }

          newTransform = {
            position: { x: startTransform.x, y: startTransform.y },
            scale: { x: newScaleX, y: newScaleY },
          };
        }

        if (!rafIdRef.current) {
          rafIdRef.current = requestAnimationFrame(() => {
            const now = performance.now();
            if (
              now - lastStoreUpdateRef.current >= STORE_UPDATE_THROTTLE_MS &&
              interactionTargetIdRef.current
            ) {
              lastStoreUpdateRef.current = now;
              const rest = restingPartOf(
                interactionTargetIdRef.current,
                newTransform,
              );
              if (rest) {
                updateShapeTransform(interactionTargetIdRef.current, rest);
              }
            }
            rafIdRef.current = null;
          });
        }
        return;
      }

      if (!clipBounds) return;
      const clip = selectedClip || clipAtPlayhead;
      if (!clip) return;

      const deltaX = e.clientX - interactionStartRef.current.x;
      const deltaY = e.clientY - interactionStartRef.current.y;
      const { displayScale } = clipBounds;

      let newTransform: {
        position?: { x: number; y: number };
        scale?: { x: number; y: number };
      } = {};

      if (interactionMode === "move") {
        const rawXpx =
          interactionStartRef.current.transform.x + deltaX / displayScale;
        const rawYpx =
          interactionStartRef.current.transform.y + deltaY / displayScale;

        // Video/image position is a pixel offset from canvas center; convert to
        // a normalized center for unified snapping, then convert back.
        const cxNorm = 0.5 + rawXpx / settings.width;
        const cyNorm = 0.5 + rawYpx / settings.height;
        const snap = applyCanvasMoveSnap(cxNorm, cyNorm, {
          excludeId: clip.id,
          altKey: e.altKey,
        });
        updateActiveGuides(snap.guideXs, snap.guideYs);

        newTransform = {
          position: {
            x: (snap.cx - 0.5) * settings.width,
            y: (snap.cy - 0.5) * settings.height,
          },
        };
      } else if (interactionMode === "resize" && activeHandle) {
        const startTransform = interactionStartRef.current.transform;
        let newScaleX = startTransform.scaleX;
        let newScaleY = startTransform.scaleY;
        let newX = startTransform.x;
        let newY = startTransform.y;

        // By the picture's own size at scale 1, so the dragged edge stays
        // under the pointer (the canvas's size made a contained picture lag).
        const scaleDeltaX = deltaX / displayScale / (clipBounds.baseWidth / 2);
        const scaleDeltaY = deltaY / displayScale / (clipBounds.baseHeight / 2);

        switch (activeHandle) {
          case "e":
            newScaleX = Math.max(0.1, startTransform.scaleX + scaleDeltaX);
            if (lockAspectRatio) newScaleY = newScaleX;
            break;
          case "w":
            newScaleX = Math.max(0.1, startTransform.scaleX - scaleDeltaX);
            if (lockAspectRatio) newScaleY = newScaleX;
            newX = startTransform.x + deltaX / displayScale / 2;
            break;
          case "s":
            newScaleY = Math.max(0.1, startTransform.scaleY + scaleDeltaY);
            if (lockAspectRatio) newScaleX = newScaleY;
            break;
          case "n":
            newScaleY = Math.max(0.1, startTransform.scaleY - scaleDeltaY);
            if (lockAspectRatio) newScaleX = newScaleY;
            newY = startTransform.y + deltaY / displayScale / 2;
            break;
          case "se":
            if (lockAspectRatio) {
              const avgDelta = (scaleDeltaX + scaleDeltaY) / 2;
              newScaleX = Math.max(0.1, startTransform.scaleX + avgDelta);
              newScaleY = newScaleX;
            } else {
              newScaleX = Math.max(0.1, startTransform.scaleX + scaleDeltaX);
              newScaleY = Math.max(0.1, startTransform.scaleY + scaleDeltaY);
            }
            break;
          case "sw":
            if (lockAspectRatio) {
              const avgDelta = (-scaleDeltaX + scaleDeltaY) / 2;
              newScaleX = Math.max(0.1, startTransform.scaleX + avgDelta);
              newScaleY = newScaleX;
            } else {
              newScaleX = Math.max(0.1, startTransform.scaleX - scaleDeltaX);
              newScaleY = Math.max(0.1, startTransform.scaleY + scaleDeltaY);
            }
            newX = startTransform.x + deltaX / displayScale / 2;
            break;
          case "ne":
            if (lockAspectRatio) {
              const avgDelta = (scaleDeltaX - scaleDeltaY) / 2;
              newScaleX = Math.max(0.1, startTransform.scaleX + avgDelta);
              newScaleY = newScaleX;
            } else {
              newScaleX = Math.max(0.1, startTransform.scaleX + scaleDeltaX);
              newScaleY = Math.max(0.1, startTransform.scaleY - scaleDeltaY);
            }
            newY = startTransform.y + deltaY / displayScale / 2;
            break;
          case "nw":
            if (lockAspectRatio) {
              const avgDelta = (-scaleDeltaX - scaleDeltaY) / 2;
              newScaleX = Math.max(0.1, startTransform.scaleX + avgDelta);
              newScaleY = newScaleX;
            } else {
              newScaleX = Math.max(0.1, startTransform.scaleX - scaleDeltaX);
              newScaleY = Math.max(0.1, startTransform.scaleY - scaleDeltaY);
            }
            newX = startTransform.x + deltaX / displayScale / 2;
            newY = startTransform.y + deltaY / displayScale / 2;
            break;
        }

        newTransform = {
          position: { x: newX, y: newY },
          scale: { x: newScaleX, y: newScaleY },
        };
      }

      pendingTransformRef.current = {
        clipId: clip.id,
        transform: newTransform,
      };

      // What is not being changed stays as it was drawn when the drag began.
      const startedAt = interactionStartRef.current.transform;
      setLiveTransform({
        position: newTransform.position || { x: startedAt.x, y: startedAt.y },
        scale: newTransform.scale || {
          x: startedAt.scaleX,
          y: startedAt.scaleY,
        },
      });

      if (!rafIdRef.current) {
        rafIdRef.current = requestAnimationFrame(() => {
          const now = performance.now();
          if (
            pendingTransformRef.current &&
            now - lastStoreUpdateRef.current >= STORE_UPDATE_THROTTLE_MS
          ) {
            lastStoreUpdateRef.current = now;
            const rest = restingPartOf(
              pendingTransformRef.current.clipId,
              pendingTransformRef.current.transform,
            );
            if (rest) {
              updateClipTransform(pendingTransformRef.current.clipId, rest);
            }
          }
          rafIdRef.current = null;
        });
      }
    },
    [
      interactionMode,
      activeHandle,
      clipBounds,
      selectedClip,
      clipAtPlayhead,
      updateClipTransform,
      settings.width,
      settings.height,
      lockAspectRatio,
      interactionTargetType,
      textClipBounds,
      activeTextClip,
      updateTextTransform,
      applyCanvasMoveSnap,
      updateActiveGuides,
      // Refs and state setters are the same every render: listed for the lint, they never re-run this.
      interactionPointerIdRef,
      interactionStartRef,
      interactionTargetIdRef,
      lastStoreUpdateRef,
      pendingTransformRef,
      rafIdRef,
      setLiveTransform,
    ],
  );
}
