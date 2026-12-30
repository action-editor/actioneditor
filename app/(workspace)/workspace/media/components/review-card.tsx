"use client";

import { containsText } from "@/lib/posting/required-text-rules";
import { trialReelShare } from "@/lib/posting/trial-reels";
import { createContext, useState, useEffect, useCallback, useContext, useId, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
	Check, X, Plus, Search, ChevronDown, RefreshCw, Edit2, Save,
	Calendar as CalendarIcon, Eye, EyeOff, MessageSquare, Music2,
	Globe, Lock, Users, Send, Heart, Bookmark, FileText, CopyPlus,
	AlertTriangle, Download, Trash2,
} from "lucide-react";
import dynamic from "@/src/web/dynamic";
import { useLocale, useTranslations } from "use-intl";
import { ClipTranscriptEditor, type ClipWord } from "./clip-transcript-editor";
import type { SocialAccount } from "@/lib/clip/review-actions";
import { usePostWords } from "@/lib/i18n/use-post-words";
import { useProjectStore } from "@/packages/actioneditor-editor/stores/project-store";
import { ContentWritingModelPicker } from "@/packages/actioneditor-editor/editor/ContentWritingModelPicker";
import { FootageGapNotice } from "@/packages/actioneditor-editor/editor/generate/FootageGapNotice";
import { platformAccent, platformTint } from "@/packages/actioneditor-editor/editor/platform-brand-colors";
import {
	type CopyLayer,
	type CopyTarget,
	copyIsWeak,
	hasOwnBlock,
	hasOwnText,
	layerAt,
	type PostCopy,
	readCopy,
	resolveCopy,
	setLayer,
	setPlatformSettings,
	settingsToPost,
	staleAgainstGeneral,
	suggestPlatformSettings,
	toTagList,
} from "@/lib/posting/copy";
import { accountPublishSettings, type PublishSettings } from "@/lib/posting/pipeline-settings";
import { platformInfo } from "@/lib/posting/platforms";
import { postKindOf } from "@/lib/posting/post-kind";
import { cannotScheduleAmong } from "@/lib/posting/can-schedule";
import { type PipelineWriting, writingShared } from "@/lib/social/pipeline-writing";
import { footageGapsFromSocialMeta } from "@/lib/render/gate";
import { groundingForReviewClip } from "@/lib/social/review-grounding";

/** Read-only AI conversation viewer (lazy — only loads when opened). */
const ChatTranscriptDialog = dynamic(
	() =>
		import("@/packages/actioneditor-editor/editor/ai-director/ChatTranscriptDialog").then(
			(m) => m.ChatTranscriptDialog,
		),
	{ ssr: false },
);
import {
	useExportCapabilities,
	WEBCODECS_UNSUPPORTED_MESSAGE,
	MOBILE_EXPORT_WARNING,
} from "@/lib/render/use-export-capabilities";

/* ================================================================== */
/*  Shared constants                                                  */
/* ================================================================== */

/**
 * Compare two word-level transcripts (text, deletion flag, and timing) to
 * decide whether the user has edited the clip since it was generated.
 */
function wordsChanged(a: ClipWord[], b: ClipWord[]): boolean {
	if (a.length !== b.length) return true;
	for (let i = 0; i < a.length; i++) {
		if (a[i].text !== b[i].text) return true;
		if (!!a[i].deleted !== !!b[i].deleted) return true;
		if (Math.abs(a[i].start - b[i].start) > 0.001) return true;
		if (Math.abs(a[i].end - b[i].end) > 0.001) return true;
	}
	return false;
}

const PLATFORMS = [
	"facebook", "instagram", "google_business", "linkedin",
	"tiktok", "youtube", "pinterest",
] as const;
type Platform = (typeof PLATFORMS)[number];

/** Label, limits and colours from the one platform list (lib/posting/platforms.ts): X, Threads and the rest are never shown as Facebook. */
function platformMeta(platform: string | undefined | null): { label: string; color: string; bg: string; charLimit: number; icon: string } {
	const info = platformInfo(platform);
	return { label: info.label, color: platformAccent(info.id), bg: platformTint(info.id), charLimit: info.captionMax, icon: info.icon };
}

/* ================================================================== */
/*  Types                                                              */
/* ================================================================== */

/** Per-account content overrides */
export interface AccountContent {
	content: string;
	hashtags: string;
	settings: Record<string, unknown>;
}

/** A default publishing profile configured per-pipeline in Generation Settings */
export interface DefaultPublishingProfile {
	accountId: string;
	platform: string;
	accountName: string;
	settings: Record<string, unknown>;
}

/** Each account once, though it may have more than one card. */
const profileAccountIds = (profiles: readonly DefaultPublishingProfile[]) => [...new Set(profiles.map((p) => p.accountId))];

/** Minimal shape of a required-text rule, used to warn on missing required text in review. */
export interface RequiredTextRuleLite {
	scopeMode: "platform" | "account";
	platform: string;
	accountId?: string;
	field: "description" | "hashtags" | "title";
	mode?: "merge" | "replace";
	position: "prepend" | "append";
	text: string;
}

export interface EditablePost {
	id: string;
	title: string;
	content: string;
	mediaUrl: string;
	hashtags: string;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	_queueItem?: Record<string, any>;
}

interface ReviewCardProps {
	post: EditablePost;
	/**
	 * `perAccountContent` is each selected account's text as it will post;
	 * `copy` is the text in layers (General → platform → account).
	 * Store `copy` with writeCopy; the map is for
	 * callers that only need to show or check it.
	 */
	onAction: (
		id: string,
		action: "approve" | "reject",
		accountIds: string[],
		perAccountContent?: Record<string, AccountContent>,
		copy?: PostCopy,
	) => void | Promise<void>;
	/** @deprecated — the new per-account model manages content internally. Kept for compatibility. */
	onEdit?: (id: string, field: keyof EditablePost, value: string) => void;
	/** @deprecated — the new per-account model manages settings internally. Kept for compatibility. */
	onPlatformSettingChange?: (id: string, platform: Platform, key: string, value: string) => void;
	onRegenerate?: (id: string, templateId: string) => Promise<void>;
	/**
	 * Duplicate this generated clip into a separate copy (its own template +
	 * queue row) so the same video can be edited independently and
	 * scheduled/posted more than once (e.g. multiple times the same day).
	 */
	onDuplicate?: (id: string) => Promise<void>;
	/**
	 * Transcript-aware regeneration: re-trims + re-subtitles the clip from the
	 * edited word-level transcript (Part B). Resolves when the row has been
	 * updated; rejects on failure so the card can surface the error.
	 */
	onRegenerateFromTranscript?: (
		id: string,
		words: ClipWord[],
		bounds: { start_sec?: number; end_sec?: number },
	) => Promise<void>;
	socialAccounts: SocialAccount[];
	/** `approved`: past review, so it is posted, given a time or deleted. `sent`: nothing about it can be changed any more. */
	mode?: "review" | "schedule" | "update" | "approved" | "sent";
	onSchedule?: (id: string) => void;
	/**
	 * Post now sends what the card shows to its accounts, once the person said yes to them by name.
	 * `changed`: the person edited something and did not save it. Resolves true when what the card shows
	 * was saved; what it came to is the caller's to show (`status`). Absent → no Post now button.
	 */
	onPostNow?: (id: string, accountIds: string[], copy: PostCopy, changed: boolean) => Promise<boolean>;
	/** Where the post stands, and what the last press came to: shown above the buttons. */
	status?: ReactNode;
	/** Where the buttons go when not under the card, e.g. a bar that stays in view. Null until that is there. */
	actionsHost?: HTMLElement | null;
	/**
	 * Review and approved: Post later saves the accounts and copy and posts at `at`.
	 * Throws a message to show. Absent → no Post later control.
	 */
	onPostLater?: (
		id: string,
		at: Date,
		accountIds: string[],
		perAccountContent: Record<string, AccountContent>,
		copy?: PostCopy,
	) => Promise<void>;
	/**
	 * Review and approved: save the text and accounts without approving, so the
	 * post stays where it is. Throws a message to show; may resolve with a note to
	 * show instead of "Saved" (required text put back). Absent → no Save text control.
	 */
	onSaveText?: (id: string, accountIds: string[], copy: PostCopy) => Promise<string | undefined>;
	/** Previously saved account IDs from the DB (e.g., from a prior approve). Takes highest priority. */
	initialAccountIds?: string[];
	/** The accounts the pipeline's Publish settings have cards for. Picked when no saved IDs exist. */
	defaultPublishingProfiles?: DefaultPublishingProfile[];
	/** The post's pipeline: what its accounts post with unless this post says otherwise. */
	publishSettings?: PublishSettings | null;
	/** Required-text rules — used to warn (non-blocking) when required text is edited out. */
	requiredTextRules?: RequiredTextRuleLite[];
	/** How the post's pipeline has its texts written: what the Regenerate buttons ask with. */
	writing?: PipelineWriting;
	/** Hide the "Edit Video" link — e.g. when embedded in the editor, which provides its own Edit button. */
	hideEditVideoLink?: boolean;
}

/* ================================================================== */
/*  Platform Icon (inline SVG logos)                                   */
/* ================================================================== */

function PlatformIcon({ platform, size = 16 }: { platform: string; size?: number }) {
	const s = { width: size, height: size };
	switch (platform) {
		case "facebook":
			return <svg {...s} viewBox="0 0 24 24" fill={platformAccent("facebook")}><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>;
		case "instagram":
			return <svg {...s} viewBox="0 0 24 24" fill={platformAccent("instagram")}><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zM12 0C8.741 0 8.333.014 7.053.072 2.695.272.273 2.69.073 7.052.014 8.333 0 8.741 0 12c0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98C8.333 23.986 8.741 24 12 24c3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98C15.668.014 15.259 0 12 0zm0 5.838a6.162 6.162 0 100 12.324 6.162 6.162 0 000-12.324zM12 16a4 4 0 110-8 4 4 0 010 8zm6.406-11.845a1.44 1.44 0 100 2.881 1.44 1.44 0 000-2.881z"/></svg>;
		case "youtube":
			return <svg {...s} viewBox="0 0 24 24" fill={platformAccent("youtube")}><path d="M23.498 6.186a3.016 3.016 0 00-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 00.502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 002.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 002.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>;
		case "tiktok":
			return <svg {...s} viewBox="0 0 24 24" fill={platformAccent("tiktok")}><path d="M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z"/></svg>;
		case "linkedin":
			return <svg {...s} viewBox="0 0 24 24" fill={platformAccent("linkedin")}><path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433a2.062 2.062 0 01-2.063-2.065 2.064 2.064 0 112.063 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"/></svg>;
		case "pinterest":
			return <svg {...s} viewBox="0 0 24 24" fill={platformAccent("pinterest")}><path d="M12.017 0C5.396 0 .029 5.367.029 11.987c0 5.079 3.158 9.417 7.618 11.162-.105-.949-.199-2.403.041-3.439.219-.937 1.406-5.957 1.406-5.957s-.359-.72-.359-1.781c0-1.668.967-2.914 2.171-2.914 1.023 0 1.518.769 1.518 1.69 0 1.029-.655 2.568-.994 3.995-.283 1.194.599 2.169 1.777 2.169 2.133 0 3.772-2.249 3.772-5.495 0-2.873-2.064-4.882-5.012-4.882-3.414 0-5.418 2.561-5.418 5.207 0 1.031.397 2.138.893 2.738a.36.36 0 01.083.345l-.333 1.36c-.053.22-.174.267-.402.161-1.499-.698-2.436-2.889-2.436-4.649 0-3.785 2.75-7.262 7.929-7.262 4.163 0 7.398 2.967 7.398 6.931 0 4.136-2.607 7.464-6.227 7.464-1.216 0-2.359-.631-2.75-1.378l-.748 2.853c-.271 1.043-1.002 2.35-1.492 3.146C9.57 23.812 10.763 24 12.017 24c6.624 0 11.99-5.367 11.99-11.988C24.007 5.367 18.641 0 12.017 0z"/></svg>;
		case "google_business":
			return <svg {...s} viewBox="0 0 24 24" fill={platformAccent("google")}><path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/><path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/><path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/></svg>;
		case "x":
		case "twitter":
			return <svg {...s} viewBox="0 0 24 24" fill="currentColor"><path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z"/></svg>;
		default:
			return <span style={{ width: size, height: size, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: size * 0.6, fontWeight: 700, color: "var(--gray-10)" }}>{platformInfo(platform).icon}</span>;
	}
}

/* ================================================================== */
/*  Helper                                                             */
/* ================================================================== */

/** Whether the post is a picture. Its address does not always say: a person's own storage serves every file under the same kind of link. */
const PreviewIsImageContext = createContext(false);

function PreviewMedia({ src }: { src: string }) {
	const className = "w-full h-full object-contain bg-black";
	return useContext(PreviewIsImageContext) ? (
		<img src={src} alt="" className={className} />
	) : (
		<video src={src} controls muted playsInline preload="metadata" className={className} />
	);
}

/** Convert a ratio string like "1:1", "9:16", "16:9", "4:5" to a CSS aspect-ratio value (e.g. "1/1", "9/16"). */
function ratioToAspectStyle(ratio?: string): string | undefined {
	if (!ratio || ratio === "source") return undefined;
	const parts = ratio.split(/[:/]/);
	if (parts.length === 2) {
		const w = parseInt(parts[0], 10);
		const h = parseInt(parts[1], 10);
		if (w > 0 && h > 0) return `${w}/${h}`;
	}
	return undefined;
}

