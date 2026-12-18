/**
 * Copy caption and presenter tracks from a source Shotstack edit onto a
 * composed sibling so karaoke / avatar overlays survive a ratio adapt.
 */

import {
	OPENREEL_EXT_MERGE_KEY,
	parseExtensions,
} from "@/lib/editor/extensions";
import { isCaptionClip, isPresenterClip } from "./infer-scenes";

type Track = { clips?: Array<Record<string, unknown>> };

function tracksOf(edit: Record<string, unknown> | null | undefined): Track[] {
	const timeline = (edit?.timeline ?? {}) as { tracks?: Track[] };
	return Array.isArray(timeline.tracks) ? timeline.tracks : [];
}

function mergeList(
	edit: Record<string, unknown> | null | undefined,
): Array<Record<string, unknown>> {
	return Array.isArray(edit?.merge)
		? [...(edit.merge as Array<Record<string, unknown>>)]
		: [];
}

function clipLooksOverlay(clip: Record<string, unknown>): boolean {
	const asset = (clip.asset ?? {}) as Record<string, unknown>;
	const type = String(asset.type ?? "").toLowerCase();
	const src = typeof asset.src === "string" ? asset.src : "";
	const id = typeof clip.id === "string" ? clip.id : "";
	return isCaptionClip({ type }) || isPresenterClip({ id, src, type });
}

function overlayTracks(
	edit: Record<string, unknown> | null | undefined,
): Track[] {
	const out: Track[] = [];
	for (const track of tracksOf(edit)) {
		const clips = (track.clips ?? []).filter(clipLooksOverlay);
		if (clips.length) out.push({ clips: clips.map((c) => ({ ...c })) });
	}
	return out;
}

function extFromMerge(merge: Array<Record<string, unknown>>): string | null {
	for (const row of merge) {
		const find = String(row.find ?? "");
		if (
			find.includes(OPENREEL_EXT_MERGE_KEY) &&
			typeof row.replace === "string"
		) {
			return row.replace;
		}
	}
	return null;
}

/** Append caption/presenter tracks and related merge / extension keys. */
export function copyCaptionAndPresenterTracks(
	source: Record<string, unknown> | null | undefined,
	composed: Record<string, unknown>,
): Record<string, unknown> {
	const extras = overlayTracks(source);
	if (extras.length === 0 && !source) return composed;
	const timeline = {
		...((composed.timeline ?? {}) as Record<string, unknown>),
	};
	const tracks = [
		...((timeline.tracks as Track[] | undefined) ?? []),
		...extras,
	];
	const merge = mergeList(composed);
	const sourceMerge = mergeList(source);
	const seen = new Set(merge.map((m) => String(m.find ?? "")));
	for (const row of sourceMerge) {
		const find = String(row.find ?? "");
		if (!find || seen.has(find)) continue;
		if (
			find.includes("CAPTION") ||
			find.includes("PRESENTER") ||
			find.includes(OPENREEL_EXT_MERGE_KEY)
		) {
			merge.push({ ...row });
			seen.add(find);
		}
	}
	const composedExtRaw = extFromMerge(merge);
	const sourceExtRaw = extFromMerge(sourceMerge);
	if (sourceExtRaw) {
		const sourceExt = parseExtensions(sourceExtRaw);
		if (sourceExt?.avatars || sourceExt?.talkingObjects) {
			const idx = merge.findIndex((m) =>
				String(m.find ?? "").includes(OPENREEL_EXT_MERGE_KEY),
			);
			if (idx >= 0) {
				const dest = parseExtensions(String(merge[idx]!.replace ?? "")) ?? {
					v: 1 as const,
				};
				merge[idx] = {
					...merge[idx],
					replace: JSON.stringify({
						...dest,
						...(sourceExt.avatars ? { avatars: sourceExt.avatars } : {}),
						...(sourceExt.talkingObjects
							? { talkingObjects: sourceExt.talkingObjects }
							: {}),
					}),
				};
			} else if (!composedExtRaw) {
				merge.push({
					find: `{{ ${OPENREEL_EXT_MERGE_KEY} }}`,
					replace: sourceExtRaw,
				});
			}
		}
	}
	void composedExtRaw;
	return {
		...composed,
		timeline: { ...timeline, tracks },
		merge,
	};
}
