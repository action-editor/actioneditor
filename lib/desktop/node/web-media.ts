/**
 * A media file from a public address, saved into a folder on this computer:
 * what the desktop app does for an RSS item's or a web page's media, so the
 * editor can transcribe and cut it like any other file here. An account's
 * server does the same into the owner's storage (lib/rss/ingest.ts).
 *
 * Every request goes through requestPublicUrl: public addresses only, sent to
 * the address that was checked, redirects followed by hand and each checked
 * again, no cookies. The answer must be audio, video or an image by its
 * content type (or by its extension when the type says nothing). The file is
 * written beside its final name and renamed when whole, so a stopped download
 * leaves nothing that looks finished. The same address saves to the same
 * name, so asking twice downloads once. Node only.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type PublicRequestDeps, requestPublicUrl, RssFetchError } from "../../rss/public-url";

/**
 * No cap of ours on a file this computer saves for itself: the disk is the
 * limit (WEB_MEDIA_DISK_RESERVE stays free). A caller may still pass one.
 */
export const WEB_MEDIA_MAX_BYTES = Number.POSITIVE_INFINITY;
/** Room left on the disk after the file is saved: 2 GB (the editor's own storage stops working below that). */
export const WEB_MEDIA_DISK_RESERVE = 2 * 1024 * 1024 * 1024;

const EXT_KIND: Record<string, "video" | "audio" | "image"> = {
	mp4: "video",
	m4v: "video",
	mov: "video",
	webm: "video",
	mkv: "video",
	mp3: "audio",
	m4a: "audio",
	wav: "audio",
	aac: "audio",
	flac: "audio",
	ogg: "audio",
	png: "image",
	jpg: "image",
	jpeg: "image",
	gif: "image",
	webp: "image",
};

const TYPE_EXT: Record<string, string> = {
	"video/mp4": "mp4",
	"video/quicktime": "mov",
	"video/webm": "webm",
	"video/x-matroska": "mkv",
	"video/x-m4v": "m4v",
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/mp4": "m4a",
	"audio/x-m4a": "m4a",
	"audio/aac": "aac",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/flac": "flac",
	"audio/ogg": "ogg",
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
};

export interface SavedWebMedia {
	file: string;
	name: string;
	size: number;
	type: string;
	kind: "video" | "audio" | "image";
	/** True when the file was already there from an earlier save of the same address. */
	reused: boolean;
}

