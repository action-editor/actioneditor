import type { MaskEngine } from "./mask-engine";

/**
 * Per-clip mask compositing, shared by the editor preview and the export
 * renderer so the two cannot drift apart.
 *
 * Masks are defined in canvas space (normalized 0-1 against the composition),
 * so they have to be applied *after* a clip's transform has been drawn, not to
 * the decoded frame. Clips are otherwise drawn straight onto one shared
 * composite context, so masking a single clip requires isolating it first:
 * draw the clip to a scratch canvas, cut it to the mask alpha, then blit.
 *
 * Isolation is only paid for when a clip actually has masks. With no masks the
 * draw callback runs directly against the target context, exactly as before.
 */

type AnyCtx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Pooled isolation buffers, keyed by size so preview and export can share. */
const isolationPool: Map<string, OffscreenCanvas> = new Map();

function getIsolationCanvas(width: number, height: number): OffscreenCanvas {
	const key = `${width}x${height}`;
	let canvas = isolationPool.get(key);
	if (!canvas) {
		canvas = new OffscreenCanvas(width, height);
		isolationPool.set(key, canvas);
	}
	return canvas;
}

/** Frees pooled buffers; call when tearing down a renderer. */
export function clearMaskCompositorPool(): void {
	isolationPool.clear();
}

export interface MaskCompositeOptions {
	maskEngine: MaskEngine | null | undefined;
	clipId: string;
	canvasWidth: number;
	canvasHeight: number;
	/** Seconds into the clip, so keyframed masks resolve to the right shape and move along with the clip. */
	time?: number;
}

/**
 * Runs `draw` so that its output is cut to the clip's masks.
 *
 * Returns true when masking was applied, false when it drew straight through
 * (no engine, no masks, or no usable buffer) — useful for assertions and tests.
 */
export function drawClipWithMasks(
	target: AnyCtx,
	options: MaskCompositeOptions,
	draw: (ctx: AnyCtx) => void,
): boolean {
	const { maskEngine, clipId, canvasWidth, canvasHeight, time } = options;

	const alpha = maskEngine?.getClipMaskAlpha(clipId, time) ?? null;
	if (!alpha || canvasWidth <= 0 || canvasHeight <= 0) {
		draw(target);
		return false;
	}

	const isolation = getIsolationCanvas(canvasWidth, canvasHeight);
	const ctx = isolation.getContext("2d") as OffscreenCanvasRenderingContext2D | null;
	if (!ctx) {
		draw(target);
		return false;
	}

	ctx.save();
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	ctx.globalCompositeOperation = "source-over";
	ctx.globalAlpha = 1;
	ctx.filter = "none";
	ctx.clearRect(0, 0, canvasWidth, canvasHeight);
	ctx.restore();

	draw(ctx);

	// Cut the isolated clip down to the mask's alpha coverage.
	ctx.save();
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	ctx.globalCompositeOperation = "destination-in";
	ctx.globalAlpha = 1;
	ctx.filter = "none";
	ctx.drawImage(alpha, 0, 0, canvasWidth, canvasHeight);
	ctx.restore();

	// Blit with an identity transform: `draw` already positioned the clip inside
	// the isolation buffer, so the target must not transform it a second time.
	target.save();
	target.setTransform(1, 0, 0, 1, 0, 0);
	target.drawImage(isolation, 0, 0);
	target.restore();

	return true;
}
