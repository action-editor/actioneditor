/**
 * motion-tracking-engine.ts — Track a region across a clip's frames.
 *
 * The maths lives in `optical-flow.ts`; this file is the frame loop, the job
 * bookkeeping, and the decisions about when a track has been lost and needs
 * re-seeding. It never touches a video element: frames arrive through a
 * `TrackingFrameSource` the caller supplies, which keeps the engine usable from
 * the editor, the headless worker, and a test.
 */

import { type FaceLookOptions, wideEnoughFor } from "../ai/face-looks";
import {
  buildPyramid,
  consensusMotion,
  selectFeatures,
  smoothPath,
  toGray,
  trackPoints,
} from "./optical-flow";

/**
 * How far a face can be from where it was a moment ago, in its own widths: a head moves a fraction of
 * that between two frames, and somebody sitting beside them starts at two.
 */
const REACH_FACES = 1.5;
/** A face this wide, as a share of the frame's long side, is one the shot is of, not somebody in the background. */
const MAIN_FACE_SHARE = 0.1;

export interface Point {
  x: number;
  y: number;
}

export interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Just enough of `ImageData` to be constructible outside a browser. */
export interface FramePixels {
  readonly data: Uint8ClampedArray | Uint8Array;
  readonly width: number;
  readonly height: number;
}

/**
 * Supplies decoded frames in tracking order.
 *
 * The engine only ever asks for increasing indices, so an implementation backed
 * by a `<video>` element can seek forward and never has to decode backwards.
 * Returning null means the frame is unavailable, which ends the track rather
 * than being treated as a black frame.
 */
export interface TrackingFrameSource {
  getFrame(frameIndex: number): Promise<FramePixels | null>;
}

/** A face box in frame pixels, as produced by the BlazeFace providers. */
export interface TrackedFaceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The face-detection fast path. Structural, so core does not depend on the
 * MediaPipe provider (or on `ImageBitmap` existing).
 */
export interface TrackingFaceDetector {
  /** `options.near` is the tracked face as it was last seen: most frames need no look anywhere else (ai/face-looks.ts). */
  detectInFrame(frame: FramePixels, options?: FaceLookOptions): Promise<TrackedFaceBox[]>;
}

export type TrackingAlgorithm = "optical-flow" | "face";

export interface TrackingOptions {
  frameRate?: number;
  startFrame?: number;
  endFrame?: number;
  algorithm?: TrackingAlgorithm;
  confidenceThreshold?: number;
  /** Moving-average radius in frames applied to the finished path. */
  smoothing?: number;
  /** Frames to decode; required, since there is nothing to track without them. */
  frameSource?: TrackingFrameSource;
  /** Enables `algorithm: "face"`. */
  faceDetector?: TrackingFaceDetector;
  /** Upper bound on features per seed. */
  maxFeatures?: number;
  /** What the frames are of, kept with the path; see {@link TrackedSource}. */
  source?: TrackedSource;
}

/**
 * The second of the original video that frame 0 shows, and the size its pixels
 * are counted in. With it a path still fits the clip after its start is trimmed,
 * or once a sharpened copy is in the video's place.
 */
export interface TrackedSource {
  inPoint: number;
  width: number;
  height: number;
}

export type TrackingJobStatus =
  | "pending"
  | "running"
  | "completed"
  | "cancelled"
  | "failed";

export interface TrackingJob {
  id: string;
  clipId: string;
  region: Rectangle;
  status: TrackingJobStatus;
  progress: number;
  options: TrackingOptions;
  startTime: number;
  endTime?: number;
  error?: string;
}

export interface TrackingKeyframe {
  frame: number;
  position: Point;
  /** Relative to the first tracked frame, which is 1 by definition. */
  scale: number;
  /** Radians, relative to the first tracked frame. */
  rotation: number;
}

export interface TrackingData {
  trackId: string;
  clipId: string;
  keyframes: TrackingKeyframe[];
  confidence: number[];
  lostFrames: number[];
  region: Rectangle;
  frameRate: number;
  /** Which path produced this data, so the UI can say so rather than imply. */
  algorithm?: TrackingAlgorithm;
  /** How many times features had to be re-seeded — high means a hard shot. */
  reseeds?: number;
  /** Missing on a path saved before it was kept. */
  source?: TrackedSource;
}

