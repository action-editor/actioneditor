import {
  getMasterClock,
  MasterTimelineClock,
} from "../playback/master-timeline-clock";
import type { AutomationPoint, Effect } from "../types/timeline";
import {
  buildAudioEffectChain,
  getImpulseResponse,
  type DelayNodes,
  type ReverbNodes,
} from "./audio-effect-chain";
import { scheduleClipPlaybackRate } from "./playback-rate-schedule";
import { scheduleClipVolumeAutomation } from "./volume-automation-schedule";
import { getSpeedEngine } from "../video/speed-engine";

export interface AudioClipSchedule {
  clipId: string;
  trackId: string;
  audioBuffer: AudioBuffer;
  startTime: number;
  endTime: number;
  mediaOffset: number;
  volume: number;
  pan: number;
  /** Fader of the track this clip sits on, used only if the track is created implicitly. */
  trackVolume?: number;
  /** Pan of the track this clip sits on, used only if the track is created implicitly. */
  trackPan?: number;
  effects: Effect[];
  speed: number;
  /** Clip-relative volume envelope multiplying `volume` (see audio ducking). */
  volumeAutomation?: readonly AutomationPoint[];
}

export interface TrackConfig {
  trackId: string;
  volume: number;
  pan: number;
  muted: boolean;
  solo: boolean;
  effects: Effect[];
}

/** Track fader/pan for a clip whose track hasn't been created yet. */
const IMPLICIT_TRACK_VOLUME = 1;
const IMPLICIT_TRACK_PAN = 0;

interface ScheduledSource {
  clipId: string;
  source: AudioBufferSourceNode;
  startedAt: number;
  duration: number;
}

interface TrackNodes {
  inputGain: GainNode;
  effectChainInput: AudioNode;
  effectChainOutput: AudioNode;
  panNode: StereoPannerNode;
  outputGain: GainNode;
  compressor: DynamicsCompressorNode | null;
  eqFilters: BiquadFilterNode[];
  reverbNodes: ReverbNodes | null;
  delayNodes: DelayNodes | null;
}

export class RealtimeAudioGraph {
  private audioContext: AudioContext;
  private masterClock: MasterTimelineClock;
  private masterGain: GainNode;
  private trackNodes: Map<string, TrackNodes> = new Map();
  private scheduledSources: Map<string, ScheduledSource[]> = new Map();
  private trackConfigs: Map<string, TrackConfig> = new Map();
  private hasSoloTracks = false;
  private impulseResponseCache: Map<string, AudioBuffer> = new Map();
  private isPlaying = false;
  private lastScheduledTime = 0;
  private seekPending = false;
  private scheduleAheadTime = 0.2;
  private schedulerIntervalId: number | null = null;
  /** Persist mixer volume/pan so they survive track recreate (e.g. on seek). */
  private trackVolumeOverrides: Map<string, number> = new Map();
  private trackPanOverrides: Map<string, number> = new Map();
  private masterVolumeOverride = 1;
  private previewMuted = false;

  constructor(masterClock?: MasterTimelineClock) {
    this.masterClock = masterClock || getMasterClock();
    this.audioContext = this.masterClock.getAudioContext();
    this.masterGain = this.audioContext.createGain();
    this.masterGain.connect(this.audioContext.destination);
  }

  getAudioContext(): AudioContext {
    return this.audioContext;
  }

  getMasterGain(): GainNode {
    return this.masterGain;
  }

  /** Set master volume from the mixer (1 = 0 dB, 4 = +12 dB). Persists across preview mute. */
  setMasterVolume(volume: number): void {
    this.masterVolumeOverride = Math.max(0, Math.min(4, volume));
    this.applyMasterGain();
  }

  /** Mute/unmute preview without changing mixer master volume. */
  setPreviewMuted(muted: boolean): void {
    this.previewMuted = muted;
    this.applyMasterGain();
  }

  private applyMasterGain(): void {
    const v = this.previewMuted ? 0 : this.masterVolumeOverride;
    this.masterGain.gain.setValueAtTime(v, this.audioContext.currentTime);
  }

