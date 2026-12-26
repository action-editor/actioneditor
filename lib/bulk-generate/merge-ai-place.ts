/**
 * Place a row's finished AI hops onto the bound footage clip.
 *
 * One hop is a single URL substitution. Several hops become sequential clips
 * on the same track (assembleTimelineClips timing) — no concat.
 */

import { assembleTimelineClips } from "@/lib/ai-content/chain";
import { spliceClipMeta } from "@/lib/caption/srt";
import { createEditCopies } from "@/lib/clip/copies";
import { readClipMergeKey, withClipMergeKey } from "@/lib/clip/merge";
import { type FootageRun, readClipTiming, withClipTiming } from "@/lib/clip/timing";
import type { ShotstackEdit } from "./combine";
import {
	isHttpMediaUrl,
	mergeAiPlaceBlockedReason,
	type MergeAiHop,
} from "./merge-ai-spec";
import { normalizeMergeKey, wholeMergeKey } from "./merge-keys";

function clipMatchesKey(clip: Record<string, unknown>, key: string): boolean {
	const want = normalizeMergeKey(key);
	if (!want) return false;
	if (readClipMergeKey(clip) === want) return true;
	const asset = clip.asset as { src?: string } | undefined;
	return wholeMergeKey(asset?.src) === want;
}

function findBoundClip(
	edit: ShotstackEdit,
	key: string,
): { trackIndex: number; clipIndex: number; clip: Record<string, unknown> } | null {
	const tracks = edit.timeline?.tracks ?? [];
	for (let t = 0; t < tracks.length; t++) {
		const clips = tracks[t].clips ?? [];
		for (let c = 0; c < clips.length; c++) {
			const clip = clips[c] as Record<string, unknown>;
			if (clipMatchesKey(clip, key)) {
				return { trackIndex: t, clipIndex: c, clip };
			}
		}
	}
	return null;
}

function hopClipsForAssemble(hops: MergeAiHop[]) {
	return hops.map((h, i) => ({
		sort_order: i,
		output_url: h.url,
		duration_sec: h.durationSec,
		status: h.status ?? "done",
	}));
}

/**
 * Replace the clip bound to `targetKey` with one clip per finished hop.
 * Returns a reason when the gate is closed; null on success (or no-op).
 * `runs` is told which clips stand where the template has one, for the timing pass.
 */
export function expandBoundVideoToHops(
	edit: ShotstackEdit,
	targetKey: string,
	hops: MergeAiHop[],
	expectedCount = hops.length,
	runs?: FootageRun[],
): string | null {
	const blocked = mergeAiPlaceBlockedReason(hops, expectedCount);
	if (blocked) return blocked;
	const ready = hops.filter((h) => isHttpMediaUrl(h.url) && h.status !== "failed");
	if (ready.length === 0) return "No finished clips to place";

	const found = findBoundClip(edit, targetKey);
	if (!found) {
		if (ready.length === 1) return null;
		return `No clip is bound to ${normalizeMergeKey(targetKey)}`;
	}

	const placed = assembleTimelineClips(hopClipsForAssemble(ready));
	const original = found.clip;
	const asset = (original.asset && typeof original.asset === "object"
		? { ...(original.asset as Record<string, unknown>) }
		: { type: "video", fit: "cover" }) as Record<string, unknown>;
	// The in-point was the template's own clip's: a shot plays from its first second.
	delete asset.trim;
	const baseStart = typeof original.start === "number" ? original.start : 0;
	// Every hop after the first is a copy of the bound clip: an id no other
	// clip has, and the bound clip's extension data under it (lib/clip/copies.ts).
	const copies = createEditCopies(edit);
	const baseId = typeof original.id === "string" && original.id ? original.id : copies.claimClipId("ai-hop");
	const ids = placed.map((_, i) => (i === 0 ? baseId : copies.claimClipId(`${baseId}-hop-${i}`)));
	runs?.push({ ids, start: baseStart, length: Number(original.length) || 0 });
	const ownTiming = readClipTiming(original);

	const nextClips = placed.map((hop, i) => {
		const id = ids[i];
		const prevId = i === 0 ? undefined : ids[i - 1];
		const srcClip = {
			...original,
			id,
			start: baseStart + hop.startSec,
			length: hop.durationSec,
			asset: { ...asset, type: "video", src: hop.url },
		};
		const timed = withClipTiming(
			srcClip,
			i === 0
				? (ownTiming?.length === "source" ? ownTiming : { length: "source", anchor: "start" })
				: { length: "source", anchor: "after", afterClipId: prevId },
			id,
		);
		return i === 0
			? withClipMergeKey(timed, targetKey, id)
			: withClipMergeKey(timed, null, id);
	});

	const track = edit.timeline!.tracks[found.trackIndex];
	const clips = [...(track.clips ?? [])];
	clips.splice(found.clipIndex, 1, ...nextClips);
	track.clips = clips;
	spliceClipMeta(edit, found.trackIndex, found.clipIndex, 1, nextClips.length);
	// What followed the clip follows its last shot.
	for (const other of edit.timeline!.tracks.flatMap((t) => (t.clips ?? []) as Array<Record<string, unknown>>)) {
		const timing = readClipTiming(other);
		if (timing?.afterClipId !== baseId || ids.includes(String(other.id))) continue;
		Object.assign(other, withClipTiming(other, { ...timing, afterClipId: ids[ids.length - 1] }));
	}

	// The first hop is also the merge fallback so anything else reading the
	// token still has a URL.
	const merge = edit.merge ?? [];
	const want = normalizeMergeKey(targetKey);
	const idx = merge.findIndex((m) => normalizeMergeKey(m.find) === want);
	const entry = { find: want, replace: ready[0].url, type: "video" };
	if (idx >= 0) merge[idx] = { ...merge[idx], ...entry };
	else merge.push(entry);
	edit.merge = merge;
	for (const id of ids.slice(1)) copies.noteCopy(baseId, id);
	copies.writeExtensions(edit);
	return null;
}

/** First hop / still URL for a single-clip bind (no expansion). */
export function firstHopUrl(hops: MergeAiHop[] | undefined): string | null {
	const url = hops?.[0]?.url;
	return isHttpMediaUrl(url) ? url! : null;
}
