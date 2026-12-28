/**
 * Native playback for the preview: video elements play the clips while the canvas draws
 * each frame from them. Called by Preview.tsx and started by the playback loop
 * (use-playback-loop.ts).
 */
import { useCallback, type RefObject } from "react";
import { useProjectStore } from "../../stores/project-store";
import {
  getMasterClock,
  getRealtimeAudioGraph,
  type Effect,
  type AudioClipSchedule,
  type TextClip,
  type Subtitle,
  type Track,
  readClipPan,
  readClipSpeed,
  readTrackPan,
  readTrackVolume,
  type RealtimeAudioGraph,
  type MediaItem,
} from "@actioneditor/core";
import {
  type ClipTransform,
  type GraphicClipUnion,
  DEFAULT_TRANSFORM,
} from "./types";
import {
  getActiveTextClips,
  getActiveShapeClips,
  getActiveSubtitles,
  renderSubtitleToCanvas,
  type drawFrameWithTransform,
  getAnimatedTransform,
  applyEmphasisAnimation,
} from "./canvas-renderers";
import type { LivePresenterLayer } from "./live-presenter-layer";
import { drawPreviewParticles } from "./preview-particles";

/** Playback writes the playhead to the store at most this often (ms), to keep React re-renders down. */
export const PLAYHEAD_UPDATE_THROTTLE_MS = 16;

/** How long (ms) the last picture stays when a clip's video has none yet. */
const HOLD_PICTURE_MS = 500;

export interface NativeVideoPlaybackDeps {
  actualEndTime: number;
  allShapeClipsRef: RefObject<GraphicClipUnion[]>;
  allSubtitles: Subtitle[];
  allTextClipsRef: RefObject<TextClip[]>;
  audioBufferCacheRef: RefObject<Map<string, AudioBuffer>>;
  audioGraphRef: RefObject<RealtimeAudioGraph | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  currentVideoMediaIdRef: RefObject<string | null>;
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
  isMuted: boolean;
  isScrubbingRef: RefObject<boolean>;
  lastPlayheadUpdateRef: RefObject<number>;
  livePresenterRef: RefObject<LivePresenterLayer | null>;
  nativePlaybackActiveRef: RefObject<boolean>;
  preDecodeAllAudioBuffers: () => Promise<void>;
  renderOverlayClipsInTrackOrder: (
    ctx: CanvasRenderingContext2D,
    tracks: Track[],
    shapeClips: GraphicClipUnion[],
    textClips: TextClip[],
    time: number,
    canvasWidth: number,
    canvasHeight: number,
    mode?: "below-video" | "above-video" | "all",
  ) => void;
  setPlayheadPosition: (position: number) => void;
  startPositionRef: RefObject<number>;
  timelineTracks: Track[];
  timelineTracksRef: RefObject<Track[]>;
  videoElementRef: RefObject<HTMLVideoElement | null>;
}

/**
 * Start native video playback using hardware-accelerated video elements (handles multiple clips).
 */
