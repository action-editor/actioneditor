/**
 * encode-ceiling.ts — the largest frame THIS machine's encoder can really write.
 *
 * The export dialog used to offer 4K to everyone and let the engine quietly
 * rescale, and the only alternative on offer was a guess derived from a core
 * count and a RAM figure. Neither knows whether the encoder in front of us can
 * emit a 2160-line frame, and that is a question we can simply ask —
 * `probeEncodable` already does, honestly, by encoding a frame.
 *
 * So this walks the real quality tiers at the project's own aspect ratio, finds
 * the ceiling once, and remembers it for a week. The UI uses it to say which
 * resolutions render here (fast, no queue) versus which have to go to a render
 * box, and the one-click export uses it to avoid offering a size that would be
 * silently downscaled.
 *
 * It fails open throughout: a browser we cannot interrogate is reported as
 * capable of everything, which keeps today's behavior (render locally, let the
 * runtime fallback ladder cope) rather than pushing every such user onto our
 * GPUs.
 */

import {
	EXPORT_QUALITY_IDS,
	type ExportQualityId,
	resolveExportDimensions,
} from "../export/export-size";
import {
	loadCachedEncodeCeiling,
	saveEncodeCeiling,
} from "./device-capabilities";
import { PROBE_CODEC, probeEncodable } from "./encode-probe";
import { DESKTOP_H264_MAX_SHORT_SIDE, desktopH264Ready } from "../export/desktop-h264";

export interface EncodeCeilingTier {
	quality: ExportQualityId;
	width: number;
	height: number;
	/** This machine's encoder can produce this frame, so it renders here. */
	local: boolean;
}

export interface EncodeCeiling {
	/** Every tier the picker offers, in `EXPORT_QUALITY_IDS` order. */
	tiers: EncodeCeilingTier[];
	/** Short side (px) of the largest tier that encodes here. */
	maxShortSide: number;
	/** Highest tier that encodes here, or null when none does. */
	maxQuality: ExportQualityId | null;
	/**
	 * False when WebCodecs was not available to ask. Everything is reported
	 * `local` in that case, so a caller that ignores this flag keeps the old
	 * render-locally behavior instead of queueing every export.
	 */
	measured: boolean;
}

/**
 * Identity of the thing being measured. A browser upgrade can add or lose
 * hardware encoding for a resolution, and a different machine is a different
 * encoder, so both invalidate the answer.
 */
function deviceFingerprint(): string {
	const ua = typeof navigator !== "undefined" ? navigator.userAgent : "node";
	const cores =
		typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 0;
	return `${ua}|${cores ?? 0}|${PROBE_CODEC}`;
}

/** Aspect to 2dp. Portrait and landscape 4K are different frames to an encoder. */
function aspectKey(projectWidth: number, projectHeight: number): string {
	const w = projectWidth > 0 ? projectWidth : 1920;
	const h = projectHeight > 0 ? projectHeight : 1080;
	return (w / h).toFixed(2);
}

function tierSizes(
	projectWidth: number,
	projectHeight: number,
): Array<{ quality: ExportQualityId; width: number; height: number }> {
	return EXPORT_QUALITY_IDS.map((quality) => {
		const { width, height } = resolveExportDimensions({
			projectWidth,
			projectHeight,
			quality,
			even: true,
		});
		return { quality, width, height };
	});
}

/**
 * Encoder support is monotonic in frame size — that is the same assumption
 * `largestEncodableScale` has always made when it steps a failed export down a
 * tier — so one short-side ceiling describes every tier.
 */
function describe(
	projectWidth: number,
	projectHeight: number,
	maxShortSide: number,
	measured: boolean,
): EncodeCeiling {
	const tiers: EncodeCeilingTier[] = tierSizes(projectWidth, projectHeight).map(
		(t) => ({
			...t,
			local: Math.min(t.width, t.height) <= maxShortSide,
		}),
	);
	const localTiers = tiers.filter((t) => t.local);
	const maxQuality = localTiers.reduce<EncodeCeilingTier | null>(
		(best, t) =>
			!best || Math.min(t.width, t.height) > Math.min(best.width, best.height)
				? t
				: best,
		null,
	);
	return {
		tiers,
		maxShortSide,
		maxQuality: maxQuality?.quality ?? null,
		measured,
	};
}