/** A name a folder on any system accepts: no separators, no control characters, not too long. */
export function safeFileBase(raw: string, fallback = "media"): string {
	const cleaned = Array.from(raw.normalize("NFKC"), (ch) => ((ch.codePointAt(0) ?? 0) < 32 || ch === "\u007f" ? " " : ch))
		.join("")
		.replace(/[<>:"/\\|?*]+/g, " ")
		.replace(/\s+/g, " ")
		.replace(/^[ .]+|[ .]+$/g, "")
		.slice(0, 80)
		.trim();
	return cleaned || fallback;
}

function extOf(pathname: string): string {
	const m = /\.([a-z0-9]{2,5})$/i.exec(pathname);
	return m ? m[1].toLowerCase() : "";
}

/** The extension and kind a download is saved as, or null when it is not audio, video or an image. */
export function webMediaKind(url: URL, contentType: string | null): { ext: string; kind: "video" | "audio" | "image"; type: string } | null {
	const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
	const urlExt = extOf(url.pathname);
	const major = type.split("/")[0];
	if (major === "video" || major === "audio" || major === "image") {
		const ext = EXT_KIND[urlExt] === major ? urlExt : TYPE_EXT[type];
		// A type with no extension of ours (image/svg+xml, video/3gpp…): not one the editor's local files take.
		return ext ? { ext, kind: major, type } : null;
	}
	// No useful type (a storage bucket answering application/octet-stream): the address decides.
	if ((type === "" || type === "application/octet-stream" || type === "binary/octet-stream") && EXT_KIND[urlExt]) {
		const kind = EXT_KIND[urlExt];
		const known = Object.entries(TYPE_EXT).find(([, e]) => e === urlExt)?.[0];
		return { ext: urlExt, kind, type: known ?? `${kind}/${urlExt}` };
	}
	return null;
}

export interface DownloadWebMediaOptions {
	url: string;
	/** The folder to save into; made if missing. */
	dir: string;
	/** What to call the file (an item's or page's title); the address's own file name when absent. */
	name?: string | null;
	maxBytes?: number;
	/** Covers each request up to its headers. */
	headerTimeoutMs?: number;
	/** The longest gap between two pieces of the body. */
	stallTimeoutMs?: number;
	maxRedirects?: number;
	/** Free bytes on the folder's disk; `fs.statfsSync` by default. Tests only. */
	freeBytes?: (dir: string) => number | null;
	/** Stand-ins for the resolver and the socket. Tests only. */
	net?: PublicRequestDeps;
}

function freeBytesOf(dir: string): number | null {
	try {
		const s = fs.statfsSync(dir);
		return Number(s.bavail) * Number(s.bsize);
	} catch {
		return null;
	}
}

export async function downloadWebMedia(opts: DownloadWebMediaOptions): Promise<SavedWebMedia> {
	const maxBytes = opts.maxBytes ?? WEB_MEDIA_MAX_BYTES;
	const headerTimeoutMs = opts.headerTimeoutMs ?? 30_000;
	const stallTimeoutMs = opts.stallTimeoutMs ?? 60_000;
	const maxRedirects = opts.maxRedirects ?? 5;
	const first = new URL(opts.url);
	const hash = createHash("sha256").update(first.toString()).digest("hex").slice(0, 8);
	const base = safeFileBase(opts.name || decodeURIComponent(path.posix.basename(first.pathname)).replace(/\.[a-z0-9]{2,5}$/i, ""));
	fs.mkdirSync(opts.dir, { recursive: true });

	// The same address was saved before: its name starts the same and ends in the address's hash.
	const prefix = `${base} ${hash}.`;
	const have = fs.readdirSync(opts.dir).find((f) => f.startsWith(prefix) && !f.endsWith(".part"));
	if (have) {
		const file = path.join(opts.dir, have);
		const size = fs.statSync(file).size;
		const ext = extOf(have);
		const kind = EXT_KIND[ext];
		if (size > 0 && kind) {
			const type = Object.entries(TYPE_EXT).find(([, e]) => e === ext)?.[0] ?? `${kind}/${ext}`;
			return { file, name: have, size, type, kind, reused: true };
		}
	}

	let current = first;
	for (let hop = 0; hop <= maxRedirects; hop++) {
		const controller = new AbortController();
		let timer = setTimeout(() => controller.abort(new RssFetchError("The site took too long to answer", 504)), headerTimeoutMs);
		let partial: string | null = null;
		try {
			const res = await requestPublicUrl(current, { headers: { Accept: "video/*, audio/*, image/*, */*;q=0.5", "User-Agent": "ExtensibleContentRSS/1.0" }, signal: controller.signal }, opts.net);
			if (res.status >= 300 && res.status < 400) {
				const location = res.headers.get("location");
				await res.body?.cancel().catch(() => {});
				if (!location) throw new RssFetchError("The site sent a redirect with no address", 502);
				current = new URL(location, current);
				continue;
			}
			if (res.status !== 200) {
				await res.body?.cancel().catch(() => {});
				throw new RssFetchError(`The media file returned HTTP ${res.status}`, res.status);
			}
			const found = webMediaKind(current, res.headers.get("content-type")) ?? webMediaKind(first, res.headers.get("content-type"));
			if (!found) {
				await res.body?.cancel().catch(() => {});
				throw new RssFetchError("That address is not a video, audio or image file", 415);
			}
			const declared = Number(res.headers.get("content-length") ?? "");
			if (Number.isFinite(declared) && declared > maxBytes) {
				await res.body?.cancel().catch(() => {});
				throw new RssFetchError("That file is larger than the size allowed", 413);
			}
			const free = (opts.freeBytes ?? freeBytesOf)(opts.dir);
			if (free !== null && Number.isFinite(declared) && declared > 0 && free - declared < WEB_MEDIA_DISK_RESERVE) {
				await res.body?.cancel().catch(() => {});
				throw new RssFetchError("There is not enough room on this computer's disk for that file", 507);
			}
			if (!res.body) throw new RssFetchError("The media file came back empty", 502);

			const name = `${prefix}${found.ext}`;
			const file = path.join(opts.dir, name);
			partial = `${file}.part`;
			const out = fs.createWriteStream(partial);
			let size = 0;
			const reader = res.body.getReader();
			try {
				for (;;) {
					clearTimeout(timer);
					timer = setTimeout(() => controller.abort(new RssFetchError("The download stopped arriving", 504)), stallTimeoutMs);
					const { done, value } = await reader.read();
					if (done) break;
					size += value.byteLength;
					if (size > maxBytes) throw new RssFetchError("That file is larger than the size allowed", 413);
					// A site that did not say the size: stop before the disk is full.
					if (free !== null && free - size < WEB_MEDIA_DISK_RESERVE) throw new RssFetchError("There is not enough free disk space to save that file", 507);
					if (!out.write(value)) await new Promise<void>((resolve) => out.once("drain", resolve));
				}
			} finally {
				await new Promise<void>((resolve) => out.end(resolve));
			}
			if (size === 0) throw new RssFetchError("The media file came back empty", 502);
			if (Number.isFinite(declared) && declared > 0 && size < declared) throw new RssFetchError("The download ended before the whole file arrived", 502);
			fs.renameSync(partial, file);
			partial = null;
			return { file, name, size, type: found.type, kind: found.kind, reused: false };
		} catch (err) {
			if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
			throw err;
		} finally {
			clearTimeout(timer);
			if (partial) fs.rmSync(partial, { force: true });
		}
	}
	throw new RssFetchError("Too many redirects", 502);
}