/** Portrait frames get a fixed height and a narrower width so the bottom is not clipped. */
function previewFrameProps(
	ratio: string | undefined,
	fallbackAspect: string,
): { className: string; style: CSSProperties } {
	const aspect = ratioToAspectStyle(ratio) ?? fallbackAspect;
	const [w, h] = aspect.split("/").map(Number);
	if (w > 0 && h > w) {
		return {
			className: "mx-auto max-w-full bg-black",
			style: { aspectRatio: aspect, height: "min(18rem, 42vh)", width: "auto" },
		};
	}
	return {
		className: "w-full max-h-96 bg-black",
		style: { aspectRatio: aspect },
	};
}

/* ================================================================== */
/*  Account Search Dropdown                                            */
/* ================================================================== */

function AccountSearchDropdown({
	accounts,
	excludeIds,
	onSelect,
	onClose,
	align = "stretch",
}: {
	accounts: SocialAccount[];
	excludeIds: Set<string>;
	onSelect: (account: SocialAccount) => void;
	onClose: () => void;
	/** stretch fills the anchor; left hangs a fixed-width menu from the anchor's left edge. */
	align?: "stretch" | "left";
}) {
	const t = useTranslations("pipelinePublish.reviewCard");
	const [search, setSearch] = useState("");
	const ref = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const handler = (e: MouseEvent) => {
			if (ref.current && !ref.current.contains(e.target as Node)) onClose();
		};
		document.addEventListener("mousedown", handler);
		return () => document.removeEventListener("mousedown", handler);
	}, [onClose]);

	const filtered = useMemo(() => {
		const q = search.toLowerCase();
		return accounts.filter(
			(a) => !excludeIds.has(a.id) && (a.name.toLowerCase().includes(q) || a.platform.toLowerCase().includes(q)),
		);
	}, [accounts, excludeIds, search]);

	// Group by platform
	const grouped = useMemo(() => {
		const map = new Map<string, SocialAccount[]>();
		for (const a of filtered) {
			const arr = map.get(a.platform) ?? [];
			arr.push(a);
			map.set(a.platform, arr);
		}
		return map;
	}, [filtered]);

	return (
		<div ref={ref} className={`absolute top-full mt-1 bg-gray-1 dark:bg-gray-2 rounded-lg border border-gray-6 shadow-xl z-50 max-h-72 flex flex-col overflow-hidden ${align === "left" ? "left-0" : "left-0 right-0"}`} style={{ minWidth: 260 }}>
			<div className="p-2 border-b border-gray-6">
				<div className="flex items-center gap-2 px-2 py-1.5 bg-gray-1 dark:bg-gray-3 rounded-md border border-gray-6">
					<Search className="w-3.5 h-3.5 text-gray-10 dark:text-gray-11 shrink-0" />
					<input
						type="text"
						value={search}
						onChange={(e) => setSearch(e.target.value)}
						placeholder={t("searchAccounts")}
						autoFocus
						className="flex-1 bg-transparent text-2 text-gray-12 outline-none placeholder:text-gray-10 dark:text-gray-11"
					/>
				</div>
			</div>
			<div className="overflow-y-auto flex-1">
				{filtered.length === 0 ? (
					<p className="text-2 text-gray-10 dark:text-gray-11 text-center py-4">{t("noAccountsFound")}</p>
				) : (
					Array.from(grouped.entries()).map(([platform, accs]) => {
						const pm = platformMeta(platform);
						return (
							<div key={platform}>
								<p className="text-10px font-bold uppercase tracking-wider text-gray-10 dark:text-gray-11 px-3 pt-2 pb-1">
									{pm?.label ?? platform}
								</p>
								{accs.map((a) => (
									<button
										key={a.id}
										type="button"
										onClick={() => { onSelect(a); onClose(); }}
										className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-gray-2 dark:hover:bg-gray-3 dark:bg-gray-3 transition-colors"
									>
										<PlatformIcon platform={a.platform} size={18} />
										<span className="text-2 text-gray-11 font-medium truncate flex-1">{a.name}</span>
									</button>
								))}
							</div>
						);
					})
				)}
			</div>
		</div>
	);
}

/* ================================================================== */
/*  Platform Previews — styled like each social platform               */
/* ================================================================== */

function FacebookPreview({ content, hashtags, mediaUrl, accountName, settings, videoAspectRatio }: {
	content: string; hashtags: string; mediaUrl: string; accountName: string;
	settings: Record<string, unknown>; videoAspectRatio?: string;
}) {
	const t = useTranslations("pipelinePublish.reviewCard");
	const postType = (settings.type as string) || "post";
	return (
		<div className="bg-gray-1 dark:bg-gray-2 rounded-lg border border-gray-6 overflow-hidden">
			{/* Header */}
			<div className="flex items-center gap-2.5 px-3 py-2.5">
				<div className="w-9 h-9 rounded-full bg-gradient-to-br from-accent-9 to-accent-9 flex items-center justify-center text-white text-1 font-bold">{accountName[0]?.toUpperCase()}</div>
				<div className="flex-1 min-w-0">
					<p className="text-13px font-semibold text-gray-12 truncate">{accountName}</p>
					<p className="text-11px text-gray-10 dark:text-gray-11">{t("preview.justNow")} · <Globe className="w-3 h-3 inline" /></p>
				</div>
			</div>
			{/* Content */}
			<div className="px-3 pb-2">
				<p className="text-13px text-gray-12 whitespace-pre-wrap leading-relaxed">{content.slice(0, 500)}</p>
				{hashtags && <p className="text-13px text-accent-11 mt-1">{hashtags}</p>}
			</div>
			{/* Media */}
			{mediaUrl && (
				<div {...previewFrameProps(videoAspectRatio, postType === "reel" ? "9/16" : "16/9")}>
					<PreviewMedia src={mediaUrl} />
				</div>
			)}
			{/* Reactions bar */}
			<div className="flex items-center justify-between px-3 py-2 border-t border-gray-6 text-gray-10 dark:text-gray-11">
				<span className="text-11px flex items-center gap-1"><Heart className="w-3.5 h-3.5" /> {t("preview.like")}</span>
				<span className="text-11px flex items-center gap-1"><MessageSquare className="w-3.5 h-3.5" /> {t("preview.comment")}</span>
				<span className="text-11px flex items-center gap-1"><Send className="w-3.5 h-3.5" /> {t("preview.share")}</span>
			</div>
		</div>
	);
}

function InstagramPreview({ content, hashtags, mediaUrl, accountName, settings, videoAspectRatio }: {
	content: string; hashtags: string; mediaUrl: string; accountName: string;
	settings: Record<string, unknown>; videoAspectRatio?: string;
}) {
	const postType = (settings.type as string) || "post";
	const isReel = postType === "reel" || postType === "story";
	return (
		<div className="bg-gray-1 dark:bg-gray-2 rounded-lg border border-gray-6 overflow-hidden">
			{/* Header */}
			<div className="flex items-center gap-2.5 px-3 py-2">
				<div className="w-8 h-8 rounded-full bg-gradient-to-br from-pink-9 via-red-9 to-yellow-9 p-[2px]">
					<div className="w-full h-full rounded-full bg-gray-1 dark:bg-gray-2 flex items-center justify-center text-10px font-bold text-gray-11">{accountName[0]?.toUpperCase()}</div>
				</div>
				<p className="text-13px font-semibold text-gray-12 truncate flex-1">{accountName}</p>
			</div>
			{/* Media */}
			{mediaUrl && (
				<div {...previewFrameProps(videoAspectRatio, isReel ? "9/16" : "1/1")}>
					<PreviewMedia src={mediaUrl} />
				</div>
			)}
			{/* Actions */}
			<div className="flex items-center gap-3 px-3 py-2">
				<Heart className="w-5 h-5 text-gray-11" />
				<MessageSquare className="w-5 h-5 text-gray-11" />
				<Send className="w-5 h-5 text-gray-11" />
				<div className="flex-1" />
				<Bookmark className="w-5 h-5 text-gray-11" />
			</div>
			{/* Caption */}
			<div className="px-3 pb-3">
				<p className="text-13px text-gray-12 leading-relaxed"><span className="font-semibold">{accountName} </span>{content.slice(0, 2200)}</p>
				{hashtags && <p className="text-12px text-accent-11 mt-0.5">{hashtags}</p>}
			</div>
		</div>
	);
}

function YouTubePreview({ content, hashtags, mediaUrl, accountName, settings, videoAspectRatio }: {
	content: string; hashtags: string; mediaUrl: string; accountName: string;
	settings: Record<string, unknown>; videoAspectRatio?: string;
}) {
	const t = useTranslations("pipelinePublish.reviewCard");
	const title = (settings.title as string) || t("preview.untitledVideo");
	const videoType = (settings.type as string) || "video";
	return (
		<div className="bg-gray-1 dark:bg-gray-2 rounded-lg border border-gray-6 overflow-hidden">
			{/* Video */}
			{mediaUrl && (
				<div {...previewFrameProps(videoAspectRatio, videoType === "short" ? "9/16" : "16/9")}>
					<PreviewMedia src={mediaUrl} />
				</div>
			)}
			{/* Info */}
			<div className="p-3">
				<h4 className="text-14px font-semibold text-gray-12 leading-snug line-clamp-2">{title}</h4>
				<p className="text-11px text-gray-11 mt-1">{t("preview.youtubeMeta", { account: accountName })}</p>
				<p className="text-12px text-gray-11 mt-2 whitespace-pre-wrap line-clamp-3">{content.slice(0, 200)}</p>
				{hashtags && <p className="text-12px text-accent-11 mt-1">{hashtags}</p>}
			</div>
		</div>
	);
}

function TikTokPreview({ content, hashtags, mediaUrl, accountName, settings, videoAspectRatio }: {
	content: string; hashtags: string; mediaUrl: string; accountName: string;
	settings: Record<string, unknown>; videoAspectRatio?: string;
}) {
	return (
		<div className="bg-black rounded-xl overflow-hidden relative" style={{ maxHeight: 320 }}>
			{/* Video */}
			{mediaUrl && (
				<div {...previewFrameProps(videoAspectRatio, "9/16")}>
					<PreviewMedia src={mediaUrl} />
				</div>
			)}
			{/* Overlay caption */}
			<div className="absolute bottom-0 left-0 right-10 p-3 bg-gradient-to-t from-black/80 to-transparent">
				<p className="text-1 font-semibold text-white">@{accountName}</p>
				<p className="text-11px text-white/90 mt-1 line-clamp-3">{content.slice(0, 150)}</p>
				{hashtags && <p className="text-11px text-white/70 mt-0.5">{hashtags}</p>}
			</div>
			{/* Side actions */}
			<div className="absolute right-2 bottom-16 flex flex-col items-center gap-4">
				<Heart className="w-5 h-5 text-white" />
				<MessageSquare className="w-5 h-5 text-white" />
				<Bookmark className="w-5 h-5 text-white" />
			</div>
		</div>
	);
}

function LinkedInPreview({ content, hashtags, mediaUrl, accountName, videoAspectRatio }: {
	content: string; hashtags: string; mediaUrl: string; accountName: string;
	settings: Record<string, unknown>; videoAspectRatio?: string;
}) {
	const t = useTranslations("pipelinePublish.reviewCard");
	return (
		<div className="bg-gray-1 dark:bg-gray-2 rounded-lg border border-gray-6 overflow-hidden">
			<div className="flex items-center gap-2.5 px-3 py-2.5">
				<div className="w-10 h-10 rounded-full bg-gradient-to-br from-accent-9 to-accent-10 flex items-center justify-center text-white text-2 font-bold">{accountName[0]?.toUpperCase()}</div>
				<div>
					<p className="text-13px font-semibold text-gray-12">{accountName}</p>
					<p className="text-11px text-gray-10 dark:text-gray-11">{t("preview.justNow")} · <Globe className="w-3 h-3 inline" /></p>
				</div>
			</div>
			<div className="px-3 pb-2">
				<p className="text-13px text-gray-12 whitespace-pre-wrap leading-relaxed">{content.slice(0, 3000)}</p>
				{hashtags && <p className="text-12px text-accent-11 mt-1">{hashtags}</p>}
			</div>
			{mediaUrl && (
				<div {...previewFrameProps(videoAspectRatio, "16/9")}>
					<PreviewMedia src={mediaUrl} />
				</div>
			)}
			<div className="flex items-center gap-4 px-3 py-2 border-t border-gray-6 text-gray-10 dark:text-gray-11 text-11px">
				<span>👍 {t("preview.like")}</span><span>💬 {t("preview.comment")}</span><span>↗ {t("preview.share")}</span>
			</div>
		</div>
	);
}

function PinterestPreview({ content, mediaUrl, accountName, settings, videoAspectRatio }: {
	content: string; hashtags: string; mediaUrl: string; accountName: string;
	settings: Record<string, unknown>; videoAspectRatio?: string;
}) {
	const pinTitle = (settings.title as string) || "";
	return (
		<div className="bg-gray-1 dark:bg-gray-2 rounded-2xl border border-gray-6 overflow-hidden max-w-ui-240 mx-auto shadow-sm">
			{mediaUrl && (
				<div {...previewFrameProps(videoAspectRatio, "2/3")}>
					<PreviewMedia src={mediaUrl} />
				</div>
			)}
			<div className="p-2.5">
				{pinTitle && <p className="text-13px font-semibold text-gray-12 line-clamp-2">{pinTitle}</p>}
				<p className="text-11px text-gray-11 mt-1 line-clamp-2">{content.slice(0, 100)}</p>
				<div className="flex items-center gap-1.5 mt-2">
					<div className="w-5 h-5 rounded-full bg-gray-3 dark:bg-gray-4 flex items-center justify-center text-8px font-bold text-gray-11">{accountName[0]}</div>
					<span className="text-10px text-gray-11 font-medium">{accountName}</span>
				</div>
			</div>
		</div>
	);
}

