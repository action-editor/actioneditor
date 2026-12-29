import type { PostCopy } from "@/lib/posting/copy";
import { postKindOf } from "@/lib/posting/post-kind";
import { Loader2, Pencil, X } from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useCallback, useMemo, useState } from "react";
import type { ClipWord } from "@/app/(workspace)/workspace/media/components/clip-transcript-editor";
import type { SocialAccount } from "@/app/(workspace)/workspace/media/components/review-card";
import ReviewCard from "@/app/(workspace)/workspace/media/components/review-card";
import {
	approvePost,
	duplicatePost,
	fetchReviewPipelineSettings,
	fetchSocialAccounts,
	NO_PIPELINE_SETTINGS,
	postLaterPost,
	queueItemToEditablePost,
	type ReviewQueueItem,
	regeneratePost,
	regeneratePostFromTranscript,
	rejectPost,
	saveReviewText,
} from "@/lib/clip/review-actions";
import { askConfirm } from "@/lib/editor/web-confirm";
import { getEditorTemplateId } from "./editor-template-id";
import { PlanSaid } from "./PlanSaid";
import { getEditorHost } from "@/packages/editor-host";

function ratioToAspectStyle(ratio?: string): string | undefined {
	if (!ratio || ratio === "source") return undefined;
	const parts = ratio.split(":");
	if (parts.length === 2) {
		const w = parseInt(parts[0], 10);
		const h = parseInt(parts[1], 10);
		if (w > 0 && h > 0) return `${w}/${h}`;
	}
	return undefined;
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

interface GeneratedVideoReviewProps {
	/** The selected pipeline_queue row to review. */
	item: ReviewQueueItem;
	/** Close the review view and return to the Preview canvas. */
	onClose: () => void;
}

/**
 * Replaces the editor Preview canvas with a player for a generated video plus
 * the shared ReviewCard (social profiles + AI titles/captions/hashtags +
 * approve/schedule). An Edit button opens that generation's template for
 * editing via the host page's template-switch hook.
 */
export const GeneratedVideoReview: React.FC<GeneratedVideoReviewProps> = ({
	item: initialItem,
	onClose,
}) => {
	const t = useTranslations("editorPanelsA.generatedVideoReview");
	const tQueue = useTranslations("pipelinePublish.upcoming");
	// A guest's review copy lives in this browser: nothing is fetched or changed here.
	const accountRows = useMemo(() => getEditorHost().libraries.account, []);
	const currentTemplateId = useMemo(
		getEditorTemplateId,
		[],
	);
	const [item, setItem] = useState<ReviewQueueItem>(initialItem);
	const [socialAccounts, setSocialAccounts] = useState<SocialAccount[]>([]);
	const [pipelineSettings, setPipelineSettings] = useState(NO_PIPELINE_SETTINGS);
	const [opening, setOpening] = useState(false);

	const pipelineId = (item.pipeline_id as string | null | undefined) ?? null;
	const reframeRatio = (
		item.social_meta as { reframe_ratio?: string } | undefined
	)?.reframe_ratio;
	const aspectStyle = ratioToAspectStyle(reframeRatio);
	const videoUrl = item.trimmed_video_url || item.source_video_url || "";
	const postKind = postKindOf(item);

	// Load social accounts + the settings of the post's pipeline.
	React.useEffect(() => {
		let cancelled = false;
		(async () => {
			const [accounts, settings] = await Promise.all([
				fetchSocialAccounts(pipelineId),
				accountRows ? fetchReviewPipelineSettings(pipelineId) : NO_PIPELINE_SETTINGS,
			]);
			if (cancelled) return;
			setSocialAccounts(accounts);
			setPipelineSettings(settings);
		})();
		return () => {
			cancelled = true;
		};
	}, [accountRows, pipelineId]);

	// Re-fetch the row after a mutation so the player shows the fresh video.
	const refetchItem = useCallback(async () => {
		if (!accountRows) return;
		try {
			const res = await fetch("/api/pipeline-queue?limit=200", {
				credentials: "include",
			});
			if (!res.ok) return;
			const { items } = (await res.json()) as { items?: ReviewQueueItem[] };
			const fresh = (items ?? []).find((it) => it.id === item.id);
			if (fresh) setItem(fresh);
		} catch (err) {
			console.warn("[GeneratedVideoReview] Failed to refresh row:", err);
		}
	}, [accountRows, item.id]);

	const handleEdit = useCallback(async () => {
		const tid = item.template_id;
		if (!tid) {
			onClose();
			return;
		}
		// Already viewing this template — just exit the review overlay.
		if (tid === currentTemplateId) {
			onClose();
			return;
		}
		setOpening(true);
		try {
			const { openEditorTab } = await import("../services/editor-tabs");
			await openEditorTab({
				templateId: tid,
				pipelineId,
			});
			onClose();
		} catch (err) {
			console.warn("[GeneratedVideoReview] Failed to open template:", err);
			setOpening(false);
		}
	}, [item.template_id, currentTemplateId, onClose, pipelineId]);

	/* ── ReviewCard action handlers (wired to the shared module) ── */

	const handleAction = useCallback(
		async (
			id: string,
			action: "approve" | "reject",
			accountIds: string[],
			perAccountContent?: Record<
				string,
				{ content: string; hashtags: string; settings: Record<string, unknown> }
			>,
			copy?: PostCopy,
		) => {
			if (action === "approve") {
				const done = await approvePost({ item, accountIds, perAccountContent, copy });
				if (!done.ok) throw new Error(done.error);
				onClose();
			} else if (action === "reject") {
				let done = await rejectPost(id);
				if (!done.ok && done.heldBy !== undefined) {
					const held = [
						tQueue("deleteHeld", { service: done.heldBy || tQueue("deleteHeldService") }),
						...(done.takenBack ? [tQueue("deleteHeldRest")] : []),
					].join(" ");
					if (!(await askConfirm(held, "delete"))) throw new Error(held);
					done = await rejectPost(id, true);
				}
				if (!done.ok) throw new Error(done.error);
				onClose();
			}
		},
		[item, onClose, tQueue],
	);

	const handlePostLater = useCallback(
		async (
			_id: string,
			at: Date,
			accountIds: string[],
			perAccountContent: Record<
				string,
				{ content: string; hashtags: string; settings: Record<string, unknown> }
			>,
			copy?: PostCopy,
		) => {
			const done = await postLaterPost({ item, accountIds, perAccountContent, copy, at });
			if (!done.ok) throw new Error(done.error);
			onClose();
		},
		[item, onClose],
	);

	// Save text keeps the post in To review; later saves build on what was stored.
	const [savedMeta, setSavedMeta] = useState<Record<string, unknown> | null>(null);
	const handleSaveText = useCallback(
		async (_id: string, accountIds: string[], copy: PostCopy): Promise<string | undefined> => {
			const base = savedMeta ? { ...item, social_meta: savedMeta } : item;
			const stored = await saveReviewText({ item: base, accountIds, copy });
			if (!stored) throw new Error("");
			setSavedMeta(stored);
			return undefined;
		},
		[item, savedMeta],
	);

	const handleRegenerate = useCallback(
		async (id: string, tid: string) => {
			if (!accountRows) return;
			await regeneratePost({ id, templateId: tid });
			await refetchItem();
		},
		[accountRows, refetchItem],
	);

	const handleDuplicate = useCallback(
		async (_id: string) => {
			if (!accountRows) return;
			await duplicatePost({ pipelineId, item });
		},
		[accountRows, pipelineId, item],
	);

	const handleRegenerateFromTranscript = useCallback(
		async (
			_id: string,
			words: ClipWord[],
			bounds: { start_sec?: number; end_sec?: number },
		) => {
			if (!accountRows) return;
			await regeneratePostFromTranscript({
				pipelineId,
				item,
				words,
				bounds,
			});
			await refetchItem();
		},
		[accountRows, pipelineId, item, refetchItem],
	);

	const post = useMemo(() => queueItemToEditablePost(item), [item]);
	const isCurrentTemplate = item.template_id === currentTemplateId;

	return (
		<div className="flex-1 min-h-0 min-w-0 overflow-y-auto bg-background-primary">
			<div className="mx-auto max-w-ui-420 px-4 py-6 flex flex-col gap-4">
				{/* Header with close */}
				<div className="flex items-center justify-between">
					<span className="text-2 font-semibold text-text-primary">
						{postKind === "text" ? t("titleText") : postKind === "image" ? t("titleImage") : t("title")}
					</span>
					<button
						type="button"
						onClick={onClose}
						title={t("back")}
						aria-label={t("back")}
						className="flex items-center justify-center w-7 h-7 rounded-md text-text-secondary hover:text-text-primary hover:bg-background-tertiary transition-colors"
					>
						<X size={16} />
					</button>
				</div>

				{/* Video player */}
				<div
					className="w-full rounded-xl overflow-hidden bg-black flex items-center justify-center"
					style={aspectStyle ? { aspectRatio: aspectStyle } : undefined}
				>
					{postKind === "text" ? (
						<div className="py-10 px-4 text-2 text-text-muted">{t("textOnly")}</div>
					) : videoUrl && postKind === "image" ? (
						// biome-ignore lint/performance/noImgElement: a user's posted image, any host
						<img src={videoUrl} alt="" className="w-full h-full object-contain" />
					) : videoUrl ? (
						<video
							key={videoUrl}
							src={videoUrl}
							controls
							playsInline
							className="w-full h-full object-contain"
						/>
					) : (
						<div className="py-16 text-1 text-text-muted">
							{t("noVideo")}
						</div>
					)}
				</div>

				{/* Edit button: an image or text post has no template to open. */}
				{postKind === "video" ? (
				<button
					type="button"
					onClick={handleEdit}
					disabled={opening}
					className="flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg text-2 font-medium bg-primary/15 text-primary hover:bg-primary/25 ring-1 ring-primary/30 transition-colors disabled:opacity-60"
				>
					{opening ? (
						<Loader2 size={15} className="animate-spin" />
					) : (
						<Pencil size={15} />
					)}
					{isCurrentTemplate ? t("editThis") : t("editInEditor")}
				</button>
				) : null}

				{item.plan_answer ? (
					<section aria-label={t("planAnswer")} className="space-y-1 rounded-xl border border-border bg-background-secondary p-3">
						<h3 className="text-1 font-semibold text-text-secondary">{t("planAnswer")}</h3>
						<PlanSaid said={item.plan_answer} />
					</section>
				) : null}

				{/* Reused review card (light theme) */}
				<div className="rounded-xl overflow-hidden bg-white shadow-lg">
					<ReviewCard
						post={post}
						onAction={handleAction}
						onPostLater={handlePostLater}
						onSaveText={handleSaveText}
						onRegenerate={handleRegenerate}
						onDuplicate={handleDuplicate}
						onRegenerateFromTranscript={handleRegenerateFromTranscript}
						socialAccounts={socialAccounts}
						initialAccountIds={item.selected_account_ids}
						defaultPublishingProfiles={pipelineSettings.profiles}
						publishSettings={pipelineSettings.publishSettings}
						requiredTextRules={pipelineSettings.requiredTextRules}
						writing={pipelineSettings.writing}
						hideEditVideoLink
					/>
				</div>
			</div>
		</div>
	);
};

export default GeneratedVideoReview;
