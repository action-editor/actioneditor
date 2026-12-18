/**
 * Whether the mounted timeline is read-only (`<Timeline readOnly>`, the
 * shared preview page). The pointer is kept off it with `pointer-events-none`;
 * the keyboard is kept off its edits by asking this:
 * clips, markers and keyframes can still be
 * reached and read, and the playhead moved, but nothing is selected, moved,
 * trimmed, renamed or deleted.
 */
import { create } from "zustand";

export const useTimelineReadOnly = create<{ readOnly: boolean }>(() => ({ readOnly: false }));

export function setTimelineReadOnly(readOnly: boolean): void {
	useTimelineReadOnly.setState({ readOnly });
}

export function isTimelineReadOnly(): boolean {
	return useTimelineReadOnly.getState().readOnly;
}
