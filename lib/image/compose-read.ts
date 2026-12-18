/**
 * The server's read of a compose image for its size (probeComposeImageSize,
 * lib/image/compose.ts). The address is a tool argument: a storage object on
 * this install's own Supabase is read as our own, anything else only at a
 * public address, each redirect checked, and at most
 * {@link COMPOSE_IMAGE_MAX_BYTES} (lib/util/url-bytes.ts). Server only: kept
 * out of compose.ts, which the editor loads too.
 */

import { readStoredOrPublicUrlBytes } from "@/lib/util/url-bytes";
import type { ComposeImageRead } from "./compose";

/** The most read of one compose image. */
export const COMPOSE_IMAGE_MAX_BYTES = 50 * 1024 * 1024;

export const readComposeImage: ComposeImageRead = async (url) =>
	(await readStoredOrPublicUrlBytes(url, { cap: COMPOSE_IMAGE_MAX_BYTES, timeoutMs: 30_000 })).bytes;
