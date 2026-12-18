/**
 * Lottie drawn through the clip-kind registry. Lottie keeps its own clips, saved
 * bucket and inspector; this is the
 * drawing half, so the compositor and the preview reach the Lottie renderer
 * the way they reach any other kind.
 */

import {
	LOTTIE_CLIP_KIND,
	type LottieClipData,
	type PluginClipKind,
	pluginClipAsLottie,
} from "@actioneditor/core";
import { getLottieRenderer } from "../../editor/preview/lottie-renderer";

export const lottieClipKind: PluginClipKind<LottieClipData> = {
	kind: LOTTIE_CLIP_KIND,
	version: 1,
	label: "Lottie",
	listed: false,
	hostTrack: "graphics",
	fields: [],
	defaults: () => ({ loop: true, playbackRate: 1 }),
	render: (clip, t, w, h) => getLottieRenderer().render(pluginClipAsLottie(clip), t, w, h),
	renderSync: (clip, t, w, h, _env, onReady) =>
		getLottieRenderer().renderSync(pluginClipAsLottie(clip), t, w, h, onReady),
	dispose: (clipId) => getLottieRenderer().dispose(clipId),
};
