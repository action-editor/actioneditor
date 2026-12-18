/**
 * The site's files (lib/pages/site-files.ts) as the browser and the server
 * both know them: what kind each is, which a field takes, and the pictures
 * every install has. Pure.
 */

import { GHL_MAX_UPLOAD_BYTES, isGhlSupportedUpload } from "@/integrations/highlevel/browser";
import { safeFilename } from "./downloads";

/** What a page can do with a file: show it as a picture, play it, or only link to it. */
export type SiteFileType = "image" | "video" | "other";

/** What a field takes. "any": whatever can be uploaded. */
export type SiteFileAccept = "image" | "video" | "any";

export interface SiteFile {
	id: string;
	name: string;
	url: string;
	size: number;
	type: SiteFileType;
	/** The saved pages that show it, as the owner knows them ("/press", "Homepage (English)"). */
	usedOn: string[];
}

/** Pictures browsers show; HighLevel also takes some they don't (HEIC, TIFF), which are files to link to. */
const IMAGES = new Set(["jpg", "jpeg", "png", "gif", "webp", "svg", "avif", "bmp", "ico"]);
/** The video files a video block plays (lib/pages/embeds.ts). */
const VIDEOS = new Set(["mp4", "webm"]);

/** "png" of a filename, or of an address with its query left out. */
export function fileEnding(name: string): string {
	const path = /^(\/|https?:)/i.test(name) ? name.split(/[?#]/)[0] : name;
	return /\.([a-z0-9]{1,8})$/i.exec(path)?.[1].toLowerCase() ?? "";
}

export function siteFileType(name: string): SiteFileType {
	const ending = fileEnding(name);
	return IMAGES.has(ending) ? "image" : VIDEOS.has(ending) ? "video" : "other";
}

export const fits = (accept: SiteFileAccept, type: SiteFileType): boolean => accept === "any" || accept === type;

/** Why this file can't be uploaded for a field, in words for the owner, or null. */
export function uploadProblem(file: { name: string; size: number }, accept: SiteFileAccept): string | null {
	const ending = fileEnding(file.name);
	if (!file.size) return `${file.name} is empty.`;
	if (!ending) return `${file.name} has no ending (such as .png), so its type isn't known.`;
	if (accept === "image" && siteFileType(file.name) !== "image") return `${file.name} isn't a picture browsers show. Use a PNG, JPG, WebP, SVG, GIF or AVIF file.`;
	if (accept === "video" && siteFileType(file.name) !== "video") return `${file.name} isn't a video every browser plays. Use an MP4 or WebM file.`;
	if (!isGhlSupportedUpload(file.name)) return `${file.name} can't be kept here: HighLevel doesn't take .${ending} files. Keep it somewhere else and paste its address.`;
	if (file.size > GHL_MAX_UPLOAD_BYTES) return `${file.name} is larger than 500 MB.`;
	return null;
}

/** The name a file is kept under: plain characters, so its address is the same wherever it is pasted. */
export function storedName(name: string): string {
	const ending = fileEnding(name);
	const base = (ending ? name.slice(0, -ending.length - 1) : name)
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/[^a-z0-9._-]+/gi, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[-.]+|[-.]+$/g, "")
		.slice(0, 80);
	return `${base || "file"}${ending ? `.${ending}` : ""}`;
}

/** A name to show for a file: "press-logo_dark.png" → "Press logo dark". */
export function titleFromFilename(name: string): string {
	const ending = fileEnding(name);
	const title = safeFilename((ending ? name.slice(0, -ending.length - 1) : name).replace(/[_-]+/g, " "));
	return title.charAt(0).toUpperCase() + title.slice(1);
}

/** The pictures in public/landing, which every install serves. */
export const BUILT_IN_FILES: readonly { name: string; url: string }[] = [
	{ name: "Logo", url: "/landing/logo.webp" },
	{ name: "Editor screenshot", url: "/landing/editor-1600.webp" },
	{ name: "Short-form video screenshot", url: "/landing/short-form-950.webp" },
	{ name: "Schedule screenshot", url: "/landing/schedule-852.webp" },
	{ name: "Share picture", url: "/landing/og.jpg" },
];
