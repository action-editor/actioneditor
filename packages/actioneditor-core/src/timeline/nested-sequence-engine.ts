import type { Clip, Track, Transform } from "../types/timeline";

export interface CompoundClipContent {
  clips: Clip[];
  tracks: Track[];
  duration: number;
}

export interface CompoundClip {
  id: string;
  name: string;
  content: CompoundClipContent;
  createdAt: number;
  modifiedAt: number;
  color: string;
}

export interface CompoundClipInstance {
  id: string;
  compoundClipId: string;
  trackId: string;
  startTime: number;
  duration: number;
  inPoint: number;
  outPoint: number;
  transform: Transform;
  volume: number;
  /**
   * Timeline clips this instance was materialized into.
   *
   * Placing a compound clip inserts real clips onto the timeline rather than
   * asking the renderer to understand nesting — that way preview and export
   * both show it with no compositing changes, and the grouping stays a
   * bookkeeping concern. Tracking the ids is what makes ungrouping and moving
   * the instance reversible.
   */
  clipIds?: string[];
}

export interface CreateCompoundClipOptions {
  name?: string;
  color?: string;
}

export interface FlattenResult {
  clips: Clip[];
  trackId: string;
  startTime: number;
}

const COMPOUND_COLORS = [
  "#8b5cf6",
  "#ec4899",
  "#f97316",
  "#22c55e",
  "#06b6d4",
  "#3b82f6",
  "#eab308",
  "#ef4444",
];