  createTrack(config: TrackConfig): void {
    this.removeTrack(config.trackId);
    config.volume = this.trackVolumeOverrides.get(config.trackId) ?? config.volume;
    config.pan = this.trackPanOverrides.get(config.trackId) ?? config.pan;
    this.trackConfigs.set(config.trackId, config);

    const inputGain = this.audioContext.createGain();
    const panNode = this.audioContext.createStereoPanner();
    panNode.pan.value = Math.max(-1, Math.min(1, config.pan));
    const outputGain = this.audioContext.createGain();
    outputGain.gain.value = config.volume;

    const {
      effectChainInput,
      effectChainOutput,
      compressor,
      eqFilters,
      reverbNodes,
      delayNodes,
    } = this.buildEffectChain(config.effects);

    inputGain.connect(effectChainInput);
    effectChainOutput.connect(panNode);
    panNode.connect(outputGain);
    outputGain.connect(this.masterGain);

    const trackNode: TrackNodes = {
      inputGain,
      effectChainInput,
      effectChainOutput,
      panNode,
      outputGain,
      compressor,
      eqFilters,
      reverbNodes,
      delayNodes,
    };

    this.trackNodes.set(config.trackId, trackNode);
    this.scheduledSources.set(config.trackId, []);
    this.updateTrackAudibility(config.trackId);
    this.updateSoloState();
  }

  /**
   * Build a track's effect chain.
   *
   * Delegates to the shared builder so the preview and the exported file run the
   * same DSP; the impulse-response cache is passed through because a user dragging
   * the room-size slider would otherwise regenerate seconds of noise per frame.
   */
  private buildEffectChain(effects: Effect[]): {
    effectChainInput: AudioNode;
    effectChainOutput: AudioNode;
    compressor: DynamicsCompressorNode | null;
    eqFilters: BiquadFilterNode[];
    reverbNodes: ReverbNodes | null;
    delayNodes: DelayNodes | null;
  } {
    const chain = buildAudioEffectChain(
      this.audioContext,
      effects,
      this.impulseResponseCache,
    );
    return {
      effectChainInput: chain.input,
      effectChainOutput: chain.output,
      compressor: chain.compressor,
      eqFilters: chain.eqFilters,
      reverbNodes: chain.reverb,
      delayNodes: chain.delay,
    };
  }

  private getOrCreateImpulseResponse(
    roomSize: number,
    damping: number,
  ): AudioBuffer {
    return getImpulseResponse(
      this.audioContext,
      roomSize,
      damping,
      this.impulseResponseCache,
    );
  }

  removeTrack(trackId: string): void {
    const sources = this.scheduledSources.get(trackId);
    if (sources) {
      for (const scheduled of sources) {
        try {
          scheduled.source.stop();
          scheduled.source.disconnect();
        } catch {}
      }
    }
    this.scheduledSources.delete(trackId);

    const nodes = this.trackNodes.get(trackId);
    if (nodes) {
      nodes.inputGain.disconnect();
      nodes.panNode.disconnect();
      nodes.outputGain.disconnect();
      if (nodes.compressor) nodes.compressor.disconnect();
      for (const filter of nodes.eqFilters) filter.disconnect();
      if (nodes.reverbNodes) {
        nodes.reverbNodes.inputGain.disconnect();
        nodes.reverbNodes.dryGain.disconnect();
        nodes.reverbNodes.wetGain.disconnect();
        nodes.reverbNodes.convolver.disconnect();
        nodes.reverbNodes.outputGain.disconnect();
      }
      if (nodes.delayNodes) {
        nodes.delayNodes.inputGain.disconnect();
        nodes.delayNodes.delayNode.disconnect();
        nodes.delayNodes.feedbackGain.disconnect();
        nodes.delayNodes.wetGain.disconnect();
        nodes.delayNodes.dryGain.disconnect();
        nodes.delayNodes.outputGain.disconnect();
      }
    }
    this.trackNodes.delete(trackId);
    this.trackConfigs.delete(trackId);
    this.updateSoloState();
  }

