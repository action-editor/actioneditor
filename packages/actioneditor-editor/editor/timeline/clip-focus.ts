/**
 * Which timeline clip the Tab key lands on, and whether the focus came from
 * the keyboard.
 *
 * The timeline is one tab stop: exactly one clip has `tabIndex=0` (the rover)
 * and the arrow keys move the focus from there. Until a clip has had the
 * focus, the rover is the clip under the playhead; after that it is the last
 * clip that had it. `useClipRover` keeps the rover on a clip that still
 * exists, and puts the focus back on a neighbour when the focused clip goes
 * away (deleted, undone, or given a new id by a reload).
 *
 * A clip clicked with the mouse takes the focus too, but the arrow keys keep
 * stepping the playhead there, as they always have: clip navigation is on only
 * while the focus arrived by keyboard (`data-clip-keys` on the clip, which the
 * shortcut service reads).
 */
import { useEffect } from "react";
import { create } from "zustand";
import { clipAtTime, clipElement, type NavTrack, readNavTracks, replacementClipId } from "./clip-nav";

interface ClipFocusState {
	roverId: string | null;
	/** Where the rover was, to find its neighbour when it goes away. `row` counts tracks that have clips. */
	last: { trackId: string; row: number; time: number } | null;
	/** A clip has had the focus, so the rover no longer follows the playhead. */
	claimed: boolean;
	/** A clip has the focus. Stays true when that clip is removed while focused. */
	focused: boolean;
	setFocused: (focused: boolean) => void;
}

export const useClipFocus = create<ClipFocusState>((set) => ({
	roverId: null,
	last: null,
	claimed: false,
	focused: false,
	setFocused: (focused) => set({ focused }),
}));

function place(tracks: NavTrack[], clipId: string): ClipFocusState["last"] {
	const row = tracks.findIndex((t) => t.clips.some((c) => c.id === clipId));
	const clip = tracks[row]?.clips.find((c) => c.id === clipId);
	return clip ? { trackId: tracks[row].id, row, time: clip.startTime } : null;
}

/** A clip took the focus: it is the Tab stop from now on. */
export function claimRover(root: ParentNode | null, clipId: string): void {
	const last = root ? place(readNavTracks(root), clipId) : null;
	useClipFocus.setState((s) => ({ roverId: clipId, last: last ?? s.last, claimed: true, focused: true }));
}

let lastInput: "keyboard" | "pointer" = "keyboard";
let watching = false;

/** Whether the last thing the person did was press a key (not click or tap). */
export function lastInputWasKeyboard(): boolean {
	if (!watching && typeof document !== "undefined") {
		watching = true;
		document.addEventListener("pointerdown", () => (lastInput = "pointer"), true);
		document.addEventListener("keydown", () => (lastInput = "keyboard"), true);
	}
	return lastInput === "keyboard";
}

/** Focus a clip by id; false when it is not on the page. */
export function focusClip(root: ParentNode | null | undefined, clipId: string | null): boolean {
	const el = root && clipId ? clipElement(root, clipId) : null;
	if (!el) return false;
	el.focus();
	return true;
}

/** How long the playhead must rest before the Tab stop moves to the clip under it. */
const PLAYHEAD_REST_MS = 150;

/**
 * Call once in the timeline. After every render it checks that the rover is
 * still on the page; when it is not, the rover moves to the nearest clip, and
 * the focus follows if a clip had it.
 */
export function useClipRover(rootRef: React.RefObject<HTMLElement | null>, playhead: number): void {
	// Start the input watch before the first focus, so a click is seen as one.
	useEffect(() => {
		lastInputWasKeyboard();
	}, []);

	useEffect(() => {
		const root = rootRef.current;
		if (!root) return;
		const { roverId, last, focused, setFocused } = useClipFocus.getState();
		const rover = roverId ? clipElement(root, roverId) : null;
		if (rover) {
			// Still here, but drawn afresh (moved to another track): the browser
			// dropped the focus on <body>, so give it back.
			if (focused && (document.activeElement === document.body || !document.activeElement)) rover.focus();
			return;
		}
		const tracks = readNavTracks(root);
		const nextId = last
			? replacementClipId(tracks, last.trackId, last.time, last.row)
			: clipAtTime(tracks, playhead);
		if (!nextId) {
			if (roverId) useClipFocus.setState({ roverId: null });
			if (focused) setFocused(false);
			return;
		}
		useClipFocus.setState({ roverId: nextId, last: last ? place(tracks, nextId) : null });
		// The focused clip was removed: the browser dropped the focus on <body>.
		if (focused && (document.activeElement === document.body || !document.activeElement)) {
			if (!focusClip(root, nextId)) setFocused(false);
		}
	});

	// Before any clip has had the focus, Tab lands on the clip under the
	// playhead. Looked up once the playhead rests, so playback costs nothing.
	useEffect(() => {
		if (useClipFocus.getState().claimed) return;
		const timer = setTimeout(() => {
			const root = rootRef.current;
			if (!root || useClipFocus.getState().claimed) return;
			const id = clipAtTime(readNavTracks(root), playhead);
			if (id && id !== useClipFocus.getState().roverId) useClipFocus.setState({ roverId: id });
		}, PLAYHEAD_REST_MS);
		return () => clearTimeout(timer);
	}, [playhead, rootRef]);
}
