import React, {
  useRef,
  useEffect,
  useCallback,
  useState,
  useMemo,
} from "react";
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  Monitor,
  Maximize2,
  Minimize2,
  Loader2,
  ZoomIn,
  Grid3x3,
  Ruler,
  MoreHorizontal,
  Check,
} from "lucide-react";
import { IconButton } from "@actioneditor/ui";
import { useTranslations } from "use-intl";
import { useCondenseLevel } from "../hooks/useCondenseLevel";
import { useProjectStore } from "../stores/project-store";
import { useTimelineStore } from "../stores/timeline-store";
import { useUIStore } from "../stores/ui-store";
import { useThemeStore } from "../stores/theme-store";
import { useShotstackMetadataStore } from "../stores/shotstack-metadata-store";
import { getRenderBridge } from "../bridges/render-bridge";
import {
  defaultMotionPathPoints,
  getMotionPath,
  motionPathClip as motionPathClipFor,
  applyCanvasEdit,
  beginCanvasEdit,
  type CanvasEdit,
  setMotionPath,
} from "../bridges/motion-path-bridge";
import {
  RendererFactory,
  type Renderer,
  isWebGPUSupported,
  getSpeedEngine,
  getMasterClock,
  getRealtimeAudioGraph,
  getParticleEngine,
  type Effect,
  type AudioClipSchedule,
  type TextClip,
  type ShapeClip,
  type SVGClip,
  type StickerClip,
  type LottieClip,
  type PluginClip,
  type Subtitle,
  type Track,
  type Transform,
  type BezierPath,
  type MaskEngine,
  sceneEngine,
  drawClipWithMasks,
  getVideoEngine,
  isImageTrackType,
  compareTrackPaintOrder,
  readClipPan,
  readClipSpeed,
  readTrackPan,
  readTrackVolume,
  ALPHA_MATTE_PACKING,
  type CanvasFit,
  clipHonorsCanvasFit,
  drawnMediaBox,
  normalizeCanvasFit,
} from "@actioneditor/core";
import { onFontsSettled } from "@/lib/fonts/web-fonts";
import { unpackAlphaMatteFrame } from "./preview/alpha-matte-frame";
import { pluginClipKindName } from "../services/plugins/clip-kind-names";
import { GRAPHIC_BASE_PX, estimateTextSize, graphicHitBox, isFrameSizedGraphic, pointInHitBox, textHitBox } from "./preview/hit-boxes";
import { useEngineStore } from "../stores/engine-store";
import {
  type HandlePosition,
  type InteractionMode,
  type ClipTransform,
  DEFAULT_TRANSFORM,
  formatTime,
  renderTextClipToCanvas,
  getActiveTextClips,
  getActiveShapeClips,
  renderShapeClipToCanvas,
  applyCardClipMask,
  getActiveSubtitles,
  renderSubtitleToCanvas,
  computeCaptionRect,
  drawFrameWithTransform,
  applyEffectsToFrame,
  applyAdjustmentLayersToCanvas,
  getTransitionAtTime,
  setImageLoadCallback,
  setMissingClipKindLabel,
  renderTransitionFrame,
  getAnimatedTransform,
  applyEmphasisAnimation,
  CropModeView,
  MaskDrawOverlay,
  MotionPathOverlay,
  ParticleRenderer,
  LivePresenterLayer,
  renderScene3DTrackToCanvas,
} from "./preview/index";
import {
  gpuCompositeKeepsRowOrder,
  nativePlaybackKeepsRowOrder,
} from "./preview/playback-order";
import { type OverlayPress, SelectionOverlay } from "./preview/SelectionOverlay";
import { ProcessingOverlay } from "./ProcessingOverlay";
import { TargetPickOverlay } from "./motion/TargetPickOverlay";
import type { MotionPathConfig, MotionPathNode, Keyframe } from "@actioneditor/core";
import { themeColor } from "./theme-color";

/** Everything that lives on a `graphics` track and draws through one renderer. */
type GraphicClipUnion = ShapeClip | SVGClip | StickerClip | LottieClip | PluginClip;

const getAdaptivePoolSize = (width: number, height: number): number => {
  const pixels = width * height;
  if (pixels >= 3840 * 2160) return 6;
  if (pixels >= 2560 * 1440) return 5;
  if (pixels >= 1920 * 1080) return 4;
  return 3;
};

// Quantize a value (in project pixels) to the nearest multiple of `grid`.
const snapPx = (px: number, grid: number): number =>
  grid > 0 ? Math.round(px / grid) * grid : px;

interface GPULayer {
  bitmap: ImageBitmap;
  transform: ClipTransform;
  /** The fit the 2D fallback draws this layer with (contain when unset). */
  canvasFit?: CanvasFit;
}

