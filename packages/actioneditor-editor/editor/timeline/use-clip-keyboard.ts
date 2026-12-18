/**
 * What makes a timeline clip usable by keyboard and screen reader, for every
 * clip type: a role, a spoken name, a
 * selected state, a place in the one Tab stop, the arrow keys between clips,
 * Enter to select, Alt+arrows to move the clip, its two trim handles as
 * sliders, and Shift+F10 or the Menu key to open its menu.
 *
 * Spread `clipProps` first on the clip's root element and add `focusClass` to
 * its classes; spread `handleProps(edge)` on each trim handle and add
 * `handleClass`.
 *
 * Keyboard edits go through the same `onMove` / `onTrim` the pointer uses, so
 * both paths agree. They do not snap: a one-frame nudge inside the snap
 * distance would never leave the snap point.
 */
import { useTranslations } from "use-intl";
import { useState } from "react";
import { mergeProps, useKeyboard } from "react-aria";
import { announceEdit, announceEditSoon } from "./announce";
import { claimRover, focusClip, lastInputWasKeyboard, useClipFocus } from "./clip-focus";
import { useTimelineReadOnly } from "./read-only";
import {
	clipElement,
	clipNavAttributes,
	isClipNavKey,
	navTarget,
	nudged,
	readNavTracks,
	spokenTime,
	TRIM_END_EVENT,
	trimmedEdge,
} from "./clip-nav";

export type ClipKind = "video" | "audio" | "image" | "text" | "graphic" | "scene3d" | "caption";
type Edge = "left" | "right";

const FOCUS_RING = "outline-2 outline-offset-1 outline-text-primary z-20";
/** A focused handle shows itself, as a hovered one does, with its own ring. */
const HANDLE_CLASS =
	"focus-visible:opacity-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-text-primary focus-visible:bg-text-primary/30";

interface ClipKeyboardOptions {
	clipId: string;
	trackId: string;
	startTime: number;
	duration: number;
	kind: ClipKind;
	/** What the clip is called on the timeline: a file name, the title's words, a shape's type. */
	name: string;
	isSelected: boolean;
	locked?: boolean;
	onSelect: (clipId: string, addToSelection: boolean) => void;
	/** Move the clip in time (Alt+Left/Right). */
	onMove?: (newStartTime: number) => void;
	/**
	 * Move the clip a track up (-1) or down (1) (Alt+Up/Down). Returns the name
	 * of the track it went to, or null when there is none to take it.
	 */
	onMoveTrack?: (direction: -1 | 1) => string | null;
	/** Trim an edge to a time; the same call a handle drag makes. */
	onTrim?: (edge: Edge, newTime: number) => void;
}

const isSideArrow = (key: string): key is "ArrowLeft" | "ArrowRight" => key === "ArrowLeft" || key === "ArrowRight";

function endKeyboardTrim(): void {
	window.dispatchEvent(new Event(TRIM_END_EVENT));
}

