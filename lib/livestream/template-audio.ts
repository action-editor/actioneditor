/**
 * Audio clips on a template edit (Shotstack soundtrack / asset.type=audio
 * or OpenReel audio-track media). Used by the OBS preview compositor so
 * MP3s can play before a generate bake exists.
 */

export type TemplateAudioClip = {
	url: string;
	start: number;
	length: number;
	offset: number;
	volume: number;
};

function httpsOnly(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const u = raw.trim();
	return /^https:\/\//i.test(u) ? u : null;
}

function finite(raw: unknown, fallback = 0): number {
	const n = typeof raw === "number" ? raw : Number(raw);
	return Number.isFinite(n) ? n : fallback;
}

export interface CollectTemplateAudioOptions {
	/**
	 * Turn a clip's src into something an audio element can play, or null to
	 * leave the clip out. The default keeps https URLs only. The player for a
	 * playlist saved in this browser hands `local://` srcs back as blob URLs.
	 */
	resolveUrl?: (raw: unknown) => string | null;
	/**
	 * Also play the sound of footage on video tracks. Off by default: the OBS
	 * preview keeps footage silent until a render exists. A playlist saved in
	 * this browser has no render to wait for, so its player turns this on.
	 */
	includeVideoClips?: boolean;
}

export function collectTemplateAudio(
	raw: unknown,
	options: CollectTemplateAudioOptions = {},
): TemplateAudioClip[] {
	if (!raw || typeof raw !== "object") return [];
	const httpsUrl = options.resolveUrl ?? httpsOnly;
	const o = raw as Record<string, unknown>;
	const timeline = (
		o.timeline && typeof o.timeline === "object" ? o.timeline : o
	) as Record<string, unknown>;
	const out: TemplateAudioClip[] = [];
	const push = (clip: TemplateAudioClip) => {
		if (!clip.url || !(clip.length > 0)) return;
		out.push({
			...clip,
			volume: Math.min(4, Math.max(0, clip.volume)),
		});
	};

	const soundtrack = timeline.soundtrack as
		| { src?: unknown; volume?: unknown }
		| undefined;
	const soundtrackUrl = httpsUrl(soundtrack?.src);
	if (soundtrackUrl) {
		push({
			url: soundtrackUrl,
			start: 0,
			length: finite(timeline.duration, 3600) || 3600,
			offset: 0,
			volume: finite(soundtrack?.volume, 1),
		});
	}

	const mediaById = new Map<string, { url: string | null; type: string }>();
	const libRaw =
		(o.mediaLibrary as { items?: unknown } | undefined)?.items ??
		o.mediaLibrary;
	if (Array.isArray(libRaw)) {
		for (const item of libRaw) {
			if (!item || typeof item !== "object") continue;
			const m = item as Record<string, unknown>;
			const id = typeof m.id === "string" ? m.id : "";
			if (!id) continue;
			mediaById.set(id, {
				url:
					httpsUrl(m.originalUrl) ??
					httpsUrl(m.url) ??
					httpsUrl(m.src),
				type: typeof m.type === "string" ? m.type : "",
			});
		}
	}

	const tracks = Array.isArray(timeline.tracks) ? timeline.tracks : [];
	for (const track of tracks) {
		if (!track || typeof track !== "object") continue;
		const tr = track as Record<string, unknown>;
		if (tr.muted === true) continue;
		const trackVol = finite(tr.volume, 1);
		const clips = Array.isArray(tr.clips) ? tr.clips : [];
		for (const clip of clips) {
			if (!clip || typeof clip !== "object") continue;
			const c = clip as Record<string, unknown>;
			const asset =
				c.asset && typeof c.asset === "object"
					? (c.asset as Record<string, unknown>)
					: null;
			if (asset?.type === "audio") {
				const url = httpsUrl(asset.src);
				if (!url) continue;
				push({
					url,
					start: finite(c.start),
					length: finite(c.length),
					offset: finite(c.offset ?? asset.trim),
					volume: finite(c.volume ?? asset.volume, 1) * trackVol,
				});
				continue;
			}
			const mediaId = typeof c.mediaId === "string" ? c.mediaId : "";
			const media = mediaId ? mediaById.get(mediaId) : undefined;
			// Footage at its own speed only: a retimed clip's sound would drift from its picture.
			const footage =
				options.includeVideoClips === true &&
				media?.type === "video" &&
				c.muted !== true &&
				(typeof c.speed !== "number" || c.speed === 1);
			if (tr.type !== "audio" && media?.type !== "audio" && !footage) continue;
			const url = media?.url ?? null;
			if (!url) continue;
			push({
				url,
				start: finite(c.startTime ?? c.start),
				length: finite(c.duration ?? c.length),
				offset: finite(c.inPoint),
				volume: finite(c.volume, 1) * trackVol,
			});
		}
	}
	return out;
}