/** Google Business CTA values and their label keys (fields.*). */
const GBP_ACTION_KEYS: Record<string, string> = {
	order: "orderOnline",
	book: "book",
	shop: "shopNow",
	learn_more: "learnMore",
	call: "callNow",
	sign_up: "signUp",
};

function GoogleBizPreview({ content, mediaUrl, accountName, settings, videoAspectRatio }: {
	content: string; hashtags: string; mediaUrl: string; accountName: string;
	settings: Record<string, unknown>; videoAspectRatio?: string;
}) {
	const t = useTranslations("pipelinePublish.reviewCard");
	const eventType = (settings.gmbEventType as string) || (settings.topicType as string) || "STANDARD";
	const title = (settings.title as string) || (settings.offerTitle as string) || "";
	const actionType = (settings.actionType as string) || "";
	return (
		<div className="bg-gray-1 dark:bg-gray-2 rounded-lg border border-gray-6 overflow-hidden">
			<div className="flex items-center gap-2.5 px-3 py-2.5 bg-gray-1 dark:bg-gray-2">
				<div className="w-10 h-10 rounded-full bg-accent-2 flex items-center justify-center"><PlatformIcon platform="google_business" size={20} /></div>
				<div>
					<p className="text-13px font-semibold text-gray-12">{accountName}</p>
					<p className="text-11px text-gray-10 dark:text-gray-11">Google Business Profile</p>
				</div>
			</div>
			{eventType !== "STANDARD" && title && (
				<div className="px-3 pb-1">
					<span className="text-10px uppercase font-bold tracking-wider text-accent-11 bg-accent-2 px-2 py-0.5 rounded">{eventType === "EVENT" ? t("fields.event") : eventType === "OFFER" ? t("fields.offer") : eventType}</span>
					<p className="text-14px font-semibold text-gray-12 mt-1">{title}</p>
				</div>
			)}
			{mediaUrl && (
				<div {...previewFrameProps(videoAspectRatio, "16/9")}>
					<PreviewMedia src={mediaUrl} />
				</div>
			)}
			<div className="px-3 py-2.5">
				<p className="text-13px text-gray-11 whitespace-pre-wrap">{content.slice(0, 1500)}</p>
			</div>
			{actionType && actionType !== "none" && (
				<div className="px-3 pb-3">
					<button type="button" className="w-full py-2 text-2 font-medium text-accent-11 bg-accent-2 rounded-md hover:bg-accent-3 transition-colors">
						{GBP_ACTION_KEYS[actionType]
							? t(`fields.${GBP_ACTION_KEYS[actionType]}` as never)
							: actionType.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}
					</button>
				</div>
			)}
		</div>
	);
}

function PlatformPreviewRouter({ platform, content, hashtags, mediaUrl, accountName, settings, videoAspectRatio }: {
	platform: Platform; content: string; hashtags: string; mediaUrl: string; accountName: string;
	settings: Record<string, unknown>; videoAspectRatio?: string;
}) {
	const props = { content, hashtags, mediaUrl, accountName, settings, videoAspectRatio };
	switch (platform) {
		case "facebook": return <FacebookPreview {...props} />;
		case "instagram": return <InstagramPreview {...props} />;
		case "youtube": return <YouTubePreview {...props} />;
		case "tiktok": return <TikTokPreview {...props} />;
		case "linkedin": return <LinkedInPreview {...props} />;
		case "pinterest": return <PinterestPreview {...props} />;
		case "google_business": return <GoogleBizPreview {...props} />;
		default: return null;
	}
}

/* ================================================================== */
/*  Platform-Specific Fields (all GHL API fields)                      */
/* ================================================================== */

/** The id FieldRow's label points at; the field components below put it on their control. */
const FieldIdContext = createContext<string | undefined>(undefined);

function FieldRow({ label, children }: { label: string; children: ReactNode }) {
	const id = useId();
	return (
		<div>
			<label htmlFor={id} className="text-10px font-semibold text-gray-11 uppercase tracking-wider block mb-1">{label}</label>
			<FieldIdContext.Provider value={id}>{children}</FieldIdContext.Provider>
		</div>
	);
}

function SelectField({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: { value: string; label: string }[] }) {
	const id = useContext(FieldIdContext);
	return (
		<select id={id} value={value} onChange={(e) => onChange(e.target.value)} className="w-full px-2.5 py-1.5 text-2 border border-gray-6 rounded-md bg-gray-1 dark:bg-gray-2 text-gray-12 focus:ring-2 focus:ring-indigo-7 focus:border-indigo-8 outline-none">
			{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
		</select>
	);
}

function TextField({ id, value, onChange, onBlur, placeholder }: { id?: string; value: string; onChange: (v: string) => void; onBlur?: () => void; placeholder?: string }) {
	const fieldId = useContext(FieldIdContext);
	return (
		<input id={id ?? fieldId} type="text" value={value} onChange={(e) => onChange(e.target.value)} onBlur={onBlur} placeholder={placeholder}
			className="w-full px-2.5 py-1.5 text-2 border border-gray-6 rounded-md text-gray-12 focus:ring-2 focus:ring-indigo-7 focus:border-indigo-8 outline-none" />
	);
}

function DateTimeField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
	const id = useContext(FieldIdContext);
	return (
		<input id={id} type="datetime-local" value={value} onChange={(e) => onChange(e.target.value)} className="w-full px-2.5 py-1.5 text-2 border border-gray-6 rounded-md text-gray-12 outline-none" />
	);
}

function ToggleField({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
	return (
		<label className="flex items-center gap-2 cursor-pointer">
			<button type="button" onClick={() => onChange(!value)}
				className={`relative w-8 h-[18px] rounded-full transition-colors ${value ? "bg-indigo-9" : "bg-gray-3 dark:bg-gray-4"}`}>
				<span className={`absolute top-[2px] left-[2px] w-[14px] h-[14px] rounded-full bg-white dark:bg-gray-2 shadow transition-transform ${value ? "translate-x-[14px]" : ""}`} />
			</button>
			<span className="text-1 text-gray-11">{label}</span>
		</label>
	);
}

/** Feed post, story or reel (Facebook and Instagram). Only a video can be a reel. */
function PostTypeField({ value, onChange, isVideo }: { value: string; onChange: (v: string) => void; isVideo: boolean }) {
	const t = useTranslations("pipelinePublish.reviewCard");
	return (
		<FieldRow label={t("fields.postType")}>
			<SelectField value={value} onChange={onChange}
				options={[
					{ value: "post", label: t("fields.feedPost") },
					{ value: "story", label: t("fields.story") },
					...(isVideo ? [{ value: "reel", label: t("fields.reel") }] : []),
				]} />
		</FieldRow>
	);
}

function FacebookFields({ settings, onChange, isVideo }: { settings: Record<string, unknown>; onChange: (key: string, value: unknown) => void; isVideo: boolean }) {
	return (
		<div className="space-y-3">
			<PostTypeField value={settings.type as string} onChange={(v) => onChange("type", v)} isVideo={isVideo} />
		</div>
	);
}

function InstagramFields({ settings, onChange, isVideo, trialReels }: { settings: Record<string, unknown>; onChange: (key: string, value: unknown) => void; isVideo: boolean; trialReels: boolean }) {
	const t = useTranslations("pipelinePublish.reviewCard");
	const trial = trialReelShare(settings);
	return (
		<div className="space-y-3">
			<PostTypeField value={settings.type as string} onChange={(v) => onChange("type", v)} isVideo={isVideo} />
			{(settings.type as string) === "reel" && (trialReels || trial) && (
				<div className="space-y-2">
					<ToggleField label={t("fields.trialReel")} value={!!trial} onChange={(v) => onChange("trialReel", v)} />
					{trial && (
						<>
							<p className="text-11px text-gray-11">{t("fields.trialReelHint")}</p>
							<FieldRow label={t("fields.trialReelShare")}>
								<SelectField value={trial} onChange={(v) => onChange("trialReelShare", v)}
									options={[
										{ value: "auto", label: t("fields.trialReelAuto") },
										{ value: "manual", label: t("fields.trialReelManual") },
									]} />
							</FieldRow>
						</>
					)}
				</div>
			)}
			{(settings.type as string) === "reel" && !trial && (
				<ToggleField label={t("fields.showOnFeed")} value={(settings.showOnFeed as boolean) ?? true} onChange={(v) => onChange("showOnFeed", v)} />
			)}
			{(settings.type as string) === "story" && (
				<>
					<ToggleField label={t("fields.pushNotification")} value={(settings.publishViaPushNotification as boolean) ?? false} onChange={(v) => onChange("publishViaPushNotification", v)} />
					{settings.publishViaPushNotification && (
						<FieldRow label={t("fields.publisherNote")}>
							<TextField value={(settings.publisherNote as string) || ""} onChange={(v) => onChange("publisherNote", v)} placeholder={t("fields.publisherNotePlaceholder")} />
						</FieldRow>
					)}
				</>
			)}
		</div>
	);
}

/** The language tags a YouTube post can name (GET /api/posting/youtube-languages), fetched once per page. */
let youTubeLanguagesLoad: Promise<Array<{ tag: string; name: string }>> | null = null;
function useYouTubeLanguages(): Array<{ tag: string; name: string }> {
	const [languages, setLanguages] = useState<Array<{ tag: string; name: string }>>([]);
	useEffect(() => {
		youTubeLanguagesLoad ??= fetch("/api/posting/youtube-languages")
			.then((r) => (r.ok ? r.json() : { languages: [] }))
			.then((j: { languages?: Array<{ tag: string; name: string }> }) => j.languages ?? [])
			.catch(() => {
				youTubeLanguagesLoad = null;
				return [];
			});
		let live = true;
		void youTubeLanguagesLoad.then((list) => live && setLanguages(list));
		return () => {
			live = false;
		};
	}, []);
	return languages;
}

function YouTubeLanguageField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
	const t = useTranslations("pipelinePublish.reviewCard");
	const locale = useLocale();
	const languages = useYouTubeLanguages();
	const options = useMemo(() => {
		let names: Intl.DisplayNames | null = null;
		try {
			names = new Intl.DisplayNames([locale], { type: "language" });
		} catch {}
		const label = (tag: string, name: string) => {
			try {
				return names?.of(tag) || name;
			} catch {
				return name;
			}
		};
		const list = languages.map((l) => ({ value: l.tag, label: `${label(l.tag, l.name)} (${l.tag})` }));
		// A saved tag the list no longer has still shows.
		if (value && !languages.some((l) => l.tag === value)) list.unshift({ value, label: value });
		list.sort((a, b) => a.label.localeCompare(b.label, locale));
		return [{ value: "", label: t("fields.languageAuto") }, ...list];
	}, [languages, locale, value, t]);
	return (
		<FieldRow label={label}>
			<SelectField value={value} onChange={onChange} options={options} />
		</FieldRow>
	);
}

function YouTubeFields({ settings, onChange, onTitleBlur, onRegenerateField, regeneratingField }: {
	settings: Record<string, unknown>;
	onChange: (key: string, value: unknown) => void;
	onTitleBlur?: () => void;
	onRegenerateField?: (field: string) => void;
	regeneratingField?: string | null;
}) {
	const t = useTranslations("pipelinePublish.reviewCard");
	const titleId = useId();
	return (
		<div className="space-y-3">
			<div>
				<div className="flex items-center justify-between mb-1">
					<label htmlFor={titleId} className="text-10px font-semibold text-gray-11 uppercase tracking-wider">{t("fields.videoTitle")}</label>
					{onRegenerateField && (
						<button
							type="button"
							disabled={!!regeneratingField}
							onClick={() => onRegenerateField("youtube_title")}
							className="flex items-center gap-1 text-10px font-medium text-purple-11 hover:text-purple-11 transition-colors disabled:opacity-50"
							title={t("fields.regenYoutubeTitle")}
						>
							<RefreshCw className={`w-2.5 h-2.5 ${regeneratingField === "youtube_title" ? "animate-spin" : ""}`} />
							{regeneratingField === "youtube_title" ? t("generating") : `🤖 ${t("regen")}`}
						</button>
					)}
				</div>
				<TextField id={titleId} value={(settings.title as string) || ""} onChange={(v) => onChange("title", v)} onBlur={onTitleBlur} placeholder={t("fields.videoTitlePlaceholder")} />
				<p className="text-10px text-gray-10 dark:text-gray-11 text-right mt-0.5">{((settings.title as string) || "").length} / 100</p>
			</div>
			<FieldRow label={t("fields.videoType")}>
				<SelectField value={(settings.type as string) || "video"} onChange={(v) => onChange("type", v)}
					options={[{ value: "video", label: t("fields.standardVideo") }, { value: "short", label: t("fields.youtubeShort") }]} />
			</FieldRow>
			<FieldRow label={t("fields.privacy")}>
				<SelectField value={(settings.privacyLevel as string) || "public"} onChange={(v) => onChange("privacyLevel", v)}
					options={[{ value: "public", label: t("fields.public") }, { value: "unlisted", label: t("fields.unlisted") }, { value: "private", label: t("fields.private") }]} />
			</FieldRow>
			{/* Automatic is "": a choice of its own, so it can stand in for a language the pipeline names. */}
			<YouTubeLanguageField label={t("fields.titleLanguage")} value={(settings.defaultLanguage as string) || ""} onChange={(v) => onChange("defaultLanguage", v)} />
			<YouTubeLanguageField label={t("fields.spokenLanguage")} value={(settings.defaultAudioLanguage as string) || ""} onChange={(v) => onChange("defaultAudioLanguage", v)} />
		</div>
	);
}

