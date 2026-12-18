/**
 * The layout of an editor_add_media batch (`items[]`), worked out before any
 * file is fetched: which values each item takes, where it starts, and which
 * lane it sits in. Pure, so the rules are tested without a browser.
 */

export const ADD_MEDIA_MAX_ITEMS = 60;

export type AddMediaKind = "image" | "video" | "audio";

export interface AddMediaPlanItem {
	index: number;
	kind: AddMediaKind;
	src: string;
	start: number;
	duration: number;
	/**
	 * Which track of its kind the item goes on when it names none: 0 is the
	 * first, and a later lane is used only when the item would overlap what the
	 * batch already put on the earlier ones.
	 */
	lane: number;
	/** Per-item args laid over the call's own, ready for the single-add path. */
	args: Record<string, unknown>;
}

export interface AddMediaPlan {
	items: AddMediaPlanItem[];
	/** Items refused before any fetch, with the reason. */
	failed: Array<{ index: number; src: string | null; error: string }>;
}

const ITEM_KEYS = [
	"kind",
	"start",
	"duration",
	"trimStart",
	"fadeIn",
	"fadeOut",
	"trackId",
	"x",
	"y",
	"scale",
	"opacity",
	"fit",
	"name",
] as const;

/**
 * Lay out a batch: each item takes the call's top-level values where it names
 * none of its own, and an item without `start` follows the previous item of
 * the same kind (or on the same named track), so a slideshow is a list of srcs.
 * `url` is accepted for `src`: argument repair only reaches top-level keys.
 */
export function planAddMediaBatch(args: Record<string, unknown>): AddMediaPlan {
	const raw = Array.isArray(args.items) ? args.items : [];
	if (raw.length > ADD_MEDIA_MAX_ITEMS)
		throw new Error(
			`items takes at most ${ADD_MEDIA_MAX_ITEMS} entries per call (got ${raw.length}); send the rest in another call.`,
		);
	const plan: AddMediaPlan = { items: [], failed: [] };
	// Where the next item without a start goes, per named track or per kind.
	const cursor = new Map<string, number>();
	// What the batch has placed so far on each auto lane of each kind.
	const lanes = new Map<string, Array<Array<[number, number]>>>();
	const baseStart =
		typeof args.start === "number" && Number.isFinite(args.start)
			? Math.max(0, args.start)
			: 0;

	raw.forEach((entry, index) => {
		const item = (
			typeof entry === "string" ? { src: entry } : entry
		) as Record<string, unknown> | null;
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			plan.failed.push({ index, src: null, error: "each item must be an object with src" });
			return;
		}
		const src =
			typeof item.src === "string" && item.src.trim()
				? item.src.trim()
				: typeof item.url === "string" && item.url.trim()
					? item.url.trim()
					: "";
		if (!src) {
			plan.failed.push({ index, src: null, error: "src is required" });
			return;
		}
		const merged: Record<string, unknown> = { ...args };
		delete merged.items;
		delete merged.src;
		for (const key of ITEM_KEYS) {
			if (item[key] !== undefined && item[key] !== null) merged[key] = item[key];
		}
		const kind = merged.kind as AddMediaKind;
		if (kind !== "image" && kind !== "video" && kind !== "audio") {
			plan.failed.push({ index, src, error: "kind must be image|video|audio" });
			return;
		}
		const duration =
			typeof merged.duration === "number" &&
			Number.isFinite(merged.duration) &&
			merged.duration > 0
				? merged.duration
				: kind === "audio"
					? 10
					: 5;
		const named = typeof merged.trackId === "string" && !!merged.trackId;
		const laneKey = named ? `track:${merged.trackId}` : `kind:${kind}`;
		const own =
			typeof item.start === "number" && Number.isFinite(item.start)
				? Math.max(0, item.start)
				: undefined;
		const start = own ?? cursor.get(laneKey) ?? baseStart;
		cursor.set(laneKey, start + duration);
		let lane = 0;
		if (!named) {
			const used = lanes.get(kind) ?? [];
			lanes.set(kind, used);
			const end = start + duration;
			const free = (spans: Array<[number, number]>) =>
				spans.every(([a, b]) => end <= a + 1e-6 || start >= b - 1e-6);
			lane = used.findIndex(free);
			if (lane < 0) {
				lane = used.length;
				used.push([]);
			}
			used[lane].push([start, end]);
		}
		merged.src = src;
		merged.start = start;
		merged.duration = duration;
		plan.items.push({ index, kind, src, start, duration, lane, args: merged });
	});
	return plan;
}
