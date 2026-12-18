"use client";

/**
 * use-export-capabilities.ts — Client-side gating for video generation/export.
 *
 * Generation is client-only (see plan): exporting needs WebCodecs, which is
 * absent on older iOS and some embedded webviews. This hook lets the UI:
 *   - HARD-gate Generate/Regenerate when WebCodecs is unsupported (export would
 *     fail at the late step otherwise), and
 *   - SOFT-warn on phones / low-tier devices where export can be slow or fail
 *     on longer clips (the user may still proceed).
 *
 * No new detection is added — it reuses @actioneditor/core's device-capabilities.
 */

import { useEffect, useState } from "react";

/**
 * Synchronous WebCodecs check (mirrors ExportEngine.isWebCodecsSupported).
 * Safe to call during SSR (returns false when window/globals are absent).
 */
export function isWebCodecsSupported(): boolean {
	if (typeof window === "undefined") return false;
	const w = window as unknown as {
		VideoEncoder?: unknown;
		AudioEncoder?: unknown;
	};
	return typeof w.VideoEncoder !== "undefined" && typeof w.AudioEncoder !== "undefined";
}

export interface ExportCapabilities {
	/** True once the async device profile has resolved. */
	ready: boolean;
	/** Hard requirement for client-side export. */
	webCodecsSupported: boolean;
	/** Phone / tablet — export can be slow and may fail on longer clips. */
	isMobile: boolean;
	/** Low-tier device (few cores / little memory / no HW encode). */
	lowTier: boolean;
}

/**
 * Resolve export capabilities for the current device. WebCodecs support is
 * computed synchronously on mount; mobile/tier info resolves asynchronously.
 *
 * Starts optimistic (`webCodecsSupported: true`) before mount to avoid an SSR
 * flash that would briefly disable the buttons on capable desktops.
 */
export function useExportCapabilities(): ExportCapabilities {
	const [caps, setCaps] = useState<ExportCapabilities>({
		ready: false,
		webCodecsSupported: true,
		isMobile: false,
		lowTier: false,
	});

	useEffect(() => {
		let cancelled = false;
		const webCodecsSupported = isWebCodecsSupported();
		// Apply the synchronous part immediately (correct on first client render).
		setCaps((c) => ({ ...c, webCodecsSupported }));

		(async () => {
			try {
				const { getDeviceProfile } = await import("@actioneditor/core");
				const profile = await getDeviceProfile();
				if (cancelled) return;
				setCaps({
					ready: true,
					webCodecsSupported,
					isMobile: profile.platform.isMobile,
					lowTier: profile.overallTier === "low",
				});
			} catch {
				if (!cancelled) setCaps((c) => ({ ...c, ready: true, webCodecsSupported }));
			}
		})();

		return () => {
			cancelled = true;
		};
	}, []);

	return caps;
}

/** Shared copy for the hard-gate message (kept consistent across surfaces). */
export const WEBCODECS_UNSUPPORTED_MESSAGE =
	"Video export isn't supported on this browser — open on desktop or Chrome.";

/** Shared copy for the soft mobile warning. */
export const MOBILE_EXPORT_WARNING =
	"Generating on a phone can be slow and may fail on longer clips — desktop recommended.";
