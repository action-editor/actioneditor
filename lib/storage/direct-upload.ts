/**
 * Sending a file to an upload address a storage offered (an account store's
 * `"put"` offer, a destination upload): PUT or POST of the bytes, a
 * multipart form when the provider wants one, or Xet's chunked upload. Every
 * client that uploads to such an address goes through here, so a provider
 * with a new shape needs no change in them.
 *
 * Browser-safe: plain fetch, and for Xet Hugging Face's library, loaded only
 * when an offer asks for it.
 */

import type { DirectUploadForm } from "@/lib/storage/providers/writer";

export interface DirectUploadAddress {
	upload_url: string;
	upload_method: "PUT" | "POST";
	upload_headers: Record<string, string>;
	/** Present: send a multipart form, its fields first, then the file. */
	upload_form?: DirectUploadForm;
}

/**
 * An offer whose headers carry this is not an address to send bytes to: the
 * file goes to Xet storage (Hugging Face's chunked, deduplicating store), which
 * has no single request for a file. `upload_url` is then the base Hugging
 * Face's library asks for its two Hub requests (a pass to the Xet storage, and
 * adding the file), and the headers name the repository, the path and the
 * token it sends. A sender that cannot speak it (an agent with an HTTP client)
 * must not be handed such an offer as it is: `isXetUpload` tells, and
 * `xetRelayOf` gives the address of this site that takes the bytes in one
 * request and uploads them itself, when the offer names one.
 */
export const XET_UPLOAD_PROTOCOL = "xet";
export const XET_UPLOAD_HEADERS = {
	protocol: "x-ae-upload-protocol",
	repo: "x-ae-xet-repo",
	path: "x-ae-xet-path",
	/** A path of this site that takes the file's bytes as one POST, with the offer's Authorization. */
	relay: "x-ae-upload-relay",
	/** The largest file that address takes, in bytes. */
	relayMax: "x-ae-upload-relay-max",
} as const;

function headerOf(headers: Record<string, string>, name: string): string {
	const want = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === want) return v;
	return "";
}

/** Whether an offer's file must be sent as a Xet upload, which only this module's sender does. */
export function isXetUpload(to: { upload_headers?: Record<string, string> | null }): boolean {
	return headerOf(to.upload_headers ?? {}, XET_UPLOAD_HEADERS.protocol) === XET_UPLOAD_PROTOCOL;
}

/**
 * For a sender that cannot speak Xet: where it POSTs the file's bytes
 * instead, with what header, and how large the file may be. Null when the
 * offer names no such address.
 */
export function xetRelayOf(to: { upload_headers?: Record<string, string> | null }): { path: string; authorization: string; maxBytes: number } | null {
	const headers = to.upload_headers ?? {};
	const path = headerOf(headers, XET_UPLOAD_HEADERS.relay);
	const maxBytes = Number(headerOf(headers, XET_UPLOAD_HEADERS.relayMax));
	const authorization = headerOf(headers, "authorization");
	if (!isXetUpload(to) || !path.startsWith("/") || !authorization || !(maxBytes > 0)) return null;
	return { path, authorization, maxBytes };
}

/**
 * The Xet upload: Hugging Face's library cuts the file in chunks, sends the
 * ones the store lacks, and adds the file. Answers like a fetch would, so
 * callers check `ok` as for any other shape.
 */
async function sendXetUpload(to: DirectUploadAddress, file: Blob, opts: { signal?: AbortSignal }): Promise<Response> {
	const repo = headerOf(to.upload_headers, XET_UPLOAD_HEADERS.repo);
	const accessToken = headerOf(to.upload_headers, "authorization").replace(/^Bearer\s+/i, "");
	let path = "";
	try {
		path = decodeURIComponent(headerOf(to.upload_headers, XET_UPLOAD_HEADERS.path));
	} catch {
		// Left empty: refused below.
	}
	if (!repo || !path || !accessToken) return new Response("That upload address is incomplete.", { status: 400 });
	const base = typeof location === "undefined" ? undefined : location.href;
	const hubUrl = new URL(to.upload_url, base).href.replace(/\/+$/, "");
	const { uploadFilesWithProgress } = await import("@huggingface/hub");
	try {
		let refused = false;
		for await (const event of uploadFilesWithProgress({ repo, hubUrl, accessToken, files: [{ path, content: file }], useXet: true, abortSignal: opts.signal })) {
			// A file the Hub would not add is reported, not thrown.
			if (event.event === "fileProgress" && event.state === "error") refused = true;
		}
		return refused ? new Response("Hugging Face did not add the file.", { status: 422 }) : new Response(null, { status: 200 });
	} catch (err) {
		const status = (err as { statusCode?: unknown } | null)?.statusCode;
		// An answer that refused: the caller reads it as it would a failed PUT. Anything else could not be made.
		if (typeof status === "number" && status >= 400 && status <= 599) return new Response(err instanceof Error ? err.message : "The upload was refused.", { status });
		throw err;
	}
}

