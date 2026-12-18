/**
 * The keyframe rows under an expanded track, and the heights the timeline lays
 * its tracks out with.
 *
 * A track has two heights. Its clip area is the one the user sizes (the lane's
 * resize handle, the Large/Small tracks buttons) and the one clips are drawn
 * in: `useTimelineStore.getTrackHeight`. Its row is the clip area plus, while
 * the track is expanded, one row per keyframed property. The header column and
 * the lanes are both stacked by row, so every lookup from a y to a track (a
 * clip dragged between tracks, the marquee, the total height) has to count
 * rows too; only the clip area is ever resized.
 *
 * Keyframe times are clip-relative: the renderers evaluate a clip at
 * `time - clip.startTime`, and the fades in `editor/clip-fades.ts` run from 0
 * to the clip's duration. A marker therefore sits at `startTime + time`.
 *
 * The edits the rows make (a marker's popover, the value and diamond in a
 * row's header) are here too, each returning a clip's whole new keyframe list
 * for one `updateClipKeyframes` call: one undo step per change. They keep
 * every id, so a fade's `kf-entry-*` / `kf-exit-*` keyframes stay fades.
 *
 * Pure, so `test/timeline-keyframe-rows.test.ts` can run it without React.
 */

import {
	KEYFRAME_TIME_EPSILON,
	animatableProperty,
} from "../keyframe-properties";

/** One keyframed property's row, in both the header column and the lane. */
export const KEYFRAME_ROW_HEIGHT = 24;

/** The shape of `Keyframe` from `@actioneditor/core` that the rows read. */
export interface RowKeyframe {
	readonly id: string;
	readonly time: number;
	readonly property: string;
	readonly easing: string;
}

/** What the rows need of a clip: where it is and its keyframes. */
export interface KeyframedClip<K extends RowKeyframe = RowKeyframe> {
	readonly id: string;
	readonly startTime: number;
	readonly duration: number;
	readonly keyframes?: readonly K[];
}

/** One keyframe placed on the timeline. */
export interface KeyframeMark<K extends RowKeyframe = RowKeyframe> {
	readonly keyframe: K;
	readonly clipId: string;
	readonly clipStart: number;
	readonly clipDuration: number;
	/** Timeline seconds: the clip's start plus the keyframe's clip time. */
	readonly time: number;
}

/** The easing between two neighbouring keyframes of one clip. */
export interface KeyframeCurve<K extends RowKeyframe = RowKeyframe> {
	readonly clipId: string;
	readonly from: number;
	readonly to: number;
	readonly easing: K["easing"];
}

/** A clip's extent on a row: where its keyframes for this property can move. */
export interface KeyframeSpan {
	readonly clipId: string;
	readonly start: number;
	readonly end: number;
}

export interface KeyframeRow<K extends RowKeyframe = RowKeyframe> {
	readonly property: string;
	readonly label: string;
	readonly color: string;
	/** Every clip's keyframes for this property, in timeline order. */
	readonly marks: readonly KeyframeMark<K>[];
	readonly curves: readonly KeyframeCurve<K>[];
	readonly spans: readonly KeyframeSpan[];
}

/**
 * A keyframe's identity on the timeline. Its id alone is not one: the fades in
 * `editor/clip-fades.ts` write `kf-entry-opacity-0` and the rest on every clip,
 * so two clips on a row can hold the same id.
 */
export function keyframeKey(clipId: string, keyframeId: string): string {
	return `${clipId}\u0000${keyframeId}`;
}

/**
 * One colour per keyframed property, as theme variables. They work as they are
 * in a style; a canvas resolves them with resolveColor (editor/theme-color.ts).
 */
const PROPERTY_COLORS: Record<string, string> = {
	"position.x": "var(--cyan-9)",
	"position.y": "var(--violet-9)",
	"scale.x": "var(--green-9)",
	"scale.y": "var(--green-11)",
	rotation: "var(--pink-9)",
	opacity: "var(--amber-9)",
	borderRadius: "var(--gray-10)",
};
const DEFAULT_COLOR = "var(--gray-9)";

