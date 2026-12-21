/**
 * Clone a voice in this browser from one or more audio sources, and keep it
 * here (services/local-voices.ts): what the Voices panel's "New clone" does,
 * for the tab Director's ai_create_cloned_voice. The first clone downloads the
 * Chatterbox model (~1.5 GB) after asking; in the Claude artifact the add-a-file
 * panel asks for its files once (desktop/src/artifact/added-files.ts).
 */

import { toCloneVoiceId } from "@/lib/tts/cloned-voice-ids";
import {
	concatFloat32,
	decodeAudioTo24kHz,
	encodeWavMonoFromFloat32,
	ensureChatterboxLoaded,
	generateChatterboxSpeech,
	MAX_CLONE_REFERENCE_SEC,
} from "@/lib/tts/chatterbox-client";
import { uploadCloneSample } from "@/lib/tts/upload-clone-sample";
import { clonedVoiceIntroText } from "@/lib/tts/voice-preview-text";

/** Shortest sample worth cloning from: a shorter one clones badly. */
export const MIN_CLONE_SAMPLE_SEC = 5;

export async function createLocalClonedVoice(input: {
	name: string;
	sources: readonly (Blob | string)[];
}): Promise<{ voiceId: string; uuid: string; name: string; seconds: number; previewUrl: string | null }> {
	if (!input.sources.length) throw new Error("A recording of the voice is needed: about 10 seconds of clear speech.");
	await ensureChatterboxLoaded();
	const max = Math.round(24000 * MAX_CLONE_REFERENCE_SEC);
	const samples: Float32Array[] = [];
	let total = 0;
	for (const source of input.sources) {
		if (total >= max) break;
		const audio = await decodeAudioTo24kHz(source, { maxSeconds: MAX_CLONE_REFERENCE_SEC });
		const kept = audio.length + total > max ? audio.slice(0, max - total) : audio;
		samples.push(kept);
		total += kept.length;
	}
	const seconds = total / 24000;
	if (seconds < MIN_CLONE_SAMPLE_SEC) {
		throw new Error(`That recording is ${seconds.toFixed(1)} seconds: a clone needs about 10 seconds of clear speech.`);
	}
	const reference = concatFloat32(samples, 0.15);
	const referenceAudioUrl = await uploadCloneSample(encodeWavMonoFromFloat32(reference), `clone-ref-${Date.now()}.wav`);
	const sampleUrls: string[] = [];
	for (let i = 0; i < samples.length; i++) {
		sampleUrls.push(await uploadCloneSample(encodeWavMonoFromFloat32(samples[i]), `clone-sample-${Date.now()}-${i}.wav`));
	}
	const name = input.name.trim() || "My voice";
	const { blob } = await generateChatterboxSpeech(clonedVoiceIntroText(name), {
		speakerId: `temp-${Date.now()}`,
		referenceAudioUrl,
		exaggeration: 0.5,
	});
	const previewUrl = await uploadCloneSample(blob, `clone-preview-${Date.now()}.wav`);
	const { createLocalVoice } = await import("@/packages/actioneditor-editor/services/local-voices");
	const voice = await createLocalVoice({ name, referenceAudioUrl, sampleUrls, previewUrl, exaggeration: 0.5 });
	const { useClonedVoicesStore } = await import("@/packages/actioneditor-editor/stores/cloned-voices-store");
	useClonedVoicesStore.getState().addLocal(voice);
	// The id narration takes (editor_add_voiceover, generateTTS): `clone:<uuid>`; the bare uuid read as a Kokoro voice.
	return { voiceId: toCloneVoiceId(voice.uuid), uuid: voice.uuid, name: voice.name, seconds: Number(seconds.toFixed(1)), previewUrl: voice.previewUrl };
}