const renderFrameWithGPU = async (
  renderer: Renderer,
  frame: ImageBitmap,
  transform: ClipTransform,
  _canvasWidth: number,
  _canvasHeight: number,
): Promise<ImageBitmap | null> => {
  try {
    const device = renderer.getDevice();
    if (!device) {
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
  _canvasWidth: number,
  _canvasHeight: number,
): Promise<ImageBitmap | null> => {
  try {
    const device = renderer.getDevice();

    if (!device || layers.length === 0) {
      return null;
    }

    renderer.beginFrame();

    const textures: ReturnType<typeof renderer.createTextureFromImage>[] = [];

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

    for (const texture of textures) {
      renderer.releaseTexture(texture);
    }

    return result;
  } catch (e) {
    console.error("[renderAllLayersWithGPU] Error:", e);
    return null;
  }
};

interface ClipWithPlaceholder {
  isPlaceholder?: boolean;
}

export const Preview: React.FC<{ readOnly?: boolean }> = ({ readOnly = false }) => {
  const t = useTranslations("preview");
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const animationRef = useRef<number | null>(null);
  const renderBridgeInitialized = useRef<boolean>(false);
  const lastGoodFrameRef = useRef<ImageBitmap | null>(null);
  const offscreenCanvasRef = useRef<OffscreenCanvas | null>(null);
  const offscreenCtxRef = useRef<OffscreenCanvasRenderingContext2D | null>(
    null,
  );

  // Native video element for hardware-accelerated playback (much faster for 4K)
  const videoElementRef = useRef<HTMLVideoElement | null>(null);
  const videoUrlRef = useRef<string | null>(null);
  const currentVideoMediaIdRef = useRef<string | null>(null);
  const nativePlaybackActiveRef = useRef<boolean>(false);

  const audioSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const audioGraphRef = useRef<ReturnType<typeof getRealtimeAudioGraph> | null>(
    null,
  );
  const audioBufferCacheRef = useRef<Map<string, AudioBuffer>>(new Map());

  const rendererRef = useRef<Renderer | null>(null);
  const rendererInitializedRef = useRef<boolean>(false);

  const [isMuted, setIsMuted] = useState(false);
  const [isRenderBridgeReady, setIsRenderBridgeReady] = useState(false);
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const [rendererType, setRendererType] = useState<string>("none");
  const [isMaximized, setIsMaximized] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [zoomLevel, setZoomLevel] = useState(0);
  const [showZoomMenu, setShowZoomMenu] = useState(false);
  const [showControlsMenu, setShowControlsMenu] = useState(false);
  // The controls row condenses by its own width (the center column narrows as
  // panels open): 1 drops the renderer badge and tightens spacing, 2 moves
  // guides/snap/volume into "…", 3 moves zoom there too, 4 hides the timecode
  // (the timeline toolbar shows it as well), 5 moves full screen and maximize.
  const controlsRowRef = useRef<HTMLDivElement | null>(null);
  const controlsLevel = useCondenseLevel(controlsRowRef, 5);
  // Escape closes the zoom and "…" menus, the keyboard path for their
  // click-outside backdrops.
  useEffect(() => {
    if (!showZoomMenu && !showControlsMenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setShowZoomMenu(false);
      setShowControlsMenu(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [showZoomMenu, showControlsMenu]);
  const videoAreaRef = useRef<HTMLDivElement>(null);
  const [videoAreaSize, setVideoAreaSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const el = videoAreaRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const { width, height } = entries[0].contentRect;
      setVideoAreaSize({ width, height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const ZOOM_OPTIONS = [
    { label: t("controls.fit"), value: 0 },
    { label: "25%", value: 0.25 },
    { label: "50%", value: 0.5 },
    { label: "75%", value: 0.75 },
    { label: "100%", value: 1 },
    { label: "125%", value: 1.25 },
    { label: "150%", value: 1.5 },
    { label: "200%", value: 2 },
  ];


  const isDark = useThemeStore((state) => state.isDark);

  // Canvas interaction state for resize/move
  const [interactionMode, setInteractionMode] =
    useState<InteractionMode>("none");
  const [activeHandle, setActiveHandle] = useState<HandlePosition | null>(null);
  // Free-drag caption placement (self-contained, separate from the clip/text/shape
  // interaction state machine since captions only translate, never resize).
  const [isDraggingCaption, setIsDraggingCaption] = useState(false);
  const captionDragRafRef = useRef<number | null>(null);
  const [lockAspectRatio, setLockAspectRatio] = useState(true);
  const interactionStartRef = useRef<{
    x: number;
    y: number;
    transform: { x: number; y: number; scaleX: number; scaleY: number };
    /** A clip with position or scale keyframes: what the drag began with. */
    edit?: CanvasEdit | null;
  } | null>(null);
  const pendingTransformRef = useRef<{
    clipId: string;
    transform: {
      position?: { x: number; y: number };
      scale?: { x: number; y: number };
    };
  } | null>(null);
  const rafIdRef = useRef<number | null>(null);

  // Track if we're currently interacting to prevent re-renders during resize/move
  const isInteractingRef = useRef<boolean>(false);
  // Throttle store updates during interaction (update at most every 32ms ~30fps)
  const lastStoreUpdateRef = useRef<number>(0);
  const STORE_UPDATE_THROTTLE_MS = 32;
  // Throttle playhead updates during playback to reduce React re-renders
  const lastPlayheadUpdateRef = useRef<number>(0);
  const PLAYHEAD_UPDATE_THROTTLE_MS = 16;
  // Live transform state for immediate visual feedback during interaction
  const [liveTransform, setLiveTransform] = useState<{
    position: { x: number; y: number };
    scale: { x: number; y: number };
  } | null>(null);

  // Track interaction target type (video clip or text clip)
  const [interactionTargetType, setInteractionTargetType] = useState<
    "clip" | "text-clip" | "shape-clip" | null
  >(null);
  const interactionTargetIdRef = useRef<string | null>(null);
  // The pointer moving or resizing: a second finger neither moves nor ends it.
  const interactionPointerIdRef = useRef<number | null>(null);

  // Video element cache for native hardware-accelerated frame decoding (thumbnails/scrubbing)
  // Much more reliable than MediaBunny's CanvasSink for random-access seeking
  const videoElementCacheRef = useRef<
    Map<string, { video: HTMLVideoElement; url: string; lastUsed: number }>
  >(new Map());

  // Warn at most once per media item when streaming its frames from the remote
  // URL fails (typically missing CORS headers / HTTP range support), so the
  // otherwise-silent "black frame until the blob hydrates" path is diagnosable.
  const urlStreamWarnedRef = useRef<Set<string>>(new Set());

  // Persistent decoder cache for efficient playback (legacy - kept for fallback)
  const decoderCacheRef = useRef<
    Map<
      string,
      {
        input: { [Symbol.dispose]?: () => void };
        sink: unknown;
        mediaId: string;
        lastUsed: number;
      }
    >
  >(new Map());

  // Track canvas size changes for resize handles positioning.
  //
  // Only the on-screen size is tracked here. The offscreen canvas the frame is
  // composed on matches the canvas's own resolution (the project size), and
  // the render paths size it themselves. This observer used to replace it with
  // one at the CSS size whenever the element was laid out: the first layout
  // lands while the first frame of a reopened project is still decoding, so
  // that render drew into the old canvas and then copied the new, empty one
  // to the screen, and the preview stayed black until a seek drew again.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        setCanvasSize({ width, height });
      }
    });

    resizeObserver.observe(canvas);
    return () => resizeObserver.disconnect();
  }, []);

  // Project store - subscribe to the entire project to ensure re-renders
  // when any part of the project changes (including clips)
  const project = useProjectStore((state) => state.project);
  const getMediaItem = useProjectStore((state) => state.getMediaItem);

  // Get text clips from TitleEngine
  const getTitleEngine = useEngineStore((state) => state.getTitleEngine);
  const rawTextClips = useMemo(() => {
    const titleEngine = getTitleEngine();
    return titleEngine?.getAllTextClips() || [];
  }, [getTitleEngine, project.modifiedAt]);

  const mergeEntries = useShotstackMetadataStore((s) => s.metadata.merge);
  const shotstackBackground = useShotstackMetadataStore((s) => s.metadata.background);

  useEffect(() => {
    const engine = getTitleEngine();
    engine?.setMergeFields(mergeEntries);
  }, [getTitleEngine, mergeEntries]);

  const allTextClips = useMemo(() => {
    if (!mergeEntries || mergeEntries.length === 0) return rawTextClips;
    const mergeMap = new Map(
      mergeEntries.map((m) => [m.find.toUpperCase(), m.replace ?? ""]),
    );
    if (mergeMap.size === 0) return rawTextClips;
    return rawTextClips.map((clip) => {
      const original = clip.text;
      if (!original || !original.includes("{{")) return clip;
      const resolved = original.replace(
        /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g,
        (match, key) => {
          const val = mergeMap.get(key.toUpperCase());
          return val !== undefined && val !== "" ? val : match;
        },
      );
      return resolved === original ? clip : { ...clip, text: resolved };
    });
  }, [rawTextClips, mergeEntries]);

  const getGraphicsEngine = useEngineStore((state) => state.getGraphicsEngine);
  const allShapeClips = useMemo(() => {
    const graphicsEngine = getGraphicsEngine();
    const shapes = graphicsEngine?.getAllShapeClips() || [];
    const svgs = graphicsEngine?.getAllSVGClips() || [];
    const stickers = graphicsEngine?.getAllStickerClips() || [];
    const lotties = graphicsEngine?.getAllLottieClips() || [];
    const plugins = graphicsEngine?.getAllPluginClips() || [];
    return [...shapes, ...svgs, ...stickers, ...lotties, ...plugins];
  }, [getGraphicsEngine, project.modifiedAt]);

  const allSubtitles = useMemo(() => {
    const subs = project.timeline.subtitles || [];
    // Respect captions track visibility — if all captions tracks are hidden, don't show subtitles
    const captionsTracks = project.timeline.tracks.filter((t) => t.type === "captions");
    if (captionsTracks.length > 0 && captionsTracks.every((t) => t.hidden)) {
      return [];
    }
    return subs;
  }, [project.timeline.subtitles, project.timeline.tracks]);

  const updateClipTransform = useProjectStore(
    (state) => state.updateClipTransform,
  );
  const updateTextTransform = useProjectStore(
    (state) => state.updateTextTransform,
  );
  const updateShapeTransform = useProjectStore(
    (state) => state.updateShapeTransform,
  );
  const updateCaptionGroup = useProjectStore(
    (state) => state.updateCaptionGroup,
  );
  const timelineTracks = project.timeline.tracks;
  const settings = project.settings;

  const effectiveZoom = (() => {
    if (zoomLevel !== 0) return zoomLevel;
    const { width: areaW, height: areaH } = videoAreaSize;
    if (areaW === 0 || areaH === 0) return 0.5;
    const padding = 32;
    const availW = areaW - padding * 2;
    const availH = areaH - padding * 2;
    const aspect = settings.width / settings.height;
    const fitByHeight = availH / 450;
    const fitByWidth = availW / (450 * aspect);
    return Math.min(fitByHeight, fitByWidth, 2);
  })();

  const fitFrameStyle = useMemo(() => {
    const aspect = settings.width / settings.height;
    const { width: availW, height: availH } = videoAreaSize;
    if (availW > 0 && availH > 0) {
      let height = availH;
      let width = height * aspect;
      if (width > availW) {
        width = availW;
        height = width / aspect;
      }
      return {
        width: `${width}px`,
        height: `${height}px`,
        flexShrink: 0 as const,
      };
    }
    return {
      aspectRatio: `${settings.width} / ${settings.height}`,
      maxWidth: "100%",
      maxHeight: "100%",
      width: "auto",
      height: "auto",
      flexShrink: 0 as const,
    };
  }, [settings.width, settings.height, videoAreaSize]);

  // Clips whose own fit decides their size on the canvas: footage on a video
  // track (see `clipHonorsCanvasFit`). Every other media clip is contained, as
  // in the export. A ref, so the stable draw callbacks read the current set.
  const mediaItems = project.mediaLibrary.items;
  const fitHonoringClipIds = useMemo(() => {
    const mediaTypes = new Map(mediaItems.map((m) => [m.id, m.type]));
    const ids = new Set<string>();
    for (const track of timelineTracks) {
      for (const clip of track.clips) {
        if (clipHonorsCanvasFit(track.type, mediaTypes.get(clip.mediaId))) {
          ids.add(clip.id);
        }
      }
    }
    return ids;
  }, [timelineTracks, mediaItems]);
  const fitHonoringClipIdsRef = useRef(fitHonoringClipIds);
  fitHonoringClipIdsRef.current = fitHonoringClipIds;
  const canvasFitForClip = useCallback(
    (clipId: string, transform: { fitMode?: string } | undefined): CanvasFit =>
      fitHonoringClipIdsRef.current.has(clipId)
        ? normalizeCanvasFit(transform?.fitMode)
        : "contain",
    [],
  );

  // Keep a ref to timelineTracks for use in playback effect without causing re-runs
  const timelineTracksRef = useRef(timelineTracks);
  useEffect(() => {
    timelineTracksRef.current = timelineTracks;
  }, [timelineTracks]);

  // Live AI presenter layer (Feature 4 / 4b): rebuilds the avatar / talking
  // object as a playhead-driven layer from the persisted ext, replacing the
  // baked overlay clip in the editor preview (the baked WebM still exports).
  const livePresenterRef = useRef<LivePresenterLayer | null>(null);
  useEffect(() => {
    const layer = new LivePresenterLayer(useShotstackMetadataStore);
    livePresenterRef.current = layer;
    return () => {
      layer.dispose();
      livePresenterRef.current = null;
    };
  }, []);
  // Reconcile renderers when clips change (add/remove) or the project reloads.
  useEffect(() => {
    void livePresenterRef.current?.sync({ timeline: { tracks: timelineTracks } });
  }, [timelineTracks]);

  // Keep a ref to allTextClips for use in playback effect
  const allTextClipsRef = useRef(allTextClips);
  useEffect(() => {
    allTextClipsRef.current = allTextClips;
  }, [allTextClips]);

  const allShapeClipsRef = useRef(allShapeClips);
  useEffect(() => {
    allShapeClipsRef.current = allShapeClips;
  }, [allShapeClips]);

  // Keep a ref to shotstackBackground for use in playback rAF callbacks
  const shotstackBackgroundRef = useRef(shotstackBackground);
  useEffect(() => {
    shotstackBackgroundRef.current = shotstackBackground;
  }, [shotstackBackground]);

  // Keep a ref to allSubtitles for use in playback effect
  const allSubtitlesRef = useRef(allSubtitles);
  useEffect(() => {
    allSubtitlesRef.current = allSubtitles;
  }, [allSubtitles]);

  // Keep a ref to isScrubbing for use in playback loop
  const isScrubbingRef = useRef(false);

  const selectedItems = useUIStore((state) => state.selectedItems);
  const selectItem = useUIStore((state) => state.select);
  const clearSelection = useUIStore((state) => state.clearSelection);
  const cropMode = useUIStore((state) => state.cropMode);
  const cropClipId = useUIStore((state) => state.cropClipId);
  const setCropMode = useUIStore((state) => state.setCropMode);
  const exportState = useUIStore((state) => state.exportState);
  const motionPathMode = useUIStore((state) => state.motionPathMode);
  const motionPathClipId = useUIStore((state) => state.motionPathClipId);
  const maskDrawMode = useUIStore((state) => state.maskDrawMode);
  const maskDrawClipId = useUIStore((state) => state.maskDrawClipId);
  const setMaskDrawMode = useUIStore((state) => state.setMaskDrawMode);
  const noteDrawnMask = useUIStore((state) => state.noteDrawnMask);
  const canvasSnap = useUIStore((state) => state.canvasSnap);
  const toggleCanvasSnap = useUIStore((state) => state.toggleCanvasSnap);
  const canvasGuides = useUIStore((state) => state.canvasGuides);
  const toggleCanvasGuides = useUIStore((state) => state.toggleCanvasGuides);
  // Active alignment guide lines (normalized 0-1 canvas coords) shown while
  // dragging. Cleared on mouse up.
  const [activeGuides, setActiveGuides] = useState<{
    xs: number[];
    ys: number[];
  } | null>(null);

  const {
    playheadPosition,
    playbackState,
    playbackRate,
    isScrubbing,
    pause,
    togglePlayback,
    seekTo,
    seekRelative,
    setPlayheadPosition,
  } = useTimelineStore();

  useEffect(() => {
    isScrubbingRef.current = isScrubbing;
  }, [isScrubbing]);

  const isPlaying = playbackState === "playing";

  // Any clip that can have a path: media, titles, shapes, SVG and stickers
  // (the bridge knows each kind). Titles and graphics are not on the timeline's
  // tracks, which is where this used to look, so their editor never opened.
  const motionPathClip = React.useMemo(() => {
    if (!motionPathMode || !motionPathClipId) return null;
    return motionPathClipFor(motionPathClipId);
    // project.modifiedAt: a title's or a graphic's timing lives in its engine.
  }, [motionPathMode, motionPathClipId, project.timeline.tracks, project.modifiedAt]);

  const [motionPathConfig, setMotionPathConfig] = React.useState<MotionPathConfig | null>(null);

  // Local state is the live value during a drag; the bridge is where it lands.
  // This used to be the only state there was, so entering edit mode showed an
  // empty path for a clip that already had one, and a dragged point was gone the
  // moment the overlay unmounted.
  React.useEffect(() => {
    if (!motionPathClip) {
      setMotionPathConfig(null);
      return;
    }
    const existing = getMotionPath(motionPathClip.id);
    setMotionPathConfig({
      clipId: motionPathClip.id,
      enabled: true,
      pathType: existing?.pathType ?? "bezier",
      points: existing?.points ?? defaultMotionPathPoints(motionPathClip.id),
      showPath: existing?.showPath ?? true,
      autoOrient: existing?.autoOrient ?? false,
      alignOrigin: existing?.alignOrigin ?? [0.5, 0.5],
    });
    // By id: the clip's facts are read again on every project change, and a
    // new object for the same clip must not reset a path being dragged.
  }, [motionPathClip?.id]);

  /**
   * Commit the edited path a moment after the last change, so one drag is one
   * undo step rather than one per mouse-move.
   */
  const motionPathCommitRef = React.useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const commitMotionPath = React.useCallback((config: MotionPathConfig) => {
    if (motionPathCommitRef.current) clearTimeout(motionPathCommitRef.current);
    motionPathCommitRef.current = setTimeout(() => {
      motionPathCommitRef.current = null;
      setMotionPath(config.clipId, config);
    }, 350);
  }, []);

  React.useEffect(() => {
    return () => {
      if (motionPathCommitRef.current) clearTimeout(motionPathCommitRef.current);
    };
  }, []);

  const handleMotionPathPointMove = React.useCallback(
    (index: number, x: number, y: number) => {
      setMotionPathConfig((prev) => {
        if (!prev) return prev;
        const newPoints = [...prev.points];
        newPoints[index] = { ...newPoints[index], x, y };
        const next = { ...prev, points: newPoints };
        commitMotionPath(next);
        return next;
      });
    },
    [commitMotionPath]
  );

  const handleMotionPathPointAdd = React.useCallback(
    (point: MotionPathNode) => {
      setMotionPathConfig((prev) => {
        if (!prev) return prev;
        const newPoints = [...prev.points, point].sort((a, b) => a.time - b.time);
        const next = { ...prev, points: newPoints };
        commitMotionPath(next);
        return next;
      });
    },
    [commitMotionPath]
  );

  const getMaskEngine = useEngineStore((state) => state.getMaskEngine);
  const maskEngineRef = useRef<MaskEngine | null>(null);

  // Resolve the shared mask engine once, keep its raster size aligned with the
  // project canvas (mask paths are normalized, so a stale size would distort
  // them), and hand it to the export renderer so both cut clips identically.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const engine = await getMaskEngine();
        if (cancelled) return;
        maskEngineRef.current = engine;
        engine.resize(settings.width, settings.height);
        getVideoEngine().setMaskEngine(engine);
      } catch (err) {
        console.error("[Preview] Failed to initialize mask engine", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getMaskEngine, settings.width, settings.height]);

  /**
   * Draws a clip frame, cut to the clip's masks when it has any. Masks are
   * canvas-space, so they must apply after the transform; `drawClipWithMasks`
   * only pays for isolation when masks exist.
   */
  const drawMaskedFrame = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      frame: ImageBitmap | OffscreenCanvas | HTMLCanvasElement | HTMLVideoElement,
      clipId: string,
      transform: Parameters<typeof drawFrameWithTransform>[2],
      canvasWidth: number,
      canvasHeight: number,
      time: number,
    ) => {
      drawClipWithMasks(
        ctx,
        {
          maskEngine: maskEngineRef.current,
          clipId,
          canvasWidth,
          canvasHeight,
          time,
        },
        (drawCtx) =>
          drawFrameWithTransform(
            drawCtx as CanvasRenderingContext2D,
            frame,
            transform,
            canvasWidth,
            canvasHeight,
            canvasFitForClip(clipId, transform),
          ),
      );
    },
    [canvasFitForClip],
  );

  /** True when a clip has masks, so a caller can pick a mask-aware draw path. */
  const clipHasMasks = useCallback((clipId: string) => {
    const engine = maskEngineRef.current;
    if (!engine) return false;
    return engine.getMasksForClip(clipId).length > 0;
  }, []);

  /**
   * Cuts an already-composited, canvas-sized image to a clip's masks.
   *
   * The GPU path returns the clip already positioned by its transform, so unlike
   * {@link drawMaskedFrame} this blits with an identity transform and only
   * applies the mask.
   */
  const drawMaskedComposite = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      image: ImageBitmap | OffscreenCanvas | HTMLCanvasElement,
      clipId: string,
      canvasWidth: number,
      canvasHeight: number,
      time: number,
    ) => {
      drawClipWithMasks(
        ctx,
        { maskEngine: maskEngineRef.current, clipId, canvasWidth, canvasHeight, time },
        (drawCtx) => {
          drawCtx.drawImage(image, 0, 0);
        },
      );
    },
    [],
  );

  const handleMaskDrawCommit = React.useCallback(
    async (path: BezierPath) => {
      const clipId = maskDrawClipId;
      // Leave draw mode first: committing is async, and staying armed would let a
      // second stroke start against a mask that is already being created.
      setMaskDrawMode(false);
      if (!clipId) return;
      try {
        const maskEngine = await getMaskEngine();
        const mask = maskEngine.createDrawnMask(clipId, path);
        noteDrawnMask(mask.id);
      } catch (err) {
        console.error("[Preview] Failed to create drawn mask", err);
      }
    },
    [maskDrawClipId, setMaskDrawMode, getMaskEngine, noteDrawnMask],
  );

  const handleMaskDrawCancel = React.useCallback(() => {
    setMaskDrawMode(false);
  }, [setMaskDrawMode]);

  const handleMotionPathPointRemove = React.useCallback(
    (index: number) => {
      setMotionPathConfig((prev) => {
        if (!prev) return prev;
        const newPoints = prev.points.filter((_, i) => i !== index);
        const next = { ...prev, points: newPoints };
        commitMotionPath(next);
        return next;
      });
    },
    [commitMotionPath]
  );

  const handleMotionPathControlPointMove = React.useCallback(
    (pointIndex: number, handleType: "cp1" | "cp2", x: number, y: number) => {
      setMotionPathConfig((prev) => {
        if (!prev) return prev;
        const newPoints = [...prev.points];
        const point = newPoints[pointIndex];
        // Copied rather than mutated: the old code wrote through to the point
        // object React was still holding, so the change did not always render.
        newPoints[pointIndex] = {
          ...point,
          controlPoints: {
            cp1: point.controlPoints?.cp1 ?? { x: point.x, y: point.y },
            cp2: point.controlPoints?.cp2 ?? { x: point.x, y: point.y },
            [handleType]: { x, y },
          } as MotionPathNode["controlPoints"],
        };
        const next = { ...prev, points: newPoints };
        commitMotionPath(next);
        return next;
      });
    },
    [commitMotionPath]
  );

  const particleEngine = React.useMemo(() => getParticleEngine(), []);
  const [particleUpdateTrigger, setParticleUpdateTrigger] = React.useState(
    () => particleEngine.getChangeVersion()
  );

  React.useEffect(() => {
    const unsubscribe = particleEngine.onEffectsChange(() => {
      setParticleUpdateTrigger(particleEngine.getChangeVersion());
    });
    return unsubscribe;
  }, [particleEngine]);

  const particleEffects = React.useMemo(() => {
    return particleEngine.getAllEffects();
  }, [particleEngine, particleUpdateTrigger]);

  // Calculate the actual end time for playback (where clips actually end)
  // This needs to recalculate whenever the timeline changes
  // Includes video/audio/image clips, text clips, and shape clips
  const actualEndTime = React.useMemo(() => {
    const tracks = project.timeline.tracks;
    let maxEnd = 0;

    for (const track of tracks) {
      if (track.type === "background") continue;
      for (const clip of track.clips) {
        if (clip.duration >= 3600) continue;
        const end = clip.startTime + clip.duration;
        if (end > maxEnd) maxEnd = end;
      }
    }

    for (const textClip of allTextClips) {
      if (textClip.duration >= 3600) continue;
      const end = textClip.startTime + textClip.duration;
      if (end > maxEnd) maxEnd = end;
    }

    for (const shapeClip of allShapeClips) {
      if (shapeClip.duration >= 3600) continue;
      const end = shapeClip.startTime + shapeClip.duration;
      if (end > maxEnd) maxEnd = end;
    }

    return maxEnd;
  }, [project.timeline.tracks, allTextClips, allShapeClips]);

  // RenderBridge is guaranteed to be initialized before Preview renders (see EditorInterface)
  useEffect(() => {
    if (renderBridgeInitialized.current) return;

    const bridge = getRenderBridge();
    if (canvasRef.current) {
      bridge.setCanvas(canvasRef.current);
    }
    renderBridgeInitialized.current = true;
    setIsRenderBridgeReady(true);
  }, []);

  useEffect(() => {
    return () => {
      for (const entry of decoderCacheRef.current.values()) {
        entry.input[Symbol.dispose]?.();
      }
      decoderCacheRef.current.clear();

      for (const entry of videoElementCacheRef.current.values()) {
        entry.video.src = "";
        URL.revokeObjectURL(entry.url);
      }
      videoElementCacheRef.current.clear();

      if (videoElementRef.current) {
        videoElementRef.current.pause();
        videoElementRef.current.src = "";
        videoElementRef.current = null;
      }
      if (videoUrlRef.current) {
        URL.revokeObjectURL(videoUrlRef.current);
        videoUrlRef.current = null;
      }
      currentVideoMediaIdRef.current = null;
    };
  }, []);

  // Set canvas internal resolution ONLY when project settings change
  // This follows the WebGPU best practice of keeping internal resolution fixed
  // and using CSS/transforms for display scaling (prevents flickering during resize)
  // Using useLayoutEffect to ensure canvas size is set before first paint
  React.useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // Always ensure canvas has correct size
    if (canvas.width !== settings.width || canvas.height !== settings.height) {
      canvas.width = settings.width;
      canvas.height = settings.height;
    }
  }, [settings.width, settings.height]);

  useEffect(() => {
    if (isRenderBridgeReady && canvasRef.current) {
      const bridge = getRenderBridge();
      bridge.setCanvas(canvasRef.current);
    }
  }, [isRenderBridgeReady]);

  /**
   * Initialize WebGPU renderer for GPU-accelerated rendering (once on mount)
   */
  useEffect(() => {
    if (rendererInitializedRef.current || !canvasRef.current) return;

    const initializeRenderer = async () => {
      try {
        const canvas = canvasRef.current;
        if (!canvas) return;

        const factory = RendererFactory.getInstance();
        const renderer = await factory.createRenderer({
          canvas,
          width: settings.width,
          height: settings.height,
          preferredRenderer: isWebGPUSupported() ? "webgpu" : "canvas2d",
        });

        rendererRef.current = renderer;
        rendererInitializedRef.current = true;
        setRendererType(renderer.type);

        renderer.onDeviceLost(() => {
          console.warn("[Preview] GPU device lost, attempting recovery...");
          renderer.recreateDevice().then((success) => {
            if (!success) {
              console.error("[Preview] Failed to recover GPU device");
              setRendererType("canvas2d");
            }
          });
        });
      } catch (error) {
        console.warn("[Preview] Failed to initialize GPU renderer:", error);
        setRendererType("canvas2d");
      }
    };

    initializeRenderer();

    return () => {
      if (rendererRef.current) {
        rendererRef.current.destroy();
        rendererRef.current = null;
        rendererInitializedRef.current = false;
      }
    };
  }, []);

  /**
   * Handle canvas resize events
   *
   * Update preview at 60fps when dragging to resize
   */
  useEffect(() => {
    if (rendererRef.current && canvasRef.current) {
      const canvas = canvasRef.current;
      if (
        canvas.width !== settings.width ||
        canvas.height !== settings.height
      ) {
        rendererRef.current.resize(settings.width, settings.height);
      }
    }
  }, [settings.width, settings.height]);

  const rateRef = useRef(playbackRate);
  const startPositionRef = useRef(playheadPosition);

  // MediaBunny playback resources - map of clipId to resources for multi-track playback
  const playbackResourcesRef = useRef<
    Map<
      string,
      {
        input: { [Symbol.dispose]?: () => void };
        sink: unknown;
        mediaId: string;
        clipId: string;
        trackIndex: number;
        /** Transparency packed into the pixels: decoded whole, then unpacked. */
        packed?: boolean;
      }
    >
  >(new Map());

  const imageBitmapCacheRef = useRef<Map<string, ImageBitmap>>(new Map());

  useEffect(() => {
    rateRef.current = playbackRate;
  }, [playbackRate]);

  useEffect(() => {
    if (!isPlaying) {
      startPositionRef.current = playheadPosition;
    }
  }, [isPlaying, playheadPosition]);

  const cleanupPlaybackResources = useCallback(() => {
    const resources = playbackResourcesRef.current;
    for (const [, resource] of resources) {
      resource.input[Symbol.dispose]?.();
    }
    playbackResourcesRef.current = new Map();

    for (const [, bitmap] of imageBitmapCacheRef.current) {
      bitmap.close();
    }
    imageBitmapCacheRef.current = new Map();
  }, []);

  const cleanupAudioResources = useCallback(() => {
    if (audioSourceRef.current) {
      try {
        audioSourceRef.current.stop();
      } catch {
        // Ignore errors if already stopped
      }
      audioSourceRef.current.disconnect();
      audioSourceRef.current = null;
    }
    if (audioGraphRef.current) {
      audioGraphRef.current.stopScheduler();
      audioGraphRef.current.stopAllClips();
    }
  }, []);

  useEffect(() => {
    if (gainNodeRef.current) {
      gainNodeRef.current.gain.value = isMuted ? 0 : 1;
    }
    if (audioGraphRef.current) {
      audioGraphRef.current.setPreviewMuted(isMuted);
    }
  }, [isMuted]);

  /**
   * Render overlay clips (text and shapes) respecting proper z-ordering with video/image tracks.
   * Track order determines layering: lower track index = rendered on top.
   *
   * @param mode - "below-video" renders only overlays that should appear below video tracks
   * "above-video" renders only overlays that should appear above video tracks
   * "all" renders all overlays (legacy behavior for when no video is present)
   */
  const renderOverlayClipsInTrackOrder = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      tracks: Track[],
      shapeClips: GraphicClipUnion[],
      textClips: TextClip[],
      time: number,
      canvasWidth: number,
      canvasHeight: number,
      mode: "below-video" | "above-video" | "all" = "all",
    ) => {
      const videoImageTrackIndices = tracks
        .map((t, idx) => ({ track: t, originalIndex: idx }))
        .filter(
          ({ track }) =>
            (track.type === "video" || isImageTrackType(track.type) || track.type === "presenter") && !track.hidden,
        )
        .map(({ originalIndex }) => originalIndex);

      const lowestVideoIndex =
        videoImageTrackIndices.length > 0
          ? Math.min(...videoImageTrackIndices)
          : Infinity;
      const highestVideoIndex =
        videoImageTrackIndices.length > 0
          ? Math.max(...videoImageTrackIndices)
          : -1;

      const overlayTracksWithIndex = tracks
        .map((t, idx) => ({ track: t, originalIndex: idx }))
        .filter(
          ({ track }) =>
            (track.type === "text" || track.type === "graphics") &&
            !track.hidden,
        );

      const tracksToRender = overlayTracksWithIndex.filter(
        ({ originalIndex }) => {
          if (mode === "below-video") {
            return originalIndex > highestVideoIndex;
          } else if (mode === "above-video") {
            return originalIndex < lowestVideoIndex;
          }
          return true;
        },
      );

      tracksToRender.sort((a, b) =>
        compareTrackPaintOrder(
          { type: a.track.type, index: a.originalIndex },
          { type: b.track.type, index: b.originalIndex },
        ),
      );

      // Track whether we've applied a clip mask from a background
      // rounded rectangle (mimics ShotStack's compositing behaviour).
      let appliedClipMask = false;

      for (const { track } of tracksToRender) {
        if (track.type === "graphics") {
          const trackShapeClips = shapeClips.filter(
            (sc) => sc.trackId === track.id,
          );
          for (const shapeClip of trackShapeClips) {
            renderShapeClipToCanvas(
              ctx,
              shapeClip,
              canvasWidth,
              canvasHeight,
              time,
            );

            // After rendering the first rounded rectangle, set a clip
            // path so inner elements are masked by the card's corners.
            // Handles both shape clips (cornerRadius) and SVG clips (<rect rx>).
            if (!appliedClipMask) {
              let clipRadius = 0;
              const t = shapeClip.transform;

              if (
                "shapeType" in shapeClip &&
                shapeClip.shapeType === "rectangle" &&
                (shapeClip as any).style?.cornerRadius > 0
              ) {
                clipRadius = (shapeClip as any).style.cornerRadius;
              } else if (
                (shapeClip as any).type === "svg" &&
                (shapeClip as any).svgContent
              ) {
                const rxMatch = ((shapeClip as any).svgContent as string).match(
                  /\brx=[\"']?(\d+(?:\.\d+)?)/,
                );
                if (rxMatch) clipRadius = parseFloat(rxMatch[1]);
              }

              if (clipRadius > 0) {
                const baseSize = Math.min(canvasWidth, canvasHeight) * 0.15;
                const halfSize = baseSize / 2;
                const posX = t.position.x * canvasWidth;
                const posY = t.position.y * canvasHeight;

                ctx.save();
                ctx.translate(posX, posY);
                ctx.rotate((t.rotation * Math.PI) / 180);
                ctx.scale(t.scale.x, t.scale.y);
                ctx.beginPath();
                const sx = t.scale.x;
                const sy = t.scale.y;
                const compensated =
                  sx !== 0 && sy !== 0 && Math.abs(sx - sy) > 0.001
                    ? [{ x: clipRadius / sx, y: clipRadius / sy }]
                    : [Math.min(clipRadius, halfSize)];
                ctx.roundRect(
                  -halfSize,
                  -halfSize,
                  baseSize,
                  baseSize,
                  compensated,
                );
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.clip();
                appliedClipMask = true;
              }
            }
          }
        } else if (track.type === "text") {
          const trackTextClips = textClips.filter(
            (tc) => tc.trackId === track.id,
          );
          for (const textClip of trackTextClips) {
            renderTextClipToCanvas(
              ctx,
              textClip,
              canvasWidth,
              canvasHeight,
              time,
            );
          }
        }
      }

      // Restore clip mask if one was applied
      if (appliedClipMask) {
        ctx.restore();
      }
    },
    [],
  );

  /**
   * Set up audio playback from the AUDIO TRACK at a given timeline position
   * Uses RealtimeAudioGraph for real-time audio effects (reverb, delay, EQ, compressor)
   *
   * Audio effects can be on either:
   * 1. The audio clip on the audio track (preferred)
   * 2. A linked video clip on the video track (same mediaId, same startTime)
   *
   * @param timelinePosition - The current position in the timeline
   */
  const setupAudioFromAudioTrack = useCallback(
    async (timelinePosition: number): Promise<void> => {
      const tracks = timelineTracksRef.current;
      const audioTracks = tracks.filter((t) => t.type === "audio" && !t.hidden);
      const videoTracks = tracks.filter(
        (t) => (t.type === "video" || isImageTrackType(t.type)) && !t.hidden,
      );

      if (!audioGraphRef.current) {
        audioGraphRef.current = getRealtimeAudioGraph();
      }
      const audioGraph = audioGraphRef.current;
      audioGraph.setPreviewMuted(isMuted);

      const projectStore = useProjectStore.getState();
      const speedEngine = getSpeedEngine();
      const scheduledClips: AudioClipSchedule[] = [];

      for (const audioTrack of audioTracks) {
        audioGraph.createTrack({
          trackId: audioTrack.id,
          volume: readTrackVolume(audioTrack),
          pan: readTrackPan(audioTrack),
          muted: audioTrack.muted || false,
          solo: audioTrack.solo || false,
          effects: [],
        });

        if (audioTrack.muted) {
          continue;
        }

        for (const audioClip of audioTrack.clips) {
          const clipEnd = audioClip.startTime + audioClip.duration;

          if (
            timelinePosition >= audioClip.startTime &&
            timelinePosition < clipEnd
          ) {
            const mediaItem = getMediaItem(audioClip.mediaId);
            if (!mediaItem?.blob) {
              continue;
            }

            let audioBuffer = audioBufferCacheRef.current.get(
              audioClip.mediaId,
            );
            if (!audioBuffer) {
              try {
                const audioContext = audioGraph.getAudioContext();
                const arrayBuffer = await mediaItem.blob.arrayBuffer();
                audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
                audioBufferCacheRef.current.set(audioClip.mediaId, audioBuffer);
              } catch (error) {
                console.warn(
                  `[Preview] Failed to decode audio for clip ${audioClip.id}:`,
                  error,
                );
                continue;
              }
            }

            const audioClipData = projectStore.getClip(audioClip.id);
            let audioEffects = audioClipData?.audioEffects || [];

            if (audioEffects.length === 0) {
              for (const videoTrack of videoTracks) {
                for (const videoClip of videoTrack.clips) {
                  if (
                    videoClip.mediaId === audioClip.mediaId &&
                    Math.abs(videoClip.startTime - audioClip.startTime) < 0.01
                  ) {
                    const videoClipData = projectStore.getClip(videoClip.id);
                    const linkedEffects = videoClipData?.audioEffects || [];
                    if (linkedEffects.length > 0) {
                      audioEffects = linkedEffects;
                      break;
                    }
                  }
                }
                if (audioEffects.length > 0) break;
              }
            }

            const enabledEffects = audioEffects.filter(
              (e: Effect) => e.enabled,
            );

            // The chain goes on the schedule and the graph builds it per clip.
            // Pushing it onto the track (as this used to) applied one clip's EQ
            // to every clip on the track and rebuilt the track's whole node
            // graph mid-playback for each clip whose effects differed.

            const clipLocalTime = timelinePosition - audioClip.startTime;
            // Via the shared reader: speed is stored both on the clip and in the
            // SpeedEngine, and the Speed Ramping panel only writes the engine.
            const { speed, reversed } = readClipSpeed(audioClip);

            let mediaOffset = (audioClip.inPoint || 0) + clipLocalTime;
            if (reversed) {
              mediaOffset = audioBuffer.duration - mediaOffset;
              mediaOffset = Math.max(0, mediaOffset);
            }

            scheduledClips.push({
              clipId: audioClip.id,
              trackId: audioTrack.id,
              audioBuffer,
              startTime: audioClip.startTime,
              endTime: clipEnd,
              mediaOffset,
              volume: audioClip.volume ?? 1,
              pan: readClipPan(audioClip),
              trackVolume: readTrackVolume(audioTrack),
              trackPan: readTrackPan(audioTrack),
              effects: enabledEffects,
              // Negative plays the buffer backwards; the graph samples the ramp
              // curve from here and carries the sign through.
              speed: reversed ? -speed : speed,
            });
          }
        }
      }

      if (scheduledClips.length > 0) {
        await audioGraph.resume();
        audioGraph.scheduleClips(scheduledClips);
      }
    },
    [getMediaItem, isMuted],
  );

  const preDecodeAllAudioBuffers = useCallback(async (): Promise<void> => {
    const tracks = timelineTracksRef.current;
    const audioTracks = tracks.filter((t) => t.type === "audio" && !t.hidden);
    const videoTracks = tracks.filter(
      (t) => (t.type === "video" || isImageTrackType(t.type)) && !t.hidden,
    );

    if (!audioGraphRef.current) {
      audioGraphRef.current = getRealtimeAudioGraph();
    }
    const audioGraph = audioGraphRef.current;
    const audioContext = audioGraph.getAudioContext();

    const allTracks = [...audioTracks, ...videoTracks];

    for (const track of allTracks) {
      for (const clip of track.clips) {
        if (audioBufferCacheRef.current.has(clip.mediaId)) {
          continue;
        }

        const mediaItem = getMediaItem(clip.mediaId);
        if (!mediaItem?.blob) {
          continue;
        }

        try {
          const arrayBuffer = await mediaItem.blob.arrayBuffer();
          const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
          audioBufferCacheRef.current.set(clip.mediaId, audioBuffer);
        } catch {
        }
      }
    }
  }, [getMediaItem]);

  const getAudioClipsForScheduler = useCallback(
    (time: number): AudioClipSchedule[] => {
      const tracks = timelineTracksRef.current;
      const tracksWithAudio = tracks.filter(
        (t) => (t.type === "audio" || t.type === "video") && !t.hidden && !t.muted,
      );
      const schedules: AudioClipSchedule[] = [];
      const projectStore = useProjectStore.getState();

      for (const track of tracksWithAudio) {
        for (const clip of track.clips) {
          const clipEnd = clip.startTime + clip.duration;
          if (clipEnd <= time || clip.startTime > time + 1) {
            continue;
          }

          const audioBuffer = audioBufferCacheRef.current.get(clip.mediaId);
          if (!audioBuffer) {
            continue;
          }

          const clipData = projectStore.getClip(clip.id);
          const audioEffects = (clipData?.audioEffects || []).filter(
            (e: Effect) => e.enabled,
          );

          const { speed, reversed } = readClipSpeed(clip);

          schedules.push({
            clipId: clip.id,
            trackId: track.id,
            audioBuffer,
            startTime: clip.startTime,
            endTime: clipEnd,
            mediaOffset: clip.inPoint || 0,
            volume: clip.volume ?? 1,
            pan: readClipPan(clipData ?? clip),
            trackVolume: readTrackVolume(track),
            trackPan: readTrackPan(track),
            effects: audioEffects,
            speed: reversed ? -speed : speed,
            volumeAutomation: clipData?.automation?.volume,
          });
        }
      }

      return schedules;
    },
    [],
  );

  /**
   * Decode a single frame from a clip at a specific time using native video element
   * Native video elements provide reliable hardware-accelerated random-access seeking
   */
  const decodeClipFrame = useCallback(
    async (
      clip: {
        id: string;
        mediaId: string;
        startTime: number;
        inPoint?: number;
      },
      time: number,
      canvasWidth: number,
      canvasHeight: number,
    ): Promise<ImageBitmap | null> => {
      const mediaItem = getMediaItem(clip.mediaId);
      if (!mediaItem) return null;

      // During background media hydration a video item may not have its blob
      // yet. Fall back to streaming frames from the remote URL so the current
      // frame still renders instead of showing black until the download lands.
      const decodeBlob = mediaItem.blob;
      const decodeUrl = decodeBlob ? null : mediaItem.originalUrl;
      if (!decodeBlob && !decodeUrl) return null;

      if (mediaItem.type === "image") {
        if (!decodeBlob) return null;
        try {
          return await createImageBitmap(decodeBlob);
        } catch {
          return null;
        }
      }

      try {
        const clipLocalTime = time - clip.startTime;
        const speedEngine = getSpeedEngine();
        const adjustedLocalTime = speedEngine.getSourceTimeAtPlaybackTime(
          clip.id,
          clipLocalTime,
        );
        const mediaTime = (clip.inPoint || 0) + adjustedLocalTime;

        const cacheKey = clip.mediaId;
        let cached = videoElementCacheRef.current.get(cacheKey);

        if (!cached) {
          // Prefer the local blob; otherwise stream from the remote URL while
          // the blob hydrates in the background. (revokeObjectURL on a non-blob
          // URL is a harmless no-op, so the existing cache cleanup is safe.)
          const url = decodeBlob ? URL.createObjectURL(decodeBlob) : decodeUrl!;
          const video = document.createElement("video");
          video.src = url;
          video.muted = true;
          video.playsInline = true;
          video.preload = "auto";
          video.crossOrigin = "anonymous";

          await new Promise<void>((resolve, reject) => {
            const timeoutId = setTimeout(
              () => reject(new Error("Video load timeout")),
              decodeBlob ? 25_000 : 45_000,
            );
            video.onloadedmetadata = () => {
              clearTimeout(timeoutId);
              resolve();
            };
            video.onerror = () => {
              clearTimeout(timeoutId);
              reject(new Error("Video load failed"));
            };
          });

          cached = { video, url, lastUsed: Date.now() };
          videoElementCacheRef.current.set(cacheKey, cached);

          if (videoElementCacheRef.current.size > 8) {
            let oldestKey = "";
            let oldestTime = Infinity;
            for (const [key, entry] of videoElementCacheRef.current.entries()) {
              if (entry.lastUsed < oldestTime) {
                oldestTime = entry.lastUsed;
                oldestKey = key;
              }
            }
            if (oldestKey) {
              const oldEntry = videoElementCacheRef.current.get(oldestKey);
              if (oldEntry) {
                oldEntry.video.src = "";
                URL.revokeObjectURL(oldEntry.url);
                videoElementCacheRef.current.delete(oldestKey);
              }
            }
          }
        }

        cached.lastUsed = Date.now();
        const { video } = cached;

        const clampedTime = Math.max(
          0,
          Math.min(mediaTime, video.duration - 0.001),
        );
        if (Math.abs(video.currentTime - clampedTime) > 0.01) {
          video.currentTime = clampedTime;
          await new Promise<void>((resolve) => {
            const onSeeked = () => {
              video.removeEventListener("seeked", onSeeked);
              resolve();
            };
            video.addEventListener("seeked", onSeeked);
            setTimeout(resolve, 500);
          });
        } else if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
          // A clip added at the playhead's own time needs no seek, but a video
          // that has only its metadata has no frame to grab yet: the grab below
          // failed, the fallback label went up, and nothing redrew until the
          // user scrubbed. Give it the first frame's load before grabbing.
          await new Promise<void>((resolve) => {
            const onLoaded = () => {
              video.removeEventListener("loadeddata", onLoaded);
              resolve();
            };
            video.addEventListener("loadeddata", onLoaded);
            setTimeout(resolve, 500);
          });
        }


        // A presenter overlay carries its transparency in its pixels, because the
        // encoder that baked it has no alpha channel. Unpack it here, or the
        // matte below the picture gets drawn as if it were picture.
        if (mediaItem.alphaPacking === ALPHA_MATTE_PACKING) {
          const unpacked = await unpackAlphaMatteFrame(video);
          if (unpacked) return unpacked;
        }

        // Return raw frame at native video resolution — let drawFrameWithTransform
        // handle crop, scaling, and canvas fitting. Letterboxing here breaks crop
        // keyframes because crop coordinates reference source pixels, not the
        // letterboxed canvas.
        return await createImageBitmap(video);
      } catch {
        const cached = videoElementCacheRef.current.get(clip.mediaId);
        if (cached) {
          cached.video.src = "";
          URL.revokeObjectURL(cached.url);
          videoElementCacheRef.current.delete(clip.mediaId);
        }
        // If we were streaming from the remote URL (no blob yet), the most
        // common cause is the media host not sending CORS headers or not
        // supporting HTTP range requests. Surface it once so a persistent black
        // frame during hydration is diagnosable rather than silent.
        if (!decodeBlob && decodeUrl && !urlStreamWarnedRef.current.has(clip.mediaId)) {
          urlStreamWarnedRef.current.add(clip.mediaId);
          console.warn(
            `[Preview] Failed to stream frames from remote URL for media ${clip.mediaId} ` +
              `while its blob hydrates. Check that the media host sends CORS headers ` +
              `(Access-Control-Allow-Origin) and supports HTTP range requests. ` +
              `Falling back to black until the download completes.`,
          );
        }
        return null;
      }
    },
    [getMediaItem],
  );

  /**
   * One side of a cross-clip transition: the decoded frame with its look
   * applied, drawn onto a transparent canvas-sized layer with the clip's
   * keyframed + emphasis transform, its fit and its masks — the same draw as
   * normal playback, read at the time clamped into the clip.
   */
  const placeTransitionSide = useCallback(
    async (
      clipId: string,
      frame: ImageBitmap,
      time: number,
      tracks: typeof timelineTracks,
      canvasWidth: number,
      canvasHeight: number,
    ): Promise<ImageBitmap> => {
      let processed = frame;
      try {
        const effected = await applyEffectsToFrame(clipId, frame);
        if (effected.width > 0 && effected.height > 0) processed = effected;
      } catch {}

      let clip: (typeof timelineTracks)[number]["clips"][number] | undefined;
      for (const track of tracks) {
        clip = track.clips.find((c) => c.id === clipId);
        if (clip) break;
      }

      const layer = new OffscreenCanvas(canvasWidth, canvasHeight);
      const layerCtx = layer.getContext(
        "2d",
      ) as unknown as CanvasRenderingContext2D;
      if (clip && layerCtx) {
        const clipLocalTime = Math.min(
          Math.max(time - clip.startTime, 0),
          clip.duration,
        );
        let transform = getAnimatedTransform(
          clip.transform as ClipTransform,
          clip.keyframes,
          clipLocalTime,
        );
        if (clip.emphasisAnimation && clip.emphasisAnimation.type !== "none") {
          const emphasis = applyEmphasisAnimation(
            clip.emphasisAnimation,
            clipLocalTime,
          );
          transform = {
            ...transform,
            opacity: transform.opacity * emphasis.opacity,
            scale: {
              x: transform.scale.x * emphasis.scale * emphasis.scaleX,
              y: transform.scale.y * emphasis.scale * emphasis.scaleY,
            },
            position: {
              x: transform.position.x + emphasis.offsetX * canvasWidth,
              y: transform.position.y + emphasis.offsetY * canvasHeight,
            },
            rotation: transform.rotation + emphasis.rotation,
          };
        }
        drawMaskedFrame(
          layerCtx,
          processed,
          clipId,
          transform,
          canvasWidth,
          canvasHeight,
          clip.startTime + clipLocalTime,
        );
      } else if (layerCtx) {
        // Not on the timeline any more (a stale transition): draw it
        // contained rather than not at all.
        drawFrameWithTransform(
          layerCtx,
          processed,
          undefined,
          canvasWidth,
          canvasHeight,
        );
      }
      return createImageBitmap(layer);
    },
    [drawMaskedFrame],
  );

  // Render a single frame using MediaBunny (for scrubbing/seeking)
  const renderFrameDirectly = useCallback(
    async (time: number): Promise<boolean> => {
      const canvas = canvasRef.current;
      if (!canvas) return false;

      if (canvas.width === 0 || canvas.height === 0) {
        canvas.width = settings.width;
        canvas.height = settings.height;
      }

      const mainCtx = canvas.getContext("2d");
      if (!mainCtx) return false;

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

      // This render awaits decodes, and another render can swap the ref in the
      // meantime, so it composes on and copies out this one canvas throughout.
      const offscreen = offscreenCanvasRef.current;
      const ctx =
        offscreenCtxRef.current as unknown as CanvasRenderingContext2D;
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
            activeTextClips.length > 0)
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
      if (ctx && offscreen) {
        await applyAdjustmentLayersToCanvas(
          ctx,
          offscreen,
          time,
        );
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

      if (hasRenderedFrame && offscreen) {
        mainCtx.clearRect(0, 0, canvas.width, canvas.height);
        mainCtx.drawImage(offscreen, 0, 0);
      }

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
    ],
  );

  const renderFrameDirectlyRef = useRef(renderFrameDirectly);
  useEffect(() => {
    renderFrameDirectlyRef.current = renderFrameDirectly;
  }, [renderFrameDirectly]);

  const isPlayingRef = useRef(isPlaying);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  const playheadPositionRef = useRef(playheadPosition);
  useEffect(() => {
    playheadPositionRef.current = playheadPosition;
  }, [playheadPosition]);

  useEffect(() => {
    setImageLoadCallback(() => {
      if (!isPlayingRef.current) {
        renderFrameDirectlyRef.current(playheadPositionRef.current);
      }
    });
    return () => setImageLoadCallback(null);
  }, []);

  // The box drawn for a clip whose kind is not installed.
  useEffect(() => {
    // A desktop plugin's kind whose plugin is off: its own name, and which plugin to start.
    setMissingClipKindLabel((kind) => {
      const named = pluginClipKindName(kind);
      return named
        ? t("missingClipKindPluginOff", { kind: named.label, plugin: named.plugin })
        : t("missingClipKind", { kind });
    });
  }, [t]);

  // A font that arrives while the preview is paused (a title's face, a
  // ShotStack name's, a graphic's inlined one) left the frame on screen in its
  // fallback until the next seek, though the export draws the real face.
  useEffect(
    () =>
      onFontsSettled(() => {
        if (!isPlayingRef.current) {
          renderFrameDirectlyRef.current(playheadPositionRef.current);
        }
      }),
    [],
  );

  const renderFallbackFrame = useCallback(
    (time: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      if (canvas.width === 0 || canvas.height === 0) {
        canvas.width = settings.width;
        canvas.height = settings.height;
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      // The empty preview is part of the editor, so it takes the theme's grays.
      const emptyBg = shotstackBackground || themeColor(canvas, "--gray-1");
      const emptyText = themeColor(canvas, "--gray-8");
      const textPrimary = themeColor(canvas, "--gray-12");
      const textSecondary = themeColor(canvas, "--gray-11");

      const activeShapeClips = getActiveShapeClips(allShapeClips, time);
      const activeTextClips = getActiveTextClips(allTextClips, time);

      const videoTracks = timelineTracks.filter(
        (t) => (t.type === "video" || isImageTrackType(t.type)) && !t.hidden,
      );

      const hasVideoContent = videoTracks.some((track) =>
        track.clips.some(
          (clip) =>
            time >= clip.startTime && time < clip.startTime + clip.duration,
        ),
      );

      ctx.fillStyle = hasVideoContent
        ? "#000000"
        : emptyBg;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      let hasRenderedContent = false;

      const allRenderableTracks = timelineTracks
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

      for (const { track } of allRenderableTracks) {
        if (track.type === "video" || isImageTrackType(track.type) || track.type === "presenter") {
          for (const clip of track.clips) {
            const clipStart = clip.startTime;
            const clipEnd = clip.startTime + clip.duration;

            if (time >= clipStart && time < clipEnd) {
              const mediaItem = getMediaItem(clip.mediaId);
              if (mediaItem) {
                hasRenderedContent = true;
                ctx.fillStyle = textPrimary;
                ctx.font = "bold 24px Inter, sans-serif";
                ctx.textAlign = "center";
                ctx.fillText(
                  mediaItem.name,
                  canvas.width / 2,
                  canvas.height / 2,
                );
                ctx.font = "16px Inter, sans-serif";
                ctx.fillStyle = textSecondary;
                ctx.fillText(
                  `${formatTime(time)} / ${formatTime(clip.duration)}`,
                  canvas.width / 2,
                  canvas.height / 2 + 30,
                );
              } else if ((clip as ClipWithPlaceholder).isPlaceholder) {
                hasRenderedContent = true;
                ctx.fillStyle = textSecondary;
                ctx.font = "bold 20px Inter, sans-serif";
                ctx.textAlign = "center";
                ctx.fillText(
                  t("canvas.dropMediaHere"),
                  canvas.width / 2,
                  canvas.height / 2,
                );
                ctx.font = "14px Inter, sans-serif";
                ctx.fillStyle = emptyText;
                ctx.fillText(
                  t("canvas.replacePlaceholder"),
                  canvas.width / 2,
                  canvas.height / 2 + 28,
                );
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
            hasRenderedContent = true;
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
            hasRenderedContent = true;
          }
        }
      }

      const activeSubtitles = getActiveSubtitles(allSubtitles, time);
      for (const subtitle of activeSubtitles) {
        renderSubtitleToCanvas(
          ctx,
          subtitle,
          canvas.width,
          canvas.height,
          time,
        );
      }

      const audioTracks = timelineTracks.filter(
        (t) => t.type === "audio" && !t.hidden,
      );
      const hasActiveAudioClip = audioTracks.some((track) =>
        track.clips.some(
          (clip) =>
            time >= clip.startTime && time < clip.startTime + clip.duration,
        ),
      );

      if (
        !hasRenderedContent &&
        activeTextClips.length === 0 &&
        activeShapeClips.length === 0 &&
        !hasActiveAudioClip
      ) {
        ctx.fillStyle = emptyText;
        ctx.font = "24px Inter, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(
          t("canvas.importMediaToStart"),
          canvas.width / 2,
          canvas.height / 2,
        );
      }
    },
    [
      timelineTracks,
      getMediaItem,
      settings.width,
      settings.height,
      allTextClips,
      allShapeClips,
      allSubtitles,
      isDark,
      shotstackBackground,
      t,
    ],
  );

  // Check if we can use native video element playback (much faster, hardware-accelerated)
  const canUseNativeVideoPlayback = useCallback(
    (
      startPosition: number,
    ): {
      canUse: boolean;
      clips: Array<{
        clip: (typeof timelineTracks)[0]["clips"][0];
        mediaItem: NonNullable<ReturnType<typeof getMediaItem>>;
      }>;
      imageClips?: Array<{
        clip: (typeof timelineTracks)[0]["clips"][0];
        trackIndex: number;
      }>;
    } => {
      const tracks = timelineTracks;
      // Native <video> cannot composite a WebGL scene. Scene clips live in
      // SceneEngine, not track.clips — checking clips.length here always
      // missed them, so play went blank while pause (renderFrameDirectly)
      // still showed the avatar.
      const hasScene3d = sceneEngine.getAllSceneClips().some((clip) =>
        tracks.some(
          (track) =>
            track.id === clip.trackId &&
            track.type === "scene3d" &&
            !track.hidden,
        ),
      );
      if (hasScene3d) {
        return { canUse: false, clips: [] };
      }
      const videoTracks = tracks.filter((t) => t.type === "video" && !t.hidden);

      const allVideoClips: Array<{
        clip: (typeof tracks)[0]["clips"][0];
        mediaItem: NonNullable<ReturnType<typeof getMediaItem>>;
      }> = [];

      // Native playback hands the clip to a <video> element at its own rate, so any
      // clip whose speed isn't 1 has to fall back to the canvas path. Checked
      // through readClipSpeed rather than the engine alone: a project saved before
      // the engine's state was persisted carries its speed on the clip, and asking
      // only the engine would report 1 and play it at the wrong rate.
      const isRetimed = (clip: (typeof tracks)[0]["clips"][0]): boolean => {
        const { speed, reversed } = readClipSpeed(clip);
        return speed !== 1 || reversed;
      };

      for (const track of videoTracks) {
        for (const clip of track.clips) {
          if (clip.startTime + clip.duration > startPosition) {
            const mediaItem = getMediaItem(clip.mediaId);
            if (mediaItem?.blob && mediaItem.type === "video") {
              if (isRetimed(clip)) {
                return { canUse: false, clips: [] };
              }
              allVideoClips.push({ clip, mediaItem });
            }
          }
        }
      }

      // Audio tracks too: their clips aren't driven by a <video> element, but a
      // retimed one still needs the rate curve the canvas path schedules.
      for (const track of tracks) {
        if (track.type !== "audio" || track.hidden) continue;
        for (const clip of track.clips) {
          if (clip.startTime + clip.duration > startPosition && isRetimed(clip)) {
            return { canUse: false, clips: [] };
          }
        }
      }

      if (allVideoClips.length === 0) return { canUse: false, clips: [] };

      // Native playback draws images, then the footage, then text and graphics,
      // whatever rows they are on. Where that differs from the rows, play
      // through the canvas path, which follows them like export does.
      const overlayTrackIds = new Set<string>();
      for (const c of allTextClips) overlayTrackIds.add(c.trackId);
      for (const c of allShapeClips) overlayTrackIds.add(c.trackId);
      // A presenter whose live layer is ready has no baked overlay to draw.
      const livePresenterIds = livePresenterRef.current?.getReadyClipIds();
      if (
        !nativePlaybackKeepsRowOrder(tracks, (track) =>
          track.type === "text" || track.type === "graphics"
            ? overlayTrackIds.has(track.id)
            : track.type === "presenter"
              ? tracks.some(
                  (t) =>
                    t.id === track.id &&
                    t.clips.some((c) => !livePresenterIds?.has(c.id)),
                )
              : tracks.some((t) => t.id === track.id && t.clips.length > 0),
        )
      ) {
        return { canUse: false, clips: [] };
      }

      allVideoClips.sort((a, b) => a.clip.startTime - b.clip.startTime);

      // Check for overlapping clips (multi-layer) - can't use native playback for compositing
      for (let i = 0; i < allVideoClips.length - 1; i++) {
        const current = allVideoClips[i];
        const next = allVideoClips[i + 1];
        const currentEnd = current.clip.startTime + current.clip.duration;
        if (next.clip.startTime < currentEnd) {
          return { canUse: false, clips: [] };
        }
      }

      // Note: Text/graphics overlays are now supported in native video playback
      // They are rendered using CPU canvas2D after the video frame

      // Collect image clips for background compositing (don't disable native playback)
      const imageTracks = tracks.filter((t) => isImageTrackType(t.type) && !t.hidden);
      const imageClips: Array<{
        clip: (typeof tracks)[0]["clips"][0];
        trackIndex: number;
      }> = [];
      imageTracks.forEach((track) => {
        // Only the two image sorts in native playback read this (higher draws
        // first), so a backdrop gets an index past the last row: behind every
        // other image whatever row it is on.
        const trackIndex =
          track.type === "background" ? tracks.length : tracks.indexOf(track);
        for (const clip of track.clips) {
          imageClips.push({ clip, trackIndex });
        }
      });

      return { canUse: true, clips: allVideoClips, imageClips };
    },
    [timelineTracks, getMediaItem, allTextClips, allShapeClips],
  );

  // Start native video playback using hardware-accelerated video elements (handles multiple clips)
  const startNativeVideoPlayback = useCallback(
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

          const nowNoClip = performance.now();
          if (nowNoClip - lastPlayheadUpdateRef.current >= PLAYHEAD_UPDATE_THROTTLE_MS) {
            lastPlayheadUpdateRef.current = nowNoClip;
            setPlayheadPosition(currentPlayhead);
          }
          rafId = requestAnimationFrame(() => { drawFrame(); });
          return;
        }

        const { clip } = activeClip;
        const cached = videoCache.get(clip.mediaId);

        if (!cached) {
          const nowNoCached = performance.now();
          if (nowNoCached - lastPlayheadUpdateRef.current >= PLAYHEAD_UPDATE_THROTTLE_MS) {
            lastPlayheadUpdateRef.current = nowNoCached;
            setPlayheadPosition(currentPlayhead);
          }
          rafId = requestAnimationFrame(() => { drawFrame(); });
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

        const nowPlayhead = performance.now();
        if (nowPlayhead - lastPlayheadUpdateRef.current >= PLAYHEAD_UPDATE_THROTTLE_MS) {
          lastPlayheadUpdateRef.current = nowPlayhead;
          setPlayheadPosition(currentPlayhead);
        }

        rafId = requestAnimationFrame(() => {
          drawFrame();
        });
      };

      const cleanup = () => {
        isActive = false;
        nativePlaybackActiveRef.current = false;
        if (rafId) cancelAnimationFrame(rafId);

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
    ],
  );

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

        const sinkWidth = settings.width || 1920;
        const sinkHeight = settings.height || 1080;
        // A presenter overlay carries its transparency in its pixels, colour
        // over matte. Fitted into the canvas here, it was resampled across the
        // seam and drawn as the two halves; at its own size it is unpacked
        // when drawn, as decodeClipFrame and the export do.
        const packed = mediaItem.alphaPacking === ALPHA_MATTE_PACKING;
        const sink = new CanvasSink(
          videoTrack,
          packed
            ? { poolSize: getAdaptivePoolSize(sinkWidth, sinkHeight) }
            : {
                width: sinkWidth,
                height: sinkHeight,
                fit: "contain",
                poolSize: getAdaptivePoolSize(sinkWidth, sinkHeight),
              },
        );

        return {
          input,
          sink,
          mediaId: clip.mediaId,
          clipId: clip.id,
          trackIndex,
          packed,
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
            scene3dActiveAt(currentPlayhead);
          const hasAnyContentAtPlayhead =
            hasVisualContent || hasCurrentAudioClip;

          if (scene3dActiveAt(currentPlayhead)) {
            // Pause and export already draw 3D through renderFrameDirectly;
            // the play compositor below never included scene3d, so the avatar
            // vanished for the duration of playback (especially when audio
            // kept the clock running).
            await renderFrameDirectlyRef.current(currentPlayhead);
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
                  const frameResult = await (
                    resources.sink as {
                      getCanvas: (time: number) => Promise<{
                        canvas: HTMLCanvasElement | OffscreenCanvas;
                        timestamp: number;
                        duration: number;
                      } | null>;
                    }
                  ).getCanvas(mediaTime);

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

          const validFrames = [...imageClipFrames, ...validVideoFrames];

          if (
            validFrames.length > 0 ||
            currentTextClips.length > 0 ||
            currentShapeClips.length > 0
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
              rendererRef.current.type === "webgpu" &&
              !anyClipMasked &&
              rowsInOrder;

            if (useGPU) {
              const gpuLayers: GPULayer[] = [];
              const tempBitmaps: ImageBitmap[] = [];

              // Detect the background card shape for clip masking
              let cardClipShape: any = null;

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
                      // Apply card clip mask to inner elements
                      let clipped = false;
                      if (cardClipShape) {
                        clipped = applyCardClipMask(
                          offCtx as unknown as CanvasRenderingContext2D,
                          cardClipShape,
                          canvas.width,
                          canvas.height,
                        );
                      }

                      renderShapeClipToCanvas(
                        offCtx as unknown as CanvasRenderingContext2D,
                        shapeClip,
                        canvas.width,
                        canvas.height,
                        currentPlayhead,
                      );

                      if (clipped) {
                        (offCtx as unknown as CanvasRenderingContext2D).restore();
                      }

                      const bitmap = await createImageBitmap(offscreen);
                      tempBitmaps.push(bitmap);
                      gpuLayers.push({
                        bitmap,
                        transform: {
                          ...DEFAULT_TRANSFORM,
                          opacity: 1,
                          scale: { x: 1, y: 1 },
                          position: { x: 0, y: 0 },
                          anchor: { x: 0, y: 0 },
                        },
                      });
                    }

                    // Detect first rounded rect as card clip source
                    if (!cardClipShape) {
                      const sc = shapeClip as any;
                      if (
                        ("shapeType" in sc && sc.shapeType === "rectangle" && sc.style?.cornerRadius > 0) ||
                        (sc.type === "svg" && sc.svgContent && /\brx=["']?\d/.test(sc.svgContent))
                      ) {
                        cardClipShape = sc;
                      }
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
                      // Apply card clip mask to text elements
                      let clipped = false;
                      if (cardClipShape) {
                        clipped = applyCardClipMask(
                          offCtx as unknown as CanvasRenderingContext2D,
                          cardClipShape,
                          canvas.width,
                          canvas.height,
                        );
                      }

                      renderTextClipToCanvas(
                        offCtx as unknown as CanvasRenderingContext2D,
                        textClip,
                        canvas.width,
                        canvas.height,
                        currentPlayhead,
                      );

                      if (clipped) {
                        (offCtx as unknown as CanvasRenderingContext2D).restore();
                      }

                      const bitmap = await createImageBitmap(offscreen);
                      tempBitmaps.push(bitmap);
                      gpuLayers.push({
                        bitmap,
                        transform: {
                          ...DEFAULT_TRANSFORM,
                          opacity: 1,
                          scale: { x: 1, y: 1 },
                          position: { x: 0, y: 0 },
                          anchor: { x: 0, y: 0 },
                        },
                      });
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
              let fallbackCardClip: any = null;
              let fallbackClipped = false;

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

                    // Detect first rounded rect as card clip source
                    if (!fallbackCardClip) {
                      const sc = shapeClip as any;
                      if (
                        ("shapeType" in sc && sc.shapeType === "rectangle" && sc.style?.cornerRadius > 0) ||
                        (sc.type === "svg" && sc.svgContent && /\brx=["']?\d/.test(sc.svgContent))
                      ) {
                        fallbackCardClip = sc;
                        fallbackClipped = applyCardClipMask(ctx, fallbackCardClip, canvas.width, canvas.height);
                      }
                    }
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
              if (fallbackClipped) ctx.restore();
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
          isProcessingFrame = false;
          console.error("[Preview] Multi-track frame error:", error);
          cleanupPlaybackResources();
          pause();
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
      if (masterClock.isPlaying || masterClock.isPaused) {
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
  ]);

  const lastModifiedAtRef = useRef<number>(project.modifiedAt);

  useEffect(() => {
    if (isPlaying) return;

    // COMPLETELY skip rendering during resize/move interactions
    // The last rendered frame stays visible, preventing black flashing
    if (isInteractingRef.current) {
      lastModifiedAtRef.current = project.modifiedAt;
      return;
    }
    lastModifiedAtRef.current = project.modifiedAt;

    const canvas = canvasRef.current;
    if (!canvas) return;

    const renderFrame = async () => {
      const rendered = await renderFrameDirectly(playheadPosition);
      if (!rendered) {
        renderFallbackFrame(playheadPosition);
      }
    };

    renderFrame();
  }, [
    playheadPosition,
    isPlaying,
    renderFrameDirectly,
    renderFallbackFrame,
    project.modifiedAt,
    isDark,
  ]);

  const selectedClipId = useMemo(() => {
    const clipSelection = selectedItems.find((item) => item.type === "clip");
    return clipSelection?.id || null;
  }, [selectedItems]);

  const selectedClip = useMemo(() => {
    if (!selectedClipId) return null;
    for (const track of timelineTracks) {
      const clip = track.clips.find((c) => c.id === selectedClipId);
      if (clip) return clip;
    }
    return null;
  }, [selectedClipId, timelineTracks]);

  const clipAtPlayhead = useMemo(() => {
    const videoTracks = timelineTracks.filter(
      (t) => (t.type === "video" || isImageTrackType(t.type)) && !t.hidden,
    );
    for (const track of videoTracks) {
      for (const clip of track.clips) {
        const clipStart = clip.startTime;
        const clipEnd = clip.startTime + clip.duration;
        if (playheadPosition >= clipStart && playheadPosition < clipEnd) {
          return clip;
        }
      }
    }
    return null;
  }, [timelineTracks, playheadPosition]);

  const selectedTextClipId = useMemo(() => {
    const textClipSelection = selectedItems.find(
      (item) => item.type === "text-clip",
    );
    return textClipSelection?.id || null;
  }, [selectedItems]);

  const selectedTextClip = useMemo<TextClip | null>(() => {
    if (!selectedTextClipId) return null;
    return allTextClips.find((clip) => clip.id === selectedTextClipId) || null;
  }, [selectedTextClipId, allTextClips]);

  const activeTextClip = selectedTextClip;

  // Shared canvas display geometry (relative to the overlay element), used by
  // alignment-guide snapping and guide-line rendering. Mirrors the letterbox
  // math in the per-clip bounds memos below.
  const canvasDisplayRect = useMemo(() => {
    if (!canvasRef.current || !overlayRef.current) return null;
    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    const overlayRect = overlay.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();

    const canvasWidth = settings.width;
    const canvasHeight = settings.height;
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

    const canvasOffsetX = canvasRect.left - overlayRect.left + letterboxOffsetX;
    const canvasOffsetY = canvasRect.top - overlayRect.top + letterboxOffsetY;

    return { canvasOffsetX, canvasOffsetY, actualWidth, actualHeight };
  }, [settings.width, settings.height, canvasSize]);

  const clipBounds = useMemo(() => {
    const clip = selectedClip || clipAtPlayhead;
    if (!clip || !canvasRef.current || !overlayRef.current) return null;

    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    const overlayRect = overlay.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();

    // Where the clip is drawn now: with position or scale keyframes (a motion
    // path, say) that is not its resting transform.
    const clipTransform = getAnimatedTransform(
      (clip.transform || {
        position: { x: 0, y: 0 },
        scale: { x: 1, y: 1 },
        rotation: 0,
        opacity: 1,
        anchor: { x: 0.5, y: 0.5 },
      }) as ClipTransform,
      clip.keyframes,
      Math.min(Math.max(playheadPosition - clip.startTime, 0), clip.duration),
    );

    const transform = liveTransform
      ? {
          ...clipTransform,
          position: liveTransform.position,
          scale: liveTransform.scale,
        }
      : clipTransform;

    const canvasWidth = settings.width;
    const canvasHeight = settings.height;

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

    // The box sits on the picture as it is drawn: fitted to the canvas by its
    // own shape (or into its fit box, or by its crop), then scaled. A box the
    // size of the canvas left handles in the bars beside a contained picture.
    const media = mediaItems.find((m) => m.id === clip.mediaId);
    const drawn = drawnMediaBox(
      transform,
      media?.metadata
        ? { width: media.metadata.width, height: media.metadata.height }
        : null,
      { width: canvasWidth, height: canvasHeight },
      canvasFitForClip(clip.id, transform),
    );

    const clipWidth = drawn.width * displayScale;
    const clipHeight = drawn.height * displayScale;

    const canvasOffsetX = canvasRect.left - overlayRect.left + letterboxOffsetX;
    const canvasOffsetY = canvasRect.top - overlayRect.top + letterboxOffsetY;

    const centerX = canvasOffsetX + drawn.cx * displayScale;
    const centerY = canvasOffsetY + drawn.cy * displayScale;

    return {
      x: centerX - clipWidth / 2,
      y: centerY - clipHeight / 2,
      width: clipWidth,
      height: clipHeight,
      centerX,
      centerY,
      displayScale,
      // The picture's size at scale 1, which a resize turns a drag into scale by.
      baseWidth: drawn.baseW,
      baseHeight: drawn.baseH,
      frameHeight: overlayRect.height,
    };
  }, [
    selectedClip,
    clipAtPlayhead,
    settings.width,
    settings.height,
    canvasSize,
    liveTransform,
    playheadPosition,
    mediaItems,
    canvasFitForClip,
  ]);

  const textClipBounds = useMemo(() => {
    if (!selectedTextClip || !canvasRef.current || !overlayRef.current)
      return null;

    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    const overlayRect = overlay.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();

    const { style, text } = selectedTextClip;
    // Where the title is drawn now: on a motion path (or any position or
    // scale keyframes) that is not its resting transform, and the box used to
    // stay behind at the resting place.
    const transform = getAnimatedTransform(
      selectedTextClip.transform as ClipTransform,
      selectedTextClip.keyframes,
      Math.min(
        Math.max(playheadPosition - selectedTextClip.startTime, 0),
        selectedTextClip.duration,
      ),
    );

    const canvasWidth = settings.width;
    const canvasHeight = settings.height;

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

    const { width: estimatedWidth, height: estimatedHeight } = estimateTextSize(text, style);

    const textWidth = estimatedWidth * transform.scale.x * displayScale;
    const textHeight = estimatedHeight * transform.scale.y * displayScale;

    const posX = transform.position.x * canvasWidth * displayScale;
    const posY = transform.position.y * canvasHeight * displayScale;

    const canvasOffsetX = canvasRect.left - overlayRect.left + letterboxOffsetX;
    const canvasOffsetY = canvasRect.top - overlayRect.top + letterboxOffsetY;

    const centerX = canvasOffsetX + posX;
    const centerY = canvasOffsetY + posY;

    return {
      x: centerX - textWidth / 2,
      y: centerY - textHeight / 2,
      width: textWidth,
      height: textHeight,
      centerX,
      centerY,
      displayScale,
      frameHeight: overlayRect.height,
      isTextClip: true,
    };
  }, [selectedTextClip, settings.width, settings.height, canvasSize, playheadPosition]);

  const selectedShapeClipId = useMemo(() => {
    const shapeClipSelection = selectedItems.find(
      (item) => item.type === "shape-clip",
    );
    return shapeClipSelection?.id || null;
  }, [selectedItems]);

  /**
   * A selected 3D scene reuses the graphics move/resize handles: its viewport
   * is the same normalized 2D `Transform`, just measured against the whole
   * canvas rather than a 200px graphic. Objects are deliberately not draggable
   * here — they live in 3D and are positioned in metres from the inspector.
   */
  const selectedSceneClip = useMemo(() => {
    if (!selectedShapeClipId) return null;
    return sceneEngine.getSceneClip(selectedShapeClipId) ?? null;
    // biome-ignore lint/correctness/useExhaustiveDependencies: SceneEngine is a
    // singleton; modifiedAt is the signal that its contents changed.
  }, [selectedShapeClipId, project.modifiedAt]);

  const selectedShapeClip = useMemo<GraphicClipUnion | null>(() => {
    if (!selectedShapeClipId) return null;
    return (
      allShapeClips.find((clip) => clip.id === selectedShapeClipId) || null
    );
  }, [selectedShapeClipId, allShapeClips]);

  /** The thing the handles act on: a graphic, or a scene's viewport. */
  const activeShapeClip = useMemo<
    { id: string; transform: Transform } | null
  >(() => {
    if (selectedShapeClip) return selectedShapeClip;
    if (selectedSceneClip) {
      return { id: selectedSceneClip.id, transform: selectedSceneClip.viewport };
    }
    return null;
  }, [selectedShapeClip, selectedSceneClip]);

  const shapeClipBounds = useMemo(() => {
    if (!activeShapeClip || !canvasRef.current || !overlayRef.current)
      return null;

    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    const overlayRect = overlay.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();

    // As for a title: where the graphic is drawn now, not where it rests.
    // (A scene's viewport has no keyframes of its own.)
    const transform = selectedShapeClip
      ? getAnimatedTransform(
          selectedShapeClip.transform as ClipTransform,
          selectedShapeClip.keyframes,
          Math.min(
            Math.max(playheadPosition - selectedShapeClip.startTime, 0),
            selectedShapeClip.duration,
          ),
        )
      : activeShapeClip.transform;

    const canvasWidth = settings.width;
    const canvasHeight = settings.height;

    // Graphics render at a fixed 200px and are scaled from there; a scene
    // viewport, a Lottie and a clip-kind clip are a fraction of the canvas,
    // so scale 1 is the full frame.
    const frameSized = Boolean(selectedSceneClip) || isFrameSizedGraphic(selectedShapeClip);
    const baseWidth = frameSized ? canvasWidth : GRAPHIC_BASE_PX;
    const baseHeight = frameSized ? canvasHeight : GRAPHIC_BASE_PX;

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

    const shapeWidth = baseWidth * transform.scale.x * displayScale;
    const shapeHeight = baseHeight * transform.scale.y * displayScale;

    const posX = transform.position.x * canvasWidth * displayScale;
    const posY = transform.position.y * canvasHeight * displayScale;

    const canvasOffsetX = canvasRect.left - overlayRect.left + letterboxOffsetX;
    const canvasOffsetY = canvasRect.top - overlayRect.top + letterboxOffsetY;

    const centerX = canvasOffsetX + posX;
    const centerY = canvasOffsetY + posY;

    return {
      x: centerX - shapeWidth / 2,
      y: centerY - shapeHeight / 2,
      width: shapeWidth,
      height: shapeHeight,
      centerX,
      centerY,
      displayScale,
      frameHeight: overlayRect.height,
      isShapeClip: true,
      /** Canvas pixels that scale 1 spans: 200 for a graphic, the frame for a frame-sized one. */
      baseWidth,
      baseHeight,
    };
  }, [activeShapeClip, selectedShapeClip, selectedSceneClip, settings.width, settings.height, canvasSize, playheadPosition]);

  const selectedSubtitleId = useMemo(() => {
    const subtitleSelection = selectedItems.find(
      (item) => item.type === "subtitle",
    );
    return subtitleSelection?.id || null;
  }, [selectedItems]);

  const selectedSubtitleObj = useMemo<Subtitle | null>(() => {
    if (!selectedSubtitleId) return null;
    return allSubtitles.find((sub) => sub.id === selectedSubtitleId) || null;
  }, [selectedSubtitleId, allSubtitles]);

  const subtitleBounds = useMemo(() => {
    if (!selectedSubtitleObj || !canvasRef.current || !overlayRef.current)
      return null;
    if (
      playheadPosition < selectedSubtitleObj.startTime ||
      playheadPosition >= selectedSubtitleObj.endTime
    )
      return null;

    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    const overlayRect = overlay.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();

    const canvasWidth = settings.width;
    const canvasHeight = settings.height;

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

    // Shared placement math with the renderer so the overlay tracks where the
    // caption is actually painted (including free-drag offsetX/offsetY).
    const rect = computeCaptionRect(selectedSubtitleObj, canvasWidth, canvasHeight);
    const subtitleWidth = rect.width * displayScale;
    const subtitleHeight = rect.height * displayScale;

    const canvasOffsetX = canvasRect.left - overlayRect.left + letterboxOffsetX;
    const canvasOffsetY = canvasRect.top - overlayRect.top + letterboxOffsetY;

    const centerX = canvasOffsetX + rect.cx * displayScale;
    const centerY = canvasOffsetY + rect.cy * displayScale;

    return {
      x: centerX - subtitleWidth / 2,
      y: centerY - subtitleHeight / 2,
      width: subtitleWidth,
      height: subtitleHeight,
      centerX,
      centerY,
      displayScale,
    };
  }, [
    selectedSubtitleObj,
    settings.width,
    settings.height,
    canvasSize,
    playheadPosition,
  ]);

  // ── Canvas click-to-select: hit-test all visible clips at playhead ──
  // Also a tap on the selected clip's box (SelectionOverlay), which sits over
  // the canvas and passes the release point here.
  const handleCanvasClick = useCallback(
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
        void import("./preview/scene3d-preview")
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
    ],
  );

  // Collect alignment candidate lines (normalized 0-1 canvas coords) from the
  // canvas center (0.5) and every other element visible at the playhead.
  // `excludeId` is the element currently being dragged.
  const collectAlignmentCandidates = useCallback(
    (excludeId: string | null) => {
      const xs: number[] = [0.5];
      const ys: number[] = [0.5];
      const time = playheadPosition;
      const W = settings.width;
      const H = settings.height;

      for (const tc of allTextClips) {
        if (tc.id === excludeId) continue;
        if (time < tc.startTime || time >= tc.startTime + tc.duration) continue;
        const pos = tc.transform?.position || { x: 0.5, y: 0.5 };
        xs.push(pos.x);
        ys.push(pos.y);
      }

      for (const sc of allShapeClips as Array<{
        id: string;
        startTime: number;
        duration: number;
        transform?: { position?: { x: number; y: number } };
      }>) {
        if (sc.id === excludeId) continue;
        if (time < sc.startTime || time >= sc.startTime + sc.duration) continue;
        const pos = sc.transform?.position || { x: 0.5, y: 0.5 };
        xs.push(pos.x);
        ys.push(pos.y);
      }

      for (const track of timelineTracks) {
        if (
          (track.type !== "video" && track.type !== "image") ||
          track.hidden
        )
          continue;
        for (const clip of track.clips) {
          if (clip.id === excludeId) continue;
          if (time < clip.startTime || time >= clip.startTime + clip.duration)
            continue;
          const pos = clip.transform?.position || { x: 0, y: 0 };
          xs.push(0.5 + pos.x / W);
          ys.push(0.5 + pos.y / H);
        }
      }

      return { xs, ys };
    },
    [
      allTextClips,
      allShapeClips,
      timelineTracks,
      playheadPosition,
      settings.width,
      settings.height,
    ],
  );

  // Apply grid snap and alignment-guide snap to a proposed element center
  // (normalized 0-1 canvas coords). Returns the snapped center plus the guide
  // lines that matched (for rendering). Holding Alt bypasses all snapping.
  const applyCanvasMoveSnap = useCallback(
    (
      cxNorm: number,
      cyNorm: number,
      opts: { excludeId: string | null; altKey: boolean },
    ) => {
      const W = settings.width;
      const H = settings.height;
      let snappedX = cxNorm;
      let snappedY = cyNorm;
      const guideXs: number[] = [];
      const guideYs: number[] = [];

      if (opts.altKey) {
        return { cx: snappedX, cy: snappedY, guideXs, guideYs };
      }

      // 1) Grid snap in project-pixel space.
      if (canvasSnap.enabled && canvasSnap.gridSize > 0) {
        snappedX = snapPx(cxNorm * W, canvasSnap.gridSize) / W;
        snappedY = snapPx(cyNorm * H, canvasSnap.gridSize) / H;
      }

      // 2) Alignment guides take precedence when within threshold.
      if (canvasGuides.enabled && canvasDisplayRect) {
        const { actualWidth, actualHeight } = canvasDisplayRect;
        const thrX = actualWidth > 0 ? canvasGuides.threshold / actualWidth : 0;
        const thrY =
          actualHeight > 0 ? canvasGuides.threshold / actualHeight : 0;
        const { xs, ys } = collectAlignmentCandidates(opts.excludeId);

        let bestX: number | null = null;
        let bestXDist = thrX;
        for (const x of xs) {
          const d = Math.abs(cxNorm - x);
          if (d <= bestXDist) {
            bestXDist = d;
            bestX = x;
          }
        }
        if (bestX !== null) {
          snappedX = bestX;
          guideXs.push(bestX);
        }

        let bestY: number | null = null;
        let bestYDist = thrY;
        for (const y of ys) {
          const d = Math.abs(cyNorm - y);
          if (d <= bestYDist) {
            bestYDist = d;
            bestY = y;
          }
        }
        if (bestY !== null) {
          snappedY = bestY;
          guideYs.push(bestY);
        }
      }

      return { cx: snappedX, cy: snappedY, guideXs, guideYs };
    },
    [
      canvasSnap,
      canvasGuides,
      canvasDisplayRect,
      collectAlignmentCandidates,
      settings.width,
      settings.height,
    ],
  );

  // Update the rendered guide lines, avoiding re-renders when the matched set
  // hasn't changed.
  const updateActiveGuides = useCallback(
    (guideXs: number[], guideYs: number[]) => {
      setActiveGuides((prev) => {
        if (guideXs.length === 0 && guideYs.length === 0) {
          return prev === null ? prev : null;
        }
        const same =
          prev !== null &&
          prev.xs.length === guideXs.length &&
          prev.ys.length === guideYs.length &&
          prev.xs.every((v, i) => v === guideXs[i]) &&
          prev.ys.every((v, i) => v === guideYs[i]);
        return same ? prev : { xs: guideXs, ys: guideYs };
      });
    },
    [],
  );

  // A press on the selection overlay (preview/SelectionOverlay.tsx) starts a
  // move or a resize from the point where it began. handleMouseMove and
  // handleMouseUp below then follow that pointer, a mouse, a pen or a finger,
  // until it lifts.
  // What a move or resize starts from. A clip with position or scale keyframes
  // (a motion path, say) starts from where it is drawn at the playhead, and the
  // drag is then written into those keyframes (applyCanvasEdit).
  const canvasEditStart = useCallback(
    (clip: {
      id: string;
      startTime: number;
      duration: number;
      keyframes?: Keyframe[];
      transform?: unknown;
    }) => {
      const resting = (clip.transform as ClipTransform | undefined) ?? {
        position: { x: 0, y: 0 },
        scale: { x: 1, y: 1 },
        rotation: 0,
        opacity: 1,
        anchor: { x: 0.5, y: 0.5 },
      };
      const edit = beginCanvasEdit(clip.id);
      // A drag writes the keyframes many times over. A video or image clip's
      // keyframe write is its own history entry, so one drag took as many
      // undos as it had writes; the group makes the drag one step.
      if (edit && !dragHistoryGroupRef.current) {
        useProjectStore.getState().actionHistory.beginGroup("Move or resize");
        dragHistoryGroupRef.current = true;
      }
      const drawn = edit
        ? getAnimatedTransform(
            resting as ClipTransform,
            clip.keyframes,
            Math.min(
              Math.max(playheadPosition - clip.startTime, 0),
              clip.duration,
            ),
          )
        : resting;
      return {
        edit,
        transform: {
          x: drawn.position.x,
          y: drawn.position.y,
          scaleX: drawn.scale.x,
          scaleY: drawn.scale.y,
        },
      };
    },
    [playheadPosition],
  );

  // The store write of a drag: the keyframed axes into the keyframes, the
  // rest into the resting transform.
  const dragHistoryGroupRef = useRef(false);
  const endDragHistoryGroup = useCallback(() => {
    if (!dragHistoryGroupRef.current) return;
    dragHistoryGroupRef.current = false;
    useProjectStore.getState().actionHistory.endGroup();
  }, []);
  // A drag cut short by the preview going away still closes its group.
  useEffect(() => endDragHistoryGroup, [endDragHistoryGroup]);

  const restingPartOf = useCallback(
    (
      clipId: string,
      next: {
        position?: { x: number; y: number };
        scale?: { x: number; y: number };
      },
    ) => {
      const started = interactionStartRef.current;
      return started?.edit
        ? applyCanvasEdit(clipId, started.edit, started.transform, next)
        : next;
    },
    [],
  );

  const startClipResize = useCallback(
    (press: OverlayPress, handle: HandlePosition) => {
      if (readOnlyRef.current) return;

      const clip = selectedClip || clipAtPlayhead;
      if (!clip) return;

      const started = canvasEditStart(clip);

      isInteractingRef.current = true;
      interactionPointerIdRef.current = press.pointerId;
      setInteractionMode("resize");
      setActiveHandle(handle);
      interactionStartRef.current = {
        x: press.clientX,
        y: press.clientY,
        transform: started.transform,
        edit: started.edit,
      };
    },
    [selectedClip, clipAtPlayhead, canvasEditStart],
  );

  const startClipMove = useCallback(
    (press: OverlayPress) => {
      if (readOnlyRef.current) return;

      const clip = selectedClip || clipAtPlayhead;
      if (!clip) return;

      const started = canvasEditStart(clip);

      isInteractingRef.current = true;
      interactionPointerIdRef.current = press.pointerId;
      setInteractionMode("move");
      interactionStartRef.current = {
        x: press.clientX,
        y: press.clientY,
        transform: started.transform,
        edit: started.edit,
      };
    },
    [selectedClip, clipAtPlayhead, canvasEditStart],
  );

  const startTextMove = useCallback(
    (press: OverlayPress) => {
      if (readOnlyRef.current) return;

      if (!activeTextClip) return;

      const started = canvasEditStart(activeTextClip);

      isInteractingRef.current = true;
      interactionPointerIdRef.current = press.pointerId;
      setInteractionMode("move");
      setInteractionTargetType("text-clip");
      interactionTargetIdRef.current = activeTextClip.id;
      interactionStartRef.current = {
        x: press.clientX,
        y: press.clientY,
        transform: started.transform,
        edit: started.edit,
      };
    },
    [activeTextClip, canvasEditStart],
  );

  const startTextResize = useCallback(
    (press: OverlayPress, handle: HandlePosition) => {
      if (readOnlyRef.current) return;

      if (!activeTextClip) return;

      const started = canvasEditStart(activeTextClip);

      isInteractingRef.current = true;
      interactionPointerIdRef.current = press.pointerId;
      setInteractionMode("resize");
      setActiveHandle(handle);
      setInteractionTargetType("text-clip");
      interactionTargetIdRef.current = activeTextClip.id;
      interactionStartRef.current = {
        x: press.clientX,
        y: press.clientY,
        transform: started.transform,
        edit: started.edit,
      };
    },
    [activeTextClip, canvasEditStart],
  );

  const startShapeMove = useCallback(
    (press: OverlayPress) => {
      if (readOnlyRef.current) return;

      if (!activeShapeClip) return;

      // A scene's viewport has no keyframes; a graphic may.
      const started = canvasEditStart(
        selectedShapeClip ?? {
          id: activeShapeClip.id,
          startTime: 0,
          duration: 0,
          transform: activeShapeClip.transform,
        },
      );

      isInteractingRef.current = true;
      interactionPointerIdRef.current = press.pointerId;
      setInteractionMode("move");
      setInteractionTargetType("shape-clip");
      interactionTargetIdRef.current = activeShapeClip.id;
      interactionStartRef.current = {
        x: press.clientX,
        y: press.clientY,
        transform: started.transform,
        edit: started.edit,
      };
    },
    [activeShapeClip, selectedShapeClip, canvasEditStart],
  );

  const startShapeResize = useCallback(
    (press: OverlayPress, handle: HandlePosition) => {
      if (readOnlyRef.current) return;

      if (!activeShapeClip) return;

      // A scene's viewport has no keyframes; a graphic may.
      const started = canvasEditStart(
        selectedShapeClip ?? {
          id: activeShapeClip.id,
          startTime: 0,
          duration: 0,
          transform: activeShapeClip.transform,
        },
      );

      isInteractingRef.current = true;
      interactionPointerIdRef.current = press.pointerId;
      setInteractionMode("resize");
      setActiveHandle(handle);
      setInteractionTargetType("shape-clip");
      interactionTargetIdRef.current = activeShapeClip.id;
      interactionStartRef.current = {
        x: press.clientX,
        y: press.clientY,
        transform: started.transform,
        edit: started.edit,
      };
    },
    [activeShapeClip, selectedShapeClip, canvasEditStart],
  );

  const toggleLockAspectRatio = useCallback(
    () => setLockAspectRatio((locked) => !locked),
    [],
  );

  // ── Caption free-drag (block-level placement) ──
  // Dragging anywhere on the selected caption overlay moves the WHOLE caption
  // block: offsetX/offsetY are written to every chunk sharing the captionGroupId
  // via updateCaptionGroup, so one ShotStack clip stays one position.
  // Pointer events, so a finger drags it as a mouse does (the overlay is
  // `touch-action: none`); a second finger is ignored.
  const handleCaptionPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (readOnlyRef.current) return;
      if (e.button !== 0 || !e.isPrimary) return;
      const pointerId = e.pointerId;
      const canvas = canvasRef.current;
      const subtitleId = selectedSubtitleId;
      if (!canvas || !subtitleId) return;

      const canvasWidth = settings.width;
      const canvasHeight = settings.height;

      // Map a screen point to a 0..1 caption-center position inside the canvas,
      // accounting for letterboxing of the displayed canvas.
      const computeOffsets = (clientX: number, clientY: number) => {
        const canvasRect = canvas.getBoundingClientRect();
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
        const fx = (clientX - canvasRect.left - letterboxOffsetX) / actualWidth;
        const fy = (clientY - canvasRect.top - letterboxOffsetY) / actualHeight;
        return {
          offsetX: Math.min(1, Math.max(0, fx)),
          offsetY: Math.min(1, Math.max(0, fy)),
        };
      };

      const apply = (clientX: number, clientY: number) => {
        const { offsetX, offsetY } = computeOffsets(clientX, clientY);
        const sub = useProjectStore.getState().getSubtitle(subtitleId);
        updateCaptionGroup(subtitleId, {
          captionStyle: {
            ...(sub?.captionStyle || {}),
            align: { ...(sub?.captionStyle?.align || {}), offsetX, offsetY },
          },
        });
      };

      let lastX = e.clientX;
      let lastY = e.clientY;
      setIsDraggingCaption(true);

      const handleMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        lastX = ev.clientX;
        lastY = ev.clientY;
        // Throttle store writes to one per animation frame for smooth feedback.
        if (captionDragRafRef.current != null) return;
        captionDragRafRef.current = requestAnimationFrame(() => {
          captionDragRafRef.current = null;
          apply(lastX, lastY);
        });
      };

      // A release places the captions there; a pointer the browser takes
      // away leaves them where the last move put them.
      const handleUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (captionDragRafRef.current != null) {
          cancelAnimationFrame(captionDragRafRef.current);
          captionDragRafRef.current = null;
        }
        if (ev.type === "pointerup") apply(ev.clientX, ev.clientY);
        setIsDraggingCaption(false);
        document.removeEventListener("pointermove", handleMove);
        document.removeEventListener("pointerup", handleUp);
        document.removeEventListener("pointercancel", handleUp);
      };

      document.addEventListener("pointermove", handleMove);
      document.addEventListener("pointerup", handleUp);
      document.addEventListener("pointercancel", handleUp);
    },
    [selectedSubtitleId, settings.width, settings.height, updateCaptionGroup],
  );

  // The mouse event a press on the captions also sends: as before, it starts
  // no text selection and goes no further.
  const stopCaptionMouseDown = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
  }, []);

  // Cancel any in-flight caption-drag frame on unmount.
  useEffect(() => {
    return () => {
      if (captionDragRafRef.current != null) {
        cancelAnimationFrame(captionDragRafRef.current);
        captionDragRafRef.current = null;
      }
    };
  }, []);

  // Pointer events, not mouse events: a finger dragging a handle sends no
  // mousemove. A pointer other than the one that started the move is ignored.
  const handleMouseMove = useCallback(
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
    ],
  );

  // Ends a move or resize when its pointer lifts, or when the browser takes
  // that pointer away (pointercancel); the last position stays.
  const handleMouseUp = useCallback((e?: { pointerId: number }) => {
    if (
      e &&
      interactionPointerIdRef.current !== null &&
      e.pointerId !== interactionPointerIdRef.current
    )
      return;
    interactionPointerIdRef.current = null;
    if (pendingTransformRef.current) {
      const rest = restingPartOf(
        pendingTransformRef.current.clipId,
        pendingTransformRef.current.transform,
      );
      if (rest) updateClipTransform(pendingTransformRef.current.clipId, rest);
      pendingTransformRef.current = null;
    }
    endDragHistoryGroup();
    setInteractionTargetType(null);
    interactionTargetIdRef.current = null;
    if (rafIdRef.current) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }

    const wasInteracting = isInteractingRef.current;
    isInteractingRef.current = false;
    setInteractionMode("none");
    setActiveHandle(null);
    interactionStartRef.current = null;
    setLiveTransform(null);
    setActiveGuides(null);

    if (wasInteracting) {
      renderFrameDirectly(playheadPosition);
    }
  }, [updateClipTransform, renderFrameDirectly, playheadPosition]);

  const handleCropChange = useCallback(
    (crop: { x: number; y: number; width: number; height: number }) => {
      if (cropClipId) {
        updateClipTransform(cropClipId, { crop });
      }
    },
    [cropClipId, updateClipTransform],
  );

  const handleCropComplete = useCallback(() => {
    setCropMode(false);
  }, [setCropMode]);

  const handleCropCancel = useCallback(() => {
    setCropMode(false);
  }, [setCropMode]);

  // A release anywhere on the page ends the move or resize, not only one over
  // the preview; so does a pointer the browser takes away.
  useEffect(() => {
    if (interactionMode !== "none") {
      const handleGlobalPointerUp = (e: PointerEvent) => handleMouseUp(e);

      window.addEventListener("pointerup", handleGlobalPointerUp);
      window.addEventListener("pointercancel", handleGlobalPointerUp);
      return () => {
        window.removeEventListener("pointerup", handleGlobalPointerUp);
        window.removeEventListener("pointercancel", handleGlobalPointerUp);
      };
    }
  }, [interactionMode, handleMouseUp]);

  const handleScrubClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const percentage = Math.max(0, Math.min(1, x / rect.width));
      const newTime = percentage * (actualEndTime || 10);
      seekTo(newTime);
    },
    [actualEndTime, seekTo],
  );

  const handleSkipBack = useCallback(() => {
    seekRelative(-5);
  }, [seekRelative]);

  const handleSkipForward = useCallback(() => {
    seekRelative(5);
  }, [seekRelative]);

  const handleFullscreen = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    if (!document.fullscreenElement) {
      setZoomLevel(1);
      container
        .requestFullscreen()
        .then(() => {
          setIsFullscreen(true);
        })
        .catch((err) => {
          console.error("Error entering fullscreen:", err);
        });
    } else {
      document
        .exitFullscreen()
        .then(() => {
          setIsFullscreen(false);
        })
        .catch((err) => {
          console.error("Error exiting fullscreen:", err);
        });
    }
  }, []);

  const handleMaximize = useCallback(() => {
    setZoomLevel(1);
    setIsMaximized((prev) => !prev);
  }, []);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };

    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () =>
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
  }, []);

  const progressPercentage =
    actualEndTime > 0 ? (playheadPosition / actualEndTime) * 100 : 0;

  const showResizeHandles = !isPlaying && selectedClip && clipBounds;

  const showTextClipHandles = !isPlaying && selectedTextClip && textClipBounds;

  const showShapeClipHandles =
    !isPlaying && activeShapeClip && shapeClipBounds;

  const showSubtitleOverlay =
    !isPlaying && selectedSubtitleObj && subtitleBounds;

  const cropClip = useMemo(() => {
    if (!cropMode || !cropClipId) return null;

    for (const track of timelineTracks) {
      const clip = track.clips.find((c) => c.id === cropClipId);
      if (clip) return clip;
    }
    return null;
  }, [cropMode, cropClipId, timelineTracks]);

  const cropMediaData = useMemo(() => {
    if (!cropMode || !cropClipId || !cropClip) return null;

    const mediaItem = getMediaItem(cropClip.mediaId);
    if (!mediaItem) return null;

    let src: string | null = null;
    if (mediaItem.blob) {
      src = URL.createObjectURL(mediaItem.blob);
    } else if (mediaItem.originalUrl) {
      src = mediaItem.originalUrl;
    }

    if (!src) return null;

    return {
      src,
      type: mediaItem.type as "video" | "image",
    };
  }, [cropMode, cropClipId, cropClip, getMediaItem]);

  const cropVideoSrc = cropMediaData?.src ?? null;
  const cropMediaType = cropMediaData?.type ?? "video";

  const shouldShowCropMode = cropMode && cropClipId && cropClip && cropVideoSrc;

  return (
    <div
      ref={containerRef}
      data-tour="preview"
      className="flex-1 min-h-0 min-w-0 bg-background flex flex-col relative group overflow-hidden"
    >
      {/* Crop Mode View - Full Screen Overlay */}
      {shouldShowCropMode && (
        <CropModeView
          clip={cropClip!}
          videoSrc={cropVideoSrc}
          mediaType={cropMediaType}
          currentTime={playheadPosition}
          canvasWidth={canvasSize.width}
          canvasHeight={canvasSize.height}
          onCropChange={handleCropChange}
          onComplete={handleCropComplete}
          onCancel={handleCropCancel}
        />
      )}

      {/* Video Area */}
      <div
        ref={videoAreaRef}
        className={`flex-1 min-h-0 relative bg-background-secondary/30 transition-all duration-300 ${
          isMaximized || isFullscreen ? "p-0" : "p-4"
        } ${zoomLevel !== 0 ? "overflow-auto" : "overflow-hidden flex items-center justify-center"}`}
        onPointerMove={interactionMode !== "none" ? handleMouseMove : undefined}
        onPointerUp={handleMouseUp}
      >
        <div
          ref={overlayRef}
          className={`relative bg-black overflow-hidden transition-all duration-300 ${
            isMaximized || isFullscreen
              ? "rounded-none ring-0 shadow-none"
              : "shadow-stage rounded-xl ring-1 ring-border"
          }`}
          style={
            isMaximized || isFullscreen
              ? {
                  width: "100%",
                  height: "100%",
                  maxWidth: "none",
                }
              : zoomLevel === 0
                ? fitFrameStyle
                : {
                    height: `${450 * effectiveZoom}px`,
                    width: `calc(${450 * effectiveZoom}px * ${settings.width} / ${settings.height})`,
                    maxWidth: `${800 * effectiveZoom}px`,
                    flexShrink: 0,
                    margin: "auto",
                  }
          }
        >
          <canvas
            ref={canvasRef}
            // The desktop shell's floating window mirrors this canvas (desktop/src/artifact/floating.ts).
            data-ae-preview-canvas=""
            width={settings.width}
            height={settings.height}
            className="w-full h-full object-contain bg-black"
            onClick={handleCanvasClick}
            style={{
              cursor: isPlaying ? "default" : "pointer",
            }}
          />

          {/* Processing Overlay */}
          <ProcessingOverlay />

          {/* The Motion graphics form picking, or outlining, its target */}
          <TargetPickOverlay frameWidth={settings.width} frameHeight={settings.height} />

          {/* Alignment guide lines (shown while dragging) */}
          {!isPlaying && activeGuides && canvasDisplayRect && (
            <div className="absolute inset-0 pointer-events-none z-40">
              {activeGuides.xs.map((x, i) => (
                <div
                  key={`gx-${i}`}
                  className="absolute bg-fuchsia-9"
                  style={{
                    left:
                      canvasDisplayRect.canvasOffsetX +
                      x * canvasDisplayRect.actualWidth,
                    top: canvasDisplayRect.canvasOffsetY,
                    width: 1,
                    height: canvasDisplayRect.actualHeight,
                    boxShadow: "0 0 4px var(--plum-9)",
                  }}
                />
              ))}
              {activeGuides.ys.map((y, i) => (
                <div
                  key={`gy-${i}`}
                  className="absolute bg-fuchsia-9"
                  style={{
                    left: canvasDisplayRect.canvasOffsetX,
                    top:
                      canvasDisplayRect.canvasOffsetY +
                      y * canvasDisplayRect.actualHeight,
                    width: canvasDisplayRect.actualWidth,
                    height: 1,
                    boxShadow: "0 0 4px var(--plum-9)",
                  }}
                />
              ))}
            </div>
          )}

          {/* Freehand mask drawing surface, aligned to the visible video area
              so a stroke maps straight onto normalized mask coordinates. */}
          {maskDrawMode && canvasDisplayRect && (
            <div
              className="absolute z-40"
              style={{
                left: canvasDisplayRect.canvasOffsetX,
                top: canvasDisplayRect.canvasOffsetY,
                width: canvasDisplayRect.actualWidth,
                height: canvasDisplayRect.actualHeight,
              }}
            >
              <MaskDrawOverlay
                onCommit={handleMaskDrawCommit}
                onCancel={handleMaskDrawCancel}
              />
            </div>
          )}

          {/* Motion Path Overlay */}
          {/* Over the visible canvas, at the size it is drawn: the path was
              in project pixels, so at "Fit" its points were outside the preview. */}
          {motionPathMode && motionPathConfig && motionPathClip && canvasDisplayRect && (
            <div
              className="absolute pointer-events-auto z-30"
              style={{
                left: canvasDisplayRect.canvasOffsetX,
                top: canvasDisplayRect.canvasOffsetY,
                width: canvasDisplayRect.actualWidth,
                height: canvasDisplayRect.actualHeight,
              }}
            >
              <MotionPathOverlay
                config={motionPathConfig}
                canvasWidth={settings.width}
                canvasHeight={settings.height}
                displayWidth={canvasDisplayRect.actualWidth}
                displayHeight={canvasDisplayRect.actualHeight}
                space={motionPathClip.space}
                currentTime={playheadPosition - motionPathClip.startTime}
                clipDuration={motionPathClip.duration}
                onPointMove={handleMotionPathPointMove}
                onPointAdd={handleMotionPathPointAdd}
                onPointRemove={handleMotionPathPointRemove}
                onControlPointMove={handleMotionPathControlPointMove}
                disabled={isPlaying}
              />
            </div>
          )}

          {/* Particle Effects Renderer */}
          {particleEffects.length > 0 && (
            <div className="absolute inset-0 pointer-events-none z-20">
              <ParticleRenderer
                effects={particleEffects}
                width={settings.width}
                height={settings.height}
                currentTime={playheadPosition}
                isPlaying={isPlaying}
              />
            </div>
          )}

          {/* Export Overlay */}
          {exportState.isExporting && (
            <div className="absolute inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50">
              <div className="bg-background-secondary/95 rounded-xl p-6 max-w-sm w-full mx-4 shadow-2xl border border-border">
                <div className="flex items-center gap-3 mb-4">
                  <div className="w-10 h-10 rounded-full bg-primary/20 flex items-center justify-center">
                    <Loader2 size={20} className="text-primary animate-spin" />
                  </div>
                  <div>
                    <h3 className="text-2 font-semibold text-text-primary">
                      {t("export.title")}
                    </h3>
                    <p className="text-1 text-text-muted">
                      {exportState.phase || t("export.preparing")}
                    </p>
                  </div>
                </div>

                <div className="mb-4">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-10px text-text-secondary">
                      {t("export.progress")}
                    </span>
                    <span className="text-10px text-text-muted font-mono">
                      {Math.round(exportState.progress)}%
                    </span>
                  </div>
                  <div className="h-2 bg-black/30 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-gradient-to-r from-primary to-primary-hover transition-all duration-300"
                      style={{ width: `${exportState.progress}%` }}
                    />
                  </div>
                </div>

                <p className="text-10px text-text-muted text-center">
                  {t("export.pleaseWait")}
                </p>
              </div>
            </div>
          )}

          {/* Selection outline, handles and aspect lock: picture or video,
              title, then shape, SVG, sticker or 3D scene. Sized to the box on
              screen, so a small box keeps its handles off what it selects. */}
          {!cropMode && showResizeHandles && clipBounds && (
            <SelectionOverlay
              tone="media"
              bounds={clipBounds}
              frameHeight={clipBounds.frameHeight}
              moveTitle={t("selection.dragToMove")}
              lockAspectRatio={lockAspectRatio}
              onToggleLock={toggleLockAspectRatio}
              onMoveStart={startClipMove}
              onResizeStart={startClipResize}
              onTap={handleCanvasClick}
            />
          )}

          {showTextClipHandles && textClipBounds && (
            <SelectionOverlay
              tone="text"
              bounds={textClipBounds}
              frameHeight={textClipBounds.frameHeight}
              moveTitle={t("selection.dragToMoveText")}
              lockAspectRatio={lockAspectRatio}
              onToggleLock={toggleLockAspectRatio}
              onMoveStart={startTextMove}
              onResizeStart={startTextResize}
              onTap={handleCanvasClick}
            />
          )}

          {showShapeClipHandles && shapeClipBounds && (
            <SelectionOverlay
              tone="shape"
              bounds={shapeClipBounds}
              frameHeight={shapeClipBounds.frameHeight}
              moveTitle={t("selection.dragToMoveShape")}
              lockAspectRatio={lockAspectRatio}
              onToggleLock={toggleLockAspectRatio}
              onMoveStart={startShapeMove}
              onResizeStart={startShapeResize}
              onTap={handleCanvasClick}
            />
          )}

          {/* Subtitle Selection Overlay */}
          {showSubtitleOverlay && subtitleBounds && (
            // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer drag on the preview canvas; the keyboard sets the same caption offset with the inspector's caption position fields (CaptionStyleSection)
            <div
              className="absolute cursor-move touch-none"
              style={{
                left: subtitleBounds.x,
                top: subtitleBounds.y,
                width: subtitleBounds.width,
                height: subtitleBounds.height,
                pointerEvents: "auto",
              }}
              onPointerDown={handleCaptionPointerDown}
              onMouseDown={stopCaptionMouseDown}
              title={t("selection.dragToPositionCaptions")}
            >
              {/* Selection border - yellow/orange for subtitles. Drop the pulse
                  while dragging so the box tracks the pointer crisply. */}
              <div
                className={`absolute inset-0 border-2 border-yellow-8 rounded-lg pointer-events-none ${
                  isDraggingCaption ? "" : "animate-pulse"
                }`}
              />
              <div className="absolute -top-6 left-1/2 -translate-x-1/2 px-2 py-0.5 bg-yellow-9 rounded text-10px font-medium text-black whitespace-nowrap pointer-events-none">
                {isDraggingCaption ? t("selection.positioningCaptions") : t("selection.captionHint")}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Player Controls with integrated Scrub Bar */}
      <div
        className={`border-t border-border transition-all duration-300 ${
          isMaximized || isFullscreen
            ? "absolute bottom-0 left-0 right-0 z-50 bg-background-secondary backdrop-blur-sm"
            : "z-20 bg-background-secondary"
        }`}
      >
        {/* Scrub Bar - integrated at top of controls */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: click-to-seek mouse shortcut; the keyboard seeks with the timeline's Playhead slider and the skip back/forward buttons beside it */}
        <div
          className="h-1.5 bg-background-tertiary cursor-pointer group hover:h-2.5 transition-all relative"
          onClick={handleScrubClick}
        >
          <div
            className="h-full bg-primary relative pointer-events-none shadow-[0_0_10px_color-mix(in_srgb,var(--brand)_50%,transparent)]"
            style={{ width: `${progressPercentage}%` }}
          >
            <div className="absolute right-0 top-1/2 -translate-y-1/2 w-3 h-3 bg-white rounded-full shadow-md opacity-0 group-hover:opacity-100 transition-opacity transform scale-0 group-hover:scale-100 duration-100 border border-black/20" />
          </div>
        </div>

        {/* Controls row. Nothing in it shrinks; it condenses a level instead
            (see controlsLevel), so its natural width is what gets measured. */}
        <div
          ref={controlsRowRef}
          data-condense={controlsLevel}
          className={`h-12 grid grid-cols-[minmax(max-content,1fr)_auto_minmax(max-content,1fr)] items-center gap-2 ${
            controlsLevel >= 1 ? "px-3" : "px-6"
          }`}
        >
        <div className="flex items-center gap-2 justify-self-start">
          {controlsLevel < 4 && (
            <div
              className={`font-mono text-text-primary tabular-nums tracking-wider ${
                controlsLevel >= 1 ? "text-1" : "text-2 w-24"
              }`}
            >
              {formatTime(playheadPosition)}
            </div>
          )}

          {rendererType !== "none" && controlsLevel < 1 && (
            <span
              className={`text-10px px-1.5 py-0.5 rounded ${
                rendererType === "webgpu"
                  ? "bg-green-9/20 text-green-11"
                  : "bg-gray-8/20 text-gray-11"
              }`}
              title={t("controls.renderingWith", { renderer: rendererType.toUpperCase() })}
            >
              {rendererType.toUpperCase()}
            </span>
          )}
        </div>

        <div
          className={`flex items-center ${controlsLevel >= 1 ? "gap-3" : "gap-6"}`}
        >
          <IconButton
            icon={SkipBack}
            onClick={handleSkipBack}
            title={t("controls.skipBack", { seconds: 5 })}
          />
          <button
            onClick={() => {
              togglePlayback();
            }}
            aria-label={isPlaying ? t("controls.pause") : t("controls.play")}
            title={isPlaying ? t("controls.pauseShortcut") : t("controls.playShortcut")}
            className="shrink-0 w-10 h-10 rounded-full bg-primary hover:bg-primary-hover active:bg-primary-active flex items-center justify-center text-primary-foreground transition-all shadow-[0_0_15px_color-mix(in_srgb,var(--brand)_40%,transparent)] hover:shadow-[0_0_25px_color-mix(in_srgb,var(--brand)_60%,transparent)] transform hover:scale-105"
          >
            {isPlaying ? (
              <Pause size={18} fill="currentColor" />
            ) : (
              <Play size={18} fill="currentColor" className="ml-0.5" />
            )}
          </button>
          <IconButton
            icon={SkipForward}
            onClick={handleSkipForward}
            title={t("controls.skipForward", { seconds: 5 })}
          />
        </div>

        <div
          className={`flex items-center justify-self-end ${
            controlsLevel >= 1 ? "gap-1" : "gap-2"
          }`}
        >
          {controlsLevel < 2 && (
            <>
              <button
                onClick={() => toggleCanvasGuides()}
                className={`p-2 rounded-lg hover:bg-background-elevated transition-colors ${
                  canvasGuides.enabled
                    ? "text-primary"
                    : "text-text-secondary hover:text-text-primary"
                }`}
                title={
                  canvasGuides.enabled
                    ? t("controls.alignmentGuidesOn")
                    : t("controls.alignmentGuidesOff")
                }
              >
                <Ruler size={16} />
              </button>
              <button
                onClick={() => toggleCanvasSnap()}
                className={`p-2 rounded-lg hover:bg-background-elevated transition-colors ${
                  canvasSnap.enabled
                    ? "text-primary"
                    : "text-text-secondary hover:text-text-primary"
                }`}
                title={
                  canvasSnap.enabled
                    ? t("controls.snapToGridOn")
                    : t("controls.snapToGridOff")
                }
              >
                <Grid3x3 size={16} />
              </button>
              <button
                onClick={() => setIsMuted(!isMuted)}
                aria-label={isMuted ? t("controls.unmute") : t("controls.mute")}
                title={isMuted ? t("controls.unmute") : t("controls.mute")}
                className={`p-2 rounded-lg hover:bg-background-elevated transition-colors ${
                  isMuted
                    ? "text-red-11"
                    : "text-text-secondary hover:text-text-primary"
                }`}
              >
                {isMuted ? <VolumeX size={16} /> : <Volume2 size={16} />}
              </button>
            </>
          )}

          {/* Zoom Control */}
          {controlsLevel < 3 && (
          <div className="relative">
            <button
              onClick={() => setShowZoomMenu(!showZoomMenu)}
              className="px-2 py-1 rounded-lg text-1 font-mono text-text-secondary hover:text-text-primary hover:bg-background-elevated transition-colors"
              title={t("controls.previewZoom")}
            >
              <div className="flex items-center gap-1">
                <ZoomIn size={14} />
                <span>{zoomLevel === 0 ? t("controls.fit") : `${Math.round(zoomLevel * 100)}%`}</span>
              </div>
            </button>
            {showZoomMenu && (
              <>
                {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: click-outside backdrop; Escape closes the menu (document keydown effect near controlsLevel) */}
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setShowZoomMenu(false)}
                />
                <div className="absolute bottom-full mb-1 left-1/2 -translate-x-1/2 bg-background-elevated border border-border rounded-lg shadow-xl py-1 z-50 min-w-ui-80 max-h-ui-240 overflow-y-auto">
                  {ZOOM_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      onClick={() => {
                        setZoomLevel(opt.value);
                        setShowZoomMenu(false);
                      }}
                      className={`w-full px-3 py-1.5 text-1 font-mono text-left hover:bg-background-secondary transition-colors ${
                        zoomLevel === opt.value
                          ? "text-primary"
                          : "text-text-secondary"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          )}

          {controlsLevel >= 2 && (
            <div className="relative">
              <button
                onClick={() => setShowControlsMenu((v) => !v)}
                aria-label={t("controls.moreControls")}
                aria-expanded={showControlsMenu}
                title={t("controls.moreControls")}
                className={`p-2 rounded-lg transition-colors ${
                  showControlsMenu
                    ? "text-primary bg-primary/20"
                    : "text-text-secondary hover:text-text-primary hover:bg-background-elevated"
                }`}
              >
                <MoreHorizontal size={16} />
              </button>
              {showControlsMenu && (
                <>
                  {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: click-outside backdrop; Escape closes the menu (document keydown effect near controlsLevel) */}
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => setShowControlsMenu(false)}
                  />
                  <div
                    role="menu"
                    className="absolute bottom-full mb-1 right-0 bg-background-elevated border border-border rounded-lg shadow-xl py-1 z-50 w-52 max-h-[min(360px,70vh)] overflow-y-auto text-1"
                  >
                    {[
                      {
                        id: "guides",
                        label: t("controls.alignmentGuides"),
                        icon: Ruler,
                        on: canvasGuides.enabled,
                        run: () => toggleCanvasGuides(),
                      },
                      {
                        id: "snap",
                        label: t("controls.snapToGrid"),
                        icon: Grid3x3,
                        on: canvasSnap.enabled,
                        run: () => toggleCanvasSnap(),
                      },
                      {
                        id: "mute",
                        label: t("controls.mute"),
                        icon: isMuted ? VolumeX : Volume2,
                        on: isMuted,
                        run: () => setIsMuted(!isMuted),
                      },
                    ].map(({ id, label, icon: Icon, on, run }) => (
                      <button
                        key={id}
                        role="menuitemcheckbox"
                        aria-checked={on}
                        onClick={() => run()}
                        className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-text-secondary hover:text-text-primary hover:bg-background-secondary transition-colors"
                      >
                        <Icon size={14} />
                        <span className="flex-1">{label}</span>
                        {on && <Check size={12} className="text-primary" />}
                      </button>
                    ))}
                    {controlsLevel >= 3 && (
                      <>
                        <div className="my-1 border-t border-border" />
                        <div className="px-3 py-1 text-10px uppercase tracking-wider text-text-muted">
                          {t("controls.previewZoom")}
                        </div>
                        <div className="grid grid-cols-3 gap-0.5 px-2 pb-1">
                          {ZOOM_OPTIONS.map((opt) => (
                            <button
                              key={opt.value}
                              role="menuitemradio"
                              aria-checked={zoomLevel === opt.value}
                              onClick={() => setZoomLevel(opt.value)}
                              className={`px-1.5 py-1 rounded font-mono text-11px hover:bg-background-secondary transition-colors ${
                                zoomLevel === opt.value
                                  ? "text-primary bg-primary/10"
                                  : "text-text-secondary"
                              }`}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                    {controlsLevel >= 5 && (
                      <>
                        <div className="my-1 border-t border-border" />
                        <button
                          role="menuitem"
                          onClick={() => {
                            setShowControlsMenu(false);
                            handleFullscreen();
                          }}
                          className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-text-secondary hover:text-text-primary hover:bg-background-secondary transition-colors"
                        >
                          <Monitor size={14} />
                          <span>{isFullscreen ? t("controls.exitFullScreen") : t("controls.fullScreen")}</span>
                        </button>
                        <button
                          role="menuitem"
                          onClick={() => {
                            setShowControlsMenu(false);
                            handleMaximize();
                          }}
                          className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-text-secondary hover:text-text-primary hover:bg-background-secondary transition-colors"
                        >
                          {isMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                          <span>{isMaximized ? t("controls.restoreSize") : t("controls.maximize")}</span>
                        </button>
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {controlsLevel < 5 && (
            <>
          {controlsLevel < 1 && <div className="w-px h-4 bg-border mx-2" />}
          <button
            onClick={handleFullscreen}
            title={isFullscreen ? t("controls.exitFullScreen") : t("controls.fullScreen")}
            className={`p-2 rounded-lg transition-colors ${
              isFullscreen
                ? "text-primary bg-primary/20"
                : "text-text-secondary hover:text-text-primary hover:bg-background-elevated"
            }`}
          >
            <Monitor size={16} />
          </button>
          <button
            onClick={handleMaximize}
            title={isMaximized ? t("controls.restoreSize") : t("controls.maximize")}
            className={`p-2 rounded-lg transition-colors ${
              isMaximized
                ? "text-primary bg-primary/20"
                : "text-text-secondary hover:text-text-primary hover:bg-background-elevated"
            }`}
          >
            {isMaximized ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
            </>
          )}
        </div>
        </div>
      </div>
    </div>
  );
};

export default Preview;