export interface TrackingAttachment {
  elementId: string;
  trackId: string;
  offset: Point;
  applyScale: boolean;
  applyRotation: boolean;
}

export type TrackingProgressCallback = (progress: number) => void;

export type TrackingLostCallback = (frameIndex: number) => void;

/**
 * The saved form of a tracked path.
 *
 * Keyframes are flattened (`x`/`y` rather than a nested `position`) because a
 * track is hundreds of entries and every wrapper object costs bytes in the
 * template merge field it rides in.
 */
export interface SerializedTrack {
  trackId: string;
  clipId: string;
  frameRate: number;
  region: Rectangle;
  algorithm?: TrackingAlgorithm;
  keyframes: {
    frame: number;
    x: number;
    y: number;
    scale: number;
    rotation: number;
  }[];
  confidence: number[];
  lostFrames: number[];
  source?: TrackedSource;
}

/** Engine state as persisted with the project. */
export interface MotionTrackingState {
  tracks: SerializedTrack[];
  attachments: TrackingAttachment[];
}

function generateId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

export class MotionTrackingEngine {
  private trackingJobs: Map<string, TrackingJob> = new Map();
  private trackingData: Map<string, TrackingData> = new Map();
  private attachments: Map<string, TrackingAttachment> = new Map();
  private progressCallbacks: Set<TrackingProgressCallback> = new Set();
  private lostCallbacks: Set<TrackingLostCallback> = new Set();
  private changeListeners: Set<() => void> = new Set();

  constructor() {}

