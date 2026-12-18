export {
  TrackManager,
  createTrack,
  cloneTrack,
  getTrackClips,
  canAcceptMediaType,
  type TrackManagerOptions,
  type CreateTrackParams,
  type TrackOperationResult,
} from "./track-manager";

export {
  ClipManager,
  createClip,
  cloneClip,
  getClipEndTime,
  clipsOverlap,
  getGapBetweenClips,
  type ClipManagerOptions,
  type AddClipParams,
  type MoveClipParams,
  type ClipOperationResult,
  type SnapResult,
} from "./clip-manager";

export {
  planRippleRange,
  cutAutomation,
  cutKeyframes,
  cutTimelineKeyframes,
  rebaseEdgeKeyframes,
  RIPPLE_SENTINEL_DURATION_SEC,
  type CutKeyframeOptions,
  type RippleEngineClip,
  type RippleEngineUpdate,
  type RippleRangeInput,
  type RippleRangePlan,
  type RippleRangeRefusal,
} from "./ripple-range";

export {
  NestedSequenceEngine,
  getNestedSequenceEngine,
  resetNestedSequenceEngine,
  type CompoundClip,
  type CompoundClipContent,
  type CompoundClipInstance,
  type CreateCompoundClipOptions,
  type FlattenResult,
} from "./nested-sequence-engine";
