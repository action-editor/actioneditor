/**
 * lib/mcp/classify-media-link.ts — One answer to "can we actually fetch this?"
 *
 * Every ingestion entry point used to accept a URL string on faith. A YouTube
 * link reported success at insert time and failed much later — as a `failed`
 * transcript nobody was watching, a throw inside hydrate at export, or worst, a
 * black frame, because `VideoEngine.renderFrame` skips a clip whose media has
 * no blob. A share page and a media file were indistinguishable at the only
 * moment a caller could still be told the truth.
 *
 * So classification happens up front, in one place, shared by
 * `source_add_from_url`, `editor_add_media` and `source_transcribe`. Two layers, because they answer different questions:
 *
 *   1. `classifyMediaLink` — pure, no network. Recognizes the host families we
 *      know are not media (YouTube, Vimeo, folder links) and the ones that only
 *      need a rewrite (Drive, Dropbox). Cheap enough to run anywhere, including
 *      in the browser.
 *   2. `probeMediaUrl` + `contentTypeVerdict` — a HEAD (falling back to a ranged
 *      GET, since plenty of CDNs refuse HEAD) that catches everything the
 *      patterns cannot: an unrecognized host serving HTML, a dead link, a Drive
 *      virus-scan interstitial pretending to be a download.
 *
 * `verifyMediaLink`, which runs both for a server caller, is in
 * verify-media-link.ts: its probe checks that every address it asks is public
 * and connects to the address checked, which needs node:dns and node:http, and
 * this module is loaded in the browser too.
 *
 * A rejection is never bare. `mediaLinkRejection` pairs the reason with the
 * concrete next action, because the protocol convention is that callers follow
 * the guidance in a result rather than inventing a recovery.
 */

import { siteUrl } from "@/lib/site/app-origin";
import { directShareFileUrl, parseShareLink } from "@/lib/storage/providers";

export type MediaLinkKind =
	| "direct-media"
	| "needs-normalization"
	| "extractor-required"
	| "provider-file"
	| "folder-link"
	| "not-media";

export type MediaKind = "video" | "audio" | "image";

export interface MediaLinkClassification {
	kind: MediaLinkKind;
	/** The URL exactly as the caller supplied it. */
	url: string;
	/**
	 * The URL to actually fetch. Differs from `url` only for
	 * `needs-normalization`, where a share page has a direct-download twin.
	 */
	fetchUrl: string;
	/** Recognized host family (`youtube`, `google-drive`, …) or `unknown`. */
	source: string;
	/** Media type implied by the path extension, when the path has one. */
	mediaType?: MediaKind;
	/** True when ingestion may proceed using `fetchUrl`. */
	ingestible: boolean;
	/** One sentence, safe to show a user. */
	reason: string;
	/** What to do instead. Empty when `ingestible`. */
	guidance: string;
}

/** Public docs page carrying the full supported-link matrix. */
export function linkIngestionDoc(): string {
	return siteUrl("/mcp/docs/link-ingestion");
}

/**
 * The canonical extractor wording. Kept here rather than only in docs so the
 * text reaches an agent that never reads a resource, and so the ToS caveat
 * cannot drift between the two. `docs/mcp/link-ingestion.md` restates it, and a
 * unit test holds the two in sync.
 */
export const EXTRACTOR_GUIDANCE = [
	"We can't download from this platform — it doesn't serve the media file directly, and we don't run an extractor.",
	"",
	"The user can retrieve the file themselves with yt-dlp, either way:",
	"  • No install: https://ytdlp.online (hosted front end)",
	"  • Local install: https://github.com/yt-dlp/yt-dlp/releases",
	"",
	"Say this plainly when you relay it: only do this for content they own or have the rights to. Using a downloader may breach the platform's terms of service, and copyright still applies — this is for retrieving their own uploads, not someone else's work.",
	"",
	"Then call account_upload_link and give them the URL so the downloaded file can come back in.",
].join("\n");

const VIDEO_EXT = new Set([
	"mp4",
	"m4v",
	"mov",
	"webm",
	"mkv",
	"avi",
	"mpg",
	"mpeg",
	"ogv",
	"wmv",
	"flv",
	"3gp",
	"ts",
]);

const AUDIO_EXT = new Set([
	"mp3",
	"wav",
	"m4a",
	"aac",
	"flac",
	"ogg",
	"oga",
	"opus",
	"wma",
	"aiff",
	"aif",
]);

const IMAGE_EXT = new Set([
	"jpg",
	"jpeg",
	"png",
	"gif",
	"webp",
	"avif",
	"bmp",
	"tif",
	"tiff",
	"heic",
	"heif",
	"svg",
]);

