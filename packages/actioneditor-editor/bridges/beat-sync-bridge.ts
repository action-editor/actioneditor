import {
  BeatDetectionEngine,
  getBeatDetectionEngine,
  type Beat,
  type BeatAnalysisResult,
  type TimelineBeatMarker,
  type TimelineBeatAnalysis,
  type Clip,
} from "@actioneditor/core";
import { useProjectStore } from "../stores/project-store";

export interface BeatSyncState {
  isAnalyzing: boolean;
  progress: number;
  error: string | null;
  beatMarkers: TimelineBeatMarker[];
  beatAnalysis: TimelineBeatAnalysis | null;
}

export interface BeatSyncOptions {
  snapToBeats: boolean;
  snapThreshold: number;
  autoZoomOnBeats: boolean;
  zoomIntensity: number;
  autoCutOnBeats: boolean;
  beatsPerCut: number;
}

export const DEFAULT_BEAT_SYNC_OPTIONS: BeatSyncOptions = {
  snapToBeats: true,
  snapThreshold: 0.1,
  autoZoomOnBeats: false,
  zoomIntensity: 1.1,
  autoCutOnBeats: false,
  beatsPerCut: 4,
};

/**
 * Detected beats are seconds of the analysed file, while the ruler, snapping,
 * splitOnBeats and syncToBeats read every marker as a time on the timeline
 * (a stated bpm is already laid out from the clip's start). So a song placed at
 * 10 s got its beats drawn, and cut, from 0 s. Each beat goes where the clip
 * plays it, start + (t − inPoint) / speed, and beats outside the clip are
 * dropped.
 */
export function placeBeatsOnClip(
  markers: TimelineBeatMarker[],
  clip:
    | { startTime: number; duration: number; inPoint?: number; speed?: number }
    | null
    | undefined,
): TimelineBeatMarker[] {
  if (!clip) return markers;
  const speed = clip.speed && clip.speed > 0 ? clip.speed : 1;
  const inPoint = clip.inPoint ?? 0;
  const end = clip.startTime + clip.duration;
  return markers
    .map((m) => ({ ...m, time: clip.startTime + (m.time - inPoint) / speed }))
    .filter((m) => m.time >= clip.startTime - 1e-6 && m.time <= end + 1e-6);
}

class BeatSyncBridge {
  private engine: BeatDetectionEngine;
  private state: BeatSyncState = {
    isAnalyzing: false,
    progress: 0,
    error: null,
    beatMarkers: [],
    beatAnalysis: null,
  };
  private options: BeatSyncOptions = { ...DEFAULT_BEAT_SYNC_OPTIONS };
  private listeners: Set<(state: BeatSyncState) => void> = new Set();
  /** Set while adopting a project's markers, so they aren't written straight back. */
  private hydrating = false;

  constructor() {
    this.engine = getBeatDetectionEngine();
  }

  getState(): BeatSyncState {
    return { ...this.state };
  }

  getOptions(): BeatSyncOptions {
    return { ...this.options };
  }

  setOptions(options: Partial<BeatSyncOptions>): void {
    this.options = { ...this.options, ...options };
  }

