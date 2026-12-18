/**
 * A media file at a public address, downloaded by this computer.
 *
 * Two ways, the first that works: the desktop app saves it into its library
 * folder ("Web media/Added by URL", lib/desktop/node/web-media.ts) and the
 * file is read back from there, which works for any public address; or the
 * tab fetches it, which works only where the site lets a browser read the
 * file (`Access-Control-Allow-Origin`). The tab's request carries no cookies.
 * Neither has a size cap of ours. An answer that is a web page is refused.
 *
 * A document (pullDocumentToThisComputer) takes the same two ways, at most
 * MAX_DOCUMENT_BYTES, and is read as text before anything is stored.
 */

import { desktopBridge } from "@/lib/desktop/bridge";
import { type CheckedDocument, checkDocument, documentTooLarge, MAX_DOCUMENT_BYTES } from "@/lib/doc-parse/check-document";
import { contentTypeVerdict, type MediaKind } from "@/lib/mcp/classify-media-link";
import { TAB_CANNOT_READ, tabFetchTarget } from "@/lib/rss/tab-fetch";
import { addLocalDesktopFile, getLocalFile } from "./local-sources";

const TYPE_BY_EXT: Record<string, string> = {
	mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska",
	mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", aac: "audio/aac", flac: "audio/flac",
	jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
};
const EXT_BY_TYPE: Record<string, string> = { "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav", "audio/ogg": "ogg", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

/** The last path part of an address when it has a file extension, else "". */
function nameFromUrl(url: string): string {
	try {
		const last = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? "");
		return /\.[a-z0-9]{2,5}$/i.test(last) ? last : "";
	} catch {
		return "";
	}
}

/**
 * The name and type the upload is given. The type decides where storage puts
 * a file, so one the answer did not name is read from the extension.
 */
export function pulledFileNameAndType(opts: { url: string; name: string; answeredType: string | null; mediaType: string }): { name: string; type: string } {
	const fromUrl = nameFromUrl(opts.url);
	const answered = (opts.answeredType ?? "").split(";")[0].trim().toLowerCase();
	const extOf = (n: string) => /\.([a-z0-9]{2,5})$/i.exec(n)?.[1]?.toLowerCase() ?? "";
	let type = /^(video|audio|image)\//.test(answered) ? answered : "";
	if (!type) type = TYPE_BY_EXT[extOf(opts.name)] ?? TYPE_BY_EXT[extOf(fromUrl)] ?? "";
	if (!type) type = opts.mediaType === "audio" ? "audio/mpeg" : opts.mediaType === "image" ? "image/jpeg" : "video/mp4";
	const ext = extOf(opts.name) || extOf(fromUrl) || EXT_BY_TYPE[type] || "bin";
	const base = (opts.name || fromUrl || "file").replace(/\.[a-z0-9]{2,5}$/i, "").trim() || "file";
	return { name: `${base}.${ext}`, type };
}

export async function pullFileToThisComputer(url: string, opts: { name: string; mediaType: string; expected?: MediaKind; signal?: AbortSignal }): Promise<{ file: File; via: "desktop" | "direct" }> {
	const target = tabFetchTarget(url);
	if ("error" in target) throw new Error(target.error);
	let failure: string | null = null;

	const save = desktopBridge()?.web?.saveMedia;
	if (typeof save === "function") {
		const saved = await save(url, { name: opts.name || null, folder: "Added by URL" }).catch((e): { ok: false; error: string } => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
		if (saved.ok) {
			const row = await addLocalDesktopFile({ linkId: saved.link.id, name: saved.link.name, size: saved.link.size, type: saved.link.type, folder: "Added by URL" });
			const local = row ? await getLocalFile(row.id) : null;
			if (local) {
				const verdict = contentTypeVerdict(saved.link.type || null, opts.expected);
				if (!verdict.ok) throw new Error(verdict.reason);
				const named = pulledFileNameAndType({ url, name: opts.name || saved.link.name, answeredType: local.type || saved.link.type, mediaType: opts.mediaType });
				return { file: new File([local], named.name, { type: named.type }), via: "desktop" };
			}
			failure = "The desktop app saved the file but this window could not read it back";
		} else {
			failure = saved.error;
		}
	}

	try {
		const res = await askFromThisTab(target.url, opts.signal);
		const verdict = contentTypeVerdict((res.headers.get("content-type") ?? "").split(";")[0].trim() || null, opts.expected);
		if (!verdict.ok) {
			await res.body?.cancel().catch(() => {});
			throw new Error(verdict.reason);
		}
		const blob = await res.blob();
		if (!blob.size) throw new Error("The file's address answered with nothing");
		const named = pulledFileNameAndType({ url, name: opts.name, answeredType: res.headers.get("content-type") || blob.type, mediaType: opts.mediaType });
		return { file: new File([blob], named.name, { type: named.type }), via: "direct" };
	} catch (e) {
		throw pullFailure(e, failure);
	}
}

/** The file's answer to this tab, with none of the person's cookies sent. */
async function askFromThisTab(url: URL, signal?: AbortSignal): Promise<Response> {
	const res = await fetch(url.toString(), { method: "GET", mode: "cors", credentials: "omit", redirect: "follow", referrerPolicy: "no-referrer", signal });
	if (res.url) {
		const landed = tabFetchTarget(res.url);
		if ("error" in landed) throw new Error(landed.error);
	}
	if (!res.ok) throw new Error(`The file's address answered ${res.status}`);
	return res;
}

/** What to say when the tab's own way failed too, after the desktop app's (`failure`). */
function pullFailure(e: unknown, failure: string | null): Error {
	if (e instanceof Error && e.name === "AbortError") return e;
	// A CORS refusal arrives as a bare TypeError; the site's own answer says more.
	const said = e instanceof TypeError ? TAB_CANNOT_READ : e instanceof Error ? e.message : String(e);
	return new Error(failure ? `${failure}; ${said}` : said);
}

/** The document at a public address, downloaded by this computer and read as text: refused before it is stored when it is not one. */
export async function pullDocumentToThisComputer(url: string, opts: { name: string; signal?: AbortSignal }): Promise<{ file: File; via: "desktop" | "direct"; document: CheckedDocument }> {
	const target = tabFetchTarget(url);
	if ("error" in target) throw new Error(target.error);
	const keep = async (bytes: ArrayBuffer, contentType: string | null, via: "desktop" | "direct") => {
		const document = await checkDocument({ url, name: opts.name, contentType, bytes });
		return { file: new File([bytes], document.filename, { type: document.contentType }), via, document };
	};

	let failure: string | null = null;
	const bridge = desktopBridge();
	const ask = bridge?.web?.fetchFile;
	if (typeof ask === "function") {
		const got = await ask(url, { maxBytes: MAX_DOCUMENT_BYTES }).catch((e): { ok: false; error: string } => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
		if (got.ok) {
			const raw = atob(got.base64);
			return keep(Uint8Array.from(raw, (ch) => ch.charCodeAt(0)).buffer, got.contentType, "desktop");
		}
		failure = got.error;
	} else if (bridge?.web) {
		failure = "This version of the desktop app cannot download documents: update it";
	}

	let res: Response;
	let bytes: ArrayBuffer;
	try {
		res = await askFromThisTab(target.url, opts.signal);
		if (Number(res.headers.get("content-length")) > MAX_DOCUMENT_BYTES) {
			await res.body?.cancel().catch(() => {});
			throw documentTooLarge();
		}
		bytes = await res.arrayBuffer();
	} catch (e) {
		throw pullFailure(e, failure);
	}
	return keep(bytes, res.headers.get("content-type"), "direct");
}
