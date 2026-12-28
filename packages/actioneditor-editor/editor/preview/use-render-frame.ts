/**
 * The preview's frame render for scrubbing and seeking, called by Preview.tsx.
 */
import { useCallback, useRef, type RefObject } from "react";
import {
  type TextClip,
  type Subtitle,
  type Track,
  isImageTrackType,
  compareTrackPaintOrder,
  type MediaItem,
  type ProjectSettings,
} from "@actioneditor/core";
import type { ClipTransform, GraphicClipUnion } from "./types";
import {
  renderTextClipToCanvas,
  getActiveTextClips,
  getActiveShapeClips,
  renderShapeClipToCanvas,
  getActiveSubtitles,
  renderSubtitleToCanvas,
  type drawFrameWithTransform,
  applyEffectsToFrame,
  applyAdjustmentLayersToCanvas,
  getTransitionAtTime,
  renderTransitionFrame,
  getAnimatedTransform,
  applyEmphasisAnimation,
} from "./canvas-renderers";
import type { LivePresenterLayer } from "./live-presenter-layer";
import { drawPreviewParticles, hasParticlesAt } from "./preview-particles";
import { renderScene3DTrackToCanvas } from "./scene3d-preview";

export interface RenderFrameDirectlyDeps {
  allShapeClips: GraphicClipUnion[];
  allSubtitles: Subtitle[];
  allTextClips: TextClip[];
  canvasRef: RefObject<HTMLCanvasElement | null>;
  decodeClipFrame: (
    clip: { id: string; mediaId: string; startTime: number; inPoint?: number },
    time: number,
    canvasWidth: number,
    canvasHeight: number,
  ) => Promise<ImageBitmap | null>;
  drawMaskedFrame: (
    ctx: CanvasRenderingContext2D,
    frame: ImageBitmap | OffscreenCanvas | HTMLCanvasElement | HTMLVideoElement,
    clipId: string,
    transform: Parameters<typeof drawFrameWithTransform>[2],
    canvasWidth: number,
    canvasHeight: number,
    time: number,
  ) => void;
  getMediaItem: (mediaId: string) => MediaItem | undefined;
  isDark: boolean;
  livePresenterRef: RefObject<LivePresenterLayer | null>;
  placeTransitionSide: (
    clipId: string,
    frame: ImageBitmap,
    time: number,
    tracks: Track[],
    canvasWidth: number,
    canvasHeight: number,
  ) => Promise<ImageBitmap>;
  settings: ProjectSettings;
  shotstackBackground: string | undefined;
  timelineTracks: Track[];
}

/**
 * Render a single frame using MediaBunny (for scrubbing/seeking).
 */
