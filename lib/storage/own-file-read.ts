/**
 * How to read a file that one of this site's own addresses names, straight from where it is kept:
 * `/api/storage/output/<token>` (a folder of the person's own), `/api/storage/account/<token>`
 * (this install's bucket) and `/api/share-links/file/<token>` (a file behind a pasted share link).
 *
 * The server never asks for these through the address itself. The live site runs on Cloudflare
 * Workers, where a socket cannot be opened to an address behind Cloudflare, this site's own
 * included (lib/rss/pinned-socket-workers.ts), so every such read failed there: 3D rooms of a
 * public tour, pictures and clips a person's Hugging Face made, files packed into a zip.
 *
 * Reading by the token gives nothing away: the address answers anyone who has it, with no sign-in.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { readAccountS3File } from "@/integrations/s3";
import { libraryItemIdFromToken, readLinkedItem } from "@/lib/share/links";
import { outputTokenOwner, readOutputFile } from "@/lib/storage/output-destination";
import type { ShareRead } from "@/lib/storage/providers/types";
import { getServiceSupabase } from "@/lib/supabase/service";

const OWN_FILE_ROUTE = /^\/api\/(storage\/output|storage\/account|share-links\/file)\/([^/?#]+)$/;

/**
 * undefined: not a file address of ours (another path, or a token this site did not sign, such as
 * another install's). null: it is ours, and the file can no longer be read (its storage was
 * disconnected, or the share link is gone). The host is not looked at: the token is signed, and a
 * site that moved still has files under its earlier address.
 */
export async function readOwnFileAddress(url: URL, db?: SupabaseClient): Promise<ShareRead | null | undefined> {
	const route = OWN_FILE_ROUTE.exec(url.pathname);
	if (!route) return undefined;
	let token: string;
	try {
		token = decodeURIComponent(route[2]);
	} catch {
		return undefined;
	}
	if (route[1] === "storage/output") {
		return outputTokenOwner(token) ? readOutputFile(db ?? getServiceSupabase(), token) : undefined;
	}
	if (route[1] === "storage/account") return (await readAccountS3File(token)) ?? undefined;
	const itemId = libraryItemIdFromToken(token);
	return itemId ? readLinkedItem(db ?? getServiceSupabase(), itemId).catch(() => null) : undefined;
}