export function useStartNativeVideoPlayback({
  actualEndTime,
  allShapeClipsRef,
  allSubtitles,
  allTextClipsRef,
  audioBufferCacheRef,
  audioGraphRef,
  canvasRef,
  currentVideoMediaIdRef,
  drawMaskedFrame,
  getMediaItem,
  isMuted,
  isScrubbingRef,
  lastPlayheadUpdateRef,
  livePresenterRef,
  nativePlaybackActiveRef,
  preDecodeAllAudioBuffers,
  renderOverlayClipsInTrackOrder,
  setPlayheadPosition,
  startPositionRef,
  timelineTracks,
  timelineTracksRef,
  videoElementRef,
}: NativeVideoPlaybackDeps) {
  return useCallback(
    async (
      clips: Array<{
        clip: (typeof timelineTracks)[0]["clips"][0];
        mediaItem: NonNullable<ReturnType<typeof getMediaItem>>;
      }>,
      imageClips: Array<{
        clip: (typeof timelineTracks)[0]["clips"][0];
        trackIndex: number;
      }>,
      startPosition: number,
      onEnd: () => void,
      /** Whether playback still goes on: it can be stopped, or started anew, while this gets ready. */
      isWanted: () => boolean,
    ): Promise<() => void> => {
      const canvas = canvasRef.current;
      if (!canvas || clips.length === 0) {
        onEnd();
        return () => {};
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) {
        onEnd();
        return () => {};
      }

      nativePlaybackActiveRef.current = true;

      const imageBitmapCache = new Map<string, ImageBitmap>();
      for (const { clip } of imageClips) {
        const mediaItem = getMediaItem(clip.mediaId);
        if (mediaItem?.type === "image" && mediaItem.blob) {
          try {
            const bitmap = await createImageBitmap(mediaItem.blob);
            imageBitmapCache.set(clip.id, bitmap);
          } catch (error) {
            console.warn(`Failed to cache image bitmap for ${clip.id}:`, error);
          }
        }
      }

      await preDecodeAllAudioBuffers();

      const videoCache = new Map<
        string,
        { video: HTMLVideoElement; url: string }
      >();
      const loadPromises: Promise<void>[] = [];

      for (const { clip, mediaItem } of clips) {
        if (!videoCache.has(clip.mediaId) && mediaItem.blob) {
          const url = URL.createObjectURL(mediaItem.blob);
          const video = document.createElement("video");
          video.src = url;
          video.muted = true;
          video.playsInline = true;
          video.preload = "auto";

          videoCache.set(clip.mediaId, { video, url });

          loadPromises.push(
            new Promise<void>((resolve, reject) => {
              video.oncanplay = () => resolve();
              video.onerror = () =>
                reject(new Error(`Video load failed for ${clip.mediaId}`));
              setTimeout(() => resolve(), 5000); // Don't fail on timeout, just continue
            }),
          );
        }
      }

      await Promise.all(loadPromises);

      // Pre-seek each video to its start position so the first frame is
      // decoded and ready before the render loop begins.
      const seekPromises: Promise<void>[] = [];
      for (const { clip } of clips) {
        const entry = videoCache.get(clip.mediaId);
        if (!entry) continue;
        const targetTime = clip.inPoint || 0;
        if (Math.abs(entry.video.currentTime - targetTime) > 0.01) {
          entry.video.currentTime = targetTime;
          seekPromises.push(
            new Promise<void>((resolve) => {
              const onSeeked = () => {
                entry.video.removeEventListener("seeked", onSeeked);
                resolve();
              };
              entry.video.addEventListener("seeked", onSeeked);
              setTimeout(resolve, 500);
            }),
          );
        }
      }
      if (seekPromises.length > 0) await Promise.all(seekPromises);

      /** Lets go of the videos and pictures. */
      const release = () => {
        for (const [, { video, url }] of videoCache) {
          video.pause();
          video.src = "";
          URL.revokeObjectURL(url);
        }
        videoCache.clear();

        for (const [, bitmap] of imageBitmapCache) {
          bitmap.close();
        }
        imageBitmapCache.clear();
      };
      if (!isWanted()) {
        release();
        return release;
      }

      const masterClock = getMasterClock();
      masterClock.setDuration(actualEndTime);
      masterClock.seek(startPosition);

      if (!audioGraphRef.current) {
        audioGraphRef.current = getRealtimeAudioGraph();
      }
      const audioGraph = audioGraphRef.current;
      audioGraph.setPreviewMuted(isMuted);

      const tracksWithAudio = timelineTracks.filter(
        (t) => (t.type === "audio" || t.type === "video") && !t.hidden,
      );
      for (const audioTrack of tracksWithAudio) {
        audioGraph.createTrack({
          trackId: audioTrack.id,
          volume: 1,
          pan: 0,
          muted: audioTrack.muted || false,
          solo: audioTrack.solo || false,
          effects: [],
        });
      }

      await audioGraph.resume();
      audioGraph.seekTo(startPosition);
      await masterClock.play();
      if (!isWanted()) {
        masterClock.pause();
        release();
        return release;
      }
      audioGraph.startScheduler(() => {
        const tracksWithAudio = timelineTracks.filter(
          (t) => (t.type === "audio" || t.type === "video") && !t.hidden,
        );
        const schedules: AudioClipSchedule[] = [];
        for (const track of tracksWithAudio) {
          for (const audioClip of track.clips) {
            const mediaItem = getMediaItem(audioClip.mediaId);
            const hasAudio =
              mediaItem?.type === "audio" ||
              (mediaItem?.type === "video" &&
                mediaItem?.metadata?.channels &&
                mediaItem.metadata.channels > 0);
            if (!hasAudio) continue;

            const audioBuffer = audioBufferCacheRef.current.get(audioClip.mediaId);
            if (audioBuffer) {
              // Effects and volume automation are read here for the same reason the
              // canvas path reads them: leaving them out made a clip's EQ, reverb
              // and ducking audible on the canvas path and silent on this one, for
              // the same project.
              const clipData = useProjectStore.getState().getClip(audioClip.id);
              const { speed, reversed } = readClipSpeed(audioClip);

              schedules.push({
                clipId: audioClip.id,
                trackId: track.id,
                audioBuffer,
                startTime: audioClip.startTime,
                endTime: audioClip.startTime + audioClip.duration,
                mediaOffset: audioClip.inPoint || 0,
                volume: audioClip.volume ?? 1,
                pan: readClipPan(clipData ?? audioClip),
                trackVolume: readTrackVolume(track),
                trackPan: readTrackPan(track),
                effects: (clipData?.audioEffects || []).filter(
                  (e: Effect) => e.enabled,
                ),
                speed: reversed ? -speed : speed,
                volumeAutomation: clipData?.automation?.volume,
              });
            }
          }
        }
        return schedules;
      });

      let isActive = true;
      let rafId: number | null = null;
      let currentClipId: string | null = null;

      const findClipAtTime = (time: number) => {
        for (const { clip, mediaItem } of clips) {
          if (time >= clip.startTime && time < clip.startTime + clip.duration) {
            return { clip, mediaItem };
          }
        }
        return null;
      };

      /** On to the next frame, with the canvas as it is now. */
      const nextFrame = (playhead: number) => {
        const now = performance.now();
        if (now - lastPlayheadUpdateRef.current >= PLAYHEAD_UPDATE_THROTTLE_MS) {
          lastPlayheadUpdateRef.current = now;
          setPlayheadPosition(playhead);
        }
        rafId = requestAnimationFrame(() => {
          drawFrame();
        });
      };
      let pictureAt = performance.now();

      const drawFrame = async () => {
        if (!isActive || !nativePlaybackActiveRef.current) return;

        const currentPlayhead = masterClock.currentTime;

        if (currentPlayhead >= actualEndTime) {
          cleanup();
          setPlayheadPosition(0);
          startPositionRef.current = 0;
          onEnd();
          return;
        }

        if (!masterClock.isPlaying) {
          cleanup();
          if (!isScrubbingRef.current) {
            onEnd();
          }
          return;
        }

        const activeClip = findClipAtTime(currentPlayhead);

        if (!activeClip) {
          ctx.fillStyle = "#000000";
          ctx.fillRect(0, 0, canvas.width, canvas.height);

          const sortedImageClipsNoVideo = [...imageClips].sort(
            (a, b) => b.trackIndex - a.trackIndex,
          );
          for (const { clip: imgClip } of sortedImageClipsNoVideo) {
            if (
              currentPlayhead >= imgClip.startTime &&
              currentPlayhead < imgClip.startTime + imgClip.duration
            ) {
              const bitmap = imageBitmapCache.get(imgClip.id);
              if (bitmap) {
                const latestImgClip = (() => {
                  for (const track of timelineTracksRef.current) {
                    const found = track.clips.find((c) => c.id === imgClip.id);
                    if (found) return found;
                  }
                  return imgClip;
                })();
                const imgClipLocalTime = currentPlayhead - imgClip.startTime;
                const imgTransform = getAnimatedTransform(
                  (latestImgClip.transform as ClipTransform) || DEFAULT_TRANSFORM,
                  latestImgClip.keyframes,
                  imgClipLocalTime,
                );
                drawMaskedFrame(
                  ctx,
                  bitmap,
                  imgClip.id,
                  imgTransform,
                  canvas.width,
                  canvas.height,
                  currentPlayhead,
                );
              }
            }
          }

          const activeShapeClipsNoVideo = getActiveShapeClips(
            allShapeClipsRef.current,
            currentPlayhead,
          );
          const activeTextClipsNoVideo = getActiveTextClips(
            allTextClipsRef.current,
            currentPlayhead,
          );

          if (activeShapeClipsNoVideo.length > 0 || activeTextClipsNoVideo.length > 0) {
            renderOverlayClipsInTrackOrder(
              ctx,
              timelineTracksRef.current,
              activeShapeClipsNoVideo,
              activeTextClipsNoVideo,
              currentPlayhead,
              canvas.width,
              canvas.height,
              "all",
            );
          }

          drawPreviewParticles(ctx, currentPlayhead, canvas.width, canvas.height);

          const activeSubtitlesNoVideo = getActiveSubtitles(
            allSubtitles,
            currentPlayhead,
          );
          for (const subtitle of activeSubtitlesNoVideo) {
            renderSubtitleToCanvas(
              ctx,
              subtitle,
              canvas.width,
              canvas.height,
              currentPlayhead,
            );
          }

          nextFrame(currentPlayhead);
          return;
        }

        const { clip } = activeClip;
        const cached = videoCache.get(clip.mediaId);

        if (!cached) {
          nextFrame(currentPlayhead);
          return;
        }

        const { video } = cached;

        if (currentClipId !== clip.id) {
          currentClipId = clip.id;
          if (video.paused) {
            video.play().catch(() => {});
          }
        }

        const clipLocalTime = currentPlayhead - clip.startTime;
        const targetMediaTime = (clip.inPoint || 0) + clipLocalTime;
        const drift = Math.abs(video.currentTime - targetMediaTime);
        if (drift > 0.1) {
          video.currentTime = targetMediaTime;
        }

        // Moved on to catch up, the video has no picture for a few frames. The
        // last one stays, as clearing the canvas showed a flash of black. Not
        // for long: what lies over a file that cannot be played still plays.
        if (video.readyState >= 2) {
          pictureAt = performance.now();
        } else if (performance.now() - pictureAt < HOLD_PICTURE_MS) {
          nextFrame(currentPlayhead);
          return;
        }

        const latestClip = (() => {
          for (const track of timelineTracksRef.current) {
            const found = track.clips.find((c) => c.id === clip.id);
            if (found) return found;
          }
          return clip;
        })();

        let transform = getAnimatedTransform(
          (latestClip.transform as ClipTransform) || DEFAULT_TRANSFORM,
          latestClip.keyframes,
          clipLocalTime,
        );

        if (latestClip.emphasisAnimation && latestClip.emphasisAnimation.type !== "none") {
          const emphasisState = applyEmphasisAnimation(
            latestClip.emphasisAnimation,
            clipLocalTime,
          );
          transform = {
            ...transform,
            opacity: transform.opacity * emphasisState.opacity,
            scale: {
              x: transform.scale.x * emphasisState.scale * emphasisState.scaleX,
              y: transform.scale.y * emphasisState.scale * emphasisState.scaleY,
            },
            position: {
              x: transform.position.x + emphasisState.offsetX * canvas.width,
              y: transform.position.y + emphasisState.offsetY * canvas.height,
            },
            rotation: transform.rotation + emphasisState.rotation,
          };
        }

        ctx.fillStyle = "#000000";
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        // Sort by track index descending (higher index = background = render first)
        const sortedImageClips = [...imageClips].sort(
          (a, b) => b.trackIndex - a.trackIndex,
        );
        for (const { clip: imgClip } of sortedImageClips) {
          if (
            currentPlayhead >= imgClip.startTime &&
            currentPlayhead < imgClip.startTime + imgClip.duration
          ) {
            const bitmap = imageBitmapCache.get(imgClip.id);
            if (bitmap) {
              const latestImgClip = (() => {
                for (const track of timelineTracksRef.current) {
                  const found = track.clips.find((c) => c.id === imgClip.id);
                  if (found) return found;
                }
                return imgClip;
              })();
              const imgClipLocalTime = currentPlayhead - imgClip.startTime;
              const imgTransform = getAnimatedTransform(
                (latestImgClip.transform as ClipTransform) || DEFAULT_TRANSFORM,
                latestImgClip.keyframes,
                imgClipLocalTime,
              );
              drawMaskedFrame(
                ctx,
                bitmap,
                imgClip.id,
                imgTransform,
                canvas.width,
                canvas.height,
                currentPlayhead,
              );
            }
          }
        }

        const allShapeClipsData = allShapeClipsRef.current;
        const activeShapeClips = getActiveShapeClips(
          allShapeClipsData,
          currentPlayhead,
        );
        const activeTextClips = getActiveTextClips(
          allTextClipsRef.current,
          currentPlayhead,
        );

        // Skip the baked presenter overlay when its live layer is ready.
        const nativeReadyPresenterIds = livePresenterRef.current?.getReadyClipIds();
        if (!nativeReadyPresenterIds?.has(clip.id)) {
          // Only draw the video when it has at least one decoded frame
          // (readyState >= HAVE_CURRENT_DATA). Otherwise drawImage draws
          // black, which is the root cause of the flash-of-black on play.
          if (video.readyState >= 2) {
            drawMaskedFrame(
              ctx,
              video,
              clip.id,
              transform,
              canvas.width,
              canvas.height,
              currentPlayhead,
            );
          }
        }

        // Use CPU canvas2D for all overlays - more reliable than GPU compositing
        // Render all text/graphics overlays (they're above the video since backgrounds are separate)
        if (activeShapeClips.length > 0 || activeTextClips.length > 0) {
          renderOverlayClipsInTrackOrder(
            ctx,
            timelineTracksRef.current,
            activeShapeClips,
            activeTextClips,
            currentPlayhead,
            canvas.width,
            canvas.height,
            "all",
          );
        }

        // Composite live AI presenter layer(s) over the video + overlays.
        if (livePresenterRef.current?.hasReady()) {
          livePresenterRef.current.renderInto(
            ctx,
            { timeline: { tracks: timelineTracksRef.current } },
            currentPlayhead,
            canvas.width,
            canvas.height,
          );
        }

        drawPreviewParticles(ctx, currentPlayhead, canvas.width, canvas.height);

        const activeSubtitles = getActiveSubtitles(
          allSubtitles,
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

        nextFrame(currentPlayhead);
      };

      const cleanup = () => {
        isActive = false;
        nativePlaybackActiveRef.current = false;
        if (rafId) cancelAnimationFrame(rafId);
        release();
        videoElementRef.current = null;
        currentVideoMediaIdRef.current = null;
        masterClock.stop();
        audioGraph.stopScheduler();
      };

      rafId = requestAnimationFrame(() => { drawFrame(); });

      return cleanup;
    },
    [
      actualEndTime,
      allSubtitles,
      getMediaItem,
      isMuted,
      preDecodeAllAudioBuffers,
      setPlayheadPosition,
      timelineTracks,
      // Refs and state setters are the same every render: listed for the lint, they never re-run this.
      allShapeClipsRef,
      allTextClipsRef,
      audioBufferCacheRef,
      audioGraphRef,
      canvasRef,
      currentVideoMediaIdRef,
      isScrubbingRef,
      lastPlayheadUpdateRef,
      livePresenterRef,
      nativePlaybackActiveRef,
      startPositionRef,
      timelineTracksRef,
      videoElementRef,
    ],
  );
}
