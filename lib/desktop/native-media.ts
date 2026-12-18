/**
 * Conversions through the desktop app's own FFmpeg, in place of the
 * WebAssembly one in the tab (public/shared/ffmpeg-local.js).
 *
 * `installNativeFfmpeg` wraps the three conversions the editor calls on
 * `window.FFmpegLocal`. Each wrapper sends the file to the app and hands back
 * the same `{ ok, blob }` answer; when the app cannot do it (not the desktop
 * app, FFmpeg or the encoder missing, the request failed) the original
 * function runs exactly as before. The script itself is not edited: it is
 * shared with the browser extension.
 *
 * `coreMediaConverter` is the same for the editor's second FFmpeg module
 * (FFmpegFallback in packages/actioneditor-core): the editor hands it to
 * `setNativeMediaConverter`, since that package cannot import this one.
 */
import { type DesktopMediaEndpoint, type DesktopMediaOperation, desktopBridge } from "./bridge";

let endpoint: Promise<DesktopMediaEndpoint> | null = null;

/** Convert one file on this computer, or null when that cannot be done here. */
export async function nativeConvert(operation: DesktopMediaOperation, blob: Blob, params?: Record<string, string>): Promise<Blob | null> {
	const media = desktopBridge()?.media;
	if (!media) return null;
	try {
		endpoint ??= media.endpoint();
		const at = await endpoint;
		if (!at.ok || !at.operations.includes(operation)) return null;
		const query = params && Object.keys(params).length ? `?${new URLSearchParams(params)}` : "";
		const res = await fetch(`${at.url}/${operation}${query}`, {
			method: "POST",
			headers: { authorization: `Bearer ${at.key}`, "content-type": "application/octet-stream" },
			body: blob,
		});
		if (!res.ok) throw new Error(`FFmpeg on this computer answered ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
		const out = await res.blob();
		return out.size > 0 ? out : null;
	} catch (err) {
		// A key from before the app restarted, or a server that has gone: ask again next time.
		endpoint = null;
		console.warn(`[desktop-media] ${operation} runs in the tab instead:`, err instanceof Error ? err.message : err);
		return null;
	}
}

/** Join pieces that share a format into one file, without encoding again; null when that cannot be done here. */
export async function nativeJoin(segments: Blob[], format: "mp4" | "webm"): Promise<Blob | null> {
	const media = desktopBridge()?.media;
	if (!media || segments.length === 0) return null;
	try {
		endpoint ??= media.endpoint();
		const at = await endpoint;
		if (!at.ok || !at.operations.includes("join")) return null;
		const id = crypto.randomUUID().replace(/-/g, "");
		const headers = { authorization: `Bearer ${at.key}`, "content-type": "application/octet-stream" };
		// One piece a request, in order: the app numbers them as they arrive.
		for (const segment of segments) {
			const res = await fetch(`${at.url}/join/${id}/add?format=${format}`, { method: "POST", headers, body: segment });
			if (!res.ok) throw new Error(`FFmpeg on this computer answered ${res.status} to a piece`);
		}
		const res = await fetch(`${at.url}/join/${id}/finish?format=${format}`, { method: "POST", headers });
		if (!res.ok) throw new Error(`FFmpeg on this computer answered ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
		const out = await res.blob();
		return out.size > 0 ? out : null;
	} catch (err) {
		endpoint = null;
		console.warn("[desktop-media] join runs in the tab instead:", err instanceof Error ? err.message : err);
		return null;
	}
}

/**
 * Where the export engine sends frames to be encoded as H.264 by this
 * computer (packages/actioneditor-core/src/export/desktop-h264.ts), or null
 * outside the desktop app or when its FFmpeg has no H.264 encoder.
 */
export async function desktopH264Endpoint(): Promise<{ url: string; key: string } | null> {
	const media = desktopBridge()?.media;
	if (!media) return null;
	try {
		endpoint ??= media.endpoint();
		const at = await endpoint;
		return at.ok && at.operations.includes("encode") ? { url: at.url, key: at.key } : null;
	} catch {
		endpoint = null;
		return null;
	}
}

/** What FFmpegFallback takes through `setNativeMediaConverter`, or null outside the desktop app. */
export function coreMediaConverter(): {
	convert(operation: "compatible-mp4" | "proxy-low" | "proxy-medium" | "proxy-high" | "frame-jpg" | "frame-png", file: Blob, params?: Record<string, string>): Promise<Blob | null>;
	join(segments: Blob[], format: "mp4" | "webm"): Promise<Blob | null>;
} | null {
	if (!desktopBridge()?.media) return null;
	return { convert: nativeConvert, join: nativeJoin };
}

type Convert = (blob: Blob, onProgress?: (message: string) => void) => Promise<{ ok: boolean; blob?: Blob; error?: string }>;

const WRAPPED: Array<[name: string, operation: DesktopMediaOperation, done: string]> = [
	["convertToMp4", "mp4", "Conversion complete."],
	["convertToM4a", "m4a", "Conversion complete."],
	["extractAudioFromVideo", "audio-m4a", "Audio extract done."],
];

/** Put the native conversions in front of the in-tab ones. Safe to call again, and a no-op in a browser. */
export function installNativeFfmpeg(ffmpegLocal: Record<string, unknown> | undefined | null): void {
	if (!ffmpegLocal || !desktopBridge()?.media) return;
	for (const [name, operation, done] of WRAPPED) {
		const original = ffmpegLocal[name] as (Convert & { __native?: true }) | undefined;
		if (typeof original !== "function" || original.__native) continue;
		const wrapped: Convert & { __native?: true } = async (blob, onProgress) => {
			const out = await nativeConvert(operation, blob);
			if (out) {
				if (typeof onProgress === "function") onProgress(done);
				return { ok: true, blob: out };
			}
			return original(blob, onProgress);
		};
		wrapped.__native = true;
		ffmpegLocal[name] = wrapped;
	}
}

/** For tests: forget the endpoint asked for earlier. */
export function resetNativeMedia(): void {
	endpoint = null;
}