/** Labels for keyframed properties the Inspector's list does not offer. */
const PROPERTY_LABELS: Record<string, string> = {
	borderRadius: "Border Radius",
	"anchor.x": "Anchor X",
	"anchor.y": "Anchor Y",
	"crop.x": "Crop X",
	"crop.y": "Crop Y",
	"crop.width": "Crop Width",
	"crop.height": "Crop Height",
	"rotate3d.x": "Rotate 3D X",
	"rotate3d.y": "Rotate 3D Y",
	"rotate3d.z": "Rotate 3D Z",
	perspective: "Perspective",
};

/** The Inspector's label for the property, so both places name it alike. */
export function keyframePropertyLabel(property: string): string {
	return (
		animatableProperty(property)?.label ?? PROPERTY_LABELS[property] ?? property
	);
}

export function keyframePropertyColor(property: string): string {
	return PROPERTY_COLORS[property] ?? DEFAULT_COLOR;
}

/**
 * One row per property keyframed on any of `clips`, each holding every clip's
 * keyframes for it at their timeline times, so two keyframed clips on a track
 * share rows instead of each drawing its own block. Rows are sorted by label;
 * curves join neighbouring keyframes of the same clip only, since a clip's
 * animation never runs into the next clip's.
 */
export function keyframeRows<K extends RowKeyframe>(
	clips: readonly KeyframedClip<K>[],
): KeyframeRow<K>[] {
	const byProperty = new Map<
		string,
		{
			marks: KeyframeMark<K>[];
			curves: KeyframeCurve<K>[];
			spans: KeyframeSpan[];
		}
	>();
	for (const clip of clips) {
		const perProperty = new Map<string, K[]>();
		for (const keyframe of clip.keyframes ?? []) {
			const list = perProperty.get(keyframe.property);
			if (list) list.push(keyframe);
			else perProperty.set(keyframe.property, [keyframe]);
		}
		for (const [property, list] of perProperty) {
			const sorted = [...list].sort((a, b) => a.time - b.time);
			const entry = byProperty.get(property) ?? {
				marks: [],
				curves: [],
				spans: [],
			};
			byProperty.set(property, entry);
			entry.spans.push({
				clipId: clip.id,
				start: clip.startTime,
				end: clip.startTime + clip.duration,
			});
			for (let i = 0; i < sorted.length; i++) {
				const keyframe = sorted[i];
				entry.marks.push({
					keyframe,
					clipId: clip.id,
					clipStart: clip.startTime,
					clipDuration: clip.duration,
					time: clip.startTime + keyframe.time,
				});
				const next = sorted[i + 1];
				if (next) {
					entry.curves.push({
						clipId: clip.id,
						from: clip.startTime + keyframe.time,
						to: clip.startTime + next.time,
						easing: keyframe.easing,
					});
				}
			}
		}
	}
	return Array.from(byProperty, ([property, entry]) => ({
		property,
		label: keyframePropertyLabel(property),
		color: keyframePropertyColor(property),
		marks: entry.marks.sort((a, b) => a.time - b.time),
		curves: entry.curves,
		spans: entry.spans,
	})).sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The rows a track's lane draws. A captions track is drawn by `CaptionsLane`,
 * which has no keyframe rows, so it never gets any: a header that grew for
 * them would sit out of line with its lane.
 */
export function trackKeyframeRows<K extends RowKeyframe>(track: {
	readonly type: string;
	readonly clips: readonly KeyframedClip<K>[];
}): KeyframeRow<K>[] {
	if (track.type === "captions") return [];
	return keyframeRows(track.clips);
}

/** How many keyframes the rows hold: the count on the header's badge. */
export function keyframeRowsCount(rows: readonly KeyframeRow[]): number {
	return rows.reduce((sum, row) => sum + row.marks.length, 0);
}

/** A track's full height: its clip area plus its rows when expanded. */
export function trackRowHeight(
	clipHeight: number,
	expanded: boolean,
	rowCount: number,
): number {
	return clipHeight + (expanded ? rowCount * KEYFRAME_ROW_HEIGHT : 0);
}

export interface TrackRowLayout {
	readonly trackId: string;
	/** Distance from the top of the first track. */
	readonly top: number;
	/** Where clips are drawn, from `top`. */
	readonly clipHeight: number;
	/** The expanded keyframe rows under the clip area; 0 when collapsed. */
	readonly keyframeHeight: number;
	/** `clipHeight + keyframeHeight`. */
	readonly height: number;
}

/** Stack tracks top to bottom, in the order both timeline columns draw them. */
export function layoutTrackRows(
	tracks: readonly {
		readonly id: string;
		readonly clipHeight: number;
		readonly expanded: boolean;
		readonly rowCount: number;
	}[],
): { rows: TrackRowLayout[]; total: number } {
	const rows: TrackRowLayout[] = [];
	let top = 0;
	for (const track of tracks) {
		const height = trackRowHeight(track.clipHeight, track.expanded, track.rowCount);
		rows.push({
			trackId: track.id,
			top,
			clipHeight: track.clipHeight,
			keyframeHeight: height - track.clipHeight,
			height,
		});
		top += height;
	}
	return { rows, total: top };
}

/** The track whose row contains `y`, or undefined above or below them all. */
export function trackRowAt(
	rows: readonly TrackRowLayout[],
	y: number,
): TrackRowLayout | undefined {
	return rows.find((row) => y >= row.top && y < row.top + row.height);
}

/**
 * The tracks whose clip area a marquee from `y1` to `y2` crosses. Only the clip
 * area counts: the keyframe rows under it hold no clips to select.
 */
export function trackClipAreasBetween(
	rows: readonly TrackRowLayout[],
	y1: number,
	y2: number,
): TrackRowLayout[] {
	const minY = Math.min(y1, y2);
	const maxY = Math.max(y1, y2);
	return rows.filter((row) => minY < row.top + row.clipHeight && maxY > row.top);
}

/** A keyframe dragged by `deltaSeconds`, kept inside its own clip. */
export function movedKeyframeTime(
	time: number,
	deltaSeconds: number,
	clipDuration: number,
): number {
	return Math.max(0, Math.min(clipDuration, time + deltaSeconds));
}

/**
 * The clip under timeline second `time`. A clip that starts there wins over one
 * that ends there, as in the render; the last clip's own end still counts, so
 * a fade's final keyframe, at the clip's end, has a clip to read.
 */
export function clipAtTime<C extends { readonly startTime: number; readonly duration: number }>(
	clips: readonly C[],
	time: number,
): C | undefined {
	const inside = clips.find(
		(clip) => time >= clip.startTime && time < clip.startTime + clip.duration,
	);
	if (inside) return inside;
	return clips.find(
		(clip) =>
			Math.abs(clip.startTime + clip.duration - time) < KEYFRAME_TIME_EPSILON,
	);
}

/** The keyframe of `property` nearest clip time `time`, if one is that close. */
export function keyframeAtTime<K extends RowKeyframe>(
	keyframes: readonly K[] | undefined,
	property: string,
	time: number,
	epsilon = KEYFRAME_TIME_EPSILON,
): K | undefined {
	let best: K | undefined;
	for (const keyframe of keyframes ?? []) {
		if (keyframe.property !== property) continue;
		const distance = Math.abs(keyframe.time - time);
		if (distance >= epsilon) continue;
		if (!best || distance < Math.abs(best.time - time)) best = keyframe;
	}
	return best;
}

/** A keyframe as the edits below see it: its id, time, property and value. */
export interface EditableKeyframe extends RowKeyframe {
	readonly value: unknown;
}

/** `keyframes` with one keyframe's value changed; every id is kept. */
export function withKeyframeValue<K extends EditableKeyframe>(
	keyframes: readonly K[],
	keyframeId: string,
	value: number,
): K[] {
	return keyframes.map((kf) => (kf.id === keyframeId ? { ...kf, value } : kf));
}

/** `keyframes` with one keyframe's easing changed. */
export function withKeyframeEasing<K extends EditableKeyframe>(
	keyframes: readonly K[],
	keyframeId: string,
	easing: K["easing"],
): K[] {
	return keyframes.map((kf) => (kf.id === keyframeId ? { ...kf, easing } : kf));
}

/** `keyframes` with one keyframe moved to clip time `time`. */
export function withKeyframeTime<K extends EditableKeyframe>(
	keyframes: readonly K[],
	keyframeId: string,
	time: number,
): K[] {
	return keyframes.map((kf) => (kf.id === keyframeId ? { ...kf, time } : kf));
}

export function withoutKeyframe<K extends EditableKeyframe>(
	keyframes: readonly K[],
	keyframeId: string,
): K[] {
	return keyframes.filter((kf) => kf.id !== keyframeId);
}

/** `keyframes` plus `added`, in time order. */
export function withKeyframeAdded<K extends EditableKeyframe>(
	keyframes: readonly K[],
	added: K,
): K[] {
	return [...keyframes, added].sort((a, b) => a.time - b.time);
}

/**
 * A row's header field changed to `value` at clip time `time`: the keyframe
 * there takes it, or, with none there, a new one is added (`create`), as the
 * editors this follows do.
 */
export function setValueAtTime<K extends EditableKeyframe>(
	keyframes: readonly K[],
	property: string,
	time: number,
	value: number,
	create: (value: number) => K,
): K[] {
	const existing = keyframeAtTime(keyframes, property, time);
	if (existing) return withKeyframeValue(keyframes, existing.id, value);
	return withKeyframeAdded(keyframes, create(value));
}

/**
 * A row's header diamond pressed at clip time `time`: it removes the keyframe
 * there, or adds one holding `value`, the value the clip has there now.
 */
export function toggleKeyframeAtTime<K extends EditableKeyframe>(
	keyframes: readonly K[],
	property: string,
	time: number,
	value: number,
	create: (value: number) => K,
): K[] {
	const existing = keyframeAtTime(keyframes, property, time);
	if (existing) return withoutKeyframe(keyframes, existing.id);
	return withKeyframeAdded(keyframes, create(value));
}

export interface PopoverPlacement {
	readonly left: number;
	readonly top: number;
	readonly side: "below" | "above";
}

/**
 * Where a popover of `size` goes next to `anchor` (both in viewport pixels):
 * below it when it fits, above when there is more room there, and always
 * inside the viewport by `margin`, sliding along it at the edges.
 */
export function placePopover(
	anchor: {
		readonly left: number;
		readonly top: number;
		readonly width: number;
		readonly height: number;
	},
	size: { readonly width: number; readonly height: number },
	viewport: { readonly width: number; readonly height: number },
	margin = 8,
	gap = 6,
): PopoverPlacement {
	const below = anchor.top + anchor.height + gap;
	const roomBelow = viewport.height - margin - below;
	const roomAbove = anchor.top - gap - margin;
	const side =
		roomBelow >= size.height || roomBelow >= roomAbove ? "below" : "above";
	const rawTop = side === "below" ? below : anchor.top - gap - size.height;
	const rawLeft = anchor.left + anchor.width / 2 - size.width / 2;
	const clamp = (value: number, max: number) =>
		Math.max(margin, Math.min(Math.max(margin, max), value));
	return {
		left: clamp(rawLeft, viewport.width - margin - size.width),
		top: clamp(rawTop, viewport.height - margin - size.height),
		side,
	};
}
