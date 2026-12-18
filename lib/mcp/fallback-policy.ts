/**
 * lib/mcp/fallback-policy.ts — Decide whether a browser-runtime MCP job should
 * fall back to the SaladCloud headless worker when the user has no tab open.
 *
 * Kept intentionally small: a global env kill-switch plus a hook for per-call
 * hints (e.g. an explicit `preferContainer` arg, or a low-powered device that
 * asked the backend to render remotely). Per-user / per-pipeline persistence can
 * layer on later by extending `shouldUseContainerFallback`.
 */

import { isSaladFallbackConfigured } from "./salad-trigger";

export interface FallbackContext {
	userId: string;
	tool: string;
	/** Arbitrary args for the job — may carry an explicit fallback hint. */
	args?: Record<string, unknown>;
}

/**
 * How many times a browser-runtime job may be retried on the container after a
 * *retryable* browser-side failure (e.g. blocked model download, flaky network,
 * tab closed mid-render). Beyond this the error surfaces to the caller.
 */
export const CONTAINER_MAX_RETRIES = 1;

/**
 * Tools that are model/GPU-heavy and unreliable on weak/hostile client devices
 * (blocked HF downloads, low VRAM, backgrounded tabs). When prefer-container is
 * on, these route straight to the always-on worker even if a tab is open.
 * Configurable via SALAD_PREFER_CONTAINER_TOOLS (comma-separated); empty = none.
 */
function preferContainerTools(): Set<string> {
	return new Set(
		(process.env.SALAD_PREFER_CONTAINER_TOOLS ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
}

/** Global switch: fallback is off unless explicitly enabled AND configured. */
export function isContainerFallbackEnabled(): boolean {
	return (
		process.env.SALAD_FALLBACK_ENABLED === "1" && isSaladFallbackConfigured()
	);
}

/**
 * Whether this specific job should use the container fallback. Requires the
 * global switch on; an explicit `args.preferContainer === false` opts out.
 */
export function shouldUseContainerFallback(ctx: FallbackContext): boolean {
	if (!isContainerFallbackEnabled()) return false;
	if (ctx.args && ctx.args.preferContainer === false) return false;
	return true;
}

/**
 * Whether to run this job on the container even when the user has a tab open.
 * True when explicitly requested (`args.preferContainer === true`) or the tool
 * is in the prefer-container set. Gated by the global switch.
 */
export function shouldPreferContainer(ctx: FallbackContext): boolean {
	if (!isContainerFallbackEnabled()) return false;
	if (ctx.args?.preferContainer === false) return false;
	if (ctx.args?.preferContainer === true) return true;
	if (
		typeof ctx.args?.instanceId === "string" &&
		ctx.args.instanceId.trim().length > 0
	) {
		return true;
	}
	if (ctx.tool === "editor_generate_mesh") return true;
	if (ctx.tool === "editor_generate_product_mesh") return true;
	if (ctx.tool === "editor_compose_image") return true;
	if (ctx.tool === "editor_animate_scene") return true;
	if (ctx.tool === "editor_interview") return true;
	if (ctx.tool === "editor_upscale_video") return true;
	if (ctx.tool === "set_generate_room") return true;
	if (ctx.tool === "object_bake_blender" || ctx.tool === "object_edit_mesh") {
		return true;
	}
	if (
		ctx.tool === "source_index_vision" ||
		ctx.tool === "source_index_segments" ||
		ctx.tool === "source_search_vision" ||
		ctx.tool === "source_index_speakers" ||
		ctx.tool === "source_embed_cards"
	) {
		return true;
	}
	return preferContainerTools().has(ctx.tool);
}
