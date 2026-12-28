export * from "./types";
export * from "./utils";
export * from "./actions";
export * from "./storage";
export * from "./timeline";
export * from "./media";
export * from "./video";
export * from "./audio";
export * from "./playback";
export * from "./text";
export * from "./graphics";
export * from "./plugins";
export * from "./presets";
export * from "./scene3d";
export * from "./photo";
export * from "./template";
export * from "./ai";
export * from "./animation";
export * from "./effects";
export * from "./device";
export {
  ExportEngine,
  getExportEngine,
  initializeExportEngine,
  downloadBlob,
} from "./export/export-engine";

export {
  EXPORT_STALL_TIMEOUT_MS,
  ExportStalledError,
  stepWithStallWatchdog,
} from "./export/stall-watchdog";

export type {
  VideoExportSettings,
  AudioExportSettings,
  ImageExportSettings,
  SequenceExportSettings,
  GifExportSettings,
  ExportProgress as VideoExportProgressInfo,
  ExportPreset,
  ExportResult,
  ExportOutputInfo,
  ExportStats,
  ExportError,
  ExportErrorCode,
  UpscalingSettings,
  UpscaleQuality,
} from "./export/types";

export {
  DEFAULT_VIDEO_SETTINGS,
  DEFAULT_AUDIO_SETTINGS,
  DEFAULT_IMAGE_SETTINGS,
  DEFAULT_GIF_SETTINGS,
  VIDEO_QUALITY_PRESETS,
  CODEC_MAP,
  DEFAULT_UPSCALING_SETTINGS,
  MAX_GIF_DURATION_SECONDS,
  GIF_SIZE_WARNING_LONG_EDGE,
  GIF_FRAME_RATE_OPTIONS,
  clampGifExportRange,
} from "./export/types";

export {
  resolveExportDimensions,
  partnerDimension,
  formatDimensions,
  EXPORT_QUALITY_SHORT_SIDE,
  EXPORT_QUALITY_IDS,
  videoExportCaps,
  applyVideoExportCaps,
  planVideoExportCap,
  exportFrameCount,
  bitrateForCappedExport,
  qualityIdForSize,
  formatVideoSize,
  frameRatesDiffer,
  videoReducedNotice,
  MEMORY_INTENSIVE_CODECS,
  LONG_VIDEO_SECONDS,
  LONG_VIDEO_CAP_REASON,
  PRORES_CAP_REASON,
  fullQualityBitrateKbps,
} from "./export/export-size";

export type {
  ExportQualityId,
  ResolveExportDimensionsOptions,
  ResolvedExportDimensions,
  VideoExportCaps,
  VideoExportCapPlan,
} from "./export/export-size";

export { containerCodec, containerCodecs } from "./export/video-codec";
export { uncompressedSoundCodec } from "./export/sound-codec";

export { describeCopyJoinPlan, FAST_EXPORT_LONG_SECONDS } from "./export/copy-join-plan";
export type {
  CopyJoinPlan,
  CopyJoinRefusal,
  CopyClipNote,
} from "./export/copy-join-plan";

export { createExportOutputFile } from "./export/export-output-file";
export type { ExportOutputFile, ExportOutputOptions } from "./export/export-output-file";

export { addMp4AudioEditList } from "./export/mp4-audio-edit-list";
export type {
  Mp4AudioEdit,
  Mp4AudioEditResult,
} from "./export/mp4-audio-edit-list";
export { measureAacPrimingSamples } from "./export/audio-encoder-delay";

export {
  findSourcesNeedingUpscale,
  resolveClipSource,
  lineageCovers,
  mediaRevision,
  pickUpscaleScale,
  planUpscaleChunks,
  trimEscapesLineage,
  parentWindowForTrim,
  buildExtendTrimNeed,
  parentTimeToChildTime,
  childTimeToParentTime,
  derivedMediaName,
  isAlreadyLargeRefusal,
  UPSCALE_CHUNK_SECONDS,
  UPSCALE_MAX_FRAMES,
  upscaleChunkSeconds,
  UPSCALE_MAX_LONG_EDGE,
} from "./export/source-upscale";

export type {
  SourceUpscaleScan,
  SourceUpscaleNeed,
  SourceUpscaleSkip,
  UpscaleAction,
} from "./export/source-upscale";
