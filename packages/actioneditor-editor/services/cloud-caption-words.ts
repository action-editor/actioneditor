/**
 * A whole media file heard in Action Editor's cloud, for a signed-in page whose
 * captions order puts the cloud next (AI Models → Where work runs → Captions).
 * The file is uploaded to the account's storage when it has no web address
 * yet, transcribed there, and its words come back in file seconds.
 *
 * The same steps as the editor_captions_from_audio tool's cloud place
 * (services/mcp-editor-ops/captions.ts), for the editor's Captions button.
 */

import type { MediaItem } from "@actioneditor/core";

export interface FileWord {
	text: string;
	start: number;
	end: number;
}

export async function cloudFileWords(media: MediaItem, onStatus?: (message: string) => void): Promise<FileWord[]> {
	let remote = media.originalUrl ?? "";
	if (!/^https?:/i.test(remote)) {
		const blob = media.blob ?? (media.fileHandle ? await media.fileHandle.getFile() : null);
		if (!blob) throw new Error("This clip's file is not in this browser, so it cannot be sent to the cloud.");
		onStatus?.("Uploading the clip so the cloud can transcribe it…");
		const { uploadToAppStorage } = await import("@/lib/storage/app-upload");
		const uploaded = await uploadToAppStorage({
			blob,
			filename: `${media.id}.media`,
			contentType: blob.type || "application/octet-stream",
		});
		if (!uploaded.url) throw new Error("The clip could not be uploaded for the cloud.");
		remote = uploaded.url;
	}
	onStatus?.("Transcribing in the cloud…");
	const { continueTranscribeOnCloud } = await import("@/lib/transcript/handoff-client");
	await continueTranscribeOnCloud({
		tool: "source_transcribe",
		args: {
			provider: "Editor",
			fileId: media.id,
			url: remote,
			mediaType: media.type === "audio" ? "audio" : "video",
			name: "clip",
		},
	});
	const qs = new URLSearchParams({ provider: "Editor", fileIds: media.id });
	const saved = await fetch(`/api/external-transcripts?${qs}`, { credentials: "include" });
	if (!saved.ok) throw new Error(`The cloud's transcript could not be read (${saved.status}).`);
	const body = (await saved.json()) as {
		items?: Record<string, { transcript_json?: { words?: Array<{ text?: string; start?: number; end?: number }> } }>;
	};
	// Words as they read: each once, in time order, none running on over a pause.
	const { normalizeTranscriptWords } = await import("@/lib/transcript/words");
	return normalizeTranscriptWords(
		(body.items?.[media.id]?.transcript_json?.words ?? []).map((w) => ({
			text: String(w.text ?? ""),
			start: Number(w.start) || 0,
			end: Number(w.end) || 0,
		})),
	);
}

/**
 * The words of `fileWords` (file seconds) inside the window that starts
 * `windowStart` seconds into the file and runs `span` seconds, as seconds past
 * the window's start: the shape Whisper gives for that window's audio.
 */
export function wordsInWindow(fileWords: readonly FileWord[], windowStart: number, span: number): FileWord[] {
	const windowEnd = windowStart + span;
	const out: FileWord[] = [];
	for (const w of fileWords) {
		if (w.end <= windowStart || w.start >= windowEnd) continue;
		out.push({ text: w.text, start: Math.max(0, w.start - windowStart), end: Math.max(0, Math.min(w.end, windowEnd) - windowStart) });
	}
	return out;
}