/**
 * Hosts that hand back a player page rather than a file. yt-dlp covers all of
 * them, so they share one guidance string and differ only by name.
 */
const EXTRACTOR_HOSTS: Array<{ match: RegExp; name: string }> = [
	{ match: /(^|\.)youtube\.com$/, name: "YouTube" },
	{ match: /^youtu\.be$/, name: "YouTube" },
	{ match: /(^|\.)vimeo\.com$/, name: "Vimeo" },
	{ match: /(^|\.)loom\.com$/, name: "Loom" },
	{ match: /(^|\.)tiktok\.com$/, name: "TikTok" },
	{ match: /(^|\.)instagram\.com$/, name: "Instagram" },
	{ match: /(^|\.)facebook\.com$/, name: "Facebook" },
	{ match: /(^|\.)twitch\.tv$/, name: "Twitch" },
	{ match: /(^|\.)(twitter\.com|x\.com)$/, name: "X" },
	{ match: /(^|\.)wistia\.com$/, name: "Wistia" },
];

/**
 * CDNs we already write to and read back. Their URLs carry no extension often
 * enough that the extension check alone would send them down the "unknown"
 * path, and they're known to serve bytes with permissive CORS.
 */
const PROVIDER_HOSTS: Array<{ match: RegExp; name: string }> = [
	{ match: /(^|\.)msgsndr\.com$/, name: "HighLevel" },
	{ match: /(^|\.)leadconnectorhq\.com$/, name: "HighLevel" },
	{ match: /(^|\.)supabase\.co$/, name: "Supabase" },
	{ match: /(^|\.)supabase\.in$/, name: "Supabase" },
	{ match: /(^|\.)storage\.googleapis\.com$/, name: "Google Cloud Storage" },
	{ match: /^storage\.googleapis\.com$/, name: "Google Cloud Storage" },
	{ match: /(^|\.)cloudfront\.net$/, name: "CloudFront" },
	{ match: /(^|\.)amazonaws\.com$/, name: "S3" },
	{ match: /(^|\.)hf\.co$/, name: "Hugging Face" },
	{ match: /(^|\.)shotstack-.*\.s3\..*\.amazonaws\.com$/, name: "ShotStack" },
];

function extensionOf(pathname: string): string {
	const last = pathname.split("/").pop() ?? "";
	const dot = last.lastIndexOf(".");
	if (dot <= 0 || dot === last.length - 1) return "";
	return last.slice(dot + 1).toLowerCase();
}

function mediaTypeForExtension(ext: string): MediaKind | undefined {
	if (VIDEO_EXT.has(ext)) return "video";
	if (AUDIO_EXT.has(ext)) return "audio";
	if (IMAGE_EXT.has(ext)) return "image";
	return undefined;
}

/**
 * The media kind a provider listing implies, from its content type when it has
 * one and the filename otherwise — when a listing reports no MIME type, the
 * extension is all a bulk add has to go on.
 */
export function mediaKindForFile(
	name: string,
	contentType?: string | null,
): MediaKind | undefined {
	const ct = (contentType ?? "").toLowerCase().trim();
	if (ct.startsWith("video/")) return "video";
	if (ct.startsWith("audio/")) return "audio";
	if (ct.startsWith("image/")) return "image";
	return mediaTypeForExtension(extensionOf(name));
}

function ok(
	kind: MediaLinkKind,
	url: string,
	fetchUrl: string,
	source: string,
	reason: string,
	mediaType?: MediaKind,
): MediaLinkClassification {
	return {
		kind,
		url,
		fetchUrl,
		source,
		mediaType,
		ingestible: true,
		reason,
		guidance: "",
	};
}

function reject(
	kind: MediaLinkKind,
	url: string,
	source: string,
	reason: string,
	guidance: string,
): MediaLinkClassification {
	return {
		kind,
		url,
		fetchUrl: url,
		source,
		ingestible: false,
		reason,
		guidance,
	};
}

export const UPLOAD_LINK_GUIDANCE =
	"Call account_upload_link and give the user the URL — they can upload the file directly, no app login needed. If you hold the file's bytes yourself, source_upload_url takes them without a browser.";

/**
 * Decide what a URL is without touching the network. Anything this cannot rule
 * out is returned as ingestible so `probeMediaUrl` gets the final say; the
 * point of the pattern layer is to fail fast and specifically, not to be the
 * only check.
 */