/** Sends the file; the provider's answer, for the caller to check. Throws only when the request could not be made. */
export function sendDirectUpload(to: DirectUploadAddress, file: Blob, opts: { name?: string; signal?: AbortSignal } = {}): Promise<Response> {
	if (isXetUpload(to)) return sendXetUpload(to, file, opts);
	if (!to.upload_form) {
		return fetch(to.upload_url, { method: to.upload_method, headers: to.upload_headers, body: file, signal: opts.signal });
	}
	const form = new FormData();
	for (const [k, v] of Object.entries(to.upload_form.fields)) form.append(k, v);
	form.append(to.upload_form.file, file, opts.name ?? (file instanceof File ? file.name : "file"));
	// The browser sets the multipart Content-Type with its boundary: never pass one.
	const headers = Object.fromEntries(Object.entries(to.upload_headers).filter(([k]) => k.toLowerCase() !== "content-type"));
	return fetch(to.upload_url, { method: to.upload_method, headers, body: form, signal: opts.signal });
}

/**
 * Sending a file that is to land in HighLevel (an upload route's
 * `target: "ghl"`, the My Files target, `/api/ghl/media/upload-target`).
 * `upload_url` is this site's own relay with a signed ticket
 * (integrations/highlevel/upload-relay.ts): the body is the file's bytes and
 * nothing else, and the server streams them to HighLevel with the token it
 * keeps. No HighLevel address or token ever reaches a tab.
 *
 * The answer is `{ url, fileId, name, location_id }`. Throws only when the
 * request could not be made.
 */
export function sendHighLevelUpload(
	to: { upload_url: string },
	file: Blob,
	opts: {
		/** The name HighLevel lists the file by. */
		name: string;
		/** The file's own name (its extension tells HighLevel the type). Defaults to `name`. */
		filename?: string;
		/** A folder of the same location, other than the one the target was given for. */
		parentId?: string | null;
		contentType?: string;
		signal?: AbortSignal;
	},
): Promise<Response> {
	const query = new URLSearchParams({ name: opts.name, filename: opts.filename ?? opts.name, size: String(file.size) });
	if (opts.parentId) query.set("parent_id", opts.parentId);
	return fetch(`${to.upload_url}${to.upload_url.includes("?") ? "&" : "?"}${query}`, {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": opts.contentType || file.type || "application/octet-stream",
		},
		body: file,
		signal: opts.signal,
	});
}

/** {@link sendHighLevelUpload} for a screen that shows how far the file is: fetch can't say. Resolves with the answer's JSON, or throws with its error. */
export function sendHighLevelUploadWithProgress(
	to: { upload_url: string },
	file: Blob,
	opts: { name: string; contentType?: string; signal?: AbortSignal; onProgress: (sent: number) => void },
): Promise<{ url: string; fileId: string }> {
	const query = new URLSearchParams({ name: opts.name, filename: opts.name, size: String(file.size) });
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		const stop = () => xhr.abort();
		const fail = (error: unknown) => {
			opts.signal?.removeEventListener("abort", stop);
			reject(error);
		};
		xhr.open("POST", `${to.upload_url}${to.upload_url.includes("?") ? "&" : "?"}${query}`);
		xhr.setRequestHeader("Accept", "application/json");
		xhr.setRequestHeader("Content-Type", opts.contentType || file.type || "application/octet-stream");
		xhr.upload.onprogress = (e) => opts.onProgress(e.loaded);
		xhr.onerror = () => fail(new Error("The upload was cut off. Check your connection and try again."));
		xhr.onabort = () => fail(new DOMException("Stopped", "AbortError"));
		xhr.onload = () => {
			let answer: { url?: string; fileId?: string; error?: string } = {};
			try {
				answer = JSON.parse(xhr.responseText);
			} catch {
				// A host's own error page: the status says enough.
			}
			if (xhr.status < 200 || xhr.status > 299) return fail(new Error(answer.error ?? `The upload failed (${xhr.status}).`));
			if (!answer.url) return fail(new Error("The file was sent, but HighLevel gave no address for it. Open Choose file again in a minute: it may be in the list."));
			opts.signal?.removeEventListener("abort", stop);
			resolve({ url: answer.url, fileId: answer.fileId ?? "" });
		};
		if (opts.signal?.aborted) return fail(new DOMException("Stopped", "AbortError"));
		opts.signal?.addEventListener("abort", stop, { once: true });
		xhr.send(file);
	});
}
