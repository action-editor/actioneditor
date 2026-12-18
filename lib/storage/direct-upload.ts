/**
 * Sending a file to an upload address a storage offered (an account store's
 * `"put"` offer, a destination upload): PUT or POST of the bytes, or a
 * multipart form when the provider wants one. Every client that uploads
 * to such an address goes through here, so a provider with a new shape needs
 * no change in them.
 *
 * Browser-safe: plain fetch.
 */

import type { DirectUploadForm } from "@/lib/storage/providers/writer";

export interface DirectUploadAddress {
	upload_url: string;
	upload_method: "PUT" | "POST";
	upload_headers: Record<string, string>;
	/** Present: send a multipart form, its fields first, then the file. */
	upload_form?: DirectUploadForm;
}

/** Sends the file; the provider's answer, for the caller to check. Throws only when the request could not be made. */
export function sendDirectUpload(to: DirectUploadAddress, file: Blob, opts: { name?: string; signal?: AbortSignal } = {}): Promise<Response> {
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