export function classifyMediaLink(rawUrl: string): MediaLinkClassification {
	const url = (rawUrl ?? "").trim();
	if (!url) {
		return reject(
			"not-media",
			url,
			"unknown",
			"No URL was provided.",
			UPLOAD_LINK_GUIDANCE,
		);
	}

	// Blob and data URLs are already bytes in hand — only meaningful in the
	// browser, where editor_add_media may legitimately be handed one.
	if (/^(blob|data):/i.test(url)) {
		return ok(
			"direct-media",
			url,
			url,
			"inline",
			"Inline bytes, nothing to fetch.",
		);
	}

	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return reject(
			"not-media",
			url,
			"unknown",
			"That is not a valid URL.",
			`Provide a full https:// URL to the media file, or ${UPLOAD_LINK_GUIDANCE.toLowerCase()}`,
		);
	}

	if (u.protocol !== "http:" && u.protocol !== "https:") {
		return reject(
			"not-media",
			url,
			u.protocol.replace(":", ""),
			`We can only fetch http(s) URLs, and this is ${u.protocol}//.`,
			`A path on someone's machine is not reachable from here. ${UPLOAD_LINK_GUIDANCE}`,
		);
	}

	const host = u.hostname.toLowerCase().replace(/^www\./, "");

	const extractor = EXTRACTOR_HOSTS.find((h) => h.match.test(host));
	if (extractor) {
		return reject(
			"extractor-required",
			url,
			extractor.name.toLowerCase(),
			`${extractor.name} serves a player page, not a media file, so this link cannot be downloaded.`,
			EXTRACTOR_GUIDANCE,
		);
	}

	// ── Google Drive ────────────────────────────────────────────────────────
	if (host === "drive.google.com" || host === "drive.usercontent.google.com") {
		if (
			u.pathname.startsWith("/drive/folders") ||
			/\/drive\/u\/\d+\/folders\//.test(u.pathname)
		) {
			return reject(
				"folder-link",
				url,
				"google-drive",
				"That is a Google Drive folder. Add it with source_add_folder { url } to link every file in it.",
				`Share the individual files, or ${UPLOAD_LINK_GUIDANCE.toLowerCase()} It accepts several files at once.`,
			);
		}
		// The direct-download form is the Google Drive plugin's knowledge (integrations/google-drive).
		const direct = directShareFileUrl(u);
		if (!direct) {
			return reject(
				"not-media",
				url,
				"google-drive",
				"No Drive file id could be read from that link.",
				`Use the "Share → Copy link" URL for a single file, or ${UPLOAD_LINK_GUIDANCE.toLowerCase()}`,
			);
		}
		return ok(
			"needs-normalization",
			url,
			direct.url,
			"google-drive",
			"Google Drive share link rewritten to its direct-download form. The file must be shared as 'Anyone with the link'.",
		);
	}

	if (host === "docs.google.com") {
		return reject(
			"not-media",
			url,
			"google-docs",
			"Google Docs, Sheets and Slides links are documents, not media files.",
			`Export the file as video/audio first, then ${UPLOAD_LINK_GUIDANCE.toLowerCase()}`,
		);
	}

	// ── Dropbox ─────────────────────────────────────────────────────────────
	if (host === "dropbox.com") {
		if (/^\/(scl\/fo|sh)\//.test(u.pathname)) {
			return reject(
				"folder-link",
				url,
				"dropbox",
				"That is a Dropbox folder. Add it with source_add_folder { url } to link every file in it.",
				`Share the individual files, or ${UPLOAD_LINK_GUIDANCE.toLowerCase()} It accepts several files at once.`,
			);
		}
		// The dl=1 form is the Dropbox plugin's knowledge (integrations/dropbox).
		const direct = directShareFileUrl(u);
		if (!direct) {
			return reject(
				"not-media",
				url,
				"dropbox",
				"Dropbox links are not read here.",
				UPLOAD_LINK_GUIDANCE,
			);
		}
		return ok(
			"needs-normalization",
			url,
			direct.url,
			"dropbox",
			"Dropbox share link rewritten to its direct-download form (dl=1).",
			mediaTypeForExtension(extensionOf(u.pathname)),
		);
	}

	if (host === "dl.dropboxusercontent.com") {
		return ok(
			"provider-file",
			url,
			url,
			"dropbox",
			"Dropbox direct-download host.",
			mediaTypeForExtension(extensionOf(u.pathname)),
		);
	}

	// ── Hugging Face ────────────────────────────────────────────────────────
	// The plugin knows its links (integrations/huggingface): a public file's
	// resolve address downloads; a bucket, repository or folder is a folder link.
	if (host === "huggingface.co" || host === "www.huggingface.co" || host === "hf.co" || /(^|\.)s3\.hf\.co$/.test(host)) {
		const direct = directShareFileUrl(u);
		if (direct) {
			return ok(
				direct.url === url ? "provider-file" : "needs-normalization",
				url,
				direct.url,
				"huggingface",
				direct.url === url ? "Hugging Face file address." : "Hugging Face file page rewritten to its download address (resolve).",
				mediaTypeForExtension(extensionOf(u.pathname)),
			);
		}
		const link = parseShareLink(url);
		if (link?.provider === "huggingface") {
			const what = link.kind === "bucket" ? "bucket" : link.kind === "dataset" ? "dataset" : "model repository";
			return reject(
				"folder-link",
				url,
				"huggingface",
				`That is a Hugging Face ${what}${link.path ? " folder or private file" : ""}. Add it with source_add_folder { url } to link its files (a private bucket needs the person's Hugging Face connection in Settings).`,
				`Paste a public file's resolve link instead, or ${UPLOAD_LINK_GUIDANCE.toLowerCase()}`,
			);
		}
		return reject("not-media", url, "huggingface", "That Hugging Face page is not a file, bucket or repository.", UPLOAD_LINK_GUIDANCE);
	}

	// A Box share page is a web page behind a session, and Box is not a storage we connect to.
	if (host === "app.box.com" || host === "box.com") {
		return reject(
			"not-media",
			url,
			"box",
			"A Box share page needs a signed-in session, so the bytes are not reachable from this link.",
			"Download the file and add it with account_upload_link.",
		);
	}

	const ext = extensionOf(u.pathname);
	const mediaType = mediaTypeForExtension(ext);

	const provider = PROVIDER_HOSTS.find((h) => h.match.test(host));
	if (provider) {
		return ok(
			"provider-file",
			url,
			url,
			provider.name.toLowerCase().replace(/\s+/g, "-"),
			`${provider.name} storage URL.`,
			mediaType,
		);
	}

	if (mediaType) {
		return ok(
			"direct-media",
			url,
			url,
			"unknown",
			`Direct .${ext} URL.`,
			mediaType,
		);
	}

	// No extension and no recognized host. Plenty of presigned URLs look like
	// this, so it is not a rejection — the content type decides.
	return ok(
		"direct-media",
		url,
		url,
		"unknown",
		"Unrecognized URL with no file extension — the content type will decide.",
	);
}

