/**
 * Browser bundle entry for the video-effects pixel tests.
 *
 * Exposes the real engine so the spec drives the production render path.
 */
import { VideoEffectsEngine } from "../../packages/actioneditor-core/src/video/video-effects-engine";

declare global {
	interface Window {
		__fxTest: {
			VideoEffectsEngine: typeof VideoEffectsEngine;
		};
	}
}

window.__fxTest = { VideoEffectsEngine };
