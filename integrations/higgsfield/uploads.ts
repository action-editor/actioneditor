/**
 * Uploading an input to Higgsfield, for a file its servers could not download themselves
 * (docs.higgsfield.ai/docs/concepts/file-uploads).
 *
 * Two calls: `POST /files/generate-upload-url` with the person's key and the file's content
 * type, then a `PUT` of the bytes to the storage address it answers, with every header it
 * answers and **no** Higgsfield credential. The answer's `public_url` is what a model field
 * takes. Higgsfield keeps an uploaded file for up to seven days and has no call that lists or
 * deletes one.
 *
 * Which inputs are uploaded is core's call, not this file's: `ProviderSubmitContext.readInput`
 * answers the bytes for an address only this app can read (or one that expires), and null for
 * one Higgsfield can fetch. No Node, no Supabase.
 */
import { type FetchLike, ProviderError, type ProviderInputFile, type ProviderSecrets, type ProviderSubmitContext } from "@/lib/generators/types";
import { higgsfieldCall, httpsUrl, obj, str } from "./client";
import type { MediaRef } from "./requests";

/** The content types the upload call documents. `image/jpg` and `audio/x-wav` are its own aliases and are not sent. */
export const UPLOAD_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "audio/wav", "video/mp4"] as const;
export type UploadContentType = (typeof UPLOAD_CONTENT_TYPES)[number];

const ALIASES: Record<string, UploadContentType> = {
	"image/jpg": "image/jpeg",
	"image/pjpeg": "image/jpeg",
	"audio/x-wav": "audio/wav",
	"audio/wave": "audio/wav",
	"audio/vnd.wave": "audio/wav",
};

/** All of one submit's reads and uploads must end inside this, so the submit itself still fits in the route's run. */
export const UPLOAD_BUDGET_MS = 25_000;

const ascii = (bytes: Uint8Array, at: number, length: number): string => String.fromCharCode(...bytes.subarray(at, at + length));

/** What a file is from its first bytes: one of the upload types, "other" for a known file that is not one, or null. */
function sniff(buffer: ArrayBuffer): UploadContentType | "other" | null {
	const b = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 16));
	if (b.length < 12) return null;
	if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
	if (b[0] === 0x89 && ascii(b, 1, 3) === "PNG") return "image/png";
	if (ascii(b, 0, 4) === "GIF8") return "image/gif";
	if (ascii(b, 0, 4) === "RIFF") {
		const form = ascii(b, 8, 4);
		return form === "WEBP" ? "image/webp" : form === "WAVE" ? "audio/wav" : "other";
	}
	if (ascii(b, 4, 4) === "ftyp") {
		const brand = ascii(b, 8, 4);
		// QuickTime, HEIC / AVIF pictures and M4A sound share the box layout and are not MP4 video.
		if (/^(qt {2}|heic|heix|hevc|mif1|msf1|avif|avis|M4A |M4B )$/.test(brand)) return "other";
		return "video/mp4";
	}
	if (ascii(b, 0, 3) === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return "other";
	return null;
}

/**
 * The content type an upload is declared with: what the bytes say, else what the storage said.
 * Null when the file is not one Higgsfield's upload takes.
 */
export function uploadContentType(file: ProviderInputFile): UploadContentType | null {
	const seen = sniff(file.bytes);
	if (seen === "other") return null;
	if (seen) return seen;
	const stated = (file.mime ?? "").split(";")[0].trim().toLowerCase();
	const type = ALIASES[stated] ?? stated;
	return (UPLOAD_CONTENT_TYPES as readonly string[]).includes(type) ? (type as UploadContentType) : null;
}

const WRONG_TYPE =
	"Higgsfield takes an uploaded file only as a JPEG, PNG, WebP or GIF picture, a WAV sound or an MP4 video. Convert this file, or use a public link to it.";

/** A storage address a PUT may go to: https on a named public host, with no user name or password. */
function storageUrl(v: unknown): string | undefined {
	const url = httpsUrl(v);
	if (!url) return undefined;
	const { hostname, username, password } = new URL(url);
	if (username || password) return undefined;
	if (hostname === "localhost" || hostname.endsWith(".local") || hostname.endsWith(".localhost") || hostname.endsWith(".internal") || /^[\d.]+$/.test(hostname) || hostname.includes(":")) {
		return undefined;
	}
	return url;
}

