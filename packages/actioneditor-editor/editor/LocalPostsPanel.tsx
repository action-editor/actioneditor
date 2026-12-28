"use client";

/**
 * Publish → To review for a guest, and for a pipeline saved on this device
 * only: the posts Generate All made here (services/local-posts.ts). Each shows
 * its video, with a title, description and hashtags that can be edited,
 * copied, and downloaded with the MP4.
 *
 * In the desktop app and on the AWS editor machine the posts are files on that
 * computer (`To review/` in its library). Posting them for the person, on a
 * schedule or straight to a network, goes through an account: "Send to my
 * account" puts a post in the account's review queue
 * (services/send-post-to-account.ts), through the AWS machine's signed-in
 * account or the site's own session, and the account posts it through our
 * shared HighLevel (paid plans) or the person's own (any plan). A guest is told
 * how to get there; this panel never posts by itself.
 */

import { Check, Copy, Download, ListVideo, Loader2, Send, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { postCopyText } from "@/lib/bulk-generate/local-post-copy";
import { desktopBridge } from "@/lib/desktop/bridge";
import { guestSignInHref } from "@/lib/editor/session";
import { currentSendRoute, sendPostToAccount } from "../services/send-post-to-account";
import { addLocalScheduled } from "../services/local-scheduled-work";
import { SEND_POST_KIND } from "../services/local-scheduled-runners";
import { FootageGapNotice } from "./generate/FootageGapNotice";
import { RunLater } from "./RunLater";
import { OwnHighLevelPitch } from "./OwnHighLevelPitch";
import {
	deleteLocalPost,
	LOCAL_POSTS_CHANGED_EVENT,
	type LocalPost,
	listLocalPosts,
	postFileName,
	postsAreFiles,
	updateLocalPost,
} from "../services/local-posts";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { PROJECT_HOME, PROJECT_HOME_HOST } from "@/lib/site/project-home";

const PROJECT_HOME_SITE = PROJECT_HOME_HOST.replace(/^www\./, "");

function useObjectUrl(blob: Blob | undefined): string | null {
	// Made inside the effect (not useMemo) so a dev double-mount can't revoke the URL the card still shows.
	const [url, setUrl] = useState<string | null>(null);
	useEffect(() => {
		if (!blob) {
			setUrl(null);
			return;
		}
		const next = URL.createObjectURL(blob);
		setUrl(next);
		return () => URL.revokeObjectURL(next);
	}, [blob]);
	return url;
}

/** Where a card may send its post: the account pipeline (null: "From my computer"), or nowhere. */
type SendTarget = { guest: boolean; pipelineId: string | null } | null;

function SendButton({ post, target }: { post: LocalPost; target: NonNullable<SendTarget> }) {
	const t = useTranslations("pipelinePublish.localPosts");
	const [busy, setBusy] = useState(false);
	const [note, setNote] = useState<string | null>(null);
	if (post.sentToQueueId) {
		return (
			<span data-post-sent className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-emerald-8/40 text-emerald-11">
				<Check size={10} /> {t("inReviewQueue")}
			</span>
		);
	}
	const send = async () => {
		if (busy) return;
		setBusy(true);
		setNote(null);
		try {
			const sent = await sendPostToAccount(post, { guest: target.guest, pipelineId: target.pipelineId });
			setNote(sent.pipelineName ? t("sentTo", { pipeline: sent.pipelineName }) : t("sent"));
		} catch (err) {
			setNote(err instanceof Error ? err.message : t("sendFailed"));
		} finally {
			setBusy(false);
		}
	};
	return (
		<>
			<button
				type="button"
				data-send-post
				disabled={busy}
				onClick={() => void send()}
				title={t("sendTitle")}
				className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-primary/50 text-primary hover:bg-primary/10 disabled:opacity-60"
			>
				{busy ? <Loader2 size={10} className="animate-spin" /> : <Send size={10} />} {t("send")}
			</button>
			{note ? <span className="basis-full text-right text-text-muted">{note}</span> : null}
		</>
	);
}

function PostCard({ post, sendTarget }: { post: LocalPost; sendTarget: SendTarget }) {
	const t = useTranslations("pipelinePublish.localPosts");
	const locale = useLocale();
	const blobUrl = useObjectUrl(post.video);
	const src = blobUrl ?? post.videoUrl ?? null;
	const [title, setTitle] = useState(post.title);
	const [description, setDescription] = useState(post.description);
	const [tags, setTags] = useState(post.hashtags.join(" "));
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		setTitle(post.title);
		setDescription(post.description);
		setTags(post.hashtags.join(" "));
	}, [post.title, post.description, post.hashtags]);

	const hashtags = tags
		.split(/[\s,]+/)
		.map((t) => t.trim())
		.filter(Boolean)
		.map((t) => (t.startsWith("#") ? t : `#${t}`));
	const save = () => {
		if (title === post.title && description === post.description && hashtags.join(" ") === post.hashtags.join(" ")) return;
		void updateLocalPost(post.id, { title, description, hashtags });
	};
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(postCopyText({ title, description, hashtags }));
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1500);
		} catch {
			/* clipboard blocked */
		}
	};

	return (
		<div data-local-post={post.id} className="rounded-lg border border-border bg-background-secondary p-2 space-y-2">
			<div className="flex gap-2">
				{src ? (
					// biome-ignore lint/a11y/useMediaCaption: a generated video; its words are in the fields beside it.
					<video
						src={src}
						controls
						playsInline
						preload="metadata"
						className="w-24 shrink-0 rounded bg-black object-contain"
						style={{ aspectRatio: post.width && post.height ? `${post.width} / ${post.height}` : "9 / 16" }}
					/>
				) : (
					<div className="w-24 aspect-[9/16] shrink-0 rounded bg-background-tertiary text-9px text-text-muted flex items-center justify-center text-center p-1">
						{t("videoMissing")}
					</div>
				)}
				<div className="flex-1 min-w-0 space-y-1.5">
					<input
						aria-label={t("titleLabel")}
						value={title}
						onChange={(e) => setTitle(e.target.value)}
						onBlur={save}
						className="w-full text-11px font-semibold px-1.5 py-1 rounded border border-border bg-background-tertiary text-text-primary"
					/>
					<textarea
						aria-label={t("descriptionLabel")}
						value={description}
						onChange={(e) => setDescription(e.target.value)}
						onBlur={save}
						rows={4}
						className="w-full text-10px leading-relaxed px-1.5 py-1 rounded border border-border bg-background-tertiary text-text-secondary resize-y"
					/>
					<input
						aria-label={t("hashtagsLabel")}
						value={tags}
						onChange={(e) => setTags(e.target.value)}
						onBlur={save}
						className="w-full text-10px px-1.5 py-1 rounded border border-border bg-background-tertiary text-primary"
					/>
				</div>
			</div>
			<FootageGapNotice gaps={post.footageGaps} />
			<div className="flex flex-wrap items-center gap-1.5 text-10px">
				<span className="text-text-muted mr-auto">
					{[post.ratioId, post.durationSec ? `${Math.round(post.durationSec)}s` : null, new Date(post.createdAt).toLocaleString(locale)]
						.filter(Boolean)
						.join(" · ")}
				</span>
				<button
					type="button"
					onClick={() => void copy()}
					className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-border text-text-muted hover:text-text-secondary"
				>
					<Copy size={10} /> {copied ? t("copied") : t("copyText")}
				</button>
				{src ? (
					<a
						href={src}
						download={postFileName({ title, ratioId: post.ratioId })}
						className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-border text-text-muted hover:text-text-secondary"
					>
						<Download size={10} /> MP4
					</a>
				) : null}
				{sendTarget ? <SendButton post={post} target={sendTarget} /> : null}
				{/* On a machine signed in to an account, with no session of its own: an open
				    tab sends it at that time, and the account's Auto post takes it from there. */}
				{sendTarget?.guest && !post.sentToQueueId ? (
					<RunLater
						guest
						className="basis-full flex justify-end"
						label={t("sendLater")}
						schedule={async (at) => {
							await addLocalScheduled({
								kind: SEND_POST_KIND,
								label: "Send to my account",
								detail: title || null,
								at,
								args: { postId: post.id, ...(sendTarget.pipelineId ? { pipelineId: sendTarget.pipelineId } : {}) },
							});
							return t("sendLaterScheduled");
						}}
					/>
				) : null}
				<button
					type="button"
					aria-label={t("deletePost")}
					onClick={() => void deleteLocalPost(post.id)}
					className="flex items-center px-1.5 py-0.5 rounded border border-border text-text-muted hover:text-red-11"
				>
					<Trash2 size={10} />
				</button>
			</div>
		</div>
	);
}

