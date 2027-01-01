/**
 * engine-history.ts — undo/redo for the runtime engines that keep their state
 * outside the project tree.
 *
 * Particles, background removal, adjustment layers, compound clips and motion
 * tracks all live in module-level engine singletons. They persist (see
 * engine-project-state.ts) but they were invisible to history: adding a particle
 * emitter, nesting a selection or tracking an object could not be undone, and
 * Ctrl+Z afterwards reverted whatever edit came before instead.
 *
 * They don't fit the per-clip snapshot mechanism, so each engine gets one
 * recorder holding a snapshot of its whole serialized state.
 *
 * ## Why a baseline instead of a pre-edit hook
 *
 * Masks and speed snapshot the previous state from a hook that fires *before*
 * each mutation. These engines only announce changes *after* the fact, and adding
 * a second pre-edit hook to five engines means five more chances for a new
 * mutator to forget to call it. So each recorder instead keeps the last committed
 * state as a baseline: when a change arrives, the baseline is already the "before"
 * value, and the "after" is read when the debounce window closes. The engine only
 * has to say *that* something changed.
 *
 * The consequence is that the baseline has to be reset whenever engine state
 * changes without being an edit — project load, and undo/redo — which
 * {@link EngineHistoryRecorder.resyncAll} does, and {@link EngineHistoryRecorder.carry}
 * for what the editor itself found out about a clip.
 */

import { historyTime } from "@actioneditor/core";
import type { ClipHistoryEntry, ClipHistoryEntryType } from "./project/index";
import { TIMELINE_LIST_ID } from "./project/index";

/** One engine's history hookup: read it, write it, hear about changes. */
export interface EngineHistoryTarget {
	/** History entry type, which also names the engine in the timeline label. */
	readonly type: ClipHistoryEntryType;
	/** The engine's whole state, as the save path serializes it. */
	capture(): unknown;
	/** Load a captured state back. */
	restore(snapshot: unknown): void;
	/**
	 * Subscribe to change announcements, returning an unsubscribe. Called once per
	 * recorder; the recorder does not resubscribe.
	 */
	subscribe(onChange: () => void): () => void;
}

export interface EngineHistoryOptions {
	/** Coalescing window, matching the per-clip property debounce. */
	readonly debounceMs: number;
	/** Append a finished entry to the undo stack (and clear redo). */
	push(entry: ClipHistoryEntry): void;
	/** Defaults to {@link DEFAULT_MAX_SNAPSHOT_BYTES}. */
	readonly maxSnapshotBytes?: number;
}

/**
 * A state larger than this, in bytes of JSON, is held as its text: as objects it
 * takes several times the memory. Motion tracking gets there, with a keyframe per
 * frame and track: about ten minutes of footage.
 */
export const HOLD_AS_TEXT_BYTES = 4 * 1024 * 1024;

/** Ceiling on one state, in bytes of JSON. An edit over it is not undoable. */
export const DEFAULT_MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

/** Ceiling on all the states one engine holds as text since its project was opened. */
const MAX_HELD_BYTES = 256 * 1024 * 1024;

/** A large state in an entry. Two entries in a row share the one between them. */
export class HeldState {
	constructor(readonly json: string) {}
}