  updateTrackVolume(trackId: string, volume: number): void {
    const clamped = Math.max(0, Math.min(4, volume));
    this.trackVolumeOverrides.set(trackId, clamped);
    const nodes = this.trackNodes.get(trackId);
    const config = this.trackConfigs.get(trackId);
    if (nodes && config) {
      config.volume = clamped;
      this.updateTrackAudibility(trackId);
    }
  }

  updateTrackPan(trackId: string, pan: number): void {
    const clamped = Math.max(-1, Math.min(1, pan));
    this.trackPanOverrides.set(trackId, clamped);
    const nodes = this.trackNodes.get(trackId);
    if (nodes) {
      nodes.panNode.pan.setValueAtTime(
        clamped,
        this.audioContext.currentTime,
      );
    }
    const config = this.trackConfigs.get(trackId);
    if (config) {
      config.pan = clamped;
    }
  }

  getTrackVolume(trackId: string): number {
    const config = this.trackConfigs.get(trackId);
    return this.trackVolumeOverrides.get(trackId) ?? config?.volume ?? 1;
  }

  getTrackPan(trackId: string): number {
    const config = this.trackConfigs.get(trackId);
    return this.trackPanOverrides.get(trackId) ?? config?.pan ?? 0;
  }

  getMasterVolume(): number {
    return this.masterVolumeOverride;
  }

  setTrackMuted(trackId: string, muted: boolean): void {
    const config = this.trackConfigs.get(trackId);
    if (config) {
      config.muted = muted;
      this.updateTrackAudibility(trackId);
    }
  }

  setTrackSolo(trackId: string, solo: boolean): void {
    const config = this.trackConfigs.get(trackId);
    if (config) {
      config.solo = solo;
      this.updateSoloState();
    }
  }

  private updateSoloState(): void {
    this.hasSoloTracks = Array.from(this.trackConfigs.values()).some(
      (c) => c.solo,
    );
    for (const trackId of this.trackNodes.keys()) {
      this.updateTrackAudibility(trackId);
    }
  }

  private updateTrackAudibility(trackId: string): void {
    const nodes = this.trackNodes.get(trackId);
    const config = this.trackConfigs.get(trackId);
    if (!nodes || !config) return;

    let audible = true;
    if (config.muted) {
      audible = false;
    } else if (this.hasSoloTracks && !config.solo) {
      audible = false;
    }

    const targetGain = audible ? config.volume : 0;
    nodes.outputGain.gain.setValueAtTime(
      targetGain,
      this.audioContext.currentTime,
    );
  }

  /**
   * Replace a TRACK's effect chain — a mixer-level operation.
   *
   * Rebuilds the track's whole node graph, so it belongs to a deliberate mixer
   * change and not to anything that runs per clip. It used to be called from the
   * clip scheduler, which meant one clip's EQ was applied to every clip on the
   * track and the graph was torn down and rebuilt mid-playback for each clip whose
   * chain differed. A clip's own chain goes on its {@link AudioClipSchedule}.
   */
  updateTrackEffects(trackId: string, effects: Effect[]): void {
    const config = this.trackConfigs.get(trackId);
    if (config) {
      config.effects = effects;
      this.createTrack(config);
    }
  }

