/**
 * Keyboard movement between timeline clips.
 *
 * The rules are pure functions over what is on the timeline, so Node can test
 * them. `readNavTracks` builds that picture from the page: every clip that
 * takes keyboard focus carries `data-clip-nav` with its track and times, in
 * the order the tracks are drawn, so a clip type joins by adding the
 * attributes.
 */

export interface NavClip {
	id: string;
	startTime: number;
	duration: number;
}

export interface NavTrack {
	id: string;
	clips: NavClip[];
}

export const CLIP_NAV_KEYS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"] as const;
export type ClipNavKey = (typeof CLIP_NAV_KEYS)[number];

export function isClipNavKey(key: string): key is ClipNavKey {
	return (CLIP_NAV_KEYS as readonly string[]).includes(key);
}

/**
 * Keys a timeline clip or trim handle keeps for itself while it holds the
 * focus and the focus came from the keyboard (`data-clip-keys`). The shortcut
 * service asks this before it matches a key.
 *
 * On a clip (`data-clip-keys="clip"`):
 *   arrows, Home, End     move between clips
 *   Ctrl/Cmd + arrows     the same, without changing the selection
 *   Alt + arrows          move the clip (Alt+Shift+Left/Right: by a second)
 *   Enter, Shift+Enter    select, add to the selection
 * Shift+arrows are not kept: they step the playhead by a second everywhere.
 *
 * On a trim handle (`data-clip-keys="handle"`):
 *   Left, Right           trim by a frame (with Shift: by a second)
 *   Escape                back to the clip
 *
 * On the playhead's slider (`"playhead"`), always:
 *   Left, Right           step by a frame (with Shift: by a second)
 *   Home, End             the start and the end of the timeline
 *
 * On a marker (`"marker"`):
 *   Left, Right, Home, End   move between markers
 *   Enter                    put the playhead on it
 *   F2, Delete, Backspace    rename it, remove it
 *
 * On a keyframe (`"keyframe"`):
 *   arrows, Home, End     move between keyframes and their rows
 *   Alt + Left/Right      move the keyframe by a frame (with Shift: by a second)
 *   Enter                 open it
 *   Delete, Backspace     delete it
 */
export type KeyOwner = "clip" | "caption" | "handle" | "playhead" | "marker" | "keyframe";
const KEY_OWNERS: readonly string[] = ["clip", "caption", "handle", "playhead", "marker", "keyframe"];

const ARROWS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);
const CLIP_NAV = new Set([...ARROWS, "Home", "End"]);

export function focusedClipOwnsKey(e: {
	key: string;
	target: EventTarget | null;
	altKey: boolean;
	ctrlKey: boolean;
	metaKey: boolean;
	shiftKey: boolean;
}): boolean {
	if (typeof Element === "undefined" || !(e.target instanceof Element)) return false;
	const owner = e.target.getAttribute("data-clip-keys");
	if (owner === null) return false;
	return ownsKey(KEY_OWNERS.includes(owner) ? (owner as KeyOwner) : "clip", e);
}

