"use client";

/**
 * Background: synthesize "This is a test of {name} voice in the Action Editor" for any owned
 * clone that has no previewUrl yet, then PATCH it onto the voice.
 */

import { getEditorHost } from "@/packages/editor-host";
import { generateChatterboxSpeech } from "@/lib/tts/chatterbox-client";
import { uploadCloneSample } from "@/lib/tts/upload-clone-sample";
import { clonedVoiceIntroText } from "@/lib/tts/voice-preview-text";
import {
	useClonedVoicesStore,
	type ClonedVoice,
} from "../stores/cloned-voices-store";

let queue: Promise<void> = Promise.resolve();
const inFlight = new Set<string>();

async function synthesizeIntro(voice: ClonedVoice): Promise<string> {
	const { blob } = await generateChatterboxSpeech(clonedVoiceIntroText(voice.name), {
		speakerId: voice.uuid,
		referenceAudioUrl: voice.referenceAudioUrl,
		exaggeration: voice.exaggeration,
		// Background work: only a Chatterbox that is here already, never its 1.4 GB download.
		download: "never",
	});
	return uploadCloneSample(blob, `clone-intro-${voice.uuid}.wav`);
}

export function enqueueCloneIntroPreview(voice: ClonedVoice): void {
	if (voice.shared || voice.previewUrl || inFlight.has(voice.uuid)) return;
	inFlight.add(voice.uuid);
	queue = queue
		.then(async () => {
			if (voice.previewUrl) return;
			const previewUrl = await synthesizeIntro(voice);
			if (!getEditorHost().storage.account) {
				// The preview joins the voice's blobs in this browser.
				const { patchLocalVoice } = await import("../services/local-voices");
				const next = await patchLocalVoice(voice.uuid, { previewUrl });
				if (next) useClonedVoicesStore.getState().updateLocal(next);
				return;
			}
			const res = await fetch(`/api/cloned-voices/${encodeURIComponent(voice.uuid)}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ previewUrl }),
			});
			const json = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error((json as { error?: string }).error || "Preview save failed");
			const next = (json as { voice?: ClonedVoice }).voice;
			if (next) useClonedVoicesStore.getState().updateLocal(next);
		})
		.catch((e) => {
			console.warn("[clone-preview]", voice.name, e);
		})
		.finally(() => {
			inFlight.delete(voice.uuid);
		});
}

export function ensureMissingClonePreviews(voices: ClonedVoice[]): void {
	for (const v of voices) enqueueCloneIntroPreview(v);
}
