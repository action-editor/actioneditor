/**
 * The preview's playback loop, called by Preview.tsx, and the GPU compositing it draws with.
 */
import { useEffect, type RefObject } from "react";
import {
  type Renderer,
  getSpeedEngine,
  getMasterClock,
  getRealtimeAudioGraph,
  type AudioClipSchedule,
  type TextClip,
  type Subtitle,
  type Track,
  sceneEngine,
  isImageTrackType,
  compareTrackPaintOrder,
  isPlainBlend,
  mediaDecodeWidth,
  ALPHA_MATTE_PACKING,
  type CanvasFit,
  type RealtimeAudioGraph,
  type Clip,
  type MediaItem,
  type ProjectSettings,
} from "@actioneditor/core";
import { unpackAlphaMatteFrame } from "./alpha-matte-frame";
import {
  type ClipTransform,
  type GraphicClipUnion,
  DEFAULT_TRANSFORM,
} from "./types";
import {
  renderTextClipToCanvas,
  getActiveTextClips,
  getActiveShapeClips,
  renderShapeClipToCanvas,
  getActiveSubtitles,
  renderSubtitleToCanvas,
  drawFrameWithTransform,
  applyAdjustmentLayersToCanvas,
  applyEffectsToFrame,
  getAnimatedTransform,
  applyEmphasisAnimation,
} from "./canvas-renderers";
import type { LivePresenterLayer } from "./live-presenter-layer";
import { gpuCompositePlacesFrame } from "./playback-frames";
import { gpuCompositeKeepsRowOrder } from "./playback-order";
import { drawPreviewParticles, hasParticlesAt, nextParticlesAfter } from "./preview-particles";
import { PLAYHEAD_UPDATE_THROTTLE_MS } from "./use-native-playback";

const getAdaptivePoolSize = (width: number, height: number): number => {
  const pixels = width * height;
  if (pixels >= 3840 * 2160) return 6;
  if (pixels >= 2560 * 1440) return 5;
  if (pixels >= 1920 * 1080) return 4;
  return 3;
};

interface GPULayer {
  bitmap: ImageBitmap;
  transform: ClipTransform;
  /** The fit the 2D fallback draws this layer with (contain when unset). */
  canvasFit?: CanvasFit;
}

/** How many frames in a row a device could not draw. After GPU_TRIES of them, playback goes on without it. */
const gpuFailures = new WeakMap<GPUDevice, number>();
const GPU_TRIES = 3;

/**
 * Gives the renderer the canvas's size, which can have changed since it was
 * made. False without a device, for a canvas larger than the device's textures
 * and for a device that keeps failing: the 2D canvas draws then.
 */
const fitsRenderer = (renderer: Renderer, width: number, height: number): boolean => {
  const device = renderer.getDevice();
  if (!device || Math.max(width, height) > device.limits.maxTextureDimension2D) return false;
  if ((gpuFailures.get(device) ?? 0) >= GPU_TRIES) return false;
  renderer.resize(width, height);
  return true;
};

const renderFrameWithGPU = async (
  renderer: Renderer,
  frame: ImageBitmap,
  transform: ClipTransform,
  canvasWidth: number,
  canvasHeight: number,
): Promise<ImageBitmap | null> => {
  try {
    if (!fitsRenderer(renderer, canvasWidth, canvasHeight)) {
      return null;
    }

    renderer.beginFrame();

    const texture = renderer.createTextureFromImage(frame);

    const gpuTransform = {
      position: transform.position,
      scale: transform.scale,
      rotation: transform.rotation,
      anchor: transform.anchor,
      opacity: transform.opacity,
      borderRadius: transform.borderRadius,
    };

    renderer.renderLayer({
      texture,
      transform: gpuTransform,
      effects: [],
      opacity: transform.opacity,
      borderRadius: transform.borderRadius || 0,
    });

    const result = await renderer.endFrame();
    renderer.releaseTexture(texture);

    return result;
  } catch {
    return null;
  }
};

const renderAllLayersWithGPU = async (
  renderer: Renderer,
  layers: GPULayer[],
  canvasWidth: number,
  canvasHeight: number,
): Promise<ImageBitmap | null> => {
  const textures: ReturnType<typeof renderer.createTextureFromImage>[] = [];
  const device = renderer.getDevice();
  try {
    if (!device || layers.length === 0 || !fitsRenderer(renderer, canvasWidth, canvasHeight)) {
      return null;
    }

    renderer.beginFrame();

    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];

      const texture = renderer.createTextureFromImage(layer.bitmap);
      textures.push(texture);

      const gpuTransform = {
        position: layer.transform.position,
        scale: layer.transform.scale,
        rotation: layer.transform.rotation,
        anchor: layer.transform.anchor,
        opacity: layer.transform.opacity,
        borderRadius: layer.transform.borderRadius,
      };

      renderer.renderLayer({
        texture,
        transform: gpuTransform,
        effects: [],
        opacity: layer.transform.opacity,
        borderRadius: layer.transform.borderRadius || 0,
      });
    }

    const result = await renderer.endFrame();
    gpuFailures.delete(device);
    return result;
  } catch (error) {
    if (device) {
      const failures = (gpuFailures.get(device) ?? 0) + 1;
      gpuFailures.set(device, failures);
      console.warn(`[Preview] A frame is drawn without the GPU (${failures} of ${GPU_TRIES} tries):`, error);
    }
    return null;
  } finally {
    for (const texture of textures) {
      renderer.releaseTexture(texture);
    }
  }
};

