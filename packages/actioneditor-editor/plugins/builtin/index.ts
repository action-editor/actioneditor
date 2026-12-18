/**
 * The clip kinds compiled into the editor. Called
 * from every bundle path that draws a frame (preview/frame-providers.ts and
 * preview/canvas-renderers.ts), so the live preview, the editor's export, MCP
 * renders and the box draw the same kinds. Safe to call more than once.
 */

import { registerClipKind } from "@actioneditor/core";
import { countdownClipKind } from "./countdown";
import { lottieClipKind } from "./lottie";

export function registerBuiltinClipKinds(): void {
	registerClipKind(lottieClipKind);
	registerClipKind(countdownClipKind);
}
