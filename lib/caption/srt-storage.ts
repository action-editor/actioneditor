/**
 * caption-srt-storage.ts — Server-side hosting for rich-caption SRT files.
 *
 * HighLevel's media API rejects `.srt` (`INVALID_FILE_TYPE`) — its allowlist
 * only covers images/video/audio/PDF/Office docs/`.txt`/`.rtf`/CSV/ZIP, with
 * dual-stage extension↔MIME validation. ShotStack, however, classifies the
 * caption `src` by *content* at runtime (rejecting only HTML/PDF/images/
 * archives), so SRT text served as a `.txt` is parsed fine.
 *
 * The SRT body is kept as a `.txt`/`text/plain` file in the person's My
 * Files, in the same order as any file of theirs: HighLevel, else a folder
 * they chose in their own storage. Never this install's Supabase:
 * when neither keeps it the upload
 * throws, and the save (lib/caption/srt-sync.ts) leaves the caption as it was
 * for the next save to try again.
 */

import { uploadForUser } from "@/lib/my-files/upload";

/** HighLevel-accepted text upload: SRT body served as plain text. */
export const SRT_TEXT_CONTENT_TYPE = "text/plain";

export interface CaptionSrtUploadResult {
	url: string;
	ghlMediaId: string | null;
	/** The store that kept it ("ghl", or a folder of the person's own). */
	storageType: string;
}

function srtToArrayBuffer(srt: string): ArrayBuffer {
	const enc = new TextEncoder().encode(srt);
	return enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength) as ArrayBuffer;
}

/** Host an SRT for a specific user, in their My Files. Used by the server save hook. */
export async function uploadCaptionSrtForUser(params: {
	internalUserId: string;
	srt: string;
	hash: string;
}): Promise<CaptionSrtUploadResult> {
	const { internalUserId, srt, hash } = params;
	const upload = await uploadForUser({
		role: "output",
		internalUserId,
		filename: `caption-${hash}.txt`,
		contentType: SRT_TEXT_CONTENT_TYPE,
		bytes: srtToArrayBuffer(srt),
	});
	return { url: upload.url, ghlMediaId: upload.ghl?.mediaId ?? null, storageType: upload.storage };
}