/** The rule behind `focusedClipOwnsKey`, without the DOM. */
export function ownsKey(
	owner: KeyOwner,
	e: { key: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
): boolean {
	const mod = e.ctrlKey || e.metaKey;
	const side = e.key === "ArrowLeft" || e.key === "ArrowRight";
	const remove = e.key === "Delete" || e.key === "Backspace";
	if (owner === "playhead") {
		if (e.altKey || mod) return false;
		return side || ((e.key === "Home" || e.key === "End") && !e.shiftKey);
	}
	if (owner === "marker") {
		if (e.altKey || mod || e.shiftKey) return false;
		return side || e.key === "Home" || e.key === "End" || e.key === "Enter" || e.key === "F2" || remove;
	}
	if (owner === "keyframe") {
		if (mod) return false;
		if (e.altKey) return side;
		return !e.shiftKey && (CLIP_NAV.has(e.key) || e.key === "Enter" || remove);
	}
	if (owner === "handle") {
		if (e.altKey || mod) return false;
		return e.key === "ArrowLeft" || e.key === "ArrowRight" || (e.key === "Escape" && !e.shiftKey);
	}
	// A caption is not one of the selected clips the Delete shortcut removes,
	// so a focused caption takes Delete itself (CaptionsLane).
	if (owner === "caption" && remove && !e.altKey && !mod && !e.shiftKey) return true;
	if (e.key === "Enter") return !e.altKey && !mod;
	if (e.altKey) {
		if (mod || !ARROWS.has(e.key)) return false;
		// Alt+Shift is "by a second", which only a move in time has.
		return !e.shiftKey || e.key === "ArrowLeft" || e.key === "ArrowRight";
	}
	return CLIP_NAV.has(e.key) && !e.shiftKey;
}

/** One frame, as the playhead's frame step has it (hooks/useKeyboardShortcuts.ts). */
export const FRAME_SECONDS = 1 / 30;

/** A time moved by a frame, or by a second with `bySecond`, never before zero. */
export function nudged(time: number, key: "ArrowLeft" | "ArrowRight", bySecond: boolean): number {
	const step = (bySecond ? 1 : FRAME_SECONDS) * (key === "ArrowLeft" ? -1 : 1);
	return Math.max(0, Math.round((time + step) * 1e6) / 1e6);
}

/**
 * A trim handle's new time for a key, held inside the clip the way a drag
 * holds it: the start no earlier than zero and at least a tenth of a second
 * before the end; the end at least a tenth after the start.
 */
export function trimmedEdge(
	edge: "left" | "right",
	startTime: number,
	duration: number,
	key: "ArrowLeft" | "ArrowRight",
	bySecond: boolean,
): number {
	const end = startTime + duration;
	if (edge === "left") return Math.min(nudged(startTime, key, bySecond), end - 0.1);
	return Math.max(nudged(end, key, bySecond), startTime + 0.1);
}

/**
 * The track a clip moves to with Alt+Up or Alt+Down: the nearest one in that
 * direction of the same type that is not locked, as a drag allows. Null when
 * there is none.
 */
export function trackToMoveTo<T extends { id: string; type: string; locked?: boolean }>(
	tracks: readonly T[],
	currentId: string,
	direction: -1 | 1,
): T | null {
	const at = tracks.findIndex((t) => t.id === currentId);
	if (at < 0) return null;
	for (let i = at + direction; i >= 0 && i < tracks.length; i += direction) {
		if (tracks[i].type === tracks[at].type && !tracks[i].locked) return tracks[i];
	}
	return null;
}

/** Fired on `window` when a keyboard trim ends, where a drag has its pointerup. */
export const TRIM_END_EVENT = "timeline-keyboard-trim-end";

const byStart = (a: NavClip, b: NavClip) => a.startTime - b.startTime || a.id.localeCompare(b.id);

/** How far `time` is from a clip: 0 inside it. */
function distance(clip: NavClip, time: number): number {
	if (time < clip.startTime) return clip.startTime - time;
	const end = clip.startTime + clip.duration;
	return time > end ? time - end : 0;
}

/** The clip on `track` nearest to `time`; the earlier one on a tie. */
function nearestOn(track: NavTrack, time: number): NavClip | null {
	let best: NavClip | null = null;
	for (const clip of [...track.clips].sort(byStart)) {
		if (!best || distance(clip, time) < distance(best, time)) best = clip;
	}
	return best;
}

/**
 * Where a key takes the focus from `currentId`. Left and Right walk the track
 * in time order; Up and Down go to the clip nearest in time on the next track
 * that has one; Home and End go to the track's first and last clip. Null when
 * there is nowhere to go, so the focus stays put.
 */
export function navTarget(tracks: NavTrack[], currentId: string, key: ClipNavKey): string | null {
	const rows = tracks.filter((t) => t.clips.length > 0);
	const row = rows.findIndex((t) => t.clips.some((c) => c.id === currentId));
	if (row < 0) return null;
	const clips = [...rows[row].clips].sort(byStart);
	const at = clips.findIndex((c) => c.id === currentId);
	const pick = (clip: NavClip | null | undefined) => (clip && clip.id !== currentId ? clip.id : null);
	switch (key) {
		case "ArrowLeft":
			return pick(clips[at - 1]);
		case "ArrowRight":
			return pick(clips[at + 1]);
		case "Home":
			return pick(clips[0]);
		case "End":
			return pick(clips[clips.length - 1]);
		case "ArrowUp":
			return row > 0 ? pick(nearestOn(rows[row - 1], clips[at].startTime)) : null;
		case "ArrowDown":
			return row < rows.length - 1 ? pick(nearestOn(rows[row + 1], clips[at].startTime)) : null;
	}
}

/**
 * The clip that takes the focus when the one that had it is gone (deleted,
 * undone, or given a new id): the nearest in time on the same track; else on
 * the row where that track was, which is the same track when a reload gave
 * every track and clip a new id; else the nearest on any track; else none.
 * `row` counts only tracks that have clips, as `readNavTracks` lists them.
 */
export function replacementClipId(
	tracks: NavTrack[],
	trackId: string | null,
	time: number,
	row?: number,
): string | null {
	const same = tracks.find((t) => t.id === trackId && t.clips.length > 0);
	if (same) return nearestOn(same, time)?.id ?? null;
	const rows = tracks.filter((t) => t.clips.length > 0);
	const known = trackId !== null && tracks.some((t) => t.id === trackId);
	// A track that is still there but empty has no row of its own to fall back on.
	if (!known && row !== undefined && rows[row]) return nearestOn(rows[row], time)?.id ?? null;
	let best: NavClip | null = null;
	for (const track of tracks) {
		const clip = nearestOn(track, time);
		if (clip && (!best || distance(clip, time) < distance(best, time))) best = clip;
	}
	return best?.id ?? null;
}

/**
 * The clip Tab lands on before any clip has had the focus: the one under the
 * playhead, on the topmost track that has one there; else the nearest to it.
 */
export function clipAtTime(tracks: NavTrack[], time: number): string | null {
	for (const track of tracks) {
		const under = [...track.clips].sort(byStart).find((c) => c.startTime <= time && time < c.startTime + c.duration);
		if (under) return under.id;
	}
	return replacementClipId(tracks, null, time);
}

/**
 * A time as it is read aloud and shown in a clip's name: 0:12, 1:02:03, and
 * tenths only when the time is not on a whole second (0:03.5).
 */
export function spokenTime(seconds: number): string {
	const tenths = Math.max(0, Math.round(seconds * 10));
	const whole = Math.floor(tenths / 10);
	const h = Math.floor(whole / 3600);
	const m = Math.floor((whole % 3600) / 60);
	const s = whole % 60;
	const two = (n: number) => String(n).padStart(2, "0");
	const clock = h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
	return tenths % 10 ? `${clock}.${tenths % 10}` : clock;
}

/**
 * A time as a field shows it for editing: 0:05, 1:02.5, 0:05.03. Hundredths,
 * so a clip at a frame boundary keeps its place when the field is not changed.
 */
export function timeFieldText(seconds: number): string {
	const hundredths = Math.max(0, Math.round(seconds * 100));
	const whole = Math.floor(hundredths / 100);
	const h = Math.floor(whole / 3600);
	const m = Math.floor((whole % 3600) / 60);
	const two = (n: number) => String(n).padStart(2, "0");
	const clock = h > 0 ? `${h}:${two(m)}:${two(whole % 60)}` : `${m}:${two(whole % 60)}`;
	const part = hundredths % 100;
	return part ? `${clock}.${two(part).replace(/0$/, "")}` : clock;
}

/**
 * The seconds a person typed into a time field: "65", "1:05", "1:05.5",
 * "1:02:03", with a comma or a point for the decimals. Null when it is not a
 * time (empty, letters, a negative, 75 seconds after a minute).
 */
export function parseTimeField(text: string): number | null {
	const parts = text.trim().replace(",", ".").split(":");
	if (parts.length === 0 || parts.length > 3) return null;
	if (!parts.every((part, i) => (i === parts.length - 1 ? /^\d+(\.\d+)?$|^\.\d+$/ : /^\d+$/).test(part))) return null;
	const numbers = parts.map(Number);
	// After a larger unit, minutes and seconds stay under 60.
	if (numbers.slice(1).some((n) => n >= 60)) return null;
	const seconds = numbers.reduce((total, n) => total * 60 + n, 0);
	return Number.isFinite(seconds) ? Math.round(seconds * 1e6) / 1e6 : null;
}

/** The attributes a focusable clip carries for {@link readNavTracks}. */
export function clipNavAttributes(trackId: string, startTime: number, duration: number) {
	return {
		"data-clip-nav": "",
		"data-nav-track": trackId,
		"data-nav-start": String(startTime),
		"data-nav-duration": String(duration),
	};
}

/** The focusable clips under `root`, grouped by track in the order the tracks are drawn. */
export function readNavTracks(root: ParentNode): NavTrack[] {
	const tracks: NavTrack[] = [];
	const byId = new Map<string, NavTrack>();
	for (const el of root.querySelectorAll<HTMLElement>("[data-clip-nav][data-timeline-clip]")) {
		const trackId = el.dataset.navTrack ?? "";
		let track = byId.get(trackId);
		if (!track) {
			track = { id: trackId, clips: [] };
			byId.set(trackId, track);
			tracks.push(track);
		}
		track.clips.push({
			id: el.dataset.timelineClip ?? "",
			startTime: Number(el.dataset.navStart) || 0,
			duration: Number(el.dataset.navDuration) || 0,
		});
	}
	return tracks;
}

/** The focusable clip element for an id, under `root`. */
export function clipElement(root: ParentNode, clipId: string): HTMLElement | null {
	for (const el of root.querySelectorAll<HTMLElement>("[data-clip-nav][data-timeline-clip]")) {
		if (el.dataset.timelineClip === clipId) return el;
	}
	return null;
}
