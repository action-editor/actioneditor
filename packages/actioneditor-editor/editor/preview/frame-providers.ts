/**
 * frame-providers.ts — hand the compositor the renderers it cannot own itself.
 *
 * `VideoEngine` lives in `@actioneditor/core` and stays free of Three.js and
 * `lottie-web` so it can run in a worker. These providers close that gap: one
 * registration at engine init covers the live preview, editor export, MCP
 * renders and the headless cloud worker, so there is only ever one code path
 * producing 3D, Lottie and clip-kind pixels.
 *
 * Both renderers are imported lazily. A project with no 3D scene and no Lottie
 * clip never pays for either bundle, because the provider is not called.
 */

import type { VideoEngine } from "@actioneditor/core";
import { registerBuiltinClipKinds } from "../../plugins/builtin";

export function registerCanvasFrameProviders(videoEngine: VideoEngine): void {
	if (typeof document === "undefined") return;

	videoEngine.setScene3DFrameProvider(async (scene, objects, time, width, height) => {
		const { getScene3DRenderer } = await import("./scene3d-renderer");
		return getScene3DRenderer().render(scene, objects, time, width, height);
	});

	// Lottie and every other clip kind draw through the clip-kind registry.
	// The Lottie renderer still loads `lottie-web`
	// only when a Lottie clip is drawn.
	registerBuiltinClipKinds();
}
