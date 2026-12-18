/**
 * Where a media file went after the owner's own computer copied it into
 * storage: an https address, as the upload answered it. Anything else is
 * refused, so a row never keeps a script address or a path on a private host.
 */
import { assertPublicHttpUrl } from "./public-url";

export function storedMediaUrl(raw: unknown): string | null {
	if (typeof raw !== "string" || raw.length > 4000) return null;
	try {
		const url = assertPublicHttpUrl(raw.trim());
		return url.protocol === "https:" ? url.toString() : null;
	} catch {
		return null;
	}
}