function TikTokFields({ settings, onChange }: { settings: Record<string, unknown>; onChange: (key: string, value: unknown) => void }) {
	const t = useTranslations("pipelinePublish.reviewCard");
	const disclosure = (settings.videoDisclosure as boolean) ?? false;
	const selfOnly = (settings.privacyLevel as string) === "SELF_ONLY";
	return (
		<div className="space-y-3">
			<FieldRow label={t("fields.privacyLevel")}>
				<SelectField value={(settings.privacyLevel as string) || "PUBLIC_TO_EVERYONE"} onChange={(v) => onChange("privacyLevel", v)}
					options={[
						{ value: "PUBLIC_TO_EVERYONE", label: t("fields.public") },
						{ value: "MUTUAL_FOLLOW_FRIENDS", label: t("fields.friendsOnly") },
						{ value: "SELF_ONLY", label: t("fields.onlyMe") },
					]} />
			</FieldRow>
			<ToggleField label={t("fields.allowComments")} value={(settings.enableComment as boolean) ?? true} onChange={(v) => onChange("enableComment", v)} />
			<ToggleField label={t("fields.allowDuet")} value={(settings.enableDuet as boolean) ?? true} onChange={(v) => onChange("enableDuet", v)} />
			<ToggleField label={t("fields.allowStitch")} value={(settings.enableStitch as boolean) ?? true} onChange={(v) => onChange("enableStitch", v)} />
			{!selfOnly && (
				<ToggleField label={t("fields.brandedDisclosure")} value={disclosure} onChange={(v) => onChange("videoDisclosure", v)} />
			)}
			{disclosure && !selfOnly && (
				<>
					<ToggleField label={t("fields.promotesYourBrand")} value={(settings.promoteYourBrand as boolean) ?? false} onChange={(v) => onChange("promoteYourBrand", v)} />
					<ToggleField label={t("fields.promotesOtherBrand")} value={(settings.promoteOtherBrand as boolean) ?? false} onChange={(v) => onChange("promoteOtherBrand", v)} />
				</>
			)}
		</div>
	);
}

function LinkedInFields({ settings, onChange }: { settings: Record<string, unknown>; onChange: (key: string, value: unknown) => void }) {
	const t = useTranslations("pipelinePublish.reviewCard");
	return (
		<div className="space-y-3">
			<ToggleField label={t("fields.postAsPdf")} value={(settings.postAsPdf as boolean) ?? false} onChange={(v) => onChange("postAsPdf", v)} />
			{!!(settings.postAsPdf) && (
				<FieldRow label={t("fields.pdfTitle")}>
					<TextField value={(settings.pdfTitle as string) || ""} onChange={(v) => onChange("pdfTitle", v)} placeholder={t("fields.pdfTitlePlaceholder")} />
				</FieldRow>
			)}
		</div>
	);
}

function PinterestFields({ settings, onChange, onTitleBlur }: { settings: Record<string, unknown>; onChange: (key: string, value: unknown) => void; onTitleBlur?: () => void }) {
	const t = useTranslations("pipelinePublish.reviewCard");
	return (
		<div className="space-y-3">
			<FieldRow label={t("fields.pinTitle")}>
				<TextField value={(settings.title as string) || ""} onChange={(v) => onChange("title", v)} onBlur={onTitleBlur} placeholder={t("fields.pinTitlePlaceholder")} />
			</FieldRow>
			<FieldRow label={t("fields.destinationUrl")}>
				<TextField value={(settings.link as string) || ""} onChange={(v) => onChange("link", v)} placeholder="https://..." />
			</FieldRow>
			{/* TODO: Pinterest board picker via GHL API */}
			<FieldRow label={t("fields.board")}>
				<TextField value={(settings.boardId as string) || ""} onChange={(v) => onChange("boardId", v)} placeholder={t("fields.boardPlaceholder")} />
			</FieldRow>
		</div>
	);
}

function GoogleBizFields({ settings, onChange, onTitleBlur }: { settings: Record<string, unknown>; onChange: (key: string, value: unknown) => void; onTitleBlur?: () => void }) {
	const t = useTranslations("pipelinePublish.reviewCard");
	const eventType = (settings.gmbEventType as string) || (settings.topicType as string) || "STANDARD";
	return (
		<div className="space-y-3">
			<FieldRow label={t("fields.postType")}>
				<SelectField value={eventType} onChange={(v) => onChange("gmbEventType", v)}
					options={[{ value: "STANDARD", label: t("fields.standardUpdate") }, { value: "EVENT", label: t("fields.event") }, { value: "OFFER", label: t("fields.offer") }]} />
			</FieldRow>
			{eventType === "EVENT" && (
				<>
					<FieldRow label={t("fields.eventTitle")}><TextField value={(settings.title as string) || ""} onChange={(v) => onChange("title", v)} onBlur={onTitleBlur} placeholder={t("fields.eventTitlePlaceholder")} /></FieldRow>
					<FieldRow label={t("fields.startDate")}><DateTimeField value={(settings.startDate as string) || ""} onChange={(v) => onChange("startDate", v)} /></FieldRow>
					<FieldRow label={t("fields.endDate")}><DateTimeField value={(settings.endDate as string) || ""} onChange={(v) => onChange("endDate", v)} /></FieldRow>
				</>
			)}
			{eventType === "OFFER" && (
				<>
					<FieldRow label={t("fields.offerTitle")}><TextField value={(settings.offerTitle as string) || ""} onChange={(v) => onChange("offerTitle", v)} placeholder={t("fields.offerTitlePlaceholder")} /></FieldRow>
					<FieldRow label={t("fields.startDate")}><DateTimeField value={(settings.startDate as string) || ""} onChange={(v) => onChange("startDate", v)} /></FieldRow>
					<FieldRow label={t("fields.endDate")}><DateTimeField value={(settings.endDate as string) || ""} onChange={(v) => onChange("endDate", v)} /></FieldRow>
					<FieldRow label={t("fields.couponCode")}><TextField value={(settings.couponCode as string) || ""} onChange={(v) => onChange("couponCode", v)} placeholder="SAVE50" /></FieldRow>
					<FieldRow label={t("fields.redeemUrl")}><TextField value={(settings.redeemOnlineUrl as string) || ""} onChange={(v) => onChange("redeemOnlineUrl", v)} placeholder="https://..." /></FieldRow>
					<FieldRow label={t("fields.termsUrl")}><TextField value={(settings.termsConditions as string) || ""} onChange={(v) => onChange("termsConditions", v)} placeholder="https://..." /></FieldRow>
				</>
			)}
			<FieldRow label={t("fields.ctaButton")}>
				<SelectField value={(settings.actionType as string) || "none"} onChange={(v) => onChange("actionType", v)}
					options={[
						{ value: "none", label: t("fields.none") }, { value: "order", label: t("fields.orderOnline") },
						{ value: "book", label: t("fields.book") }, { value: "shop", label: t("fields.shopNow") },
						{ value: "learn_more", label: t("fields.learnMore") }, { value: "call", label: t("fields.callNow") },
						{ value: "sign_up", label: t("fields.signUp") },
					]} />
			</FieldRow>
			{(settings.actionType as string) && (settings.actionType as string) !== "none" && (settings.actionType as string) !== "call" && (
				<FieldRow label={t("fields.ctaUrl")}><TextField value={(settings.url as string) || ""} onChange={(v) => onChange("url", v)} placeholder="https://..." /></FieldRow>
			)}
		</div>
	);
}

function PlatformFieldsRouter({ platform, settings, isVideo, trialReels, onChange, onTitleBlur, onRegenerateField, regeneratingField }: {
	platform: Platform;
	settings: Record<string, unknown>;
	isVideo: boolean;
	/** The account's service can post Instagram trial reels. */
	trialReels: boolean;
	onChange: (key: string, value: unknown) => void;
	onTitleBlur?: () => void;
	onRegenerateField?: (field: string) => void;
	regeneratingField?: string | null;
}) {
	switch (platform) {
		case "facebook": return <FacebookFields settings={settings} onChange={onChange} isVideo={isVideo} />;
		case "instagram": return <InstagramFields settings={settings} onChange={onChange} isVideo={isVideo} trialReels={trialReels} />;
		case "youtube": return <YouTubeFields settings={settings} onChange={onChange} onTitleBlur={onTitleBlur} onRegenerateField={onRegenerateField} regeneratingField={regeneratingField} />;
		case "tiktok": return <TikTokFields settings={settings} onChange={onChange} />;
		case "linkedin": return <LinkedInFields settings={settings} onChange={onChange} />;
		case "pinterest": return <PinterestFields settings={settings} onChange={onChange} onTitleBlur={onTitleBlur} />;
		case "google_business": return <GoogleBizFields settings={settings} onChange={onChange} onTitleBlur={onTitleBlur} />;
		default: return null;
	}
}

/* ================================================================== */
/*  Main ReviewCard Component                                          */
/* ================================================================== */

