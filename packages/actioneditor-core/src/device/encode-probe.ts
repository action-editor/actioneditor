/**
 * encode-probe.ts — "can this machine's H.264 encoder actually produce WxH?"
 *
 * These probes started life inside lib/render/export-strategy.ts, private to the
 * generation-run fallback ladder. They are the only honest answer we have to
 * that question, so the export UI needs them too in order to label a resolution
 * as locally renderable rather than guessing from a device tier. Keeping one
 * implementation here avoids the UI and the fallback ladder disagreeing about
 * what the same machine can do.
 *
 * Every probe fails *open*: when the WebCodecs APIs are missing it returns
 * `true`, so a browser we cannot interrogate is never blocked from an export
 * the runtime ladder might well complete.
 */

/**
 * Bits per pixel per frame target. Tuned so 1080p30 lands at ~12 Mbps (our
 * historical flat default) and higher resolutions scale up proportionally
 * instead of staying starved: 720p≈5.5, 1080p≈12, 1440p≈22, 2160p(4K)≈50 Mbps.
 */
const BITS_PER_PIXEL_PER_FRAME = 0.2;
/** Floor keeps low-res legible; ceiling avoids runaway 4K files / encoder caps. */
const MIN_BITRATE_KBPS = 4_000;
const MAX_BITRATE_KBPS = 45_000;

/**
 * Recommend an H.264 video bitrate (kbps) for a target resolution so perceived
 * quality scales with pixel count rather than a flat rate (a flat 12 Mbps makes
 * 4K look soft while over-spending on 720p). Clamped to sane bounds.
 *
 * Lives beside the probes because a capability probe is only meaningful at the
 * bitrate we would really ask for — probing 4K at 12 Mbps would answer a
 * question we never pose in production.
 */
export function recommendedVideoBitrateKbps(
	width: number,
	height: number,
	frameRate = 30,
): number {
	const pixels = Math.max(1, Math.round(width) * Math.round(height));
	const bps = pixels * Math.max(1, frameRate) * BITS_PER_PIXEL_PER_FRAME;
	const kbps = Math.round(bps / 1000);
	return Math.min(Math.max(kbps, MIN_BITRATE_KBPS), MAX_BITRATE_KBPS);
}

/** The codec string every probe and every H.264 export configures. */
export const PROBE_CODEC = "avc1.640033";

/** Short side (px) at/above which we don't trust `isConfigSupported` alone. */
export const REAL_ENCODE_VERIFY_SHORT_SIDE = 1440;
/** Bound on the one-frame verification encode so a wedged encoder can't stall. */
const REAL_ENCODE_PROBE_TIMEOUT_MS = 4000;

/** Cache of encoder-capability probes for the run, keyed by `${w}x${h}`. */
const encodableProbeCache = new Map<string, boolean>();

/** Drop memoized probe results. Call when the run (or the cached ceiling) resets. */
export function resetEncodeProbeCache(): void {
	encodableProbeCache.clear();
}

/**
 * Cheap static capability check via `VideoEncoder.isConfigSupported` (hardware,
 * then software). Returns true when the API is unavailable so it never blocks an
 * export the runtime ladder could still complete.
 */
export async function staticEncodable(
	width: number,
	height: number,
): Promise<boolean> {
	if (typeof VideoEncoder === "undefined") return true;
	try {
		const config = {
			codec: PROBE_CODEC,
			width,
			height,
			bitrate: recommendedVideoBitrateKbps(width, height) * 1000,
			framerate: 30,
		};
		const hw = await VideoEncoder.isConfigSupported({
			...config,
			hardwareAcceleration: "prefer-hardware",
		});
		if (hw.supported === true) return true;
		const sw = await VideoEncoder.isConfigSupported({
			...config,
			hardwareAcceleration: "prefer-software",
		});
		return sw.supported === true;
	} catch {
		return true;
	}
}

/**
 * Actually encode one frame at WxH and confirm the encoder emits a non-empty
 * chunk. `isConfigSupported` is known to over-report support for portrait / very
 * high resolutions on some hardware (it reports "supported" but then produces an
 * empty/black stream), so this catches the case the static probe misses. Tries
 * hardware then software; returns false only when a real encode genuinely fails
 * (that steps resolution down to a size that works). Returns true when the APIs
 * are unavailable so it can never block a viable export.
 */
export async function realEncodeVerify(
	width: number,
	height: number,
): Promise<boolean> {
	if (
		typeof VideoEncoder === "undefined" ||
		typeof VideoFrame === "undefined" ||
		typeof OffscreenCanvas === "undefined"
	) {
		return true;
	}

	const attempt = async (
		acceleration: "prefer-hardware" | "prefer-software",
	): Promise<boolean> => {
		let frame: VideoFrame | null = null;
		let encoder: VideoEncoder | null = null;
		try {
			const canvas = new OffscreenCanvas(width, height);
			const ctx = canvas.getContext("2d");
			if (!ctx) return true; // can't build a probe frame — don't block.
			// Non-uniform content so a broken encoder can't trivially "succeed".
			ctx.fillStyle = "#202020";
			ctx.fillRect(0, 0, width, height);
			ctx.fillStyle = "#c0c0c0";
			ctx.fillRect(0, 0, Math.max(2, width >> 1), Math.max(2, height >> 1));
			frame = new VideoFrame(canvas, { timestamp: 0 });

			let bytes = 0;
			let hardError = false;
			encoder = new VideoEncoder({
				output: (chunk) => {
					bytes += chunk.byteLength;
				},
				error: () => {
					hardError = true;
				},
			});
			encoder.configure({
				codec: PROBE_CODEC,
				width,
				height,
				bitrate: recommendedVideoBitrateKbps(width, height) * 1000,
				framerate: 30,
				hardwareAcceleration: acceleration,
			});
			encoder.encode(frame, { keyFrame: true });
			frame.close();
			frame = null;
			await Promise.race([
				encoder.flush(),
				new Promise<void>((_, reject) =>
					setTimeout(
						() => reject(new Error("encode probe timeout")),
						REAL_ENCODE_PROBE_TIMEOUT_MS,
					),
				),
			]);
			return !hardError && bytes > 0;
		} catch {
			return false;
		} finally {
			try {
				frame?.close();
			} catch {
				/* already closed */
			}
			try {
				encoder?.close();
			} catch {
				/* already closed */
			}
		}
	};

	if (await attempt("prefer-hardware")) return true;
	return attempt("prefer-software");
}

/**
 * Whether the H.264 encoder can handle WxH at a resolution-appropriate bitrate,
 * cached per-dimension for the run. Uses the cheap static probe for every size,
 * then — only for large frames (short side >= {@link REAL_ENCODE_VERIFY_SHORT_SIDE},
 * i.e. 1440p/4K) — verifies with a real one-frame encode, because
 * `isConfigSupported` over-reports portrait-4K support on some hardware. The
 * common 1080p/720p path keeps the old fast behavior untouched.
 */
export async function probeEncodable(
	width: number,
	height: number,
): Promise<boolean> {
	if (typeof VideoEncoder === "undefined") return true;
	const key = `${width}x${height}`;
	const cached = encodableProbeCache.get(key);
	if (cached !== undefined) return cached;

	let ok = await staticEncodable(width, height);
	// Static probe passed but this is a large frame — confirm with a real encode.
	if (ok && Math.min(width, height) >= REAL_ENCODE_VERIFY_SHORT_SIDE) {
		ok = await realEncodeVerify(width, height);
	}
	encodableProbeCache.set(key, ok);
	return ok;
}
