import type { PostCopy } from "@/lib/posting/copy";
import { postKindOf } from "@/lib/posting/post-kind";
import { History, Loader2, Pencil, X } from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useCallback, useMemo, useState } from "react";
import type { ClipWord } from "@/app/(workspace)/workspace/media/components/clip-transcript-editor";
import ReviewCard from "@/app/(workspace)/workspace/media/components/review-card";
import {
	approvePost,
	duplicatePost,
	fetchReviewPipelineSettings,
	fetchSocialAccounts,
	NO_PIPELINE_SETTINGS,
	postLaterPost,
	postNowPost,
	type QueueChange,
	queueItemToEditablePost,
	type ReviewQueueItem,
	regeneratePost,
	regeneratePostFromTranscript,
	rejectPost,
	saveReviewText,
	type SocialAccount,
} from "@/lib/clip/review-actions";
import { askConfirm } from "@/lib/editor/web-confirm";
import { useVisiblePoll } from "@/lib/hooks/use-visible-poll";
import { usePostWords } from "@/lib/i18n/use-post-words";
import { type ApprovedState, approvedState } from "@/lib/pipeline/approved-list";
import { LinkedText } from "@/components/linked-text";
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

/** What the card offers of a post past review. A post that never finished posting can only be posted again. */
const CARD_MODE: Record<ApprovedState, "approved" | "sent"> = {
	waiting: "approved",
	paused: "approved",
	scheduled: "approved",
	failed: "approved",
	stuck: "approved",
	posting: "sent",
	posted: "sent",
};
/** Where a post that is being sent is asked after: it takes a minute or two. */
const POSTING_POLL_MS = 10_000;

/**
 * Replaces the editor Preview canvas with a player for a generated video plus
 * the shared ReviewCard (social profiles + AI titles/captions/hashtags +
 * approve/post now/schedule), whose buttons stay in view below it. An Edit
 * button opens that generation's template for editing via the host page's
 * template-switch hook.
 *
 * The window stays after Approve and says what comes next: a post goes out at
 * its pipeline's next posting time where that has any, else it waits for a
 * person (Publish → Approved lists it).
 */