export interface PlaybackLoopDeps {
  actualEndTime: number;
  allShapeClipsRef: RefObject<GraphicClipUnion[]>;
  allSubtitlesRef: RefObject<Subtitle[]>;
  allTextClipsRef: RefObject<TextClip[]>;
  animationRef: RefObject<number | null>;
  audioGraphRef: RefObject<RealtimeAudioGraph | null>;
  canUseNativeVideoPlayback: (
    startPosition: number,
  ) => {
    canUse: boolean;
    clips: Array<{
      clip: Clip;
      mediaItem: NonNullable<ReturnType<(
        mediaId: string,
      ) => MediaItem | undefined>>;
    }>;
    imageClips?: Array<{ clip: Clip; trackIndex: number }>;
  };
  canvasFitForClip: (
    clipId: string,
    transform: { fitMode?: string } | undefined,
  ) => CanvasFit;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  cleanupAudioResources: () => void;
  cleanupPlaybackResources: () => void;
  clipHasMasks: (clipId: string) => boolean;
  drawMaskedComposite: (
    ctx: CanvasRenderingContext2D,
    image: ImageBitmap | OffscreenCanvas | HTMLCanvasElement,
    clipId: string,
    canvasWidth: number,
    canvasHeight: number,
    time: number,
  ) => void;
  drawMaskedFrame: (
    ctx: CanvasRenderingContext2D,
    frame: ImageBitmap | OffscreenCanvas | HTMLCanvasElement | HTMLVideoElement,
    clipId: string,
    transform: Parameters<typeof drawFrameWithTransform>[2],
    canvasWidth: number,
    canvasHeight: number,
    time: number,
  ) => void;
  getAudioClipsForScheduler: (time: number) => AudioClipSchedule[];
  getMediaItem: (mediaId: string) => MediaItem | undefined;
  imageBitmapCacheRef: RefObject<Map<string, ImageBitmap>>;
  isMuted: boolean;
  isPlaying: boolean;
  isScrubbingRef: RefObject<boolean>;
  lastGoodFrameRef: RefObject<ImageBitmap | null>;
  lastPlayheadUpdateRef: RefObject<number>;
  livePresenterRef: RefObject<LivePresenterLayer | null>;
  nativePlaybackActiveRef: RefObject<boolean>;
  offscreenCanvasRef: RefObject<OffscreenCanvas | null>;
  offscreenCtxRef: RefObject<OffscreenCanvasRenderingContext2D | null>;
  pause: () => void;
  playbackResourcesRef: RefObject<Map<string, {
    input: { [Symbol.dispose]?: () => void };
    sink: unknown;
    mediaId: string;
    clipId: string;
    trackIndex: number;
    packed?: boolean;
    firstPicture: number;
  }>>;
  preDecodeAllAudioBuffers: () => Promise<void>;
  rateRef: RefObject<number>;
  rendererRef: RefObject<Renderer | null>;
  renderFrameDirectlyRef: RefObject<(time: number) => Promise<boolean>>;
  setPlayheadPosition: (position: number) => void;
  settings: ProjectSettings;
  setupAudioFromAudioTrack: (timelinePosition: number) => Promise<void>;
  shotstackBackgroundRef: RefObject<string | undefined>;
  startNativeVideoPlayback: (
    clips: Array<{
      clip: Clip;
      mediaItem: NonNullable<ReturnType<(
        mediaId: string,
      ) => MediaItem | undefined>>;
    }>,
    imageClips: Array<{ clip: Clip; trackIndex: number }>,
    startPosition: number,
    onEnd: () => void,
    isWanted: () => boolean,
  ) => Promise<() => void>;
  startPositionRef: RefObject<number>;
  timelineTracksRef: RefObject<Track[]>;
  videoElementRef: RefObject<HTMLVideoElement | null>;
  videoUrlRef: RefObject<string | null>;
}

/**
 * Plays the timeline while `isPlaying` is on: through native video elements when
 * canUseNativeVideoPlayback allows it, otherwise (or when they fail) through a frame
 * loop that decodes the clips with MediaBunny and draws each frame, with the audio
 * scheduled alongside. Pausing frees what playback opened; the next play starts
 * where the master clock stopped.
 */