  subscribe(listener: (state: BeatSyncState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifyListeners(): void {
    const state = this.getState();
    this.listeners.forEach((listener) => listener(state));
  }

  private updateState(updates: Partial<BeatSyncState>): void {
    this.state = { ...this.state, ...updates };
    this.notifyListeners();
    // Markers drive the timeline's beat ruler and the snap-to-beat behaviour, and
    // `Timeline` has always had fields for them that nothing ever wrote — so a
    // reload silently dropped an analysis that takes tens of seconds to redo.
    if ("beatMarkers" in updates || "beatAnalysis" in updates) {
      this.syncToProject();
    }
  }

  /** Write the current markers into the project, unless we're loading them from it. */
  private syncToProject(): void {
    if (this.hydrating) return;
    const { project } = useProjectStore.getState();
    useProjectStore.setState({
      project: {
        ...project,
        timeline: {
          ...project.timeline,
          beatMarkers: this.state.beatMarkers,
          beatAnalysis: this.state.beatAnalysis ?? undefined,
        },
        modifiedAt: Date.now(),
      },
    });
  }

  /**
   * Adopt a project's saved markers.
   *
   * Called on project open with whatever the timeline holds, including nothing —
   * skipping the empty case is how one project's beat ruler shows up over the next
   * project's timeline.
   */
  hydrateFromProject(timeline: {
    beatMarkers?: TimelineBeatMarker[];
    beatAnalysis?: TimelineBeatAnalysis;
  }): void {
    this.hydrating = true;
    try {
      this.updateState({
        beatMarkers: timeline.beatMarkers ?? [],
        beatAnalysis: timeline.beatAnalysis ?? null,
        error: null,
      });
    } finally {
      this.hydrating = false;
    }
  }

  async analyzeAudioFromBlob(
    blob: Blob,
    sourceClipId?: string,
  ): Promise<BeatAnalysisResult> {
    this.updateState({
      isAnalyzing: true,
      progress: 0,
      error: null,
    });

    try {
      this.updateState({ progress: 10 });

      const result = await this.engine.analyzeFromBlob(blob);

      this.updateState({ progress: 80 });

      const beatMarkers = this.onClip(
        this.convertToBeatMarkers(result.beats, result.downbeats),
        sourceClipId,
      );
      const beatAnalysis: TimelineBeatAnalysis = {
        bpm: result.bpm,
        confidence: result.confidence,
        sourceClipId,
        analyzedAt: Date.now(),
      };

      this.updateState({
        isAnalyzing: false,
        progress: 100,
        beatMarkers,
        beatAnalysis,
      });

      return result;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Beat analysis failed";
      this.updateState({
        isAnalyzing: false,
        progress: 0,
        error: errorMessage,
      });
      throw error;
    }
  }

  async analyzeAudioFromUrl(
    url: string,
    sourceClipId?: string,
  ): Promise<BeatAnalysisResult> {
    this.updateState({
      isAnalyzing: true,
      progress: 0,
      error: null,
    });

    try {
      this.updateState({ progress: 10 });

      const result = await this.engine.analyzeFromUrl(url);

      this.updateState({ progress: 80 });

      const beatMarkers = this.onClip(
        this.convertToBeatMarkers(result.beats, result.downbeats),
        sourceClipId,
      );
      const beatAnalysis: TimelineBeatAnalysis = {
        bpm: result.bpm,
        confidence: result.confidence,
        sourceClipId,
        analyzedAt: Date.now(),
      };

      this.updateState({
        isAnalyzing: false,
        progress: 100,
        beatMarkers,
        beatAnalysis,
      });

      return result;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Beat analysis failed";
      this.updateState({
        isAnalyzing: false,
        progress: 0,
        error: errorMessage,
      });
      throw error;
    }
  }

  async analyzeAudioBuffer(
    audioBuffer: AudioBuffer,
    sourceClipId?: string,
  ): Promise<BeatAnalysisResult> {
    this.updateState({
      isAnalyzing: true,
      progress: 0,
      error: null,
    });

    try {
      this.updateState({ progress: 10 });

      const result = await this.engine.analyzeAudioBuffer(audioBuffer);

      this.updateState({ progress: 80 });

      const beatMarkers = this.onClip(
        this.convertToBeatMarkers(result.beats, result.downbeats),
        sourceClipId,
      );
      const beatAnalysis: TimelineBeatAnalysis = {
        bpm: result.bpm,
        confidence: result.confidence,
        sourceClipId,
        analyzedAt: Date.now(),
      };

      this.updateState({
        isAnalyzing: false,
        progress: 100,
        beatMarkers,
        beatAnalysis,
      });

      return result;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Beat analysis failed";
      this.updateState({
        isAnalyzing: false,
        progress: 0,
        error: errorMessage,
      });
      throw error;
    }
  }

  /** Beats of the analysed clip's file, placed where that clip plays them. */
  private onClip(
    markers: TimelineBeatMarker[],
    clipId?: string,
  ): TimelineBeatMarker[] {
    if (!clipId) return markers;
    const clip = useProjectStore
      .getState()
      .project.timeline.tracks.flatMap((t) => t.clips)
      .find((c) => c.id === clipId);
    return placeBeatsOnClip(markers, clip);
  }

  private convertToBeatMarkers(
    beats: Beat[],
    downbeats: number[],
  ): TimelineBeatMarker[] {
    const downbeatSet = new Set(downbeats);
    return beats.map((beat) => ({
      time: beat.time,
      strength: beat.strength,
      index: beat.index,
      isDownbeat: downbeatSet.has(beat.time) || beat.index % 4 === 0,
    }));
  }

  generateManualBeatMarkers(
    bpm: number,
    duration: number,
    offset: number = 0,
  ): TimelineBeatMarker[] {
    const beats = this.engine.generateBeatMarkersAtInterval(
      bpm,
      duration,
      offset,
    );
    const beatMarkers: TimelineBeatMarker[] = beats.map((beat) => ({
      time: beat.time,
      strength: beat.strength,
      index: beat.index,
      isDownbeat: beat.index % 4 === 0,
    }));

    const beatAnalysis: TimelineBeatAnalysis = {
      bpm,
      confidence: 1,
      analyzedAt: Date.now(),
    };

    this.updateState({
      beatMarkers,
      beatAnalysis,
    });

    return beatMarkers;
  }

  snapTimeToNearestBeat(time: number): number {
    if (!this.options.snapToBeats || this.state.beatMarkers.length === 0) {
      return time;
    }

    const beats = this.state.beatMarkers.map((bm) => ({
      time: bm.time,
      strength: bm.strength,
      index: bm.index,
    }));

    return this.engine.snapTimeToNearestBeat(
      time,
      beats,
      this.options.snapThreshold,
    );
  }

  getBeatsInRange(startTime: number, endTime: number): TimelineBeatMarker[] {
    return this.state.beatMarkers.filter(
      (bm) => bm.time >= startTime && bm.time <= endTime,
    );
  }

  getNearestBeat(time: number): TimelineBeatMarker | null {
    if (this.state.beatMarkers.length === 0) return null;

    let nearest = this.state.beatMarkers[0];
    let minDist = Math.abs(nearest.time - time);

    for (const beat of this.state.beatMarkers) {
      const dist = Math.abs(beat.time - time);
      if (dist < minDist) {
        minDist = dist;
        nearest = beat;
      }
    }

    return nearest;
  }

  getNextBeat(time: number): TimelineBeatMarker | null {
    for (const beat of this.state.beatMarkers) {
      if (beat.time > time) {
        return beat;
      }
    }
    return null;
  }

  getPreviousBeat(time: number): TimelineBeatMarker | null {
    let prev: TimelineBeatMarker | null = null;
    for (const beat of this.state.beatMarkers) {
      if (beat.time >= time) break;
      prev = beat;
    }
    return prev;
  }

  generateCutPointsForClips(_clips: Clip[], beatsPerCut: number = 4): number[] {
    const cutPoints: number[] = [];
    const downbeats = this.state.beatMarkers.filter((bm) => bm.isDownbeat);

    for (let i = beatsPerCut; i < downbeats.length; i += beatsPerCut) {
      cutPoints.push(downbeats[i].time);
    }

    return cutPoints;
  }

  /**
   * Cut every clip on a track at each Nth downbeat.
   *
   * One implementation for the Inspector button and the `editor_auto_edit`
   * splitOnBeats op. `splitClip` takes a time on the timeline (clip/split
   * subtracts the clip's start and refuses a time outside the clip's span); a
   * clip-relative offset is refused, or cuts at the wrong second, on any clip
   * that does not start at 0 s. Each cut addresses the clip that holds it now,
   * since after one split the original id covers only its first half, and the
   * whole pass is one undo group. Markers are timeline seconds (see
   * placeBeatsOnClip). clip/split does not apply a clip's speed to its in-point,
   * so on a sped-up or slowed clip the cut lands at the right second but the
   * second half starts at the wrong source time.
   */
  async splitTrackOnBeats(
    trackId: string,
    beatsPerCut = 4,
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ splitCount: number; cutPoints: number }> {
    const cutPoints = this.generateCutPointsForClips([], beatsPerCut);
    if (cutPoints.length === 0) return { splitCount: 0, cutPoints: 0 };

    const history = useProjectStore.getState().actionHistory;
    history.beginGroup(`Split on every ${beatsPerCut} beats`);
    let splitCount = 0;

    try {
      // Descending, so each cut's timeline coordinates are still valid: splitting
      // at an earlier point changes where everything after it sits.
      for (const cutAt of [...cutPoints].sort((a, b) => b - a)) {
        const store = useProjectStore.getState();
        const clip = store.project.timeline.tracks
          .find((t) => t.id === trackId)
          ?.clips.find(
            (c) => cutAt > c.startTime && cutAt < c.startTime + c.duration,
          );
        if (!clip) continue;

        // A time on the timeline, which is what splitClip takes (clip/split
        // subtracts the clip's start itself). The clip-relative time passed
        // here before was refused, or cut at the wrong second, on every clip
        // that does not start at 0 s.
        const result = await store.splitClip(clip.id, cutAt);
        if (result.success) splitCount++;
        onProgress?.(splitCount, cutPoints.length);
      }
    } finally {
      history.endGroup();
    }

    return { splitCount, cutPoints: cutPoints.length };
  }

  clearBeatMarkers(): void {
    this.updateState({
      beatMarkers: [],
      beatAnalysis: null,
      error: null,
    });
  }

  setBeatMarkers(
    beatMarkers: TimelineBeatMarker[],
    beatAnalysis: TimelineBeatAnalysis,
  ): void {
    this.updateState({
      beatMarkers,
      beatAnalysis,
    });
  }
}

let beatSyncBridgeInstance: BeatSyncBridge | null = null;

export function getBeatSyncBridge(): BeatSyncBridge {
  if (!beatSyncBridgeInstance) {
    beatSyncBridgeInstance = new BeatSyncBridge();
  }
  return beatSyncBridgeInstance;
}

export function initializeBeatSyncBridge(): BeatSyncBridge {
  if (!beatSyncBridgeInstance) {
    beatSyncBridgeInstance = new BeatSyncBridge();
  }
  return beatSyncBridgeInstance;
}