export function useClipKeyboard(options: ClipKeyboardOptions): {
	clipProps: React.HTMLAttributes<HTMLDivElement>;
	focusClass: string;
	handleProps: (edge: Edge) => React.HTMLAttributes<HTMLDivElement>;
	handleClass: string;
} {
	const { clipId, trackId, startTime, duration, kind, name, isSelected, locked, onSelect, onMove, onMoveTrack, onTrim } =
		options;
	const ta = useTranslations("timeline.a11y");
	// A read-only timeline is walked and read, never changed.
	const readOnly = useTimelineReadOnly((s) => s.readOnly);
	const isRover = useClipFocus((s) => s.roverId === clipId);
	// True while this clip has the focus and it arrived by keyboard. After a
	// click the arrows keep stepping the playhead, so the clip claims no keys.
	const [keyboardFocused, setKeyboardFocused] = useState(false);
	// A trim handle of this clip has the focus.
	const [handleFocused, setHandleFocused] = useState(false);

	const { keyboardProps } = useKeyboard({
		onKeyDown: (e) => {
			const mod = e.ctrlKey || e.metaKey;
			// Shift+F10 or the Menu key opens the clip's menu (Move to time…, Move
			// to track and the rest), where a right click would. Browsers do this
			// themselves on Windows and Linux, and not at all on a Mac.
			if (e.target === e.currentTarget && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) && !mod && !e.altKey) {
				e.preventDefault();
				if (readOnly) return;
				const at = (e.currentTarget as HTMLElement).getBoundingClientRect();
				e.currentTarget.dispatchEvent(
					new MouseEvent("contextmenu", {
						bubbles: true,
						cancelable: true,
						clientX: at.left + Math.min(24, at.width / 2),
						clientY: at.top + at.height / 2,
						button: 2,
					}),
				);
				return;
			}
			if (!keyboardFocused || e.target !== e.currentTarget) {
				e.continuePropagation();
				return;
			}
			const root = (e.currentTarget as HTMLElement).closest("[data-timeline-tracks]");

			// Alt+arrows move the clip.
			if (e.altKey && !mod && (isSideArrow(e.key) || ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey))) {
				e.preventDefault();
				if (readOnly) {
					announceEdit(ta("readOnly"));
				} else if (locked) {
					announceEdit(ta("trackLocked", { name }));
				} else if (isSideArrow(e.key)) {
					if (!onMove) return;
					onMove(nudged(startTime, e.key, e.shiftKey));
					// Read where it ended up: the store may have placed it elsewhere.
					announceEditSoon(() => {
						const el = root ? clipElement(root, clipId) : null;
						return el ? ta("moved", { name, time: spokenTime(Number(el.dataset.navStart) || 0) }) : null;
					});
				} else {
					const track = onMoveTrack?.(e.key === "ArrowUp" ? -1 : 1) ?? null;
					announceEdit(track ? ta("movedToTrack", { name, track }) : ta("noTrackToMoveTo", { name }));
				}
				return;
			}
			if (e.altKey) {
				e.continuePropagation();
				return;
			}

			// Arrows, Home and End move between clips, and the selection follows.
			// With Ctrl or Cmd the focus moves alone, to build a selection.
			if (isClipNavKey(e.key) && !e.shiftKey && root) {
				e.preventDefault();
				const target = navTarget(readNavTracks(root), clipId, e.key);
				if (focusClip(root, target) && target && !mod && !readOnly) onSelect(target, false);
				return;
			}
			if (e.key === "Enter" && !mod) {
				e.preventDefault();
				if (readOnly) return;
				onSelect(clipId, e.shiftKey);
				announceEdit(ta(e.shiftKey ? "addedToSelection" : "selected", { name }));
				return;
			}
			e.continuePropagation();
		},
	});

	const clipProps = mergeProps(keyboardProps, {
		role: "gridcell",
		tabIndex: isRover ? 0 : -1,
		"aria-selected": isSelected,
		"aria-label": ta(locked ? "clipLabelLocked" : "clipLabel", {
			kind: ta(`kinds.${kind}`),
			name,
			start: spokenTime(startTime),
			end: spokenTime(startTime + duration),
		}),
		...clipNavAttributes(trackId, startTime, duration),
		"data-clip-keys": keyboardFocused ? (kind === "caption" ? "caption" : "clip") : undefined,
		onFocus: (e: React.FocusEvent<HTMLDivElement>) => {
			if (e.target !== e.currentTarget) return;
			const byKeyboard = lastInputWasKeyboard();
			claimRover(e.currentTarget.closest("[data-timeline-tracks]"), clipId);
			setKeyboardFocused(byKeyboard);
			// A click must not scroll the timeline under the pointer.
			if (byKeyboard) e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
		},
		onBlur: (e: React.FocusEvent<HTMLDivElement>) => {
			if (e.target !== e.currentTarget) return;
			useClipFocus.getState().setFocused(false);
			setKeyboardFocused(false);
		},
	}) as React.HTMLAttributes<HTMLDivElement>;

	const end = startTime + duration;
	const handleProps = (edge: Edge): React.HTMLAttributes<HTMLDivElement> => {
		if (!onTrim || locked || readOnly) return {};
		const value = edge === "left" ? startTime : end;
		return {
			role: "slider",
			// Tab reaches the handles from their own clip, and only then: the
			// timeline stays one Tab stop.
			tabIndex: keyboardFocused || handleFocused ? 0 : -1,
			"aria-label": ta(edge === "left" ? "handleStart" : "handleEnd", { name }),
			"aria-orientation": "horizontal",
			"aria-valuenow": Math.round(value * 100) / 100,
			"aria-valuetext": spokenTime(value),
			"aria-valuemin": edge === "left" ? 0 : Math.round((startTime + 0.1) * 100) / 100,
			// The end has no fixed limit a handle can know (it depends on the source); a day stands in for "none".
			"aria-valuemax": edge === "left" ? Math.round((end - 0.1) * 100) / 100 : 86400,
			...({ "data-clip-keys": "handle", "data-trim-handle": edge } as object),
			onFocus: () => setHandleFocused(true),
			onBlur: () => {
				setHandleFocused(false);
				endKeyboardTrim();
			},
			onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => {
				if (e.altKey || e.ctrlKey || e.metaKey) return;
				if (e.key === "Escape") {
					e.preventDefault();
					e.stopPropagation();
					e.currentTarget.closest<HTMLElement>("[data-timeline-clip]")?.focus();
					return;
				}
				if (!isSideArrow(e.key)) return;
				e.preventDefault();
				e.stopPropagation();
				onTrim(edge, trimmedEdge(edge, startTime, duration, e.key, e.shiftKey));
				const handle = e.currentTarget;
				announceEditSoon(() =>
					ta(edge === "left" ? "trimmedStart" : "trimmedEnd", { time: handle.getAttribute("aria-valuetext") ?? "" }),
				);
			},
			// A held key is one trim, and one undo step, as a drag is.
			onKeyUp: (e: React.KeyboardEvent<HTMLDivElement>) => {
				if (isSideArrow(e.key)) endKeyboardTrim();
			},
		};
	};

	return {
		clipProps,
		// The grid and row around a track's clips take no pointer events, and
		// that is inherited: each clip takes them back, or it cannot be clicked.
		focusClass: `pointer-events-auto ${keyboardFocused ? FOCUS_RING : "outline-none"}`,
		handleProps,
		handleClass: HANDLE_CLASS,
	};
}