interface ToReviewNoteOpts {
	guest: boolean;
	files: boolean;
	machine: boolean;
	machineAccount: boolean;
	desktopBundled: boolean;
}

/** Pure: which note toReviewNote writes, as keys (pipelinePublish.localPosts.note.*). */
export function toReviewNoteKeys(opts: ToReviewNoteOpts): {
	where: "machine" | "files" | "browser";
	variant: "machineAccount" | "machine" | "account" | "desktop" | "guest";
} {
	const where = opts.machine ? "machine" : opts.files ? "files" : "browser";
	const variant = opts.machine
		? opts.machineAccount
			? "machineAccount"
			: "machine"
		: !opts.guest
			? "account"
			: opts.desktopBundled
				? "desktop"
				: "guest";
	return { where, variant };
}

/** Pure: the note above To review, for where the editor is running (English; the panel shows it translated). */
export function toReviewNote(opts: ToReviewNoteOpts): string {
	const where = opts.machine
		? "on this machine, in its To review folder"
		: opts.files
			? "on this computer, in Documents/Action Editor/To review"
			: "in this browser";
	const kept = `Videos you generate are kept ${where}, with their title, description and hashtags. Download them and post them yourself`;
	// Posting for you (now, on a schedule, or auto-posting) needs your own
	// HighLevel, on any plan, or a paid plan's social accounts: a free account
	// connects no accounts through ours (lib/posting/connect-quota.ts).
	const posting = "Posting for you needs your own HighLevel (any plan) or a paid plan.";
	if (opts.machine) {
		return opts.machineAccount
			? `${kept}, or send them to your Action Editor account to schedule, auto-post or post now. ${posting}`
			: `${kept}, or sign in with Action Editor on this machine's settings page to send them to your account and post from there. ${posting}`;
	}
	if (!opts.guest) {
		return `${kept}, or send them to your account's review queue to schedule, auto-post or post now. ${posting}`;
	}
	if (opts.desktopBundled) {
		return `${kept}, or open Action Editor signed in (they come with you) to send them to your account and post from there. ${posting}`;
	}
	return `${kept}. To have them posted for you, on a schedule or straight to TikTok, YouTube or Instagram, sign up free and connect your own HighLevel, or choose a paid plan.`;
}

