/**
 * The server's own upload into a Hugging Face bucket connected by signing in:
 * a file this site already holds (something made for the person, a copy, an
 * agent's upload sent through ./routes/hub/upload.ts).
 *
 * The bytes go to Hugging Face's Xet storage with its library, as a page's
 * upload does (lib/storage/direct-upload.ts), here with the sign-in's token
 * itself. The library finds chunk boundaries with a package that compiles
 * WebAssembly as it runs, which a Workers-style host forbids: the server
 * build puts ./gearhash-plain.ts in its place (src/web/vite-browser-only.ts),
 * and the library's hashing falls back to plain JavaScript by itself.
 *
 * The library works on the whole file in memory and needs about three times
 * its size while it runs, so a file over HUB_SERVER_UPLOAD_MAX is refused
 * here: a page uploads one that large (it has the room), and the caller keeps
 * it in account storage otherwise.
 *
 * Server only.
 */

import { StorageConnectError } from "@/lib/storage/providers/connect";
import type { HubBucket } from "./hub";

/** The largest file the server sends itself. Measured: 16 MB needs about 60 MB more while it is sent, on a host with some 100 MB. */
export const HUB_SERVER_UPLOAD_MAX = 16 * 1024 * 1024;

const MB = 1024 * 1024;

/** What is said of a file too large for the server to send. */
export function hubTooLargeMessage(): string {
	return `A file over ${HUB_SERVER_UPLOAD_MAX / MB} MB reaches a Hugging Face bucket connected by signing in only from your own browser: this site cannot send one that large itself. Upload it in My Files, or connect Hugging Face with S3 keys.`;
}

/**
 * Sends `bytes` to `path` in the bucket. A file of the same path is replaced.
 * Always with the global fetch: the library does not pass one it is given on
 * to every request it makes (its pass for the Xet storage is fetched without).
 */
export async function hubSendBytes(token: string, at: HubBucket, path: string, bytes: ArrayBuffer): Promise<void> {
	if (bytes.byteLength > HUB_SERVER_UPLOAD_MAX) throw new StorageConnectError("invalid", hubTooLargeMessage());
	const { uploadFilesWithProgress } = await import("@huggingface/hub");
	let refused = false;
	try {
		for await (const event of uploadFilesWithProgress({
			repo: `buckets/${at.namespace}/${at.bucket}`,
			accessToken: token,
			files: [{ path, content: new Blob([bytes]) }],
			useXet: true,
		})) {
			// A file the Hub would not add is reported, not thrown.
			if (event.event === "fileProgress" && event.state === "error") refused = true;
		}
	} catch (err) {
		const status = (err as { statusCode?: unknown } | null)?.statusCode;
		if (status === 401) {
			throw new StorageConnectError("needs_reconnect", "Hugging Face no longer accepts this connection. Connect Hugging Face again in Settings.");
		}
		if (status === 403) {
			throw new StorageConnectError("invalid", `This Hugging Face connection may not write to ${at.namespace}/${at.bucket}.`);
		}
		throw new StorageConnectError("provider", `Hugging Face refused the upload (${typeof status === "number" ? status : err instanceof Error ? err.message : "no answer"}).`);
	}
	if (refused) throw new StorageConnectError("provider", "Hugging Face did not add the file.");
}
