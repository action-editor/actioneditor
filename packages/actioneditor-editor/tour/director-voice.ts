"use client";

/**
 * Voices for the storyboard card: the Kokoro set grouped by language, the
 * user's Chatterbox clones, a preview per voice, and one-line synthesis so a
 * slide's spoken length is measured instead of estimated. Everything runs in
 * the tab; nothing here costs a credit.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import { ensureTTSLoaded, generateTTS } from "@/lib/editor/service-bridge";
import { getVoicePreviewUrl } from "@/lib/tts/voice-previews";
import { KOKORO_LANGUAGES, KOKORO_VOICES } from "../editor/inspector/tts-constants";
import { useClonedVoicesStore } from "../stores/cloned-voices-store";

export interface DirectorVoice {
	id: string;
	name: string;
	language: string;
	previewUrl?: string;
}

export interface DirectorVoiceGroup {
	label: string;
	voices: DirectorVoice[];
}

/** Voices grouped for a select: clones first, then each Kokoro language. */
export function directorVoiceGroups(clones: Array<{ id: string; name: string; language: string; previewUrl: string | null }>): DirectorVoiceGroup[] {
	const groups: DirectorVoiceGroup[] = [];
	if (clones.length) {
		groups.push({
			label: libraryTextText("directorVoice.yourVoices"),
			voices: clones.map((c) => ({ id: c.id, name: c.name, language: c.language, ...(c.previewUrl ? { previewUrl: c.previewUrl } : {}) })),
		});
	}
	for (const lang of KOKORO_LANGUAGES) {
		const voices = KOKORO_VOICES.filter((v) => v.language === lang.code).map((v) => {
			const previewUrl = getVoicePreviewUrl(v.id);
			return { id: v.id, name: `${v.name} (${v.gender === "female" ? "F" : "M"})`, language: v.language, ...(previewUrl ? { previewUrl } : {}) };
		});
		if (voices.length) groups.push({ label: `${lang.flag} ${lang.label}`, voices });
	}
	return groups;
}

/** The first Kokoro voice that speaks a language, or null. */
export function firstVoiceForLanguage(language: string): string | null {
	return KOKORO_VOICES.find((v) => v.language === language)?.id ?? null;
}

/** Whether a voice id speaks the language (clones speak whatever they were cloned in). */
export function voiceSpeaks(voiceId: string | undefined, language: string): boolean {
	if (!voiceId) return false;
	if (voiceId.startsWith("clone:")) return true;
	return KOKORO_VOICES.some((v) => v.id === voiceId && v.language === language);
}

/** Load the user's clones once; returns the current list. */
export async function loadClonedVoices(): Promise<Array<{ id: string; name: string; language: string; previewUrl: string | null }>> {
	const store = useClonedVoicesStore.getState();
	if (!store.loaded && !store.loading) await store.fetchVoices().catch(() => undefined);
	return useClonedVoicesStore.getState().voices;
}

let player: HTMLAudioElement | null = null;

function play(url: string): Promise<number> {
	return new Promise((resolve, reject) => {
		if (player) {
			player.pause();
			player = null;
		}
		const audio = new Audio(url);
		player = audio;
		audio.onended = () => resolve(audio.duration);
		audio.onerror = () => reject(new Error("The preview could not play."));
		void audio.play().catch(reject);
	});
}

/** Stop whatever the card is playing. */
export function stopVoice(): void {
	if (player) {
		player.pause();
		player = null;
	}
}

const SAMPLE = "Here is how this voice sounds on your video.";

/** Play a voice's baked preview, or synthesize one sentence when there is none. */
export async function previewVoice(voice: DirectorVoice): Promise<void> {
	if (voice.previewUrl) {
		await play(voice.previewUrl);
		return;
	}
	await hearLine(SAMPLE, voice.id);
}

/**
 * Synthesize one line with the chosen voice, play it, and return the measured
 * seconds. The card writes that onto the slide so the deck total is real.
 */
export async function hearLine(text: string, voiceId: string | undefined, opts: { play?: boolean } = {}): Promise<number> {
	const line = text.trim();
	if (!line) return 0;
	await ensureTTSLoaded();
	const { blob, duration } = await generateTTS(line, voiceId ? { voiceId } : undefined);
	let seconds = Number.isFinite(duration) && duration > 0 ? duration : 0;
	if (opts.play !== false) {
		const url = URL.createObjectURL(blob);
		try {
			const played = await play(url);
			if (!seconds && Number.isFinite(played) && played > 0) seconds = played;
		} finally {
			URL.revokeObjectURL(url);
		}
	}
	return Math.round(seconds * 10) / 10;
}
