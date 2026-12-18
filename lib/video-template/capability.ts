/**
 * video-template/capability.ts — Device-adaptive option selection for the AI
 * video-template generator.
 *
 * Uses `getDeviceProfile()` to pick the best-supported options and degrade
 * gracefully on weaker hardware: LLM model size, SVG "draw" path budget, whether
 * the avatar/talking-object can use the live WebGL layer + alpha-WebM bake (vs a
 * static fallback), ML matting vs heuristic cutout, and an idea-count cap. The
 * UI can read these flags to gate controls; the generator clamps settings to the
 * resolved capability before running.
 */

import type { DeviceProfile, DeviceTier } from "@/packages/actioneditor-core/src/device/device-capabilities";
import type { VideoTemplateSettings } from "./types";

export interface VideoTemplateCapability {
	tier: DeviceTier;
	/** Prefer a larger in-browser LLM (more coherent copy + SVG concepts). */
	llmModel: "small" | "medium" | "large";
	/** Max SVG paths to animate with the per-path "draw" reveal before raster. */
	svgDrawPathBudget: number;
	/**
	 * Can bake a presenter overlay at all — i.e. has MediaRecorder/captureStream.
	 * The transparency does not depend on the codec: it is packed into the frames
	 * (see `alpha-matte.ts`), because no browser encoder carries an alpha channel.
	 */
	canBakePresenter: boolean;
	/** Can run the live Three.js avatar layer (3D presenter). */
	canRunAvatarLayer: boolean;
	/** Use ML matting (WebGPU/WASM) for cutouts; else heuristic only. */
	canUseMlMatting: boolean;
	/** Whether WebGPU is available (best matting + LLM acceleration). */
	hasWebGpu: boolean;
	/** Max number of ideas to generate in one batch on this device. */
	maxIdeaCount: number;
}

function hasWebGpu(): boolean {
	return typeof navigator !== "undefined" && !!(navigator as { gpu?: unknown }).gpu;
}

/** Resolve capability flags from a device profile. */
export function resolveCapability(profile: DeviceProfile): VideoTemplateCapability {
	const tier = profile.overallTier;
	const gpu = hasWebGpu();
	const canRecord = typeof MediaRecorder !== "undefined";
	const isMobile = profile.platform?.isMobile ?? false;

	const byTier = <T,>(low: T, mid: T, high: T): T =>
		tier === "low" ? low : tier === "mid" ? mid : high;

	return {
		tier,
		llmModel: byTier("small", "medium", "large"),
		svgDrawPathBudget: byTier(40, 120, 400),
		canBakePresenter: canRecord && tier !== "low",
		canRunAvatarLayer: tier !== "low" && profile.gpu.tier !== "low" && !isMobile,
		canUseMlMatting: tier !== "low" && (gpu || tier === "high"),
		hasWebGpu: gpu,
		maxIdeaCount: byTier(2, 4, 6),
	};
}

/** Convenience: fetch the device profile and resolve capability. */
export async function getVideoTemplateCapability(): Promise<VideoTemplateCapability> {
	try {
		const { getDeviceProfile } = await import(
			"@/packages/actioneditor-core/src/device/device-capabilities"
		);
		const profile = await getDeviceProfile();
		return resolveCapability(profile);
	} catch {
		// Conservative mid-tier defaults when detection fails.
		return {
			tier: "mid",
			llmModel: "medium",
			svgDrawPathBudget: 120,
			canBakePresenter: typeof MediaRecorder !== "undefined",
			canRunAvatarLayer: false,
			canUseMlMatting: hasWebGpu(),
			hasWebGpu: hasWebGpu(),
			maxIdeaCount: 3,
		};
	}
}

/**
 * Clamp the requested settings to what the device can actually do. Returns a new
 * settings object (does not mutate). Disables avatar 3D layer/talking-object 3D
 * when unsupported (callers fall back to 2.5D bakes), and caps idea count.
 */
export function clampSettingsToCapability(
	settings: VideoTemplateSettings,
	cap: VideoTemplateCapability,
): VideoTemplateSettings {
	const next: VideoTemplateSettings = { ...settings };

	// Idea count cap.
	if ((next.ideaCount ?? 1) > cap.maxIdeaCount) next.ideaCount = cap.maxIdeaCount;

	// Avatar: if the live 3D layer / alpha bake isn't available, keep the avatar
	// enabled only when we can still bake (the bake path renders headless); on
	// low tier disable entirely.
	if (next.avatarEnabled && !cap.canBakePresenter) {
		next.avatarEnabled = false;
	}

	// Talking object: 3D mode requires the avatar layer; downgrade to 2.5D.
	if (next.talkingObjectMode === "3d" && !cap.canRunAvatarLayer) {
		next.talkingObjectMode = "2d";
	}
	if (next.talkingObjectEnabled && !cap.canBakePresenter) {
		next.talkingObjectEnabled = false;
	}

	return next;
}
