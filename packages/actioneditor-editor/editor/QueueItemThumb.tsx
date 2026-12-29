import { Film, Type } from "lucide-react";
import { useTranslations } from "use-intl";
import type { ReviewQueueItem } from "@/lib/clip/review-actions";
import { postKindOf } from "@/lib/posting/post-kind";

function ratioToAspect(item: ReviewQueueItem): string {
	const r = (item.social_meta as { reframe_ratio?: string } | undefined)?.reframe_ratio;
	if (r && r.includes(":")) {
		const [w, h] = r.split(":").map((n) => parseInt(n, 10));
		if (w > 0 && h > 0) return `${w}/${h}`;
	}
	return "9/16";
}

/** The picture of a post in a pipeline's lists (To review, Approved): its video, its image, or a sign for text alone. */
export function QueueItemThumb({ item }: { item: ReviewQueueItem }) {
	const t = useTranslations("pipelinePublish.reviewQueue");
	const url = item.trimmed_video_url || item.source_video_url || "";
	const kind = postKindOf(item);
	return (
		<div
			className="shrink-0 w-11 overflow-hidden rounded-md bg-black flex items-center justify-center"
			style={{ aspectRatio: ratioToAspect(item) }}
		>
			{kind === "text" ? (
				<Type size={14} className="text-text-muted" aria-label={t("textPost")} />
			) : url && kind === "image" ? (
				// biome-ignore lint/performance/noImgElement: a user's posted image, any host
				<img src={url} alt="" className="w-full h-full object-cover" />
			) : url ? (
				<video src={`${url}#t=0.1`} muted playsInline preload="metadata" className="w-full h-full object-cover" />
			) : (
				<Film size={14} className="text-text-muted" />
			)}
		</div>
	);
}

/** What a list calls a post: the title it goes out with, else its clip's, else its place in the video. */
export function useQueueItemTitle(): (item: ReviewQueueItem) => string {
	const t = useTranslations("pipelinePublish.reviewQueue");
	return (item) => {
		const meta = (item.social_meta || {}) as { platforms?: Array<{ title?: string }> };
		return meta.platforms?.[0]?.title || item.clip_title || t("clipRange", { start: Math.round(item.start_sec), end: Math.round(item.end_sec) });
	};
}
