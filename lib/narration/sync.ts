/**
 * narration-sync.ts — Browser-side save-time narration generation.
 *
 * ShotStack `text-to-speech` assets are synthesized by ShotStack's cloud TTS at
 * render time (voice "Amy" etc.), which means the rendered voice differs from
 * the in-editor Kokoro preview and the karaoke caption timings never match the
 * spoken audio. To make preview == render == captions we, at save time:
 *
 *   1. Synthesize the narration with Kokoro/HeadTTS (same engine as preview),
 *      which also yields per-word timings.
 *   2. Host the audio and rewrite the asset to a plain `audio` clip (`src`).
 *   3. Stash the original `{text, voice, ...}` in an inert `__CFS_NARRATION_*`
 *      merge field so the editor can re-hydrate an editable TTS clip on reload.
 *   4. Overwrite the paired caption clip's word timings with the SAME timings so
 *      the rich-caption SRT (built immediately after by `uploadCaptionSrtsForEdit`)
 *      lines up exactly with the audio.
 *
 * This module is browser-only (Kokoro/HeadTTS runs in the browser via
 * `lib/speech/headtts-bridge.ts`). It mutates `edit` in place and is best-effort.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import {
	hashNarration,
	mapShotstackVoice,
	readNarrationMeta,
	writeNarrationMeta,
	type CaptionWord,
} from "@/lib/caption/srt";
import { getEditorHost } from "@/packages/editor-host";
import { generateSpeechWithVisemes, headttsWordsToSubtitleInputs } from "@/lib/speech/headtts-bridge";
import { collectCaptionClips, num, syncCaptionsToNarration } from "@/lib/narration/pairing";
import { resolveClipTimings } from "@/lib/template/smart-timing";
import { uploadMediaBlob } from "@/lib/editor/export-bridge";

const DEFAULT_KOKORO_VOICE = "af_heart";
const NARRATION_CONTENT_TYPE = "audio/wav";
/** TTS-only fields removed when an asset is swapped to plain `audio`. */
const TTS_ONLY_KEYS = ["text", "voice", "localVoice", "language", "newscaster"] as const;

/**
 * The narration this page has hosted, by template and hash. Where it went is
 * written into the edit that is saved, never back into the open project, so
 * the next save of the same words finds nothing there: until 2027-01 every
 * save spoke and uploaded them once more.
 */
const hostedHere = new Map<string, { audioUrl: string; words: CaptionWord[] }>();

interface EditAsset {
	type?: string;
	src?: string;
	text?: string;
	voice?: string;
	localVoice?: string;
	speed?: number;
	[key: string]: unknown;
}

interface EditClip {
	start?: unknown;
	length?: unknown;
	asset?: EditAsset;
}

function getTracks(edit: Record<string, unknown>): Array<{ clips?: EditClip[] }> {
	const timeline = edit?.timeline as { tracks?: unknown } | undefined;
	return timeline && Array.isArray(timeline.tracks) ? (timeline.tracks as Array<{ clips?: EditClip[] }>) : [];
}

/**
 * Generate + host narration audio for every `text-to-speech` clip in `edit`,
 * swap the asset to a plain `audio` clip, stash round-trip metadata, and sync
 * paired captions to the generated word timings. Mutates `edit` in place.
 *
 * Not for a guest: the hosted file is for a render on our servers, and the
 * URL it writes into the edit would be a `blob:` one that dies with the tab.
 */
export async function uploadNarrationForEdit(
	edit: Record<string, unknown>,
	templateId: string,
	context: MediaEditorContext,
): Promise<void> {
	if (!getEditorHost().storage.account) return;
	const tracks = getTracks(edit);
	if (tracks.length === 0) return;

	const captionClips = collectCaptionClips(edit);
	// `start: "auto"` and `length: "auto"` / `"end"` in seconds (a narration
	// saved with ShotStack's own timing keeps it; lib/template/smart-timing.ts).
	const timings = resolveClipTimings(tracks as Parameters<typeof resolveClipTimings>[0]);

	for (let ti = 0; ti < tracks.length; ti++) {
		const clips = Array.isArray(tracks[ti]?.clips) ? (tracks[ti].clips as EditClip[]) : [];
		for (let ci = 0; ci < clips.length; ci++) {
			const clip = clips[ci];
			const asset = clip?.asset;
			const type = typeof asset?.type === "string" ? asset.type.toLowerCase() : "";
			if (!asset || type !== "text-to-speech") continue;

			const text = typeof asset.text === "string" ? asset.text.trim() : "";
			if (!text) continue;

			const speed = num(asset.speed, 1);
			const voiceId = asset.localVoice || mapShotstackVoice(asset.voice) || DEFAULT_KOKORO_VOICE;
			const hash = hashNarration(text, voiceId, speed);
			const start = timings[ti]?.[ci]?.start ?? num(clip.start);
			const smartLength = clip.length === "auto";
			const timedLength = timings[ti]?.[ci]?.length ?? num(clip.length, 0);

			try {
				const existing = readNarrationMeta(edit, ti, ci);
				const hostedKey = `${templateId}|${hash}`;
				const hosted = hostedHere.get(hostedKey);
				let audioUrl = "";
				let words: CaptionWord[] = [];

				if (existing?.hash === hash && existing.audioUrl) {
					// Unchanged narration — reuse hosted audio + timings.
					audioUrl = existing.audioUrl;
					words = Array.isArray(existing.words) ? existing.words : [];
				} else if (hosted) {
					({ audioUrl, words } = hosted);
				} else {
					const speech = await generateSpeechWithVisemes(text, { voiceId, speed });
					words = headttsWordsToSubtitleInputs(speech);
					const url = await uploadMediaBlob({
						blob: speech.audioBlob,
						filename: `narration-${hash}.wav`,
						contentType: speech.audioBlob.type || NARRATION_CONTENT_TYPE,
						templateId,
						context,
					});
					if (!url) continue;
					audioUrl = url;
					hostedHere.set(hostedKey, { audioUrl, words });
				}

				// Swap text-to-speech → hosted audio asset.
				const originalVoice = asset.voice;
				const originalLocalVoice = asset.localVoice;
				asset.type = "audio";
				asset.src = audioUrl;
				for (const key of TTS_ONLY_KEYS) delete asset[key];

				writeNarrationMeta(edit as { merge?: Array<{ find: string; replace: unknown }> }, ti, ci, {
					text,
					voice: originalVoice,
					localVoice: originalLocalVoice,
					speed,
					hash,
					audioUrl,
					words,
				});

				// An `"auto"` length is the speech itself: its last word ends it.
				const length = smartLength && words.length > 0 ? (words[words.length - 1]?.end ?? timedLength) : timedLength;
				syncCaptionsToNarration(edit, start, length, text, words, captionClips);
			} catch (err) {
				console.warn(`[narration-sync] narration generation failed (track ${ti} clip ${ci}):`, err);
			}
		}
	}
}
