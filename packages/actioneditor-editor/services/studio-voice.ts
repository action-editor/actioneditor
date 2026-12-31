/**
 * A cloned voice for a HighLevel workflow whose job is on a Space: that machine has no graphics card, which the
 * engine needs (lib/tts/chatterbox-client.ts). The same engine says the same pieces of text on our studio Space
 * (workers/zerogpu-studio/voice_clone.py), on Hugging Face's cards and with the minutes of the account the
 * workflow's Space belongs to (app/api/compute/huggingface/studio).
 */

import type { GenerateTTSOptions } from "@/lib/editor/service-bridge";
import { chunkTextForChatterbox } from "@/lib/tts/chatterbox-chunk";
import { runStudioJob } from "./hf-studio-runner";

/** Says a text in a cloned voice there. `workflow`: the job's signed stamp, which our server checks on each call. */
export function studioCloneSpeaker(workflow: unknown): NonNullable<GenerateTTSOptions["speakClone"]> {
	return async (text, { referenceAudioUrl, exaggeration }) => {
		const { decodeAudioTo24kHz, encodeWavMonoFromFloat32 } = await import("@/lib/tts/chatterbox-client");
		// Its first seconds, as the engine in a page is given them.
		const recording = encodeWavMonoFromFloat32(await decodeAudioTo24kHz(referenceAudioUrl));
		const { files } = await runStudioJob(
			"cloned_voice",
			{
				args: JSON.stringify({ lines: chunkTextForChatterbox(text), exaggeration }),
				audio: new File([recording], "voice.wav", { type: "audio/wav" }),
			},
			{ workflow },
		);
		return new Blob([files[0]], { type: "audio/wav" });
	};
}