export function usePlaybackLoop({
  actualEndTime,
  allShapeClipsRef,
  allSubtitlesRef,
  allTextClipsRef,
  animationRef,
  audioGraphRef,
  canUseNativeVideoPlayback,
  canvasFitForClip,
  canvasRef,
  cleanupAudioResources,
  cleanupPlaybackResources,
  clipHasMasks,
  drawMaskedComposite,
  drawMaskedFrame,
  getAudioClipsForScheduler,
  getMediaItem,
  imageBitmapCacheRef,
  isMuted,
  isPlaying,
  isScrubbingRef,
  lastGoodFrameRef,
  lastPlayheadUpdateRef,
  livePresenterRef,
  nativePlaybackActiveRef,
  offscreenCanvasRef,
  offscreenCtxRef,
  pause,
  playbackResourcesRef,
  preDecodeAllAudioBuffers,
  rateRef,
  rendererRef,
  renderFrameDirectlyRef,
  setPlayheadPosition,
  settings,
  setupAudioFromAudioTrack,
  shotstackBackgroundRef,
  startNativeVideoPlayback,
  startPositionRef,
  timelineTracksRef,
  videoElementRef,
  videoUrlRef,
}: PlaybackLoopDeps): void {
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    if (canvas.width === 0 || canvas.height === 0) {
      canvas.width = settings.width;
      canvas.height = settings.height;
    }

    if (!isPlaying) {
      if (animationRef.current) {
        cancelAnimationFrame(animationRef.current);
        animationRef.current = null;
      }
      cleanupPlaybackResources();
      cleanupAudioResources();
      return;
    }

    if (actualEndTime <= 0) {
      pause();
      return;
    }

    let isActive = true;
    let nativeCleanup: (() => void) | null = null;
    const playbackStartPosition = startPositionRef.current;

    const scene3dActiveAt = (time: number): boolean =>
      sceneEngine.getActiveScenes(
        { tracks: timelineTracksRef.current },
        time,
      ).length > 0;

    const findAllClipsAtTime = (time: number) => {
      const tracks = timelineTracksRef.current;
      const results: Array<{
        clip: (typeof tracks)[0]["clips"][0];
        track: (typeof tracks)[0];
        trackIndex: number;
      }> = [];

      tracks.forEach((track, originalIndex) => {
        if (
          (track.type === "video" || isImageTrackType(track.type) || track.type === "presenter") &&
          !track.hidden
        ) {
          for (const clip of track.clips) {
            if (
              time >= clip.startTime &&
              time < clip.startTime + clip.duration
            ) {
              results.push({ clip, track, trackIndex: originalIndex });
            }
          }
        }
      });

      return results.sort((a, b) => a.trackIndex - b.trackIndex);
    };

    const findClipAtTime = (time: number) => {
      const results = findAllClipsAtTime(time);
      return results.length > 0 ? results[0] : null;
    };

    const startPlaybackForClip = async (
      clip: (typeof timelineTracksRef.current)[0]["clips"][0],
      _track: (typeof timelineTracksRef.current)[0],
      timelinePosition: number,
    ) => {
      try {
        const mediaItem = getMediaItem(clip.mediaId);
        // Use the local blob when available; otherwise stream from the remote
        // URL while the blob hydrates in the background.
        const playbackBlob = mediaItem?.blob;
        const playbackUrl = mediaItem && !playbackBlob ? mediaItem.originalUrl : undefined;
        if (!playbackBlob && !playbackUrl) {
          const clipEndTime = clip.startTime + clip.duration;
          const nextResult = findClipAtTime(clipEndTime);
          if (nextResult && clipEndTime < actualEndTime && isActive) {
            startPlaybackForClip(
              nextResult.clip,
              nextResult.track,
              clipEndTime,
            );
          } else {
            pause();
          }
          return;
        }

        try {
          const mediabunny = await import("mediabunny");
          const { Input, ALL_FORMATS, BlobSource, UrlSource, CanvasSink } = mediabunny;

          const input = new Input({
            source: playbackBlob
              ? new BlobSource(playbackBlob)
              : new UrlSource(playbackUrl!),
            formats: ALL_FORMATS,
          });

          const videoTrack = await input.getPrimaryVideoTrack();
          if (!videoTrack || !isActive) {
            input[Symbol.dispose]?.();
            return;
          }

          const canDecode = await videoTrack.canDecode();
          if (!canDecode || !isActive) {
            input[Symbol.dispose]?.();
            return;
          }

          // Ensure canvas has valid dimensions BEFORE creating CanvasSink
          if (canvas.width === 0 || canvas.height === 0) {
            console.warn(
              "[Preview] Canvas has zero dimensions, setting from project settings",
            );
            canvas.width = settings.width;
            canvas.height = settings.height;
          }

          // Validate final canvas dimensions
          const sinkWidth = canvas.width || settings.width;
          const sinkHeight = canvas.height || settings.height;

          if (sinkWidth === 0 || sinkHeight === 0) {
            console.error(
              "[Preview] Cannot create CanvasSink with zero dimensions",
            );
            input[Symbol.dispose]?.();
            pause();
            return;
          }

          const sink = new CanvasSink(videoTrack, {
            width: sinkWidth,
            height: sinkHeight,
            fit: "contain",
            poolSize: getAdaptivePoolSize(sinkWidth, sinkHeight),
          });

          const speedEngine = getSpeedEngine();
          const clipLocalTime = Math.max(0, timelinePosition - clip.startTime);

          let currentSpeed = speedEngine.getClipSpeed(clip.id);
          let isReverse = speedEngine.isReverse(clip.id);
          let speedSourceClip = clip.id;

          // If video clip has default speed, check for linked audio clip's speed
          if (currentSpeed === 1 && !isReverse) {
            const tracks = timelineTracksRef.current;
            const audioTracks = tracks.filter((t) => t.type === "audio");

            for (const audioTrack of audioTracks) {
              for (const audioClip of audioTrack.clips) {
                if (
                  audioClip.mediaId === clip.mediaId &&
                  Math.abs(audioClip.startTime - clip.startTime) < 0.01
                ) {
                  const linkedSpeed = speedEngine.getClipSpeed(audioClip.id);
                  const linkedReverse = speedEngine.isReverse(audioClip.id);

                  if (linkedSpeed !== 1 || linkedReverse) {
                    currentSpeed = linkedSpeed;
                    isReverse = linkedReverse;
                    speedSourceClip = audioClip.id;
                    break;
                  }
                }
              }
              if (currentSpeed !== 1 || isReverse) break;
            }
          }

          const adjustedLocalTime = speedEngine.getSourceTimeAtPlaybackTime(
            speedSourceClip,
            clipLocalTime,
          );
          const mediaStartTime = (clip.inPoint || 0) + adjustedLocalTime;

          const mediaEndTime = Math.min(
            clip.outPoint || (clip.inPoint || 0) + clip.duration,
            (await videoTrack.computeDuration()) || Infinity,
          );

          await setupAudioFromAudioTrack(timelinePosition);

          const ctx = canvas.getContext("2d");
          if (!ctx) {
            console.error("[Preview] Failed to get 2D context from canvas");
            input[Symbol.dispose]?.();
            return;
          }

          const frameDuration = 1000 / 30;

          let currentMediaTime = mediaStartTime;
          let currentPlayheadTime = timelinePosition;
          let lastFrameTimestamp = performance.now();
          let frameCount = 0;

          const processNextFrame = async () => {
            if (!isActive) {
              input[Symbol.dispose]?.();
              return;
            }

            try {
              if (currentMediaTime >= mediaEndTime) {
                input[Symbol.dispose]?.();
                cleanupAudioResources();

                const clipEndTime = clip.startTime + clip.duration;
                const nextResult = findClipAtTime(clipEndTime);

                if (nextResult && clipEndTime < actualEndTime && isActive) {
                  setPlayheadPosition(clipEndTime);
                  startPlaybackForClip(
                    nextResult.clip,
                    nextResult.track,
                    clipEndTime,
                  );
                } else if (!isScrubbingRef.current) {
                  setPlayheadPosition(0);
                  startPositionRef.current = 0;
                  pause();
                }
                return;
              }

              const frameResult = await (
                sink as {
                  getCanvas: (time: number) => Promise<{
                    canvas: HTMLCanvasElement | OffscreenCanvas;
                    timestamp: number;
                    duration: number;
                  } | null>;
                }
              ).getCanvas(currentMediaTime);

              frameCount++;

              if (!frameResult || !frameResult.canvas) {
                console.warn("[Preview] No frame at time", currentMediaTime);
                const skipTime = frameDuration / 1000;
                currentPlayheadTime += skipTime;
                currentMediaTime += skipTime * currentSpeed;
                if (isActive) {
                  animationRef.current =
                    requestAnimationFrame(processNextFrame);
                }
                return;
              }

              const { canvas: frameCanvas, duration } = frameResult;

              const frameWidth = "width" in frameCanvas ? frameCanvas.width : 0;
              const frameHeight =
                "height" in frameCanvas ? frameCanvas.height : 0;
              if (frameWidth === 0 || frameHeight === 0) {
                console.warn("[Preview] Frame has zero dimensions, skipping");
                const skipTime = frameDuration / 1000;
                currentPlayheadTime += skipTime;
                currentMediaTime += skipTime * currentSpeed;
                if (isActive) {
                  animationRef.current =
                    requestAnimationFrame(processNextFrame);
                }
                return;
              }

              const currentPlayhead = currentPlayheadTime;

              if (currentPlayhead >= actualEndTime) {
                if (!isScrubbingRef.current) {
                  setPlayheadPosition(0);
                  startPositionRef.current = 0;
                  pause();
                }
                input[Symbol.dispose]?.();
                return;
              }

              const clipLocalTime = currentPlayhead - clip.startTime;
              let transform = getAnimatedTransform(
                (clip.transform as ClipTransform) || DEFAULT_TRANSFORM,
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
                transform = {
                  ...transform,
                  opacity: transform.opacity * emphasisState.opacity,
                  scale: {
                    x:
                      transform.scale.x *
                      emphasisState.scale *
                      emphasisState.scaleX,
                    y:
                      transform.scale.y *
                      emphasisState.scale *
                      emphasisState.scaleY,
                  },
                  position: {
                    x:
                      transform.position.x +
                      emphasisState.offsetX * canvas.width,
                    y:
                      transform.position.y +
                      emphasisState.offsetY * canvas.height,
                  },
                  rotation: transform.rotation + emphasisState.rotation,
                };
              }

              let processedFrame:
                | ImageBitmap
                | HTMLCanvasElement
                | OffscreenCanvas = frameCanvas;
              try {
                const frameBitmap = await createImageBitmap(frameCanvas);
                processedFrame = await applyEffectsToFrame(
                  clip.id,
                  frameBitmap,
                );
              } catch {}

              const useGPU =
                rendererRef.current && rendererRef.current.type === "webgpu";

              if (useGPU && processedFrame instanceof ImageBitmap) {
                const gpuResult = await renderFrameWithGPU(
                  rendererRef.current!,
                  processedFrame,
                  transform,
                  canvas.width,
                  canvas.height,
                );
                if (gpuResult) {
                  ctx.clearRect(0, 0, canvas.width, canvas.height);
                  // The GPU output is already transformed, so mask it as a
                  // composite rather than re-applying the transform.
                  drawMaskedComposite(
                    ctx,
                    gpuResult,
                    clip.id,
                    canvas.width,
                    canvas.height,
                    currentPlayhead,
                  );
                  gpuResult.close();
                } else {
                  ctx.fillStyle = "#000000";
                  ctx.fillRect(0, 0, canvas.width, canvas.height);
                  drawMaskedFrame(
                    ctx,
                    processedFrame,
                    clip.id,
                    transform,
                    canvas.width,
                    canvas.height,
                    currentPlayhead,
                  );
                }
              } else {
                ctx.fillStyle = "#000000";
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                drawMaskedFrame(
                  ctx,
                  processedFrame,
                  clip.id,
                  transform,
                  canvas.width,
                  canvas.height,
                  currentPlayhead,
                );
              }

              const nowPh = performance.now();
              if (nowPh - lastPlayheadUpdateRef.current >= PLAYHEAD_UPDATE_THROTTLE_MS) {
                lastPlayheadUpdateRef.current = nowPh;
                setPlayheadPosition(currentPlayhead);
              }

              const now = performance.now();
              const elapsed = now - lastFrameTimestamp;
              const actualFrameDuration =
                duration > 0 ? duration * 1000 : frameDuration;
              const targetTime = actualFrameDuration / rateRef.current;

              const normalTimeAdvance = actualFrameDuration / 1000;
              const mediaTimeAdvance = normalTimeAdvance * currentSpeed;
              currentPlayheadTime += normalTimeAdvance;
              currentMediaTime += mediaTimeAdvance;

              const delay = Math.max(0, targetTime - elapsed);
              lastFrameTimestamp = now;

              if (isActive) {
                if (delay > 0) {
                  setTimeout(() => {
                    if (isActive) {
                      animationRef.current =
                        requestAnimationFrame(processNextFrame);
                    }
                  }, delay);
                } else {
                  animationRef.current =
                    requestAnimationFrame(processNextFrame);
                }
              }
            } catch (error) {
              console.error("[Preview] Frame error:", error);
              input[Symbol.dispose]?.();
              pause();
            }
          };

          animationRef.current = requestAnimationFrame(processNextFrame);
        } catch (error) {
          console.error("[Preview] MediaBunny setup error:", error);
          pause();
        }
      } catch (outerError) {
        console.error(
          "[Preview] startPlaybackForClip outer error:",
          outerError,
        );
        pause();
      }
    };

    const initClipResources = async (
      clip: (typeof timelineTracksRef.current)[0]["clips"][0],
      trackIndex: number,
    ) => {
      const mediaItem = getMediaItem(clip.mediaId);
      if (!mediaItem) {
        return null;
      }

      // Images don't need MediaBunny resources - they're rendered directly via createImageBitmap
      if (mediaItem.type === "image") {
        return null;
      }

      // Use the local blob when available; otherwise stream from the remote URL
      // while the blob hydrates in the background.
      const resourceBlob = mediaItem.blob;
      const resourceUrl = resourceBlob ? undefined : mediaItem.originalUrl;
      if (!resourceBlob && !resourceUrl) {
        return null;
      }

      try {
        const mediabunny = await import("mediabunny");
        const { Input, ALL_FORMATS, BlobSource, UrlSource, CanvasSink } = mediabunny;

        const input = new Input({
          source: resourceBlob
            ? new BlobSource(resourceBlob)
            : new UrlSource(resourceUrl!),
          formats: ALL_FORMATS,
        });

        const videoTrack = await input.getPrimaryVideoTrack();
        if (!videoTrack) {
          input[Symbol.dispose]?.();
          return null;
        }

        const canDecode = await videoTrack.canDecode();
        if (!canDecode) {
          input[Symbol.dispose]?.();
          return null;
        }

        const canvasSize = {
          width: settings.width || 1920,
          height: settings.height || 1080,
        };
        // A presenter overlay carries its transparency in its pixels, colour
        // over matte. Fitted into the canvas here, it was resampled across the
        // seam and drawn as the two halves; at its own size it is unpacked
        // when drawn, as decodeClipFrame and the export do.
        const packed = mediaItem.alphaPacking === ALPHA_MATTE_PACKING;
        const source = {
          width: await videoTrack.getDisplayWidth(),
          height: await videoTrack.getDisplayHeight(),
        };
        const firstPicture = await videoTrack.getFirstTimestamp();
        // Stopped while the file was opened: nobody would close it any more.
        if (!isActive) {
          input[Symbol.dispose]?.();
          return null;
        }
        const transform = (clip.transform as ClipTransform) || DEFAULT_TRANSFORM;
        const width = packed
          ? source.width
          : mediaDecodeWidth(
              source,
              canvasSize,
              transform,
              canvasFitForClip(clip.id, transform),
              clip.keyframes,
            );
        const sink = new CanvasSink(videoTrack, {
          ...(packed ? {} : { width }),
          poolSize: getAdaptivePoolSize(width, (width * source.height) / source.width),
        });

        return {
          input,
          sink,
          mediaId: clip.mediaId,
          clipId: clip.id,
          trackIndex,
          packed,
          firstPicture,
        };
      } catch (error) {
        console.error(
          `[Preview] Failed to init resources for clip ${clip.id}:`,
          error,
        );
        return null;
      }
    };

    const preCacheAllImageBitmaps = async () => {
      const tracks = timelineTracksRef.current;
      const imageTracks = tracks.filter(
        (t) => isImageTrackType(t.type) && !t.hidden,
      );

      for (const track of imageTracks) {
        for (const clip of track.clips) {
          if (imageBitmapCacheRef.current.has(clip.id)) continue;

          const mediaItem = getMediaItem(clip.mediaId);
          if (mediaItem?.type === "image" && mediaItem.blob) {
            try {
              const bitmap = await createImageBitmap(mediaItem.blob);
              imageBitmapCacheRef.current.set(clip.id, bitmap);
            } catch (error) {
              console.warn(
                `[Preview] Failed to pre-cache image clip ${clip.id}:`,
                error,
              );
            }
          }
        }
      }
    };

    const startMultiTrackPlayback = async () => {
      const initialClips = findAllClipsAtTime(playbackStartPosition);
      const activeTextClips = getActiveTextClips(
        allTextClipsRef.current,
        playbackStartPosition,
      );
      const activeShapeClips = getActiveShapeClips(
        allShapeClipsRef.current,
        playbackStartPosition,
      );

      const audioTracks = timelineTracksRef.current.filter(
        (t) => t.type === "audio" && !t.hidden,
      );
      const hasActiveAudioClip = audioTracks.some((track) =>
        track.clips.some(
          (clip) =>
            playbackStartPosition >= clip.startTime &&
            playbackStartPosition < clip.startTime + clip.duration,
        ),
      );

      const hasAnyVisualContent =
        initialClips.length > 0 ||
        activeTextClips.length > 0 ||
        activeShapeClips.length > 0 ||
        scene3dActiveAt(playbackStartPosition);
      const hasAnyContent = hasAnyVisualContent || hasActiveAudioClip;

      if (!hasAnyContent && actualEndTime <= 0) {
        pause();
        return;
      }

      await preCacheAllImageBitmaps();

      for (const { clip, trackIndex } of initialClips) {
        if (!playbackResourcesRef.current.has(clip.id)) {
          const resources = await initClipResources(clip, trackIndex);
          if (resources) {
            playbackResourcesRef.current.set(clip.id, resources);
          }
        }
      }
      // Playback can be stopped, or started anew, during any wait from here on.
      // What comes after the wait may not run then: neither the clock nor the
      // sound may start, and a frame may not be shown or move the playhead.
      if (!isActive) return;

      const hasTextOrShapeContent =
        activeTextClips.length > 0 || activeShapeClips.length > 0;
      if (
        playbackResourcesRef.current.size === 0 &&
        !hasTextOrShapeContent &&
        !hasActiveAudioClip &&
        actualEndTime <= 0
      ) {
        pause();
        return;
      }

      await preDecodeAllAudioBuffers();
      if (!isActive) return;

      if (!audioGraphRef.current) {
        audioGraphRef.current = getRealtimeAudioGraph();
      }
      const audioGraph = audioGraphRef.current;
      audioGraph.setPreviewMuted(isMuted);

      const tracksWithAudio = timelineTracksRef.current.filter(
        (t) => (t.type === "audio" || t.type === "video") && !t.hidden,
      );
      for (const track of tracksWithAudio) {
        audioGraph.createTrack({
          trackId: track.id,
          volume: 1,
          pan: 0,
          muted: track.muted || false,
          solo: track.solo || false,
          effects: [],
        });
      }

      await audioGraph.resume();

      const mainCtx = canvas.getContext("2d");
      if (!mainCtx) {
        console.error("[Preview] Failed to get 2D context");
        pause();
        return;
      }

      if (
        !offscreenCanvasRef.current ||
        offscreenCanvasRef.current.width !== canvas.width ||
        offscreenCanvasRef.current.height !== canvas.height
      ) {
        offscreenCanvasRef.current = new OffscreenCanvas(
          canvas.width,
          canvas.height,
        );
        offscreenCtxRef.current = offscreenCanvasRef.current.getContext(
          "2d",
        ) as OffscreenCanvasRenderingContext2D;
      }

      const ctx = offscreenCtxRef.current as unknown as CanvasRenderingContext2D;
      if (!ctx) {
        console.error("[Preview] Failed to get offscreen 2D context");
        pause();
        return;
      }

      const masterClock = getMasterClock();
      masterClock.setDuration(actualEndTime);
      masterClock.seek(playbackStartPosition);

      audioGraph.seekTo(playbackStartPosition);
      await masterClock.play();
      if (!isActive) {
        masterClock.pause();
        return;
      }
      audioGraph.startScheduler(getAudioClipsForScheduler);

      const frameDuration = 1000 / 30;
      let lastFrameTimestamp = performance.now();
      let frameCount = 0;
      let isProcessingFrame = false;

      const processMultiTrackFrame = async () => {
        if (!isActive) {
          cleanupPlaybackResources();
          masterClock.pause();
          return;
        }

        if (isProcessingFrame) {
          return;
        }
        isProcessingFrame = true;

        const currentPlayhead = masterClock.currentTime;
        let decoded: Array<ImageBitmap | HTMLCanvasElement | OffscreenCanvas> = [];

        try {
          if (currentPlayhead >= actualEndTime) {
            isProcessingFrame = false;
            cleanupPlaybackResources();
            cleanupAudioResources();
            masterClock.stop();
            setPlayheadPosition(0);
            startPositionRef.current = 0;
            pause();
            return;
          }

          if (!masterClock.isPlaying) {
            isProcessingFrame = false;
            cleanupPlaybackResources();
            cleanupAudioResources();
            if (!isScrubbingRef.current) {
              pause();
            }
            return;
          }

          const activeClips = findAllClipsAtTime(currentPlayhead);
          const currentTextClips = getActiveTextClips(
            allTextClipsRef.current,
            currentPlayhead,
          );
          const currentShapeClips = getActiveShapeClips(
            allShapeClipsRef.current,
            currentPlayhead,
          );

          const audioTracksForFrame = timelineTracksRef.current.filter(
            (t) => t.type === "audio" && !t.hidden,
          );
          const hasCurrentAudioClip = audioTracksForFrame.some((track) =>
            track.clips.some(
              (clip) =>
                currentPlayhead >= clip.startTime &&
                currentPlayhead < clip.startTime + clip.duration,
            ),
          );

          const hasVisualContent =
            activeClips.length > 0 ||
            currentTextClips.length > 0 ||
            currentShapeClips.length > 0 ||
            scene3dActiveAt(currentPlayhead) ||
            hasParticlesAt(currentPlayhead);
          const hasAnyContentAtPlayhead =
            hasVisualContent || hasCurrentAudioClip;

          if (scene3dActiveAt(currentPlayhead)) {
            // Pause and export already draw 3D through renderFrameDirectly;
            // the play compositor below never included scene3d, so the avatar
            // vanished for the duration of playback (especially when audio
            // kept the clock running).
            await renderFrameDirectlyRef.current(currentPlayhead);
            if (!isActive) return;
            frameCount++;
            masterClock.reportVideoTime(currentPlayhead);
            const nowMulti = performance.now();
            if (nowMulti - lastPlayheadUpdateRef.current >= PLAYHEAD_UPDATE_THROTTLE_MS) {
              lastPlayheadUpdateRef.current = nowMulti;
              setPlayheadPosition(currentPlayhead);
            }
            const now = performance.now();
            const elapsed = now - lastFrameTimestamp;
            const targetTime = frameDuration / rateRef.current;
            const delay = Math.max(0, targetTime - elapsed);
            lastFrameTimestamp = now;
            isProcessingFrame = false;
            if (isActive) {
              if (delay > 0) {
                setTimeout(() => {
                  if (isActive) {
                    animationRef.current = requestAnimationFrame(
                      processMultiTrackFrame,
                    );
                  }
                }, delay);
              } else {
                animationRef.current = requestAnimationFrame(
                  processMultiTrackFrame,
                );
              }
            }
            return;
          }

          if (!hasAnyContentAtPlayhead) {
            const nextClipTime = findNextClipStartTime(currentPlayhead);
            const nextTextTime = findNextTextClipStartTime(currentPlayhead);
            const nextShapeTime = findNextShapeClipStartTime(currentPlayhead);
            const nextAudioTime = findNextAudioClipStartTime(currentPlayhead);

            const nextTimes = [
              nextClipTime,
              nextTextTime,
              nextShapeTime,
              nextAudioTime,
              nextParticlesAfter(currentPlayhead),
            ].filter((t): t is number => t !== null && t < actualEndTime);
            const nextTime =
              nextTimes.length > 0 ? Math.min(...nextTimes) : null;

            if (nextTime !== null) {
              masterClock.seek(nextTime);
              audioGraph.seekTo(nextTime);
              isProcessingFrame = false;
              animationRef.current = requestAnimationFrame(
                processMultiTrackFrame,
              );
              return;
            } else {
              isProcessingFrame = false;
              cleanupPlaybackResources();
              cleanupAudioResources();
              if (!isScrubbingRef.current) {
                masterClock.stop();
                setPlayheadPosition(0);
                startPositionRef.current = 0;
                pause();
              }
              return;
            }
          }

          // Presenter clips whose live layer is ready are rendered live below;
          // skip decoding their baked overlay video.
          const readyPresenterIds = livePresenterRef.current?.getReadyClipIds();

          for (const { clip, trackIndex } of activeClips) {
            if (readyPresenterIds?.has(clip.id)) continue;
            if (!playbackResourcesRef.current.has(clip.id)) {
              const resources = await initClipResources(clip, trackIndex);
              if (resources) {
                playbackResourcesRef.current.set(clip.id, resources);
              }
            }
          }

          const activeClipIds = new Set(activeClips.map((c) => c.clip.id));
          for (const [clipId, resources] of playbackResourcesRef.current) {
            if (!activeClipIds.has(clipId)) {
              resources.input[Symbol.dispose]?.();
              playbackResourcesRef.current.delete(clipId);
            }
          }

          const sortedClips = [...activeClips].sort(
            (a, b) => b.trackIndex - a.trackIndex,
          );

          const imageClipFrames: Array<{
            clip: (typeof sortedClips)[0]["clip"];
            transform: ClipTransform;
            frame: ImageBitmap;
          }> = [];

          const videoClipPromises: Array<
            Promise<{
              clip: (typeof sortedClips)[0]["clip"];
              transform: ClipTransform;
              frame: ImageBitmap | HTMLCanvasElement | OffscreenCanvas;
            } | null>
          > = [];

          for (const { clip, track } of sortedClips) {
            if (!isActive) continue;
            if (readyPresenterIds?.has(clip.id)) continue;

            const clipLocalTime = currentPlayhead - clip.startTime;

            let transform = getAnimatedTransform(
              (clip.transform as ClipTransform) || DEFAULT_TRANSFORM,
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
              transform = {
                ...transform,
                opacity: transform.opacity * emphasisState.opacity,
                scale: {
                  x:
                    transform.scale.x *
                    emphasisState.scale *
                    emphasisState.scaleX,
                  y:
                    transform.scale.y *
                    emphasisState.scale *
                    emphasisState.scaleY,
                },
                position: {
                  x:
                    transform.position.x + emphasisState.offsetX * canvas.width,
                  y:
                    transform.position.y +
                    emphasisState.offsetY * canvas.height,
                },
                rotation: transform.rotation + emphasisState.rotation,
              };
            }

            if (isImageTrackType(track.type)) {
              const cachedBitmap = imageBitmapCacheRef.current.get(clip.id);
              if (cachedBitmap) {
                imageClipFrames.push({ clip, transform, frame: cachedBitmap });
              }
              continue;
            }

            videoClipPromises.push(
              (async () => {
                const resources = playbackResourcesRef.current.get(clip.id);
                if (!resources) return null;

                const speedEngine = getSpeedEngine();
                const adjustedLocalTime =
                  speedEngine.getSourceTimeAtPlaybackTime(
                    clip.id,
                    clipLocalTime,
                  );
                const mediaTime = (clip.inPoint || 0) + adjustedLocalTime;

                try {
                  // Before the first picture there is none, and the row would be
                  // missing: a paused preview and the export show the first one.
                  const frameResult = await (
                    resources.sink as {
                      getCanvas: (time: number) => Promise<{
                        canvas: HTMLCanvasElement | OffscreenCanvas;
                        timestamp: number;
                        duration: number;
                      } | null>;
                    }
                  ).getCanvas(Math.max(mediaTime, resources.firstPicture));

                  if (!isActive) return null;

                  if (frameResult?.canvas) {
                    let processedFrame:
                      | ImageBitmap
                      | HTMLCanvasElement
                      | OffscreenCanvas = frameResult.canvas;

                    try {
                      let frameBitmap = await createImageBitmap(
                        frameResult.canvas,
                      );
                      if (resources.packed) {
                        // Null when it is not shaped like a packed frame:
                        // drawn opaque then, as the export does.
                        const unpacked = await unpackAlphaMatteFrame(frameBitmap);
                        if (unpacked) {
                          frameBitmap.close();
                          frameBitmap = unpacked;
                        }
                      }
                      processedFrame = await applyEffectsToFrame(
                        clip.id,
                        frameBitmap,
                      );
                      if (processedFrame !== frameBitmap) frameBitmap.close();
                    } catch {}

                    return { clip, transform, frame: processedFrame };
                  }
                } catch (error) {
                  const errorMessage =
                    error instanceof Error ? error.message : String(error);
                  if (errorMessage.includes("disposed") || !isActive) {
                    return null;
                  }
                  console.warn(
                    `[Preview] Failed to get frame for clip ${clip.id}:`,
                    error,
                  );
                }
                return null;
              })(),
            );
          }

          const videoFrameResults = await Promise.all(videoClipPromises);
          const validVideoFrames = videoFrameResults.filter(
            (f): f is NonNullable<typeof f> => f !== null,
          );
          decoded = validVideoFrames.map(({ frame }) => frame);
          // Drawn now, the rows whose picture came too late were missing.
          if (!isActive) return;

          const validFrames = [...imageClipFrames, ...validVideoFrames];

          // A clip whose picture is not decoded yet keeps the last frame up. Where no clip is waited for
          // (only sound, particles or a live presenter here), the frame is drawn, as when paused.
          const awaitsPicture = activeClips.some(
            ({ clip }) => !readyPresenterIds?.has(clip.id),
          );
          if (
            validFrames.length > 0 ||
            currentTextClips.length > 0 ||
            currentShapeClips.length > 0 ||
            !awaitsPicture
          ) {
            const hasVideoFrames = validFrames.length > 0;
            ctx.fillStyle = hasVideoFrames
              ? "#000000"
              : shotstackBackgroundRef.current || "#000000";
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            const activeShapeClips = getActiveShapeClips(
              allShapeClipsRef.current,
              currentPlayhead,
            );
            const activeTextClips = getActiveTextClips(
              allTextClipsRef.current,
              currentPlayhead,
            );
            const tracks = timelineTracksRef.current;

            const clipToTrackIndex = new Map<string, number>();
            tracks.forEach((track, idx) => {
              if (
                (track.type === "video" || isImageTrackType(track.type) || track.type === "presenter") &&
                !track.hidden
              ) {
                for (const clip of track.clips) {
                  clipToTrackIndex.set(clip.id, idx);
                }
              }
            });

            const allRenderableTracks = tracks
              .map((track, idx) => ({ track, originalIndex: idx }))
              .filter(
                ({ track }) =>
                  (track.type === "video" ||
                    isImageTrackType(track.type) ||
                    track.type === "presenter" ||
                    track.type === "text" ||
                    track.type === "graphics") &&
                  !track.hidden,
              )
              .sort((a, b) =>
                compareTrackPaintOrder(
                  { type: a.track.type, index: a.originalIndex },
                  { type: b.track.type, index: b.originalIndex },
                ),
              );

            // GPU compositing merges every layer into one image, so a single
            // clip's mask cannot be applied to the result. Masks are per-clip and
            // canvas-space, so fall back to the CPU path — which cuts each clip
            // individually — whenever a visible clip is masked. Unmasked
            // projects keep the GPU path untouched.
            const anyClipMasked = validFrames.some(({ clip }) =>
              clipHasMasks(clip.id),
            );
            // The GPU branch draws image rows straight to the canvas and lays
            // the composited video, graphics and text over them, so it is only
            // right when every image row with a frame is behind those rows.
            // It has no presenter layer: a presenter frame plays on the CPU
            // branch below, which draws it in its row (it used to be dropped).
            const rowsInOrder = gpuCompositeKeepsRowOrder(
              allRenderableTracks,
              (track, index) =>
                track.type === "video" ||
                track.type === "image" ||
                track.type === "background" ||
                track.type === "presenter"
                  ? validFrames.some(
                      (f) => clipToTrackIndex.get(f.clip.id) === index,
                    )
                  : true,
            );
            const useGPU =
              rendererRef.current &&
              fitsRenderer(rendererRef.current, canvas.width, canvas.height) &&
              !anyClipMasked &&
              rowsInOrder &&
              // It has no blend modes either.
              [
                ...validVideoFrames.map((f) => f.clip),
                ...activeShapeClips,
                ...activeTextClips,
              ].every(isPlainBlend) &&
              validVideoFrames.every(({ clip, transform, frame }) =>
                gpuCompositePlacesFrame(
                  frame,
                  canvas,
                  transform,
                  canvasFitForClip(clip.id, transform),
                ),
              );

            if (useGPU) {
              const gpuLayers: GPULayer[] = [];
              const tempBitmaps: ImageBitmap[] = [];

              for (const { track, originalIndex } of allRenderableTracks) {
                if (track.type === "video") {
                  const trackFrames = validFrames.filter(
                    (f) => clipToTrackIndex.get(f.clip.id) === originalIndex,
                  );
                  for (const { clip, transform, frame } of trackFrames) {
                    if (frame instanceof ImageBitmap) {
                      gpuLayers.push({
                        bitmap: frame,
                        transform,
                        canvasFit: canvasFitForClip(clip.id, transform),
                      });
                    }
                  }
                } else if (isImageTrackType(track.type)) {
                  const trackFrames = validFrames.filter(
                    (f) => clipToTrackIndex.get(f.clip.id) === originalIndex,
                  );
                  for (const { clip, transform, frame } of trackFrames) {
                    drawMaskedFrame(
                      ctx,
                      frame,
                      clip.id,
                      transform,
                      canvas.width,
                      canvas.height,
                      currentPlayhead,
                    );
                  }
                } else if (track.type === "graphics") {
                  const trackShapeClips = activeShapeClips.filter(
                    (sc) => sc.trackId === track.id,
                  );
                  for (const shapeClip of trackShapeClips) {
                    const offscreen = new OffscreenCanvas(
                      canvas.width,
                      canvas.height,
                    );
                    const offCtx = offscreen.getContext("2d");
                    if (offCtx) {
                      renderShapeClipToCanvas(
                        offCtx as unknown as CanvasRenderingContext2D,
                        shapeClip,
                        canvas.width,
                        canvas.height,
                        currentPlayhead,
                      );

                      const bitmap = await createImageBitmap(offscreen);
                      tempBitmaps.push(bitmap);
                      gpuLayers.push({ bitmap, transform: DEFAULT_TRANSFORM });
                    }
                  }
                } else if (track.type === "text") {
                  const trackTextClips = activeTextClips.filter(
                    (tc) => tc.trackId === track.id,
                  );
                  for (const textClip of trackTextClips) {
                    const offscreen = new OffscreenCanvas(
                      canvas.width,
                      canvas.height,
                    );
                    const offCtx = offscreen.getContext("2d");
                    if (offCtx) {
                      renderTextClipToCanvas(
                        offCtx as unknown as CanvasRenderingContext2D,
                        textClip,
                        canvas.width,
                        canvas.height,
                        currentPlayhead,
                      );

                      const bitmap = await createImageBitmap(offscreen);
                      tempBitmaps.push(bitmap);
                      gpuLayers.push({ bitmap, transform: DEFAULT_TRANSFORM });
                    }
                  }
                }
              }

              if (gpuLayers.length > 0) {
                const gpuResult = await renderAllLayersWithGPU(
                  rendererRef.current!,
                  gpuLayers,
                  canvas.width,
                  canvas.height,
                );
                if (gpuResult) {
                  ctx.drawImage(gpuResult, 0, 0);
                  gpuResult.close();
                } else {
                  // Unmasked by construction: this branch is only reachable when
                  // `useGPU` held, which requires that no visible clip has masks.
                  for (const layer of gpuLayers) {
                    drawFrameWithTransform(
                      ctx,
                      layer.bitmap,
                      layer.transform,
                      canvas.width,
                      canvas.height,
                      layer.canvasFit,
                    );
                  }
                }
              }

              for (const bitmap of tempBitmaps) {
                bitmap.close();
              }
            } else {
              for (const { track, originalIndex } of allRenderableTracks) {
                if (track.type === "video" || isImageTrackType(track.type) || track.type === "presenter") {
                  const trackFrames = validFrames.filter(
                    (f) => clipToTrackIndex.get(f.clip.id) === originalIndex,
                  );
                  for (const { clip, transform, frame } of trackFrames) {
                    drawMaskedFrame(
                      ctx,
                      frame,
                      clip.id,
                      transform,
                      canvas.width,
                      canvas.height,
                      currentPlayhead,
                    );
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
                      currentPlayhead,
                    );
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
                      currentPlayhead,
                    );
                  }
                }
              }
            }

            // Composite live AI presenter layer(s) over the tracks.
            if (livePresenterRef.current?.hasReady()) {
              livePresenterRef.current.renderInto(
                ctx,
                { timeline: { tracks: timelineTracksRef.current } },
                currentPlayhead,
                canvas.width,
                canvas.height,
              );
            }

            // Adjustment layers grade what is drawn so far, as in a paused frame.
            await applyAdjustmentLayersToCanvas(ctx, offscreenCanvasRef.current!, currentPlayhead);
            drawPreviewParticles(ctx, currentPlayhead, canvas.width, canvas.height);

            const activeSubtitles = getActiveSubtitles(
              allSubtitlesRef.current,
              currentPlayhead,
            );
            for (const subtitle of activeSubtitles) {
              renderSubtitleToCanvas(
                ctx,
                subtitle,
                canvas.width,
                canvas.height,
                currentPlayhead,
              );
            }

            if (!isActive) return;
            mainCtx.drawImage(offscreenCanvasRef.current!, 0, 0);

            try {
              lastGoodFrameRef.current?.close();
              lastGoodFrameRef.current = await createImageBitmap(offscreenCanvasRef.current!);
            } catch {}
          } else if (lastGoodFrameRef.current) {
            ctx.drawImage(
              lastGoodFrameRef.current,
              0,
              0,
              canvas.width,
              canvas.height,
            );

            const activeSubtitles = getActiveSubtitles(
              allSubtitlesRef.current,
              currentPlayhead,
            );
            for (const subtitle of activeSubtitles) {
              renderSubtitleToCanvas(
                ctx,
                subtitle,
                canvas.width,
                canvas.height,
                currentPlayhead,
              );
            }

            mainCtx.drawImage(offscreenCanvasRef.current!, 0, 0);
          }

          if (!isActive) return;
          frameCount++;
          masterClock.reportVideoTime(currentPlayhead);
          const nowMulti = performance.now();
          if (nowMulti - lastPlayheadUpdateRef.current >= PLAYHEAD_UPDATE_THROTTLE_MS) {
            lastPlayheadUpdateRef.current = nowMulti;
            setPlayheadPosition(currentPlayhead);
          }

          const now = performance.now();
          const elapsed = now - lastFrameTimestamp;
          const targetTime = frameDuration / rateRef.current;

          const delay = Math.max(0, targetTime - elapsed);
          lastFrameTimestamp = now;

          isProcessingFrame = false;

          if (isActive) {
            if (delay > 0) {
              setTimeout(() => {
                if (isActive) {
                  animationRef.current = requestAnimationFrame(
                    processMultiTrackFrame,
                  );
                }
              }, delay);
            } else {
              animationRef.current = requestAnimationFrame(
                processMultiTrackFrame,
              );
            }
          }
        } catch (error) {
          if (!isActive) return;
          isProcessingFrame = false;
          console.error("[Preview] Multi-track frame error:", error);
          cleanupPlaybackResources();
          pause();
        } finally {
          // Up to the size of their source each, 30 times a second: too much to leave to the garbage collector.
          for (const frame of decoded) {
            if (frame instanceof ImageBitmap) frame.close();
          }
        }
      };

      animationRef.current = requestAnimationFrame(processMultiTrackFrame);
    };

    const findNextClipStartTime = (afterTime: number): number | null => {
      const tracks = timelineTracksRef.current;
      const videoTracks = tracks.filter(
        (t) =>
          (t.type === "video" ||
            isImageTrackType(t.type) ||
            t.type === "scene3d" ||
            t.type === "presenter") &&
          !t.hidden,
      );
      let nextStart: number | null = null;

      for (const track of videoTracks) {
        for (const clip of track.clips) {
          if (clip.startTime > afterTime) {
            if (nextStart === null || clip.startTime < nextStart) {
              nextStart = clip.startTime;
            }
          }
        }
      }

      for (const clip of sceneEngine.getAllSceneClips()) {
        if (clip.startTime > afterTime) {
          if (nextStart === null || clip.startTime < nextStart) {
            nextStart = clip.startTime;
          }
        }
      }

      return nextStart;
    };

    const findNextTextClipStartTime = (afterTime: number): number | null => {
      const textClips = allTextClipsRef.current;
      let nextStart: number | null = null;

      for (const clip of textClips) {
        if (clip.startTime > afterTime) {
          if (nextStart === null || clip.startTime < nextStart) {
            nextStart = clip.startTime;
          }
        }
      }

      return nextStart;
    };

    const findNextShapeClipStartTime = (afterTime: number): number | null => {
      const shapeClips = allShapeClipsRef.current;
      let nextStart: number | null = null;

      for (const clip of shapeClips) {
        if (clip.startTime > afterTime) {
          if (nextStart === null || clip.startTime < nextStart) {
            nextStart = clip.startTime;
          }
        }
      }

      return nextStart;
    };

    const findNextAudioClipStartTime = (afterTime: number): number | null => {
      const tracks = timelineTracksRef.current;
      const audioTracks = tracks.filter((t) => t.type === "audio" && !t.hidden);
      let nextStart: number | null = null;

      for (const track of audioTracks) {
        for (const clip of track.clips) {
          if (clip.startTime > afterTime) {
            if (nextStart === null || clip.startTime < nextStart) {
              nextStart = clip.startTime;
            }
          }
        }
      }

      return nextStart;
    };

    const startPlayback = async () => {
      const nativeCheck = canUseNativeVideoPlayback(playbackStartPosition);

      if (nativeCheck.canUse && nativeCheck.clips.length > 0) {
        try {
          nativeCleanup = await startNativeVideoPlayback(
            nativeCheck.clips,
            nativeCheck.imageClips || [],
            playbackStartPosition,
            () => pause(),
            () => isActive,
          );
          return nativeCleanup;
        } catch (error) {
          console.warn(
            "[Preview] Native video playback failed, falling back to MediaBunny:",
            error,
          );
        }
      }
      await startMultiTrackPlayback();
    };

    startPlayback().catch((error) => {
      console.error("[Preview] startPlayback error:", error);
    });

    return () => {
      isActive = false;
      nativePlaybackActiveRef.current = false;
      const masterClock = getMasterClock();
      // Not a paused one: it stands where an earlier playback stopped.
      if (masterClock.isPlaying) {
        startPositionRef.current = masterClock.currentTime;
      }
      if (nativeCleanup) {
        nativeCleanup();
        nativeCleanup = null;
      }
      if (animationRef.current) {
        cancelAnimationFrame(animationRef.current);
        animationRef.current = null;
      }
      if (videoElementRef.current) {
        videoElementRef.current.pause();
        videoElementRef.current.src = "";
        videoElementRef.current = null;
      }
      if (videoUrlRef.current) {
        URL.revokeObjectURL(videoUrlRef.current);
        videoUrlRef.current = null;
      }
      masterClock.pause();
      cleanupAudioResources();
    };
  }, [
    isPlaying,
    canUseNativeVideoPlayback,
    startNativeVideoPlayback,
    actualEndTime,
    setPlayheadPosition,
    pause,
    getMediaItem,
    cleanupPlaybackResources,
    cleanupAudioResources,
    setupAudioFromAudioTrack,
    preDecodeAllAudioBuffers,
    getAudioClipsForScheduler,
    isMuted,
    settings.width,
    settings.height,
    // Refs and state setters are the same every render: listed for the lint, they never re-run this.
    allShapeClipsRef,
    allSubtitlesRef,
    allTextClipsRef,
    animationRef,
    audioGraphRef,
    canvasRef,
    imageBitmapCacheRef,
    isScrubbingRef,
    lastGoodFrameRef,
    lastPlayheadUpdateRef,
    livePresenterRef,
    nativePlaybackActiveRef,
    offscreenCanvasRef,
    offscreenCtxRef,
    playbackResourcesRef,
    rateRef,
    rendererRef,
    renderFrameDirectlyRef,
    shotstackBackgroundRef,
    startPositionRef,
    timelineTracksRef,
    videoElementRef,
    videoUrlRef,
  ]);
}
