/**
 * Browser bundle entry for the photo composite pixel tests.
 *
 * Exposes the real engines on `window`, because the bugs these tests target are
 * pixel bugs: `renderComposite` drew `layer.content` raw, so an adjustment was
 * stored and never rendered, and a retouch returned a bitmap nothing consumed.
 * Both look correct in a call-structure test.
 */
import { PhotoEngine } from "../../packages/actioneditor-core/src/photo/photo-engine";
import { getPhotoAdjustmentEngine } from "../../packages/actioneditor-core/src/photo/photo-adjustments";
import { getRetouchingEngine } from "../../packages/actioneditor-core/src/photo/retouching-engine";

declare global {
	interface Window {
		__photoTest: {
			PhotoEngine: typeof PhotoEngine;
			getPhotoAdjustmentEngine: typeof getPhotoAdjustmentEngine;
			getRetouchingEngine: typeof getRetouchingEngine;
		};
	}
}

window.__photoTest = {
	PhotoEngine,
	getPhotoAdjustmentEngine,
	getRetouchingEngine,
};