/** The headers the PUT carries: the ones Higgsfield answered, never a credential of ours. */
function uploadHeaders(raw: unknown, contentType: string): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(obj(raw))) {
		if (typeof value !== "string" || /[\r\n]/.test(name) || /[\r\n]/.test(value)) continue;
		if (/^(authorization|cookie|hf-api-key|hf-secret|host)$/i.test(name)) continue;
		headers[name] = value;
	}
	// The SDK's fallback when the answer has no headers.
	if (!Object.keys(headers).some((name) => name.toLowerCase() === "content-type")) headers["Content-Type"] = contentType;
	return headers;
}

/**
 * Upload one file to Higgsfield and return the address a model field takes.
 * Throws `invalid_request` for a file type the upload does not take.
 */
export async function uploadInput(secrets: ProviderSecrets, file: ProviderInputFile, fetchImpl: FetchLike = fetch, opts: { timeoutMs?: number } = {}): Promise<string> {
	const contentType = uploadContentType(file);
	if (!contentType) throw new ProviderError("invalid_request", WRONG_TYPE);
	const timeoutMs = Math.max(1_000, opts.timeoutMs ?? UPLOAD_BUDGET_MS);
	const started = Date.now();

	const answer = obj(await higgsfieldCall(secrets, { method: "POST", path: "/files/generate-upload-url", body: { content_type: contentType }, timeoutMs }, fetchImpl));
	const uploadUrl = storageUrl(answer.upload_url);
	const publicUrl = httpsUrl(answer.public_url);
	if (!uploadUrl || !publicUrl) throw new ProviderError("unavailable", "Higgsfield gave no address to upload the file to. Try again.");
	// "The content type used for the upload must match the value used to create the presigned URL."
	const headers = uploadHeaders(answer.upload_headers, str(answer.content_type) ?? contentType);

	let res: Response;
	try {
		res = await fetchImpl(uploadUrl, {
			method: "PUT",
			headers,
			body: file.bytes,
			// Not followed: a redirect is no "ok" below. "error" would be the word for it, and the site's host refuses that one.
			redirect: "manual",
			signal: AbortSignal.timeout(Math.max(1_000, timeoutMs - (Date.now() - started))),
		});
		await res.body?.cancel().catch(() => {});
	} catch {
		throw new ProviderError("unavailable", "The file could not be uploaded to Higgsfield in time. Try again, or use a smaller file.");
	}
	if (!res.ok) throw new ProviderError("unavailable", "Higgsfield's storage did not take the file. Try again.", res.status);
	return publicUrl;
}

/**
 * Replace every input Higgsfield could not fetch with an upload of it. `body` is changed in
 * place; an address named twice is read and uploaded once. Returns how many were uploaded.
 */
export async function uploadUnreachableInputs(
	body: Record<string, unknown>,
	media: readonly MediaRef[],
	secrets: ProviderSecrets,
	ctx: Pick<ProviderSubmitContext, "readInput">,
	fetchImpl?: FetchLike,
): Promise<number> {
	if (!ctx.readInput || media.length === 0) return 0;
	const deadline = Date.now() + UPLOAD_BUDGET_MS;
	const left = () => {
		const ms = deadline - Date.now();
		if (ms < 1_000) throw new ProviderError("unavailable", "Your files took too long to send to Higgsfield. Try again with smaller files, or use public links.");
		return ms;
	};
	const done = new Map<string, string>();
	let uploaded = 0;
	for (const ref of media) {
		const holder = ref.index === undefined ? body : (body[ref.key] as unknown[]);
		const slot = ref.index === undefined ? ref.key : ref.index;
		const address = (holder as Record<string | number, unknown>)[slot];
		if (typeof address !== "string") continue;
		let sent = done.get(address);
		if (sent === undefined) {
			const file = await ctx.readInput(address, { timeoutMs: left() });
			sent = file ? await uploadInput(secrets, file, fetchImpl, { timeoutMs: left() }) : address;
			if (file) uploaded++;
			done.set(address, sent);
		}
		(holder as Record<string | number, unknown>)[slot] = sent;
	}
	return uploaded;
}