export const GeneratedVideoReview: React.FC<GeneratedVideoReviewProps> = ({
	item: initialItem,
	onClose,
}) => {
	const t = useTranslations("editorPanelsA.generatedVideoReview");
	const tQueue = useTranslations("pipelinePublish.upcoming");
	const tPosts = useTranslations("pipelinePublish.approvedPosts");
	const tDrawer = useTranslations("pipelinePublish.drawer");
	// A guest's review copy lives in this browser: nothing is fetched or changed here.
	const accountRows = useMemo(() => getEditorHost().libraries.account, []);
	const currentTemplateId = useMemo(
		getEditorTemplateId,
		[],
	);
	const [item, setItem] = useState<ReviewQueueItem>(initialItem);
	const [socialAccounts, setSocialAccounts] = useState<SocialAccount[]>([]);
	const [pipelineSettings, setPipelineSettings] = useState(NO_PIPELINE_SETTINGS);
	/** The accounts and the pipeline were asked for: until then the buttons would say the wrong thing. */
	const [ready, setReady] = useState(false);
	const [opening, setOpening] = useState(false);
	const words = usePostWords(socialAccounts);
	/** What the last Post now came to, when the row itself does not say it. */
	const [note, setNote] = useState<string[]>([]);
	/** The bar under the scrolling part, which the card's buttons go into. */
	const [actionsHost, setActionsHost] = useState<HTMLElement | null>(null);

	const pipelineId = (item.pipeline_id as string | null | undefined) ?? null;
	const reframeRatio = (
		item.social_meta as { reframe_ratio?: string } | undefined
	)?.reframe_ratio;
	const aspectStyle = ratioToAspectStyle(reframeRatio);
	const videoUrl = item.trimmed_video_url || item.source_video_url || "";
	const postKind = postKindOf(item);
	/** Where it stands once it left review, else null. */
	const state = approvedState(item);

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
			setReady(true);
		})();
		return () => {
			cancelled = true;
		};
	}, [accountRows, pipelineId]);

	// Re-fetch the row after a mutation so the player shows the fresh video.
	const refetchItem = useCallback(async () => {
		if (!accountRows) return;
		try {
			// A shared pipeline's row is its owner's: it is found by its pipeline.
			const params = new URLSearchParams({ id: item.id, limit: "1", ...(pipelineId ? { pipelineId } : {}) });
			const res = await fetch(`/api/pipeline-queue?${params}`, {
				credentials: "include",
			});
			if (!res.ok) return;
			const { items } = (await res.json()) as { items?: ReviewQueueItem[] };
			const fresh = (items ?? []).find((it) => it.id === item.id);
			if (fresh) setItem((prev) => ({ ...prev, ...fresh }));
		} catch (err) {
			console.warn("[GeneratedVideoReview] Failed to refresh row:", err);
		}
	}, [accountRows, item.id, pipelineId]);
	useVisiblePoll(() => void refetchItem(), POSTING_POLL_MS, state === "posting");

	/** Shows the row as a change left it. What its posting service made of it is on the row itself. */
	const take = useCallback(
		async (done: QueueChange) => {
			if (done.item) setItem((prev) => ({ ...prev, ...done.item }));
			if (!done.ok || done.refused !== undefined || !done.item) await refetchItem();
		},
		[refetchItem],
	);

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
			setNote([]);
			if (action === "approve") {
				const done = await approvePost({ item, accountIds, perAccountContent, copy });
				if (!done.ok) throw new Error(done.error);
				// The row says what its posting service answered; it says "approved" even when that is not read back.
				await take({ ...done, item: done.item ?? { ...item, status: "approved" } });
			} else if (action === "reject") {
				// Rejecting an approved post deletes it, which is asked first.
				if (state && !(await askConfirm(tQueue(state === "scheduled" ? "deleteAskScheduled" : "deleteAsk"), "delete"))) return;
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
		[item, onClose, state, take, tQueue],
	);

	const handlePostNow = useCallback(
		async (_id: string, accountIds: string[], copy: PostCopy, changed: boolean): Promise<boolean> => {
			setNote([]);
			const { outcome, item: after, saved } = await postNowPost({ item, accountIds, copy, changed });
			setItem(after);
			if (outcome.refused !== undefined || outcome.noAnswer) {
				setNote(words.outcome(outcome).lines);
				await refetchItem();
			}
			return saved;
		},
		[item, refetchItem, words],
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
			setNote([]);
			const done = await postLaterPost({ item, accountIds, perAccountContent, copy, at });
			await take(done);
			if (!done.ok) throw new Error(done.error);
		},
		[item, take],
	);

	// Save text keeps the post where it is; later saves build on what was stored.
	const handleSaveText = useCallback(
		async (_id: string, accountIds: string[], copy: PostCopy): Promise<string | undefined> => {
			const done = await saveReviewText({ item, accountIds, copy });
			await take(done);
			if (!done.ok) throw new Error(done.error);
			if (done.refused !== undefined) throw new Error(done.refused);
			return state ? tQueue("saved") : undefined;
		},
		[item, state, take, tQueue],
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

	/** Past posts of this post's pipeline, in the drawer beside this window. */
	const openPastPosts = () => {
		window.dispatchEvent(
			new CustomEvent("ae:open-pipeline-settings", { cancelable: true, detail: { pipelineId, tab: "publish", publishPanel: "past" } }),
		);
		onClose();
	};
	const reasons = state && state !== "posting" ? words.reasons(item) : [];
	const status =
		state || note.length > 0 ? (
			<div role="status" className="space-y-1 text-1 text-gray-11" data-post-state={state ?? "reviewing"}>
				{state ? (
					<p className={`text-2 font-medium ${state === "failed" || state === "stuck" ? "text-red-11" : state === "posted" ? "text-emerald-11" : "text-gray-12"}`}>
						{words.state(item, state)}
					</p>
				) : null}
				{[...new Set([...note, ...reasons])].map((line) => (
					<p key={line} className="break-words text-red-11">
						<LinkedText text={line} />
					</p>
				))}
				{state && CARD_MODE[state] === "approved" && pipelineId ? <p>{tPosts("listedThere")}</p> : null}
				{state === "posted" && pipelineId ? (
					<button
						type="button"
						onClick={openPastPosts}
						className="mt-1 mb-3 flex w-full items-center justify-center gap-1.5 rounded-lg border border-gray-6 px-3 py-2 text-2 font-medium text-gray-12 hover:bg-gray-3 transition-colors"
					>
						<History size={15} aria-hidden /> {tDrawer("pastPosts")}
					</button>
				) : null}
			</div>
		) : null;

	return (
		<div className="flex-1 min-h-0 min-w-0 flex flex-col bg-background-primary">
			<div className="flex-1 min-h-0 overflow-y-auto">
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
						mode={state ? CARD_MODE[state] : "review"}
						status={status}
						actionsHost={ready ? actionsHost : null}
						onAction={handleAction}
						onPostNow={accountRows && pipelineSettings.role === "owner" ? handlePostNow : undefined}
						onPostLater={state === "stuck" ? undefined : handlePostLater}
						onSaveText={state === "stuck" ? undefined : handleSaveText}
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
			<div ref={setActionsHost} className="mx-auto w-full max-w-ui-420 shrink-0 max-h-[50%] overflow-y-auto" data-review-actions />
		</div>
	);
};

export default GeneratedVideoReview;