  scheduleClip(schedule: AudioClipSchedule): void {
    if (!this.trackNodes.has(schedule.trackId)) {
      // The clip's own volume, pan and effects are applied by its own nodes
      // below. Seeding the track fader from them (as this used to) applied the
      // clip's level twice and made the track fader wrong for every other clip
      // that landed on it. `createTrack` still honours a mixer override.
      this.createTrack({
        trackId: schedule.trackId,
        volume: schedule.trackVolume ?? IMPLICIT_TRACK_VOLUME,
        pan: schedule.trackPan ?? IMPLICIT_TRACK_PAN,
        muted: false,
        solo: false,
        // A track's own chain, which the mixer sets. A clip's effects are no
        // longer pushed here: doing that applied one clip's EQ to every clip on
        // the track, and rebuilt the whole track graph mid-playback each time a
        // clip with different effects was scheduled.
        effects: [],
      });
    }

    const trackNodes = this.trackNodes.get(schedule.trackId);
    if (!trackNodes) return;

    const source = this.audioContext.createBufferSource();
    source.buffer = schedule.audioBuffer;

    const clipGain = this.audioContext.createGain();
    clipGain.gain.value = schedule.volume;

    const clipPanner = this.audioContext.createStereoPanner();
    // Clip pan reached this method in the schedule and was then dropped, so a
    // panned clip was centred in the preview and off-centre in the export.
    clipPanner.pan.value = Math.max(-1, Math.min(1, schedule.pan ?? 0));

    // Per-clip DSP, in the same position as the export's: after the clip fader,
    // before the pan, then into the track.
    const clipChain = buildAudioEffectChain(
      this.audioContext,
      schedule.effects,
      this.impulseResponseCache,
    );

    source.connect(clipGain);
    clipGain.connect(clipChain.input);
    clipChain.output.connect(clipPanner);
    clipPanner.connect(trackNodes.inputGain);

    const contextStartTime =
      this.audioContext.currentTime +
      schedule.startTime -
      this.masterClock.currentTime;
    const duration = schedule.endTime - schedule.startTime;

    if (contextStartTime > this.audioContext.currentTime) {
      source.start(contextStartTime, schedule.mediaOffset, duration);
      this.scheduleClipAutomation(clipGain, schedule, contextStartTime, 0, duration);
      this.scheduleClipRate(source, schedule, contextStartTime, 0, duration);
    } else {
      // Starting mid-clip after a seek: the envelope and the rate curve both have
      // to be sampled from however far into the clip we actually are, not from its
      // head.
      const elapsedInClip = this.masterClock.currentTime - schedule.startTime;
      const offset = elapsedInClip + schedule.mediaOffset;
      const remainingDuration = duration - elapsedInClip;
      if (remainingDuration > 0 && offset < schedule.audioBuffer.duration) {
        source.start(0, offset, remainingDuration);
        this.scheduleClipAutomation(
          clipGain,
          schedule,
          this.audioContext.currentTime,
          elapsedInClip,
          remainingDuration,
        );
        this.scheduleClipRate(
          source,
          schedule,
          this.audioContext.currentTime,
          elapsedInClip,
          remainingDuration,
        );
      }
    }

    const scheduled: ScheduledSource = {
      clipId: schedule.clipId,
      source,
      startedAt: schedule.startTime,
      duration,
    };

    const sources = this.scheduledSources.get(schedule.trackId) || [];
    sources.push(scheduled);
    this.scheduledSources.set(schedule.trackId, sources);

    source.onended = () => {
      const trackSources = this.scheduledSources.get(schedule.trackId);
      if (trackSources) {
        const index = trackSources.indexOf(scheduled);
        if (index > -1) {
          trackSources.splice(index, 1);
        }
      }
    };
  }

  /**
   * Schedule the clip's playback rate to follow its speed curve.
   *
   * A constant-speed clip gets a single rate assignment; a ramped or freeze-framed
   * one gets the curve sampled from the same mapping the video renderers use, so
   * the sound tracks the picture instead of running straight through it.
   */
  private scheduleClipRate(
    source: AudioBufferSourceNode,
    schedule: AudioClipSchedule,
    contextStartTime: number,
    offsetInClip: number,
    duration: number,
  ): void {
    scheduleClipPlaybackRate(
      source.playbackRate,
      getSpeedEngine(),
      schedule.clipId,
      { contextStartTime, offsetInClip, duration, baseRate: schedule.speed },
    );
  }

  private scheduleClipAutomation(
    clipGain: GainNode,
    schedule: AudioClipSchedule,
    contextStartTime: number,
    offsetInClip: number,
    duration: number,
  ): void {
    scheduleClipVolumeAutomation(
      clipGain.gain,
      schedule.volumeAutomation,
      schedule.volume,
      { contextStartTime, offsetInClip, duration },
    );
  }

