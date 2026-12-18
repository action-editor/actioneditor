import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { ChevronDown, Zap, Captions, Loader2, HardDrive, Check, X, Search, Command, Braces } from "lucide-react";
import { useProjectStore } from "../stores/project-store";
import { useShotstackMetadataStore } from "../stores/shotstack-metadata-store";
import { useUIStore } from "../stores/ui-store";
import { useEngineStore } from "../stores/engine-store";
import type {
  Clip,
  FitMode,
  GraphicConversionTarget,
  Transform,
} from "@actioneditor/core";
import {
  type ChromaKeySettings,
  type CaptionAnimationStyle,
  CAPTION_ANIMATION_STYLES,
  getAnimationStyleDisplayName,
  getParticleEngine,
  listCaptionAnimations,
  onCaptionAnimationsChanged,
  type ParticleEffect,
  type ParticleConfig,
  sceneEngine,
} from "@actioneditor/core";
import {
  VideoEffectsSection,
  FilterPresetsPanel,
  GreenScreenSection,
  PiPSection,
  MaskSection,
  ColorGradingSection,
  AudioEffectsSection,
  TextSection,
  TextAnimationSection,
  GraphicKindSection,
  LottieSection,
  PluginClipSection,
  Scene3DSection,
  isScene3DClipId,
  KeyframesSection,
  BlendingSection,
  Transform3DSection,
  MotionTrackingSection,
  AudioDuckingSection,
  NestedSequenceSection,
  AdjustmentLayerSection,
  ClipTransitionSection,
  TransitionInspector,
  BackgroundRemovalSection,
  AutoReframeSection,
  AutoCutSilenceSection,
  CropSection,
  SpeedSection,
  SpeedRampSection,
  MotionPresetsPanel,
  EmphasisAnimationSection,
  MotionPathSection,
  ParticleEffectsSection,
  AudioTextSyncPanel,
  BeatSyncSection,
  MarkersPanel,
  MusicLibraryPanel,
  AlignmentSection,
  CaptionStyleSection,
  CaptionGeneratePanel,
  MergeFieldSection,
  ClipTimingSection,
} from "./inspector";
import { AudioFadeSection } from "./inspector/AudioFadeSection";
import { useProjectMediaStore } from "../stores/project-media-store";
import { toast } from "../stores/notification-store";
import { PresenterInspectorSection } from "./inspector/PresenterInspectorSection";
import { PresenterPanel } from "./inspector/PresenterPanel";
import { PhotoEditorSection } from "./inspector/PhotoEditorSection";
import { BackgroundInspectorSection } from "./inspector/BackgroundInspectorSection";
import { AiImageInspectorSection } from "./inspector/AiImageInspectorSection";
import {
  AiSceneInspectorSection,
  ConvertToAiSceneButton,
} from "./inspector/AiSceneInspectorSection";
import { TalkingPortraitInspectorSection } from "./inspector/TalkingPortraitInspectorSection";
import { ProjectAssetsSections } from "./inspector/ProjectAssetsSections";
import { GenerateVideoButton } from "./GenerateVideoButton";
import { Section } from "./inspector/Section";
import { MotionSection } from "./inspector/MotionSection";
import {
  TurnIntoVoiceoverButton,
  VoiceoverInspectorSection,
} from "./inspector/VoiceoverInspectorSection";
import {
  useAiImageForClip,
  useAiSceneForClip,
  useTalkingPortraitForClip,
  useVoiceoverForClip,
} from "./ai-scene-ext";
import { retimeCaptionWords } from "./caption-retime";
import { revealSelectionScrollTop } from "./inspector/reveal-selection";
import { useClipKindText } from "../plugins/clip-kind-text";
import {
  getAudioBridgeEffects,
  initializeAudioBridgeEffects,
  DEFAULT_EQ_BANDS,
} from "../bridges/audio-bridge-effects";
import { getTransitionBridge } from "../bridges/transition-bridge";
import {
  Input,
  LabeledSlider,
  Switch,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  SelectGroup,
  SelectLabel,
} from "@actioneditor/ui";

const EmptyState: React.FC = () => {
  const t = useTranslations("inspector.panel");
  return (
  <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
    <p className="text-2 text-text-secondary mb-2">{t("noSelection")}</p>
    <p className="text-1 text-text-muted">
      {t("selectClipHint")}
    </p>
  </div>
  );
};