export function LocalPostsPanel({
	pipelineId,
	guest,
	sendToPipelineId = null,
	compact = false,
}: {
	/** The pipeline whose posts to list; "*" for every one (videos on this computer). */
	pipelineId: string;
	guest: boolean;
	/** The account pipeline a sent post joins; null sends it to "From my computer". */
	sendToPipelineId?: string | null;
	/** Inside an account pipeline's To review: no pitch, nothing when there are no posts. */
	compact?: boolean;
}) {
	const t = useTranslations("pipelinePublish.localPosts");
	const [posts, setPosts] = useState<LocalPost[] | null>(null);
	const bridge = desktopBridge();
	const machine = Boolean(bridge?.server);
	const [machineAccount, setMachineAccount] = useState(false);
	useEffect(() => {
		if (!bridge?.saveTo) return;
		let live = true;
		void bridge.saveTo
			.destinations()
			.then((list) => {
				if (live) setMachineAccount(list.some((d) => d.provider === "actioneditor"));
			})
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, [bridge]);
	const route = currentSendRoute(guest);
	const sendTarget: SendTarget =
		route === "session" || (route === "machine" && machineAccount) ? { guest, pipelineId: sendToPipelineId } : null;
	const reload = useCallback(() => {
		void listLocalPosts(pipelineId)
			.then(setPosts)
			.catch(() => setPosts([]));
	}, [pipelineId]);
	useEffect(() => {
		reload();
		const onChange = (ev: Event) => {
			const id = (ev as CustomEvent<{ pipelineId?: string }>).detail?.pipelineId;
			if (!id || pipelineId === "*" || id === pipelineId) reload();
		};
		window.addEventListener(LOCAL_POSTS_CHANGED_EVENT, onChange);
		return () => window.removeEventListener(LOCAL_POSTS_CHANGED_EVENT, onChange);
	}, [pipelineId, reload]);

	const desktopBundled = Boolean(bridge && !machine && bridge.mode === "bundled");
	if (compact && (posts === null || posts.length === 0)) return null;
	const cards = posts?.map((post) => <PostCard key={post.id} post={post} sendTarget={sendTarget} />);
	if (compact) {
		return (
			<div data-local-posts data-device-posts className="space-y-2">
				<p className="text-10px font-semibold text-text-secondary">
					{t("deviceVideos", { count: posts?.length ?? 0 })}
				</p>
				{cards}
			</div>
		);
	}

	return (
		<div data-local-posts className="w-full h-full overflow-y-auto p-3 space-y-2">
			<div className="rounded-lg border border-border bg-background-tertiary p-2.5 space-y-1.5">
				<p className="text-10px text-text-muted leading-relaxed">
					{(() => {
						const note = toReviewNoteKeys({ guest, files: postsAreFiles(), machine, machineAccount, desktopBundled });
						// The Claude artifact has no account: posting is on the website, linked below.
						if (isClaudeArtifact()) return t("note.artifact", { where: t(`note.where.${note.where}`), site: PROJECT_HOME_SITE });
						return t(`note.${note.variant}`, { where: t(`note.where.${note.where}`) });
					})()}
				</p>
				{machine && !machineAccount && bridge?.saveTo ? (
					<a
						href={bridge.saveTo.settingsUrl}
						target="_blank"
						rel="noopener"
						className="inline-block text-10px font-semibold text-primary hover:underline"
					>
						{t("signInOnMachine")}
					</a>
				) : guest && desktopBundled ? (
					<button
						type="button"
						onClick={() => void bridge?.open("live")}
						className="inline-block text-10px font-semibold text-primary hover:underline"
					>
						{t("openSignedIn")}
					</button>
				) : isClaudeArtifact() ? (
					<a
						href={`${PROJECT_HOME}/app`}
						target="_blank"
						rel="noopener noreferrer"
						className="inline-block text-10px font-semibold text-primary hover:underline"
					>
						{t("postFromSite", { site: PROJECT_HOME_SITE })}
					</a>
				) : guest && !machine ? (
					<a
						href={guestSignInHref()}
						className="inline-block text-10px font-semibold text-primary hover:underline"
					>
						{t("signUpFree")}
					</a>
				) : null}
				{isClaudeArtifact() ? null : <OwnHighLevelPitch signedIn={!guest} />}
			</div>
			{posts === null ? null : posts.length === 0 ? (
				<div className="flex flex-col items-center justify-center py-6 text-center gap-1">
					<ListVideo size={22} className="text-text-muted opacity-60" />
					<p className="text-11px text-text-secondary font-medium">{t("emptyTitle")}</p>
					<p className="text-10px text-text-muted">
						{t("emptyHint")}
					</p>
				</div>
			) : (
				cards
			)}
		</div>
	);
}