/** The full rejection text: what is wrong, then what to do about it. */
export function mediaLinkRejection(c: MediaLinkClassification): string {
	const parts = [c.reason];
	if (c.guidance) parts.push("", c.guidance);
	parts.push("", `Supported links: ${linkIngestionDoc()}`);
	return parts.join("\n");
}

// ── Content-type validation ──────────────────────────────────────────────────

export interface MediaProbe {
	/** The URL answered with a success status. */
	ok: boolean;
	status: number;
	contentType: string | null;
	sizeBytes: number | null;
	/** After redirects, when the fetch implementation exposes it. */
	finalUrl: string;
	method: "HEAD" | "GET";
	/** Set when the request could not be made at all. */
	error?: string;
}

function headerContentType(headers: Headers): string | null {
	const raw = headers.get("content-type");
	if (!raw) return null;
	return raw.split(";")[0]?.trim().toLowerCase() || null;
}

function headerSize(headers: Headers): number | null {
	// A ranged GET reports the whole-object size in content-range; content-length
	// on that response is 1 byte and would be a lie.
	const range = headers.get("content-range");
	const total = range?.match(/\/(\d+)\s*$/)?.[1];
	if (total) return Number(total);
	const len = headers.get("content-length");
	if (!len) return null;
	const n = Number(len);
	return Number.isFinite(n) ? n : null;
}

/**
 * HEAD the URL, falling back to a one-byte ranged GET. The fallback matters:
 * S3 presigned URLs signed for GET reject HEAD with 403, and several CDNs
 * answer 405, neither of which means the media is missing.
 *
 * It sends what `fetchImpl` sends, global fetch by default, which checks no
 * address: for a user's link call verifyMediaLink (verify-media-link.ts),
 * whose fetch refuses private addresses and connects to the address checked.
 */