function clone(value: unknown): unknown {
	if (value instanceof HeldState) return JSON.parse(value.json);
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * Records one engine's edits as debounced before/after snapshots.
 *
 * Snapshots are deep-cloned on the way in and out. The engines hand back live
 * internal objects in places, and a history entry holding one would mutate
 * underneath the stack — the "before" state would drift to match the "after" and
 * undo would restore nothing.
 */
class EngineRecorder {
	private baseline: unknown;
	private timer: ReturnType<typeof setTimeout> | null = null;
	/** Timestamp of the last change in the open window; see ClipHistoryEntry. */
	private lastEditAt = 0;
	private unsubscribe: (() => void) | null = null;
	/** Set while this recorder is writing the engine itself. */
	private suppressed = false;
	/** So an over-budget engine warns once, not on every edit. */
	private warnedOversize = false;
	/** The newest state held as text, and the bytes of all of them. */
	private held: HeldState | null = null;
	private heldBytes = 0;

	constructor(
		private readonly target: EngineHistoryTarget,
		private readonly options: EngineHistoryOptions,
	) {}

	start(): void {
		if (this.unsubscribe) return;
		this.baseline = clone(this.target.capture());
		this.unsubscribe = this.target.subscribe(() => this.onChange());
	}

	stop(): void {
		this.commit();
		this.unsubscribe?.();
		this.unsubscribe = null;
	}

	private onChange(): void {
		if (this.suppressed) return;
		this.lastEditAt = historyTime();
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => this.commit(), this.options.debounceMs);
	}

	/**
	 * Close the open window, if any, and record the change.
	 *
	 * Also called directly before anything that reads history (a save, an MCP
	 * `editor_history` call, an undo), so an edit made a moment ago is on the stack
	 * rather than still sitting in a pending timer.
	 */
	commit(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (!this.lastEditAt) return;

		const before = this.baseline;
		const after = clone(this.target.capture());
		const timestamp = this.lastEditAt;
		this.lastEditAt = 0;
		this.baseline = after;

		// A drag out and back leaves the engine where it started; that shouldn't
		// cost the user an undo press.
		const beforeJson = JSON.stringify(before) ?? "";
		const afterJson = JSON.stringify(after) ?? "";
		if (beforeJson === afterJson) return;

		const limit = this.options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
		const bytes = Math.max(beforeJson.length, afterJson.length);
		const more = [beforeJson, afterJson].reduce((sum, json) => sum + (json.length > HOLD_AS_TEXT_BYTES && json !== this.held?.json ? json.length : 0), 0);
		if (bytes > limit || this.heldBytes + more > MAX_HELD_BYTES) {
			// Warned rather than thrown: refusing the entry loses one undo step,
			// where letting the stack grow unbounded loses the session.
			if (!this.warnedOversize) {
				this.warnedOversize = true;
				console.warn(
					`[engine-history] ${this.target.type} state is ${Math.round(bytes / 1024)}KB, ` +
						`over the ${Math.round(limit / 1024)}KB history limit — these edits ` +
						`will not be undoable.`,
				);
			}
			return;
		}

		this.options.push({
			type: this.target.type,
			action: "property-change",
			clipId: TIMELINE_LIST_ID,
			trackId: TIMELINE_LIST_ID,
			// Only the create/delete paths read clipData, which these never take.
			clipData: [] as unknown as ClipHistoryEntry["clipData"],
			beforeSnapshot: this.hold(before, beforeJson),
			afterSnapshot: this.hold(after, afterJson),
			timestamp,
		});
	}

	/** What an entry keeps of a state: itself, or its text when it is large. */
	private hold(state: unknown, json: string): unknown {
		if (json.length <= HOLD_AS_TEXT_BYTES) return state;
		if (this.held?.json !== json) {
			this.held = new HeldState(json);
			this.heldBytes += json.length;
		}
		return this.held;
	}

	/**
	 * Apply a snapshot from an undo or redo.
	 *
	 * Suppressed throughout: the engines announce a change while loading, and
	 * recording that would push the undo itself onto the undo stack.
	 */
	apply(snapshot: unknown): void {
		this.suppressed = true;
		try {
			this.target.restore(clone(snapshot));
		} finally {
			this.suppressed = false;
		}
		this.resync();
	}

	/**
	 * Make `change`, which nobody made (what the editor found out about a clip):
	 * no step of its own. Inside an open window it goes with that edit.
	 */
	carry(change: () => void): void {
		if (this.timer) {
			change();
			return;
		}
		this.suppressed = true;
		try {
			change();
		} finally {
			this.suppressed = false;
		}
		this.resync();
	}

	/** Another project is open: its history starts empty. */
	startOver(): void {
		this.held = null;
		this.heldBytes = 0;
		this.resync();
	}

	/** Adopt the engine's current state as the baseline, dropping any open window. */
	resync(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.lastEditAt = 0;
		this.baseline = clone(this.target.capture());
	}
}

/**
 * The set of engine recorders, addressed by history entry type.
 *
 * One object rather than five module-level maps so that the store has a single
 * place to commit pending edits, restore a snapshot and resync after a load —
 * the mistake this replaces was each feature growing its own half-wired copy.
 */
export class EngineHistoryRecorder {
	private readonly recorders = new Map<ClipHistoryEntryType, EngineRecorder>();

	constructor(
		targets: readonly EngineHistoryTarget[],
		options: EngineHistoryOptions,
	) {
		for (const target of targets) {
			this.recorders.set(target.type, new EngineRecorder(target, options));
		}
	}

	/** True if `type` is an engine entry this recorder owns. */
	owns(type: ClipHistoryEntryType): boolean {
		return this.recorders.has(type);
	}

	start(): void {
		for (const recorder of this.recorders.values()) recorder.start();
	}

	stop(): void {
		for (const recorder of this.recorders.values()) recorder.stop();
	}

	/** Flush every open debounce window. */
	commitPending(): void {
		for (const recorder of this.recorders.values()) recorder.commit();
	}

	/**
	 * Put an engine back to `snapshot`. Returns false for a type this recorder
	 * doesn't own, so the caller can fall through to other restore paths.
	 */
	restore(type: ClipHistoryEntryType, snapshot: unknown): boolean {
		const recorder = this.recorders.get(type);
		if (!recorder) return false;
		recorder.apply(snapshot);
		return true;
	}

	/** Make a `change` to one engine that is not an edit, without a step for it. */
	carry(type: ClipHistoryEntryType, change: () => void): void {
		const recorder = this.recorders.get(type);
		if (recorder) recorder.carry(change);
		else change();
	}

	/** Re-baseline every engine, after a project load or an out-of-band write. */
	resyncAll(): void {
		for (const recorder of this.recorders.values()) recorder.startOver();
	}
}
