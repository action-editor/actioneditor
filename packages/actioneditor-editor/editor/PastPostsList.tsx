"use client";

/**
 * Past posts at the bottom of Publish: what this pipeline posted, newest first, by the names To review
 * and Approved have for it, with the accounts it went to, its views, likes, comments and shares, and a
 * link to the post. Data from GET /api/pipeline-queue/posted.
 */

import { useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { ExternalLink, Eye, Heart, Loader2, MessageCircle, Share2 } from "lucide-react";
import type { ReviewQueueItem, SocialAccount } from "@/lib/clip/review-actions";
import { usePostWords } from "@/lib/i18n/use-post-words";
import { wentOutAt, wentOutTo } from "@/lib/pipeline/approved-list";
import { onPostsChanged } from "@/lib/pipeline/posts-changed";
import { useQueueItemTitle } from "./QueueItemThumb";

/** The fields of a posted pipeline_queue row this list shows. */
interface PostedItem extends ReviewQueueItem {
	scheduled_for: string | null;
	updated_at: string;
	preview_link?: string | null;
	engagement_views?: number | null;
	engagement_likes?: number | null;
	engagement_comments?: number | null;
	engagement_shares?: number | null;
}

function usePostedItems(pipelineId: string | null | undefined) {
	const [items, setItems] = useState<PostedItem[]>([]);
	const [loading, setLoading] = useState(false);
	useEffect(() => {
		if (!pipelineId) return;
		let cancelled = false;
		const load = () => {
			setLoading(true);
			fetch(`/api/pipeline-queue/posted?${new URLSearchParams({ pipelineId })}`, { credentials: "same-origin" })
				.then((r) => r.json())
				.then((d) => {
					if (!cancelled) setItems(Array.isArray(d?.items) ? d.items : []);
				})
				.catch(() => {})
				.finally(() => {
					if (!cancelled) setLoading(false);
				});
		};
		load();
		const stop = onPostsChanged(load);
		return () => {
			cancelled = true;
			stop();
		};
	}, [pipelineId]);
	return { items, loading };
}

function PostMetrics({ item }: { item: PostedItem }) {
	const views = item.engagement_views ?? 0;
	const t = useTranslations("pipelinePublish.pastPosts");
	const locale = useLocale();
	return (
		<div className="flex flex-wrap items-center gap-2.5 text-10px text-text-muted">
			{views > 0 ? (
				<span className="inline-flex items-center gap-0.5">
					<Eye size={10} /> {views.toLocaleString(locale)}
				</span>
			) : null}
			<span className="inline-flex items-center gap-0.5">
				<Heart size={10} /> {(item.engagement_likes ?? 0).toLocaleString(locale)}
			</span>
			<span className="inline-flex items-center gap-0.5">
				<MessageCircle size={10} /> {(item.engagement_comments ?? 0).toLocaleString(locale)}
			</span>
			<span className="inline-flex items-center gap-0.5">
				<Share2 size={10} /> {(item.engagement_shares ?? 0).toLocaleString(locale)}
			</span>
			{item.preview_link ? (
				<a
					href={item.preview_link}
					target="_blank"
					rel="noopener noreferrer"
					className="inline-flex items-center gap-0.5 text-primary hover:underline"
				>
					<ExternalLink size={10} /> {t("viewPost")}
				</a>
			) : null}
		</div>
	);
}

export function PastPostsList({ pipelineId, accounts }: { pipelineId: string | null | undefined; accounts: SocialAccount[] }) {
	const { items, loading } = usePostedItems(pipelineId);
	const t = useTranslations("pipelinePublish.pastPosts");
	const titleOf = useQueueItemTitle();
	const words = usePostWords(accounts);
	/** Left out once none of its accounts is connected any more: there is no name to give. */
	const whereTo = (item: PostedItem) => {
		const ids = wentOutTo(item);
		return ids.some((id) => accounts.some((a) => a.id === id)) ? <p className="break-words text-10px text-text-secondary">{words.accounts(ids)}</p> : null;
	};
	const locale = useLocale();
	const rows = useMemo(
		() =>
			[...items]
				.map((item) => ({ item, when: new Date(wentOutAt(item) ?? item.updated_at) }))
				.sort((a, b) => b.when.getTime() - a.when.getTime()),
		[items],
	);

	if (loading && rows.length === 0) {
		return (
			<div className="flex items-center gap-1.5 px-3 py-3 text-11px text-text-muted">
				<Loader2 size={12} className="animate-spin" /> {t("loading")}
			</div>
		);
	}
	if (rows.length === 0) {
		return <p className="px-3 py-3 text-11px text-text-muted">{t("empty")}</p>;
	}
	return (
		<div className="max-h-72 overflow-y-auto px-2 py-1.5 space-y-1" data-past-posts>
			{rows.map(({ item, when }) => (
				<div key={item.id} className="rounded-md border border-border bg-background-secondary/50 px-2 py-1.5">
					<div className="flex items-baseline gap-2">
						<span className="shrink-0 text-10px tabular-nums text-text-muted">
							{when.toLocaleDateString(locale, { month: "short", day: "numeric" })}{" "}
							{when.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })}
						</span>
						<span title={titleOf(item)} className="min-w-0 flex-1 truncate text-11px font-medium text-text-primary">
							{titleOf(item)}
						</span>
					</div>
					{whereTo(item)}
					<div className="mt-0.5">
						<PostMetrics item={item} />
					</div>
				</div>
			))}
		</div>
	);
}
