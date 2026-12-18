/**
 * Browser bundle entry for the segmentation tests.
 *
 * Exposes the real providers and the real engine on `window`, so the spec drives
 * production code rather than a reimplementation of it.
 */

import { BackgroundRemovalEngine } from "../../packages/actioneditor-core/src/ai/background-removal-engine";
import {
	createSegmentationProvider,
	disposeSegmentationProvider,
	HeuristicSegmentationProvider,
	MediaPipeSegmentationProvider,
} from "../../packages/actioneditor-core/src/ai/segmentation-provider";

declare global {
	interface Window {
		__segTest: {
			MediaPipeSegmentationProvider: typeof MediaPipeSegmentationProvider;
			HeuristicSegmentationProvider: typeof HeuristicSegmentationProvider;
			createSegmentationProvider: typeof createSegmentationProvider;
			disposeSegmentationProvider: typeof disposeSegmentationProvider;
			BackgroundRemovalEngine: typeof BackgroundRemovalEngine;
		};
	}
}

window.__segTest = {
	MediaPipeSegmentationProvider,
	HeuristicSegmentationProvider,
	createSegmentationProvider,
	disposeSegmentationProvider,
	BackgroundRemovalEngine,
};