export function useRenderFrameDirectly({
  allShapeClips,
  allSubtitles,
  allTextClips,
  canvasRef,
  decodeClipFrame,
  drawMaskedFrame,
  getMediaItem,
  isDark,
  livePresenterRef,
  placeTransitionSide,
  settings,
  shotstackBackground,
  timelineTracks,
}: RenderFrameDirectlyDeps) {
  // A render waits for its decodes, and a scrub or an edit starts the next one
  // meanwhile. Each composes on a canvas of its own: on a shared one, whatever
  // lets something through (a fade, the edge of a blurred fill) was drawn twice.
  const spareCanvasRef = useRef<OffscreenCanvas | null>(null);
  const startedRef = useRef(0);
  const shownRef = useRef(0);

  return useCallback(
    async (time: number): Promise<boolean> => {
      const canvas = canvasRef.current;
      if (!canvas) return false;

      if (canvas.width === 0 || canvas.height === 0) {
        canvas.width = settings.width;
        canvas.height = settings.height;
      }

      const mainCtx = canvas.getContext("2d");
      if (!mainCtx) return false;

      const order = ++startedRef.current;
      let offscreen = spareCanvasRef.current;
      spareCanvasRef.current = null;
      if (
        offscreen?.width !== canvas.width ||
        offscreen.height !== canvas.height
      ) {
        offscreen = new OffscreenCanvas(canvas.width, canvas.height);
      }
      const ctx = offscreen.getContext(
        "2d",
      ) as unknown as CanvasRenderingContext2D | null;
      if (!ctx) return false;

      const videoTracks = timelineTracks.filter(
        (t) => (t.type === "video" || isImageTrackType(t.type)) && !t.hidden,
      );

      let hasRenderedFrame = false;
      let shouldClearCanvas = true;

      const activeShapeClips = getActiveShapeClips(allShapeClips, time);
      const activeTextClips = getActiveTextClips(allTextClips, time);

      const transitionInfo = getTransitionAtTime(time, timelineTracks);
      // A transition is one blended frame drawn in place of its own row's
      // clips, with every other row (the backdrop, a logo, the titles) drawn
      // round it in the shared paint order, as the export draws it. Drawn on
      // its own, with only the text and graphics split above and below it, the
      // backdrop and every other picture row went missing for its length.
      let transitionBlend: ImageBitmap | null = null;
      let transitionTrackId: string | undefined;

      if (transitionInfo) {
        try {
          const outgoingFrame = await decodeClipFrame(
            transitionInfo.clipA,
            time,
            canvas.width,
            canvas.height,
          );
          const incomingFrame = await decodeClipFrame(
            transitionInfo.clipB,
            time,
            canvas.width,
            canvas.height,
          );

          // Each side is placed on a canvas-sized layer with its own fit and
          // transform before the blend, as normal playback draws it: the
          // transition engine stretches its inputs over the whole canvas, so
          // blending the bare decodes blew a contained vertical clip up to
          // full frame for the length of the transition.
          const outgoingLayer = outgoingFrame
            ? await placeTransitionSide(
                transitionInfo.clipA.id,
                outgoingFrame,
                time,
                timelineTracks,
                canvas.width,
                canvas.height,
              )
            : null;
          const incomingLayer = incomingFrame
            ? await placeTransitionSide(
                transitionInfo.clipB.id,
                incomingFrame,
                time,
                timelineTracks,
                canvas.width,
                canvas.height,
              )
            : null;

          const frameToDraw =
            outgoingLayer && incomingLayer
              ? await renderTransitionFrame(
                  transitionInfo,
                  outgoingLayer,
                  incomingLayer,
                )
              : (outgoingLayer ?? incomingLayer);

          if (
            frameToDraw &&
            frameToDraw.width > 0 &&
            frameToDraw.height > 0
          ) {
            transitionBlend = frameToDraw;
            transitionTrackId = timelineTracks.find((track) =>
              track.clips.some((clip) => clip.id === transitionInfo.clipA.id),
            )?.id;
          }
          // The layers and the blend are this frame's own; the transition
          // engine falls back to returning one of the layers on failure. The
          // blend is kept for the row loop below, which closes it.
          for (const bitmap of new Set([outgoingLayer, incomingLayer, frameToDraw])) {
            if (bitmap !== transitionBlend) bitmap?.close();
          }
        } catch (error) {
          console.warn("[Preview] Transition render failed:", error);
        }
      }

      // Nothing is drawn yet: every row is drawn here, a transition's row as
      // its blend.
      if (!hasRenderedFrame) {
        const hasVideoContent =
          transitionBlend !== null ||
          videoTracks.some((track) =>
            track.clips.some(
              (clip) =>
                time >= clip.startTime && time < clip.startTime + clip.duration,
            ),
          );

        if (
          shouldClearCanvas &&
          (hasVideoContent ||
            activeShapeClips.length > 0 ||
            activeTextClips.length > 0 ||
            hasParticlesAt(time))
        ) {
          ctx.fillStyle = hasVideoContent
            ? "#000000"
            : // No background set: black, as playback and the export paint
              // it. A theme colour here hid a default (white) title on the
              // light theme's white until Play was pressed.
              shotstackBackground || "#000000";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          shouldClearCanvas = false;
        }

        // Render ALL tracks in layer order using painter's algorithm
        // Higher index = rendered first (appears behind), Lower index = rendered last (appears on top);
        // a background track first whatever its index, as export draws it
        const allRenderableTracks = timelineTracks
          .map((track, idx) => ({ track, originalIndex: idx }))
          .filter(
            ({ track }) =>
              (track.type === "video" ||
                isImageTrackType(track.type) ||
                track.type === "presenter" ||
                track.type === "text" ||
                track.type === "graphics" ||
                track.type === "scene3d") &&
              !track.hidden,
          )
          .sort((a, b) =>
            compareTrackPaintOrder(
              { type: a.track.type, index: a.originalIndex },
              { type: b.track.type, index: b.originalIndex },
            ),
          );

        const readyPresenterIds = livePresenterRef.current?.getReadyClipIds();

        for (const { track } of allRenderableTracks) {
          if (transitionBlend && track.id === transitionTrackId) {
            ctx.drawImage(transitionBlend, 0, 0, canvas.width, canvas.height);
            hasRenderedFrame = true;
            continue;
          }
          if (track.type === "video" || isImageTrackType(track.type) || track.type === "presenter") {
            for (const clip of track.clips) {
              const clipStart = clip.startTime;
              const clipEnd = clip.startTime + clip.duration;

              // Skip the baked overlay when its live presenter layer is ready;
              // the live render is composited after this loop instead.
              if (readyPresenterIds?.has(clip.id)) continue;

              if (time >= clipStart && time < clipEnd) {
                const frame = await decodeClipFrame(
                  clip,
                  time,
                  canvas.width,
                  canvas.height,
                );

                if (frame) {
                  const clipLocalTime = time - clip.startTime;
                  let animatedTransform = getAnimatedTransform(
                    clip.transform as ClipTransform,
                    clip.keyframes,
                    clipLocalTime,
                  );

                  if (
                    clip.emphasisAnimation &&
                    clip.emphasisAnimation.type !== "none"
                  ) {
                    const emphasisState = applyEmphasisAnimation(
                      clip.emphasisAnimation,
                      clipLocalTime,
                    );
                    animatedTransform = {
                      ...animatedTransform,
                      opacity:
                        animatedTransform.opacity * emphasisState.opacity,
                      scale: {
                        x:
                          animatedTransform.scale.x *
                          emphasisState.scale *
                          emphasisState.scaleX,
                        y:
                          animatedTransform.scale.y *
                          emphasisState.scale *
                          emphasisState.scaleY,
                      },
                      position: {
                        x:
                          animatedTransform.position.x +
                          emphasisState.offsetX * canvas.width,
                        y:
                          animatedTransform.position.y +
                          emphasisState.offsetY * canvas.height,
                      },
                      rotation:
                        animatedTransform.rotation + emphasisState.rotation,
                    };
                  }

                  try {
                    const processedFrame = await applyEffectsToFrame(
                      clip.id,
                      frame,
                    );
                    if (processedFrame.width > 0 && processedFrame.height > 0) {
                      drawMaskedFrame(
                        ctx,
                        processedFrame,
                        clip.id,
                        animatedTransform,
                        canvas.width,
                        canvas.height,
                        time,
                      );
                      hasRenderedFrame = true;
                    } else {
                      drawMaskedFrame(
                        ctx,
                        frame,
                        clip.id,
                        animatedTransform,
                        canvas.width,
                        canvas.height,
                        time,
                      );
                      hasRenderedFrame = true;
                    }
                  } catch {
                    drawMaskedFrame(
                      ctx,
                      frame,
                      clip.id,
                      animatedTransform,
                      canvas.width,
                      canvas.height,
                      time,
                    );
                    hasRenderedFrame = true;
                  }
                }
              }
            }
          } else if (track.type === "graphics") {
            const trackShapeClips = activeShapeClips.filter(
              (sc) => sc.trackId === track.id,
            );
            for (const shapeClip of trackShapeClips) {
              renderShapeClipToCanvas(
                ctx,
                shapeClip,
                canvas.width,
                canvas.height,
                time,
              );
              hasRenderedFrame = true;
            }
          } else if (track.type === "text") {
            const trackTextClips = activeTextClips.filter(
              (tc) => tc.trackId === track.id,
            );
            for (const textClip of trackTextClips) {
              renderTextClipToCanvas(
                ctx,
                textClip,
                canvas.width,
                canvas.height,
                time,
              );
              hasRenderedFrame = true;
            }
          } else if (track.type === "scene3d") {
            // Same renderer the export calls, so the picture-in-picture 3D
            // rectangle here is literally the frame that gets encoded.
            const drew = await renderScene3DTrackToCanvas(
              ctx,
              track.id,
              { tracks: timelineTracks },
              time,
              canvas.width,
              canvas.height,
            );
            if (drew) hasRenderedFrame = true;
          }
        }

        // Composite the live AI presenter layer(s) over the tracks.
        if (ctx && livePresenterRef.current?.hasReady()) {
          livePresenterRef.current.renderInto(
            ctx,
            { timeline: { tracks: timelineTracks } },
            time,
            canvas.width,
            canvas.height,
            true,
          );
          hasRenderedFrame = true;
        }
      }
      transitionBlend?.close();

      // Adjustment layers grade the composited frame, so they run after every
      // clip branch above and before subtitles, which shouldn't be graded.
      if (ctx) {
        await applyAdjustmentLayersToCanvas(
          ctx,
          offscreen,
          time,
        );
      }

      // One that finishes after a newer one is out of date: it is not shown, and
      // would take the particles back to its own time.
      if (order < shownRef.current) {
        spareCanvasRef.current = offscreen;
        return true;
      }

      if (drawPreviewParticles(ctx, time, canvas.width, canvas.height)) {
        hasRenderedFrame = true;
      }

      const activeSubtitles = getActiveSubtitles(allSubtitles, time);
      if (activeSubtitles.length > 0 && ctx) {
        for (const subtitle of activeSubtitles) {
          renderSubtitleToCanvas(
            ctx,
            subtitle,
            canvas.width,
            canvas.height,
            time,
          );
        }
      }

      shownRef.current = order;
      if (hasRenderedFrame) {
        mainCtx.clearRect(0, 0, canvas.width, canvas.height);
        mainCtx.drawImage(offscreen, 0, 0);
      }
      spareCanvasRef.current = offscreen;

      return hasRenderedFrame;
    },
    [
      timelineTracks,
      getMediaItem,
      decodeClipFrame,
      settings.width,
      settings.height,
      allTextClips,
      allShapeClips,
      allSubtitles,
      isDark,
      shotstackBackground,
      placeTransitionSide,
      // Refs and state setters are the same every render: listed for the lint, they never re-run this.
      canvasRef,
      livePresenterRef,
    ],
  );
}
