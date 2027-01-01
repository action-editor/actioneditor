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
import { type ClipOnTrack, laterShotId, laterShotsOn, savedWithShots } from "@/lib/clip/row-shots";
import { type FootageRun, readClipTiming, withClipTiming } from "@/lib/clip/timing";
import { OPENREEL_EXT_MERGE_KEY, parseExtensions } from "@/lib/editor/extensions";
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

/** A clip as the rules for a row's shots read it. One that a column fills plays what the template was saved with. */
function onTrack(clip: Record<string, unknown>, { merge }: ShotstackEdit): ClipOnTrack {
	const asset = clip.asset as { src?: string; trim?: unknown } | undefined;
	const key = readClipMergeKey(clip) ?? wholeMergeKey(asset?.src);
	const saved = key ? merge?.find((m) => normalizeMergeKey(m.find) === key)?.replace : asset?.src;
	return { id: clip.id, start: Number(clip.start) || 0, length: Number(clip.length) || 0, file: saved, from: Number(asset?.trim) || 0, bound: !!key };
}

/** Whether the template was saved with these shots of the row (`savedWithShots`). Asked before the row's values are put in. */
export function hasTheseShots(edit: ShotstackEdit, hops: readonly MergeAiHop[]): boolean {
	const record = edit.merge?.find((m) => m.find === OPENREEL_EXT_MERGE_KEY)?.replace;
	const tracks = (edit.timeline?.tracks ?? []).map(({ clips = [] }) => clips.map((clip) => onTrack(clip as Record<string, unknown>, edit)));
	return savedWithShots(hops.map(({ url }) => url), tracks, (record && parseExtensions(record)?.aiScenes) || {});
}

/**
 * A row's own template is saved as it shows that row, with every shot of its AI
 * scene: the first in the bound clip, the others after it. What the row has now
 * plays in the place of all of them (put in the bound clip alone, until 2027-01,
 * the others played once more after it). So these go, and the bound clip is as
 * long as the scene was. What followed one of them follows that clip.
 */
export function takeOutLaterShots(edit: ShotstackEdit, targetKey: string): void {
	const slot = findBoundClip(edit, targetKey)?.clip;
	const slotId = slot?.id;
	if (!slot || typeof slotId !== "string" || !slotId) return;
	const tracks = (edit.timeline?.tracks ?? []) as Array<{ clips?: Array<Record<string, unknown>> }>;
	const gone: Array<Record<string, unknown>> = [];
	for (const [trackIndex, { clips = [] }] of tracks.entries()) {
		const shots = laterShotsOn(clips.map((clip) => onTrack(clip, edit)), slotId);
		for (const at of [...shots].sort((a, b) => b - a)) {
			gone.push(...clips.splice(at, 1));
			spliceClipMeta(edit, trackIndex, at, 1, 0);
		}
	}
	if (gone.length === 0) return;
	const ends = [slot, ...gone].map((clip) => onTrack(clip, edit)).map(({ start, length }) => start + length);
	slot.length = Math.max(...ends) - (Number(slot.start) || 0);
	const goneIds = new Set(gone.map((clip) => clip.id));
	for (const clip of tracks.flatMap((track) => track.clips ?? [])) {
		const timing = readClipTiming(clip);
		if (timing?.afterClipId && goneIds.has(timing.afterClipId)) Object.assign(clip, withClipTiming(clip, { ...timing, afterClipId: slotId }));
	}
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

	takeOutLaterShots(edit, targetKey);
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
	const ids = placed.map((_, i) => (i === 0 ? baseId : copies.claimClipId(laterShotId(baseId, i))));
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
