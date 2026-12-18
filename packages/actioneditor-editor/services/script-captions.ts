"use client";

/**
 * script-captions.ts — karaoke cues for speech whose words we already know.
 *
 * Whisper over synthesized speech is a good clock and an unreliable dictionary:
 * a narration saying "Kokoro Adam" came back as "Cocurro Adam", on screen, in
 * the export. So when we wrote the script, the words on screen come from the
 * script and only the timings come from the transcript — see
 * `lib/caption/script-align`. With no transcript to align against, the script is
 * spread evenly over the take, which drifts but still beats no captions.
 *
 * This is the *generation-time* path: it captions a blob it already holds, right
 * after synthesis, before the audio is necessarily readable back off the clip.
 * Everything the user asks for later goes through `generateCaptions`, which does
 * the same alignment on whatever the source picker resolves to.
 *
 * The two are not merged because their failure modes differ on purpose. A take
 * whose transcript comes back empty still gets evenly spaced cues here — we know
 * the words, so drifting captions beat none — whereas `generateCaptions` reports
 * "no speech detected", which is the right answer when the words were only ever
 * a guess in the first place.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import type { CaptionAnimationStyle } from "@actioneditor/core";
import {
	alignScriptToTranscript,
	scriptWords,
} from "@/lib/caption/script-align";
import { groupWordsIntoSubtitles } from "@/lib/caption/subtitle-builder";
import { useProjectStore } from "../stores/project-store";
import { defaultCaptionStyle } from "./caption-generation";

/**
 * Lay karaoke captions for `script` over `blob`, on the captions track.
 *
 * Returns how many cues were added. Throws only for a problem with the timeline
 * itself — a failed transcript degrades to even spacing rather than failing,
 * because captions in roughly the right place beat none at all.
 */
export async function addScriptCaptions(opts: {
	blob: Blob;
	script: string;
	/** The language the script is spoken in ("es"), when known: Whisper need not guess. */
	language?: string | null;
	startTime: number;
	durationSec: number;
	/** Prefixes the caption group id, so a later edit can find this run. */
	source?: string;
	/**
	 * Defaults to word-highlight because karaoke is the point of aligning to the
	 * audio at all — but the Inspector offers a style picker, and ignoring it
	 * would make that control silently do nothing on this path.
	 */
	animationStyle?: CaptionAnimationStyle;
}): Promise<number> {
	let heard: Array<{ text: string; start: number; end: number }> = [];
	try {
		const { ensureSTTLoaded, generateSTT } = await import(
			"@/lib/editor/service-bridge"
		);
		await ensureSTTLoaded();
		const stt = await generateSTT(opts.blob, { language: opts.language ?? null });
		heard = stt.words ?? [];
	} catch (err) {
		console.warn("[script-captions] no transcript for caption timing", err);
		// "Not now" to Whisper's download: the cues are spread evenly below, and
		// the person is told why they do not follow the voice exactly.
		const { downloadConsentDeclined } = await import("@/lib/browser-ai/download-consent");
		if (downloadConsentDeclined(err) === true) {
			const { toast } = await import("../stores/notification-store");
			toast.info(libraryTextText("scriptCaptions.evenTitle"), libraryTextText("scriptCaptions.evenBody"));
		}
	}

	let timed = alignScriptToTranscript(opts.script, heard);
	if (timed.length === 0) {
		const words = scriptWords(opts.script);
		if (words.length === 0) return 0;
		const each = opts.durationSec / words.length;
		timed = words.map((text, i) => ({
			text,
			start: i * each,
			end: (i + 1) * each,
		}));
	}

	const project = useProjectStore.getState().project;
	const existing = project.timeline.tracks.find((t) => t.type === "captions");
	let trackId = existing?.id;
	if (!trackId) {
		const before = new Set(project.timeline.tracks.map((t) => t.id));
		const res = await useProjectStore.getState().addTrack("captions");
		if (!res?.success) throw new Error("Could not add a captions track");
		trackId = useProjectStore
			.getState()
			.project.timeline.tracks.find((t) => !before.has(t.id))?.id;
		if (!trackId) throw new Error("Could not add a captions track");
	}

	const animationStyle = opts.animationStyle ?? "word-highlight";
	const style = defaultCaptionStyle(
		useProjectStore.getState().project,
		animationStyle,
	);
	const groupId = `${opts.source ?? "script"}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
	const subtitles = groupWordsIntoSubtitles(
		timed,
		opts.startTime,
		animationStyle,
		style,
	).map((sub) => ({
		...sub,
		trackId,
		captionGroupId: groupId,
		animationStyle,
	}));

	await useProjectStore.getState().addSubtitles(subtitles);
	return subtitles.length;
}
