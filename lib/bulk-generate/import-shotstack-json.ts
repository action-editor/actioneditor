import { sizeKeyFromPixels } from "./row-templates";

/** A pasted ShotStack edit, ready to become a template in a Generate group. */
export type ShotstackPaste =
	| {
			ok: true;
			edit: Record<string, unknown>;
			/** Template name the JSON carries (ShotStack's template API wraps it), if any. */
			name: string | null;
			/** Generate size slot (`16:9`, `9:16`, …) the edit's output fills. */
			sizeKey: string;
			tracks: number;
			clips: number;
	  }
	| { ok: false; error: "empty" | "invalid" | "noTracks"; message?: string };

function isRecord(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

function hasTracks(v: unknown): v is Record<string, unknown> & { timeline: { tracks: unknown[] } } {
	return isRecord(v) && isRecord(v.timeline) && Array.isArray(v.timeline.tracks);
}

/**
 * Read text pasted as ShotStack JSON. Takes an edit (`{ timeline, output, merge }`)
 * as the ShotStack JSON window exports it, or one wrapped the way ShotStack's
 * own APIs return it: `{ template }`, `{ name, template }`, `{ edit }` or
 * `{ response: { data: { template } } }`.
 */
export function parseShotstackPaste(text: string): ShotstackPaste {
	const trimmed = text.trim();
	if (!trimmed) return { ok: false, error: "empty" };
	let raw: unknown;
	try {
		raw = JSON.parse(trimmed);
	} catch (err) {
		return { ok: false, error: "invalid", message: err instanceof Error ? err.message : undefined };
	}
	let name: string | null = null;
	let edit: unknown = raw;
	if (!hasTracks(edit) && isRecord(raw)) {
		const data = isRecord(raw.response) && isRecord(raw.response.data) ? raw.response.data : null;
		const holder = data ?? raw;
		for (const key of ["template", "edit"]) {
			if (hasTracks(holder[key])) {
				edit = holder[key];
				if (typeof holder.name === "string" && holder.name.trim()) name = holder.name.trim();
				break;
			}
		}
	}
	if (!hasTracks(edit)) return { ok: false, error: "noTracks" };
	const tracks = edit.timeline.tracks;
	const clips = tracks.reduce<number>(
		(sum, t) => sum + (isRecord(t) && Array.isArray(t.clips) ? t.clips.length : 0),
		0,
	);
	return { ok: true, edit, name, sizeKey: shotstackSizeKey(edit), tracks: tracks.length, clips };
}

/**
 * The size slot an edit's output fills: its pixel `size` when given, else its
 * `aspectRatio`, else ShotStack's default 16:9.
 */
export function shotstackSizeKey(edit: Record<string, unknown>): string {
	const output = isRecord(edit.output) ? edit.output : {};
	const size = isRecord(output.size) ? output.size : null;
	const w = Number(size?.width);
	const h = Number(size?.height);
	if (w > 0 && h > 0) return sizeKeyFromPixels(w, h);
	const aspect = typeof output.aspectRatio === "string" ? output.aspectRatio.trim() : "";
	const m = /^(\d+):(\d+)$/.exec(aspect);
	if (m && Number(m[1]) > 0 && Number(m[2]) > 0) return sizeKeyFromPixels(Number(m[1]) * 120, Number(m[2]) * 120);
	return "16:9";
}
