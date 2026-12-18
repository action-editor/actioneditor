/**
 * Browser bundle entry for the mask pixel tests.
 *
 * Exposes the real engine and compositor on `window` so the spec drives the
 * production code paths rather than a reimplementation.
 */
import { MaskEngine } from "../../packages/actioneditor-core/src/video/mask-engine";
import {
	clearMaskCompositorPool,
	drawClipWithMasks,
} from "../../packages/actioneditor-core/src/video/mask-compositor";

declare global {
	interface Window {
		__maskTest: {
			MaskEngine: typeof MaskEngine;
			drawClipWithMasks: typeof drawClipWithMasks;
			clearMaskCompositorPool: typeof clearMaskCompositorPool;
		};
	}
}

window.__maskTest = { MaskEngine, drawClipWithMasks, clearMaskCompositorPool };
