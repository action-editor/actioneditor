/**
 * Font files a site owner uploads for the design.
 * HighLevel's media library refuses font files
 * (integrations/highlevel/media-types.ts), so each is kept in `site_settings`
 * as its own row, `designFontFile:<hash>`, and served by this site at
 * {@link fontFileUrl} with a year's caching (its address changes with its
 * contents). The settings snapshot never reads these rows
 * (lib/site/settings.ts readSiteSettings), so they cost nothing per request.
 *
 * Uploading one also deletes the stored files that neither the saved design
 * nor the set-aside one names, so at most a handful are ever kept. Server only.
 */

import { createHash } from "node:crypto";
import { getServiceSupabase } from "@/lib/supabase/service";
import { refreshSiteSettings, SITE_SETTINGS_TABLE, siteSettings } from "@/lib/site/settings";
import { FONT_FILE_KEY_PREFIX, fontFileUrl, MAX_FONT_FILE_BYTES } from "@/lib/site/design-fonts";

export type FontFormat = "woff2" | "woff" | "truetype" | "opentype";

/** What the file is, from its first bytes (not its name): null when it is not a font. */
export function fontFormatOf(bytes: Uint8Array): FontFormat | null {
	if (bytes.length < 4) return null;
	const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
	if (tag === "wOF2") return "woff2";
	if (tag === "wOFF") return "woff";
	if (tag === "OTTO") return "opentype";
	if (tag === "true" || (bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0)) return "truetype";
	return null;
}

export const FONT_CONTENT_TYPES: Record<FontFormat, string> = {
	woff2: "font/woff2",
	woff: "font/woff",
	truetype: "font/ttf",
	opentype: "font/otf",
};

export class FontFileError extends Error {}

interface StoredFont {
	format: FontFormat;
	size: number;
	/** Base64 of the file. */
	data: string;
	name: string;
}

/** Keeps the file and returns its address on this site. Throws FontFileError for what is not a font or is too big. */
export async function saveFontFile(bytes: Uint8Array, name: string, userId: string): Promise<{ url: string; format: FontFormat }> {
	if (!bytes.length) throw new FontFileError("The file is empty.");
	if (bytes.length > MAX_FONT_FILE_BYTES) throw new FontFileError("The font is larger than 500 KB. Use a .woff2 file, which is the smallest.");
	const format = fontFormatOf(bytes);
	if (!format) throw new FontFileError("That isn't a font file. Use a .woff2, .woff, .ttf or .otf file.");
	const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
	const value: StoredFont = { format, size: bytes.length, data: Buffer.from(bytes).toString("base64"), name: name.slice(0, 120) };
	const db = getServiceSupabase();
	const { error } = await db
		.from(SITE_SETTINGS_TABLE)
		.upsert({ key: `${FONT_FILE_KEY_PREFIX}${hash}`, value, updated_by: userId, updated_at: new Date().toISOString() }, { onConflict: "key" });
	if (error) throw new Error(`Could not keep the font: ${error.message}`);
	await pruneFontFiles(hash);
	return { url: fontFileUrl(hash), format };
}

/** Deletes stored fonts that the saved and set-aside designs do not name, keeping `keep`. */
async function pruneFontFiles(keep: string): Promise<void> {
	await refreshSiteSettings({ force: true });
	const s = siteSettings();
	const named = JSON.stringify([s.design, s.designSetAside]);
	const db = getServiceSupabase();
	const { data, error } = await db.from(SITE_SETTINGS_TABLE).select("key").like("key", `${FONT_FILE_KEY_PREFIX}%`);
	if (error) return;
	const stale = ((data ?? []) as { key: string }[])
		.map((r) => r.key)
		.filter((key) => key.startsWith(FONT_FILE_KEY_PREFIX))
		.filter((key) => {
			const hash = key.slice(FONT_FILE_KEY_PREFIX.length);
			return hash !== keep && !named.includes(fontFileUrl(hash));
		});
	if (stale.length) await db.from(SITE_SETTINGS_TABLE).delete().in("key", stale);
}

/** One stored font's bytes and type, or null. */
export async function readFontFile(hash: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string } | null> {
	if (!/^[a-f0-9]{16}$/.test(hash)) return null;
	const { data, error } = await getServiceSupabase().from(SITE_SETTINGS_TABLE).select("value").eq("key", `${FONT_FILE_KEY_PREFIX}${hash}`).maybeSingle();
	if (error || !data) return null;
	const stored = (data as { value: StoredFont }).value;
	if (!stored?.data || !FONT_CONTENT_TYPES[stored.format]) return null;
	return { bytes: new Uint8Array(Buffer.from(stored.data, "base64")), contentType: FONT_CONTENT_TYPES[stored.format] };
}
