"use client";

/**
 * One file an app block shows on a member's page (stage 4): a video, picture
 * or sound through its short-lived link. A file that no longer loads (gone,
 * its storage disconnected, the link expired) gives way to "This clip isn't
 * available" instead of a broken player.
 */

import { useState } from "react";
import type { AppMedia } from "@/lib/pages/types";

export function PageMedia({ media, unavailable }: { media: AppMedia; unavailable: string }) {
	const [failed, setFailed] = useState(false);
	if (!media.src || failed) {
		return (
			<div className="ael-media ael-media-gone" role="note">
				{unavailable}
			</div>
		);
	}
	const fail = () => setFailed(true);
	return (
		<figure className="ael-media">
			{media.kind === "image" ? (
				// biome-ignore lint/performance/noImgElement: a member's own file through a short-lived link
				// biome-ignore lint/a11y/noNoninteractiveElementInteractions: onError is a load failure, not an interaction
				<img src={media.src} alt={media.name} loading="lazy" decoding="async" onError={fail} />
			) : media.kind === "audio" ? (
				// biome-ignore lint/a11y/useMediaCaption: a member's own recording; there is no caption file to give
				<audio src={media.src} controls preload="none" onError={fail} />
			) : (
				// biome-ignore lint/a11y/useMediaCaption: a member's own clip; captions are in the video when they made them
				<video src={media.src} poster={media.poster ?? undefined} controls preload="metadata" playsInline onError={fail} />
			)}
			{media.name ? <figcaption>{media.name}</figcaption> : null}
		</figure>
	);
}