const ParticleEffectsSectionWrapper: React.FC<{
  clipId: string;
  clipDuration: number;
  clipStartTime: number;
}> = ({ clipId, clipDuration, clipStartTime }) => {
  const [updateTrigger, setUpdateTrigger] = React.useState(0);
  const particleEngine = React.useMemo(() => getParticleEngine(), []);

  const effects = React.useMemo(() => {
    return particleEngine.getEffectsForClip(clipId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipId, particleEngine, updateTrigger]);

  const handleAddEffect = React.useCallback(
    (effect: ParticleEffect) => {
      particleEngine.addEffect(effect);
      setUpdateTrigger((v) => v + 1);
    },
    [particleEngine]
  );

  const handleUpdateEffect = React.useCallback(
    (effectId: string, config: Partial<ParticleConfig>) => {
      particleEngine.updateEffect(effectId, config);
      setUpdateTrigger((v) => v + 1);
    },
    [particleEngine]
  );

  const handleRemoveEffect = React.useCallback(
    (effectId: string) => {
      particleEngine.removeEffect(effectId);
      setUpdateTrigger((v) => v + 1);
    },
    [particleEngine]
  );

  const handleToggleEffect = React.useCallback(
    (effectId: string, enabled: boolean) => {
      particleEngine.toggleEffect(effectId, enabled);
      setUpdateTrigger((v) => v + 1);
    },
    [particleEngine]
  );

  const handleUpdateTiming = React.useCallback(
    (effectId: string, startTime: number, duration: number) => {
      particleEngine.updateEffectTiming(effectId, startTime, duration);
      setUpdateTrigger((v) => v + 1);
    },
    [particleEngine]
  );

  return (
    <ParticleEffectsSection
      clipId={clipId}
      clipDuration={clipDuration}
      clipStartTime={clipStartTime}
      effects={effects}
      onAddEffect={handleAddEffect}
      onUpdateEffect={handleUpdateEffect}
      onRemoveEffect={handleRemoveEffect}
      onToggleEffect={handleToggleEffect}
      onUpdateTiming={handleUpdateTiming}
    />
  );
};

/** Upload destination chips — shared state with Assets panel */
const UploadDestinationChips: React.FC = React.lazy(
  () => import("./StorageDestinationChips"),
);

const UploadDestinationChipsWrapper: React.FC = () => (
  <React.Suspense fallback={null}>
    <UploadDestinationChips />
  </React.Suspense>
);

/**
 * The caption animations that are not built in (a plugin's, registered while it is switched on), as
 * rows of the subtitle animation menu. Read from the registry and kept in step with it: no id is listed here.
 */
const RegisteredCaptionAnimationItems: React.FC = () => {
  const [animations, setAnimations] = useState(listCaptionAnimations);
  useEffect(() => {
    setAnimations(listCaptionAnimations());
    return onCaptionAnimationsChanged(() => setAnimations(listCaptionAnimations()));
  }, []);
  const builtIn = new Set<string>(CAPTION_ANIMATION_STYLES);
  return (
    <>
      {animations
        .filter((animation) => !builtIn.has(animation.id))
        .map((animation) => (
          <SelectItem key={animation.id} value={animation.id}>
            {animation.label}
          </SelectItem>
        ))}
    </>
  );
};

export const InspectorPanel: React.FC<{ responsiveWidth?: string; onClose?: () => void }> = ({ responsiveWidth, onClose }) => {
  const t = useTranslations("inspector.panel");
  const replaceMediaSelectId = useId();
  // Stores
  const { getClip, getMediaItem, addSubtitle, updateSubtitle, getSubtitle } =
    useProjectStore();
  const project = useProjectStore((state) => state.project);
  const { getSelectedClipIds } = useUIStore();
  const openModal = useUIStore((state) => state.openModal);
  const select = useUIStore((state) => state.select);
  const selectedItems = useUIStore((state) => state.selectedItems);
  const selectedClipIds = getSelectedClipIds();
  const hasSelectedClip = selectedItems.some(
    (item) =>
      item.type === "clip" ||
      item.type === "text-clip" ||
      item.type === "shape-clip",
  );
  const getTitleEngine = useEngineStore((state) => state.getTitleEngine);
  const getGraphicsEngine = useEngineStore((state) => state.getGraphicsEngine);

  // Check if a subtitle is selected
  const selectedSubtitleId = useMemo(() => {
    const subtitleSelection = selectedItems.find(
      (item) => item.type === "subtitle",
    );
    return subtitleSelection?.id || null;
  }, [selectedItems]);

  const selectedSubtitle = useMemo(() => {
    if (!selectedSubtitleId) return null;
    return getSubtitle(selectedSubtitleId) || null;
  }, [selectedSubtitleId, getSubtitle, project.timeline.subtitles]);

  // Get selected clip (check regular clips, text clips, and shape clips)
  const selectedClip = useMemo(() => {
    if (selectedClipIds.length !== 1) return null;
    const clipId = selectedClipIds[0];
    const regularClip = getClip(clipId);
    if (regularClip) return regularClip;
    const titleEngine = getTitleEngine();
    const textClip = titleEngine?.getTextClip(clipId);
    if (textClip) {
      return {
        id: textClip.id,
        mediaId: `text-${textClip.id}`,
        startTime: textClip.startTime,
        duration: textClip.duration,
        inPoint: 0,
        outPoint: textClip.duration,
        transform: textClip.transform || {
          position: { x: 0, y: 0 },
          scale: { x: 1, y: 1 },
          rotation: 0,
          anchor: { x: 0.5, y: 0.5 },
          opacity: 1,
        },
        effects: [],
        text: textClip.text,
        trackId: textClip.trackId,
      };
    }
    const graphicsEngine = getGraphicsEngine();
    const shapeClip = graphicsEngine?.getShapeClip(clipId);
    if (shapeClip) {
      return {
        id: shapeClip.id,
        mediaId: `shape-${shapeClip.id}`,
        startTime: shapeClip.startTime,
        duration: shapeClip.duration,
        inPoint: 0,
        outPoint: shapeClip.duration,
        transform: shapeClip.transform || {
          position: { x: 0, y: 0 },
          scale: { x: 1, y: 1 },
          rotation: 0,
          anchor: { x: 0.5, y: 0.5 },
          opacity: 1,
        },
        effects: [],
        shapeType: shapeClip.shapeType,
        trackId: shapeClip.trackId,
      };
    }
    const svgClip = graphicsEngine?.getSVGClip(clipId);
    if (svgClip) {
      return {
        id: svgClip.id,
        mediaId: `svg-${svgClip.id}`,
        startTime: svgClip.startTime,
        duration: svgClip.duration,
        inPoint: 0,
        outPoint: svgClip.duration,
        transform: svgClip.transform || {
          position: { x: 0, y: 0 },
          scale: { x: 1, y: 1 },
          rotation: 0,
          anchor: { x: 0.5, y: 0.5 },
          opacity: 1,
        },
        effects: [],
        svgContent: svgClip.svgContent,
        trackId: svgClip.trackId,
      };
    }
    const stickerClip = graphicsEngine?.getStickerClip(clipId);
    if (stickerClip) {
      return {
        id: stickerClip.id,
        mediaId: `sticker-${stickerClip.id}`,
        startTime: stickerClip.startTime,
        duration: stickerClip.duration,
        inPoint: 0,
        outPoint: stickerClip.duration,
        transform: stickerClip.transform || {
          position: { x: 0, y: 0 },
          scale: { x: 1, y: 1 },
          rotation: 0,
          anchor: { x: 0.5, y: 0.5 },
          opacity: 1,
        },
        effects: [],
        imageUrl: stickerClip.imageUrl,
        trackId: stickerClip.trackId,
      };
    }
    const lottieClip = graphicsEngine?.getLottieClip(clipId);
    if (lottieClip) {
      return {
        id: lottieClip.id,
        mediaId: `lottie-${lottieClip.id}`,
        startTime: lottieClip.startTime,
        duration: lottieClip.duration,
        inPoint: 0,
        outPoint: lottieClip.duration,
        transform: lottieClip.transform || {
          position: { x: 0, y: 0 },
          scale: { x: 1, y: 1 },
          rotation: 0,
          anchor: { x: 0.5, y: 0.5 },
          opacity: 1,
        },
        effects: [],
        trackId: lottieClip.trackId,
      };
    }
    const pluginClip = graphicsEngine?.getPluginClip(clipId);
    if (pluginClip) {
      return {
        id: pluginClip.id,
        mediaId: `plugin-${pluginClip.id}`,
        startTime: pluginClip.startTime,
        duration: pluginClip.duration,
        inPoint: 0,
        outPoint: pluginClip.duration,
        transform: pluginClip.transform || {
          position: { x: 0, y: 0 },
          scale: { x: 1, y: 1 },
          rotation: 0,
          anchor: { x: 0.5, y: 0.5 },
          opacity: 1,
        },
        effects: [],
        trackId: pluginClip.trackId,
      };
    }
    return null;
  }, [
    selectedClipIds,
    getClip,
    getTitleEngine,
    getGraphicsEngine,
    project.modifiedAt,
  ]);

  /**
   * Scene and object clips are not `Clip`s — they carry a 3D transform in
   * metres rather than the 2D one every section above assumes — so they take
   * their own branch instead of being squeezed into `selectedClip`.
   */
  const scene3dClipId = useMemo(() => {
    if (selectedClip || selectedClipIds.length !== 1) return null;
    return isScene3DClipId(selectedClipIds[0]) ? selectedClipIds[0] : null;
    // biome-ignore lint/correctness/useExhaustiveDependencies: SceneEngine is a
    // singleton; modifiedAt is the signal that its contents changed.
  }, [selectedClip, selectedClipIds, project.modifiedAt]);

  const isSceneClip = useMemo(
    () => Boolean(scene3dClipId && sceneEngine.getSceneClip(scene3dClipId)),
    [scene3dClipId],
  );

  // Force re-render trigger - increment to force recalculation of engine values
  const [updateCounter, forceUpdate] = React.useReducer((x) => x + 1, 0);

  // Get current values from engines - recalculate when updateCounter changes
  const clipId = selectedClip?.id || "";
  const clipKindText = useClipKindText();

  // Selecting a clip brings its sections into sight when they start below the
  // panel's fold (inspector/reveal-selection.ts). Only this panel scrolls.
  const scrollRootRef = useRef<HTMLDivElement>(null);
  const selectionStartRef = useRef<HTMLDivElement>(null);
  const inspectorFocusNonce = useUIStore((state) => state.inspectorFocusNonce);
  useEffect(() => {
    if (!inspectorFocusNonce || !clipId) return;
    // A frame later: the selection's sections have to be laid out first.
    const frame = requestAnimationFrame(() => {
      const root = scrollRootRef.current;
      const block = selectionStartRef.current;
      if (!root || !block) return;
      const target = revealSelectionScrollTop({
        blockTop:
          block.getBoundingClientRect().top -
          root.getBoundingClientRect().top +
          root.scrollTop,
        scrollTop: root.scrollTop,
        clientHeight: root.clientHeight,
        scrollHeight: root.scrollHeight,
      });
      // At once, not smoothly: a click made while the panel glided would
      // land where the button was a moment before.
      if (target !== null) root.scrollTop = target;
    });
    return () => cancelAnimationFrame(frame);
  }, [inspectorFocusNonce, clipId]);

  const aiScene = useAiSceneForClip(clipId);
  const aiImage = useAiImageForClip(clipId);
  const talkingPortrait = useTalkingPortraitForClip(clipId);
  const voiceover = useVoiceoverForClip(clipId);

  const { addVideoEffect, updateVideoEffect, toggleVideoEffect } =
    useProjectStore();

  // Chroma key is a `chromaKey` entry in `clip.effects`, which is what
  // VideoEffectsEngine actually applies in preview and export — and what
  // round-trips through the saved template. The ChromaKeyEngine singleton this
  // panel used to write to was read by nothing.
  const chromaKeyEffect = useMemo(() => {
    if (!clipId) return null;
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        if (clip.id !== clipId) continue;
        return clip.effects.find((e) => e.type === "chromaKey") ?? null;
      }
    }
    return null;
  }, [project.timeline.tracks, clipId]);

  const chromaKeySettings = useMemo(() => {
    if (!chromaKeyEffect) return null;
    return {
      enabled: chromaKeyEffect.enabled,
      keyColor: { r: 0, g: 1, b: 0 },
      tolerance: 0.3,
      edgeSoftness: 0.1,
      spillSuppression: 0.5,
      ...(chromaKeyEffect.params as Record<string, unknown>),
    } as ChromaKeySettings;
  }, [chromaKeyEffect]);

  const patchChromaKey = useCallback(
    (patch: Record<string, unknown>) => {
      if (!clipId) return;
      if (chromaKeyEffect) {
        updateVideoEffect(clipId, chromaKeyEffect.id, patch);
      } else {
        addVideoEffect(clipId, "chromaKey", patch);
      }
    },
    [clipId, chromaKeyEffect, addVideoEffect, updateVideoEffect],
  );

  // Get updateClipTransform from store
  const updateClipTransform = useProjectStore(
    (state) => state.updateClipTransform,
  );

  // Transform handlers
  const handleTransformChange = useCallback(
    (changes: Partial<Transform>) => {
      if (!selectedClip) return;
      updateClipTransform(selectedClip.id, changes);
    },
    [selectedClip, updateClipTransform],
  );

  const handleChromaKeyToggle = useCallback(
    (enabled: boolean) => {
      if (!clipId) return;
      if (chromaKeyEffect) {
        toggleVideoEffect(clipId, chromaKeyEffect.id, enabled);
      } else if (enabled) {
        addVideoEffect(clipId, "chromaKey", {});
      }
    },
    [clipId, chromaKeyEffect, addVideoEffect, toggleVideoEffect],
  );

  const handleKeyColorChange = useCallback(
    (hexColor: string) => {
      const hex = hexColor.replace("#", "");
      patchChromaKey({
        keyColor: {
          r: parseInt(hex.substring(0, 2), 16) / 255,
          g: parseInt(hex.substring(2, 4), 16) / 255,
          b: parseInt(hex.substring(4, 6), 16) / 255,
        },
      });
    },
    [patchChromaKey],
  );

  const handleToleranceChange = useCallback(
    (tolerance: number) => patchChromaKey({ tolerance: tolerance / 100 }),
    [patchChromaKey],
  );

  const handleRemoveBackground = useCallback(() => {
    patchChromaKey({ keyColor: { r: 0, g: 1, b: 0 }, tolerance: 0.35 });
  }, [patchChromaKey]);

  const [isEnhancingAudio, setIsEnhancingAudio] = useState(false);
  const [audioEnhanced, setAudioEnhanced] = useState(false);

  const handleEnhanceAudio = useCallback(async () => {
    if (!selectedClip) return;
    setIsEnhancingAudio(true);
    try {
      await initializeAudioBridgeEffects();
      const bridge = getAudioBridgeEffects();
      const speechEQBands = DEFAULT_EQ_BANDS.map((band, i) => {
        let gain = 0;
        if (i === 0) gain = -3;
        if (i === 1) gain = 2;
        if (i === 2) gain = 4;
        if (i === 3) gain = 3;
        if (i === 4) gain = -2;
        return { ...band, gain };
      });
      const eqResult = bridge.applyEQ(selectedClip.id, speechEQBands);
      const compResult = bridge.applyCompressor(selectedClip.id, {
        threshold: -18,
        ratio: 3,
        attack: 0.005,
        release: 0.15,
      });
      if (eqResult.success && compResult.success) {
        setAudioEnhanced(true);
        setTimeout(() => setAudioEnhanced(false), 2000);
      }
      forceUpdate();
    } catch (error) {
      console.error("Failed to enhance audio:", error);
    } finally {
      setIsEnhancingAudio(false);
    }
  }, [selectedClip, forceUpdate]);

  const handleAutoColor = useCallback(() => {
    if (!selectedClip) return;
    addVideoEffect(selectedClip.id, "saturation");
    addVideoEffect(selectedClip.id, "contrast");
    addVideoEffect(selectedClip.id, "brightness");
    const effects = useProjectStore.getState().getVideoEffects(selectedClip.id);
    const satEffect = effects.find((e) => e.type === "saturation");
    const contEffect = effects.find((e) => e.type === "contrast");
    const brightEffect = effects.find((e) => e.type === "brightness");
    if (satEffect)
      updateVideoEffect(selectedClip.id, satEffect.id, { value: 1.15 });
    if (contEffect)
      updateVideoEffect(selectedClip.id, contEffect.id, { value: 1.1 });
    if (brightEffect)
      updateVideoEffect(selectedClip.id, brightEffect.id, { value: 5 });
  }, [selectedClip, addVideoEffect, updateVideoEffect]);

  // Default transform
  const defaultTransform: Transform = {
    position: { x: 0, y: 0 },
    scale: { x: 1, y: 1 },
    rotation: 0,
    opacity: 1,
    anchor: { x: 0.5, y: 0.5 },
    borderRadius: 0,
  };
  const transform = selectedClip?.transform || defaultTransform;

  // Derive UI state from engines
  const chromaKeyEnabled = chromaKeySettings?.enabled || false;
  const keyColor = chromaKeySettings
    ? `#${Math.round(chromaKeySettings.keyColor.r * 255)
        .toString(16)
        .padStart(2, "0")}${Math.round(chromaKeySettings.keyColor.g * 255)
        .toString(16)
        .padStart(2, "0")}${Math.round(chromaKeySettings.keyColor.b * 255)
        .toString(16)
        .padStart(2, "0")}`
    : "#00ff00";
  const tolerance = (chromaKeySettings?.tolerance || 0.3) * 100;

  /**
   * The cut this clip leads into, if there is one: the next clip on the same
   * track, plus any transition already sitting on that cut.
   *
   * A cross-clip transition needs two clips, which is why this panel was never
   * mounted — there was nowhere to get the second one from. Adjacency is decided
   * by the transition bridge so the panel and the renderer agree on what counts.
   */
  const transitionNeighbour = useMemo(() => {
    if (!selectedClip) return null;
    const track = project.timeline.tracks.find((t) =>
      t.clips.some((c) => c.id === selectedClip.id),
    );
    if (!track || (track.type !== "video" && track.type !== "image")) return null;

    const clipA = track.clips.find((c) => c.id === selectedClip.id);
    if (!clipA) return null;
    const bridge = getTransitionBridge();
    // Adjacency comes from the engine, which answers nothing until it is up.
    if (!bridge.isInitialized()) bridge.initialize();
    const pair = bridge
      .findAdjacentClipPairs(track)
      .find((p) => p.clipA.id === clipA.id);
    if (!pair) return null;

    // Read from the project, not the bridge's render map: the project is what a
    // reopened session has.
    const transition = (track.transitions ?? []).find(
      (t) => t.clipAId === pair.clipA.id && t.clipBId === pair.clipB.id,
    );
    return { clipA: pair.clipA, clipB: pair.clipB, transition };
  }, [selectedClip, project.timeline.tracks]);

  /**
   * Detect clip type based on track type and clip properties
   */
  const clipType = useMemo(() => {
    if (!selectedClip) return null;

    // Check mediaId prefix first for text, shape, and SVG clips (they may not be in timeline tracks)
    if (selectedClip.mediaId.startsWith("text-")) {
      return "text";
    }

    if (selectedClip.mediaId.startsWith("shape-")) {
      return "shape";
    }

    if (selectedClip.mediaId.startsWith("svg-")) {
      return "svg";
    }

    if (
      selectedClip.mediaId.startsWith("sticker-") ||
      selectedClip.mediaId.startsWith("emoji-")
    ) {
      return "sticker";
    }

    if (selectedClip.mediaId.startsWith("lottie-")) {
      return "lottie";
    }

    if (selectedClip.mediaId.startsWith("plugin-")) {
      return "plugin";
    }

    // Find the track this clip belongs to
    const track = project.timeline.tracks.find((t) =>
      t.clips.some((c) => c.id === selectedClip.id),
    );

    if (!track) return "video";

    // Check for clip types based on track type and media
    const mediaItem = project.mediaLibrary.items.find(
      (item) => item.id === selectedClip.mediaId,
    );

    if (track.type === "audio") {
      return "audio";
    }

    if (track.type === "presenter") {
      return "presenter";
    }

    // Checked before the image branch: a backdrop is an image, but it is
    // length-locked and full-canvas, so none of the image controls apply.
    if (track.type === "background") {
      return "background";
    }

    if (track.type === "image" || mediaItem?.type === "image") {
      return "image";
    }

    // Default to video for video tracks
    return "video";
  }, [selectedClip, project.timeline.tracks, project.mediaLibrary.items]);

  /**
   * Determine which sections to show based on clip type
   */
  const showVideoEffects = clipType === "video" || clipType === "image" || clipType === "presenter";
  const showColorGrading = clipType === "video" || clipType === "image" || clipType === "presenter";
  const showAudioEffects = clipType === "video" || clipType === "audio";
  const showTextSection = clipType === "text";
  const showLottieSection = clipType === "lottie";
  const showPluginSection = clipType === "plugin";
  // A clip-kind clip is named by its kind ("Countdown"), not its id.
  const pluginKindId = showPluginSection
    ? (getGraphicsEngine()?.getPluginClip(selectedClip?.id ?? "")?.kind ?? null)
    : null;
  /**
   * The switchable graphic kinds, which share one panel. Lottie is a graphic too
   * but stays out: its payload is an animation document nothing else can stand
   * in for, so there is nothing to convert it into.
   */
  const graphicKind: GraphicConversionTarget | null =
    clipType === "shape" || clipType === "svg" || clipType === "sticker"
      ? clipType
      : null;
  const showVideoControls = clipType === "video" || clipType === "image" || clipType === "presenter";
  const showTransformControls =
    clipType === "video" ||
    clipType === "image" ||
    clipType === "text" ||
    clipType === "shape" ||
    clipType === "svg" ||
    clipType === "sticker" ||
    clipType === "lottie" ||
    clipType === "plugin" ||
    clipType === "presenter";

  return (
    <div
      ref={scrollRootRef}
      data-tour="inspector"
      className={`${responsiveWidth || "w-80"} bg-background-secondary border-l border-border flex flex-col overflow-y-auto h-full min-h-0 custom-scrollbar select-text`}
    >
      <div className="p-5">
        <div className="flex items-center justify-between mb-5">
          {/* h2: a panel of the page, under the guest landing's h1 (WCAG 1.3.1 heading order). */}
          <h2 className="text-2 font-bold text-text-primary tracking-tight">
            {t("title")}
          </h2>
          {onClose && (
            <button
              onClick={onClose}
              className="p-1 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary transition-colors"
              title={t("closePanel")}
            >
              <X size={14} />
            </button>
          )}
        </div>

        {/* Search bar — moved from toolbar */}
        <div className="relative group mb-5">
          <div
            className={`absolute inset-0 bg-primary/20 rounded-xl blur-md transition-opacity duration-300 ${
              hasSelectedClip
                ? "opacity-100 animate-pulse"
                : "opacity-0 group-hover:opacity-100"
            }`}
          />
          <button
            data-tour="inspector-search"
            onClick={() => openModal("search")}
            className={`relative w-full bg-background-secondary border rounded-xl h-10 flex items-center px-4 gap-3 transition-all text-left shadow-inner ${
              hasSelectedClip
                ? "border-primary/50 ring-1 ring-primary/30"
                : "border-border group-hover:border-primary/50"
            }`}
          >
            <Search
              size={16}
              className={`transition-colors ${
                hasSelectedClip
                  ? "text-primary"
                  : "text-text-muted group-hover:text-primary"
              }`}
            />
            <span
              className={`flex-1 text-1 truncate transition-colors ${
                hasSelectedClip
                  ? "text-text-secondary"
                  : "text-text-muted group-hover:text-text-secondary"
              }`}
            >
              {t("search")}
            </span>
            <div className="flex items-center gap-1.5 px-2 py-0.5 rounded border border-border bg-background-tertiary">
              <Command size={10} className="text-text-muted" />
              <span className="text-10px text-text-muted font-mono">K</span>
            </div>
          </button>
        </div>

        {/*
          Generate Video sits with the search bar rather than in a section
          because a storyline is not a property of the selection: it is where AI
          video comes from in the first place, so it has to be reachable with
          nothing selected and an empty timeline.
        */}
        <div className="mb-5 space-y-2">
          <GenerateVideoButton className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl border border-primary/40 bg-primary/5 hover:bg-primary/10 text-1 font-medium text-text-primary transition-colors" />
        </div>

        {/*
          The project's own assets, above anything to do with the selection.
          They are what a clip gets made out of, so they stay put whether or not
          something is selected — unlike every section below, which describes
          one clip and disappears with it.
        */}
        <ProjectAssetsSections />

        {selectedClip ? (
          <>
            {/* Clip Info: where the selection's sections start */}
            <div
              ref={selectionStartRef}
              data-inspector-selection-start
              className="mb-4 p-3 bg-background-tertiary rounded-lg border border-border"
            >
              <p className="text-1 text-text-primary font-medium truncate">
                {pluginKindId
                  ? clipKindText.label(pluginKindId)
                  : `${selectedClip.id.substring(0, 20)}...`}
              </p>
              <p className="text-10px text-text-muted">
                {t("duration", { seconds: selectedClip.duration.toFixed(2) })}
              </p>
            </div>

            {/*
              AI recipes come first: when a clip is generated, the prompt and
              cast are what the user came here to change, not its transform.
            */}
            {/*
              Not gated on clipType: a talking portrait is a video clip, but it
              is just as valid on a presenter lane, and the recipe is the whole
              reason the clip exists either way.
            */}
            {talkingPortrait && (
              <Section
                title={t("sections.talkingPortrait")}
                sectionId="talking-portrait"
                defaultOpen={true}
              >
                <TalkingPortraitInspectorSection clipId={clipId} />
              </Section>
            )}

            {clipType === "video" && aiScene && (
              <Section title={t("sections.aiScene")} sectionId="ai-scene" defaultOpen={true}>
                <AiSceneInspectorSection clipId={clipId} />
              </Section>
            )}

            {clipType === "video" && !aiScene && !talkingPortrait && (
              <div className="mb-4">
                <ConvertToAiSceneButton clipId={clipId} />
              </div>
            )}

            {clipType === "image" && aiImage && (
              <Section title={t("sections.aiImage")} sectionId="ai-image" defaultOpen={true}>
                <AiImageInspectorSection clipId={clipId} />
              </Section>
            )}

            {clipType === "audio" && voiceover && (
              <Section
                title={t("sections.aiVoiceover")}
                sectionId="voiceover"
                defaultOpen={true}
              >
                <VoiceoverInspectorSection clipId={clipId} />
              </Section>
            )}

            {clipType === "audio" && !voiceover && (
              <div className="mb-4">
                <TurnIntoVoiceoverButton clipId={clipId} />
              </div>
            )}

            {/* Media Source — anything backed by a library item */}
            {(clipType === "video" ||
              clipType === "image" ||
              clipType === "audio") && (() => {
              const mediaItem = getMediaItem(selectedClip.mediaId);
              // An audio clip can only be re-pointed at audio; a video or image
              // clip at either, since both play in a visual lane.
              const isAudio = clipType === "audio";
              const mediaItems = project.mediaLibrary.items.filter((m) =>
                isAudio
                  ? m.type === "audio"
                  : m.type === "video" || m.type === "image",
              );
              return (
                <Section title={t("sections.mediaSource")} sectionId="media-source" defaultOpen={true}>
                  <div className="space-y-2">
                    {/* Current source info */}
                    <div className="flex items-center gap-2 p-2 bg-background rounded-lg border border-border">
                      {mediaItem?.thumbnailUrl ? (
                        <img
                          src={mediaItem.thumbnailUrl}
                          alt=""
                          className="w-10 h-7 rounded object-cover bg-background-tertiary shrink-0"
                        />
                      ) : (
                        <div className="w-10 h-7 rounded bg-background-tertiary shrink-0 flex items-center justify-center">
                          <span className="text-8px text-text-muted">{t("notAvailable")}</span>
                        </div>
                      )}
                      <div className="flex-1 min-w-0">
                        <p className="text-10px text-text-primary font-medium truncate">
                          {mediaItem?.name || t("unknown")}
                        </p>
                        {mediaItem?.originalUrl && (
                          <p className="text-9px text-text-muted truncate" title={mediaItem.originalUrl}>
                            {t("url", { url: mediaItem.originalUrl })}
                          </p>
                        )}
                        {mediaItem?.metadata && (
                          <p className="text-9px text-text-muted">
                            {mediaItem.metadata.width}×{mediaItem.metadata.height}
                            {mediaItem.metadata.duration > 0 && ` · ${mediaItem.metadata.duration.toFixed(1)}s`}
                          </p>
                        )}
                      </div>
                    </div>

                    {/* Replace from library */}
                    {mediaItems.length > 1 && (
                      <div>
                        <label htmlFor={replaceMediaSelectId} className="text-10px text-text-secondary block mb-1">
                          {t("replaceWithLibraryItem")}
                        </label>
                        <select
                          id={replaceMediaSelectId}
                          value={selectedClip.mediaId}
                          onChange={(e) => {
                            const newId = e.target.value;
                            if (newId !== selectedClip.mediaId) {
                              useProjectStore.getState().swapClipMedia(selectedClip.id, newId);
                            }
                          }}
                          className="w-full text-10px bg-background-tertiary border border-border rounded-lg px-2 py-1.5 text-text-primary focus:outline-none focus:border-primary transition-colors"
                        >
                          {mediaItems.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.id === selectedClip.mediaId ? t("currentItem", { name: m.name }) : m.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    {/* Import new file */}
                    <button
                      onClick={() => {
                        const input = document.createElement("input");
                        input.type = "file";
                        // An audio clip's replacement may be sound in a video
                        // container (.mp4, .mov), which "audio/*" greys out.
                        input.accept = isAudio ? "audio/*,video/*" : "video/*,image/*";
                        input.onchange = async (e) => {
                          const file = (e.target as HTMLInputElement).files?.[0];
                          if (file) {
                            const { replaceMediaWithFile } = await import("../services/replace-media-file");
                            const result = await replaceMediaWithFile(selectedClip.mediaId, file);
                            if (result.success) {
                              toast.success(t("mediaReplaced"), file.name);
                            } else {
                              toast.error(t("replaceFailed"), result.error?.message || t("unknownError"));
                            }
                          }
                        };
                        input.click();
                      }}
                      className="w-full px-3 py-1.5 text-10px font-medium rounded-lg border border-border bg-background-tertiary text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors"
                    >
                      {t("replaceWithNewFile")}
                    </button>

                    {/* Upload destination chips */}
                    <UploadDestinationChipsWrapper />

                    {/*
                      Audio included: a bound narration track is how a row swaps
                      its own voiceover in, and it was the one media kind the old
                      bind control refused.
                    */}
                    <MergeFieldSection clipId={selectedClip.id} />

                    {/* fixed / source / fill and start / end / after */}
                    <ClipTimingSection clipId={selectedClip.id} />
                  </div>
                </Section>
              );
            })()}

            {/*
              Audio as well as video: transcription decodes the clip's audio
              stream, which neither knows nor cares which container it came out
              of. Gating this on video hid it from voiceovers, narration and
              music — the clips most likely to be the thing being captioned.

              The body is the shared CaptionGeneratePanel, pointed at this clip.
              What used to be here was a third captioning implementation that
              POSTed to a rate-limited cloud Whisper endpoint (10 requests a
              minute) while the track headers and the captions lane were already
              transcribing in-browser through `services/caption-generation` —
              and it was the only one that could not say where the words should
              come from. Its source picker starts on this clip and can widen to
              the track or the whole timeline without leaving the Inspector.
            */}
            {(clipType === "video" || clipType === "audio") && (
              <Section title={t("sections.autoCaptions")} sectionId="auto-captions" defaultOpen={false}>
                <CaptionGeneratePanel
                  defaultSource={{ kind: "clip", clipId: selectedClip.id }}
                />
              </Section>
            )}

            {clipType === "video" && (
              <Section title={t("sections.backgroundRemoval")} sectionId="background-removal" defaultOpen={false}>
                <BackgroundRemovalSection clipId={clipId} />
              </Section>
            )}

            {clipType === "video" && (
              <Section title={t("sections.autoReframe")} sectionId="auto-reframe" defaultOpen={false}>
                <AutoReframeSection clipId={clipId} />
              </Section>
            )}

            {/*
              What the clip is, first — the audio answer to Media Source above.
              Left collapsed on purpose: the library synthesizes its whole
              catalogue the first time it mounts, and Section only renders its
              children once open, so nothing is generated until it is asked for.
            */}
            {clipType === "audio" && (
              <Section title={t("sections.musicLibrary")} sectionId="music-library">
                <MusicLibraryPanel clipId={clipId} showHeader={false} />
              </Section>
            )}

            {showAudioEffects && (
              <Section title={t("sections.autoCutSilence")} sectionId="auto-cut-silence" defaultOpen={false}>
                <AutoCutSilenceSection clipId={clipId} />
              </Section>
            )}

            {/* Beat Sync - Sync other clips to this audio's beats */}
            {clipType === "audio" && (
              <Section title={t("sections.beatSync")} sectionId="beat-sync" defaultOpen={false}>
                <AudioTextSyncPanel clipId={clipId} />
              </Section>
            )}

            {/* Beat markers and cutting on the beat. Separate from Beat Sync above,
                which retimes clips to fit beats rather than cutting on them. This
                is also what puts markers on the timeline ruler. */}
            {clipType === "audio" && (
              <Section
                title={t("sections.beatMarkers")}
                sectionId="beat-markers"
                defaultOpen={false}
              >
                <BeatSyncSection clipId={clipId} />
              </Section>
            )}

            {/*
              What the graphic is, and the settings for that kind, ahead of
              Transform: someone who opens the Inspector on a graphic is usually
              there to change the graphic, not to nudge it.
            */}
            {graphicKind && (
              <Section title={t("sections.graphic")} sectionId="graphic-kind" defaultOpen={true}>
                <GraphicKindSection clipId={clipId} kind={graphicKind} />
              </Section>
            )}

            {/*
              The words and how they look, ahead of Transform and open on
              selection: someone who clicks a text clip is almost always there
              to change the text, and a collapsed section below Transform hid
              where to do that. Keyed on the clip so it opens again on every
              text clip, even after it was collapsed on the last one.
            */}
            {showTextSection && (
              <Section
                key={clipId}
                title={t("sections.textProperties")}
                sectionId="text-properties"
                defaultOpen={true}
              >
                <TextSection clipId={clipId} />
              </Section>
            )}

            {/* Transform */}
            {showTransformControls && (
              <Section title={t("sections.transform")} sectionId="transform">
                <div className="space-y-3">
                  {/* Video/Image clips store position as pixel offset from center.
                      Text/Shape/SVG/Sticker store position as normalized 0-1. */}
                  <LabeledSlider
                    label={t("transform.positionX")}
                    value={
                      clipType === "video" || clipType === "image"
                        ? Math.round(transform.position.x)
                        : Math.round((transform.position.x - 0.5) * project.settings.width)
                    }
                    onChange={(px) =>
                      handleTransformChange({
                        position: {
                          ...transform.position,
                          x:
                            clipType === "video" || clipType === "image"
                              ? px
                              : px / project.settings.width + 0.5,
                        },
                      })
                    }
                    min={-Math.round(project.settings.width / 2)}
                    max={Math.round(project.settings.width / 2)}
                    step={1}
                    unit="px"
                  />
                  <LabeledSlider
                    label={t("transform.positionY")}
                    value={
                      clipType === "video" || clipType === "image"
                        ? Math.round(transform.position.y)
                        : Math.round((transform.position.y - 0.5) * project.settings.height)
                    }
                    onChange={(py) =>
                      handleTransformChange({
                        position: {
                          ...transform.position,
                          y:
                            clipType === "video" || clipType === "image"
                              ? py
                              : py / project.settings.height + 0.5,
                        },
                      })
                    }
                    min={-Math.round(project.settings.height / 2)}
                    max={Math.round(project.settings.height / 2)}
                    step={1}
                    unit="px"
                  />
                  <LabeledSlider
                    label={t("transform.scaleX")}
                    value={transform.scale.x * 100}
                    onChange={(x) =>
                      handleTransformChange({
                        scale: { ...transform.scale, x: x / 100 },
                      })
                    }
                    min={-300}
                    max={300}
                    step={1}
                    unit="%"
                  />
                  <LabeledSlider
                    label={t("transform.scaleY")}
                    value={transform.scale.y * 100}
                    onChange={(y) =>
                      handleTransformChange({
                        scale: { ...transform.scale, y: y / 100 },
                      })
                    }
                    min={-300}
                    max={300}
                    step={1}
                    unit="%"
                  />
                  <LabeledSlider
                    label={t("transform.rotation")}
                    value={transform.rotation}
                    onChange={(rotation) => handleTransformChange({ rotation })}
                    min={-180}
                    max={180}
                    step={1}
                    unit="°"
                  />
                  <LabeledSlider
                    label={t("transform.opacity")}
                    value={transform.opacity * 100}
                    onChange={(opacity) =>
                      handleTransformChange({ opacity: opacity / 100 })
                    }
                    min={0}
                    max={100}
                    step={1}
                    unit="%"
                  />
                  <LabeledSlider
                    label={t("transform.borderRadius")}
                    value={transform.borderRadius || 0}
                    onChange={(borderRadius) =>
                      handleTransformChange({ borderRadius })
                    }
                    min={0}
                    max={200}
                    step={1}
                    unit="px"
                  />
                  {clipType === "image" && (
                    <div className="space-y-1 pt-2 border-t border-border">
                      <span className="text-10px text-text-secondary">
                        {t("fitMode")}
                      </span>
                      <div className="grid grid-cols-4 gap-1">
                        {(
                          ["contain", "cover", "stretch", "none"] as FitMode[]
                        ).map((mode) => (
                          <button
                            key={mode}
                            onClick={() =>
                              handleTransformChange({ fitMode: mode })
                            }
                            className={`py-1.5 rounded text-9px capitalize transition-colors ${
                              (transform.fitMode || "none") === mode
                                ? "bg-primary text-primary-foreground"
                                : "bg-background-tertiary border border-border text-text-secondary hover:text-text-primary"
                            }`}
                          >
                            {t(`fitModes.${mode}`)}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </Section>
            )}

            {/* Crop */}
            {showVideoControls &&
              selectedClip &&
              !selectedClip.mediaId.startsWith("text-") &&
              !selectedClip.mediaId.startsWith("shape-") &&
              !selectedClip.mediaId.startsWith("svg-") &&
              !selectedClip.mediaId.startsWith("sticker-") && (
                <Section title={t("sections.crop")} sectionId="crop" defaultOpen={false}>
                  <CropSection clip={selectedClip as Clip} />
                </Section>
              )}

            {/* Speed & Direction */}
            {showVideoControls &&
              selectedClip &&
              !selectedClip.mediaId.startsWith("text-") &&
              !selectedClip.mediaId.startsWith("shape-") &&
              !selectedClip.mediaId.startsWith("svg-") &&
              !selectedClip.mediaId.startsWith("sticker-") && (
                <Section
                  title={t("sections.speed")}
                  sectionId="speed"
                  defaultOpen={true}
                >
                  <SpeedSection clip={selectedClip as Clip} />
                </Section>
              )}

            {/* Variable speed: ramp keyframes, freeze frames, pitch correction */}
            {showVideoControls &&
              selectedClip &&
              !selectedClip.mediaId.startsWith("text-") &&
              !selectedClip.mediaId.startsWith("shape-") &&
              !selectedClip.mediaId.startsWith("svg-") &&
              !selectedClip.mediaId.startsWith("sticker-") && (
                <Section
                  title={t("sections.speedRamping")}
                  sectionId="speed-ramp"
                  defaultOpen={false}
                >
                  <SpeedRampSection clip={selectedClip as Clip} />
                </Section>
              )}

            {/* Photo editing — layers, adjustments and retouching over a still */}
            {clipType === "image" && selectedClip && (
              <Section title={t("sections.photo")} sectionId="photo">
                <PhotoEditorSection
                  clipId={selectedClip.id}
                  mediaId={selectedClip.mediaId}
                />
              </Section>
            )}

            {/* AI Presenter — shown when the selected clip is on a presenter track */}
            {clipType === "presenter" && selectedClip && (
              <Section title={t("sections.presenter")} sectionId="presenter" defaultOpen={true}>
                <PresenterInspectorSection clipId={selectedClip.id} />
              </Section>
            )}

            {/* Alignment - Position element on canvas */}
            {(clipType === "video" ||
              clipType === "image" ||
              clipType === "text" ||
              clipType === "shape" ||
              clipType === "svg" ||
              clipType === "sticker") && (
              <Section
                title={t("sections.alignment")}
                sectionId="alignment"
                defaultOpen={false}
              >
                <AlignmentSection clipId={clipId} />
              </Section>
            )}

            {/* Blending - Layer compositing blend modes */}
            {(clipType === "video" ||
              clipType === "image" ||
              clipType === "text" ||
              clipType === "shape" ||
              clipType === "svg" ||
              clipType === "sticker") && (
              <Section
                title={t("sections.blending")}
                sectionId="blending"
                defaultOpen={false}
              >
                <BlendingSection clipId={clipId} />
              </Section>
            )}

            {/* 3D Transforms - After Effects-style 3D rotation */}
            {(clipType === "video" ||
              clipType === "image" ||
              clipType === "text" ||
              clipType === "shape" ||
              clipType === "svg" ||
              clipType === "sticker") && (
              <Section
                title={t("sections.transform3d")}
                sectionId="transform-3d"
                defaultOpen={false}
              >
                <Transform3DSection clipId={clipId} />
              </Section>
            )}

            {/* Motion - the Look and the motion-graphics knobs, every clip */}
            <Section title={t("sections.motion")} sectionId="motion" defaultOpen={false}>
              <MotionSection clipId={clipId} />
            </Section>

            {/* Keyframes - Using KeyframeEngine */}
            <Section title={t("sections.keyframes")} sectionId="keyframes">
              <KeyframesSection clipId={clipId} />
            </Section>

            {/* Entry/Exit Transitions - For all visual clips */}
            {(clipType === "video" ||
              clipType === "image" ||
              clipType === "text" ||
              clipType === "shape" ||
              clipType === "svg" ||
              clipType === "sticker") && (
              <Section
                title={t("sections.entryExitTransitions")}
                sectionId="transitions"
                defaultOpen={false}
              >
                <ClipTransitionSection clipId={clipId} />
              </Section>
            )}

            {/* Cross-clip transition — only where there is a cut to put one on */}
            {transitionNeighbour && (
              <Section
                title={t("sections.transitionToNext")}
                sectionId="cross-clip-transition"
                defaultOpen={false}
              >
                <TransitionInspector
                  clipA={transitionNeighbour.clipA}
                  clipB={transitionNeighbour.clipB}
                  transition={transitionNeighbour.transition}
                />
              </Section>
            )}

            {/* Motion Presets - Advanced animation presets */}
            {(clipType === "video" ||
              clipType === "image" ||
              clipType === "shape" ||
              clipType === "svg" ||
              clipType === "sticker") && (
              <Section
                title={t("sections.motionPresets")}
                sectionId="motion-presets"
                defaultOpen={false}
              >
                <MotionPresetsPanel clipId={clipId} />
              </Section>
            )}

            {/* Motion Path - Animate position along a path */}
            {(clipType === "video" ||
              clipType === "image" ||
              clipType === "text" ||
              clipType === "shape" ||
              clipType === "svg" ||
              clipType === "sticker") && (
              <Section
                title={t("sections.motionPath")}
                sectionId="motion-path"
                defaultOpen={false}
              >
                <MotionPathSection clipId={clipId} />
              </Section>
            )}

            {/* Particle Effects - Visual particle systems */}
            {(clipType === "video" ||
              clipType === "image" ||
              clipType === "text" ||
              clipType === "shape" ||
              clipType === "svg" ||
              clipType === "sticker") &&
              selectedClip && (
                <Section
                  title={t("sections.particleEffects")}
                  sectionId="particle-effects"
                  defaultOpen={false}
                >
                  <ParticleEffectsSectionWrapper
                    clipId={clipId}
                    clipDuration={selectedClip.duration}
                    clipStartTime={selectedClip.startTime}
                  />
                </Section>
              )}

            {/* Emphasis Animation - Looping animations while clip is visible */}
            {(clipType === "video" ||
              clipType === "image" ||
              clipType === "text" ||
              clipType === "shape" ||
              clipType === "svg" ||
              clipType === "sticker" ||
              clipType === "lottie" ||
              clipType === "plugin") && (
              <Section
                title={t("sections.emphasisAnimation")}
                sectionId="emphasis-animation"
                defaultOpen={false}
              >
                <EmphasisAnimationSection clipId={clipId} />
              </Section>
            )}

            {/* Chroma Key — stored as a `chromaKey` clip effect. Video/image only. */}
            {showVideoControls && (
              <Section title={t("sections.chromaKey")}>
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-10px text-text-secondary">
                      {t("enable")}
                    </span>
                    <Switch
                      checked={chromaKeyEnabled}
                      onCheckedChange={handleChromaKeyToggle}
                    />
                  </div>
                  {chromaKeyEnabled && (
                    <>
                      <div className="flex items-center justify-between">
                        <span className="text-10px text-text-secondary">
                          {t("keyColor")}
                        </span>
                        <input
                          type="color"
                          value={keyColor}
                          onChange={(e) => handleKeyColorChange(e.target.value)}
                          className="w-8 h-6 rounded border border-border cursor-pointer"
                        />
                      </div>
                      <LabeledSlider
                        label={t("tolerance")}
                        value={tolerance}
                        onChange={handleToleranceChange}
                        unit="%"
                      />
                    </>
                  )}
                </div>
              </Section>
            )}

            {/* Motion Tracking - Using MotionTrackingEngine - Only for video/image */}
            {showVideoControls && (
              <Section title={t("sections.motionTracking")} sectionId="motion-tracking">
                <MotionTrackingSection clipId={clipId} />
              </Section>
            )}

            {/* Ahead of Video Effects: a preset writes the stack that section edits. */}
            {showVideoEffects && (
              <Section
                title={t("sections.filterPresets")}
                sectionId="filter-presets"
                defaultOpen={false}
              >
                <FilterPresetsPanel clipId={clipId} showHeader={false} />
              </Section>
            )}

            {showVideoEffects && (
              <Section title={t("sections.videoEffects")} sectionId="video-effects">
                <VideoEffectsSection clipId={clipId} />
              </Section>
            )}

            {showVideoEffects && (
              <Section
                title={t("sections.greenScreen")}
                sectionId="green-screen"
                defaultOpen={false}
              >
                <GreenScreenSection clipId={clipId} />
              </Section>
            )}

            {/* Picture-in-Picture Section */}
            {showVideoControls && (
              <Section
                title={t("sections.pip")}
                sectionId="pip"
                defaultOpen={false}
              >
                <PiPSection clipId={clipId} />
              </Section>
            )}

            {showVideoControls && (
              <Section title={t("sections.masking")} sectionId="masking" defaultOpen={false}>
                <MaskSection clipId={clipId} />
              </Section>
            )}

            {showVideoControls && (
              <Section title={t("sections.nestedSequences")} defaultOpen={false}>
                <NestedSequenceSection clipId={clipId} />
              </Section>
            )}

            {showVideoControls && (
              <Section title={t("sections.adjustmentLayers")} defaultOpen={false}>
                <AdjustmentLayerSection clipId={clipId} />
              </Section>
            )}

            {showColorGrading && (
              <Section
                title={t("sections.colorGrading")}
                sectionId="color-grading"
                defaultOpen={false}
              >
                <ColorGradingSection clipId={clipId} />
              </Section>
            )}

            {showAudioEffects && (
              <Section
                title={t("sections.audioEffects")}
                sectionId="audio-effects"
                defaultOpen={false}
              >
                <AudioFadeSection clipId={clipId} />
                <AudioEffectsSection clipId={clipId} />
              </Section>
            )}

            {showAudioEffects && (
              <Section
                title={t("sections.audioDucking")}
                sectionId="audio-ducking"
                defaultOpen={false}
              >
                <AudioDuckingSection clipId={clipId} />
              </Section>
            )}

            {showTextSection && (
              <Section
                title={t("sections.textAnimation")}
                sectionId="text-animation"
                defaultOpen={false}
              >
                <TextAnimationSection clipId={clipId} />
              </Section>
            )}

            {/*
              Shape and SVG properties are not here: they belong to a kind, and
              the Graphic section above shows the ones for the kind this clip is.
            */}
            {showLottieSection && (
              <Section title={t("sections.lottiePlayback")} sectionId="lottie-playback">
                <LottieSection clipId={clipId} />
              </Section>
            )}

            {showPluginSection && (
              <Section title={t("sections.clipSettings")} sectionId="clip-settings">
                <PluginClipSection clipId={clipId} />
              </Section>
            )}

            {/* Quick Actions - Only show when there are actions available */}
            {(showVideoControls || showAudioEffects || showVideoEffects) && (
              <div className="border border-primary/30 bg-primary/5 rounded-xl p-4 relative overflow-hidden">
                <div className="flex items-center gap-2 text-primary mb-3">
                  <Zap size={14} />
                  <span className="text-1 font-bold">{t("quickActions")}</span>
                </div>
                <div className="space-y-2">
                  {showVideoControls && (
                    <button
                      onClick={handleRemoveBackground}
                      className="w-full py-2 bg-background-tertiary hover:bg-primary hover:text-white border border-border hover:border-primary rounded-lg text-10px transition-all"
                    >
                      {t("removeBackground")}
                    </button>
                  )}
                  {showAudioEffects && (
                    <button
                      onClick={handleEnhanceAudio}
                      disabled={isEnhancingAudio}
                      className={`w-full py-2 border rounded-lg text-10px transition-all flex items-center justify-center gap-1.5 ${
                        audioEnhanced
                          ? "bg-green-9/20 border-green-8 text-green-11"
                          : isEnhancingAudio
                            ? "bg-background-tertiary border-border text-text-muted cursor-not-allowed"
                            : "bg-background-tertiary hover:bg-primary hover:text-white border-border hover:border-primary"
                      }`}
                    >
                      {isEnhancingAudio ? (
                        <>
                          <Loader2 size={12} className="animate-spin" />
                          {t("enhancing")}
                        </>
                      ) : audioEnhanced ? (
                        t("enhanced")
                      ) : (
                        t("enhanceAudio")
                      )}
                    </button>
                  )}
                  {showVideoEffects && (
                    <button
                      onClick={handleAutoColor}
                      className="w-full py-2 bg-background-tertiary hover:bg-primary hover:text-white border border-border hover:border-primary rounded-lg text-10px transition-all"
                    >
                      {t("autoColor")}
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        ) : selectedSubtitle ? (
          <>
            {/* Subtitle Info */}
            <div className="mb-4 p-3 bg-primary/10 rounded-lg border border-primary/30">
              <div className="flex items-center gap-2 mb-1">
                <Captions size={14} className="text-primary" />
                <span className="text-1 font-bold text-primary">
                  {selectedSubtitle.captionStyle ? t("richCaption") : t("subtitle")}
                </span>
              </div>
              <p className="text-10px text-text-muted">
                {selectedSubtitle.startTime.toFixed(2)}s -{" "}
                {selectedSubtitle.endTime.toFixed(2)}s
              </p>
            </div>

            {/* Caption Style Controls — always available */}
            <Section title={t("sections.captionStyle")} sectionId="caption-style" defaultOpen={true}>
              <CaptionStyleSection subtitle={selectedSubtitle} />
            </Section>

            {/*
              Rewrite just this cue's span. The look is passed through so a
              caption that has been styled by hand comes back looking the same,
              and the new cue is selected so the Inspector doesn't empty out
              under the user when the old one is replaced.
            */}
            <Section title={t("sections.regenerateFromAudio")} sectionId="caption-regenerate">
              <CaptionGeneratePanel
                range={{
                  start: selectedSubtitle.startTime,
                  end: selectedSubtitle.endTime,
                }}
                targetTrackId={selectedSubtitle.trackId}
                captionStyle={selectedSubtitle.captionStyle}
                replaceDefault={true}
                actionLabel={t("regenerateCaption")}
                onDone={(result) => {
                  const first = result.subtitleIds[0];
                  if (first) select({ type: "subtitle", id: first });
                }}
              />
            </Section>

            {/* Subtitle Text Editor */}
            <Section title={t("sections.textContent")}>
              <div className="space-y-3">
                <textarea
                  value={selectedSubtitle.text}
                  onChange={(e) => {
                    const nextText = e.target.value;
                    // Word-timed (karaoke) captions render + export from
                    // `words`, not `text`, so we must rebuild the word timings
                    // from the new text or the edit never shows up.
                    const hasWords =
                      Array.isArray(selectedSubtitle.words) &&
                      selectedSubtitle.words.length > 0;
                    updateSubtitle(selectedSubtitle.id, {
                      text: nextText,
                      ...(hasWords
                        ? {
                            words: retimeCaptionWords(
                              selectedSubtitle.words,
                              nextText,
                              selectedSubtitle.startTime,
                              selectedSubtitle.endTime,
                            ),
                          }
                        : {}),
                    });
                  }}
                  className="w-full h-24 px-3 py-2 bg-background-tertiary border border-border rounded-lg text-1 text-text-primary resize-none focus:outline-none focus:border-primary"
                  placeholder={t("subtitlePlaceholder")}
                />
              </div>
            </Section>

            {/* Subtitle Timing */}
            <Section title={t("sections.timing")}>
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-10px text-text-secondary">
                    {t("startTime")}
                  </span>
                  <Input
                    type="number"
                    step="0.1"
                    value={selectedSubtitle.startTime.toFixed(2)}
                    onChange={(e) =>
                      updateSubtitle(selectedSubtitle.id, {
                        startTime: parseFloat(e.target.value) || 0,
                      })
                    }
                    className="w-20 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
                  />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-10px text-text-secondary">
                    {t("endTime")}
                  </span>
                  <Input
                    type="number"
                    step="0.1"
                    value={selectedSubtitle.endTime.toFixed(2)}
                    onChange={(e) =>
                      updateSubtitle(selectedSubtitle.id, {
                        endTime: parseFloat(e.target.value) || 0,
                      })
                    }
                    className="w-20 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
                  />
                </div>
              </div>
            </Section>

            {/* Subtitle Position */}
            <Section title={t("sections.position")}>
              <div className="grid grid-cols-3 gap-2">
                {(["top", "center", "bottom"] as const).map((pos) => (
                  <button
                    key={pos}
                    onClick={() =>
                      updateSubtitle(selectedSubtitle.id, {
                        style: {
                          ...(selectedSubtitle.style || {}),
                          position: pos,
                        } as typeof selectedSubtitle.style,
                      })
                    }
                    className={`py-1.5 rounded text-10px capitalize transition-colors ${
                      (selectedSubtitle.style?.position || "bottom") === pos
                        ? "bg-primary text-primary-foreground"
                        : "bg-background-tertiary border border-border text-text-secondary hover:text-text-primary"
                    }`}
                  >
                    {t(`positions.${pos}`)}
                  </button>
                ))}
              </div>
            </Section>

            {/* Subtitle Animation Style: the built-ins (CAPTION_ANIMATION_STYLES), then the
                animations registered in core's text/caption-animation-renderer.ts (a plugin's
                `contributes.captionAnimations`), each under its own label. */}
            <Section title={t("sections.animation")}>
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-10px text-text-secondary">{t("style")}</span>
                  <Select
                    value={selectedSubtitle.animationStyle || "none"}
                    onValueChange={(v) =>
                      updateSubtitle(selectedSubtitle.id, {
                        animationStyle: v as CaptionAnimationStyle,
                      })
                    }
                  >
                    <SelectTrigger className="w-auto min-w-ui-100 bg-background-tertiary border-border text-text-primary text-10px">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-background-secondary border-border">
                      {CAPTION_ANIMATION_STYLES.map((style) => (
                        <SelectItem key={style} value={style}>
                          {getAnimationStyleDisplayName(style)}
                        </SelectItem>
                      ))}
                      <RegisteredCaptionAnimationItems />
                    </SelectContent>
                  </Select>
                </div>
                <p className="text-9px text-text-muted">
                  {selectedSubtitle.animationStyle === "karaoke" &&
                    t("animationHints.karaoke")}
                  {selectedSubtitle.animationStyle === "word-highlight" &&
                    t("animationHints.wordHighlight")}
                  {selectedSubtitle.animationStyle === "word-by-word" &&
                    t("animationHints.wordByWord")}
                  {selectedSubtitle.animationStyle === "bounce" &&
                    t("animationHints.bounce")}
                  {selectedSubtitle.animationStyle === "typewriter" &&
                    t("animationHints.typewriter")}
                  {(!selectedSubtitle.animationStyle ||
                    selectedSubtitle.animationStyle === "none") &&
                    t("animationHints.none")}
                </p>
                {selectedSubtitle.animationStyle === "karaoke" && (
                  <div className="pt-2 border-t border-border space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-10px text-text-secondary">
                        {t("wordsPerLine")}
                      </span>
                      <Input
                        type="number"
                        min={1}
                        max={10}
                        value={selectedSubtitle.style?.wordsPerLine || 3}
                        onChange={(e) =>
                          updateSubtitle(selectedSubtitle.id, {
                            style: {
                              ...(selectedSubtitle.style || {}),
                              wordsPerLine: parseInt(e.target.value) || 3,
                            } as typeof selectedSubtitle.style,
                          })
                        }
                        className="w-16 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
                      />
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-10px text-text-secondary">
                        {t("linesToShow")}
                      </span>
                      <Input
                        type="number"
                        min={1}
                        max={5}
                        value={selectedSubtitle.style?.linesToShow || 1}
                        onChange={(e) =>
                          updateSubtitle(selectedSubtitle.id, {
                            style: {
                              ...(selectedSubtitle.style || {}),
                              linesToShow: parseInt(e.target.value) || 1,
                            } as typeof selectedSubtitle.style,
                          })
                        }
                        className="w-16 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
                      />
                    </div>
                  </div>
                )}
                {selectedSubtitle.animationStyle &&
                  selectedSubtitle.animationStyle !== "none" &&
                  !selectedSubtitle.words?.length && (
                    <p className="text-9px text-amber-11 bg-amber-9/10 p-2 rounded">
                      {t("noWordTiming")}
                    </p>
                  )}
                {selectedSubtitle.animationStyle &&
                  selectedSubtitle.animationStyle !== "none" &&
                  selectedSubtitle.animationStyle !== "typewriter" &&
                  selectedSubtitle.animationStyle !== "word-by-word" && (
                    <div className="pt-2 border-t border-border space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-10px text-text-secondary">
                          {t("highlightColor")}
                        </span>
                        <div className="flex items-center gap-2">
                          <input
                            type="color"
                            value={
                              selectedSubtitle.style?.highlightColor ||
                              "#ffff00"
                            }
                            onChange={(e) =>
                              updateSubtitle(selectedSubtitle.id, {
                                style: {
                                  ...(selectedSubtitle.style || {}),
                                  highlightColor: e.target.value,
                                } as typeof selectedSubtitle.style,
                              })
                            }
                            className="w-6 h-6 rounded border border-border cursor-pointer"
                          />
                          <span className="text-9px font-mono text-text-muted uppercase">
                            {selectedSubtitle.style?.highlightColor ||
                              "#ffff00"}
                          </span>
                        </div>
                      </div>
                      <div className="grid grid-cols-6 gap-1">
                        {[
                          "#ffff00",
                          "#00ff00",
                          "#ff6b6b",
                          "#4ecdc4",
                          "#ff9f43",
                          "#a55eea",
                        ].map((color) => (
                          <button
                            key={color}
                            onClick={() =>
                              updateSubtitle(selectedSubtitle.id, {
                                style: {
                                  ...(selectedSubtitle.style || {}),
                                  highlightColor: color,
                                } as typeof selectedSubtitle.style,
                              })
                            }
                            className={`w-6 h-6 rounded border-2 transition-transform hover:scale-110 ${
                              (selectedSubtitle.style?.highlightColor ||
                                "#ffff00") === color
                                ? "border-gray-12"
                                : "border-transparent"
                            }`}
                            style={{ backgroundColor: color }}
                          />
                        ))}
                      </div>
                    </div>
                  )}
              </div>
            </Section>

            {/* Subtitle Font Settings */}
            <Section title={t("sections.font")}>
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-10px text-text-secondary">
                    {t("fontFamily")}
                  </span>
                  <Select
                    value={selectedSubtitle.style?.fontFamily || "Inter"}
                    onValueChange={(v) =>
                      updateSubtitle(selectedSubtitle.id, {
                        style: {
                          ...(selectedSubtitle.style || {}),
                          fontFamily: v,
                        } as typeof selectedSubtitle.style,
                      })
                    }
                  >
                    <SelectTrigger className="max-w-ui-120 bg-background-tertiary border-border text-text-primary text-10px">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-background-secondary border-border max-h-60">
                      <SelectGroup>
                        <SelectLabel className="text-text-muted text-10px font-medium">{t("fontGroups.popular")}</SelectLabel>
                        {["Inter", "Poppins", "Montserrat", "Roboto", "Open Sans", "Lato", "DM Sans"].map((font) => (
                          <SelectItem key={font} value={font} style={{ fontFamily: font }}>
                            {font}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                      <SelectGroup>
                        <SelectLabel className="text-text-muted text-10px font-medium">{t("fontGroups.display")}</SelectLabel>
                        {["Bebas Neue", "Anton", "Oswald", "Teko", "Staatliches", "Alfa Slab One"].map((font) => (
                          <SelectItem key={font} value={font} style={{ fontFamily: font }}>
                            {font}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                      <SelectGroup>
                        <SelectLabel className="text-text-muted text-10px font-medium">{t("fontGroups.elegant")}</SelectLabel>
                        {["Playfair Display", "Cinzel", "Lora", "Merriweather", "DM Serif Display"].map((font) => (
                          <SelectItem key={font} value={font} style={{ fontFamily: font }}>
                            {font}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                      <SelectGroup>
                        <SelectLabel className="text-text-muted text-10px font-medium">{t("fontGroups.handwritten")}</SelectLabel>
                        {["Pacifico", "Lobster", "Dancing Script", "Caveat", "Permanent Marker"].map((font) => (
                          <SelectItem key={font} value={font} style={{ fontFamily: font }}>
                            {font}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-10px text-text-secondary">
                    {t("fontSize")}
                  </span>
                  <Input
                    type="number"
                    min={12}
                    max={72}
                    value={selectedSubtitle.style?.fontSize || 24}
                    onChange={(e) =>
                      updateSubtitle(selectedSubtitle.id, {
                        style: {
                          ...(selectedSubtitle.style || {}),
                          fontSize: parseInt(e.target.value) || 24,
                        } as typeof selectedSubtitle.style,
                      })
                    }
                    className="w-16 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
                  />
                </div>
              </div>
            </Section>

            {/* Subtitle Colors */}
            <Section title={t("sections.colors")}>
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-10px text-text-secondary">
                    {t("textColor")}
                  </span>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      value={selectedSubtitle.style?.color || "#ffffff"}
                      onChange={(e) =>
                        updateSubtitle(selectedSubtitle.id, {
                          style: {
                            ...(selectedSubtitle.style || {}),
                            color: e.target.value,
                          } as typeof selectedSubtitle.style,
                        })
                      }
                      className="w-6 h-6 rounded border border-border cursor-pointer"
                    />
                    <span className="text-10px font-mono text-text-muted uppercase">
                      {selectedSubtitle.style?.color || "#ffffff"}
                    </span>
                  </div>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-10px text-text-secondary">
                    {t("backgroundColor")}
                  </span>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      value={
                        selectedSubtitle.style?.backgroundColor?.replace(
                          /rgba?\([^)]+\)/,
                          "#000000",
                        ) || "#000000"
                      }
                      onChange={(e) => {
                        const hex = e.target.value;
                        const r = parseInt(hex.slice(1, 3), 16);
                        const g = parseInt(hex.slice(3, 5), 16);
                        const b = parseInt(hex.slice(5, 7), 16);
                        updateSubtitle(selectedSubtitle.id, {
                          style: {
                            ...(selectedSubtitle.style || {}),
                            backgroundColor: `rgba(${r}, ${g}, ${b}, 0.7)`,
                          } as typeof selectedSubtitle.style,
                        });
                      }}
                      className="w-6 h-6 rounded border border-border cursor-pointer"
                    />
                    <Select
                      value={
                        selectedSubtitle.style?.backgroundColor?.includes("0.7")
                          ? "0.7"
                          : selectedSubtitle.style?.backgroundColor?.includes("0.5")
                            ? "0.5"
                            : "1"
                      }
                      onValueChange={(v) => {
                        const currentBg =
                          selectedSubtitle.style?.backgroundColor ||
                          "rgba(0, 0, 0, 0.7)";
                        const newBg = currentBg.replace(
                          /[\d.]+\)$/,
                          `${v})`,
                        );
                        updateSubtitle(selectedSubtitle.id, {
                          style: {
                            ...(selectedSubtitle.style || {}),
                            backgroundColor: newBg,
                          } as typeof selectedSubtitle.style,
                        });
                      }}
                    >
                      <SelectTrigger className="w-auto min-w-ui-50 bg-background-tertiary border-border text-text-primary text-9px h-6">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-background-secondary border-border">
                        <SelectItem value="0">{t("none")}</SelectItem>
                        <SelectItem value="0.5">50%</SelectItem>
                        <SelectItem value="0.7">70%</SelectItem>
                        <SelectItem value="1">100%</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>
            </Section>

            {/* Delete Subtitle */}
            <div className="pt-4 border-t border-border">
              <button
                onClick={() => {
                  const { removeSubtitle } = useProjectStore.getState();
                  removeSubtitle(selectedSubtitle.id);
                }}
                className="w-full py-2 bg-red-9/20 hover:bg-red-10/30 text-red-11 border border-red-8/30 rounded-lg text-10px transition-all"
              >
                {t("deleteSubtitle")}
              </button>
            </div>
          </>
        ) : scene3dClipId ? (
          <Section
            title={
              isSceneClip ? t("sections.scene3d") : t("sections.object3d")
            }
            sectionId="scene3d-properties"
          >
            <Scene3DSection clipId={scene3dClipId} />
          </Section>
        ) : (
          <EmptyState />
        )}

        {/* Markers belong to the project rather than to a clip, so this sits
            outside the selection branch and is reachable either way. The panel
            existed but was never mounted anywhere, which left the M shortcut as
            the only way to add a marker and no way at all to rename or remove
            one. */}
        {/* Outside the selection branch like Markers: a video with no backdrop
            has no clip to select, and this is the only place to add one. */}
        <Section
          title={t("sections.background")}
          sectionId="background"
          defaultOpen={clipType === "background"}
        >
          <BackgroundInspectorSection />
        </Section>

        {/* Outside the selection branch for the same reason as Background:
            a presenter that does not exist yet has no clip to select, so
            requiring one would mean the Inspector could edit presenters but
            never make one. Once it is baked, the clip's own AI Presenter
            section takes over and this collapses back out of the way. */}
        <Section title={t("sections.addPresenter")} sectionId="presenter-add">
          <PresenterPanel />
        </Section>

        <Section title={t("sections.markers")} sectionId="markers" defaultOpen={!selectedClip}>
          <MarkersPanel />
        </Section>
      </div>
    </div>
  );
};

export default InspectorPanel;
