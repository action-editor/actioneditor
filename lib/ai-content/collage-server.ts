/**
 * Grid of avatar/object stills for a Wan hop, built on the server.
 * The editor tab does the same composite in a canvas; this path is what
 * pipeline_generate_ai_content uses when no tab is open.
 *
 * The drawing is in lib/ai-content/collage-compose.ts: sharp on Node,
 * WebAssembly on Cloudflare Workers (no native module loads there).
 */

import { composeCollageJpeg } from "@/lib/ai-content/collage-compose";
import type { AiContentTileLayout } from "@/lib/ai-content/stills";
import { uploadForUser } from "@/lib/my-files/upload";
import { readStoredOrPublicUrlBytes, UrlReadError } from "@/lib/util/url-bytes";

/** The most read of one still for a collage. */
const COLLAGE_STILL_MAX_BYTES = 50 * 1024 * 1024;

export async function collageStillsForUser(
	userId: string,
	stills: string[],
	tileLayout: AiContentTileLayout,
	size = 1024,
): Promise<string> {
	if (stills.length === 0) throw new Error("No stills to collage");
	if (stills.length === 1) return stills[0];
	const inputs: Uint8Array[] = [];
	for (const still of stills) {
		// A still's address is a tool argument: our own storage as our own, anything
		// else only at a public address, each redirect checked (lib/util/url-bytes.ts).
		try {
			const read = await readStoredOrPublicUrlBytes(still, { cap: COLLAGE_STILL_MAX_BYTES, timeoutMs: 60_000 });
			inputs.push(new Uint8Array(read.bytes));
		} catch (err) {
			if (!(err instanceof UrlReadError)) throw err;
			throw new Error(`Failed to load still (${err.status ?? err.message})`);
		}
	}
	const jpeg = await composeCollageJpeg(inputs, tileLayout, size);
	const uploaded = await uploadForUser({
		role: "output",
		internalUserId: userId,
		filename: `ai-content-collage-${Date.now()}.jpg`,
		contentType: "image/jpeg",
		bytes: jpeg.buffer.slice(
			jpeg.byteOffset,
			jpeg.byteOffset + jpeg.byteLength,
		) as ArrayBuffer,
	});
	if (!/^https?:\/\//i.test(uploaded.url)) {
		throw new Error("Collage upload returned no URL");
	}
	return uploaded.url;
}
