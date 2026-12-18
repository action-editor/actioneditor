/**
 * Lottie as a clip kind.
 *
 * Lottie keeps its own clips, its own saved bucket (`lottieClips`) and its own
 * inspector; what moved onto the registry is drawing. The compositor hands a
 * Lottie clip to the `builtin/lottie` kind as an envelope, and the kind turns
 * it back into the clip the Lottie renderer reads. These two functions are
 * that round trip.
 */

import type { LottieClip, PluginClip } from "../graphics/types";

export const LOTTIE_CLIP_KIND = "builtin/lottie";

export type LottieClipData = Pick<LottieClip, "mediaId" | "url" | "animationJson" | "loop" | "playbackRate">;

export function lottieAsPluginClip(clip: LottieClip): PluginClip<LottieClipData> {
	const { mediaId, url, animationJson, loop, playbackRate, type: _type, ...envelope } = clip;
	return {
		...envelope,
		type: "plugin",
		kind: LOTTIE_CLIP_KIND,
		v: 1,
		data: { mediaId, url, animationJson, loop, playbackRate },
	};
}

export function pluginClipAsLottie(clip: PluginClip<LottieClipData>): LottieClip {
	const { kind: _kind, v: _v, data, type: _type, ...envelope } = clip;
	return { ...envelope, type: "lottie", ...data };
}