export default function ReviewCard({
	post,
	onAction,
	// onEdit / onPlatformSettingChange kept in props for compat but unused
	// — the post's text is managed internally in layers (copy)
	onRegenerate,
	onDuplicate,
	onRegenerateFromTranscript,
	socialAccounts,
	mode = "review",
	onSchedule,
	onPostNow,
	status,
	actionsHost,
	onPostLater,
	onSaveText,
	initialAccountIds,
	defaultPublishingProfiles,
	publishSettings,
	requiredTextRules,
	writing,
	hideEditVideoLink,
}: ReviewCardProps) {
	const t = useTranslations("pipelinePublish.reviewCard");
	const tQueue = useTranslations("pipelinePublish.upcoming");
	const tPosts = useTranslations("pipelinePublish.approvedPosts");
	const words = usePostWords(socialAccounts);
	const validAccountIdSet = useMemo(() => new Set(socialAccounts.map((a) => a.id)), [socialAccounts]);
	// ── State ──
	// Priority: saved IDs (from DB) > pipeline defaults > first available account
	const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>(() => {
		// 1. Saved account IDs from a prior approve — filter out stale/mock IDs
		if (initialAccountIds?.length) {
			const valid = initialAccountIds.filter((id) => validAccountIdSet.has(id));
			if (valid.length > 0) return valid;
			// All saved IDs are stale — fall through to defaults
		}
		// 2. Pipeline default publishing profiles
		if (defaultPublishingProfiles?.length) return profileAccountIds(defaultPublishingProfiles);
		// 3. First available account
		return socialAccounts.length > 0 ? [socialAccounts[0].id] : [];
	});
	const [activeAccountIdx, setActiveAccountIdx] = useState(0);
	const [showDropdown, setShowDropdown] = useState(false);
	const [showSwitchDropdown, setShowSwitchDropdown] = useState(false);
	// The post's text in layers: General, then a platform's, then an account's
	// (lib/posting/copy.ts). Old rows are read into layers. The pipeline's settings
	// stay out of it: they are read when the post goes out, as they are then.
	const [copy, setCopy] = useState<PostCopy>(() => {
		const read = readCopy(post._queueItem?.social_meta as Record<string, unknown> | undefined, post.title);
		const general: CopyLayer = hasOwnText(read.general)
			? read.general
			: { ...read.general, caption: post.content, hashtags: toTagList(post.hashtags) };
		return { ...read, general };
	});
	/** What was last saved (or opened), so Save text only lights up for unsaved changes. */
	const [savedSnapshot, setSavedSnapshot] = useState(() => JSON.stringify({ copy, accounts: selectedAccountIds }));
	const textDirty = JSON.stringify({ copy, accounts: selectedAccountIds }) !== savedSnapshot;
	const [saveTextNote, setSaveTextNote] = useState<{ ok: boolean; text: string } | null>(null);
	const saveText = useCallback(async () => {
		if (!onSaveText) return;
		const snapshot = JSON.stringify({ copy, accounts: selectedAccountIds });
		setActionLoading("save");
		setSaveTextNote(null);
		try {
			const note = await onSaveText(post.id, selectedAccountIds, copy);
			setSavedSnapshot(snapshot);
			setSaveTextNote({ ok: true, text: note || t("saveText.saved") });
		} catch (err) {
			setSaveTextNote({ ok: false, text: err instanceof Error && err.message ? err.message : t("saveText.failed") });
		} finally {
			setActionLoading(null);
		}
	}, [onSaveText, post.id, selectedAccountIds, copy, t]);
	/** Which layer the editor writes: the whole post, every account on the active platform, or the active account. */
	const [scope, setScope] = useState<"general" | "platform" | "account">("general");
	/** The hashtag field while typing, so "#a " keeps its space until the next tag. */
	const [tagDraft, setTagDraft] = useState<string | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new scope or account starts from the stored tags
	useEffect(() => setTagDraft(null), [scope, activeAccountIdx]);
	const [actionLoading, setActionLoading] = useState<string | null>(null);
	/** Post now was pressed: the accounts are named and wait for a yes. */
	const [askPostNow, setAskPostNow] = useState(false);
	const keepRef = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (askPostNow) keepRef.current?.focus();
	}, [askPostNow]);
	const [postLaterOpen, setPostLaterOpen] = useState(false);
	const [postLaterAt, setPostLaterAt] = useState("");
	const [postLaterNote, setPostLaterNote] = useState<string | null>(null);
	const [regenerating, setRegenerating] = useState(false);
	const [duplicating, setDuplicating] = useState(false);
	const [regeneratingPlatform, setRegeneratingPlatform] = useState<string | null>(null);
	const [regeneratingField, setRegeneratingField] = useState<string | null>(null);
	const [regenerateNote, setRegenerateNote] = useState<string | null>(null);
	/** Why Approve or Reject did not go through. */
	const [actionNote, setActionNote] = useState<string | null>(null);

	// ── Part B: transcript editing + regenerate-from-transcript ──
	// While any generation/regeneration run owns the shared editor store, the
	// transcript Regenerate button is disabled (it would queue behind that run).
	const generationInProgress = useProjectStore((s) => s.generationInProgress);
	// Client export capabilities — regeneration re-exports via WebCodecs.
	const exportCaps = useExportCapabilities();
	const socialMeta = (post._queueItem?.social_meta ?? {}) as Record<string, unknown>;
	const postKind = postKindOf({ source_video_url: post.mediaUrl, social_meta: socialMeta });
	const footageGaps = footageGapsFromSocialMeta(socialMeta);
	const submissionNotes = (
		Array.isArray(socialMeta.submissionChecklist) ? socialMeta.submissionChecklist : []
	).filter((line): line is string => typeof line === "string" && line.trim().length > 0);
	// Baseline = the words used when the video was generated (persisted at
	// generation/regeneration time). This is also the initial editable transcript.
	const baselineWords = useMemo<ClipWord[]>(
		() => (Array.isArray(socialMeta.generation_words)
			? (socialMeta.generation_words as ClipWord[])
			: []),
		[socialMeta.generation_words],
	);
	const sourceRef = socialMeta.source_ref as
		| { provider?: string; providerFileId?: string }
		| undefined;
	const genStartSec = (socialMeta.gen_start_sec as number | undefined)
		?? (post._queueItem?.start_sec as number | undefined)
		?? 0;
	const genEndSec = (socialMeta.gen_end_sec as number | undefined)
		?? (post._queueItem?.end_sec as number | undefined)
		?? 0;

	const aiDirectorChatId = socialMeta.aiDirectorChatId as string | undefined;
	const [showChat, setShowChat] = useState(false);

	const [showTranscript, setShowTranscript] = useState(false);
	const [editedWords, setEditedWords] = useState<ClipWord[]>(baselineWords);
	const [editedBounds, setEditedBounds] = useState<{ start_sec?: number; end_sec?: number }>({});
	const [sourceWords, setSourceWords] = useState<Array<{ text: string; start: number; end: number }> | undefined>(undefined);
	const [sourceLoading, setSourceLoading] = useState(false);
	const [regeneratingTranscript, setRegeneratingTranscript] = useState(false);
	const [transcriptError, setTranscriptError] = useState<string | null>(null);

	// Reset the editable transcript whenever the baseline changes (e.g. after a
	// successful regenerate updates the row), which re-disables the button.
	useEffect(() => {
		setEditedWords(baselineWords);
		setEditedBounds({});
		setTranscriptError(null);
	}, [baselineWords]);

	// Lazily fetch the full source transcript the first time the editor expands,
	// so a Review column with many cards doesn't fire N transcript requests.
	const handleToggleTranscript = useCallback(async () => {
		const next = !showTranscript;
		setShowTranscript(next);
		if (!next || sourceWords || sourceLoading) return;
		if (!sourceRef?.provider || !sourceRef?.providerFileId) return;
		setSourceLoading(true);
		try {
			const res = await fetch(
				`/api/external-transcripts?provider=${encodeURIComponent(sourceRef.provider)}&fileIds=${encodeURIComponent(sourceRef.providerFileId)}`,
				{ credentials: "include" },
			);
			if (res.ok) {
				const data = await res.json();
				const item = data.items?.[sourceRef.providerFileId];
				const words = (item?.transcript_json as { words?: Array<{ text: string; start: number; end: number }> })?.words;
				if (words?.length) setSourceWords(words);
			}
		} catch (err) {
			console.warn("[ReviewCard] Failed to load source transcript:", err);
		} finally {
			setSourceLoading(false);
		}
	}, [showTranscript, sourceWords, sourceLoading, sourceRef?.provider, sourceRef?.providerFileId]);

	// Map the clip's gen bounds onto sourceWords positions so extend/shrink work.
	const boundaryIdx = useMemo(() => {
		if (!sourceWords || sourceWords.length === 0) return undefined;
		const startWordIdx = Math.max(0, sourceWords.findIndex((w) => w.end > genStartSec + 0.01));
		let endWordIdx = sourceWords.length;
		for (let i = sourceWords.length - 1; i >= 0; i--) {
			if (sourceWords[i].start < genEndSec - 0.01) { endWordIdx = i + 1; break; }
		}
		return { startWordIdx, endWordIdx };
	}, [sourceWords, genStartSec, genEndSec]);

	const transcriptChanged = useMemo(
		() => wordsChanged(editedWords, baselineWords),
		[editedWords, baselineWords],
	);

	const canRegenerateTranscript = !!onRegenerateFromTranscript
		&& baselineWords.length > 0
		&& transcriptChanged
		&& !regeneratingTranscript
		&& !generationInProgress
		&& exportCaps.webCodecsSupported;

	const handleRegenerateTranscript = useCallback(async () => {
		if (!onRegenerateFromTranscript) return;
		setRegeneratingTranscript(true);
		setTranscriptError(null);
		try {
			await onRegenerateFromTranscript(post.id, editedWords, {
				start_sec: editedBounds.start_sec,
				end_sec: editedBounds.end_sec,
			});
		} catch (err) {
			setTranscriptError(err instanceof Error ? err.message : t("regenerationFailed"));
		} finally {
			setRegeneratingTranscript(false);
		}
	}, [onRegenerateFromTranscript, post.id, editedWords, editedBounds, t]);

	// Sync when socialAccounts load (only if we have no selection at all yet)
	const prevCountRef = useRef(socialAccounts.length);
	useEffect(() => {
		if (prevCountRef.current === 0 && socialAccounts.length > 0 && selectedAccountIds.length === 0) {
			// Only auto-select if we truly have nothing selected
			// Same order as the first pick: the post's saved accounts, then the pipeline's, then the first.
			const saved = (initialAccountIds ?? []).filter((id) => socialAccounts.some((a) => a.id === id));
			const picked = saved.length
				? saved
				: defaultPublishingProfiles?.length
					? profileAccountIds(defaultPublishingProfiles)
					: [socialAccounts[0].id];
			setSelectedAccountIds(picked);
			// The card's own pick is not an edit: Save text stays off until the person changes something.
			setSavedSnapshot((prev) => {
				const snap = JSON.parse(prev) as { copy: unknown; accounts: string[] };
				return snap.accounts.length === 0 ? JSON.stringify({ ...snap, accounts: picked }) : prev;
			});
		}
		prevCountRef.current = socialAccounts.length;
	}, [socialAccounts, selectedAccountIds.length, defaultPublishingProfiles, initialAccountIds]);

	// ── Derived ──
	const selectedAccounts = useMemo(
		() => selectedAccountIds.map((id) => socialAccounts.find((a) => a.id === id)).filter(Boolean) as SocialAccount[],
		[selectedAccountIds, socialAccounts],
	);

	// A picked account whose service only posts now: no later time can be set for this post.
	const cannotScheduleNote = useMemo(() => {
		const blocked = cannotScheduleAmong(socialAccounts, selectedAccountIds);
		return blocked.length > 0 ? t("postLater.cannotSchedule", { accounts: blocked.map((a) => a.name).join(", ") }) : null;
	}, [socialAccounts, selectedAccountIds, t]);

	const activeAccount = selectedAccounts[activeAccountIdx] ?? selectedAccounts[0];
	const activePlatform = (activeAccount?.platform ?? "facebook") as Platform;
	const pm = platformMeta(activePlatform);

	// What an account will post: its own text, else its platform's, else General,
	// and its settings (the same resolveCopy core posts with). The title rides in
	// settings.title for the platform fields that show it.
	const getAccountContent = useCallback((accountId: string): AccountContent => {
		const platform = socialAccounts.find((a) => a.id === accountId)?.platform ?? "";
		const r = resolveCopy(copy, platform, accountId, accountPublishSettings(publishSettings, platform, accountId));
		const settings = settingsToPost(platform, r.settings, postKind);
		const title = r.title || (settings.title as string) || "";
		return {
			content: r.caption,
			hashtags: r.hashtags.map((tag) => `#${tag}`).join(" "),
			settings: { ...settings, title },
		};
	}, [copy, socialAccounts, publishSettings, postKind]);

	/** The layer the editor writes, for the active account. */
	const scopeTarget = useMemo<CopyTarget>(() => {
		if (scope === "account" && activeAccount) return { layer: "account", accountId: activeAccount.id };
		if (scope === "platform" && activeAccount) return { layer: "platform", platform: activeAccount.platform };
		return { layer: "general" };
	}, [scope, activeAccount]);
	const scopeLayer = layerAt(copy, scopeTarget);
	/** The scope has text of its own (General always does). A title of its own is not that: the caption is still the one above. */
	const scopeOwnsText = scopeTarget.layer === "general" || hasOwnBlock(scopeLayer);
	/** Where the active account's text comes from. */
	const activeSource = activeAccount ? resolveCopy(copy, activeAccount.platform, activeAccount.id).source : "general";
	/** The text the editor shows for the scope: its own, else what it uses from above. */
	const scopeText = useMemo(() => {
		if (scopeTarget.layer === "general") return copy.general;
		if (scopeOwnsText) return scopeLayer ?? {};
		if (!activeAccount) return copy.general;
		// Not customized: show what this scope would post now.
		const r = resolveCopy(copy, activeAccount.platform, scopeTarget.layer === "account" ? activeAccount.id : null);
		return { title: r.title, caption: r.caption, hashtags: r.hashtags };
	}, [copy, scopeTarget, scopeOwnsText, scopeLayer, activeAccount]);

	const activeContent = activeAccount ? getAccountContent(activeAccount.id) : { content: post.content, hashtags: post.hashtags, settings: {} };

	// ── Safeguards: empty-caption guard + required-text warnings ──
	// Selected accounts whose caption is blank — blocks approve so a user can't
	// accidentally publish (or wipe out) an empty post.
	const emptyAccountNames = useMemo(() => {
		return selectedAccountIds
			.map((id) => ({
				name: socialAccounts.find((a) => a.id === id)?.name || t("accountFallback"),
				content: getAccountContent(id).content,
			}))
			.filter((x) => !x.content || !x.content.trim())
			.map((x) => x.name);
	}, [selectedAccountIds, socialAccounts, getAccountContent, t]);

	// Required-text rules (for the active account/platform) whose text is no longer
	// present in the current content — surfaced as a non-blocking warning.
	const missingRequired = useMemo<RequiredTextRuleLite[]>(() => {
		if (!activeAccount || !requiredTextRules?.length) return [];
		const platform = activeAccount.platform;
		const content = activeContent.content ?? "";
		const hashtags = activeContent.hashtags ?? "";
		const title = (activeContent.settings?.title as string) ?? "";
		const haystackByField: Record<string, string> = {
			description: content,
			hashtags: `${hashtags}\n${content}`,
			title: `${title}\n${content}`,
		};
		return requiredTextRules.filter((r) => {
			const scopeMatch =
				r.scopeMode === "platform"
					? r.platform === "all" || r.platform === platform
					: r.accountId === activeAccount.id;
			if (!scopeMatch) return false;
			// A rule saved for old campaign clips (sources: { campaignIds }) follows nothing now.
			const sources = (r as { sources?: unknown }).sources;
			if (sources && typeof sources === "object") return false;
			const text = r.text.trim();
			if (!text) return false;
			return !containsText(haystackByField[r.field] ?? content, text);
		});
	}, [activeAccount, requiredTextRules, activeContent]);

	const hasEmptyCaption = emptyAccountNames.length > 0;
	/** Written with no speech to go on, and nobody has written it since (Auto post leaves it here for that). */
	const weakText = copyIsWeak(socialMeta) && copy.general.by !== "person";

	// ── Handlers ──
	const addAccount = useCallback((account: SocialAccount) => {
		if (!selectedAccountIds.includes(account.id)) {
			setSelectedAccountIds((prev) => [...prev, account.id]);
			setActiveAccountIdx(selectedAccountIds.length); // switch to new tab
		}
	}, [selectedAccountIds]);

	const removeAccount = useCallback((accountId: string) => {
		setSelectedAccountIds((prev) => {
			const next = prev.filter((id) => id !== accountId);
			if (activeAccountIdx >= next.length) setActiveAccountIdx(Math.max(0, next.length - 1));
			return next;
		});
		setCopy((prev) => setLayer(prev, { layer: "account", accountId }, null));
	}, [activeAccountIdx]);

	// Swap the first destination in place. Its own text and settings stay with
	// the slot so editing then switching profiles does not wipe them. Another
	// platform has other settings, so there only the text moves.
	const replaceFirstAccount = useCallback((account: SocialAccount) => {
		const currentId = selectedAccountIds[0];
		if (!currentId || currentId === account.id) return;
		const samePlatform = socialAccounts.find((a) => a.id === currentId)?.platform === account.platform;
		setCopy((prev) => {
			const { settings, ...text } = prev.accounts?.[currentId] ?? {};
			const carried = { ...text, ...(samePlatform && settings ? { settings } : {}) };
			const without = setLayer(prev, { layer: "account", accountId: currentId }, null);
			if (!Object.keys(carried).length) return without;
			return { ...without, accounts: { ...(without.accounts ?? {}), [account.id]: carried } };
		});
		setSelectedAccountIds((prev) => [account.id, ...prev.filter((id) => id !== currentId && id !== account.id)]);
		setActiveAccountIdx(0);
	}, [selectedAccountIds, socialAccounts]);

	/**
	 * Change the scope's text. A platform or account without text of its own
	 * gets the text it was showing as its own block first (owner, D1): from
	 * then on General's edits no longer reach it.
	 */
	const updateText = useCallback((field: "title" | "caption" | "hashtags", value: string, by: "person" | "ai" = "person") => {
		setCopy((prev) => {
			const current = scopeOwnsText ? (layerAt(prev, scopeTarget) ?? {}) : scopeText;
			const next: CopyLayer = {
				title: current.title,
				caption: current.caption,
				hashtags: current.hashtags,
				[field]: field === "hashtags" ? toTagList(value) : value,
				by,
			};
			return setLayer(prev, scopeTarget, next);
		});
	}, [scopeTarget, scopeOwnsText, scopeText]);

	/** Give the scope its own copy of the text it shows, to edit. */
	const customizeScope = useCallback(() => {
		setCopy((prev) => setLayer(prev, scopeTarget, { title: scopeText.title, caption: scopeText.caption, hashtags: scopeText.hashtags }));
	}, [scopeTarget, scopeText]);

	/** Drop the scope's own text: it shows the layer above again. Its settings stay. */
	const resetScope = useCallback(() => {
		setCopy((prev) => setLayer(prev, scopeTarget, null));
	}, [scopeTarget]);

	/**
	 * The platform's own Title field (YouTube, Pinterest) shows the title that is
	 * posted. While the post's General text is open that may be a title written for
	 * the platform or the account, so an edit goes to the layer it came from.
	 * `titleDraft` keeps that layer, and an emptied field empty, until it is left.
	 */
	const [titleDraft, setTitleDraft] = useState<{ target: CopyTarget; text: string } | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: another scope or account shows its own title
	useEffect(() => setTitleDraft(null), [scope, activeAccountIdx]);
	const updatePostedTitle = useCallback((text: string, by: "person" | "ai" = "person") => {
		if (scope !== "general" || !activeAccount) {
			updateText("title", text, by);
			return;
		}
		const own: CopyTarget[] = [
			{ layer: "account", accountId: activeAccount.id },
			{ layer: "platform", platform: activeAccount.platform },
		];
		const target = titleDraft?.target ?? own.find((candidate) => layerAt(copy, candidate)?.title?.trim()) ?? { layer: "general" };
		if (by === "person") setTitleDraft({ target, text });
		setCopy((prev) => setLayer(prev, target, { ...layerAt(prev, target), title: text, by }));
	}, [scope, activeAccount, updateText, titleDraft, copy]);

	/**
	 * A platform setting (privacy, type…). On "This account" it is the
	 * account's; otherwise every account on the platform's. A title is text,
	 * so it goes to the text instead.
	 */
	const updateSetting = useCallback((key: string, value: unknown) => {
		if (key === "title") {
			updatePostedTitle(String(value ?? ""));
			return;
		}
		if (!activeAccount) return;
		if (scope !== "account") {
			const onPlatform = socialAccounts.filter((a) => a.platform === activeAccount.platform).map((a) => a.id);
			setCopy((prev) => setPlatformSettings(prev, activeAccount.platform, { [key]: value }, onPlatform));
			return;
		}
		setCopy((prev) => {
			const layer = prev.accounts?.[activeAccount.id] ?? {};
			return { ...prev, accounts: { ...prev.accounts, [activeAccount.id]: { ...layer, settings: { ...layer.settings, [key]: value } } } };
		});
	}, [activeAccount, scope, socialAccounts, updatePostedTitle]);

	const finalContentFor = useCallback((ids: string[]) => {
		const out: Record<string, AccountContent> = {};
		for (const id of ids) out[id] = getAccountContent(id);
		return out;
	}, [getAccountContent]);

	const handleAction = async (action: "approve" | "reject") => {
		setActionLoading(action);
		setActionNote(null);
		setSaveTextNote(null);
		const snapshot = JSON.stringify({ copy, accounts: selectedAccountIds });
		try {
			const finalContent = finalContentFor(selectedAccountIds);
			await onAction(
				post.id,
				action,
				action === "reject" ? [] : selectedAccountIds,
				action === "reject" ? undefined : finalContent,
				action === "reject" ? undefined : copy,
			);
			if (action === "approve") setSavedSnapshot(snapshot);
		} catch (err) {
			console.error(`[ReviewCard] ${action} failed:`, err);
			setActionNote(err instanceof Error && err.message ? err.message : t("actionFailed"));
		} finally {
			setActionLoading(null);
		}
	};

	const handlePostNow = async () => {
		if (!onPostNow) return;
		setActionLoading("post");
		setActionNote(null);
		setSaveTextNote(null);
		const snapshot = JSON.stringify({ copy, accounts: selectedAccountIds });
		try {
			if (await onPostNow(post.id, selectedAccountIds, copy, textDirty)) setSavedSnapshot(snapshot);
		} catch (err) {
			console.error("[ReviewCard] post now failed:", err);
			setActionNote(err instanceof Error && err.message ? err.message : t("actionFailed"));
		} finally {
			setActionLoading(null);
			setAskPostNow(false);
		}
	};

	/**
	 * What the Regenerate buttons write from: what the video says, shows or is about, else the text
	 * that is there. Null, with a note, when there is none of it: the model would make something up.
	 */
	const regenerateFrom = async () => {
		setRegenerateNote(null);
		const item = post._queueItem ?? {};
		const grounding = await groundingForReviewClip(item, writing?.agentCta?.line);
		const transcript = grounding.text || activeContent.content || post.content || "";
		if (!transcript.trim()) {
			setRegenerateNote(t("nothingToWriteFrom"));
			return null;
		}
		// General is posted by every account that has no text of its own, whichever tab is open.
		const alsoOn = scopeTarget.layer === "general" ? selectedAccounts.filter((a) => resolveCopy(copy, a.platform, a.id).source === "general") : [];
		return {
			...(writing && writingShared(writing, [activePlatform, ...alsoOn.map((a) => a.platform)])),
			transcript,
			...(grounding.text ? { grounding } : {}),
			durationSec: Math.max(0, (Number(item.end_sec) || 0) - (Number(item.start_sec) || 0)) || 60,
			clipTitle: post.title,
		};
	};

	/** The account whose own tone and required text count: only when the text is written for that account alone. */
	const regenerateFor = scopeTarget.layer === "account" ? scopeTarget.accountId : undefined;

	const handleRegeneratePlatformCopy = async () => {
		if (!activeAccount) return;
		setRegeneratingPlatform(activePlatform);
		try {
			const from = await regenerateFrom();
			if (!from) return;
			const { regeneratePlatformMeta } = await import("@/lib/social/meta-llm");
			const result = await regeneratePlatformMeta(from, activePlatform, regenerateFor);
			if (result) {
				const { meta, settings } = result;
				const platformSettings = settings[activePlatform as keyof typeof settings] as Record<string, unknown> | undefined;
				setCopy((prev) =>
					setLayer(prev, scopeTarget, {
						title: (platformSettings?.title as string | undefined) || scopeText.title,
						caption: meta.description || scopeText.caption,
						hashtags: meta.tags.length > 0 ? meta.tags : scopeText.hashtags,
						by: "ai",
					}),
				);
				if (platformSettings) setCopy((prev) => suggestPlatformSettings(prev, activePlatform, platformSettings));
			}
		} catch (err) {
			console.warn("[ReviewCard] Failed to regenerate platform copy:", err);
		} finally {
			setRegeneratingPlatform(null);
		}
	};

	// Regenerate a single field for the active account's platform
	const handleRegenerateField = async (field: "description" | "tags" | "youtube_title") => {
		if (!activeAccount) return;
		setRegeneratingField(field);
		try {
			const from = await regenerateFrom();
			if (!from) return;
			const { regenerateField } = await import("@/lib/social/meta-llm");
			const value = await regenerateField(from, activePlatform, field, regenerateFor);
			if (value) {
				if (field === "description") updateText("caption", value, "ai");
				else if (field === "tags") updateText("hashtags", value, "ai");
				else if (field === "youtube_title") updatePostedTitle(value, "ai");
			}
		} catch (err) {
			console.warn(`[ReviewCard] Failed to regenerate ${field}:`, err);
		} finally {
			setRegeneratingField(null);
		}
	};

	// ── Actions ──
	const cannotPost = selectedAccountIds.length === 0 || !!actionLoading || hasEmptyCaption;
	const bar = "bg-gray-1 dark:bg-gray-2";
	const button = "py-2 px-3 disabled:opacity-40 text-2 font-medium rounded-lg shadow-sm flex items-center justify-center gap-1.5 transition-colors";
	const green = `${button} flex-1 bg-primary hover:bg-primary-hover text-primary-foreground`;
	const indigo = `${button} flex-1 bg-indigo-9 hover:bg-indigo-10 dark:hover:bg-indigo-8 text-white`;
	const plain = `${button} ${bar} border border-gray-6 dark:border-gray-7 text-gray-11`;
	/** Why the buttons are off, said beside them where the field it is about may be out of view. */
	const offReason =
		!actionsHost || mode === "sent" || askPostNow
			? null
			: selectedAccountIds.length === 0
				? t("noAccountsSelected")
				: hasEmptyCaption
					? t("emptyCaption", { names: emptyAccountNames.join(", ") })
					: null;
	const postNowButton = onPostNow ? (
		<button
			type="button"
			disabled={cannotPost}
			onClick={() => setAskPostNow(true)}
			className={mode === "approved" ? indigo : `${button} flex-1 ${bar} border border-indigo-7 text-indigo-11 hover:bg-indigo-3`}
		>
			<Send className="w-4 h-4 shrink-0" /> <span className="truncate">{tQueue("postNow")}</span>
		</button>
	) : null;
	const actions = (
		<>
			{status ? <div className={`px-3 pt-3 ${bar} border-t border-gray-6`}>{status}</div> : null}
			{mode === "sent" ? null : askPostNow ? (
				<div className={`p-3 ${bar} ${status ? "" : "border-t border-gray-6"} space-y-2`} data-post-now-ask>
					<p className="text-2 text-gray-12 break-words">{tPosts("ask", { accounts: words.accounts(selectedAccountIds) })}</p>
					<div className="flex gap-2">
						{/* The second click of a double-click is no answer. */}
						<button type="button" disabled={!!actionLoading} onClick={(e) => (e.detail > 1 ? undefined : void handlePostNow())} className={indigo}>
							{actionLoading === "post" ? <RefreshCw className="w-4 h-4 animate-spin shrink-0" /> : <Send className="w-4 h-4 shrink-0" />}
							<span className="truncate">{tQueue(actionLoading === "post" ? "posting" : "postNow")}</span>
						</button>
						<button ref={keepRef} type="button" disabled={!!actionLoading} onClick={() => setAskPostNow(false)} className={`${plain} flex-1 hover:bg-gray-3`}>
							{tPosts("cancel")}
						</button>
					</div>
				</div>
			) : (
			<div className={`p-3 ${bar} ${status ? "" : "border-t border-gray-6"} flex gap-2`}>
				{mode === "schedule" ? (
					<button type="button" disabled={cannotPost || !!cannotScheduleNote} title={cannotScheduleNote ?? undefined} onClick={async () => {
						// Save accounts/content first, then open date picker
						setActionLoading("approve");
						try {
							await onAction(post.id, "approve", selectedAccountIds, finalContentFor(selectedAccountIds), copy);
						} catch (err) { console.error("[ReviewCard] Save before schedule failed:", err); }
						setActionLoading(null);
						onSchedule?.(post.id);
					}}
						className={indigo}>
						{actionLoading === "approve" ? (
							<><RefreshCw className="w-4 h-4 animate-spin shrink-0" /> <span className="truncate">{t("saving")}</span></>
						) : (
							<><CalendarIcon className="w-4 h-4 shrink-0" /> <span className="truncate">{t("schedule")}</span></>
						)}
					</button>
				) : mode === "update" ? (
					<button type="button" disabled={cannotPost} onClick={() => handleAction("approve")}
						className={indigo}>
						{actionLoading === "approve" ? (
							<><RefreshCw className="w-4 h-4 animate-spin shrink-0" /> <span className="truncate">{t("saving")}</span></>
						) : (
							<><Save className="w-4 h-4 shrink-0" /> <span className="truncate">{t("saveUpdates")}</span></>
						)}
					</button>
				) : mode === "approved" ? null : (
					<button type="button" disabled={cannotPost} onClick={() => handleAction("approve")}
						className={green}>
						{actionLoading === "approve" ? (
							<><RefreshCw className="w-4 h-4 animate-spin shrink-0" /> <span className="truncate">{t("approving")}</span></>
						) : (
							<><Check className="w-4 h-4 shrink-0" /> <span className="truncate">{t("approve")}</span></>
						)}
					</button>
				)}
				{postNowButton ?? (mode === "approved" ? <p className="flex-1 self-center text-1 text-gray-11">{tPosts("ownerPosts")}</p> : null)}
				<button type="button" disabled={!!actionLoading} onClick={() => handleAction("reject")}
					aria-label={mode === "approved" ? tQueue("delete") : t("reject")}
					title={mode === "approved" ? tQueue("deletePostTitle") : t("reject")}
					className={`${plain} shrink-0 hover:bg-red-2 hover:text-red-11 hover:border-red-7`}>
					{mode === "approved" ? <Trash2 className="w-4 h-4" /> : <X className="w-4 h-4" />}
				</button>
			</div>
			)}
			{offReason ? <p role="note" className={`px-3 pb-2 ${bar} text-1 text-amber-12`}>{offReason}</p> : null}
			{actionNote ? <p role="alert" className={`px-3 pb-2 ${bar} text-1 text-red-11`}>{actionNote}</p> : null}
			{mode === "schedule" && cannotScheduleNote ? (
				<p role="note" data-cannot-schedule className={`px-3 pb-2 ${bar} text-1 text-gray-11`}>{cannotScheduleNote}</p>
			) : null}
			{(mode === "review" || mode === "approved") && !askPostNow && (onSaveText || onPostLater) ? (
				<div className={`px-3 pb-3 ${bar} text-1 flex flex-wrap items-start gap-x-4 gap-y-1.5`}>
					{onSaveText ? (
						<div className="flex items-center gap-2" data-save-text>
							<button
								type="button"
								disabled={!!actionLoading || !textDirty}
								onClick={saveText}
								className="flex items-center gap-1 text-gray-11 hover:text-gray-12 disabled:opacity-40"
							>
								{actionLoading === "save" ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
								{actionLoading === "save" ? t("saving") : t("saveText.button")}
							</button>
							{textDirty ? (
								<span className="text-gray-10">{t("saveText.unsaved")}</span>
							) : saveTextNote ? (
								<span role="status" className={saveTextNote.ok ? "text-emerald-11" : "text-red-11"}>{saveTextNote.text}</span>
							) : null}
						</div>
					) : null}
					{onPostLater ? (
						<div className={postLaterOpen || postLaterNote || cannotScheduleNote ? "basis-full" : undefined} data-post-later>
							{postLaterOpen ? (
								<div className="flex items-center gap-1.5">
									<input
										type="datetime-local"
										aria-label={tQueue("pickTime")}
										value={postLaterAt}
										onChange={(e) => setPostLaterAt(e.target.value)}
										className="min-w-0 flex-1 rounded border border-gray-6 dark:border-gray-7 bg-gray-1 dark:bg-gray-3 px-1.5 py-1 text-1 text-gray-12"
									/>
									<button
										type="button"
										disabled={cannotPost || !postLaterAt || !!cannotScheduleNote}
										onClick={async () => {
											const at = new Date(postLaterAt);
											if (!Number.isFinite(at.getTime()) || at.getTime() < Date.now() + 60_000) {
												setPostLaterNote(t("postLater.tooSoon"));
												return;
											}
											const snapshot = JSON.stringify({ copy, accounts: selectedAccountIds });
											setActionLoading("approve");
											setPostLaterNote(null);
											try {
												await onPostLater(post.id, at, selectedAccountIds, finalContentFor(selectedAccountIds), copy);
												setSavedSnapshot(snapshot);
												setPostLaterOpen(false);
											} catch (err) {
												setPostLaterNote(err instanceof Error ? err.message : t("postLater.failed"));
											} finally {
												setActionLoading(null);
											}
										}}
										className="rounded border border-gray-6 dark:border-gray-7 px-2 py-1 text-gray-11 dark:text-gray-12 hover:bg-gray-2 dark:hover:bg-gray-3 disabled:opacity-40"
									>
										{t("postLater.schedulePost")}
									</button>
								</div>
							) : (
								<button
									type="button"
									disabled={cannotPost || !!cannotScheduleNote}
									onClick={() => {
										const due = Date.parse(String(post._queueItem?.scheduled_for ?? ""));
										const d = new Date(due > Date.now() ? due : Date.now() + 70 * 60_000);
										if (!(due > Date.now())) d.setMinutes(0, 0, 0);
										const pad = (n: number) => String(n).padStart(2, "0");
										setPostLaterAt(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`);
										setPostLaterOpen(true);
									}}
									className="flex items-center gap-1 text-gray-11 hover:text-gray-12 disabled:opacity-40"
								>
									<CalendarIcon className="w-3.5 h-3.5" />{" "}
									{mode === "approved" ? tQueue(post._queueItem?.scheduled_for ? "changeTime" : "pickTime") : t("postLater.open")}
								</button>
							)}
							{cannotScheduleNote ? <p role="note" data-cannot-schedule className="mt-1 text-gray-11">{cannotScheduleNote}</p> : null}
							{postLaterNote ? <p role="alert" className="mt-1 text-red-11">{postLaterNote}</p> : null}
						</div>
					) : null}
				</div>
			) : null}
		</>
	);

	// ── Render ──
	return (
		<div className="bg-gray-1 dark:bg-gray-2 rounded-xl border border-gray-6 shadow-sm overflow-hidden flex flex-col">
			{/* ── Account Tabs ── */}
			<div className="flex items-center gap-0 border-b border-gray-6 bg-gray-1 dark:bg-gray-3 relative overflow-visible">
				<div className="flex overflow-x-auto flex-1 scrollbar-none">
					{selectedAccounts.map((acc, idx) => {
						const isActive = idx === activeAccountIdx;
						const plat = acc.platform as Platform;
						const platMeta = platformMeta(plat);
						const tabClass = `shrink-0 flex items-center gap-1.5 px-3 py-2 text-11px font-medium border-b-2 transition-all group ${
							isActive
								? "bg-gray-1 dark:bg-gray-2 border-current text-gray-12"
								: "border-transparent text-gray-10 dark:text-gray-11 hover:text-gray-11 dark:text-gray-11 hover:bg-gray-1 dark:bg-gray-2/50"
						}`;
						const removeButton = selectedAccounts.length > 1 ? (
							<button
								type="button"
								onClick={(e) => { e.stopPropagation(); removeAccount(acc.id); }}
								className="ml-0.5 opacity-0 group-hover:opacity-100 text-gray-10 dark:text-gray-11 hover:text-red-11 transition-opacity"
								aria-label={t("removeAccount", { name: acc.name })}
							>
								<X className="w-3 h-3" />
							</button>
						) : null;
						if (idx === 0) {
							return (
								<div
									key={acc.id}
									className={tabClass}
									style={isActive ? { borderColor: platMeta?.color } : undefined}
								>
									<button
										type="button"
										onClick={() => setActiveAccountIdx(idx)}
										className="flex items-center gap-1.5 min-w-0"
									>
										<PlatformIcon platform={plat} size={14} />
										<span className="truncate max-w-ui-100">{acc.name}</span>
									</button>
									<button
										type="button"
										title={t("switchProfile")}
										aria-label={t("switchProfile")}
										aria-expanded={showSwitchDropdown}
										onMouseDown={(e) => e.stopPropagation()}
										onClick={(e) => {
											e.stopPropagation();
											setShowDropdown(false);
											setShowSwitchDropdown((v) => !v);
										}}
										className="rounded p-0.5 text-gray-10 hover:text-gray-11 dark:text-gray-11 dark:hover:text-gray-12 hover:bg-gray-3/70 dark:hover:bg-gray-4"
									>
										<ChevronDown className="w-3 h-3" />
									</button>
									{removeButton}
								</div>
							);
						}
						return (
							<button
								key={acc.id}
								type="button"
								onClick={() => setActiveAccountIdx(idx)}
								className={tabClass}
								style={isActive ? { borderColor: platMeta?.color } : undefined}
							>
								<PlatformIcon platform={plat} size={14} />
								<span className="truncate max-w-ui-100">{acc.name}</span>
								{removeButton}
							</button>
						);
					})}
				</div>
				{showSwitchDropdown && selectedAccounts[0] && (
					<AccountSearchDropdown
						accounts={socialAccounts}
						excludeIds={new Set(selectedAccountIds)}
						onSelect={replaceFirstAccount}
						onClose={() => setShowSwitchDropdown(false)}
						align="left"
					/>
				)}
				{/* Add button */}
				<div className="relative shrink-0">
					<button
						type="button"
						onClick={() => {
							setShowSwitchDropdown(false);
							setShowDropdown((v) => !v);
						}}
						className="flex items-center justify-center w-8 h-8 mx-1 rounded-md text-gray-10 dark:text-gray-11 hover:text-indigo-11 hover:bg-indigo-2 transition-colors"
						title={t("addAccount")}
					>
						<Plus className="w-4 h-4" />
					</button>
					{showDropdown && (
						<AccountSearchDropdown
							accounts={socialAccounts}
							excludeIds={new Set(selectedAccountIds)}
							onSelect={addAccount}
							onClose={() => setShowDropdown(false)}
						/>
					)}
				</div>
			</div>

			{footageGaps.length > 0 && (
				<div className="px-3 pt-2">
					<FootageGapNotice gaps={footageGaps} size="text-11px" />
				</div>
			)}

			{/* ── Content Area ── */}
			{activeAccount ? (
				<div className="flex-1 overflow-y-auto">
					{/* Platform Preview */}
					<div className="p-3">
						<PreviewIsImageContext.Provider value={postKind === "image"}>
							<PlatformPreviewRouter
								platform={activePlatform}
								content={activeContent.content}
								hashtags={activeContent.hashtags}
								mediaUrl={post.mediaUrl}
								accountName={activeAccount.name}
								settings={activeContent.settings}
								videoAspectRatio={ratioToAspectStyle((post._queueItem?.social_meta as Record<string, unknown> | undefined)?.reframe_ratio as string | undefined)}
							/>
						</PreviewIsImageContext.Provider>
					</div>

					{/* Char count */}
					<div className="px-3 -mt-1 mb-1">
						<p className="text-10px text-gray-10 dark:text-gray-11 text-right">
							{t("charCount", { count: activeContent.content.length, limit: pm.charLimit })}
						</p>
					</div>

					{/* Regenerate platform copy */}
					<div className="px-3 mb-2 space-y-1.5">
						<ContentWritingModelPicker
							tone="surface"
							disabled={!!regeneratingPlatform || !!regeneratingField}
						/>
						<button
							type="button"
							disabled={!!regeneratingPlatform}
							onClick={handleRegeneratePlatformCopy}
							className={`w-full flex items-center justify-center gap-1.5 py-1.5 px-3 text-11px font-medium rounded-md border transition-colors ${
								regeneratingPlatform === activePlatform
									? "text-amber-11 bg-amber-2 border-amber-6"
									: "text-purple-11 border-purple-6 hover:bg-purple-2 hover:border-purple-7"
							} disabled:opacity-60`}
						>
							<RefreshCw className={`w-3 h-3 ${regeneratingPlatform === activePlatform ? "animate-spin" : ""}`} />
							{regeneratingPlatform === activePlatform
								? t("regeneratingCopy", { platform: pm.label })
								: `🤖 ${t("regenerateCopy", { platform: pm.label })}`}
						</button>
						{regenerateNote ? <p role="status" className="text-11px text-amber-11">{regenerateNote}</p> : null}
					</div>

					{/* Edit Video / Regenerate Video links */}
					{post._queueItem?.template_id && (
						<div className="flex items-center gap-2 px-3 mb-2">
							{!hideEditVideoLink && (
								<a
									href={`/app/media/editor/${post._queueItem.template_id}`}
									target="_blank"
									rel="noopener noreferrer"
									className="flex items-center gap-1.5 py-1.5 px-2 text-11px font-medium text-indigo-11 hover:text-indigo-12 hover:bg-indigo-2 rounded-md transition-colors"
								>
									<Edit2 className="w-3 h-3" /> {t("editVideo")}
								</a>
							)}
							<button
								type="button"
								disabled={regenerating}
								onClick={async () => {
									if (!onRegenerate || !post._queueItem?.template_id) return;
									setRegenerating(true);
									try { await onRegenerate(post.id, post._queueItem.template_id); } finally { setRegenerating(false); }
								}}
								className={`flex items-center gap-1.5 py-1.5 px-2 text-11px font-medium rounded-md transition-colors ${
									regenerating ? "text-amber-11 bg-amber-2" : "text-emerald-11 hover:text-emerald-12 hover:bg-emerald-2"
								} disabled:opacity-60`}
							>
								<RefreshCw className={`w-3 h-3 ${regenerating ? "animate-spin" : ""}`} />
								{regenerating ? t("regenerating") : t("regenerateVideo")}
							</button>
							{onDuplicate && (
								<button
									type="button"
									disabled={duplicating}
									onClick={async () => {
										if (!onDuplicate) return;
										setDuplicating(true);
										try { await onDuplicate(post.id); } finally { setDuplicating(false); }
									}}
									className={`flex items-center gap-1.5 py-1.5 px-2 text-11px font-medium rounded-md transition-colors ${
										duplicating ? "text-amber-11 bg-amber-2" : "text-violet-11 hover:text-violet-12 hover:bg-violet-2"
									} disabled:opacity-60`}
									title={t("duplicateTitle")}
								>
									<CopyPlus className={`w-3 h-3 ${duplicating ? "animate-pulse" : ""}`} />
									{duplicating ? t("duplicating") : t("duplicate")}
								</button>
							)}
						</div>
					)}

					{/* ── Edit transcript + Regenerate (Part B) ── */}
					{baselineWords.length > 0 && onRegenerateFromTranscript && (
						<div className="px-3 mb-2">
							<button
								type="button"
								onClick={handleToggleTranscript}
								className="flex items-center gap-1.5 py-1.5 px-2 text-11px font-medium text-gray-11 hover:text-gray-12 dark:text-gray-12 hover:bg-gray-3 dark:bg-gray-3 rounded-md transition-colors"
							>
								<FileText className="w-3 h-3" />
								{showTranscript ? t("hideTranscript") : t("editTranscript")}
							</button>

							{showTranscript && (
								<div className="mt-1 rounded-lg border border-gray-6 bg-gray-1 dark:bg-gray-3 p-2">
									{sourceLoading && (
										<p className="text-11px text-gray-11 mb-1">{t("loadingTranscript")}</p>
									)}
									<ClipTranscriptEditor
										key={`transcript-${post.id}-${post.mediaUrl}-${baselineWords.length}`}
										words={baselineWords}
										sourceWords={sourceWords}
										startWordIdx={boundaryIdx?.startWordIdx}
										endWordIdx={boundaryIdx?.endWordIdx}
										touchFriendly={exportCaps.isMobile}
										onChange={(updated, _text, bounds) => {
											setEditedWords(updated);
											if (bounds) setEditedBounds((prev) => ({ ...prev, ...bounds }));
										}}
									/>
									<div className="flex items-center gap-2 mt-2">
										<button
											type="button"
											disabled={!canRegenerateTranscript}
											onClick={handleRegenerateTranscript}
											className={`flex items-center gap-1.5 py-1.5 px-3 text-11px font-semibold rounded-md transition-colors ${
												regeneratingTranscript
													? "text-amber-11 bg-amber-2"
													: "text-white bg-emerald-9 hover:bg-emerald-10"
											} disabled:opacity-40 disabled:cursor-not-allowed disabled:bg-gray-4 disabled:text-gray-11 dark:text-gray-11`}
											title={
												!exportCaps.webCodecsSupported
													? WEBCODECS_UNSUPPORTED_MESSAGE
													: generationInProgress
														? t("transcript.busy")
														: !transcriptChanged
															? t("transcript.editFirst")
															: t("transcript.regenerateTitle")
											}
										>
											<RefreshCw className={`w-3 h-3 ${regeneratingTranscript ? "animate-spin" : ""}`} />
											{regeneratingTranscript ? t("regenerating") : t("regenerate")}
										</button>
										{!transcriptChanged && !regeneratingTranscript && exportCaps.webCodecsSupported && (
											<span className="text-10px text-gray-10 dark:text-gray-11">{t("noChanges")}</span>
										)}
									</div>
									{!exportCaps.webCodecsSupported && (
										<p className="text-11px text-red-11 mt-1.5">{WEBCODECS_UNSUPPORTED_MESSAGE}</p>
									)}
									{exportCaps.webCodecsSupported && exportCaps.isMobile && transcriptChanged && (
										<p className="text-11px text-amber-11 mt-1.5">{MOBILE_EXPORT_WARNING}</p>
									)}
									{transcriptError && (
										<p className="text-11px text-red-11 mt-1.5">{transcriptError}</p>
									)}
								</div>
							)}
						</div>
					)}

					{/* ── View AI conversation (access-gated) ── */}
					{aiDirectorChatId && (
						<div className="px-3 mb-2">
							<button
								type="button"
								onClick={() => setShowChat(true)}
								className="flex items-center gap-1.5 py-1.5 px-2 text-11px font-medium text-gray-11 hover:text-gray-12 dark:text-gray-12 hover:bg-gray-3 dark:bg-gray-3 rounded-md transition-colors"
							>
								<MessageSquare className="w-3 h-3" />
								{t("viewConversation")}
							</button>
						</div>
					)}
					{showChat && aiDirectorChatId && (
						<ChatTranscriptDialog chatId={aiDirectorChatId} onClose={() => setShowChat(false)} />
					)}

					{/* ── Post text: General → platform → account (lib/posting/copy.ts) ── */}
					<div className="border-t border-gray-6 px-3 py-3 space-y-3" data-copy-scope={scope}>
						<div className="flex items-center justify-between gap-2">
							<p className="text-10px font-bold text-gray-10 dark:text-gray-11 uppercase tracking-wider flex items-center gap-1">
								<Edit2 className="w-3 h-3" /> {t("copy.textFor")}
							</p>
							<div role="radiogroup" aria-label={t("copy.textFor")} className="inline-flex rounded-md border border-gray-6 overflow-hidden text-10px font-medium">
								{(["general", "platform", "account"] as const).map((value) => {
									const own =
										value === "general"
											? true
											: value === "platform"
												? hasOwnBlock(copy.platforms?.[platformInfo(activePlatform).id])
												: hasOwnBlock(copy.accounts?.[activeAccount.id]);
									return (
										<button
											key={value}
											type="button"
											role="radio"
											aria-checked={scope === value}
											onClick={() => setScope(value)}
											className={`px-2 py-1 flex items-center gap-1 transition-colors ${
												scope === value ? "bg-indigo-9 text-white" : "text-gray-11 hover:bg-gray-3"
											}`}
										>
											{value === "general"
												? t("copy.general")
												: value === "platform"
													? t("copy.allOnPlatform", { platform: pm.label })
													: t("copy.thisAccount")}
											{value !== "general" && own ? <span aria-hidden className="w-1.5 h-1.5 rounded-full bg-current" /> : null}
										</button>
									);
								})}
							</div>
						</div>

						<p className="text-10px text-gray-11" data-copy-source={activeSource}>
							{activeSource === "account"
								? t("copy.accountUsesOwn", { name: activeAccount.name })
								: activeSource === "platform"
									? t("copy.accountUsesPlatform", { name: activeAccount.name, platform: pm.label })
									: t("copy.accountUsesGeneral", { name: activeAccount.name })}
						</p>

						{scopeTarget.layer !== "general" && !scopeOwnsText ? (
							<div className="flex items-center justify-between gap-2 rounded-md bg-gray-2 dark:bg-gray-3 px-2 py-1.5 text-11px text-gray-11">
								<span>{scopeTarget.layer === "account" && hasOwnBlock(copy.platforms?.[platformInfo(activePlatform).id])
									? t("copy.usesPlatform", { platform: pm.label })
									: t("copy.usesGeneral")}</span>
								<button type="button" onClick={customizeScope} className="font-medium text-indigo-11 hover:text-indigo-12">
									{t("copy.customize")}
								</button>
							</div>
						) : scopeTarget.layer !== "general" ? (
							<div className="flex items-center justify-between gap-2 rounded-md bg-indigo-2 dark:bg-indigo-3/40 px-2 py-1.5 text-11px text-indigo-11">
								<span>{staleAgainstGeneral(copy, scopeLayer) ? t("copy.generalChangedSince") : t("copy.ownText")}</span>
								<button type="button" onClick={resetScope} className="font-medium hover:text-indigo-12">
									{t("copy.reset")}
								</button>
							</div>
						) : null}

						{/* Title: shown where the platform has one; General's is the default for all. */}
						{(scopeTarget.layer === "general" || platformInfo(activePlatform).usesTitle) && (
							<div>
								<label className="block text-10px font-semibold text-gray-11 uppercase tracking-wider mb-1" htmlFor={`copy-title-${post.id}`}>
									{t("copy.title")}
								</label>
								<input
									id={`copy-title-${post.id}`}
									type="text"
									value={scopeText.title ?? ""}
									onChange={(e) => updateText("title", e.target.value)}
									className={`w-full px-2.5 py-1.5 text-2 border border-gray-6 rounded-md focus:ring-2 focus:ring-indigo-7 focus:border-indigo-8 outline-none ${scopeOwnsText ? "text-gray-12" : "text-gray-10"}`}
								/>
							</div>
						)}

						{/* Caption */}
						<div>
							<div className="flex items-center justify-between mb-1">
								<label className="text-10px font-semibold text-gray-11 uppercase tracking-wider" htmlFor={`copy-caption-${post.id}`}>{t("caption")}</label>
								<button
									type="button"
									disabled={!!regeneratingField}
									onClick={() => handleRegenerateField("description")}
									className="flex items-center gap-1 text-10px font-medium text-purple-11 hover:text-purple-11 transition-colors disabled:opacity-50"
									title={t("regenCaptionTitle", { platform: pm.label })}
								>
									<RefreshCw className={`w-2.5 h-2.5 ${regeneratingField === "description" ? "animate-spin" : ""}`} />
									{regeneratingField === "description" ? t("generating") : `🤖 ${t("regen")}`}
								</button>
							</div>
							<textarea
								id={`copy-caption-${post.id}`}
								value={scopeText.caption ?? ""}
								onChange={(e) => updateText("caption", e.target.value)}
								rows={4}
								className={`w-full px-2.5 py-1.5 text-2 border border-gray-6 rounded-md resize-y focus:ring-2 focus:ring-indigo-7 focus:border-indigo-8 outline-none ${scopeOwnsText ? "text-gray-12" : "text-gray-10"}`}
							/>
						</div>

						{/* Hashtags */}
						<div>
							<div className="flex items-center justify-between mb-1">
								<label className="text-10px font-semibold text-gray-11 uppercase tracking-wider" htmlFor={`copy-tags-${post.id}`}>{t("hashtags")}</label>
								<button
									type="button"
									disabled={!!regeneratingField}
									onClick={() => handleRegenerateField("tags")}
									className="flex items-center gap-1 text-10px font-medium text-purple-11 hover:text-purple-11 transition-colors disabled:opacity-50"
									title={t("regenHashtagsTitle", { platform: pm.label })}
								>
									<RefreshCw className={`w-2.5 h-2.5 ${regeneratingField === "tags" ? "animate-spin" : ""}`} />
									{regeneratingField === "tags" ? t("generating") : `🤖 ${t("regen")}`}
								</button>
							</div>
							<input
								id={`copy-tags-${post.id}`}
								type="text"
								value={tagDraft ?? (scopeText.hashtags ?? []).map((tag) => `#${tag}`).join(" ")}
								onChange={(e) => {
									setTagDraft(e.target.value);
									updateText("hashtags", e.target.value);
								}}
								onBlur={() => setTagDraft(null)}
								className={`w-full px-2.5 py-1.5 text-2 border border-gray-6 rounded-md focus:ring-2 focus:ring-indigo-7 focus:border-indigo-8 outline-none ${scopeOwnsText ? "text-accent-11" : "text-gray-10"}`}
							/>
						</div>
					</div>

					{/* ── Platform Settings ── */}
					<div className="border-t border-gray-6 px-3 py-3 space-y-3">
						<p className="text-10px font-bold text-gray-10 dark:text-gray-11 uppercase tracking-wider flex items-center gap-1">
							<PlatformIcon platform={activePlatform} size={12} />{" "}
							{scope === "account"
								? t("copy.settingsForAccount", { name: activeAccount.name })
								: t("platformSettings", { platform: pm.label })}
						</p>
						<PlatformFieldsRouter
							platform={activePlatform}
							isVideo={postKind === "video"}
							trialReels={activeAccount.trialReels === true}
							settings={{
								...activeContent.settings,
								title: titleDraft?.text ?? (scope === "general" ? activeContent.settings.title : (scopeText.title ?? activeContent.settings.title)),
							}}
							onChange={(key, value) => updateSetting(key, value)}
							onTitleBlur={() => setTitleDraft(null)}
							onRegenerateField={(field) => handleRegenerateField(field as "description" | "tags" | "youtube_title")}
							regeneratingField={regeneratingField}
						/>
					</div>
				</div>
			) : (
				<div className="flex-1 flex items-center justify-center py-8">
					<div className="text-center">
						<p className="text-2 text-gray-11">{t("noAccountsSelected")}</p>
						<button type="button" onClick={() => setShowDropdown(true)} className="mt-2 text-2 text-indigo-11 hover:text-indigo-12 font-medium">
							{t("addAnAccount")}
						</button>
					</div>
				</div>
			)}

			{/* ── Required-text / empty-caption warnings ── */}
			{(weakText || hasEmptyCaption || missingRequired.length > 0 || submissionNotes.length > 0) && (
				<div className="px-3 pt-2 space-y-1.5">
					{weakText && (
						<div data-weak-text className="flex items-start gap-1.5 text-11px text-amber-11 bg-amber-2 dark:bg-amber-2/40 border border-amber-6 rounded-md px-2 py-1.5">
							<AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
							<span>{t("weakText")}</span>
						</div>
					)}
					{hasEmptyCaption && (
						<div className="flex items-start gap-1.5 text-11px text-red-11 bg-red-2 dark:bg-red-2/40 border border-red-6 rounded-md px-2 py-1.5">
							<AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
							<span>
								{t("emptyCaption", { names: emptyAccountNames.join(", ") })}
							</span>
						</div>
					)}
					{missingRequired.length > 0 && (
						<div className="flex items-start gap-1.5 text-11px text-amber-11 bg-amber-2 dark:bg-amber-2/40 border border-amber-6 rounded-md px-2 py-1.5">
							<AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
							<div className="min-w-0">
								<span className="font-medium">{t("requiredMissing", { platform: pm.label })}</span>
								<ul className="mt-0.5 space-y-0.5">
									{missingRequired.map((r, i) => (
										<li key={i} className="font-mono text-10px text-amber-12 dark:text-amber-11 truncate">
											{r.field}: “{r.text.length > 48 ? `${r.text.slice(0, 48)}…` : r.text}”
										</li>
									))}
								</ul>
								<span className="text-10px text-amber-11">
									{t("requiredAddedBack")}
								</span>
							</div>
						</div>
					)}
					{submissionNotes.length > 0 && (
						<div className="flex items-start gap-1.5 text-11px text-amber-11 bg-amber-2 dark:bg-amber-2/40 border border-amber-6 rounded-md px-2 py-1.5">
							<AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
							<div className="min-w-0">
								<span className="font-medium">{t("beforeCounts")}</span>
								<ul className="mt-0.5 space-y-0.5">
									{submissionNotes.map((line) => (
										<li key={line}>{line}</li>
									))}
								</ul>
							</div>
						</div>
					)}
				</div>
			)}

			{/* ── Download ── */}
			{post.mediaUrl && (
				<div className="px-3 pt-2 flex items-center justify-between gap-2 flex-wrap">
					<span />
					{post.mediaUrl && (
						<a
							href={post.mediaUrl}
							download
							target="_blank"
							rel="noopener noreferrer"
							className="inline-flex items-center gap-1 text-11px text-indigo-11 hover:text-indigo-12 font-medium"
						>
							<Download className="w-3.5 h-3.5" /> {t("download")}
						</a>
					)}
				</div>
			)}

			{actionsHost === undefined ? actions : actionsHost ? createPortal(actions, actionsHost) : null}
		</div>
	);
}
