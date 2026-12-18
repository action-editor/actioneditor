import {
	MAX_CLONE_SAMPLE_BYTES,
	uploadToAppStorage,
} from "@/lib/storage/app-upload";
import { getEditorHost } from "@/packages/editor-host";

export { MAX_CLONE_SAMPLE_BYTES };

/** Upload a voice-sample blob to app storage; returns a permanent URL. */
export async function uploadCloneSample(
	blob: Blob,
	filename = `voice-sample-${Date.now()}.wav`,
): Promise<string> {
	if (blob.size <= 0) throw new Error("Empty audio sample");
	const type = blob.type || "audio/wav";
	if (
		type &&
		!type.startsWith("audio/") &&
		type !== "application/octet-stream"
	) {
		throw new Error(`Clone samples must be audio (got ${type})`);
	}
	// A guest's samples stay in this browser: the URL is a `blob:` one for the
	// page, and the voice record keeps the bytes (services/local-voices.ts).
	if (!getEditorHost().storage.account) {
		if (blob.size > MAX_CLONE_SAMPLE_BYTES) throw new Error("That sample is too large.");
		const { keepLocalVoiceBlob } = await import("@/packages/actioneditor-editor/services/local-voices");
		return keepLocalVoiceBlob(blob);
	}
	// `purpose` carries the audio-only rule and the size cap, which the helper
	// applies on the direct path too — that path never reaches the route that used
	// to be the only thing enforcing them.
	const { url } = await uploadToAppStorage({
		blob,
		filename,
		contentType: type.startsWith("audio/") ? type : "audio/wav",
		purpose: "clone-sample",
		kind: "tts",
	});
	// Cloning needs a URL to fetch the sample from, so a stored-but-URL-less
	// upload is no use here.
	if (!url) throw new Error("Upload succeeded but returned no URL");
	return url;
}
