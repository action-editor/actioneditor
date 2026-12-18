/**
 * Which video tracks are copies of another video track.
 *
 * The export used to keep only the video track with the most footage and
 * delete every other one from the live project, which the next save then
 * persisted. That guarded against a real corruption — a host or generate run
 * loading the same footage twice — but it also wiped every deliberate layered
 * layout: a blurred cover copy behind a vertical clip, a picture-in-picture,
 * b-roll over A-roll. A track is only a duplicate when another track already
 * holds the same clips: same media, same place on the timeline, same trim, and
 * drawn the same way. Anything that differs is a layer someone built.
 */

type ClipLike = {
	mediaId?: string;
	startTime?: number;
	duration?: number;
	inPoint?: number;
	effects?: unknown;
	transform?: unknown;
};

type TrackLike = { id: string; type: string; clips?: readonly ClipLike[] };

const round = (n: number | undefined) => Math.round((n ?? 0) * 1000) / 1000;

function clipSignature(c: ClipLike): string {
	return JSON.stringify([
		c.mediaId ?? "",
		round(c.startTime),
		round(c.duration),
		round(c.inPoint),
		c.effects ?? [],
		c.transform ?? null,
	]);
}

function trackSignature(t: TrackLike): string {
	return (t.clips ?? []).map(clipSignature).sort().join("\n");
}

const footage = (t: TrackLike) => (t.clips ?? []).reduce((s, c) => s + (c.duration || 0), 0);

/** Ids of video tracks to drop: empty video tracks beside one with footage, and exact copies of another video track. */
export function duplicateVideoTrackIds(tracks: readonly TrackLike[]): string[] {
	const video = tracks.filter((t) => t.type === "video");
	if (video.length < 2) return [];
	const drop: string[] = [];
	const anyFootage = video.some((t) => (t.clips ?? []).length > 0);
	const seen = new Set<string>();
	// The copy with the most footage is the one that stays.
	for (const t of [...video].sort((a, b) => footage(b) - footage(a))) {
		if ((t.clips ?? []).length === 0) {
			if (anyFootage) drop.push(t.id);
			continue;
		}
		const sig = trackSignature(t);
		if (seen.has(sig)) drop.push(t.id);
		else seen.add(sig);
	}
	return drop;
}