export async function probeMediaUrl(
	url: string,
	opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<MediaProbe> {
	const doFetch = opts.fetchImpl ?? fetch;
	const timeoutMs = opts.timeoutMs ?? 10_000;

	const attempt = async (method: "HEAD" | "GET"): Promise<MediaProbe> => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const res = await doFetch(url, {
				method,
				redirect: "follow",
				signal: controller.signal,
				...(method === "GET" ? { headers: { Range: "bytes=0-0" } } : {}),
			});
			// Only the status and headers are read. A body left unread holds its
			// connection open, and a server that ignores the Range sends all of it.
			await res.body?.cancel().catch(() => {});
			return {
				ok: res.ok || res.status === 206,
				status: res.status,
				contentType: headerContentType(res.headers),
				sizeBytes: headerSize(res.headers),
				finalUrl: res.url || url,
				method,
			};
		} finally {
			clearTimeout(timer);
		}
	};

	let head: MediaProbe;
	try {
		head = await attempt("HEAD");
	} catch (err) {
		head = {
			ok: false,
			status: 0,
			contentType: null,
			sizeBytes: null,
			finalUrl: url,
			method: "HEAD",
			error: err instanceof Error ? err.message : String(err),
		};
	}

	const headUnsupported =
		!head.ok && (head.status === 0 || [400, 403, 405, 501].includes(head.status));
	if (!headUnsupported) return head;

	try {
		return await attempt("GET");
	} catch (err) {
		return {
			...head,
			method: "GET",
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

/** Content types that are definitely a web page, not a media file. */
const PAGE_TYPES = new Set([
	"text/html",
	"application/xhtml+xml",
	"application/json",
	"text/plain",
	"text/xml",
	"application/xml",
]);

/** A probed content type that is a web page or text, not a media file. */
export function isPageContentType(contentType: string | null): boolean {
	return !!contentType && (PAGE_TYPES.has(contentType) || contentType.startsWith("text/"));
}

/**
 * Opaque binary types. A presigned upload commonly lands as octet-stream, so
 * these pass — the point of the check is to catch a web page, not to demand a
 * perfectly configured CDN.
 */
const OPAQUE_TYPES = new Set([
	"application/octet-stream",
	"binary/octet-stream",
	"application/binary",
]);

export interface ContentTypeVerdict {
	ok: boolean;
	/** Media kind the content type implies, when it implies one. */
	mediaType?: MediaKind;
	reason: string;
}

/**
 * Judge a probed content type, optionally against the media kind the caller
 * claimed. A missing content type is accepted; a wrong one is not.
 * `decodesForSound`: the caller decodes the file and refuses one with no sound
 * (the editor's add), so a video container is fine where audio is expected.
 */
export function contentTypeVerdict(
	contentType: string | null,
	expected?: MediaKind,
	opts?: { decodesForSound?: boolean },
): ContentTypeVerdict {
	const ct = contentType?.toLowerCase().trim() ?? "";
	if (!ct) {
		return { ok: true, reason: "No content type reported; accepting." };
	}
	if (PAGE_TYPES.has(ct) || ct.startsWith("text/")) {
		return {
			ok: false,
			reason: `The URL returns ${ct}, which is a web page, not a media file.`,
		};
	}
	if (OPAQUE_TYPES.has(ct)) {
		return { ok: true, reason: `Opaque binary (${ct}); accepting.` };
	}

	const actual: MediaKind | undefined = ct.startsWith("video/")
		? "video"
		: ct.startsWith("audio/")
			? "audio"
			: ct.startsWith("image/")
				? "image"
				: undefined;

	if (!actual) {
		// Containers whose registered type is not video/*: mp4 under
		// application/mp4, HLS playlists, Matroska from some CDNs.
		if (
			ct === "application/mp4" ||
			ct === "application/x-mpegurl" ||
			ct === "application/vnd.apple.mpegurl" ||
			ct === "application/ogg"
		) {
			return { ok: true, reason: `Media container (${ct}); accepting.` };
		}
		return {
			ok: false,
			reason: `The URL returns ${ct}, which is not video, audio, or an image.`,
		};
	}

	// Sound in a video container. An .mp4 or .mov that holds only audio (a voice
	// memo, a call recording, an audio-only export) is served as video/*, and
	// the content type cannot say which streams are inside. Refusing it here
	// left no way to add such a file as audio: the agent's only route was to
	// add it as a video and move the clip to an audio track. Only for a caller
	// that decodes the file and checks it has sound (the editor's add): a
	// server ingest (verifyMediaLink) cannot look inside, and a silent video
	// filed as audio would fail later, in a transcript or an export.
	if (expected === "audio" && actual === "video" && opts?.decodesForSound) {
		return {
			ok: true,
			mediaType: "audio",
			reason: `Video container (${ct}); its sound is used.`,
		};
	}

	if (expected && actual !== expected) {
		return {
			ok: false,
			mediaType: actual,
			reason: `You asked for ${expected}, but the URL returns ${ct} (${actual}).`,
		};
	}

	return { ok: true, mediaType: actual, reason: `Content type ${ct}.` };
}