function generateId(): string {
  return `compound_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
}

export class NestedSequenceEngine {
  private compoundClips: Map<string, CompoundClip> = new Map();
  private instances: Map<string, CompoundClipInstance> = new Map();
  private instancesByCompound: Map<string, Set<string>> = new Map();
  private colorIndex = 0;
  private changeListeners: Set<() => void> = new Set();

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

  createCompoundClip(
    clips: Clip[],
    tracks: Track[],
    options: CreateCompoundClipOptions = {},
  ): CompoundClip {
    if (clips.length === 0) {
      throw new Error("Cannot create compound clip from empty selection");
    }

    const minStartTime = Math.min(...clips.map((c) => c.startTime));
    const maxEndTime = Math.max(...clips.map((c) => c.startTime + c.duration));
    const duration = maxEndTime - minStartTime;

    const normalizedClips = clips.map((clip) => ({
      ...clip,
      startTime: clip.startTime - minStartTime,
    }));

    const relevantTrackIds = new Set(clips.map((c) => c.trackId));
    const relevantTracks = tracks.filter((t) => relevantTrackIds.has(t.id));

    const compound: CompoundClip = {
      id: generateId(),
      name: options.name || `Compound Clip ${this.compoundClips.size + 1}`,
      content: {
        clips: normalizedClips,
        tracks: relevantTracks,
        duration,
      },
      createdAt: Date.now(),
      modifiedAt: Date.now(),
      color:
        options.color ||
        COMPOUND_COLORS[this.colorIndex++ % COMPOUND_COLORS.length],
    };

    this.compoundClips.set(compound.id, compound);
    this.instancesByCompound.set(compound.id, new Set());
    this.notifyChange();

    return compound;
  }

  getCompoundClip(id: string): CompoundClip | undefined {
    return this.compoundClips.get(id);
  }

  getAllCompoundClips(): CompoundClip[] {
    return Array.from(this.compoundClips.values());
  }

  updateCompoundClip(id: string, content: CompoundClipContent): boolean {
    const compound = this.compoundClips.get(id);
    if (!compound) return false;

    this.compoundClips.set(id, {
      ...compound,
      content,
      modifiedAt: Date.now(),
    });
    this.notifyChange();

    return true;
  }

  renameCompoundClip(id: string, name: string): boolean {
    const compound = this.compoundClips.get(id);
    if (!compound) return false;

    this.compoundClips.set(id, {
      ...compound,
      name,
      modifiedAt: Date.now(),
    });
    this.notifyChange();

    return true;
  }

  deleteCompoundClip(id: string): boolean {
    const instances = this.instancesByCompound.get(id);
    if (instances && instances.size > 0) {
      return false;
    }

    this.instancesByCompound.delete(id);
    const deleted = this.compoundClips.delete(id);
    if (deleted) this.notifyChange();
    return deleted;
  }

  createInstance(
    compoundClipId: string,
    trackId: string,
    startTime: number,
  ): CompoundClipInstance | null {
    const compound = this.compoundClips.get(compoundClipId);
    if (!compound) return null;

    const instance: CompoundClipInstance = {
      id: `instance_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
      compoundClipId,
      trackId,
      startTime,
      duration: compound.content.duration,
      inPoint: 0,
      outPoint: compound.content.duration,
      transform: {
        position: { x: 0, y: 0 },
        scale: { x: 1, y: 1 },
        rotation: 0,
        anchor: { x: 0.5, y: 0.5 },
        opacity: 1,
      },
      volume: 1,
    };

    this.instances.set(instance.id, instance);
    this.instancesByCompound.get(compoundClipId)?.add(instance.id);
    this.notifyChange();

    return instance;
  }

  getInstance(id: string): CompoundClipInstance | undefined {
    return this.instances.get(id);
  }

  getInstancesForCompound(compoundClipId: string): CompoundClipInstance[] {
    const instanceIds = this.instancesByCompound.get(compoundClipId);
    if (!instanceIds) return [];

    return Array.from(instanceIds)
      .map((id) => this.instances.get(id))
      .filter(
        (instance): instance is CompoundClipInstance => instance !== undefined,
      );
  }

  getAllInstances(): CompoundClipInstance[] {
    return Array.from(this.instances.values());
  }

  updateInstance(id: string, updates: Partial<CompoundClipInstance>): boolean {
    const instance = this.instances.get(id);
    if (!instance) return false;

    this.instances.set(id, {
      ...instance,
      ...updates,
      id: instance.id,
      compoundClipId: instance.compoundClipId,
    });
    this.notifyChange();

    return true;
  }

  deleteInstance(id: string): boolean {
    const instance = this.instances.get(id);
    if (!instance) return false;

    this.instancesByCompound.get(instance.compoundClipId)?.delete(id);
    const deleted = this.instances.delete(id);
    this.notifyChange();
    return deleted;
  }

  /**
   * The concrete timeline clips an instance stands for, rebased onto its start
   * time and track. Callers insert these into the timeline; the engine does not
   * touch the project itself.
   */
  materializeInstance(instanceId: string): FlattenResult | null {
    const instance = this.instances.get(instanceId);
    if (!instance) return null;

    const compound = this.compoundClips.get(instance.compoundClipId);
    if (!compound) return null;

    const clips = compound.content.clips.map((clip, index) => ({
      ...clip,
      // Index in the id, not just a timestamp: a compound's clips are
      // materialized in one synchronous pass, so `Date.now()` alone collides.
      id: `flat_${instance.id}_${index}`,
      startTime: instance.startTime + clip.startTime,
      trackId: instance.trackId,
    }));

    this.updateInstance(instanceId, { clipIds: clips.map((c) => c.id) });

    return {
      clips,
      trackId: instance.trackId,
      startTime: instance.startTime,
    };
  }

  /**
   * Ungroup: drop the instance record and report the clip ids it owned, which
   * stay on the timeline as ordinary clips.
   */
  flattenInstance(instanceId: string): FlattenResult | null {
    const instance = this.instances.get(instanceId);
    if (!instance) return null;

    const compound = this.compoundClips.get(instance.compoundClipId);
    if (!compound) return null;

    // Already materialized: the clips are on the timeline, so flattening is
    // just forgetting the grouping. Otherwise produce them now.
    const result = instance.clipIds?.length
      ? {
          clips: compound.content.clips.map((clip, index) => ({
            ...clip,
            id: instance.clipIds![index] ?? `flat_${instance.id}_${index}`,
            startTime: instance.startTime + clip.startTime,
            trackId: instance.trackId,
          })),
          trackId: instance.trackId,
          startTime: instance.startTime,
        }
      : this.materializeInstance(instanceId);

    this.deleteInstance(instanceId);
    return result;
  }

  duplicateCompoundClip(id: string, newName?: string): CompoundClip | null {
    const original = this.compoundClips.get(id);
    if (!original) return null;

    const duplicate: CompoundClip = {
      ...original,
      id: generateId(),
      name: newName || `${original.name} (Copy)`,
      createdAt: Date.now(),
      modifiedAt: Date.now(),
    };

    this.compoundClips.set(duplicate.id, duplicate);
    this.instancesByCompound.set(duplicate.id, new Set());
    this.notifyChange();

    return duplicate;
  }

  getCompoundClipForInstance(instanceId: string): CompoundClip | undefined {
    const instance = this.instances.get(instanceId);
    if (!instance) return undefined;
    return this.compoundClips.get(instance.compoundClipId);
  }

  getInstanceCount(compoundClipId: string): number {
    return this.instancesByCompound.get(compoundClipId)?.size || 0;
  }

  /**
   * Both halves of the engine's state, for persisting to the saved project. An
   * instance without its compound definition renders nothing, and a definition
   * with no instances is still a library entry the user expects to find again,
   * so they are saved and restored together.
   */
  serializeState(): {
    compounds: CompoundClip[];
    instances: CompoundClipInstance[];
  } {
    return {
      compounds: Array.from(this.compoundClips.values()),
      instances: Array.from(this.instances.values()),
    };
  }

  /** Replace all state, rebuilding the reverse index. */
  loadState(state: {
    compounds?: CompoundClip[];
    instances?: CompoundClipInstance[];
  }): void {
    this.clearAll();
    for (const compound of state?.compounds ?? []) {
      if (compound?.id) this.compoundClips.set(compound.id, compound);
    }
    for (const instance of state?.instances ?? []) {
      if (!instance?.id) continue;
      // Drop instances whose definition didn't survive: they would render
      // nothing and count against the compound's instance total.
      if (!this.compoundClips.has(instance.compoundClipId)) continue;
      this.instances.set(instance.id, instance);
      if (!this.instancesByCompound.has(instance.compoundClipId)) {
        this.instancesByCompound.set(instance.compoundClipId, new Set());
      }
      this.instancesByCompound.get(instance.compoundClipId)!.add(instance.id);
    }
    this.notifyChange();
  }

  clearAll(): void {
    this.compoundClips.clear();
    this.instances.clear();
    this.instancesByCompound.clear();
    this.colorIndex = 0;
    this.notifyChange();
  }
}

let nestedSequenceEngineInstance: NestedSequenceEngine | null = null;

export function getNestedSequenceEngine(): NestedSequenceEngine {
  if (!nestedSequenceEngineInstance) {
    nestedSequenceEngineInstance = new NestedSequenceEngine();
  }
  return nestedSequenceEngineInstance;
}

export function resetNestedSequenceEngine(): void {
  nestedSequenceEngineInstance = null;
}