  scheduleClips(schedules: AudioClipSchedule[]): void {
    for (const schedule of schedules) {
      this.scheduleClip(schedule);
    }
  }

  stopAllClips(): void {
    for (const [, sources] of this.scheduledSources) {
      for (const scheduled of sources) {
        try {
          scheduled.source.stop();
          scheduled.source.disconnect();
        } catch {}
      }
      sources.length = 0;
    }
  }

  stopClip(clipId: string): void {
    for (const [, sources] of this.scheduledSources) {
      const index = sources.findIndex((s) => s.clipId === clipId);
      if (index > -1) {
        const scheduled = sources[index];
        try {
          scheduled.source.stop();
          scheduled.source.disconnect();
        } catch {}
        sources.splice(index, 1);
        break;
      }
    }
  }

  async resume(): Promise<void> {
    if (this.audioContext.state === "suspended") {
      await this.audioContext.resume();
    }
  }

  async suspend(): Promise<void> {
    this.stopAllClips();
    if (this.audioContext.state === "running") {
      await this.audioContext.suspend();
    }
  }

  startScheduler(getClipsAtTime: (time: number) => AudioClipSchedule[]): void {
    if (this.schedulerIntervalId !== null) return;

    this.isPlaying = true;
    if (!this.seekPending) {
      this.lastScheduledTime = this.masterClock.currentTime;
    }
    this.seekPending = false;

    const scheduleAudio = () => {
      if (!this.isPlaying) return;

      const currentTime = this.masterClock.currentTime;
      const scheduleUntil = currentTime + this.scheduleAheadTime;

      if (scheduleUntil > this.lastScheduledTime) {
        const clips = getClipsAtTime(this.lastScheduledTime);
        for (const clip of clips) {
          if (
            clip.startTime <= scheduleUntil &&
            clip.endTime > this.lastScheduledTime
          ) {
            const existingSources =
              this.scheduledSources.get(clip.trackId) || [];
            const alreadyScheduled = existingSources.some(
              (s) => s.clipId === clip.clipId,
            );
            if (!alreadyScheduled) {
              this.scheduleClip(clip);
            }
          }
        }
        this.lastScheduledTime = scheduleUntil;
      }
    };

    this.schedulerIntervalId = window.setInterval(scheduleAudio, 100);
    scheduleAudio();
  }

  stopScheduler(): void {
    this.isPlaying = false;
    if (this.schedulerIntervalId !== null) {
      window.clearInterval(this.schedulerIntervalId);
      this.schedulerIntervalId = null;
    }
    this.stopAllClips();
  }

  seekTo(time: number): void {
    this.stopAllClips();
    this.lastScheduledTime = time;
    this.seekPending = true;
  }

  dispose(): void {
    this.stopScheduler();
    for (const trackId of Array.from(this.trackNodes.keys())) {
      this.removeTrack(trackId);
    }
    this.impulseResponseCache.clear();
    this.masterGain.disconnect();
  }
}

let realtimeAudioGraphInstance: RealtimeAudioGraph | null = null;

export function getRealtimeAudioGraph(): RealtimeAudioGraph {
  if (!realtimeAudioGraphInstance) {
    realtimeAudioGraphInstance = new RealtimeAudioGraph();
  }
  return realtimeAudioGraphInstance;
}

export function initializeRealtimeAudioGraph(
  masterClock?: MasterTimelineClock,
): RealtimeAudioGraph {
  if (realtimeAudioGraphInstance) {
    realtimeAudioGraphInstance.dispose();
  }
  realtimeAudioGraphInstance = new RealtimeAudioGraph(masterClock);
  return realtimeAudioGraphInstance;
}

export function disposeRealtimeAudioGraph(): void {
  if (realtimeAudioGraphInstance) {
    realtimeAudioGraphInstance.dispose();
    realtimeAudioGraphInstance = null;
  }
}