  /**
   * Subscribe to state changes, returning an unsubscribe function.
   *
   * Fired after every mutation below so a host (the undo stack) can snapshot the
   * engine's serialized state. Announced from the mutators themselves rather than
   * from call sites, so an edit made from anywhere is covered.
   */
  onStateChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChange(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        // A broken history hook must never break the edit itself.
      }
    }
  }
  // Tracking Operations
  async startTracking(
    clipId: string,
    region: Rectangle,
    options: TrackingOptions = {},
  ): Promise<TrackingJob> {
    const jobId = generateId("track-job");
    const job: TrackingJob = {
      id: jobId,
      clipId,
      region,
      status: "pending",
      progress: 0,
      options: {
        frameRate: options.frameRate ?? 30,
        startFrame: options.startFrame ?? 0,
        endFrame: options.endFrame ?? 300,
        algorithm: options.algorithm ?? "optical-flow",
        confidenceThreshold: options.confidenceThreshold ?? 0.7,
        smoothing: options.smoothing ?? 0,
        maxFeatures: options.maxFeatures ?? 60,
        frameSource: options.frameSource,
        faceDetector: options.faceDetector,
        source: options.source,
      },
      startTime: Date.now(),
    };

    this.trackingJobs.set(jobId, job);
    // Deliberately not awaited: callers poll the job. Failures are recorded on
    // the job rather than thrown into a floating promise.
    void this.runTracking(job).catch((err) => {
      this.failJob(job, err instanceof Error ? err.message : String(err));
    });

    return job;
  }

  private failJob(job: TrackingJob, error: string): void {
    job.status = "failed";
    job.error = error;
    job.endTime = Date.now();
    this.trackingJobs.set(job.id, job);
  }

  /** True once the job has been cancelled or removed underneath us. */
  private isAbandoned(jobId: string): boolean {
    const current = this.trackingJobs.get(jobId);
    return !current || current.status === "cancelled";
  }

  private async runTracking(job: TrackingJob): Promise<void> {
    job.status = "running";
    this.trackingJobs.set(job.id, job);

    const {
      startFrame = 0,
      endFrame = 300,
      frameRate = 30,
      confidenceThreshold = 0.7,
      algorithm = "optical-flow",
      smoothing = 0,
      frameSource,
      faceDetector,
    } = job.options;

    // Refusing loudly is the point. The previous implementation invented a sine
    // wave when it had no frames, which looked like a working feature.
    if (!frameSource) {
      this.failJob(
        job,
        "No frame source: motion tracking needs decoded frames from the clip.",
      );
      return;
    }
    if (algorithm === "face" && !faceDetector) {
      this.failJob(job, "Face tracking requires a face detector.");
      return;
    }
    if (endFrame <= startFrame) {
      this.failJob(job, "Tracking range is empty.");
      return;
    }

    const result =
      algorithm === "face"
        ? await this.trackFaces(job, frameSource, faceDetector!)
        : await this.trackFlow(job, frameSource);

    if (!result) return; // cancelled or already failed
    if (this.isAbandoned(job.id)) return;

    const { keyframes, confidence, reseeds } = result;
    if (keyframes.length === 0) {
      this.failJob(job, "Could not track the region in any frame.");
      return;
    }

    const lostFrames = keyframes
      .filter((_, i) => confidence[i] < confidenceThreshold)
      .map((kf) => kf.frame);

    // Smoothing happens on the finished path rather than per frame, so a frame's
    // own estimate is never fed a smoothed predecessor (which would compound).
    const finalKeyframes =
      smoothing > 0
        ? smoothPath(
            keyframes.map((kf) => kf.position),
            smoothing,
          ).map((position, i) => ({ ...keyframes[i], position }))
        : keyframes;

    const trackId = generateId("track");
    this.trackingData.set(trackId, {
      trackId,
      clipId: job.clipId,
      keyframes: finalKeyframes,
      confidence,
      lostFrames,
      region: job.region,
      frameRate,
      algorithm,
      reseeds,
      source: job.options.source,
    });

    job.status = "completed";
    job.progress = 100;
    job.endTime = Date.now();
    this.trackingJobs.set(job.id, job);
    this.notifyChange();
  }

  private reportProgress(job: TrackingJob, done: number, total: number): void {
    job.progress = total > 0 ? Math.min(100, (done / total) * 100) : 100;
    this.trackingJobs.set(job.id, job);
    this.notifyProgress(job.progress);
  }

  /**
   * Pyramidal Lucas-Kanade across the range.
   *
   * The region's centre is advanced by the consensus displacement of its
   * features, and scale/rotation accumulate multiplicatively/additively from the
   * same consensus. Features are re-seeded whenever too few survive, because a
   * point set only ever shrinks: features leave frame, get occluded, or drift
   * onto a different surface, and a track that never re-seeds dies a few seconds
   * in even on easy footage.
   */
  private async trackFlow(
    job: TrackingJob,
    frameSource: TrackingFrameSource,
  ): Promise<
    { keyframes: TrackingKeyframe[]; confidence: number[]; reseeds: number } | null
  > {
    const {
      startFrame = 0,
      endFrame = 300,
      maxFeatures = 60,
    } = job.options;

    const first = await frameSource.getFrame(startFrame);
    if (!first) {
      this.failJob(job, `Could not decode frame ${startFrame}.`);
      return null;
    }

    let prevGray = toGray(first.data, first.width, first.height);
    let prevPyramid = buildPyramid(prevGray);

    // The box follows the content, so re-seeding looks where the object is now.
    const box: Rectangle = { ...job.region };
    let features = selectFeatures(prevGray, box, { maxFeatures });
    if (features.length < 3) {
      this.failJob(
        job,
        "Not enough texture in the selected region to track. Pick an area with more detail or contrast.",
      );
      return null;
    }
    let seedCount = features.length;
    let reseeds = 0;

    const keyframes: TrackingKeyframe[] = [
      {
        frame: startFrame,
        position: { x: box.x + box.width / 2, y: box.y + box.height / 2 },
        scale: 1,
        rotation: 0,
      },
    ];
    const confidence: number[] = [1];

    let scale = 1;
    let rotation = 0;
    const total = endFrame - startFrame;

    for (let frame = startFrame + 1; frame <= endFrame; frame++) {
      if (this.isAbandoned(job.id)) return null;

      const pixels = await frameSource.getFrame(frame);
      // Running out of frames early is normal (the clip is shorter than the
      // requested range), so keep what we have rather than failing.
      if (!pixels) break;

      const gray = toGray(pixels.data, pixels.width, pixels.height);
      const pyramid = buildPyramid(gray);
      const motion = consensusMotion(trackPoints(prevPyramid, pyramid, features));

      const previous = keyframes[keyframes.length - 1];
      const position: Point =
        motion.confidence > 0
          ? {
              x: previous.position.x + motion.displacement.x,
              y: previous.position.y + motion.displacement.y,
            }
          : // Nothing tracked: hold position rather than jump to an invented one.
            { ...previous.position };

      if (motion.confidence > 0) {
        scale *= motion.scale;
        rotation += motion.rotation;
      }

      keyframes.push({ frame, position, scale, rotation });
      confidence.push(motion.confidence);
      if (motion.confidence < (job.options.confidenceThreshold ?? 0.7)) {
        this.notifyTrackingLost(frame);
      }

      // Move the box with the object and grow it with the scale, so a re-seed
      // samples the object rather than wherever it started.
      box.width = Math.max(8, job.region.width * scale);
      box.height = Math.max(8, job.region.height * scale);
      box.x = position.x - box.width / 2;
      box.y = position.y - box.height / 2;

      // Re-seed when the surviving set is too thin to be a consensus. Seeding
      // from the *new* frame is what lets a track survive an object rotating,
      // passing behind something, or changing lighting.
      const survivors = motion.inliers.length;
      if (survivors < Math.max(4, Math.floor(seedCount * 0.4))) {
        const reseeded = selectFeatures(gray, box, { maxFeatures });
        if (reseeded.length >= 3) {
          features = reseeded;
          seedCount = reseeded.length;
          reseeds++;
        } else {
          // Nothing to re-seed onto — keep the survivors and let confidence say
          // so. Replacing them with two points would report false precision.
          features = motion.inliers.map((t) => t.to);
        }
      } else {
        // Continue from where the survivors landed, not from the original seeds.
        features = motion.inliers.map((t) => t.to);
      }

      prevGray = gray;
      prevPyramid = pyramid;

      this.reportProgress(job, frame - startFrame, total);
      // Yield so a cancel can be observed and the UI can paint.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    return { keyframes, confidence, reseeds };
  }

  /**
   * Face tracking via BlazeFace, which is both faster and far more robust than
   * LK when the subject is a face: it re-detects from scratch each frame, so it
   * cannot drift, and it survives the subject turning away and coming back.
   *
   * The detector returns every face, so the one nearest the previous position
   * wins — otherwise a second person entering the shot would steal the track.
   * When the tracked one is not found for a moment (a turned head, a hand in
   * front of it), nobody else takes their place: the position holds.
   */
  private async trackFaces(
    job: TrackingJob,
    frameSource: TrackingFrameSource,
    detector: TrackingFaceDetector,
  ): Promise<
    { keyframes: TrackingKeyframe[]; confidence: number[]; reseeds: number } | null
  > {
    const { startFrame = 0, endFrame = 300 } = job.options;
    const keyframes: TrackingKeyframe[] = [];
    const confidence: number[] = [];
    const total = endFrame - startFrame;

    let expected: Point = {
      x: job.region.x + job.region.width / 2,
      y: job.region.y + job.region.height / 2,
    };
    let baseWidth = 0;
    /** The tracked face as last seen, and the frames it has not been found on since. */
    let last: TrackedFaceBox | null = null;
    let missed = 0;
    const second = Math.max(1, Math.round(job.options.frameRate ?? 30));

    for (let frame = startFrame; frame <= endFrame; frame++) {
      if (this.isAbandoned(job.id)) return null;

      const pixels = await frameSource.getFrame(frame);
      if (!pixels) break;

      const faces = await detector.detectInFrame(
        pixels,
        last
          ? {
              near: last,
              // Away for longer, they are looked for in the whole frame now and then.
              elsewhere: missed % Math.ceil(second / 5) === 0,
              far: missed % second === 0,
            }
          : undefined,
      );
      const longSide = Math.max(pixels.width, pixels.height);
      let best: TrackedFaceBox | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const face of faces) {
        const cx = face.x + face.width / 2;
        const cy = face.y + face.height / 2;
        const d = Math.hypot(cx - expected.x, cy - expected.y);
        if (last && !wideEnoughFor(face, last)) {
          // Somebody further back, unless the shot has changed and this is a face in its own right.
          if (missed < second || face.width < longSide * MAIN_FACE_SHARE) continue;
        }
        // Somebody beside them.
        if (last && missed < second && d > last.width * REACH_FACES) continue;
        if (d < bestDistance) {
          bestDistance = d;
          best = face;
        }
      }

      if (!best) {
        missed++;
        // No face this frame — hold the last position at zero confidence so the
        // caller sees a gap instead of a jump.
        if (keyframes.length > 0) {
          keyframes.push({
            frame,
            position: { ...keyframes[keyframes.length - 1].position },
            scale: keyframes[keyframes.length - 1].scale,
            rotation: 0,
          });
          confidence.push(0);
          this.notifyTrackingLost(frame);
        }
        this.reportProgress(job, frame - startFrame, total);
        continue;
      }

      const position = {
        x: best.x + best.width / 2,
        y: best.y + best.height / 2,
      };
      if (baseWidth === 0) baseWidth = best.width;

      // A detection far from where the face was is more likely a different face
      // than a teleporting one. Scored rather than rejected, so a genuine fast
      // pan still tracks — just with lower confidence.
      const jump = keyframes.length === 0 ? 0 : bestDistance;
      const tolerance = Math.max(baseWidth, 1);
      const proximity = 1 / (1 + jump / tolerance);

      keyframes.push({
        frame,
        position,
        scale: baseWidth > 0 ? best.width / baseWidth : 1,
        rotation: 0,
      });
      confidence.push(Math.max(0, Math.min(1, proximity)));
      if (proximity < (job.options.confidenceThreshold ?? 0.7)) {
        this.notifyTrackingLost(frame);
      }

      expected = position;
      last = best;
      missed = 0;
      this.reportProgress(job, frame - startFrame, total);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    return { keyframes, confidence, reseeds: 0 };
  }

  cancelTracking(jobId: string): void {
    const job = this.trackingJobs.get(jobId);
    if (job && job.status === "running") {
      job.status = "cancelled";
      job.endTime = Date.now();
      this.trackingJobs.set(jobId, job);
    }
  }

  getTrackingJob(jobId: string): TrackingJob | undefined {
    return this.trackingJobs.get(jobId);
  }

  getTrackingData(clipId: string, trackId: string): TrackingData | undefined {
    const data = this.trackingData.get(trackId);
    if (data && data.clipId === clipId) {
      return data;
    }
    return undefined;
  }

  getTrack(trackId: string): TrackingData | undefined {
    return this.trackingData.get(trackId);
  }

  getTrackingDataForClip(clipId: string): TrackingData[] {
    return Array.from(this.trackingData.values()).filter(
      (d) => d.clipId === clipId,
    );
  }
  // Tracking Application (Requirement 23.3)
  applyTrackingToElement(
    trackId: string,
    elementId: string,
    offset: Point = { x: 0, y: 0 },
  ): void {
    const trackingData = this.trackingData.get(trackId);
    if (!trackingData) {
      throw new Error(`Tracking data not found: ${trackId}`);
    }

    const attachment: TrackingAttachment = {
      elementId,
      trackId,
      offset,
      applyScale: true,
      applyRotation: true,
    };

    this.attachments.set(elementId, attachment);
    this.notifyChange();
  }

  removeTrackingFromElement(elementId: string): void {
    const removed = this.attachments.delete(elementId);
    if (removed) this.notifyChange();
  }

  getAttachment(elementId: string): TrackingAttachment | undefined {
    return this.attachments.get(elementId);
  }

  getAttachmentsForTrack(trackId: string): TrackingAttachment[] {
    return Array.from(this.attachments.values()).filter(
      (a) => a.trackId === trackId,
    );
  }

  getElementPositionAtTime(elementId: string, time: number): Point | null {
    const attachment = this.attachments.get(elementId);
    if (!attachment) {
      return null;
    }

    const trackingData = this.trackingData.get(attachment.trackId);
    if (!trackingData) {
      return null;
    }
    const frame = Math.floor(time * trackingData.frameRate);
    const trackedPosition = this.getTrackedPositionAtFrame(trackingData, frame);
    if (!trackedPosition) {
      return null;
    }
    return {
      x: trackedPosition.x + attachment.offset.x,
      y: trackedPosition.y + attachment.offset.y,
    };
  }

  private getTrackedPositionAtFrame(
    data: TrackingData,
    frame: number,
  ): Point | null {
    if (data.keyframes.length === 0) {
      return null;
    }
    let prevKeyframe: TrackingKeyframe | null = null;
    let nextKeyframe: TrackingKeyframe | null = null;

    for (const kf of data.keyframes) {
      if (kf.frame <= frame) {
        prevKeyframe = kf;
      } else if (!nextKeyframe) {
        nextKeyframe = kf;
        break;
      }
    }
    if (!prevKeyframe) {
      return data.keyframes[0].position;
    }
    if (!nextKeyframe || prevKeyframe.frame === frame) {
      return prevKeyframe.position;
    }
    const t =
      (frame - prevKeyframe.frame) / (nextKeyframe.frame - prevKeyframe.frame);

    return {
      x:
        prevKeyframe.position.x +
        (nextKeyframe.position.x - prevKeyframe.position.x) * t,
      y:
        prevKeyframe.position.y +
        (nextKeyframe.position.y - prevKeyframe.position.y) * t,
    };
  }
  // Tracking Lost Notification (Requirement 23.4)
  onTrackingProgress(callback: TrackingProgressCallback): () => void {
    this.progressCallbacks.add(callback);
    return () => this.progressCallbacks.delete(callback);
  }

  onTrackingLost(callback: TrackingLostCallback): () => void {
    this.lostCallbacks.add(callback);
    return () => this.lostCallbacks.delete(callback);
  }

  private notifyProgress(progress: number): void {
    for (const callback of this.progressCallbacks) {
      callback(progress);
    }
  }

  private notifyTrackingLost(frameIndex: number): void {
    for (const callback of this.lostCallbacks) {
      callback(frameIndex);
    }
  }
  // Manual Correction (Requirement 23.4)
  correctTrackingPoint(
    trackId: string,
    frameIndex: number,
    position: Point,
  ): void {
    const data = this.trackingData.get(trackId);
    if (!data) {
      throw new Error(`Tracking data not found: ${trackId}`);
    }
    const keyframeIndex = data.keyframes.findIndex(
      (kf) => kf.frame === frameIndex,
    );

    if (keyframeIndex >= 0) {
      data.keyframes[keyframeIndex].position = position;
      data.confidence[keyframeIndex] = 1.0;
      const lostIndex = data.lostFrames.indexOf(frameIndex);
      if (lostIndex >= 0) {
        data.lostFrames.splice(lostIndex, 1);
      }
    } else {
      const newKeyframe: TrackingKeyframe = {
        frame: frameIndex,
        position,
        scale: 1,
        rotation: 0,
      };
      let insertIndex = data.keyframes.findIndex((kf) => kf.frame > frameIndex);
      if (insertIndex === -1) {
        insertIndex = data.keyframes.length;
      }

      data.keyframes.splice(insertIndex, 0, newKeyframe);
      data.confidence.splice(insertIndex, 0, 1.0);
    }

    this.trackingData.set(trackId, data);
    this.notifyChange();
  }
  // Offset Management (Requirement 23.5)
  setTrackingOffset(elementId: string, offset: Point): void {
    const attachment = this.attachments.get(elementId);
    if (attachment) {
      attachment.offset = offset;
      this.attachments.set(elementId, attachment);
      this.notifyChange();
    }
  }

  getTrackingOffset(elementId: string): Point | null {
    const attachment = this.attachments.get(elementId);
    return attachment?.offset ?? null;
  }

  setApplyScale(elementId: string, applyScale: boolean): void {
    const attachment = this.attachments.get(elementId);
    if (attachment) {
      attachment.applyScale = applyScale;
      this.attachments.set(elementId, attachment);
      this.notifyChange();
    }
  }

  setApplyRotation(elementId: string, applyRotation: boolean): void {
    const attachment = this.attachments.get(elementId);
    if (attachment) {
      attachment.applyRotation = applyRotation;
      this.attachments.set(elementId, attachment);
      this.notifyChange();
    }
  }
  deleteTrackingData(trackId: string): void {
    let changed = false;
    for (const [elementId, attachment] of this.attachments) {
      if (attachment.trackId === trackId) {
        this.attachments.delete(elementId);
        changed = true;
      }
    }
    if (this.trackingData.delete(trackId)) changed = true;
    if (changed) this.notifyChange();
  }

  deleteTrackingDataForClip(clipId: string): void {
    let changed = false;
    for (const [trackId, data] of this.trackingData) {
      if (data.clipId === clipId) {
        this.deleteTrackingData(trackId);
        changed = true;
      }
    }
    if (changed) this.notifyChange();
  }

  clear(): void {
    this.trackingJobs.clear();
    this.trackingData.clear();
    this.attachments.clear();
    this.notifyChange();
  }

  // ── Persistence ────────────────────────────────────────────────────────────
  // Tracking a clip costs a full decode pass, so a track that vanished on
  // reload meant paying that cost again for work already done.

  /**
   * Everything worth saving: the paths and what they drive.
   *
   * Coordinates are rounded to two decimals. A track is a few hundred keyframes
   * and the merge field it rides in shares a 4.5MB body with the rest of the
   * template, so full float precision costs real bytes for accuracy no one can
   * see at pixel scale.
   */
  serializeState(): MotionTrackingState {
    const round = (n: number) => Math.round(n * 100) / 100;
    return {
      tracks: Array.from(this.trackingData.values()).map((data) => ({
        trackId: data.trackId,
        clipId: data.clipId,
        frameRate: data.frameRate,
        region: data.region,
        algorithm: data.algorithm,
        keyframes: data.keyframes.map((kf) => ({
          frame: kf.frame,
          x: round(kf.position.x),
          y: round(kf.position.y),
          scale: round(kf.scale),
          rotation: Math.round(kf.rotation * 10000) / 10000,
        })),
        // Confidence is only ever compared against a threshold, so two decimals
        // is more than the value can support.
        confidence: data.confidence.map(round),
        lostFrames: data.lostFrames,
        source: data.source,
      })),
      attachments: Array.from(this.attachments.values()).map((a) => ({ ...a })),
    };
  }

  /**
   * Replaces all tracking state with what was saved.
   *
   * Attachments whose track is missing are dropped: an attachment pointing at
   * nothing silently stops moving its element, which reads as a broken effect
   * rather than as absent data.
   */
  loadState(state: MotionTrackingState | undefined): void {
    this.trackingData.clear();
    this.attachments.clear();
    if (!state) {
      this.notifyChange();
      return;
    }

    for (const track of state.tracks ?? []) {
      this.trackingData.set(track.trackId, {
        trackId: track.trackId,
        clipId: track.clipId,
        frameRate: track.frameRate,
        region: track.region,
        algorithm: track.algorithm,
        keyframes: track.keyframes.map((kf) => ({
          frame: kf.frame,
          position: { x: kf.x, y: kf.y },
          scale: kf.scale,
          rotation: kf.rotation,
        })),
        confidence: [...track.confidence],
        lostFrames: [...(track.lostFrames ?? [])],
        source: track.source,
      });
    }

    for (const attachment of state.attachments ?? []) {
      if (!this.trackingData.has(attachment.trackId)) continue;
      this.attachments.set(attachment.elementId, { ...attachment });
    }

    this.notifyChange();
  }

  getTrackIds(): string[] {
    return Array.from(this.trackingData.keys());
  }

  hasTracking(elementId: string): boolean {
    return this.attachments.has(elementId);
  }
}
let motionTrackingEngineInstance: MotionTrackingEngine | null = null;

export function getMotionTrackingEngine(): MotionTrackingEngine {
  if (!motionTrackingEngineInstance) {
    motionTrackingEngineInstance = new MotionTrackingEngine();
  }
  return motionTrackingEngineInstance;
}

export function initializeMotionTrackingEngine(): MotionTrackingEngine {
  motionTrackingEngineInstance = new MotionTrackingEngine();
  return motionTrackingEngineInstance;
}
