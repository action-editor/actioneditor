/**
 * ShotStack's smart clip timing, as a template writes it: `start: "auto"`
 * (right after the clip before it on its track), `length: "auto"` (the
 * asset's own duration) and `length: "end"` (to the end of the video).
 *
 * The editor import shows each as a number and keeps the word
 * (lib/template/converter.ts), and the save writes the word back while the
 * clip still has the time the import gave it. Code that lays templates end to
 * end (lib/bulk-generate/combine.ts) places their clips with numbers first:
 * there, "after the clip before it" and "to the end" would mean another video.
 */

type TimedClip = { start?: unknown; length?: unknown; asset?: unknown };
type TimedTracks = ReadonlyArray<{ clips?: ReadonlyArray<TimedClip> }>;

export interface SmartClipTiming {
	start?: "auto";
	length?: "auto" | "end";
	/** The start and length the import gave the clip. */
	at: number;
	len: number;
}

export interface ResolvedClipTiming {
	start: number;
	length: number;
	/** The words the clip was written with, when it used any. */
	smart?: Pick<SmartClipTiming, "start" | "length">;
}

/** The full-canvas background sentinel spans an hour; it is not content. */
const SENTINEL_SEC = 3600;

function seconds(val: unknown, fallback: number): number {
	if (typeof val === "number" && Number.isFinite(val)) return val;
	if (typeof val === "string") {
		const n = Number.parseFloat(val);
		return Number.isFinite(n) ? n : fallback;
	}
	return fallback;
}

/** A seconds estimate for speech ShotStack would time itself (`"auto"`). */
function speechSecondsEstimate(text: unknown): number {
	const words = typeof text === "string" ? text.trim().split(/\s+/).filter(Boolean).length : 0;
	return words > 0 ? Math.max(1, Math.round((words / 2.5 + 0.4) * 10) / 10) : 5;
}

/**
 * Every clip's start and length in seconds, `"auto"` and `"end"` resolved the
 * way ShotStack resolves them, by track and clip index. `"end"` reaches the
 * end of the longest clip that is not itself `"end"` (the background sentinel
 * aside). `"auto"` speech is estimated from its words; `"auto"` media has no
 * known duration here and keeps the 5 seconds a missing length gets.
 */
export function resolveClipTimings(tracks: TimedTracks): ResolvedClipTiming[][] {
	const autoLength = (raw: unknown) => {
		const asset = raw && typeof raw === "object" ? (raw as { type?: unknown; text?: unknown }) : undefined;
		return String(asset?.type ?? "").toLowerCase() === "text-to-speech" ? speechSecondsEstimate(asset?.text) : 5;
	};
	const lay = (endLength: (start: number) => number): ResolvedClipTiming[][] =>
		tracks.map((t) => {
			let prevEnd = 0;
			return (t.clips ?? []).map((c) => {
				const smart: Pick<SmartClipTiming, "start" | "length"> = {};
				let start: number;
				if (c.start === "auto") {
					smart.start = "auto";
					start = prevEnd;
				} else start = seconds(c.start, 0);
				let length: number;
				if (c.length === "end") {
					smart.length = "end";
					length = endLength(start);
				} else if (c.length === "auto") {
					smart.length = "auto";
					length = autoLength(c.asset);
				} else length = seconds(c.length, 5);
				prevEnd = start + length;
				return smart.start || smart.length ? { start, length, smart } : { start, length };
			});
		});
	const first = lay(() => 5);
	if (!first.some((row) => row.some((c) => c.smart?.length === "end"))) return first;
	let end = 0;
	first.forEach((row, ti) => {
		row.forEach((c, ci) => {
			if (tracks[ti]?.clips?.[ci]?.length !== "end" && c.length < SENTINEL_SEC) end = Math.max(end, c.start + c.length);
		});
	});
	return lay((start) => (end - start > 0 ? end - start : 5));
}

/**
 * The tracks with every clip placed in numbers: `start: "auto"` and
 * `length: "end"` become the seconds they stand for in this template alone.
 * `length: "auto"` stays: the asset's own duration does not depend on where
 * the clip sits. Clips without smart timing are the same objects.
 */
export function placeSmartTimings<T extends { clips?: ReadonlyArray<TimedClip> }>(tracks: ReadonlyArray<T>): T[] {
	const timings = resolveClipTimings(tracks);
	if (!timings.some((row) => row.some((c) => c.smart?.start || c.smart?.length === "end"))) return [...tracks];
	return tracks.map((t, ti) => {
		if (!t.clips) return t;
		return {
		...t,
		clips: t.clips.map((c, ci) => {
			const r = timings[ti]?.[ci];
			if (!r?.smart || (!r.smart.start && r.smart.length !== "end")) return c;
			return {
				...c,
				...(r.smart.start ? { start: r.start } : {}),
				...(r.smart.length === "end" ? { length: r.length } : {}),
			};
		}),
		};
	});
}
