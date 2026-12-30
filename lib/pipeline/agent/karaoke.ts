/**
 * Karaoke captions for Auto generate: word highlighting when the video
 * has clip audio or a generated voice.
 */

import {
	DEFAULT_SUBTITLE_SETTINGS,
	normalizeKaraokeSettings,
	type SubtitleSettings,
} from "@/lib/caption/subtitle-builder";
import { karaokeWordsFromNarration } from "./stretch-timeline";

export type KaraokeWord = { text: string; start: number; end: number };

function karaokeEnabledFlag(karaoke: unknown): boolean {
	return (
		!!karaoke &&
		typeof karaoke === "object" &&
		(karaoke as { enabled?: unknown }).enabled === true
	);
}

export function karaokeCaptionsEnabled(agent: {
	karaokeCaptions?: boolean;
	karaoke?: unknown;
} | null | undefined): boolean {
	return agent?.karaokeCaptions === true || karaokeEnabledFlag(agent?.karaoke);
}

export function resolvedKaraokeSettings(agent: {
	karaokeCaptions?: boolean;
	karaoke?: unknown;
} | null | undefined): SubtitleSettings {
	const karaoke = normalizeKaraokeSettings(agent?.karaoke);
	const enabled = karaokeCaptionsEnabled(agent);
	return enabled ? { ...karaoke, enabled: true } : { ...DEFAULT_SUBTITLE_SETTINGS };
}

export function projectHasSpokenAudio(project: {
	timeline?: {
		tracks?: Array<{
			type?: string;
			clips?: Array<{ duration?: number }>;
		}>;
	};
}): boolean {
	return (project.timeline?.tracks ?? []).some(
		(track) =>
			(track.type === "audio" || track.type === "video") &&
			(track.clips ?? []).some((clip) => (clip.duration ?? 0) > 0.2),
	);
}

export function projectHasCaptions(project: {
	timeline?: {
		subtitles?: unknown[];
		tracks?: Array<{ type?: string; clips?: unknown[] }>;
	};
}): boolean {
	if ((project.timeline?.subtitles ?? []).length > 0) return true;
	return (project.timeline?.tracks ?? []).some(
		(track) => track.type === "captions" && (track.clips ?? []).length > 0,
	);
}

type Word = { text: string; startTime: number; endTime: number };

/**
 * What is said in a project, read from its own captions, so its video is not transcribed to learn it.
 * Only where the captions run as long as its sound does and no footage brings sound of its own.
 */
export function wordsInCaptions(project: {
	timeline?: {
		subtitles?: Array<{ words?: Word[] }>;
		tracks?: Array<{ type?: string; clips?: Array<{ mediaId?: string; duration?: number; volume?: number }> }>;
	};
	mediaLibrary?: { items?: Array<{ id: string; type?: string }> };
}): KaraokeWord[] | null {
	const tracks = project.timeline?.tracks ?? [];
	// A picture stands on a video track too, and has no sound.
	const pictures = new Set((project.mediaLibrary?.items ?? []).flatMap((m) => (m.type === "image" ? [m.id] : [])));
	if (tracks.some((t) => t.type === "video" && (t.clips ?? []).some((c) => c.volume !== 0 && !pictures.has(c.mediaId ?? "")))) return null;
	const sound = tracks.flatMap((t) => (t.type === "audio" ? (t.clips ?? []) : [])).reduce((sum, c) => sum + (c.duration ?? 0), 0);
	const words = (project.timeline?.subtitles ?? []).flatMap((s) => s.words ?? []);
	if (!words.length || !(sound > 0)) return null;
	const long = Math.max(...words.map((w) => w.endTime)) - Math.min(...words.map((w) => w.startTime));
	return long >= sound * 0.8 ? words.map((w) => ({ text: w.text, start: w.startTime, end: w.endTime })) : null;
}

export function wordsFromEditedClip(
	words:
		| Array<{ text: string; start: number; end: number; deleted?: boolean }>
		| undefined,
): KaraokeWord[] {
	if (!words?.length) return [];
	return words
		.filter((w) => !w.deleted && w.text.trim() && w.end > w.start)
		.map((w) => ({ text: w.text, start: w.start, end: w.end }));
}

/** Even-split a known script across a spoken window (generated voice fallback). */
export function wordsFromScript(
	text: string | undefined,
	startSec: number,
	durationSec: number,
): KaraokeWord[] {
	if (!text?.trim() || !(durationSec > 0)) return [];
	return karaokeWordsFromNarration(text, startSec, durationSec).map((w) => ({
		text: w.text,
		start: w.startTime,
		end: w.endTime,
	}));
}

export type SpokenMediaClip = {
	url: string;
	startTime: number;
	duration: number;
};

type MediaLike = {
	id: string;
	url?: string;
	src?: string;
	originalUrl?: string;
};

function mediaUrl(item: MediaLike | undefined): string {
	const url = item?.url || item?.src || item?.originalUrl || "";
	return url.trim();
}

function clipsOfType(
	tracks: Array<{
		type?: string;
		clips?: Array<{
			mediaId?: string;
			startTime?: number;
			duration?: number;
		}>;
	}>,
	type: string,
	items: MediaLike[],
): SpokenMediaClip[] {
	const byId = new Map(items.map((item) => [item.id, item]));
	const out: SpokenMediaClip[] = [];
	for (const track of tracks) {
		if (track.type !== type) continue;
		for (const clip of track.clips ?? []) {
			const url = mediaUrl(clip.mediaId ? byId.get(clip.mediaId) : undefined);
			const duration = clip.duration ?? 0;
			if (!url || duration <= 0.2) continue;
			out.push({
				url,
				startTime: clip.startTime ?? 0,
				duration,
			});
		}
	}
	return out;
}

/** Video first (clip speech), then audio (generated voice). */
export function spokenMediaClips(
	project: {
		timeline?: {
			tracks?: Array<{
				type?: string;
				clips?: Array<{
					mediaId?: string;
					startTime?: number;
					duration?: number;
				}>;
			}>;
		};
		mediaLibrary?: { items?: MediaLike[] };
	},
): SpokenMediaClip[] {
	const tracks = project.timeline?.tracks ?? [];
	const items = project.mediaLibrary?.items ?? [];
	return [
		...clipsOfType(tracks, "video", items),
		...clipsOfType(tracks, "audio", items),
	];
}