/** Everything renders here — what we report when there is no way to measure. */
function assumeCapable(
	projectWidth: number,
	projectHeight: number,
): EncodeCeiling {
	const sizes = tierSizes(projectWidth, projectHeight);
	const largest = sizes.reduce(
		(max, t) => Math.max(max, Math.min(t.width, t.height)),
		0,
	);
	return describe(projectWidth, projectHeight, largest, false);
}

/**
 * Probe largest-first and stop at the first size that encodes: by monotonicity
 * everything smaller is fine, so the common case (a machine that handles its
 * own canvas) costs a single probe rather than one per tier.
 */
async function probeCeiling(
	projectWidth: number,
	projectHeight: number,
): Promise<number> {
	const seen = new Set<string>();
	const candidates = tierSizes(projectWidth, projectHeight)
		.filter((t) => {
			const key = `${t.width}x${t.height}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.sort((a, b) => Math.min(b.width, b.height) - Math.min(a.width, a.height));

	for (const candidate of candidates) {
		if (await probeEncodable(candidate.width, candidate.height)) {
			return Math.min(candidate.width, candidate.height);
		}
	}
	return 0;
}

/** Shared in-flight probes, so the dialog and the toolbar never probe twice. */
const inflight = new Map<string, Promise<EncodeCeiling>>();

/**
 * Which export resolutions this machine can encode for a project of these
 * dimensions. Reads the week-old cached answer when there is one; otherwise
 * probes and stores it.
 */
export async function getEncodeCeiling(
	projectWidth: number,
	projectHeight: number,
	options: { forceRefresh?: boolean } = {},
): Promise<EncodeCeiling> {
	// Inside the desktop app its own FFmpeg takes any size up to 4K that the
	// browser's encoder cannot (export/desktop-h264.ts), so every tier is local.
	if (desktopH264Ready()) {
		return describe(projectWidth, projectHeight, DESKTOP_H264_MAX_SHORT_SIDE, true);
	}
	if (typeof VideoEncoder === "undefined") {
		return assumeCapable(projectWidth, projectHeight);
	}

	const fingerprint = deviceFingerprint();
	const aspect = aspectKey(projectWidth, projectHeight);
	const cacheKey = `${fingerprint}|${aspect}`;

	if (!options.forceRefresh) {
		const cached = loadCachedEncodeCeiling(fingerprint, aspect);
		if (cached) {
			return describe(projectWidth, projectHeight, cached.maxShortSide, true);
		}
		const pending = inflight.get(cacheKey);
		if (pending) return pending;
	}

	const run = (async () => {
		try {
			const maxShortSide = await probeCeiling(projectWidth, projectHeight);
			saveEncodeCeiling({
				fingerprint,
				aspect,
				maxShortSide,
				testedAt: Date.now(),
			});
			return describe(projectWidth, projectHeight, maxShortSide, true);
		} catch {
			// A probe that throws tells us nothing about the encoder, so do not
			// record a ceiling we would then trust for a week.
			return assumeCapable(projectWidth, projectHeight);
		} finally {
			inflight.delete(cacheKey);
		}
	})();
	inflight.set(cacheKey, run);
	return run;
}

/**
 * The project canvas, held down to what this machine can actually encode. The
 * one-click export uses this so its advertised resolution is the one the file
 * really gets, instead of a 4K promise the engine quietly rescales.
 */
export function clampToEncodeCeiling(
	projectWidth: number,
	projectHeight: number,
	ceiling: EncodeCeiling | null,
): { width: number; height: number; clamped: boolean } {
	const base = { width: projectWidth, height: projectHeight, clamped: false };
	// Unmeasured means we have no business overriding the user's canvas.
	if (!ceiling || !ceiling.measured || ceiling.maxShortSide <= 0) return base;
	if (Math.min(projectWidth, projectHeight) <= ceiling.maxShortSide)
		return base;

	// Pin the short edge and let the other follow the ratio, so a 9:16 project
	// stays 9:16 instead of being squashed into a landscape ceiling.
	const portrait = projectHeight > projectWidth;
	const fitted = resolveExportDimensions({
		projectWidth,
		projectHeight,
		...(portrait
			? { width: ceiling.maxShortSide }
			: { height: ceiling.maxShortSide }),
		even: true,
	});
	return { width: fitted.width, height: fitted.height, clamped: true };
}
